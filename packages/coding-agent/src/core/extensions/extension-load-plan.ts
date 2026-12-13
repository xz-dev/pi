/** Recorded choice of how each installed extension entry is loaded, and the scan that chooses it. */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { canonicalizePath } from "../../utils/paths.ts";
import { readPiManifest } from "../pi-manifest.ts";

export const EXTENSION_LOAD_PLAN_FILE = ".pi-extension-load.json";
export const EXTENSION_LOAD_PLAN_VERSION = 1;

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".mts", ".cts"];
const TRACE_KEY = "__piExtensionLoad";

export interface ExtensionLoadPlanEntry {
	entry: string;
	choice: "bundle" | "jiti";
	reason: string;
	bundle?: string;
}

export interface ExtensionLoadPlan {
	version: 1;
	revision?: string;
	entries: ExtensionLoadPlanEntry[];
}

export interface ExtensionLoadTrace {
	choice: "bundle" | "jiti";
	reason: string;
	entry: string;
}

export interface PrepareInstalledExtensionOptions {
	/** Package version or git commit. An unchanged revision is not bundled again. */
	revision?: string;
	/** Skip the jiti transform pass. The default writes the shared cache. */
	prewarm?: "skip";
}

/** Quoted import and require specifiers in one source file. */
export function extensionSourceSpecifiers(source: string): string[] {
	const found: string[] = [];
	const patterns = [
		/\bfrom\s*["']([^"']+)["']/g,
		/\bimport\s*["']([^"']+)["']/g,
		/\brequire\(\s*["']([^"']+)["']\)/g,
		/\bimport\(\s*["']([^"']+)["']\)/g,
	];
	for (const pattern of patterns) {
		for (const match of source.matchAll(pattern)) {
			const specifier = match[1];
			if (specifier) found.push(specifier);
		}
	}
	return found;
}

