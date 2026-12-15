// Task 3.4 (openspec/changes/support-concurrent-session-branches, V4a/V4b/C6c, D1/D7):
// opening an old session migrates in memory only. The file bytes stay unchanged
// until the next real write.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";

describe("lazy migration", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("keeps a v1 file unchanged on open and migrates on the next write", () => {
		tempDir = mkdtempSync(join(tmpdir(), "lazy-migration-"));
		const file = join(tempDir, "session.jsonl");
		const body =
			JSON.stringify({ type: "session", id: "s", timestamp: "2025-01-01T00:00:00Z", cwd: "/tmp" }) +
			"\n" +
			JSON.stringify({ type: "message", message: { role: "user", content: "hi", timestamp: 1 } }) +
			"\n";
		writeFileSync(file, body);
		const opened = SessionManager.open(file, tempDir);
		expect(readFileSync(file, "utf8")).toBe(body);
		opened.appendMessage({ role: "user", content: "next", timestamp: 2 });
		const rewritten = readFileSync(file, "utf8");
		expect(rewritten).not.toBe(body);
		expect(rewritten).toContain('"version":3');
	});
});
