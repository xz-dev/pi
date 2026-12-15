import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "../src/core/extensions/loader.ts";
import { extensionNodeFallbackChildProcess } from "../src/core/extensions/node-fallback-child-process.ts";
import {
	bindExtensionNodeFallbackCallback,
	currentExtensionNodeFallbackAllowed,
	type ExtensionNodeFallbackPolicy,
	registerExtensionNodeFallbackOwner,
	registeredExtensionNodeFallbackAllowed,
	runWithExtensionNodeFallbackOwner,
	updateExtensionNodeFallbackOwner,
} from "../src/core/extensions/node-fallback-owner.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { mcpNodeFallbackAllowed } from "../src/core/mcp-node-fallback.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createLocalBashOperations } from "../src/core/tools/bash.ts";

const fallbackEnvState = vi.hoisted(() => ({
	fallbackDir: "",
	calls: [] as Array<{ allowed: boolean; path: string | undefined }>,
}));

vi.mock("../src/core/extension-node-fallback-env.ts", () => ({
	extensionNodeChildEnv: (env: NodeJS.ProcessEnv, allowed: boolean) => {
		fallbackEnvState.calls.push({ allowed, path: env.PATH });
		if (!allowed || !fallbackEnvState.fallbackDir || env.PATH === undefined) return env;
		const separator = process.platform === "win32" ? ";" : ":";
		return { ...env, PATH: `${env.PATH}${separator}${fallbackEnvState.fallbackDir}` };
	},
	// The real helpers are no-ops outside a compiled binary. Tests assert child-env calls, not PATH depth.
	enterExtensionNodeToolchainPath: () => () => {},
	setExtensionNodeToolchainMode: () => {},
	extensionNodeToolchainDirectory: () => undefined,
}));

