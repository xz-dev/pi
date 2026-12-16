// Auto mode for the extension Node toolchain: when to rerun a fast Bun failure on a real Node.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	appendFileSync,
	chmodSync,
	constants,
	copyFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

/** How long a Bun-backed command may run before auto mode stops considering a rerun. */
export const AUTO_FALLBACK_WINDOW_MS = 3000;

/** Stdin is replayable only when it ends within this probe. An open pipe is a long-lived stdio server. */
export const STDIN_PROBE_MS = 50;

/** Replay at most this much stdin. Larger or still-open stdin disables fallback for that run. */
export const STDIN_REPLAY_MAX_BYTES = 1024 * 1024;

/** Non-CoW snapshots larger than this skip fallback for that run. Reflink clones are not capped. */
export const SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024;

/** Give up on a snapshot copy that exceeds this and do not fall back. */
export const SNAPSHOT_MAX_MS = 2000;

/**
 * Substrings of real Bun failures. A normal non-zero exit that does not include one of these
 * stays on Bun. The list is the only signature source.
 */
export const BUN_INCOMPATIBILITY_SIGNATURES = [
	"is unsupported",
	"NODE_MODULE_VERSION",
	"ERR_DLOPEN_FAILED",
	"dlopen",
	"was compiled against a different Node.js version",
	"No such built-in module",
	"not implemented",
	"NotImplementedError",
	"Cannot find native binding",
	"Module did not self-register",
	".node: cannot open shared object",
	"registerHooks is not a function",
] as const;

/** Exact Node release the auto toolchain provisions when no real Node is installed. Needs `module.registerHooks`. */
export const MANAGED_NODE_VERSION = "24.23.0";

/**
 * npm package that carries a Node binary for this platform (`node-<os>-<cpu>`), or undefined when none
 * exists. glibc Linux, macOS, and Windows have one. musl Linux and FreeBSD do not, so they never download.
 */
export function managedNodePackage(platform: string, arch: string, musl: boolean): string | undefined {
	if (arch !== "x64" && arch !== "arm64") return undefined;
	if (platform === "linux") return musl ? undefined : `node-linux-${arch}`;
	if (platform === "darwin") return `node-darwin-${arch}`;
	if (platform === "win32") return `node-win-${arch}`;
	return undefined;
}

/** Path of the Node binary inside a provisioned package, relative to the managed directory. */
export function managedNodeBinary(packageName: string, platform: string): string {
	return join("node_modules", packageName, "bin", platform === "win32" ? "node.exe" : "node");
}

/** npm subcommands that can change package.json, lockfiles, or node_modules. */
export const NPM_MUTATING_COMMANDS = [
	"install",
	"i",
	"add",
	"ci",
	"clean-install",
	"ic",
	"install-clean",
	"install-test",
	"it",
	"update",
	"up",
	"upgrade",
	"uninstall",
	"un",
	"remove",
	"rm",
	"r",
	"dedupe",
	"ddp",
	"prune",
	"link",
	"ln",
	"unlink",
	"rebuild",
	"rb",
] as const;

/** corepack subcommands that write shims, package managers, or the local tree. */
export const COREPACK_MUTATING_COMMANDS = ["enable", "disable", "install", "hydrate", "prepare"] as const;

/** Paths snapshotted before a mutating npm/npx/corepack command. */
export const PROJECT_SNAPSHOT_NAMES = [
	"node_modules",
	"package.json",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lock",
	"bun.lockb",
] as const;

const NPM_VALUE_FLAGS = new Set([
	"--prefix",
	"-C",
	"--cwd",
	"--registry",
	"--userconfig",
	"--cache",
	"--script-shell",
	"--globalconfig",
]);

export type AutoStdinKind = "tty" | "replayable" | "live";

export type AutoFallbackAction = "bundled-direct" | "system-direct" | "wait" | "stream" | "fallback" | "keep";

export interface AutoFallbackState {
	mode: string;
	hasSystemNode: boolean;
	/** No real Node is installed, but auto may provision one (command is `node`, supported platform, not disabled). */
	canProvisionNode?: boolean;
	cacheHit: boolean;
	stdin: AutoStdinKind;
	snapshotSkipped: boolean;
	exitCode: number | null;
	elapsedMs: number;
	signature: boolean;
	windowMs: number;
}

/** True when stderr text contains a known Bun incompatibility. */
export function stderrMatchesBunIncompatibility(stderr: string): boolean {
	return BUN_INCOMPATIBILITY_SIGNATURES.some((signature) => stderr.includes(signature));
}

/** First positional argument, skipping flags that take a separate value. */
export function firstSubcommand(argv: readonly string[]): string {
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--") break;
		if (arg.startsWith("-")) {
			if (NPM_VALUE_FLAGS.has(arg)) index += 1;
			continue;
		}
		return arg;
	}
	return "";
}

/**
 * Whether this npm/npx/corepack invocation can change the project tree.
 * npx is mutating unless `--no-install` or `-n` is set, because a default npx may install before it runs.
 * `node` never snapshots. `npm --version` and other non-mutating npm commands do not either.
 */
export function isMutatingInvocation(command: string, argv: readonly string[]): boolean {
	if (command === "npx") return !argv.includes("--no-install") && !argv.includes("-n");
	if (command === "corepack") return (COREPACK_MUTATING_COMMANDS as readonly string[]).includes(firstSubcommand(argv));
	if (command !== "npm") return false;
	const subcommand = firstSubcommand(argv);
	if (subcommand === "audit") return argv.includes("fix");
	return (NPM_MUTATING_COMMANDS as readonly string[]).includes(subcommand);
}

/**
 * Decide what auto mode should do. `wait` means the Bun process is still inside the window.
 * Anything that is not a fast non-zero exit with a signature keeps Bun's result.
 */
