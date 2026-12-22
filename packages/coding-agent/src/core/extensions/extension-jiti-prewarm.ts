/** Transpile an extension's static import graph into jiti's on-disk cache. Does not evaluate it. */

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, isBundledNode } from "../../config.ts";
import { extensionSourceSpecifiers } from "./extension-load-plan.ts";
import { isHostExtensionSpecifier } from "./extension-prebundle.ts";
import { EXTENSION_COMPAT_RULE_VERSION } from "./extension-startup-store.ts";
import { extensionNodeFallbackLoaderOptions } from "./node-fallback-transform.ts";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".mts", ".cts"]);

/** Prewarm and runtime must agree on the transform, but Bun and Node must never share entries. */
export function extensionJitiFsCacheDir(): string {
	if (isBundledNode)
		return `${getAgentDir()}/cache/extensions/node-${process.versions.node}/jiti-v${EXTENSION_COMPAT_RULE_VERSION}`;
	return `${getAgentDir()}/jiti-fs-cache/v${EXTENSION_COMPAT_RULE_VERSION}`;
}

function filePathFromResolved(resolved: string): string {
	return resolved.startsWith("file:") ? fileURLToPath(resolved) : resolved;
}

/**
 * Write jiti transforms for `entry` and the static files it reaches.
 * Uses `jiti/static` and `transform({ async: true })`, the same options the Bun loader's `import()` reads.
 */
export async function prewarmExtensionJiti(entry: string): Promise<{ files: number }> {
	const { createJiti } = await import("jiti/static");
	const jiti = createJiti(entry, {
		moduleCache: false,
		fsCache: extensionJitiFsCacheDir(),
		tryNative: false,
		interopDefault: true,
		transformOptions: extensionNodeFallbackLoaderOptions().transformOptions,
	});
	const pending = [entry];
	const seen = new Set<string>();
	let files = 0;
	while (pending.length > 0) {
		const filename = pending.pop();
		if (filename === undefined || seen.has(filename)) continue;
		seen.add(filename);
		if (!SOURCE_EXTENSIONS.has(extname(filename).toLowerCase())) continue;
		let source: string;
		try {
			if (!statSync(filename).isFile()) continue;
			source = readFileSync(filename, "utf8");
		} catch {
			continue;
		}
		// Match jiti.import: without TS parsing, fn<string | true>(x) becomes a comparison in the shared cache.
		jiti.transform({ filename, source, async: true, ts: /\.[cm]?tsx?$/.test(filename) });
		files += 1;
		for (const specifier of extensionSourceSpecifiers(source)) {
			if (specifier.startsWith("node:") || isHostExtensionSpecifier(specifier)) continue;
			let resolved: string;
			try {
				resolved = jiti.esmResolve(specifier, pathToFileURL(filename).href);
			} catch {
				continue;
			}
			const next = filePathFromResolved(resolved);
			if (!existsSync(next) || seen.has(next)) continue;
			pending.push(next);
		}
	}
	return { files };
}
