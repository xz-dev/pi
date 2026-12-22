// Child environment for extensions that may use Pi's embedded Bun as a `node` fallback.
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { getAgentDir, getBinDir, getPackageDir, isBunBinary, isBundledNode } from "../config.ts";
import { pathsEqual } from "../utils/paths.ts";
import { autoSupervisorSource } from "./extension-node-toolchain-auto.ts";
import { getPrivateNodeRuntimeDir, privateNodeOptions } from "./private-node-env.ts";

const LAUNCHER_FORMAT_VERSION = 2;
// Hide Bun from programs that re-exec `node` whenever process.versions.bun is set
// (pi-fabric's daemon). Bun 1.4.5 already reports process.versions.node 26.3.0.
const CLEAR_BUN_MODE_SOURCE = "delete process.env.BUN_BE_BUN; delete process.versions.bun;";
const CLEAR_BUN_MODE_PRELOAD = `data:text/javascript;base64,${Buffer.from(CLEAR_BUN_MODE_SOURCE).toString("base64")}`;
const TOOLCHAIN_MODE_ENV = "PI_EXTENSION_NODE_TOOLCHAIN";
const SHIM_ENV = "PI_EXTENSION_NODE_SHIM";
// Real CLIs executed by the bundled runtime via `bun x --bun`, not a second Node.
const NPM_SPEC = "npm@12.2.3";
const COREPACK_SPEC = "corepack@0.37.0";

export type ExtensionNodeToolchainMode = "auto" | "bundled" | "system" | "off";

let configuredToolchainMode: ExtensionNodeToolchainMode = "auto";
let toolchainDepth = 0;
let savedToolchainPath: { key: string; value: string | undefined } | undefined;

/** Record the settings value. `PI_EXTENSION_NODE_TOOLCHAIN` overrides it for this process. */
export function setExtensionNodeToolchainMode(mode: ExtensionNodeToolchainMode): void {
	configuredToolchainMode = mode;
}

/** Effective mode. `auto` and `bundled` prepend the shim; `system` appends it; `off` injects nothing. */
export function extensionNodeToolchainMode(): ExtensionNodeToolchainMode {
	const override = process.env[TOOLCHAIN_MODE_ENV];
	if (override === "auto" || override === "bundled" || override === "system" || override === "off") return override;
	return configuredToolchainMode;
}

interface LauncherLocation {
	key: string;
	directory: string;
	executablePath: string;
	prepared: boolean;
}

let launcherLocation: LauncherLocation | undefined;

/**
 * Return `env` for an extension child, placing Pi's toolchain directory on PATH when allowed.
 * `auto` (the default) and `bundled` prepend it. `auto` may rerun a fast Bun incompatibility on a real Node.
 * `system` appends the directory so a real Node wins. `off` and excluded children only remove the directory.
 */
