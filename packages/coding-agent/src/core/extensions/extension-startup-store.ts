/** Private, versioned extension startup decisions. Validity is the recorded inputs, not the package version. */

import { createHash, randomBytes } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { getAgentDir, VERSION } from "../../config.ts";
import { canonicalizePath } from "../../utils/paths.ts";
import { countDirectoryEnumeration, countVerifyRead } from "./extension-startup-diagnostics.ts";

/** Rewrite and plan format. Bump when a decision made by older code must not be reused. */
export const EXTENSION_COMPAT_RULE_VERSION = 2;
export const EXTENSION_STARTUP_FORMAT = 2;

export interface StartupFileInput {
	kind: "file";
	path: string;
	realpath: string;
	digest: string;
}

export interface StartupAbsentInput {
	kind: "absent";
	path: string;
}

export type StartupInput = StartupFileInput | StartupAbsentInput;

export interface StartupArtifact {
	path: string;
	realpath: string;
	digest: string;
	ruleVersion: number;
	status: "complete";
}

export interface StartupPrewarm {
	files: number;
	error?: string;
}

export interface StartupDecision {
	format: typeof EXTENSION_STARTUP_FORMAT;
	generation: number;
	entry: string;
	root?: string;
	choice: "bundle" | "jiti";
	reason: string;
	artifact?: StartupArtifact;
	inputs: StartupInput[];
	host: string;
	prewarm?: StartupPrewarm;
	/** Disk full, a missing compiler, or a read error. Not a stable "use jiti" choice. */
	transient?: string;
}

export interface FreshnessFailure {
	ok: false;
	reason: string;
}

export interface FreshnessSuccess {
	ok: true;
}

const roundReads = new Map<string, { digest: string; bytes: number }>();
let roundDepth = 0;

/** One load round shares file reads. Nested prepares reuse the outer round instead of clearing it. */
export function beginStartupFreshnessRound(): void {
	roundDepth += 1;
	if (roundDepth === 1) roundReads.clear();
}

export function endStartupFreshnessRound(): void {
	roundDepth = Math.max(0, roundDepth - 1);
	if (roundDepth === 0) roundReads.clear();
}

/** Identity of this process's loader. Decisions from another host are not reused. */
export function extensionStartupHostId(): string {
	const bun = typeof process.versions.bun === "string" ? process.versions.bun : "node";
	return [
		`pi:${VERSION}`,
		`bun:${bun}`,
		`platform:${process.platform}`,
		`arch:${process.arch}`,
		`compat:${EXTENSION_COMPAT_RULE_VERSION}`,
		`format:${EXTENSION_STARTUP_FORMAT}`,
	].join("|");
}

function storeDir(): string {
	return join(getAgentDir(), "extension-startup", `v${EXTENSION_STARTUP_FORMAT}`);
}

function entryKey(entry: string): string {
	return createHash("sha256").update(canonicalizePath(entry)).digest("hex");
}

function entryPath(entry: string): string {
	return join(storeDir(), "entries", entryKey(entry));
}

function digestBytes(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function safeRealpath(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

/** Hash one known file. Repeated calls in the same round reuse the first read. */
export function readStartupInput(path: string): { digest: string; realpath: string; bytes: number } | undefined {
	const canonical = canonicalizePath(path);
	const cached = roundDepth > 0 ? roundReads.get(canonical) : undefined;
	if (cached) {
		const real = safeRealpath(canonical);
		if (!real) return undefined;
		return { digest: cached.digest, realpath: real, bytes: cached.bytes };
	}
	const started = performance.now();
	let bytes: Buffer;
	try {
		bytes = readFileSync(canonical);
	} catch {
		return undefined;
	}
	const digest = digestBytes(bytes);
	const real = safeRealpath(canonical);
	if (!real) return undefined;
	countVerifyRead(bytes.length, performance.now() - started);
	if (roundDepth > 0) roundReads.set(canonical, { digest, bytes: bytes.length });
	return { digest, realpath: real, bytes: bytes.length };
}

export function startupFileInput(path: string): StartupFileInput | undefined {
	const read = readStartupInput(path);
	if (!read) return undefined;
	return { kind: "file", path: canonicalizePath(path), realpath: read.realpath, digest: read.digest };
}

export function startupAbsentInput(path: string): StartupAbsentInput {
	return { kind: "absent", path: resolve(path) };
}

function isFileInput(input: StartupInput): input is StartupFileInput {
	return input.kind === "file";
}

function isDecision(value: unknown): value is StartupDecision {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	if (record.format !== EXTENSION_STARTUP_FORMAT) return false;
	if (typeof record.generation !== "number" || typeof record.entry !== "string") return false;
	if (record.choice !== "bundle" && record.choice !== "jiti") return false;
	if (typeof record.reason !== "string" || typeof record.host !== "string" || !Array.isArray(record.inputs)) {
		return false;
	}
	return true;
}

/** The decision for this entry, or undefined when the file is missing, old, or not a decision. */
export function readStartupDecision(entry: string): StartupDecision | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(entryPath(entry), "utf8"));
	} catch {
		return undefined;
	}
	if (!isDecision(parsed)) return undefined;
	if (parsed.host !== extensionStartupHostId()) return undefined;
	return parsed;
}

