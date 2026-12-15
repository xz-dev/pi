// Task 5.3 (openspec/changes/support-concurrent-session-branches, C4a, D8):
// two managers of one session share the public id and not the binding route.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { cleanupBinding, registerBindingCleanup } from "../../src/core/session-route.ts";
import { userMsg } from "../utilities.ts";

describe("binding route", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("shares the session id and isolates cleanup", () => {
		tempDir = mkdtempSync(join(tmpdir(), "binding-route-"));
		const first = SessionManager.create(tempDir, tempDir);
		first.appendMessage(userMsg("P"));
		const second = SessionManager.open(first.getSessionFile()!, tempDir);
		expect(second.getSessionId()).toBe(first.getSessionId());
		expect(second.getBindingId()).not.toBe(first.getBindingId());
		const ran: string[] = [];
		registerBindingCleanup(first.getBindingId(), () => ran.push("first"));
		registerBindingCleanup(second.getBindingId(), () => ran.push("second"));
		cleanupBinding(first.getBindingId());
		expect(ran).toEqual(["first"]);
		cleanupBinding(second.getBindingId());
		expect(ran).toEqual(["first", "second"]);
		first.close();
		second.close();
	});
});
