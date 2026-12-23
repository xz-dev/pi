// Launcher handoff state shared by the bootstrap-reachable config and the private Node runtime.
// Kept outside src/core so the CLI bootstrap can resolve the launcher path before the procward
// ownership decision without loading application modules.
import { isAbsolute, resolve } from "node:path";

export const launcherExecutableKey = "PI_LAUNCHER_EXECUTABLE";
export const privateNodeRuntimeDirKey = "PI_PRIVATE_NODE_RUNTIME_DIR";

export interface PrivateNodeState {
	shellValues: NodeJS.ProcessEnv;
	launcherExecutablePath?: string;
	privateNodeRuntimeDir?: string;
}

const STATE_SYMBOL = Symbol.for("pi.privateNodeEnv");

export function getPrivateNodeState(): PrivateNodeState {
	const g = globalThis as Record<symbol, PrivateNodeState | undefined>;
	let state = g[STATE_SYMBOL];
	if (!state) {
		state = { shellValues: {} };
		g[STATE_SYMBOL] = state;
	}
	return state;
}

export function readAbsolutePathEnv(key: string): string | undefined {
	const raw = process.env[key]?.trim();
	if (!raw || !isAbsolute(raw)) return undefined;
	return resolve(raw);
}

/** Outer single-file launcher path recorded at startup for self-update and install-dir detection. */
export function getLauncherExecutablePath(): string | undefined {
	return getPrivateNodeState().launcherExecutablePath ?? readAbsolutePathEnv(launcherExecutableKey);
}

/** Verified private Node runtime directory when stored separately from the Pi app bundle. */
export function getPrivateNodeRuntimeDir(): string | undefined {
	return getPrivateNodeState().privateNodeRuntimeDir ?? readAbsolutePathEnv(privateNodeRuntimeDirKey);
}
