import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti/static";
import { afterEach, describe, expect, it } from "vitest";
import { extensionJitiFsCacheDir, prewarmExtensionJiti } from "../src/core/extensions/extension-jiti-prewarm.ts";
import {
	extensionBundleBlock,
	prepareInstalledExtension,
	readExtensionLoadPlan,
} from "../src/core/extensions/extension-load-plan.ts";
import { clearExtensionCache, loadExtensions } from "../src/core/extensions/loader.ts";
import { isNativeAddonProbe } from "../src/core/extensions/node-fallback-bun-plugin.ts";

const bunBinary = join(process.env.HOME ?? "", ".bun", "bin", "bun");
const bunAvailable = existsSync(bunBinary) || spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;
const directories: string[] = [];
const previousLoader = process.env.PI_EXTENSION_LOADER;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	clearExtensionCache();
	if (previousLoader === undefined) delete process.env.PI_EXTENSION_LOADER;
	else process.env.PI_EXTENSION_LOADER = previousLoader;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

function tempDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-load-plan-"));
	directories.push(directory);
	return directory;
}

describe("native addon probes", () => {
	it("leaves .node files and their JS extension probes to the runtime", () => {
		expect(isNativeAddonProbe("/pkg/build/better_sqlite3.node")).toBe(true);
		expect(isNativeAddonProbe("/pkg/build/better_sqlite3.node.cjs")).toBe(true);
		expect(isNativeAddonProbe("/pkg/build/better_sqlite3.node.js")).toBe(true);
		expect(isNativeAddonProbe("/pkg/build/better_sqlite3.node/index.cjs")).toBe(true);
		expect(isNativeAddonProbe("/pkg/lib/database.js")).toBe(false);
		expect(isNativeAddonProbe("/pkg/lib/database.pi-node-fallback.cjs")).toBe(false);
	});

	it.skipIf(!bunAvailable)("does not open a synthetic .pi-node-fallback.cjs path for a missing addon", () => {
		const root = tempDir();
		const repository = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
		const extensions = join(repository, "packages/coding-agent/src/core/extensions");
		writeFileSync(
			join(root, "ext.ts"),
			`import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
export default function load() {
	const messages = [];
	for (const name of ["./missing.node", "./missing.node/index.cjs"]) {
		try {
			require(name);
			messages.push("loaded");
		} catch (error) {
			messages.push(error instanceof Error ? error.message : String(error));
		}
	}
	return messages.join("\\n");
}
`,
		);
		const driver = join(root, "driver.ts");
		writeFileSync(
			driver,
			`import { createJiti } from ${JSON.stringify(join(repository, "node_modules/jiti/lib/jiti-static.mjs"))};
import { installExtensionNodeFallbackBunPlugin } from ${JSON.stringify(join(extensions, "node-fallback-bun-plugin.ts"))};
import { runWithExtensionNodeFallbackOwner } from ${JSON.stringify(join(extensions, "node-fallback-owner.ts"))};
const entry = ${JSON.stringify(join(root, "ext.ts"))};
await installExtensionNodeFallbackBunPlugin({ createJiti: async () => createJiti, virtualModules: async () => ({}) });
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false });
const load = await runWithExtensionNodeFallbackOwner({ allowed: true }, () => jiti.import(entry, { default: true }));
process.stdout.write(String(load()));
`,
		);
		const bun = existsSync(bunBinary) ? bunBinary : "bun";
		const result = spawnSync(bun, [driver], { encoding: "utf8", cwd: root });
		const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
		expect(text).not.toContain("pi-node-fallback");
		expect(result.status).toBe(0);
	});
});