export function extensionNodeChildEnv(env: NodeJS.ProcessEnv, allowed: boolean): NodeJS.ProcessEnv {
	const location = getExtensionNodeFallbackLauncherLocation();
	if (!location) return env;

	const pathKey = getPathEnvKey(env);
	// POSIX searches /usr/bin:/bin when PATH is absent. Retain those tools without selecting a system Node.
	const pathValue = env[pathKey] ?? (isBunBinary ? undefined : "/usr/bin:/bin");
	const pathComponents = pathValue ? pathValue.split(delimiter) : [];
	const withoutLauncher = pathComponents.filter(
		(component) => component.length === 0 || !isAbsolute(component) || !pathsEqual(component, location.directory),
	);
	const mode = extensionNodeToolchainMode();
	const inject = allowed && mode !== "off";
	if (!isBunBinary && (!inject || mode === "system") && env.NODE_OPTIONS === privateNodeOptions) {
		env = { ...env };
		delete env.NODE_OPTIONS;
	}

	if (!inject) {
		if (withoutLauncher.length === pathComponents.length) return env;
		return { ...env, [pathKey]: withoutLauncher.join(delimiter) };
	}

	// Keep the Bun shim's existing behavior for an explicitly scrubbed environment.
	if (pathValue === undefined || !prepareLauncherLocation(location)) return env;

	const nextPath =
		mode === "system"
			? [...withoutLauncher, location.directory].join(delimiter)
			: [location.directory, ...withoutLauncher].join(delimiter);
	if (!isBunBinary) {
		if (mode === "system") return { ...env, [pathKey]: nextPath };
		return { NODE_OPTIONS: privateNodeOptions, ...env, [pathKey]: nextPath };
	}
	const toolchainState = join(getAgentDir(), "extension-node-toolchain");
	return {
		...env,
		[pathKey]: nextPath,
		PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE: mode,
		PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR: location.directory,
		PI_EXTENSION_NODE_PRELOAD: CLEAR_BUN_MODE_PRELOAD,
		PI_EXTENSION_NODE_NPM_SPEC: NPM_SPEC,
		PI_EXTENSION_NODE_COREPACK_SPEC: COREPACK_SPEC,
		PI_EXTENSION_NODE_TOOLCHAIN_CACHE: join(toolchainState, "auto-cache.json"),
		PI_EXTENSION_NODE_TOOLCHAIN_LOG: join(toolchainState, "auto.log"),
	};
}

/** Directory of the prepared toolchain, when this process is a compiled Pi binary. */
export function extensionNodeToolchainDirectory(): string | undefined {
	return getExtensionNodeFallbackLauncherLocation()?.directory;
}

/**
 * Prepend the toolchain onto `process.env.PATH` for one attributed extension callback.
 * The returned function restores the previous value. Overlapping callbacks share one saved PATH.
 */
