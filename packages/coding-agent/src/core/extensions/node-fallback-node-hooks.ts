/** Node counterpart of the Bun fallback plugin: native JS graphs that jiti loads without transforming. */

import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "../../config.ts";
import { canonicalizePath, isPathWithin } from "../../utils/paths.ts";
import { cachedNativeModuleSource } from "./extension-compat-cache.ts";
import { extensionNodeFallbackChildProcess } from "./node-fallback-child-process.ts";
import { extensionNodeFallbackModule } from "./node-fallback-module.ts";
import { currentExtensionNodeFallbackOwner } from "./node-fallback-owner.ts";
import {
	EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE,
	EXTENSION_NODE_FALLBACK_MODULE_MODULE,
	nativeExtensionModuleSource,
} from "./node-fallback-transform.ts";

const SHIM_SCHEME = "pi-extension-node-fallback:";
const HOST_SDK_SCHEME = "pi-host-sdk:";
const NATIVE_MODULE_EXTENSION_PATTERN = /\.[cm]?js$/i;

const CHILD_PROCESS_EXPORTS = [
	"_forkChild",
	"ChildProcess",
	"exec",
	"execFile",
	"execFileSync",
	"execSync",
	"fork",
	"spawn",
	"spawnSync",
];

type ShimKind = "child-process" | "module";

function shimTarget(specifier: string): ShimKind | undefined {
	if (specifier === EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE) return "child-process";
	if (specifier === EXTENSION_NODE_FALLBACK_MODULE_MODULE) return "module";
	return undefined;
}

function _shimObject(kind: ShimKind): Record<string, unknown> {
	return kind === "child-process" ? extensionNodeFallbackChildProcess : extensionNodeFallbackModule;
}

/** ESM shim text whose named exports mirror the scoped binding. */
function esmShimSource(kind: ShimKind): string {
	const names = kind === "child-process" ? CHILD_PROCESS_EXPORTS : Object.keys(extensionNodeFallbackModule);
	const lines = [
		`const binding = globalThis[Symbol.for("pi.extensionNodeFallbackShims")][${JSON.stringify(kind)}];`,
		"export default binding;",
	];
	for (const name of names) {
		if (!/^[$A-Z_a-z][$\w]*$/.test(name) || name === "default") continue;
		lines.push(`export const ${name} = binding[${JSON.stringify(name)}];`);
	}
	return `${lines.join("\n")}\n`;
}

let installed: Promise<void> | undefined;

/**
 * jiti hands plain `.cjs`, CommonJS `.js` and asynchronously imported `.mjs` files to Node unchanged,
 * so their `child_process` imports bypass the jiti rewrite. Bun covers the same files with its plugin.
 * Node's synchronous hooks rewrite those files only while an extension load or callback owns them.
 */
export function installExtensionNodeFallbackNodeHooks(): Promise<void> {
	installed ??= install();
	return installed;
}

