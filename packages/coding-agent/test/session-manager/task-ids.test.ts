// Session-wide task numbers are metadata, not a change to the dialogue or its retry boundary.
import fs, {
	appendFileSync,
	fstatSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession } from "../../src/core/sdk.ts";
import { exportSessionToJsonl } from "../../src/core/session-export.ts";
import { SessionFileBusyError, SessionFileDeletedError, SessionFileLock } from "../../src/core/session-file-lock.ts";
import { loadEntriesFromFile, SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("managed task numbers", () => {
	const managers: SessionManager[] = [];
	let dir: string;

	afterEach(() => {
		for (const manager of managers.splice(0)) manager.close();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	function open(file?: string): SessionManager {
		if (!file) dir = mkdtempSync(join(tmpdir(), "task-ids-"));
		const manager = file ? SessionManager.open(file, dir) : SessionManager.create(dir, dir);
		managers.push(manager);
		return manager;
	}

	it("shares a sequence across windows and branches and reads only the new tail", () => {
		const a = open();
		const root = a.appendMessage(userMsg("shared"));
		const file = a.getSessionFile()!;
		const b = open(file);
		const indexed = b.getConsumedBytes();
		const leaf = a.appendMessage(userMsg("A"));
		const before = statSync(file).size;
		expect(a.allocateTaskId(1)).toBe(1);
		expect(a.getBytesReadLastRefresh()).toBe(0);
		const after = statSync(file).size;
		expect(after).toBeGreaterThan(before);
		expect(b.allocateTaskId(1)).toBe(2);
		expect(b.getBytesReadLastRefresh()).toBe(after - indexed);
		expect(b.getLeafId()).toBe(root);
		b.appendMessage(userMsg("B"));
		a.branch(root);
		expect(a.allocateTaskId(2)).toBe(3);
		a.branch(leaf);
		expect(a.allocateTaskId(4)).toBe(4);
		const reopened = open(file);
		expect(reopened.getEntries()).toHaveLength(3);
		expect(reopened.getTree()[0].children).toHaveLength(2);
		expect(reopened.allocateTaskId(1)).toBe(5);
	});

	it("uses the first writer's session identity when reserving in a previously absent file", () => {
		const a = open();
		const file = a.getSessionFile()!;
		const b = open(file);
		expect(b.getSessionId()).not.toBe(a.getSessionId());
		const leaf = a.appendMessage(userMsg("first"));
		expect(b.allocateTaskId(1)).toBe(1);
		expect(b.getSessionId()).toBe(a.getSessionId());
		expect(b.getLeafId()).toBe(leaf);
		b.appendRunState("started");
		expect(open(file).hasUnfinishedWork()).toBe(true);
		expect(a.allocateTaskId(1)).toBe(2);
	});

	it.each(["reservation", "message", "custom routing"])(
		"keeps staged SDK state when joining a peer on the first %s",
		async (mode) => {
			const a = open();
			const file = a.getSessionFile()!;
			const b = open(file);
			const { session } = await createAgentSession({
				cwd: dir,
				agentDir: join(dir, "agent"),
				sessionManager: b,
				model: getModel("anthropic", "claude-sonnet-4-6"),
				thinkingLevel: "high",
			});
			try {
				if (mode === "custom routing") session.agent.sessionId = "custom";
				const state = b.appendCustomEntry("plugin", { value: 4 });
				const staged = b.getBranch();
				expect(staged.map((entry) => entry.type)).toEqual(["model_change", "thinking_level_change", "custom"]);
				const first = a.appendMessage(userMsg("A"));
				if (mode !== "message") {
					const before = open(file);
					expect(before.getLeafId()).toBe(first);
					expect(b.allocateTaskId(1)).toBe(1);
					expect(b.getBranch()).toEqual(staged);
					expect(b.getLeafId()).toBe(state);
					const after = open(file);
					expect(after.getLeafId()).toBe(first);
					expect(after.buildSessionContext().messages).toEqual(before.buildSessionContext().messages);
					expect(after.getEntry(state)).toBeUndefined();
					expect(after.allocateTaskId(1)).toBe(2);
					expect(b.allocateTaskId(1)).toBe(3);
					expect(open(file).getLeafId()).toBe(first);
				}
				const second = b.appendMessage(userMsg("B"));
				expect(session.agent.sessionId).toBe(mode === "custom routing" ? "custom" : a.getSessionId());
				b.appendRunState("started");
				const resumed = open(file);
				expect(resumed.getEntry(first)).toBeDefined();
				expect(resumed.getEntry(second)?.parentId).toBe(state);
				expect(resumed.getBranch().slice(0, -1)).toEqual(staged);
				expect(resumed.hasUnfinishedWork()).toBe(true);
			} finally {
				session.dispose();
			}
		},
	);

	it.each(["message", "retry"])("publishes only the task number before the first %s", (mode) => {
		const a = open();
		const file = a.getSessionFile()!;
		const b = open(file);
		b.appendModelChange("test", "local");
		b.appendThinkingLevelChange("high");
		const state = b.appendCustomEntry("plugin", { value: 4 });
		const staged = b.getBranch();
		expect(b.allocateTaskId(1)).toBe(1);
		const c = open(file);
		expect(c.getEntries()).toEqual([]);
		expect(c.getLeafId()).toBeNull();
		const pending = c.appendCustomEntry("other-window", {});
		expect(c.allocateTaskId(1)).toBe(2);
		const first = a.appendMessage(userMsg("A"));
		expect(b.allocateTaskId(1)).toBe(3);
		const after = open(file);
		expect(after.getEntries().map((entry) => entry.id)).toEqual([first]);
		expect(after.getLeafId()).toBe(first);
		expect(b.getBranch()).toEqual(staged);
		const second =
			mode === "message"
				? b.appendMessage(userMsg("B"))
				: b.commitContinuation({
						expectedSessionId: b.getSessionId(),
						expectedGeneration: b.getGeneration(),
						expectedLeafId: state,
						expectedEntryCount: b.getEntryCount(),
						branchFromId: state,
						messages: [userMsg("B")],
					});
		const resumed = open(file);
		expect(resumed.getBranch().map((entry) => entry.id)).toEqual([...staged.map((entry) => entry.id), second]);
		expect(resumed.getEntry(first)).toBeDefined();
		expect(resumed.getEntry(pending)).toBeUndefined();
		expect(resumed.allocateTaskId(1)).toBe(4);
		const third = c.appendMessage(userMsg("C"));
		const last = open(file);
		expect(last.getEntry(third)?.parentId).toBe(pending);
		expect(last.allocateTaskId(1)).toBe(5);
	});

	it("keeps setup private when the reserving window exits before its first message", () => {
		const a = open();
		const file = a.getSessionFile()!;
		const b = open(file);
		const state = b.appendCustomEntry("plugin", { value: 4 });
		const leaf = a.appendMessage(userMsg("only dialogue"));
		expect(b.allocateTaskId(1)).toBe(1);
		b.close();
		const resumed = open(file);
		expect(resumed.getLeafId()).toBe(leaf);
		expect(resumed.getEntry(state)).toBeUndefined();
		expect(resumed.allocateTaskId(1)).toBe(2);
	});

	it.each(["send", "retry", "rollback"])("preserves the first writer on a staged %s after reservation", (mode) => {
		const a = open();
		const file = a.getSessionFile()!;
		const b = open(file);
		const state = b.appendCustomEntry("plugin", { value: 4 });
		if (mode === "rollback") {
			b.appendRunState("started");
			expect(b.hasUnfinishedWork()).toBe(true);
		}
		const first = a.appendMessage(userMsg("A"));
		expect(b.allocateTaskId(1)).toBe(1);
		const snapshot = {
			expectedSessionId: b.getSessionId(),
			expectedGeneration: b.getGeneration(),
			expectedLeafId: state,
			expectedEntryCount: b.getEntryCount(),
			branchFromId: state,
			messages: [userMsg("B")],
		};
		if (mode === "send") {
			rmSync(file);
			expect(() => b.appendMessage(userMsg("deleted"))).toThrow(SessionFileDeletedError);
			expect(() => b.commitContinuation(snapshot)).toThrow(SessionFileDeletedError);
			expect(() => statSync(file)).toThrow();
			return;
		}
		if (mode === "rollback") {
			expect(a.allocateTaskId(1)).toBe(2);
			const before = readFileSync(file);
			const unfinished = b.hasUnfinishedWork();
			expect.soft(unfinished).toBe(true);
			expect(open(file).hasUnfinishedWork()).toBe(false);
			const writer = b.continuationFileWriter;
			b.continuationFileWriter = () => {
				throw new Error("cannot publish");
			};
			expect(() => b.commitContinuation(snapshot)).toThrow("cannot publish");
			expect(readFileSync(file)).toEqual(before);
			expect(b.getLeafId()).toBe(state);
			expect(b.getGeneration()).toBe(snapshot.expectedGeneration);
			expect(b.hasUnfinishedWork()).toBe(unfinished);
			b.continuationFileWriter = writer;
		}
		const second = b.commitContinuation(snapshot);
		const resumed = open(file);
		expect(resumed.getEntry(first)).toBeDefined();
		expect(b.getEntry(first)).toBeDefined();
		expect(resumed.getBranch().map((entry) => entry.id)).toEqual([state, second]);
		expect(resumed.hasUnfinishedWork()).toBe(mode === "rollback");
		expect(b.allocateTaskId(1)).toBe(mode === "rollback" ? 3 : 2);
		expect(resumed.allocateTaskId(1)).toBe(mode === "rollback" ? 4 : 3);
	});

	it("keeps a failed first batch private and lets the same window retry after a peer reserves", () => {
		const a = open();
		const file = a.getSessionFile()!;
		const b = open(file);
		const state = b.appendCustomEntry("plugin", { value: 4 });
		const run = b.appendRunState("started");
		const first = a.appendMessage(userMsg("A"));
		expect(b.allocateTaskId(1)).toBe(1);
		const before = readFileSync(file);
		const writer = b.continuationFileWriter;
		b.continuationFileWriter = (temporary, _destination, contents) => {
			writeFileSync(temporary, contents);
			throw new Error("cannot publish batch");
		};
		expect(() => b.appendMessage(userMsg("failed"))).toThrow("cannot publish batch");
		b.continuationFileWriter = writer;
		expect(readFileSync(file)).toEqual(before);
		expect(b.getLeafId()).toBe(state);
		expect(b.hasUnfinishedWork()).toBe(true);
		const c = open(file);
		expect(c.getLeafId()).toBe(first);
		expect(c.getEntry(state)).toBeUndefined();
		expect(c.hasUnfinishedWork()).toBe(false);
		expect(c.allocateTaskId(1)).toBe(2);
		const second = b.appendMessage(userMsg("B"));
		const resumed = open(file);
		expect(resumed.getEntries().map((entry) => entry.id)).toEqual([first, state, second]);
		expect(resumed.getEntry(second)?.parentId).toBe(state);
		expect(resumed.hasUnfinishedWork()).toBe(true);
		expect(
			loadEntriesFromFile(file).filter((entry) => entry.type === "run_state" && entry.runId === run),
		).toHaveLength(1);
		expect(resumed.allocateTaskId(1)).toBe(3);
	});

	// Windows does not open the directory for a durability flush after rename.
	it.each(process.platform === "win32" ? ["linked"] : ["directory", "linked"])(
		"keeps the committed branch after a %s descriptor close error",
		(kind) => {
			const a = open();
			const file = a.getSessionFile()!;
			const b = open(file);
			const state = b.appendCustomEntry("plugin", {});
			const first = a.appendMessage(userMsg("A"));
			b.allocateTaskId(1);
			if (kind === "linked") linkSync(file, join(dir, "alias.jsonl"));
			const target = statSync(kind === "linked" ? file : dir);
			const close = fs.closeSync;
			let fault = false;
			const spy = vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
				const stat = fstatSync(fd);
				close(fd);
				if (stat.dev === target.dev && stat.ino === target.ino && (stat.isDirectory() || stat.size > target.size)) {
					fault = true;
					throw new Error("close after commit");
				}
			});
			let second: string;
			try {
				syncBuiltinESMExports();
				second = b.appendMessage(userMsg("B"));
			} finally {
				spy.mockRestore();
				syncBuiltinESMExports();
			}
			expect(fault).toBe(true);
			expect(b.getLeafId()).toBe(second);
			const c = open(file);
			expect(c.getEntries().map((entry) => entry.id)).toEqual([first, state, second]);
			expect(c.allocateTaskId(1)).toBe(2);
			expect(b.allocateTaskId(1)).toBe(3);
		},
	);

	it("does not publish a number when the session lock is busy or move the retry boundary", () => {
		const session = open();
		const leaf = session.appendMessage(userMsg("question"));
		const file = session.getSessionFile()!;
		const generation = session.getGeneration();
		const count = session.getEntryCount();
		const before = readFileSync(file);
		const lock = SessionFileLock.acquire(file);
		try {
			expect(() => session.allocateTaskId(1)).toThrow(SessionFileBusyError);
			expect(readFileSync(file)).toEqual(before);
		} finally {
			lock.release();
		}
		expect(session.allocateTaskId(1)).toBe(1);
		expect(session.getGeneration()).toBe(generation);
		expect(session.getEntryCount()).toBe(count);
		expect(session.getLeafId()).toBe(leaf);
		const resumed = open(file);
		expect(resumed.getLeafId()).toBe(leaf);
		expect(resumed.getDefaultLeaf()).toBe(leaf);
		expect(resumed.getChildren(leaf)).toEqual([]);
		expect(resumed.hasUnfinishedWork()).toBe(false);
		expect(resumed.buildSessionContext().messages).toHaveLength(1);
	});

	it.each(["task", "message", "replacement"])(
		"keeps a retry current when a peer commits a %s before run start",
		(mode) => {
			const a = open();
			const root = a.appendMessage(userMsg("root"));
			const file = a.getSessionFile()!;
			const previous = a.appendRunState("started");
			const leaf = a.appendMessage(userMsg("A"));
			a.appendRunState("finished", previous);
			const b = open(file);
			const commit = {
				expectedSessionId: a.getSessionId(),
				expectedGeneration: a.getGeneration(),
				expectedLeafId: leaf,
				expectedEntryCount: a.getEntryCount(),
				branchFromId: root,
				messages: [userMsg("retry")],
			};
			if (mode === "task") b.allocateTaskId(1);
			else if (mode === "message") b.appendMessage(userMsg("B"));
			else
				b.commitContinuation({
					...commit,
					expectedEntryCount: b.getEntryCount(),
					expectedGeneration: b.getGeneration(),
					messages: [userMsg("B")],
				});
			a.appendRunState("started", undefined, root);
			expect(a.getLeafId()).toBe(leaf);
			const second = a.commitContinuation(commit);
			const resumed = open(file);
			expect(resumed.getEntry(second)?.parentId).toBe(root);
			expect(resumed.getEntry(leaf)).toBeDefined();
			expect(resumed.getEntryCount()).toBe(resumed.getEntries().length);
			expect(resumed.getEntryCount()).toBe(mode === "task" ? 3 : 4);
			expect(resumed.allocateTaskId(1)).toBe(mode === "task" ? 2 : 1);
		},
	);

	it("keeps sibling task numbers reserved when a notification crosses branches", () => {
		const session = open();
		const root = session.appendMessage(userMsg("root"));
		const file = session.getSessionFile()!;
		session.appendMessage(userMsg("A"));
		expect(session.allocateTaskId(1)).toBe(1);
		session.branch(root);
		session.appendMessage(userMsg("B"));
		const leaf = session.appendCustomMessageEntry("managed-tool-execution-completed", "Task 1 finished", false, {
			id: "1",
		});
		const exported = exportSessionToJsonl(session, join(dir, "copy.jsonl"));
		const fork = session.createBranchedSession(leaf)!;
		for (const copy of [exported, fork]) {
			const reopened = open(copy);
			expect(reopened.getEntries()).toHaveLength(3);
			expect(reopened.allocateTaskId(1)).toBe(2);
		}
		expect(open(file).allocateTaskId(1)).toBe(2);
	});

	it("reserves numbers after JSONL export, compaction and retry publication", () => {
		const session = open();
		const leaf = session.appendMessage(userMsg("start"));
		const commit = {
			expectedSessionId: session.getSessionId(),
			expectedGeneration: session.getGeneration(),
			expectedLeafId: leaf,
			expectedEntryCount: session.getEntryCount(),
			branchFromId: leaf,
			messages: [userMsg("retry")],
		};
		const peer = open(session.getSessionFile()!);
		peer.resetLeaf();
		expect(session.allocateTaskId(1)).toBe(1);
		session.commitContinuation(commit);
		expect(peer.allocateTaskId(1)).toBe(2);
		expect(peer.getLeafId()).toBeNull();
		session.appendCompaction("summary", leaf, 1);
		const exported = exportSessionToJsonl(session, join(dir, "branch.jsonl"));
		const imported = open(exported);
		expect(imported.getLeafId()).toBe(session.getLeafId());
		expect(imported.allocateTaskId(1)).toBe(3);
		expect(open(session.getSessionFile()!).allocateTaskId(1)).toBe(3);
	});

	it("continues independently from the last shared number when retry splits a hard link", () => {
		const a = open();
		const leaf = a.appendMessage(userMsg("original"));
		const file = a.getSessionFile()!;
		const alias = join(dir, "alias.jsonl");
		linkSync(file, alias);
		const b = open(alias);
		expect(a.allocateTaskId(1)).toBe(1);
		expect(b.allocateTaskId(1)).toBe(2);
		a.commitContinuation({
			expectedSessionId: a.getSessionId(),
			expectedGeneration: a.getGeneration(),
			expectedLeafId: leaf,
			expectedEntryCount: a.getEntryCount(),
			branchFromId: leaf,
			messages: [userMsg("retry")],
		});
		expect(a.allocateTaskId(1)).toBe(3);
		expect(a.allocateTaskId(1)).toBe(4);
		expect(b.allocateTaskId(1)).toBe(3);
		expect(open(file).allocateTaskId(1)).toBe(5);
		expect(open(alias).allocateTaskId(1)).toBe(4);
	});

	function legacyFile(version: number): string {
		const seed = open();
		const file = seed.getSessionFile()!;
		seed.close();
		writeFileSync(
			file,
			`${JSON.stringify({ ...seed.getHeader(), version })}\n${JSON.stringify({
				type: "message",
				id: "first",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: userMsg("root"),
			})}\n`,
		);
		return file;
	}

	it("retains a v1 reservation even if a reader assigned its row ID to a message", () => {
		const file = legacyFile(1);
		const a = open(file);
		const b = open(file);
		const leaf = b.getLeafId()!;
		a.idAllocator = () => leaf;
		expect(a.allocateTaskId(1)).toBe(1);
		expect(loadEntriesFromFile(file).at(-1)?.id).not.toBe(leaf);
		const marker = { ...a.getTaskIdCheckpoint(null), id: leaf, data: 2 };
		appendFileSync(file, `${JSON.stringify(marker)}\n`);
		b.appendMessage(userMsg("migrate"));
		const resumed = open(file);
		expect(resumed.buildSessionContext().messages).toHaveLength(2);
		expect(resumed.allocateTaskId(1)).toBe(3);
	});

	it("sees numbers moved before the old offset when a linked v1 migration precedes retry", () => {
		const file = legacyFile(1);
		writeFileSync(file, " ".repeat(2048) + readFileSync(file, "utf8"));
		const alias = join(dir, "linked.jsonl");
		linkSync(file, alias);
		const a = open(file);
		const b = open(alias);
		expect(a.allocateTaskId(1)).toBe(1);
		const leaf = a.appendMessage(userMsg("x".repeat(8192)));
		a.commitContinuation({
			expectedSessionId: a.getSessionId(),
			expectedGeneration: a.getGeneration(),
			expectedLeafId: leaf,
			expectedEntryCount: a.getEntryCount(),
			branchFromId: leaf,
			messages: [userMsg("retry")],
		});
		expect(statSync(alias).nlink).toBe(1);
		expect(b.allocateTaskId(1)).toBe(2);
		expect(a.allocateTaskId(1)).toBe(2);
	});

	it.each([1, 2])("keeps the v%i file shared across hard links when reserving a number", (version) => {
		const file = legacyFile(version);
		const alias = join(dir, "alias.jsonl");
		linkSync(file, alias);
		const a = open(file);
		const b = open(alias);
		const original = readFileSync(file);
		const root = b.getLeafId()!;
		expect(a.allocateTaskId(1)).toBe(1);
		const appended = statSync(file).size - original.length;
		expect(b.allocateTaskId(1)).toBe(2);
		expect(b.getBytesReadLastRefresh()).toBe(appended);
		expect(readFileSync(alias).subarray(0, original.length)).toEqual(original);
		b.appendLabelChange(root, "shared");
		expect(a.allocateTaskId(1)).toBe(3);
		expect(b.allocateTaskId(1)).toBe(4);
		expect(statSync(file).ino).toBe(statSync(alias).ino);
		const resumed = open(file);
		expect(resumed.getLabel(resumed.getBranch()[0]!.id)).toBe("shared");
		expect(resumed.allocateTaskId(1)).toBe(5);
		expect(open(alias).allocateTaskId(1)).toBe(6);
	});

	it.each(["label", "context"])("keeps v1 %s targets when a peer reserves a number", (kind) => {
		const file = legacyFile(1);
		const a = open(file);
		const b = open(file);
		const id = b.getLeafId()!;
		a.allocateTaskId(1);
		a.appendMessage(userMsg("peer"));
		if (kind === "label") b.appendLabelChange(id, "bookmark");
		else b.appendContextEdit(id, { content: "edited" });
		const resumed = open(file);
		if (kind === "label") expect(resumed.getLabel(resumed.getBranch()[0]!.id)).toBe("bookmark");
		else expect(resumed.buildSessionContext().messages[0]).toMatchObject({ content: "edited" });
		expect(resumed.allocateTaskId(1)).toBe(2);
	});

	it("keeps the highest number when forking before the first message", () => {
		const session = open();
		session.appendMessage(userMsg("root"));
		session.allocateTaskId(1);
		const fork = session.createBranchedSession(null)!;
		expect(session.getEntries()).toEqual([]);
		session.appendMessage(userMsg("fork"));
		expect(open(fork).allocateTaskId(1)).toBe(2);
	});

	it.each([1, 2])("keeps a reservation when a second writer migrates v%i", (version) => {
		const file = legacyFile(version);
		const a = open(file);
		const b = open(file);
		expect(a.allocateTaskId(1)).toBe(1);
		b.appendMessage(userMsg("second"));
		const resumed = open(file);
		expect(resumed.allocateTaskId(1)).toBe(2);
		expect(resumed.buildSessionContext().messages).toHaveLength(2);
		expect(a.allocateTaskId(1)).toBe(3);
	});

	it("separates a torn tail and preserves a complete reservation missing its newline", () => {
		const a = open();
		a.appendMessage(userMsg("root"));
		const file = a.getSessionFile()!;
		const b = open(file);
		expect(a.allocateTaskId(1)).toBe(1);
		appendFileSync(file, '{"type":"custom",');
		expect(b.allocateTaskId(1)).toBe(2);
		const resumed = open(file);
		expect(resumed.allocateTaskId(1)).toBe(3);
		appendFileSync(file, JSON.stringify({ ...resumed.getTaskIdCheckpoint(resumed.getLeafId()), data: 4 }));
		expect(a.allocateTaskId(1)).toBe(5);
		expect(open(file).allocateTaskId(1)).toBe(6);
	});

	// Creating file symlinks needs extra privileges on Windows. Hard links work without them.
	it.each(process.platform === "win32" ? ["hard"] : ["hard", "symbolic"])(
		"shares the lock across a %s link",
		(kind) => {
			const a = open();
			const file = a.getSessionFile()!;
			const alias = join(dir, "alias.jsonl");
			if (kind === "hard") {
				a.appendMessage(userMsg("root"));
				linkSync(file, alias);
			} else symlinkSync(file, alias);
			const b = open(alias);
			if (kind === "symbolic") a.appendMessage(userMsg("root"));
			const lock = SessionFileLock.acquire(file);
			try {
				expect(() => b.allocateTaskId(1)).toThrow(SessionFileBusyError);
			} finally {
				lock.release();
			}
			expect(a.allocateTaskId(1)).toBe(1);
			expect(b.allocateTaskId(1)).toBe(2);
		},
	);

	it("keeps a large legacy header writable through linked paths", () => {
		const file = legacyFile(1);
		writeFileSync(file, " ".repeat(1024 * 1024 + 1) + readFileSync(file, "utf8"));
		const link = join(dir, "linked.jsonl");
		linkSync(file, link);
		const a = open(file);
		const b = open(link);
		expect(a.allocateTaskId(1)).toBe(1);
		expect(b.allocateTaskId(1)).toBe(2);
		b.appendMessage(userMsg("peer"));
		expect(a.allocateTaskId(1)).toBe(3);
	});

	// The symlink fixture needs POSIX link semantics and no privilege prompt.
	it.runIf(process.platform !== "win32")(
		"uses the physical parent for a dangling link and protects the active alias",
		() => {
			const unrelated = open();
			unrelated.appendMessage(userMsg("not the target"));
			const path = unrelated.getSessionFile()!;
			const original = readFileSync(path);
			mkdirSync(join(dir, "real", "child"), { recursive: true });
			symlinkSync("real/child", join(dir, "view"));
			const alias = join(dir, "view", "linked.jsonl");
			symlinkSync(`../${basename(path)}`, alias);
			const b = open(alias);
			expect(b.getEntries()).toEqual([]);
			expect(b.allocateTaskId(1)).toBe(1);
			expect(SessionFileLock.occupied(alias)).toBe(true);
			expect(open(join(dir, "real", basename(path))).allocateTaskId(1)).toBe(2);
			expect(readFileSync(path)).toEqual(original);
		},
	);

	it("keeps the visible tree connected when another Pi appends below a reservation", () => {
		const a = open();
		const root = a.appendMessage(userMsg("root"));
		const file = a.getSessionFile()!;
		a.allocateTaskId(1);
		const marker = loadEntriesFromFile(file).at(-1)!;
		const child = { type: "message", id: "reply", parentId: marker.id, message: userMsg("child") };
		appendFileSync(file, `${JSON.stringify(child)}\n`);
		const resumed = open(file);
		expect(resumed.getTree()).toHaveLength(1);
		expect(resumed.getChildren(root).map((entry) => entry.id)).toEqual(["reply"]);
		expect(resumed.buildContextEntries().map((entry) => entry.id)).toEqual([root, "reply"]);
	});

	it("numbers an ephemeral tree without evaluating tools or adding any dialogue", () => {
		const session = SessionManager.inMemory();
		expect(session.allocateTaskId(1)).toBe(1);
		expect(session.allocateTaskId(1)).toBe(2);
		expect(session.getEntries()).toEqual([]);
		expect(session.getSessionFile()).toBeUndefined();
		session.newSession();
		expect(session.allocateTaskId(1)).toBe(1);
	});
});
