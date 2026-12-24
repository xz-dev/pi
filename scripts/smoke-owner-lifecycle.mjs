#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bunTarget, isMainModulePath } from "./lib/bun-targets.mjs";
import { assertWindowsOwnerGate, smokeWindowsOwnerGate, stageWindowsOwnerGate } from "./smoke-windows-owner-gate.mjs";

// Absolute System32 paths: Git for Windows puts GNU coreutils (e.g. whoami) on PATH.
const windowsTool = (name) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
function query(command, args) {
	// Cold PowerShell start on hosted Windows arm64 runners exceeds 10s.
	const result = spawnSync(command, args, { encoding: "utf8", timeout: 60_000 });
	if (result.status !== 0) throw new Error(`${command}: ${result.stderr || result.error?.message || result.status}`);
	return result.stdout.trim();
}

export function ownerLifecycleEnvironment(source) {
	const env = { ...source };
	for (const key of [
		"PI_PROCESS_OWNER_PID",
		"PI_PROCESS_OWNER_PENDING",
		"PI_PROCESS_OWNER_BINARY",
		"PI_STARTUP_BENCHMARK",
		"PI_PROCWARD_BIN",
		"PI_PACKAGE_DIR",
		"PI_NO_PROCESS_OWNERSHIP",
		"PI_PROCWARD_BOOTSTRAP_NONCE",
		"PROCWARD_PROTOCOL",
		"PROCWARD_OWNER_PID",
		"PROCWARD_PRIMARY_PID",
		"PROCWARD_CONTRACT_ID",
		"PROCWARD_LIFECYCLE_FD",
		"PROCWARD_LIFECYCLE_HANDLE",
	])
		delete env[key];
	return env;
}

export function ownerIdentity() {
	if (process.platform === "win32") {
		const token = JSON.parse(
			query(windowsTool("WindowsPowerShell\\v1.0\\powershell.exe"), [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"$i=[Security.Principal.WindowsIdentity]::GetCurrent(); $p=New-Object Security.Principal.WindowsPrincipal($i); @{name=$i.Name; elevated=$p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); groups=@($i.Groups | ForEach-Object {$_.Value})} | ConvertTo-Json -Compress",
			]),
		);
		const groups = query(windowsTool("whoami.exe"), ["/groups", "/fo", "csv"]);
		return {
			...token,
			tokenGroups: groups,
			mediumIntegrity: /S-1-16-8192\b/.test(groups),
			adminGroup: token.groups.includes("S-1-5-32-544"),
			elevated: token.elevated || /S-1-16-(12288|16384)/.test(groups),
		};
	}
	const identity = {
		uid: process.getuid(),
		euid: process.geteuid(),
		gid: process.getgid(),
		egid: process.getegid(),
		groups: process.getgroups(),
		credentials: query("id", []),
		elevated: process.getuid() === 0 || process.geteuid() === 0,
	};
	if (process.platform === "linux") {
		identity.capabilities = Object.fromEntries(
			[...readFileSync("/proc/self/status", "utf8").matchAll(/^(Cap\w+):\s*([0-9a-f]+)$/gm)].map((match) => [
				match[1],
				match[2],
			]),
		);
		if (!["CapPrm", "CapEff", "CapAmb"].every((key) => /^[0-9a-f]+$/.test(identity.capabilities[key] ?? "")))
			throw new Error("Linux capability evidence missing");
		identity.elevated ||= ["CapPrm", "CapEff", "CapAmb"].some(
			(key) => BigInt(`0x${identity.capabilities[key]}`) !== 0n,
		);
		identity.groupNames = query("id", ["-Gn"]).split(/\s+/);
		// Root-equivalent groups: sudo/wheel/admin grant root, docker/lxd grant a root container. Hosted CI runners have them.
		identity.rootEquivalentGroup = identity.groupNames.some((name) =>
			["root", "sudo", "wheel", "admin", "docker", "lxd"].includes(name),
		);
	} else if (process.platform === "freebsd") {
		identity.groupNames = query("id", ["-Gn"]).split(/\s+/);
		identity.adminGroup = identity.groupNames.some((name) => name === "wheel" || name === "operator");
		// FreeBSD has Capsicum capability mode, not Linux capability bitsets.
		identity.capabilities = {
			kind: "Capsicum/credential flags",
			procstat: query("procstat", ["-s", String(process.pid)]),
		};
	} else if (process.platform === "darwin") {
		identity.groupNames = query("id", ["-Gn"]).split(/\s+/);
		identity.adminGroup = identity.groupNames.includes("admin");
	} else throw new Error(`owner identity unsupported: ${process.platform}`);
	return identity;
}