export function decideAutoFallback(state: AutoFallbackState): AutoFallbackAction {
	if (
		state.mode !== "auto" ||
		!(state.hasSystemNode || state.canProvisionNode) ||
		state.stdin !== "replayable" ||
		state.snapshotSkipped
	) {
		return "bundled-direct";
	}
	if (state.cacheHit) return "system-direct";
	if (state.exitCode === null) return state.elapsedMs >= state.windowMs ? "stream" : "wait";
	if (state.elapsedMs <= state.windowMs && state.exitCode !== 0 && state.signature) return "fallback";
	return "keep";
}

/** Script path for `node`, or undefined for eval/repl invocations that must not be cached. */
export function nodeScriptArg(argv: readonly string[]): string | undefined {
	if (argv.some((arg) => arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print")) return undefined;
	const valueFlags = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C"]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--") {
			const next = argv[index + 1];
			return next && !next.startsWith("-") ? next : undefined;
		}
		if (arg.startsWith("-")) {
			if (valueFlags.has(arg)) index += 1;
			continue;
		}
		return arg;
	}
	return undefined;
}

function packageRootOf(start: string): string {
	let directory = start;
	for (;;) {
		if (existsFile(join(directory, "package.json"))) return directory;
		const parent = dirname(directory);
		if (parent === directory) return start;
		directory = parent;
	}
}

function existsFile(path: string): boolean {
	try {
		return lstatSync(path).isFile();
	} catch {
		return false;
	}
}

/** Cache key for a command. Eval-only node invocations are not cached. */
export function autoFallbackCacheKey(command: string, argv: readonly string[], cwd: string): string | undefined {
	if (command === "node") {
		const script = nodeScriptArg(argv);
		if (!script) return undefined;
		const resolved = resolve(cwd, script);
		let real = resolved;
		try {
			real = realpathSync(resolved);
		} catch {
			// The script may not exist yet. Key the path we would have run.
		}
		return `node:${real}`;
	}
	return `${command}:${packageRootOf(cwd)}:${argv.join("\0")}`;
}

const AUTO_LOCKFILES = ["bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;

function digestFile(filename: string): string {
	try {
		return createHash("sha256").update(readFileSync(filename)).digest("hex");
	} catch {
		return "";
	}
}

/** Content identity for one auto decision: script, manifest, locks, and the Node binary. Not an mtime. */
export function autoFallbackIdentity(
	command: string,
	argv: readonly string[],
	cwd: string,
	nodeBinary: string | undefined,
): string {
	const script = command === "node" ? nodeScriptArg(argv) : undefined;
	const scriptPath = script ? resolve(cwd, script) : undefined;
	const root = packageRootOf(scriptPath ? dirname(scriptPath) : cwd);
	const parts = [
		scriptPath ? `script:${digestFile(scriptPath)}` : `argv:${argv.join("\0")}`,
		`manifest:${digestFile(join(root, "package.json"))}`,
	];
	for (const name of AUTO_LOCKFILES) {
		const digest = digestFile(join(root, name));
		if (digest) parts.push(`${name}:${digest}`);
	}
	let nodePath = nodeBinary ?? "";
	if (nodePath) {
		try {
			nodePath = realpathSync(nodePath);
		} catch {
			// Keep the path we were given when the binary is not on disk yet.
		}
	}
	parts.push(`node:${nodePath}`);
	return createHash("sha256").update(parts.join("\n")).digest("hex");
}

export interface AutoCacheEntry {
	identity: string;
	runtime: string;
}

/** Load the auto-fallback cache. Missing or unreadable files are an empty cache. */
export function readAutoCache(file: string): Record<string, AutoCacheEntry> {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries?: Record<string, AutoCacheEntry> };
		return parsed.entries ?? {};
	} catch {
		return {};
	}
}

