// Task 4.2 (openspec/changes/support-concurrent-session-branches, C1b/C1c/C1d/C3a, D2/D3):
// a second window attaches at the persisted question, not at in-flight output.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

describe("fork point", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("shares the persisted question and excludes in-flight output", () => {
		tempDir = mkdtempSync(join(tmpdir(), "fork-point-"));
		const a = SessionManager.create(tempDir, tempDir);
		const question = a.appendMessage(userMsg("Q"));
		a.appendRunState("started", undefined, question, { questionId: question });
		a.appendMessage(assistantMsg("partial"));
		const file = a.getSessionFile()!;

		const b = SessionManager.open(file, tempDir);
		expect(b.forkPoint()).toBe(question);
		b.branch(b.forkPoint()!);
		b.appendMessage(userMsg("B1"));

		const reopened = SessionManager.open(file, tempDir);
		const texts = reopened.getEntries().flatMap((entry) => {
			if (entry.type !== "message") return [];
			const content = entry.message.content;
			if (typeof content === "string") return [content];
			return content.flatMap((part) => (part.type === "text" ? [part.text] : []));
		});
		expect(texts.filter((text) => text === "Q")).toHaveLength(1);
		expect(texts).toContain("B1");
		expect(texts).toContain("partial");
		const b1 = reopened.getEntries().find((entry) => entry.type === "message" && entry.message.content === "B1");
		expect(b1?.parentId).toBe(question);
	});

	it("uses the pre-run boundary when the run has no question", () => {
		tempDir = mkdtempSync(join(tmpdir(), "fork-point-"));
		const a = SessionManager.create(tempDir, tempDir);
		const boundary = a.appendMessage(userMsg("P"));
		a.appendRunState("started", undefined, boundary, { baseId: boundary });
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		expect(b.forkPoint()).toBe(boundary);
	});

	it("uses the dialogue end when the session is idle", () => {
		tempDir = mkdtempSync(join(tmpdir(), "fork-point-"));
		const a = SessionManager.create(tempDir, tempDir);
		const last = a.appendMessage(userMsg("done"));
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		expect(b.forkPoint()).toBe(last);
	});
});