// Exactly one post-exit lookup. Zombies cannot run; permission/query errors are failures, not absence.
export function ownerProcessAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`invalid fixture PID: ${pid}`);
	if (process.platform === "linux") {
		try {
			return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
		} catch (error) {
			if (error.code === "ENOENT" || error.code === "ESRCH") return false;
			throw error;
		}
	}
	if (process.platform === "win32") {
		return (
			query(windowsTool("WindowsPowerShell\\v1.0\\powershell.exe"), [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) {'alive'} else {'gone'}`,
			]) === "alive"
		);
	}
	const result = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 10_000 });
	if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return false;
	if (result.status !== 0 || !result.stdout.trim())
		throw new Error(`PID lookup failed: ${result.stderr || result.error?.message || result.status}`);
	return !result.stdout.trim().startsWith("Z");
}

export function assertNonadminIdentity(identity, os) {
	if (
		identity?.elevated !== false ||
		identity.adminGroup === true ||
		(os === "windows" && identity.mediumIntegrity !== true)
	)
		throw new Error("owner lifecycle missing nonadmin identity");
}

export function ownerPrivilegeDropRequired(platform, identity, env) {
	// The musl container receives only PI_XZ_* from the workflow, not CI/GITHUB_ACTIONS.
	return (
		(env.CI === "true" ||
			env.GITHUB_ACTIONS === "true" ||
			["pinned-musl-container", "freebsd-vm"].includes(env.PI_XZ_EXECUTOR)) &&
		["linux", "freebsd", "darwin", "win32"].includes(platform) &&
		(identity.uid === 0 ||
			identity.euid === 0 ||
			identity.elevated === true ||
			identity.adminGroup === true ||
			identity.rootEquivalentGroup === true)
	);
}

/** The Node single-file distribution ends in a PINODE01 footer and embeds no Bun runtime. */
export function isNodeDistributionExecutable(executable) {
	try {
		const bytes = readFileSync(executable);
		return bytes.length >= 104 && bytes.subarray(bytes.length - 104, bytes.length - 96).toString("latin1") === "PINODE01";
	} catch {
		return false;
	}
}

/**
 * Node distribution owner rows carry `bun: null` because the shipped runtime is the private Node.
 * Every row must agree on that; a row claiming a Bun version fails.
 */
export function nodeDistributionRowsReportNoBun(rows) {
	return rows.length > 0 && rows.every((row) => row.pi !== undefined && (row.pi.bun ?? null) === null);
}

export function artifactBunFromOwnerRows(rows) {
	const missing = rows.filter((row) => typeof row.pi?.bun !== "string" || !row.pi.bun.trim()).map(({ name }) => name);
	const versions = [
		...new Set(rows.map((row) => row.pi?.bun).filter((version) => typeof version === "string" && version.trim())),
	];
	const reasons = [];
	if (!rows.length) reasons.push("no owner rows");
	if (missing.length) reasons.push(`missing embedded Bun version: ${missing.join(", ")}`);
	if (versions.length > 1) reasons.push(`owner rows disagree on embedded Bun version: ${versions.join(", ")}`);
	return { artifactBunVersion: reasons.length ? null : versions[0], artifactBunError: reasons.join("; ") || null };
}

export function assertOwnerLifecycle(evidence, os) {
	assertNonadminIdentity(evidence?.identity, os);
	const expected = [
		"normal-double-fork",
		"kill-double-fork",
		"normal-setsid",
		"kill-setsid",
		...(os === "windows" ? ["normal-installed-task", "kill-installed-task"] : []),
		...(os === "darwin" ? ["darwin-fast-escape"] : []),
	];
	if (JSON.stringify(evidence.rows?.map(({ name }) => name)) !== JSON.stringify(expected))
		throw new Error("owner lifecycle row inventory mismatch");
	for (const row of evidence.rows) {
		// A helper override is never the shipped embedded product.
		if (row.pi?.developmentNativeOverride)
			throw new Error("development helper cannot attest the final embedded product");
		if (
			row.guardExpired === true ||
			row.aliveBefore !== true ||
			row.peerAlive !== true ||
			row.immediateChecks !== 1 ||
			typeof row.aliveAfter !== "boolean"
		)
			throw new Error(`owner lifecycle invalid observation: ${row.name}`);
		if (row.name === "darwin-fast-escape") {
			if (row.status !== "known-limitation" || !row.limitation)
				throw new Error("Darwin fast escape must be labeled known-limitation");
		} else if (row.status !== "passed" || row.aliveAfter !== false)
			throw new Error(`owner lifecycle containment failed: ${row.name}`);
		if (row.name.endsWith("installed-task")) {
			const proof = row.pi?.installed;
			const positive = (value) => Number.isSafeInteger(value) && value > 0;
			const tasks = [proof?.ordinary, proof?.unrelated, proof?.lifetime];
			const validOwnedWork = (task) =>
				positive(task?.taskId) &&
				positive(task.procwardPid) &&
				positive(task.leafPid) &&
				task.provenance?.toolName === "bash" &&
				typeof task.provenance.toolCallId === "string" &&
				task.provenance.toolCallId.length > 0;
			const cancellation = proof?.unrelated?.cancellation;
			if (
				JSON.stringify(proof?.ordinaryExitCodes) !== "[23]" ||
				!positive(proof?.selfOwnerPid) ||
				proof.sessionCancellation?.status !== "not-cancellable" ||
				!tasks.every(validOwnedWork) ||
				new Set(tasks.map((task) => task.taskId)).size !== 3 ||
				proof.ordinary.procwardPid === proof.unrelated.procwardPid ||
				proof.ordinary.leafPid === proof.unrelated.leafPid ||
				cancellation?.id !== proof.unrelated.taskId ||
				cancellation.status !== "confirmed" ||
				cancellation.unconfirmed !== false ||
				cancellation.scope !== "kernel" ||
				!Number.isSafeInteger(cancellation.exitCode) ||
				!/^[0-9a-f]{32}$/.test(proof.unrelated.causalAfterReap ?? "") ||
				proof.timeout?.cleaned !== true ||
				!positive(proof.timeout.leafPid)
			)
				throw new Error(`installed ownership tool chain unconfirmed: ${row.name}`);
		}
	}
	if (os === "windows" && evidence.nodeDistribution === true) {
		if (!nodeDistributionRowsReportNoBun(evidence.rows) || (evidence.artifactBunVersion ?? null) !== null)
			throw new Error("owner lifecycle Node distribution rows must all report no embedded Bun");
	} else if (os === "windows") {
		const { artifactBunVersion, artifactBunError } = artifactBunFromOwnerRows(evidence.rows);
		if (!artifactBunVersion || evidence.artifactBunVersion !== artifactBunVersion)
			throw new Error(`owner lifecycle artifact Bun version invalid: ${artifactBunError ?? "differs from owner rows"}`);
	}
	if (evidence.status !== "passed") throw new Error("owner lifecycle did not pass");
}

/** Resolve with the completion value, or undefined when it does not settle within `ms`. */
async function waitForCompletion(completion, isExited, ms) {
	let timer;
	const expired = new Promise((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	try {
		const value = await Promise.race([completion, expired]);
		return isExited() ? value : undefined;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Append one immediately flushed phase marker. A hung child never writes its evidence JSON, so the
 * parent reads this trail after its own timeout to learn which phase the child was in.
 */
export function ownerLifecycleBreadcrumb(path, phase, detail = "") {
	if (!path) return;
	try {
		appendFileSync(path, `${new Date().toISOString()} pid=${process.pid} ${phase}${detail ? ` ${detail}` : ""}
`);
	} catch {
		// Diagnostics must never change the smoke outcome.
	}
}

/**
 * Windows: TerminateProcess on the direct child leaves procward/Node descendants alive, and any
 * descendant that inherited the stdout/stderr pipes keeps the child's "close" event pending.
 * Terminate the whole tree so teardown cannot wait forever on those pipes.
 */
function terminateChildTree(child) {
	if (process.platform === "win32" && Number.isSafeInteger(child.pid) && child.pid > 0) {
		spawnSync(windowsTool("taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
			stdio: "ignore",
			timeout: 30_000,
		});
	}
	try {
		child.kill("SIGKILL");
	} catch {}
}

export async function smokeOwnerLifecycle(
	executable,
	target,
	{
		timeoutMs = 60_000,
		windowsGateRoot = process.env.PI_WINDOWS_GATE_ROOT,
		breadcrumbPath = process.env.PI_OWNER_BREADCRUMBS,
	} = {},
) {
	const started = performance.now();
	const mark = (phase, detail = "") => ownerLifecycleBreadcrumb(breadcrumbPath, phase, detail);
	const nodeDistribution = isNodeDistributionExecutable(executable);
	const evidence = {
		status: "failed",
		identity: null,
		rows: [],
		...artifactBunFromOwnerRows([]),
		path: "validated procward bootstrap + explicit extension factory; no model, prompt or API",
		peerPid: null,
	};
	try {
		evidence.identity = ownerIdentity();
		assertNonadminIdentity(evidence.identity, target.os);
	} catch (error) {
		evidence.error = error.message;
		return evidence;
	}
	mark("child-start", `platform=${process.platform}`);
	const work = mkdtempSync(join(tmpdir(), "pi-owner-smoke-"));
	const fixtures = fileURLToPath(new URL("./fixtures/owner/", import.meta.url));
	const peer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	const peerStarted = new Promise((resolve, reject) => {
		peer.once("spawn", resolve);
		peer.once("error", reject);
	});
	try {
		await peerStarted;
		evidence.peerPid = peer.pid;
		for (const name of [
			"normal-double-fork",
			"kill-double-fork",
			"normal-setsid",
			"kill-setsid",
			...(target.os === "windows" ? ["normal-installed-task", "kill-installed-task"] : []),
			...(target.os === "darwin" ? ["darwin-fast-escape"] : []),
		]) {
			const pidFile = join(work, `${name}.pid`);
			const ready = join(work, `${name}.ready`);
			const release = join(work, `${name}.release`);
			const row = { name, status: "failed", immediateChecks: 0 };
			evidence.rows.push(row);
			mark("case-start", name);
			const installedTask = name.endsWith("installed-task");
			const env = {
				...ownerLifecycleEnvironment(process.env),
				PI_OFFLINE: "1",
				PI_CODING_AGENT_DIR: work,
				HOME: work,
				USERPROFILE: work,
				PI_OWNER_RUNTIME: process.execPath,
				PI_OWNER_FIXTURES: fixtures,
				PI_OWNER_PID_FILE: pidFile,
				PI_OWNER_READY: ready,
				PI_OWNER_RELEASE: release,
				PI_OWNER_TASK_DIR: join(work, `${name}-tasks`),
				PI_OWNER_CASE:
					name === "darwin-fast-escape" ? "fast-escape" : name.endsWith("double-fork") ? "double-fork" : "setsid",
			};
			const child = spawn(
				executable,
				[
					"-p",
					"--no-session",
					"--no-skills",
					"--no-prompt-templates",
					"--no-themes",
					"--no-context-files",
					"-e",
					join(fixtures, installedTask ? "installed-probe.mjs" : "extension.mjs"),
					...(installedTask ? ["--provider", "owner-acceptance", "--model", "owner-1", "owner acceptance"] : []),
				],
				{ cwd: work, env, stdio: ["ignore", "pipe", "pipe"] },
			);
			// pi -p prints the agent loop outcome, including tool errors from a failing fixture
			// assertion, on stdout — discarding it makes a not-ready fixture undiagnosable.
			let stdout = "";
			child.stdout.on("data", (chunk) => {
				stdout = (stdout + chunk).slice(-4096);
			});
			let stderr = "";
			child.stderr.on("data", (chunk) => {
				stderr = (stderr + chunk).slice(-2048);
			});
			let exited = false;
			const completion = new Promise((resolve) => {
				child.once("error", (error) => {
					exited = true;
					resolve({ error: error.message });
				});
				child.once("close", (code, signal) => {
					exited = true;
					resolve({ code, signal });
				});
			});
			let guardExpired = false;
			const guard = setTimeout(() => {
				guardExpired = true;
				terminateChildTree(child);
			}, timeoutMs);
			let pid;
			try {
				const deadline = Date.now() + timeoutMs;
				while (!existsSync(ready)) {
					if (exited || Date.now() >= deadline)
					throw new Error(`fixture not ready: stderr: ${stderr} stdout: ${stdout}`);
					await delay(10);
				}
				mark("case-ready", name);
				pid = Number(readFileSync(pidFile, "utf8").trim());
				row.descendantPid = pid;
				row.pi = JSON.parse(readFileSync(ready, "utf8"));
				row.aliveBefore = ownerProcessAlive(pid);
				if (!row.aliveBefore) throw new Error("fixture expired before owner exit");
				if (process.platform !== "win32" && row.pi.uid !== evidence.identity.uid)
					throw new Error("Pi UID differs from identity probe");
				if (name.startsWith("kill-")) {
					row.termination = process.platform === "win32" ? "SIGTERM (TerminateProcess)" : "SIGTERM";
					child.kill("SIGTERM");
				} else writeFileSync(release, "exit");
				// Evidence path: never tree-kill here, surviving descendants are what aliveAfter checks.
				// A bounded wait turns a close held open by inherited pipes into a failed row, not a hang.
				row.exit = (await waitForCompletion(completion, () => exited, timeoutMs)) ?? { closeTimedOut: true };
				if (row.exit.closeTimedOut) row.error = "pi did not close its stdio after exit within the case budget";
				mark("case-exited", `${name} code=${row.exit.code ?? "null"} signal=${row.exit.signal ?? "null"}`);
				row.guardExpired = guardExpired;
				row.aliveAfter = ownerProcessAlive(pid);
				row.immediateChecks = 1;
				row.peerAlive = ownerProcessAlive(peer.pid);
				if (name === "darwin-fast-escape") {
					row.status = "known-limitation";
					row.limitation =
						"Darwin 25ms sweep can miss setsid + reparent before first snapshot; either outcome is not containment proof";
				} else if (
					!row.aliveAfter &&
					row.peerAlive &&
					!guardExpired &&
					!row.exit.error &&
					!row.exit.closeTimedOut &&
					(name.startsWith("kill-") || row.exit.code === 0)
				)
					row.status = "passed";
			} catch (error) {
				row.error = error.message;
			} finally {
				row.peerAlive ??= ownerProcessAlive(peer.pid);
				clearTimeout(guard);
				if (!exited) {
					mark("case-teardown", name);
					terminateChildTree(child);
					if (!(await waitForCompletion(completion, () => exited, 30_000)))
						row.error ??= "pi stdio stayed open after terminating its process tree";
				}
				mark("case-done", `${name} status=${row.status}`);
				// On the failure path exit evidence is as decisive as output: a child gone
				// before ready tells a different story than one still running when killed.
				row.exit ??= await completion;
				// Cleanup is after evidence, never a second acceptance lookup or expiry credit.
				if (pid === undefined && existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8").trim());
				if (row.aliveAfter !== false && Number.isSafeInteger(pid) && pid > 1) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			}
		}
		Object.assign(evidence, artifactBunFromOwnerRows(evidence.rows));
		if (nodeDistribution) evidence.nodeDistribution = true;
		if (target.os === "windows") mark("windows-gate-start");
		if (target.os === "windows")
			evidence.windowsRuntimeGate = smokeWindowsOwnerGate(
				executable,
				target,
				evidence.rows[0]?.pi?.owner,
				evidence.identity,
				{ work: windowsGateRoot, artifactBunVersion: evidence.artifactBunVersion, nodeDistribution },
			);
		if (target.os === "windows") mark("windows-gate-done", evidence.windowsRuntimeGate?.status ?? "missing");
		evidence.status = "passed";
		try {
			assertOwnerLifecycle(evidence, target.os);
			if (target.os === "windows" && evidence.windowsRuntimeGate.status !== "passed")
				throw new Error(evidence.windowsRuntimeGate.error);
		} catch (error) {
			evidence.status = "failed";
			evidence.error = error.message;
		}
		evidence.elapsedMs = Math.round(performance.now() - started);
		return evidence;
	} finally {
		mark("child-cleanup");
		peer.kill("SIGKILL");
		try {
			// Windows refuses to remove a directory that a leaked descendant still uses.
			// That cleanup error must not replace the evidence (or the original failure).
			rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch (error) {
			evidence.cleanupError = error.message;
			if (evidence.status === "passed") {
				evidence.status = "failed";
				evidence.error ??= "owner smoke scratch cleanup failed: " + error.message;
			}
		}
		mark("child-end", evidence.status);
	}
}

// Account creation is CI-only. The child probes its own token before spawning any fixtures.
export async function smokeOwnerLifecycleAsNonadmin(
	executable,
	target,
	{ platform = process.platform, env = process.env, identityProbe = ownerIdentity, run = spawnSync } = {},
) {
	let identity;
	try {
		identity = identityProbe();
	} catch (error) {
		return {
			status: "failed",
			identity: null,
			rows: [],
			...artifactBunFromOwnerRows([]),
			error: `owner identity probe failed: ${error.message}`,
		};
	}
	if (!ownerPrivilegeDropRequired(platform, identity, env)) {
		if (platform !== "win32" || env.PI_WINDOWS_GATE_ROOT)
			return smokeOwnerLifecycle(executable, target, {
				timeoutMs: target.emulated ? 180_000 : 60_000,
			});
		const scratch = mkdtempSync(join(tmpdir(), "pi-windows-gate-"));
		try {
			stageWindowsOwnerGate(scratch, { env, run });
			return await smokeOwnerLifecycle(executable, target, { windowsGateRoot: scratch });
		} catch (error) {
			return { status: "failed", identity, rows: [], ...artifactBunFromOwnerRows([]), error: error.message };
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}
	const user = "pi-owner-smoke";
	// A privileged non-root POSIX runner (Darwin admin, Linux sudo/docker) provisions and launches through sudo -n.
	const viaSudo = platform !== "win32" && (platform === "darwin" || identity.uid !== 0);
	const sudo = (file, args) => (viaSudo ? ["sudo", ["-n", file, ...args]] : [file, args]);
	const privilegeDrop = {
		method: platform === "win32" ? "Start-Process -Credential" : viaSudo ? "sudo -u" : "su -m",
		user,
		verifiedNonadmin: false,
	};
	let work;
	let created = false;
	let evidence = { status: "failed", identity: null, rows: [], ...artifactBunFromOwnerRows([]), privilegeDrop };
	// Bounded per-step trail so one CI round exposes every failing layer, not just the first symptom.
	const tail = (value) =>
		typeof value === "string" ? value.slice(-4096) : value == null ? null : String(value).slice(-4096);
	const steps = [];
	const secrets = [];
	privilegeDrop.diagnostics = { steps };
	const traced = (file, args, options = {}) => {
		const result = run(file, args, { encoding: "utf8", timeout: 120_000, ...options });
		// Passwords appear only in argv of account creation and the launcher command; never record them.
		steps.push({
			file,
			args: args.map((value) => (secrets.some((secret) => value.includes(secret)) ? "<redacted>" : value)),
			status: result.status ?? null,
			signal: result.signal ?? null,
			error: result.error?.message ?? null,
			stderr: tail(result.stderr),
		});
		return result;
	};
	const command = (file, args, options = {}) => {
		const result = traced(file, args, options);
		if (result.status !== 0) throw new Error(`${file}: ${result.stderr || result.error?.message || result.status}`);
		return result;
	};
	const ps = (value) => `'${value.replaceAll("'", "''")}'`;
	try {
		// Never reuse or delete a pre-existing account, including on self-hosted CI.
		const lookup = run(platform === "win32" ? "net.exe" : "id", platform === "win32" ? ["user", user] : ["-u", user], {
			encoding: "utf8",
			timeout: 10_000,
		});
		if (lookup.status !== (platform === "win32" ? 2 : 1))
			throw new Error(
				`cannot create dedicated user: account exists or lookup failed (${lookup.status ?? lookup.error?.message})`,
			);
		// Windows: not under %SystemRoot%\Temp, which standard users cannot execute from; a drive-root directory
		// carries only the explicit ACEs granted below.
		if (platform === "win32" && !env.SystemDrive) throw new Error("SystemDrive is not set");
		work = mkdtempSync(join(platform === "win32" ? `${env.SystemDrive}${sep}` : "/tmp", "pi-owner-nonadmin-"));
		// net user otherwise prompts for confirmation for passwords longer than 14 characters.
		const password = `Pi!9${randomBytes(8).toString("base64url").slice(0, 10)}`;
		secrets.push(password);
		if (platform === "freebsd") command(...sudo("pw", ["useradd", user, "-m", "-d", work, "-s", "/bin/sh", "-G", ""]));
		else if (platform === "darwin")
			command(...sudo("sysadminctl", ["-addUser", user, "-password", password, "-home", work, "-shell", "/bin/sh"]));
		else if (platform === "win32") command("net.exe", ["user", user, password, "/add"]);
		else
			command(
				...sudo("sh", [
					"-c",
					'if command -v useradd >/dev/null; then exec useradd -m -d "$1" -s /bin/sh "$2"; else exec adduser -D -h "$1" -s /bin/sh "$2"; fi',
					"sh",
					work,
					user,
				]),
			);
		created = true;
		const runtime = join(work, basename(process.execPath));
		const staged = join(work, target.executable);
		copyFileSync(process.execPath, runtime);
		copyFileSync(executable, staged);
		const scripts = join(work, "scripts");
		mkdirSync(join(scripts, "lib"), { recursive: true });
		copyFileSync(fileURLToPath(import.meta.url), join(scripts, "smoke-owner-lifecycle.mjs"));
		copyFileSync(
			fileURLToPath(new URL("./lib/bun-targets.mjs", import.meta.url)),
			join(scripts, "lib", "bun-targets.mjs"),
		);
		copyFileSync(
			fileURLToPath(new URL("./smoke-windows-owner-gate.mjs", import.meta.url)),
			join(scripts, "smoke-windows-owner-gate.mjs"),
		);
		if (platform === "win32") stageWindowsOwnerGate(work, { env, run: traced });
		cpSync(fileURLToPath(new URL("./fixtures/owner/", import.meta.url)), join(scripts, "fixtures", "owner"), {
			recursive: true,
		});
		mkdirSync(join(work, "tmp"));
		const childEnv = {
			PATH:
				platform === "win32"
					? `${work};${env.SystemRoot}\\System32;${env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`
					: `${work}:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin`,
			HOME: work,
			USERPROFILE: work,
			USER: user,
			LOGNAME: user,
			TMPDIR: join(work, "tmp"),
			TMP: join(work, "tmp"),
			TEMP: join(work, "tmp"),
			CI: "true",
			PI_OFFLINE: "1",
		};
		if (platform === "win32") childEnv.PI_WINDOWS_GATE_ROOT = work;
		const breadcrumbs = join(work, "owner-breadcrumbs.log");
		childEnv.PI_OWNER_BREADCRUMBS = breadcrumbs;
		privilegeDrop.path = childEnv.PATH;
		const args = [join(scripts, "smoke-owner-lifecycle.mjs"), staged, target.id, join(work, "child-evidence.json")];
		let result;
		const timeout = platform === "win32" ? 1_200_000 : target.emulated ? 1_050_000 : 420_000;
		if (platform === "win32") {
			const account = `${env.COMPUTERNAME}\\${user}`;
			// Protect each directory's own DACL, then reset its contents to inherit it. `/inheritance:r ... /T` would strip
			// files' inherited ACEs while (OI)(CI) grants never apply to files, leaving node.exe with an empty DACL.
			const secure = (directory, access) => {
				command("icacls.exe", [
					directory,
					"/inheritance:r",
					"/grant:r",
					`${account}:(OI)(CI)${access}`,
					"*S-1-5-18:(OI)(CI)F",
					"*S-1-5-32-544:(OI)(CI)F",
					"/Q",
				]);
				command("icacls.exe", [join(directory, "*"), "/reset", "/T", "/Q"]);
			};
			secure(work, "F");
			for (const directory of ["packages", "node_modules", "scripts"]) secure(join(work, directory), "RX");
			privilegeDrop.diagnostics.acl = ["", "node.exe", "scripts"].map((entry) =>
				tail(run("icacls.exe", [join(work, entry)], { encoding: "utf8", timeout: 30_000 }).stdout),
			);
			const launcher = join(work, "launch.ps1");
			// Preflight each runtime layer as the dropped user, all to stderr, so one CI round reports every blocked layer.
			const preflight = [
				[`${env.SystemRoot}\\System32\\cmd.exe`, "/d", "/c", "ver"],
				[runtime, "--version"],
				[runtime, "--experimental-strip-types", "-e", "0"],
				...(existsSync(join(work, "bun.exe")) ? [[join(work, "bun.exe"), "--version"]] : []),
				[`${env.SystemRoot}\\System32\\whoami.exe`, "/groups"],
			];
			const probes = preflight
				.map(
					(probe) =>
						`try { $o = & ${probe.map(ps).join(" ")} 2>&1 | Out-String; [Console]::Error.WriteLine("preflight ${probe.slice(1).join(" ").replaceAll('"', "")}: exit $LASTEXITCODE $o") } catch { [Console]::Error.WriteLine("preflight ${probe.slice(1).join(" ").replaceAll('"', "")}: $($_.Exception.Message)") }`,
				)
				.join("\n");
			writeFileSync(
				launcher,
				`${Object.entries(childEnv)
					.map(([key, value]) => `$env:${key}=${ps(value)}`)
					.join(
						"\n",
					)}\nRemove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue\n${probes}\n$ErrorActionPreference='Stop'\n& ${[runtime, ...args].map(ps).join(" ")}\nexit $LASTEXITCODE\n`,
			);
			const stdout = join(work, "stdout.txt");
			const stderr = join(work, "stderr.txt");
			result = traced(
				"powershell.exe",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`$ErrorActionPreference='Stop'; $c=New-Object System.Management.Automation.PSCredential(${ps(account)}, (ConvertTo-SecureString ${ps(password)} -AsPlainText -Force)); $p=Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Credential $c -LoadUserProfile -WorkingDirectory ${ps(work)} -ArgumentList ${ps(`-NoProfile -NonInteractive -File "${launcher}"`)} -RedirectStandardOutput ${ps(stdout)} -RedirectStandardError ${ps(stderr)} -Wait -PassThru; exit $p.ExitCode`,
				],
				{ encoding: "utf8", timeout, cwd: work },
			);
			if (existsSync(stdout)) result.stdout = readFileSync(stdout, "utf8").replace(/^\uFEFF/, "");
			if (existsSync(stderr)) result.stderr = `${result.stderr ?? ""}${readFileSync(stderr, "utf8")}`;
		} else {
			chmodSync(runtime, 0o755);
			chmodSync(staged, 0o755);
			command(...sudo("chown", ["-R", user, work]));
			const invocation = [
				"env",
				"-i",
				...Object.entries(childEnv).map(([key, value]) => `${key}=${value}`),
				runtime,
				...args,
			];
			result = viaSudo
				? // The non-root runner cannot chdir into scratch once it is chowned 0700 to the dropped user.
					traced("sudo", ["-n", "-u", user, "-H", ...invocation], { encoding: "utf8", timeout, cwd: "/" })
				: traced(
						"su",
						["-m", user, "-c", `exec ${invocation.map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(" ")}`],
						{ encoding: "utf8", timeout, cwd: work },
					);
		}
		const readBreadcrumbs = () => {
			try {
				return existsSync(breadcrumbs) ? tail(readFileSync(breadcrumbs, "utf8")) : null;
			} catch (error) {
				return `breadcrumb read failed: ${error.message}`;
			}
		};
		privilegeDrop.diagnostics.child = {
			breadcrumbs: readBreadcrumbs(),
			status: result.status ?? null,
			signal: result.signal ?? null,
			error: result.error?.message ?? null,
			stdout: tail(result.stdout),
			stderr: tail(result.stderr),
			script: args[0],
			scriptRealpath: (() => {
				try {
					return realpathSync(args[0]);
				} catch (error) {
					return `realpath failed: ${error.message}`;
				}
			})(),
		};
		try {
			evidence = { ...JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)), privilegeDrop };
		} catch {
			throw new Error(`child produced no identity evidence: ${JSON.stringify(privilegeDrop.diagnostics.child)}`);
		}
		assertNonadminIdentity(evidence.identity, target.os);
		// The dedicated account must be least-privilege, not merely non-root.
		if (evidence.identity.rootEquivalentGroup === true)
			throw new Error("owner lifecycle missing nonadmin identity: dropped user is in a root-equivalent group");
		privilegeDrop.verifiedNonadmin = true;
		if (result.status !== 0 || evidence.status !== "passed")
			throw new Error(evidence.error || `child failed (${result.status ?? result.error?.message}): ${result.stderr}`);
		assertOwnerLifecycle(evidence, target.os);
		if (target.os === "windows")
			assertWindowsOwnerGate(
				evidence.windowsRuntimeGate,
				target.id,
				createHash("sha256").update(readFileSync(executable)).digest("hex"),
				evidence.identity,
				evidence.artifactBunVersion,
				{ nodeDistribution: isNodeDistributionExecutable(executable) },
			);
	} catch (error) {
		evidence.status = "failed";
		evidence.error = `owner privilege drop${privilegeDrop.verifiedNonadmin ? " child" : " identity/setup"} failed: ${error.message}`;
	} finally {
		const warnings = [];
		if (created) {
			try {
				if (platform === "freebsd") command(...sudo("pw", ["userdel", user]));
				else if (platform === "darwin") command(...sudo("sysadminctl", ["-deleteUser", user]));
				else if (platform === "win32") command("net.exe", ["user", user, "/delete"]);
				else
					command(
						...sudo("sh", [
							"-c",
							'if command -v userdel >/dev/null; then exec userdel "$1"; else exec deluser "$1"; fi',
							"sh",
							user,
						]),
					);
			} catch (error) {
				warnings.push(`user cleanup: ${error.message}`);
			}
		}
		if (work) {
			try {
				if (viaSudo) command("sudo", ["-n", "rm", "-rf", work]);
				else rmSync(work, { recursive: true, force: true });
			} catch (error) {
				warnings.push(`scratch cleanup: ${error.message}`);
			}
		}
		if (warnings.length) privilegeDrop.cleanupWarnings = warnings;
	}
	return evidence;
}

if (process.argv[1] && isMainModulePath(fileURLToPath(import.meta.url), process.argv[1])) {
	const [executable, targetId, output] = process.argv.slice(2);
	if (!executable || !targetId || !output)
		throw new Error("Usage: smoke-owner-lifecycle.mjs <staged-pi> <target> <evidence.json>");
	const evidence = await smokeOwnerLifecycleAsNonadmin(resolve(executable), bunTarget(targetId));
	// Only this parent writes its output path; dropped children report through stdout.
	writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`);
	console.log(JSON.stringify(evidence));
	process.exitCode = evidence.status === "passed" ? 0 : 1;
}
