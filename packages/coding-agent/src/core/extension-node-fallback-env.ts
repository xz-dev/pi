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
import { getBinDir, getPackageDir, isBunBinary } from "../config.ts";
import { pathsEqual } from "../utils/paths.ts";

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

export type ExtensionNodeToolchainMode = "fork" | "system" | "off";

let configuredToolchainMode: ExtensionNodeToolchainMode = "fork";
let toolchainDepth = 0;
let savedToolchainPath: { key: string; value: string | undefined } | undefined;

/** Record the settings value. `PI_EXTENSION_NODE_TOOLCHAIN` overrides it for this process. */
export function setExtensionNodeToolchainMode(mode: ExtensionNodeToolchainMode): void {
	configuredToolchainMode = mode;
}

/** Effective placement: `fork` prepends, `system` appends, `off` injects nothing. */
export function extensionNodeToolchainMode(): ExtensionNodeToolchainMode {
	const override = process.env[TOOLCHAIN_MODE_ENV];
	if (override === "fork" || override === "system" || override === "off") return override;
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
 * `fork` (the default) prepends it so the shim wins over a system Node. `system` appends it,
 * restoring the previous "real Node wins" order. `off` and excluded children only remove the directory.
 */
export function extensionNodeChildEnv(env: NodeJS.ProcessEnv, allowed: boolean): NodeJS.ProcessEnv {
	if (!isBunBinary) return env;
	const location = getExtensionNodeFallbackLauncherLocation();
	if (!location) return env;

	const pathKey = getPathEnvKey(env);
	const pathValue = env[pathKey];
	const pathComponents = pathValue ? pathValue.split(delimiter) : [];
	const withoutLauncher = pathComponents.filter(
		(component) => component.length === 0 || !isAbsolute(component) || !pathsEqual(component, location.directory),
	);
	const mode = extensionNodeToolchainMode();
	const inject = allowed && mode !== "off";

	if (!inject) {
		if (withoutLauncher.length === pathComponents.length) return env;
		return { ...env, [pathKey]: withoutLauncher.join(delimiter) };
	}

	// A missing PATH uses the operating system's default search path. Replacing that with only
	// the toolchain directory would hide every other command, and would also bypass an explicit env scrub.
	if (pathValue === undefined || !prepareLauncherLocation(location)) return env;

	const nextPath =
		mode === "system"
			? [...withoutLauncher, location.directory].join(delimiter)
			: [location.directory, ...withoutLauncher].join(delimiter);
	if (nextPath === pathValue) return env;
	return { ...env, [pathKey]: nextPath };
}

/** Directory of the prepared toolchain, when this process is a compiled Pi binary. */
export function extensionNodeToolchainDirectory(): string | undefined {
	if (!isBunBinary) return undefined;
	return getExtensionNodeFallbackLauncherLocation()?.directory;
}

/**
 * Prepend the toolchain onto `process.env.PATH` for one attributed extension callback.
 * The returned function restores the previous value. Overlapping callbacks share one saved PATH.
 */
export function enterExtensionNodeToolchainPath(allowed: boolean): () => void {
	if (!allowed || !isBunBinary || extensionNodeToolchainMode() === "off") return () => {};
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
			writeFileIfNeeded(
				join(location.directory, "node"),
				Buffer.from(makePosixNodeLauncher(runtime, preload)),
				0o700,
			);
			writeFileIfNeeded(
				join(location.directory, "npm"),
				Buffer.from(makePosixPackageLauncher(runtime, preload, `x --bun ${NPM_SPEC}`)),
				0o700,
			);
			writeFileIfNeeded(
				join(location.directory, "npx"),
				Buffer.from(makePosixPackageLauncher(runtime, preload, `x --bun -p ${NPM_SPEC} npx`)),
				0o700,
			);
			writeFileIfNeeded(
				join(location.directory, "corepack"),
				Buffer.from(makePosixPackageLauncher(runtime, preload, `x --bun ${COREPACK_SPEC}`)),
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

function makePosixNodeLauncher(runtime: string, preload: string): string {
	return `#!/bin/sh
# Bun's own --version flag prints the Bun version. Node 24+ checks parse \`node --version\`,
# so those flags print Bun's Node-compatible process.version instead.
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then
	${shimPrefix()} ${runtime} --preload ${preload} -p process.version
fi
# The preload removes Bun mode and process.versions.bun before extension code runs.
${shimPrefix()} ${runtime} --preload ${preload} "$@"
`;
}

function makePosixPackageLauncher(runtime: string, preload: string, bunArgs: string): string {
	return `#!/bin/sh
# Real CLI on the bundled runtime. \`x --bun\` does not search for a separate Node.
${shimPrefix()} ${runtime} --preload ${preload} ${bunArgs} "$@"
`;
}

function makeWindowsPackageCmd(command: string, spec: string, packageBin = false): string {
	const launch = packageBin ? `x --bun -p ${spec} ${command}` : `x --bun ${spec}`;
	return `@echo off\r\n"%~dp0node.exe" ${launch} %*\r\n`;
}

function quotePosixShell(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}