describe("extension load plan", () => {
	it("preserves generic calls when importing prewarmed TypeScript", async () => {
		const root = tempDir();
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		const entry = join(root, "index.ts");
		writeFileSync(entry, `const identity = (value) => value; export default identity<string | true>("ok");`);
		await prewarmExtensionJiti(entry);
		const jiti = createJiti(entry, { fsCache: extensionJitiFsCacheDir(), tryNative: false, moduleCache: false });
		expect(await jiti.import(entry, { default: true })).toBe("ok");
	});

	it("bundles an extension and rewrites import.meta.url to the source file", async () => {
		const root = tempDir();
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "plan-fixture", version: "1.0.0", type: "module", pi: { extensions: ["./index.ts"] } }),
		);
		writeFileSync(
			join(root, "index.ts"),
			`export default function () {
	return import.meta.url;
}
`,
		);
		writeFileSync(join(root, "payload.txt"), "from-disk\n");
		const plan = await prepareInstalledExtension(root, { revision: "1.0.0", prewarm: "skip" });
		expect(plan.entries).toHaveLength(1);
		if (plan.entries[0]?.choice === "bundle") {
			expect(plan.entries[0]?.bundle).toBeDefined();
			const bundle = readFileSync(join(root, plan.entries[0]?.bundle ?? ""), "utf8");
			expect(bundle).toContain("index.ts");
			const again = await prepareInstalledExtension(root, { revision: "1.0.0", prewarm: "skip" });
			expect(again.entries[0]?.bundle).toBe(plan.entries[0]?.bundle);
		} else {
			expect(plan.entries[0]?.reason).toContain("Bun.build is not available");
		}

		delete process.env.PI_EXTENSION_LOADER;
		const loaded = await loadExtensions([join(root, "index.ts")], root);
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions).toHaveLength(1);
	});

	it("records jiti for a variable import and a computed child_process load", () => {
		const root = tempDir();
		writeFileSync(
			join(root, "variable.ts"),
			`export default async function () { const name = "./extra.js"; await import(name); }\n`,
		);
		writeFileSync(join(root, "extra.js"), "export const value = 1;\n");
		expect(extensionBundleBlock(join(root, "variable.ts"))).toContain("variable import()");
		writeFileSync(
			join(root, "spawn.ts"),
			`import { spawnSync } from "node:child_process";\nexport default function () { spawnSync("node", ["-v"]); }\n`,
		);
		expect(extensionBundleBlock(join(root, "spawn.ts"))).toBeUndefined();
		writeFileSync(
			join(root, "dynamic-spawn.ts"),
			`import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst name = "node:child_process";\nexport default function () { require(name); }\n`,
		);
		expect(extensionBundleBlock(join(root, "dynamic-spawn.ts"))).toContain("computed specifier");
		writeFileSync(join(root, "static.ts"), `export default async function () { await import("./extra.js"); }\n`);
		expect(extensionBundleBlock(join(root, "static.ts"))).toBeUndefined();
	});

	it("falls back to the source when the recorded bundle throws", async () => {
		const root = tempDir();
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		mkdirSync(join(root, ".pi-bundles"), { recursive: true });
		writeFileSync(join(root, ".pi-bundles", "bad.mjs"), `throw new Error("bundle exploded");\n`);
		writeFileSync(
			join(root, "index.js"),
			`export default function () { globalThis.__piLoaderProbe = { from: "source" }; }\n`,
		);
		writeFileSync(
			join(root, ".pi-extension-load.json"),
			`${JSON.stringify({
				version: 1,
				entries: [{ entry: "index.js", choice: "bundle", reason: "prebundle", bundle: ".pi-bundles/bad.mjs" }],
			})}\n`,
		);
		delete process.env.PI_EXTENSION_LOADER;
		const loaded = await loadExtensions([join(root, "index.js")], root);
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions).toHaveLength(1);
		const trace = Reflect.get(globalThis, "__piExtensionLoad") as { choice: string; reason: string };
		expect(trace.choice).toBe("jiti");
		expect(trace.reason).toContain("bundle exploded");
		expect(trace.reason).toContain("side effects");
		expect(readExtensionLoadPlan(root)?.entries[0]?.choice).toBe("bundle");
	});
});
