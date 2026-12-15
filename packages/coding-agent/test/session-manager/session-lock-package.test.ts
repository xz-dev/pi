// Task 6.1 (openspec/changes/support-concurrent-session-branches, C2a/C6d):
// the addon comes from the package tree for this arch, never from cwd or PATH.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getSessionLockPath } from "../../src/config.ts";
import { SessionFileLock, SessionLockUnavailableError } from "../../src/core/session-file-lock.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

describe("session lock package path", () => {
	const previous = process.env.PI_PACKAGE_DIR;
	let dir: string | undefined;

	afterEach(() => {
		if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = previous;
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	it("loads this architecture from the package and ignores a cwd decoy", () => {
		const path = getSessionLockPath();
		expect(path).toContain(`${process.platform}-${process.arch}`);
		expect(
			path?.endsWith(
				`${join("native", "session-lock", "prebuilds", `${process.platform}-${process.arch}`, "session-lock.node")}`,
			),
		).toBe(true);
		expect(path).not.toBe(join(process.cwd(), "session-lock.node"));
		expect(SessionFileLock.runtimeDir()).toContain(".pi-session-runtime");
	});

	it("fails writes when the package has no addon and still allows an in-memory session", () => {
		dir = mkdtempSync(join(tmpdir(), "session-lock-missing-"));
		mkdirSync(join(dir, "native"), { recursive: true });
		writeFileSync(join(dir, "session-lock.node"), "decoy");
		process.env.PI_PACKAGE_DIR = dir;
		expect(getSessionLockPath()).toBeUndefined();
		expect(() => SessionFileLock.acquire(join(dir, "session.jsonl"))).toThrow(SessionLockUnavailableError);
		const memory = SessionManager.inMemory(dir);
		expect(memory.appendMessage(userMsg("kept"))).toBeTruthy();
		memory.close();
	});
});
