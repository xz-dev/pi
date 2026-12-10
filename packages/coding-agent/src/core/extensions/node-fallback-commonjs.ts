/** CommonJS evaluation for the extension Node fallback, with Node's live `module.exports`. */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { Jiti } from "jiti";
import { extensionNodeFallbackChildProcess } from "./node-fallback-child-process.ts";
import { extensionNodeFallbackModule } from "./node-fallback-module.ts";
import {
	EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE,
	EXTENSION_NODE_FALLBACK_MODULE_MODULE,
	nativeExtensionModuleSource,
} from "./node-fallback-transform.ts";

interface CommonJsRecord {
	module: { exports: unknown };
}

const FILE_EXTENSIONS = [".js", ".json", ".node"];
const builtins = new Set(builtinModules);
const records = new Map<string, CommonJsRecord>();

/**
 * One cache key for every spelling of a file. Windows paths that differ by slash direction or
 * letter case are the same module; a case-sensitive `Map` would otherwise evaluate the cycle twice
 * and hand one side Bun's unfinished module namespace.
 */
function cacheKey(filename: string): string {
	let path = filename;
	if (path.startsWith("file:")) {
		try {
			path = fileURLToPath(path);
		} catch {
			// Keep a specifier that is not a file URL; the lookup still has to be stable.
		}
	}
	if (path.startsWith("\\\\?\\")) path = path.slice(4);
	try {
		path = realpathSync(path);
	} catch {
		if (process.platform === "win32") path = path.replaceAll("/", "\\");
	}
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function isBuiltin(specifier: string): boolean {
	if (specifier.startsWith("node:")) return builtins.has(specifier.slice("node:".length));
	return builtins.has(specifier);
}

function fileKind(path: string): "file" | "dir" | undefined {
	try {
		const stat = statSync(path);
		if (stat.isFile()) return "file";
		if (stat.isDirectory()) return "dir";
	} catch {
		return undefined;
	}
	return undefined;
}

function findFile(candidate: string): string | undefined {
	if (fileKind(candidate) === "file") return candidate;
	for (const extension of FILE_EXTENSIONS) {
		if (fileKind(candidate + extension) === "file") return candidate + extension;
	}
	if (fileKind(candidate) === "dir") return resolveDirectory(candidate);
	return undefined;
}

function resolveDirectory(directory: string): string | undefined {
	const manifest = resolve(directory, "package.json");
	if (fileKind(manifest) === "file") {
		try {
			const main = (JSON.parse(readFileSync(manifest, "utf8")) as { main?: unknown }).main;
			if (typeof main === "string" && main.length > 0) {
				const mainPath = resolve(directory, main);
				// `main: "."` is this directory; searching it again would recurse.
				if (mainPath !== directory) {
					const resolved = findFile(mainPath);
					if (resolved) return resolved;
				}
			}
		} catch {
			// A package.json that is not JSON falls through to index.js, as a missing main would.
		}
	}
	for (const index of ["index.js", "index.json", "index.node"]) {
		const candidate = resolve(directory, index);
		if (fileKind(candidate) === "file") return candidate;
	}
	return undefined;
}

function cannotFind(specifier: string, parent: string): Error {
	const error = new Error(`Cannot find module '${specifier}'\nRequire stack:\n- ${parent}`);
	(error as NodeJS.ErrnoException).code = "MODULE_NOT_FOUND";
	return error;
}

function resolveRequest(parent: string, specifier: string): string {
	let candidate: string;
	if (specifier.startsWith("file:")) candidate = fileURLToPath(specifier);
	else if (isAbsolute(specifier)) candidate = specifier;
	else candidate = resolve(dirname(parent), specifier);
	const found = findFile(candidate);
	if (!found) throw cannotFind(specifier, parent);
	return realpathSync(found);
}

function prepareSource(source: string, filename: string, jiti: Jiti): string {
	if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
	if (source.startsWith("#!")) source = source.replace(/^#!.*/, "//");
	// The same heuristic as the ESM loader: only pay for a parse when a specifier might need rewriting.
	if (source.includes("child_process") || source.includes("module") || source.includes("\\")) {
		return nativeExtensionModuleSource(jiti, filename, source);
	}
	return source;
}

function requireFrom(parent: string, specifier: string, jiti: Jiti): unknown {
	if (specifier === EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE) return extensionNodeFallbackChildProcess;
	if (specifier === EXTENSION_NODE_FALLBACK_MODULE_MODULE) return extensionNodeFallbackModule;
	if (isBuiltin(specifier)) return createRequire(parent)(specifier);
	if (specifier.startsWith(".") || isAbsolute(specifier) || specifier.startsWith("file:")) {
		const resolved = resolveRequest(parent, specifier);
		const extension = extname(resolved).toLowerCase();
		if (extension === ".json") return loadJson(resolved);
		if (extension === ".node" || extension === ".mjs") return createRequire(parent)(resolved);
		return loadFallbackCommonJS(resolved, jiti);
	}
	return createRequire(parent)(specifier);
}

function loadJson(filename: string): unknown {
	const key = cacheKey(filename);
	const existing = records.get(key);
	if (existing) return existing.module.exports;
	const value = JSON.parse(readFileSync(filename, "utf8")) as unknown;
	records.set(key, { module: { exports: value } });
	return value;
}

function makeRequire(parent: string, jiti: Jiti): (specifier: string) => unknown {
	const requireFunction = (specifier: string) => requireFrom(parent, specifier, jiti);
	const resolve = (specifier: string) => {
		if (specifier.startsWith(".") || isAbsolute(specifier) || specifier.startsWith("file:")) {
			return resolveRequest(parent, specifier);
		}
		return createRequire(parent).resolve(specifier);
	};
	return Object.assign(requireFunction, { resolve });
}

/**
 * Load a CommonJS file, returning its `module.exports`. A circular `require()` sees that value as
 * it stands, including a class assigned with `module.exports = Class` before the cycle, and both
 * spellings of the path share one record.
 */
export function loadFallbackCommonJS(filename: string, jiti: Jiti): unknown {
	const key = cacheKey(filename);
	const existing = records.get(key);
	if (existing) return existing.module.exports;
	const canonical = realpathSync(filename.startsWith("file:") ? fileURLToPath(filename) : filename);
	const record: CommonJsRecord = { module: { exports: {} } };
	records.set(key, record);
	try {
		const source = prepareSource(readFileSync(canonical, "utf8"), canonical, jiti);
		// biome-ignore lint/style/useTemplate: the file text is data; a template literal would interpret ${} inside it
		const wrapped = "(function (exports, require, module, __filename, __dirname) { " + source + "\n})";
		const compiled = vm.runInThisContext(wrapped, { filename: canonical }) as (
			exports: unknown,
			require: (specifier: string) => unknown,
			module: { exports: unknown },
			filename: string,
			dirname: string,
		) => void;
		compiled(record.module.exports, makeRequire(canonical, jiti), record.module, canonical, dirname(canonical));
	} catch (error) {
		records.delete(key);
		throw error;
	}
	return record.module.exports;
}
