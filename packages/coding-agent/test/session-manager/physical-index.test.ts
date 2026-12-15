// Task 2.1 (openspec/changes/support-concurrent-session-branches, V1a/V1b/V2a/V4b, D1):
// the physical id index keeps every record, including run_state, so a parent walk
// never breaks on an internal marker. The visible projection folds internal markers
// out. An unknown target id is an error, not a fallback to the last line.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { messageTexts } from "../utilities.ts";

function header(id: string): string {
	return JSON.stringify({ type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00Z", cwd: "/tmp" });
}

function message(id: string, parentId: string | null, text: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:01Z",
		message: { role: "user", content: text, timestamp: 1 },
	});
}

function runState(id: string, parentId: string): string {
	return JSON.stringify({
		type: "run_state",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:02Z",
		sessionId: "s",
		runId: "r",
		state: "working",
	});
}

describe("physical index and visible projection", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	function open(lines: string[]): SessionManager {
		tempDir = mkdtempSync(join(tmpdir(), "physical-index-"));
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, `${lines.join("\n")}\n`);
		return SessionManager.open(file, tempDir);
	}

	it("reaches messages behind a run_state parent", () => {
		const session = open([
			header("s"),
			message("q1", null, "Q1"),
			message("a1", "q1", "A1"),
			runState("r", "a1"),
			message("q2", "r", "Q2"),
		]);
		const branch = session
			.getBranch()
			.map((entry) =>
				entry.type === "message" ? (messageTexts(entry.message)[0] ?? entry.type) : entry.type,
			);
		expect(branch).toEqual(["Q1", "A1", "Q2"]);
	});

	it("does not splice a sibling branch into the visible path", () => {
		const session = open([
			header("s"),
			message("a1", null, "A1"),
			runState("r", "a1"),
			message("sibling", "a1", "SIBLING"),
			message("q2", "r", "Q2"),
		]);
		const branch = session
			.getBranch()
			.map((entry) =>
				entry.type === "message" ? (messageTexts(entry.message)[0] ?? entry.type) : entry.type,
			);
		expect(branch).toEqual(["A1", "Q2"]);
		expect(branch).not.toContain("SIBLING");
	});

	it("keeps an unknown custom entry and its parent chain", () => {
		const session = open([
			header("s"),
			message("q1", null, "Q1"),
			JSON.stringify({
				type: "custom",
				id: "c",
				parentId: "q1",
				timestamp: "2025-01-01T00:00:02Z",
				customType: "unknown.extension",
				data: { keep: true },
			}),
			message("q2", "c", "Q2"),
		]);
		const entries = session.getEntries();
		expect(entries.some((entry) => entry.type === "custom")).toBe(true);
		// Unknown custom entries are real records. The branch reaches Q2 through them.
		const branch = session
			.getBranch()
			.map((entry) =>
				entry.type === "message" ? (messageTexts(entry.message)[0] ?? entry.type) : entry.type,
			);
		expect(branch).toEqual(["Q1", "custom", "Q2"]);
	});

	it("returns undefined for an unknown entry id instead of the last line", () => {
		const session = open([header("s"), message("q1", null, "Q1")]);
		expect(session.getEntry("does-not-exist")).toBeUndefined();
		// The leaf stays on the real last entry, not on the missing id.
		expect(session.getLeafId()).toBe("q1");
	});

	it("does not rewrite the file on a plain open", () => {
		tempDir = mkdtempSync(join(tmpdir(), "physical-index-"));
		const file = join(tempDir, "session.jsonl");
		const body = `${[header("s"), message("q1", null, "Q1"), runState("r", "q1")].join("\n")}\n`;
		writeFileSync(file, body);
		SessionManager.open(file, tempDir);
		expect(readFile(file)).toBe(body);
	});
});

function readFile(file: string): string {
	return require("node:fs").readFileSync(file, "utf8");
}
