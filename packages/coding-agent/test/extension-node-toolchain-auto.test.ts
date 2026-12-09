import { spawnSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AUTO_FALLBACK_WINDOW_MS,
	appendToolchainDebugLog,
	autoFallbackCacheKey,
	autoSupervisorSource,
	BUN_INCOMPATIBILITY_SIGNATURES,
	cacheEntryUsable,
	cleanupStaleSnapshots,
	decideAutoFallback,
	discardProjectSnapshot,
	isMutatingInvocation,
	packageJsonMtime,
	recordActiveSnapshot,
	restoreProjectSnapshot,
	stderrMatchesBunIncompatibility,
	takeProjectSnapshot,
	writeAutoCache,
} from "../src/core/extension-node-toolchain-auto.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-toolchain-auto-"));
	temporaryDirectories.push(directory);
	return directory;
}

describe("extension node toolchain auto fallback", () => {
	it("matches only the shared Bun incompatibility signatures", () => {
		expect(stderrMatchesBunIncompatibility('require() async module "x" is unsupported')).toBe(true);
		expect(stderrMatchesBunIncompatibility("ERR_DLOPEN_FAILED: NODE_MODULE_VERSION mismatch")).toBe(true);
		expect(stderrMatchesBunIncompatibility("No such built-in module: node:sqlite")).toBe(true);
		expect(stderrMatchesBunIncompatibility("plain failure")).toBe(false);
		expect(autoSupervisorSource()).toContain(String(AUTO_FALLBACK_WINDOW_MS));
		for (const signature of BUN_INCOMPATIBILITY_SIGNATURES) expect(autoSupervisorSource()).toContain(signature);
	});

	it("reruns only a fast signed failure when a real node exists and stdin is replayable", () => {
		const base = {
			mode: "auto",
			hasSystemNode: true,
			cacheHit: false,
			stdin: "replayable" as const,
			snapshotSkipped: false,
			windowMs: AUTO_FALLBACK_WINDOW_MS,
			signature: true,
			elapsedMs: 40,
			exitCode: 1 as number | null,
		};
		expect(decideAutoFallback(base)).toBe("fallback");
		expect(decideAutoFallback({ ...base, signature: false })).toBe("keep");
		expect(decideAutoFallback({ ...base, exitCode: 0 })).toBe("keep");
		expect(decideAutoFallback({ ...base, elapsedMs: AUTO_FALLBACK_WINDOW_MS + 1 })).toBe("keep");
		expect(decideAutoFallback({ ...base, exitCode: null, elapsedMs: AUTO_FALLBACK_WINDOW_MS + 1 })).toBe("stream");
		expect(decideAutoFallback({ ...base, exitCode: null, elapsedMs: 10 })).toBe("wait");
		expect(decideAutoFallback({ ...base, hasSystemNode: false })).toBe("bundled-direct");
		expect(decideAutoFallback({ ...base, stdin: "tty" })).toBe("bundled-direct");
		expect(decideAutoFallback({ ...base, stdin: "live" })).toBe("bundled-direct");
		expect(decideAutoFallback({ ...base, mode: "bundled" })).toBe("bundled-direct");
		expect(decideAutoFallback({ ...base, snapshotSkipped: true })).toBe("bundled-direct");
		expect(decideAutoFallback({ ...base, cacheHit: true })).toBe("system-direct");
	});

	it("classifies mutating npm, npx, and corepack commands in one list", () => {
		expect(isMutatingInvocation("npm", ["install", "left-pad"])).toBe(true);
		expect(isMutatingInvocation("npm", ["--prefix", "/tmp/app", "ci"])).toBe(true);
		expect(isMutatingInvocation("npm", ["audit", "fix"])).toBe(true);
		expect(isMutatingInvocation("npm", ["--version"])).toBe(false);
		expect(isMutatingInvocation("npx", ["cowsay"])).toBe(true);
		expect(isMutatingInvocation("npx", ["--no-install", "cowsay"])).toBe(false);
		expect(isMutatingInvocation("corepack", ["enable"])).toBe(true);
		expect(isMutatingInvocation("corepack", ["--version"])).toBe(false);
		expect(isMutatingInvocation("node", ["script.js"])).toBe(false);
	});

	it("keys the cache by script or project and drops it when package.json changes", () => {
		const root = tempDir();
		writeFileSync(join(root, "package.json"), "{}\n");
		writeFileSync(join(root, "run.js"), "console.log(1)\n");
		expect(autoFallbackCacheKey("node", ["run.js"], root)).toBe(`node:${root}`);
		expect(autoFallbackCacheKey("node", ["-e", "1"], root)).toBeUndefined();
		expect(autoFallbackCacheKey("npm", ["install"], root)).toBe(`npm:${root}`);
		const cache = join(root, "cache.json");
		writeAutoCache(cache, `npm:${root}`, { mtimeMs: 5, runtime: "system" });
		expect(cacheEntryUsable({ mtimeMs: 5, runtime: "system" }, 5)).toBe(true);
		expect(cacheEntryUsable({ mtimeMs: 5, runtime: "system" }, 6)).toBe(false);
	});

	it("restores symlinks, manual edits, deleted files, and removes files Bun added", () => {
		const root = tempDir();
		const project = join(root, "app");
		mkdirSync(join(project, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
		writeFileSync(join(project, "node_modules", "pkg", "manual.txt"), "edited by hand\n");
		writeFileSync(join(project, "node_modules", "pkg", "keep.txt"), "keep\n");
		symlinkSync("../pkg/keep.txt", join(project, "node_modules", "pkg", "link.txt"));
		const snapshot = takeProjectSnapshot(project, 1024 * 1024);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok) return;
		rmSync(join(project, "node_modules", "pkg", "keep.txt"));
		writeFileSync(join(project, "node_modules", "pkg", "manual.txt"), "bun overwrote\n");
		writeFileSync(join(project, "node_modules", "from-bun.txt"), "new\n");
		restoreProjectSnapshot(project, snapshot.directory);
		expect(readFileSync(join(project, "node_modules", "pkg", "manual.txt"), "utf8")).toBe("edited by hand\n");
		expect(readFileSync(join(project, "node_modules", "pkg", "keep.txt"), "utf8")).toBe("keep\n");
		expect(readlinkSync(join(project, "node_modules", "pkg", "link.txt"))).toBe("../pkg/keep.txt");
		expect(lstatSync(join(project, "node_modules", "pkg", "link.txt")).isSymbolicLink()).toBe(true);
		expect(() => lstatSync(join(project, "node_modules", "from-bun.txt"))).toThrow();
		discardProjectSnapshot(snapshot.directory);
	});

	it("skips the snapshot and reports why when a non-CoW copy would exceed the cap", () => {
		const root = tempDir();
		const project = join(root, "app");
		mkdirSync(project);
		writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
		const skipped = takeProjectSnapshot(project, 1);
		if (skipped.ok) {
			discardProjectSnapshot(skipped.directory);
			return;
		}
		expect(skipped.reason).toContain("exceeds");
	});

	it("reruns npm on the system toolchain after restoring a partial Bun write", () => {
		const root = tempDir();
		const project = join(root, "app");
		const bin = join(root, "bin");
		const shim = join(root, "shim");
		mkdirSync(join(project, "node_modules", "pkg"), { recursive: true });
		mkdirSync(bin);
		mkdirSync(shim);
		writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
		writeFileSync(join(project, "node_modules", "pkg", "manual.txt"), "edited by hand\n");
		const bundled = join(root, "bundled.sh");
		writeFileSync(
			bundled,
			`#!/bin/sh
mkdir -p node_modules
rm -f node_modules/pkg/manual.txt
echo bun > node_modules/from-bun.txt
echo 'require() async module "x" is unsupported' >&2
exit 1
`,
		);
		chmodSync(bundled, 0o755);
		const systemNpm = join(bin, "npm");
		writeFileSync(
			systemNpm,
			`#!/bin/sh
mkdir -p node_modules/pkg
printf '%s\\n' 'edited by hand' > node_modules/pkg/manual.txt
echo system-npm
exit 0
`,
		);
		chmodSync(systemNpm, 0o755);
		writeFileSync(join(bin, "node"), "#!/bin/sh\necho system-node\nexit 0\n");
		chmodSync(join(bin, "node"), 0o755);
		const supervisor = join(root, "auto-supervisor.mjs");
		writeFileSync(supervisor, autoSupervisorSource());
		const log = join(root, "auto.log");
		const result = spawnSync(process.execPath, [supervisor, "npm", "install"], {
			cwd: project,
			encoding: "utf8",
			input: "",
			env: {
				...process.env,
				PATH: `${shim}:${bin}:${process.env.PATH ?? ""}`,
				PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR: shim,
				PI_EXTENSION_NODE_TOOLCHAIN_LOG: log,
				PI_EXTENSION_NODE_TOOLCHAIN_CACHE: join(root, "cache.json"),
				PI_EXTENSION_NODE_BUNDLED_EXEC: bundled,
				PI_EXTENSION_NODE_PRELOAD: "data:text/javascript,void%200",
				PI_EXTENSION_NODE_TOOLCHAIN_WINDOW_MS: "3000",
			},
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("system-npm");
		expect(result.stderr).not.toContain("is unsupported");
		expect(readFileSync(join(project, "node_modules", "pkg", "manual.txt"), "utf8")).toBe("edited by hand\n");
		expect(() => lstatSync(join(project, "node_modules", "from-bun.txt"))).toThrow();
		expect(readFileSync(log, "utf8")).toContain("fallback npm");
		const clean = join(root, "clean");
		mkdirSync(join(clean, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(clean, "package.json"), '{"name":"app"}\n');
		writeFileSync(join(clean, "node_modules", "pkg", "manual.txt"), "edited by hand\n");
		const cleanRun = spawnSync(systemNpm, ["install"], { cwd: clean, encoding: "utf8" });
		expect(cleanRun.stdout.trim()).toBe("system-npm");
		expect(readFileSync(join(clean, "node_modules", "pkg", "manual.txt"), "utf8")).toBe(
			readFileSync(join(project, "node_modules", "pkg", "manual.txt"), "utf8"),
		);
	});

	it("uses the remembered system toolchain without starting Bun again", () => {
		const root = tempDir();
		const project = join(root, "app");
		const bin = join(root, "bin");
		mkdirSync(project);
		mkdirSync(bin);
		writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
		const cache = join(root, "cache.json");
		writeAutoCache(cache, `npm:${project}`, { mtimeMs: packageJsonMtime(project) ?? 0, runtime: "system" });
		const bundled = join(root, "bundled.sh");
		writeFileSync(bundled, "#!/bin/sh\necho bun-ran >&2\nexit 2\n");
		chmodSync(bundled, 0o755);
		writeFileSync(join(bin, "node"), "#!/bin/sh\necho system-node\nexit 0\n");
		writeFileSync(join(bin, "npm"), "#!/bin/sh\necho system-npm\nexit 0\n");
		chmodSync(join(bin, "node"), 0o755);
		chmodSync(join(bin, "npm"), 0o755);
		const supervisor = join(root, "auto-supervisor.mjs");
		writeFileSync(supervisor, autoSupervisorSource());
		const result = spawnSync(process.execPath, [supervisor, "npm", "install"], {
			cwd: project,
			encoding: "utf8",
			input: "",
			env: {
				...process.env,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR: join(root, "missing-shim"),
				PI_EXTENSION_NODE_TOOLCHAIN_CACHE: cache,
				PI_EXTENSION_NODE_BUNDLED_EXEC: bundled,
				PI_EXTENSION_NODE_PRELOAD: "data:text/javascript,void%200",
			},
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("system-npm");
		expect(result.stderr).not.toContain("bun-ran");
	});

	it("does not rerun a normal non-zero npm failure", () => {
		const root = tempDir();
		const project = join(root, "app");
		const bin = join(root, "bin");
		mkdirSync(project);
		mkdirSync(bin);
		writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
		const bundled = join(root, "bundled.sh");
		writeFileSync(bundled, "#!/bin/sh\necho plain failure >&2\necho from-bun\nexit 1\n");
		chmodSync(bundled, 0o755);
		writeFileSync(join(bin, "node"), "#!/bin/sh\necho system-node\nexit 0\n");
		writeFileSync(join(bin, "npm"), "#!/bin/sh\necho system-npm\nexit 0\n");
		chmodSync(join(bin, "node"), 0o755);
		chmodSync(join(bin, "npm"), 0o755);
		const supervisor = join(root, "auto-supervisor.mjs");
		writeFileSync(supervisor, autoSupervisorSource());
		const result = spawnSync(process.execPath, [supervisor, "npm", "--version"], {
			cwd: project,
			encoding: "utf8",
			input: "",
			env: {
				...process.env,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR: join(root, "missing-shim"),
				PI_EXTENSION_NODE_BUNDLED_EXEC: bundled,
				PI_EXTENSION_NODE_PRELOAD: "data:text/javascript,void%200",
				PI_EXTENSION_NODE_TOOLCHAIN_LOG: join(root, "auto.log"),
			},
		});
		expect(result.status).toBe(1);
		expect(result.stdout.trim()).toBe("from-bun");
		expect(result.stderr).toContain("plain failure");
		expect(() => readFileSync(join(root, "auto.log"), "utf8")).toThrow();
	});

	it("keeps a snapshot owned by a live process and deletes one left by a dead process", () => {
		const root = tempDir();
		const finished = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
		const deadPid = finished.pid ?? 0;
		expect(deadPid).toBeGreaterThan(1);
		const live = join(root, `.pi-node-toolchain-snap-${process.pid}-live`);
		const dead = join(root, `.pi-node-toolchain-snap-${deadPid}-dead`);
		mkdirSync(live);
		mkdirSync(dead);
		writeFileSync(join(live, "keep.txt"), "live\n");
		writeFileSync(join(dead, "drop.txt"), "dead\n");
		const record = join(root, "active-snapshots.json");
		recordActiveSnapshot(record, live);
		recordActiveSnapshot(record, dead);
		cleanupStaleSnapshots(record);
		expect(readFileSync(join(live, "keep.txt"), "utf8")).toBe("live\n");
		expect(() => lstatSync(join(dead, "drop.txt"))).toThrow();
		expect(readFileSync(record, "utf8")).toContain(live);
	});

	it("writes a debug line without mixing it into the command output", () => {
		const root = tempDir();
		const log = join(root, "auto.log");
		appendToolchainDebugLog(log, "fallback npm key=app signature");
		expect(readFileSync(log, "utf8")).toContain("fallback npm");
	});
});
