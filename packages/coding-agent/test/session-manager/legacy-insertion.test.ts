// Task 2.4 (openspec/changes/support-concurrent-session-branches, V3b/V4a/V4b, D1/D5):
// isLegacyInsertionCompaction recognizes the old layout by the parent edge
// (kept.parentId === summary.id), independent of file order.

import { describe, expect, it } from "vitest";
import { type FileEntry, isLegacyInsertionCompaction } from "../../src/core/session-manager.ts";

function entry(type: string, id: string, parentId: string | null, extra: Record<string, unknown> = {}): FileEntry {
	return { type, id, parentId, timestamp: "2025-01-01T00:00:00Z", ...extra } as FileEntry;
}

describe("isLegacyInsertionCompaction", () => {
	it("detects the insertion layout regardless of file order", () => {
		const summary = entry("compaction", "s", "old", { firstKeptEntryId: "kept", summary: "sum" });
		const kept = entry("message", "kept", "s");
		// Summary written after the kept entry (the original on-disk order).
		expect(isLegacyInsertionCompaction([kept, summary], "s")).toBe(true);
		// Summary written before the kept entry (an exported copy).
		expect(isLegacyInsertionCompaction([summary, kept], "s")).toBe(true);
	});

	it("rejects the tail-append layout", () => {
		const summary = entry("compaction", "s", "newer", { firstKeptEntryId: "kept", summary: "sum" });
		const kept = entry("message", "kept", "old");
		expect(isLegacyInsertionCompaction([kept, summary], "s")).toBe(false);
	});

	it("returns false for an unknown compaction id", () => {
		expect(isLegacyInsertionCompaction([], "missing")).toBe(false);
	});
});