export function enterExtensionNodeToolchainPath(allowed: boolean): () => void {
	if (!allowed || extensionNodeToolchainMode() === "off" || !extensionNodeToolchainDirectory()) return () => {};
	toolchainDepth += 1;
	if (toolchainDepth === 1) {
		const key = getPathEnvKey(process.env);
		savedToolchainPath = { key, value: process.env[key] };
		const next = extensionNodeChildEnv(process.env, true);
		const nextValue = next[key];
		if (nextValue !== undefined && nextValue !== process.env[key]) process.env[key] = nextValue;
	}
	let closed = false;
	return () => {
		if (closed) return;
		closed = true;
		toolchainDepth -= 1;
		if (toolchainDepth > 0 || !savedToolchainPath) return;
		const saved = savedToolchainPath;
		savedToolchainPath = undefined;
		if (saved.value === undefined) delete process.env[saved.key];
		else process.env[saved.key] = saved.value;
	};
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
	if (process.platform !== "win32") return "PATH";
	return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

function getExtensionNodeFallbackLauncherLocation(): LauncherLocation | undefined {
	const executablePath = process.execPath;
	if (!executablePath) return undefined;
	if (!isBunBinary) {
		// Only the private distribution owns its Node directory. Never inject a system or npm installation.
		const privateRuntime = getPrivateNodeRuntimeDir() ?? join(getPackageDir(), "../runtime");
		const expectedNode = join(privateRuntime, process.platform === "win32" ? "node.exe" : "bin/node");
		if (!isBundledNode || !pathsEqual(executablePath, expectedNode)) return undefined;
		return { directory: dirname(executablePath), executablePath, key: executablePath, prepared: true };
	}

	const binDir = getBinDir();
	const key = `${binDir}\0${executablePath}`;
	if (launcherLocation?.key === key) return launcherLocation;
	const executableKey = createHash("sha256")
		.update(`pi-extension-node-fallback-v${LAUNCHER_FORMAT_VERSION}\0${executablePath}\0${CLEAR_BUN_MODE_PRELOAD}`)
		.digest("hex")
		.slice(0, 16);
	launcherLocation = {
		key,
		directory: join(binDir, "extension-node-fallback", executableKey),
		executablePath,
		prepared: false,
	};
	return launcherLocation;
}

function prepareLauncherLocation(location: LauncherLocation): boolean {
	if (location.prepared) return true;
	try {
		const windowsLauncher = process.platform === "win32" ? readPackagedWindowsLauncher() : undefined;
		if (process.platform === "win32" && !windowsLauncher) return false;
		accessSync(location.executablePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
		const root = dirname(location.directory);
		if (!ensurePrivateDirectory(root) || !ensurePrivateDirectory(location.directory)) return false;
		if (process.platform === "win32" && windowsLauncher) {
			prepareWindowsLauncher(location, windowsLauncher);
		} else {
			const runtime = quotePosixShell(location.executablePath);
			const preload = quotePosixShell(CLEAR_BUN_MODE_PRELOAD);
			writeFileIfNeeded(join(location.directory, "auto-supervisor.mjs"), Buffer.from(autoSupervisorSource()), 0o600);
			writeFileIfNeeded(
				join(location.directory, "node"),
				Buffer.from(makePosixNodeLauncher(runtime, preload, location.directory)),
				0o700,
			);
			writeFileIfNeeded(
				join(location.directory, "npm"),
				Buffer.from(makePosixPackageLauncher(runtime, preload, `x --bun ${NPM_SPEC}`, "npm", location.directory)),
				0o700,
			);
			writeFileIfNeeded(
				join(location.directory, "npx"),
				Buffer.from(
					makePosixPackageLauncher(runtime, preload, `x --bun -p ${NPM_SPEC} npx`, "npx", location.directory),
				),
				0o700,
			);
			writeFileIfNeeded(
				join(location.directory, "corepack"),
				Buffer.from(
					makePosixPackageLauncher(runtime, preload, `x --bun ${COREPACK_SPEC}`, "corepack", location.directory),
				),
				0o700,
			);
		}
		location.prepared = true;
		return true;
	} catch {
		return false;
	}
}

// The Windows asset is a target-native executable copied into the private directory as `node.exe`.
// Sibling files name the Pi executable and the preload. npm/npx/corepack are cmd shims that call node.exe.
function prepareWindowsLauncher(location: { directory: string; executablePath: string }, launcher: Buffer): void {
	writeFileIfNeeded(join(location.directory, "node.exe"), launcher, 0o700);
	writeFileIfNeeded(
		join(location.directory, "pi-node-target.txt"),
		Buffer.from(location.executablePath, "utf8"),
		0o600,
	);
	writeFileIfNeeded(
		join(location.directory, "pi-node-preload.txt"),
		Buffer.from(CLEAR_BUN_MODE_PRELOAD, "utf8"),
		0o600,
	);
	writeFileIfNeeded(join(location.directory, "auto-supervisor.mjs"), Buffer.from(autoSupervisorSource()), 0o600);
	writeFileIfNeeded(join(location.directory, "npm.cmd"), Buffer.from(makeWindowsPackageCmd("npm", NPM_SPEC)), 0o700);
	writeFileIfNeeded(
		join(location.directory, "npx.cmd"),
		Buffer.from(makeWindowsPackageCmd("npx", NPM_SPEC, true)),
		0o700,
	);
	writeFileIfNeeded(
		join(location.directory, "corepack.cmd"),
		Buffer.from(makeWindowsPackageCmd("corepack", COREPACK_SPEC)),
		0o700,
	);
}

function readPackagedWindowsLauncher(): Buffer | undefined {
	if (process.arch !== "x64" && process.arch !== "arm64") return undefined;
	const assetPath = join(getPackageDir(), "extension-node-fallback", `win32-${process.arch}`, "node-launcher.exe");
	try {
		return readFileSync(assetPath);
	} catch {
		return undefined;
	}
}

function ensurePrivateDirectory(directory: string): boolean {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const stat = lstatSync(directory);
	if (!stat.isDirectory()) return false;
	if (process.getuid && stat.uid !== process.getuid()) return false;
	// Windows mode bits are not ACLs; the private user agent directory controls access there.
	if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
	return true;
}

function writeFileIfNeeded(path: string, content: Buffer, mode: 0o600 | 0o700): void {
	if (hasExpectedFileContent(path, content, mode)) return;
	const temporaryPath = join(dirname(path), `.node-${process.pid}-${randomUUID()}.tmp`);
	try {
		writeFileSync(temporaryPath, content, { flag: "wx", mode });
		chmodSync(temporaryPath, mode);
		try {
			renameSync(temporaryPath, path);
		} catch (error) {
			// A concurrent Pi process may have installed the same launcher first.
			if (!hasExpectedFileContent(path, content, mode)) throw error;
		}
	} finally {
		rmSync(temporaryPath, { force: true });
	}
}

function hasExpectedFileContent(path: string, content: Buffer, mode: 0o600 | 0o700): boolean {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile()) return false;
		if (process.platform !== "win32" && (stat.mode & 0o777) !== mode) return false;
		if (process.getuid && stat.uid !== process.getuid()) return false;
		return readFileSync(path).equals(content);
	} catch {
		return false;
	}
}

