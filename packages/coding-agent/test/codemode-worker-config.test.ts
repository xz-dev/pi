import { describe, expect, test } from "vitest";
import { resolveCodemodeWorkerSpecifier } from "../src/config.ts";

describe("resolveCodemodeWorkerSpecifier", () => {
	// The compiled executable embeds the worker. A cwd-relative string looks for
	// ./src/extensions/codemode/worker.ts on disk (#10204, standalone binaries).
	test.each(["file:///B:/~BUN/root/pi", "file:///$bunfs/root/pi"])(
		"resolves the embedded worker from the Bun module URL (%s)",
		(moduleUrl) => {
			expect(resolveCodemodeWorkerSpecifier("bun-binary", moduleUrl)).toEqual(
				new URL("./src/extensions/codemode/worker.ts", moduleUrl),
			);
		},
	);

	test("uses the emitted worker beside the bundled Node module", () => {
		expect(resolveCodemodeWorkerSpecifier("bundled-node", "file:///app/chunks/config.js")).toEqual(
			new URL("file:///app/chunks/codemode-worker.js"),
		);
	});

	test("uses the pi-codemode worker when unbundled", () => {
		expect(resolveCodemodeWorkerSpecifier("unbundled", import.meta.url)).toBeUndefined();
	});
});
