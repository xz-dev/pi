// Task 4.2 (openspec/changes/support-concurrent-session-branches, C1b/C1c/C1d/C3a, D2/D3):
// a second window attaches at the persisted question, not at in-flight output.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, messageTexts, userMsg } from "../utilities.ts";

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
		const texts = reopened
			.getEntries()
			.flatMap((entry) => (entry.type === "message" ? messageTexts(entry.message) : []));
		expect(texts.filter((text) => text === "Q")).toHaveLength(1);
		expect(texts).toContain("B1");
		expect(texts).toContain("partial");
		const b1 = reopened
			.getEntries()
			.find((entry) => entry.type === "message" && messageTexts(entry.message).includes("B1"));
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

	it("isolates edits and nested tool data in simultaneous branch sources", () => {
		tempDir = mkdtempSync(join(tmpdir(), "fork-point-"));
		const parent = SessionManager.create(tempDir, tempDir);
		const question = parent.appendMessage(userMsg("original"));
		const edit = parent.appendContextEdit(question, { content: [{ type: "text", text: "edited" }] });
		const anchor = parent.appendCustomEntry("bulk", { values: ["shared text"] });
		const original = readFileSync(parent.getSessionFile()!);
		const a = parent.openForkSource(tempDir);
		const b = parent.openForkSource(tempDir);
		try {
			a.createBranchedSession(anchor);
			b.createBranchedSession(edit);
			const data = a.getEntry(anchor);
			if (data?.type !== "custom") throw new Error("missing custom entry");
			(data.data as { values: string[] }).values.push("private");
			const changed = a.getEntry(edit);
			if (changed?.type !== "context_edit" || !changed.replacement) throw new Error("missing edit");
			changed.replacement.content = [];
			expect(parent.getEntry(anchor)).toMatchObject({ data: { values: ["shared text"] } });
			expect(b.getEntry(anchor)).toBeUndefined();
			for (const manager of [parent, b]) {
				expect(manager.getEntry(edit)).toMatchObject({ replacement: { content: [{ text: "edited" }] } });
			}
			a.appendMessage(userMsg("child only"));
			expect(readFileSync(parent.getSessionFile()!)).toEqual(original);
			expect(a.getHeader()?.parentSession).toBe(parent.getSessionFile());
		} finally {
			a.close();
			b.close();
			parent.close();
		}
	});

	it("forks the persisted data instead of unsaved edits or a stale same-size file", () => {
		tempDir = mkdtempSync(join(tmpdir(), "fork-point-"));
		const parent = SessionManager.create(tempDir, tempDir);
		parent.appendMessage(userMsg("hello"));
		const exotic = parent.appendCustomEntry("hook", {
			text: "original",
			toJSON(this: { text: string }) {
				Reflect.deleteProperty(this, "toJSON");
				this.text = "draft";
				return { text: "saved hook" };
			},
		});
		const hookFork = parent.openForkSource(tempDir);
		try {
			expect(hookFork.getEntry(exotic)).toMatchObject({ data: { text: "saved hook" } });
		} finally {
			hookFork.close();
		}
		const sparse = parent.appendCustomEntry("sparse", Object.assign(new Array(1), { other: "ignored" }));
		const data = { text: "saved" };
		const anchor = parent.appendCustomEntry("history", data);
		data.text = "draft";
		const file = parent.getSessionFile()!;
		const restored = SessionManager.open(file, tempDir);
		try {
			const first = parent.openForkSource(tempDir);
			try {
				for (const id of [exotic, sparse, anchor]) expect(first.getEntry(id)).toEqual(restored.getEntry(id));
			} finally {
				first.close();
			}
			writeFileSync(file, readFileSync(file, "utf8").replace('"saved"', '"clean"'));
			const second = restored.openForkSource(tempDir);
			try {
				expect(second.getEntry(anchor)).toMatchObject({ data: { text: "clean" } });
			} finally {
				second.close();
			}
		} finally {
			restored.close();
			parent.close();
		}
	});

	it("uses the disk snapshot when another window has appended", () => {
		tempDir = mkdtempSync(join(tmpdir(), "fork-point-"));
		const parent = SessionManager.create(tempDir, tempDir);
		parent.appendMessage(userMsg("first"));
		const peer = SessionManager.open(parent.getSessionFile()!, tempDir);
		const id = peer.appendMessage(userMsg("other window"));
		const child = parent.openForkSource(tempDir);
		try {
			expect(child.getEntry(id)).toBeDefined();
			expect(child.createBranchedSession(id)).toBeDefined();
		} finally {
			child.close();
			peer.close();
			parent.close();
		}
	});

	it("uses the dialogue end when the session is idle", () => {
		tempDir = mkdtempSync(join(tmpdir(), "fork-point-"));
		const a = SessionManager.create(tempDir, tempDir);
		const last = a.appendMessage(userMsg("done"));
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		expect(b.forkPoint()).toBe(last);
	});
});
