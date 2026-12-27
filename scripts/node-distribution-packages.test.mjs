import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertDistributionResolution, packWindowsApp, writeNodeDistributionPackages } from "./lib/node-distribution-packages.mjs";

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

test("Windows app archive puts all directories before files without changing the SDK", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-app-archive-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "app");
	const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
	const archive = join(root, "app.tar.gz");
	const names = ["-dash", ".pi/file with spaces", "node_modules/pkg/bin/tool.exe", "node_modules/pkg/index.d.mts"];
	for (const name of names) {
		mkdirSync(join(app, name, ".."), { recursive: true });
		writeFileSync(join(app, name), name);
	}
	mkdirSync(join(app, "empty"));
	packWindowsApp(app, archive, tar);
	const entries = execFileSync(tar, ["-tzf", archive], { encoding: "utf8" }).trim().split(/\r?\n/);
	assert.deepEqual(entries.slice(0, 5).sort(), [".pi/", "empty/", "node_modules/", "node_modules/pkg/", "node_modules/pkg/bin/"]);
	assert.deepEqual(entries.slice(5).sort(), names);
	const unpacked = join(root, "unpacked");
	mkdirSync(unpacked);
	execFileSync(tar, ["-xzf", archive, "-C", unpacked]);
	for (const name of names) assert.equal(readFileSync(join(unpacked, name), "utf8"), name);
});

test("packaged host SDK modules support ESM named imports and CommonJS require", () => {
	const { root, appDir } = stageApp();
	try {
		assert.equal(existsSync(join(appDir, "node_modules/@earendil-works/pi-tui/index.cjs")), false);
		assert.equal(existsSync(join(appDir, "node_modules/@earendil-works/pi-tui/dist/index.js")), true);
		assert.equal(existsSync(join(appDir, "node_modules/typebox/build/index.mjs")), true);
		for (const file of ["typebox/build/index.d.mts", "marked/lib/marked.esm.js.map", "esbuild/LICENSE.md", "tslib/LICENSE.txt"]) {
			assert.deepEqual(readFileSync(join(appDir, "node_modules", file)), readFileSync(join(repoRoot, "node_modules", file)), file);
		}
		writeFileSync(
			join(appDir, "named.mjs"),
			`import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { Agent } from "@earendil-works/pi-agent-core";
import { StringEnum, Type as AiType } from "@earendil-works/pi-ai";
import { StringEnum as CompatStringEnum } from "@earendil-works/pi-ai/compat";
import "@earendil-works/pi-ai/api/openai-responses-websocket";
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

test("each importer resolves its installed version, including nested and hoisted dependencies", () => {
	const { root, appDir } = stageApp();
	try {
		for (const [source, staged] of [
			["packages/ai", "node_modules/@earendil-works/pi-ai"],
			["node_modules/proxy-agent", "node_modules/proxy-agent"],
			["node_modules/proxy-agent/node_modules/https-proxy-agent", "node_modules/proxy-agent/node_modules/https-proxy-agent"],
		]) {
			const from = join(repoRoot, source, "package.json");
			const to = join(appDir, staged, "package.json");
			for (const name of Object.keys(JSON.parse(readFileSync(from, "utf8")).dependencies)) {
				const version = (file) => {
					const dir = createRequire(file).resolve.paths(name).find((path) => existsSync(join(path, name, "package.json")));
					if (file === to) assert.ok(dir.startsWith(appDir), name);
					return JSON.parse(readFileSync(join(dir, name, "package.json"), "utf8")).version;
				};
				assert.equal(version(to), version(from), `${source} -> ${name}`);
			}
		}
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

test("packaged host manifests keep declared runtime dependencies", () => {
	const { root, appDir } = stageApp();
	try {
		const sourceAi = JSON.parse(readFileSync(join(repoRoot, "packages/ai/package.json"), "utf8"));
		const piAi = JSON.parse(readFileSync(join(appDir, "node_modules/@earendil-works/pi-ai/package.json"), "utf8"));
		assert.equal(piAi.dependencies?.["@earendil-works/pi-schema"], sourceAi.dependencies["@earendil-works/pi-schema"]);
		assert.equal(existsSync(join(appDir, "node_modules/@earendil-works/pi-schema/package.json")), true);
		const sourceTui = JSON.parse(readFileSync(join(repoRoot, "packages/tui/package.json"), "utf8"));
		const tui = JSON.parse(readFileSync(join(appDir, "node_modules/@earendil-works/pi-tui/package.json"), "utf8"));
		assert.equal(tui.dependencies?.marked, sourceTui.dependencies.marked);
		assert.equal(existsSync(join(appDir, "node_modules/marked/package.json")), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a runner file outside the distribution loads host packages from the package root", () => {
	const { root, appDir } = stageApp();
	try {
		const runnerDir = join(root, "home", ".pi", "agent", "git", "pi-subagents");
		mkdirSync(join(runnerDir, "node_modules/@earendil-works/pi-tui"), { recursive: true });
		writeFileSync(
			join(runnerDir, "node_modules/@earendil-works/pi-tui/package.json"),
			`${JSON.stringify({ name: "@earendil-works/pi-tui", type: "module", exports: "./index.js" })}\n`,
		);
		writeFileSync(join(runnerDir, "node_modules/@earendil-works/pi-tui/index.js"), 'export const Key = "decoy";\n');
		const aliases = {
			"@earendil-works/pi-tui": join(appDir, "node_modules/@earendil-works/pi-tui/dist/index.js"),
			"@earendil-works/pi-coding-agent": join(appDir, "dist/bundle/index.js"),
			"@earendil-works/pi-ai": join(appDir, "node_modules/@earendil-works/pi-ai/dist/extension-view.js"),
			"@earendil-works/pi-ai/compat": join(appDir, "node_modules/@earendil-works/pi-ai/dist/extension-view.js"),
			"@earendil-works/pi-agent-core": join(appDir, "node_modules/@earendil-works/pi-agent-core/dist/index.js"),
			typebox: join(appDir, "node_modules/typebox/build/index.mjs"),
		};
		writeFileSync(
			join(runnerDir, "runner.mjs"),
			`import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
const aliases = ${JSON.stringify(aliases)};
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (aliases[specifier]) return { url: pathToFileURL(aliases[specifier]).href, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});
const { Key } = await import("@earendil-works/pi-tui");
const { createAgentSession } = await import("@earendil-works/pi-coding-agent");
const { StringEnum } = await import("@earendil-works/pi-ai");
const { Agent } = await import("@earendil-works/pi-agent-core");
const { Type } = await import("typebox");
if (Key === "decoy") throw new Error("resolved the runner's official decoy package");
if (!Key) throw new Error("missing packaged Key");
if (typeof createAgentSession !== "function") throw new Error("missing createAgentSession");
if (typeof StringEnum !== "function") throw new Error("missing StringEnum");
if (typeof Agent !== "function") throw new Error("missing Agent");
if (!Type) throw new Error("missing Type");
console.log("ok");
`,
		);
		const output = execFileSync(process.execPath, ["runner.mjs"], {
			cwd: runnerDir,
			encoding: "utf8",
			env: { ...process.env, NODE_OPTIONS: "--no-global-search-paths", NODE_PATH: "" },
		});
		assert.equal(output.trim(), "ok");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