function shimPrefix(): string {
	return `${SHIM_ENV}=1 BUN_BE_BUN=1 exec`;
}

function shimIdentity(directory: string): string {
	// The supervisor skips this directory when it looks for a real node. The extension process
	// itself only has the directory on PATH, so the shim has to name itself.
	return `PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR=${quotePosixShell(directory)}`;
}

function autoDispatch(runtime: string, preload: string, command: string, directory: string): string {
	const supervisor = quotePosixShell(join(directory, "auto-supervisor.mjs"));
	return `if [ "\${PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE:-auto}" = auto ]; then
	${shimIdentity(directory)} PI_EXTENSION_NODE_PRELOAD=${preload} ${shimPrefix()} ${runtime} --preload ${preload} ${supervisor} ${command} "$@"
fi
`;
}

function makePosixNodeLauncher(runtime: string, preload: string, directory: string): string {
	return `#!/bin/sh
# Bun's own --version flag prints the Bun version. Node 24+ checks parse \`node --version\`,
# so those flags print Bun's Node-compatible process.version instead.
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then
	${shimIdentity(directory)} ${shimPrefix()} ${runtime} --preload ${preload} -p process.version
fi
# auto may rerun a fast Bun incompatibility on a real Node. bundled execs Bun directly.
# The supervisor path is absolute so a child whose PATH has no dirname still finds it.
${autoDispatch(runtime, preload, "node", directory)}# The preload removes Bun mode and process.versions.bun before extension code runs.
${shimIdentity(directory)} ${shimPrefix()} ${runtime} --preload ${preload} "$@"
`;
}

function makePosixPackageLauncher(
	runtime: string,
	preload: string,
	bunArgs: string,
	command: string,
	directory: string,
): string {
	return `#!/bin/sh
${autoDispatch(runtime, preload, command, directory)}# Real CLI on the bundled runtime. \`x --bun\` does not search for a separate Node.
# --preload must not precede x: Bun 1.4.5 then looks for a script named x.
${shimIdentity(directory)} ${shimPrefix()} ${runtime} ${bunArgs} "$@"
`;
}

function makeWindowsPackageCmd(command: string, spec: string, packageBin = false): string {
	const launch = packageBin ? `x --bun -p ${spec} ${command}` : `x --bun ${spec}`;
	// An unset mode means auto, as in the POSIX shims. setlocal keeps these variables out of a calling batch file.
	return `@echo off\r\nsetlocal\r\nfor %%I in ("%~dp0.") do set "PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR=%%~fI"\r\nset "PI_NODE_TOOLCHAIN_DISPATCH=%PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE%"\r\nif not defined PI_NODE_TOOLCHAIN_DISPATCH set "PI_NODE_TOOLCHAIN_DISPATCH=auto"\r\nif "%PI_NODE_TOOLCHAIN_DISPATCH%"=="auto" (\r\n  "%~dp0node.exe" "%~dp0auto-supervisor.mjs" ${command} %*\r\n) else (\r\n  "%~dp0node.exe" ${launch} %*\r\n)\r\n`;
}

function quotePosixShell(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}