function artifactAllowed(decision: StartupDecision, artifactPath: string): boolean {
	const canonical = canonicalizePath(artifactPath);
	const roots = [storeDir()];
	if (decision.root) roots.push(decision.root);
	return roots.some((root) => {
		const base = canonicalizePath(root);
		const rel = relative(base, canonical);
		return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	});
}

/** True when every recorded input still matches and a completed artifact still has the recorded bytes. */
export function verifyStartupDecision(decision: StartupDecision): FreshnessSuccess | FreshnessFailure {
	if (decision.host !== extensionStartupHostId()) return { ok: false, reason: "host changed" };
	if (decision.transient) return { ok: false, reason: decision.transient };
	if (decision.artifact && decision.artifact.ruleVersion !== EXTENSION_COMPAT_RULE_VERSION) {
		return { ok: false, reason: "rewrite rule changed" };
	}
	for (const input of decision.inputs) {
		if (!isFileInput(input)) {
			try {
				if (statSync(input.path).isFile()) return { ok: false, reason: "a higher-priority candidate appeared" };
			} catch {
				// Still absent.
			}
			continue;
		}
		const read = readStartupInput(input.path);
		if (!read) return { ok: false, reason: "recorded input is missing" };
		if (read.digest !== input.digest || read.realpath !== input.realpath) {
			return { ok: false, reason: "recorded input changed" };
		}
	}
	if (decision.choice === "bundle") {
		const artifact = decision.artifact;
		if (!artifact || artifact.status !== "complete") return { ok: false, reason: "bundle artifact is incomplete" };
		if (!artifactAllowed(decision, artifact.path)) return { ok: false, reason: "artifact path is outside the entry" };
		const read = readStartupInput(artifact.path);
		if (!read || read.digest !== artifact.digest || read.realpath !== artifact.realpath) {
			return { ok: false, reason: "artifact bytes changed" };
		}
	}
	if (decision.prewarm?.error) return { ok: false, reason: decision.prewarm.error };
	return { ok: true };
}

function sleepMs(ms: number): void {
	const buffer = new SharedArrayBuffer(4);
	Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function withEntryLock(entry: string, write: () => void): void {
	const lock = join(storeDir(), "locks", entryKey(entry));
	mkdirSync(dirname(lock), { recursive: true });
	const deadline = Date.now() + 5000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			if (Date.now() > deadline) throw error;
			sleepMs(20);
		}
	}
	try {
		write();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

/**
 * Publish one complete decision. `baseGeneration` is the generation observed before this attempt.
 * A writer that finishes after a newer generation landed does not replace that file.
 * Readers never take the lock.
 */
export function publishStartupDecision(decision: StartupDecision, baseGeneration: number): boolean {
	const path = entryPath(decision.entry);
	mkdirSync(dirname(path), { recursive: true });
	const staging = join(dirname(path), `.${entryKey(decision.entry)}.${process.pid}.${randomBytes(4).toString("hex")}`);
	let published = false;
	withEntryLock(decision.entry, () => {
		const current = readStartupDecision(decision.entry);
		if ((current?.generation ?? 0) !== baseGeneration) return;
		if (!decision.transient) {
			const fresh = verifyStartupDecision({
				...decision,
				prewarm: decision.prewarm?.error ? { files: decision.prewarm.files } : decision.prewarm,
			});
			if (!fresh.ok) return;
		}
		const next: StartupDecision = { ...decision, generation: baseGeneration + 1 };
		writeFileSync(staging, `${JSON.stringify(next)}\n`);
		renameSync(staging, path);
		published = true;
	});
	return published;
}

/** Next generation for this entry. Callers publish that number and lose if a newer one landed first. */
export function nextStartupGeneration(entry: string): number {
	return (readStartupDecision(entry)?.generation ?? 0) + 1;
}

/** Delete private artifacts no current decision names. Listings stay inside this cache and do not follow outward links. */
export function collectUnreferencedStartupArtifacts(): void {
	const root = join(storeDir(), "artifacts");
	const rootReal = safeRealpath(root);
	if (!rootReal) return;
	let names: string[] = [];
	try {
		countDirectoryEnumeration();
		names = readdirSync(root);
	} catch {
		return;
	}
	const live = new Set<string>();
	let entries: string[] = [];
	try {
		countDirectoryEnumeration();
		entries = readdirSync(join(storeDir(), "entries"));
	} catch {
		entries = [];
	}
	for (const name of entries) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(join(storeDir(), "entries", name), "utf8"));
		} catch {
			continue;
		}
		if (!isDecision(parsed) || !parsed.artifact) continue;
		live.add(canonicalizePath(parsed.artifact.path));
	}
	for (const name of names) {
		const path = join(root, name);
		if (live.has(canonicalizePath(path))) continue;
		const real = safeRealpath(path);
		if (!real) continue;
		const rel = relative(rootReal, real);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
		rmSync(path, { force: true });
	}
}
