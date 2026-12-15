// Lock object naming for the session coordination directory (task 3.2, D6).
// Names are SHA-256 of length-prefixed fields, so the lock identity survives
// path spelling differences and never stores session content.

import { createHash } from "node:crypto";

function field(value: string | Buffer): Buffer {
	const bytes = typeof value === "string" ? Buffer.from(value) : value;
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}

function digest(domain: string, parts: Array<string | Buffer>): string {
	const hash = createHash("sha256");
	hash.update(field(domain));
	for (const part of parts) hash.update(field(part));
	return hash.digest("hex");
}

/** Short directory gate name. `dev` and `ino` identify the parent directory. */
export function directoryGate(dev: string, ino: string): string {
	return digest("dir", [dev, ino]);
}

/** Stable per-file commit lock name. `name` is the directory entry bytes. */
export function commitLock(dev: string, ino: string, name: string): string {
	return digest("file", [dev, ino, name]);
}
