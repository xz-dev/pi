import assert from "node:assert/strict";
import { coldTrace, nodeFixture } from "./fixtures/cold-start.mjs";
import { passedOwnerRows } from "./fixtures/owner-lifecycle.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { bunTarget, PROCESS_OWNER_ENABLED, smokeLimits } from "./lib/bun-targets.mjs";
import { measureColdStart } from "./lib/cold-start.mjs";
import { runConcurrentSessionSmoke } from "./lib/concurrent-session-smoke.mjs";
import { operatingSystemArchitecture } from "./lib/runtime-architecture.mjs";
import { assertOwnerLifecycle, smokeOwnerLifecycle } from "./smoke-owner-lifecycle.mjs";

// Test-only owner: real detached descendants, deterministic cleanup, no native backend dependency.
function ownerDriver(root, cleanup) {
	const driver = join(root, "owner-driver.mjs");
	writeFileSync(driver, `import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ownerProcessAlive } from ${JSON.stringify(new URL("./smoke-owner-lifecycle.mjs", import.meta.url).href)};
const exit = process.exit.bind(process);
// SIGKILL requests termination. The positive stub must finish cleanup before the single post-exit check.
async function cleanupAndExit(code) {
	const pid = Number(readFileSync(process.env.PI_OWNER_PID_FILE, "utf8"));
	if (!ownerProcessAlive(pid)) throw new Error("owner fixture leaf disappeared before cleanup");
	process.kill(pid, "SIGKILL");
	const deadline = performance.now() + 1000;
	while (ownerProcessAlive(pid)) {
		if (performance.now() >= deadline) throw new Error("owner fixture leaf did not stop");
		await delay(1);
	}
	exit(code);
}
${cleanup ? 'process.exit = cleanupAndExit; process.once("SIGTERM", () => cleanupAndExit(143));' : ""}
// A stub executable has no embedded package; give the real fixture a fixed identity.
await (await import(pathToFileURL(process.argv.at(-1)).href)).default(undefined, { inspect: () => ({ owner: "stub", ownerSha256: "0".repeat(64), artifactVersion: "0.0.0", artifactTarget: "${target}" }) });
`);
	return driver;
}

const target = operatingSystemArchitecture() === "arm64" ? "linux-arm64-gnu" : "linux-x64-gnu-baseline";
const bunAvailable = spawnSync("bun", ["--version"]).status === 0;
const smokeScript = readFileSync(join(import.meta.dirname, "smoke-binary-release.mjs"), "utf8");

