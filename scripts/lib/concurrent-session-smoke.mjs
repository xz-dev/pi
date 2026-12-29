import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative, sep } from "node:path";

export const MAX_OUTPUT_TAIL_CHARS = 4096;
export const MAX_ADDED_PATHS = 20;

function appendTail(current, chunk, limit = MAX_OUTPUT_TAIL_CHARS) {
	const next = current + chunk;
	return next.length <= limit ? next : next.slice(next.length - limit);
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

function startHolder(executable, session, env, startedAt) {
	const state = {
		child: null,
		pid: null,
		failed: false,
		spawnError: null,
		exitCode: null,
		signalCode: null,
		exitElapsedMs: null,
		stdout: "",
		stderr: "",
		closed: false,
		closePromise: Promise.resolve(),
	};
	try {
		const child = spawn(executable, ["--session", session, "--mode", "rpc"], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...env, PI_OFFLINE: "1" },
		});
		state.child = child;
		state.pid = child.pid ?? null;
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			state.stdout = appendTail(state.stdout, chunk);
		});
		child.stderr.on("data", (chunk) => {
			state.stderr = appendTail(state.stderr, chunk);
		});
		child.on("error", (error) => {
			state.failed = true;
			state.spawnError = error instanceof Error ? error.message : String(error);
		});
		child.on("exit", (code, signal) => {
			state.exitCode = code;
			state.signalCode = signal;
			state.exitElapsedMs = Date.now() - startedAt;
		});
		child.stdin.on("error", () => {});
		state.closePromise = new Promise((resolve) => {
			child.once("close", (code, signal) => {
				state.closed = true;
				if (state.exitElapsedMs === null) state.exitElapsedMs = Date.now() - startedAt;
				if (state.exitCode === null && code !== null) state.exitCode = code;
				if (state.signalCode === null && signal !== null) state.signalCode = signal;
				resolve();
			});
		});
		child.stdin.write('{"id":"1","type":"get_state"}\n');
	} catch (error) {
		state.failed = true;
		state.spawnError = error instanceof Error ? error.message : String(error);
		state.exitCode = 1;
		state.exitElapsedMs = Date.now() - startedAt;
		state.closed = true;
	}
	return state;
}

