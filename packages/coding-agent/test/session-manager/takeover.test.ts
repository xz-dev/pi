// Task 5.2 (openspec/changes/support-concurrent-session-branches, C4b, D3/D6):
// one session file has one automatic-recovery right. The next manager can take
// it only after the holder closes.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("recovery takeover", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("lets exactly one manager take the recovery right", () => {
		tempDir = mkdtempSync(join(tmpdir(), "takeover-"));
		const first = SessionManager.create(tempDir, tempDir);
		first.appendMessage(userMsg("P"));
		const second = SessionManager.open(first.getSessionFile()!, tempDir);
		expect(first.tryTakeover()).toBe(true);
		expect(second.tryTakeover()).toBe(false);
		expect(first.tryTakeover()).toBe(true);
		first.close();
		expect(second.tryTakeover()).toBe(true);
		second.close();
	});

	it("does not grant recovery to an in-memory session", () => {
		expect(SessionManager.inMemory().tryTakeover()).toBe(false);
	});
});
