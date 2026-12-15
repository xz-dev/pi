// Per-file commit lock (task 3.3, D6). One writer at a time for a session file.
// The lock object lives in the account runtime directory, never in the session
// directory, and holds no session content. A second writer gets a busy error
// instead of waiting.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSessionLockPath, isBunBinary } from "../config.ts";
import { commitLock } from "./session-lock-names.ts";

const require = createRequire(import.meta.url);

interface LockBinding {
	accountHome(): string;
	fileIdentity(path: string): { dev: number; ino: number };
	tryLock(path: string): { busy: boolean; handle?: unknown };
	unlock(handle: unknown): void;
}

let binding: LockBinding | undefined;

export class SessionLockUnavailableError extends Error {
	constructor(platform: string, arch: string) {
		super(`session lock addon is not available for ${platform}-${arch}`);
		this.name = "SessionLockUnavailableError";
	}
}

function bundledLockPath(): string | undefined {
	if (!isBunBinary) return undefined;
	// copyFileSync cannot read /$bunfs. Write the bytes out, then require that path.
	const embedded = `${process.platform === "win32" ? "B:/~BUN/root" : "/$bunfs/root"}/native/session-lock/prebuilds/${process.platform}-${process.arch}/session-lock.node`;
	try {
		const bytes = readFileSync(embedded);
		const dest = join(tmpdir(), "pi-session-lock", `${process.platform}-${process.arch}`, "session-lock.node");
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, bytes);
		return dest;
	} catch {
		return undefined;
	}
}

function loadBinding(): LockBinding {
	const path = bundledLockPath() ?? getSessionLockPath();
	if (!path) throw new SessionLockUnavailableError(process.platform, process.arch);
	if (binding) return binding;
	binding = require(path) as LockBinding;
	return binding;
}

export class SessionFileBusyError extends Error {
	constructor(path: string) {
		super(`session file is busy: ${path}`);
		this.name = "SessionFileBusyError";
	}
}

export class SessionFileDeletedError extends Error {
	constructor(path: string) {
		super(`session file was deleted: ${path}`);
		this.name = "SessionFileDeletedError";
	}
}

export class SessionFileLock {
	private handle: unknown;
	private constructor(handle: unknown) {
		this.handle = handle;
	}

	/** Runtime directory under the account home, independent of HOME and cwd. */
	static runtimeDir(): string {
		const home = loadBinding().accountHome();
		const dir = join(home, ".pi-session-runtime");
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	private static slot(sessionFile: string): string {
		const locks = loadBinding();
		const parent = join(sessionFile, "..");
		const identity = locks.fileIdentity(parent);
		const name = commitLock(String(identity.dev), String(identity.ino), sessionFile.split("/").at(-1) ?? "");
		return join(SessionFileLock.runtimeDir(), "files", name);
	}

	/** Lock the commit slot for a session file. Throws SessionFileBusyError when held. */
	static acquire(sessionFile: string): SessionFileLock {
		const locks = loadBinding();
		const lockFile = join(SessionFileLock.slot(sessionFile), "commit.lock");
		mkdirSync(join(lockFile, ".."), { recursive: true });
		const result = locks.tryLock(lockFile);
		if (result.busy || !result.handle) throw new SessionFileBusyError(sessionFile);
		return new SessionFileLock(result.handle);
	}

	/**
	 * One path per explicit session id in a directory. The first caller publishes
	 * `created`; later callers reuse it. Holds no session content.
	 */
	static reserve(scopeDir: string, id: string, created: string): string {
		const name = commitLock("session-id", scopeDir, id);
		const file = join(SessionFileLock.runtimeDir(), "ids", name);
		mkdirSync(join(file, ".."), { recursive: true });
		const lock = SessionFileLock.acquire(file);
		try {
			if (existsSync(file)) {
				const reserved = readFileSync(file, "utf8").trim();
				if (reserved) return reserved;
			}
			writeFileSync(file, created);
			return created;
		} finally {
			lock.release();
		}
	}

	release(): void {
		if (!this.handle) return;
		loadBinding().unlock(this.handle);
		this.handle = undefined;
	}

	/**
	 * Long-lived occupancy lock (D6 L). Independent of the commit lock, so two
	 * windows can each hold one while commits stay serialized on the commit lock.
	 */
	/** How many live occupancy locks exist for this path. Null when the directory cannot be read. */
	static liveCount(sessionFile: string): number | null {
		try {
			const liveDir = join(SessionFileLock.slot(sessionFile), "live");
			if (!existsSync(liveDir)) return 0;
			return readdirSync(liveDir).length;
		} catch {
			return null;
		}
	}

	/** True when a commit lock or a live occupancy lock is held for this path. */
	static occupied(sessionFile: string): boolean {
		try {
			SessionFileLock.acquire(sessionFile).release();
		} catch (error) {
			if (error instanceof SessionFileBusyError) return true;
			throw error;
		}
		const liveDir = join(SessionFileLock.slot(sessionFile), "live");
		if (!existsSync(liveDir)) return false;
		const locks = loadBinding();
		for (const name of readdirSync(liveDir)) {
			const result = locks.tryLock(join(liveDir, name));
			if (result.busy) return true;
			if (result.handle) locks.unlock(result.handle);
		}
		return false;
	}

	/** One recovery right per session path. The first caller wins; others get undefined. */
	static tryTakeover(sessionFile: string): SessionFileLock | undefined {
		try {
			return SessionFileLock.acquireLive(sessionFile, "takeover");
		} catch (error) {
			if (error instanceof SessionFileBusyError) return undefined;
			throw error;
		}
	}

	static acquireLive(sessionFile: string, bindingId: string): SessionFileLock {
		const locks = loadBinding();
		const lockFile = join(SessionFileLock.slot(sessionFile), "live", `${bindingId}.lock`);
		mkdirSync(join(lockFile, ".."), { recursive: true });
		const result = locks.tryLock(lockFile);
		if (result.busy || !result.handle) throw new SessionFileBusyError(sessionFile);
		return new SessionFileLock(result.handle);
	}
}
