/** Host ownership for every tool call. Plugins do not register or call into this module. */

import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess, type spawnSync } from "node:child_process";
import { resolveProcwardBinary } from "../config.ts";
import { CONTRACT_ENV_KEYS } from "../utils/managed-child.ts";
import { killProcessTree } from "../utils/shell.ts";
import type { OwnedSession, OwnedTaskProvenance } from "./process-registry.ts";
import type { OwnedSpawn } from "./tools/owned-exec.ts";
import { prepareOwnedSpawn } from "./tools/owned-exec.ts";

const MISSING_HELPER =
	"pi: process-ownership helper is missing; use --no-process-ownership or PI_NO_PROCESS_OWNERSHIP=1 to opt out";

const STRIPPED_ENV = new Set<string>([...CONTRACT_ENV_KEYS, "PI_PROCWARD_BOOTSTRAP_NONCE"]);

/** Attached to a child the host wrapped. Built-in shells read it; plugins do not. */
export const ownedSpawnKey: unique symbol = Symbol("pi.toolProcessOwnership");

interface SpawnNote {
	readonly provenance?: OwnedTaskProvenance;
	readonly displayCommand?: string;
}

interface ToolProcessScope {
	readonly registry: OwnedSession;
	readonly provenance?: OwnedTaskProvenance;
	readonly signal?: AbortSignal;
	/** Explicit helper for the compatibility `ownership` entry; default resolves config. */
	readonly procwardBinary?: string;
	/** Legacy purpose from the compatibility `ownership` entry; used when no provenance exists. */
	readonly purpose?: string;
	closed: boolean;
	spawnNote: SpawnNote | undefined;
	readonly tasks: Set<OwnedSpawn>;
	readonly groupPids: Set<number>;
	readonly candidates?: Map<OwnedSpawn, { child: ChildProcess; independent: boolean; unreferenced: boolean }>;
}

interface NormalizedSpawnOptions {
	file: string;
	args: string[];
	stdio: unknown;
	detached?: boolean;
	envPairs?: string[];
	windowsVerbatimArguments?: boolean;
}

/**
 * stdio forms `spawn` accepts: an array, a shorthand string (`"ignore"`, `"pipe"`,
 * `"inherit"`), or omitted. Wrapped spawns append the control pipe, so the shorthand
 * becomes an explicit array first; the same list also decides the ipc case.
 */
function stdioList(stdio: unknown): unknown[] | undefined {
	if (stdio === undefined || stdio === null) return ["pipe", "pipe", "pipe"];
	if (Array.isArray(stdio)) {
		// Node supplies pipes for omitted standard streams. Reserve those slots before adding the control fd.
		if (stdio.length < 3) return [stdio[0], stdio[1], stdio[2]];
		return stdio;
	}
	if (typeof stdio === "string") return [stdio, stdio, stdio];
	return undefined;
}

type SyncSpawn = (options: NormalizedSpawnOptions) => ReturnType<typeof spawnSync>;

const scopes = new AsyncLocalStorage<ToolProcessScope>();
let installed = false;

/**
 * Record the shell command text and provenance for the next spawn in the current scope.
 * Built-in shells call this so `process_list` keeps the command the model sent.
 */
export function noteOwnedSpawnContext(note: SpawnNote): void {
	const scope = scopes.getStore();
	if (scope) scope.spawnNote = note;
}

/** The ownership attachment the host put on this child, when this spawn was wrapped. */
export function ownedSpawnOf(child: ChildProcess): OwnedSpawn | undefined {
	return (child as ChildProcess & { [ownedSpawnKey]?: OwnedSpawn })[ownedSpawnKey];
}

/**
 * Run `fn` as one ownership scope. Child processes it spawns belong to `registry`
 * until `fn` settles, `signal` aborts, or the session closes the registry.
 * A missing registry (ownership off) runs `fn` with no hook.
 */
