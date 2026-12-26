import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";

function getEnv(): NodeJS.ProcessEnv {
	// Startup installs and dependency repairs use this same environment, without changing the agent shell.
	const bin = isBundledNode ? extensionNodeToolchainDirectory() : undefined;
	if (bin) {
		const path = process.env.PATH ? process.env.PATH.split(delimiter).filter((entry) => entry !== bin) : [];
		return { ...process.env, PATH: [bin, ...path].join(delimiter) };
	}
	if (process.platform !== "linux" || Object.keys(process.env).length > 0) {
		return process.env;
	}
	try {
		const data = readFileSync("/proc/self/environ", "utf-8");
		const env: NodeJS.ProcessEnv = {};
		for (const entry of data.split("\0")) {
			const idx = entry.indexOf("=");
			if (idx > 0) {
				env[entry.slice(0, idx)] = entry.slice(idx + 1);
			}
		}
		return env;
	} catch {
		return process.env;
	}
}

import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import ignore from "ignore";
import { minimatch } from "minimatch";
import { gt, maxSatisfying, rcompare, satisfies, valid, validRange } from "semver";
import { CONFIG_DIR_NAME, DISTRIBUTION, getBuiltinSkillsDir, isBunBinary, isBundledNode } from "../config.ts";
import { spawnProcess, spawnProcessSync, waitForChildProcess } from "../utils/child-process.ts";
import { type GitSource, parseGitUrl } from "../utils/git.ts";
import {
	canonicalizePath,
	getPathComparisonKey,
	isLocalPath,
	markPathIgnoredByCloudSync,
	normalizePath,
	pathsEqual,
	resolvePath,
} from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { retryUpdateOperation, UPDATE_RETRY_DELAYS_MS } from "../utils/update-retry.ts";
import { withBunGitIntegrityCompatibility } from "./bun-git-integrity.ts";
import { classifyBunLockfileUpdates, parseBunLockfilePackages } from "./bun-lockfile-updates.ts";
import { extensionNodeToolchainDirectory } from "./extension-node-fallback-env.ts";
import { extensionInstallRevision } from "./extensions/extension-load-plan.ts";
import { takeExtensionStartupDelta } from "./extensions/extension-startup-diagnostics.ts";
import { getGitDependencyTarget } from "./git-dependency-updates.ts";
import { getNpmRuntimeDependencies, type NpmRuntimeDependency } from "./npm-dependency-updates.ts";
import { isStdoutTakenOver } from "./output-guard.ts";
import { type PiManifest, readPiManifest } from "./pi-manifest.ts";
import type { PackageSource, SettingsManager, SkillOverrides } from "./settings-manager.ts";
import { BUILTIN_PATH_PREFIX, getResourcePathKey } from "./source-info.ts";

const NETWORK_TIMEOUT_MS = 10000;

/** End of a captured command's output kept for its error message. */
const CAPTURED_OUTPUT_TAIL_CHARS = 8000;

/** Output of git, or of ssh run by git, that failed because it could not ask for credentials. */
const GIT_PROMPT_FAILURE =
	/terminal prompts disabled|could not read (Username|Password)|Permission denied \(publickey|Host key verification failed|passphrase/i;

const GIT_CREDENTIALS_HINT =
	"git cannot ask for a password or passphrase while pi runs. Set up a git credential helper or an ssh agent, or install the package once from the shell with `pi install <source>`.";

/** Make git and ssh fail instead of prompting on the terminal, which a captured command cannot answer. */
function getNonInteractiveGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return {
		...env,
		GIT_TERMINAL_PROMPT: "0",
		// A user-defined GIT_SSH_COMMAND is kept: it may be needed to reach the host at all.
		GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
	};
}
const UPDATE_CHECK_CONCURRENCY = 4;
const GIT_UPDATE_CONCURRENCY = 4;

/** Whether PI_OFFLINE is set; package installs and updates then skip all network access. */
export function isOfflineModeEnabled(): boolean {
	const value = process.env.PI_OFFLINE;
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function isExactNpmVersion(version: string | undefined): boolean {
	return valid(version ?? "") !== null;
}

function isSafeDependencyTarget(name: string): boolean {
	return !name.startsWith("-");
}

function getNpmVersionRange(version: string | undefined): string | undefined {
	return version ? (validRange(version) ?? undefined) : undefined;
}

function isSupportedNpmRelease(metadata: unknown, version: string): boolean {
	// npm/Bun collapse field queries to a scalar when only `version` is present.
	if (typeof metadata === "string") return metadata === version;
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
	const release = metadata as Record<string, unknown>;
	if (release.version !== version) return false;
	for (const [field, current] of [
		["os", process.platform],
		["cpu", process.arch],
	]) {
		const value = release[field];
		if (value === undefined) continue;
		const allowed = typeof value === "string" ? [value] : value;
		if (!Array.isArray(allowed) || allowed.length === 0 || !allowed.every((entry) => typeof entry === "string"))
			return false;
		if (allowed.includes(`!${current}`)) return false;
		if (!allowed.includes("any") && !allowed.includes(current) && !allowed.every((entry) => entry.startsWith("!"))) {
			return false;
		}
	}
	if (release.engines !== undefined) {
		if (!release.engines || typeof release.engines !== "object" || Array.isArray(release.engines)) return false;
		const engines = release.engines as Record<string, unknown>;
		// Reject unknown engine policies rather than assume the configured manager will ignore them.
		if (Object.keys(engines).some((engine) => engine !== "node")) return false;
		if (
			engines.node !== undefined &&
			(typeof engines.node !== "string" ||
				!validRange(engines.node) ||
				!satisfies(process.version, engines.node, { includePrerelease: true }))
		)
			return false;
	}
	return true;
}

export interface PathMetadata {
	source: string;
	scope: SourceScope;
	origin: "package" | "top-level";
	baseDir?: string;
	changelogPath?: string;
	packageRoot?: string;
	skillOverrides?: SkillOverrides;
}

export interface ResolvedResource {
	path: string;
	enabled: boolean;
	metadata: PathMetadata;
}

export interface ResolvedPaths {
	extensions: ResolvedResource[];
	skills: ResolvedResource[];
	prompts: ResolvedResource[];
	themes: ResolvedResource[];
	/** Configured packages that were skipped because installing them failed. */
	installFailures?: PackageInstallFailure[];
}

/** A configured package that could not be installed while resolving resources. */
export interface PackageInstallFailure {
	source: string;
	scope: SourceScope;
	message: string;
}

export type MissingSourceAction = "install" | "skip" | "error";

export interface ProgressEvent {
	/**
	 * `start` is followed by exactly one `complete` or `error` for the same source.
	 * `progress` carries an intermediate message or warning.
	 * `result` reports an outcome outside that pairing, e.g. one changed package
	 * after update(): `npm:foo 1.2.0 -> 1.3.0`.
	 */
	type: "start" | "progress" | "complete" | "error" | "result";
	/** Distinguishes a dependency-only `result` from a package source `result`. */
	subject?: "package" | "dependency";
	action: "install" | "remove" | "update" | "clone" | "pull";
	source: string;
	message?: string;
}

export type ProgressCallback = (event: ProgressEvent) => void;

export interface PackageUpdate {
	reason: "package" | "dependencies" | "both";
	source: string;
	displayName: string;
	type: "npm" | "git";
	scope: Exclude<SourceScope, "temporary">;
}

export interface ConfiguredPackage {
	source: string;
	scope: "user" | "project";
	filtered: boolean;
	installedPath?: string;
}

export interface PackageManager {
	resolve(onMissing?: (source: string) => Promise<MissingSourceAction>): Promise<ResolvedPaths>;
	install(source: string, options?: { local?: boolean }): Promise<void>;
	installAndPersist(source: string, options?: { local?: boolean }): Promise<void>;
	remove(source: string, options?: { local?: boolean }): Promise<void>;
	removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean>;
	update(source?: string): Promise<void>;
	listConfiguredPackages(): ConfiguredPackage[];
	resolveExtensionSources(
		sources: string[],
		options?: { local?: boolean; temporary?: boolean },
	): Promise<ResolvedPaths>;
	addSourceToSettings(source: string, options?: { local?: boolean }): boolean;
	removeSourceFromSettings(source: string, options?: { local?: boolean }): boolean;
	setProgressCallback(callback: ProgressCallback | undefined): void;
	getInstalledPath(source: string, scope: "user" | "project"): string | undefined;
}

/**
 * Where git and npm output goes while packages are installed, updated or refreshed.
 *
 * - `inherit`: the terminal, live (`pi install`, `pi update`).
 * - `capture`: nothing is written to the terminal and git and ssh never prompt, for hosts that draw on it
 *   (the interactive TUI). A failure carries the end of the output.
 */
export type PackageCommandOutput = "inherit" | "capture";

interface PackageManagerOptions {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
	/** Default `inherit`. */
	commandOutput?: PackageCommandOutput;
	/** Names of built-in extensions, resolved as `builtin:<name>` extension resources. */
	builtinExtensions?: string[];
}

export type SourceScope = "user" | "project" | "temporary";

type NpmSource = {
	type: "npm";
	spec: string;
	name: string;
	version?: string;
	range?: string;
	pinned: boolean;
};

type LocalSource = {
	type: "local";
	path: string;
};

type ParsedSource = NpmSource | GitSource | LocalSource;

type InstalledSourceScope = Exclude<SourceScope, "temporary">;

interface ConfiguredUpdateSource {
	source: string;
	scope: InstalledSourceScope;
}

interface NpmUpdateTarget extends ConfiguredUpdateSource {
	parsed: NpmSource;
	/** Version installed before the update, if any. */
	installedVersion?: string;
	/** Newer version reported by the registry, if the lookup succeeded. */
	targetVersion?: string;
}

interface NpmDependencyUpdateCandidate {
	name: string;
	version: string;
	instance: NpmRuntimeDependency;
	/** Registry target chosen before the native solver check; undefined for non-registry dependencies. */
	target: string | undefined;
	owners: string[];
}

interface NpmDependencyUpdatePlan {
	updates: Map<string, string[]>;
	confirmed: NpmDependencyUpdateCandidate[];
	uncertain: NpmDependencyUpdateCandidate[];
}

type NpmDependencyUpdateOutcome =
	| { kind: "updated"; source: string; scope: InstalledSourceScope; name: string; from: string; to: string }
	| { kind: "unchanged"; source: string; scope: InstalledSourceScope; name: string; from: string; to: string }
	| {
			kind: "unverified";
			source: string;
			scope: InstalledSourceScope;
			name: string;
			from?: string;
			phase: "check" | "result";
	  };

type GitDependencyChange =
	| { kind: "updated" | "unchanged"; name: string; from: string; to: string }
	| { kind: "unverified"; name: string; from: string; phase: "result" };

function readTopLevelDependencyVersion(installRoot: string, name: string): string | undefined {
	try {
		const manifest = JSON.parse(
			stripBom(readFileSync(join(installRoot, "node_modules", name, "package.json"), "utf-8")),
		) as { version?: unknown };
		return typeof manifest.version === "string" ? manifest.version : undefined;
	} catch {
		return undefined;
	}
}

interface GitUpdateTarget extends ConfiguredUpdateSource {
	parsed: GitSource;
}

/** A configured package whose installed npm version or git commit changed during update(). */
interface UpdatedPackage extends ConfiguredUpdateSource {
	type: "npm" | "git";
	/** npm version or git commit before the update; undefined if it was not installed. */
	from?: string;
	/** npm version or git commit after the update. */
	to?: string;
}

interface ResourceAccumulator {
	extensions: Map<string, { metadata: PathMetadata; enabled: boolean }>;
	skills: Map<string, { metadata: PathMetadata; enabled: boolean }>;
	prompts: Map<string, { metadata: PathMetadata; enabled: boolean }>;
	themes: Map<string, { metadata: PathMetadata; enabled: boolean }>;
}

/**
 * Compute a numeric precedence rank for a resource based on its metadata.
 * Lower rank = higher precedence. Used to sort resolved resources so that
 * name-collision resolution ("first wins") produces the correct outcome.
 *
 * Precedence (highest to lowest):
 *   0  project + settings entry (source: "local", scope: "project")
 *   1  project + auto-discovered (source: "auto", scope: "project")
 *   2  user + settings entry (source: "local", scope: "user")
 *   3  user + auto-discovered (source: "auto", scope: "user")
 *   4  package resource (origin: "package")
 */
function resourcePrecedenceRank(m: PathMetadata): number {
	// Built-in resources load after file and package resources, whichever scope enables them.
	if (m.source === "builtin") return 5;
	if (m.origin === "package") return 4;
	const scopeBase = m.scope === "project" ? 0 : 2;
	return scopeBase + (m.source === "local" ? 0 : 1);
}

interface PackageFilter {
	autoload?: boolean;
	extensions?: string[];
	skills?: string[];
	skillOverrides?: SkillOverrides;
	prompts?: string[];
	themes?: string[];
}

type ResourceType = "extensions" | "skills" | "prompts" | "themes";

const RESOURCE_TYPES: ResourceType[] = ["extensions", "skills", "prompts", "themes"];

const FILE_PATTERNS: Record<ResourceType, RegExp> = {
	extensions: /\.(ts|js)$/,
	skills: /\.md$/,
	prompts: /\.md$/,
	themes: /\.json$/,
};

const IGNORE_FILE_NAMES = [".gitignore", ".ignore", ".fdignore"];

type IgnoreMatcher = ReturnType<typeof ignore>;

function toPosixPath(p: string): string {
	return p.split(sep).join("/");
}

function getHomeDir(): string {
	return process.env.HOME || homedir();
}

export function getExtensionTempFolder(agentDir: string): string {
	const tempFolder = join(agentDir, "tmp", "extensions");
	mkdirSync(tempFolder, { recursive: true, mode: 0o700 });
	chmodSync(tempFolder, 0o700);
	return tempFolder;
}

function prefixIgnorePattern(line: string, prefix: string): string | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("#") && !trimmed.startsWith("\\#")) return null;

	let pattern = line;
	let negated = false;

	if (pattern.startsWith("!")) {
		negated = true;
		pattern = pattern.slice(1);
	} else if (pattern.startsWith("\\!")) {
		pattern = pattern.slice(1);
	}

	if (pattern.startsWith("/")) {
		pattern = pattern.slice(1);
	}

	const prefixed = prefix ? `${prefix}${pattern}` : pattern;
	return negated ? `!${prefixed}` : prefixed;
}

function addIgnoreRules(ig: IgnoreMatcher, dir: string, rootDir: string): void {
	const relativeDir = relative(rootDir, dir);
	const prefix = relativeDir ? `${toPosixPath(relativeDir)}/` : "";

	for (const filename of IGNORE_FILE_NAMES) {
		const ignorePath = join(dir, filename);
		if (!existsSync(ignorePath)) continue;
		try {
			const content = readFileSync(ignorePath, "utf-8");
			const patterns = content
				.split(/\r?\n/)
				.map((line) => prefixIgnorePattern(line, prefix))
				.filter((line): line is string => Boolean(line));
			if (patterns.length > 0) {
				ig.add(patterns);
			}
		} catch {}
	}
}

function isPattern(s: string): boolean {
	return s.startsWith("!") || s.startsWith("+") || s.startsWith("-") || s.includes("*") || s.includes("?");
}

function isOverridePattern(s: string): boolean {
	return s.startsWith("!") || s.startsWith("+") || s.startsWith("-");
}

function hasGlobPattern(s: string): boolean {
	return s.includes("*") || s.includes("?");
}