function hasVariableImport(source: string): boolean {
	return /\bimport\s*\(\s*[^"'`\s]/.test(source);
}

function hasDynamicChildProcess(source: string): boolean {
	const withoutStatic = source
		.replace(/\bfrom\s*["'](?:node:)?child_process["']/g, "")
		.replace(/\bimport\s*["'](?:node:)?child_process["']/g, "")
		.replace(/\brequire\(\s*["'](?:node:)?child_process["']\s*\)/g, "")
		.replace(/\bimport\(\s*["'](?:node:)?child_process["']\s*\)/g, "")
		.replace(/\bfrom\s*["'](?:node:)?module["']/g, "")
		.replace(/\bimport\s*["'](?:node:)?module["']/g, "")
		.replace(/\brequire\(\s*["'](?:node:)?module["']\s*\)/g, "");
	return /["'](?:node:)?child_process["']/.test(withoutStatic);
}

function isRelativeSpecifier(specifier: string): boolean {
	return specifier.startsWith("./") || specifier.startsWith("../");
}

function isDependencyPath(filename: string): boolean {
	return filename.split(sep).includes("node_modules");
}

function resolveLocalFile(fromFile: string, specifier: string): string | undefined {
	const base = resolve(dirname(fromFile), specifier);
	const candidates = [
		base,
		...SOURCE_EXTENSIONS.map((extension) => base + extension),
		...SOURCE_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
	];
	for (const candidate of candidates) {
		try {
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// Try the next candidate.
		}
	}
	return undefined;
}

/**
 * Why this entry cannot be bundled, from its own files and relative local imports.
 * Dependencies are not scanned: a dependency that needs jiti fails at runtime and falls back.
 */
export function extensionBundleBlock(entry: string): string | undefined {
	const pending = [entry];
	const seen = new Set<string>();
	let variableImport = false;
	let dynamicChildProcess = false;
	while (pending.length > 0) {
		const filename = pending.pop();
		if (filename === undefined || seen.has(filename) || isDependencyPath(filename)) continue;
		seen.add(filename);
		let source: string;
		try {
			source = readFileSync(filename, "utf8");
		} catch {
			continue;
		}
		if (hasVariableImport(source)) variableImport = true;
		if (hasDynamicChildProcess(source)) dynamicChildProcess = true;
		for (const specifier of extensionSourceSpecifiers(source)) {
			if (!isRelativeSpecifier(specifier)) continue;
			const next = resolveLocalFile(filename, specifier);
			if (next) pending.push(next);
		}
	}
	const reasons: string[] = [];
	if (variableImport) reasons.push("variable import() in the extension's own source");
	if (dynamicChildProcess) reasons.push("extension source loads child_process from a computed specifier");
	return reasons.length > 0 ? reasons.join("; ") : undefined;
}

function planPath(root: string, filename: string): string {
	return relative(root, filename).split(sep).join("/");
}

function extensionEntries(root: string): string[] {
	const manifestPath = join(root, "package.json");
	if (existsSync(manifestPath)) {
		const manifest = readPiManifest(manifestPath);
		if (manifest?.extensions?.length) {
			const entries = manifest.extensions.map((entry) => resolve(root, entry)).filter((entry) => existsSync(entry));
			if (entries.length > 0) return entries;
		}
	}
	for (const name of ["index.ts", "index.tsx", "index.js", "index.mjs"]) {
		const candidate = join(root, name);
		if (existsSync(candidate)) return [candidate];
	}
	return [];
}

function isPlanEntry(value: unknown): value is ExtensionLoadPlanEntry {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	if (record.choice !== "bundle" && record.choice !== "jiti") return false;
	if (typeof record.entry !== "string" || typeof record.reason !== "string") return false;
	return record.bundle === undefined || typeof record.bundle === "string";
}

/** Read a plan file. Invalid JSON is ignored so runtime falls back to jiti. */
export function readExtensionLoadPlan(root: string): ExtensionLoadPlan | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(root, EXTENSION_LOAD_PLAN_FILE), "utf8"));
	} catch {
		return undefined;
	}
	// Wire file written by an older or partial install.
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.version !== EXTENSION_LOAD_PLAN_VERSION || !Array.isArray(record.entries)) return undefined;
	if (!record.entries.every(isPlanEntry)) return undefined;
	const plan: ExtensionLoadPlan = { version: 1, entries: record.entries };
	if (typeof record.revision === "string") plan.revision = record.revision;
	return plan;
}

function writeExtensionLoadPlan(root: string, plan: ExtensionLoadPlan): void {
	writeFileSync(join(root, EXTENSION_LOAD_PLAN_FILE), `${JSON.stringify(plan, null, 2)}\n`);
}

function bundlesExist(root: string, plan: ExtensionLoadPlan): boolean {
	return plan.entries.every(
		(entry) => entry.choice !== "bundle" || (entry.bundle !== undefined && existsSync(join(root, entry.bundle))),
	);
}

function planIsCurrent(root: string, plan: ExtensionLoadPlan, revision: string | undefined): boolean {
	if (!revision || plan.revision !== revision) return false;
	if (plan.entries.some((entry) => entry.reason.startsWith("Bun.build is not available"))) return false;
	return bundlesExist(root, plan);
}

function retireUnusedBundles(root: string, previous: ExtensionLoadPlan | undefined, next: ExtensionLoadPlan): void {
	const keep = new Set(next.entries.map((entry) => entry.bundle).filter((bundle) => bundle !== undefined));
	for (const entry of previous?.entries ?? []) {
		if (!entry.bundle || keep.has(entry.bundle)) continue;
		rmSync(join(root, entry.bundle), { force: true });
	}
	const bundleDir = join(root, ".pi-bundles");
	if (!existsSync(bundleDir)) return;
	let names: string[] = [];
	try {
		names = readdirSync(bundleDir);
	} catch {
		return;
	}
	if (names.length === 0) rmSync(bundleDir, { recursive: true, force: true });
}

export interface ResolvedExtensionLoadPlan {
	root: string;
	entry: ExtensionLoadPlanEntry;
	bundlePath?: string;
	/** Revision recorded when the plan was written. Absent when the plan has no revision. */
	revision?: string;
}

const LOCKFILE_NAMES = ["bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;

function readGitHead(root: string): string | undefined {
	const headPath = join(root, ".git", "HEAD");
	try {
		const head = readFileSync(headPath, "utf8").trim();
		if (!head.startsWith("ref: ")) return head;
		return readFileSync(join(root, ".git", head.slice("ref: ".length)), "utf8").trim();
	} catch {
		return undefined;
	}
}

function readPackageVersion(root: string): string | undefined {
	try {
		const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		if (typeof manifest !== "object" || manifest === null || !("version" in manifest)) return undefined;
		return typeof manifest.version === "string" ? manifest.version : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Identity of an installed package for a load plan: git commit or package version, plus lockfile digests.
 * A dependency refresh that does not move HEAD still changes the revision.
 */
export function extensionInstallRevision(directory: string): string | undefined {
	let root = directory;
	try {
		if (statSync(directory).isFile()) root = dirname(directory);
	} catch {
		return undefined;
	}
	const parts: string[] = [];
	const head = readGitHead(root);
	if (head) parts.push(head);
	else {
		const version = readPackageVersion(root);
		if (version) parts.push(version);
	}
	for (const name of LOCKFILE_NAMES) {
		try {
			const digest = createHash("sha256")
				.update(readFileSync(join(root, name)))
				.digest("hex")
				.slice(0, 16);
			parts.push(`${name}:${digest}`);
		} catch {
			// That lockfile is not in this install.
		}
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

/** The plan entry for this file, walking up from its directory. */
export function findExtensionLoadPlan(filename: string): ResolvedExtensionLoadPlan | undefined {
	const canonical = canonicalizePath(filename);
	let directory = dirname(canonical);
	for (;;) {
		const plan = readExtensionLoadPlan(directory);
		if (plan) {
			for (const entry of plan.entries) {
				const resolved = canonicalizePath(resolve(directory, entry.entry));
				if (resolved === canonical) {
					return {
						root: directory,
						entry,
						bundlePath: entry.bundle ? join(directory, entry.bundle) : undefined,
						revision: plan.revision,
					};
				}
			}
		}
		const parent = dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

/** Remember the load that just ran, and print it when `PI_EXTENSION_LOAD_DEBUG=1`. */
export function noteExtensionLoad(trace: ExtensionLoadTrace): void {
	Reflect.set(globalThis, TRACE_KEY, trace);
	if (process.env.PI_EXTENSION_LOAD_DEBUG === "1") {
		process.stderr.write(`pi: extension-load ${trace.choice} ${trace.entry} ${trace.reason}\n`);
	}
}

async function chooseEntry(root: string, filename: string): Promise<ExtensionLoadPlanEntry> {
	const entry = planPath(root, filename);
	const block = extensionBundleBlock(filename);
	if (block) return { entry, choice: "jiti", reason: block };
	const { prebundleExtensionEntry } = await import("./extension-prebundle.ts");
	const bundled = await prebundleExtensionEntry(filename, root);
	if (!bundled.ok) return { entry, choice: "jiti", reason: bundled.error };
	return { entry, choice: "bundle", reason: "prebundle", bundle: bundled.relativePath };
}

/**
 * Bundle what can be bundled, record the choice, and prewarm jiti for the fallback.
 * Never throws: a failure is a jiti choice, and install still succeeds.
 */
export async function prepareInstalledExtension(
	directory: string,
	options?: PrepareInstalledExtensionOptions,
): Promise<ExtensionLoadPlan> {
	let root = directory;
	try {
		if (statSync(directory).isFile()) root = dirname(directory);
	} catch {
		return { version: 1, entries: [] };
	}
	const previous = readExtensionLoadPlan(root);
	if (previous && planIsCurrent(root, previous, options?.revision)) return previous;
	try {
		const entries = extensionEntries(root);
		const chosen: ExtensionLoadPlanEntry[] = [];
		for (const filename of entries) chosen.push(await chooseEntry(root, filename));
		const plan: ExtensionLoadPlan = { version: 1, entries: chosen };
		if (options?.revision) plan.revision = options.revision;
		retireUnusedBundles(root, previous, plan);
		writeExtensionLoadPlan(root, plan);
		if (options?.prewarm !== "skip") {
			const { prewarmExtensionJiti } = await import("./extension-jiti-prewarm.ts");
			for (const filename of entries) {
				try {
					await prewarmExtensionJiti(filename);
				} catch {
					// A warm cache is an optimization. The load path still transpiles on a miss.
				}
			}
		}
		return plan;
	} catch (error) {
		const plan: ExtensionLoadPlan = {
			version: 1,
			entries: [],
			...(options?.revision ? { revision: options.revision } : {}),
		};
		noteExtensionLoad({
			choice: "jiti",
			reason: error instanceof Error ? error.message : String(error),
			entry: root,
		});
		return plan;
	}
}