export async function runWithToolProcessScope<T>(
	registry: OwnedSession | undefined,
	meta: {
		provenance?: OwnedTaskProvenance;
		signal?: AbortSignal;
		procwardBinary?: string;
		purpose?: string;
		allowBackground?: (result: T) => boolean;
	},
	fn: () => Promise<T>,
): Promise<T> {
	if (!registry) return fn();
	installHook();
	const scope: ToolProcessScope = {
		registry,
		provenance: meta.provenance,
		signal: meta.signal,
		procwardBinary: meta.procwardBinary,
		purpose: meta.purpose,
		closed: false,
		spawnNote: undefined,
		tasks: new Set(),
		groupPids: new Set(),
		candidates: meta.allowBackground ? new Map() : undefined,
	};
	const onAbort = () => {
		void cancelScope(scope);
	};
	if (meta.signal?.aborted) void cancelScope(scope);
	else meta.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const result = await scopes.run(scope, fn);
		if (!scope.closed && scope.candidates && scope.provenance && meta.allowBackground?.(result)) {
			// Session tracking already started before spawn. Release only this call's cleanup claim.
			for (const [owned, { child, independent, unreferenced }] of scope.candidates) {
				if (scope.closed || !(independent || unreferenced) || !owned.canAdopt) continue;
				if (child.exitCode !== null || child.signalCode !== null || child.killed) continue;
				if (registry.adoptBackgroundProcess(scope.provenance, owned)) scope.tasks.delete(owned);
			}
		}
		return result;
	} finally {
		scope.candidates?.clear();
		scope.closed = true;
		meta.signal?.removeEventListener("abort", onAbort);
		await cancelScope(scope);
	}
}

function cancelScope(scope: ToolProcessScope): Promise<void> {
	// Abort is terminal for this scope: spawns that finish later must not outlive it.
	scope.closed = true;
	for (const pid of scope.groupPids) killProcessTree(pid);
	scope.groupPids.clear();
	const tasks = [...scope.tasks];
	return Promise.all(
		tasks.map((task) =>
			task.cancel().then(
				() => undefined,
				() => undefined,
			),
		),
	).then(() => undefined);
}

// Node's public types hide this method. Every async child_process entry calls it.
type InternalChildProcess = ChildProcess & { spawn: (this: ChildProcess, options: unknown) => unknown };

function installHook(): void {
	if (installed) return;
	installed = true;
	const prototype = ChildProcess.prototype as InternalChildProcess;
	const original = prototype.spawn;
	prototype.spawn = function (this: ChildProcess, options: unknown) {
		const decision = adoptAsync(options);
		if (decision.kind === "passthrough") return original.call(this, options);
		if (decision.kind === "group") {
			const result = original.call(this, options);
			this.once("spawn", () => {
				if (this.pid === undefined) return;
				if (decision.scope.closed) killProcessTree(this.pid);
				else decision.scope.groupPids.add(this.pid);
			});
			this.once("exit", () => {
				if (this.pid !== undefined) decision.scope.groupPids.delete(this.pid);
			});
			return result;
		}
		const owned = decision.owned;
		try {
			const result = original.call(this, options);
			Object.defineProperty(this, ownedSpawnKey, { value: owned, enumerable: false });
			owned.finalize(this);
			if (decision.scope.closed) void owned.cancel();
			else if (decision.scope.candidates) {
				const candidate = { child: this, independent: decision.independent, unreferenced: false };
				decision.scope.candidates.set(owned, candidate);
				const { ref, unref } = this;
				this.unref = function () {
					unref.call(this);
					candidate.unreferenced = true;
				};
				this.ref = function () {
					ref.call(this);
					candidate.unreferenced = false;
				};
			}
			return result;
		} catch (error) {
			owned.finalize(this);
			throw error;
		}
	};

	// Node's sync APIs (including `import { spawnSync }`) call this binding.
	// The ESM namespace exports are frozen, so replacing `child_process.spawnSync` misses them.
	const binding = syncSpawnBinding();
	if (!binding) {
		if (process.env.PI_DEBUG_OWNER_HOOK === "1") console.error("no sync binding");
		return;
	}
	if (process.env.PI_DEBUG_OWNER_HOOK === "1") console.error("patched sync binding");
	const originalSync = binding.spawn;
	binding.spawn = (options) => {
		if (process.env.PI_DEBUG_OWNER_HOOK === "1") console.error("sync binding hit");
		adoptSync(options);
		return originalSync(options);
	};
}

type AsyncDecision =
	| { kind: "passthrough" }
	| { kind: "group"; scope: ToolProcessScope }
	| { kind: "owned"; scope: ToolProcessScope; owned: OwnedSpawn; independent: boolean };