/** Remember that this key should skip Bun. The caller supplies the package.json or script mtime. */
export function writeAutoCache(file: string, key: string, entry: AutoCacheEntry): void {
	const entries = readAutoCache(file);
	entries[key] = entry;
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ version: 2, entries }, null, 2)}\n`);
}

/** True when this entry was confirmed for the same script, dependencies, and Node binary. */
export function cacheEntryUsable(entry: AutoCacheEntry | undefined, identity: string | undefined): boolean {
	return entry !== undefined && identity !== undefined && entry.identity === identity && entry.identity.length > 0;
}

export function packageJsonMtime(directory: string): number | undefined {
	try {
		return statSync(join(directory, "package.json")).mtimeMs;
	} catch {
		return undefined;
	}
}

interface SnapshotManifest {
	entries: Record<string, "present" | "absent">;
}

function treeBytes(target: string): number {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(target);
	} catch {
		return 0;
	}
	if (stat.isSymbolicLink() || stat.isFile()) return stat.size;
	if (!stat.isDirectory()) return 0;
	let total = stat.size;
	for (const name of readdirSync(target)) total += treeBytes(join(target, name));
	return total;
}

function copyJs(source: string, destination: string): void {
	const stat = lstatSync(source);
	if (stat.isSymbolicLink()) {
		symlinkSync(readlinkSync(source), destination);
		return;
	}
	if (stat.isDirectory()) {
		mkdirSync(destination, { recursive: true, mode: stat.mode });
		try {
			chmodSync(destination, stat.mode);
		} catch {
			// umask or a filesystem that ignores mode. The tree shape still matches.
		}
		for (const name of readdirSync(source)) copyJs(join(source, name), join(destination, name));
		try {
			utimesSync(destination, stat.atime, stat.mtime);
		} catch {
			// Some filesystems reject timestamp updates.
		}
		return;
	}
	copyFileSync(source, destination);
	try {
		chmodSync(destination, stat.mode);
		utimesSync(destination, stat.atime, stat.mtime);
	} catch {
		// Some filesystems reject mode or timestamp updates. The bytes and symlink shape still match.
	}
}

function reflinkSupported(directory: string): boolean {
	if (process.platform === "win32") return false;
	const probe = join(directory, `.pi-reflink-probe-${process.pid}`);
	const cloned = `${probe}.clone`;
	try {
		writeFileSync(probe, "x");
		const args = process.platform === "darwin" ? ["-c", probe, cloned] : ["--reflink=always", probe, cloned];
		return spawnSync("cp", args, { encoding: "utf8" }).status === 0;
	} catch {
		return false;
	} finally {
		rmSync(probe, { force: true });
		rmSync(cloned, { force: true });
	}
}

function copyOnto(source: string, destination: string, reflinkOnly: boolean): boolean {
	mkdirSync(dirname(destination), { recursive: true });
	if (process.platform === "linux") {
		const args = ["-a", reflinkOnly ? "--reflink=always" : "--reflink=auto", source, destination];
		if (spawnSync("cp", args, { timeout: SNAPSHOT_MAX_MS }).status === 0) return true;
		if (reflinkOnly) return false;
	} else if (process.platform === "darwin") {
		if (spawnSync("cp", ["-cR", source, destination], { timeout: SNAPSHOT_MAX_MS }).status === 0) return true;
		if (reflinkOnly) return false;
		if (spawnSync("cp", ["-R", "-p", source, destination], { timeout: SNAPSHOT_MAX_MS }).status === 0) return true;
	}
	try {
		copyJs(source, destination);
		return true;
	} catch {
		return false;
	}
}

export type SnapshotPlan = { ok: true; directory: string; reflinkOnly: boolean } | { ok: false; reason: string };

/**
 * Copy the project's mutable package state to a sibling temp directory on the same filesystem.
 * A non-CoW tree over the byte cap, or a copy that exceeds the time cap, skips fallback.
 */
export function takeProjectSnapshot(projectDir: string, maxBytes = SNAPSHOT_MAX_BYTES): SnapshotPlan {
	const bytes = PROJECT_SNAPSHOT_NAMES.reduce((total, name) => total + treeBytes(join(projectDir, name)), 0);
	const reflink = reflinkSupported(projectDir);
	if (bytes > maxBytes && !reflink) {
		return { ok: false, reason: `snapshot ${bytes} bytes exceeds ${maxBytes} and this filesystem has no reflink` };
	}
	const directory = join(dirname(projectDir), `.pi-node-toolchain-snap-${process.pid}-${randomUUID()}`);
	mkdirSync(directory, { recursive: true });
	const manifest: SnapshotManifest = { entries: {} };
	for (const name of PROJECT_SNAPSHOT_NAMES) {
		const source = join(projectDir, name);
		let exists = false;
		try {
			lstatSync(source);
			exists = true;
		} catch {
			exists = false;
		}
		manifest.entries[name] = exists ? "present" : "absent";
		if (!exists) continue;
		if (!copyOnto(source, join(directory, name), bytes > maxBytes)) {
			rmSync(directory, { recursive: true, force: true });
			return { ok: false, reason: `snapshot copy of ${name} failed or exceeded ${SNAPSHOT_MAX_MS}ms` };
		}
	}
	writeFileSync(join(directory, "manifest.json"), `${JSON.stringify(manifest)}\n`);
	return { ok: true, directory, reflinkOnly: bytes > maxBytes };
}

/** Put the project tree back to the snapshot, including files Bun added or deleted. */
export function restoreProjectSnapshot(projectDir: string, snapshotDir: string): void {
	const manifest = JSON.parse(readFileSync(join(snapshotDir, "manifest.json"), "utf8")) as SnapshotManifest;
	for (const name of PROJECT_SNAPSHOT_NAMES) {
		const destination = join(projectDir, name);
		rmSync(destination, { recursive: true, force: true });
		if (manifest.entries[name] !== "present") continue;
		if (!copyOnto(join(snapshotDir, name), destination, false)) {
			throw new Error(`restore of ${name} failed`);
		}
	}
}

/** Delete a snapshot directory. Missing directories are fine. */
export function discardProjectSnapshot(snapshotDir: string): void {
	rmSync(snapshotDir, { recursive: true, force: true });
}

const ACTIVE_SNAPSHOTS = "active-snapshots.json";

function snapshotOwnerPid(snapshotDir: string): number | undefined {
	const match = /^\.pi-node-toolchain-snap-(\d+)-/.exec(basename(snapshotDir));
	if (!match?.[1]) return undefined;
	return Number(match[1]);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// ESRCH is a dead pid. EPERM means the process exists and we cannot signal it.
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		return code !== "ESRCH";
	}
}

/** Remove snapshots recorded by a previous process that exited before it could delete them. */
export function cleanupStaleSnapshots(recordFile: string): void {
	let paths: string[] = [];
	try {
		paths = JSON.parse(readFileSync(recordFile, "utf8")) as string[];
	} catch {
		return;
	}
	const live: string[] = [];
	for (const snapshot of paths) {
		const owner = snapshotOwnerPid(snapshot);
		if (owner !== undefined && pidAlive(owner)) {
			live.push(snapshot);
			continue;
		}
		rmSync(snapshot, { recursive: true, force: true });
	}
	if (live.length > 0) writeFileSync(recordFile, `${JSON.stringify(live)}\n`);
	else rmSync(recordFile, { force: true });
}

/** Remember a live snapshot so the next toolchain start can delete it after a crash. */
export function recordActiveSnapshot(recordFile: string, snapshotDir: string): void {
	let paths: string[] = [];
	try {
		paths = JSON.parse(readFileSync(recordFile, "utf8")) as string[];
	} catch {
		paths = [];
	}
	paths.push(snapshotDir);
	mkdirSync(dirname(recordFile), { recursive: true });
	writeFileSync(recordFile, `${JSON.stringify(paths)}\n`);
}

/** Append one debug line. This is not written to the command's stdout or stderr. */
export function appendToolchainDebugLog(file: string, line: string): void {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${line}\n`);
}

