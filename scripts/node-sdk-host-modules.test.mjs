import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	hostModuleExportNames,
	NODE_SDK_HOST_PACKAGES,
	renderNodeSdkHostModule,
	writeNodeSdkHostPackages,
} from "./lib/node-sdk-host-modules.mjs";

const BUNDLE = join(import.meta.dirname, "../packages/coding-agent/dist/bundle/virtual-modules.js");

function writeTempApp() {
	const root = mkdtempSync(join(tmpdir(), "pi-node-sdk-host-"));
	mkdirSync(join(root, "dist/bundle"), { recursive: true });
	mkdirSync(join(root, "child"), { recursive: true });
	writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "pi-sdk-host-fixture", type: "module" })}\n`);
	return root;
}

test("renderNodeSdkHostModule lists each export so Node can detect ESM named imports", () => {
	const source = renderNodeSdkHostModule("../../../dist/bundle/virtual-modules.js", "@earendil-works/pi-tui", [
		"Key",
		"matchesKey",
	]);
	assert.match(source, /module\.exports = VIRTUAL_MODULES\["@earendil-works\/pi-tui"\];/);
	assert.match(source, /module\.exports\["Key"\] = module\.exports\["Key"\];/);
	assert.match(source, /module\.exports\["matchesKey"\] = module\.exports\["matchesKey"\];/);
});

test("generated host shims support ESM named imports and CommonJS require", () => {
	const root = writeTempApp();
	try {
		writeFileSync(
			join(root, "dist/bundle/virtual-modules.js"),
			`const Key = { enter: "enter" };
const Type = { Object() { return "schema"; } };
export const VIRTUAL_MODULES = {
  "@earendil-works/pi-tui": { Key, matchesKey() { return true; } },
  "@earendil-works/pi-coding-agent": { createAgentSession() { return "session"; } },
  "@earendil-works/pi-agent-core": { Agent: class Agent {} },
  "@earendil-works/pi-ai": { getModel() { return "model"; } },
  "@earendil-works/pi-ai/compat": { getModel() { return "model"; } },
  "@earendil-works/pi-ai/models": { clampThinkingLevel() { return "off"; } },
  "@earendil-works/pi-ai/oauth": {},
  "@earendil-works/pi-ai/providers/all": { builtinModels() { return []; } },
  typebox: { Type },
  "typebox/compile": { TypeCompiler: { Compile() { return "compiled"; } } },
  "typebox/value": { Value: { Check() { return true; } } },
};
`,
		);
		writeNodeSdkHostPackages(root, "0.0.0");
		writeFileSync(
			join(root, "child/named.mjs"),
			`import { Key } from "@earendil-works/pi-tui";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const tui = require("@earendil-works/pi-tui");
if (typeof Key !== "object" || Key.enter !== "enter") throw new Error("named Key import failed");
if (typeof createAgentSession !== "function") throw new Error("named createAgentSession import failed");
if (typeof Agent !== "function") throw new Error("named Agent import failed");
if (typeof getModel !== "function") throw new Error("named getModel import failed");
if (typeof Type !== "object") throw new Error("named Type import failed");
if (tui.Key !== Key) throw new Error("require() lost Key");
if (typeof require("typebox").Type !== "object") throw new Error("require(typebox) lost Type");
console.log("ok");
`,
		);
		const output = execFileSync(process.execPath, ["named.mjs"], {
			cwd: join(root, "child"),
			encoding: "utf8",
		});
		assert.equal(output.trim(), "ok");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("packaged virtual host modules keep live require() results and ESM named imports", () => {
	assert.equal(existsSync(BUNDLE), true, "packages/coding-agent/dist/bundle/virtual-modules.js is missing; run npm run build");
	const root = writeTempApp();
	try {
		cpSync(join(import.meta.dirname, "../packages/coding-agent/dist/bundle"), join(root, "dist/bundle"), {
			recursive: true,
		});
		writeNodeSdkHostPackages(root, "0.0.0");
		const specs = NODE_SDK_HOST_PACKAGES.flatMap((pkg) =>
			Object.entries(pkg.subpaths).map(([subpath, key]) => ({
				specifier: subpath === "." ? pkg.name : `${pkg.name}${subpath.slice(1)}`,
				key,
			})),
		);
		writeFileSync(
			join(root, "child/check.mjs"),
			`import { createRequire } from "node:module";
import { join } from "node:path";
import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { Agent } from "@earendil-works/pi-agent-core";
const require = createRequire(import.meta.url);
const { VIRTUAL_MODULES } = require(join(process.cwd(), "..", "dist/bundle/virtual-modules.js"));
const specs = ${JSON.stringify(specs)};
for (const { specifier, key } of specs) {
  const required = require(specifier);
  const host = VIRTUAL_MODULES[key];
  if (required !== host) throw new Error(specifier + " require() did not return the virtual host module");
  const ns = await import(specifier);
  for (const name of Object.getOwnPropertyNames(host)) {
    if (name === "default") continue;
    if (ns[name] !== host[name]) throw new Error(specifier + " ESM named export " + name + " is not the live host value");
  }
}
if (Key !== VIRTUAL_MODULES["@earendil-works/pi-tui"].Key) throw new Error("import { Key } from pi-tui failed");
if (Type !== VIRTUAL_MODULES.typebox.Type) throw new Error("import { Type } from typebox failed");
if (createAgentSession !== VIRTUAL_MODULES["@earendil-works/pi-coding-agent"].createAgentSession) {
  throw new Error("import { createAgentSession } failed");
}
if (Agent !== VIRTUAL_MODULES["@earendil-works/pi-agent-core"].Agent) throw new Error("import { Agent } failed");
console.log("ok", specs.length);
`,
		);
		const output = execFileSync(process.execPath, ["check.mjs"], {
			cwd: join(root, "child"),
			encoding: "utf8",
		});
		assert.match(output, /^ok /);
		assert.equal(hostModuleExportNames({ Key: 1 }).includes("Key"), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
