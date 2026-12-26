import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertDistributionResolution, writeNodeDistributionPackages } from "./lib/node-distribution-packages.mjs";

const repoRoot = join(import.meta.dirname, "..");

function stageApp() {
	const root = mkdtempSync(join(tmpdir(), "pi-node-dist-packages-"));
	const appDir = join(root, "app");
	mkdirSync(appDir, { recursive: true });
	writeFileSync(
		join(appDir, "package.json"),
		`${JSON.stringify(
			{
				name: "@earendil-works/pi-coding-agent",
				type: "module",
				exports: { ".": { import: "./dist/bundle/index.js", default: "./dist/bundle/index.js" } },
			},
			null,
			2,
		)}\n`,
	);
	cpSync(join(repoRoot, "packages/coding-agent/dist/bundle"), join(appDir, "dist/bundle"), { recursive: true });
	writeNodeDistributionPackages(repoRoot, appDir);
	return { root, appDir };
}

test("packaged host SDK modules support ESM named imports and CommonJS require", () => {
	const { root, appDir } = stageApp();
	try {
		assert.equal(existsSync(join(appDir, "node_modules/@earendil-works/pi-tui/index.cjs")), false);
		assert.equal(existsSync(join(appDir, "node_modules/@earendil-works/pi-tui/dist/index.js")), true);
		writeFileSync(
			join(appDir, "named.mjs"),
			`import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { Agent } from "@earendil-works/pi-agent-core";
import { StringEnum, Type as AiType } from "@earendil-works/pi-ai";
import { StringEnum as CompatStringEnum } from "@earendil-works/pi-ai/compat";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
if (!Key) throw new Error("missing Key");
if (!Type) throw new Error("missing Type");
if (typeof createAgentSession !== "function") throw new Error("missing createAgentSession");
if (typeof Agent !== "function") throw new Error("missing Agent");
if (typeof StringEnum !== "function" || typeof CompatStringEnum !== "function") throw new Error("pi-ai extension view missing");
if (AiType !== Type) throw new Error("pi-ai extension view Type is not the packaged typebox");
if (!require("@earendil-works/pi-tui").Key) throw new Error("require pi-tui lost Key");
if (!require("typebox").Type) throw new Error("require typebox lost Type");
if (typeof require("@earendil-works/pi-coding-agent").createAgentSession !== "function") throw new Error("require coding-agent failed");
if (typeof require("@earendil-works/pi-ai").StringEnum !== "function") throw new Error("require pi-ai extension view failed");
if (typeof require("@earendil-works/pi-agent-core/node").Agent !== "function") throw new Error("require pi-agent-core/node failed");
console.log("ok");
`,
		);
		const output = execFileSync(process.execPath, ["named.mjs"], { cwd: appDir, encoding: "utf8" });
		assert.equal(output.trim(), "ok");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a same-named package outside the distribution does not replace the packaged copy", () => {
	const { root, appDir } = stageApp();
	try {
		const decoy = join(root, "node_modules/@earendil-works/pi-tui");
		mkdirSync(decoy, { recursive: true });
		writeFileSync(
			join(decoy, "package.json"),
			`${JSON.stringify({ name: "@earendil-works/pi-tui", type: "module", exports: "./index.js" })}\n`,
		);
		writeFileSync(join(decoy, "index.js"), 'export const Key = "decoy";\n');
		writeFileSync(
			join(appDir, "resolve.mjs"),
			`import { Key } from "@earendil-works/pi-tui";
if (Key === "decoy") throw new Error("resolved the outside package");
if (!Key) throw new Error("missing packaged Key");
console.log("ok");
`,
		);
		const output = execFileSync(process.execPath, ["resolve.mjs"], { cwd: appDir, encoding: "utf8" });
		assert.equal(output.trim(), "ok");
		assertDistributionResolution(appDir);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("packaging fails when a required host package cannot be resolved inside the distribution", () => {
	const { root, appDir } = stageApp();
	try {
		rmSync(join(appDir, "node_modules/@earendil-works/pi-tui"), { recursive: true, force: true });
		assert.throws(() => assertDistributionResolution(appDir), /pi-tui/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
