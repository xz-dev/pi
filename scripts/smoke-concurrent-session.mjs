#!/usr/bin/env node
// Release e2e. The argument is the pi executable the publish smoke staged.
// That process has to take the session locks itself. This script does not
// import the source tree and does not load the addon on its behalf.

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const executable = process.argv[2];
if (!executable) {
	console.error("usage: smoke-concurrent-session.mjs <pi-executable>");
	process.exit(1);
}

function filesUnder(dir) {
	let names;
	try {
		names = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const found = [];
	for (const name of names) {
		const path = join(dir, name.name);
		if (name.isDirectory()) found.push(...filesUnder(path));
		else found.push(path);
	}
	return found;
}

const runtime = join(userInfo().homedir, ".pi-session-runtime");
const before = new Set(filesUnder(runtime));
const dir = mkdtempSync(join(tmpdir(), "pi-concurrent-session-"));
const session = join(dir, "session.jsonl");
writeFileSync(
	session,
	`${JSON.stringify({ type: "session", version: 3, id: "e2e", timestamp: "2020-01-01T00:00:00.000Z", cwd: dir })}\n`,
);

function hold() {
	try {
		const child = spawn(executable, ["--session", session, "--mode", "rpc"], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, PI_OFFLINE: "1" },
		});
		child.on("error", () => {
			child.failed = true;
		});
		child.stdout.on("data", () => {});
		child.stderr.on("data", () => {});
		child.stdin.on("error", () => {});
		child.stdin.write('{"id":"1","type":"get_state"}\n');
		return child;
	} catch {
		return {
			failed: true,
			exitCode: 1,
			stdin: { end() {} },
			on(event, callback) {
				if (event === "exit") callback(1);
			},
		};
	}
}

const first = hold();
const second = hold();
try {
	const budget = Number(process.env.PI_CONCURRENT_SESSION_DEADLINE_MS);
	const deadline = Date.now() + (Number.isFinite(budget) && budget > 0 ? budget : 20_000);
	let added = 0;
	while (Date.now() < deadline) {
		if (first.failed || second.failed) break;
		// Both processes have already exited, so neither is holding a lock.
		if (first.exitCode !== null && second.exitCode !== null) break;
		added = filesUnder(runtime).filter((path) => !before.has(path)).length;
		if (added >= 2 && first.exitCode === null && second.exitCode === null) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	if (added < 2 || first.failed || second.failed || first.exitCode !== null || second.exitCode !== null) {
		throw new Error(
			`pi executable did not hold two session locks (added ${added}, exits ${first.exitCode}/${second.exitCode})`,
		);
	}
	console.log(JSON.stringify({ status: "passed", executable }));
} finally {
	// Listen before closing stdin. A child that has already exited will not emit
	// "exit" again, and waiting for it leaves this top-level await unsettled.
	const waits = [first, second].map(
		(child) =>
			child.failed || child.exitCode !== null
				? Promise.resolve()
				: new Promise((resolve) => child.on("exit", resolve)),
	);
	for (const child of [first, second]) {
		try {
			child.stdin.end();
		} catch {
			// The process never started.
		}
	}
	await Promise.all(waits);
	rmSync(dir, { recursive: true, force: true });
}
