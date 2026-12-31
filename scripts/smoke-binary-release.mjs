#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { bunTarget, EMULATED_SMOKE_SLOWDOWN, PROCESS_OWNER_ENABLED, smokeLimits } from "./lib/bun-targets.mjs";
import { assertColdStart, measureColdStart } from "./lib/cold-start.mjs";
import { runConcurrentSessionSmoke } from "./lib/concurrent-session-smoke.mjs";
import { cpuFeatures } from "./lib/cpu-features.mjs";
import { collectMacosCrashReports } from "./lib/macos-crash-reports.mjs";
import { operatingSystemArchitecture } from "./lib/runtime-architecture.mjs";
import { verifyMuslSmokeLibraries } from "./prepare-musl-smoke.mjs";

const [assetArg, targetId, expectedVersion, recordArg] = process.argv.slice(2);
if (!assetArg || !targetId || !expectedVersion || !recordArg) throw new Error("Usage: smoke-binary-release.mjs <pi-<target>[.exe]> <target> <version> <record.json>");
const target = bunTarget(targetId);
const SMOKE_LIMITS = smokeLimits(targetId);
const hangGuardScale = target.emulated ? EMULATED_SMOKE_SLOWDOWN : 1;
const asset = resolve(assetArg);
const recordPath = resolve(recordArg);
const work = mkdtempSync(join(tmpdir(), "pi-binary-smoke-"));
const commands = [];
const probeStartedMs = Date.now();
const diagnosticsPath = `${recordPath}.diagnostics`;
const tuiEvidencePath = join(work, "tui-diagnostics.json");
const ownerEvidencePath = join(work, "owner-lifecycle.json");
let ownerLifecycle = null;
let concurrentSession = null;
let coldTimings;
// Filled in once the staged executable exists so the outer catch can record the
// exact launch context even for failures after staging.
let stagedExecutable = null;
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
// Failure evidence lands beside (never inside) the smoke record so a green run
// keeps its exact acceptance shape while a red run leaves a bounded diagnostics
// file that survives deletion of the isolated work directory.
function writeFailureDiagnostics(error, context) {
	try {
		let extra;
		try {
			extra = context();
		} catch (contextError) {
			extra = { contextError: contextError instanceof Error ? contextError.message : String(contextError) };
		}
		const diagnostics = {
			schemaVersion: 1,
			target: targetId,
			version: expectedVersion,
			error: error instanceof Error ? error.message : String(error),
			asset: { file: basename(asset), sha256: sha256(asset), bytes: statSync(asset).size },
			// Byte-identical staged copy under its public entrypoint name, hashed
			// independently so a staging defect cannot hide behind the raw hash.
			staged: stagedExecutable && existsSync(stagedExecutable) ? { path: stagedExecutable, sha256: sha256(stagedExecutable), bytes: statSync(stagedExecutable).size } : null,
			runner: {
				name: process.env.RUNNER_NAME ?? "local",
				os: process.env.RUNNER_OS ?? platform(),
				arch: process.env.RUNNER_ARCH ?? null,
				osArchitecture: operatingSystemArchitecture(),
				imageOs: process.env.ImageOS ?? null,
				imageVersion: process.env.ImageVersion ?? null,
				cpuModel: cpus()[0]?.model ?? "unknown",
				cpuFeatures: cpuFeatures(),
			},
			bunRevision: spawnSync("bun", ["--revision"], { encoding: "utf8" }).stdout?.trim() ?? null,
			commands,
			timingsMs: coldTimings,
			ownerLifecycle: ownerLifecycle ?? (existsSync(ownerEvidencePath) ? JSON.parse(readFileSync(ownerEvidencePath, "utf8")) : null),
			...(concurrentSession ? { concurrentSession } : {}),
			...extra,
		};
		writeFileSync(diagnosticsPath, `${JSON.stringify(diagnostics, null, 2)}\n`);
	} catch {
		// Diagnostics are best-effort; the original acceptance error stands.
	}
}
function tuiFailureContext(_error, launch) {
	let probe = null;
	try {
		if (existsSync(tuiEvidencePath)) probe = JSON.parse(readFileSync(tuiEvidencePath, "utf8"));
	} catch {
		probe = null;
	}
	let crashReports = [];
	if (platform() === "darwin") {
		const reportDirs = [join(work, "home", "Library", "Logs", "DiagnosticReports"), join(userInfo().homedir, "Library", "Logs", "DiagnosticReports"), "/Library/Logs/DiagnosticReports"];
		if (Number.isSafeInteger(probe?.childPid)) {
			crashReports = collectMacosCrashReports(reportDirs, { pid: probe.childPid, names: ["pi", "bun"], sinceMs: probeStartedMs, untilMs: Date.now() });
		}
	}
	return { launch: { ...launch, cwd: dirname(launch.executable) }, probe, crashReports };
}
function run(name, command, args, options = {}) {
	const started = performance.now();
	// The kill timeout is only a hang guard. Budgets are enforced from the
	// measured elapsed time below, so a slow run reports its real duration
	// instead of dying at the budget with SIGTERM.
	const result = spawnSync(command, args, { encoding: "utf8", timeout: (options.timeout ?? 60_000) * hangGuardScale, cwd: options.cwd, env: options.env });
	const elapsedMs = Math.round(performance.now() - started);
	const evidence = { name, command: [command, ...args].join(" "), status: result.status, elapsedMs };
	commands.push(evidence);
	if (options.captureTiming) {
		const lines = (result.stderr ?? "").split(/\r?\n/);
		const tail = lines.pop();
		if (tail.startsWith("pi-launcher-timing:")) throw new Error(`${name} truncated launcher timing`);
		const timing = lines.filter((line) => line.startsWith("pi-launcher-timing:"));
		if (timing.length) {
			if (timing.length > 9 || timing.some((line) => line.length > 160 || !/^pi-launcher-timing: [a-z0-9_=. ()]+$/.test(line))) throw new Error(`${name} malformed launcher timing`);
			evidence.launcherTiming = timing;
			console.error(timing.join("\n"));
		}
	}
	if (result.status !== 0) throw new Error(`${name} failed after ${elapsedMs}ms (${result.status ?? result.signal ?? result.error?.message ?? "unknown"}): ${result.stdout ?? ""}${result.stderr ?? ""}`);
	if (options.maxMs && elapsedMs > options.maxMs) throw new Error(`${name} ${elapsedMs}ms exceeds ${options.maxMs}ms`);
	return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", elapsedMs };
}
try {
	const assetBytes = statSync(asset).size;
	if (assetBytes > SMOKE_LIMITS.assetBytes) throw new Error(`executable size ${assetBytes} exceeds ${SMOKE_LIMITS.assetBytes}`);
	// The release artifact is the raw executable. Stage it under the public
	// entrypoint name (`pi`/`pi.exe`) so self-path resolution behaves like an
	// installed copy.
	const install = join(work, "install");
	mkdirSync(install, { recursive: true });
	const executable = join(install, target.os === "windows" ? "pi.exe" : "pi");
	copyFileSync(asset, executable);
	if (target.os !== "windows") chmodSync(executable, 0o755);
	stagedExecutable = executable;
	const isolatedTmp = join(work, "tmpdir");
	mkdirSync(isolatedTmp, { recursive: true });
	const env = { ...process.env, NODE_ENV: "production", PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(work, "isolated-agent"), HOME: join(work, "home"), USERPROFILE: join(work, "home"),
	// The Windows launcher resolves its node-distribution cache from LOCALAPPDATA before USERPROFILE,
	// so isolate it under the same profile; otherwise extraction lands in the runner's real profile
	// and the resource-materialization check below looks in an empty isolated tree.
	...(target.os === "windows" ? { LOCALAPPDATA: join(work, "home", "AppData", "Local"), APPDATA: join(work, "home", "AppData", "Roaming") } : {}),
	// Unix launchers prefer XDG_DATA_HOME to HOME. Never use an existing runner cache.
	XDG_DATA_HOME: join(work, "home", ".local", "share"),
	TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp, TERM: "xterm-256color", PI_XZ_TUI_TIMEOUT_MS: String(SMOKE_LIMITS.interactiveMs) };
	mkdirSync(env.PI_CODING_AGENT_DIR, { recursive: true });
	// Start as a returning user: the first-run Radius splash owns every key, so it would swallow the ctrl-v paste
	// probe that materializes the embedded native helper tree this smoke asserts on.
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ radiusIntroShown: true }));
	mkdirSync(join(work, "home"), { recursive: true });
	const tuiEnv = { ...env, PI_XZ_TUI_PASTE_PROBE: "1", PI_XZ_TUI_DIAGNOSTICS: tuiEvidencePath, ...(target.os === "windows" ? { PI_STARTUP_BENCHMARK: "1" } : {}) };
	const coldVersion = run("cold-version", executable, ["--version"], {
		env: { ...env, PI_LAUNCHER_TIMING: "1" }, captureTiming: true,
		// Leave the default hang guard for every other command and for TCG (already scaled).
		timeout: target.os === "windows" ? SMOKE_LIMITS.coldExtractMs + 60_000 : undefined,
	});
	if (coldVersion.stdout.trim() !== expectedVersion) throw new Error(`cold version mismatch: ${coldVersion.stdout.trim()}`);
	// Inspect the staged bytes only after the cold launch, never as a warm-up.
	coldTimings = measureColdStart(targetId, commands[0], readFileSync(executable));
	assertColdStart(targetId, coldTimings, SMOKE_LIMITS);
	const nodeDistribution = coldTimings.coldExtract !== undefined;
	const bytecode = run("bytecode", executable, ["--version"], {
		env: { ...env, NODE_OPTIONS: "--require /nonexistent/pi-isolation-probe.cjs", BUN_JSC_verboseDiskCache: "1" },
		maxMs: SMOKE_LIMITS.versionMs,
	});
	if (bytecode.stdout.trim() !== expectedVersion) throw new Error(`bytecode version mismatch: ${bytecode.stdout.trim()}`);
	const version = run("version", executable, ["--version"], { env, maxMs: SMOKE_LIMITS.versionMs });
	if (version.stdout.trim() !== expectedVersion) throw new Error(`version mismatch: ${version.stdout.trim()}`);
	const help = run("help", executable, ["--help"], { env, maxMs: SMOKE_LIMITS.helpMs });
	if (!help.stdout.includes("Usage") && !help.stdout.includes("pi")) throw new Error("help output was not recognized");
	const listModels = run("list-models", executable, ["--list-models"], { env, maxMs: SMOKE_LIMITS.listModelsMs });
	if (!listModels.stdout.trim()) throw new Error("list-models produced no output");
	const nodeCacheRoot = join(env.PI_CODING_AGENT_DIR, "cache", "node");
	const hasV8CompileCache =
		existsSync(nodeCacheRoot) &&
		readdirSync(nodeCacheRoot, { withFileTypes: true }).some(
			(e) => e.isDirectory() && existsSync(join(nodeCacheRoot, e.name, "ready")) && existsSync(join(nodeCacheRoot, e.name, "v8")),
		);
	if (nodeDistribution ? !hasV8CompileCache : !bytecode.stderr.includes("[Disk Cache] Cache hit for sourceCode")) {
		throw new Error(
			nodeDistribution
				? "Node distribution did not populate its V8 compile cache"
				: "executable did not load its entrypoint from embedded bytecode",
		);
	}
	const sdkFixture = join(work, "sdk-resolution");
	cpSync(join(import.meta.dirname, "fixtures", "extension-sdk-resolution"), sdkFixture, { recursive: true });
	const sdkFixtureDependency = join(sdkFixture, "node_modules", "pi-smoke-dependency");
	mkdirSync(sdkFixtureDependency, { recursive: true });
	writeFileSync(join(sdkFixtureDependency, "index.js"), 'module.exports = "local dependency";\n');
	const sdk = run("extension-sdk", executable, ["--no-extensions", "--no-mcp", "--no-session", "-e", "./control.ts", "-e", "./extension.js", "-p", "/smoke-sdk-reload"], { cwd: sdkFixture, env: { ...env, NODE_PATH: "" } });
	for (const reason of ["startup", "reload"]) {
		// Print mode reserves stdout for the response, so extension console output arrives on stderr.
		if (!`${sdk.stdout}${sdk.stderr}`.includes(`pi-smoke: dynamic SDK loaded (${reason})`)) {
			throw new Error(`extension-sdk smoke did not pass (${reason}): ${sdk.stdout}${sdk.stderr}`);
		}
	}
	// The compiled worker must start with no source tree beside the executable.
	// smoke-test-codemode-binary.mjs uses its own empty temp directory as cwd.
	const codemodeCwd = join(work, "codemode-cwd");
	mkdirSync(codemodeCwd, { recursive: true });
	const codemodeTimeoutMs = 30_000 * hangGuardScale;
	run("codemode", process.execPath, [join(import.meta.dirname, "smoke-test-codemode-binary.mjs"), executable], { env: { ...env, PI_CODEMODE_SMOKE_TIMEOUT_MS: String(codemodeTimeoutMs) }, cwd: codemodeCwd, timeout: 45_000 });
	// The owner probe provisions a standard CI user when this host token is privileged.
	// PI_OWNER_LIFECYCLE=off is the fixture opt-out: hosted macOS runners offer no unprivileged
	// invoking user, and fixture resources in the invoking user's private temp cannot survive the drop.
	if (PROCESS_OWNER_ENABLED && process.env.PI_OWNER_LIFECYCLE !== "off") {
		const ownerStarted = performance.now();
		const ownerResult = spawnSync(process.execPath, [join(import.meta.dirname, "smoke-owner-lifecycle.mjs"), executable, targetId, ownerEvidencePath], { encoding: "utf8", env, timeout: target.os === "windows" ? 1_250_000 : (target.emulated ? 1_100_000 : 460_000) });
		try { ownerLifecycle = JSON.parse(ownerResult.stdout.trim().split(/\r?\n/).at(-1)); } catch {}
		commands.push({ name: "owner-lifecycle", command: `${process.execPath} smoke-owner-lifecycle.mjs ${executable}`, status: ownerResult.status, elapsedMs: Math.round(performance.now() - ownerStarted) });
		if (ownerResult.status !== 0 || ownerLifecycle?.status !== "passed") {
			// Print the full privilege-drop trail: hosted Darwin/Windows failures are only diagnosable from CI logs.
			if (ownerLifecycle?.privilegeDrop?.diagnostics) console.error(`owner privilege-drop diagnostics: ${JSON.stringify(ownerLifecycle.privilegeDrop.diagnostics)}`);
			throw new Error(`owner lifecycle failed: ${ownerLifecycle?.error || ownerResult.stderr || ownerResult.error?.message || "missing evidence"}`);
		}
	}
	// Every release target must hold two session locks. A missing script or a binary
	// that cannot take the lock fails this target; nothing here skips the check.
	const sessionSmoke = join(import.meta.dirname, "smoke-concurrent-session.mjs");
	if (!existsSync(sessionSmoke)) throw new Error("concurrent session e2e is required for every release target");
	{
		const started = performance.now();
		// Publish 52540103355: Windows x64 cold extraction took 18017-22025 ms, and
		// two concurrent starts held no session lock before the 20 s deadline.
		// Keep the longer hang guard for diagnostics, not as a performance allowance.
		const holdLimitMs = 20_000 * hangGuardScale;
		const sessionDeadline = 60_000 * hangGuardScale;
		const evidence = await runConcurrentSessionSmoke(executable, {
			deadlineMs: sessionDeadline,
			closeTimeoutMs: 15_000 * hangGuardScale,
			// Stay in the verified installation. A different profile would extract the app again in both holders.
			env: { ...env, PI_CONCURRENT_SESSION_DEADLINE_MS: String(sessionDeadline) },
		});
		const withinLimit = evidence?.status === "passed" && evidence.elapsedMs <= holdLimitMs;
		commands.push({ name: "concurrent-session", command: `${process.execPath} smoke-concurrent-session.mjs ${executable}`, status: withinLimit ? 0 : 1, elapsedMs: Math.round(performance.now() - started), holdMs: evidence?.elapsedMs });
		if (evidence?.status !== "passed") {
			concurrentSession = evidence;
			console.error(`concurrent session diagnostics: ${JSON.stringify(evidence)}`);
			throw new Error(`concurrent session e2e failed: ${evidence?.error || "missing evidence"}`);
		}
		if (!withinLimit) throw new Error(`concurrent session hold ${evidence.elapsedMs}ms exceeds ${holdLimitMs}ms`);
	}
	// Resource materialization: the paste-probed TUI session below unfolds the
	// embedded native helper into the per-user tmpdir cache (Linux needs a
	// display, which CI provides via Xvfb; Windows loads the helper at TUI
	// startup, macOS on the paste). Asserted after the TUI run.
	const helperRelative = `${target.nativeHelperDir}/${target.nativeHelperFile}`;
	const muslLibraries = target.libc === "musl" ? verifyMuslSmokeLibraries(process.env.PI_XZ_MUSL_LIBRARIES, target.arch) : null;
	let tui;
	if (process.env.PI_XZ_TUI_EVIDENCE) {
		tui = JSON.parse(readFileSync(process.env.PI_XZ_TUI_EVIDENCE, "utf8"));
		if (tui.harness !== "Bun.Terminal PTY" || !Number.isSafeInteger(tui.elapsedMs) || tui.elapsedMs < 0 || tui.elapsedMs > SMOKE_LIMITS.interactiveMs || !Number.isSafeInteger(tui.outputBytes) || tui.outputBytes <= 0 || (tui.input !== "ctrl-v,ctrl-c,ctrl-d" && tui.input !== "ctrl-c,ctrl-d") || tui.childExitCode !== 0 || !tui.terminalClosed || !Number.isSafeInteger(tui.terminalExitCode) || !tui.observedOutput || tui.benchmarkCompleted !== null || !tui.exitSent || !tui.cleanExit) throw new Error("invalid external TUI evidence");
		commands.push({ name: "tui-pseudoterminal", command: `external:${process.env.PI_XZ_TUI_EVIDENCE}`, status: tui.childExitCode, elapsedMs: tui.elapsedMs });
		// The external probe ran without a display, so it never read the clipboard.
		// Repeat the paste probe here, where DISPLAY and XCB are present, to unfold
		// the native helper into this run's tmpdir.
		const paste = spawnSync("bun", [join(process.cwd(), "scripts", "smoke-bun-tui.mjs"), executable], { encoding: "utf8", env: tuiEnv, timeout: (SMOKE_LIMITS.interactiveMs + 3000) * hangGuardScale });
		if (paste.status !== 0) throw new Error(`paste probe failed (${paste.status ?? paste.signal}): ${paste.stdout ?? ""}${paste.stderr ?? ""}`);
	} else {
		const result = run(platform() === "win32" ? "tui-pseudoconsole" : "tui-pseudoterminal", "bun", [join(process.cwd(), "scripts", "smoke-bun-tui.mjs"), executable], { env: tuiEnv, timeout: SMOKE_LIMITS.interactiveMs + 3000 });
		tui = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
	}
	// After the interactive session's paste probe, the tmpdir resource cache
	// must hold the materialized native helper tree. (On Linux the helper only
	// materializes when a display is present; CI provides Xvfb.)
	const bunCacheRoot = join(isolatedTmp, `pi-resources-${userInfo().uid}`);
	const bunMaterializedNative = join(bunCacheRoot, targetId, expectedVersion, "native");
	const nodeDistRoot =
		target.os === "windows"
			? join(env.USERPROFILE, "AppData", "Local", "pi", "node-distribution")
			: target.os === "darwin"
				? join(env.HOME, "Library", "Application Support", "pi", "node-distribution")
				: join(env.HOME, ".local", "share", "pi", "node-distribution");
	const nodeAppParent = join(nodeDistRoot, "app");
	const nodeAppDir = existsSync(nodeAppParent)
		? readdirSync(nodeAppParent, { withFileTypes: true })
				.filter((e) => e.isDirectory() && /^[0-9a-f]{64}$/.test(e.name))
				.map((e) => join(nodeAppParent, e.name))
				.find((dir) => existsSync(join(dir, "native")))
		: undefined;
	const cacheRoot = nodeAppDir ? nodeDistRoot : bunCacheRoot;
	const materializedNative = nodeAppDir ? join(nodeAppDir, "native") : bunMaterializedNative;
	let helperPath;
	{
		const stack = existsSync(materializedNative) ? [materializedNative] : [];
		const found = [];
		while (stack.length) {
			const dir = stack.pop();
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const full = join(dir, entry.name);
				if (entry.isDirectory()) stack.push(full);
				else if (entry.isFile() && entry.name.endsWith(".node")) found.push(full);
			}
		}
		helperPath = found.find((file) => file.endsWith(target.nativeHelperFile));
	}
	commands.push({ name: "resource-materialization", command: `cache:${cacheRoot}`, status: helperPath ? 0 : 1, elapsedMs: 0 });
	if (!helperPath) throw new Error(`materialized native helper tree missing under ${cacheRoot}`);
	let clipboard;
	{
		const nativeClipboard = run("clipboard", "bun", [join(process.cwd(), "scripts", "test-native-clipboard.mjs"), helperPath], { env, maxMs: SMOKE_LIMITS.clipboardMs });
		const clipboardReads = JSON.parse(nativeClipboard.stdout.trim());
		if (clipboardReads.textRead !== true || clipboardReads.imageRead !== true) throw new Error("native clipboard smoke returned invalid evidence");
		clipboard = { helper: helperRelative, sha256: sha256(helperPath), loadedAndCalled: true, ...clipboardReads, elapsedMs: nativeClipboard.elapsedMs };
	}
	if (target.libc === "musl") {
		// build-binaries.sh embeds the provenance inside the native tree.
		const provenancePath = join(materializedNative, "clipboard-native-provenance.json");
		if (!existsSync(provenancePath)) throw new Error(`materialized musl provenance missing: ${provenancePath}`);
		run("musl-provenance", process.execPath, [join(process.cwd(), "scripts", "verify-musl-provenance.mjs"), provenancePath, helperPath, targetId], { env });
	}
	const osArchitecture = operatingSystemArchitecture();
	const record = {
		schemaVersion: 1, target: targetId, version: expectedVersion,
		asset: { file: basename(asset), sha256: sha256(asset), bytes: assetBytes },
		runner: { name: process.env.RUNNER_NAME ?? "local", os: process.env.RUNNER_OS ?? platform(), arch: process.env.RUNNER_ARCH ?? osArchitecture, osArchitecture, imageOs: process.env.ImageOS ?? null, imageVersion: process.env.ImageVersion ?? null, cpuModel: cpus()[0]?.model ?? "unknown", cpuFeatures: cpuFeatures(), libc: target.libc ?? null },
		executor: { kind: process.env.PI_XZ_EXECUTOR ?? "native", containerDigest: process.env.PI_XZ_CONTAINER_DIGEST ?? null, libraries: muslLibraries, emulated: target.emulated, ...(process.env.PI_XZ_UNPINNED_RUST ? { unpinnedRust: process.env.PI_XZ_UNPINNED_RUST } : {}) },
		commands, tui, clipboard, ownerLifecycle,
		timingsMs: { ...coldTimings, version: version.elapsedMs, help: help.elapsedMs, listModels: listModels.elapsedMs, interactive: commands.filter(({ name }) => name.startsWith("tui-")).reduce((sum, entry) => sum + entry.elapsedMs, 0) },
		limits: SMOKE_LIMITS,
	};
	if (osArchitecture !== target.arch) throw new Error(`operating-system architecture ${osArchitecture} does not match ${target.arch}`);
	writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
	console.log(JSON.stringify(record));
} catch (error) {
	// Context construction runs inside the diagnostics' own try: an OS-account
	// or collection fault must never replace the original acceptance error.
	writeFailureDiagnostics(error, () => (stagedExecutable ? tuiFailureContext(error, { command: ["bun", "scripts/smoke-bun-tui.mjs"].join(" "), executable: stagedExecutable }) : {}));
	throw error;
} finally { rmSync(work, { recursive: true, force: true }); }
