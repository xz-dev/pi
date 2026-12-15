// Task 4.4 (openspec/changes/support-concurrent-session-branches, C1a/C3a/C6c, D1/D6/D7):
// two managers interleave appends, colliding ids are reallocated, and a refresh
// reads only the bytes it does not already have.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadEntriesFromFile, SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("incremental refresh", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	function texts(session: SessionManager): string[] {
		return session
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && typeof entry.message.content === "string" ? [entry.message.content] : [],
			);
	}

	it("keeps both branches when two managers interleave A1, B1, B2, A2", () => {
		tempDir = mkdtempSync(join(tmpdir(), "incremental-"));
		const a = SessionManager.create(tempDir, tempDir);
		const p = a.appendMessage(userMsg("P"));
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		const a1 = a.appendMessage(userMsg("A1"));
		const b1 = b.appendMessage(userMsg("B1"));
		const b2 = b.appendMessage(userMsg("B2"));
		const epoch = a.getNavigationEpoch();
		const a2 = a.appendMessage(userMsg("A2"));
		expect(a.getNavigationEpoch()).toBe(epoch);
		a.branch(p);
		expect(a.getNavigationEpoch()).toBe(epoch + 1);

		const reopened = SessionManager.open(a.getSessionFile()!, tempDir);
		expect(texts(reopened)).toEqual(["P", "A1", "B1", "B2", "A2"]);
		expect(reopened.getEntry(a1)?.parentId).toBe(p);
		expect(reopened.getEntry(a2)?.parentId).toBe(a1);
		expect(reopened.getEntry(b1)?.parentId).toBe(p);
		expect(reopened.getEntry(b2)?.parentId).toBe(b1);
		expect(new Set([p, a1, a2, b1, b2]).size).toBe(5);
	});

	it("reallocates an id that the other process already committed", () => {
		tempDir = mkdtempSync(join(tmpdir(), "incremental-"));
		const a = SessionManager.create(tempDir, tempDir);
		a.appendMessage(userMsg("P"));
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		a.idAllocator = () => "sameid01";
		b.idAllocator = () => "sameid01";
		const a1 = a.appendMessage(userMsg("A1"));
		const b1 = b.appendMessage(userMsg("B1"));
		expect(a1).toBe("sameid01");
		expect(b1).not.toBe(a1);
		const ids = loadEntriesFromFile(a.getSessionFile()!).map((entry) => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("reads no bytes when the file is unchanged and only the delta after an append", () => {
		tempDir = mkdtempSync(join(tmpdir(), "incremental-"));
		const a = SessionManager.create(tempDir, tempDir);
		a.appendMessage(userMsg("P"));
		const b = SessionManager.open(a.getSessionFile()!, tempDir);
		b.appendMessage(userMsg("quiet"));
		expect(b.getBytesReadLastRefresh()).toBe(0);
		const watermark = a.getConsumedBytes();
		a.appendMessage(userMsg("A1"));
		expect(a.getBytesReadLastRefresh()).toBeGreaterThan(0);
		expect(a.getBytesReadLastRefresh()).toBe(
			a.getConsumedBytes() - watermark - Buffer.byteLength(`${JSON.stringify(a.getEntry(a.getLeafId()!)!)}\n`),
		);
	});

	it("rereads a replaced file instead of trusting the old watermark", () => {
		tempDir = mkdtempSync(join(tmpdir(), "incremental-"));
		const a = SessionManager.create(tempDir, tempDir);
		a.appendMessage(userMsg("P"));
		const file = a.getSessionFile()!;
		const body = readFileSync(file);
		rmSync(file);
		writeFileSync(file, body);
		a.appendMessage(userMsg("after"));
		expect(a.getBytesReadLastRefresh()).toBe(body.length);
		expect(texts(a)).toContain("P");
		expect(texts(a)).toContain("after");
	});

	it("keeps a multibyte character that crosses the read buffer", () => {
		tempDir = mkdtempSync(join(tmpdir(), "incremental-"));
		const session = SessionManager.create(tempDir, tempDir);
		const file = session.getSessionFile();
		session.appendMessage(userMsg("seed"));
		const target = session.getSessionFile()!;
		const prefix = readFileSync(target);
		const emoji = "😀";
		const boundary = 1024 * 1024;
		const fill = boundary - 1 - prefix.length;
		expect(fill).toBeGreaterThan(0);
		const content = `${"x".repeat(fill)}${emoji}y`;
		session.appendMessage(userMsg(content));
		const loaded = loadEntriesFromFile(target);
		const last = loaded.at(-1);
		expect(last?.type).toBe("message");
		if (last?.type === "message") expect(last.message.content).toBe(content);
		expect(file).toBeTruthy();
	});
});
