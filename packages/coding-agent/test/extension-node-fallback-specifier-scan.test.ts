import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedNativeModuleSource } from "../src/core/extensions/extension-compat-cache.ts";
import {
	EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE,
	EXTENSION_NODE_FALLBACK_MODULE_MODULE,
	rewriteNativeModuleSpecifiers,
} from "../src/core/extensions/node-fallback-specifier-scan.ts";
import { nativeExtensionModuleSource } from "../src/core/extensions/node-fallback-transform.ts";

const CHILD = EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE;
const MOD = EXTENSION_NODE_FALLBACK_MODULE_MODULE;

describe("native module specifier rewrite", () => {
	it("rewrites ESM and CJS child_process and module imports", () => {
		expect(rewriteNativeModuleSpecifiers('import { spawn } from "node:child_process";')).toBe(
			`import { spawn } from "${CHILD}";`,
		);
		expect(rewriteNativeModuleSpecifiers("const { spawn } = require('child_process');")).toBe(
			`const { spawn } = require("${CHILD}");`,
		);
		expect(rewriteNativeModuleSpecifiers('export * from "module";')).toBe(`export * from "${MOD}";`);
		expect(rewriteNativeModuleSpecifiers('import "node:module";')).toBe(`import "${MOD}";`);
	});

	it("rewrites dynamic import(), require, and createRequire module bindings", () => {
		expect(rewriteNativeModuleSpecifiers('await import("child_process")')).toBe(`await import("${CHILD}")`);
		expect(rewriteNativeModuleSpecifiers('import("node:module", { with: { type: "json" } })')).toBe(
			`import("${MOD}", { with: { type: "json" } })`,
		);
		expect(rewriteNativeModuleSpecifiers('import { createRequire } from "module";')).toBe(
			`import { createRequire } from "${MOD}";`,
		);
		expect(rewriteNativeModuleSpecifiers('const req = createRequire(import.meta.url); req("child_process")')).toBe(
			'const req = createRequire(import.meta.url); req("child_process")',
		);
		expect(rewriteNativeModuleSpecifiers('const { createRequire } = require("module");')).toBe(
			`const { createRequire } = require("${MOD}");`,
		);
	});

	it("preserves strings, templates, comments, regex, and escaped specifiers", () => {
		expect(rewriteNativeModuleSpecifiers('const s = "require(\\"child_process\\")"')).toBe(
			'const s = "require(\\"child_process\\")"',
		);
		expect(rewriteNativeModuleSpecifiers('const s = `require("child_process")`')).toBe(
			'const s = `require("child_process")`',
		);
		expect(rewriteNativeModuleSpecifiers(`const s = \`x\${require("child_process")}y\``)).toBe(
			`const s = \`x\${require("${CHILD}")}y\``,
		);
		expect(rewriteNativeModuleSpecifiers('// require("child_process")\nconst x = 1;')).toBe(
			'// require("child_process")\nconst x = 1;',
		);
		expect(rewriteNativeModuleSpecifiers('/* require("child_process") */ const x = 1;')).toBe(
			'/* require("child_process") */ const x = 1;',
		);
		expect(rewriteNativeModuleSpecifiers('function f(){ return /x/; require("child_process") }')).toBe(
			`function f(){ return /x/; require("${CHILD}") }`,
		);
		expect(rewriteNativeModuleSpecifiers('if (1) /require("child_process")/.test("x")')).toBe(
			'if (1) /require("child_process")/.test("x")',
		);
		expect(rewriteNativeModuleSpecifiers('require("child_\\u0070rocess")')).toBe(`require("${CHILD}")`);
		expect(rewriteNativeModuleSpecifiers('require("child_\\x70rocess")')).toBe(`require("${CHILD}")`);
		expect(rewriteNativeModuleSpecifiers('const x = "module\\\\path";')).toBe('const x = "module\\\\path";');
	});

	it("does not rewrite shadowed require or jitiImport bindings", () => {
		expect(rewriteNativeModuleSpecifiers('function f(require) { return require("child_process"); }')).toBe(
			'function f(require) { return require("child_process"); }',
		);
		expect(rewriteNativeModuleSpecifiers('const require = () => {}; require("child_process");')).toBe(
			'const require = () => {}; require("child_process");',
		);
		expect(rewriteNativeModuleSpecifiers('try {} catch (require) { require("child_process"); }')).toBe(
			'try {} catch (require) { require("child_process"); }',
		);
		expect(rewriteNativeModuleSpecifiers('try{}catch({require}){require("child_process")}')).toBe(
			'try{}catch({require}){require("child_process")}',
		);
		expect(rewriteNativeModuleSpecifiers('({require}) => require("child_process")')).toBe(
			'({require}) => require("child_process")',
		);
		expect(rewriteNativeModuleSpecifiers('function jitiImport(){} jitiImport("child_process")')).toBe(
			'function jitiImport(){} jitiImport("child_process")',
		);
		expect(rewriteNativeModuleSpecifiers('class C { constructor(require){ require("child_process") } }')).toBe(
			'class C { constructor(require){ require("child_process") } }',
		);
		expect(
			rewriteNativeModuleSpecifiers('{ const require = 1; require("child_process"); } require("child_process");'),
		).toBe(`{ const require = 1; require("child_process"); } require("${CHILD}");`);
	});

	it("keeps member calls, optional calls, and original source outside rewritten literals", () => {
		expect(rewriteNativeModuleSpecifiers('foo.require("child_process")')).toBe('foo.require("child_process")');
		expect(rewriteNativeModuleSpecifiers('require.resolve("child_process")')).toBe(
			'require.resolve("child_process")',
		);
		expect(rewriteNativeModuleSpecifiers('require?.("child_process")')).toBe('require?.("child_process")');
		expect(rewriteNativeModuleSpecifiers('(require)("child_process")')).toBe(`(require)("${CHILD}")`);
		const source = 'const x = 1;\nrequire("child_process");\nconst y = 2;\n';
		expect(nativeExtensionModuleSource(source)).toBe(`const x = 1;\nrequire("${CHILD}");\nconst y = 2;\n`);
	});
});