async function install(): Promise<void> {
	const globals = globalThis as Record<symbol, unknown>;
	globals[Symbol.for("pi.hostSdkVirtualModules")] = (await import("./virtual-modules.ts")).VIRTUAL_MODULES;
	globals[Symbol.for("pi.extensionNodeFallbackShims")] = {
		"child-process": extensionNodeFallbackChildProcess,
		module: extensionNodeFallbackModule,
	};
	const { createJiti } = await import("./jiti-static-loader.ts");
	const fallbackLoader = (await import("./node-fallback-transform.ts")).extensionNodeFallbackLoaderOptions();
	const jiti: ReturnType<typeof createJiti> = createJiti(import.meta.url, {
		moduleCache: false,
		fsCache: false,
		transformOptions: fallbackLoader.transformOptions,
	});
	// Files reached from an attributed native module stay attributed for their own dependencies.
	const attributed = new Set<string>();
	let rewriting = false;

	const filePath = (url: string | undefined): string | undefined => {
		if (!url?.startsWith("file:")) return undefined;
		try {
			return canonicalizePath(fileURLToPath(url));
		} catch {
			return undefined;
		}
	};

	// Native dynamic import("@earendil-works/pi-coding-agent") from an extension bypasses jiti's
	// virtual modules. Serve the same host SDK objects, keeping identity with static imports.
	const hostSdk = (await import("./virtual-modules.ts")).VIRTUAL_MODULES;
	const identifier = /^[$A-Z_a-z][$\w]*$/;

	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (Object.hasOwn(hostSdk, specifier)) {
				const commonjs = context.conditions.includes("require");
				return {
					url: HOST_SDK_SCHEME + encodeURIComponent(specifier) + (commonjs ? "?cjs" : "?esm"),
					shortCircuit: true,
				};
			}
			const shim = shimTarget(specifier);
			if (shim) {
				const commonjs = context.conditions.includes("require");
				return { url: `${SHIM_SCHEME}${shim}${commonjs ? ".cjs" : ".mjs"}`, shortCircuit: true };
			}
			const resolved = nextResolve(specifier, context);
			const parent = filePath(context.parentURL);
			// Pi's own lazily imported chunks load while an extension owns the context. They are host code,
			// never extension dependencies, and must keep their original module bindings.
			const target = filePath(resolved.url);
			const hostRoot = canonicalizePath(getPackageDir());
			if (target !== undefined && isPathWithin(hostRoot, target)) return resolved;
			if (
				!rewriting &&
				resolved.url.startsWith("file:") &&
				NATIVE_MODULE_EXTENSION_PATTERN.test(resolved.url.split("?")[0] ?? "") &&
				(currentExtensionNodeFallbackOwner() !== undefined || (parent !== undefined && attributed.has(parent)))
			) {
				const path = filePath(resolved.url);
				if (path) attributed.add(path);
			}
			return resolved;
		},
		load(url, context, nextLoad) {
			if (url.startsWith(HOST_SDK_SCHEME)) {
				const [encoded, kind] = url.slice(HOST_SDK_SCHEME.length).split("?");
				const key = decodeURIComponent(encoded ?? "");
				const access = `globalThis[Symbol.for("pi.hostSdkVirtualModules")][${JSON.stringify(key)}]`;
				if (kind === "cjs")
					return { format: "commonjs", source: `module.exports = ${access};\n`, shortCircuit: true };
				const value = hostSdk[key];
				const names =
					value !== null && (typeof value === "object" || typeof value === "function")
						? Object.keys(value).filter((name) => identifier.test(name) && name !== "default")
						: [];
				const source = [
					`const sdk = ${access};`,
					"export default sdk;",
					...names.map((name) => `export const ${name} = sdk[${JSON.stringify(name)}];`),
					"",
				].join("\n");
				return { format: "module", source, shortCircuit: true };
			}
			if (url.startsWith(SHIM_SCHEME)) {
				const commonjs = url.endsWith(".cjs");
				const kind = url.slice(SHIM_SCHEME.length).replace(/\.[cm]js$/, "") as ShimKind;
				if (commonjs) {
					// CommonJS consumers receive the scoped binding object itself.
					return {
						format: "commonjs",
						source: `module.exports = globalThis[Symbol.for("pi.extensionNodeFallbackShims")][${JSON.stringify(kind)}];\n`,
						shortCircuit: true,
					};
				}
				return { format: "module", source: esmShimSource(kind), shortCircuit: true };
			}
			const loaded = nextLoad(url, context);
			const path = filePath(url);
			if (rewriting || !path || !attributed.has(path) || loaded.source == null) return loaded;
			// Node may leave format unset for an attributed JS file. Infer only the cache key, not Node's format.
			const format = loaded.format ?? context.format;
			if (format != null && format !== "commonjs" && format !== "module") return loaded;
			const kind = format === "module" || (format == null && path.endsWith(".mjs")) ? "esm" : "cjs";
			const source =
				typeof loaded.source === "string"
					? loaded.source
					: Buffer.from(loaded.source as Uint8Array).toString("utf8");
			rewriting = true;
			try {
				const contents = cachedNativeModuleSource(kind, path, source, () =>
					nativeExtensionModuleSource(jiti, path, source),
				);
				return { ...loaded, source: contents };
			} catch {
				return loaded;
			} finally {
				rewriting = false;
			}
		},
	});
}