async function waitForClose(state, timeoutMs) {
	if (state.closed) return;
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => {
			try {
				state.child?.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
			resolve();
		}, timeoutMs);
	});
	try {
		await Promise.race([state.closePromise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

function summarizeChild(state, snapshot) {
	return {
		pid: state.pid,
		failed: snapshot.failed,
		spawnError: state.spawnError,
		exitCode: snapshot.exitCode,
		signalCode: snapshot.signalCode,
		elapsedMs: snapshot.exitElapsedMs,
		afterEof: { closed: state.closed, exitCode: state.exitCode, signalCode: state.signalCode },
		stdout: state.stdout,
		stderr: state.stderr,
	};
}

/**
 * Spawn two concurrent pi RPC processes against the same session file and
 * assert both hold session locks simultaneously. On failure, returns bounded
 * stdout/stderr tails, exit/signal codes, timings, and added lock paths so CI
 * failures remain diagnosable.
 */
export async function runConcurrentSessionSmoke(executable, options = {}) {
	const env = options.env ?? process.env;
	const budget = Number(options.deadlineMs ?? env.PI_CONCURRENT_SESSION_DEADLINE_MS);
	const deadlineMs = Number.isFinite(budget) && budget > 0 ? budget : 20_000;
	const closeTimeoutMs =
		Number.isFinite(options.closeTimeoutMs) && options.closeTimeoutMs > 0 ? options.closeTimeoutMs : 15_000;
	const runtime = options.runtimeDir ?? join(userInfo().homedir, ".pi-session-runtime");
	const before = new Set(filesUnder(runtime));
	// A commit lock, a takeover, or two different sessions cannot prove concurrent occupancy.
	function newHolders() {
		const slots = new Map();
		let most = [];
		for (const path of filesUnder(runtime)) {
			if (before.has(path) || !path.endsWith(".lock") || path.endsWith(`${sep}takeover.lock`)) continue;
			const slot = dirname(path);
			if (!slot.endsWith(`${sep}live`)) continue;
			const holders = slots.get(slot) ?? [];
			holders.push(path);
			slots.set(slot, holders);
			if (holders.length > most.length) most = holders;
		}
		return most;
	}
	const dir = mkdtempSync(join(tmpdir(), "pi-concurrent-session-"));
	const session = join(dir, "session.jsonl");
	// A header alone makes both startups write initial settings under the exclusive commit lock.
	// Resume an existing conversation to test two live holders, not two concurrent writers.
	const timestamp = "2020-01-01T00:00:00.000Z";
	const entries = [
		{ type: "session", version: 3, id: "e2e", timestamp, cwd: dir },
		{ type: "thinking_level_change", id: "00000001", parentId: null, timestamp, thinkingLevel: "off" },
		{ type: "message", id: "00000002", parentId: "00000001", timestamp, message: { role: "user", content: "fixture", timestamp: Date.parse(timestamp) } },
	];
	writeFileSync(session, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

	const startedAt = Date.now();
	const first = startHolder(executable, session, env, startedAt);
	const second = startHolder(executable, session, env, startedAt);
	let addedFiles = [];
	let firstSnapshot;
	let secondSnapshot;
	let holdElapsedMs = 0;

	try {
		const deadline = startedAt + deadlineMs;
		while (Date.now() < deadline) {
			if (first.failed || second.failed) break;
			if (first.exitCode !== null || second.exitCode !== null || first.signalCode !== null || second.signalCode !== null) {
				break;
			}
			addedFiles = newHolders();
			if (addedFiles.length >= 2) break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		addedFiles = newHolders();
		holdElapsedMs = Date.now() - startedAt;
		firstSnapshot = {
			failed: first.failed,
			exitCode: first.exitCode,
			signalCode: first.signalCode,
			exitElapsedMs: first.exitElapsedMs,
		};
		secondSnapshot = {
			failed: second.failed,
			exitCode: second.exitCode,
			signalCode: second.signalCode,
			exitElapsedMs: second.exitElapsedMs,
		};
	} finally {
		for (const state of [first, second]) {
			try {
				state.child?.stdin.end();
			} catch {
				// The process never started.
			}
		}
		await Promise.all([waitForClose(first, closeTimeoutMs), waitForClose(second, closeTimeoutMs)]);
		rmSync(dir, { recursive: true, force: true });
	}

	const held =
		holdElapsedMs <= deadlineMs &&
		addedFiles.length >= 2 &&
		!firstSnapshot.failed &&
		!secondSnapshot.failed &&
		firstSnapshot.exitCode === null &&
		secondSnapshot.exitCode === null &&
		firstSnapshot.signalCode === null &&
		secondSnapshot.signalCode === null;
	if (held && [first, second].every((state) => state.closed && !state.failed && state.exitCode === 0 && state.signalCode === null)) {
		return { status: "passed", executable, elapsedMs: holdElapsedMs };
	}
	const addedPaths = addedFiles.slice(0, MAX_ADDED_PATHS).map((path) => relative(runtime, path));
	return {
		status: "failed",
		executable,
		elapsedMs: holdElapsedMs,
		deadlineMs,
		runtime,
		added: addedFiles.length,
		addedPaths,
		addedPathsTruncated: addedFiles.length > MAX_ADDED_PATHS,
		first: summarizeChild(first, firstSnapshot),
		second: summarizeChild(second, secondSnapshot),
		error: held
			? "pi session holders did not exit cleanly after EOF"
			: `pi executable did not hold two session locks (added ${addedFiles.length}, exits ${firstSnapshot.exitCode}/${secondSnapshot.exitCode}, signals ${firstSnapshot.signalCode}/${secondSnapshot.signalCode})`,
	};
}
