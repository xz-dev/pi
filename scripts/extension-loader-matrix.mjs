#!/usr/bin/env node
// Compatibility matrix for the extension loader.
//
// Compares three loaders:
// - jiti: the compiled-binary path (jiti plus the rewrite plugin)
// - bun-native: Option A, Bun imports the original extension
// - prebundle: install plan (bundle or jiti) recorded by prepare, then the production loader
// Node spawning stays at the process boundary (PATH while an extension callback runs).
//
// Usage:
//   node scripts/extension-loader-matrix.mjs --out scripts/extension-loader-matrix.results.json
//   node scripts/extension-loader-matrix.mjs --only fixture-semver-circular,ponytail
//   node scripts/extension-loader-matrix.mjs --compile
//
// `--compile` is the product-shaped run: the probe is a Bun compiled binary, which is how Pi ships.
// Source `bun` resolves packages that the compiled binary does not. A release gate has to run `--compile`.
// A later release gate can pin the git commits in REAL_CASES and fail on ok:false.
// Network: clones GitHub repositories and installs their npm dependencies with --ignore-scripts.
// The better-sqlite3 fixture is the one case that runs a package install script (prebuilds).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const LOADERS = ["jiti", "bun-native", "prebundle"];

const REAL_CASES = [
	{
		id: "openai-api-pi-extension",
		group: "semver-circular-cjs",
		git: "https://github.com/xz-dev/openai-api-pi-extension.git",
	},
	{
		id: "openai-api-extension",
		group: "semver-circular-cjs",
		git: "https://github.com/xz-dev/openai-api-extension.git",
		note: "URL requested for the matrix. If GitHub redirects the name, the commit matches openai-api-pi-extension.",
	},
	{
		id: "pi-hermes-skill-memory",
		group: "semver-circular-cjs",
		git: "https://github.com/xz-dev/pi-hermes-skill-memory.git",
	},
	{
		id: "ponytail",
		group: "createRequire-cjs",
		git: "https://github.com/DietrichGebert/ponytail.git",
		entry: "pi-extension/index.js",
	},
	{
		id: "pi-notify",
		group: "popular",
		git: "https://github.com/ferologics/pi-notify.git",
	},
	{
		id: "pi-intercom",
		group: "spawn-node",
		git: "https://github.com/nicobailon/pi-intercom.git",
		note: "Loads the extension only. A broker that stays running is bounded by the probe timeout.",
	},
];

function parseArgs(argv) {
	const options = {
		out: "",
		only: null,
		work: join("/tmp", "pi-extension-loader-matrix"),
		compile: false,
		user: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--out") options.out = argv[++i] ?? "";
		else if (arg === "--only") options.only = new Set((argv[++i] ?? "").split(",").filter(Boolean));
		else if (arg === "--work") options.work = argv[++i] ?? options.work;
		else if (arg === "--compile") options.compile = true;
		else if (arg === "--user") options.user = true;
		else if (arg === "--help") options.help = true;
		else throw new Error(`unknown argument: ${arg}`);
	}
	return options;
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		encoding: "utf8",
		timeout: options.timeout ?? 120_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		error: result.error ? `${result.error.code ?? ""} ${result.error.message}` : "",
		timedOut: result.error?.code === "ETIMEDOUT",
	};
}

function clip(text, limit = 4000) {
	if (!text) return "";
	const trimmed = text.trim();
	if (trimmed.length <= limit) return trimmed;
	return `${trimmed.slice(0, limit)}\n… (${trimmed.length - limit} more chars)`;
}

function bunPath() {
	if (process.env.PI_MATRIX_BUN && existsSync(process.env.PI_MATRIX_BUN)) return process.env.PI_MATRIX_BUN;
	const homeBun = join(homedir(), ".bun", "bin", "bun");
	if (existsSync(homeBun)) return homeBun;
	const found = run("which", ["bun"], { timeout: 5_000 });
	if (found.status === 0 && found.stdout.trim()) return found.stdout.trim().split("\n")[0];
	throw new Error("bun is not installed");
}