/** Glob entries discover visible paths; exact entries can target dot paths or symlinked trees. */
function expandPackageGlob(pattern: string, root: string): string[] {
	return globSync(pattern, { cwd: root })
		.map((match) => resolve(root, match))
		.filter((path) =>
			relative(root, path)
				.split(sep)
				.every((segment) => segment === ".." || !segment.startsWith(".")),
		)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function splitPatterns(entries: string[]): { plain: string[]; patterns: string[] } {
	const plain: string[] = [];
	const patterns: string[] = [];
	for (const entry of entries) {
		if (isPattern(entry)) {
			patterns.push(entry);
		} else {
			plain.push(entry);
		}
	}
	return { plain, patterns };
}

function collectFiles(
	dir: string,
	filePattern: RegExp,
	skipNodeModules = true,
	ignoreMatcher?: IgnoreMatcher,
	rootDir?: string,
): string[] {
	const files: string[] = [];
	if (!existsSync(dir)) return files;

	const root = rootDir ?? dir;
	const ig = ignoreMatcher ?? ignore();
	addIgnoreRules(ig, dir, root);

	try {
		const entries = readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			if (skipNodeModules && entry.name === "node_modules") continue;

			const fullPath = join(dir, entry.name);
			let isDir = entry.isDirectory();
			let isFile = entry.isFile();

			if (entry.isSymbolicLink()) {
				try {
					const stats = statSync(fullPath);
					isDir = stats.isDirectory();
					isFile = stats.isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(root, fullPath));
			const ignorePath = isDir ? `${relPath}/` : relPath;
			if (ig.ignores(ignorePath)) continue;

			if (isDir) {
				files.push(...collectFiles(fullPath, filePattern, skipNodeModules, ig, root));
			} else if (isFile && filePattern.test(entry.name)) {
				files.push(fullPath);
			}
		}
	} catch {
		// Ignore errors
	}

	return files;
}

type SkillDiscoveryMode = "pi" | "agents";

function collectSkillEntries(
	dir: string,
	mode: SkillDiscoveryMode,
	ignoreMatcher?: IgnoreMatcher,
	rootDir?: string,
): string[] {
	const entries: string[] = [];
	if (!existsSync(dir)) return entries;

	const root = rootDir ?? dir;
	const ig = ignoreMatcher ?? ignore();
	addIgnoreRules(ig, dir, root);

	try {
		const dirEntries = readdirSync(dir, { withFileTypes: true });

		for (const entry of dirEntries) {
			if (entry.name !== "SKILL.md") {
				continue;
			}

			const fullPath = join(dir, entry.name);
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					isFile = statSync(fullPath).isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(root, fullPath));
			if (isFile && !ig.ignores(relPath)) {
				entries.push(fullPath);
				return entries;
			}
		}

		for (const entry of dirEntries) {
			if (entry.name.startsWith(".")) continue;
			if (entry.name === "node_modules") continue;

			const fullPath = join(dir, entry.name);
			let isDir = entry.isDirectory();
			let isFile = entry.isFile();

			if (entry.isSymbolicLink()) {
				try {
					const stats = statSync(fullPath);
					isDir = stats.isDirectory();
					isFile = stats.isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(root, fullPath));
			const shouldIncludeMarkdownFile =
				isFile &&
				entry.name.endsWith(".md") &&
				!ig.ignores(relPath) &&
				((mode === "pi" && dir === root) || (mode === "agents" && dir !== root));
			if (shouldIncludeMarkdownFile) {
				entries.push(fullPath);
				continue;
			}

			if (!isDir) continue;
			if (ig.ignores(`${relPath}/`)) continue;

			entries.push(...collectSkillEntries(fullPath, mode, ig, root));
		}
	} catch {
		// Ignore errors
	}

	return entries;
}

function collectAutoSkillEntries(dir: string, mode: SkillDiscoveryMode): string[] {
	return collectSkillEntries(dir, mode);
}

function findGitRepoRoot(startDir: string): string | null {
	let dir = resolve(startDir);
	while (true) {
		if (existsSync(join(dir, ".git"))) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

function collectAncestorAgentsSkillDirs(startDir: string): string[] {
	const skillDirs: string[] = [];
	const resolvedStartDir = resolve(startDir);
	const gitRepoRoot = findGitRepoRoot(resolvedStartDir);

	let dir = resolvedStartDir;
	while (true) {
		skillDirs.push(join(dir, ".agents", "skills"));
		if (gitRepoRoot && dir === gitRepoRoot) {
			break;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			break;
		}
		dir = parent;
	}

	return skillDirs;
}

function collectAutoPromptEntries(dir: string): string[] {
	const entries: string[] = [];
	if (!existsSync(dir)) return entries;

	const ig = ignore();
	addIgnoreRules(ig, dir, dir);

	try {
		const dirEntries = readdirSync(dir, { withFileTypes: true });
		for (const entry of dirEntries) {
			if (entry.name.startsWith(".")) continue;
			if (entry.name === "node_modules") continue;

			const fullPath = join(dir, entry.name);
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					isFile = statSync(fullPath).isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(dir, fullPath));
			if (ig.ignores(relPath)) continue;

			if (isFile && entry.name.endsWith(".md")) {
				entries.push(fullPath);
			}
		}
	} catch {
		// Ignore errors
	}

	return entries;
}

function collectAutoThemeEntries(dir: string): string[] {
	const entries: string[] = [];
	if (!existsSync(dir)) return entries;

	const ig = ignore();
	addIgnoreRules(ig, dir, dir);

	try {
		const dirEntries = readdirSync(dir, { withFileTypes: true });
		for (const entry of dirEntries) {
			if (entry.name.startsWith(".")) continue;
			if (entry.name === "node_modules") continue;

			const fullPath = join(dir, entry.name);
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					isFile = statSync(fullPath).isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(dir, fullPath));
			if (ig.ignores(relPath)) continue;

			if (isFile && entry.name.endsWith(".json")) {
				entries.push(fullPath);
			}
		}
	} catch {
		// Ignore errors
	}

	return entries;
}

function resolveExtensionEntries(dir: string): string[] | null {
	const packageJsonPath = join(dir, "package.json");
	if (existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries: string[] = [];
			for (const extPath of manifest.extensions) {
				const resolvedExtPath = resolve(dir, extPath);
				if (existsSync(resolvedExtPath)) {
					entries.push(resolvedExtPath);
				}
			}
			if (entries.length > 0) {
				return entries;
			}
		}
	}

	const indexTs = join(dir, "index.ts");
	const indexJs = join(dir, "index.js");
	if (existsSync(indexTs)) {
		return [indexTs];
	}
	if (existsSync(indexJs)) {
		return [indexJs];
	}

	return null;
}

function collectAutoExtensionEntries(dir: string): string[] {
	const entries: string[] = [];
	if (!existsSync(dir)) return entries;

	// First check if this directory itself has explicit extension entries (package.json or index)
	const rootEntries = resolveExtensionEntries(dir);
	if (rootEntries) {
		return rootEntries;
	}

	// Otherwise, discover extensions from directory contents
	const ig = ignore();
	addIgnoreRules(ig, dir, dir);

	try {
		const dirEntries = readdirSync(dir, { withFileTypes: true });
		for (const entry of dirEntries) {
			if (entry.name.startsWith(".")) continue;
			if (entry.name === "node_modules") continue;

			const fullPath = join(dir, entry.name);
			let isDir = entry.isDirectory();
			let isFile = entry.isFile();

			if (entry.isSymbolicLink()) {
				try {
					const stats = statSync(fullPath);
					isDir = stats.isDirectory();
					isFile = stats.isFile();
				} catch {
					continue;
				}
			}

			const relPath = toPosixPath(relative(dir, fullPath));
			const ignorePath = isDir ? `${relPath}/` : relPath;
			if (ig.ignores(ignorePath)) continue;

			if (isFile && (entry.name.endsWith(".ts") || entry.name.endsWith(".js"))) {
				entries.push(fullPath);
			} else if (isDir) {
				const resolvedEntries = resolveExtensionEntries(fullPath);
				if (resolvedEntries) {
					entries.push(...resolvedEntries);
				}
			}
		}
	} catch {
		// Ignore errors
	}

	return entries;
}

/**
 * Collect resource files from a directory based on resource type.
 * Extensions use smart discovery (index.ts in subdirs), others use recursive collection.
 */
function collectResourceFiles(dir: string, resourceType: ResourceType): string[] {
	if (resourceType === "skills") {
		return collectSkillEntries(dir, "pi");
	}
	if (resourceType === "extensions") {
		return collectAutoExtensionEntries(dir);
	}
	return collectFiles(dir, FILE_PATTERNS[resourceType]);
}

// A `pi` object counts as an explicit resource manifest only when it lists resources. Packages whose
// `pi` object holds only metadata (changelogPath, gallery image/video) still use directory auto-discovery.
function hasManifestResourceFields(manifest: PiManifest): boolean {
	return RESOURCE_TYPES.some((resourceType) => manifest[resourceType] !== undefined);
}

function isPathInside(parent: string, child: string): boolean {
	const relativePath = relative(parent, child);
	return (
		relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)
	);
}

function resolvePackageChangelogPath(packageRoot: string, manifest: PiManifest | null): string | undefined {
	const changelogPath = manifest?.changelogPath ?? "CHANGELOG.md";
	if (!changelogPath) return undefined;

	const resolvedPath = resolve(packageRoot, changelogPath);
	if (!existsSync(resolvedPath)) return undefined;

	const canonicalPackageRoot = canonicalizePath(packageRoot);
	const canonicalChangelogPath = canonicalizePath(resolvedPath);
	if (!isPathInside(canonicalPackageRoot, canonicalChangelogPath)) return undefined;

	try {
		return statSync(resolvedPath).isFile() ? resolvedPath : undefined;
	} catch {
		return undefined;
	}
}

function matchesAnyPattern(filePath: string, patterns: string[], baseDir: string): boolean {
	const rel = toPosixPath(relative(baseDir, filePath));
	const name = basename(filePath);
	const filePathPosix = toPosixPath(filePath);
	const isSkillFile = name === "SKILL.md";
	const parentDir = isSkillFile ? dirname(filePath) : undefined;
	const parentRel = isSkillFile ? toPosixPath(relative(baseDir, parentDir!)) : undefined;
	const parentName = isSkillFile ? basename(parentDir!) : undefined;
	const parentDirPosix = isSkillFile ? toPosixPath(parentDir!) : undefined;

	return patterns.some((pattern) => {
		const normalizedPattern = toPosixPath(normalizePath(pattern));
		if (
			minimatch(rel, normalizedPattern) ||
			minimatch(name, normalizedPattern) ||
			minimatch(filePathPosix, normalizedPattern)
		) {
			return true;
		}
		if (!isSkillFile) return false;
		return (
			minimatch(parentRel!, normalizedPattern) ||
			minimatch(parentName!, normalizedPattern) ||
			minimatch(parentDirPosix!, normalizedPattern)
		);
	});
}

function normalizeExactPattern(pattern: string): string {
	const normalized = pattern.startsWith("./") || pattern.startsWith(".\\") ? pattern.slice(2) : pattern;
	return toPosixPath(normalizePath(normalized));
}

function matchesAnyExactPattern(filePath: string, patterns: string[], baseDir: string): boolean {
	if (patterns.length === 0) return false;
	const rel = toPosixPath(relative(baseDir, filePath));
	const name = basename(filePath);
	const filePathPosix = toPosixPath(filePath);
	const isSkillFile = name === "SKILL.md";
	const parentDir = isSkillFile ? dirname(filePath) : undefined;
	const parentRel = isSkillFile ? toPosixPath(relative(baseDir, parentDir!)) : undefined;
	const parentDirPosix = isSkillFile ? toPosixPath(parentDir!) : undefined;

	return patterns.some((pattern) => {
		const normalized = normalizeExactPattern(pattern);
		if (normalized === rel || normalized === filePathPosix) {
			return true;
		}
		if (!isSkillFile) return false;
		return normalized === parentRel || normalized === parentDirPosix;
	});
}

function getOverridePatterns(entries: string[]): string[] {
	return entries.filter((pattern) => pattern.startsWith("!") || pattern.startsWith("+") || pattern.startsWith("-"));
}

function isEnabledByOverrides(filePath: string, patterns: string[], baseDir: string): boolean {
	const overrides = getOverridePatterns(patterns);
	const excludes = overrides.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
	const forceIncludes = overrides.filter((pattern) => pattern.startsWith("+")).map((pattern) => pattern.slice(1));
	const forceExcludes = overrides.filter((pattern) => pattern.startsWith("-")).map((pattern) => pattern.slice(1));

	let enabled = true;
	if (excludes.length > 0 && matchesAnyPattern(filePath, excludes, baseDir)) {
		enabled = false;
	}
	if (forceIncludes.length > 0 && matchesAnyExactPattern(filePath, forceIncludes, baseDir)) {
		enabled = true;
	}
	if (forceExcludes.length > 0 && matchesAnyExactPattern(filePath, forceExcludes, baseDir)) {
		enabled = false;
	}
	return enabled;
}

/**
 * Apply patterns to paths and return a Set of enabled paths.
 * Pattern types:
 * - Plain patterns: include matching paths
 * - `!pattern`: exclude matching paths
 * - `+path`: force-include exact path (overrides exclusions)
 * - `-path`: force-exclude exact path (overrides force-includes)
 */
function applyPatterns(allPaths: string[], patterns: string[], baseDir: string): Set<string> {
	const includes: string[] = [];
	const excludes: string[] = [];
	const forceIncludes: string[] = [];
	const forceExcludes: string[] = [];

	for (const p of patterns) {
		if (p.startsWith("+")) {
			forceIncludes.push(p.slice(1));
		} else if (p.startsWith("-")) {
			forceExcludes.push(p.slice(1));
		} else if (p.startsWith("!")) {
			excludes.push(p.slice(1));
		} else {
			includes.push(p);
		}
	}

	// Step 1: Apply includes (or all if no includes)
	let result: string[];
	if (includes.length === 0) {
		result = [...allPaths];
	} else {
		result = allPaths.filter((filePath) => matchesAnyPattern(filePath, includes, baseDir));
	}

	// Step 2: Apply excludes
	if (excludes.length > 0) {
		result = result.filter((filePath) => !matchesAnyPattern(filePath, excludes, baseDir));
	}

	// Step 3: Force-include (add back from allPaths, overriding exclusions)
	if (forceIncludes.length > 0) {
		for (const filePath of allPaths) {
			if (!result.includes(filePath) && matchesAnyExactPattern(filePath, forceIncludes, baseDir)) {
				result.push(filePath);
			}
		}
	}

	// Step 4: Force-exclude (remove even if included or force-included)
	if (forceExcludes.length > 0) {
		result = result.filter((filePath) => !matchesAnyExactPattern(filePath, forceExcludes, baseDir));
	}

	return new Set(result);
}

function applyAutoloadDisabledPatterns(allPaths: string[], patterns: string[], baseDir: string): Map<string, boolean> {
	const result = new Map<string, boolean>();
	for (const pattern of patterns) {
		const target = pattern.slice(
			pattern.startsWith("+") || pattern.startsWith("-") || pattern.startsWith("!") ? 1 : 0,
		);
		const enabled = !pattern.startsWith("-") && !pattern.startsWith("!");
		const exact = pattern.startsWith("+") || pattern.startsWith("-");
		for (const filePath of allPaths) {
			if (
				exact ? matchesAnyExactPattern(filePath, [target], baseDir) : matchesAnyPattern(filePath, [target], baseDir)
			) {
				result.set(filePath, enabled);
			}
		}
	}
	return result;
}

export class DefaultPackageManager implements PackageManager {
	private cwd: string;
	private agentDir: string;
	private settingsManager: SettingsManager;
	private builtinExtensions: string[];
	private globalNpmRoot: string | undefined;
	private globalNpmRootCommandKey: string | undefined;
	private progressCallback: ProgressCallback | undefined;
	private commandOutput: PackageCommandOutput;

	constructor(options: PackageManagerOptions) {
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager;
		this.builtinExtensions = options.builtinExtensions ?? [];
		this.commandOutput = options.commandOutput ?? "inherit";
	}

	setProgressCallback(callback: ProgressCallback | undefined): void {
		this.progressCallback = callback;
	}

	addSourceToSettings(source: string, options?: { local?: boolean }): boolean {
		const scope: SourceScope = options?.local ? "project" : "user";
		const currentSettings =
			scope === "project" ? this.settingsManager.getProjectSettings() : this.settingsManager.getGlobalSettings();
		const currentPackages = currentSettings.packages ?? [];
		const normalizedSource = this.normalizePackageSourceForSettings(source, scope);
		const matchIndex = currentPackages.findIndex((existing) => this.packageSourcesMatch(existing, source, scope));
		if (matchIndex !== -1) {
			const existing = currentPackages[matchIndex];
			if (this.getPackageSourceString(existing) === normalizedSource) {
				return false;
			}
			const nextPackages = [...currentPackages];
			nextPackages[matchIndex] =
				typeof existing === "string" ? normalizedSource : { ...existing, source: normalizedSource };
			if (scope === "project") {
				this.settingsManager.setProjectPackages(nextPackages);
			} else {
				this.settingsManager.setPackages(nextPackages);
			}
			return true;
		}
		const nextPackages = [...currentPackages, normalizedSource];
		if (scope === "project") {
			this.settingsManager.setProjectPackages(nextPackages);
		} else {
			this.settingsManager.setPackages(nextPackages);
		}
		return true;
	}

	removeSourceFromSettings(source: string, options?: { local?: boolean }): boolean {
		const scope: SourceScope = options?.local ? "project" : "user";
		const currentSettings =
			scope === "project" ? this.settingsManager.getProjectSettings() : this.settingsManager.getGlobalSettings();
		const currentPackages = currentSettings.packages ?? [];
		const nextPackages = currentPackages.filter((existing) => !this.packageSourcesMatch(existing, source, scope));
		const changed = nextPackages.length !== currentPackages.length;
		if (scope === "project") {
			if (changed) this.settingsManager.setProjectPackages(nextPackages);
			return changed;
		}

		const distributionPackage = this.settingsManager.distributionPackages.find((pkg) =>
			this.packageSourcesMatch(pkg, source, "user"),
		);
		const disabled = currentSettings.disabledPackages ?? [];
		const nextDisabled =
			distributionPackage !== undefined && !disabled.some((pkg) => this.packageSourcesMatch(pkg, source, "user"))
				? [...disabled, this.getPackageSourceString(distributionPackage)]
				: undefined;
		if (changed || nextDisabled) this.settingsManager.setPackages(changed ? nextPackages : undefined, nextDisabled);
		return changed || distributionPackage !== undefined;
	}

	getInstalledPath(source: string, scope: "user" | "project"): string | undefined {
		const parsed = this.parseSource(source);
		if (parsed.type === "npm") {
			const path = this.getNpmInstallPath(parsed, scope);
			return existsSync(path) ? path : undefined;
		}
		if (parsed.type === "git") {
			const path = this.getGitInstallPath(parsed, scope);
			return existsSync(path) ? path : undefined;
		}
		if (parsed.type === "local") {
			const baseDir = this.getBaseDirForScope(scope);
			const path = this.resolvePathFromBase(parsed.path, baseDir);
			return existsSync(path) ? path : undefined;
		}
		return undefined;
	}

	private emitProgress(event: ProgressEvent): void {
		this.progressCallback?.(event);
	}

	/**
	 * Retry one network-bound update step after the fixed update delays.
	 * Successful sibling steps never rerun; the last failure rethrows unchanged.
	 */
	private withUpdateRetry<T>(source: string, operation: () => Promise<T>): Promise<T> {
		return retryUpdateOperation(operation, {
			onRetry: (error, attempt, delayMs) =>
				this.emitProgress({
					type: "progress",
					action: "update",
					source,
					message: `${error instanceof Error ? error.message : String(error)}; retrying in ${Math.round(delayMs / 1000)}s (${attempt}/${UPDATE_RETRY_DELAYS_MS.length})`,
				}),
		});
	}

	private async withProgress(
		action: ProgressEvent["action"],
		source: string,
		message: string,
		operation: () => Promise<void>,
	): Promise<void> {
		this.emitProgress({ type: "start", action, source, message });
		try {
			await operation();
			this.emitProgress({ type: "complete", action, source });
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.emitProgress({ type: "error", action, source, message: errorMessage });
			throw error;
		}
	}

