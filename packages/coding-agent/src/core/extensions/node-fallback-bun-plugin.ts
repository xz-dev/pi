/** Let Bun evaluate native ESM while routing attributed child-process imports to Pi's scoped binding. */

import { readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { createJiti } from "jiti";
import { canonicalizePath } from "../../utils/paths.ts";
import { cachedNativeModuleSource } from "./extension-compat-cache.ts";
import { extensionNodeFallbackChildProcess } from "./node-fallback-child-process.ts";
import { loadFallbackCommonJS } from "./node-fallback-commonjs.ts";
import { extensionNodeFallbackModule } from "./node-fallback-module.ts";
import { currentExtensionNodeFallbackOwner } from "./node-fallback-owner.ts";
import {
	EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE,
	EXTENSION_NODE_FALLBACK_MODULE_MODULE,
	extensionNodeFallbackLoaderOptions,
	nativeExtensionModuleSource,
} from "./node-fallback-transform.ts";

interface BunResolveArguments {
	path: string;
	importer?: string;
	namespace?: string;
}

interface BunLoadArguments {
	path: string;
}

interface BunPluginBuilder {
	onResolve(options: { filter: RegExp }, callback: (args: BunResolveArguments) => { path: string } | undefined): void;
	module(name: string, callback: () => { exports: Record<string, unknown>; loader: "object" }): void;
	onLoad(
		options: { filter: RegExp },
		callback: (
			args: BunLoadArguments,
		) =>
			| Promise<{ exports: Record<string, unknown>; loader: "object" } | { contents: string; loader: "js" }>
			| { exports: Record<string, unknown>; loader: "object" }
			| { contents: string; loader: "js" },
	): void;
}

interface BunRuntime {
	resolveSync(specifier: string, base: string): string;
	plugin(plugin: { name: string; setup(builder: BunPluginBuilder): void }): void;
}

declare const Bun: BunRuntime | undefined;

export interface ExtensionNodeFallbackBunPluginDependencies {
	createJiti: () => Promise<typeof createJiti>;
	virtualModules: () => Promise<Record<string, unknown>>;
}

const FALLBACK_MODULE_MARK = ".pi-node-fallback.";
const NATIVE_MODULE_MARK_PATTERN = /\.pi-node-fallback\.[cm]?js$/i;
const NATIVE_MODULE_EXTENSION_PATTERN = /\.[cm]?js$/i;

const verifiedArtifacts = new Set<string>();

/** The loader calls this only after the artifact bytes and rewrite rule match the private decision. */
export function registerVerifiedExtensionArtifact(path: string): void {
	verifiedArtifacts.add(canonicalizePath(path));
}

/** Drop registrations from the previous extension generation. The files stay on disk. */
export function clearVerifiedExtensionArtifacts(): void {
	verifiedArtifacts.clear();
}

function isVerifiedExtensionArtifact(path: string): boolean {
	return verifiedArtifacts.has(canonicalizePath(path));
}

let modulesRegistered = false;
let installed = false;
let installing: Promise<boolean> | undefined;
let fallbackJitiPromise: Promise<ReturnType<typeof createJiti>> | undefined;
let preparedJiti: ReturnType<typeof createJiti> | undefined;
const attributedImporters = new Set<string>();

function markedModulePath(path: string): string {
	return path.replace(/\.([cm]?js)$/i, `${FALLBACK_MODULE_MARK}$1`);
}

/**
 * A native addon is not JavaScript. jiti probes `addon.node.cjs` when `tryNative` is off.
 * Marking that probe makes `bindings` throw ENOENT on a path that was never written, instead of
 * trying the next candidate or letting Bun `dlopen` the real `.node` file.
 */
export function isNativeAddonProbe(specifier: string): boolean {
	const path = unmarkedModulePath((specifier.split("?")[0] ?? specifier).replaceAll("\\", "/"));
	// `addon.node`, jiti's `addon.node.cjs`, and jiti's `addon.node/index.cjs`.
	return /(?:^|\/)[^/]+\.node(?:\/|\.|$)/i.test(path);
}

function unmarkedModulePath(path: string): string {
	return path.replace(/\.pi-node-fallback\.([cm]?js)$/i, ".$1");
}

function moduleSpecifierPath(specifier: string, importer: string | undefined): string | undefined {
	if (specifier.startsWith("node:") || specifier.startsWith("data:")) return undefined;
	let path = specifier;
	if (path.startsWith("file:")) {
		try {
			path = fileURLToPath(path);
		} catch {
			return undefined;
		}
	}
	if (!isAbsolute(path)) {
		if (!importer || typeof Bun === "undefined") return undefined;
		try {
			const importerPath = importer.startsWith("file:") ? fileURLToPath(importer) : importer;
			path = Bun.resolveSync(specifier, dirname(unmarkedModulePath(importerPath)));
		} catch {
			// Normal Bun resolution reports the original error when this hook does not claim the specifier.
			return undefined;
		}
	}
	return canonicalizePath(path);
}

function nearestPackageIsModule(filename: string): boolean {
	let directory = dirname(filename);
	for (;;) {
		let manifestText: string;
		try {
			manifestText = readFileSync(join(directory, "package.json"), "utf8");
		} catch {
			const parent = dirname(directory);
			if (parent === directory) return false;
			directory = parent;
			continue;
		}
		try {
			return (JSON.parse(manifestText) as { type?: unknown }).type === "module";
		} catch {
			return false;
		}
	}
}

/**
 * Bun's object loader is an ES module. `require()` of it returns the namespace object unless a
 * `module.exports` export is set, and jiti then wraps that namespace in a proxy that cannot be
 * constructed (`ProxyObject is not a constructor`). The value here is already the live CommonJS
 * `module.exports`. Publishing it under that name is what makes Bun's `require()` return it.
 */
function objectLoaderExports(value: unknown): Record<string, unknown> {
	const exportsRecord: Record<string, unknown> = { default: value, "module.exports": value };
	if ((typeof value === "object" && value !== null) || typeof value === "function") {
		for (const key of Object.keys(value)) exportsRecord[key] = Reflect.get(value, key);
	}
	return exportsRecord;
}

async function fallbackJiti(
	dependencies: ExtensionNodeFallbackBunPluginDependencies,
): Promise<ReturnType<typeof createJiti>> {
	if (!fallbackJitiPromise) {
		fallbackJitiPromise = (async () => {
			const [createJitiImpl, hostVirtualModules] = await Promise.all([
				dependencies.createJiti(),
				dependencies.virtualModules(),
			]);
			const fallbackLoader = extensionNodeFallbackLoaderOptions();
			return createJitiImpl(import.meta.url, {
				moduleCache: false,
				// This evaluator is the only writer to its transform results. A filesystem cache key does
				// not include the child_process rewrite, so sharing jiti's default cache would corrupt either
				// this output or an untransformed host load of the same file.
				fsCache: false,
				tryNative: false,
				transformOptions: fallbackLoader.transformOptions,
				virtualModules: { ...hostVirtualModules, ...fallbackLoader.virtualModule },
			});
		})();
	}
	return fallbackJitiPromise;
}

/** Treat imports from this extension entry as attributed, including native `.js` graphs jiti does not transform. */
export function attributeExtensionNodeFallbackEntry(filename: string): void {
	attributedImporters.add(canonicalizePath(filename));
}

function importerIsAttributed(importer: string | undefined, hooked: Set<string>): boolean {
	if (!importer) return false;
	if (hooked.has(importer) || attributedImporters.has(importer)) return true;
	let path = importer;
	if (path.startsWith("file:")) {
		try {
			path = fileURLToPath(path);
		} catch {
			return false;
		}
	}
	path = unmarkedModulePath(path);
	const canonical = canonicalizePath(path);
	return hooked.has(path) || hooked.has(canonical) || attributedImporters.has(canonical);
}

function requirePreparedJiti(): ReturnType<typeof createJiti> {
	if (!preparedJiti) throw new Error("extension node fallback runtime is not prepared");
	return preparedJiti;
}

/**
 * Bind the child_process and module fallback objects. A bundle imports these names;
 * jiti reaches the same objects through its rewrite. The onResolve hook is separate.
 */
export function registerExtensionNodeFallbackVirtualModules(): void {
	if (modulesRegistered) return;
	if (typeof Bun === "undefined" || typeof Bun.plugin !== "function") return;
	modulesRegistered = true;
	Bun.plugin({
		name: "pi-extension-node-fallback-modules",
		setup(builder) {
			builder.module(EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE, () => ({
				exports: extensionNodeFallbackChildProcess,
				loader: "object",
			}));
			builder.module(EXTENSION_NODE_FALLBACK_MODULE_MODULE, () => ({
				exports: extensionNodeFallbackModule as unknown as Record<string, unknown>,
				loader: "object",
			}));
		},
	});
}

/**
 * Install Bun's public module hook once. The CommonJS loader is synchronous: Bun rejects
 * `require()` of a module whose onLoad returned a promise. Attribution comes from the extension
 * owner active when resolution starts, or from an importer already attributed to that load.
 */
export async function installExtensionNodeFallbackBunPlugin(
	dependencies: ExtensionNodeFallbackBunPluginDependencies,
): Promise<boolean> {
	if (installed) return true;
	if (!installing) {
		installing = installPreparedPlugin(dependencies);
	}
	return installing;
}

async function installPreparedPlugin(dependencies: ExtensionNodeFallbackBunPluginDependencies): Promise<boolean> {
	if (typeof Bun === "undefined" || typeof Bun.plugin !== "function") return false;
	preparedJiti = await fallbackJiti(dependencies);
	if (installed) return true;
	installed = true;
	registerExtensionNodeFallbackVirtualModules();
	Bun.plugin({
		name: "pi-extension-node-fallback",
		setup(builder) {
			const hooked = new Set<string>();
			let resolving = false;
			builder.onResolve({ filter: /.*/ }, (args) => {
				if (resolving || NATIVE_MODULE_MARK_PATTERN.test(args.path)) return undefined;
				if (isNativeAddonProbe(args.path)) return undefined;
				// Bun links static imports after the JS callback returns. The importing module still identifies this dependency.
				if (!currentExtensionNodeFallbackOwner() && !importerIsAttributed(args.importer, hooked)) return undefined;
				// resolveSync re-enters onResolve; let Bun resolve our own lookup normally.
				let resolvedPath: string | undefined;
				resolving = true;
				try {
					resolvedPath = moduleSpecifierPath(args.path, args.importer);
				} finally {
					resolving = false;
				}
				if (
					!resolvedPath ||
					isNativeAddonProbe(resolvedPath) ||
					!NATIVE_MODULE_EXTENSION_PATTERN.test(resolvedPath)
				)
					return undefined;
				if (isVerifiedExtensionArtifact(resolvedPath)) {
					// Keep the bundle in the attributed set so its external imports still follow the owner.
					// Do not register onLoad: that hook parses the file again.
					attributedImporters.add(resolvedPath);
					hooked.add(resolvedPath);
					return undefined;
				}
				const extension = extname(resolvedPath).toLowerCase();
				if (extension === ".mjs" || (extension === ".js" && nearestPackageIsModule(resolvedPath))) {
					// Use the original filename: redirecting to a new one would split the module cache and change import.meta.url.
					if (!hooked.has(resolvedPath)) {
						hooked.add(resolvedPath);
						const filter = new RegExp(`^${resolvedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
						builder.onLoad({ filter }, ({ path }) => {
							const source = readFileSync(path, "utf8");
							const contents = cachedNativeModuleSource("esm", path, source, () =>
								nativeExtensionModuleSource(requirePreparedJiti(), path, source),
							);
							return { contents, loader: "js" };
						});
					}
					return undefined;
				}
				const marked = markedModulePath(resolvedPath);
				hooked.add(resolvedPath);
				hooked.add(marked);
				return { path: marked };
			});
			builder.onLoad({ filter: NATIVE_MODULE_MARK_PATTERN }, (args) => {
				// Relative requires stay inside the CommonJS evaluator. Sending them back through this
				// object loader while it is still running makes Bun return the unfinished namespace:
				// on Windows the in-progress binding and the finished one are different path strings,
				// so a circular `require()` observed that namespace (`new Comparator(value)`).
				const filename = unmarkedModulePath(args.path);
				const evaluated = loadFallbackCommonJS(
					filename.startsWith("file:") ? fileURLToPath(filename) : filename,
					requirePreparedJiti(),
				);
				return { exports: objectLoaderExports(evaluated), loader: "object" };
			});
		},
	});
	return true;
}
