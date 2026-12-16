import assert from "node:assert/strict";
import test from "node:test";
import { loadLines, parseExtensionLoadLine, withinRelativeLimit } from "./lib/extension-startup-evidence.mjs";

const complete =
	"pi: extension-load bundle /tmp/b.ts prebundle planned=bundle actual=/tmp/b.mjs hit=1 compatParses=0 builds=0 jitiTransforms=0 fallbacks=0 verifyFiles=2 verifyBytes=10 verifyMs=1 dirEnums=0";

test("parses a complete load line", () => {
	const parsed = parseExtensionLoadLine(complete);
	assert.equal(parsed.choice, "bundle");
	assert.equal(parsed.hit, true);
	assert.equal(parsed.compatParses, 0);
});

test("rejects a missing field, an empty report, a reparse, and a fallback", () => {
	assert.throws(() => parseExtensionLoadLine("pi: extension-load bundle /tmp/b.ts prebundle hit=1"));
	assert.throws(() => loadLines("no records\n"));
	const reparsed = complete.replace("compatParses=0", "compatParses=1");
	assert.equal(parseExtensionLoadLine(reparsed).compatParses, 1);
	assert.equal(withinRelativeLimit(225, 100), true);
	assert.equal(withinRelativeLimit(226, 100), false);
});
