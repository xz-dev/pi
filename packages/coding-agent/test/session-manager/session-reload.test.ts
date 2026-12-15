// Task 5.4 (openspec/changes/support-concurrent-session-branches, C2c, D8):
// replacing the session runs the old binding's cleanups once and does not keep
// them on the new binding. Reopening the same file does not change the binding.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { registerBindingCleanup } from "../../src/core/session-route.ts";
import { userMsg } from "../utilities.ts";

describe("session replacement", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("runs old cleanups on replacement and not on the new binding", () => {
		tempDir = mkdtempSync(join(tmpdir(), "reload-"));
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("P"));
		const first = session.getBindingId();
		const ran: string[] = [];
		registerBindingCleanup(first, () => ran.push("old"));
		session.newSession();
		expect(session.getBindingId()).not.toBe(first);
		expect(ran).toEqual(["old"]);
		registerBindingCleanup(session.getBindingId(), () => ran.push("new"));
		session.close();
		expect(ran).toEqual(["old", "new"]);
	});

	it("keeps the binding when the same file is opened again", () => {
		tempDir = mkdtempSync(join(tmpdir(), "reload-"));
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("P"));
		const binding = session.getBindingId();
		const file = session.getSessionFile()!;
		session.setSessionFile(file);
		expect(session.getBindingId()).toBe(binding);
		expect(session.getSessionId()).toBe(SessionManager.open(file, tempDir).getSessionId());
		session.close();
	});
});
