// Task 5.6 (openspec/changes/support-concurrent-session-branches, C5b, D4):
// occupancy counts other live locks, and a visible since-cursor is not blocked by run_state.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("tree occupancy", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("counts the other window and keeps the visible cursor across run_state", () => {
		tempDir = mkdtempSync(join(tmpdir(), "tree-occupancy-"));
		const first = SessionManager.create(tempDir, tempDir);
		const start = first.appendMessage(userMsg("P"));
		first.appendRunState("started", undefined, start);
		const next = first.appendMessage(userMsg("Q"));
		const second = SessionManager.open(first.getSessionFile()!, tempDir);
		const occupancy = first.getOccupancy();
		expect(occupancy).toEqual([{ entryId: next, current: true, otherCount: 1, pendingCount: 0 }]);
		const visible = first.getEntries().filter((entry) => entry.type === "message");
		const since = visible.findIndex((entry) => entry.id === start);
		expect(visible.slice(since + 1).map((entry) => entry.id)).toEqual([next]);
		expect(second.getOccupancy()?.[0]?.otherCount).toBe(1);
		first.close();
		second.close();
	});

	it("reports null occupancy for an in-memory session", () => {
		expect(SessionManager.inMemory().getOccupancy()).toBeNull();
	});
});
