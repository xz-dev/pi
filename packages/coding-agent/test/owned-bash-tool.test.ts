import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { createProcessRegistry, type OwnedSession } from "../src/core/process-registry.ts";
import { runWithToolProcessScope } from "../src/core/tool-process-scope.ts";
import { createLocalBashOperations } from "../src/core/tools/bash.ts";

// Native ownership tests require an explicit helper and a separate-kernel VM.
// Ordinary host test runs exercise only the direct-spawn case below.
const HELPER = process.env.PI_PROCWARD_VM_HELPER;

test("direct spawn path works without ownership", async () => {
	const chunks: Buffer[] = [];
	const result = await createLocalBashOperations().exec("echo direct-ok", process.cwd(), {
		onData: (chunk) => chunks.push(chunk),
	});
	expect(result.exitCode).toBe(0);
	expect(Buffer.concat(chunks).toString()).toBe("direct-ok\n");
});

describe.skipIf(HELPER === undefined || process.platform !== "linux")("Linux VM owned bash transparency", () => {
	const registries: OwnedSession[] = [];
	const directPids: number[] = [];

	beforeAll(() => {
		const hostBootId = process.env.PROCWARD_VM_HOST_BOOT_ID;
		expect(hostBootId, "native tests require the VM runner's host boot ID").toBeTruthy();
		expect(readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()).not.toBe(hostBootId);
		process.env.PI_PROCWARD_BIN = HELPER;
	});

	afterEach(() => {
		let rescued = false;
		for (const registry of registries.splice(0)) {
			for (const task of registry.list()) {
				rescued = true;
				task.cancel();
			}
		}
		for (const pid of directPids.splice(0)) {
			if (alive(pid)) {
				rescued = true;
				process.kill(pid, "SIGTERM");
			}
		}
		expect(rescued, "HARNESS RESCUE is not product cleanup").toBe(false);
	});

	function operations(enabled: boolean) {
		const registry = createProcessRegistry();
		registries.push(registry);
		const ops = createLocalBashOperations();
		if (!enabled) return { registry, ops };
		return {
			registry,
			ops: {
				exec: (command: string, cwd: string, options: Parameters<typeof ops.exec>[2]) =>
					runWithToolProcessScope(registry, { provenance: { toolName: "bash", toolCallId: "vm" } }, () =>
						ops.exec(command, cwd, options),
					),
			},
		};
	}

	function alive(pid: number): boolean {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
			throw error;
		}
	}

	test.each([false, true])("preserves foreground output and exit status (owned=%s)", async (enabled) => {
		const { ops, registry } = operations(enabled);
		const chunks: Buffer[] = [];
		const result = await ops.exec("printf 'stdout-line\\n'; printf 'stderr-line\\n' >&2; exit 23", process.cwd(), {
			onData: (chunk) => chunks.push(chunk),
		});
		expect(result.exitCode).toBe(23);
		expect(Buffer.concat(chunks).toString().trim().split("\n").sort()).toEqual(["stderr-line", "stdout-line"]);
		await expect.poll(() => registry.list()).toEqual([]);
	});

	test("reaps the child and its owner before returning without disturbing a parallel command", async () => {
		const { ops, registry } = operations(true);
		const dir = mkdtempSync(join(tmpdir(), "pi-reap-"));
		const parallel = ops.exec("printf '%s' $$ > parallel; exec sleep 120", dir, { onData() {} });
		try {
			await expect.poll(() => existsSync(join(dir, "parallel"))).toBe(true);
			const chunks: Buffer[] = [];
			const execution = ops.exec(
				`sh -c 'printf "%s" $$ > child; exec sleep 120' & while [ ! -e release ]; do sleep .02; done; printf 'before-exit\\n'; exit 7`,
				dir,
				{ onData: (chunk) => chunks.push(chunk) },
			);
			await expect.poll(() => registry.list().length === 2 && existsSync(join(dir, "child"))).toBe(true);
			const owner = registry.list().find((entry) => entry.command.includes("before-exit"))!;
			const pid = Number(readFileSync(join(dir, "child"), "utf8"));
			expect(pid).toBeGreaterThan(1);
			expect(alive(pid)).toBe(true);
			writeFileSync(join(dir, "release"), "ready");
			expect((await execution).exitCode).toBe(7);
			expect(Buffer.concat(chunks).toString()).toBe("before-exit\n");
			expect(existsSync(`/proc/${pid}`)).toBe(false);
			expect(existsSync(`/proc/${owner.procwardPid}`)).toBe(false);
			expect(registry.list()).toHaveLength(1);
			expect(alive(Number(readFileSync(join(dir, "parallel"), "utf8")))).toBe(true);
		} finally {
			writeFileSync(join(dir, "release"), "ready");
			await Promise.all(registry.list().map((task) => task.cancel()));
			await parallel;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("direct spawn leaves a redirected background process running", async () => {
		const { ops, registry } = operations(false);
		const chunks: Buffer[] = [];
		const result = await ops.exec("sleep 120 >/dev/null 2>&1 </dev/null & printf '%s\\n' \"$!\"", process.cwd(), {
			onData: (chunk) => chunks.push(chunk),
		});
		const pid = Number(Buffer.concat(chunks).toString().trim());
		expect(pid).toBeGreaterThan(1);
		directPids.push(pid);
		expect(result.exitCode).toBe(0);
		expect(alive(pid)).toBe(true);
		expect(registry.list()).toEqual([]);
		process.kill(pid, "SIGTERM");
		await expect.poll(() => alive(pid)).toBe(false);
	});

	test("direct spawn keeps draining active output after primary exit", async () => {
		const { ops, registry } = operations(false);
		const chunks: Buffer[] = [];
		const result = await ops.exec(
			"(for i in 1 2 3 4 5 6; do printf 'part-%s\\n' \"$i\"; sleep 0.04; done) & exit 7",
			process.cwd(),
			{ onData: (chunk) => chunks.push(chunk) },
		);
		expect(result.exitCode).toBe(7);
		expect(Buffer.concat(chunks).toString()).toBe("part-1\npart-2\npart-3\npart-4\npart-5\npart-6\n");
		await expect.poll(() => registry.list()).toEqual([]);
	});

	test("times out and reaps a running owned command", async () => {
		const { ops, registry } = operations(true);
		await expect(ops.exec("exec sleep 120", process.cwd(), { onData() {}, timeout: 0.25 })).rejects.toThrow(
			"timeout:0.25",
		);
		expect(registry.list()).toEqual([]);
	});

	test("direct spawn preserves timeout metadata after shell exit", async () => {
		const { ops, registry } = operations(false);
		await expect(
			ops.exec("(while :; do printf 'active\\n'; sleep 0.02; done) & exit 5", process.cwd(), {
				onData: () => {},
				timeout: 0.25,
			}),
		).rejects.toMatchObject({ message: "timeout:0.25", shellExit: { exitCode: 5 } });
		await expect.poll(() => registry.list()).toEqual([]);
	});

	test("cancels a running primary through its registry entry", async () => {
		const { ops, registry } = operations(true);
		let output = "";
		const execution = ops.exec("printf 'ready\\n'; sleep 120", process.cwd(), {
			onData: (chunk) => {
				output += chunk.toString();
			},
		});
		await expect.poll(() => output).toBe("ready\n");
		expect(registry.list()).toMatchObject([{ status: "running" }]);
		registry.list()[0]!.cancel();
		expect((await execution).exitCode).not.toBe(0);
		await expect.poll(() => registry.list()).toEqual([]);
	});
});
