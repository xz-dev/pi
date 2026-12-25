import { mcpNamespace } from "@earendil-works/pi-mcp";

/**
 * Base extension defaults a distribution overrides with explicit properties when it builds
 * its settings defaults. The upstream default disables fallback; a distribution opts in.
 */
export const BASE_EXTENSION_DEFAULTS = {
	extensionNodeFallbackExclude: ["*"],
	extensionNodeToolchain: "auto",
} as const;

/** Whether a local MCP server may use bundled private Node.js toolchain for bare `node` subprocesses. */
export function allowsMcpNodeFallback(exclusions: readonly string[], serverName: string): boolean {
	if (exclusions.includes("*") || exclusions.includes("mcp:*")) {
		return false;
	}
	const namespace = mcpNamespace(serverName);
	return !exclusions.some((exclusion) => {
		if (!exclusion.startsWith("mcp:")) {
			return false;
		}
		return mcpNamespace(exclusion.slice("mcp:".length)) === namespace;
	});
}

/** Whether a package with this canonical package identity may use bundled private Node.js toolchain. */
export function allowsExtensionNodeFallback(exclusions: readonly string[], packageIdentity: string): boolean {
	return !exclusions.includes("*") && !exclusions.includes(packageIdentity);
}
