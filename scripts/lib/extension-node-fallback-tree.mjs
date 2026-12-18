import assert from "node:assert/strict";
import { sep } from "node:path";

// treeDigests strips the plugin root but keeps the leading native separator.
export function assertPluginTreeUnchanged(before, after, separator = sep) {
	for (const [relative, digest] of Object.entries(before)) {
		assert.equal(after[relative], digest, `fallback rewrote ${relative}`);
	}
	for (const relative of Object.keys(after)) {
		if (relative in before) continue;
		if (relative === `${separator}.pi-extension-load.json` || relative.startsWith(`${separator}.pi-bundles${separator}`)) continue;
		assert.fail(`fallback added ${relative}`);
	}
}
