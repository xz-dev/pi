import { extensionNodeChildEnv } from "../../core/extension-node-fallback-env.ts";
import type { McpServerEntry } from "./config.ts";

// Computed by Pi for this launch; never read this decision from a server's mcp.json config.
export type McpLaunchEntry = McpServerEntry & { nodeFallbackAllowed?: boolean };

export function mcpLaunchEntry(
	entry: McpServerEntry,
	allows: (name: string, registeringExtensionPath?: string) => boolean | undefined,
): McpLaunchEntry {
	if ("url" in entry.config) return entry;
	const nodeFallbackAllowed = allows(entry.name, entry.scope === "extension" ? entry.source : undefined);
	return nodeFallbackAllowed === undefined ? entry : { ...entry, nodeFallbackAllowed };
}

export function mcpStdioEnvironment(env: Record<string, string>, allowed: boolean | undefined) {
	if (allowed !== undefined) {
		const inherited = { ...process.env, ...env };
		const prepared = extensionNodeChildEnv(inherited, allowed);
		if (prepared !== inherited) return { env: prepared, inheritEnv: false };
	}
	// No injected path: let the transport inherit the live environment at spawn as usual.
	return { env };
}
