// Keep inherited Node settings for agent shells, not for Pi or its private runtime.
import { delimiter } from "node:path";

export const privateNodeOptions = "--no-global-search-paths";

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
const shellValues: NodeJS.ProcessEnv = {};

/** Consume the launcher's handoff after procward re-exec and before loading any extensions. */
export function isolatePrivateNode(privateBin: string): void {
	for (const key of nodeStartupKeys) {
		const saved = `PI_SHELL_NODE_${key}`;
		shellValues[key] = process.env[saved];
		delete process.env[saved];
	}
	// A child Pi can inherit the private toolchain's options, which do not belong in its agent shell.
	if (shellValues.NODE_OPTIONS === privateNodeOptions && process.env.PATH?.split(delimiter).includes(privateBin)) {
		shellValues.NODE_OPTIONS = undefined;
	}
	// npm scripts export their own executables and prefix. Keep registry, credentials and proxy configuration.
	for (const key of Object.keys(process.env)) {
		if (!toolVariables.test(key)) continue;
		shellValues[key] = process.env[key];
		delete process.env[key];
	}
}

/** Restore only the variables removed by the private launcher. Other install types have no handoff. */
export function restoreShellNodeEnv(env: NodeJS.ProcessEnv): void {
	for (const [key, value] of Object.entries(shellValues)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
}
