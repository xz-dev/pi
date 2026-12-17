import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import * as agentCore from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { resolveProcwardBinary } from "../../config.ts";
import { waitForChildProcess } from "../../utils/child-process.ts";
import { CONTRACT_ENV_KEYS } from "../../utils/managed-child.ts";
import {
	cacheShellConfig,
	getShellConfig,
	getShellEnv,
	killProcessTree,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import type { OwnedCompletion, OwnedSession, OwnedTaskProvenance } from "../process-registry.ts";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { type OwnedSpawn, prepareOwnedSpawn } from "./owned-exec.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;

type ManagedExecutionCleanupRegistrar = (
	signal: AbortSignal,
	toolCallId: string,
	cleanup: Promise<OwnedCompletion>,
) => void;

/**
 * Long-turn tasks export `registerManagedExecutionCleanup` from pi-agent-core; the
 * process-ownership patch also builds without that capability. Feature-detect the actual
 * export so a present managed-execution registry gets the native cleanup proof, while a
 * standalone tree has no consumer and still cleans through procward.
 */
function registerManagedCleanup(signal: AbortSignal, toolCallId: string, cleanup: Promise<OwnedCompletion>): void {
	const registrar: unknown = Reflect.get(agentCore, "registerManagedExecutionCleanup");
	if (typeof registrar === "function") {
		(registrar as ManagedExecutionCleanupRegistrar)(signal, toolCallId, cleanup);
		return;
	}
	// Only a registry that actually consumes cleanup evidence (cancelAndWait on
	// ManagedExecutionRegistry.prototype) needs the registrar. Older registries and
	// standalone trees export the class or no class at all without that consumer.
	const registryCtor: unknown = Reflect.get(agentCore, "ManagedExecutionRegistry");
	const registryPrototype: unknown =
		typeof registryCtor === "function" ? Reflect.get(registryCtor, "prototype") : undefined;
	if (
		typeof registryPrototype === "object" &&
		registryPrototype !== null &&
		typeof Reflect.get(registryPrototype, "cancelAndWait") === "function"
	) {
		throw new Error(
			"pi: managed-execution cleanup consumer is present but registerManagedExecutionCleanup is missing; process-ownership and long-turn patches are mismatched",
		);
	}
}
/** Output limit of `structuredContent.output`, which programmatic callers such as codemode scripts receive. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: ["You can inspect PI_* environment variables for current model and session details."],
} as const;

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code. Report signal terminations as 128 + signal number;
	 * a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
			provenance?: OwnedTaskProvenance;
		},
	) => Promise<{ exitCode: number | null }>;
}

export type CleanupTermination =
	| { readonly kind: "exit" }
	| { readonly kind: "aborted" }
	| { readonly kind: "timeout"; readonly seconds: number | undefined };

/** The command result is known, but its owned tree did not prove cleanup. */
export class CleanupUnconfirmedError extends Error {
	readonly primaryExitCode: number | undefined;
	readonly termination: CleanupTermination;

	constructor(primaryExitCode: number | undefined, termination: CleanupTermination) {
		const cause =
			termination.kind === "aborted"
				? " after abort"
				: termination.kind === "timeout"
					? ` after timeout ${termination.seconds} seconds`
					: "";
		const primary = primaryExitCode === undefined ? "unknown" : String(primaryExitCode);
		super(`unconfirmed cleanup${cause}; primary exit status ${primary}`);
		this.primaryExitCode = primaryExitCode;
		this.termination = termination;
	}
}

/**
 * Timeout of the local shell backend. Its message keeps the `timeout:<seconds>` form custom operations throw.
 * `shellExit` is set when the shell itself exited before the deadline, so the tool was only still waiting
 * because background processes kept writing to the inherited stdout/stderr pipes (#11613).
 */
class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
	}
}

/** Shared process execution used by the built-in shell tools. */
export interface ShellOwnershipOptions {
	/** Resolved vendored procward binary; undefined disables wrapping. */
	readonly procwardBinary: string | undefined;
	/** Registry that tracks owned tasks for process_list/process_kill. */
	readonly registry: OwnedSession;
	/** Whether pi runs with process ownership enabled. */
	readonly enabled: boolean;
	/** Reason recorded in the registry ("bash tool", "user_bash", ...). */
	readonly purpose: string;
}