describe("native module compat cache", () => {
	let agentDir: string;

	afterEach(() => {
		vi.unstubAllEnvs();
		if (agentDir) rmSync(agentDir, { recursive: true, force: true });
	});

	function isolateAgentDir(): void {
		agentDir = mkdtempSync(join(tmpdir(), "pi-compat-cache-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	}

	it("invalidates on kind, path, content, and rule version directory", () => {
		isolateAgentDir();
		const filename = join(agentDir, "mod.cjs");
		const source = 'require("child_process")';
		let rewrites = 0;
		const rewrite = () => {
			rewrites++;
			return nativeExtensionModuleSource(source);
		};
		expect(cachedNativeModuleSource("cjs", filename, source, rewrite)).toBe(`require("${CHILD}")`);
		expect(rewrites).toBe(1);
		expect(cachedNativeModuleSource("cjs", filename, source, rewrite)).toBe(`require("${CHILD}")`);
		expect(rewrites).toBe(1);
		expect(cachedNativeModuleSource("esm", filename, source, rewrite)).toBe(`require("${CHILD}")`);
		expect(rewrites).toBe(2);
		expect(cachedNativeModuleSource("cjs", join(agentDir, "other.cjs"), source, rewrite)).toBe(`require("${CHILD}")`);
		expect(rewrites).toBe(3);
		const changed = 'require("node:child_process")';
		expect(cachedNativeModuleSource("cjs", filename, changed, () => nativeExtensionModuleSource(changed))).toBe(
			`require("${CHILD}")`,
		);
		const recordPath = join(agentDir, "extension-startup", "compat", "v3");
		const names = readdirSync(recordPath);
		expect(names.length).toBeGreaterThan(0);
		expect(readFileSync(join(recordPath, names[0] ?? ""), "utf8")).toContain("text");
	});

	it("stores identity records for modules that need no rewrite", () => {
		isolateAgentDir();
		const filename = join(agentDir, "plain.cjs");
		const source = 'module.exports = "\\\\ module child_process";\n';
		expect(cachedNativeModuleSource("cjs", filename, source, () => nativeExtensionModuleSource(source))).toBe(source);
		const again = cachedNativeModuleSource("cjs", filename, source, () => {
			throw new Error("cache miss");
		});
		expect(again).toBe(source);
	});
});

describe("large native module cold rewrite", () => {
	it("rewrites an 8 MiB CommonJS module without a multi-second Babel parse", () => {
		const chunk = 'const s = "module child_process \\\\";\n';
		const source = `${chunk.repeat(Math.ceil((8 * 1024 * 1024) / chunk.length))}module.exports = s;\n`;
		expect(source.length).toBeGreaterThan(8 * 1024 * 1024);
		const started = performance.now();
		const rewritten = nativeExtensionModuleSource(source);
		const elapsed = performance.now() - started;
		expect(rewritten).toBe(source);
		expect(elapsed).toBeLessThan(2000);
	});
});