test("every release target fails acceptance when it cannot hold two session locks", () => {
	assert.match(smokeScript, /concurrent session e2e is required for every release target/);
	assert.match(smokeScript, /smoke-concurrent-session\.mjs/);
	assert.match(smokeScript, /runConcurrentSessionSmoke\(executable/);
	assert.match(smokeScript, /evidence\?\.status !== "passed"/);
	assert.match(smokeScript, /PI_CONCURRENT_SESSION_DEADLINE_MS/);
	assert.match(smokeScript, /const sessionDeadline = 60_000 \* hangGuardScale;/);
	assert.match(smokeScript, /const holdLimitMs = 20_000 \* hangGuardScale;/);
	assert.match(smokeScript, /evidence\.elapsedMs <= holdLimitMs/);
	assert.match(smokeScript, /if \(!withinLimit\) throw/);
	assert.doesNotMatch(smokeScript, /target\.os === "linux" && target\.libc !== "musl"/);
	assert.doesNotMatch(smokeScript, /"skipped"/);
	const packager = readFileSync(join(import.meta.dirname, "build-binaries.sh"), "utf8");
	assert.match(packager, /session lock addon missing/);
	assert.match(packager, /native\/session-lock\/build\.mjs/);
	assert.doesNotMatch(packager, /native\/session-lock\/linux\/build\.sh/);
});

test("command kill timeout is a hang guard separate from the measured performance limit", () => {
	// A budget-sized kill timeout turned slow cold starts into opaque SIGTERM failures.
	assert.match(smokeScript, /timeout: \(options\.timeout \?\? 60_000\) \* hangGuardScale/);
	assert.match(smokeScript, /const hangGuardScale = target\.emulated \? EMULATED_SMOKE_SLOWDOWN : 1;/);
	assert.doesNotMatch(smokeScript, /timeout: options\.timeout \?\? options\.maxMs/);
	assert.match(smokeScript, /if \(options\.maxMs && elapsedMs > options\.maxMs\) throw/);
	assert.match(smokeScript, /failed after \$\{elapsedMs\}ms/);
	assert.match(smokeScript, /timeout: target\.os === "windows" \? SMOKE_LIMITS\.coldExtractMs \+ 60_000 : undefined/);
});

test("extraction counts overlapping intervals once and charges gaps and handoff to other startup", () => {
	const measure = (trace) => measureColdStart(target, { elapsedMs: 20, launcherTiming: trace }, nodeFixture());
	const trace = coldTrace(8);
	assert.deepEqual(measure(trace), { coldVersion: 20, coldExtract: 8, coldOther: 12 });
	trace[6] = trace[6].replace("=7.0ms", "=5.5ms");
	assert.deepEqual(measure(trace), { coldVersion: 20, coldExtract: 7.5, coldOther: 12.5 });
	trace[4] = trace[4].replace("=2.0ms (t=4.0ms)", "=9.0ms (t=11.0ms)");
	trace.splice(3, 4, trace[5], trace[6], trace[3], trace[4]);
	assert.deepEqual(measure(trace), { coldVersion: 20, coldExtract: 9, coldOther: 11 });
});

test("cold Node smoke requires uncached launcher evidence and preserves both phases in diagnostics", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-cold-timing-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const exe = join(root, `pi-${target}`);
	const recordPath = join(root, "smoke.json");
	const trace = coldTrace(5);
	for (const [lines, expected] of [[[], /expected nine/], [trace.slice(1), /expected nine/], [trace, /bytecode failed/]]) {
		// Stop at bytecode: only the first invocation can supply timing evidence.
		writeFileSync(exe, nodeFixture(`#!/bin/sh
[ "$PI_LAUNCHER_TIMING" = 1 ] || exit 19
[ "$XDG_DATA_HOME" = "$HOME/.local/share" ] || exit 20
"${process.execPath}" -e 'console.log("1.2.3")'
printf '%s\\r\\n' '${lines.join("' '")}' >&2
exit 0\n`), { mode: 0o755 });
		const result = spawnSync(process.execPath, [join(import.meta.dirname, "smoke-binary-release.mjs"), exe, target, "1.2.3", recordPath], {
			encoding: "utf8", env: { ...process.env, XDG_DATA_HOME: join(root, "existing"), PI_LAUNCHER_TIMING: "0" },
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, expected);
		assert.ok(!existsSync(recordPath));
		const diagnostics = JSON.parse(readFileSync(`${recordPath}.diagnostics`, "utf8"));
		assert.match(diagnostics.error, expected);
		if (lines === trace) {
			const cold = diagnostics.commands[0];
			assert.deepEqual(cold.launcherTiming, lines);
			assert.deepEqual(diagnostics.timingsMs, { coldVersion: cold.elapsedMs, coldExtract: 5, coldOther: cold.elapsedMs - 5 });
		}
	}
});

test("Windows binary smoke isolates LOCALAPPDATA under the isolated profile", () => {
	// native/node-launcher cache_root() prefers LOCALAPPDATA over USERPROFILE on Windows. Leaving the
	// runner's LOCALAPPDATA in place extracted the app outside the isolated home, so the
	// resource-materialization check fell back to the Bun tmpdir cache (pi-resources--1) and failed.
	const envLine = smokeScript.match(/const env = \{ \.\.\.process\.env[\s\S]*?PI_XZ_TUI_TIMEOUT_MS[^;]*;/)?.[0] ?? "";
	assert.match(envLine, /target\.os === "windows"[\s\S]*LOCALAPPDATA: join\(work, "home", "AppData", "Local"\)/);
	const launcher = readFileSync(join(import.meta.dirname, "..", "native", "node-launcher", "src", "main.rs"), "utf8");
	assert.match(launcher, /env::var_os\("LOCALAPPDATA"\)/);
	assert.match(smokeScript, /join\(env\.USERPROFILE, "AppData", "Local", "pi", "node-distribution"\)/);
});

test("single-executable smoke stages the raw asset as the public entrypoint", () => {
	assert.match(smokeScript, /copyFileSync\(asset, executable\)/);
	assert.match(smokeScript, /pi-resources-\$\{userInfo\(\)\.uid\}/);
	assert.doesNotMatch(smokeScript, /unzip|Expand-Archive|extractedBytes/);
});

test("native TUI smoke scopes the Windows benchmark lifecycle to the TUI child", () => {
	assert.match(smokeScript, /const env = \{ \.\.\.process\.env, NODE_ENV: "production", PI_OFFLINE: "1", PI_CODING_AGENT_DIR/);
	assert.doesNotMatch(smokeScript.match(/const env = [^;]+/)?.[0] ?? "", /PI_STARTUP_BENCHMARK/);
	assert.match(smokeScript, /const tuiEnv = \{ \.\.\.env, PI_XZ_TUI_PASTE_PROBE: "1"[^\n]*PI_STARTUP_BENCHMARK/);
	assert.match(smokeScript, /run\("version"[^\n]+\{ env, maxMs/);
	assert.match(smokeScript, /"smoke-bun-tui\.mjs"[^\n]+\{ env: tuiEnv, timeout/);
});

test("only the emulated FreeBSD no-display probe waits for a painted frame", () => {
	const script = readFileSync(join(import.meta.dirname, "freebsd-release.sh"), "utf8");
	assert.match(script, /if \[\[ \$target == freebsd-arm64 \]\]; then\s+pty_args\+=\(--wait-for-frame\)\s+pty_home=\$\(mktemp -d "\$HOME\/[^"\n]+"\)/);
	assert.match(script, /unset XDG_DATA_HOME\s+fi\nenv -u DISPLAY -u WAYLAND_DISPLAY HOME="\$\{pty_home:-\$HOME\}" .*PI_XZ_TUI_TIMEOUT_MS="\$interactive_ms" bun scripts\/smoke-bun-tui\.mjs .*"\$\{pty_args\[@\]\}"/);
	assert.doesNotMatch(script, /PI_LAUNCHER_TIMING/);
	assert.doesNotMatch(smokeScript, /--wait-for-frame/);
	assert.equal(smokeLimits("freebsd-arm64").interactiveMs, 180000);
});

test("emulated cold PTY waits for a split painted frame, then sends both keys at native intervals", { skip: !bunAvailable, timeout: 12000 }, (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-frame-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "pi");
	writeFileSync(executable, String.raw`#!/usr/bin/env python3
import os, select, time, tty
tty.setraw(0)
def quiet(seconds):
    if select.select([0], [], [], seconds)[0]: raise SystemExit(2)
if os.getenv('PI_LAUNCHER_TIMING') != '1': raise SystemExit(4)
os.write(1, b"pi-launcher-timing: app_extr")
quiet(0.05)
os.write(1, b"act=7123.4ms (t=7133.5ms) cached=false bytes=1024 files=20000\r\npi-launcher-timing: runtime_extract=12.0ms (t=14.0ms) cached=false bytes=72 files=3\n")
os.write(1, b"pi-launcher-timing: spawn_handoff=7140.2ms\n" + b"X" * 1024)
os.write(1, b"\r\x1b[2KPi: Preparing V8 compile cache (1.0s)\r\x1b[2Knotice\r\n\x1b[?2004h\x1b[?2026h\x1b[?25l\x1b[?2026l")
quiet(1.1)
os.write(1, b"\x1b[?202")
quiet(0.05)
os.write(1, b"6h\x1b[1;1H\x1b[2")
quiet(0.05)
os.write(1, b"Keditor\x1b[?2026")
quiet(1.1)
os.write(1, b"l")
for key, delay in [(b"\x03", 0.9), (b"\x04", 0.4)]:
    quiet(delay)
    if not select.select([0], [], [], 2)[0] or os.read(0, 1) != key: raise SystemExit(3)
`, { mode: 0o755 });
	const result = spawnSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable, "--wait-for-frame"], {
		encoding: "utf8", timeout: 10000, env: { ...process.env, PI_XZ_TUI_TIMEOUT_MS: "105000" },
	});
	assert.equal(result.status, 0, result.stderr);
	const timing = JSON.parse(result.stderr.split("cold-pty-timing: ")[1]);
	assert.deepEqual(timing.launcher.app, { ms: 7123.4, endMs: 7133.5, cached: false, bytes: 1024, files: 20000 });
	assert.equal(timing.launcher.runtime.files, 3);
	assert.equal(timing.launcher.handoffMs, 7140.2);
	assert.ok(timing.firstFrameMs > 0 && timing.interruptMs > timing.firstFrameMs && timing.exitMs > timing.interruptMs);
	assert.ok(timing.childExitMs >= timing.exitMs && timing.terminalExitMs >= timing.exitMs);
	const evidence = JSON.parse(result.stdout);
	assert.equal(evidence.input, "ctrl-c,ctrl-d");
	assert.equal(evidence.cleanExit, true);
	assert.equal(evidence.terminalClosed, true);
});

test("emulated cold PTY rejects an incomplete frame within the original deadline", { skip: !bunAvailable }, (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-incomplete-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "pi");
	writeFileSync(executable, String.raw`#!/usr/bin/env python3
import os, tty
tty.setraw(0)
os.write(1, b"pi-launcher-timing: app_extract=0.0ms (t=1.0ms) cached=true\r\n")
os.write(1, b"X" * 4096 + b"pi-launcher-timing: spawn_handoff=0.1ms\n")
os.write(1, b"pi-launcher-timing: spawn_handoff=2.1ms PRIVATE\npi-launcher-timing: PRIVATE=12.0ms\n")
os.write(1, b"PRIVATE\r\n\x1b[?2026h\x1b[1;1H\x1b[2Keditor")
os.read(0, 1)
`, { mode: 0o755 });
	const result = spawnSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable, "--wait-for-frame"], {
		encoding: "utf8", timeout: 5000, env: { ...process.env, PI_XZ_TUI_TIMEOUT_MS: "1700" },
	});
	assert.equal(result.status, 1);
	assert.match(result.stderr, /TUI PTY timeout: .*firstFrameMs=null .*exitSent=false .*"interruptMs":null,"exitMs":null/);
	assert.doesNotMatch(result.stderr, /PRIVATE|2\.1ms/);
	const timing = JSON.parse(result.stderr.split("cold-pty-timing: ")[1]);
	assert.deepEqual(timing.launcher, { app: { ms: 0, endMs: 1, cached: true } });
	assert.equal(timing.childExitMs, null);
});

test("cold PTY reports only allowed timing fields on early failure", { skip: !bunAvailable }, (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-early-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "pi");
	writeFileSync(executable, "#!/bin/sh\necho 'pi-launcher-timing: spawn_handoff=22.3ms'\necho PRIVATE\nexit 19\n", { mode: 0o755 });
	const result = spawnSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable, "--wait-for-frame"], { encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /exit=19/);
	assert.doesNotMatch(result.stderr, /PRIVATE/);
	assert.equal(JSON.parse(result.stderr.split("cold-pty-timing: ")[1]).launcher.handoffMs, 22.3);
});