async function waitForFile(path: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (existsSync(path)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for ${path}`);
}

function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("extension Node fallback loader ownership", () => {
	let tempDir: string;
	let fallbackBinDir: string;
	let emptyPathDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-extension-node-fallback-loader-"));
		fallbackBinDir = join(tempDir, "fallback-bin");
		emptyPathDir = join(tempDir, "empty-path");
		mkdirSync(fallbackBinDir);
		mkdirSync(emptyPathDir);
		copyFileSync(process.execPath, join(fallbackBinDir, process.platform === "win32" ? "node.exe" : "node"));
		fallbackEnvState.fallbackDir = fallbackBinDir;
		fallbackEnvState.calls.length = 0;
	});

	afterEach(() => {
		fallbackEnvState.fallbackDir = "";
		fallbackEnvState.calls.length = 0;
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writeProbeExtensions(): {
		allowedPath: string;
		excludedPath: string;
		allowedOutput: string;
		excludedOutput: string;
		allowedLoadOutput: string;
		excludedLoadOutput: string;
	} {
		const helperPath = join(tempDir, "helper.js");
		writeFileSync(
			helperPath,
			`const { spawnSync } = require("node:child_process");
const child = spawnSync("node", ["-e", "process.stdout.write(process.argv[1])", "arg with spaces"], { encoding: "utf8" });
process.stdout.write(JSON.stringify({
	status: child.status,
	stdout: child.stdout,
	errorCode: child.error && "code" in child.error ? child.error.code : null,
}));
`,
		);
		writeFileSync(
			join(tempDir, "shared-probe.ts"),
			`import { spawnSync } from "child_process";
import { writeFileSync } from "node:fs";
const { spawnSync: requiredSpawnSync } = require("child_process");
export function probe(output: string, pathValue: string, helperPath: string): void {
	const child = spawnSync("node", ["-e", "process.stdout.write(process.argv[1])", "arg with spaces"], {
		env: { PATH: pathValue },
		encoding: "utf8",
	});
	const helper = requiredSpawnSync(process.execPath, [helperPath], {
		env: { PATH: pathValue },
		encoding: "utf8",
	});
	writeFileSync(output, JSON.stringify({
		status: child.status,
		stdout: child.stdout,
		errorCode: child.error && "code" in child.error ? child.error.code : null,
		error: child.error?.message ?? null,
		helper: helper.stdout ? JSON.parse(helper.stdout) : { status: helper.status, errorCode: helper.error && "code" in helper.error ? helper.error.code : null },
	}));
}
`,
		);
		const paths = { allowedPath: join(tempDir, "allowed.ts"), excludedPath: join(tempDir, "excluded.ts") };
		const outputs = {
			allowedOutput: join(tempDir, "allowed.json"),
			excludedOutput: join(tempDir, "excluded.json"),
			allowedLoadOutput: join(tempDir, "allowed-load.json"),
			excludedLoadOutput: join(tempDir, "excluded-load.json"),
		};
		for (const [key, output, loadOutput] of [
			["allowedPath", outputs.allowedOutput, outputs.allowedLoadOutput],
			["excludedPath", outputs.excludedOutput, outputs.excludedLoadOutput],
		] as const) {
			writeFileSync(
				paths[key],
				`import { probe } from "./shared-probe.ts";
probe(${JSON.stringify(loadOutput)}, ${JSON.stringify(emptyPathDir)}, ${JSON.stringify(helperPath)});
export default function(pi) {
	pi.events.on("probe", async () => {
		await new Promise((resolve) => setTimeout(resolve, 5));
		probe(${JSON.stringify(output)}, ${JSON.stringify(emptyPathDir)}, ${JSON.stringify(helperPath)});
	});
	${key === "allowedPath" ? 'pi.events.on("start", () => { pi.events.emit("probe", undefined); });' : ""}
}
`,
			);
		}
		return { ...paths, ...outputs };
	}

	it("splits simultaneous allowed and excluded event callbacks through a shared transformed dependency", async () => {
		const { allowedPath, excludedPath, allowedOutput, excludedOutput, allowedLoadOutput, excludedLoadOutput } =
			writeProbeExtensions();
		const policy: ExtensionNodeFallbackPolicy = {
			exclusions: [],
			isExtensionAllowed: (extensionPath) => extensionPath === allowedPath,
		};
		const eventBus = createEventBus();
		const result = await loadExtensions([allowedPath, excludedPath], tempDir, eventBus, undefined, policy);
		expect(result.errors).toEqual([]);
		expect(readJson(allowedLoadOutput)).toMatchObject({ status: 0, stdout: "arg with spaces" });
		expect(readJson(excludedLoadOutput)).toMatchObject({ status: null, errorCode: "ENOENT" });
		const hostPath = process.env.PATH;
		const hostBunMode = process.env.BUN_BE_BUN;

		let builtinExitCode: number | null = null;
		let builtinEnvCalls = 0;
		if (process.platform !== "win32") {
			const bash = createLocalBashOperations();
			builtinEnvCalls = fallbackEnvState.calls.length;
			builtinExitCode = (
				await runWithExtensionNodeFallbackOwner({ allowed: true }, () =>
					bash.exec("node --version", tempDir, {
						onData: () => {},
						env: { PATH: emptyPathDir },
					}),
				)
			).exitCode;
			expect(fallbackEnvState.calls).toHaveLength(builtinEnvCalls);
		}

		eventBus.emit("start", undefined);
		await waitForFile(allowedOutput);
		await waitForFile(excludedOutput);
		const allowed = readJson(allowedOutput);
		const excluded = readJson(excludedOutput);
		expect(allowed).toMatchObject({
			status: 0,
			stdout: "arg with spaces",
			errorCode: null,
			helper: { status: 0, stdout: "arg with spaces", errorCode: null },
		});
		expect(excluded).toMatchObject({
			status: null,
			errorCode: "ENOENT",
			helper: { status: null, errorCode: "ENOENT" },
		});
		expect(fallbackEnvState.calls.map((call) => call.allowed)).toEqual(expect.arrayContaining([true, false]));
		if (process.platform !== "win32") expect(builtinExitCode).toBe(127);
		expect(process.env.PATH).toBe(hostPath);
		expect(process.env.BUN_BE_BUN).toBe(hostBunMode);

		const hostControl = spawnSync("node", ["--version"], { env: { PATH: emptyPathDir } });
		expect(hostControl.error && "code" in hostControl.error ? hostControl.error.code : undefined).toBe("ENOENT");
	});

	it("binds pi.exec to the API owner without changing command arguments", async () => {
		const eventBus = createEventBus();
		const output = join(tempDir, "exec.json");
		const policy: ExtensionNodeFallbackPolicy = { exclusions: [], isExtensionAllowed: () => true };
		await loadExtensionFromFactory(
			(pi) => {
				pi.events.on("exec-probe", async () => {
					const result = await pi.exec("node", ["-e", "process.stdout.write('argv preserved')"]);
					writeFileSync(output, JSON.stringify({ code: result.code, stdout: result.stdout }));
				});
			},
			tempDir,
			eventBus,
			createExtensionRuntime(),
			"<inline:exec-probe>",
			policy,
		);

		eventBus.emit("exec-probe", undefined);
		await waitForFile(output);

		expect(readJson(output)).toEqual({ code: 0, stdout: "argv preserved" });
		expect(fallbackEnvState.calls).toHaveLength(1);
		expect(fallbackEnvState.calls[0]?.allowed).toBe(true);
	});

	it("applies the scoped binding across child_process methods without retrying explicit failures", async () => {
		const childProcess = extensionNodeFallbackChildProcess as typeof import("node:child_process");
		const owner = { allowed: true };
		const env = { PATH: emptyPathDir };
		const spawnResult = runWithExtensionNodeFallbackOwner(owner, () =>
			childProcess.spawnSync("node", ["-e", "process.stdout.write('spawn')"], { env, encoding: "utf8" }),
		);
		const execFileResult = await runWithExtensionNodeFallbackOwner(owner, () =>
			promisify(childProcess.execFile)("node", ["-e", "process.stdout.write('execFile')"], {
				env,
				encoding: "utf8",
			}),
		);
		const execResult = await runWithExtensionNodeFallbackOwner(owner, () =>
			promisify(childProcess.exec)("node -e \"process.stdout.write('exec')\"", { env, encoding: "utf8" }),
		);
		const failingResult = runWithExtensionNodeFallbackOwner(owner, () =>
			childProcess.spawnSync("node", ["-e", "process.exit(7)"], { env, encoding: "utf8" }),
		);
		const explicitMissing = runWithExtensionNodeFallbackOwner(owner, () =>
			childProcess.spawnSync(join(tempDir, "missing-node"), [], { env, encoding: "utf8" }),
		);
		const explicitRelativeMissing = runWithExtensionNodeFallbackOwner(owner, () =>
			childProcess.spawnSync("./missing-node", [], { env, cwd: tempDir, encoding: "utf8" }),
		);
		const unattributedCalls = fallbackEnvState.calls.length;
		const unattributed = childProcess.spawnSync("node", ["--version"], { env, encoding: "utf8" });

		expect(spawnResult).toMatchObject({ status: 0, stdout: "spawn" });
		expect(execFileResult).toMatchObject({ stdout: "execFile" });
		expect(execResult).toMatchObject({ stdout: "exec" });
		expect(failingResult.status).toBe(7);
		expect(explicitMissing.error && "code" in explicitMissing.error ? explicitMissing.error.code : undefined).toBe(
			"ENOENT",
		);
		expect(
			explicitRelativeMissing.error && "code" in explicitRelativeMissing.error
				? explicitRelativeMissing.error.code
				: undefined,
		).toBe("ENOENT");
		expect(unattributed.error && "code" in unattributed.error ? unattributed.error.code : undefined).toBe("ENOENT");
		expect(fallbackEnvState.calls).toHaveLength(unattributedCalls);
	});

	it("corrects a pre-trust owner decision before trusted session use", () => {
		const runtime = createExtensionRuntime();
		const extensionPath = join(tempDir, "pre-trust.ts");
		const owner = registerExtensionNodeFallbackOwner(runtime, extensionPath, extensionPath, true);
		const boundCallback = bindExtensionNodeFallbackCallback(owner, () => currentExtensionNodeFallbackAllowed());
		expect(runWithExtensionNodeFallbackOwner(owner, () => currentExtensionNodeFallbackAllowed())).toBe(true);
		expect(boundCallback()).toBe(true);

		updateExtensionNodeFallbackOwner(runtime, extensionPath, extensionPath, false);

		expect(runWithExtensionNodeFallbackOwner(owner, () => currentExtensionNodeFallbackAllowed())).toBe(false);
		expect(boundCallback()).toBe(false);
		expect(registeredExtensionNodeFallbackAllowed(runtime, extensionPath)).toBe(false);
	});

	it("preserves shared native module state for cold ordinary dependencies", async () => {
		writeFileSync(
			join(tempDir, "shared-state.cjs"),
			`const state = { value: 0 };
exports.writeCjs = (value) => { state.value = value; };
exports.readCjs = () => state.value;
`,
		);
		writeFileSync(
			join(tempDir, "shared-state.mjs"),
			`const state = { value: 0 };
export const writeEsm = (value) => { state.value = value; };
export const readEsm = () => state.value;
`,
		);
		const writePath = join(tempDir, "writer.ts");
		const readPath = join(tempDir, "reader.ts");
		const writeDone = join(tempDir, "write-done");
		const readOutput = join(tempDir, "read.json");
		writeFileSync(
			writePath,
			`export default function(pi) {
	pi.events.on("write-shared", async () => {
		const cjs = await import("./shared-state.cjs");
		const esm = await import("./shared-state.mjs");
		cjs.writeCjs(17);
		esm.writeEsm(29);
		require("node:fs").writeFileSync(${JSON.stringify(writeDone)}, "done");
	});
}
`,
		);
		writeFileSync(
			readPath,
			`export default function(pi) {
	pi.events.on("read-shared", async () => {
		const cjs = await import("./shared-state.cjs");
		const esm = await import("./shared-state.mjs");
		require("node:fs").writeFileSync(${JSON.stringify(readOutput)}, JSON.stringify({ cjs: cjs.readCjs(), esm: esm.readEsm() }));
	});
}
`,
		);
		const eventBus = createEventBus();
		const policy: ExtensionNodeFallbackPolicy = { exclusions: [], isExtensionAllowed: () => true };
		const result = await loadExtensions([writePath, readPath], tempDir, eventBus, undefined, policy);
		expect(result.errors).toEqual([]);

		eventBus.emit("write-shared", undefined);
		await waitForFile(writeDone);
		eventBus.emit("read-shared", undefined);
		await waitForFile(readOutput);

		expect(readJson(readOutput)).toEqual({ cjs: 17, esm: 29 });
	});

	it("binds the MCP policy to session exclusions and registered extension ownership", async () => {
		let api: ExtensionAPI | undefined;
		const policy: ExtensionNodeFallbackPolicy = {
			exclusions: ["mcp:blocked"],
			isExtensionAllowed: (extensionPath) => extensionPath === "<inline:registrar>",
		};
		await loadExtensionFromFactory(
			(pi) => {
				api = pi;
			},
			tempDir,
			createEventBus(),
			createExtensionRuntime(),
			"<inline:registrar>",
			policy,
		);

		expect(api).toBeDefined();
		expect(mcpNodeFallbackAllowed(api!, "index")).toBe(true);
		expect(mcpNodeFallbackAllowed(api!, "blocked")).toBe(false);
		expect(mcpNodeFallbackAllowed(api!, "index", "<inline:registrar>")).toBe(true);
		expect(mcpNodeFallbackAllowed(api!, "index", join(tempDir, "unknown.ts"))).toBe(false);
	});

	it("loads a prepared local package without pi install and applies the session policy", async () => {
		const packageDir = join(tempDir, "prepared package");
		mkdirSync(packageDir);
		writeFileSync(join(packageDir, "package.json"), JSON.stringify({ pi: { extensions: ["index.js"] } }));
		const output = join(tempDir, "resource-loader.json");
		writeFileSync(
			join(packageDir, "index.js"),
			`import { spawnSync } from "node:child_process";
export default function(pi) {
	pi.events.on("resource-probe", async () => {
		const child = spawnSync("node", ["-e", "process.stdout.write('local package')"], {
			env: { PATH: ${JSON.stringify(emptyPathDir)} },
			encoding: "utf8",
		});
		require("node:fs").writeFileSync(${JSON.stringify(output)}, JSON.stringify({ status: child.status, stdout: child.stdout }));
	});
}
`,
		);
		const agentDir = join(tempDir, "agent");
		mkdirSync(agentDir);
		const eventBus = createEventBus();
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager: SettingsManager.inMemory({ extensionNodeFallbackExclude: [] }),
			eventBus,
			additionalExtensionPaths: [packageDir],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});

		await loader.reload();
		expect(loader.getExtensions().errors).toEqual([]);
		eventBus.emit("resource-probe", undefined);
		await waitForFile(output);

		expect(readJson(output)).toEqual({ status: 0, stdout: "local package" });
		expect(existsSync(join(packageDir, "bun.lock"))).toBe(false);
	});
});
