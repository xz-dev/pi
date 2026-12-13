import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const bunProbe = process.platform === "win32" ? null : spawnSync("bun", ["--version"], { encoding: "utf8" });
const bunAvailable = bunProbe?.status === 0;

interface ChildResult {
	status: number | null;
	stdout?: string;
	errorCode: string | null;
}

interface DependencyResult {
	child: ChildResult;
	createRequireChild?: ChildResult;
	realNodeChild: ChildResult;
	dynamic?: ChildResult;
	dynamicNested?: ChildResult;
	nested: ChildResult;
	token: string;
	moduleUrl?: string;
	binding: boolean;
}

interface DriverResults {
	mjs: { allowed: DependencyResult; excluded: DependencyResult; unattributed: ChildResult };
	cjs: { allowed: DependencyResult; excluded: DependencyResult; unattributed: ChildResult };
}

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("extension Node fallback Bun module bridge", () => {
	it.skipIf(!bunAvailable)("preserves live ESM exports with or without a fallback owner", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fallback-live-export-"));
		temporaryDirectories.push(dir);
		const driver = join(dir, "driver.ts");
		const binary = join(dir, "pi-test");
		const library = join(dir, "counter.mjs");
		const extensions = join(repositoryRoot, "packages/coding-agent/src/core/extensions");
		writeFileSync(
			driver,
			`
import { createJiti } from ${JSON.stringify(join(repositoryRoot, "node_modules/jiti/lib/jiti-static.mjs"))};
import { installExtensionNodeFallbackBunPlugin } from ${JSON.stringify(join(extensions, "node-fallback-bun-plugin.ts"))};
import { runWithExtensionNodeFallbackOwner } from ${JSON.stringify(join(extensions, "node-fallback-owner.ts"))};
const [mode, file] = process.argv.slice(2);
const preload = mode === "preloaded" ? await import(file) : undefined;
const load = () => import(file);
let library;
if (mode === "native") library = await load();
else {
	await installExtensionNodeFallbackBunPlugin({ createJiti: async () => createJiti, virtualModules: async () => ({}) });
	library = await runWithExtensionNodeFallbackOwner({ allowed: mode !== "excluded" }, load);
}
const host = await load();
const before = library.counter;
library.increment();
console.log(JSON.stringify([before, host.counter, host === library, !preload || host === preload, library.literal]));
`,
		);
		const build = spawnSync("bun", ["build", "--compile", driver, "--outfile", binary], { encoding: "utf8" });
		expect(build.status, build.stderr).toBe(0);
		writeFileSync(
			library,
			`export { spawnSync } from "node:child_process";
export const literal = "node:child_process";
export let counter = 0;
export function increment() { counter++; }\n`,
		);
		// Fresh processes ensure that no case benefits from a previous import of the library.
		for (const mode of ["native", "allowed", "excluded", "preloaded"]) {
			const run = spawnSync(binary, [mode, library], { encoding: "utf8" });
			expect(run.status, run.stderr).toBe(0);
			expect.soft(JSON.parse(run.stdout), mode).toEqual([0, 1, true, true, "node:child_process"]);
		}
	});
	it.skipIf(!bunAvailable)(
		"attributes cold native ESM and CJS dependencies to opposite owners while sharing module state",
		{ timeout: 30_000 },
		async () => {
			const tempDir = mkdtempSync(join(tmpdir(), "pi-extension-node-fallback-bun-"));
			temporaryDirectories.push(tempDir);
			const fixtureDir = join(tempDir, "fixture");
			const emptyPathDir = join(tempDir, "empty-path");
			const realNodeDir = join(tempDir, "real-node");
			const agentDir = join(tempDir, "agent");
			mkdirSync(fixtureDir);
			mkdirSync(emptyPathDir);
			mkdirSync(realNodeDir);
			mkdirSync(agentDir);
			copyFileSync(process.execPath, join(realNodeDir, "node"));

			writeFileSync(
				join(fixtureDir, "dep.mjs"),
				`import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
await Promise.resolve();
export { spawnSync };
export const moduleUrl = import.meta.url;
export const token = randomUUID();
function result(child) {
	return { status: child.status, stdout: child.stdout, errorCode: child.error?.code ?? null };
}
export function launch(pathValue) {
	return result(spawnSync("node", ["-e", "process.stdout.write('mjs-' + (process.env.PI_EXTENSION_NODE_SHIM ? 'bun' : 'node'))"], { env: { PATH: pathValue }, encoding: "utf8" }));
}
export function launchCreateRequire(pathValue) {
	const require = createRequire(import.meta.url);
	const child = require("node:child_process").spawnSync("node", ["-e", "process.stdout.write('require-' + (process.env.PI_EXTENSION_NODE_SHIM ? 'bun' : 'node'))"], { env: { PATH: pathValue }, encoding: "utf8" });
	return result(child);
}
export async function launchDynamic(pathValue) {
	const childProcess = await import("node:child_process");
	return result(childProcess.spawnSync("node", ["-e", "process.stdout.write('dynamic-' + (process.env.PI_EXTENSION_NODE_SHIM ? 'bun' : 'node'))"], { env: { PATH: pathValue }, encoding: "utf8" }));
}
export async function launchDynamicNested(pathValue) {
	const nested = await import("./dynamic-nested.mjs");
	return nested.launchDynamicNested(pathValue);
}
export { launchNested } from "./nested-js/nested.js";
`,
			);
			writeFileSync(
				join(fixtureDir, "entry-mjs.ts"),
				`import { token, moduleUrl, launch, launchCreateRequire, launchDynamic, launchDynamicNested, launchNested, spawnSync } from "./dep.mjs";
export default { token, moduleUrl, launch, launchCreateRequire, launchDynamic, launchDynamicNested, launchNested, spawnSync };
`,
			);
			writeFileSync(
				join(fixtureDir, "entry-cjs.ts"),
				`import dependency from "./dep.cjs";
export default dependency;
`,
			);
			mkdirSync(join(fixtureDir, "nested-js"));
			writeFileSync(join(fixtureDir, "nested-js/package.json"), JSON.stringify({ type: "module" }));
			writeFileSync(
				join(fixtureDir, "dynamic-nested.mjs"),
				`import { spawnSync } from "node:child_process";
export function launchDynamicNested(pathValue) {
	const child = spawnSync("node", ["-e", "process.stdout.write('dynamic-nested')"], { env: { PATH: pathValue }, encoding: "utf8" });
	return { status: child.status, stdout: child.stdout, errorCode: child.error?.code ?? null };
}
`,
			);
			writeFileSync(
				join(fixtureDir, "nested-js/nested.js"),
				`import { spawnSync } from "child_process";
export function launchNested(pathValue) {
	const child = spawnSync("node", ["-e", "process.stdout.write('nested-mjs')"], { env: { PATH: pathValue }, encoding: "utf8" });
	return { status: child.status, stdout: child.stdout, errorCode: child.error?.code ?? null };
}
`,
			);
			writeFileSync(
				join(fixtureDir, "nested.cjs"),
				`const { spawnSync } = require("node:child_process");
exports.launchNested = function(pathValue) {
	const child = spawnSync("node", ["-e", "process.stdout.write('nested-cjs')"], { env: { PATH: pathValue }, encoding: "utf8" });
	return { status: child.status, stdout: child.stdout, errorCode: child.error && child.error.code || null };
};
`,
			);
			writeFileSync(
				join(fixtureDir, "dep.cjs"),
				`const { spawnSync } = require("child_process");
const { randomUUID } = require("node:crypto");
const token = randomUUID();
function launch(pathValue) {
	const child = spawnSync("node", ["-e", "process.stdout.write('cjs-' + (process.env.PI_EXTENSION_NODE_SHIM ? 'bun' : 'node'))"], { env: { PATH: pathValue }, encoding: "utf8" });
	return { status: child.status, stdout: child.stdout, errorCode: child.error && child.error.code || null };
}
function launchCreateRequire(pathValue) {
	const require2 = require("node:module").createRequire(__filename);
	const child = require2("node:child_process").spawnSync("node", ["-e", "process.stdout.write('require-cjs-' + (process.env.PI_EXTENSION_NODE_SHIM ? 'bun' : 'node'))"], { env: { PATH: pathValue }, encoding: "utf8" });
	return { status: child.status, stdout: child.stdout, errorCode: child.error && child.error.code || null };
}
module.exports = { token, launch, launchCreateRequire, launchNested: require("./nested.cjs").launchNested, spawnSync };
`,
			);

			const driverPath = join(tempDir, "driver.ts");
			const binaryPath = join(tempDir, "driver-bin");
			const codingAgentSource = join(repositoryRoot, "packages/coding-agent/src/core/extensions");
			const jitiStaticPath = join(repositoryRoot, "node_modules/jiti/lib/jiti-static.mjs");
			writeFileSync(
				driverPath,
				`import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJiti } from ${JSON.stringify(jitiStaticPath)};
import { installExtensionNodeFallbackBunPlugin } from ${JSON.stringify(`${codingAgentSource}/node-fallback-bun-plugin.ts`)};
import { extensionNodeFallbackChildProcess } from ${JSON.stringify(`${codingAgentSource}/node-fallback-child-process.ts`)};
import { runWithExtensionNodeFallbackOwner } from ${JSON.stringify(`${codingAgentSource}/node-fallback-owner.ts`)};
import { extensionNodeFallbackLoaderOptions } from ${JSON.stringify(`${codingAgentSource}/node-fallback-transform.ts`)};

await installExtensionNodeFallbackBunPlugin({
	createJiti: () => Promise.resolve(createJiti),
	virtualModules: () => Promise.resolve({}),
});
const fixtureDir = process.env.FIXTURE_DIR!;
const emptyPathDir = process.env.EMPTY_PATH_DIR!;
const realNodeDir = process.env.REAL_NODE_DIR!;
const fallbackLoader = extensionNodeFallbackLoaderOptions();
const entryJiti = createJiti(import.meta.url, {
	moduleCache: false,
	fsCache: false,
	tryNative: false,
	transformOptions: fallbackLoader.transformOptions,
	virtualModules: fallbackLoader.virtualModule,
});
const results = {};
const exposedModules = {};
for (const extension of ["mjs", "cjs"] as const) {
	const specifier = join(fixtureDir, "entry-" + extension + ".ts");
	const rows = {};
	const roleEntries = process.env.REVERSE_ORDER === "1" ? [["excluded", false], ["allowed", true]] : [["allowed", true], ["excluded", false]];
	for (const [name, allowed] of roleEntries) {
		await runWithExtensionNodeFallbackOwner({ allowed }, async () => {
			const exposed = await entryJiti.import(specifier, { default: true });
			exposedModules[extension] = exposed;
			const child = exposed.launch(emptyPathDir);
			const realNodeChild = exposed.launch(realNodeDir);
			const createRequireChild = exposed.launchCreateRequire(emptyPathDir);
			const dynamic = extension === "mjs" ? await exposed.launchDynamic(emptyPathDir) : undefined;
			const dynamicNested = extension === "mjs" ? await exposed.launchDynamicNested(emptyPathDir) : undefined;
			const nested = exposed.launchNested(emptyPathDir);
			rows[name] = {
				child,
				createRequireChild,
				realNodeChild,
				dynamic,
				dynamicNested,
				nested,
				token: exposed.token,
				moduleUrl: exposed.moduleUrl,
				binding: exposed.spawnSync === extensionNodeFallbackChildProcess.spawnSync,
			};
		});
	}
	rows.unattributed = exposedModules[extension].launch(emptyPathDir);
	results[extension] = rows;
}
writeFileSync(process.env.DRIVER_OUTPUT!, JSON.stringify(results));
`,
			);

			const compile = spawnSync("bun", ["build", "--compile", driverPath, "--outfile", binaryPath], {
				cwd: repositoryRoot,
				encoding: "utf8",
			});
			if (compile.status !== 0) {
				throw new Error(`bun compile failed: ${compile.stderr}\n${compile.stdout}`);
			}
			const runDriver = (output: string, reverse: boolean): DriverResults => {
				const run = spawnSync(binaryPath, [], {
					encoding: "utf8",
					env: {
						...process.env,
						PI_CODING_AGENT_DIR: agentDir,
						FIXTURE_DIR: fixtureDir,
						EMPTY_PATH_DIR: emptyPathDir,
						REAL_NODE_DIR: realNodeDir,
						DRIVER_OUTPUT: output,
						REVERSE_ORDER: reverse ? "1" : "0",
					},
				});
				expect(run.status).toBe(0);
				expect(run.stderr).toBe("");
				return JSON.parse(readFileSync(output, "utf8")) as DriverResults;
			};

			for (const results of [
				runDriver(join(tempDir, "results-normal.json"), false),
				runDriver(join(tempDir, "results-reverse.json"), true),
			]) {
				expect(results.mjs.allowed.child).toEqual({ status: 0, stdout: "mjs-bun", errorCode: null });
				expect(results.mjs.allowed.createRequireChild).toEqual({
					status: 0,
					stdout: "require-bun",
					errorCode: null,
				});
				expect(results.mjs.allowed.realNodeChild).toEqual({ status: 0, stdout: "mjs-bun", errorCode: null });
				expect(results.mjs.excluded.realNodeChild).toEqual({ status: 0, stdout: "mjs-node", errorCode: null });
				expect(results.mjs.allowed.dynamic).toEqual({ status: 0, stdout: "dynamic-bun", errorCode: null });
				expect(results.mjs.allowed.dynamicNested).toEqual({ status: 0, stdout: "dynamic-nested", errorCode: null });
				expect(results.mjs.allowed.nested).toEqual({ status: 0, stdout: "nested-mjs", errorCode: null });
				expect(results.mjs.excluded.child).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.mjs.excluded.createRequireChild).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.mjs.excluded.dynamic).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.mjs.excluded.dynamicNested).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.mjs.excluded.nested).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.cjs.allowed.child).toEqual({ status: 0, stdout: "cjs-bun", errorCode: null });
				expect(results.cjs.allowed.createRequireChild).toEqual({
					status: 0,
					stdout: "require-cjs-bun",
					errorCode: null,
				});
				expect(results.cjs.allowed.realNodeChild).toEqual({ status: 0, stdout: "cjs-bun", errorCode: null });
				expect(results.cjs.excluded.realNodeChild).toEqual({ status: 0, stdout: "cjs-node", errorCode: null });
				expect(results.cjs.allowed.nested).toEqual({ status: 0, stdout: "nested-cjs", errorCode: null });
				expect(results.cjs.excluded.child).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.cjs.excluded.createRequireChild).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.cjs.excluded.nested).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.mjs.allowed.moduleUrl).toBe(pathToFileURL(join(fixtureDir, "dep.mjs")).href);
				expect(results.mjs.allowed.token).toBe(results.mjs.excluded.token);
				expect(results.cjs.allowed.token).toBe(results.cjs.excluded.token);
				expect(results.mjs.unattributed).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.cjs.unattributed).toMatchObject({ status: null, errorCode: "ENOENT" });
				expect(results.mjs.allowed.binding).toBe(true);
				expect(results.mjs.excluded.binding).toBe(true);
				expect(results.cjs.allowed.binding).toBe(true);
				expect(results.cjs.excluded.binding).toBe(true);
			}
		},
	);
});
