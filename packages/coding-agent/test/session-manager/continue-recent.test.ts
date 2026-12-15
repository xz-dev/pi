// Task 5.5 (openspec/changes/support-concurrent-session-branches, V1c/C5a, D4):
// pi -c follows the latest user or assistant message, then the default leaf inside that file.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findMostRecentSession, SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("continue recent", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	function write(name: string, lines: unknown[]): string {
		const file = join(tempDir, name);
		writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		return file;
	}

	it("picks the file with the later dialogue even when its mtime is older", () => {
		tempDir = mkdtempSync(join(tmpdir(), "continue-recent-"));
		const header = { type: "session", version: 3, id: "s", timestamp: "2020-01-01T00:00:00.000Z", cwd: tempDir };
		const older = write("newer-mtime.jsonl", [
			header,
			{
				type: "message",
				id: "a",
				parentId: null,
				timestamp: "2020-01-01T00:00:00.000Z",
				message: { role: "user", content: "old", timestamp: 10 },
			},
		]);
		const later = write("older-mtime.jsonl", [
			{ ...header, id: "t" },
			{
				type: "message",
				id: "b",
				parentId: null,
				timestamp: "2024-01-01T00:00:00.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "new" }], timestamp: 20 },
			},
		]);
		expect(findMostRecentSession(tempDir)).toBe(later);
		expect(findMostRecentSession(tempDir)).not.toBe(older);
	});

	it("opens -c on the dialogue leaf, not a later side-branch rename", () => {
		tempDir = mkdtempSync(join(tmpdir(), "continue-recent-"));
		const session = SessionManager.create(tempDir, tempDir);
		const p = session.appendMessage(userMsg("P"));
		const b = session.appendMessage(userMsg("B"));
		session.branch(p);
		session.appendSessionInfo("renamed");
		session.close();
		const continued = SessionManager.continueRecent(session.getCwd(), tempDir);
		expect(continued.getSessionFile()).toBe(session.getSessionFile());
		expect(continued.getLeafId()).toBe(b);
		continued.close();
	});
});
