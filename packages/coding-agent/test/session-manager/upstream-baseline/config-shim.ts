import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Minimal stand-in for the upstream `../config.ts` import of the vendored
 * upstream session-manager. Upstream config.ts pulls in package detection,
 * child processes and resource helpers that have no effect on session entry
 * indexing, so the baseline substitutes only the three names session-manager
 * actually imports. Tests always pass explicit directories, so these defaults
 * are never load-bearing; they exist so the module graph loads.
 */
export const APP_NAME = "pi";

function baselineAgentDir(): string {
	const dir = join(tmpdir(), "pi-upstream-baseline-agent");
	mkdirSync(dir, { recursive: true });
	return dir;
}

export function getAgentDir(): string {
	return baselineAgentDir();
}

export function getSessionsDir(): string {
	return join(baselineAgentDir(), "sessions");
}