function writeJson(path, value) {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function entriesFromDirectory(dir) {
	const manifestPath = join(dir, "package.json");
	if (existsSync(manifestPath)) {
		try {
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			const listed = manifest?.pi?.extensions;
			if (Array.isArray(listed) && listed.length > 0 && listed.every((entry) => typeof entry === "string")) {
				const resolved = listed.map((entry) => resolve(dir, entry)).filter((entry) => existsSync(entry));
				if (resolved.length > 0) return resolved;
			}
		} catch {
			// A broken manifest falls through to index files.
		}
	}
	for (const name of ["index.ts", "index.js", "index.mjs"]) {
		const candidate = join(dir, name);
		if (existsSync(candidate)) return [candidate];
	}
	return null;
}

function discoverEntries(dir, entryOverride) {
	if (entryOverride) {
		const absolute = resolve(dir, entryOverride);
		if (!existsSync(absolute)) throw new Error(`entry not found: ${absolute}`);
		return [absolute];
	}
	const own = entriesFromDirectory(dir);
	if (own) return own;
	const nested = [];
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const child = join(dir, name);
		let isDirectory = false;
		try {
			isDirectory = statSync(child).isDirectory();
		} catch {
			continue;
		}
		if (!isDirectory) continue;
		const found = entriesFromDirectory(child);
		if (found) nested.push(...found);
	}
	if (nested.length === 0) throw new Error(`no extension entry under ${dir}`);
	return nested;
}

function ensureGitCheckout(spec, destination) {
	if (!existsSync(join(destination, ".git"))) {
		mkdirSync(dirname(destination), { recursive: true });
		rmSync(destination, { recursive: true, force: true });
		const cloned = run("git", ["clone", "--depth", "1", spec.git, destination], { timeout: 180_000 });
		if (cloned.status !== 0) {
			return { ok: false, error: clip(`${cloned.stderr}\n${cloned.stdout}\n${cloned.error}`) };
		}
	}
	const head = run("git", ["rev-parse", "HEAD"], { cwd: destination, timeout: 15_000 });
	const url = run("git", ["remote", "get-url", "origin"], { cwd: destination, timeout: 15_000 });
	return {
		ok: head.status === 0,
		commit: head.stdout.trim(),
		origin: url.stdout.trim().replace(/\/\/[^@\s]+@/, "//"),
		error: head.status === 0 ? "" : clip(head.stderr),
	};
}

function installDependencies(dir, allowScripts) {
	const manifest = join(dir, "package.json");
	if (!existsSync(manifest)) return { ok: true, skipped: true };
	if (existsSync(join(dir, "node_modules"))) return { ok: true, skipped: true, cached: true };
	const args = ["install", "--omit=dev", "--no-audit", "--no-fund", "--legacy-peer-deps"];
	if (!allowScripts) args.push("--ignore-scripts");
	const installed = run("npm", args, { cwd: dir, timeout: allowScripts ? 180_000 : 180_000 });
	if (installed.status !== 0) {
		return { ok: false, error: clip(`${installed.stderr}\n${installed.stdout}\n${installed.error}`) };
	}
	return { ok: true };
}

function writePackage(dir, manifest, files) {
	mkdirSync(dir, { recursive: true });
	writeJson(join(dir, "package.json"), manifest);
	for (const [name, contents] of Object.entries(files)) {
		const path = join(dir, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, contents);
	}
}

function installFixturePackages(dir, packages, allowScripts) {
	if (existsSync(join(dir, "node_modules"))) return { ok: true, cached: true };
	const args = ["install", "--omit=dev", "--no-audit", "--no-fund", "--legacy-peer-deps", ...packages];
	if (!allowScripts) args.push("--ignore-scripts");
	const installed = run("npm", args, { cwd: dir, timeout: allowScripts ? 180_000 : 120_000 });
	if (installed.status !== 0) {
		return { ok: false, error: clip(`${installed.stderr}\n${installed.stdout}\n${installed.error}`) };
	}
	return { ok: true };
}

