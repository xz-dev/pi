/** Per-task procward control. Native lifecycle tests run in procward's VM runner. */
import type { ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";
import {
	assertSessionProcessesOpen,
	type OwnedCompletion,
	type OwnedSession,
	type OwnedTask,
	type OwnedTaskProvenance,
	trackSessionSpawn,
} from "../process-registry.ts";

export type { OwnedCompletion } from "../process-registry.ts";

const CANCEL_REQUEST = "PROCWARD/1 CANCEL\n";
const REAP_CONFIRMATION_DEADLINE_MS = 15_000;

export interface OwnedExecOptions {
	readonly procwardBinary: string | undefined;
	readonly registry: OwnedSession;
	readonly purpose: string;
	readonly provenance?: OwnedTaskProvenance;
	/** Command text for tasks whose argv carries only a shell wrapper. */
	readonly displayCommand?: string;
	/** Index of the duplex control pipe. The fixed `stdio` tuple uses 3. */
	readonly controlFd?: number;
}

export interface OwnedSpawn {
	readonly command: string;
	readonly args: string[];
	readonly stdio: ["ignore" | "pipe", "pipe", "pipe", "pipe"];
	readonly ready: Promise<OwnedTask | undefined>;
	/** Direct-runtime command result, independently of later C + EOF; completion keeps full native X. */
	readonly primaryExit: Promise<number | undefined>;
	readonly canAdopt: boolean;
	/** Attach the spawned child's duplex control endpoint at `controlFd`. */
	finalize(child: ChildProcess): void;
	readonly controlFd: number;
	readonly completion: Promise<OwnedCompletion>;
	cancel(): Promise<OwnedCompletion>;
}

export function prepareOwnedSpawn(options: OwnedExecOptions, command: string, args: string[]): OwnedSpawn | undefined {
	if (options.procwardBinary === undefined) return undefined;
	assertSessionProcessesOpen(options.registry);
	const controlFd = options.controlFd ?? 3;
	let control: Duplex | undefined;
	let task: OwnedTask | undefined;
	let record = "";
	let scope: OwnedCompletion["scope"];
	let exitCode: number | undefined;
	let started = false;
	let primaryReported = false;
	let cleanupReported = false;
	let transportEnded = false;
	let childClosed = false;
	let invalid = false;
	let settled = false;
	let cancellationRequested = false;
	let cancellationSent = false;
	let reapTimer: NodeJS.Timeout | undefined;
	let resolveCompletion: (value: OwnedCompletion) => void = () => {};
	const completion = new Promise<OwnedCompletion>((resolve) => {
		resolveCompletion = resolve;
	});
	let resolveReady: (value: OwnedTask | undefined) => void = () => {};
	const ready = new Promise<OwnedTask | undefined>((resolve) => {
		let settledReady = false;
		resolveReady = (value) => {
			if (settledReady) return;
			settledReady = true;
			resolve(value);
		};
	});
	let resolvePrimary: (value: number | undefined) => void = () => {};
	const primaryExit = new Promise<number | undefined>((resolve) => {
		let settledPrimary = false;
		resolvePrimary = (code) => {
			if (settledPrimary) return;
			settledPrimary = true;
			// Bun Windows exposes the low byte; its direct-launch differential
			// gate must catch runtime changes. Keep native X/completion intact.
			resolve(code !== undefined && process.platform === "win32" && process.versions.bun ? code & 0xff : code);
		};
	});

	const markReaping = () => {
		if (task?.status === "running") task.status = "reaping";
	};
	const armReapDeadline = () => {
		reapTimer ??= setTimeout(() => {
			invalid = true;
			resolveReady(task);
			if (!primaryReported) resolvePrimary(undefined);
			control?.destroy();
			settle(true);
		}, REAP_CONFIRMATION_DEADLINE_MS);
	};
	const confirmed = () => !invalid && started && primaryReported && cleanupReported && transportEnded && childClosed;
	const settle = (expired = false) => {
		if (settled || (!expired && (!childClosed || (!invalid && !transportEnded)))) return;
		settled = true;
		if (reapTimer) clearTimeout(reapTimer);
		const unconfirmed = !confirmed();
		resolveReady(task);
		if (!primaryReported) resolvePrimary(undefined);
		if (task) options.registry.settle(task.id, { unconfirmed });
		resolveCompletion({ exitCode, scope, unconfirmed });
	};
	const invalidate = () => {
		if (invalid) return;
		invalid = true;
		resolveReady(task);
		if (!primaryReported) resolvePrimary(undefined);
		control?.destroy();
		armReapDeadline();
		settle();
	};
	const sendCancellation = () => {
		// Send CANCEL even before S so a peer that never emits S still gets cancellation.
		// Real procward answers an early CANCEL with an E record (unconfirmed); that is
		// preferable to waiting for the reap deadline with no signal sent.
		if (!control || cancellationSent || transportEnded || invalid || settled) return;
		cancellationSent = true;
		control.write(CANCEL_REQUEST, (error) => {
			if (error) invalidate();
		});
	};
	const cancel = () => {
		if (!settled) {
			cancellationRequested = true;
			markReaping();
			armReapDeadline();
			sendCancellation();
		}
		return completion;
	};

	const owned: OwnedSpawn = {
		get canAdopt() {
			return !primaryReported && !cancellationRequested && !childClosed && !invalid && !settled;
		},
		command: options.procwardBinary,
		// Default primary-exit cleanup starts at X. --quiet suppresses only the routine
		// Linux cgroup-fallback notice; user stderr and fatal diagnostics pass through.
		args: ["run", "--quiet", "--control-fd", String(controlFd), "--", command, ...args],
		controlFd,
		// libuv's Unix UV_CREATE_PIPE uses socketpair(SOCK_STREAM). Extra
		// stdio pipes are duplex; no listener, socket path or retained peer is
		// needed. See Node deps/uv/src/unix/process.c: uv__process_init_stdio.
		// On Windows this is the child's CRT descriptor, not a HANDLE. Native
		// duplicates its underlying HANDLE privately and closes the CRT source.
		stdio: ["ignore", "pipe", "pipe", "pipe"],
		ready,
		primaryExit,
		completion,
		cancel,
		finalize(child) {
			child.once("error", () => invalidate());
			child.once("close", () => {
				childClosed = true;
				// Bun on Windows can report process close before fd 3 has drained.
				if (!transportEnded && !invalid) armReapDeadline();
				settle();
			});
			const endpoint = child.stdio[controlFd];
			if (!(endpoint instanceof Duplex) || child.pid === undefined) {
				invalidate();
				return;
			}
			control = endpoint;
			const accept = (line: string) => {
				if (invalid) return;
				if (cleanupReported) {
					invalidate();
					return;
				}
				const startedRecord = /^PROCWARD\/1 S ([1-9][0-9]*) (kernel|best-effort)$/.exec(line);
				if (startedRecord && !started && Number(startedRecord[1]) === child.pid) {
					started = true;
					scope = startedRecord[2] === "kernel" ? "kernel" : "best-effort";
					task = options.registry.register({
						command: options.displayCommand ?? [command, ...args].join(" "),
						purpose: options.purpose,
						provenance: options.provenance,
						procwardPid: child.pid!,
						cancel,
					});
					if (cancellationRequested) markReaping();
					resolveReady(task);
					return;
				}
				const primary = /^PROCWARD\/1 X (0|[1-9][0-9]*)$/.exec(line);
				if (primary && started && !primaryReported && scope !== undefined && Number(primary[1]) <= 0xffff_ffff) {
					primaryReported = true;
					exitCode = Number(primary[1]);
					markReaping();
					armReapDeadline();
					resolvePrimary(exitCode);
					return;
				}
				if (started && primaryReported && scope !== undefined && line === `PROCWARD/1 C ${scope}`) {
					cleanupReported = true;
					return;
				}
				invalidate();
			};
			endpoint.on("data", (chunk: Buffer) => {
				for (const byte of chunk) {
					if (invalid) return;
					if (byte === 10) {
						accept(record);
						record = "";
					} else if (byte < 32 || byte > 126 || record.length >= 255) {
						invalidate();
					} else {
						record += String.fromCharCode(byte);
					}
				}
			});
			endpoint.once("end", () => {
				transportEnded = true;
				if (record.length !== 0 || !cleanupReported) invalidate();
				else armReapDeadline();
				settle();
			});
			endpoint.once("close", () => {
				if (!transportEnded) invalidate();
				settle();
			});
			endpoint.once("error", () => invalidate());
			if (cancellationRequested) sendCancellation();
		},
	};
	trackSessionSpawn(options.registry, owned);
	return owned;
}
