// Task 4.5 (openspec/changes/support-concurrent-session-branches, V3c/C3b, D3/D5/D7):
// a compaction plan dies when navigation moves, and a retry publish keeps bytes
// another manager appended while the summary or continuation was prepared.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadEntriesFromFile, SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("compaction and continuation against the latest file", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	function texts(file: string): string[] {
		return loadEntriesFromFile(file).flatMap((entry) => {
			if (entry.type === "compaction") return [entry.summary];
			if (entry.type === "message" && typeof entry.message.content === "string") return [entry.message.content];
			return [];
		});
	}

	it("keeps a peer append and still publishes a current compaction plan", () => {
		tempDir = mkdtempSync(join(tmpdir(), "compaction-race-"));
		const a = SessionManager.create(tempDir, tempDir);
		const p = a.appendMessage(userMsg("P"));
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		const plan = a.compactionPlan();
		b.appendMessage(userMsg("peer"));
		a.appendCompaction("summary", p, 1, undefined, false, undefined, plan);
		expect(texts(a.getSessionFile()!)).toEqual(["P", "peer", "summary"]);
	});

	it("drops a stale compaction and keeps its usage once", () => {
		tempDir = mkdtempSync(join(tmpdir(), "compaction-race-"));
		const a = SessionManager.create(tempDir, tempDir);
		const p = a.appendMessage(userMsg("P"));
		const plan = a.compactionPlan();
		a.branch(p);
		a.appendCompaction("stale", p, 1, undefined, false, usage, plan);
		const entries = loadEntriesFromFile(a.getSessionFile()!);
		expect(entries.some((entry) => entry.type === "compaction")).toBe(false);
		expect(entries.filter((entry) => entry.type === "usage")).toHaveLength(1);
	});

	it("does not drop a peer append when a continuation is published", () => {
		tempDir = mkdtempSync(join(tmpdir(), "compaction-race-"));
		const a = SessionManager.create(tempDir, tempDir);
		const p = a.appendMessage(userMsg("P"));
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		b.appendMessage(userMsg("peer"));
		a.commitContinuation({
			expectedSessionId: a.getSessionId(),
			expectedLeafId: p,
			expectedGeneration: a.getGeneration(),
			expectedEntryCount: a.getEntryCount(),
			branchFromId: p,
			messages: [userMsg("retry")],
		});
		expect(texts(a.getSessionFile()!)).toEqual(["P", "peer", "retry"]);
	});
});
