#!/usr/bin/env bun
// Reload probe for Bun.build. Run with bun: it imports the TypeScript implementation.

import { measureReload } from "../packages/coding-agent/src/core/extensions/extension-prebundle.ts";

if (process.argv[2] === "--reload") {
	const result = await measureReload(process.argv[3]);
	process.stdout.write(`${JSON.stringify(result)}\n`);
}
