/** Recorded choice of how each installed extension entry is loaded, and the scan that chooses it. */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { getAgentDir, isBundledNode } from "../../config.ts";
import { canonicalizePath } from "../../utils/paths.ts";
import { readPiManifest } from "../pi-manifest.ts";
import { extensionStartupTotals, takeExtensionStartupDelta } from "./extension-startup-diagnostics.ts";
import {
	beginStartupFreshnessRound,
	endStartupFreshnessRound,
	extensionStartupHostId,
	publishStartupDecision,
	readStartupDecision,
	type StartupDecision,
	type StartupInput,
	startupAbsentInput,
	startupFileInput,
	verifyStartupDecision,
} from "./extension-startup-store.ts";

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
	planned?: "bundle" | "jiti";
	actualPath?: string;
	hit?: boolean;
}

export interface PrepareInstalledExtensionOptions {
	/** Package version or git commit. Recorded on the package plan. It does not by itself reuse a bundle. */
	revision?: string;
	/** Skip the jiti transform pass. The default writes the shared cache. */
	prewarm?: "skip";
	/** Load these files instead of the manifest. `-e ./tool.ts` passes the file the user named. */
	entries?: string[];
	/** Do not write `.pi-extension-load.json` or `.pi-bundles` into the source tree. */
	packagePlan?: "skip";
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
	const work = takeExtensionStartupDelta();
	const round = extensionStartupTotals();
	const record = { ...trace, work, round };
	Reflect.set(globalThis, TRACE_KEY, record);
	const history = Reflect.get(globalThis, "__piExtensionLoadLog");
	const entries = Array.isArray(history) ? history : [];
	entries.push(record);
	Reflect.set(globalThis, "__piExtensionLoadLog", entries);
	if (process.env.PI_EXTENSION_LOAD_DEBUG !== "1") return;
	const fields = [
		`planned=${trace.planned ?? ""}`,
		`actual=${trace.actualPath ?? ""}`,
		`hit=${trace.hit === undefined ? "" : trace.hit ? "1" : "0"}`,
		`compatParses=${work.compatParses}`,
		`builds=${work.builds}`,
		`jitiTransforms=${work.jitiTransforms}`,
		`fallbacks=${work.fallbacks}`,
		`verifyFiles=${work.verifyFiles}`,
		`verifyBytes=${work.verifyBytes}`,
		`verifyMs=${Math.round(work.verifyMs)}`,
		`dirEnums=${work.directoryEnumerations}`,
		`roundFiles=${round.verifyFiles}`,
		`roundBytes=${round.verifyBytes}`,
		`roundDirEnums=${round.directoryEnumerations}`,
	];
	process.stderr.write(`pi: extension-load ${trace.choice} ${trace.entry} ${trace.reason} ${fields.join(" ")}\n`);
}

function localImportBoundaries(filename: string): { files: string[]; absent: string[] } {
	const pending = [filename];
	const seen = new Set<string>();
	const files: string[] = [];
	const absent: string[] = [];
	while (pending.length > 0) {
		const current = pending.pop();
		if (current === undefined || seen.has(current) || isDependencyPath(current)) continue;
		seen.add(current);
		files.push(current);
		let source: string;
		try {
			source = readFileSync(current, "utf8");
		} catch {
			continue;
		}
		for (const specifier of extensionSourceSpecifiers(source)) {
			if (!isRelativeSpecifier(specifier)) continue;
			const base = resolve(dirname(current), specifier);
			const candidates = [
				base,
				...SOURCE_EXTENSIONS.map((extension) => base + extension),
				...SOURCE_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
			];
			let winner: string | undefined;
			for (const candidate of candidates) {
				try {
					if (statSync(candidate).isFile()) {
						winner = candidate;
						break;
					}
				} catch {
					absent.push(candidate);
				}
			}
			if (winner) pending.push(winner);
		}
	}
	return { files, absent };
}

function snapshotInputs(paths: string[], absent: string[]): StartupInput[] {
	const inputs: StartupInput[] = [];
	const seen = new Set<string>();
	for (const path of paths) {
		const file = startupFileInput(path);
		if (!file || seen.has(file.path)) continue;
		seen.add(file.path);
		inputs.push(file);
	}
	for (const path of absent) {
		const input = startupAbsentInput(path);
		if (seen.has(input.path)) continue;
		seen.add(input.path);
		inputs.push(input);
	}
	return inputs;
}

function rootIdentityInputs(root: string): { files: string[]; absent: string[] } {
	const files = [join(root, "package.json")];
	const absent: string[] = [];
	for (const name of LOCKFILE_NAMES) {
		const path = join(root, name);
		if (existsSync(path)) files.push(path);
		else absent.push(path);
	}
	return { files, absent };
}

function planEntryFromDecision(root: string, decision: StartupDecision): ExtensionLoadPlanEntry {
	const entry = planPath(root, decision.entry);
	if (decision.choice !== "bundle" || !decision.artifact) {
		return { entry, choice: "jiti", reason: decision.reason };
	}
	const bundle = relative(root, decision.artifact.path).split(sep).join("/");
	if (bundle.startsWith("..")) return { entry, choice: "bundle", reason: decision.reason };
	return { entry, choice: "bundle", reason: decision.reason, bundle };
}

