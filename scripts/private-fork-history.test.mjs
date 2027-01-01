// Exercise the shipped SDK, not the stock npm dependency used by extension unit tests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "../packages/coding-agent/dist/bundle/index.js";

test("two large SDK forks isolate writes without reading the saved parent again", (t) => {
	const dir = fs.mkdtempSync(join(tmpdir(), "pi-sdk-forks-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const writer = SessionManager.create(dir, dir);
	writer.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
	for (let i = 0; i < 512; i++) writer.appendCustomEntry("history", randomBytes(64 * 1024).toString("base64"));
	const file = writer.getSessionFile();
	writer.close();
	const parent = SessionManager.open(file, dir);
	const children = [];
	try {
		parent.appendMessage({ role: "user", content: "after resume", timestamp: Date.now() });
		const anchor = parent.getLeafId();
		const size = fs.statSync(file).size;
		assert.ok(size > 40 * 1024 * 1024);
		const read = fs.readSync;
		let bytes = 0;
		const spy = t.mock.method(fs, "readSync", (...args) => {
			const count = read(...args);
			bytes += count;
			return count;
		});
		syncBuiltinESMExports();
		try {
			for (const id of ["one", "two"]) {
				const child = parent.openForkSource(dir);
				children.push(child);
				child.createBranchedSession(anchor);
				child.appendMessage({ role: "user", content: id, timestamp: Date.now() });
			}
		} finally {
			spy.mock.restore();
			syncBuiltinESMExports();
		}
		assert.ok(bytes < 1024 * 1024, `fork setup reread ${bytes} bytes`);
		assert.equal(fs.statSync(file).size, size);
		assert.equal(parent.getLeafId(), anchor);
		for (const [i, child] of children.entries()) {
			const reopened = SessionManager.open(child.getSessionFile(), dir);
			try {
				assert.equal(reopened.getHeader().parentSession, file);
				assert.equal(reopened.getLeafEntry().message.content, i === 0 ? "one" : "two");
			} finally {
				reopened.close();
			}
		}
	} finally {
		for (const child of children) child.close();
		parent.close();
	}
});
