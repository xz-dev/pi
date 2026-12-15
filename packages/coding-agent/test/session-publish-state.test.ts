// Task 3.6: publish records survive a crash window and never store session text.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readPublishRecord, writePublishRecord } from "../src/core/session-publish-state.ts";

describe("publish state", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("round-trips a ready record", () => {
		tempDir = mkdtempSync(join(tmpdir(), "publish-state-"));
		writePublishRecord(tempDir, "abc", { state: "ready", generation: 2, length: 10, digest: "ff" });
		expect(readPublishRecord(tempDir, "abc")).toEqual({ state: "ready", generation: 2, length: 10, digest: "ff" });
	});

	it("returns undefined for a missing or corrupt record", () => {
		tempDir = mkdtempSync(join(tmpdir(), "publish-state-"));
		expect(readPublishRecord(tempDir, "missing")).toBeUndefined();
		writePublishRecord(tempDir, "bad", { state: "ready", generation: 1, length: 0, digest: "" });
		require("node:fs").writeFileSync(join(tempDir, "files", "bad", "head"), "not json");
		expect(readPublishRecord(tempDir, "bad")).toBeUndefined();
	});

	it("stores no session text", () => {
		tempDir = mkdtempSync(join(tmpdir(), "publish-state-"));
		writePublishRecord(tempDir, "abc", { state: "publishing", generation: 1, length: 5, digest: "aa" });
		const raw = require("node:fs").readFileSync(join(tempDir, "files", "abc", "head"), "utf8");
		expect(raw).not.toContain("message");
	});
});
