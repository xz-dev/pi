// Vitest starts coding-agent tests only after this host's session-lock addon exists.
// The addon is not committed; build.mjs is the only producer, for tests and for release.

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function setup(): void {
	const build = join(dirname(fileURLToPath(import.meta.url)), "../native/session-lock/build.mjs");
	const result = spawnSync(process.execPath, [build], { stdio: "inherit" });
	if (result.status !== 0) {
		throw new Error(`session-lock build failed (${result.status ?? result.signal ?? "no status"})`);
	}
}
