// Task 5.1 (openspec/changes/support-concurrent-session-branches, C2a/C2d, D8):
// a persisted manager claims an occupancy lock until close(). In-memory managers do not.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionFileLock } from "../../src/core/session-file-lock.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("occupancy claim", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("holds a live lock after the first write and releases it on close", () => {
		tempDir = mkdtempSync(join(tmpdir(), "occupancy-"));
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("P"));
		const file = session.getSessionFile()!;
		expect(SessionFileLock.occupied(file)).toBe(true);
		const other = SessionManager.open(file, tempDir);
		expect(SessionFileLock.occupied(file)).toBe(true);
		session.close();
		expect(SessionFileLock.occupied(file)).toBe(true);
		other.close();
		expect(SessionFileLock.occupied(file)).toBe(false);
		other.close();
	});

	it("does not claim a lock for an in-memory session", () => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("P"));
		session.close();
	});
});
