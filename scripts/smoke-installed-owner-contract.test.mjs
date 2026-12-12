import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInstalledOwnerContract } from "./fixtures/owner/installed-contract.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/owner", import.meta.url));
async function waitFor(predicate) {
	const limit = performance.now() + 5000;
	while (!predicate()) {
		assert(performance.now() < limit, "controlled workload deadline");
		await delay(2);
	}
}

// Mock only the public tool boundary. These tests do not attest native cleanup;
// the installed CLI must supply the real process_list/process_kill implementations.
async function exitedPid() {
	const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	await once(child, "close");
	return child.pid;
}

async function sleeper() {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	await once(child, "spawn");
	assert(Number.isSafeInteger(child.pid) && child.pid > 0);
	const closed = once(child, "close");
	return {
		pid: child.pid,
		async stop() {
			child.kill("SIGKILL");
			await closed;
		},
	};
}

async function contract({
	unconfirmed = false,
	self = true,
	timeoutLeafSurvives = false,
	reapedLeafSurvives = false,
	reapedOwnerSurvives = false,
	unrelatedLeafSurvives = false,
	publishReapedPidLater = false,
} = {}) {
	const timeoutLeaf = timeoutLeafSurvives ? process.pid : await exitedPid();
	const directory = mkdtempSync(join(tmpdir(), "pi-installed-contract-"));
	const tasks = new Map();
	const roles = new Map();
	const pendingBash = new Map();
	const pendingReaped = [];
	const calls = [];
	let counter = 0;
	let reapedPublication;
	const [reapedLeaf, reapedOwner, unrelatedLeaf, unrelatedOwner, lifetimeLeaf, lifetimeOwner] = await Promise.all([
		sleeper(),
		sleeper(),
		sleeper(),
		sleeper(),
		sleeper(),
		sleeper(),
	]);
	const owned = {
		reaped: { leaf: reapedLeaf, owner: reapedOwner },
		unrelated: { leaf: unrelatedLeaf, owner: unrelatedOwner },
		lifetime: { leaf: lifetimeLeaf, owner: lifetimeOwner },
	};
	const sleepers = [reapedLeaf, reapedOwner, unrelatedLeaf, unrelatedOwner, lifetimeLeaf, lifetimeOwner];
	const timer = setInterval(() => {
		for (const name of Object.keys(owned)) {
			const dir = join(directory, name);
			if (existsSync(join(dir, "probe"))) writeFileSync(join(dir, "ack"), readFileSync(join(dir, "probe")));
		}
	}, 2);
	try {
		const context = {
			async executeTool(name, args) {
				calls.push({ name, args });
				if (name === "bash" && args.timeout !== undefined) {
					assert.equal(args.timeout, 3);
					const dir = join(directory, "timeout");
					writeFileSync(join(dir, "leaf.pid"), String(timeoutLeaf));
					writeFileSync(join(dir, "ready"), "ready");
					return { isError: true, result: { content: [{ type: "text", text: "Command timed out after 3 seconds" }] } };
				}
				if (name === "bash") {
					const normalized = directory.replaceAll("\\", "/");
					const role = Object.keys(owned).find((entry) => args.command.includes(`${normalized}/${entry}`));
					assert(role, `unexpected bash command: ${args.command}`);
					const dir = join(directory, role);
					const processes = owned[role];
					const publish = () => {
						writeFileSync(join(dir, "leaf.pid"), String(processes.leaf.pid));
						writeFileSync(join(dir, "ready"), "ready");
					};
					if (role === "reaped" && publishReapedPidLater) {
						writeFileSync(join(dir, "leaf.pid"), "");
						reapedPublication = setImmediate(publish);
					} else publish();
					const id = ++counter;
					tasks.set(id, {
						id,
						kind: "task",
						command: args.command,
						status: "running",
						procwardPid: processes.owner.pid,
						provenance: { toolName: "bash", toolCallId: `installed-owner/${id}` },
					});
					roles.set(id, role);
					if (role === "reaped") {
						return new Promise((resolve) => {
							const releaseTimer = setInterval(() => {
								if (!existsSync(join(dir, "primary-release"))) return;
								clearInterval(releaseTimer);
								void (async () => {
									if (!reapedLeafSurvives) await processes.leaf.stop();
									if (!reapedOwnerSurvives) await processes.owner.stop();
									tasks.delete(id);
									resolve({ isError: true, result: { structuredContent: { exit_code: 23 } } });
								})();
							}, 2);
							pendingReaped.push({ releaseTimer, resolve });
						});
					}
					return new Promise((resolve) => pendingBash.set(id, resolve));
				}
				if (name === "process_list")
					return {
						isError: false,
						result: {
							structuredContent: {
								processes: [...(self ? [{ id: 0, kind: "session", procwardPid: 200 }] : []), ...tasks.values()],
							},
						},
					};
				assert.equal(name, "process_kill");
				assert.deepEqual(args.ids, [0, 2]);
				const id = args.ids[1];
				assert.equal(roles.get(id), "unrelated");
				const cancellation = {
					id,
					status: unconfirmed ? "unconfirmed" : "confirmed",
					exitCode: 143,
					scope: "kernel",
					unconfirmed,
				};
				if (!unconfirmed) {
					if (!unrelatedLeafSurvives) await unrelatedLeaf.stop();
					await unrelatedOwner.stop();
					tasks.delete(id);
					pendingBash.get(id)?.({ isError: true, result: { content: [{ type: "text", text: "Command aborted" }] } });
				}
				return {
					isError: false,
					result: {
						structuredContent: {
							results: [{ id: 0, status: "not-cancellable" }, cancellation],
						},
					},
				};
			},
		};
		const result = await runInstalledOwnerContract(context, {
			runtime: process.execPath,
			fixtures,
			directory,
			toolCallId: "installed-owner",
		});
		assert.deepEqual(result.ordinaryExitCodes, [23]);
		assert.equal(result.ordinary.leafPid, reapedLeaf.pid);
		assert.equal(result.unrelated.leafPid, unrelatedLeaf.pid);
		assert.equal(result.lifetime.leafPid, lifetimeLeaf.pid);
		assert.equal(result.unrelated.cancellation.status, "confirmed");
		assert.match(result.unrelated.causalAfterReap, /^[0-9a-f]{32}$/);
		assert.deepEqual(result.timeout, { leafPid: timeoutLeaf, cleaned: true });
		const names = calls.map((call) => call.name);
		assert.equal(names.filter((entry) => entry === "bash").length, 4);
		assert.equal(names.filter((entry) => entry === "process_kill").length, 1);
		assert(names.every((entry) => ["bash", "process_list", "process_kill"].includes(entry)));
		return result;
	} finally {
		clearInterval(timer);
		clearImmediate(reapedPublication);
		for (const pending of pendingReaped) {
			clearInterval(pending.releaseTimer);
			pending.resolve({ isError: true, result: { structuredContent: { exit_code: 23 } } });
		}
		for (const resolve of pendingBash.values())
			resolve({ isError: true, result: { content: [{ type: "text", text: "test cleanup" }] } });
		await Promise.all(sleepers.map((entry) => entry.stop()));
		rmSync(directory, { recursive: true, force: true });
	}
}

