// Exercise the shipped SDK, not the stock npm dependency used by extension unit tests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { queryObjects } from "node:v8";
import { SessionManager } from "../packages/coding-agent/dist/bundle/index.js";

for (const mode of ["fresh", "resumed"]) {
	test(`two large SDK forks isolate writes without rereading a ${mode} parent`, (t) => {
		const dir = fs.mkdtempSync(join(tmpdir(), "pi-sdk-forks-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		let parent = SessionManager.create(dir, dir);
		const children = [];
		try {
			parent.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
			for (let i = 0; i < 512; i++) parent.appendCustomEntry("history", randomBytes(64 * 1024).toString("base64"));
			const file = parent.getSessionFile();
			if (mode === "resumed") {
				parent.close();
				parent = SessionManager.open(file, dir);
			}
			parent.appendCustomEntry("recent", randomBytes(1024 * 1024).toString("base64"));
			const anchor = parent.appendMessage({ role: "user", content: mode, timestamp: Date.now() });
			const size = fs.statSync(file).size;
			assert.ok(size > 40 * 1024 * 1024);
			// queryObjects runs a full GC even under the ordinary node:test runner.
			queryObjects(SessionManager, { format: "count" });
			const baseline = process.memoryUsage().heapUsed;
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
			queryObjects(SessionManager, { format: "count" });
			const retained = process.memoryUsage().heapUsed - baseline;
			assert.ok(retained < size / 2, `two live forks retained ${retained} bytes for ${size} bytes of history`);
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
}