function prepareFixtures(root) {
	const fixtures = [];

	const semverDir = join(root, "fixture-semver-circular");
	writePackage(
		semverDir,
		{ name: "fixture-semver-circular", private: true, type: "module" },
		{
			"index.ts": `import semver from "semver";
const api = typeof semver.satisfies === "function" ? semver : semver.default;
export default function () {
	const Range = api.Range;
	const range = new Range(">=1.2.0");
	globalThis.__piLoaderProbe = { satisfies: api.satisfies("1.2.3", ">=1.2.0"), range: String(range) };
}
`,
		},
	);
	fixtures.push({
		id: "fixture-semver-circular",
		group: "semver-circular-cjs",
		dir: semverDir,
		prepare: () => installFixturePackages(semverDir, ["semver@7.8.5"], false),
		predicate: (probe) => probe?.satisfies === true && typeof probe.range === "string",
	});

	const ponytailDir = join(root, "fixture-ponytail");
	writePackage(
		join(ponytailDir, "pi-extension"),
		{ name: "ponytail-like", private: true, type: "module" },
		{
			"index.js": `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const config = require("../hooks/ponytail-config.js");
export default function () {
	globalThis.__piLoaderProbe = { mode: config.mode(), hasFs: config.hasFs };
}
`,
		},
	);
	mkdirSync(join(ponytailDir, "hooks"), { recursive: true });
	writeFileSync(
		join(ponytailDir, "hooks", "ponytail-config.js"),
		"#!/usr/bin/env node\nconst fs = require('fs');\nmodule.exports = { mode: () => 'full', hasFs: typeof fs.existsSync === 'function' };\n",
	);
	fixtures.push({
		id: "fixture-ponytail",
		group: "createRequire-cjs",
		dir: join(ponytailDir, "pi-extension"),
		entry: "index.js",
		prepare: () => ({ ok: true }),
		predicate: (probe) => probe?.mode === "full" && probe?.hasFs === true,
	});

	const msDir = join(root, "fixture-cjs-ms");
	writePackage(
		msDir,
		{ name: "fixture-cjs-ms", private: true, type: "module" },
		{
			"index.ts": `import msModule from "ms";
const ms = typeof msModule === "function" ? msModule : msModule.default;
export default function () {
	globalThis.__piLoaderProbe = { shape: typeof msModule, value: typeof ms === "function" ? ms("1h") : null };
}
`,
		},
	);
	fixtures.push({
		id: "fixture-cjs-ms",
		group: "plain-cjs",
		dir: msDir,
		prepare: () => installFixturePackages(msDir, ["ms@2.1.3"], false),
		predicate: (probe) => probe?.value === 3_600_000,
	});

	const cjsEntryDir = join(root, "fixture-cjs-entry");
	writePackage(
		cjsEntryDir,
		{ name: "fixture-cjs-entry", private: true },
		{
			"index.js": `const ms = require("ms");
module.exports = function () {
	globalThis.__piLoaderProbe = { value: ms("2s") };
};
`,
		},
	);
	fixtures.push({
		id: "fixture-cjs-entry",
		group: "plain-cjs",
		dir: cjsEntryDir,
		prepare: () => installFixturePackages(cjsEntryDir, ["ms@2.1.3"], false),
		predicate: (probe) => probe?.value === 2_000,
	});

	const spawnDir = join(root, "fixture-spawn-node");
	writePackage(
		spawnDir,
		{ name: "fixture-spawn-node", private: true, type: "module" },
		{
			"index.js": `import { spawnSync } from "node:child_process";
export default function () {
	const node = process.platform === "win32" ? "node.exe" : "node";
	const inherited = spawnSync(node, ["-e", "process.stdout.write(process.version)"], { encoding: "utf8" });
	const scrubbed = spawnSync(node, ["-e", "process.stdout.write('ok')"], {
		encoding: "utf8",
		env: { PATH: ["/usr/bin", "/bin"].join("${delimiter}") },
	});
	globalThis.__piLoaderProbe = {
		inheritedStatus: inherited.status,
		inheritedStdout: inherited.stdout ?? "",
		inheritedError: inherited.error ? inherited.error.code : null,
		scrubbedStatus: scrubbed.status,
		scrubbedStdout: scrubbed.stdout ?? "",
		scrubbedError: scrubbed.error ? scrubbed.error.code : null,
	};
}
`,
		},
	);
	fixtures.push({
		id: "fixture-spawn-node",
		group: "spawn-node",
		dir: spawnDir,
		prepare: () => ({ ok: true }),
		predicate: (probe) => probe?.inheritedStatus === 0 && String(probe.inheritedStdout).startsWith("v"),
	});

	const sdkDir = join(root, "fixture-sdk-virtual");
	writePackage(
		sdkDir,
		{ name: "fixture-sdk-virtual", private: true, type: "module" },
		{
			"index.ts": `import { Type } from "typebox";
export default function () {
	globalThis.__piLoaderProbe = { type: typeof Type, schema: Type.String().type, sdk: Type };
}
`,
		},
	);
	fixtures.push({
		id: "fixture-sdk-virtual",
		group: "virtual-sdk",
		dir: sdkDir,
		prepare: () => ({ ok: true }),
		predicate: (probe) => probe?.type === "object" && probe?.schema === "string",
	});

	const exportsDir = join(root, "fixture-exports-minimatch");
	writePackage(
		exportsDir,
		{ name: "fixture-exports-minimatch", private: true, type: "module", pi: { extensions: ["./src/index.ts"] } },
		{
			"src/index.ts": `import { minimatch } from "minimatch";
export default function () {
	globalThis.__piLoaderProbe = { ok: minimatch("Foo", "foo", { nocase: true }) === true };
}
`,
		},
	);
	fixtures.push({
		id: "fixture-exports-minimatch",
		group: "package-exports",
		dir: exportsDir,
		entry: "src/index.ts",
		prepare: () => installFixturePackages(exportsDir, ["minimatch@11.0.1"], false),
		predicate: (probe) => probe?.ok === true,
		note: "minimatch 11 uses conditional exports. Source bun resolves it. A Bun 1.4.5 compiled binary does not, and createRequire fails the same way. Prebundle inlines it.",
	});

	const readDir = join(root, "fixture-read-own-file");
	writePackage(
		readDir,
		{ name: "fixture-read-own-file", private: true, type: "module" },
		{
			"index.ts": `import { readFileSync } from "node:fs";
export default function () {
	const text = readFileSync(new URL("./payload.txt", import.meta.url), "utf8").trim();
	globalThis.__piLoaderProbe = { text };
}
`,
			"payload.txt": "from-disk\n",
		},
	);
	fixtures.push({
		id: "fixture-read-own-file",
		group: "own-files",
		dir: readDir,
		prepare: () => ({ ok: true }),
		predicate: (probe) => probe?.text === "from-disk",
		note: "Reads a sibling file through import.meta.url. Prebundle rewrites that to the source file URL.",
	});

	const dynamicDir = join(root, "fixture-dynamic-static");
	writePackage(
		dynamicDir,
		{ name: "fixture-dynamic-static", private: true, type: "module" },
		{
			"index.ts": `export default async function () {
	const mod = await import("./extra.ts");
	globalThis.__piLoaderProbe = { value: mod.value };
}
`,
			"extra.ts": "export const value = 7;\n",
		},
	);
	fixtures.push({
		id: "fixture-dynamic-static",
		group: "dynamic-import",
		dir: dynamicDir,
		prepare: () => ({ ok: true }),
		predicate: (probe) => probe?.value === 7,
		note: "Static import() specifier. esbuild inlines it.",
	});

	const variableDir = join(root, "fixture-dynamic-variable");
	writePackage(
		variableDir,
		{ name: "fixture-dynamic-variable", private: true, type: "module" },
		{
			"index.ts": `export default async function () {
	const name = "./extra.js";
	const mod = await import(name);
	globalThis.__piLoaderProbe = { value: mod.value };
}
`,
			"extra.js": "export const value = 9;\n",
		},
	);
	fixtures.push({
		id: "fixture-dynamic-variable",
		group: "dynamic-import",
		dir: variableDir,
		prepare: () => ({ ok: true }),
		predicate: (probe) => probe?.value === 9,
		note: "Variable import() is resolved from the module URL. A bundle's URL is the bundle file, not the source tree.",
	});

	const nativeDir = join(root, "fixture-native-sqlite");
	writePackage(
		nativeDir,
		{ name: "fixture-native-sqlite", private: true, type: "module" },
		{
			"index.ts": `import Database from "better-sqlite3";
export default function () {
	const db = new Database(":memory:");
	const row = db.prepare("select 1 as n").get();
	globalThis.__piLoaderProbe = { n: row.n };
}
`,
		},
	);
	fixtures.push({
		id: "fixture-native-sqlite",
		group: "native-addon",
		dir: nativeDir,
		prepare: () => installFixturePackages(nativeDir, ["better-sqlite3@11.10.0"], true),
		predicate: (probe) => probe?.n === 1,
		note: "In-process import of better-sqlite3. Bun refuses this addon. A passing run would mean the loader evaluated the native module.",
	});
	writeFileSync(
		join(nativeDir, "via-node.js"),
		`import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const script = "const D=require('better-sqlite3'); const db=new D(':memory:'); process.stdout.write(String(db.prepare('select 1 as n').get().n));";
export default function () {
	const result = spawnSync("node", ["-e", script], { cwd: dir, encoding: "utf8" });
	globalThis.__piLoaderProbe = {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: (result.stderr ?? "").slice(0, 240),
		error: result.error ? result.error.code : null,
	};
}
`,
	);
	fixtures.push({
		id: "fixture-native-sqlite-via-node",
		group: "native-addon",
		dir: nativeDir,
		entry: "via-node.js",
		prepare: () => ({ ok: existsSync(join(nativeDir, "node_modules", "better-sqlite3")), error: "better-sqlite3 is not installed" }),
		predicate: (probe) => probe?.status === 0 && probe?.stdout === "1",
		note: "Does not import the addon. Spawns system node, which loads better-sqlite3. This is the process-boundary path.",
	});

	return fixtures;
}

