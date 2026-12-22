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

	async function loadModule(isBunBinary: boolean, isBundledNode = false) {
		vi.resetModules();
		vi.doMock("../src/config.ts", () => ({
			getBinDir: () => binDir,
			getPackageDir: () => packageDir,
			getAgentDir: () => join(tempDir, "agent"),
			isBunBinary,
			isBundledNode,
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

	function firstPathComponent(env: NodeJS.ProcessEnv): string {
		const component = pathValue(env)?.split(delimiter)[0];
		if (!component) throw new Error("PATH has no toolchain component");
		return component;
	}

	it("returns the same environment for a noncompiled host", async () => {
		const { extensionNodeChildEnv } = await loadModule(false);
		const env = { PATH: `/one${delimiter}/two` };

		expect(extensionNodeChildEnv(env, true)).toBe(env);
		expect(extensionNodeChildEnv(env, false)).toBe(env);
		expect(existsSync(join(binDir, "extension-node-fallback"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")("uses only the private distribution's Node for eligible children", async () => {
		const privateBin = join(tempDir, "runtime/bin");
		const { extensionNodeChildEnv, setExtensionNodeToolchainMode } = await loadModule(false, true);
		const base = { PATH: "/usr/bin" };
		setExecutablePath("/usr/bin/node");
		expect(extensionNodeChildEnv(base, true)).toBe(base);
		setExecutablePath(join(privateBin, "node"));
		const scoped = extensionNodeChildEnv(base, true);
		expect(scoped).toEqual({ PATH: `${privateBin}${delimiter}/usr/bin`, NODE_OPTIONS: "--no-global-search-paths" });
		expect(extensionNodeChildEnv({}, true)).toEqual({
			PATH: `${privateBin}${delimiter}/usr/bin:/bin`,
			NODE_OPTIONS: "--no-global-search-paths",
		});
		expect(extensionNodeChildEnv(scoped, false)).toEqual(base);
		setExtensionNodeToolchainMode("system");
		expect(extensionNodeChildEnv(scoped, true)).toEqual({ PATH: `/usr/bin${delimiter}${privateBin}` });
		setExtensionNodeToolchainMode("off");
		expect(extensionNodeChildEnv(scoped, true)).toEqual(base);
	});

	it("prepends one private toolchain without mutating the input environment", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const originalPath = `/real-node${delimiter}/missing`;
		const env = { PATH: originalPath, OTHER: "kept" };

		const childEnv = extensionNodeChildEnv(env, true);

		expect(childEnv).not.toBe(env);
		expect(env.PATH).toBe(originalPath);
		expect(childEnv.OTHER).toBe("kept");
		expect(childEnv.BUN_BE_BUN).toBeUndefined();
		const components = pathValue(childEnv)?.split(delimiter) ?? [];
		expect(components.slice(1, 3)).toEqual(["/real-node", "/missing"]);
		const launcherDir = components[0];
		expect(launcherDir).toBeDefined();
		expect(launcherDir).not.toBe(binDir);
		expect(launcherDir).toContain(join(binDir, "extension-node-fallback"));
		expect(statSync(join(binDir, "extension-node-fallback")).mode & 0o777).toBe(0o700);
		expect(statSync(launcherDir!).mode & 0o777).toBe(0o700);
		const launcherPath = join(launcherDir!, "node");
		expect(statSync(launcherPath).mode & 0o777).toBe(0o700);
		const launcher = readFileSync(launcherPath, "utf8");
		expect(launcher).toContain("BUN_BE_BUN=1 exec");
		expect(launcher).toContain("PI_EXTENSION_NODE_SHIM=1");
		expect(launcher).toContain("--preload");
		expect(launcher).toContain("process.version");
		const preload = launcher.match(/base64,([A-Za-z0-9+/=]+)/)?.[1];
		expect(Buffer.from(preload ?? "", "base64").toString("utf8")).toContain("delete process.versions.bun");
		expect(launcher).toContain('"$@"');
		for (const name of ["npm", "npx", "corepack"]) {
			const tool = readFileSync(join(launcherDir!, name), "utf8");
			expect(tool).toContain("x --bun");
			expect(statSync(join(launcherDir!, name)).mode & 0o777).toBe(0o700);
		}
		expect(readFileSync(join(launcherDir!, "npm"), "utf8")).toContain("npm@12.2.3");
		expect(readFileSync(join(launcherDir!, "npx"), "utf8")).toContain("-p npm@12.2.3 npx");
		expect(readFileSync(join(launcherDir!, "corepack"), "utf8")).toContain("corepack@0.37.0");

		const secondEnv = extensionNodeChildEnv(childEnv, true);
		expect(
			pathValue(secondEnv)
				?.split(delimiter)
				.filter((component) => component === launcherDir),
		).toHaveLength(1);
		expect(pathValue(secondEnv)?.split(delimiter)[0]).toBe(launcherDir);
	});

	it("moves an inherited toolchain directory back to the front", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const first = extensionNodeChildEnv({ PATH: "user-bin" }, true);
		const launcherDir = pathValue(first)?.split(delimiter)[0];
		if (!launcherDir) throw new Error("PATH has no toolchain component");
		const inherited = { PATH: [`late`, launcherDir, `early`].join(delimiter) };

		const childEnv = extensionNodeChildEnv(inherited, true);

		expect(pathValue(childEnv)).toBe([launcherDir, "late", "early"].join(delimiter));
	});

	it("appends the toolchain when the process opts into a system Node", async () => {
		const { extensionNodeChildEnv, setExtensionNodeToolchainMode } = await loadModule(true);
		setExtensionNodeToolchainMode("system");
		const childEnv = extensionNodeChildEnv({ PATH: "/real-node" }, true);
		const components = pathValue(childEnv)?.split(delimiter) ?? [];
		expect(components[0]).toBe("/real-node");
		expect(components.at(-1)).toContain(join(binDir, "extension-node-fallback"));
		setExtensionNodeToolchainMode("auto");
	});

	it("omits the toolchain when PI_EXTENSION_NODE_TOOLCHAIN=off", async () => {
		const { extensionNodeChildEnv } = await loadModule(true);
		const previous = process.env.PI_EXTENSION_NODE_TOOLCHAIN;
		process.env.PI_EXTENSION_NODE_TOOLCHAIN = "off";
		try {
			const childEnv = extensionNodeChildEnv({ PATH: "/real-node" }, true);
			expect(pathValue(childEnv)).toBe("/real-node");
		} finally {
			if (previous === undefined) delete process.env.PI_EXTENSION_NODE_TOOLCHAIN;
			else process.env.PI_EXTENSION_NODE_TOOLCHAIN = previous;
		}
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
		const launcherDir = firstPathComponent(allowedEnv);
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

	it.skipIf(process.platform === "win32")(
		"prefers the toolchain over a real node unless the process opts out",
		async () => {
			const { extensionNodeChildEnv, setExtensionNodeToolchainMode } = await loadModule(true);
			const realNodeDir = join(tempDir, "real-node");
			mkdirSync(realNodeDir);
			const realNode = join(realNodeDir, "node");
			writeFileSync(realNode, "#!/bin/sh\nprintf 'real node\\n'\n");
			chmodSync(realNode, 0o700);

			const forkEnv = extensionNodeChildEnv({ PATH: realNodeDir }, true);
			const toolchain = firstPathComponent(forkEnv);
			expect(toolchain).toContain(join(binDir, "extension-node-fallback"));
			const which = spawnSync("/bin/sh", ["-c", "command -v node"], { env: forkEnv, encoding: "utf8" });
			expect(which.stdout.trim()).toBe(join(toolchain, "node"));

			setExtensionNodeToolchainMode("system");
			const systemEnv = extensionNodeChildEnv({ PATH: realNodeDir }, true);
			const result = spawnSync("node", ["--version"], { env: systemEnv, encoding: "utf8" });
			expect(result.error).toBeUndefined();
			expect(result.status).toBe(0);
			expect(result.stdout).toBe("real node\n");
			setExtensionNodeToolchainMode("auto");
		},
	);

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

		it("removes Bun identity and reports a Node 24+ version", async () => {
			const childEnv = await compiledChildEnv(cleanHomeEnv());

			const evalResult = spawnSync(
				"node",
				[
					"-e",
					"console.log([process.env.BUN_BE_BUN ?? 'missing', process.env.PI_EXTENSION_NODE_SHIM ?? 'missing', process.versions.bun ?? 'missing', process.versions.node].join(' '))",
				],
				{ env: childEnv, encoding: "utf8", timeout: 10_000 },
			);
			const versionResult = spawnSync("node", ["--version"], { env: childEnv, encoding: "utf8", timeout: 10_000 });

			expect(evalResult.status).toBe(0);
			const [bunMode, shim, bunVersion, nodeVersion] = evalResult.stdout.trim().split(" ");
			expect(bunMode).toBe("missing");
			expect(shim).toBe("1");
			expect(bunVersion).toBe("missing");
			expect(Number.parseInt(nodeVersion ?? "0", 10)).toBeGreaterThanOrEqual(24);
			expect(versionResult.status).toBe(0);
			expect(versionResult.stdout.trim()).toBe(`v${nodeVersion}`);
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