function independentStream(entry: unknown): boolean {
	return entry === "ignore" || (typeof entry === "number" && entry > 2);
}

function adoptAsync(options: unknown): AsyncDecision {
	const scope = scopes.getStore();
	if (!scope || !isNormalized(options)) return { kind: "passthrough" };
	const stdio = stdioList(options.stdio);
	if (!stdio) return { kind: "passthrough" };
	if (hasIpc(stdio)) return { kind: "group", scope };
	// wrapCommand changes detached and appends the host's control pipe.
	const independent =
		options.detached === true &&
		independentStream(stdio[0]) &&
		independentStream(stdio[1]) &&
		independentStream(stdio[2]);
	const owned = wrapCommand(scope, options, stdio, true);
	if (!owned) return { kind: "passthrough" };
	scope.tasks.add(owned);
	return { kind: "owned", scope, owned, independent };
}

function adoptSync(options: unknown): void {
	const scope = scopes.getStore();
	if (!scope || !isNormalized(options)) return;
	const stdio = stdioList(options.stdio);
	if (!stdio || hasIpc(stdio)) return;
	wrapCommand(scope, options, stdio, false);
}

function wrapCommand(
	scope: ToolProcessScope,
	options: NormalizedSpawnOptions,
	stdio: unknown[],
	taskMode: boolean,
): OwnedSpawn | undefined {
	const binary = requireBinary(scope.procwardBinary);
	if (isSupervisor(options.file, binary)) return undefined;
	const payload = commandArgs(options);
	const note = scope.spawnNote;
	scope.spawnNote = undefined;
	const provenance = note?.provenance ?? scope.provenance;
	stripEnvPairs(options);
	options.detached = false;
	options.windowsVerbatimArguments = false;
	if (!taskMode) {
		options.file = binary;
		options.args = [binary, "run", "--quiet", "--", payload.command, ...payload.args];
		return undefined;
	}
	const controlFd = stdio.length;
	const owned = prepareOwnedSpawn(
		{
			procwardBinary: binary,
			registry: scope.registry,
			purpose: provenance
				? `${provenance.toolName} tool call ${provenance.toolCallId}`
				: (scope.purpose ?? "tool process"),
			provenance,
			displayCommand: note?.displayCommand,
			controlFd,
		},
		payload.command,
		payload.args,
	);
	if (!owned) return undefined;
	options.file = owned.command;
	options.args = [owned.command, ...owned.args];
	options.stdio = [...stdio, "pipe"];
	return owned;
}

function requireBinary(explicit?: string): string {
	const binary = explicit ?? resolveProcwardBinary();
	if (!binary) throw new Error(MISSING_HELPER);
	return binary;
}

function isSupervisor(file: string, binary: string): boolean {
	if (file === binary) return true;
	const base = file.replace(/\\/g, "/").split("/").at(-1)?.toLowerCase();
	return base === "taskkill" || base === "taskkill.exe";
}

function commandArgs(options: NormalizedSpawnOptions): { command: string; args: string[] } {
	// Node puts argv0 at args[0] in the internal spawn options, even with a custom `argv0`.
	return { command: options.file, args: options.args.slice(1) };
}

function stripEnvPairs(options: NormalizedSpawnOptions): void {
	if (!options.envPairs) return;
	options.envPairs = options.envPairs.filter((pair) => {
		const eq = pair.indexOf("=");
		const key = eq === -1 ? pair : pair.slice(0, eq);
		return !STRIPPED_ENV.has(key);
	});
}

function hasIpc(stdio: unknown[]): boolean {
	return stdio.some((entry) => entry === "ipc");
}

function isNormalized(options: unknown): options is NormalizedSpawnOptions {
	if (typeof options !== "object" || options === null) return false;
	const record = options as Record<string, unknown>;
	return typeof record.file === "string" && Array.isArray(record.args);
}

function syncSpawnBinding(): { spawn: SyncSpawn } | undefined {
	const bind = (process as unknown as { binding?: (name: string) => { spawn?: SyncSpawn } }).binding;
	if (!bind) return undefined;
	try {
		const value = bind("spawn_sync");
		if (typeof value?.spawn !== "function") return undefined;
		// Return the binding object itself: `installHook` assigns on the returned object.
		return value as { spawn: SyncSpawn };
	} catch {
		return undefined;
	}
}
