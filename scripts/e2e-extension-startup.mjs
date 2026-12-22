#!/usr/bin/env node
/** Release-binary acceptance for extension startup. Not a substitute for the owner's 34-extension sample. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	statSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLines, median, withinRelativeLimit } from "./lib/extension-startup-evidence.mjs";
import { runStartupScenarios } from "./e2e-extension-startup-scenarios.mjs";

const [entryArg, receiptArg, suiteArg] = process.argv.slice(2);
assert.ok(entryArg && receiptArg, "Usage: e2e-extension-startup.mjs <pi> <fresh-evidence-dir> [full|host]");
const suite = suiteArg ?? "full";
assert.ok(suite === "full" || suite === "host", `unknown suite ${suite}`);
const entry = realpathSync(entryArg);
const root = resolve(receiptArg);
assert.ok(!existsSync(root), "evidence directory must be fresh");
mkdirSync(root, { recursive: true });
const scriptDir = dirname(fileURLToPath(import.meta.url));
const env = {
	HOME: join(root, "home"),
	PI_CODING_AGENT_DIR: join(root, "agent"),
	PATH: process.env.PATH,
	TMPDIR: join(root, "tmp"),
	PI_OFFLINE: "1",
	PI_SKIP_VERSION_CHECK: "1",
	PI_EXTENSION_LOAD_DEBUG: "1",
	TERM: "dumb",
};
for (const key of ["JITI_FS_CACHE", "PI_EXTENSION_LOADER", "BUN_JSC_useJIT", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"]) {
	delete env[key];
}
for (const folder of ["home", "agent", "tmp", "work"]) mkdirSync(join(root, folder), { recursive: true });

const receipt = {
	complete: false,
	suite,
	entry,
	entrySha256: createHash("sha256").update(readFileSync(entry)).digest("hex"),
	platform: process.platform,
	arch: process.arch,
	ownerSample: {
		available: false,
		reason: "The owner's 34 local extensions are not available here. A synthetic sample is not a substitute for the 2 second target.",
	},
	checks: [],
};
function save() {
	writeFileSync(join(root, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
}
save();

function run(label, args, options = {}) {
	const childEnv = { ...env, ...options.env };
	for (const key of options.unset ?? []) delete childEnv[key];
	const result = spawnSync(options.executable ?? entry, args, {
		cwd: options.cwd ?? join(root, "work"),
		env: childEnv,
		encoding: "utf8",
		timeout: options.timeout ?? 120000,
	});
	writeFileSync(join(root, `${label}.stdout.log`), result.stdout ?? "");
	writeFileSync(join(root, `${label}.stderr.log`), result.stderr ?? "");
	receipt.checks.push({ label, status: result.status });
	save();
	if (options.status !== undefined) assert.equal(result.status, options.status, `${label}\n${result.stderr}`);
	else if (options.allowFailure !== true) assert.equal(result.status, 0, `${label}\n${result.stderr}`);
	return result;
}

function loads(result) {
	return loadLines(result.stderr ?? "");
}

function largeBody() {
	const lines = ['import { spawn } from "node:child_process";', 'import { appendFileSync } from "node:fs";'];
	lines.push('appendFileSync(process.env.PI_E2E_MARKER, "B\\n");');
	for (let i = 0; i < 8000; i++) lines.push(`export const module_${i} = ${i};`);
	lines.push("export default function (pi) {");
	lines.push('  pi.registerCommand("mark", { description: "mark", handler: () => { appendFileSync(process.env.PI_E2E_COMMAND_FILE, "mark\\n"); } });');
	lines.push("  return { name: \"B\", spawn: typeof spawn, n: module_0 };");
	lines.push("}");
	return `${lines.join("\n")}\n`;
}

function writeMix(dir) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({
		name: "startup-mix",
		version: "1.0.0",
		type: "module",
		pi: { extensions: ["./a.ts", "./b.ts"] },
	}));
	writeFileSync(join(dir, "a-dyn.ts"), "export const value = 1;\n");
	writeFileSync(
		join(dir, "a.ts"),
		'import { appendFileSync } from "node:fs";\nconst spec = "./a-dyn.ts";\nappendFileSync(process.env.PI_E2E_MARKER, "A\\n");\nexport default async function (pi) {\n  const mod = await import(spec);\n  pi.registerCommand("mark", { description: "mark", handler: () => { appendFileSync(process.env.PI_E2E_COMMAND_FILE, "mark\\n"); } });\n  return { name: "A", value: mod.value };\n}\n',
	);
	writeFileSync(join(dir, "b.ts"), largeBody());
}

function startup(label, args, extraEnv = {}, options = {}) {
	const marker = join(root, `${label}.mark`);
	rmSync(marker, { force: true });
	const prefix = options.managed
		? ["--no-process-ownership", "--offline"]
		: ["--no-extensions", "--no-process-ownership", "--offline"];
	const result = run(label, [...prefix, ...args], {
		env: { ...extraEnv, PI_E2E_MARKER: marker },
	});
	let lines = [];
	try {
		lines = loads(result);
	} catch (error) {
		if (!options.allowEmpty) throw error;
	}
	return { result, marker: existsSync(marker) ? readFileSync(marker, "utf8") : "", lines };
}

function bundleLine(lines) {
	const line = lines.find((item) => item.choice === "bundle");
	assert.ok(line, `no bundle record\n${lines.map((item) => item.choice).join(",")}`);
	return line;
}

function bundleLineOrNode(lines) {
	return nodeDistribution ? lines : bundleLine(lines);
}

function assertWarm(line, label) {
	if (nodeDistribution) return assertWarmNode(line, label);
	return assertFastBundle(line, label);
}

function assertFastBundle(line, label) {
	assert.equal(line.hit, true, label);
	assert.equal(line.compatParses, 0, `${label} reparsed`);
	assert.equal(line.builds, 0, `${label} rebuilt`);
	assert.equal(line.fallbacks, 0, `${label} fell back`);
	assert.equal(line.planned, "bundle", label);
}

if (process.env.E2E_ONLY === "scenarios") {
	await runStartupScenarios({ run, startup, root, receipt, save, entry, env, bundleLine, assertFastBundle, nodeDistribution });
	receipt.complete = true;
	save();
	console.log("extension startup scenarios ok");
	process.exit(0);
}

const nodeDistribution = (() => {
	const bytes = readFileSync(entry);
	return bytes.length >= 104 && bytes.subarray(bytes.length - 104, bytes.length - 96).toString("latin1") === "PINODE01";
})();
// The Node distribution does not bundle extensions. It prewarms jiti's on-disk transform cache
// and records decisions under the agent directory instead of writing .pi-extension-load.json
// into the package. A warm Node load is a jiti load with no new transforms and no fallback.
function nodeDecisions() {
	const dir = join(env.PI_CODING_AGENT_DIR, "extension-startup", "v2", "entries");
	if (!existsSync(dir)) return [];
	return readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
}
function assertNodePlan(root, entries) {
	assert.equal(existsSync(join(root, ".pi-extension-load.json")), false, "Node distribution wrote a package load plan");
	assert.equal(existsSync(join(root, ".pi-bundles")), false, "Node distribution wrote package bundles");
	const decisions = nodeDecisions();
	for (const name of entries) {
		const decision = decisions.find((item) => item.entry === join(root, name));
		assert.ok(decision, "no Node startup decision for " + join(root, name));
		assert.equal(decision.choice, "jiti", name);
		assert.ok(decision.prewarm && decision.prewarm.files >= 1 && !decision.prewarm.error, "install did not prewarm " + name + ": " + JSON.stringify(decision.prewarm));
	}
}
function assertWarmNode(lines, label) {
	assert.ok(lines.length > 0, label + " produced no load records");
	for (const line of lines) {
		assert.equal(line.choice, "jiti", label);
		assert.equal(line.planned, "jiti", label);
		// A dynamic import made while an earlier extension loads is counted in the next
		// entry's delta, so per-entry transform counts are recorded rather than required to be 0.
		assert.equal(line.builds, 0, label + " built");
		assert.equal(line.fallbacks, 0, label + " fell back");
	}
}
const mix = join(root, "mix");
writeMix(mix);
const installMarker = join(root, "install-mix.mark");
run("install-mix", ["install", mix], { env: { PI_E2E_MARKER: installMarker } });
if (nodeDistribution) assertNodePlan(mix, ["a.ts", "b.ts"]);
else {
assert.equal(existsSync(join(mix, ".pi-extension-load.json")), true);
const plan = JSON.parse(readFileSync(join(mix, ".pi-extension-load.json"), "utf8"));
assert.equal(plan.entries.find((item) => item.entry === "a.ts").choice, "jiti");
assert.equal(plan.entries.find((item) => item.entry === "b.ts").choice, "bundle");
}
assert.equal(existsSync(installMarker), false, "install evaluated an extension");

const orders = [
	["ab", [join(mix, "a.ts"), join(mix, "b.ts")], "A\nB\n"],
	["ba", [join(mix, "b.ts"), join(mix, "a.ts")], "B\nA\n"],
	["b", [join(mix, "b.ts")], "B\n"],
];
for (const [name, paths, expected] of orders) {
	const sample = startup(name, paths.flatMap((path) => ["-e", path]));
	assert.equal(sample.marker, expected, name);
	if (name !== "ab") assertWarm(bundleLineOrNode(sample.lines), name);
	else assertWarm(bundleLineOrNode(sample.lines), name);
}
mkdirSync(join(root, "tmp-other"), { recursive: true });
const abAgain = startup("ab-hot", ["-e", join(mix, "a.ts"), "-e", join(mix, "b.ts")], { TMPDIR: join(root, "tmp-other") });
assertWarm(bundleLineOrNode(abAgain.lines), "tmpdir");

if (suite === "full") {
	const samples = { ab: [], ba: [] };
	for (let i = 0; i < 7; i++) {
		for (const name of ["ab", "ba"]) {
			const paths = name === "ab" ? [join(mix, "a.ts"), join(mix, "b.ts")] : [join(mix, "b.ts"), join(mix, "a.ts")];
			const started = Date.now();
			const sample = startup(`ratio-${name}-${i}`, paths.flatMap((path) => ["-e", path]));
			assertWarm(bundleLineOrNode(sample.lines), `ratio-${name}-${i}`);
			samples[name].push(Date.now() - started);
		}
	}
	const abMedian = median(samples.ab);
	const baMedian = median(samples.ba);
	const slower = Math.max(abMedian, baMedian);
	const faster = Math.min(abMedian, baMedian);
	receipt.orderRatio = { abMedian, baMedian, limitMs: faster * 1.25 + 100 };
	save();
	assert.ok(withinRelativeLimit(slower, faster), `order medians ${abMedian} ${baMedian}`);

	const shared = join(root, "shared");
	mkdirSync(join(shared, "pkg"), { recursive: true });
	writeFileSync(join(shared, "dep.js"), 'export const value = "v1";\n');
	const entrySource = (name) =>
		`import { value } from "../dep.js";\nimport { appendFileSync } from "node:fs";\nappendFileSync(process.env.PI_E2E_MARKER, value + ":${name}\\n");\nexport default function () { return value; }\n`;
	writeFileSync(join(shared, "pkg", "package.json"), JSON.stringify({ name: "shared", version: "1.0.0", type: "module", pi: { extensions: ["./one.ts", "./two.ts"] } }));
	writeFileSync(join(shared, "pkg", "one.ts"), entrySource("one"));
	writeFileSync(join(shared, "pkg", "two.ts"), entrySource("two"));
	run("install-shared", ["install", join(shared, "pkg")]);
	startup("shared-warm", ["-e", join(shared, "pkg", "one.ts"), "-e", join(shared, "pkg", "two.ts")]);
	const emptyTree = startup("shared-empty", ["-e", join(shared, "pkg", "one.ts"), "-e", join(shared, "pkg", "two.ts")]);
	mkdirSync(join(shared, "pkg", "unrelated"), { recursive: true });
	for (let i = 0; i < 10000; i++) writeFileSync(join(shared, "pkg", "unrelated", `f${i}.txt`), "x");
	const fatTree = startup("shared-fat", ["-e", join(shared, "pkg", "one.ts"), "-e", join(shared, "pkg", "two.ts")]);
	const emptyBytes = emptyTree.lines.reduce((sum, line) => sum + line.verifyBytes, 0);
	const fatBytes = fatTree.lines.reduce((sum, line) => sum + line.verifyBytes, 0);
	const fatEnums = fatTree.lines.reduce((sum, line) => sum + line.dirEnums, 0);
	assert.equal(fatEnums, 0, "freshness enumerated a directory");
	assert.ok(fatBytes <= emptyBytes, `verify bytes grew ${emptyBytes} -> ${fatBytes}`);
	const dep = join(shared, "dep.js");
	const previous = statSync(dep);
	writeFileSync(dep, 'export const value = "v2";\n');
	utimesSync(dep, previous.atime, previous.mtime);
	const edited = startup("shared-edited", ["-e", join(shared, "pkg", "one.ts"), "-e", join(shared, "pkg", "two.ts")]);
	assert.match(edited.marker, /v2:one/);
	assert.match(edited.marker, /v2:two/);
	receipt.e7 = { emptyBytes, fatBytes, fatEnums };
	save();
	await runStartupScenarios({ run, startup, root, receipt, save, entry, env, bundleLine, assertFastBundle, nodeDistribution });
}

receipt.complete = true;
save();
console.log(`extension startup ${suite} ok`);
