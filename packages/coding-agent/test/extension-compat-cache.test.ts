import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cachedNativeModuleSource } from "../src/core/extensions/extension-compat-cache.ts";
import { createJiti } from "../src/core/extensions/jiti-static-loader.ts";
import {
	EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE as CHILD,
	extensionNodeFallbackLoaderOptions,
	EXTENSION_NODE_FALLBACK_MODULE_MODULE as MOD,
	nativeExtensionModuleSource,
} from "../src/core/extensions/node-fallback-transform.ts";

describe("native extension compatibility cache", () => {
	const jiti = createJiti(import.meta.url, {
		moduleCache: false,
		fsCache: false,
		transformOptions: extensionNodeFallbackLoaderOptions().transformOptions,
	});
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-native-compat-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("does not build an AST for data containing module names, paths and unrelated imports", () => {
		const source = `const fs = require("fs");\n${'emit("module", "child_process", "a\\\\b");\n'.repeat(220_000)}`;
		const parse = vi.fn(() => source);
		expect(cachedNativeModuleSource("cjs", join(dir, "large.js"), source, parse)).toBe(source);
		expect(parse).not.toHaveBeenCalled();
	});

	it("still rewrites a real import in a large file and invalidates the cached result", () => {
		const path = join(dir, "large.cjs");
		const prefix = `/*${"x".repeat(8 * 1024 * 1024)}*/\n`;
		const source = `${prefix}require("module");`;
		const rewrite = () => nativeExtensionModuleSource(jiti, path, source);
		expect(cachedNativeModuleSource("cjs", path, source, rewrite)).toBe(`${prefix}require("${MOD}");`);
		const changed = 'require("child_process");';
		const parse = vi.fn(() => nativeExtensionModuleSource(jiti, path, changed));
		for (const kind of ["cjs", "esm"] as const) {
			expect(cachedNativeModuleSource(kind, path, changed, parse)).toBe(`require("${CHILD}");`);
		}
		expect(parse).toHaveBeenCalledTimes(2);
	});

	it("keeps the parser's scope and literal rules for ambiguous source", () => {
		const path = join(dir, "plugin.mjs");
		const untouched = [
			'const local = require => require("module");',
			'function f() { return require("module"); function require() {} }',
			'obj.import("module"); require("module" + suffix); import("module" + suffix);',
			'const text = `require("module")`; // require("module")',
		].join("\n");
		const source = `${untouched}\nrequire(("module")); import.meta.url && import("child_process");`;
		const rewrite = () => nativeExtensionModuleSource(jiti, path, source);
		expect(cachedNativeModuleSource("esm", path, source, rewrite)).toBe(
			`${untouched}\nrequire(("${MOD}")); import.meta.url && import("${CHILD}");`,
		);
	});

	it.each([
		['import "module";', `import "${MOD}";`],
		['export * from "node:module";', `export * from "${MOD}";`],
		['import { createRequire } from "module";', `import { createRequire } from "${MOD}";`],
		['import("child_\\u0070rocess")', `import("${CHILD}")`],
		['(require) /* scope */ ("node:child_process")', `(require) /* scope */ ("${CHILD}")`],
		['requ\\u0069re("module")', `requ\\u0069re("${MOD}")`],
		['jitiImport(// name\n"\\x6dodule")', `jitiImport(// name\n"${MOD}")`],
		[`\`x\${require("child_process")}y\``, `\`x\${require("${CHILD}")}y\``],
	])("rewrites %s on a cold load and reuses the result", (source, expected) => {
		const path = join(dir, "plugin.js");
		const rewrite = vi.fn(() => nativeExtensionModuleSource(jiti, path, source));
		expect(cachedNativeModuleSource("esm", path, source, rewrite)).toBe(expected);
		expect(cachedNativeModuleSource("esm", path, source, rewrite)).toBe(expected);
		expect(rewrite).toHaveBeenCalledOnce();
	});
});
