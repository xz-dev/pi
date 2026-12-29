import { afterEach, describe, expect, it, vi } from "vitest";

interface RegisteredHooks {
	resolve?: (
		specifier: string,
		context: { parentURL?: string; conditions: string[] },
		nextResolve: (specifier: string, context: { parentURL?: string; conditions: string[] }) => { url: string },
	) => { url: string; shortCircuit?: boolean };
	load?: (
		url: string,
		context: Record<string, unknown>,
		nextLoad: (url: string, context: Record<string, unknown>) => { format: string | undefined; source: string },
	) => { format: string | undefined; source: string };
}

describe("node-fallback-node-hooks host package boundary", () => {
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

	afterEach(() => {
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		vi.doUnmock("node:module");
		vi.doUnmock("node:url");
		vi.doUnmock("../src/config.ts");
		vi.doUnmock("../src/utils/paths.ts");
		vi.doUnmock("../src/core/extensions/node-fallback-owner.ts");
		vi.resetModules();
	});

	async function setupHooks(options: {
		platform: NodeJS.Platform;
		packageDir: string;
		urlToPath: (url: string) => string | undefined;
		ownerAllowed: boolean;
	}): Promise<RegisteredHooks> {
		let captured: RegisteredHooks = {};
		const actualConfig = await vi.importActual<typeof import("../src/config.ts")>("../src/config.ts");
		const actualPaths = await vi.importActual<typeof import("../src/utils/paths.ts")>("../src/utils/paths.ts");

		vi.resetModules();
		vi.doMock("node:module", async () => {
			const actual = await vi.importActual<typeof import("node:module")>("node:module");
			return {
				...actual,
				registerHooks: (hooks: RegisteredHooks) => {
					captured = hooks;
					return { deregister: () => {} };
				},
			};
		});
		vi.doMock("node:url", async () => {
			const actual = await vi.importActual<typeof import("node:url")>("node:url");
			return {
				...actual,
				fileURLToPath: (url: string | URL) => {
					const key = typeof url === "string" ? url : url.toString();
					return options.urlToPath(key) ?? actual.fileURLToPath(url);
				},
			};
		});
		vi.doMock("../src/config.ts", () => ({
			...actualConfig,
			getPackageDir: () => options.packageDir,
		}));
		vi.doMock("../src/utils/paths.ts", () => ({
			...actualPaths,
			canonicalizePath: (value: string) => value,
		}));
		vi.doMock("../src/core/extensions/node-fallback-owner.ts", () => ({
			currentExtensionNodeFallbackOwner: () => ({ allowed: options.ownerAllowed }),
		}));

		const { installExtensionNodeFallbackNodeHooks } = await import(
			"../src/core/extensions/node-fallback-node-hooks.ts"
		);
		await installExtensionNodeFallbackNodeHooks();
		Object.defineProperty(process, "platform", { value: options.platform, configurable: true });
		return captured;
	}

	it("keeps Windows host lazy chunks unattributed while rewriting external extension dependencies", async () => {
		const hostRoot = "D:\\a\\_temp\\node-distribution\\app\\abc123";
		const hostChunkUrl = "file:///D:/a/_temp/node-distribution/app/abc123/dist/bundle/runtime-abc.js";
		const hostChunkLowerUrl = "file:///d:/a/_temp/NODE-DISTRIBUTION/app/abc123/dist/bundle/runtime-lower.js";
		const siblingPrefixUrl = "file:///D:/a/_temp/node-distribution/app/abc123-ext/index.js";
		const pluginDepUrl = "file:///D:/a/_temp/plugins/acceptance/node_modules/dep/index.cjs";
		const urlMap = new Map<string, string>([
			[hostChunkUrl, "D:\\a\\_temp\\node-distribution\\app\\abc123\\dist\\bundle\\runtime-abc.js"],
			[hostChunkLowerUrl, "d:\\a\\_temp\\NODE-DISTRIBUTION\\app\\abc123\\dist\\bundle\\runtime-lower.js"],
			[siblingPrefixUrl, "D:\\a\\_temp\\node-distribution\\app\\abc123-ext\\index.js"],
			[pluginDepUrl, "D:\\a\\_temp\\plugins\\acceptance\\node_modules\\dep\\index.cjs"],
		]);

		const hooks = await setupHooks({
			platform: "win32",
			packageDir: hostRoot,
			urlToPath: (url) => urlMap.get(url),
			ownerAllowed: false,
		});

		const resolveCtx = {
			parentURL: "file:///D:/a/_temp/node-distribution/app/abc123/dist/bundle/cli.js",
			conditions: ["import"],
		};
		for (const url of [hostChunkUrl, hostChunkLowerUrl, siblingPrefixUrl, pluginDepUrl]) {
			hooks.resolve!(url, resolveCtx, (specifier) => ({ url: specifier }));
		}

		const source = 'import { spawn } from "node:child_process"; export { spawn };';
		const loadUrl = (url: string) => hooks.load!(url, {}, () => ({ format: "module", source })).source;

		expect(loadUrl(hostChunkUrl)).toBe(source);
		expect(loadUrl(hostChunkLowerUrl)).toBe(source);
		expect(loadUrl(siblingPrefixUrl)).toContain("pi-internal-extension-node-fallback-child-process");
		expect(loadUrl(pluginDepUrl)).toContain("pi-internal-extension-node-fallback-child-process");
	});

	it("keeps POSIX host lazy chunks unattributed while rewriting external extension dependencies", async () => {
		const hostRoot = "/tmp/node-distribution/app/abc123";
		const hostChunkUrl = "file:///tmp/node-distribution/app/abc123/dist/bundle/runtime-abc.js";
		const siblingPrefixUrl = "file:///tmp/node-distribution/app/abc123-ext/index.js";
		const pluginDepUrl = "file:///tmp/plugins/acceptance/node_modules/dep/index.mjs";
		const urlMap = new Map<string, string>([
			[hostChunkUrl, "/tmp/node-distribution/app/abc123/dist/bundle/runtime-abc.js"],
			[siblingPrefixUrl, "/tmp/node-distribution/app/abc123-ext/index.js"],
			[pluginDepUrl, "/tmp/plugins/acceptance/node_modules/dep/index.mjs"],
		]);

		const hooks = await setupHooks({
			platform: "linux",
			packageDir: hostRoot,
			urlToPath: (url) => urlMap.get(url),
			ownerAllowed: false,
		});

		const resolveCtx = {
			parentURL: "file:///tmp/node-distribution/app/abc123/dist/bundle/cli.js",
			conditions: ["import"],
		};
		for (const url of [hostChunkUrl, siblingPrefixUrl, pluginDepUrl]) {
			hooks.resolve!(url, resolveCtx, (specifier) => ({ url: specifier }));
		}

		const source = 'import { spawn } from "node:child_process"; export { spawn };';
		const loadUrl = (url: string) => hooks.load!(url, {}, () => ({ format: "module", source })).source;

		expect(loadUrl(hostChunkUrl)).toBe(source);
		expect(loadUrl(siblingPrefixUrl)).toContain("pi-internal-extension-node-fallback-child-process");
		expect(loadUrl(pluginDepUrl)).toContain("pi-internal-extension-node-fallback-child-process");
		const cjs = "file:///tmp/plugins/acceptance/node_modules/dep/index.js";
		hooks.resolve!(cjs, { ...resolveCtx, conditions: ["require"] }, (specifier) => ({ url: specifier }));
		const loaded = hooks.load!(cjs, {}, () => ({ format: undefined, source: 'require("child_process")' }));
		expect(loaded.source).toContain("pi-internal-extension-node-fallback-child-process");
		expect(loaded.format).toBeUndefined();
	});
});
