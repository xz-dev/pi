import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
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
	autoFallbackIdentity,
	autoSupervisorSource,
	BUN_INCOMPATIBILITY_SIGNATURES,
	cacheEntryUsable,
	cleanupStaleSnapshots,
	decideAutoFallback,
	discardProjectSnapshot,
	isMutatingInvocation,
	MANAGED_NODE_VERSION,
	managedNodeBinary,
	managedNodePackage,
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
		expect(autoFallbackCacheKey("node", ["run.js"], root)).toBe(`node:${join(root, "run.js")}`);
		expect(autoFallbackCacheKey("node", ["other.js"], root)).not.toBe(autoFallbackCacheKey("node", ["run.js"], root));
		expect(autoFallbackCacheKey("node", ["-e", "1"], root)).toBeUndefined();
		expect(autoFallbackCacheKey("npm", ["install"], root)).toBe(`npm:${root}:install`);
		const cache = join(root, "cache.json");
		const identity = autoFallbackIdentity("npm", ["install"], root, undefined);
		writeAutoCache(cache, `npm:${root}:install`, { identity, runtime: "system" });
		expect(cacheEntryUsable({ identity, runtime: "system" }, identity)).toBe(true);
		writeFileSync(join(root, "package.json"), '{"name":"changed"}\n');
		expect(
			cacheEntryUsable({ identity, runtime: "system" }, autoFallbackIdentity("npm", ["install"], root, undefined)),
		).toBe(false);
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
		writeAutoCache(cache, autoFallbackCacheKey("npm", ["install"], project) ?? "", {
			identity: autoFallbackIdentity("npm", ["install"], project, join(bin, "node")),
			runtime: "system",
		});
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

	it.skipIf(process.platform === "win32")(
		"stops the real toolchain child when the supervisor is terminated",
		async () => {
			// Regression: a pi-fabric daemon rerun on managed Node outlived the supervisor's SIGTERM and
			// kept the caller's pipes open, so the caller never saw "close".
			const root = tempDir();
			const project = join(root, "app");
			const bin = join(root, "bin");
			mkdirSync(project);
			mkdirSync(bin);
			writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
			const cache = join(root, "cache.json");
			writeAutoCache(cache, autoFallbackCacheKey("npm", ["install"], project) ?? "", {
				identity: autoFallbackIdentity("npm", ["install"], project, join(bin, "node")),
				runtime: "system",
			});
			const pidFile = join(root, "npm.pid");
			writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 0\n");
			writeFileSync(join(bin, "npm"), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
			chmodSync(join(bin, "node"), 0o755);
			chmodSync(join(bin, "npm"), 0o755);
			const supervisor = join(root, "auto-supervisor.mjs");
			writeFileSync(supervisor, autoSupervisorSource());
			const child = spawn(process.execPath, [supervisor, "npm", "install"], {
				cwd: project,
				stdio: ["pipe", "pipe", "pipe"],
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR: join(root, "missing-shim"),
					PI_EXTENSION_NODE_TOOLCHAIN_CACHE: cache,
					PI_EXTENSION_NODE_BUNDLED_EXEC: join(root, "missing-bundled"),
					PI_EXTENSION_NODE_PRELOAD: "data:text/javascript,void%200",
				},
			});
			child.stdin.end();
			const closed = new Promise<void>((resolveClosed) => child.once("close", () => resolveClosed()));
			const deadline = Date.now() + 10_000;
			while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			child.kill("SIGTERM");
			await closed;
			const alive = () => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			const stopDeadline = Date.now() + 5_000;
			while (alive() && Date.now() < stopDeadline) await new Promise((r) => setTimeout(r, 25));
			expect(alive()).toBe(false);
		},
	);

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

	it("names the managed Node package per platform and never offers one on musl or FreeBSD", () => {
		expect(managedNodePackage("linux", "x64", false)).toBe("node-linux-x64");
		expect(managedNodePackage("linux", "arm64", false)).toBe("node-linux-arm64");
		expect(managedNodePackage("darwin", "arm64", false)).toBe("node-darwin-arm64");
		expect(managedNodePackage("win32", "x64", false)).toBe("node-win-x64");
		expect(managedNodePackage("linux", "x64", true)).toBeUndefined();
		expect(managedNodePackage("freebsd", "x64", false)).toBeUndefined();
		expect(managedNodePackage("linux", "ia32", false)).toBeUndefined();
		expect(managedNodeBinary("node-win-x64", "win32")).toContain("node.exe");
		expect(MANAGED_NODE_VERSION).toMatch(/^24\.\d+\.\d+$/);
	});

	it("reruns on a managed Node when no real Node exists, even though Bun has no module.registerHooks", () => {
		const decision = decideAutoFallback({
			mode: "auto",
			hasSystemNode: false,
			canProvisionNode: true,
			cacheHit: false,
			stdin: "replayable",
			snapshotSkipped: false,
			exitCode: 1,
			elapsedMs: 120,
			signature: stderrMatchesBunIncompatibility("TypeError: module.registerHooks is not a function."),
			windowMs: AUTO_FALLBACK_WINDOW_MS,
		});
		expect(decision).toBe("fallback");
		expect(
			decideAutoFallback({
				mode: "auto",
				hasSystemNode: false,
				canProvisionNode: false,
				cacheHit: false,
				stdin: "replayable",
				snapshotSkipped: false,
				exitCode: 1,
				elapsedMs: 120,
				signature: true,
				windowMs: AUTO_FALLBACK_WINDOW_MS,
			}),
		).toBe("bundled-direct");
	});

	describe.skipIf(
		process.platform === "win32" || (existsSync("/lib") && readdirSync("/lib").some((n) => n.startsWith("ld-musl-"))),
	)("managed Node provisioning", () => {
		const pkg = managedNodePackage(process.platform, process.arch, false);

		function setup(installScript: string) {
			const root = tempDir();
			const project = join(root, "app");
			const empty = join(root, "empty");
			const agent = join(root, "agent", "extension-node-toolchain");
			mkdirSync(project);
			mkdirSync(empty);
			mkdirSync(agent, { recursive: true });
			writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
			writeFileSync(join(project, "index.js"), "");
			const bundled = join(root, "bundled.sh");
			writeFileSync(
				bundled,
				[
					"#!/bin/sh",
					"PATH=/usr/bin:/bin",
					'if [ "$1" = "install" ]; then',
					installScript,
					"fi",
					'echo "bun-ran" >> "$BUN_RAN_LOG"',
					'echo "TypeError: module.registerHooks is not a function. (In module.registerHooks)" >&2',
					"exit 1",
					"",
				].join("\n"),
			);
			chmodSync(bundled, 0o755);
			const supervisor = join(root, "auto-supervisor.mjs");
			writeFileSync(supervisor, autoSupervisorSource());
			const env = {
				...process.env,
				PATH: empty,
				BUN_RAN_LOG: join(root, "bun-ran.log"),
				PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR: join(root, "missing-shim"),
				PI_EXTENSION_NODE_TOOLCHAIN_CACHE: join(agent, "auto-cache.json"),
				PI_EXTENSION_NODE_TOOLCHAIN_LOG: join(agent, "auto.log"),
				PI_EXTENSION_NODE_BUNDLED_EXEC: bundled,
				PI_EXTENSION_NODE_PRELOAD: "data:text/javascript,void%200",
			};
			const run = (extra: Record<string, string> = {}) =>
				spawnSync(process.execPath, [supervisor, "node", "index.js"], {
					cwd: project,
					encoding: "utf8",
					input: "",
					env: { ...env, ...extra },
				});
			return {
				root,
				agent,
				run,
				bunRan: () => (existsSync(env.BUN_RAN_LOG) ? readFileSync(env.BUN_RAN_LOG, "utf8") : ""),
			};
		}

		const goodInstall = [
			`mkdir -p node_modules/${pkg}/bin`,
			`printf '#!/bin/sh\\nif [ "$1" = "-p" ]; then echo function; else echo real-node "$@"; fi\\n' > node_modules/${pkg}/bin/node`,
			`chmod +x node_modules/${pkg}/bin/node`,
			"exit 0",
		].join("\n");

		it("downloads a real Node once, reruns the failed script on it, and remembers the choice", () => {
			const { agent, run, bunRan } = setup(goodInstall);
			const first = run();
			expect(first.status, first.stderr).toBe(0);
			expect(first.stdout.trim()).toBe("real-node index.js");
			expect(readFileSync(join(agent, "real-node", "version"), "utf8").trim()).toBe(MANAGED_NODE_VERSION);
			expect(readFileSync(join(agent, "auto.log"), "utf8")).toContain(
				`provisioned node ${pkg}@${MANAGED_NODE_VERSION}`,
			);
			expect(bunRan().trim().split("\n")).toHaveLength(1);
			const second = run();
			expect(second.status, second.stderr).toBe(0);
			expect(second.stdout.trim()).toBe("real-node index.js");
			expect(bunRan().trim().split("\n")).toHaveLength(1);
		});

		it("keeps Bun's failure when downloads are disabled", () => {
			const { agent, run } = setup(goodInstall);
			const result = run({ PI_EXTENSION_NODE_TOOLCHAIN_DOWNLOAD: "0" });
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("registerHooks is not a function");
			expect(existsSync(join(agent, "real-node"))).toBe(false);
		});

		it("keeps Bun's failure and backs off for an hour when the download fails", () => {
			const { agent, run, bunRan } = setup("echo offline >&2\nexit 1");
			const first = run();
			expect(first.status).not.toBe(0);
			expect(first.stderr).toContain("registerHooks is not a function");
			expect(readFileSync(join(agent, "auto.log"), "utf8")).toContain("provision-failed node");
			expect(existsSync(join(agent, "real-node", "failed"))).toBe(true);
			const second = run();
			expect(second.status).not.toBe(0);
			expect(bunRan().trim().split("\n")).toHaveLength(2);
			expect(readFileSync(join(agent, "auto.log"), "utf8").match(/provision node/g)).toHaveLength(1);
		});
	});
});
