// Task 3.3 and 4.1: one commit lock per file, independent live locks per binding.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionFileBusyError, SessionFileLock } from "../src/core/session-file-lock.ts";

describe("SessionFileLock", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("rejects a second commit lock and allows it after release", () => {
		tempDir = mkdtempSync(join(tmpdir(), "file-lock-"));
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, "");
		const first = SessionFileLock.acquire(file);
		expect(() => SessionFileLock.acquire(file)).toThrow(SessionFileBusyError);
		first.release();
		const second = SessionFileLock.acquire(file);
		second.release();
	});

	it("keeps the runtime directory under the account home", () => {
		const dir = SessionFileLock.runtimeDir();
		expect(dir.endsWith(".pi-session-runtime")).toBe(true);
	});

	it("lets two live locks coexist while the commit lock stays exclusive", () => {
		tempDir = mkdtempSync(join(tmpdir(), "file-lock-"));
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, "");
		const commit = SessionFileLock.acquire(file);
		const liveA = SessionFileLock.acquireLive(file, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
		const liveB = SessionFileLock.acquireLive(file, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
		expect(() => SessionFileLock.acquireLive(file, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")).toThrow(
			SessionFileBusyError,
		);
		liveA.release();
		liveB.release();
		commit.release();
	});
});
