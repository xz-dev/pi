// Child environment for extensions that use Pi's bundled private Node.js runtime.
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { getPackageDir, isBundledNode } from "../config.ts";
import { pathsEqual } from "../utils/paths.ts";
import { getPrivateNodeRuntimeDir, privateNodeOptions } from "./private-node-env.ts";

const TOOLCHAIN_MODE_ENV = "PI_EXTENSION_NODE_TOOLCHAIN";

export type ExtensionNodeToolchainMode = "auto" | "bundled" | "system" | "off";

let configuredToolchainMode: ExtensionNodeToolchainMode = "auto";
let toolchainDepth = 0;
let savedToolchainPath: { key: string; value: string | undefined } | undefined;

/** Record the settings value. `PI_EXTENSION_NODE_TOOLCHAIN` overrides it for this process. */
export function setExtensionNodeToolchainMode(mode: ExtensionNodeToolchainMode): void {
	configuredToolchainMode = mode;
}

/** Effective mode. `auto` and `bundled` prepend the private runtime; `system` appends it; `off` injects nothing. */
export function extensionNodeToolchainMode(): ExtensionNodeToolchainMode {
	const override = process.env[TOOLCHAIN_MODE_ENV];
	if (override === "auto" || override === "bundled" || override === "system" || override === "off") return override;
	return configuredToolchainMode;
}

interface ToolchainLocation {
	directory: string;
	executablePath: string;
}

/**
 * Return `env` for an extension child, placing Pi's bundled private Node.js directory on PATH when allowed.
 * `auto` (the default) and `bundled` prepend it and set `NODE_OPTIONS=--no-global-search-paths`.
 * `system` appends the directory so a real Node on PATH wins. `off` and excluded children strip it.
 */
export function extensionNodeChildEnv(env: NodeJS.ProcessEnv, allowed: boolean): NodeJS.ProcessEnv {
	const location = getExtensionNodeToolchainLocation();
	if (!location) return env;

	const pathKey = getPathEnvKey(env);
	// POSIX searches /usr/bin:/bin when PATH is absent. Retain those tools without selecting a system Node.
	const pathValue = env[pathKey] ?? "/usr/bin:/bin";
	const pathComponents = pathValue ? pathValue.split(delimiter) : [];
	const withoutToolchain = pathComponents.filter(
		(component) => component.length === 0 || !isAbsolute(component) || !pathsEqual(component, location.directory),
	);
	const mode = extensionNodeToolchainMode();
	const inject = allowed && mode !== "off";
	if ((!inject || mode === "system") && env.NODE_OPTIONS === privateNodeOptions) {
		env = { ...env };
		delete env.NODE_OPTIONS;
	}

	if (!inject) {
		if (withoutToolchain.length === pathComponents.length) return env;
		return { ...env, [pathKey]: withoutToolchain.join(delimiter) };
	}

	const nextPath =
		mode === "system"
			? [...withoutToolchain, location.directory].join(delimiter)
			: [location.directory, ...withoutToolchain].join(delimiter);
	if (mode === "system") return { ...env, [pathKey]: nextPath };
	return { NODE_OPTIONS: privateNodeOptions, ...env, [pathKey]: nextPath };
}

/** Directory of the bundled private Node.js toolchain, when this process runs inside the private distribution. */
export function extensionNodeToolchainDirectory(): string | undefined {
	return getExtensionNodeToolchainLocation()?.directory;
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

function getExtensionNodeToolchainLocation(): ToolchainLocation | undefined {
	const executablePath = process.execPath;
	if (!executablePath || !isBundledNode) return undefined;
	// Only the private distribution owns its Node directory. Never inject a system or npm installation.
	const privateRuntime = getPrivateNodeRuntimeDir() ?? join(getPackageDir(), "../runtime");
	const expectedNode = join(privateRuntime, process.platform === "win32" ? "node.exe" : "bin/node");
	if (!pathsEqual(executablePath, expectedNode)) return undefined;
	return { directory: dirname(executablePath), executablePath };
}