export function createLocalShellOperations(
	shellName: string,
	resolveShellConfig: () => ShellConfig,
	ownership?: ShellOwnershipOptions,
): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env, provenance }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}
			if (signal?.aborted) throw new Error("aborted");

			const transport = shellConfig.commandTransport ?? "argv";
			const commandFromStdin = transport === "stdin";
			const shellEnv = env ?? getShellEnv();
			// env transport carries the command in the environment, not argv; ownership wraps whichever form.
			const shellArgs = transport === "argv" ? [...shellConfig.args, command] : shellConfig.args;
			const spawnEnv = transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv;
			let owned: OwnedSpawn | undefined;
			if (ownership?.enabled) {
				const binary = ownership.procwardBinary ?? resolveProcwardBinary();
				if (!binary)
					throw new Error(
						"pi: process-ownership helper is missing; use --no-process-ownership or PI_NO_PROCESS_OWNERSHIP=1 to opt out",
					);
				owned = prepareOwnedSpawn(
					{
						procwardBinary: binary,
						registry: ownership.registry,
						purpose: provenance ? `${provenance.toolName} tool call ${provenance.toolCallId}` : ownership.purpose,
						provenance,
						displayCommand: transport === "argv" ? undefined : command,
					},
					shellConfig.shell,
					shellArgs,
				);
			}
			if (owned && commandFromStdin) owned.stdio[0] = "pipe";
			// spawnEnv carries the env-transport command; ownership then strips its own contract keys.
			const childEnv = { ...spawnEnv };
			if (owned) {
				for (const key of CONTRACT_ENV_KEYS) delete childEnv[key];
				delete childEnv.PI_PROCWARD_BOOTSTRAP_NONCE;
			}
			const child = owned
				? spawn(owned.command, owned.args, {
						cwd,
						env: childEnv,
						stdio: owned.stdio,
						windowsHide: true,
					})
				: spawn(shellConfig.shell, shellArgs, {
						cwd,
						detached: process.platform !== "win32",
						env: childEnv,
						stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
						windowsHide: true,
					});
			// The shell runs once spawn() returns: its run time and the deadline count from here, not from after the
			// setup below, and not the work of spawn() itself.
			const startedAt = performance.now();
			if (owned) {
				owned.finalize(child);
				if (signal && provenance) registerManagedCleanup(signal, provenance.toolCallId, owned.completion);
			}
			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}
			if (!owned && child.pid) trackDetachedChildPid(child.pid);
			let shellExitedAfterMs: number | undefined;
			const recordShellExit = () => {
				shellExitedAfterMs = performance.now() - startedAt;
			};
			let timedOut = false;
			let primaryExited = false;
			let terminationRequested: "aborted" | "timeout" | undefined;
			let exitedBeforeDeadlineAfterMs: number | undefined;
			let timeoutHandle: NodeJS.Timeout | undefined;
			if (owned) {
				void owned.primaryExit.then((code) => {
					if (code === undefined) return;
					primaryExited = true;
					recordShellExit();
					// Primary exit starts native cleanup; it is no longer ongoing foreground
					// work for the command timeout. Cleanup has its own bounded evidence wait.
					if (!timedOut && timeoutHandle) {
						clearTimeout(timeoutHandle);
						timeoutHandle = undefined;
					}
				});
			} else {
				child.once("exit", recordShellExit);
			}
			const terminate = (cause: "aborted" | "timeout") => {
				if (owned) {
					if (!primaryExited) {
						terminationRequested ??= cause;
						// Cancellation goes through the control endpoint; the owner's
						// grace/fatal-grace ladder replaces the local tree kill.
						void owned.cancel();
					}
					return;
				}
				if (child.pid) killProcessTree(child.pid);
			};
			const onAbort = () => terminate("aborted");

			try {
				// Set timeout if provided.
				if (timeoutMs !== undefined) {
					timeoutHandle = setTimeout(
						() => {
							timedOut = true;
							exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
							// Also when the shell already exited: on Unix the group kill still reaches background
							// processes holding the pipes. Windows cannot find them once the shell pid is gone.
							terminate("timeout");
						},
						timeoutMs - (performance.now() - startedAt),
					);
				}
				// Stream stdout and stderr.
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				// Handle abort signal by killing the entire process tree.
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				// Handle shell spawn errors and wait for the process to terminate without hanging
				// on inherited stdio handles held by descendants during their bounded cleanup.
				let exitCode: number | null = null;
				let waitError: unknown;
				try {
					exitCode = await waitForChildProcess(child, owned?.primaryExit);
				} catch (error) {
					waitError = error;
				}
				// X is only the primary result. A successful terminal state also needs C,
				// transport EOF and helper close; owned.completion itself is bounded after
				// cleanup starts, so this cannot confuse a slow running command with a leak.
				const completion = owned ? await owned.completion : undefined;
				// A signal-killed shell has no exit code. Use the standard shell convention so
				// callers do not mistake the termination for a successful command.
				const signalCode = child.signalCode;
				const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
				if (completion?.unconfirmed) {
					const primaryExitCode = exitCode === null ? completion.exitCode : exitCode;
					const termination: CleanupTermination =
						terminationRequested === "aborted"
							? { kind: "aborted" }
							: terminationRequested === "timeout"
								? { kind: "timeout", seconds: timeout }
								: { kind: "exit" };
					throw new CleanupUnconfirmedError(primaryExitCode, termination);
				}
				if (owned ? terminationRequested === "aborted" : signal?.aborted) {
					throw new Error("aborted");
				}
				if (owned ? terminationRequested === "timeout" : timedOut) {
					throw new ShellTimeoutError(
						timeout,
						exitedBeforeDeadlineAfterMs !== undefined
							? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
							: undefined,
					);
				}
				if (waitError) throw waitError;
				return { exitCode: resolvedExitCode };
			} finally {
				// Only the task-control transcript can confirm owned-tree cleanup.
				// PID probes and wrapper exit alone are not completion evidence.
				if (!owned && child.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	};
}

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: {
	shellPath?: string;
	ownership?: ShellOwnershipOptions;
}): BashOperations {
	return createLocalShellOperations(
		"bash",
		cacheShellConfig(() => getShellConfig(options?.shellPath)),
		options?.ownership,
	);
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
	/** Session-local ownership for the built-in local backend. */
	ownership?: ShellOwnershipOptions;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}

