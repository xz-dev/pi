// Task 4.3 (openspec/changes/support-concurrent-session-branches, C2b, D6/D7):
// two creators with the same explicit id share one file and one header.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { messageTexts, userMsg } from "../utilities.ts";

describe("same explicit session id", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("shares one file and keeps both first messages", () => {
		tempDir = mkdtempSync(join(tmpdir(), "same-id-"));
		const id = "shared-session-id";
		const first = SessionManager.create(tempDir, tempDir, { id });
		const second = SessionManager.create(tempDir, tempDir, { id });
		expect(second.getSessionFile()).toBe(first.getSessionFile());
		first.appendMessage(userMsg("A"));
		second.appendMessage(userMsg("B"));
		const file = first.getSessionFile()!;
		const reopened = SessionManager.open(file, tempDir);
		const headers = readFileSync(file, "utf8")
			.split("\n")
			.filter((line) => line.length > 0)
			.filter((line) => {
				const record: unknown = JSON.parse(line);
				return typeof record === "object" && record !== null && "type" in record && record.type === "session";
			});
		expect(headers).toHaveLength(1);
		expect(reopened.getHeader()?.id).toBe(id);
		const texts = reopened
			.getEntries()
			.flatMap((entry) => (entry.type === "message" ? messageTexts(entry.message) : []));
		expect(texts).toEqual(["A", "B"]);
	});
});
