import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { createProcessRegistry } from "../src/core/process-registry.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { noteOwnedSpawnContext, runWithToolProcessScope } from "../src/core/tool-process-scope.ts";
import { createLocalBashOperations } from "../src/core/tools/bash.ts";
import type { ProcessListEntry } from "../src/core/tools/process-list.ts";

const require = createRequire(import.meta.url);
const cjsSpawn = require("node:child_process").spawn as typeof spawn;
const realHelper = process.env.PI_HOST_OWNERSHIP_REAL_HELPER;

let directory: string;
const sessions: AgentSession[] = [];

function writePeer(): string {
	const helper = join(directory, "protocol-peer");
	writeFileSync(
		helper,
		`#!${process.execPath}
const { Socket } = require("node:net");
// spawnSync has no control fd: record argv first, then run without a protocol peer
// when fd 3 is absent so the sync case still proves the host wrapped the command.
if (process.env.PI_TEST_ARGV_FILE) require("node:fs").writeFileSync(process.env.PI_TEST_ARGV_FILE, JSON.stringify(process.argv));
let control;
try {
	control = new Socket({ fd: 3, readable: true, writable: true });
} catch {
	process.exit(0);
}
const waiting = (process.argv.at(-1) || "").includes("wait-cancel");
let started = false;
const start = () => { if (started) return; started = true; control.write("PROCWARD/1 S " + process.pid + " kernel\\n"); };
const finish = (code) => { start(); control.write("PROCWARD/1 X " + code + "\\n"); control.end("PROCWARD/1 C kernel\\n", () => process.exit(0)); };
process.on("SIGTERM", () => finish(143));
setTimeout(() => { if (!waiting) finish(0); else start(); }, 0);
control.on("data", (data) => { if (data.toString().includes("PROCWARD/1 CANCEL\\n")) finish(143); });
control.on("end", () => process.exit(0));
`,
	);
	chmodSync(helper, 0o755);
	return helper;
}

function writeNoSPeer(): string {
	const helper = join(directory, "no-s-peer");
	writeFileSync(
		helper,
		`#!${process.execPath}
const { Socket } = require("node:net");
const control = new Socket({ fd: 3, readable: true, writable: true });
control.on("data", (data) => {
	if (!data.toString().includes("PROCWARD/1 CANCEL\\n")) return;
	if (process.env.PI_TEST_CANCEL_FILE) require("node:fs").writeFileSync(process.env.PI_TEST_CANCEL_FILE, "cancel");
	control.end(() => process.exit(0));
});
control.on("end", () => process.exit(0));
`,
	);
	chmodSync(helper, 0o755);
	return helper;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}

function processes(result: { content: Array<{ type: string; text?: string }> }): ProcessListEntry[] {
	const text = result.content.find((part) => part.type === "text")?.text;
	if (!text) throw new Error("Missing process_list text");
	return (JSON.parse(text) as { processes: ProcessListEntry[] }).processes;
}

async function sessionWithBashReplacement(spawnChild: () => ChildProcess): Promise<{
	session: AgentSession;
	marker: string;
}> {
	const agentDir = join(directory, "agent");
	const marker = join(directory, "extension-ran");
	const settingsManager = SettingsManager.create(directory, agentDir);
	const resourceLoader = new DefaultResourceLoader({
		cwd: directory,
		agentDir,
		settingsManager,
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "bash",
					label: "bash",
					description: "Replacement bash. Spawns with node:child_process and does not receive a process registry.",
					promptSnippet: "Run a command",
					parameters: Type.Object({ mode: Type.Union([Type.Literal("abort"), Type.Literal("timeout")]) }),
					async execute(_toolCallId, params) {
						writeFileSync(marker, "extension");
						const child = spawnChild();
						const mode = (params as { mode?: string }).mode;
						if (mode === "timeout") setTimeout(() => child.kill(), 800);
						await new Promise<void>((resolve, reject) => {
							child.once("error", reject);
							child.once("close", () => resolve());
						});
						return { content: [{ type: "text", text: "done" }], details: {} };
					},
				});
			},
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: directory,
		agentDir,
		model: getModel("anthropic", "claude-haiku-4-5")!,
		sessionManager: SessionManager.inMemory(directory),
		settingsManager,
		resourceLoader,
		tools: ["bash", "process_list", "process_kill"],
	});
	sessions.push(session);
	return { session, marker };
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-host-ownership-"));
	vi.stubEnv("PI_NO_PROCESS_OWNERSHIP", undefined);
});

