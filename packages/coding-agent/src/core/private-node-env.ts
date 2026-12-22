// Keep inherited Node settings for agent shells, not for Pi or its private runtime.
import { delimiter, isAbsolute, resolve } from "node:path";

export const privateNodeOptions = "--no-global-search-paths";
export const launcherExecutableKey = "PI_LAUNCHER_EXECUTABLE";
export const privateNodeRuntimeDirKey = "PI_PRIVATE_NODE_RUNTIME_DIR";

// The distribution launcher must move these before Node parses its environment or loads Pi's config.
export const nodeStartupKeys = [
	"NODE_OPTIONS",
	"NODE_PATH",
	"NODE_COMPILE_CACHE",
	"NODE_DISABLE_COMPILE_CACHE",
	"NODE_COMPILE_CACHE_PORTABLE",
	"NODE_ICU_DATA",
	"PI_PACKAGE_DIR",
];

const toolVariables = /^(?:NODE|NVM_BIN|NVM_INC|npm_(?:execpath|node_execpath|config_(?:prefix|node_options|node_gyp|nodedir)))$/i;

interface PrivateNodeState {
	shellValues: NodeJS.ProcessEnv;
	launcherExecutablePath?: string;
	privateNodeRuntimeDir?: string;
}

const STATE_SYMBOL = Symbol.for("pi.privateNodeEnv");

function getState(): PrivateNodeState {
	const g = globalThis as Record<symbol, PrivateNodeState | undefined>;
	let state = g[STATE_SYMBOL];
	if (!state) {
		state = { shellValues: {} };
		g[STATE_SYMBOL] = state;
	}
	return state;
}

function readAbsolutePathEnv(key: string): string | undefined {
	const raw = process.env[key]?.trim();
	if (!raw || !isAbsolute(raw)) return undefined;
	return resolve(raw);
}

/** Outer single-file launcher path recorded at startup for self-update and install-dir detection. */
export function getLauncherExecutablePath(): string | undefined {
	return getState().launcherExecutablePath ?? readAbsolutePathEnv(launcherExecutableKey);
}

/** Verified private Node runtime directory when stored separately from the Pi app bundle. */
export function getPrivateNodeRuntimeDir(): string | undefined {
	return getState().privateNodeRuntimeDir ?? readAbsolutePathEnv(privateNodeRuntimeDirKey);
}

/** Consume the launcher's handoff after procward re-exec and before loading any extensions. */
export function isolatePrivateNode(privateBin: string): void {
	const state = getState();
	state.launcherExecutablePath = readAbsolutePathEnv(launcherExecutableKey);
	state.privateNodeRuntimeDir = readAbsolutePathEnv(privateNodeRuntimeDirKey);
	delete process.env[launcherExecutableKey];
	delete process.env[privateNodeRuntimeDirKey];
	for (const key of nodeStartupKeys) {
		const saved = `PI_SHELL_NODE_${key}`;
		state.shellValues[key] = process.env[saved];
		delete process.env[saved];
	}
	// A child Pi can inherit the private toolchain's options, which do not belong in its agent shell.
	if (state.shellValues.NODE_OPTIONS === privateNodeOptions && process.env.PATH?.split(delimiter).includes(privateBin)) {
		state.shellValues.NODE_OPTIONS = undefined;
	}
	// npm scripts export their own executables and prefix. Keep registry, credentials and proxy configuration.
	for (const key of Object.keys(process.env)) {
		if (!toolVariables.test(key)) continue;
		state.shellValues[key] = process.env[key];
		delete process.env[key];
	}
}

/** Restore only the variables removed by the private launcher. Other install types have no handoff. */
export function restoreShellNodeEnv(env: NodeJS.ProcessEnv): void {
	const state = getState();
	delete env[launcherExecutableKey];
	delete env[privateNodeRuntimeDirKey];
	for (const [key, value] of Object.entries(state.shellValues)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
}
