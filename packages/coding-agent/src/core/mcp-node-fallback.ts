import type { ExtensionAPI } from "./extensions/types.ts";

// A server registered by a plugin can reconnect long after that plugin's callback has returned.
// Keep the lookup with this runtime's API, not the current async caller or a process-wide settings list.
const policies = new WeakMap<ExtensionAPI, (serverName: string, registeringExtensionPath?: string) => boolean>();

export function setMcpNodeFallbackPolicy(
	api: ExtensionAPI,
	policy: (serverName: string, registeringExtensionPath?: string) => boolean,
): void {
	policies.set(api, policy);
}

export function mcpNodeFallbackAllowed(
	api: ExtensionAPI,
	serverName: string,
	registeringExtensionPath?: string,
): boolean | undefined {
	return policies.get(api)?.(serverName, registeringExtensionPath);
}