async function decideEntry(
	root: string,
	filename: string,
	options: PrepareInstalledExtensionOptions | undefined,
): Promise<ExtensionLoadPlanEntry> {
	const canonical = canonicalizePath(filename);
	const existing = readStartupDecision(canonical);
	// Node's decision records the loader, not the presence of jiti's per-file cache. Recheck it only at preparation.
	if (!isBundledNode && existing && verifyStartupDecision(existing).ok) return planEntryFromDecision(root, existing);
	const boundaries = localImportBoundaries(filename);
	const block = isBundledNode ? "Node extension cache" : extensionBundleBlock(filename);
	const baseGeneration = existing?.generation ?? 0;
	const privateRoot = join(getAgentDir(), "extension-startup", `v${2}`, "artifacts");
	const outputRoot = options?.packagePlan === "skip" ? privateRoot : root;
	if (block) {
		let prewarm: StartupDecision["prewarm"];
		if (options?.prewarm !== "skip") {
			try {
				const { prewarmExtensionJiti } = await import("./extension-jiti-prewarm.ts");
				const warmed = await prewarmExtensionJiti(filename);
				prewarm = { files: warmed.files };
			} catch (error) {
				prewarm = { files: 0, error: error instanceof Error ? error.message : String(error) };
			}
		}
		const decision: StartupDecision = {
			format: 2,
			generation: baseGeneration,
			entry: canonical,
			root,
			choice: "jiti",
			reason: block,
			inputs: snapshotInputs(
				[...boundaries.files, ...rootIdentityInputs(root).files],
				[...boundaries.absent, ...rootIdentityInputs(root).absent],
			),
			host: extensionStartupHostId(),
			...(prewarm ? { prewarm } : {}),
		};
		publishStartupDecision(decision, baseGeneration);
		return planEntryFromDecision(root, readStartupDecision(canonical) ?? decision);
	}
	const { prebundleExtensionEntry } = await import("./extension-prebundle.ts");
	const bundled = await prebundleExtensionEntry(filename, outputRoot);
	if (!bundled.ok) {
		const decision: StartupDecision = {
			format: 2,
			generation: baseGeneration,
			entry: canonical,
			root,
			choice: "jiti",
			reason: bundled.error,
			inputs: snapshotInputs(
				[...boundaries.files, ...rootIdentityInputs(root).files],
				[...boundaries.absent, ...rootIdentityInputs(root).absent],
			),
			host: extensionStartupHostId(),
			...(bundled.transient ? { transient: bundled.error } : {}),
		};
		publishStartupDecision(decision, baseGeneration);
		return { entry: planPath(root, filename), choice: "jiti", reason: bundled.error };
	}
	const artifactRead = startupFileInput(bundled.absolutePath);
	const decision: StartupDecision = {
		format: 2,
		generation: baseGeneration,
		entry: canonical,
		root,
		choice: "bundle",
		reason: "prebundle",
		inputs: snapshotInputs(
			[...boundaries.files, ...bundled.inputs, ...rootIdentityInputs(root).files],
			[...boundaries.absent, ...rootIdentityInputs(root).absent],
		),
		host: extensionStartupHostId(),
		...(artifactRead
			? {
					artifact: {
						path: artifactRead.path,
						realpath: artifactRead.realpath,
						digest: bundled.digest,
						ruleVersion: bundled.ruleVersion,
						status: "complete" as const,
					},
				}
			: { transient: "bundle artifact was not readable" }),
	};
	if (decision.artifact && decision.artifact.digest !== artifactRead?.digest) {
		decision.transient = "bundle digest did not match the bytes on disk";
		decision.choice = "jiti";
		decision.artifact = undefined;
	}
	publishStartupDecision(decision, baseGeneration);
	return planEntryFromDecision(root, readStartupDecision(canonical) ?? decision);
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
	// Never overwrite or retire an adjacent Bun installation's package plan from Node.
	if (isBundledNode) options = { ...options, packagePlan: "skip" };
	const previous = options?.packagePlan === "skip" ? undefined : readExtensionLoadPlan(root);
	try {
		const entries = options?.entries ?? extensionEntries(root);
		if (entries.length === 0) {
			const plan: ExtensionLoadPlan = { version: 1, entries: [] };
			if (options?.revision) plan.revision = options.revision;
			if (options?.packagePlan !== "skip") writeExtensionLoadPlan(root, plan);
			return plan;
		}
		beginStartupFreshnessRound();
		try {
			const chosen: ExtensionLoadPlanEntry[] = [];
			for (const filename of entries) chosen.push(await decideEntry(root, filename, options));
			const plan: ExtensionLoadPlan = { version: 1, entries: chosen };
			if (options?.revision) plan.revision = options.revision;
			if (options?.packagePlan !== "skip") {
				retireUnusedBundles(root, previous, plan);
				writeExtensionLoadPlan(root, plan);
			}
			return plan;
		} finally {
			endStartupFreshnessRound();
		}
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
