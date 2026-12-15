// Task 3.7 (openspec/changes/support-concurrent-session-branches, V2b/V2c/C1b/C4c, D2/D3):
// a run records the persisted question or the pre-run boundary it started from,
// and a reopened session still sees it.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("run bounds", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	function persisted(): SessionManager {
		tempDir = mkdtempSync(join(tmpdir(), "run-bounds-"));
		return SessionManager.create(tempDir, tempDir);
	}

	it("records the persisted question id", () => {
		const session = persisted();
		const question = session.appendMessage(userMsg("Q"));
		session.appendRunState("started", undefined, question, { questionId: question });
		const lines = readFileSync(session.getSessionFile()!, "utf8").trim().split("\n");
		const run = JSON.parse(lines.at(-1)!) as { questionId?: string };
		expect(run.questionId).toBe(question);
	});

	it("records the pre-run boundary when there is no question", () => {
		const session = persisted();
		const boundary = session.appendMessage(userMsg("P"));
		session.appendRunState("started", undefined, boundary, { baseId: boundary });
		const lines = readFileSync(session.getSessionFile()!, "utf8").trim().split("\n");
		const run = JSON.parse(lines.at(-1)!) as { baseId?: string; questionId?: string };
		expect(run.baseId).toBe(boundary);
		expect(run.questionId).toBeUndefined();
	});
});