test("Unix TUI harness allows startup initialization to settle before sending exit", { skip: !bunAvailable && "Bun is not installed" }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-startup-settle-"));
	try {
		const executable = join(root, "pi");
		writeFileSync(executable, `#!/usr/bin/env python3
import os, select, sys, time, tty
tty.setraw(sys.stdin.fileno()); os.write(sys.stdout.fileno(), b"\\x1b[?2004h")
time.sleep(0.75)
settling, _, _ = select.select([sys.stdin], [], [], 0)
premature = os.read(sys.stdin.fileno(), 1024) if settling else b""
if b"\\x03" in premature or b"\\x04" in premature: raise SystemExit(2)
os.write(sys.stdout.fileno(), b"startup-settled")
deadline = time.monotonic() + 2; received = premature
while time.monotonic() < deadline and b"\\x04" not in received:
    readable, _, _ = select.select([sys.stdin], [], [], 0.1)
    if readable: received += os.read(sys.stdin.fileno(), 1024)
raise SystemExit(0 if b"\\x04" in received else 3)
`);
		chmodSync(executable, 0o755);
		const result = execFileSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable], { encoding: "utf8" });
		const evidence = JSON.parse(result.trim());
		assert.equal(evidence.cleanExit, true);
		assert.equal(evidence.input, "ctrl-c,ctrl-d");
		assert.ok(evidence.elapsedMs >= 1000);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("TUI benchmark harness starts the binary from its isolated bundle directory", { skip: !bunAvailable && "Bun is not installed" }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-benchmark-"));
	try {
		mkdirSync(join(root, ".pi", "skills"), { recursive: true });
		const bundle = join(root, "bundle");
		mkdirSync(bundle);
		const executable = join(bundle, "pi");
		writeFileSync(executable, "#!/bin/sh\n[ \"$PWD\" = \"$(dirname \"$0\")\" ] || exit 2\nprintf 'benchmark-output__PI_STARTUP_'\nsleep 0.05\nprintf 'BENCHMARK_COMPLETE__\\n'\n"); chmodSync(executable, 0o755);
		const result = execFileSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable], { encoding: "utf8", cwd: root, env: { ...process.env, PI_STARTUP_BENCHMARK: "1" } });
		const evidence = JSON.parse(result.trim());
		assert.equal(evidence.input, "startup-benchmark");
		assert.equal(evidence.exitSent, false);
		assert.equal(evidence.childExitCode, 0);
		assert.equal(evidence.terminalClosed, true);
		assert.ok(Number.isSafeInteger(evidence.terminalExitCode));
		assert.equal(evidence.benchmarkCompleted, true);
		assert.ok(evidence.outputBytes > 0);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("TUI benchmark harness rejects a clean exit without the completion marker", { skip: !bunAvailable && "Bun is not installed" }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-incomplete-benchmark-"));
	try {
		const executable = join(root, "pi");
		writeFileSync(executable, "#!/bin/sh\nprintf benchmark-output\n"); chmodSync(executable, 0o755);
		assert.throws(() => execFileSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable], { encoding: "utf8", env: { ...process.env, PI_STARTUP_BENCHMARK: "1" } }), /TUI PTY acceptance failed/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("TUI benchmark timeout reports only a bounded escaped output tail", { skip: !bunAvailable && "Bun is not installed", timeout: 10_000 }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-timeout-tail-"));
	try {
		const executable = join(root, "pi");
		writeFileSync(executable, "#!/bin/sh\nprintf 'discard-me\\n'; i=0; while [ $i -lt 3000 ]; do printf '\\033'; i=$((i + 1)); done; printf '\\ntail-line\\n'; while :; do :; done\n"); chmodSync(executable, 0o755);
		const result = spawnSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable], { encoding: "utf8", env: { ...process.env, PI_STARTUP_BENCHMARK: "1", GITHUB_ACTIONS: "true" }, timeout: 9_000 });
		const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
		assert.notEqual(result.status, 0);
		assert.match(output, /lastStage=null tail="(?:\\u001b){100,}\\r\\ntail-line\\r\\n"/);
		assert.doesNotMatch(output, /discard-me/);
		assert.ok(Buffer.byteLength(output) < 5_000);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("TUI harness failure keeps pid, bounded tail, and the send schedule", { skip: !bunAvailable && "Bun is not installed" }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-failure-evidence-"));
	try {
		const executable = join(root, "pi");
		writeFileSync(executable, "#!/bin/sh\nprintf 'sentinel-dropme\\n'\ni=0; while [ $i -lt 900 ]; do printf 'X'; i=$((i + 1)); done\nprintf '\\nsentinel-crash-tail\\n'\nexit 139\n"); chmodSync(executable, 0o755);
		const diagnostics = join(root, "tui-diag.json");
		const result = spawnSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable], { encoding: "utf8", env: { ...process.env, PI_XZ_TUI_DIAGNOSTICS: diagnostics } });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /TUI PTY acceptance failed: pid=\d+ exit=139/);
		assert.match(result.stderr, /sentinel-crash-tail/);
		assert.doesNotMatch(result.stderr, /sentinel-dropme/);
		assert.match(result.stderr, /X{400,}\\r\\nsentinel-crash-tail/);
		assert.ok(Buffer.byteLength(result.stderr) < 5_000);
		const evidence = JSON.parse(readFileSync(diagnostics, "utf8"));
		assert.ok(Number.isSafeInteger(evidence.childPid) && evidence.childPid > 0);
		assert.equal(evidence.childExitCode, 139);
		assert.equal(evidence.tail.includes("sentinel-crash-tail"), true);
		assert.equal(evidence.tail.length <= 512, true);
		assert.equal(evidence.exitSent, false);
		assert.ok(Number.isSafeInteger(evidence.elapsedMs));
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("TUI harness records the Ctrl-C/Ctrl-D schedule for a child that exits nonzero after exit", { skip: !bunAvailable && "Bun is not installed" }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-schedule-evidence-"));
	try {
		const executable = join(root, "pi");
		writeFileSync(executable, `#!/usr/bin/env python3
import os, select, sys, tty
sys.stdout.write("ready\\n"); sys.stdout.flush()
tty.setraw(sys.stdin.fileno())
deadline = __import__("time").monotonic() + 5
received = b""
while __import__("time").monotonic() < deadline and b"\\x04" not in received:
    readable, _, _ = select.select([sys.stdin], [], [], 0.1)
    if readable: received += os.read(sys.stdin.fileno(), 1024)
raise SystemExit(139)
`);
		chmodSync(executable, 0o755);
		const diagnostics = join(root, "tui-diag.json");
		const result = spawnSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable], { encoding: "utf8", env: { ...process.env, PI_XZ_TUI_DIAGNOSTICS: diagnostics, PI_XZ_TUI_PASTE_PROBE: "1", PI_XZ_TUI_TIMEOUT_MS: "7000" }, timeout: 15_000 });
		assert.notEqual(result.status, 0);
		const evidence = JSON.parse(readFileSync(diagnostics, "utf8"));
		assert.equal(evidence.childExitCode, 139);
		assert.equal(evidence.exitSent, true);
		assert.ok(Number.isSafeInteger(evidence.inputEvents.interruptMs));
		assert.ok(Number.isSafeInteger(evidence.inputEvents.exitMs));
		assert.ok(Number.isSafeInteger(evidence.inputEvents.lastPasteMs));
		assert.ok(evidence.inputEvents.lastPasteMs < evidence.inputEvents.interruptMs);
		assert.ok(evidence.inputEvents.interruptMs < evidence.inputEvents.exitMs);
		assert.ok(evidence.inputEvents.exitMs < evidence.elapsedMs);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("smoke failure writes .diagnostics outside the deleted work directory", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-smoke-diagnostics-"));
	try {
		const pi = join(root, `pi-${target}`);
		writeFileSync(pi, "#!/bin/sh\necho 0.0.0\n"); chmodSync(pi, 0o755);
		const recordPath = join(root, "record.json");
		const result = spawnSync(process.execPath, [join(import.meta.dirname, "smoke-binary-release.mjs"), pi, target, "1.2.3", recordPath], { encoding: "utf8" });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /cold version mismatch|failed after/);
		const diagnosticsPath = `${recordPath}.diagnostics`;
		assert.equal(existsSync(diagnosticsPath), true);
		const diagnostics = JSON.parse(readFileSync(diagnosticsPath, "utf8"));
		assert.equal(diagnostics.schemaVersion, 1);
		assert.equal(diagnostics.target, target);
		assert.equal(diagnostics.version, "1.2.3");
		assert.match(diagnostics.error, /cold version mismatch/);
		assert.equal(diagnostics.asset.file, `pi-${target}`);
		assert.match(diagnostics.asset.sha256, /^[0-9a-f]{64}$/);
		assert.ok(diagnostics.asset.bytes > 0);
		// Staged copy was hashed before cleanup and lives under the deleted work dir.
		assert.match(diagnostics.staged.sha256, /^[0-9a-f]{64}$/);
		assert.equal(diagnostics.staged.sha256, diagnostics.asset.sha256);
		assert.match(diagnostics.staged.path, /pi-binary-smoke-.*\/install\/pi$/);
		assert.equal(existsSync(diagnostics.staged.path), false);
		assert.ok(Array.isArray(diagnostics.commands));
		assert.ok(diagnostics.runner.os);
		assert.ok(diagnostics.runner.cpuFeatures);
		// A green-path record file must not exist: nothing to accept.
		assert.equal(existsSync(recordPath), false);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("smoke diagnostics context failure cannot replace the original acceptance error", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-smoke-context-fault-"));
	try {
		// A module loader hook makes node:os report darwin and throw from
		// userInfo(), faulting diagnostics context enrichment after staging.
		writeFileSync(join(root, "os-hooks.mjs"), `let osSource = "";
export function initialize(data) { osSource = data.osSource; }
export async function load(url, context, next) {
	if (url === "node:os") return { format: "module", shortCircuit: true, source: osSource };
	return next(url, context);
}
`);
		// createRequire bypasses ESM hooks, so the synthesized module re-exports
		// real builtin bindings while platform/userInfo are faulted.
		writeFileSync(join(root, "register.mjs"), `import { register } from "node:module";
const real = process.getBuiltinModule("os");
const names = Object.keys(real).filter((name) => name !== "platform" && name !== "userInfo" && name !== "default");
const osSource = \`import { createRequire } from "node:module";\nconst real = createRequire(process.cwd() + "/x.cjs")("os");\n\` + names.map((name) => \`export const \${name} = real[\\'\${name}\\'];\n\`).join("") + \`export const platform = () => "darwin";\nexport const userInfo = () => { throw new Error("FAULT_USERINFO") };\nexport default real;\n\`;
register("./os-hooks.mjs", { parentURL: import.meta.url, data: { osSource } });
`);
		const pi = join(root, `pi-${target}`);
		writeFileSync(pi, "#!/bin/sh\necho 0.0.0\n"); chmodSync(pi, 0o755);
		const recordPath = join(root, "record.json");
		const result = spawnSync(process.execPath, ["--import", join(root, "register.mjs"), join(import.meta.dirname, "smoke-binary-release.mjs"), pi, target, "1.2.3", recordPath], { encoding: "utf8" });
		assert.notEqual(result.status, 0);
		// The thrown acceptance failure, not FAULT_USERINFO, reaches the process.
		assert.match(result.stderr, /cold version mismatch/);
		assert.doesNotMatch(result.stderr, /Unhandled|FAULT_USERINFO\n/);
		const diagnostics = JSON.parse(readFileSync(`${recordPath}.diagnostics`, "utf8"));
		assert.match(diagnostics.error, /cold version mismatch/);
		assert.match(diagnostics.contextError, /FAULT_USERINFO/);
		assert.equal(existsSync(recordPath), false);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("external TUI evidence contributes the authoritative pseudoterminal command", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-external-tui-"));
	try {
		const stage = join(root, "stage");
		mkdirSync(stage, { recursive: true });
		// The fixture executable is a shell script that materializes the native
		// helper tree into the isolated tmpdir resource cache itself, so the
		// materialization/clipboard probes have real files to find.
		const descriptor = bunTarget(target);
		const helperRelative = `${descriptor.nativeHelperDir}/${descriptor.nativeHelperFile}`;
		const pi = join(stage, `pi-${target}`);
		const driver = ownerDriver(root, true);
		const codemodeStub = join(root, "codemode-stub.mjs");
		writeFileSync(codemodeStub, `import { readFileSync } from "node:fs";
import http from "node:http";
const models = JSON.parse(readFileSync(process.env.PI_CODING_AGENT_DIR + "/models.json", "utf8"));
const base = models.providers["codemode-smoke"].baseUrl;
function post(body) {
	return new Promise((resolve, reject) => {
		const req = http.request(base + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		});
		req.on("error", reject);
		req.end(JSON.stringify(body));
	});
}
const first = await post({ messages: [{ role: "user", content: "hi" }] });
const second = await post({ messages: [{ role: "tool", content: "PI_CODEMODE_WORKER_OK" }] });
if (!first || !second.includes("PI_CODEMODE_BINARY_SMOKE_OK")) process.exit(1);
process.stdout.write("PI_CODEMODE_BINARY_SMOKE_OK\\n");
`);
		writeFileSync(pi, `#!/bin/sh
uid=$(id -u)
cache="$TMPDIR/pi-resources-$uid/${target}/1.2.3/${helperRelative}"
mkdir -p "$(dirname "$cache")"
printf 'module.exports = { getText: async () => null, getImage: async () => null };\\n' > "$cache"
mkdir -p "$TMPDIR/pi-resources-$uid/${target}/1.2.3/native"
printf '{}' > "$TMPDIR/pi-resources-$uid/${target}/1.2.3/native/clipboard-native-provenance.json"
if [ -n "$BUN_JSC_verboseDiskCache" ]; then echo "[Disk Cache] Cache hit for sourceCode /$bunfs/entry" >&2; fi
case "$1" in
  --version) printf '%s' "$HOME" > "$PI_CODING_AGENT_DIR/smoke-home" || exit 1; echo 1.2.3;;
  --help) echo Usage: pi;;
  --list-models) echo model;;
  --provider) exec "${process.execPath}" "${codemodeStub}";;
  --no-extensions)
    test -f ./extension.js || exit 1
    echo 'pi-smoke: dynamic SDK loaded (startup)'
    echo 'pi-smoke: dynamic SDK loaded (reload)';;
  -p) exec "${process.execPath}" "${driver}" "$@";;
  --session)
    # Both holders must use the profile where this exact executable was installed and checked.
    [ "$(cat "$PI_CODING_AGENT_DIR/smoke-home")" = "$HOME" ] || { echo 'session profile changed' >&2; exit 1; }
    # Resume with both history and settings, so neither holder needs an initial commit.
    grep -q '"type":"thinking_level_change"' "$2" && grep -q '"type":"message"' "$2" || exit 1
    runtime="$("${process.execPath}" -e 'process.stdout.write(require("node:os").userInfo().homedir)')/.pi-session-runtime"
    mkdir -p "$runtime/files/fixture/live"
    lock="$runtime/files/fixture/live/$$.lock"
    printf '%s\n' $$ > "$lock"
    cat >/dev/null
    rm -f "$lock"
    ;;
  *) exit 0;;
esac
`); chmodSync(pi, 0o755);
		const preload = join(root, "native-fixture.cjs");
		writeFileSync(preload, "require.extensions['.node'] = (module, filename) => module._compile(require('node:fs').readFileSync(filename, 'utf8'), filename);\n");
		const bin = join(root, "bin"); mkdirSync(bin); const bun = join(bin, "bun");
		// The in-display paste probe runs `bun smoke-bun-tui.mjs <pi>`; a fixture pi
		// materializes on any invocation, so run it directly instead of a PTY.
		writeFileSync(bun, `#!/bin/sh\ncase "$1" in *smoke-bun-tui.mjs) exec "$2";; esac\nexec "${process.execPath}" "$@"\n`); chmodSync(bun, 0o755);
		const evidence = join(root, "tui.json"); writeFileSync(evidence, JSON.stringify({ harness: "Bun.Terminal PTY", elapsedMs: 37, outputBytes: 42, input: "ctrl-v,ctrl-c,ctrl-d", childExitCode: 0, terminalClosed: true, terminalExitCode: 1, observedOutput: true, benchmarkCompleted: null, exitSent: true, cleanExit: true }));
		const recordPath = join(root, "record.json");
		mkdirSync(join(root, "smoke-tmp"));
		// Fixture smoke runs as this test user; never trigger the CI-only dedicated-account drop here.
		execFileSync(process.execPath, [join(import.meta.dirname, "smoke-binary-release.mjs"), pi, target, "1.2.3", recordPath], { env: { ...process.env, CI: "false", GITHUB_ACTIONS: "false", ...(process.platform === "darwin" ? { PI_OWNER_LIFECYCLE: "off" } : {}), PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, PI_XZ_TUI_EVIDENCE: evidence, TMPDIR: join(root, "smoke-tmp"), RUNNER_OS: "Linux", RUNNER_ARCH: descriptor.runnerArch } });
		const record = JSON.parse(readFileSync(recordPath, "utf8"));
		assert.deepEqual(record.commands.map(({ name }) => name), process.platform === "darwin" ? descriptor.requiredCommands.filter((name) => name !== "owner-lifecycle") : descriptor.requiredCommands);
		assert.deepEqual(record.commands.at(-2).name, "resource-materialization");
		assert.deepEqual(record.commands.at(-1).name, "clipboard");
		assert.equal(record.asset.file, `pi-${target}`);
		assert.equal(record.clipboard.loadedAndCalled, true);
		assert.equal(record.clipboard.textRead, true);
		assert.equal(record.clipboard.imageRead, true);
		if (process.platform === "darwin") {
			// Hosted macOS runners have no unprivileged invoking user and fixture resources cannot
			// survive the dedicated-account drop; production attestation is the publish acceptance,
			// fixture probe mechanics stay covered on Linux.
			assert.equal(record.ownerLifecycle, null);
		} else if (PROCESS_OWNER_ENABLED) {
			assert.equal(record.ownerLifecycle.status, "passed");
			assertOwnerLifecycle(record.ownerLifecycle, "linux");
		} else assert.equal(record.ownerLifecycle, null);
		const session = record.commands.find(({ name }) => name === "concurrent-session");
		assert.ok(session.holdMs >= 0 && session.holdMs <= session.elapsedMs + 1);
		assert.equal(record.timingsMs.interactive, 37);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("owner lifecycle measures immediate normal/kill containment and same-user peer isolation", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-owner-positive-"));
	try {
		const driver = ownerDriver(root, true);
		const executable = join(root, "pi");
		writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${driver}" "$@"\n`); chmodSync(executable, 0o755);
		const evidence = await smokeOwnerLifecycle(executable, bunTarget(target), { timeoutMs: 10_000 });
		assert.equal(evidence.status, "passed", JSON.stringify(evidence));
		assert.equal(evidence.identity.elevated, false);
		assert.ok(evidence.identity.capabilities.CapEff);
		assertOwnerLifecycle(evidence, "linux");
		assert.equal(evidence.rows.length, 4);
		assert.ok(evidence.rows.every((row) => row.aliveBefore && !row.aliveAfter && row.peerAlive && row.immediateChecks === 1));
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("owner lifecycle fails leaked descendants without polling or expiry credit", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-owner-negative-"));
	try {
		const driver = ownerDriver(root, false);
		const executable = join(root, "pi");
		writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${driver}" "$@"\n`); chmodSync(executable, 0o755);
		const evidence = await smokeOwnerLifecycle(executable, bunTarget(target), { timeoutMs: 10_000 });
		assert.equal(evidence.status, "failed");
		assert.ok(evidence.rows.every((row) => row.aliveAfter && row.peerAlive && row.immediateChecks === 1 && row.status === "failed"), JSON.stringify(evidence));
		assert.throws(() => assertOwnerLifecycle(evidence, "linux"), /owner lifecycle/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("owner lifecycle acceptance rejects elevated identity, missing rows, peer loss, and Windows leaks", () => {
	const evidence = { status: "passed", artifactBunVersion: "1.3.14", identity: { elevated: false, mediumIntegrity: true }, rows: passedOwnerRows("windows") };
	assertOwnerLifecycle(evidence, "windows");
	for (const mutate of [
		(value) => { value.identity.elevated = true; },
		(value) => { value.identity.adminGroup = true; },
		(value) => { value.identity.mediumIntegrity = false; },
		(value) => { value.rows.pop(); },
		(value) => { value.rows[0].peerAlive = false; },
		(value) => { value.rows[0].aliveAfter = true; },
		(value) => { value.rows[0].immediateChecks = 2; },
		(value) => { value.rows[0].guardExpired = true; },
	]) {
		const changed = structuredClone(evidence); mutate(changed);
		assert.throws(() => assertOwnerLifecycle(changed, "windows"), /owner lifecycle/);
	}
	assert.throws(() => assertOwnerLifecycle(evidence, "darwin"), /inventory/);
	evidence.rows = passedOwnerRows("linux");
	evidence.rows.push({ ...evidence.rows[0], name: "darwin-fast-escape", aliveAfter: true, status: "known-limitation", limitation: "unseen setsid reparent before sweep" });
	assertOwnerLifecycle(evidence, "darwin");
});


test("TUI harness waits past node-runtime prewarm progress lines before sending Ctrl-C", { skip: !bunAvailable && "Bun is not installed", timeout: 15_000 }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-tui-prewarm-"));
	try {
		const executable = join(root, "pi");
		const py = [
			"#!/usr/bin/env python3",
			"import os, select, sys, time, tty",
			"fd = sys.stdin.fileno()",
			"tty.setraw(fd)",
			"# Emit split prewarm status chunks longer than timeoutMs/7 (1.0s at 7000ms).",
			"for i in range(7):",
			"    label = '\\r\\x1b[2KPi: Preparing V8 compile cache (%.1fs)' % (i * 0.2)",
			"    if i == 0:",
			"        os.write(sys.stdout.fileno(), label[:12].encode())",
			"        time.sleep(0.05)",
			"        os.write(sys.stdout.fileno(), label[12:].encode())",
			"    else:",
			"        os.write(sys.stdout.fileno(), label.encode())",
			"    time.sleep(0.2)",
			"    settling, _, _ = select.select([sys.stdin], [], [], 0)",
			"    premature = os.read(fd, 1024) if settling else b''",
			"    if b'\\x03' in premature or b'\\x04' in premature:",
			"        raise SystemExit(130)",
			"os.write(sys.stdout.fileno(), b'\\r\\x1b[2Kreal-tui-ready\\r\\n')",
			"deadline = time.monotonic() + 4",
			"received = b''",
			"while time.monotonic() < deadline and b'\\x04' not in received:",
			"    readable, _, _ = select.select([sys.stdin], [], [], 0.1)",
			"    if readable:",
			"        received += os.read(fd, 1024)",
			"raise SystemExit(0 if b'\\x03' in received and b'\\x04' in received else 3)",
			"",
		].join("\n");
		writeFileSync(executable, py);
		chmodSync(executable, 0o755);
		const result = execFileSync("bun", [join(import.meta.dirname, "smoke-bun-tui.mjs"), executable], { encoding: "utf8", env: { ...process.env, PI_XZ_TUI_TIMEOUT_MS: "7000" } });
		const evidence = JSON.parse(result.trim());
		assert.equal(evidence.cleanExit, true);
		assert.equal(evidence.observedOutput, true);
		assert.equal(evidence.exitSent, true);
		assert.ok(evidence.elapsedMs >= 2400);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("concurrent session smoke rejects split slots and nonzero EOF exits", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-holder-eof-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, "pi");
	writeFileSync(executable, `#!/bin/sh
live="$RUNTIME/files/\${SLOT:-$$}/live"
mkdir -p "$live" || exit 1
touch "$live/$$.lock" "$live/takeover.lock" || exit 1
cat >/dev/null
exit "$CODE"
`, { mode: 0o755 });
	for (const [slot, code] of [["", "0"], ["shared", "7"]]) {
		const runtimeDir = join(root, `runtime-${code}`);
		const evidence = await runConcurrentSessionSmoke(executable, {
			runtimeDir, deadlineMs: 1_000, closeTimeoutMs: 2_000,
			env: { ...process.env, RUNTIME: runtimeDir, SLOT: slot, CODE: code },
		});
		assert.equal(evidence.status, "failed");
		assert.equal(evidence.added, slot ? 2 : 1);
		for (const holder of [evidence.first, evidence.second]) {
			assert.equal(holder.exitCode, null);
			assert.deepEqual(holder.afterEof, { closed: true, exitCode: Number(code), signalCode: null });
		}
		if (slot) assert.match(evidence.error, /after EOF/);
	}
});

test("concurrent session smoke reports child output, exit/signal codes, timings, and lock paths on failure", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-concurrent-diag-"));
	try {
		const runtimeDir = join(root, "runtime");
		mkdirSync(runtimeDir, { recursive: true });
		const driver = join(root, "driver.mjs");
		const lines = [
			"import { mkdirSync, writeFileSync } from 'node:fs';",
			"import { join } from 'node:path';",
			`const root = ${JSON.stringify(root)};`,
			`const runtimeDir = ${JSON.stringify(runtimeDir)};`,
			"const liveDir = join(runtimeDir, 'files', 'slot', 'live');",
			"mkdirSync(liveDir, { recursive: true });",
			"writeFileSync(join(runtimeDir, 'files', 'slot', 'commit.lock'), 'not a live holder');",
			"let isFirst = false;",
			"try { mkdirSync(join(root, 'first-claim')); isFirst = true; } catch {}",
			"if (isFirst) {",
			"  writeFileSync(join(liveDir, 'holder-' + process.pid + '.lock'), 'locked');",
			"  process.stdout.write('holder-stdout\\n');",
			"  process.stderr.write('holder-fatal-boom\\n');",
			"  process.exit(1);",
			"} else {",
			"  process.stdin.resume();",
			"}",
		];
		writeFileSync(driver, lines.join("\n"));
		const executable = join(root, "pi");
		writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${driver}" "$@"\n`);
		chmodSync(executable, 0o755);
		const evidence = await runConcurrentSessionSmoke(executable, { runtimeDir, deadlineMs: 5_000, closeTimeoutMs: 5_000 });
		assert.equal(evidence.status, "failed", JSON.stringify(evidence));
		assert.equal(evidence.added, 1, JSON.stringify(evidence));
		assert.equal(evidence.addedPaths.length, 1, JSON.stringify(evidence));
		assert.ok(evidence.addedPaths[0].endsWith(".lock"), JSON.stringify(evidence));
		const failedChild = evidence.first.exitCode === 1 ? evidence.first : evidence.second;
		const survivingChild = evidence.first.exitCode === 1 ? evidence.second : evidence.first;
		assert.equal(failedChild.exitCode, 1, JSON.stringify(evidence));
		assert.equal(failedChild.signalCode, null, JSON.stringify(evidence));
		assert.match(failedChild.stdout, /holder-stdout/, JSON.stringify(evidence));
		assert.match(failedChild.stderr, /holder-fatal-boom/, JSON.stringify(evidence));
		assert.equal(typeof failedChild.elapsedMs, "number", JSON.stringify(evidence));
		assert.equal(survivingChild.exitCode, null, JSON.stringify(evidence));
		assert.match(evidence.error, /added 1, exits (1\/null|null\/1), signals null\/null/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