/** Find an executable on PATH, skipping the toolchain directory that holds our shim. */
export function findExecutable(name: string, pathValue: string, skipDirectory: string | undefined): string | undefined {
	const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
	for (const directory of pathValue.split(delimiter)) {
		if (!directory) continue;
		if (skipDirectory && resolve(directory) === resolve(skipDirectory)) continue;
		for (const extension of extensions) {
			const candidate = join(directory, extension ? `${name}${extension}` : name);
			try {
				const stat = lstatSync(candidate);
				if (!stat.isFile() && !stat.isSymbolicLink()) continue;
				if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
				return candidate;
			} catch {
				// Keep searching.
			}
		}
	}
	return undefined;
}

/** Locate npm's CLI for a system node when `npm` itself is not installed. */
export function findCachedNpmCli(spec: string): string | undefined {
	const cache = join(homedir(), ".bun", "install", "cache");
	let entries: string[] = [];
	try {
		entries = readdirSync(cache);
	} catch {
		return undefined;
	}
	const prefix = spec.replace("/", "+");
	for (const entry of entries) {
		if (!entry.startsWith(prefix)) continue;
		const cli = join(cache, entry, "node_modules", "npm", "bin", "npm-cli.js");
		if (existsFile(cli)) return cli;
	}
	return undefined;
}

export function activeSnapshotRecord(cacheFile: string): string {
	return join(dirname(cacheFile), ACTIVE_SNAPSHOTS);
}

/** Temp dir helper used by tests that need a same-filesystem location. */
export function sameFilesystemTemp(projectDir: string): string {
	return dirname(projectDir) || tmpdir();
}

/**
 * JavaScript the shim runs under the bundled runtime when the effective mode is `auto`.
 * The decision, signature, and snapshot rules match the exports above; this copy is what
 * actually runs inside the standalone binary, which cannot import the TypeScript module.
 */
