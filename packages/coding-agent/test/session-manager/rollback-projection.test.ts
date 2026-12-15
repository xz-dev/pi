// Task 2.5 (openspec/changes/support-concurrent-session-branches, V1b/V3d, D1/D5):
// projectRollback builds the context for a target before the tail summary on a
// chosen source path: the summary, the kept entries up to the target, and the
// system checkpoint recorded at compaction time. It never mutates the session.

import { describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

describe("projectRollback", () => {
	it("projects the summary and kept entries up to the target", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("old"));
		const kept = session.appendMessage(userMsg("kept"));
		const newer = session.appendMessage(assistantMsg("newer"));
		const summary = session.appendCompaction("summary", kept, 1000);

		const projected = session.projectRollback(newer);
		const ids = projected.map((entry) => entry.id);
		expect(ids[0]).toBe(summary);
		expect(ids).toContain(kept);
		expect(ids).toContain(newer);
		expect(ids.at(-1)).toBe(newer);
	});

	it("does not move the leaf or write anything", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("old"));
		const kept = session.appendMessage(userMsg("kept"));
		session.appendCompaction("summary", kept, 1000);
		const leafBefore = session.getLeafId();
		session.projectRollback(kept);
		expect(session.getLeafId()).toBe(leafBefore);
	});

	it("returns the plain path when the target is not covered by a summary", () => {
		const session = SessionManager.inMemory();
		const only = session.appendMessage(userMsg("only"));
		const projected = session.projectRollback(only);
		expect(projected.map((entry) => entry.id)).toEqual([only]);
	});
});