function packageDirsForEntries(dir, entries) {
	const dirs = new Set();
	if (existsSync(join(dir, "package.json"))) dirs.add(dir);
	for (const entry of entries) {
		let current = dirname(entry);
		while (current.startsWith(dir)) {
			if (existsSync(join(current, "package.json"))) {
				dirs.add(current);
				break;
			}
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
	}
	return [...dirs];
}

function probeEnv(loader, home, outPath) {
	return {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		PI_CODING_AGENT_DIR: join(home, "agent"),
		TMPDIR: join(home, "tmp"),
		PI_EXTENSION_LOADER: loader,
		PI_LOADER_PROBE_OUT: outPath,
		GIT_TERMINAL_PROMPT: "0",
	};
}

function runProbe(runtime, loader, entries, cwd, home, slot) {
	const outPath = join(home, `probe-${slot}.json`);
	rmSync(outPath, { force: true });
	mkdirSync(home, { recursive: true });
	mkdirSync(join(home, "agent"), { recursive: true });
	mkdirSync(join(home, "tmp"), { recursive: true });
	const args = runtime.kind === "binary" ? entries : [runtime.probe, ...entries];
	const started = performance.now();
	const result = run(runtime.command, args, {
		cwd,
		env: probeEnv(loader, home, outPath),
		timeout: 90_000,
	});
	const wallMs = Math.round(performance.now() - started);
	let receipt = null;
	if (existsSync(outPath)) {
		try {
			receipt = JSON.parse(readFileSync(outPath, "utf8"));
		} catch (error) {
			receipt = { ok: false, error: `receipt is not JSON: ${error instanceof Error ? error.message : error}` };
		}
	}
	if (!receipt) {
		return {
			ok: false,
			wallMs,
			phase: result.timedOut ? "timeout" : "probe",
			error: result.timedOut ? "probe timed out" : "probe wrote no receipt",
			status: result.status,
			stderr: clip(result.stderr),
			stdout: clip(result.stdout),
		};
	}
	return {
		...receipt,
		wallMs,
		status: result.status,
		stderr: clip(result.stderr),
		stdout: clip(result.stdout),
	};
}

function applyPredicate(runResult, predicate) {
	if (!runResult.ok || !predicate) return runResult;
	let passed = false;
	try {
		passed = predicate(runResult.probe) === true;
	} catch (error) {
		return {
			...runResult,
			ok: false,
			error: `predicate threw: ${error instanceof Error ? error.message : error}`,
		};
	}
	if (passed) return runResult;
	return {
		...runResult,
		ok: false,
		error: `predicate failed: ${JSON.stringify(runResult.probe)}`,
	};
}

function compileProbe(bun, work) {
	const outfile = join(work, "extension-loader-probe");
	const compiled = run(bun, ["build", "--compile", join(scriptDir, "extension-loader-probe.mjs"), "--outfile", outfile], {
		cwd: repoRoot,
		timeout: 180_000,
	});
	if (compiled.status !== 0) {
		return { ok: false, error: clip(`${compiled.stderr}\n${compiled.stdout}\n${compiled.error}`) };
	}
	return { ok: true, command: outfile };
}

function selected(spec, only) {
	return !only || only.has(spec.id);
}

function npmPackageName(spec) {
	if (spec.startsWith("@")) {
		const slash = spec.indexOf("/");
		const rest = spec.slice(slash + 1);
		const at = rest.indexOf("@");
		return `${spec.slice(0, slash)}/${at === -1 ? rest : rest.slice(0, at)}`;
	}
	const at = spec.indexOf("@");
	return at === -1 ? spec : spec.slice(0, at);
}

function userPackageId(source) {
	return source.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
}

function userPackagePlans(work) {
	const fixture = JSON.parse(readFileSync(join(scriptDir, "fixtures", "user-extension-matrix.json"), "utf8"));
	const plans = [];
	for (const skipped of fixture.skipped ?? []) {
		plans.push({
			id: userPackageId(skipped.source),
			group: "user-skipped",
			kind: "fixture",
			dir: work,
			note: skipped.reason,
			source: skipped.source,
			skipped: true,
		});
	}
	for (const entry of fixture.packages ?? []) {
		const source = entry.source;
		const id = userPackageId(source);
		const note = entry.note ?? "";
		if (source.startsWith("npm:")) {
			const spec = source.slice("npm:".length);
			const dest = join(work, "user-npm", id);
			const installed = installUserNpm(spec, dest);
			plans.push({
				id,
				group: "user",
				kind: "fixture",
				dir: installed.dir,
				note,
				source,
				skipped: false,
				installError: installed.ok ? "" : installed.error,
				disabledSuffixes: fixture.disabledExtensions ?? [],
				prepare: () => ({ ok: true }),
			});
			continue;
		}
		if (source.startsWith("git:")) {
			const url = `https://${source.slice("git:".length)}.git`;
			plans.push({
				id,
				group: "user",
				kind: "git",
				git: url,
				dir: join(work, "user-git", id),
				note,
				source,
				disabledSuffixes: fixture.disabledExtensions ?? [],
			});
		}
	}
	return plans;
}

function installUserNpm(spec, dest) {
	if (existsSync(join(dest, "node_modules", npmPackageName(spec), "package.json"))) {
		return { ok: true, dir: join(dest, "node_modules", npmPackageName(spec)) };
	}
	mkdirSync(dest, { recursive: true });
	if (!existsSync(join(dest, "package.json"))) {
		writeFileSync(join(dest, "package.json"), `${JSON.stringify({ private: true })}\n`);
	}
	const installed = run(
		"npm",
		["install", spec, "--omit=dev", "--no-audit", "--no-fund", "--legacy-peer-deps", "--ignore-scripts"],
		{ cwd: dest, timeout: 180_000 },
	);
	const dir = join(dest, "node_modules", npmPackageName(spec));
	if (installed.status !== 0 || !existsSync(dir)) {
		return {
			ok: false,
			dir,
			error: clip(`${installed.stderr}\n${installed.stdout}\n${installed.error}`),
		};
	}
	return { ok: true, dir };
}

function runPrepare(bun, directory, home, prewarm) {
	mkdirSync(join(home, "agent"), { recursive: true });
	mkdirSync(join(home, "tmp"), { recursive: true });
	const args = [join(scriptDir, "extension-load-prepare.mjs"), directory];
	if (!prewarm) args.push("--no-prewarm");
	const started = performance.now();
	const result = run(bun, args, {
		cwd: repoRoot,
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			PI_CODING_AGENT_DIR: join(home, "agent"),
			TMPDIR: join(home, "tmp"),
			GIT_TERMINAL_PROMPT: "0",
		},
		timeout: 180_000,
	});
	let plan = null;
	try {
		plan = JSON.parse(result.stdout);
	} catch {
		plan = null;
	}
	return {
		ok: result.status === 0 && plan !== null,
		ms: Math.round(performance.now() - started),
		plan,
		error: result.status === 0 ? "" : clip(`${result.stderr}\n${result.stdout}\n${result.error}`),
	};
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		process.stdout.write(
			"usage: node scripts/extension-loader-matrix.mjs [--out file] [--only a,b] [--work dir] [--compile] [--user]\n",
		);
		return;
	}
	const bun = bunPath();
	const bunVersion = run(bun, ["--version"], { timeout: 10_000 }).stdout.trim();
	mkdirSync(options.work, { recursive: true });
	const probe = join(scriptDir, "extension-loader-probe.mjs");
	let runtime = { kind: "bun", command: bun, probe };
	let compileError = "";
	if (options.compile) {
		const compiled = compileProbe(bun, options.work);
		if (!compiled.ok) compileError = compiled.error;
		else runtime = { kind: "binary", command: compiled.command, probe: "" };
	}

	const startup = {};
	if (!compileError) {
		for (const loader of LOADERS) {
			if (loader === "prebundle") continue;
			const home = join(options.work, "homes", `startup-${runtime.kind}-${loader}`);
			const args = runtime.kind === "binary" ? ["--import-only"] : [probe, "--import-only"];
			const outPath = join(home, "import.json");
			mkdirSync(join(home, "agent"), { recursive: true });
			mkdirSync(join(home, "tmp"), { recursive: true });
			const started = performance.now();
			const result = run(runtime.command, args, {
				cwd: repoRoot,
				env: probeEnv(loader, home, outPath),
				timeout: 90_000,
			});
			let receipt = null;
			if (existsSync(outPath)) receipt = JSON.parse(readFileSync(outPath, "utf8"));
			startup[loader] = {
				wallMs: Math.round(performance.now() - started),
				importMs: receipt?.importMs ?? null,
				ok: receipt?.ok === true && result.status === 0,
				loader: receipt?.loader ?? null,
				binary: receipt?.binary ?? null,
				error: receipt?.ok ? "" : clip(result.stderr || result.error || "import failed"),
			};
		}
	}

	const cases = [];
	const fixtures = options.user ? [] : prepareFixtures(join(options.work, "fixtures"));
	const plans = [];
	if (options.user) {
		for (const spec of userPackagePlans(options.work)) {
			if (!selected(spec, options.only)) continue;
			plans.push(spec);
		}
	}
	for (const spec of fixtures) {
		if (!selected(spec, options.only)) continue;
		plans.push({ ...spec, kind: "fixture" });
	}
	if (!options.user) {
		for (const spec of REAL_CASES) {
			if (!selected(spec, options.only)) continue;
			plans.push({ ...spec, kind: "git" });
		}
	}

	for (const spec of plans) {
		const record = {
			id: spec.id,
			group: spec.group,
			kind: spec.kind,
			note: spec.note ?? "",
			source: spec.git ?? spec.dir,
			commit: "",
			origin: "",
			entries: [],
			runs: {},
		};
		if (spec.skipped) {
			record.skipped = true;
			cases.push(record);
			process.stderr.write(`${spec.id} skipped\n`);
			continue;
		}
		if (spec.installError) {
			for (const loader of LOADERS) record.runs[loader] = { ok: false, phase: "install", error: spec.installError };
			cases.push(record);
			process.stderr.write(`${spec.id} install failed\n`);
			continue;
		}
		let dir = spec.dir;
		if (spec.kind === "git") {
			dir = join(options.work, "checkouts", spec.id);
			const checkout = ensureGitCheckout(spec, dir);
			record.commit = checkout.commit ?? "";
			record.origin = checkout.origin ?? "";
			if (!checkout.ok) {
				for (const loader of LOADERS) record.runs[loader] = { ok: false, phase: "clone", error: checkout.error };
				cases.push(record);
				process.stderr.write(`${spec.id} clone failed\n`);
				continue;
			}
		}
		let entries;
		try {
			entries = discoverEntries(dir, spec.entry);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.startsWith("no extension entry")) {
				record.skillOnly = true;
				record.installed = true;
				cases.push(record);
				process.stderr.write(`${spec.id} skill-only\n`);
				continue;
			}
			for (const loader of LOADERS) record.runs[loader] = { ok: false, phase: "discover", error: message };
			cases.push(record);
			continue;
		}
		if (spec.disabledSuffixes?.length) {
			const disabled = spec.disabledSuffixes.filter((suffix) => suffix !== "builtin:mcp");
			entries = entries.filter((entry) => !disabled.some((suffix) => entry.endsWith(suffix)));
			record.disabled = disabled;
			if (entries.length === 0) {
				record.skillOnly = true;
				record.installed = true;
				cases.push(record);
				process.stderr.write(`${spec.id} no entries after settings filter\n`);
				continue;
			}
		}
		record.entries = entries;
		const installs = [];
		if (spec.prepare) installs.push(spec.prepare());
		else {
			for (const packageDir of packageDirsForEntries(dir, entries)) installs.push(installDependencies(packageDir, false));
		}
		const failedInstall = installs.find((result) => !result.ok);
		if (failedInstall) {
			for (const loader of LOADERS) {
				record.runs[loader] = { ok: false, phase: "install", error: failedInstall.error };
			}
			cases.push(record);
			process.stderr.write(`${spec.id} install failed\n`);
			continue;
		}
		if (compileError) {
			for (const loader of LOADERS) record.runs[loader] = { ok: false, phase: "compile", error: compileError };
			cases.push(record);
			continue;
		}
		for (const loader of LOADERS) {
			const slot = createHash("sha256").update(`${runtime.kind}:${spec.id}:${loader}`).digest("hex").slice(0, 12);
			const home = join(options.work, "homes", slot);
			const cwd = spec.kind === "fixture" ? dir : dirname(entries[0]);
			if (loader === "jiti" && options.compile) {
				rmSync(join(home, "agent", "jiti-fs-cache"), { recursive: true, force: true });
			}
			let prepareResult = null;
			if (loader === "prebundle") {
				const roots = packageDirsForEntries(dir, entries);
				if (!roots.includes(dir)) roots.unshift(dir);
				prepareResult = { ok: true, ms: 0, plans: [] };
				for (const root of roots) {
					const prepared = runPrepare(bun, root, home, options.compile);
					prepareResult.ms += prepared.ms;
					prepareResult.plans.push(prepared.plan);
					if (!prepared.ok) prepareResult.ok = false;
					prepareResult.error = prepared.error;
				}
			}
			const runtimeLoader = loader === "prebundle" ? "installed" : loader;
			const loaded = runProbe(runtime, runtimeLoader, entries, cwd, home, slot);
			if (prepareResult) {
				loaded.prepareMs = prepareResult.ms;
				loaded.plan = prepareResult.plans;
				loaded.loader = "prebundle";
			}
			record.runs[loader] = applyPredicate(loaded, spec.predicate);
			if (loader === "prebundle" && options.compile && record.runs.jiti) {
				const warm = runProbe(runtime, "jiti", entries, cwd, home, `${slot}-warm`);
				record.jitiColdMs = record.runs.jiti.loadMs ?? record.runs.jiti.wallMs;
				record.jitiWarmMs = warm.loadMs ?? warm.wallMs;
			}
			const mark = record.runs[loader].ok ? "pass" : "fail";
			process.stderr.write(
				`${spec.id} ${loader} ${mark} ${record.runs[loader].loadMs ?? record.runs[loader].wallMs}ms\n`,
			);
		}
		cases.push(record);
	}

	if (startup["bun-native"]) {
		startup.prebundle = {
			ok: startup["bun-native"].ok === true,
			importMs: startup["bun-native"].importMs,
			wallMs: startup["bun-native"].wallMs,
			note: "Startup import of the loader module. Bundle and jiti-cache cost is prepareMs on each case.",
		};
	}
	const reloadRun = run(
		bun,
		[join(scriptDir, "extension-prebundle.mjs"), "--reload", join(options.work, "reload")],
		{ timeout: 60_000 },
	);
	let reload = null;
	try {
		reload = JSON.parse(reloadRun.stdout);
	} catch {
		reload = { error: clip(`${reloadRun.stderr}\n${reloadRun.stdout}\n${reloadRun.error}`) };
	}
	const head = run("git", ["rev-parse", "HEAD"], { cwd: repoRoot, timeout: 15_000 });
	const report = {
		generatedAt: new Date().toISOString(),
		repoSha: head.stdout.trim(),
		bun: bunVersion,
		node: process.version,
		runtime: runtime.kind,
		compileError,
		loaders: {
			jiti: "Current compiled-binary loader: jiti with tryNative off, plus the onResolve/onLoad rewrite plugin.",
			"bun-native": "Option A: Bun imports the extension. SDK packages are virtual modules. Source is not rewritten.",
			prebundle:
				"Install plan: Bun.build when the extension's own source can be bundled, otherwise jiti. Static child_process imports are mapped to the fallback module. Runtime loads the recorded choice and falls back to jiti if the bundle throws.",
		},
		startup,
		reload,
		cases,
	};
	const text = `${JSON.stringify(report, null, 2)}\n`;
	if (options.out) {
		mkdirSync(dirname(resolve(options.out)), { recursive: true });
		writeFileSync(resolve(options.out), text);
	}
	process.stdout.write(text);
}

await main();
