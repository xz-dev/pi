// Task 2.6 (openspec/changes/support-concurrent-session-branches, V1c/V3b/C5a, D4/D5):
// getDefaultLeaf is the end of the path holding the last real user/assistant
// message. Metadata appended on a side branch (usage, session_info) does not
// move it. The physical leaf stays where it is.

import { describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

describe("getDefaultLeaf", () => {
	it("stays on the last dialogue when metadata follows on another branch", () => {
		const session = SessionManager.inMemory();
		const p = session.appendMessage(userMsg("P"));
		const b = session.appendMessage(userMsg("B"));
		session.branch(p);
		session.appendSessionInfo("renamed");
		expect(session.getDefaultLeaf()).toBe(b);
		// The physical leaf is the metadata entry, not the dialogue.
		expect(session.getLeafId()).not.toBe(session.getDefaultLeaf());
	});

	it("follows the dialogue path including its own trailing state", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("P"));
		const b = session.appendMessage(assistantMsg("B"));
		session.appendSessionInfo("note");
		expect(session.getDefaultLeaf()).toBe(session.getLeafId());
		expect(session.getBranch().some((entry) => entry.id === b)).toBe(true);
	});

	it("returns null for a session with no dialogue", () => {
		const session = SessionManager.inMemory();
		expect(session.getDefaultLeaf()).toBeNull();
	});
});
