import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";
import { consumeAndObserveManagedContract, observeOwnerLoss } from "../src/utils/managed-child.ts";

const captured = vi.hoisted(() => ({
	source: "",
	data: undefined as unknown,
	listeners: new Map<string, (value?: unknown) => void>(),
	delegateDelayMs: undefined as number | undefined,
	delegateWorker: undefined as { terminate(): Promise<number> } | undefined,
}));
vi.mock("node:worker_threads", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:worker_threads")>();
	return {
		...actual,
		Worker: class {
			private real?: InstanceType<typeof actual.Worker>;
			constructor(url: URL, options: { workerData: unknown; resourceLimits?: unknown }) {
				captured.source = Buffer.from(url.href.split(",")[1], "base64").toString();
				captured.data = options.workerData;
				captured.listeners.clear();
				if (captured.delegateDelayMs !== undefined) {
					const delayMs = captured.delegateDelayMs;
					const wrapper = `import { workerData } from "node:worker_threads"; setTimeout(() => { import(${JSON.stringify(url.href)}); }, ${delayMs});`;
					this.real = new actual.Worker(
						new URL(`data:text/javascript;base64,${Buffer.from(wrapper).toString("base64")}`),
						{ workerData: options.workerData },
					);
					captured.delegateWorker = this.real;
				}
			}
			on(event: string, callback: (value?: unknown) => void) {
				captured.listeners.set(event, callback);
				this.real?.on(event, callback as (...args: unknown[]) => void);
				return this;
			}
			once(event: string, callback: (value?: unknown) => void) {
				captured.listeners.set(event, callback);
				this.real?.once(event, callback as (...args: unknown[]) => void);
				return this;
			}
			unref() {
				this.real?.unref();
			}
			terminate() {
				return this.real ? this.real.terminate() : Promise.resolve(0);
			}
		},
	};
});
afterEach(async () => {
	captured.delegateDelayMs = undefined;
	await captured.delegateWorker?.terminate();
	captured.delegateWorker = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("the actual worker program arms its absolute seven-second timer before notification, only on first loss", () => {
	vi.useFakeTimers();
	const observer = observeOwnerLoss({ ownerPid: 200, launchId: "a".repeat(32), lifecycleFd: 7 }, vi.fn());
	let pipe: EventEmitter | undefined;
	let clock = 50;
	const timer = vi.spyOn(globalThis, "setTimeout");
	const kill = vi.fn();
	const postMessage = vi.fn();
	// Execute the production worker body with controlled transport and clocks, not a second implementation.
	runInNewContext(captured.source.replace(/^import .*;\n/gm, ""), {
		workerData: captured.data,
		parentPort: Object.assign(new EventEmitter(), { postMessage }),
		Socket: class extends EventEmitter {
			constructor() {
				super();
				pipe = this;
			}
		},
		process: { versions: {}, kill },
		performance: {
			timeOrigin: 1000,
			now: () => {
				const value = clock;
				clock += 25;
				return value;
			},
		},
		BigInt64Array,
		Uint8Array,
		Atomics,
		Buffer,
		setTimeout,
	});
	expect(timer).not.toHaveBeenCalled();
	expect(observer.observedAt).toBeUndefined();
	pipe!.emit("data", Buffer.from(`PROCWARD/1 OWNER-LOSS ${"a".repeat(32)}\n`));
	expect(observer.observedAt).toBe(1050);
	// 25ms elapsed between first observation and timer scheduling; it is not granted again.
	expect(timer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 6975);
	expect(postMessage).toHaveBeenCalledExactlyOnceWith("owner-loss");
	expect(timer.mock.invocationCallOrder[0]).toBeLessThan(postMessage.mock.invocationCallOrder[0]);
	clock = 3000;
	pipe!.emit("data", Buffer.from(`PROCWARD/1 OWNER-LOSS ${"a".repeat(32)}\n`));
	pipe!.emit("end");
	expect(observer.observedAt).toBe(1050);
	expect(timer).toHaveBeenCalledTimes(1);
	expect(postMessage).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(6974);
	expect(kill).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(kill).toHaveBeenCalledExactlyOnceWith(process.pid, "SIGKILL");
});

test("worker failure notifies once and fails closed, without claiming a dead-worker watchdog", () => {
	const onLoss = vi.fn();
	const observer = observeOwnerLoss({ ownerPid: 200, launchId: "a".repeat(32), lifecycleFd: 7 }, onLoss);
	captured.listeners.get("error")!(new Error("worker failed"));
	const first = observer.observedAt;
	captured.listeners.get("exit")!(1);
	expect(first).toBeDefined();
	expect(observer.observedAt).toBe(first);
	expect(onLoss).toHaveBeenCalledExactlyOnceWith("worker-error", first);
	const intentional = vi.fn();
	const stopped = observeOwnerLoss({ ownerPid: 200, launchId: "a".repeat(32), lifecycleFd: 7 }, intentional);
	stopped.stop();
	captured.listeners.get("exit")!(0);
	expect(intentional).not.toHaveBeenCalled();
});

test.skipIf(process.platform === "win32")(
	"delayed observer startup (>2s) delivers queued READY via handshake without false timeout, and silent pipe still fails after 2s",
	async () => {
		const { spawn } = await import("node:child_process");
		const { closeSync, constants, mkdtempSync, openSync, rmSync, writeSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const dir = mkdtempSync(join(tmpdir(), "pi-delayed-worker-"));
		const fifo = join(dir, "lifecycle");
		const makeFifo = spawn("mkfifo", [fifo]);
		await new Promise<void>((resolve, reject) => {
			makeFifo.once("error", reject);
			makeFifo.once("close", (c) => (c === 0 ? resolve() : reject(new Error(`mkfifo: ${c}`))));
		});
		const rw = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
		const launch = "c".repeat(32);
		Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
		try {
			// Verify queued READY succeeds even when worker boot exceeds 2000ms.
			const readyLine = `PROCWARD/1 READY ${process.ppid} ${process.pid} parent ${launch}\n`;
			writeSync(rw, readyLine);
			captured.delegateDelayMs = 2200;
			// Temporarily redirect fd 3 expectation using the opened rw descriptor number.
			const startValid = performance.now();
			const observer = consumeAndObserveManagedContract(
				{ protocol: "1", ownerPid: String(process.ppid), contractId: launch, lifecycleFd: String(rw) },
				process.pid,
				process.ppid,
				() => {},
			);
			const validElapsed = performance.now() - startValid;
			observer.stop();
			await captured.delegateWorker?.terminate();
			captured.delegateWorker = undefined;
			expect(validElapsed).toBeGreaterThanOrEqual(2100);

			// Verify silent pipe still fails with READY startup deadline ~2s after worker attach.
			const fifo2 = join(dir, "silent");
			const makeFifo2 = spawn("mkfifo", [fifo2]);
			await new Promise<void>((resolve, reject) => {
				makeFifo2.once("error", reject);
				makeFifo2.once("close", (c) => (c === 0 ? resolve() : reject(new Error(`mkfifo: ${c}`))));
			});
			const rw2 = openSync(fifo2, constants.O_RDWR | constants.O_NONBLOCK);
			try {
				captured.delegateDelayMs = 300;
				const startSilent = performance.now();
				expect(() =>
					consumeAndObserveManagedContract(
						{ protocol: "1", ownerPid: String(process.ppid), contractId: launch, lifecycleFd: String(rw2) },
						process.pid,
						process.ppid,
						() => {},
					),
				).toThrow("procward: READY startup deadline exceeded");
				const silentElapsed = performance.now() - startSilent;
				expect(silentElapsed).toBeGreaterThanOrEqual(2200);
				expect(silentElapsed).toBeLessThan(3200);
			} finally {
				try {
					closeSync(rw2);
				} catch {}
			}
		} finally {
			Object.defineProperty(process, "platform", originalPlatform);
			try {
				closeSync(rw);
			} catch {}
			rmSync(dir, { recursive: true, force: true });
		}
	},
	10_000,
);

test.skipIf(process.platform === "win32")(
	"empty READY record on non-fdinfo platform fails with expected READY record instead of timing out",
	async () => {
		const { spawn } = await import("node:child_process");
		const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "pi-ready-empty-"));
		const launch = "d".repeat(32);
		const moduleUrl = new URL("../src/utils/managed-child.ts", import.meta.url).href;
		const script = join(dir, "empty.mjs");
		writeFileSync(
			script,
			`
import { consumeAndObserveManagedContract } from ${JSON.stringify(moduleUrl)};
Object.defineProperty(process, "platform", { value: "freebsd" });
const start = performance.now();
try {
	consumeAndObserveManagedContract(
		{ protocol: "1", ownerPid: String(process.ppid), contractId: ${JSON.stringify(launch)}, lifecycleFd: "3" },
		process.pid,
		process.ppid,
		() => {},
	);
	console.log(JSON.stringify({ ok: true }));
} catch (error) {
	console.log(JSON.stringify({ error: error.message, elapsed: Math.round(performance.now() - start) }));
	process.exit(2);
}
`,
		);
		try {
			const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
			const stdout = child.stdout;
			const stderr = child.stderr;
			if (!stdout || !stderr) throw new Error("child pipes missing");
			let out = "";
			let err = "";
			stdout.on("data", (d) => {
				out += d;
			});
			stderr.on("data", (d) => {
				err += d;
			});
			(child.stdio[3] as import("node:stream").Duplex).write("\n");
			const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
			expect(code, out + err).toBe(2);
			const result = JSON.parse(out) as { error: string; elapsed: number };
			expect(result.error).toBe("procward: expected READY record");
			expect(result.elapsed).toBeLessThan(1500);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