export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops =
		options?.operations ??
		createLocalBashOperations({ shellPath: options?.shellPath, ownership: options?.ownership });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	const ownershipNote = options?.ownership?.enabled
		? " Shell background syntax does not create persistent background work: owned descendants are reaped before the command returns."
		: "";
	return {
		name: config.name,
		label: config.label,
		description: `Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.${ownershipNote}`,
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			// Tool callers may pass a context with only cwd (SDK and tests); provenance is then unknown.
			const branch = ctx?.sessionManager?.getBranch() ?? [];
			// Anchor at this persisted call so later messages cannot replace its trigger.
			const callIndex = branch.findLastIndex(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.some((part) => part.type === "toolCall" && part.id === toolCallId),
			);
			const source = (callIndex < 0 ? branch : branch.slice(0, callIndex)).findLast(
				(entry) => entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user"),
			);
			let messageSummary: string | undefined;
			if (source?.type === "custom_message") {
				messageSummary = contentText(source.content).slice(0, 160);
			} else if (source?.type === "message" && source.message.role === "user") {
				messageSummary = contentText(source.message.content).slice(0, 160);
			}
			const provenance: OwnedTaskProvenance = {
				toolName: config.name,
				toolCallId,
				messageId: source?.id,
				messageSummary,
			};
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix });
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				// The file path is only final after closing: a write can still fail while the file flushes.
				await output.closeTempFile();
				return output.snapshot({ persistIfTruncated: true });
			};

			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, ...outputFileDetails(snapshot) };
					const file = snapshot.fullOutputFile;
					const fullOutput =
						file?.kind === "failed"
							? `Could not save the full output: ${file.error}`
							: `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			const startedAt = performance.now();

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						env: spawnContext.env,
						provenance,
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof CleanupUnconfirmedError) {
						throw new Error(appendStatus(text, err.message));
					}
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// Both facts matter: the command's real result, and that its background processes
							// were still writing output when the timeout hit (#11613).
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						throw new Error(appendStatus(text, status));
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode === null) {
					throw new Error(appendStatus(outputText, "Command terminated without an exit code"));
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				if (exitCode !== 0) {
					return {
						content: [{ type: "text", text: appendStatus(outputText, `Command exited with code ${exitCode}`) }],
						details,
						structuredContent,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: outputText }], details, structuredContent };
			} finally {
				clearUpdateTimer();
			}
		},
		...createShellRenderers(config.prompt),
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