export function autoSupervisorSource(): string {
	return `import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const WINDOW_MS = Number(process.env.PI_EXTENSION_NODE_TOOLCHAIN_WINDOW_MS || ${AUTO_FALLBACK_WINDOW_MS});
const STDIN_PROBE_MS = ${STDIN_PROBE_MS};
const STDIN_MAX = ${STDIN_REPLAY_MAX_BYTES};
const SNAPSHOT_MAX_BYTES = Number(process.env.PI_EXTENSION_NODE_TOOLCHAIN_SNAPSHOT_MAX_BYTES || ${SNAPSHOT_MAX_BYTES});
const SNAPSHOT_MAX_MS = ${SNAPSHOT_MAX_MS};
const SIGNATURES = ${JSON.stringify(BUN_INCOMPATIBILITY_SIGNATURES)};
const MANAGED_NODE_VERSION = ${JSON.stringify(MANAGED_NODE_VERSION)};
const NPM_MUTATING = new Set(${JSON.stringify(NPM_MUTATING_COMMANDS)});
const COREPACK_MUTATING = new Set(${JSON.stringify(COREPACK_MUTATING_COMMANDS)});
const SNAPSHOT_NAMES = ${JSON.stringify(PROJECT_SNAPSHOT_NAMES)};
const NPM_VALUE_FLAGS = new Set(${JSON.stringify([...NPM_VALUE_FLAGS])});
const NPM_SPEC = process.env.PI_EXTENSION_NODE_NPM_SPEC || "npm@12.2.3";
const COREPACK_SPEC = process.env.PI_EXTENSION_NODE_COREPACK_SPEC || "corepack@0.37.0";

function signature(stderr) {
	return SIGNATURES.some((item) => stderr.includes(item));
}
function firstSub(argv) {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		if (arg.startsWith("-")) {
			if (NPM_VALUE_FLAGS.has(arg)) i += 1;
			continue;
		}
		return arg;
	}
	return "";
}
function mutating(command, argv) {
	if (command === "npx") return !argv.includes("--no-install") && !argv.includes("-n");
	if (command === "corepack") return COREPACK_MUTATING.has(firstSub(argv));
	if (command !== "npm") return false;
	const sub = firstSub(argv);
	if (sub === "audit") return argv.includes("fix");
	return NPM_MUTATING.has(sub);
}
function decide(state) {
	if (!(state.hasSystemNode || state.canProvisionNode) || state.stdin !== "replayable" || state.snapshotSkipped) return "bundled-direct";
	if (state.cacheHit) return "system-direct";
	if (state.exitCode === null) return state.elapsedMs >= WINDOW_MS ? "stream" : "wait";
	if (state.elapsedMs <= WINDOW_MS && state.exitCode !== 0 && state.signature) return "fallback";
	return "keep";
}
function findExe(name) {
	const skip = process.env.PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR || "";
	const exts = process.platform === "win32" ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
	for (const dir of (process.env.PATH || "").split(path.delimiter)) {
		if (!dir || (skip && path.resolve(dir) === path.resolve(skip))) continue;
		for (const ext of exts) {
			const candidate = path.join(dir, ext ? name + ext : name);
			try {
				const st = fs.lstatSync(candidate);
				if (!st.isFile() && !st.isSymbolicLink()) continue;
				if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
				return candidate;
			} catch { /* next */ }
		}
	}
	return undefined;
}
function findNpmCli() {
	const cache = path.join(os.homedir(), ".bun", "install", "cache");
	let entries = [];
	try { entries = fs.readdirSync(cache); } catch { return undefined; }
	const prefix = NPM_SPEC.replace("/", "+");
	for (const entry of entries) {
		if (!entry.startsWith(prefix)) continue;
		const cli = path.join(cache, entry, "node_modules", "npm", "bin", "npm-cli.js");
		if (fs.existsSync(cli)) return cli;
	}
	return undefined;
}
// A real Node is not installed: auto can provision one into the agent directory from the npm
// registry (node-<os>-<cpu>, exact version, scripts off) and rerun a fast Bun incompatibility on it.
function managedDir() {
	const cache = process.env.PI_EXTENSION_NODE_TOOLCHAIN_CACHE;
	return cache ? path.join(path.dirname(cache), "real-node") : "";
}
function isMusl() {
	if (process.platform !== "linux") return false;
	try { return fs.readdirSync("/lib").some((name) => name.startsWith("ld-musl-")); } catch { return false; }
}
function managedPackage() {
	const arch = process.arch;
	if (arch !== "x64" && arch !== "arm64") return undefined;
	if (process.platform === "linux") return isMusl() ? undefined : "node-linux-" + arch;
	if (process.platform === "darwin") return "node-darwin-" + arch;
	if (process.platform === "win32") return "node-win-" + arch;
	return undefined;
}
function managedVersion() {
	return process.env.PI_EXTENSION_NODE_MANAGED_VERSION || MANAGED_NODE_VERSION;
}
function managedNodeBin() {
	const dir = managedDir();
	const pkg = managedPackage();
	if (!dir || !pkg) return undefined;
	const bin = path.join(dir, "node_modules", pkg, "bin", process.platform === "win32" ? "node.exe" : "node");
	try {
		if (fs.readFileSync(path.join(dir, "version"), "utf8").trim() !== managedVersion()) return undefined;
		return fs.statSync(bin).isFile() ? bin : undefined;
	} catch { return undefined; }
}
function provisionFailedRecently() {
	try { return Date.now() - fs.statSync(path.join(managedDir(), "failed")).mtimeMs < 3600000; } catch { return false; }
}
function canProvisionNode() {
	if (process.env.PI_EXTENSION_NODE_TOOLCHAIN_DOWNLOAD === "0") return false;
	return Boolean(managedDir() && managedPackage()) && !provisionFailedRecently();
}
function provisionNode() {
	const dir = managedDir();
	const pkg = managedPackage();
	const existing = managedNodeBin();
	if (existing) return existing;
	fs.mkdirSync(dir, { recursive: true });
	const lock = dir + ".lock";
	for (let attempt = 0; ; attempt++) {
		try { fs.mkdirSync(lock); break; } catch {
			const found = managedNodeBin();
			if (found) return found;
			let age = 0;
			try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { /* released */ }
			if (age > 600000) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* retry */ } continue; }
			if (attempt > 240) return undefined;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
		}
	}
	try {
		const again = managedNodeBin();
		if (again) return again;
		logLine("provision node " + pkg + "@" + managedVersion());
		fs.rmSync(path.join(dir, "failed"), { force: true });
		fs.rmSync(path.join(dir, "version"), { force: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-managed-node", private: true, dependencies: { [pkg]: managedVersion() } }) + "\\n");
		const install = spawnSync(bundledRuntime(), ["install", "--ignore-scripts"], {
			cwd: dir,
			env: { ...process.env, BUN_BE_BUN: "1", PI_EXTENSION_NODE_SHIM: "1" },
			encoding: "utf8",
			timeout: 300000,
			windowsHide: true,
		});
		const bin = path.join(dir, "node_modules", pkg, "bin", process.platform === "win32" ? "node.exe" : "node");
		const probe = install.status === 0 && fs.existsSync(bin)
			? spawnSync(bin, ["-p", "typeof require('module').registerHooks"], { encoding: "utf8", timeout: 30000, windowsHide: true })
			: undefined;
		if (!probe || probe.status !== 0 || String(probe.stdout).trim() !== "function") {
			logLine("provision-failed node " + pkg + " " + String(install.stderr || (probe && probe.stderr) || install.error || "").trim().slice(0, 400));
			fs.writeFileSync(path.join(dir, "failed"), String(Date.now()));
			return undefined;
		}
		fs.writeFileSync(path.join(dir, "version"), managedVersion() + "\\n");
		logLine("provisioned node " + pkg + "@" + managedVersion());
		return managedNodeBin();
	} finally {
		try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* ignore */ }
	}
}
function logLine(text) {
	const file = process.env.PI_EXTENSION_NODE_TOOLCHAIN_LOG || (process.env.PI_CODING_AGENT_DIR ? path.join(process.env.PI_CODING_AGENT_DIR, "extension-node-toolchain", "auto.log") : "");
	if (!file) return;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, text + "\\n");
}
function treeBytes(target) {
	let st;
	try { st = fs.lstatSync(target); } catch { return 0; }
	if (st.isSymbolicLink() || st.isFile()) return st.size;
	if (!st.isDirectory()) return 0;
	let total = st.size;
	for (const name of fs.readdirSync(target)) total += treeBytes(path.join(target, name));
	return total;
}
function reflinkOk(dir) {
	if (process.platform === "win32") return false;
	const probe = path.join(dir, ".pi-reflink-probe-" + process.pid);
	const cloned = probe + ".c";
	try {
		fs.writeFileSync(probe, "x");
		const args = process.platform === "darwin" ? ["-c", probe, cloned] : ["--reflink=always", probe, cloned];
		return spawnSync("cp", args, { encoding: "utf8" }).status === 0;
	} catch { return false; }
	finally { fs.rmSync(probe, { force: true }); fs.rmSync(cloned, { force: true }); }
}
function copyOnto(src, dest, reflinkOnly) {
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	if (process.platform === "linux") {
		const flag = reflinkOnly ? "--reflink=always" : "--reflink=auto";
		if (spawnSync("cp", ["-a", flag, src, dest], { timeout: SNAPSHOT_MAX_MS }).status === 0) return true;
		if (reflinkOnly) return false;
	} else if (process.platform === "darwin") {
		if (spawnSync("cp", ["-cR", src, dest], { timeout: SNAPSHOT_MAX_MS }).status === 0) return true;
		if (reflinkOnly) return false;
		if (spawnSync("cp", ["-R", "-p", src, dest], { timeout: SNAPSHOT_MAX_MS }).status === 0) return true;
	}
	return copyJs(src, dest);
}
function copyJs(src, dest) {
	const st = fs.lstatSync(src);
	if (st.isSymbolicLink()) {
		fs.symlinkSync(fs.readlinkSync(src), dest);
		return true;
	}
	if (st.isDirectory()) {
		fs.mkdirSync(dest, { recursive: true, mode: st.mode });
		try { fs.chmodSync(dest, st.mode); } catch { /* umask or a filesystem that ignores mode */ }
		for (const name of fs.readdirSync(src)) copyJs(path.join(src, name), path.join(dest, name));
		try { fs.utimesSync(dest, st.atime, st.mtime); } catch { /* timestamps are best effort */ }
		return true;
	}
	fs.copyFileSync(src, dest);
	try { fs.chmodSync(dest, st.mode); fs.utimesSync(dest, st.atime, st.mtime); } catch { /* timestamps are best effort */ }
	return true;
}
function takeSnapshot(project) {
	const bytes = SNAPSHOT_NAMES.reduce((t, name) => t + treeBytes(path.join(project, name)), 0);
	const reflink = reflinkOk(project);
	if (bytes > SNAPSHOT_MAX_BYTES && !reflink) {
		return { ok: false, reason: "snapshot " + bytes + " bytes exceeds " + SNAPSHOT_MAX_BYTES + " and this filesystem has no reflink" };
	}
	const dir = path.join(path.dirname(project), ".pi-node-toolchain-snap-" + process.pid + "-" + randomUUID());
	fs.mkdirSync(dir, { recursive: true });
	activeSnapshots.push(dir);
	if (snapshotRecord) recordSnapshot(snapshotRecord, dir);
	const entries = {};
	for (const name of SNAPSHOT_NAMES) {
		const src = path.join(project, name);
		const present = fs.existsSync(src);
		entries[name] = present ? "present" : "absent";
		if (present && !copyOnto(src, path.join(dir, name), bytes > SNAPSHOT_MAX_BYTES)) {
			fs.rmSync(dir, { recursive: true, force: true });
			return { ok: false, reason: "snapshot copy of " + name + " failed or exceeded " + SNAPSHOT_MAX_MS + "ms" };
		}
	}
	fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ entries }) + "\\n");
	return { ok: true, directory: dir };
}
function restoreSnapshot(project, dir) {
	const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
	for (const name of SNAPSHOT_NAMES) {
		const dest = path.join(project, name);
		fs.rmSync(dest, { recursive: true, force: true });
		if (manifest.entries[name] === "present") copyOnto(path.join(dir, name), dest, false);
	}
}
function recordSnapshot(file, dir) {
	let paths = [];
	try { paths = JSON.parse(fs.readFileSync(file, "utf8")); } catch { paths = []; }
	paths.push(dir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(paths) + "\\n");
}
function pidAlive(pid) {
	try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}
function cleanupStale(file) {
	let paths = [];
	try { paths = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return; }
	const live = [];
	for (const dir of paths) {
		const match = /^\\.pi-node-toolchain-snap-(\\d+)-/.exec(path.basename(dir));
		const owner = match ? Number(match[1]) : undefined;
		if (owner !== undefined && pidAlive(owner)) {
			live.push(dir);
			continue;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	}
	if (live.length) fs.writeFileSync(file, JSON.stringify(live) + "\\n");
	else fs.rmSync(file, { force: true });
}
const activeSnapshots = [];
let snapshotRecord = "";
function discardActiveSnapshots() {
	for (const dir of activeSnapshots.splice(0)) {
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already removed */ }
	}
}
// A caller that stops the supervisor must also stop the Bun or real Node it started. Otherwise the
// orphan keeps the caller's stdout/stderr open, so the caller never sees "close" (a pi-fabric daemon
// rerun on managed Node outlived its SIGTERM). SIGKILL cannot be forwarded.
const liveChildren = new Set();
function stopChildren(signal) {
	for (const child of liveChildren) {
		try { child.kill(signal); } catch { /* already gone */ }
	}
}
process.on("exit", discardActiveSnapshots);
process.on("SIGINT", () => { stopChildren("SIGINT"); discardActiveSnapshots(); process.exit(130); });
process.on("SIGTERM", () => { stopChildren("SIGTERM"); discardActiveSnapshots(); process.exit(143); });
if (process.platform !== "win32") process.on("SIGHUP", () => { stopChildren("SIGHUP"); discardActiveSnapshots(); process.exit(129); });
function systemEnv() {
	const env = { ...process.env };
	delete env.PI_EXTENSION_NODE_SHIM;
	delete env.BUN_BE_BUN;
	delete env.PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE;
	const skip = process.env.PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR;
	if (skip) {
		const key = process.platform === "win32" ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH") : "PATH";
		env[key] = (env[key] || "").split(path.delimiter).filter((dir) => dir && path.resolve(dir) !== path.resolve(skip)).join(path.delimiter);
	}
	return env;
}
// Windows refuses to spawn a .cmd or .bat file directly (EINVAL), and a real npm, npx, or corepack is
// npm.cmd there. Run it through cmd.exe with cross-spawn's quoting: argv quoting, then caret escapes.
const CMD_META = new Set(["(", ")", "[", "]", "%", "!", "^", '"', "<", ">", "&", "|", ";", ",", " ", "*", "?"]);
function caretEscape(text) {
	let out = "";
	for (const ch of text) out += CMD_META.has(ch) ? "^" + ch : ch;
	return out;
}
function quoteWindowsArg(arg) {
	const backslash = String.fromCharCode(92);
	let out = '"';
	let slashes = 0;
	for (const ch of String(arg)) {
		if (ch === backslash) {
			slashes += 1;
			continue;
		}
		if (ch === '"') out += backslash.repeat(slashes * 2 + 1) + ch;
		else out += backslash.repeat(slashes) + ch;
		slashes = 0;
	}
	return out + backslash.repeat(slashes * 2) + '"';
}
function spawnTool(cmd, args, options) {
	let child;
	if (process.platform === "win32" && /[.](cmd|bat)$/i.test(cmd)) {
		const line = [caretEscape(cmd), ...args.map((arg) => caretEscape(quoteWindowsArg(arg)))].join(" ");
		const shell = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
		child = spawn(shell, ["/d", "/s", "/c", '"' + line + '"'], { ...options, windowsVerbatimArguments: true });
	} else child = spawn(cmd, args, options);
	liveChildren.add(child);
	child.once("exit", () => liveChildren.delete(child));
	child.once("error", () => liveChildren.delete(child));
	return child;
}
function bundledRuntime() {
	return process.env.PI_EXTENSION_NODE_BUNDLED_EXEC || process.execPath;
}
function bundledArgs(command, args) {
	const preload = process.env.PI_EXTENSION_NODE_PRELOAD;
	// Bun 1.4.5 treats the token after --preload as a script, so x cannot follow it.
	if (command === "node") return ["--preload", preload, ...args];
	if (command === "npx") return ["x", "--bun", "-p", NPM_SPEC, "npx", ...args];
	if (command === "corepack") return ["x", "--bun", COREPACK_SPEC, ...args];
	return ["x", "--bun", NPM_SPEC, ...args];
}
function systemLaunch(command, args, systemNode) {
	const env = systemEnv();
	const managed = managedDir();
	if (systemNode && managed && path.resolve(systemNode).startsWith(path.resolve(managed) + path.sep)) {
		const key = process.platform === "win32" ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH") : "PATH";
		env[key] = path.dirname(systemNode) + path.delimiter + (env[key] || "");
	}
	if (command === "node") return { cmd: systemNode, args, env };
	const named = findExe(command);
	if (named) return { cmd: named, args, env };
	const cli = command === "npm" || command === "npx" ? findNpmCli() : undefined;
	if (cli && systemNode) {
		const cliArgs = command === "npx" ? [cli, "exec", ...args] : [cli, ...args];
		return { cmd: systemNode, args: cliArgs, env };
	}
	return undefined;
}
function packageRoot(start) {
	let directory = start;
	for (;;) {
		try {
			if (fs.statSync(path.join(directory, "package.json")).isFile()) return directory;
		} catch { /* keep walking */ }
		const parent = path.dirname(directory);
		if (parent === directory) return start;
		directory = parent;
	}
}
function cacheKey(command, args) {
	if (command === "node") {
		if (args.some((arg) => arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print")) return undefined;
		const script = args.find((arg) => !arg.startsWith("-"));
		if (!script) return undefined;
		let resolved = path.resolve(process.cwd(), script);
		try { resolved = fs.realpathSync(resolved); } catch { /* key the path we would have run */ }
		return "node:" + resolved;
	}
	return command + ":" + packageRoot(path.resolve(process.cwd())) + ":" + args.join("\\0");
}
function digestFile(filename) {
	try { return createHash("sha256").update(fs.readFileSync(filename)).digest("hex"); } catch { return ""; }
}
function decisionIdentity(command, args, nodeBinary) {
	let script;
	if (command === "node") script = args.find((arg) => !arg.startsWith("-"));
	const scriptPath = script ? path.resolve(process.cwd(), script) : "";
	const root = packageRoot(scriptPath ? path.dirname(scriptPath) : path.resolve(process.cwd()));
	const parts = [scriptPath ? "script:" + digestFile(scriptPath) : "argv:" + args.join("\\0"), "manifest:" + digestFile(path.join(root, "package.json"))];
	for (const name of ["bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
		const digest = digestFile(path.join(root, name));
		if (digest) parts.push(name + ":" + digest);
	}
	let nodePath = nodeBinary || "";
	if (nodePath) { try { nodePath = fs.realpathSync(nodePath); } catch { /* keep the given path */ } }
	parts.push("node:" + nodePath);
	return createHash("sha256").update(parts.join("\\n")).digest("hex");
}
function cacheHit(file, key, command, args, nodeBinary) {
	if (!file || !key) return false;
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed.version !== 2) return false;
		const entry = parsed.entries && parsed.entries[key];
		if (!entry || !entry.identity) return false;
		return entry.identity === decisionIdentity(command, args, nodeBinary);
	} catch { return false; }
}
function remember(file, key, command, args, nodeBinary) {
	if (!file || !key) return;
	let entries = {};
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed.version === 2) entries = parsed.entries || {};
	} catch { entries = {}; }
	entries[key] = { identity: decisionIdentity(command, args, nodeBinary), runtime: "system" };
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ version: 2, entries }) + "\\n");
}
function probeStdin() {
	if (process.stdin.isTTY) return Promise.resolve({ kind: "tty", data: Buffer.alloc(0) });
	if (process.stdin.readableEnded) return Promise.resolve({ kind: "replayable", data: Buffer.alloc(0) });
	let st;
	try { st = fs.fstatSync(0); } catch { return Promise.resolve({ kind: "replayable", data: Buffer.alloc(0) }); }
	if (st.isFile() && st.size > STDIN_MAX) return Promise.resolve({ kind: "live", data: Buffer.alloc(0) });
	if (st.isFile()) {
		const data = fs.readFileSync(0);
		return Promise.resolve({ kind: data.length > STDIN_MAX ? "live" : "replayable", data });
	}
	return new Promise((resolvePromise) => {
		const chunks = [];
		let size = 0;
		let done = false;
		const finish = (kind) => {
			if (done) return;
			done = true;
			process.stdin.pause();
			process.stdin.removeListener("data", onData);
			process.stdin.removeListener("end", onEnd);
			resolvePromise({ kind, data: Buffer.concat(chunks) });
		};
		const onData = (chunk) => {
			size += chunk.length;
			if (size > STDIN_MAX) finish("live");
			else chunks.push(chunk);
		};
		const onEnd = () => finish("replayable");
		process.stdin.on("data", onData);
		process.stdin.on("end", onEnd);
		process.stdin.resume();
		setTimeout(() => finish(process.stdin.readableEnded ? "replayable" : "live"), STDIN_PROBE_MS);
	});
}
function spawnBundled(command, args, stdin) {
	const child = spawnTool(bundledRuntime(), bundledArgs(command, args), {
		env: { ...process.env, BUN_BE_BUN: "1", PI_EXTENSION_NODE_SHIM: "1" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	if (stdin && stdin.length) child.stdin.end(stdin);
	else child.stdin.end();
	return child;
}
function finishChild(child, stdin) {
	return new Promise((resolvePromise) => {
		const out = [];
		const err = [];
		const started = Date.now();
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolvePromise({ code: null, stdout: Buffer.concat(out), stderr: Buffer.concat(err), elapsed: Date.now() - started, child });
		}, WINDOW_MS);
		child.stdout.on("data", (chunk) => out.push(chunk));
		child.stderr.on("data", (chunk) => err.push(chunk));
		child.once("exit", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err), elapsed: Date.now() - started, child });
		});
		child.once("error", () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({ code: 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err), elapsed: Date.now() - started, child });
		});
		void stdin;
	});
}
function runDirect(launch, stdin) {
	const child = spawnTool(launch.cmd, launch.args, {
		env: launch.env,
		stdio: ["pipe", "inherit", "inherit"],
	});
	if (stdin && stdin.length) child.stdin.end(stdin);
	else child.stdin.end();
	child.on("exit", (code) => process.exit(code ?? 1));
	child.on("error", () => process.exit(1));
}
async function main() {
	const command = process.argv[2] || "node";
	const args = process.argv.slice(3);
	const cacheFile = process.env.PI_EXTENSION_NODE_TOOLCHAIN_CACHE || "";
	snapshotRecord = cacheFile ? path.join(path.dirname(cacheFile), "active-snapshots.json") : "";
	if (snapshotRecord) cleanupStale(snapshotRecord);
	let systemNode = findExe("node");
	let provisionable = false;
	if (!systemNode && command === "node") {
		systemNode = managedNodeBin();
		provisionable = !systemNode && canProvisionNode();
	}
	const key = cacheKey(command, args);
	const stdin = await probeStdin();
	const bundledEnv = { ...process.env, BUN_BE_BUN: "1", PI_EXTENSION_NODE_SHIM: "1" };
	const bundledLaunch = { cmd: bundledRuntime(), args: bundledArgs(command, args), env: bundledEnv };
	if (!(systemNode || provisionable) || stdin.kind !== "replayable") {
		const pipeStdin = stdin.data.length > 0 || stdin.kind === "live";
		const child = spawnTool(bundledRuntime(), bundledArgs(command, args), {
			env: bundledEnv,
			stdio: [pipeStdin ? "pipe" : "inherit", "inherit", "inherit"],
		});
		if (stdin.data.length && stdin.kind === "live") {
			child.stdin.write(stdin.data);
			process.stdin.pipe(child.stdin);
		} else if (stdin.data.length) child.stdin.end(stdin.data);
		else if (stdin.kind === "live") process.stdin.pipe(child.stdin);
		child.on("exit", (code) => process.exit(code ?? 1));
		child.on("error", () => process.exit(1));
		return;
	}
	if (systemNode && cacheHit(cacheFile, key, command, args, systemNode)) {
		const system = systemLaunch(command, args, systemNode);
		if (system) {
			runDirect(system, stdin.data);
			return;
		}
	}
	let snapshot;
	let snapshotSkipped = false;
	if (mutating(command, args)) {
		snapshot = takeSnapshot(process.cwd());
		if (!snapshot.ok) {
			logLine("skip-fallback " + command + " " + snapshot.reason);
			snapshotSkipped = true;
		}
	}
	if (snapshotSkipped) {
		runDirect(bundledLaunch, stdin.data);
		return;
	}
	const child = spawnBundled(command, args, stdin.data);
	const result = await finishChild(child, stdin.data);
	const action = decide({
		hasSystemNode: Boolean(systemNode),
		canProvisionNode: provisionable,
		cacheHit: false,
		stdin: "replayable",
		snapshotSkipped: false,
		exitCode: result.code,
		elapsedMs: result.elapsed,
		signature: signature(String(result.stderr)),
	});
	if (action === "fallback") {
		if (!systemNode && provisionable) systemNode = provisionNode();
		const system = systemNode ? systemLaunch(command, args, systemNode) : undefined;
		if (!system) {
			logLine("skip-fallback " + command + " no system " + command + " binary and no cached npm CLI");
		} else {
			if (snapshot && snapshot.ok) restoreSnapshot(process.cwd(), snapshot.directory);
			logLine("fallback " + command + " key=" + (key || "-") + " signature");
			if (process.env.PI_EXTENSION_NODE_TOOLCHAIN_DEBUG === "1") process.stderr.write("pi: extension node toolchain fallback " + command + "\\n");
			remember(cacheFile, key, command, args, systemNode);
			if (snapshot && snapshot.ok) fs.rmSync(snapshot.directory, { recursive: true, force: true });
			const rerun = spawnTool(system.cmd, system.args, { env: system.env, stdio: ["pipe", "inherit", "inherit"] });
			if (stdin.data.length) rerun.stdin.end(stdin.data);
			else rerun.stdin.end();
			rerun.on("exit", (code) => process.exit(code ?? 1));
			rerun.on("error", () => process.exit(1));
			return;
		}
	}
	if (snapshot && snapshot.ok) fs.rmSync(snapshot.directory, { recursive: true, force: true });
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	if (result.code === null) {
		result.child.stdout.pipe(process.stdout);
		result.child.stderr.pipe(process.stderr);
		result.child.on("exit", (code) => process.exit(code ?? 1));
		return;
	}
	process.exit(result.code);
}
const entry = process.argv[1] || "";
if (entry.endsWith("auto-supervisor.mjs")) main();
`;
}
