import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		throw error;
	}
}

const quote = (value) => `'${value.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
const commandPath = (value) => value.replaceAll("\\", "/");

async function challenge(directory) {
	const nonce = randomBytes(16).toString("hex");
	writeFileSync(join(directory, "probe"), nonce);
	const deadline = performance.now() + 10000;
	while (!existsSync(join(directory, "ack")) || readFileSync(join(directory, "ack"), "utf8") !== nonce) {
		assert(performance.now() < deadline, "unrelated owned worker did not causally acknowledge work");
		await delay(2);
	}
	return nonce;
}

async function listProcesses(context) {
	const listed = await context.executeTool("process_list", {});
	assert.equal(listed.isError, false, JSON.stringify(listed));
	return listed.result.structuredContent.processes;
}

function findTask(processes, directory) {
	return processes.find((entry) => entry.kind === "task" && entry.command.includes(commandPath(directory)));
}

async function waitForTasks(context, directories) {
	const deadline = performance.now() + 10000;
	for (;;) {
		const processes = await listProcesses(context);
		const tasks = directories.map((directory) => findTask(processes, directory));
		if (tasks.every(Boolean)) return { processes, tasks };
		assert(performance.now() < deadline, "owned bash tasks did not register");
		await delay(10);
	}
}

function assertTaskShape(task, toolCallId) {
	assert(task && task.id > 0 && task.status === "running" && task.procwardPid > 0, "running owned task missing");
	assert.equal(task.provenance?.toolName, "bash");
	assert(
		task.provenance.toolCallId.startsWith(`${toolCallId}/`),
		"nested bash provenance does not identify the actual triggering call",
	);
}

async function leafPid(directory) {
	const ready = join(directory, "ready");
	const deadline = performance.now() + 10000;
	// The worker publishes ready only after the PID file's write has completed.
	while (!existsSync(ready)) {
		assert(performance.now() < deadline, "owned workload did not publish its leaf PID");
		await delay(2);
	}
	const pid = Number(readFileSync(join(directory, "leaf.pid"), "utf8"));
	assert(Number.isSafeInteger(pid) && pid > 0, "owned workload wrote an invalid leaf PID");
	return pid;
}

async function waitForGone(pid, message) {
	// A confirmed owner has already proved the tree empty; this only absorbs OS reaping noise.
	const deadline = performance.now() + 1000;
	while (alive(pid)) {
		assert(performance.now() < deadline, message);
		await delay(10);
	}
}

/** Runs actual registered tools from an installed extension tool context; no copied transport. */
export async function runInstalledOwnerContract(context, { runtime, fixtures, directory, toolCallId }) {
	mkdirSync(directory, { recursive: true });
	const directories = {
		reaped: join(directory, "reaped"),
		unrelated: join(directory, "unrelated"),
		lifetime: join(directory, "lifetime"),
		timeout: join(directory, "timeout"),
	};
	for (const dir of Object.values(directories)) mkdirSync(dir);
	const descendant = join(fixtures, "descendant.mjs");
	const gatedCommand = (dir) => `${quote(runtime)} ${quote(descendant)} gated-primary ${quote(dir)}`;
	const timeoutCommand = (dir) => `${quote(runtime)} ${quote(descendant)} timeout-primary ${quote(dir)}`;

	// A gated primary keeps its task observable, then exits 23 and leaves a detached leaf behind.
	const reapedOutcome = context.executeTool("bash", { command: gatedCommand(directories.reaped) });
	const unrelatedOutcome = context.executeTool("bash", { command: gatedCommand(directories.unrelated) });
	const initial = await waitForTasks(context, [directories.reaped, directories.unrelated]);
	const [reapedTask, unrelatedTask] = initial.tasks;
	assertTaskShape(reapedTask, toolCallId);
	assertTaskShape(unrelatedTask, toolCallId);
	assert.notEqual(reapedTask.id, unrelatedTask.id);
	const self = initial.processes.find((entry) => entry.id === 0);
	assert(
		self?.kind === "session" && Number.isSafeInteger(self.procwardPid) && self.procwardPid > 0,
		"default-on installed session owner missing",
	);
	const [reapedLeafPid, unrelatedLeafPid] = await Promise.all([leafPid(directories.reaped), leafPid(directories.unrelated)]);

	writeFileSync(join(directories.reaped, "primary-release"), "release");
	const completed = await reapedOutcome;
	const exitCode = completed.result.structuredContent?.exit_code;
	assert.equal(exitCode, 23, JSON.stringify(completed));
	await waitForGone(reapedLeafPid, "ordinary command left its detached descendant alive");
	await waitForGone(reapedTask.procwardPid, "ordinary command left its procward owner alive");
	assert(!existsSync(join(directories.reaped, "finished")), "reaped worker exited through its natural-release gate");
	const afterReap = await listProcesses(context);
	assert(!afterReap.some((entry) => entry.id === reapedTask.id), "reaped ordinary command remained in process_list");
	const unrelatedAfterReap = findTask(afterReap, directories.unrelated);
	assert(unrelatedAfterReap?.status === "running", "ordinary cleanup stopped unrelated owned work");
	assert(alive(unrelatedLeafPid), "ordinary cleanup killed the unrelated task's descendant");
	assert(alive(unrelatedTask.procwardPid), "ordinary cleanup killed the unrelated task's procward owner");
	const causalAfterReap = await challenge(directories.unrelated);

	// Explicit management still cancels the unrelated running task without touching the session owner.
	const killed = await context.executeTool("process_kill", { ids: [0, unrelatedTask.id] });
	assert.equal(killed.isError, false, JSON.stringify(killed));
	const results = killed.result.structuredContent.results;
	assert.equal(results[0].status, "not-cancellable");
	const cancellation = results[1];
	assert.equal(cancellation.id, unrelatedTask.id);
	assert.equal(cancellation.status, "confirmed", JSON.stringify(cancellation));
	assert.equal(cancellation.scope, "kernel", JSON.stringify(cancellation));
	assert.equal(cancellation.unconfirmed, false, JSON.stringify(cancellation));
	assert(Number.isSafeInteger(cancellation.exitCode), "confirmed cancellation did not preserve a primary exit status");
	const cancelled = await unrelatedOutcome;
	assert.equal(cancelled.isError, true, JSON.stringify(cancelled));
	await waitForGone(unrelatedLeafPid, "cancelled unrelated task left its detached descendant alive");
	await waitForGone(unrelatedTask.procwardPid, "cancelled unrelated task left its procward owner alive");
	assert(!existsSync(join(directories.unrelated, "finished")), "cancelled worker exited through its natural-release gate");
	const afterCancellation = await listProcesses(context);
	assert(!afterCancellation.some((entry) => entry.id === unrelatedTask.id), "cancelled task remained in process_list");

	// Keep one ordinary foreground execution owned past the end of this probe. The outer lifecycle row
	// watches this leaf and proves normal or forced Pi exit reaps a task whose lifetime was still explicit.
	const lifetimeOutcome = context.executeTool("bash", { command: timeoutCommand(directories.lifetime) });
	void lifetimeOutcome.then(
		() => {},
		() => {},
	);
	const lifetimeWait = await waitForTasks(context, [directories.lifetime]);
	const [lifetimeTask] = lifetimeWait.tasks;
	assertTaskShape(lifetimeTask, toolCallId);
	const lifetimeLeafPid = await leafPid(directories.lifetime);
	assert(alive(lifetimeLeafPid), "lifetime task descendant expired before the lifecycle handoff");
	assert(alive(lifetimeTask.procwardPid), "lifetime task procward owner expired before the lifecycle handoff");

	// Bash tool timeout cancels through the same owned scope, including detached descendants.
	const timedOut = await context.executeTool("bash", { command: timeoutCommand(directories.timeout), timeout: 3 });
	assert.equal(timedOut.isError, true, JSON.stringify(timedOut));
	assert.match(JSON.stringify(timedOut.result), /Command timed out after 3 seconds/);
	const timeoutLeafPid = await leafPid(directories.timeout);
	await waitForGone(timeoutLeafPid, "timed-out owned scope kept its detached descendant");
	const afterTimeout = await listProcesses(context);
	assert(
		!afterTimeout.some((entry) => entry.kind === "task" && entry.command.includes(commandPath(directories.timeout))),
		"timed-out owned scope kept its task",
	);
	assert(alive(lifetimeLeafPid), "timeout cleanup killed unrelated explicit-lifetime work");
	assert(findTask(afterTimeout, directories.lifetime)?.status === "running", "timeout cleanup removed the lifetime task");

	return {
		ordinaryExitCodes: [exitCode],
		selfOwnerPid: self.procwardPid,
		sessionCancellation: results[0],
		ordinary: {
			taskId: reapedTask.id,
			procwardPid: reapedTask.procwardPid,
			leafPid: reapedLeafPid,
			provenance: reapedTask.provenance,
		},
		unrelated: {
			taskId: unrelatedTask.id,
			procwardPid: unrelatedTask.procwardPid,
			leafPid: unrelatedLeafPid,
			provenance: unrelatedTask.provenance,
			causalAfterReap,
			cancellation,
		},
		lifetime: {
			taskId: lifetimeTask.id,
			procwardPid: lifetimeTask.procwardPid,
			leafPid: lifetimeLeafPid,
			provenance: lifetimeTask.provenance,
		},
		timeout: { leafPid: timeoutLeafPid, cleaned: true },
	};
}
