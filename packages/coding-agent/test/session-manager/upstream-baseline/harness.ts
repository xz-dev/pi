// Shared helpers for the upstream interoperability baseline: pin verification,
// materialization of the vendored upstream implementation into a temporary
// directory, and subprocess driver execution. Kept separate from the test file
// because tasks 1.2 and 3.8 (see openspec/changes/support-concurrent-session-branches)
// extend these scenarios without duplicating the plumbing.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASELINE_DIR = new URL(".", import.meta.url).pathname;
const WORKTREE_ROOT = join(BASELINE_DIR, "../../../../..");

export function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function vendorBlobPath(name: string): string {
	return join(BASELINE_DIR, "vendor-blobs", name);
}

export function worktreeFile(relativePath: string): string {
	return join(WORKTREE_ROOT, relativePath);
}

/** Absolute path of the downstream implementation under test. */
export function downstreamSessionManagerPath(): string {
	return worktreeFile("packages/coding-agent/src/core/session-manager.ts");
}

export interface MaterializedUpstream {
	/** Directory holding the runnable upstream module tree. Pass as --upstream-dir. */
	dir: string;
	/** Path of the materialized upstream session-manager entry point. */
	sessionManagerPath: string;
}

/**
 * Copy the pinned upstream blobs into a runnable module tree. The layout
 * mirrors upstream's relative structure so the pristine imports resolve
 * without rewriting a single byte: core/session-manager.ts finds ./messages.ts
 * and ../utils/paths.ts beside it, and ../config.ts is the documented shim.
 */
export function materializeUpstream(parentDir: string): MaterializedUpstream {
	const dir = join(parentDir, "upstream-impl");
	mkdirSync(join(dir, "core"), { recursive: true });
	mkdirSync(join(dir, "utils"), { recursive: true });
	copyFileSync(vendorBlobPath("session-manager.ts.upstream"), join(dir, "core", "session-manager.ts"));
	copyFileSync(vendorBlobPath("messages.ts.upstream"), join(dir, "core", "messages.ts"));
	copyFileSync(vendorBlobPath("paths.ts.upstream"), join(dir, "utils", "paths.ts"));
	copyFileSync(vendorBlobPath("child-process.ts.upstream"), join(dir, "utils", "child-process.ts"));
	copyFileSync(join(BASELINE_DIR, "config-shim.ts"), join(dir, "config.ts"));
	return { dir, sessionManagerPath: join(dir, "core", "session-manager.ts") };
}

export interface DriverResult {
	id?: string;
	sessionFile?: string;
	sessionId?: string;
	error?: string;
	snapshot?: {
		leafId: string | null;
		branch: Array<{
			id: string;
			type: string;
			parentId: string | null;
			role?: string;
			text?: string;
		}>;
		contextMessages: Array<{ role: string; text?: string }>;
		contextError?: string;
		entryCount: number;
	};
}

/**
 * Run one driver process. `impl` selects the implementation; every invocation
 * is a fresh node process, so opens are real disk round-trips. Returns the
 * per-command results in order. Fails the test with process stderr if the
 * driver itself crashes (a command error is a result, not a crash).
 */
export function runDriver(
	impl: "upstream" | "downstream",
	upstreamDir: string | undefined,
	commands: Array<Record<string, unknown>>,
): DriverResult[] {
	const args = [join(BASELINE_DIR, "driver.ts"), "--impl", impl];
	if (upstreamDir) args.push("--upstream-dir", upstreamDir);
	let output: string;
	try {
		output = execFileSync(process.execPath, args, {
			input: JSON.stringify(commands),
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr ?? "";
		throw new Error(`${impl} driver process failed: ${stderr || String(error)}`);
	}
	return JSON.parse(output.trim().split("\n").pop() ?? "[]");
}

/** Convenience: branch texts in order, for compact assertions. */
export function branchTexts(result: DriverResult): string[] {
	return (result.snapshot?.branch ?? []).map((entry) => entry.text ?? entry.type);
}

/** Convenience: context message texts in order, for compact assertions. */
export function contextTexts(result: DriverResult): Array<string | undefined> {
	return (result.snapshot?.contextMessages ?? []).map((message) => message.text);
}

// ---------------------------------------------------------------------------
// Physical graph checker (task 1.2)
// ---------------------------------------------------------------------------

export interface PhysicalEntry {
	type: string;
	id: string;
	parentId: string | null;
	timestamp?: string;
	message?: { role?: string; content?: unknown };
	summary?: string;
	targetId?: string;
	firstKeptEntryId?: string;
	[key: string]: unknown;
}

export interface GraphCheck {
	/** Every physical record in file order, header excluded. */
	entries: PhysicalEntry[];
	/** ids that appear more than once in the file */
	duplicateIds: string[];
	/** ids referenced as parentId (or by label/context_edit targets) that do not exist */
	missingParents: string[];
	/** ids whose parent chain never reaches null (a cycle) */
	cycleMembers: string[];
	/** ids on the path from `leafId` back to the root, root first; empty if the walk breaks */
	pathFromLeaf: string[];
	/** the id where the walk from `leafId` stopped because its parent was missing */
	breakAt: string | null;
}

/**
 * Independent re-reading of a session file's raw bytes. This checker does not
 * use either SessionManager implementation on purpose: it is the arbiter when
 * the two implementations disagree, so it must not share their assumptions.
 */
export function checkPhysicalGraph(file: string, leafId: string | null): GraphCheck {
	const entries = (readFileSync(file, "utf8").match(/[^\n]+/g) ?? [])
		.map((line) => JSON.parse(line) as PhysicalEntry)
		.filter((entry) => entry.type !== "session");
	const seen = new Map<string, number>();
	for (const entry of entries) seen.set(entry.id, (seen.get(entry.id) ?? 0) + 1);
	const duplicateIds = [...seen].filter(([, count]) => count > 1).map(([id]) => id);
	const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
	const missingParents = new Set<string>();
	for (const entry of entries) {
		if (entry.parentId !== null && !byId.has(entry.parentId)) missingParents.add(entry.parentId);
		for (const key of ["targetId", "firstKeptEntryId"]) {
			const target = entry[key];
			if (typeof target === "string" && !byId.has(target)) missingParents.add(target);
		}
	}
	const pathFromLeaf: string[] = [];
	const visited = new Set<string>();
	let breakAt: string | null = null;
	let cursor = leafId ? byId.get(leafId) : undefined;
	while (cursor) {
		if (visited.has(cursor.id)) break;
		visited.add(cursor.id);
		pathFromLeaf.push(cursor.id);
		if (cursor.parentId === null) break;
		const parent = byId.get(cursor.parentId);
		if (!parent) {
			breakAt = cursor.parentId;
			break;
		}
		cursor = parent;
	}
	// Cycle detection across the whole graph, independent of the leaf walk.
	const cycleMembers: string[] = [];
	for (const entry of entries) {
		const chain = new Set<string>();
		let node: PhysicalEntry | undefined = entry;
		while (node && node.parentId !== null) {
			if (chain.has(node.id)) {
				cycleMembers.push(entry.id);
				break;
			}
			chain.add(node.id);
			node = byId.get(node.parentId);
		}
	}
	return {
		entries,
		duplicateIds,
		missingParents: [...missingParents],
		cycleMembers,
		pathFromLeaf: pathFromLeaf.reverse(),
		breakAt,
	};
}
