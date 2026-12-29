/** Disk cache of a finished native ESM/CJS rewrite, including "no rewrite". Not jiti's fs cache. */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.ts";
import { canonicalizePath } from "../../utils/paths.ts";
import { countCompatParse } from "./extension-startup-diagnostics.ts";
import { EXTENSION_COMPAT_RULE_VERSION } from "./extension-startup-store.ts";

interface CompatRecord {
	result: "identity" | "text";
	text?: string;
}

function cacheDir(): string {
	return join(getAgentDir(), "extension-startup", "compat", `v${EXTENSION_COMPAT_RULE_VERSION}`);
}

function cacheKey(filename: string, source: string, kind: "esm" | "cjs"): string {
	const digest = createHash("sha256")
		.update(kind)
		.update("\0")
		.update(String(EXTENSION_COMPAT_RULE_VERSION))
		.update("\0")
		.update(canonicalizePath(filename))
		.update("\0")
		.update(source)
		.digest("hex");
	return digest;
}

function readRecord(filename: string, source: string, kind: "esm" | "cjs"): string | undefined {
	try {
		const parsed = JSON.parse(
			readFileSync(join(cacheDir(), cacheKey(filename, source, kind)), "utf8"),
		) as CompatRecord;
		if (parsed.result === "identity") return source;
		if (parsed.result === "text" && typeof parsed.text === "string") return parsed.text;
	} catch {
		return undefined;
	}
	return undefined;
}

function writeRecord(filename: string, source: string, kind: "esm" | "cjs", output: string): void {
	const record: CompatRecord = output === source ? { result: "identity" } : { result: "text", text: output };
	try {
		mkdirSync(cacheDir(), { recursive: true });
		writeFileSync(join(cacheDir(), cacheKey(filename, source, kind)), `${JSON.stringify(record)}\n`);
	} catch {
		// A cache that cannot be written still returns the rewrite for this process.
	}
}

/**
 * Final module text for one native rewrite. A hit does not parse. The jiti filesystem cache stays off,
 * because a hit inside `jiti.transform` would skip the visitor that records specifier ranges.
 */
export function cachedNativeModuleSource(
	kind: "esm" | "cjs",
	filename: string,
	source: string,
	rewrite: () => string,
): string {
	const hit = readRecord(filename, source, kind);
	if (hit !== undefined) return hit;
	// A negative filter only. A comment between tokens or an escape in a possible name
	// must reach Babel, which decides whether this is an import and whether it is shadowed.
	const needsParse =
		/(?:import|from|require|jitiImport|\\u[\w{}]+)[\s()]*(?:\/[*/]|<!--|-->|["'](?:[a-z_:]*\\|(?:node:)?(?:child_process|module)["']))/.test(
			source,
		);
	const output = needsParse ? rewrite() : source;
	if (needsParse) countCompatParse();
	writeRecord(filename, source, kind, output);
	return output;
}
