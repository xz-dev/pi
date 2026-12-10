import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Opt-in structural validation against a real compiled Pi; release gates provide the binary.
const compiledPi = process.env.PI_TEST_COMPILED_PI;

describe("extensionNodeChildEnv", () => {
	let tempDir: string;
	let binDir: string;
	let packageDir: string;
	let originalExecPath: string;
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-extension-node-fallback-${process.pid}-${Math.random().toString(36).slice(2)}`);
		binDir = join(tempDir, "bin");
		packageDir = join(tempDir, "package");
		mkdirSync(binDir, { recursive: true });
		mkdirSync(packageDir, { recursive: true });
		originalExecPath = process.execPath;
	});

	afterEach(() => {
		Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		vi.doUnmock("../src/config.ts");
		vi.resetModules();
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function loadModule(isBunBinary: boolean) {
		vi.resetModules();
		vi.doMock("../src/config.ts", () => ({
			getBinDir: () => binDir,
			getPackageDir: () => packageDir,
			isBunBinary,
		}));
		return import("../src/core/extension-node-fallback-env.ts");
	}

	function setExecutablePath(path: string): void {
		Object.defineProperty(process, "execPath", { value: path, configurable: true });
	}

	function simulatePlatform(platform: NodeJS.Platform): void {
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
	}

	function pathValue(env: NodeJS.ProcessEnv): string | undefined {
		return env.PATH;
	}

	function lastPathComponent(env: NodeJS.ProcessEnv): string {
		const component = pathValue(env)?.split(delimiter).at(-1);
		if (!component) throw new Error("PATH has no launcher component");
		return component;
	}

	it("returns the same environment for a noncompiled host", async () => {
		const { extensionNodeChildEnv } = await loadModule(false);
		const env = { PATH: `/one${delimiter}/two` };

		expect(extensionNodeChildEnv(env, true)).toBe(env);
		expect(extensionNodeChildEnv(env, false)).toBe(env);
		expect(existsSync(join(binDir, "extension-node-fallback"))).toBe(false);
	});

	it("appends one private launcher last without mutating the input environment", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const originalPath = `/real-node${delimiter}/missing`;
		const env = { PATH: originalPath, OTHER: "kept" };

		const childEnv = extensionNodeChildEnv(env, true);

		expect(childEnv).not.toBe(env);
		expect(env.PATH).toBe(originalPath);
		expect(childEnv.OTHER).toBe("kept");
		expect(childEnv.BUN_BE_BUN).toBeUndefined();
		const components = pathValue(childEnv)?.split(delimiter) ?? [];
		expect(components.slice(0, 2)).toEqual(["/real-node", "/missing"]);
		const launcherDir = components.at(-1);
		expect(launcherDir).toBeDefined();
		expect(launcherDir).not.toBe(binDir);
		expect(launcherDir).toContain(join(binDir, "extension-node-fallback"));
		expect(statSync(join(binDir, "extension-node-fallback")).mode & 0o777).toBe(0o700);
		expect(statSync(launcherDir!).mode & 0o777).toBe(0o700);
		const launcherPath = join(launcherDir!, "node");
		expect(statSync(launcherPath).mode & 0o777).toBe(0o700);
		const launcher = readFileSync(launcherPath, "utf8");
		expect(launcher).toContain("BUN_BE_BUN=1 exec");
		expect(launcher).toContain("--preload");
		expect(launcher).toContain('"$@"');

		const secondEnv = extensionNodeChildEnv(childEnv, true);
		expect(
			pathValue(secondEnv)
				?.split(delimiter)
				.filter((component) => component === launcherDir),
		).toHaveLength(1);
		expect(pathValue(secondEnv)?.split(delimiter).at(-1)).toBe(launcherDir);
	});

	it("moves an inherited launcher component back to the end instead of overriding real paths", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const first = extensionNodeChildEnv({ PATH: "user-bin" }, true);
		const launcherDir = lastPathComponent(first);
		const inherited = { PATH: [`late`, launcherDir, `early`].join(delimiter) };

		const childEnv = extensionNodeChildEnv(inherited, true);

		expect(pathValue(childEnv)).toBe(["late", "early", launcherDir].join(delimiter));
	});

	it("uses an empty PATH as the base but leaves a missing PATH on the operating system default", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);

		const missingPath = {};
		expect(extensionNodeChildEnv(missingPath, true)).toBe(missingPath);
		const childEnv = extensionNodeChildEnv({ PATH: "" }, true);
		expect(pathValue(childEnv)).toBeTruthy();
		expect(pathValue(childEnv)?.split(delimiter)).toHaveLength(1);
	});

	it("removes only Pi's own launcher component for excluded nested children", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const allowedEnv = extensionNodeChildEnv({ PATH: "user-bin" }, true);
		const launcherDir = lastPathComponent(allowedEnv);
		const lookalike = `${launcherDir}-user-copy`;
		const inherited = {
			PATH: ["before", launcherDir, lookalike, launcherDir, "after"].join(delimiter),
			OTHER: "kept",
		};

		const childEnv = extensionNodeChildEnv(inherited, false);

		expect(childEnv).not.toBe(inherited);
		expect(inherited.PATH).toContain(launcherDir);
		expect(pathValue(childEnv)).toBe(["before", lookalike, "after"].join(delimiter));
		expect(childEnv.OTHER).toBe("kept");
	});

	it("returns the same environment for an excluded child that has no launcher component", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const env = { PATH: `one${delimiter}two` };

		expect(extensionNodeChildEnv(env, false)).toBe(env);
		expect(existsSync(join(binDir, "extension-node-fallback"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")("keeps a real node first on PATH ahead of the fallback", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const realNodeDir = join(tempDir, "real-node");
		mkdirSync(realNodeDir);
		const realNode = join(realNodeDir, "node");
		writeFileSync(realNode, "#!/bin/sh\nprintf 'real node\\n'\n");
		chmodSync(realNode, 0o700);

		const childEnv = extensionNodeChildEnv({ PATH: realNodeDir }, true);
		const result = spawnSync("node", ["--version"], { env: childEnv, encoding: "utf8" });

		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(result.stdout).toBe("real node\n");
	});

	it.skipIf(process.platform === "win32")(
		"uses the target executable even when its path needs shell quoting",
		async () => {
			const executableDir = join(tempDir, "pi's with spaces");
			mkdirSync(executableDir);
			const executablePath = join(executableDir, "pi");
			writeFileSync(executablePath, "#!/bin/sh\nexit 0\n");
			chmodSync(executablePath, 0o700);
			setExecutablePath(executablePath);
			const { extensionNodeChildEnv } = await loadModule(true);

			const childEnv = extensionNodeChildEnv({ PATH: "" }, true);
			const launcherDir = pathValue(childEnv)!;
			const launcher = readFileSync(join(launcherDir, "node"), "utf8");

			expect(launcher).toContain(`'${executablePath.replaceAll("'", `'\\''`)}'`);
		},
	);

	it("copies the packaged Windows native launcher and its target and preload contract", async () => {
		const executablePath = join(tempDir, "pi.exe");
		writeFileSync(executablePath, "pi");
		setExecutablePath(executablePath);
		const assetDirectory = join(packageDir, "extension-node-fallback", `win32-${process.arch}`);
		mkdirSync(assetDirectory, { recursive: true });
		const nativeHelper = Buffer.from([0x4d, 0x5a, 0x01, 0x02]);
		writeFileSync(join(assetDirectory, "node-launcher.exe"), nativeHelper);
		simulatePlatform("win32");
		const { extensionNodeChildEnv } = await loadModule(true);

		const childEnv = extensionNodeChildEnv({ Path: "" }, true);

		const launcherDir = childEnv.Path!;
		expect(readFileSync(join(launcherDir, "node.exe"))).toEqual(nativeHelper);
		expect(readFileSync(join(launcherDir, "pi-node-target.txt"), "utf8")).toBe(executablePath);
		expect(readFileSync(join(launcherDir, "pi-node-preload.txt"), "utf8")).toMatch(/^data:text\/javascript;base64,/);
	});

	it("fails closed on Windows until the target-native launcher asset is packaged", async () => {
		const executablePath = join(tempDir, "pi.exe");
		writeFileSync(executablePath, "pi");
		setExecutablePath(executablePath);
		simulatePlatform("win32");
		const { extensionNodeChildEnv } = await loadModule(true);
		const env = { Path: "" };

		expect(extensionNodeChildEnv(env, true)).toBe(env);
		expect(existsSync(join(binDir, "extension-node-fallback"))).toBe(false);
	});

	describe.skipIf(process.platform === "win32" || !compiledPi)("compiled Pi launcher", () => {
		function cleanHomeEnv(): NodeJS.ProcessEnv {
			const home = join(tempDir, "home");
			mkdirSync(home, { recursive: true });
			return {
				HOME: home,
				PI_CODING_AGENT_DIR: join(tempDir, "agent"),
				PI_OFFLINE: "1",
				PI_SKIP_VERSION_CHECK: "1",
				PI_BIN: compiledPi!,
				PATH: "",
			};
		}

		async function compiledChildEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
			setExecutablePath(compiledPi!);
			const { extensionNodeChildEnv } = await loadModule(true);
			return extensionNodeChildEnv(env, true);
		}

		it("runs JS argv, removes Bun mode, and leaves real pi grandchildren in Pi mode", async () => {
			const script = join(tempDir, "probe.js");
			writeFileSync(
				script,
				`const { spawnSync } = require("node:child_process");
const pi = spawnSync(process.env.PI_BIN, ["--version"], { encoding: "utf8" });
process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  mode: process.env.BUN_BE_BUN ?? null,
  piStatus: pi.status,
  piStdout: pi.stdout.trim(),
  piStderr: pi.stderr.trim(),
}) + "\\n");
`,
			);
			const baseEnv = cleanHomeEnv();
			const expectedPiVersion = spawnSync(compiledPi!, ["--version"], {
				env: baseEnv,
				encoding: "utf8",
				timeout: 10_000,
			}).stdout.trim();
			const childEnv = await compiledChildEnv(baseEnv);

			const result = spawnSync("node", [script, "arg with spaces", "--flag"], {
				env: childEnv,
				encoding: "utf8",
				timeout: 10_000,
			});

			expect(result.error).toBeUndefined();
			expect(result.status).toBe(0);
			expect(result.stderr).toBe("");
			const payload = JSON.parse(result.stdout) as {
				argv: string[];
				mode: string | null;
				piStatus: number | null;
				piStdout: string;
				piStderr: string;
			};
			expect(payload.argv).toEqual(["arg with spaces", "--flag"]);
			expect(payload.mode).toBeNull();
			expect(payload.piStatus).toBe(0);
			expect(payload.piStdout).toBe(expectedPiVersion);
			expect(payload.piStdout).toMatch(/^\d+\.\d+\.\d+/);
			expect(payload.piStderr).toBe("");
		});

		it("removes Bun mode for eval calls and still reports Bun for node --version", async () => {
			const childEnv = await compiledChildEnv(cleanHomeEnv());

			const evalResult = spawnSync("node", ["-e", "console.log(process.env.BUN_BE_BUN ?? 'missing')"], {
				env: childEnv,
				encoding: "utf8",
				timeout: 10_000,
			});
			const versionResult = spawnSync("node", ["--version"], { env: childEnv, encoding: "utf8", timeout: 10_000 });

			expect(evalResult.status).toBe(0);
			expect(evalResult.stdout.trim()).toBe("missing");
			expect(versionResult.status).toBe(0);
			expect(versionResult.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
		});

		it("execs into the runtime process and delivers signals to it", async () => {
			const script = join(tempDir, "pid-signal.js");
			writeFileSync(
				script,
				`console.log("ready:" + process.pid);
process.on("SIGTERM", () => process.exit(42));
setInterval(() => {}, 1000);
`,
			);
			const childEnv = await compiledChildEnv(cleanHomeEnv());

			await new Promise<void>((resolve, reject) => {
				const child = spawn("node", [script], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
				let output = "";
				const timeout = setTimeout(() => {
					child.kill("SIGKILL");
					reject(new Error("compiled launcher signal test timed out"));
				}, 10_000);
				child.stdout.on("data", (chunk) => {
					output += chunk.toString();
					if (output.includes("ready:")) child.kill("SIGTERM");
				});
				child.once("error", (error) => {
					clearTimeout(timeout);
					reject(error);
				});
				child.once("exit", (code, signal) => {
					clearTimeout(timeout);
					try {
						expect(code).toBe(42);
						expect(signal).toBeNull();
						expect(output).toContain(`ready:${child.pid}`);
						resolve();
					} catch (error) {
						reject(error);
					}
				});
			});
		});
	});
});
