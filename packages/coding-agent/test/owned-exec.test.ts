import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { execCommand } from "../src/core/exec.ts";
import { createProcessRegistry } from "../src/core/process-registry.ts";
import { runWithToolProcessScope } from "../src/core/tool-process-scope.ts";
import { createBashToolDefinition, createLocalBashOperations } from "../src/core/tools/bash.ts";
import { prepareOwnedSpawn } from "../src/core/tools/owned-exec.ts";
import { waitForChildProcess } from "../src/utils/child-process.ts";

// Node-only protocol peers: no native procward execution or tree killing on
// the host. Native task lifecycle checks run in procward's disposable VMs.
const children: ChildProcess[] = [];
const directories: string[] = [];
afterEach(() => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function fixture(transcript: string, waitForCancel = false, primaryBeforeCancel?: number, holdAfterEndMs = 0) {
	const registry = createProcessRegistry();
	const owned = prepareOwnedSpawn(
		{ procwardBinary: "/unused-native-helper", registry, purpose: "protocol fixture" },
		"command",
		["argument"],
	);
	if (!owned) throw new Error("expected an ownership control channel");
	const script = `
const { Socket } = require("node:net");
const channel = new Socket({ fd: 3 });
channel.on("error", () => process.exit(1));
const payload = ${JSON.stringify(transcript)}.replaceAll("{pid}", String(process.pid));
if (${waitForCancel}) {
 channel.write("PROCWARD/1 S " + process.pid + " kernel\\n" + ${JSON.stringify(primaryBeforeCancel === undefined ? "" : `PROCWARD/1 X ${primaryBeforeCancel}\n`)});
 let request = "";
 channel.on("data", bytes => {
  request += bytes.toString();
  if (request.includes("\\n")) {
   channel.end(request === "PROCWARD/1 CANCEL\\n" ? payload : "PROCWARD/1 E 125\\n");
  }
 });
} else {
 if (${holdAfterEndMs}) {
  channel.end(payload, () => setTimeout(() => process.exit(0), ${holdAfterEndMs}));
 } else {
  channel.end(payload);
 }
}
`;
	const child = spawn(process.execPath, ["-e", script], { stdio: owned.stdio });
	children.push(child);
	owned.finalize(child);
	return { owned, registry, child };
}

describe.skipIf(process.platform === "win32")("procward task control adapter", () => {
	test("confirms exactly S, X, C and transport EOF", async () => {
		const { owned, registry } = fixture("PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 7\nPROCWARD/1 C kernel\n");
		expect(await owned.ready).toMatchObject({ purpose: "protocol fixture" });
		expect(await owned.primaryExit).toBe(7);
		expect(await owned.completion).toEqual({ exitCode: 7, scope: "kernel", unconfirmed: false });
		expect(registry.list()).toEqual([]);
	});

	test("C and transport EOF still wait for helper close before removal", async () => {
		const { owned, registry, child } = fixture(
			"PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\nPROCWARD/1 C kernel\n",
			false,
			undefined,
			150,
		);
		expect(await owned.primaryExit).toBe(0);
		await sleep(30);
		expect(child.exitCode).toBeNull();
		expect(registry.list()).toMatchObject([{ status: "reaping" }]);
		expect(await owned.completion).toEqual({ exitCode: 0, scope: "kernel", unconfirmed: false });
		expect(registry.list()).toEqual([]);
	});

	test("helper close alone does not settle cancellation before cleanup and control EOF", async () => {
		const { owned, registry, child } = fixture("PROCWARD/1 C kernel\n", true, 7);
		expect(await owned.primaryExit).toBe(7);
		const cancellation = owned.cancel();
		// Reproduce Bun Windows' native ordering before the peer answers CANCEL.
		child.emit("close", 7, null);
		expect(await cancellation).toEqual({ exitCode: 7, scope: "kernel", unconfirmed: false });
		expect(registry.list()).toEqual([]);
	});

	test("missing completion evidence is bounded after X", async () => {
		vi.useFakeTimers();
		try {
			const { owned, registry } = fixture("PROCWARD/1 C kernel\n", true, 0);
			expect(await owned.primaryExit).toBe(0);
			let completed = false;
			void owned.completion.then(() => {
				completed = true;
			});
			await vi.advanceTimersByTimeAsync(14_999);
			expect(completed).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(await owned.completion).toEqual({ exitCode: 0, scope: "kernel", unconfirmed: true });
			expect(registry.list()).toMatchObject([{ status: "unconfirmed" }]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("returns the primary result at X while the task is reaping, not background", async () => {
		const { owned, registry, child } = fixture("PROCWARD/1 C kernel\n", true, 7);
		expect(owned.args).toEqual(["run", "--quiet", "--control-fd", "3", "--", "command", "argument"]);
		const result = await waitForChildProcess(child, owned.primaryExit);
		expect(result).toBe(7);
		expect(child.exitCode).toBeNull();
		expect(registry.list()).toMatchObject([{ status: "reaping" }]);
		expect(await owned.cancel()).toEqual({ exitCode: 7, scope: "kernel", unconfirmed: false });
		expect(registry.list()).toEqual([]);
	});

	test("cancel sends the bounded request and is idempotent", async () => {
		const { owned } = fixture("PROCWARD/1 X 143\nPROCWARD/1 C kernel\n", true);
		expect(await owned.ready).toMatchObject({ status: "running" });
		const first = owned.cancel();
		expect(owned.cancel()).toBe(first);
		expect(await first).toEqual({ exitCode: 143, scope: "kernel", unconfirmed: false });
	});

	test("registry cancellation uses the same control request", async () => {
		const { owned } = fixture("PROCWARD/1 X 143\nPROCWARD/1 C kernel\n", true);
		const task = await owned.ready;
		if (!task) throw new Error("task did not register");
		task.cancel();
		expect(await owned.completion).toEqual({ exitCode: 143, scope: "kernel", unconfirmed: false });
	});

	test.each([
		["missing start", "PROCWARD/1 X 0\nPROCWARD/1 C kernel\n"],
		["missing cleanup", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\n"],
		["wrong scope", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\nPROCWARD/1 C best-effort\n"],
		["duplicate primary", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\nPROCWARD/1 X 0\nPROCWARD/1 C kernel\n"],
		["wrong order", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 C kernel\nPROCWARD/1 X 0\n"],
		["truncated record", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\nPROCWARD/1 C kernel"],
		["native failure", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\nPROCWARD/1 E 125\n"],
		["oversized record", `${"x".repeat(256)}\n`],
		["result outside u32", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 4294967296\nPROCWARD/1 C kernel\n"],
		["data after cleanup", "PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\nPROCWARD/1 C kernel\nextra\n"],
	])("reports %s as unconfirmed cleanup", async (_name, transcript) => {
		const { owned } = fixture(transcript);
		expect((await owned.completion).unconfirmed).toBe(true);
	});

	test("a missing primary result fails instead of treating wrapper exit as success", async () => {
		const { owned, child } = fixture("PROCWARD/1 S {pid} kernel\nPROCWARD/1 E 125\n");
		await expect(waitForChildProcess(child, owned.primaryExit)).rejects.toThrow("without a primary result");
		expect((await owned.completion).unconfirmed).toBe(true);
	});

	test("keeps an unconfirmed task for inspection", async () => {
		const { owned, registry } = fixture("PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 0\n");
		expect((await owned.completion).unconfirmed).toBe(true);
		expect(registry.list()).toMatchObject([{ status: "unconfirmed" }]);
	});
});

function writeProtocolPeer(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-owned-exec-"));
	directories.push(directory);
	const helper = join(directory, "protocol-peer");
	writeFileSync(
		helper,
		`#!${process.execPath}
const { Socket } = require("node:net");
const control = new Socket({ fd: 3 });
control.on("error", () => process.exit(1));
const mode = process.argv.at(-1);
const started = "PROCWARD/1 S " + process.pid + " kernel\\n";
if (mode === "cancel-confirm" || mode === "cancel-unconfirmed") {
 control.write(started);
 let request = "";
 control.on("data", bytes => {
  request += bytes.toString();
  if (!request.includes("\\n")) return;
  const primary = "PROCWARD/1 X 143\\n";
  control.end(mode === "cancel-confirm" ? primary + "PROCWARD/1 C kernel\\n" : primary);
 });
} else if (mode === "hold-cleanup") {
 const watcher = require("node:fs").watch(__dirname, (_event, name) => {
  if (name !== "release") return;
  watcher.close();
  control.end("PROCWARD/1 C kernel\\n");
 });
 control.write(started + "PROCWARD/1 X 0\\n");
} else {
 const match = /^(confirm|missing-c)-(\\d+)$/.exec(mode);
 if (!match) process.exit(2);
 process.stdout.write("peer stdout\\n");
 process.stderr.write("peer stderr\\n");
 const primary = "PROCWARD/1 X " + match[2] + "\\n";
 const cleanup = match[1] === "confirm" ? "PROCWARD/1 C kernel\\n" : "";
 control.end(started + primary + cleanup);
}
`,
	);
	chmodSync(helper, 0o755);
	return helper;
}

describe.skipIf(process.platform === "win32")("owned command completion", () => {
	function bashOperations(procwardBinary: string) {
		const registry = createProcessRegistry();
		vi.stubEnv("PI_PROCWARD_BIN", procwardBinary);
		const ops = createLocalBashOperations();
		return {
			registry,
			ops: {
				exec: (command: string, cwd: string, options: Parameters<typeof ops.exec>[2]) =>
					runWithToolProcessScope(registry, { provenance: { toolName: "bash", toolCallId: "completion" } }, () =>
						ops.exec(command, cwd, options),
					),
			},
		};
	}

	test("confirmed cleanup preserves the command output and nonzero status", async () => {
		const { ops, registry } = bashOperations(writeProtocolPeer());
		const chunks: Buffer[] = [];
		const result = await ops.exec("confirm-7", process.cwd(), { onData: (chunk) => chunks.push(chunk) });
		expect(result.exitCode).toBe(7);
		const output = Buffer.concat(chunks).toString();
		expect(output).toContain("peer stdout\n");
		expect(output).toContain("peer stderr\n");
		expect(registry.list()).toEqual([]);
	});

	test("the model tool reports unconfirmed cleanup with output and primary status zero", async () => {
		const procwardBinary = writeProtocolPeer();
		vi.stubEnv("PI_PROCWARD_BIN", procwardBinary);
		const registry = createProcessRegistry();
		const definition = createBashToolDefinition(process.cwd());
		await expect(
			runWithToolProcessScope(registry, { provenance: { toolName: "bash", toolCallId: "call-1" } }, () =>
				definition.execute("call-1", { command: "missing-c-0" }, undefined, undefined, undefined as never),
			),
		).rejects.toThrow(/peer stdout[\s\S]*unconfirmed cleanup; primary exit status 0/);
		expect(registry.list()).toMatchObject([{ status: "unconfirmed" }]);
	});

	test("user bash does not swallow unconfirmed cleanup as an abort", async () => {
		const { ops, registry } = bashOperations(writeProtocolPeer());
		const abort = new AbortController();
		const execution = executeBashWithOperations("cancel-unconfirmed", process.cwd(), ops, { signal: abort.signal });
		await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
		abort.abort();
		await expect(execution).rejects.toThrow("unconfirmed cleanup after abort; primary exit status 143");
	});

	test("timeout remains the cleanup cause for ongoing foreground work", async () => {
		const { ops } = bashOperations(writeProtocolPeer());
		await expect(ops.exec("cancel-unconfirmed", process.cwd(), { onData: () => {}, timeout: 0.05 })).rejects.toThrow(
			"unconfirmed cleanup after timeout 0.05 seconds; primary exit status 143",
		);
	});

	test("primary exit stops the foreground timeout while cleanup evidence completes", async () => {
		const helper = writeProtocolPeer();
		const { ops, registry } = bashOperations(helper);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const execution = ops.exec("hold-cleanup", process.cwd(), { onData: () => {}, timeout: 1 });
			try {
				// Advance the foreground clock only after Pi has observed X, with C still withheld.
				await expect.poll(() => registry.list()[0]?.status).toBe("reaping");
				await vi.advanceTimersByTimeAsync(1001);
			} finally {
				writeFileSync(join(dirname(helper), "release"), "");
			}
			expect((await execution).exitCode).toBe(0);
			expect(registry.list()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("pi.exec preserves killed state when abort cleanup is unconfirmed", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writeProtocolPeer());
		const registry = createProcessRegistry();
		const abort = new AbortController();
		const execution = execCommand(
			"never-run",
			["cancel-unconfirmed"],
			process.cwd(),
			{ signal: abort.signal },
			{
				registry,
				purpose: "pi.exec completion fixture",
				provenance: { toolName: "pi.exec", toolCallId: "exec-abort" },
			},
		);
		await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
		abort.abort();
		await expect(execution).resolves.toMatchObject({
			code: 143,
			killed: true,
			cleanup: { status: "unconfirmed", primaryExitCode: 143 },
		});
	});

	test("pi.exec returns a nonzero result with exact streams and cleanup evidence", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writeProtocolPeer());
		const registry = createProcessRegistry();
		const result = await execCommand("never-run", ["missing-c-0"], process.cwd(), undefined, {
			registry,
			purpose: "pi.exec completion fixture",
			provenance: { toolName: "pi.exec", toolCallId: "exec-1" },
		});
		expect(result).toEqual({
			stdout: "peer stdout\n",
			stderr: "peer stderr\n",
			code: 1,
			killed: false,
			truncated: false,
			cleanup: { status: "unconfirmed", primaryExitCode: 0 },
		});
		expect(registry.list()).toMatchObject([{ status: "unconfirmed" }]);
	});

	test("pi.exec keeps a meaningful nonzero primary status and omits cleanup when confirmed", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writeProtocolPeer());
		const registry = createProcessRegistry();
		const unconfirmed = await execCommand("never-run", ["missing-c-7"], process.cwd(), undefined, {
			registry,
			purpose: "pi.exec completion fixture",
			provenance: { toolName: "pi.exec", toolCallId: "exec-2" },
		});
		expect(unconfirmed).toMatchObject({
			code: 7,
			cleanup: { status: "unconfirmed", primaryExitCode: 7 },
		});
		const confirmed = await execCommand("never-run", ["confirm-0"], process.cwd(), undefined, {
			registry,
			purpose: "pi.exec completion fixture",
			provenance: { toolName: "pi.exec", toolCallId: "exec-3" },
		});
		expect(confirmed).toEqual({
			stdout: "peer stdout\n",
			stderr: "peer stderr\n",
			code: 0,
			killed: false,
			truncated: false,
		});
	});
});

test.skipIf(process.platform === "win32")(
	"controlled Windows adapter uses the native CRT stdio slot, not a HANDLE",
	async () => {
		vi.stubGlobal("process", { ...process, platform: "win32" });
		try {
			// This is a controlled Unix Node peer; actual Windows CRT execution is
			// a separate platform gate, not something this dispatch test proves.
			const { owned, child } = fixture("PROCWARD/1 S {pid} kernel\nPROCWARD/1 X 7\nPROCWARD/1 C kernel\n");
			expect(owned.args).toEqual(["run", "--quiet", "--control-fd", "3", "--", "command", "argument"]);
			expect(owned.stdio).toEqual(["ignore", "pipe", "pipe", "pipe"]);
			expect(await waitForChildProcess(child, owned.primaryExit)).toBe(7);
			expect(await owned.completion).toEqual({ exitCode: 7, scope: "kernel", unconfirmed: false });
		} finally {
			vi.unstubAllGlobals();
		}
	},
);

test.skipIf(process.platform === "win32").each([
	{ runtime: "node", wire: 4275878552, direct: 4275878552 },
	{ runtime: "bun", wire: 4275878552, direct: 152 },
	{ runtime: "bun", wire: 256, direct: 0 },
	{ runtime: "bun", wire: 7, direct: 7 },
])(
	"controlled $runtime Windows primary result matches direct launch without narrowing native X=$wire",
	async ({ runtime, wire, direct }) => {
		vi.stubGlobal("process", {
			...process,
			platform: "win32",
			versions: { ...process.versions, bun: runtime === "bun" ? "1.4.4" : undefined },
		});
		try {
			const { owned } = fixture(`PROCWARD/1 S {pid} kernel\nPROCWARD/1 X ${wire}\nPROCWARD/1 C kernel\n`);
			expect(await owned.primaryExit).toBe(direct);
			expect(await owned.completion).toEqual({ exitCode: wire, scope: "kernel", unconfirmed: false });
		} finally {
			vi.unstubAllGlobals();
		}
	},
);

test("an absent helper does not allocate a control channel", () => {
	expect(
		prepareOwnedSpawn(
			{ procwardBinary: undefined, registry: createProcessRegistry(), purpose: "disabled" },
			"command",
			[],
		),
	).toBeUndefined();
});

test("registry close bounds a prepared launch that never reports S and rejects later preparation", async () => {
	vi.useFakeTimers();
	try {
		const registry = createProcessRegistry();
		const options = { procwardBinary: "/unused-native-helper", registry, purpose: "never-S" };
		const owned = prepareOwnedSpawn(options, "not executed", [])!;
		let closed = false;
		const closing = registry.close().then(() => {
			closed = true;
		});
		expect(() => prepareOwnedSpawn(options, "late", [])).toThrow("closed");
		await vi.advanceTimersByTimeAsync(14_999);
		expect(closed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await closing;
		expect(await owned.completion).toMatchObject({ unconfirmed: true, scope: undefined });
		expect(await owned.ready).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});
