// Node distribution shims for host SDK packages that child processes resolve from app/node_modules.
// The shim re-exports the bundled virtual module. Each export is assigned back onto module.exports
// so Node's CJS lexer can see the names; ESM named imports otherwise fail because the host object
// is assigned dynamically. Self-assignment keeps the original getters, so require() still returns
// the live host module.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export const NODE_SDK_HOST_PACKAGES = [
	{ name: "@earendil-works/pi-coding-agent", depth: 3, subpaths: { ".": "@earendil-works/pi-coding-agent" } },
	{
		name: "@earendil-works/pi-agent-core",
		depth: 3,
		subpaths: { ".": "@earendil-works/pi-agent-core", "./node": "@earendil-works/pi-agent-core" },
	},
	{ name: "@earendil-works/pi-tui", depth: 3, subpaths: { ".": "@earendil-works/pi-tui" } },
	{
		name: "@earendil-works/pi-ai",
		depth: 3,
		subpaths: {
			".": "@earendil-works/pi-ai",
			"./compat": "@earendil-works/pi-ai/compat",
			"./models": "@earendil-works/pi-ai/models",
			"./oauth": "@earendil-works/pi-ai/oauth",
			"./providers/all": "@earendil-works/pi-ai/providers/all",
		},
	},
	{
		name: "typebox",
		depth: 2,
		subpaths: { ".": "typebox", "./compile": "typebox/compile", "./value": "typebox/value" },
	},
];

/** Write one CommonJS shim that re-exports a virtual host module and exposes its names to ESM. */
export function renderNodeSdkHostModule(virtualModulesSpecifier, exportKey, exportNames) {
	const lines = [
		`const { VIRTUAL_MODULES } = require(${JSON.stringify(virtualModulesSpecifier)});`,
		`module.exports = VIRTUAL_MODULES[${JSON.stringify(exportKey)}];`,
	];
	for (const name of exportNames) {
		lines.push(`module.exports[${JSON.stringify(name)}] = module.exports[${JSON.stringify(name)}];`);
	}
	return `${lines.join("\n")}\n`;
}

/** Own names of a host module object, including non-enumerable export keys. */
export function hostModuleExportNames(hostModule) {
	if (hostModule === null || (typeof hostModule !== "object" && typeof hostModule !== "function")) {
		throw new Error("Host SDK module must be an object");
	}
	return Object.getOwnPropertyNames(hostModule);
}

function hostModuleFileName(subpath) {
	return subpath === "." ? "index.cjs" : `${subpath.slice(2).replaceAll("/", "-")}.cjs`;
}

/** Stage app/node_modules shims for every host SDK package child runners can import. */
export function writeNodeSdkHostPackages(appDir, version) {
	const require = createRequire(join(appDir, "package.json"));
	const { VIRTUAL_MODULES } = require(join(appDir, "dist/bundle/virtual-modules.js"));
	for (const pkg of NODE_SDK_HOST_PACKAGES) {
		const dir = join(appDir, "node_modules", pkg.name);
		mkdirSync(dir, { recursive: true });
		const relRoot = "../".repeat(pkg.depth);
		const exportsMap = {};
		for (const [subpath, key] of Object.entries(pkg.subpaths)) {
			const hostModule = VIRTUAL_MODULES[key];
			if (hostModule === undefined) {
				throw new Error(`Virtual host module missing: ${key}`);
			}
			const fileName = hostModuleFileName(subpath);
			writeFileSync(
				join(dir, fileName),
				renderNodeSdkHostModule(`${relRoot}dist/bundle/virtual-modules.js`, key, hostModuleExportNames(hostModule)),
			);
			exportsMap[subpath] = `./${fileName}`;
		}
		writeFileSync(
			join(dir, "package.json"),
			`${JSON.stringify({ name: pkg.name, version, main: "./index.cjs", exports: exportsMap }, null, 2)}\n`,
		);
	}
}
