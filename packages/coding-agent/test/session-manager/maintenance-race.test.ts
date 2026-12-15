// Task 4.6 (openspec/changes/support-concurrent-session-branches, C3c/C6b, D7/D8):
// a deleted session is not recreated by a late append, an export cannot replace
// the source, and a held occupancy lock still blocks deletion after a temporary rename.

import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportSessionToJsonl } from "../../src/core/session-export.ts";
import { SessionFileDeletedError, SessionFileLock } from "../../src/core/session-file-lock.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("session maintenance races", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("does not recreate a deleted session file", () => {
		tempDir = mkdtempSync(join(tmpdir(), "maintenance-"));
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("P"));
		const file = session.getSessionFile()!;
		rmSync(file);
		expect(() => session.appendMessage(userMsg("late"))).toThrow(SessionFileDeletedError);
		expect(() => readFileSync(file)).toThrow();
	});

	it("refuses to export over the source file", () => {
		tempDir = mkdtempSync(join(tmpdir(), "maintenance-"));
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("P"));
		const file = session.getSessionFile()!;
		const before = readFileSync(file);
		expect(() => exportSessionToJsonl(session, file)).toThrow(/source session/);
		expect(readFileSync(file)).toEqual(before);
	});

	it("does not truncate an existing export destination", () => {
		tempDir = mkdtempSync(join(tmpdir(), "maintenance-"));
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("P"));
		const dest = join(tempDir, "out.jsonl");
		writeFileSync(dest, "keep-me\n");
		expect(() => exportSessionToJsonl(session, dest)).toThrow();
		expect(readFileSync(dest, "utf8")).toBe("keep-me\n");
	});

	it("still reports occupancy after the session file is temporarily renamed", () => {
		tempDir = mkdtempSync(join(tmpdir(), "maintenance-"));
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, "");
		const live = SessionFileLock.acquireLive(file, "cccccccc-cccc-cccc-cccc-cccccccccccc");
		const away = join(tempDir, "session.jsonl.bak");
		renameSync(file, away);
		expect(SessionFileLock.occupied(file)).toBe(true);
		renameSync(away, file);
		live.release();
		expect(SessionFileLock.occupied(file)).toBe(false);
	});
});
