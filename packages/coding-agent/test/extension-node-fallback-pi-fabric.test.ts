import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const bunProbe = process.platform === "win32" ? null : spawnSync("bun", ["--version"], { encoding: "utf8" });
const bunAvailable = bunProbe?.status === 0;
const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const nodeProbe = `process.stdout.write(process.env.PI_EXTENSION_NODE_SHIM === "1" ? "NODE_OK" : "NODE_NO")`;

function writePackage(
	root: string,
	name: string,
	files: Record<string, string>,
	manifest: Record<string, unknown>,
): void {
	const directory = join(root, "node_modules", name);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "package.json"), JSON.stringify({ name, ...manifest }));
	for (const [filename, source] of Object.entries(files)) writeFileSync(join(directory, filename), source);
}

describe("pi-fabric extension runtime compatibility", () => {
	it.skipIf(!bunAvailable)(
		"require()s CommonJS dependencies and applies the toolchain to .js and .ts entries",
		{ timeout: 60_000 },
		() => {
			const tempDir = mkdtempSync(join(tmpdir(), "pi-fabric-fallback-"));
			temporaryDirectories.push(tempDir);
			const fixtureDir = join(tempDir, "fixture");
			mkdirSync(fixtureDir);
			writeFileSync(join(fixtureDir, "package.json"), JSON.stringify({ name: "repro", type: "module" }));
			writePackage(
				fixtureDir,
				"cjsdep",
				{
					"index.js": "module.exports = { hello() { return 'ok'; } };\n",
				},
				{ main: "index.js" },
			);
			const depBody = `const { spawnSync } = require("node:child_process");
exports.run = function () {
	const child = spawnSync("node", ["-e", ${JSON.stringify(nodeProbe)}], { encoding: "utf8" });
	return child.stdout || (child.error && child.error.code) || "ERR";
};
`;
			writePackage(fixtureDir, "lazy-cjs", { "index.cjs": depBody }, { main: "index.cjs" });
			const esmBody = `import { spawnSync } from "node:child_process";
export function run() {
	const child = spawnSync("node", ["-e", ${JSON.stringify(nodeProbe)}], { encoding: "utf8" });
	return child.stdout || child.error?.code || "ERR";
}
`;
			writePackage(fixtureDir, "lazy-esm", { "index.js": esmBody }, { type: "module", main: "index.js" });
			writePackage(fixtureDir, "lazy-dyn", { "index.js": esmBody }, { type: "module", main: "index.js" });
			const entry = `import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import lazyCjs from "lazy-cjs";
import lazyEsm from "lazy-esm";
const require2 = createRequire(import.meta.url);
function direct(asyncSpawn) {
	const args = ["-e", ${JSON.stringify(nodeProbe)}];
	if (!asyncSpawn) {
		const child = spawnSync("node", args, { encoding: "utf8" });
		return child.stdout || child.error?.code || "ERR";
	}
	return new Promise((resolve) => {
		const child = spawn("node", args);
		let out = "";
		child.stdout.on("data", (chunk) => { out += chunk; });
		child.once("error", (error) => resolve(error.code ?? "ERR"));
		child.once("close", () => resolve(out));
	});
}
async function probe() {
	return {
		sync: direct(false),
		spawn: await direct(true),
		cjs: lazyCjs.run(),
		esm: lazyEsm.run(),
		dyn: (await import("lazy-dyn")).run(),
	};
}
function readCjs(specifier) {
	try { return require2(specifier).hello(); } catch (error) { return "ERROR " + error.message; }
}
const requireResults = {
	bare: readCjs("cjsdep"),
	resolved: readCjs(fileURLToPath(import.meta.resolve("cjsdep"))),
};
const loadProbe = await probe();
export default { requireResults, loadProbe, execute: () => probe() };
`;
			writeFileSync(join(fixtureDir, "index.js"), entry);
			writeFileSync(join(fixtureDir, "index.ts"), entry);

			const extensions = join(repositoryRoot, "packages/coding-agent/src/core/extensions");
			const driverPath = join(tempDir, "driver.ts");
			const binaryPath = join(tempDir, "driver-bin");
			const outputPath = join(tempDir, "results.json");
			writeFileSync(
				driverPath,
				`import { writeFileSync } from "node:fs";
import { createJiti } from ${JSON.stringify(join(repositoryRoot, "node_modules/jiti/lib/jiti-static.mjs"))};
import { attributeExtensionNodeFallbackEntry, installExtensionNodeFallbackBunPlugin } from ${JSON.stringify(join(extensions, "node-fallback-bun-plugin.ts"))};
import { runWithExtensionNodeFallbackOwner } from ${JSON.stringify(join(extensions, "node-fallback-owner.ts"))};
import { extensionNodeFallbackLoaderOptions } from ${JSON.stringify(join(extensions, "node-fallback-transform.ts"))};
await installExtensionNodeFallbackBunPlugin({
	createJiti: () => Promise.resolve(createJiti),
	virtualModules: () => Promise.resolve({}),
});
const fallbackLoader = extensionNodeFallbackLoaderOptions();
const jiti = createJiti(import.meta.url, {
	moduleCache: false,
	fsCache: false,
	tryNative: false,
	transformOptions: fallbackLoader.transformOptions,
	virtualModules: fallbackLoader.virtualModule,
});
const results = {};
for (const extension of ["js", "ts"]) {
	const entry = process.env.FIXTURE_DIR + "/index." + extension;
	attributeExtensionNodeFallbackEntry(entry);
	results[extension] = await runWithExtensionNodeFallbackOwner({ allowed: true }, async () => {
		const exposed = await jiti.import(entry, { default: true });
		return { requireResults: exposed.requireResults, load: exposed.loadProbe, execute: await exposed.execute() };
	});
}
writeFileSync(process.env.DRIVER_OUTPUT, JSON.stringify(results));
`,
			);
			const build = spawnSync("bun", ["build", "--compile", driverPath, "--outfile", binaryPath], {
				cwd: repositoryRoot,
				encoding: "utf8",
			});
			expect(build.status, build.stderr).toBe(0);
			const run = spawnSync(binaryPath, [], {
				encoding: "utf8",
				env: { ...process.env, FIXTURE_DIR: fixtureDir, DRIVER_OUTPUT: outputPath },
			});
			expect(run.status, `${run.stderr}\n${run.stdout}`).toBe(0);
			const results = JSON.parse(readFileSync(outputPath, "utf8")) as Record<
				string,
				{
					requireResults: { bare: string; resolved: string };
					load: Record<string, string>;
					execute: Record<string, string>;
				}
			>;
			for (const extension of ["js", "ts"]) {
				expect(results[extension]?.requireResults, extension).toEqual({ bare: "ok", resolved: "ok" });
				for (const phase of ["load", "execute"] as const) {
					expect(results[extension]?.[phase], `${extension} ${phase}`).toEqual({
						sync: "NODE_OK",
						spawn: "NODE_OK",
						cjs: "NODE_OK",
						esm: "NODE_OK",
						dyn: "NODE_OK",
					});
				}
			}
		},
	);

	it.skipIf(!bunAvailable)(
		"require()s a relative CommonJS hook from an ESM extension entry (ponytail layout)",
		{ timeout: 60_000 },
		() => {
			const tempDir = mkdtempSync(join(tmpdir(), "pi-ponytail-fallback-"));
			temporaryDirectories.push(tempDir);
			const extensionDir = join(tempDir, "pi-extension");
			const hooksDir = join(tempDir, "hooks");
			mkdirSync(extensionDir);
			mkdirSync(hooksDir);
			writeFileSync(join(extensionDir, "package.json"), JSON.stringify({ name: "ponytail-like", type: "module" }));
			writeFileSync(
				join(hooksDir, "ponytail-config.js"),
				"#!/usr/bin/env node\nconst fs = require('fs');\nmodule.exports = { mode: () => 'full', hasFs: typeof fs.existsSync === 'function' };\n",
			);
			writeFileSync(
				join(extensionDir, "index.js"),
				`import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const config = require("../hooks/ponytail-config.js");
export default { mode: config.mode(), hasFs: config.hasFs };
`,
			);
			const extensions = join(repositoryRoot, "packages/coding-agent/src/core/extensions");
			const driverPath = join(tempDir, "driver.ts");
			const binaryPath = join(tempDir, "driver-bin");
			const outputPath = join(tempDir, "results.json");
			writeFileSync(
				driverPath,
				`import { writeFileSync } from "node:fs";
import { createJiti } from ${JSON.stringify(join(repositoryRoot, "node_modules/jiti/lib/jiti-static.mjs"))};
import { attributeExtensionNodeFallbackEntry, installExtensionNodeFallbackBunPlugin } from ${JSON.stringify(join(extensions, "node-fallback-bun-plugin.ts"))};
import { runWithExtensionNodeFallbackOwner } from ${JSON.stringify(join(extensions, "node-fallback-owner.ts"))};
await installExtensionNodeFallbackBunPlugin({
	createJiti: () => Promise.resolve(createJiti),
	virtualModules: () => Promise.resolve({}),
});
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false });
const entry = process.env.FIXTURE_ENTRY as string;
attributeExtensionNodeFallbackEntry(entry);
const exposed = await runWithExtensionNodeFallbackOwner({ allowed: true }, () => jiti.import(entry, { default: true }));
writeFileSync(process.env.DRIVER_OUTPUT as string, JSON.stringify(exposed));
`,
			);
			const build = spawnSync("bun", ["build", "--compile", driverPath, "--outfile", binaryPath], {
				cwd: repositoryRoot,
				encoding: "utf8",
			});
			expect(build.status, build.stderr).toBe(0);
			const run = spawnSync(binaryPath, [], {
				encoding: "utf8",
				env: { ...process.env, FIXTURE_ENTRY: join(extensionDir, "index.js"), DRIVER_OUTPUT: outputPath },
			});
			expect(run.status, `${run.stderr}\n${run.stdout}`).toBe(0);
			expect(JSON.parse(readFileSync(outputPath, "utf8"))).toEqual({ mode: "full", hasFs: true });
		},
	);

	it.skipIf(!bunAvailable)(
		"constructs classes from a CommonJS package with circular requires imported by a TypeScript entry (semver)",
		{ timeout: 60_000 },
		() => {
			const tempDir = mkdtempSync(join(tmpdir(), "pi-semver-fallback-"));
			temporaryDirectories.push(tempDir);
			const extensionDir = join(tempDir, "extension");
			mkdirSync(join(extensionDir, "node_modules"), { recursive: true });
			writeFileSync(join(extensionDir, "package.json"), JSON.stringify({ name: "semver-user", type: "module" }));
			// The real package: classes/comparator.js and classes/range.js require each other, and
			// ranges/subset.js runs `new Comparator(...)` at load time on its first require of comparator.js.
			const semverManifest = createRequire(join(repositoryRoot, "package.json")).resolve("semver/package.json");
			cpSync(dirname(semverManifest), join(extensionDir, "node_modules", "semver"), { recursive: true });
			writeFileSync(
				join(extensionDir, "index.ts"),
				`import semver from "semver";
import { satisfies, validRange } from "semver";
const range: string | null = validRange(">=1");
export default {
	gt: semver.gt("1.2.4", "1.2.3"),
	satisfies: satisfies("1.2.3", "^1.0.0"),
	range,
	subset: semver.subset("^1.2.0", "^1.0.0"),
	comparator: new semver.Comparator(">=1.0.0").value,
};
`,
			);
			const extensions = join(repositoryRoot, "packages/coding-agent/src/core/extensions");
			const driverPath = join(tempDir, "driver.ts");
			const binaryPath = join(tempDir, "driver-bin");
			const outputPath = join(tempDir, "results.json");
			// Same jiti options as loadExtensionModule() in a compiled binary.
			writeFileSync(
				driverPath,
				`import { writeFileSync } from "node:fs";
import { createJiti } from ${JSON.stringify(join(repositoryRoot, "node_modules/jiti/lib/jiti-static.mjs"))};
import { attributeExtensionNodeFallbackEntry, installExtensionNodeFallbackBunPlugin } from ${JSON.stringify(join(extensions, "node-fallback-bun-plugin.ts"))};
import { runWithExtensionNodeFallbackOwner } from ${JSON.stringify(join(extensions, "node-fallback-owner.ts"))};
import { extensionNodeFallbackLoaderOptions } from ${JSON.stringify(join(extensions, "node-fallback-transform.ts"))};
await installExtensionNodeFallbackBunPlugin({
	createJiti: () => Promise.resolve(createJiti),
	virtualModules: () => Promise.resolve({}),
});
const fallbackLoader = extensionNodeFallbackLoaderOptions();
const jiti = createJiti(import.meta.url, {
	moduleCache: false,
	virtualModules: fallbackLoader.virtualModule,
	tryNative: false,
	transformOptions: fallbackLoader.transformOptions,
	fsCache: false,
});
const entry = process.env.FIXTURE_ENTRY as string;
attributeExtensionNodeFallbackEntry(entry);
let exposed: unknown;
try {
	exposed = await runWithExtensionNodeFallbackOwner({ allowed: true }, () => jiti.import(entry, { default: true }));
} catch (error) {
	exposed = { error: String(error) };
}
writeFileSync(process.env.DRIVER_OUTPUT as string, JSON.stringify(exposed));
`,
			);
			const build = spawnSync("bun", ["build", "--compile", driverPath, "--outfile", binaryPath], {
				cwd: repositoryRoot,
				encoding: "utf8",
			});
			expect(build.status, build.stderr).toBe(0);
			const run = spawnSync(binaryPath, [], {
				encoding: "utf8",
				env: { ...process.env, FIXTURE_ENTRY: join(extensionDir, "index.ts"), DRIVER_OUTPUT: outputPath },
			});
			expect(run.status, `${run.stderr}\n${run.stdout}`).toBe(0);
			expect(JSON.parse(readFileSync(outputPath, "utf8"))).toEqual({
				gt: true,
				satisfies: true,
				range: ">=1.0.0",
				subset: true,
				comparator: ">=1.0.0",
			});
		},
	);
});
