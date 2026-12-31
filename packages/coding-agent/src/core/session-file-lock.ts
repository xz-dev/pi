// Per-file commit lock (task 3.3, D6). One writer at a time for a session file.
// The lock object lives in the account runtime directory, never in the session
// directory, and holds no session content. A second writer gets a busy error
// instead of waiting.

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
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
	private aliasLock?: SessionFileLock;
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

	/** Resolve an alias even before the target exists. A relative link starts in its physical directory. */
	static target(file: string): string {
		for (let depth = 0; depth < 40; depth++) {
			if (existsSync(file)) return realpathSync.native(file);
			if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return file;
			const link = readlinkSync(file);
			const target = isAbsolute(link) ? link : `${dirname(file)}${sep}${link}`;
			// Resolve directory symlinks before interpreting `..`, never against the spelling of the alias.
			file = join(realpathSync.native(dirname(target)), basename(target));
		}
		throw new Error(`Too many session file links: ${file}`);
	}

	private static slot(sessionFile: string): string {
		const locks = loadBinding();
		const file = SessionFileLock.target(sessionFile);
		const identity = locks.fileIdentity(dirname(file));
		const name = commitLock(String(identity.dev), String(identity.ino), basename(file));
		return join(SessionFileLock.runtimeDir(), "files", name);
	}

	/** Lock the commit slot for a session file. Throws SessionFileBusyError when held. */
	static acquire(sessionFile: string): SessionFileLock {
		const lock = SessionFileLock.take(join(SessionFileLock.slot(sessionFile), "commit.lock"), sessionFile);
		try {
			// Keep the path lock across replacement. Only hard links need an additional shared slot.
			const file = statSync(sessionFile, { bigint: true, throwIfNoEntry: false });
			if (file && file.nlink > 1n) {
				const key = commitLock("inode", String(file.dev), String(file.ino));
				lock.aliasLock = SessionFileLock.take(
					join(SessionFileLock.runtimeDir(), "files", key, "commit.lock"),
					sessionFile,
				);
			}
			return lock;
		} catch (error) {
			lock.release();
			throw error;
		}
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
		this.aliasLock?.release();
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
		return SessionFileLock.take(join(SessionFileLock.slot(sessionFile), "live", `${bindingId}.lock`), sessionFile);
	}

	private static take(lockFile: string, sessionFile: string): SessionFileLock {
		mkdirSync(dirname(lockFile), { recursive: true });
		const result = loadBinding().tryLock(lockFile);
		if (result.busy || !result.handle) throw new SessionFileBusyError(sessionFile);
		return new SessionFileLock(result.handle);
	}
}
