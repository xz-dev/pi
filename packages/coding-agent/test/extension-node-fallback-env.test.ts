import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
	vi.resetModules();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("extensionNodeChildEnv (Node.js distribution)", () => {
	async function loadModule(options: { isBundledNode: boolean; packageDir?: string; execPath?: string }) {
		vi.resetModules();
		const packageDir = options.packageDir ?? mkdtempSync(join(tmpdir(), "pi-node-pkg-"));
		if (!options.packageDir) tempDirs.push(packageDir);
		const expectedNode = join(packageDir, "../runtime", process.platform === "win32" ? "node.exe" : "bin/node");
		vi.doMock("../src/config.ts", () => ({
			getPackageDir: () => packageDir,
			isBundledNode: options.isBundledNode,
		}));
		const originalExecPath = process.execPath;
		Object.defineProperty(process, "execPath", {
			value: options.execPath ?? expectedNode,
			configurable: true,
		});
		const mod = await import("../src/core/extension-node-fallback-env.ts");
		return {
			...mod,
			packageDir,
			runtimeDir: process.platform === "win32" ? join(packageDir, "../runtime") : join(packageDir, "../runtime/bin"),
			restoreExecPath: () =>
				Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true }),
		};
	}

	function pathValue(env: NodeJS.ProcessEnv): string | undefined {
		const key =
			process.platform === "win32"
				? (Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH")
				: "PATH";
		return env[key];
	}

	it("returns the same environment for a non-bundled host", async () => {
		const loaded = await loadModule({ isBundledNode: false });
		try {
			const input = { PATH: "/usr/bin:/bin", KEEP: "1" };
			expect(loaded.extensionNodeChildEnv(input, true)).toBe(input);
			expect(loaded.extensionNodeToolchainDirectory()).toBeUndefined();
		} finally {
			loaded.restoreExecPath();
		}
	});

	it("returns the same environment when execPath is not the private runtime node", async () => {
		const loaded = await loadModule({ isBundledNode: true, execPath: "/some/other/node" });
		try {
			const input = { PATH: "/usr/bin:/bin" };
			expect(loaded.extensionNodeChildEnv(input, true)).toBe(input);
			expect(loaded.extensionNodeToolchainDirectory()).toBeUndefined();
		} finally {
			loaded.restoreExecPath();
		}
	});

	it("prepends the private runtime directory and sets NODE_OPTIONS without mutating input", async () => {
		const loaded = await loadModule({ isBundledNode: true });
		try {
			const input = { PATH: `/usr/bin${delimiter}/bin`, KEEP: "1" };
			const out = loaded.extensionNodeChildEnv(input, true);
			expect(out).not.toBe(input);
			expect(input.PATH).toBe(`/usr/bin${delimiter}/bin`);
			expect(pathValue(out)?.split(delimiter)).toEqual([loaded.runtimeDir, "/usr/bin", "/bin"]);
			expect(out.NODE_OPTIONS).toBe("--no-global-search-paths");
			expect(out.KEEP).toBe("1");
		} finally {
			loaded.restoreExecPath();
		}
	});

	it("appends the private runtime and removes private NODE_OPTIONS in system mode", async () => {
		vi.stubEnv("PI_EXTENSION_NODE_TOOLCHAIN", "system");
		const loaded = await loadModule({ isBundledNode: true });
		try {
			const input = { PATH: `/usr/bin${delimiter}/bin`, NODE_OPTIONS: "--no-global-search-paths" };
			const out = loaded.extensionNodeChildEnv(input, true);
			expect(pathValue(out)?.split(delimiter)).toEqual(["/usr/bin", "/bin", loaded.runtimeDir]);
			expect(out.NODE_OPTIONS).toBeUndefined();
		} finally {
			loaded.restoreExecPath();
		}
	});

	it("strips the private runtime and private NODE_OPTIONS when off or disallowed", async () => {
		const loaded = await loadModule({ isBundledNode: true });
		try {
			const input = {
				PATH: `${loaded.runtimeDir}${delimiter}/usr/bin${delimiter}/bin`,
				NODE_OPTIONS: "--no-global-search-paths",
			};
			const disallowed = loaded.extensionNodeChildEnv(input, false);
			expect(pathValue(disallowed)?.split(delimiter)).toEqual(["/usr/bin", "/bin"]);
			expect(disallowed.NODE_OPTIONS).toBeUndefined();

			vi.stubEnv("PI_EXTENSION_NODE_TOOLCHAIN", "off");
			const off = loaded.extensionNodeChildEnv(input, true);
			expect(pathValue(off)?.split(delimiter)).toEqual(["/usr/bin", "/bin"]);
			expect(off.NODE_OPTIONS).toBeUndefined();
		} finally {
			loaded.restoreExecPath();
		}
	});

	it("retains /usr/bin:/bin when PATH is absent", async () => {
		const loaded = await loadModule({ isBundledNode: true });
		try {
			const out = loaded.extensionNodeChildEnv({}, true);
			expect(pathValue(out)?.split(delimiter)).toEqual([loaded.runtimeDir, "/usr/bin", "/bin"]);
			expect(out.NODE_OPTIONS).toBe("--no-global-search-paths");
		} finally {
			loaded.restoreExecPath();
		}
	});

	it("restores process.env.PATH after nested enterExtensionNodeToolchainPath calls", async () => {
		const loaded = await loadModule({ isBundledNode: true });
		const original = process.env.PATH;
		try {
			process.env.PATH = `/usr/bin${delimiter}/bin`;
			const exit1 = loaded.enterExtensionNodeToolchainPath(true);
			const exit2 = loaded.enterExtensionNodeToolchainPath(true);
			expect(process.env.PATH?.split(delimiter)[0]).toBe(loaded.runtimeDir);
			exit2();
			expect(process.env.PATH?.split(delimiter)[0]).toBe(loaded.runtimeDir);
			exit1();
			expect(process.env.PATH).toBe(`/usr/bin${delimiter}/bin`);
		} finally {
			if (original === undefined) delete process.env.PATH;
			else process.env.PATH = original;
			loaded.restoreExecPath();
		}
	});

	it("prefers getPrivateNodeRuntimeDir() over ../runtime when launcher sets it", async () => {
		vi.resetModules();
		const packageDir = mkdtempSync(join(tmpdir(), "pi-node-pkg-"));
		const customRuntime = mkdtempSync(join(tmpdir(), "pi-node-rt-"));
		tempDirs.push(packageDir, customRuntime);
		const expectedNode = join(customRuntime, process.platform === "win32" ? "node.exe" : "bin/node");
		vi.doMock("../src/config.ts", () => ({
			getPackageDir: () => packageDir,
			isBundledNode: true,
		}));
		vi.doMock("../src/core/private-node-env.ts", () => ({
			getPrivateNodeRuntimeDir: () => customRuntime,
			privateNodeOptions: "--no-global-search-paths",
		}));
		const originalExecPath = process.execPath;
		Object.defineProperty(process, "execPath", { value: expectedNode, configurable: true });
		try {
			const mod = await import("../src/core/extension-node-fallback-env.ts");
			const expectedDir = process.platform === "win32" ? customRuntime : join(customRuntime, "bin");
			expect(mod.extensionNodeToolchainDirectory()).toBe(expectedDir);
		} finally {
			Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
		}
	});
});
