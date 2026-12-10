// Bun-native extension loader. Bun transpiles TypeScript and links CommonJS itself.
// Host SDK packages are bound as virtual modules. Extension source is not rewritten.

import { pathToFileURL } from "node:url";
import type { ExtensionNodeFallbackOwner } from "./node-fallback-owner.ts";
import { runWithExtensionNodeFallbackOwner } from "./node-fallback-owner.ts";
import type { ExtensionFactory } from "./types.ts";
import { VIRTUAL_MODULES } from "./virtual-modules.ts";

interface BunPluginBuilder {
	module(name: string, callback: () => { exports: Record<string, unknown>; loader: "object" }): void;
}

declare const Bun: { plugin(plugin: { name: string; setup(builder: BunPluginBuilder): void }): void } | undefined;

let registered = false;

function virtualModuleExports(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null) {
		return { default: value, "module.exports": value };
	}
	// Copy every string key. A module namespace's export names are own properties; `module.exports`
	// is what Bun's object loader returns from require(), so CommonJS callers receive the host namespace.
	const exportsRecord: Record<string, unknown> = { "module.exports": value };
	for (const key of Object.getOwnPropertyNames(value)) {
		if (key === "module.exports") continue;
		exportsRecord[key] = Reflect.get(value, key);
	}
	if (!Object.hasOwn(exportsRecord, "default")) exportsRecord.default = value;
	return exportsRecord;
}

/** The host's copy of a virtual SDK module, for singleton checks. */
export function hostExtensionModule(specifier: string): unknown {
	return VIRTUAL_MODULES[specifier];
}

/** Bind the host SDK once. Later imports of those specifiers skip node_modules. */
export function registerBunNativeExtensionModules(): void {
	if (registered) return;
	if (typeof Bun === "undefined" || typeof Bun.plugin !== "function") {
		throw new Error("bun-native extension loader requires Bun.plugin");
	}
	Bun.plugin({
		name: "pi-bun-native-extension-modules",
		setup(builder) {
			for (const [name, value] of Object.entries(VIRTUAL_MODULES)) {
				const exportsRecord = virtualModuleExports(value);
				builder.module(name, () => ({ exports: exportsRecord, loader: "object" }));
			}
		},
	});
	registered = true;
}

/** The extension factory from a native module namespace, including one CommonJS interop wrap. */
export function extensionFactoryFromNamespace(namespace: unknown): ExtensionFactory | undefined {
	// A loaded extension is an untrusted file. `typeof` only proves it is callable.
	if (typeof namespace === "function") return namespace as ExtensionFactory;
	if (typeof namespace !== "object" || namespace === null) return undefined;
	const record = namespace as Record<string, unknown>;
	if (typeof record.default === "function") return record.default as ExtensionFactory;
	if (typeof record.default === "object" && record.default !== null) {
		const nested = (record.default as Record<string, unknown>).default;
		if (typeof nested === "function") return nested as ExtensionFactory;
	}
	return undefined;
}

/** Import one extension with Bun and return its default factory. */
export async function loadWithBunNativeExtensionLoader(
	extensionPath: string,
	owner: ExtensionNodeFallbackOwner | undefined,
): Promise<ExtensionFactory | undefined> {
	registerBunNativeExtensionModules();
	const href = pathToFileURL(extensionPath).href;
	const loadModule = (): Promise<unknown> => import(href);
	const namespace = owner ? await runWithExtensionNodeFallbackOwner(owner, loadModule) : await loadModule();
	return extensionFactoryFromNamespace(namespace);
}
