/**
 * Shared command execution utilities for extensions and custom tools.
 */

import { constants as bufferConstants } from "node:buffer";
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { waitForChildProcess } from "../utils/child-process.ts";
import { extensionNodeChildEnv } from "./extension-node-fallback-env.ts";
import { currentExtensionNodeFallbackAllowed } from "./extensions/node-fallback-owner.ts";
import { ownedChildEnv, prepareSessionSpawn, type SessionSpawnProvenance } from "./process-ownership.ts";
import type { OwnedCompletion, OwnedSession } from "./process-registry.ts";

const DEFAULT_EXEC_MAX_BUFFER = Math.min(256 * 1024 * 1024, bufferConstants.MAX_STRING_LENGTH);
const FORCE_KILL_DELAY_MS = 5000;

/**
 * Options for executing shell commands.
 */
export interface ExecOptions {
	/** AbortSignal to cancel the command */
	signal?: AbortSignal;
	/** Timeout in milliseconds */
	timeout?: number;
	/** Working directory */
	cwd?: string;
	/**
	 * Combined stdout/stderr byte limit; exceeding it terminates the command with `truncated: true`.
	 * Nonnegative integer up to the runtime string limit. Default: 256 MiB, capped by that limit.
	 */
	maxBuffer?: number;
}

/**
 * Result of executing a shell command.
 */
export interface ExecResult {
	stdout: string;
	stderr: string;
	/** Exit code, or 128 + signal number when a signal terminated the command (143 for SIGTERM). */
	code: number;
	/** The command was terminated by pi: timeout, abort, or output over `maxBuffer`. */
	killed: boolean;
	/** Output exceeded `maxBuffer`; stdout and stderr are incomplete and `code` is nonzero. */
	truncated: boolean;
	/** Present only when the primary result could not be paired with confirmed tree cleanup. */
	cleanup?: {
		readonly status: "unconfirmed";
		readonly primaryExitCode?: number;
	};
}

/**
 * Execute a shell command and return stdout/stderr/code.
 * Supports timeout, abort signal, and an output cap (`maxBuffer`).
 */