	private getUserPackages(settings = this.settingsManager.getGlobalSettings()): readonly PackageSource[] {
		const configured = settings.packages ?? [];
		const distribution = this.settingsManager.distributionPackages;
		if (distribution.length === 0 || !this.settingsManager.getEnableBuiltinPackages()) return configured;

		const excluded = new Set(
			configured.map((pkg) => this.getPackageIdentity(this.getPackageSourceString(pkg), "user")),
		);
		// Settings files are not validated when read.
		if (Array.isArray(settings.disabledPackages)) {
			for (const source of settings.disabledPackages) {
				if (typeof source === "string") excluded.add(this.getPackageIdentity(source, "user"));
			}
		}
		return [
			...configured,
			...distribution.filter(
				(pkg) => !excluded.has(this.getPackageIdentity(this.getPackageSourceString(pkg), "user")),
			),
		];
	}

	async resolve(onMissing?: (source: string) => Promise<MissingSourceAction>): Promise<ResolvedPaths> {
		const accumulator = this.createAccumulator();
		const globalSettings = this.settingsManager.getGlobalSettings();
		const projectSettings = this.settingsManager.getProjectSettings();

		// Collect all packages with scope (project first so cwd resources win collisions)
		const allPackages: Array<{ pkg: PackageSource; scope: SourceScope }> = [];
		for (const pkg of projectSettings.packages ?? []) {
			allPackages.push({ pkg, scope: "project" });
		}
		for (const pkg of this.getUserPackages(globalSettings)) {
			allPackages.push({ pkg, scope: "user" });
		}

		// Dedupe: project scope wins over global for same package identity
		const packageSources = this.dedupePackages(allPackages);
		const installFailures = await this.resolvePackageSources(packageSources, accumulator, onMissing);

		const globalBaseDir = this.agentDir;
		const projectBaseDir = join(this.cwd, CONFIG_DIR_NAME);

		for (const resourceType of RESOURCE_TYPES) {
			const target = this.getTargetMap(accumulator, resourceType);
			const globalEntries = (globalSettings[resourceType] ?? []) as string[];
			const projectEntries = (projectSettings[resourceType] ?? []) as string[];
			this.resolveLocalEntries(
				projectEntries,
				resourceType,
				target,
				{
					source: "local",
					scope: "project",
					origin: "top-level",
				},
				projectBaseDir,
			);
			this.resolveLocalEntries(
				globalEntries,
				resourceType,
				target,
				{
					source: "local",
					scope: "user",
					origin: "top-level",
				},
				globalBaseDir,
			);
		}

		this.addAutoDiscoveredResources(accumulator, globalSettings, projectSettings, globalBaseDir, projectBaseDir);

		const builtinSkillsDir = getBuiltinSkillsDir();
		for (const path of collectAutoSkillEntries(builtinSkillsDir, "pi")) {
			this.addResource(
				accumulator.skills,
				path,
				{ source: "builtin", scope: "user", origin: "top-level", baseDir: builtinSkillsDir },
				true,
			);
		}

		// Built-in extensions are enabled unless the user `extensions` setting excludes them, for example
		// with `-builtin:mcp`. A matching `+`, `-`, or `!` entry in the project setting overrides that.
		for (const name of this.builtinExtensions) {
			const path = `${BUILTIN_PATH_PREFIX}${name}`;
			const projectEnabled = applyAutoloadDisabledPatterns(
				[path],
				getOverridePatterns(projectSettings.extensions ?? []),
				projectBaseDir,
			).get(path);
			this.addResource(
				accumulator.extensions,
				path,
				{ source: "builtin", scope: projectEnabled === undefined ? "user" : "project", origin: "top-level" },
				projectEnabled ?? isEnabledByOverrides(path, globalSettings.extensions ?? [], globalBaseDir),
			);
		}

		return { ...this.toResolvedPaths(accumulator), installFailures };
	}

	async resolveExtensionSources(
		sources: string[],
		options?: { local?: boolean; temporary?: boolean },
	): Promise<ResolvedPaths> {
		const accumulator = this.createAccumulator();
		const scope: SourceScope = options?.temporary ? "temporary" : options?.local ? "project" : "user";
		// `-e builtin:<name>` loads a built-in extension; the resource loader reports unknown names.
		for (const source of sources.filter((source) => source.startsWith(BUILTIN_PATH_PREFIX))) {
			this.addResource(accumulator.extensions, source, { source: "builtin", scope, origin: "top-level" }, true);
		}
		const packageSources = sources
			.filter((source) => !source.startsWith(BUILTIN_PATH_PREFIX))
			.map((source) => ({ pkg: source as PackageSource, scope }));
		const installFailures = await this.resolvePackageSources(packageSources, accumulator);
		return { ...this.toResolvedPaths(accumulator), installFailures };
	}

	listConfiguredPackages(): ConfiguredPackage[] {
		const projectSettings = this.settingsManager.getProjectSettings();
		const configuredPackages: ConfiguredPackage[] = [];

		for (const pkg of this.getUserPackages()) {
			const source = typeof pkg === "string" ? pkg : pkg.source;
			configuredPackages.push({
				source,
				scope: "user",
				filtered: typeof pkg === "object",
				installedPath: this.getInstalledPath(source, "user"),
			});
		}

		for (const pkg of projectSettings.packages ?? []) {
			const source = typeof pkg === "string" ? pkg : pkg.source;
			configuredPackages.push({
				source,
				scope: "project",
				filtered: typeof pkg === "object",
				installedPath: this.getInstalledPath(source, "project"),
			});
		}

		return configuredPackages;
	}

	async install(source: string, options?: { local?: boolean }): Promise<void> {
		const parsed = this.parseSource(source);
		const scope: SourceScope = options?.local ? "project" : "user";
		this.assertProjectTrustedForScope(scope);
		await this.withProgress("install", source, `Installing ${source}...`, async () => {
			if (parsed.type === "npm") {
				await this.installNpm(parsed, scope, false);
				return;
			}
			if (parsed.type === "git") {
				await this.installGit(parsed, scope);
				return;
			}
			if (parsed.type === "local") {
				const resolved = this.resolvePath(parsed.path);
				if (!existsSync(resolved)) {
					throw new Error(`Path does not exist: ${resolved}`);
				}
				await this.prepareInstalledPackage(resolved);
				return;
			}
			throw new Error(`Unsupported install source: ${source}`);
		});
	}

	async installAndPersist(source: string, options?: { local?: boolean }): Promise<void> {
		await this.install(source, options);
		this.addSourceToSettings(source, options);
	}

	async remove(source: string, options?: { local?: boolean }): Promise<void> {
		const parsed = this.parseSource(source);
		const scope: SourceScope = options?.local ? "project" : "user";
		this.assertProjectTrustedForScope(scope);
		await this.withProgress("remove", source, `Removing ${source}...`, async () => {
			if (parsed.type === "npm") {
				await this.uninstallNpm(parsed, scope);
				return;
			}
			if (parsed.type === "git") {
				await this.removeGit(parsed, scope);
				return;
			}
			if (parsed.type === "local") {
				return;
			}
			throw new Error(`Unsupported remove source: ${source}`);
		});
	}

	async removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean> {
		await this.remove(source, options);
		return this.removeSourceFromSettings(source, options);
	}

	async update(source?: string): Promise<void> {
		const globalSettings = this.settingsManager.getGlobalSettings();
		globalSettings.packages = [...this.getUserPackages(globalSettings)];
		const projectSettings = this.settingsManager.getProjectSettings();
		const identity = source ? this.getPackageIdentity(source) : undefined;
		let matched = false;
		const updateSources: ConfiguredUpdateSource[] = [];
		const userSources = (globalSettings.packages ?? []).map((pkg) => ({ pkg, scope: "user" as const }));

		for (const pkg of globalSettings.packages ?? []) {
			const sourceStr = typeof pkg === "string" ? pkg : pkg.source;
			if (identity && this.getPackageIdentity(sourceStr, "user") !== identity) continue;
			matched = true;
			updateSources.push({ source: sourceStr, scope: "user" });
		}
		for (const pkg of projectSettings.packages ?? []) {
			const sourceStr = typeof pkg === "string" ? pkg : pkg.source;
			if (identity && this.getPackageIdentity(sourceStr, "project") !== identity) continue;
			matched = true;
			// A filtering delta over a user package loads from the user install, which is updated above.
			if (this.findAutoloadDeltaBase(pkg, "project", userSources)) continue;
			updateSources.push({ source: sourceStr, scope: "project" });
		}

		if (source && !matched) {
			throw new Error(
				this.buildNoMatchingPackageMessage(source, [
					...(globalSettings.packages ?? []),
					...(projectSettings.packages ?? []),
				]),
			);
		}

		await this.updateConfiguredSources(updateSources);
	}

	private async updateConfiguredSources(sources: ConfiguredUpdateSource[]): Promise<void> {
		if (isOfflineModeEnabled() || sources.length === 0) {
			return;
		}

		const npmCandidates: NpmUpdateTarget[] = [];
		const gitCandidates: GitUpdateTarget[] = [];

		for (const entry of sources) {
			const parsed = this.parseSource(entry.source);
			// Fixed npm source versions can still have floating runtime dependencies.
			if (parsed.type === "npm") {
				npmCandidates.push({ ...entry, parsed });
			} else if (parsed.type === "git") {
				gitCandidates.push({ ...entry, parsed });
			}
		}

		const npmCheckTasks = npmCandidates.map((entry) => async () => {
			if (entry.parsed.pinned) return { entry, shouldUpdate: false };
			const check = await this.shouldUpdateNpmSource(entry.parsed, entry.scope);
			return {
				entry: { ...entry, installedVersion: check.installedVersion, targetVersion: check.targetVersion },
				shouldUpdate: check.shouldUpdate,
			};
		});
		const npmCheckResults = await this.runWithConcurrency(npmCheckTasks, UPDATE_CHECK_CONCURRENCY);
		const userNpmUpdates: NpmUpdateTarget[] = [];
		const projectNpmUpdates: NpmUpdateTarget[] = [];
		const npmUpdates = npmCheckResults.filter((result) => result.shouldUpdate);
		for (const result of npmUpdates) {
			if (result.entry.scope === "user") {
				userNpmUpdates.push(result.entry);
			} else {
				projectNpmUpdates.push(result.entry);
			}
		}

		const dependencyOutcomes: NpmDependencyUpdateOutcome[] = [];
		const tasks: Promise<void>[] = [];
		for (const scope of ["user", "project"] as const) {
			const candidates = npmCandidates.filter((entry) => entry.scope === scope);
			if (candidates.length === 0) continue;
			const sourceUpdates = scope === "user" ? userNpmUpdates : projectNpmUpdates;
			tasks.push(
				(async () => {
					const updating = new Set(sourceUpdates.map((entry) => entry.parsed.name));
					// A current version still has to be recorded. `bun update <name>` exits
					// when that name is missing from an existing bun.lock, and a package that
					// is only present as files is invisible to the next Bun install.
					const mergeOnly = this.npmSourcesAbsentFromEmbeddedProject(
						candidates,
						this.getNpmInstallRoot(scope, false),
					).filter((entry) => {
						if (updating.has(entry.parsed.name)) return false;
						const checked = npmCheckResults.find(
							(result) => result.entry.source === entry.source && result.entry.scope === entry.scope,
						);
						const installed = checked?.entry.installedVersion;
						const target = checked?.entry.targetVersion;
						// Recording `name@latest` would replace a newer installed copy.
						return !(installed && target && gt(installed, target));
					});
					await this.updateNpmBatch([...sourceUpdates, ...mergeOnly], scope);
					const scopeLabel = scope === "project" ? " (project)" : "";
					for (const entry of mergeOnly) {
						this.emitProgress({
							type: "result",
							action: "update",
							subject: "package",
							source: entry.source,
							message: `${entry.source}${scopeLabel} merged into the Bun-managed install`,
						});
					}
					dependencyOutcomes.push(...(await this.updateNpmDependencies(candidates, scope)));
				})(),
			);
		}
		const gitUpdates: UpdatedPackage[] = [];
		if (gitCandidates.length > 0) {
			const gitTasks = gitCandidates.map(
				(entry) => async () =>
					this.withProgress("update", entry.source, `Updating ${entry.source}...`, async () => {
						const targetDir = this.getGitInstallPath(entry.parsed, entry.scope);
						const from = await this.getGitHead(targetDir);
						const changes = await this.updateGit(entry.parsed, entry.scope);
						// Stubbed git updates in callers' tests resolve without a change list.
						for (const change of changes ?? []) {
							dependencyOutcomes.push({ ...change, source: entry.source, scope: entry.scope });
						}
						const to = await this.getGitHead(targetDir);
						if (from !== to) {
							gitUpdates.push({ source: entry.source, type: "git", scope: entry.scope, from, to });
						}
					}),
			);
			tasks.push(this.runWithConcurrency(gitTasks, GIT_UPDATE_CONCURRENCY).then(() => {}));
		}

		await Promise.all(tasks);

		const updated: UpdatedPackage[] = [];
		for (const { entry } of npmUpdates) {
			const installedPath = this.getManagedNpmInstallPath(entry.parsed, entry.scope);
			const to = existsSync(installedPath) ? this.getInstalledNpmVersion(installedPath) : undefined;
			if (to !== entry.installedVersion) {
				updated.push({ source: entry.source, type: "npm", scope: entry.scope, from: entry.installedVersion, to });
			}
		}
		// Keep git results in configured order, independent of completion order.
		for (const entry of gitCandidates) {
			const update = gitUpdates.find((u) => u.source === entry.source && u.scope === entry.scope);
			if (update) updated.push(update);
		}

		// Report each changed package, e.g. "npm:foo 1.2.0 -> 1.3.0".
		for (const pkg of updated) {
			const format = (value: string | undefined) =>
				value === undefined ? "(none)" : pkg.type === "git" ? value.slice(0, 7) : value;
			const scope = pkg.scope === "project" ? " (project)" : "";
			this.emitProgress({
				type: "result",
				action: "update",
				subject: "package",
				source: pkg.source,
				message: `${pkg.source}${scope} ${format(pkg.from)} -> ${format(pkg.to)}`,
			});
		}

		const orderedDependencyOutcomes = sources.flatMap((entry) =>
			dependencyOutcomes.filter((outcome) => outcome.source === entry.source && outcome.scope === entry.scope),
		);
		for (const outcome of orderedDependencyOutcomes) {
			const scope = outcome.scope === "project" ? " (project)" : "";
			if (outcome.kind === "updated") {
				this.emitProgress({
					type: "result",
					action: "update",
					subject: "dependency",
					source: outcome.source,
					message: `${outcome.name} (dependency of ${outcome.source}${scope}) ${outcome.from} -> ${outcome.to}`,
				});
				continue;
			}
			const message =
				outcome.kind === "unchanged"
					? `${outcome.name} (dependency of ${outcome.source}${scope}) is still ${outcome.to} after update`
					: outcome.phase === "check"
						? `Could not verify whether dependency ${outcome.name} of ${outcome.source}${scope} can be updated; leaving it unchanged`
						: `Could not verify whether dependency ${outcome.name} of ${outcome.source}${scope} changed after update`;
			this.emitProgress({ type: "progress", action: "update", source: outcome.source, message });
		}
	}

	private async getGitHead(targetDir: string): Promise<string | undefined> {
		if (!existsSync(targetDir)) return undefined;
		try {
			const head = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
				cwd: targetDir,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			return head.trim() || undefined;
		} catch {
			return undefined;
		}
	}

	private async shouldUpdateNpmSource(
		source: NpmSource,
		scope: InstalledSourceScope,
	): Promise<{ shouldUpdate: boolean; installedVersion?: string; targetVersion?: string }> {
		const installedPath = this.getManagedNpmInstallPath(source, scope);
		const installedVersion = existsSync(installedPath) ? this.getInstalledNpmVersion(installedPath) : undefined;
		if (!installedVersion) {
			return { shouldUpdate: true };
		}

		try {
			const targetVersion = await this.withUpdateRetry(source.spec, () =>
				this.getLatestNpmVersion(source.version ? source.spec : source.name, source.range, scope),
			);
			return { shouldUpdate: gt(targetVersion, installedVersion), installedVersion, targetVersion };
		} catch (cause) {
			const npmCommand = this.getNpmCommand();
			if (
				npmCommand.embeddedBun ||
				(DISTRIBUTION === "xz-dev" &&
					!this.settingsManager.getNpmCommand() &&
					extensionNodeToolchainDirectory() !== undefined)
			) {
				const managerLabel = npmCommand.embeddedBun ? "Bun" : "npm";
				const reason = cause instanceof Error ? cause.message : String(cause);
				console.warn(
					`Warning: Cannot verify update for ${source.spec}: ${reason}\n` +
						`Continuing with ${managerLabel}; installed version ${installedVersion} may be downgraded.`,
				);
			}
			// Preserve the existing lookup-error policy for explicitly configured managers and other installations.
			return { shouldUpdate: true, installedVersion };
		}
	}