test("installed contract exercises public-tool shape, ordinary reap, unrelated cancellation and explicit lifetime", () =>
	contract());
test("installed contract waits for the worker to publish its complete PID", () =>
	contract({ publishReapedPidLater: true }));
test("installed contract never credits unconfirmed cleanup", async () => {
	await assert.rejects(contract({ unconfirmed: true }));
});
test("installed contract rejects missing default-on session ownership before claiming success", async () => {
	await assert.rejects(contract({ self: false }), /session owner missing/);
});

test("installed contract rejects an ordinary detached descendant that survives return", async () => {
	await assert.rejects(contract({ reapedLeafSurvives: true }), /ordinary command left its detached descendant/);
});

test("installed contract rejects an ordinary procward owner that survives return", async () => {
	await assert.rejects(contract({ reapedOwnerSurvives: true }), /ordinary command left its procward owner/);
});

test("installed contract rejects confirmed cancellation whose detached descendant survives", async () => {
	await assert.rejects(contract({ unrelatedLeafSurvives: true }), /cancelled unrelated task left its detached descendant/);
});

test("installed contract rejects a bash timeout whose detached descendant survives", { timeout: 20000 }, async () => {
	await assert.rejects(contract({ timeoutLeafSurvives: true }), /timed-out owned scope kept/);
});

test("timeout workload keeps its primary running with a live detached leaf until killed", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-installed-timeout-"));
	const child = spawn(process.execPath, [join(fixtures, "descendant.mjs"), "timeout-primary", directory], {
		stdio: "ignore",
	});
	try {
		await waitFor(() => existsSync(join(directory, "ready")));
		assert.equal(child.exitCode, null);
		process.kill(Number(readFileSync(join(directory, "leaf.pid"), "utf8")), 0);
	} finally {
		child.kill("SIGKILL");
		writeFileSync(join(directory, "release"), "release");
		await waitFor(() => existsSync(join(directory, "finished")));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("gated Node workload returns 23 after release while its direct detached worker accepts causal work", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-installed-workload-"));
	const child = spawn(process.execPath, [join(fixtures, "descendant.mjs"), "gated-primary", directory], {
		stdio: "ignore",
	});
	try {
		await waitFor(() => existsSync(join(directory, "ready")));
		assert.equal(child.exitCode, null);
		writeFileSync(join(directory, "primary-release"), "release");
		const [code] = await once(child, "close");
		assert.equal(code, 23);
		writeFileSync(join(directory, "probe"), "causal-after-primary-return");
		await waitFor(() => existsSync(join(directory, "ack")));
		assert.equal(readFileSync(join(directory, "ack"), "utf8"), "causal-after-primary-return");
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		writeFileSync(join(directory, "primary-release"), "release");
		writeFileSync(join(directory, "release"), "release");
		await waitFor(() => existsSync(join(directory, "finished")));
		rmSync(directory, { recursive: true, force: true });
	}
});