export async function execCommand(
	command: string,
	args: string[],
	cwd: string,
	options?: ExecOptions,
	ownership?: { registry: OwnedSession | undefined; purpose: string; provenance: SessionSpawnProvenance },
): Promise<ExecResult> {
	const maxBuffer = options?.maxBuffer ?? DEFAULT_EXEC_MAX_BUFFER;
	if (!Number.isInteger(maxBuffer) || maxBuffer < 0 || maxBuffer > bufferConstants.MAX_STRING_LENGTH) {
		throw new RangeError(`maxBuffer must be an integer between 0 and ${bufferConstants.MAX_STRING_LENGTH} bytes`);
	}

	const fallbackAllowed = currentExtensionNodeFallbackAllowed();
	const baseEnv = fallbackAllowed === undefined ? process.env : extensionNodeChildEnv(process.env, fallbackAllowed);
	const owned =
		ownership && prepareSessionSpawn(ownership.registry, command, args, ownership.purpose, ownership.provenance);
	const proc = owned
		? spawn(owned.command, owned.args, {
				cwd,
				shell: false,
				stdio: owned.stdio,
				env: ownedChildEnv(baseEnv),
			})
		: spawn(command, args, {
				cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				...(fallbackAllowed === undefined ? {} : { env: baseEnv }),
			});
	owned?.finalize(proc);

	let stdout = "";
	let stderr = "";
	// Decode across chunks: a multi-byte UTF-8 character can be split between two chunks,
	// and decoding each chunk separately would corrupt it (earendil-works/pi#11312).
	const stdoutDecoder = new StringDecoder("utf8");
	const stderrDecoder = new StringDecoder("utf8");
	let outputBytes = 0;
	let truncated = false;
	let killed = false;
	let primaryExited = false;
	let timeoutId: NodeJS.Timeout | undefined;
	let forceKillId: NodeJS.Timeout | undefined;

	if (owned) {
		void owned.primaryExit.then((code) => {
			if (code === undefined) return;
			primaryExited = true;
			// A timeout measures ongoing foreground work. Once X starts native cleanup,
			// completion evidence has its own bound instead of extending that timeout.
			if (timeoutId) {
				clearTimeout(timeoutId);
				timeoutId = undefined;
			}
		});
	}

	const killProcess = () => {
		if (killed) return;
		if (owned) {
			// Cleanup already started with the primary's own result; a late abort or
			// timeout must not rewrite that cause or start a second cancellation.
			if (primaryExited) return;
			killed = true;
			void owned.cancel();
			return;
		}
		killed = true;
		proc.kill("SIGTERM");
		forceKillId = setTimeout(() => {
			// `proc.killed` only says a signal was sent, so check whether the child actually exited.
			if (proc.exitCode === null && proc.signalCode === null) {
				proc.kill("SIGKILL");
			}
		}, FORCE_KILL_DELAY_MS);
	};

	if (options?.signal) {
		if (options.signal.aborted) {
			killProcess();
		} else {
			options.signal.addEventListener("abort", killProcess, { once: true });
		}
	}

	if (options?.timeout && options.timeout > 0) {
		timeoutId = setTimeout(killProcess, options.timeout);
	}

	// Keep only bytes within the combined cap (#11360). Close both pipes on overflow so writing
	// descendants cannot keep waitForChildProcess busy after the child exits. Pausing is not
	// enough: Node resumes the child's stdio on exit.
	const takeWithinCap = (data: Buffer): Buffer | undefined => {
		if (truncated) return undefined;
		const remaining = maxBuffer - outputBytes;
		if (data.length <= remaining) {
			outputBytes += data.length;
			return data;
		}
		truncated = true;
		proc.stdout?.destroy();
		proc.stderr?.destroy();
		killProcess();
		return remaining > 0 ? data.subarray(0, remaining) : undefined;
	};

	proc.stdout?.on("data", (data: Buffer) => {
		const chunk = takeWithinCap(data);
		if (chunk) stdout += stdoutDecoder.write(chunk);
	});

	proc.stderr?.on("data", (data: Buffer) => {
		const chunk = takeWithinCap(data);
		if (chunk) stderr += stderrDecoder.write(chunk);
	});

	let code: number | null;
	let completion: OwnedCompletion | undefined;
	try {
		// Do not hang on inherited stdio handles held open by descendants during bounded cleanup.
		code = await waitForChildProcess(proc, owned?.primaryExit);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		// Child-process errors (e.g. ENOENT) are failed executions, not host failures.
		code = 1;
		if (!stderr) stderr = error.message;
	} finally {
		clearTimeout(timeoutId);
		clearTimeout(forceKillId);
		options?.signal?.removeEventListener("abort", killProcess);
		// X is not tree completion. Always pair the primary result with C, control EOF
		// and helper close; the owned transcript bounds this wait after cleanup starts.
		if (owned) completion = await owned.completion;
	}

	// On truncation, discard any incomplete UTF-8 suffix buffered by either decoder.
	// Flushing it would append a replacement character that was not in the accepted output.
	if (!truncated) {
		stdout += stdoutDecoder.end();
		stderr += stderrDecoder.end();
	}

	// A signal-killed command has no exit code. Use the shell convention, as the bash tool does, so a
	// timeout, an abort or a crash does not read as success (#12088).
	const exitCode = code ?? (proc.signalCode ? 128 + (osConstants.signals[proc.signalCode] ?? 0) : 1);
	const unconfirmed = completion?.unconfirmed === true;
	const primaryExitCode = completion?.exitCode;
	return {
		stdout,
		stderr,
		// A truncated or cleanup-unconfirmed result must never read as success. Keep a
		// meaningful nonzero primary code; otherwise report the execution failure as 1.
		code: (truncated || unconfirmed) && exitCode === 0 ? 1 : exitCode,
		killed,
		truncated,
		...(unconfirmed
			? {
					cleanup: {
						status: "unconfirmed" as const,
						...(primaryExitCode === undefined ? {} : { primaryExitCode }),
					},
				}
			: {}),
	};
}