	private declaredNpmDependencyNames(installRoot: string): Set<string> {
		const names = new Set<string>();
		const manifestPath = join(installRoot, "package.json");
		if (!existsSync(manifestPath)) return names;
		// A present manifest that does not parse must reject the update. Swallowing it
		// looks like "nothing declared" and the install path would replace the file.
		const manifest = JSON.parse(stripBom(readFileSync(manifestPath, "utf8"))) as {
			dependencies?: Record<string, unknown>;
			devDependencies?: Record<string, unknown>;
			optionalDependencies?: Record<string, unknown>;
		};
		for (const dependencies of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies]) {
			if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) continue;
			for (const [name, value] of Object.entries(dependencies)) {
				if (typeof value === "string") names.add(name);
			}
		}
		return names;
	}

	/** Names in a readable text bun.lock. Undefined when there is no text lock or it cannot be parsed. */
	private lockedBunPackageNames(installRoot: string): Set<string> | undefined {
		const lockPath = join(installRoot, "bun.lock");
		if (!existsSync(lockPath)) return undefined;
		try {
			return new Set(parseBunLockfilePackages(readFileSync(lockPath, "utf8")).map((entry) => entry.name));
		} catch {
			// An unsupported lock is not evidence that a registered package is absent.
			return undefined;
		}
	}

	/**
	 * Registered packages embedded Bun will not update until they are in package.json
	 * and, when a text lock already exists, in that lock.
	 */
	private npmSourcesAbsentFromEmbeddedProject(sources: NpmUpdateTarget[], installRoot: string): NpmUpdateTarget[] {
		if (!this.getNpmCommand().embeddedBun) return [];
		const declared = this.declaredNpmDependencyNames(installRoot);
		const locked = this.lockedBunPackageNames(installRoot);
		return sources.filter(
			({ parsed }) => !declared.has(parsed.name) || (locked !== undefined && !locked.has(parsed.name)),
		);
	}

	private async updateNpmBatch(sources: NpmUpdateTarget[], scope: InstalledSourceScope): Promise<void> {
		if (sources.length === 0) {
			return;
		}

		const sourceLabel = sources.length === 1 ? sources[0].source : `${scope} npm packages`;
		const message = sources.length === 1 ? `Updating ${sources[0].source}...` : `Updating ${scope} npm packages...`;
		const specs = sources.map((entry) => (entry.parsed.version ? entry.parsed.spec : `${entry.parsed.name}@latest`));

		await this.withProgress("update", sourceLabel, message, async () => {
			if (this.getNpmCommand().embeddedBun) {
				const installRoot = this.getNpmInstallRoot(scope, false);
				this.ensureNpmProject(installRoot);
				// Bun update requires manifest declarations, not just Pi settings or installed files (#6).
				const declared = this.declaredNpmDependencyNames(installRoot);
				const missing = sources.filter(({ parsed }) => !declared.has(parsed.name));
				if (missing.length > 0) {
					await this.withUpdateRetry(sourceLabel, () =>
						this.runNpmCommand(
							this.getNpmInstallArgs(
								missing.map(({ parsed }) => (parsed.version ? parsed.spec : `${parsed.name}@latest`)),
								installRoot,
							),
						),
					);
				}
				await this.withUpdateRetry(sourceLabel, () =>
					this.runNpmCommand(["update", ...specs, "--cwd", installRoot, "--omit=peer"]),
				);
			} else {
				await this.withUpdateRetry(sourceLabel, () => this.installNpmBatch(specs, scope));
				if (this.getPackageManagerName() === "npm") {
					this.recordUnpinnedNpmUpdatesAsLatest(sources, this.getNpmInstallRoot(scope, false));
				}
			}
		});

		for (const entry of sources) {
			await this.prepareInstalledPackage(this.getNpmInstallPath(entry.parsed, scope));
		}
		this.reportUnchangedNpmUpdates(sources, scope);
	}

	/**
	 * npm records name@latest as the resolved ^version in package.json, while embedded Bun keeps
	 * the latest tag that pi update uses for unpinned sources. Restore latest for unpinned
	 * sources so the managed manifest keeps the same declaration under both package managers.
	 */
	private recordUnpinnedNpmUpdatesAsLatest(sources: NpmUpdateTarget[], installRoot: string): void {
		const packageJsonPath = join(installRoot, "package.json");
		if (!existsSync(packageJsonPath)) return;
		const manifest = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as { dependencies?: Record<string, string> };
		if (!manifest.dependencies) return;
		let changed = false;
		for (const { parsed } of sources) {
			if (parsed.version || manifest.dependencies[parsed.name] === undefined) continue;
			if (manifest.dependencies[parsed.name] === "latest") continue;
			manifest.dependencies[parsed.name] = "latest";
			changed = true;
		}
		if (changed) writeFileSync(packageJsonPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
	}

	/**
	 * npm can resolve stale registry metadata shortly after a publish and install the old
	 * version without an error. Warn when an announced update did not change the installed version.
	 */
	private reportUnchangedNpmUpdates(sources: NpmUpdateTarget[], scope: InstalledSourceScope): void {
		for (const entry of sources) {
			if (!entry.installedVersion || !entry.targetVersion) {
				continue;
			}
			const installedPath = this.getManagedNpmInstallPath(entry.parsed, scope);
			const versionAfter = this.getInstalledNpmVersion(installedPath);
			if (versionAfter !== entry.installedVersion) {
				continue;
			}
			this.emitProgress({
				type: "progress",
				action: "update",
				source: entry.source,
				message: `${entry.source} is still ${versionAfter} (registry reports ${entry.targetVersion}); npm registry metadata may be stale, try again in a few minutes`,
			});
		}
	}

	/** Bundle installed extensions and record the load plan. A failure here does not fail install. */
	private async prepareInstalledPackage(dir: string): Promise<void> {
		let pending = pendingExtensionPrepare.get(this);
		if (!pending) {
			pending = new Set();
			pendingExtensionPrepare.set(this, pending);
		}
		pending.add(dir);
		if ((extensionPrepareDepth.get(this) ?? 0) === 0) await this.settleInstalledExtensions();
	}

	/** Write decisions queued by install and update. A batch in progress waits until dependencies have settled. */
	async settleInstalledExtensions(): Promise<void> {
		if ((extensionPrepareDepth.get(this) ?? 0) > 0) return;
		const pending = pendingExtensionPrepare.get(this);
		if (!pending || pending.size === 0) return;
		const dirs = [...pending];
		pending.clear();
		for (const dir of dirs) {
			try {
				const { prepareInstalledExtension } = await import("./extensions/extension-load-plan.ts");
				await prepareInstalledExtension(dir, { revision: this.installedPackageRevision(dir) });
				if (isBundledNode && process.env.PI_EXTENSION_LOAD_DEBUG === "1") {
					const { jitiTransforms } = takeExtensionStartupDelta();
					process.stderr.write(`pi: extension-prepare ${dir} jitiTransforms=${jitiTransforms}\n`);
				}
				this.excludeExtensionLoadMetadata(dir);
			} catch (error) {
				if (process.env.PI_EXTENSION_LOAD_DEBUG === "1") {
					const message = error instanceof Error ? error.message : String(error);
					process.stderr.write(`pi: extension-load prepare failed ${dir} ${message}\n`);
				}
			}
		}
	}

	/** Pi's load plan is not package source. A git checkout should not show it as untracked. */
	private excludeExtensionLoadMetadata(dir: string): void {
		const gitDir = join(dir, ".git");
		if (!existsSync(gitDir)) return;
		const excludePath = join(gitDir, "info", "exclude");
		mkdirSync(dirname(excludePath), { recursive: true });
		let text = "";
		try {
			text = readFileSync(excludePath, "utf8");
		} catch {
			text = "";
		}
		const lines = [".pi-extension-load.json", ".pi-bundles/"];
		const missing = lines.filter((line) => !text.split("\n").includes(line));
		if (missing.length === 0) return;
		const prefix = text.length === 0 || text.endsWith("\n") ? text : `${text}\n`;
		writeFileSync(excludePath, `${prefix}${missing.join("\n")}\n`);
	}

	private installedPackageRevision(dir: string): string | undefined {
		return extensionInstallRevision(dir);
	}

	private async installNpmBatch(specs: string[], scope: InstalledSourceScope): Promise<void> {
		const installRoot = this.getNpmInstallRoot(scope, false);
		this.ensureNpmProject(installRoot);
		await this.runNpmCommand(this.getNpmInstallArgs(specs, installRoot));
	}

	private groupDependencyUpdateCandidates(candidates: NpmDependencyUpdateCandidate[]): Map<string, string[]> {
		const updates = new Map<string, string[]>();
		for (const candidate of candidates) {
			for (const source of candidate.owners) {
				const names = updates.get(source) ?? [];
				if (!names.includes(candidate.name)) names.push(candidate.name);
				updates.set(source, names);
			}
		}
		return updates;
	}

	private async confirmBunDependencyUpdates(
		candidates: NpmDependencyUpdateCandidate[],
		installRoot: string,
	): Promise<{ confirmed: NpmDependencyUpdateCandidate[]; uncertain: NpmDependencyUpdateCandidate[] }> {
		const passthrough = candidates.filter((candidate) => candidate.target === undefined);
		const registry = candidates.filter((candidate) => candidate.target !== undefined);
		if (registry.length === 0) return { confirmed: passthrough, uncertain: [] };
		if (isOfflineModeEnabled()) {
			return { confirmed: passthrough, uncertain: registry };
		}
		if (!existsSync(join(installRoot, "bun.lock"))) {
			// Without a text lock there are no hidden lock constraints for the preflight to prove.
			return { confirmed: candidates, uncertain: [] };
		}

		let temporaryRoot: string | undefined;
		try {
			temporaryRoot = mkdtempSync(join(getExtensionTempFolder(this.agentDir), "bun-update-plan-"));
			for (const file of ["package.json", "bun.lock", "bunfig.toml", ".npmrc"]) {
				const path = join(installRoot, file);
				if (existsSync(path)) copyFileSync(path, join(temporaryRoot, file));
			}
			const beforeEntries = parseBunLockfilePackages(readFileSync(join(temporaryRoot, "bun.lock"), "utf8"));
			const names = [...new Set(registry.map((candidate) => candidate.name))];
			const npmCommand = this.getNpmCommand();
			await this.runCommandCapture(
				npmCommand.command,
				[
					...npmCommand.args,
					"update",
					...names,
					"--cwd",
					temporaryRoot,
					"--omit=dev",
					"--omit=peer",
					"--lockfile-only",
					"--ignore-scripts",
				],
				{
					cwd: temporaryRoot,
					timeoutMs: NETWORK_TIMEOUT_MS,
					...(npmCommand.embeddedBun ? { env: { BUN_BE_BUN: "1" } } : {}),
				},
			);
			const afterEntries = parseBunLockfilePackages(readFileSync(join(temporaryRoot, "bun.lock"), "utf8"));
			const confirmed = [...passthrough];
			const uncertain: NpmDependencyUpdateCandidate[] = [];
			for (const result of classifyBunLockfileUpdates(beforeEntries, afterEntries, registry)) {
				if (result.outcome.kind === "advanced") confirmed.push(result.candidate);
				else if (result.outcome.kind === "unknown") uncertain.push(result.candidate);
			}
			return { confirmed, uncertain };
		} catch {
			return { confirmed: passthrough, uncertain: registry };
		} finally {
			if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
		}
	}

	private async getNpmDependencyUpdates(
		sources: NpmUpdateTarget[],
		scope: InstalledSourceScope,
	): Promise<NpmDependencyUpdatePlan> {
		const empty = { updates: new Map<string, string[]>(), confirmed: [], uncertain: [] };
		if (sources.length === 0) return empty;
		const manager = this.getPackageManagerName();
		if (!["npm", "bun", "pnpm"].includes(manager)) return empty;
		const installRoot = this.getNpmInstallRoot(scope, false);
		const candidates = await this.getDependencyUpdateCandidates(
			getNpmRuntimeDependencies(installRoot),
			new Map(sources.map((entry) => [entry.source, [entry.parsed.name]])),
			manager === "pnpm" || this.getNpmCommand().embeddedBun ? installRoot : this.cwd,
			installRoot,
		);
		const plan =
			manager === "bun"
				? await this.confirmBunDependencyUpdates(candidates, installRoot)
				: { confirmed: candidates, uncertain: [] };
		return { ...plan, updates: this.groupDependencyUpdateCandidates(plan.confirmed) };
	}

	private async getDependencyUpdateCandidates(
		dependencies: Map<string, NpmRuntimeDependency[]>,
		sources: Map<string, string[]>,
		metadataCwd = this.cwd,
		installRoot = metadataCwd,
	): Promise<NpmDependencyUpdateCandidate[]> {
		if (this.getPackageManagerName() === "pnpm") {
			// shortcut: native workspace settings can alter unenumerated roots; skip until their graph is supported.
			const env = getEnv();
			if (env.NPM_CONFIG_WORKSPACE_DIR ?? env.npm_config_workspace_dir) return [];
			for (let directory = canonicalizePath(metadataCwd); ; directory = dirname(directory)) {
				if (existsSync(join(directory, "pnpm-workspace.yaml")) || existsSync(join(directory, "pnpm-workspace.yml")))
					return [];
				if (dirname(directory) === directory) break;
			}
		}
		const affected = new Map<string, Set<NpmRuntimeDependency>>();
		for (const entries of dependencies.values()) {
			for (const dependency of entries) {
				const instances = affected.get(dependency.name) ?? new Set<NpmRuntimeDependency>();
				instances.add(dependency);
				affected.set(dependency.name, instances);
			}
		}
		const owners = new Map<NpmRuntimeDependency, string[]>();
		for (const [source, packages] of sources) {
			for (const dependency of new Set(packages.flatMap((name) => dependencies.get(name) ?? []))) {
				if (dependency.blocked || dependency.ranges.some((range) => valid(range))) continue;
				const entries = owners.get(dependency) ?? [];
				entries.push(source);
				owners.set(dependency, entries);
			}
		}
		const names = [...new Set([...owners.keys()].map((dependency) => dependency.name))].filter(
			isSafeDependencyTarget,
		);
		const checks = names.map(
			(name) => async (): Promise<Array<{ instance: NpmRuntimeDependency; target: string | undefined }>> => {
				const instances = [...(affected.get(name) ?? [])];
				if (instances.some((instance) => instance.blocked)) return [];
				if (instances.some((instance) => instance.specs.some((spec) => !validRange(spec)))) {
					const env = getEnv();
					// Repository-directed Git environment can redirect owned metadata writes; leave it untouched and skip.
					if (
						[
							"GIT_DIR",
							"GIT_COMMON_DIR",
							"GIT_WORK_TREE",
							"GIT_INDEX_FILE",
							"GIT_OBJECT_DIRECTORY",
							"GIT_ALTERNATE_OBJECT_DIRECTORIES",
							"GIT_QUARANTINE_PATH",
						].some((key) => env[key] !== undefined)
					)
						return [];
					const target = await getGitDependencyTarget(
						name,
						instances,
						installRoot,
						this.getPackageManagerName(),
						() => getExtensionTempFolder(this.agentDir),
						(args) => this.runGitRemoteCommand(installRoot, args),
					);
					if (!target || !target.manifest || typeof target.manifest !== "object" || Array.isArray(target.manifest))
						return [];
					const manifest = target.manifest as Record<string, unknown>;
					const version = manifest.version;
					if (
						manifest.name !== name ||
						typeof version !== "string" ||
						!valid(version) ||
						!isSupportedNpmRelease(manifest, version) ||
						instances.some((instance) => gt(instance.version, version))
					)
						return [];
					return target.changed
						.filter((instance) => owners.has(instance))
						.map((instance) => ({ instance, target: undefined }));
				}
				try {
					const metadata = (await this.getNpmMetadata(name, ["versions", "dist-tags"], metadataCwd)) as {
						versions?: unknown;
						"dist-tags"?: { latest?: unknown };
					};
					const latest = metadata?.["dist-tags"]?.latest;
					if (typeof latest !== "string" || !valid(latest) || !Array.isArray(metadata.versions)) return [];
					const versions = metadata.versions.filter(
						(version): version is string => typeof version === "string" && valid(version) !== null,
					);
					if (!versions.includes(latest)) return [];
					const targets = new Map<NpmRuntimeDependency, string>();
					// Bare-name updates affect every instance, including unselected plugins' dependencies.
					for (const instance of affected.get(name) ?? []) {
						if (!instance.ranges.every((range) => satisfies(instance.version, range))) return [];
						const choices = instance.ranges.map((range) =>
							satisfies(latest, range) ? latest : maxSatisfying(versions, range),
						);
						const target = choices[0];
						// shortcut: conflicting shared selections need graph restructuring; skip the whole name.
						if (!target || choices.some((choice) => choice !== target) || gt(instance.version, target)) return [];
						targets.set(instance, target);
					}
					const forward = [...targets].filter(
						([instance, target]) => owners.has(instance) && gt(target, instance.version),
					);
					if (forward.length === 0) return [];
					for (const target of new Set(targets.values())) {
						const release = await this.getNpmMetadata(
							`${name}@${target}`,
							["version", "os", "cpu", "engines"],
							metadataCwd,
						);
						// Do not fall back to an eligible version that the name-wide command will not select.
						if (!isSupportedNpmRelease(release, target)) return [];
					}
					return forward.map(([instance, target]) => ({ instance, target }));
				} catch {
					return [];
				}
			},
		);
		const candidates: NpmDependencyUpdateCandidate[] = [];
		for (const check of (await this.runWithConcurrency(checks, UPDATE_CHECK_CONCURRENCY)).flat()) {
			const checkOwners = owners.get(check.instance) ?? [];
			if (checkOwners.length > 0) {
				candidates.push({
					name: check.instance.name,
					version: check.instance.version,
					instance: check.instance,
					target: check.target,
					owners: checkOwners,
				});
			}
		}
		return candidates;
	}

	private async getDependencyUpdates(
		dependencies: Map<string, NpmRuntimeDependency[]>,
		sources: Map<string, string[]>,
		metadataCwd = this.cwd,
		installRoot = metadataCwd,
	): Promise<Map<string, string[]>> {
		return this.groupDependencyUpdateCandidates(
			await this.getDependencyUpdateCandidates(dependencies, sources, metadataCwd, installRoot),
		);
	}

	private async getGitDependencyUpdates(source: string, installedPath: string): Promise<string[]> {
		if (
			!existsSync(join(installedPath, "package.json")) ||
			!["npm", "bun", "pnpm"].includes(this.getPackageManagerName())
		)
			return [];
		try {
			// Tracked locks are author intent; generated installation locks may refresh.
			const locks = await this.runCommandCapture(
				"git",
				[
					"ls-files",
					"--",
					"package-lock.json",
					"npm-shrinkwrap.json",
					"bun.lock",
					"bun.lockb",
					"pnpm-lock.yaml",
					"yarn.lock",
				],
				{
					cwd: installedPath,
					timeoutMs: NETWORK_TIMEOUT_MS,
				},
			);
			if (locks) return [];
		} catch {
			return [];
		}
		const dependencies = getNpmRuntimeDependencies(installedPath, true);
		return (
			(
				await this.getDependencyUpdates(dependencies, new Map([[source, [...dependencies.keys()]]]), installedPath)
			).get(source) ?? []
		);
	}

	private async refreshRuntimeDependencies(
		names: string[],
		installRoot: string,
		preserveManifest = false,
	): Promise<void> {
		if (names.length === 0) return;
		if (!names.every(isSafeDependencyTarget)) throw new Error("Unsafe dependency update target");
		if (this.getPackageManagerName() === "pnpm") {
			// A warm pnpm cache can leave targeted indirect versions unchanged even during an online update.
			const cacheDir = mkdtempSync(join(getExtensionTempFolder(this.agentDir), "pnpm-update-"));
			try {
				await this.runNpmCommand(
					[
						"update",
						...names,
						"--dir",
						installRoot,
						"--depth",
						"Infinity",
						"--prod",
						"--no-save",
						"--offline=false",
						"--prefer-offline=false",
						"--cache-dir",
						cacheDir,
						"--config.auto-install-peers=false",
						"--config.strict-peer-dependencies=false",
						"--config.strict-dep-builds=false",
					],
					{ cwd: installRoot, update: true },
				);
			} finally {
				rmSync(cacheDir, { recursive: true, force: true });
			}
			return;
		}
		const args =
			this.getPackageManagerName() === "bun"
				? ["update", ...names, "--cwd", installRoot, "--omit=dev", "--omit=peer"]
				: ["update", ...names, "--prefix", installRoot, "--no-save", "--omit=dev", "--legacy-peer-deps"];
		if (!preserveManifest || this.getPackageManagerName() !== "bun") {
			await this.runNpmCommand(args, { ...(preserveManifest ? { cwd: installRoot } : {}), update: true });
			return;
		}
		const manifestPath = join(installRoot, "package.json");
		const originalBytes = readFileSync(manifestPath, "utf8");
		const original = JSON.parse(stripBom(originalBytes)) as Record<string, unknown>;
		const errors: unknown[] = [];
		try {
			await this.runNpmCommand(args, { cwd: installRoot, update: true });
		} catch (error) {
			errors.push(error);
		} finally {
			try {
				const current = JSON.parse(stripBom(readFileSync(manifestPath, "utf8"))) as Record<string, unknown>;
				for (const field of ["dependencies", "optionalDependencies"]) {
					const before = original[field];
					const after = current[field];
					if (
						!before ||
						typeof before !== "object" ||
						Array.isArray(before) ||
						!after ||
						typeof after !== "object" ||
						Array.isArray(after)
					)
						continue;
					const beforeDeps = before as Record<string, unknown>;
					const afterDeps = after as Record<string, unknown>;
					for (const name of names) {
						if (Object.hasOwn(beforeDeps, name) && Object.hasOwn(afterDeps, name))
							afterDeps[name] = beforeDeps[name];
					}
				}
				if (!isDeepStrictEqual(original, current)) {
					errors.push(new Error("Refusing to restore package.json: changes outside targeted dependency ranges"));
				} else {
					// Bun saves direct dependency ranges with the lock; retain the author's original bytes.
					writeFileSync(manifestPath, originalBytes, "utf8");
				}
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 1)
			throw new AggregateError(errors, "Dependency update failed and package.json restoration failed", {
				cause: errors[0],
			});
		if (errors.length === 1) throw errors[0];
	}

	private async updateNpmDependencies(
		sources: NpmUpdateTarget[],
		scope: InstalledSourceScope,
	): Promise<NpmDependencyUpdateOutcome[]> {
		const plan = await this.getNpmDependencyUpdates(sources, scope);
		const outcomes: NpmDependencyUpdateOutcome[] = [];
		const uncertain = new Set<string>();
		for (const candidate of plan.uncertain) {
			for (const source of candidate.owners) {
				const key = `${source}\0${candidate.name}\0${candidate.version}`;
				if (uncertain.has(key)) continue;
				uncertain.add(key);
				outcomes.push({
					kind: "unverified",
					phase: "check",
					source,
					scope,
					name: candidate.name,
					from: candidate.version,
				});
			}
		}
		const updates = plan.updates;
		const names = [...new Set([...updates.values()].flat())];
		if (names.length === 0) return outcomes;
		const installRoot = this.getNpmInstallRoot(scope, false);
		const sourceLabel = updates.size === 1 ? [...updates.keys()][0] : `${scope} npm packages`;
		await this.withProgress("update", sourceLabel, `Updating dependencies of ${sourceLabel}...`, async () => {
			await this.refreshRuntimeDependencies(names, installRoot);

			const dependenciesAfter = getNpmRuntimeDependencies(installRoot);
			const sourcePackages = new Map(sources.map((entry) => [entry.source, [entry.parsed.name]]));
			const reportable = new Map<string, { candidate: NpmDependencyUpdateCandidate; source: string }>();
			for (const candidate of plan.confirmed) {
				if (candidate.target === undefined) continue; // Non-registry refresh behavior is outside dependency result reporting.
				for (const source of candidate.owners) {
					reportable.set(`${source}\0${candidate.name}\0${candidate.version}`, { candidate, source });
				}
			}
			for (const { candidate, source } of reportable.values()) {
				const instances = new Set<NpmRuntimeDependency>();
				for (const packageName of sourcePackages.get(source) ?? []) {
					for (const dependency of dependenciesAfter.get(packageName) ?? []) {
						if (dependency.name === candidate.name) instances.add(dependency);
					}
				}
				const versions = new Set([...instances].map((dependency) => dependency.version).filter(Boolean));
				if (versions.size !== 1) {
					outcomes.push({
						kind: "unverified",
						phase: "result",
						source,
						scope,
						name: candidate.name,
						from: candidate.version,
					});
					continue;
				}
				const to = [...versions][0];
				if (
					to !== candidate.version &&
					(valid(to) === null || valid(candidate.version) === null || !gt(to, candidate.version))
				) {
					outcomes.push({
						kind: "unverified",
						phase: "result",
						source,
						scope,
						name: candidate.name,
						from: candidate.version,
					});
					continue;
				}
				outcomes.push({
					kind: to === candidate.version ? "unchanged" : "updated",
					source,
					scope,
					name: candidate.name,
					from: candidate.version,
					to,
				});
			}
		});
		return outcomes;
	}

	async checkForAvailableUpdates(): Promise<PackageUpdate[]> {
		if (isOfflineModeEnabled()) {
			return [];
		}

		const projectSettings = this.settingsManager.getProjectSettings();
		const allPackages: Array<{ pkg: PackageSource; scope: SourceScope }> = [];
		for (const pkg of projectSettings.packages ?? []) {
			allPackages.push({ pkg, scope: "project" });
		}
		for (const pkg of this.getUserPackages()) {
			allPackages.push({ pkg, scope: "user" });
		}

		const packageSources = this.dedupePackages(allPackages);
		const npmDependencyChecks = new Map<InstalledSourceScope, Promise<NpmDependencyUpdatePlan>>();
		const checks = packageSources
			.filter(
				(entry): entry is { pkg: PackageSource; scope: Exclude<SourceScope, "temporary"> } =>
					entry.scope !== "temporary" && !this.findAutoloadDeltaBase(entry.pkg, entry.scope, packageSources),
			)
			.map((entry) => async (): Promise<PackageUpdate | undefined> => {
				const source = typeof entry.pkg === "string" ? entry.pkg : entry.pkg.source;
				const parsed = this.parseSource(source);
				if (parsed.type === "local") {
					return undefined;
				}

				if (parsed.type === "npm") {
					const installedPath = this.getNpmInstallPath(parsed, entry.scope);
					if (!existsSync(installedPath)) {
						return undefined;
					}
					const hasUpdate =
						!parsed.pinned && (await this.npmHasAvailableUpdate(parsed, installedPath, entry.scope));
					let dependencyCheck = npmDependencyChecks.get(entry.scope);
					if (!dependencyCheck) {
						const sources: NpmUpdateTarget[] = [];
						for (const candidate of packageSources) {
							if (candidate.scope !== entry.scope) continue;
							const source = this.getPackageSourceString(candidate.pkg);
							const parsed = this.parseSource(source);
							if (parsed.type === "npm") sources.push({ source, parsed, scope: entry.scope });
						}
						dependencyCheck = this.getNpmDependencyUpdates(sources, entry.scope);
						npmDependencyChecks.set(entry.scope, dependencyCheck);
					}
					const hasDependencies = (await dependencyCheck).updates.has(source);
					if (!hasUpdate && !hasDependencies) return undefined;
					return {
						reason: hasUpdate ? (hasDependencies ? "both" : "package") : "dependencies",
						source,
						displayName: parsed.name,
						type: "npm",
						scope: entry.scope,
					};
				}

				const installedPath = this.getGitInstallPath(parsed, entry.scope);
				if (!existsSync(installedPath)) {
					return undefined;
				}
				const hasUpdate = !parsed.pinned && (await this.gitHasAvailableUpdate(installedPath));
				const hasDependencies = (await this.getGitDependencyUpdates(source, installedPath)).length > 0;
				if (!hasUpdate && !hasDependencies) return undefined;
				return {
					reason: hasUpdate ? (hasDependencies ? "both" : "package") : "dependencies",
					source,
					displayName: `${parsed.host}/${parsed.path}`,
					type: "git",
					scope: entry.scope,
				};
			});

		const results = await this.runWithConcurrency(checks, UPDATE_CHECK_CONCURRENCY);
		return results.filter((result): result is PackageUpdate => result !== undefined);
	}

	private async resolvePackageSources(
		sources: Array<{ pkg: PackageSource; scope: SourceScope }>,
		accumulator: ResourceAccumulator,
		onMissing?: (source: string) => Promise<MissingSourceAction>,
	): Promise<PackageInstallFailure[]> {
		const installFailures: PackageInstallFailure[] = [];
		for (const { pkg, scope } of sources) {
			const sourceStr = typeof pkg === "string" ? pkg : pkg.source;
			const filter = typeof pkg === "object" ? pkg : undefined;
			const deltaBase = this.findAutoloadDeltaBase(pkg, scope, sources);
			const resolvedSource = deltaBase?.source ?? sourceStr;
			const resolvedScope = deltaBase?.scope ?? scope;
			const parsed = this.parseSource(resolvedSource);
			const metadata: PathMetadata = {
				source: sourceStr,
				scope,
				origin: "package",
				skillOverrides: filter?.skillOverrides,
			};

			if (parsed.type === "local") {
				const baseDir = this.getBaseDirForScope(resolvedScope);
				this.resolveLocalExtensionSource(parsed, accumulator, filter, metadata, baseDir);
				continue;
			}

			const installMissing = async (): Promise<boolean> => {
				if (isOfflineModeEnabled()) return false;
				if (onMissing) {
					const action = await onMissing(resolvedSource);
					if (action === "skip") return false;
					if (action === "error") throw new Error(`Missing source: ${resolvedSource}`);
				}
				// A source that cannot be installed (no network, missing package, failing git prepare step)
				// must not abort startup. Skip its resources, like offline mode does, and report the failure.
				try {
					await this.withProgress("install", resolvedSource, `Installing ${resolvedSource}...`, () =>
						this.installParsedSource(parsed, resolvedScope),
					);
					return true;
				} catch (error) {
					installFailures.push({
						source: resolvedSource,
						scope: resolvedScope,
						message: error instanceof Error ? error.message : String(error),
					});
					return false;
				}
			};

			if (parsed.type === "npm") {
				let installedPath = this.getNpmInstallPath(parsed, resolvedScope);
				const needsInstall =
					!existsSync(installedPath) || !(await this.installedNpmMatchesConfiguredVersion(parsed, installedPath));
				if (
					!needsInstall &&
					resolvedScope === "temporary" &&
					!parsed.pinned &&
					(await this.npmHasAvailableUpdate(parsed, installedPath))
				) {
					// Temporary (-e) sources have no `pi update` path, so refresh unpinned ones on load like
					// temporary git sources. Like `pi update`, install `name@latest` for unversioned specs because a bare
					// `npm install name` keeps the range already saved in the temporary package.json.
					const spec = parsed.version ? parsed.spec : `${parsed.name}@latest`;
					try {
						await this.installNpm({ ...parsed, spec }, resolvedScope, true);
					} catch {
						// Keep the cached install if the refresh fails.
					}
				}
				if (needsInstall) {
					const installed = await installMissing();
					if (!installed) continue;
					installedPath = this.getNpmInstallPath(parsed, resolvedScope);
				}
				metadata.baseDir = installedPath;
				metadata.packageRoot = installedPath;
				this.collectPackageResources(installedPath, accumulator, filter, metadata);
				continue;
			}

			if (parsed.type === "git") {
				const installedPath = this.getGitInstallPath(parsed, resolvedScope);
				if (!existsSync(installedPath)) {
					const installed = await installMissing();
					if (!installed) continue;
				} else if (resolvedScope === "temporary" && !isOfflineModeEnabled()) {
					await this.refreshTemporaryGitSource(parsed, resolvedSource, installedPath);
				}
				metadata.baseDir = installedPath;
				metadata.packageRoot = installedPath;
				this.collectPackageResources(installedPath, accumulator, filter, metadata);
			}
		}
		return installFailures;
	}

	private findAutoloadDeltaBase(
		pkg: PackageSource,
		scope: SourceScope,
		sources: Array<{ pkg: PackageSource; scope: SourceScope }>,
	): { source: string; scope: SourceScope } | undefined {
		if (scope !== "project" || typeof pkg !== "object" || pkg.autoload !== false) return undefined;
		const identity = this.getPackageIdentity(pkg.source, scope);
		const userEntry = sources.find(
			(entry) =>
				entry.scope === "user" &&
				this.getPackageIdentity(this.getPackageSourceString(entry.pkg), "user") === identity,
		);
		return userEntry ? { source: this.getPackageSourceString(userEntry.pkg), scope: "user" } : undefined;
	}

	private resolveLocalExtensionSource(
		source: LocalSource,
		accumulator: ResourceAccumulator,
		filter: PackageFilter | undefined,
		metadata: PathMetadata,
		baseDir: string,
	): void {
		const resolved = this.resolvePathFromBase(source.path, baseDir);
		if (!existsSync(resolved)) {
			return;
		}

		try {
			const stats = statSync(resolved);
			if (stats.isFile()) {
				metadata.baseDir = dirname(resolved);
				this.addResource(accumulator.extensions, resolved, metadata, true);
				return;
			}
			if (stats.isDirectory()) {
				metadata.baseDir = resolved;
				metadata.packageRoot = resolved;
				const resources = this.collectPackageResources(resolved, accumulator, filter, metadata);
				if (!resources) {
					this.addResource(accumulator.extensions, resolved, metadata, true);
				}
			}
		} catch {
			return;
		}
	}

	private async installParsedSource(parsed: ParsedSource, scope: SourceScope): Promise<void> {
		if (parsed.type === "npm") {
			await this.installNpm(parsed, scope, scope === "temporary");
			return;
		}
		if (parsed.type === "git") {
			await this.installGit(parsed, scope);
			return;
		}
	}

	private getPackageSourceString(pkg: PackageSource): string {
		return typeof pkg === "string" ? pkg : pkg.source;
	}

	private getSourceMatchKeyForInput(source: string): string {
		const parsed = this.parseSource(source);
		if (parsed.type === "npm") {
			return `npm:${parsed.name}`;
		}
		if (parsed.type === "git") {
			return `git:${parsed.host}/${parsed.path}`;
		}
		return `local:${getPathComparisonKey(this.resolvePath(parsed.path))}`;
	}

	private getSourceMatchKeyForSettings(source: string, scope: SourceScope): string {
		const parsed = this.parseSource(source);
		if (parsed.type === "npm") {
			return `npm:${parsed.name}`;
		}
		if (parsed.type === "git") {
			return `git:${parsed.host}/${parsed.path}`;
		}
		const baseDir = this.getBaseDirForScope(scope);
		return `local:${getPathComparisonKey(this.resolvePathFromBase(parsed.path, baseDir))}`;
	}

	private buildNoMatchingPackageMessage(source: string, configuredPackages: PackageSource[]): string {
		const suggestion = this.findSuggestedConfiguredSource(source, configuredPackages);
		if (!suggestion) {
			return `No matching package found for ${source}`;
		}
		return `No matching package found for ${source}. Did you mean ${suggestion}?`;
	}

	private findSuggestedConfiguredSource(source: string, configuredPackages: PackageSource[]): string | undefined {
		const trimmedSource = source.trim();
		const suggestions = new Set<string>();

		for (const pkg of configuredPackages) {
			const sourceStr = this.getPackageSourceString(pkg);
			const parsed = this.parseSource(sourceStr);
			if (parsed.type === "npm") {
				if (trimmedSource === parsed.name || trimmedSource === parsed.spec) {
					suggestions.add(sourceStr);
				}
				continue;
			}
			if (parsed.type === "git") {
				const shorthand = `${parsed.host}/${parsed.path}`;
				const shorthandWithRef = parsed.ref ? `${shorthand}@${parsed.ref}` : undefined;
				if (trimmedSource === shorthand || (shorthandWithRef && trimmedSource === shorthandWithRef)) {
					suggestions.add(sourceStr);
				}
			}
		}

		return suggestions.values().next().value;
	}

	private packageSourcesMatch(existing: PackageSource, inputSource: string, scope: SourceScope): boolean {
		const left = this.getSourceMatchKeyForSettings(this.getPackageSourceString(existing), scope);
		const right = this.getSourceMatchKeyForInput(inputSource);
		return left === right;
	}

	private normalizePackageSourceForSettings(source: string, scope: SourceScope): string {
		const parsed = this.parseSource(source);
		if (parsed.type !== "local") {
			return source;
		}
		const baseDir = this.getBaseDirForScope(scope);
		const resolved = this.resolvePath(parsed.path);
		const rel = relative(baseDir, resolved);
		return rel || ".";
	}

	private parseSource(source: string): ParsedSource {
		if (source.startsWith("npm:")) {
			const spec = source.slice("npm:".length).trim();
			const { name, version } = this.parseNpmSpec(spec);
			return {
				type: "npm",
				spec,
				name,
				version,
				range: getNpmVersionRange(version),
				pinned: isExactNpmVersion(version),
			};
		}

		if (isLocalPath(source)) {
			return { type: "local", path: source };
		}

		// Try parsing as git URL
		const gitParsed = parseGitUrl(source);
		if (gitParsed) {
			return gitParsed;
		}

		return { type: "local", path: source };
	}

	private async installedNpmMatchesConfiguredVersion(source: NpmSource, installedPath: string): Promise<boolean> {
		const installedVersion = this.getInstalledNpmVersion(installedPath);
		if (!installedVersion) {
			return false;
		}
		return source.range ? satisfies(installedVersion, source.range) : true;
	}

	private async npmHasAvailableUpdate(
		source: NpmSource,
		installedPath: string,
		scope: InstalledSourceScope = "user",
	): Promise<boolean> {
		if (isOfflineModeEnabled()) {
			return false;
		}

		const installedVersion = this.getInstalledNpmVersion(installedPath);
		if (!installedVersion) {
			return false;
		}

		try {
			const targetVersion = await this.getLatestNpmVersion(
				source.version ? source.spec : source.name,
				source.range,
				scope,
			);
			return gt(targetVersion, installedVersion);
		} catch {
			return false;
		}
	}

	private getInstalledNpmVersion(installedPath: string): string | undefined {
		const packageJsonPath = join(installedPath, "package.json");
		if (!existsSync(packageJsonPath)) return undefined;
		try {
			const content = readFileSync(packageJsonPath, "utf-8");
			const pkg = JSON.parse(stripBom(content)) as { version?: string };
			return pkg.version;
		} catch {
			return undefined;
		}
	}

	private async getNpmMetadata(packageSpec: string, fields: string[], metadataCwd = this.cwd): Promise<unknown> {
		const npmCommand = this.getNpmCommand();
		const verb = this.getPackageManagerName() === "bun" ? "info" : "view";
		const stdout = await this.runCommandCapture(
			npmCommand.command,
			[...npmCommand.args, verb, packageSpec, ...fields, "--json"],
			{
				cwd: metadataCwd,
				timeoutMs: NETWORK_TIMEOUT_MS,
				...(npmCommand.embeddedBun ? { env: { BUN_BE_BUN: "1" } } : {}),
			},
		);
		const raw = stdout.trim();
		if (!raw) throw new Error(`Empty response from ${npmCommand.command} ${verb}`);
		return JSON.parse(raw) as unknown;
	}

	private async getLatestNpmVersion(
		packageSpec: string,
		range?: string,
		scope: InstalledSourceScope = "user",
	): Promise<string> {
		const npmCommand = this.getNpmCommand();
		// Bun `info` requires a package.json in cwd; use the matching managed scope.
		const cwd = npmCommand.embeddedBun ? this.getNpmInstallRoot(scope, false) : this.cwd;
		if (npmCommand.embeddedBun) this.ensureNpmProject(cwd);
		const parsed = await this.getNpmMetadata(packageSpec, ["version"], cwd);
		if (typeof parsed === "string" && valid(parsed) && (!range || satisfies(parsed, range))) {
			return parsed;
		}
		if (Array.isArray(parsed)) {
			const versions = parsed.filter((value): value is string => typeof value === "string" && valid(value) !== null);
			const latest = range ? maxSatisfying(versions, range) : [...versions].sort(rcompare)[0];
			if (latest) return latest;
		}
		const verb = this.getPackageManagerName() === "bun" ? "info" : "view";
		throw new Error(`Unexpected response from ${npmCommand.command} ${verb}`);
	}

	private async gitHasAvailableUpdate(installedPath: string): Promise<boolean> {
		if (isOfflineModeEnabled()) {
			return false;
		}

		try {
			const localHead = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const remoteHead = await this.getRemoteGitHead(installedPath);
			return localHead.trim() !== remoteHead.trim();
		} catch {
			return false;
		}
	}

	private async getRemoteGitHead(installedPath: string): Promise<string> {
		const upstreamRef = await this.getGitUpstreamRef(installedPath);
		if (upstreamRef) {
			const remoteHead = await this.runGitRemoteCommand(installedPath, ["ls-remote", "origin", upstreamRef]);
			const match = remoteHead.match(/^([0-9a-f]{40})\s+/m);
			if (match?.[1]) {
				return match[1];
			}
		}

		const remoteHead = await this.runGitRemoteCommand(installedPath, ["ls-remote", "origin", "HEAD"]);
		const match = remoteHead.match(/^([0-9a-f]{40})\s+HEAD$/m);
		if (!match?.[1]) {
			throw new Error("Failed to determine remote HEAD");
		}
		return match[1];
	}

	private async getLocalGitUpdateTarget(
		installedPath: string,
	): Promise<{ ref: string; head: string; fetchArgs: string[] }> {
		try {
			const upstream = await this.runCommandCapture("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const trimmedUpstream = upstream.trim();
			if (!trimmedUpstream.startsWith("origin/")) {
				throw new Error(`Unsupported upstream remote: ${trimmedUpstream}`);
			}
			const branch = trimmedUpstream.slice("origin/".length);
			if (!branch) {
				throw new Error("Missing upstream branch name");
			}
			const head = await this.runCommandCapture("git", ["rev-parse", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			return {
				ref: "@{upstream}",
				head,
				fetchArgs: [
					"fetch",
					"--depth=1",
					"--prune",
					"--no-tags",
					"origin",
					`+refs/heads/${branch}:refs/remotes/origin/${branch}`,
				],
			};
		} catch {
			await this.runCommand("git", ["remote", "set-head", "origin", "-a"], { cwd: installedPath }).catch(() => {});
			const head = await this.runCommandCapture("git", ["rev-parse", "origin/HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			}).catch(() => ""); // A commit-only install has no remote default branch yet.
			const originHeadRef = await this.runCommandCapture("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			}).catch(() => "");
			const branch = originHeadRef.trim().replace(/^refs\/remotes\/origin\//, "");
			if (branch) {
				return {
					ref: "origin/HEAD",
					head,
					fetchArgs: [
						"fetch",
						"--depth=1",
						"--prune",
						"--no-tags",
						"origin",
						`+refs/heads/${branch}:refs/remotes/origin/${branch}`,
					],
				};
			}
			return {
				ref: "origin/HEAD",
				head,
				fetchArgs: ["fetch", "--depth=1", "--prune", "--no-tags", "origin", "+HEAD:refs/remotes/origin/HEAD"],
			};
		}
	}

	private async getGitUpstreamRef(installedPath: string): Promise<string | undefined> {
		try {
			const upstream = await this.runCommandCapture("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const trimmed = upstream.trim();
			if (!trimmed.startsWith("origin/")) {
				return undefined;
			}
			const branch = trimmed.slice("origin/".length);
			return branch ? `refs/heads/${branch}` : undefined;
		} catch {
			return undefined;
		}
	}

	private runGitRemoteCommand(installedPath: string, args: string[]): Promise<string> {
		return this.runCommandCapture("git", args, {
			cwd: installedPath,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
	}

	private async runWithConcurrency<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
		if (tasks.length === 0) {
			return [];
		}

		const results: T[] = new Array(tasks.length);
		let nextIndex = 0;
		const workerCount = Math.max(1, Math.min(limit, tasks.length));

		const worker = async () => {
			while (true) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= tasks.length) {
					return;
				}
				results[index] = await tasks[index]();
			}
		};

		await Promise.all(Array.from({ length: workerCount }, () => worker()));
		return results;
	}

	/**
	 * Get a unique identity for a package, ignoring version/ref.
	 * Used to detect when the same package is in both global and project settings.
	 * For git packages, uses normalized host/path to ensure SSH and HTTPS URLs
	 * for the same repository are treated as identical.
	 */
	getPackageIdentity(source: string, scope?: SourceScope): string {
		const parsed = this.parseSource(source);
		if (parsed.type === "npm") {
			return `npm:${parsed.name}`;
		}
		if (parsed.type === "git") {
			// Use host/path for identity to normalize SSH and HTTPS
			return `git:${parsed.host}/${parsed.path}`;
		}
		if (scope) {
			const baseDir = this.getBaseDirForScope(scope);
			return `local:${getPathComparisonKey(this.resolvePathFromBase(parsed.path, baseDir))}`;
		}
		return `local:${getPathComparisonKey(this.resolvePath(parsed.path))}`;
	}

	/**
	 * Dedupe packages: if same package identity appears in both global and project,
	 * keep only the project one (project wins). A project entry with autoload=false
	 * is a delta over the global entry, so both are kept (delta first).
	 */
	private dedupePackages(
		packages: Array<{ pkg: PackageSource; scope: SourceScope }>,
	): Array<{ pkg: PackageSource; scope: SourceScope }> {
		const result: Array<{ pkg: PackageSource; scope: SourceScope }> = [];
		const seen = new Map<string, number>();
		for (const entry of packages) {
			const identity = this.getPackageIdentity(this.getPackageSourceString(entry.pkg), entry.scope);
			const index = seen.get(identity);
			if (index === undefined) {
				seen.set(identity, result.length);
				result.push(entry);
				continue;
			}
			const existing = result[index];
			if (existing?.scope === "project" && entry.scope === "user") {
				if (typeof existing.pkg === "object" && existing.pkg.autoload === false) {
					const userPackage = typeof entry.pkg === "string" ? { source: entry.pkg } : { ...entry.pkg };
					userPackage.skillOverrides = {
						...userPackage.skillOverrides,
						...existing.pkg.skillOverrides,
					};
					result.push({ ...entry, pkg: userPackage });
				}
			} else if (entry.scope === "project") {
				result[index] = entry;
			}
		}
		return result;
	}

	private parseNpmSpec(spec: string): { name: string; version?: string } {
		const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
		if (!match) {
			return { name: spec };
		}
		const name = match[1] ?? spec;
		const version = match[2];
		return { name, version };
	}

	private assertProjectTrustedForScope(scope: SourceScope): void {
		if (scope === "project" && !this.settingsManager.isProjectTrusted()) {
			throw new Error("Project is not trusted; refusing to access project package storage");
		}
	}

	private getNpmCommand(): { command: string; args: string[]; embeddedBun?: boolean } {
		const configuredCommand = this.settingsManager.getNpmCommand();
		if (!configuredCommand || configuredCommand.length === 0) {
			// Spawn the running compiled executable so installs work when no
			// public `pi` is on PATH (e.g. invoked by absolute path).
			return isBunBinary && DISTRIBUTION === "xz-dev"
				? { command: process.execPath, args: [], embeddedBun: true }
				: { command: "npm", args: [] };
		}
		const [command, ...args] = configuredCommand;
		if (!command) {
			throw new Error("Invalid npmCommand: first array entry must be a non-empty command");
		}
		return { command, args };
	}

	private getPackageManagerName(): string {
		const npmCommand = this.getNpmCommand();
		if (npmCommand.embeddedBun) return "bun";
		const normalizeCommandName = (command: string): string => basename(command).replace(/\.(cmd|exe)$/i, "");
		const supportedPackageManagers = new Set(["npm", "pnpm", "bun"]);
		const directCommand = normalizeCommandName(npmCommand.command);
		const separatorIndex = npmCommand.args.lastIndexOf("--");
		if (separatorIndex >= 0) {
			const wrappedCommand = npmCommand.args[separatorIndex + 1];
			return wrappedCommand ? normalizeCommandName(wrappedCommand) : directCommand;
		}
		if (supportedPackageManagers.has(directCommand)) return directCommand;

		const wrappedPackageManagers = [
			...new Set(
				npmCommand.args.map(normalizeCommandName).filter((command) => supportedPackageManagers.has(command)),
			),
		];
		if (wrappedPackageManagers.length > 1) {
			throw new Error(`Ambiguous npmCommand package managers: ${wrappedPackageManagers.join(", ")}`);
		}
		return wrappedPackageManagers[0] ?? directCommand;
	}

	private async runNpmCommand(args: string[], options?: { cwd?: string; update?: boolean }): Promise<void> {
		const npmCommand = this.getNpmCommand();
		// Preserve a cloned git package's tracked package-lock.json: npm's pacote/lib/git.js
		// canonicalizes git+https:// resolved URLs to git+ssh:// during `npm install`.
		const effectiveArgs =
			!npmCommand.embeddedBun &&
			this.getPackageManagerName() === "npm" &&
			options?.cwd !== undefined &&
			args[0] === "install" &&
			args.every((arg, index) => index === 0 || arg.startsWith("-")) &&
			!args.some((arg) => arg === "--prefix" || arg.startsWith("--prefix=")) &&
			existsSync(join(options.cwd, "package-lock.json"))
				? ["ci", ...args.slice(1)]
				: args;
		const commandOptions = npmCommand.embeddedBun
			? { cwd: options?.cwd, env: { BUN_BE_BUN: "1" } }
			: options?.cwd === undefined
				? undefined
				: { cwd: options.cwd };
		const run = () =>
			options?.update
				? this.withUpdateRetry(effectiveArgs.join(" "), () =>
						this.runCommand(npmCommand.command, [...npmCommand.args, ...effectiveArgs], commandOptions),
					)
				: this.runCommand(npmCommand.command, [...npmCommand.args, ...effectiveArgs], commandOptions);
		if (npmCommand.embeddedBun && (effectiveArgs[0] === "install" || effectiveArgs[0] === "update")) {
			const cwdIndex = args.indexOf("--cwd");
			const cwd = cwdIndex >= 0 ? args[cwdIndex + 1] : options?.cwd;
			await withBunGitIntegrityCompatibility(cwd ?? process.cwd(), run);
		} else {
			await run();
		}
	}

	private getGitDependencyInstallArgs(): string[] {
		switch (this.getPackageManagerName()) {
			case "bun":
				return ["install", "--omit=dev", "--omit=peer"];
			case "pnpm":
				return [
					"install",
					"--prod",
					"--config.auto-install-peers=false",
					"--config.strict-peer-dependencies=false",
					"--config.strict-dep-builds=false",
				];
			case "npm":
				return ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"];
			default:
				return ["install"];
		}
	}

	private runNpmCommandSync(args: string[]): string {
		const npmCommand = this.getNpmCommand();
		return this.runCommandSync(
			npmCommand.command,
			[...npmCommand.args, ...args],
			npmCommand.embeddedBun ? { BUN_BE_BUN: "1" } : undefined,
		);
	}

	private getNpmInstallArgs(specs: string[], root: string): string[] {
		// npm writes broken nested package-lock.json paths when --prefix goes through a symlink.
		const installRoot = existsSync(root) ? realpathSync(root) : root;
		const packageManagerName = this.getPackageManagerName();
		// Extension packages run inside pi and resolve pi APIs through loader aliases/virtual modules.
		// Disable peer dependency resolution for managed installs (npm's --legacy-peer-deps, and
		// equivalent bun/pnpm settings) so package managers do not install or solve host-provided
		// @earendil-works/pi-* peers. Stale auto-installed pi peers can otherwise block updates.
		if (packageManagerName === "bun") {
			return ["install", ...specs, "--cwd", installRoot, "--omit=peer"];
		}
		if (packageManagerName === "pnpm") {
			return [
				"install",
				...specs,
				"--prefix",
				installRoot,
				"--config.auto-install-peers=false",
				"--config.strict-peer-dependencies=false",
				"--config.strict-dep-builds=false",
			];
		}
		// npm audit fix would run without --legacy-peer-deps and install pi peers, so skip audit advice.
		return ["install", ...specs, "--prefix", installRoot, "--legacy-peer-deps", "--no-audit", "--no-fund"];
	}

	private async installNpm(source: NpmSource, scope: SourceScope, temporary: boolean): Promise<void> {
		const installRoot = this.getNpmInstallRoot(scope, temporary);
		this.ensureNpmProject(installRoot);
		await this.runNpmCommand(this.getNpmInstallArgs([source.spec], installRoot));
		await this.prepareInstalledPackage(this.getNpmInstallPath(source, scope));
	}

	private async uninstallNpm(source: NpmSource, scope: SourceScope): Promise<void> {
		const root = this.getNpmInstallRoot(scope, false);
		if (!existsSync(root)) {
			return;
		}
		// npm writes broken nested package-lock.json paths when --prefix goes through a symlink.
		const installRoot = realpathSync(root);
		const packageManagerName = this.getPackageManagerName();
		if (packageManagerName === "bun") {
			await this.runNpmCommand(["uninstall", source.name, "--cwd", installRoot]);
			return;
		}
		const args = ["uninstall", source.name, "--prefix", installRoot];
		if (packageManagerName !== "pnpm") {
			args.push("--legacy-peer-deps", "--no-audit", "--no-fund");
		}
		await this.runNpmCommand(args);
	}

	private async installGit(source: GitSource, scope: SourceScope, update = false): Promise<void> {
		const targetDir = this.getGitInstallPath(source, scope);
		if (existsSync(targetDir)) {
			if (source.ref) {
				await this.ensureGitRef(
					targetDir,
					["fetch", "--depth=1", "--no-tags", "origin", source.ref],
					"FETCH_HEAD",
					update,
				);
				await this.prepareInstalledPackage(targetDir);
				return;
			}
			const target = await this.getLocalGitUpdateTarget(targetDir);
			await this.ensureGitRef(targetDir, target.fetchArgs, target.ref, update);
			await this.prepareInstalledPackage(targetDir);
			return;
		}
		const gitRoot = this.getGitInstallRoot(scope);
		if (gitRoot) {
			this.ensureGitIgnore(gitRoot);
		}
		mkdirSync(dirname(targetDir), { recursive: true });
		rmSync(this.getGitUpdateMarkerPath(targetDir), { force: true });

		// Network fetches and dependency installs get the update retry policy when
		// this install is driven by `pi update`; local git steps do not.
		const runGit = (args: string[], options?: { cwd?: string }): Promise<void> =>
			update
				? this.withUpdateRetry(source.repo, () => this.runCommand("git", args, options))
				: options === undefined
					? this.runCommand("git", args)
					: this.runCommand("git", args, options);
		try {
			if (source.ref && /^[0-9a-f]{40}$/i.test(source.ref)) {
				// --branch accepts branch/tag names, not commit IDs. Fetch the commit without cloning another branch.
				await this.runCommand("git", ["init", targetDir]);
				await this.runCommand("git", ["remote", "add", "origin", source.repo], { cwd: targetDir });
				await runGit(["fetch", "--depth=1", "--no-tags", "origin", source.ref], { cwd: targetDir });
				await this.runCommand("git", ["checkout", "--detach", "FETCH_HEAD"], { cwd: targetDir });
			} else if (source.ref && /^[0-9a-f]{4,39}$/i.test(source.ref)) {
				// Servers cannot resolve abbreviated commit IDs; retain history for local resolution.
				await runGit(["clone", source.repo, targetDir]);
				await this.runCommand("git", ["checkout", source.ref], { cwd: targetDir });
			} else {
				await runGit([
					"clone",
					"--depth=1",
					"--single-branch",
					"--no-tags",
					...(source.ref ? ["--branch", source.ref] : []),
					source.repo,
					targetDir,
				]);
			}
			const packageJsonPath = join(targetDir, "package.json");
			if (existsSync(packageJsonPath)) {
				await this.runNpmCommand(this.getGitDependencyInstallArgs(), { cwd: targetDir, update });
			}
			await this.prepareInstalledPackage(targetDir);
		} catch (error) {
			rmSync(targetDir, { recursive: true, force: true });
			this.pruneEmptyGitParents(targetDir, gitRoot);
			throw error;
		}
	}

	/** Returns the top-level runtime dependencies that the refresh changed, so the CLI can report them. */
	private async updateGit(source: GitSource, scope: SourceScope): Promise<GitDependencyChange[]> {
		const targetDir = this.getGitInstallPath(source, scope);
		// Temporary startup refresh keeps the prior single-attempt policy; only
		// explicit user/project updates opt into fixed-delay retries.
		const updateRetries = scope !== "temporary";
		if (!existsSync(targetDir)) {
			await this.installGit(source, scope, updateRetries);
		} else if (source.ref) {
			await this.ensureGitRef(
				targetDir,
				["fetch", "--depth=1", "--no-tags", "origin", source.ref],
				"FETCH_HEAD",
				updateRetries,
			);
		} else {
			const target = await this.getLocalGitUpdateTarget(targetDir);
			await this.ensureGitRef(targetDir, target.fetchArgs, target.ref, updateRetries);
		}

		// Temporary startup refresh keeps its existing dependency policy.
		if (scope === "temporary") return [];
		const names = await this.getGitDependencyUpdates(source.repo, targetDir);
		const before = new Map(names.map((name) => [name, readTopLevelDependencyVersion(targetDir, name)]));
		await this.refreshRuntimeDependencies(names, targetDir, true);
		const changes: GitDependencyChange[] = [];
		for (const [name, from] of before) {
			// Only direct node_modules entries have one unambiguous version to report.
			const to = readTopLevelDependencyVersion(targetDir, name);
			if (!from || !to) continue;
			changes.push(
				to === from
					? { kind: "unchanged", name, from, to }
					: valid(from) !== null && valid(to) !== null && gt(to, from)
						? { kind: "updated", name, from, to }
						: { kind: "unverified", name, from, phase: "result" },
			);
		}
		return changes;
	}

	private hasMissingGitDependencies(targetDir: string): boolean {
		const packageJsonPath = join(targetDir, "package.json");
		if (!existsSync(packageJsonPath)) return false;

		try {
			const manifest = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8"))) as { dependencies?: unknown };
			if (
				!manifest.dependencies ||
				typeof manifest.dependencies !== "object" ||
				Array.isArray(manifest.dependencies)
			) {
				return false;
			}

			const nodeModulesDir = resolve(targetDir, "node_modules");
			return Object.keys(manifest.dependencies).some((name) => {
				const dependencyPath = resolve(nodeModulesDir, name);
				if (!dependencyPath.startsWith(`${nodeModulesDir}${sep}`)) return false;
				return !existsSync(dependencyPath);
			});
		} catch {
			return false;
		}
	}

	private async repairMissingGitDependencies(targetDir: string, update = false): Promise<void> {
		if (!this.hasMissingGitDependencies(targetDir)) return;
		await this.runNpmCommand(this.getGitDependencyInstallArgs(), { cwd: targetDir, update });
	}

	private getGitUpdateMarkerPath(targetDir: string): string {
		return join(dirname(targetDir), `.${basename(targetDir)}.pi-update-incomplete`);
	}

	private async cleanAndInstallGitDependencies(targetDir: string, markerPath: string, update = false): Promise<void> {
		// Clean untracked files (extensions should be pristine). On Windows, files loaded by
		// another process (e.g. a native module of this extension in another pi session) cannot
		// be deleted, so git clean fails. Still install dependencies for the new commit, but keep
		// the marker so the next update retries the clean.
		let cleaned = true;
		try {
			await this.runCommand("git", ["clean", "-fdx"], { cwd: targetDir });
		} catch (error) {
			cleaned = false;
			const reason = error instanceof Error ? error.message : String(error);
			this.emitProgress({
				type: "progress",
				action: "update",
				source: targetDir,
				message: `Could not remove all untracked files in ${targetDir} (${reason}). Files may be in use by another pi session; close it and run the update again.`,
			});
		}

		const packageJsonPath = join(targetDir, "package.json");
		if (existsSync(packageJsonPath)) {
			await this.runNpmCommand(this.getGitDependencyInstallArgs(), { cwd: targetDir, update });
		}
		if (cleaned) {
			rmSync(markerPath, { force: true });
		}
	}

	private async ensureGitRef(targetDir: string, fetchArgs: string[], ref: string, update = false): Promise<void> {
		// Fetch only the ref we will reset to, avoiding unrelated branch/tag noise.
		if (update) {
			await this.withUpdateRetry(targetDir, () => this.runCommand("git", fetchArgs, { cwd: targetDir }));
		} else {
			await this.runCommand("git", fetchArgs, { cwd: targetDir });
		}
		if (existsSync(join(targetDir, ".git", "shallow"))) {
			// Shallow parents invalidate Git's derived commit-graph caches.
			rmSync(join(targetDir, ".git", "objects", "info", "commit-graph"), { force: true });
			rmSync(join(targetDir, ".git", "objects", "info", "commit-graphs"), { recursive: true, force: true });
		}

		const localHead = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
			cwd: targetDir,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
		const commitRef = `${ref}^{commit}`;
		const targetHead = await this.runCommandCapture("git", ["rev-parse", commitRef], {
			cwd: targetDir,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
		const markerPath = this.getGitUpdateMarkerPath(targetDir);
		if (localHead.trim() === targetHead.trim()) {
			if (existsSync(markerPath)) {
				await this.cleanAndInstallGitDependencies(targetDir, markerPath, update);
			} else {
				await this.repairMissingGitDependencies(targetDir, update);
			}
			await this.prepareInstalledPackage(targetDir);
			return;
		}

		writeFileSync(markerPath, "", "utf-8");
		await this.runCommand("git", ["reset", "--hard", commitRef], { cwd: targetDir });
		await this.cleanAndInstallGitDependencies(targetDir, markerPath, update);
		await this.prepareInstalledPackage(targetDir);
	}

	private async refreshTemporaryGitSource(source: GitSource, sourceStr: string, installedPath: string): Promise<void> {
		if (isOfflineModeEnabled()) {
			return;
		}
		try {
			// A ref can name a moving branch, so refresh refs too. Skip the network call only when the
			// ref is a commit hash that is already checked out.
			if (source.ref && /^[0-9a-f]{7,64}$/i.test(source.ref)) {
				const head = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
					cwd: installedPath,
					timeoutMs: NETWORK_TIMEOUT_MS,
				});
				if (head.trim().toLowerCase().startsWith(source.ref.toLowerCase())) {
					return;
				}
			}
			await this.withProgress("pull", sourceStr, `Refreshing ${sourceStr}...`, async () => {
				await this.updateGit(source, "temporary");
			});
		} catch {
			// Keep cached temporary checkout if refresh fails.
		}
	}

	private async removeGit(source: GitSource, scope: SourceScope): Promise<void> {
		const targetDir = this.getGitInstallPath(source, scope);
		rmSync(targetDir, { recursive: true, force: true });
		rmSync(this.getGitUpdateMarkerPath(targetDir), { force: true });
		this.pruneEmptyGitParents(targetDir, this.getGitInstallRoot(scope));
	}

	private pruneEmptyGitParents(targetDir: string, installRoot: string | undefined): void {
		if (!installRoot) return;
		const resolvedRoot = resolve(installRoot);
		let current = dirname(targetDir);
		while (current.startsWith(resolvedRoot) && current !== resolvedRoot) {
			if (!existsSync(current)) {
				current = dirname(current);
				continue;
			}
			const entries = readdirSync(current);
			if (entries.length > 0) {
				break;
			}
			try {
				rmSync(current, { recursive: true, force: true });
			} catch {
				break;
			}
			current = dirname(current);
		}
	}

	private ensureNpmProject(installRoot: string): void {
		if (!existsSync(installRoot)) {
			mkdirSync(installRoot, { recursive: true });
		}
		markPathIgnoredByCloudSync(installRoot);
		this.ensureGitIgnore(installRoot);
		const packageJsonPath = join(installRoot, "package.json");
		if (!existsSync(packageJsonPath)) {
			const pkgJson = { name: "pi-extensions", private: true };
			writeFileSync(packageJsonPath, JSON.stringify(pkgJson, null, 2), "utf-8");
		}
	}

	private ensureGitIgnore(dir: string): void {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		const ignorePath = join(dir, ".gitignore");
		if (!existsSync(ignorePath)) {
			writeFileSync(ignorePath, "*\n!.gitignore\n", "utf-8");
		}
	}

	private getNpmInstallRoot(scope: SourceScope, temporary: boolean): string {
		if (temporary) {
			return this.getTemporaryDir("npm");
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME, "npm");
		}
		return join(this.agentDir, "npm");
	}

	private getGlobalNpmRoot(): string {
		const npmCommand = this.getNpmCommand();
		const commandKey = JSON.stringify(npmCommand);
		if (this.globalNpmRoot && this.globalNpmRootCommandKey === commandKey) {
			return this.globalNpmRoot;
		}
		if (this.getPackageManagerName() === "bun") {
			const binDir = this.runNpmCommandSync(["pm", "bin", "-g"]).trim();
			this.globalNpmRoot = join(dirname(binDir), "install", "global", "node_modules");
		} else {
			this.globalNpmRoot = this.runNpmCommandSync(["root", "-g"]).trim();
		}
		this.globalNpmRootCommandKey = commandKey;
		return this.globalNpmRoot;
	}

	private getPnpmGlobalPackagePath(packageName: string): string | undefined {
		if (this.getPackageManagerName() !== "pnpm") {
			return undefined;
		}

		const output = this.runNpmCommandSync(["list", "-g", "--depth", "0", "--json"]);
		const entries = JSON.parse(output) as Array<{ dependencies?: Record<string, { path?: string }> }>;
		for (const entry of entries) {
			const path = entry.dependencies?.[packageName]?.path;
			if (path) return path;
		}
		return undefined;
	}

	private getManagedNpmInstallPath(source: NpmSource, scope: SourceScope): string {
		if (scope === "temporary") {
			return join(this.getTemporaryDir("npm"), "node_modules", source.name);
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME, "npm", "node_modules", source.name);
		}
		return join(this.agentDir, "npm", "node_modules", source.name);
	}

	private getLegacyGlobalNpmInstallPath(source: NpmSource): string | undefined {
		try {
			return this.getPnpmGlobalPackagePath(source.name) ?? join(this.getGlobalNpmRoot(), source.name);
		} catch {
			return undefined;
		}
	}

	private getNpmInstallPath(source: NpmSource, scope: SourceScope): string {
		const managedPath = this.getManagedNpmInstallPath(source, scope);
		if (scope !== "user" || existsSync(managedPath)) {
			return managedPath;
		}
		const legacyPath = this.getLegacyGlobalNpmInstallPath(source);
		return legacyPath && existsSync(legacyPath) ? legacyPath : managedPath;
	}

	private getGitInstallPath(source: GitSource, scope: SourceScope): string {
		if (scope === "temporary") {
			// Include the ref in the hash so each pinned ref gets its own checkout.
			return this.getTemporaryDir(`git-${source.host}`, source.path, source.ref);
		}
		const installRoot = this.getGitInstallRoot(scope);
		if (!installRoot) {
			throw new Error("Missing git install root");
		}
		return this.resolveManagedPath(installRoot, source.host, source.path);
	}

	private getGitInstallRoot(scope: SourceScope): string | undefined {
		if (scope === "temporary") {
			return undefined;
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME, "git");
		}
		return join(this.agentDir, "git");
	}

	private getTemporaryDir(prefix: string, suffix?: string, ref?: string): string {
		const root = this.resolveManagedPath(getExtensionTempFolder(this.agentDir), prefix);
		const hash = createHash("sha256")
			.update(`${prefix}-${suffix ?? ""}${ref ? `@${ref}` : ""}`)
			.digest("hex")
			.slice(0, 8);
		return this.resolveManagedPath(root, hash, suffix ?? "");
	}

	private resolveManagedPath(root: string, ...parts: string[]): string {
		const resolvedRoot = resolve(root);
		const resolvedPath = resolve(resolvedRoot, ...parts);
		if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(`${resolvedRoot}${sep}`)) {
			throw new Error(`Refusing to use path outside package install root: ${resolvedPath}`);
		}
		return resolvedPath;
	}

	private getBaseDirForScope(scope: SourceScope): string {
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME);
		}
		if (scope === "user") {
			return this.agentDir;
		}
		return this.cwd;
	}

	private resolvePath(input: string): string {
		return resolvePath(input, this.cwd, { homeDir: getHomeDir(), trim: true });
	}

	private resolvePathFromBase(input: string, baseDir: string): string {
		return resolvePath(input, baseDir, { homeDir: getHomeDir(), trim: true });
	}

	private collectPackageResources(
		packageRoot: string,
		accumulator: ResourceAccumulator,
		filter: PackageFilter | undefined,
		metadata: PathMetadata,
	): boolean {
		const manifest = readPiManifest(join(packageRoot, "package.json"));
		const changelogPath = resolvePackageChangelogPath(packageRoot, manifest);
		if (changelogPath) {
			metadata.changelogPath = changelogPath;
		} else {
			delete metadata.changelogPath;
		}

		if (filter) {
			for (const resourceType of RESOURCE_TYPES) {
				const patterns = filter[resourceType];
				const target = this.getTargetMap(accumulator, resourceType);
				if (filter.autoload === false) {
					this.applyPackageDeltaFilter(packageRoot, patterns ?? [], resourceType, target, metadata);
				} else if (patterns !== undefined) {
					this.applyPackageFilter(packageRoot, patterns, resourceType, target, metadata);
				} else {
					this.collectDefaultResources(packageRoot, resourceType, target, metadata);
				}
			}
			return true;
		}

		if (manifest && hasManifestResourceFields(manifest)) {
			for (const resourceType of RESOURCE_TYPES) {
				const entries = manifest[resourceType];
				this.addManifestEntries(
					entries,
					packageRoot,
					resourceType,
					this.getTargetMap(accumulator, resourceType),
					metadata,
				);
			}
			return true;
		}

		let hasAnyDir = false;
		for (const resourceType of RESOURCE_TYPES) {
			const dir = join(packageRoot, resourceType);
			if (existsSync(dir)) {
				// Collect all files from the directory (all enabled by default)
				const files = collectResourceFiles(dir, resourceType);
				for (const f of files) {
					this.addResource(this.getTargetMap(accumulator, resourceType), f, metadata, true);
				}
				hasAnyDir = true;
			}
		}
		return hasAnyDir;
	}

	private collectDefaultResources(
		packageRoot: string,
		resourceType: ResourceType,
		target: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		metadata: PathMetadata,
	): void {
		const manifest = readPiManifest(join(packageRoot, "package.json"));
		const entries = manifest?.[resourceType];
		if (entries) {
			this.addManifestEntries(entries, packageRoot, resourceType, target, metadata);
			return;
		}
		const dir = join(packageRoot, resourceType);
		if (existsSync(dir)) {
			// Collect all files from the directory (all enabled by default)
			const files = collectResourceFiles(dir, resourceType);
			for (const f of files) {
				this.addResource(target, f, metadata, true);
			}
		}
	}

	private applyPackageFilter(
		packageRoot: string,
		userPatterns: string[],
		resourceType: ResourceType,
		target: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		metadata: PathMetadata,
	): void {
		const { allFiles } = this.collectManifestFiles(packageRoot, resourceType);

		if (userPatterns.length === 0) {
			// Empty array explicitly disables all resources of this type
			for (const f of allFiles) {
				this.addResource(target, f, metadata, false);
			}
			return;
		}

		// Apply user patterns
		const enabledByUser = applyPatterns(allFiles, userPatterns, packageRoot);

		for (const f of allFiles) {
			const enabled = enabledByUser.has(f);
			this.addResource(target, f, metadata, enabled);
		}
	}

	private applyPackageDeltaFilter(
		packageRoot: string,
		userPatterns: string[],
		resourceType: ResourceType,
		target: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		metadata: PathMetadata,
	): void {
		if (userPatterns.length === 0) {
			return;
		}

		const { allFiles } = this.collectManifestFiles(packageRoot, resourceType);
		const enabledByUser = applyAutoloadDisabledPatterns(allFiles, userPatterns, packageRoot);
		for (const [filePath, enabled] of enabledByUser) {
			this.addResource(target, filePath, metadata, enabled);
		}
	}

	/**
	 * Collect all files from a package for a resource type, applying manifest patterns.
	 * Returns { allFiles, enabledByManifest } where enabledByManifest is the set of files
	 * that pass the manifest's own patterns.
	 */
	private collectManifestFiles(
		packageRoot: string,
		resourceType: ResourceType,
	): { allFiles: string[]; enabledByManifest: Set<string> } {
		const manifest = readPiManifest(join(packageRoot, "package.json"));
		const entries = manifest?.[resourceType];
		if (entries && entries.length > 0) {
			const allFiles = this.collectFilesFromManifestEntries(entries, packageRoot, resourceType);
			const manifestPatterns = entries.filter(isOverridePattern);
			const enabledByManifest =
				manifestPatterns.length > 0 ? applyPatterns(allFiles, manifestPatterns, packageRoot) : new Set(allFiles);
			return { allFiles: Array.from(enabledByManifest), enabledByManifest };
		}

		const conventionDir = join(packageRoot, resourceType);
		if (!existsSync(conventionDir)) {
			return { allFiles: [], enabledByManifest: new Set() };
		}
		const allFiles = collectResourceFiles(conventionDir, resourceType);
		return { allFiles, enabledByManifest: new Set(allFiles) };
	}

	private addManifestEntries(
		entries: string[] | undefined,
		root: string,
		resourceType: ResourceType,
		target: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		metadata: PathMetadata,
	): void {
		if (!entries) return;

		const allFiles = this.collectFilesFromManifestEntries(entries, root, resourceType);
		const patterns = entries.filter(isOverridePattern);
		const enabledPaths = applyPatterns(allFiles, patterns, root);

		for (const f of allFiles) {
			if (enabledPaths.has(f)) {
				this.addResource(target, f, metadata, true);
			}
		}
	}

	private collectFilesFromManifestEntries(entries: string[], root: string, resourceType: ResourceType): string[] {
		const sourceEntries = entries.filter((entry) => !isOverridePattern(entry));
		const resolved = sourceEntries.flatMap((entry) => {
			if (!hasGlobPattern(entry)) {
				return [resolve(root, entry)];
			}

			return expandPackageGlob(entry, root);
		});
		return this.collectFilesFromPaths(resolved, resourceType);
	}

	private resolveLocalEntries(
		entries: string[],
		resourceType: ResourceType,
		target: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		metadata: PathMetadata,
		baseDir: string,
	): void {
		if (entries.length === 0) return;

		// Collect all files from plain entries (non-pattern entries)
		const { plain, patterns } = splitPatterns(entries);
		const resolvedPlain = plain.map((p) => this.resolvePathFromBase(p, baseDir));
		const allFiles = this.collectFilesFromPaths(resolvedPlain, resourceType);

		// Determine which files are enabled based on patterns
		const enabledPaths = applyPatterns(allFiles, patterns, baseDir);

		// Add all files with their enabled state
		for (const f of allFiles) {
			this.addResource(target, f, metadata, enabledPaths.has(f));
		}
	}

	private addAutoDiscoveredResources(
		accumulator: ResourceAccumulator,
		globalSettings: ReturnType<SettingsManager["getGlobalSettings"]>,
		projectSettings: ReturnType<SettingsManager["getProjectSettings"]>,
		globalBaseDir: string,
		projectBaseDir: string,
	): void {
		const userMetadata: PathMetadata = {
			source: "auto",
			scope: "user",
			origin: "top-level",
			baseDir: globalBaseDir,
		};
		const projectMetadata: PathMetadata = {
			source: "auto",
			scope: "project",
			origin: "top-level",
			baseDir: projectBaseDir,
		};

		const userOverrides = {
			extensions: (globalSettings.extensions ?? []) as string[],
			skills: (globalSettings.skills ?? []) as string[],
			prompts: (globalSettings.prompts ?? []) as string[],
			themes: (globalSettings.themes ?? []) as string[],
		};
		const projectOverrides = {
			extensions: (projectSettings.extensions ?? []) as string[],
			skills: (projectSettings.skills ?? []) as string[],
			prompts: (projectSettings.prompts ?? []) as string[],
			themes: (projectSettings.themes ?? []) as string[],
		};

		const userDirs = {
			extensions: join(globalBaseDir, "extensions"),
			skills: join(globalBaseDir, "skills"),
			prompts: join(globalBaseDir, "prompts"),
			themes: join(globalBaseDir, "themes"),
		};
		const projectDirs = {
			extensions: join(projectBaseDir, "extensions"),
			skills: join(projectBaseDir, "skills"),
			prompts: join(projectBaseDir, "prompts"),
			themes: join(projectBaseDir, "themes"),
		};
		const userAgentsSkillsDir = join(getHomeDir(), ".agents", "skills");
		const projectTrusted = this.settingsManager.isProjectTrusted();
		const projectAgentsSkillDirs = projectTrusted
			? collectAncestorAgentsSkillDirs(this.cwd).filter((dir) => !pathsEqual(dir, userAgentsSkillsDir))
			: [];

		const addResources = (
			resourceType: ResourceType,
			paths: string[],
			metadata: PathMetadata,
			overrides: string[],
			baseDir: string,
		) => {
			const target = this.getTargetMap(accumulator, resourceType);
			for (const path of paths) {
				const enabled = isEnabledByOverrides(path, overrides, baseDir);
				this.addResource(target, path, metadata, enabled);
			}
		};

		if (projectTrusted) {
			// Project extensions from .pi/
			addResources(
				"extensions",
				collectAutoExtensionEntries(projectDirs.extensions),
				projectMetadata,
				projectOverrides.extensions,
				projectBaseDir,
			);

			// Project skills from .pi/
			addResources(
				"skills",
				collectAutoSkillEntries(projectDirs.skills, "pi"),
				projectMetadata,
				projectOverrides.skills,
				projectBaseDir,
			);
		}

		// Project skills from .agents/ (each with its own baseDir)
		for (const agentsSkillsDir of projectAgentsSkillDirs) {
			const agentsBaseDir = dirname(agentsSkillsDir); // the .agents directory
			const agentsMetadata: PathMetadata = {
				...projectMetadata,
				baseDir: agentsBaseDir,
			};
			addResources(
				"skills",
				collectAutoSkillEntries(agentsSkillsDir, "agents"),
				agentsMetadata,
				projectOverrides.skills,
				agentsBaseDir,
			);
		}

		if (projectTrusted) {
			addResources(
				"prompts",
				collectAutoPromptEntries(projectDirs.prompts),
				projectMetadata,
				projectOverrides.prompts,
				projectBaseDir,
			);
			addResources(
				"themes",
				collectAutoThemeEntries(projectDirs.themes),
				projectMetadata,
				projectOverrides.themes,
				projectBaseDir,
			);
		}

		// User extensions from ~/.pi/agent/
		addResources(
			"extensions",
			collectAutoExtensionEntries(userDirs.extensions),
			userMetadata,
			userOverrides.extensions,
			globalBaseDir,
		);

		// User skills from ~/.pi/agent/
		addResources(
			"skills",
			collectAutoSkillEntries(userDirs.skills, "pi"),
			userMetadata,
			userOverrides.skills,
			globalBaseDir,
		);

		// User skills from ~/.agents/ (with its own baseDir)
		const userAgentsBaseDir = dirname(userAgentsSkillsDir);
		const userAgentsMetadata: PathMetadata = {
			...userMetadata,
			baseDir: userAgentsBaseDir,
		};
		addResources(
			"skills",
			collectAutoSkillEntries(userAgentsSkillsDir, "agents"),
			userAgentsMetadata,
			userOverrides.skills,
			userAgentsBaseDir,
		);

		addResources(
			"prompts",
			collectAutoPromptEntries(userDirs.prompts),
			userMetadata,
			userOverrides.prompts,
			globalBaseDir,
		);
		addResources(
			"themes",
			collectAutoThemeEntries(userDirs.themes),
			userMetadata,
			userOverrides.themes,
			globalBaseDir,
		);
	}

	private collectFilesFromPaths(paths: string[], resourceType: ResourceType): string[] {
		const files: string[] = [];
		for (const p of paths) {
			if (!existsSync(p)) continue;

			try {
				const stats = statSync(p);
				if (stats.isFile()) {
					files.push(p);
				} else if (stats.isDirectory()) {
					files.push(...collectResourceFiles(p, resourceType));
				}
			} catch {
				// Ignore errors
			}
		}
		return files;
	}

	private getTargetMap(
		accumulator: ResourceAccumulator,
		resourceType: ResourceType,
	): Map<string, { metadata: PathMetadata; enabled: boolean }> {
		switch (resourceType) {
			case "extensions":
				return accumulator.extensions;
			case "skills":
				return accumulator.skills;
			case "prompts":
				return accumulator.prompts;
			case "themes":
				return accumulator.themes;
			default:
				throw new Error(`Unknown resource type: ${resourceType}`);
		}
	}

	private addResource(
		map: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		path: string,
		metadata: PathMetadata,
		enabled: boolean,
	): void {
		if (!path) return;
		if (!map.has(path)) {
			map.set(path, { metadata, enabled });
		}
	}

	private createAccumulator(): ResourceAccumulator {
		return {
			extensions: new Map(),
			skills: new Map(),
			prompts: new Map(),
			themes: new Map(),
		};
	}

	private toResolvedPaths(accumulator: ResourceAccumulator): ResolvedPaths {
		const mapToResolved = (
			entries: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		): ResolvedResource[] => {
			const resolved = Array.from(entries.entries()).map(([path, { metadata, enabled }]) => ({
				path,
				enabled,
				metadata,
			}));
			resolved.sort((a, b) => resourcePrecedenceRank(a.metadata) - resourcePrecedenceRank(b.metadata));

			const seen = new Set<string>();
			return resolved.filter((entry) => {
				const pathKey = getResourcePathKey(entry.path);
				if (seen.has(pathKey)) return false;
				seen.add(pathKey);
				return true;
			});
		};

		return {
			extensions: mapToResolved(accumulator.extensions),
			skills: mapToResolved(accumulator.skills),
			prompts: mapToResolved(accumulator.prompts),
			themes: mapToResolved(accumulator.themes),
		};
	}

	private spawnCommand(
		command: string,
		args: string[],
		options?: { cwd?: string; env?: Record<string, string> },
	): ChildProcess {
		const baseEnv = getEnv();
		const env = options?.env ? { ...baseEnv, ...options.env } : baseEnv;
		return spawnProcess(command, args, {
			cwd: options?.cwd,
			stdio: isStdoutTakenOver() ? ["ignore", 2, 2] : "inherit",
			env,
		});
	}

	/**
	 * Spawn a command whose output is read by pi. It cannot answer a prompt, so git and ssh must not
	 * ask: ssh opens the terminal directly and would draw its passphrase prompt over the TUI (#8417).
	 */
	private spawnCaptureCommand(
		command: string,
		args: string[],
		options?: { cwd?: string; env?: Record<string, string> },
	): ChildProcessByStdio<null, Readable, Readable> {
		const baseEnv = getEnv();
		return spawnProcess(command, args, {
			cwd: options?.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: getNonInteractiveGitEnv(options?.env ? { ...baseEnv, ...options.env } : baseEnv),
		});
	}

	private runCommandCapture(
		command: string,
		args: string[],
		options?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
	): Promise<string> {
		return new Promise((resolvePromise, reject) => {
			const child = this.spawnCaptureCommand(command, args, options);
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			const timeout =
				typeof options?.timeoutMs === "number"
					? setTimeout(() => {
							timedOut = true;
							child.kill();
						}, options.timeoutMs)
					: undefined;

			child.stdout?.on("data", (data) => {
				stdout += data.toString();
			});
			child.stderr?.on("data", (data) => {
				stderr += data.toString();
			});
			child.once("error", (error) => {
				if (timeout) clearTimeout(timeout);
				reject(error);
			});
			child.once("close", (code, signal) => {
				if (timeout) clearTimeout(timeout);
				if (timedOut) {
					reject(new Error(`${command} ${args.join(" ")} timed out after ${options?.timeoutMs}ms`));
					return;
				}
				if (code === 0) {
					resolvePromise(stdout.trim());
					return;
				}
				const exitStatus = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
				reject(new Error(`${command} ${args.join(" ")} failed with ${exitStatus}: ${stderr || stdout}`));
			});
		});
	}

	private runCommand(
		command: string,
		args: string[],
		options?: { cwd?: string; env?: Record<string, string> },
	): Promise<void> {
		if (this.commandOutput === "capture") {
			return this.runCommandCaptured(command, args, options);
		}
		return new Promise((resolvePromise, reject) => {
			const child = this.spawnCommand(command, args, options);
			child.on("error", reject);
			child.on("exit", (code) => {
				if (code === 0) {
					resolvePromise();
				} else {
					reject(new Error(`${command} ${args.join(" ")} failed with code ${code}`));
				}
			});
		});
	}

	/**
	 * Run a command without touching the terminal: output is piped and git and ssh cannot prompt.
	 * Only the end of the output is kept, for the error message.
	 */
	private async runCommandCaptured(
		command: string,
		args: string[],
		options?: { cwd?: string; env?: Record<string, string> },
	): Promise<void> {
		const baseEnv = getEnv();
		const child = spawnProcess(command, args, {
			cwd: options?.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: getNonInteractiveGitEnv(options?.env ? { ...baseEnv, ...options.env } : baseEnv),
		});
		let output = "";
		const append = (chunk: Buffer) => {
			output = (output + chunk.toString()).slice(-CAPTURED_OUTPUT_TAIL_CHARS);
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		// Waits for the pipes too, but not for a background process an npm script left holding them.
		const code = await waitForChildProcess(child);
		if (code === 0) return;
		const tail = output.trim();
		const hint = command === "git" && GIT_PROMPT_FAILURE.test(tail) ? `\n${GIT_CREDENTIALS_HINT}` : "";
		throw new Error(`${command} ${args.join(" ")} failed with code ${code}${tail ? `:\n${tail}` : ""}${hint}`);
	}

	private runCommandSync(command: string, args: string[], additions?: Record<string, string>): string {
		const baseEnv = getEnv();
		const env = additions ? { ...baseEnv, ...additions } : baseEnv;
		const result = spawnProcessSync(command, args, {
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf-8",
			env,
		});
		if (result.error || result.status !== 0) {
			throw new Error(
				`Failed to run ${command} ${args.join(" ")}: ${result.error?.message || result.stderr || result.stdout}`,
			);
		}
		return (result.stdout || result.stderr || "").trim();
	}
}

const extensionPrepareDepth = new WeakMap<DefaultPackageManager, number>();
const pendingExtensionPrepare = new WeakMap<DefaultPackageManager, Set<string>>();

function batchSettledExtensionPrepare<A extends unknown[], R>(
	method: (this: DefaultPackageManager, ...args: A) => Promise<R>,
): (this: DefaultPackageManager, ...args: A) => Promise<R> {
	return async function (this: DefaultPackageManager, ...args: A): Promise<R> {
		extensionPrepareDepth.set(this, (extensionPrepareDepth.get(this) ?? 0) + 1);
		try {
			return await method.call(this, ...args);
		} finally {
			const next = (extensionPrepareDepth.get(this) ?? 1) - 1;
			extensionPrepareDepth.set(this, next);
			if (next === 0) await this.settleInstalledExtensions();
		}
	};
}

// Private methods stay on the prototype. Wrapping them here, instead of inside the function bodies,
// keeps the deferral in a trailing insertion so a later dependency-update patch can still merge.
const prepareBatchProto = DefaultPackageManager.prototype as unknown as {
	updateConfiguredSources(this: DefaultPackageManager, sources: ConfiguredUpdateSource[]): Promise<void>;
	updateGit(this: DefaultPackageManager, source: GitSource, scope: SourceScope): Promise<unknown>;
};
prepareBatchProto.updateConfiguredSources = batchSettledExtensionPrepare(prepareBatchProto.updateConfiguredSources);
prepareBatchProto.updateGit = batchSettledExtensionPrepare(prepareBatchProto.updateGit);

// Dependency refresh is added by an earlier patch. Prepare only after it returns, so a
// package whose version did not change still picks up the new dependency bytes.
const dependencyProto = DefaultPackageManager.prototype as unknown as {
	updateNpmDependencies?(
		this: DefaultPackageManager,
		sources: Array<{ parsed: { name: string; spec: string; version?: string; pinned: boolean } }>,
		scope: SourceScope,
	): Promise<unknown>;
	prepareInstalledPackage(dir: string): Promise<void>;
	getNpmInstallPath(
		source: { name: string; spec: string; version?: string; pinned: boolean },
		scope: SourceScope,
	): string;
};
if (dependencyProto.updateNpmDependencies) {
	const updateDependencies = dependencyProto.updateNpmDependencies;
	dependencyProto.updateNpmDependencies = async function (sources, scope) {
		const host = this as unknown as typeof dependencyProto;
		const result = await updateDependencies.call(this, sources, scope);
		for (const entry of sources) {
			await host.prepareInstalledPackage(host.getNpmInstallPath(entry.parsed, scope));
		}
		return result;
	};
}