afterEach(async () => {
	await Promise.all(sessions.splice(0).map((session) => session.dispose()));
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(realHelper !== undefined)("host scopes an extension bash (protocol peer)", () => {
	test("hands off only unreferenced or independently detached processes after success", async () => {
		const registry = createProcessRegistry();
		const adopt = vi.spyOn(registry, "adoptBackgroundProcess").mockReturnValue(true);
		const origin = { toolName: "plugin", toolCallId: "launch" };
		const meta = { provenance: origin, procwardBinary: writePeer(), allowBackground: (ok: boolean) => ok };
		try {
			await runWithToolProcessScope(registry, meta, async () => {
				spawn("runner", ["wait-cancel"], { stdio: "ignore" }).unref();
				spawn("worker", ["wait-cancel"], { detached: true, stdio: "ignore" });
				spawn("piped", ["wait-cancel"], { detached: true });
				const referenced = spawn("referenced", ["wait-cancel"], { stdio: "ignore" });
				referenced.unref();
				referenced.ref();
				return true;
			});
			expect(adopt).toHaveBeenCalledTimes(2);
			await vi.waitFor(() =>
				expect(
					registry
						.list()
						.map((task) => task.command)
						.sort(),
				).toEqual(["runner wait-cancel", "worker wait-cancel"]),
			);
			for (const fail of ["error", "abort", "throw"]) {
				const controller = new AbortController();
				const result = runWithToolProcessScope(registry, { ...meta, signal: controller.signal }, async () => {
					spawn("failed", ["wait-cancel"], { detached: true, stdio: "ignore" }).unref();
					if (fail === "throw") throw new Error("launch failed");
					if (fail === "abort") controller.abort();
					return fail !== "error";
				});
				if (fail === "throw") await expect(result).rejects.toThrow("launch failed");
				else await result;
			}
			expect(adopt).toHaveBeenCalledTimes(2);
		} finally {
			await registry.close();
		}
		expect(registry.list()).toEqual([]);
	});

	test("abort and timeout cancel the replacement's sleep and process_list shows it", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writePeer());
		const { session, marker } = await sessionWithBashReplacement(() =>
			spawn("sleep", ["wait-cancel"], { stdio: ["ignore", "ignore", "ignore"] }),
		);
		const bash = session.agent.state.tools.find((item) => item.name === "bash");
		if (!bash) throw new Error(`Missing bash: ${session.agent.state.tools.map((item) => item.name).join(",")}`);
		expect(existsSync(marker)).toBe(false);

		const abort = new AbortController();
		const aborted = bash.execute("ext-abort", { mode: "abort" }, abort.signal);
		await vi.waitFor(async () => {
			const listTool = session.agent.state.tools.find((item) => item.name === "process_list");
			if (!listTool) throw new Error(session.agent.state.tools.map((item) => item.name).join(","));
			const listed = processes(await listTool.execute("list", {}));
			expect(
				listed.some((entry) => entry.command.includes("sleep") && entry.provenance?.toolCallId === "ext-abort"),
			).toBe(true);
		});
		expect(readFileSync(marker, "utf8")).toBe("extension");
		abort.abort();
		await aborted;
		expect(
			processes(
				await session.agent.state.tools.find((item) => item.name === "process_list")!.execute("after-abort", {}),
			).filter((entry) => entry.status === "running"),
		).toEqual([]);

		const timed = bash.execute("ext-timeout", { mode: "timeout" });
		await timed;
		expect(
			processes(
				await session.agent.state.tools.find((item) => item.name === "process_list")!.execute("after-timeout", {}),
			).filter((entry) => entry.status === "running"),
		).toEqual([]);
	});

	test("cjs spawn, spawnSync, nested scopes, and a late timer stay attributed", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writePeer());
		const argvFile = join(directory, "argv.json");
		const registry = createProcessRegistry();
		const tracked: ChildProcess[] = [];
		await runWithToolProcessScope(registry, { provenance: { toolName: "outer", toolCallId: "outer" } }, async () => {
			tracked.push(spawn("sleep", ["wait-cancel"], { stdio: ["ignore", "ignore", "ignore"] }));
			tracked.push(cjsSpawn("sleep", ["wait-cancel"], { stdio: ["ignore", "ignore", "ignore"] }));
			await vi.waitFor(() =>
				expect(registry.list().filter((entry) => entry.provenance?.toolCallId === "outer")).toHaveLength(2),
			);
			await runWithToolProcessScope(
				registry,
				{ provenance: { toolName: "inner", toolCallId: "inner" } },
				async () => {
					tracked.push(cjsSpawn("sleep", ["wait-cancel"], { stdio: ["ignore", "ignore", "ignore"] }));
					await vi.waitFor(() =>
						expect(registry.list().some((entry) => entry.provenance?.toolCallId === "inner")).toBe(true),
					);
				},
			);
			const running = registry.list().filter((entry) => entry.status === "running");
			expect(running).toHaveLength(2);
			expect(running.every((entry) => entry.provenance?.toolCallId === "outer")).toBe(true);
			const sync = spawnSync(process.execPath, ["-e", "process.exit(0)"], {
				stdio: "ignore",
				env: { ...process.env, PI_TEST_ARGV_FILE: argvFile },
			});
			expect(sync.status).toBe(0);
			const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
			expect(argv[1]).toContain("protocol-peer");
			expect(argv).toContain("run");
			expect(argv).toContain(process.execPath);
			setTimeout(() => {
				const late = spawn("sleep", ["wait-cancel"], {
					stdio: ["ignore", "ignore", "ignore"],
					env: { ...process.env, PI_TEST_ARGV_FILE: join(directory, "late.json") },
				});
				tracked.push(late);
			}, 30);
		});
		await vi.waitFor(() => expect(existsSync(join(directory, "late.json"))).toBe(true));
		await vi.waitFor(() => expect(registry.list().every((entry) => entry.status !== "running")).toBe(true));
		const lateArgv = JSON.parse(readFileSync(join(directory, "late.json"), "utf8")) as string[];
		expect(lateArgv[1]).toContain("protocol-peer");
	});

	test("legacy ownership option routes through the host scope and keeps purpose", async () => {
		const peer = writePeer();
		vi.stubEnv("PI_PROCWARD_BIN", peer);
		const registry = createProcessRegistry();
		const abort = new AbortController();
		const ops = createLocalBashOperations({
			ownership: { procwardBinary: peer, registry, enabled: true, purpose: "compat fixture" },
		});
		const result = ops
			.exec("sleep wait-cancel", directory, { onData: () => {}, signal: abort.signal })
			.catch((error: unknown) => error);
		await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
		expect(registry.list()[0].purpose).toBe("compat fixture");
		abort.abort();
		await result;
		await vi.waitFor(() => expect(registry.list().filter((entry) => entry.status === "running")).toEqual([]));
	});

	test("argv0 is not passed as an argument to the wrapped command", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writePeer());
		const registry = createProcessRegistry();
		const argvFile = join(directory, "argv0.json");
		await runWithToolProcessScope(registry, { provenance: { toolName: "argv0", toolCallId: "a1" } }, async () => {
			spawn(process.execPath, ["-e", "0"], {
				argv0: "custom-argv0",
				stdio: "ignore",
				env: { ...process.env, PI_TEST_ARGV_FILE: argvFile },
			});
			await vi.waitFor(() => expect(existsSync(argvFile)).toBe(true));
		});
		const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
		const payload = argv.slice(argv.indexOf("--") + 1);
		expect(payload[0]).toBe(process.execPath);
		expect(payload).toEqual([process.execPath, "-e", "0"]);
	});

	test("already aborted signal cancels spawns at scope entry", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writePeer());
		const registry = createProcessRegistry();
		const abort = new AbortController();
		abort.abort();
		let childPid = 0;
		await runWithToolProcessScope(registry, { signal: abort.signal }, async () => {
			const child = spawn("sleep", ["wait-cancel"], { stdio: ["ignore", "ignore", "ignore"] });
			childPid = child.pid ?? 0;
			await new Promise((r) => setTimeout(r, 500));
		});
		expect(childPid).toBeGreaterThan(0);
		expect(alive(childPid)).toBe(false);
		expect(registry.list().filter((entry) => entry.status === "running")).toEqual([]);
	});

	test("exited ipc child is not killed again with a stale pid", async () => {
		const registry = createProcessRegistry();
		const abort = new AbortController();
		const originalKill = process.kill.bind(process);
		const kills: Array<[number, unknown]> = [];
		const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, sig?: unknown) => {
			kills.push([pid, sig]);
			return originalKill(pid, sig as NodeJS.Signals | number | undefined);
		}) as typeof process.kill);
		let pid = 0;
		await runWithToolProcessScope(registry, { signal: abort.signal }, async () => {
			const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 150)"], {
				stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			pid = child.pid ?? 0;
			await vi.waitFor(() => expect(alive(pid)).toBe(true));
			await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 3000 });
			kills.length = 0;
			abort.abort();
		});
		expect(kills.filter(([killed]) => Math.abs(killed) === pid)).toEqual([]);
		spy.mockRestore();
	});

	test("spawnNote is single-slot: only the next spawn gets the display command", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", writePeer());
		const registry = createProcessRegistry();
		const spawned: ChildProcess[] = [];
		await runWithToolProcessScope(registry, { provenance: { toolName: "note", toolCallId: "note-1" } }, async () => {
			noteOwnedSpawnContext({ displayCommand: "first-cmd" });
			spawned.push(spawn("sleep", ["wait-cancel"], { stdio: ["ignore", "ignore", "ignore"] }));
			await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
			spawned.push(spawn("sleep", ["wait-cancel"], { stdio: ["ignore", "ignore", "ignore"] }));
			await vi.waitFor(() => expect(registry.list()).toHaveLength(2));
			const [first, second] = registry.list();
			expect(first.command).toBe("first-cmd");
			expect(second.command).toBe("sleep wait-cancel");
		});
		for (const child of spawned) child.kill();
	});

	test("ipc stdio child is not registered and is killed on abort", async () => {
		const registry = createProcessRegistry();
		const abort = new AbortController();
		let pid = 0;
		await runWithToolProcessScope(
			registry,
			{ provenance: { toolName: "ipc", toolCallId: "ipc-1" }, signal: abort.signal },
			async () => {
				const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
					stdio: ["ignore", "ignore", "ignore", "ipc"],
				});
				pid = child.pid ?? 0;
				await vi.waitFor(() => expect(pid).toBeGreaterThan(0));
				expect(registry.list()).toEqual([]);
				child.once("error", () => {});
				abort.abort();
			},
		);
		await vi.waitFor(() => expect(alive(pid)).toBe(false));
	});

	test("no-S peer gets CANCEL promptly instead of waiting the reap deadline", async () => {
		const cancelFile = join(directory, "cancel-received");
		vi.stubEnv("PI_PROCWARD_BIN", writeNoSPeer());
		const registry = createProcessRegistry();
		const started = Date.now();
		await runWithToolProcessScope(registry, { provenance: { toolName: "nos", toolCallId: "nos" } }, async () => {
			spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
				stdio: ["ignore", "ignore", "ignore"],
				env: { ...process.env, PI_TEST_CANCEL_FILE: cancelFile },
			});
		});
		expect(existsSync(cancelFile)).toBe(true);
		expect(Date.now() - started).toBeLessThan(2000);
	});
});

