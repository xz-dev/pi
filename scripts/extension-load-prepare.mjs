#!/usr/bin/env bun
// Record an install load plan for one directory. Prints the plan as JSON.
// Usage: bun scripts/extension-load-prepare.mjs <dir> [--no-prewarm]

import { prepareInstalledExtension } from "../packages/coding-agent/src/core/extensions/extension-load-plan.ts";

const directory = process.argv[2];
if (!directory) {
	process.stderr.write("usage: bun scripts/extension-load-prepare.mjs <dir> [--no-prewarm]\n");
	process.exit(2);
}
const plan = await prepareInstalledExtension(directory, {
	prewarm: process.argv.includes("--no-prewarm") ? "skip" : undefined,
});
process.stdout.write(`${JSON.stringify(plan)}\n`);
