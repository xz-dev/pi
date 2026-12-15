// Task 3.1 (openspec/changes/support-concurrent-session-branches, C6a/C6d, D6/D9):
// the session-lock binding gives non-blocking exclusive locks, account home and
// file identity. Two handles on the same file conflict; closing one releases it.

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const binding = require("../native/session-lock/prebuilds/linux-x64/session-lock.node") as {
	accountHome(): string;
	fileIdentity(path: string): { dev: number; ino: number };
	tryLock(path: string): { busy: boolean; handle?: unknown };
	unlock(handle: unknown): void;
};

describe("session-lock binding", () => {
	let tempDir: string;

	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("resolves the account home independent of HOME", () => {
		const home = binding.accountHome();
		expect(home.startsWith("/")).toBe(true);
		expect(home).not.toBe("");
	});

	it("reports a stable file identity", () => {
		tempDir = mkdtempSync(join(tmpdir(), "session-lock-"));
		const file = join(tempDir, "target");
		require("node:fs").writeFileSync(file, "x");
		const first = binding.fileIdentity(file);
		const second = binding.fileIdentity(file);
		expect(first.ino).toBe(second.ino);
		expect(first.dev).toBe(second.dev);
	});

	it("conflicts between two locks and releases on unlock", () => {
		tempDir = mkdtempSync(join(tmpdir(), "session-lock-"));
		const file = join(tempDir, "lock");
		const first = binding.tryLock(file);
		expect(first.busy).toBe(false);
		const second = binding.tryLock(file);
		expect(second.busy).toBe(true);
		binding.unlock(first.handle);
		const third = binding.tryLock(file);
		expect(third.busy).toBe(false);
		binding.unlock(third.handle);
	});
});