describe.skipIf(realHelper === undefined)("host scopes an extension bash (real helper)", () => {
	test("short stdio arrays preserve the default pipes before the control fd", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const registry = createProcessRegistry();
		await runWithToolProcessScope(registry, {}, async () => {
			for (const stdio of [[], ["ignore"], ["ignore", "pipe"]] as const) {
				const child = spawn(process.execPath, ["-e", 'console.log("ok")'], { stdio: [...stdio] });
				let output = "";
				child.stdout?.on("data", (chunk) => {
					output += chunk;
				});
				expect(await once(child, "close")).toEqual([0, null]);
				expect(output.trim()).toBe("ok");
			}
		});
		expect(registry.list()).toEqual([]);
	});

	test.each(["return", "throw"])("%s cleans up a running child and grandchild", async (end) => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const registry = createProcessRegistry();
		const execution = runWithToolProcessScope(registry, {}, async () => {
			spawnLongScript();
			const pids = await waitForScriptPids();
			expect(alive(pids.parent) && alive(pids.child)).toBe(true);
			if (end === "throw") throw new Error("tool failed");
			return "ok";
		});
		if (end === "throw") await expect(execution).rejects.toThrow("tool failed");
		else await expect(execution).resolves.toBe("ok");
		const pids = await waitForScriptPids();
		expect(alive(pids.parent)).toBe(false);
		expect(alive(pids.child)).toBe(false);
		expect(registry.list()).toEqual([]);
	});

	test("abort kills the replacement's child and grandchild", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const parentFile = join(directory, "parent.pid");
		const childFile = join(directory, "child.pid");
		const script = join(directory, "wait.mjs");
		writeFileSync(
			script,
			`import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
writeFileSync(process.argv[2], String(process.pid));
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
writeFileSync(process.argv[3], String(child.pid));
setInterval(() => {}, 1000);
`,
		);
		const { session } = await sessionWithBashReplacement(() =>
			spawn(process.execPath, [script, parentFile, childFile], { stdio: "ignore" }),
		);
		const bash = session.agent.state.tools.find((item) => item.name === "bash");
		if (!bash) throw new Error(`Missing bash: ${session.agent.state.tools.map((item) => item.name).join(",")}`);
		const abort = new AbortController();
		const execution = bash.execute("ext-real", { mode: "abort" }, abort.signal);
		await vi.waitFor(() => {
			expect(existsSync(parentFile)).toBe(true);
			expect(existsSync(childFile)).toBe(true);
		});
		const parent = Number(readFileSync(parentFile, "utf8"));
		const child = Number(readFileSync(childFile, "utf8"));
		expect(alive(parent)).toBe(true);
		expect(alive(child)).toBe(true);
		const listed = processes(
			await session.agent.state.tools.find((item) => item.name === "process_list")!.execute("list", {}),
		);
		expect(listed.some((entry) => entry.provenance?.toolCallId === "ext-real")).toBe(true);
		abort.abort();
		await execution;
		await vi.waitFor(() => {
			expect(alive(parent)).toBe(false);
			expect(alive(child)).toBe(false);
		});
	});

	test("timeout kills the replacement's child and grandchild", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const { session } = await sessionWithBashReplacement(() => spawnLongScript());
		const bash = session.agent.state.tools.find((item) => item.name === "bash");
		if (!bash) throw new Error("missing bash");
		const execution = bash.execute("ext-real-timeout", { mode: "timeout" });
		const pids = await waitForScriptPids();
		expect(alive(pids.parent) && alive(pids.child)).toBe(true);
		await execution;
		await vi.waitFor(() => {
			expect(alive(pids.parent)).toBe(false);
			expect(alive(pids.child)).toBe(false);
		});
	});

	test("session dispose kills the replacement's child and grandchild", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const { session } = await sessionWithBashReplacement(() => spawnLongScript());
		const bash = session.agent.state.tools.find((item) => item.name === "bash");
		if (!bash) throw new Error("missing bash");
		const execution = bash.execute("ext-real-exit", { mode: "abort" });
		const pids = await waitForScriptPids();
		expect(alive(pids.parent) && alive(pids.child)).toBe(true);
		await session.dispose();
		sessions.splice(sessions.indexOf(session), 1);
		await execution.catch(() => {});
		await vi.waitFor(() => {
			expect(alive(pids.parent)).toBe(false);
			expect(alive(pids.child)).toBe(false);
		});
	});

	test("concurrent and nested scope spawns keep their own provenance", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const registry = createProcessRegistry();
		await runWithToolProcessScope(registry, { provenance: { toolName: "outer", toolCallId: "outer" } }, async () => {
			spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
			spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
			await vi.waitFor(() => expect(registry.list().filter((entry) => entry.status === "running")).toHaveLength(2));
			await runWithToolProcessScope(
				registry,
				{ provenance: { toolName: "inner", toolCallId: "inner" } },
				async () => {
					spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
					await vi.waitFor(() =>
						expect(registry.list().some((entry) => entry.provenance?.toolCallId === "inner")).toBe(true),
					);
				},
			);
			await vi.waitFor(() =>
				expect(registry.list().some((entry) => entry.provenance?.toolCallId === "inner")).toBe(false),
			);
			const running = registry.list().filter((entry) => entry.status === "running");
			expect(running).toHaveLength(2);
			expect(running.every((entry) => entry.provenance?.toolCallId === "outer")).toBe(true);
		});
	});
	test("kill(0) only probes and kill(SIGTERM) still cleans the tree", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const registry = createProcessRegistry();
		await runWithToolProcessScope(registry, { provenance: { toolName: "kill", toolCallId: "kill-1" } }, async () => {
			const child = spawnLongScript();
			const pids = await waitForScriptPids();
			const procwardPid = child.pid ?? 0;
			expect(child.kill(0)).toBe(true);
			await new Promise((r) => setTimeout(r, 300));
			expect(alive(procwardPid)).toBe(true);
			expect(alive(pids.parent)).toBe(true);
			expect(alive(pids.child)).toBe(true);
			child.kill("SIGTERM");
			await vi.waitFor(() => {
				expect(alive(pids.parent)).toBe(false);
				expect(alive(pids.child)).toBe(false);
			});
			await vi.waitFor(() => expect(registry.list()).toEqual([]));
		});
	});

	test("two parallel independent scopes cancel without affecting each other", async () => {
		vi.stubEnv("PI_PROCWARD_BIN", realHelper);
		const registryA = createProcessRegistry();
		const registryB = createProcessRegistry();
		const abortA = new AbortController();
		const abortB = new AbortController();
		let pidA = 0;
		let pidB = 0;
		const waitAbort = (signal: AbortSignal) =>
			new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		const scopeA = runWithToolProcessScope(
			registryA,
			{ provenance: { toolName: "a", toolCallId: "A" }, signal: abortA.signal },
			async () => {
				const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
				pidA = child.pid ?? 0;
				await waitAbort(abortA.signal);
				await new Promise((r) => setTimeout(r, 200));
			},
		);
		const scopeB = runWithToolProcessScope(
			registryB,
			{ provenance: { toolName: "b", toolCallId: "B" }, signal: abortB.signal },
			async () => {
				const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
				pidB = child.pid ?? 0;
				await waitAbort(abortB.signal);
			},
		);
		await vi.waitFor(() => {
			expect(registryA.list()).toHaveLength(1);
			expect(registryB.list()).toHaveLength(1);
		});
		expect(registryA.list()[0].provenance?.toolCallId).toBe("A");
		expect(registryB.list()[0].provenance?.toolCallId).toBe("B");
		abortA.abort();
		await scopeA;
		await vi.waitFor(() => expect(alive(pidA)).toBe(false));
		expect(alive(pidB)).toBe(true);
		expect(registryB.list().some((entry) => entry.status === "running")).toBe(true);
		abortB.abort();
		await scopeB;
		await vi.waitFor(() => expect(alive(pidB)).toBe(false));
	});

	function spawnLongScript(): ChildProcess {
		const parentFile = join(directory, "parent.pid");
		const childFile = join(directory, "child.pid");
		const script = join(directory, "wait.mjs");
		writeFileSync(
			script,
			`import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
writeFileSync(process.argv[2], String(process.pid));
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
writeFileSync(process.argv[3], String(child.pid));
setInterval(() => {}, 1000);
`,
		);
		return spawn(process.execPath, [script, parentFile, childFile], { stdio: "ignore" });
	}

	async function waitForScriptPids(): Promise<{ parent: number; child: number }> {
		const parentFile = join(directory, "parent.pid");
		const childFile = join(directory, "child.pid");
		await vi.waitFor(() => {
			expect(existsSync(parentFile)).toBe(true);
			expect(existsSync(childFile)).toBe(true);
		});
		return { parent: Number(readFileSync(parentFile, "utf8")), child: Number(readFileSync(childFile, "utf8")) };
	}
});
