import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import test from "node:test";
import YAML from "yaml";
import { assertPluginTreeUnchanged } from "./lib/extension-node-fallback-tree.mjs";

for (const path of [posix, win32]) {
	test(`fallback permits only new root install-plan files (${path === win32 ? "Windows" : "POSIX"})`, () => {
		const key = (...parts) => path.join("plugin", ...parts).slice("plugin".length);
		const before = { [key("index.ts")]: "source" };
		const after = { ...before, [key(".pi-extension-load.json")]: "plan", [key(".pi-bundles", "entry.mjs")]: "bundle" };
		assertPluginTreeUnchanged(before, after, path.sep);
		for (const name of [key(".pi-extension-load.json.tmp"), key(".pi-bundles-old", "entry.mjs"), key("nested", ".pi-bundles", "entry.mjs"), key("extra.ts")]) {
			assert.throws(() => assertPluginTreeUnchanged(before, { ...after, [name]: "new" }, path.sep), /fallback added/);
		}
		for (const name of Object.keys(after)) {
			assert.throws(() => assertPluginTreeUnchanged(after, { ...after, [name]: "changed" }, path.sep), /fallback rewrote/);
		}
		assert.throws(() => assertPluginTreeUnchanged(before, {}, path.sep), /fallback rewrote/);
	});
}

const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/publish-github-release.yml", import.meta.url), "utf8"));

test("extension node fallback gates Windows builds and the final Linux release archive", () => {
	const buildSteps = workflow.jobs["build-target"].steps;
	const buildGate = buildSteps.find(step => step.name === "Verify extension node fallback without a system node");
	assert.equal(buildGate.if, "matrix.smokeInBuild || startsWith(matrix.id, 'windows-')");
	assert.match(buildGate.run, /windows-\*/);
	assert.match(buildGate.run, /bin="\$bin\.exe"/);
	assert.match(buildGate.run, /e2e-extension-node-fallback\.mjs "\$bin" "\$RUNNER_TEMP\/extension-node-fallback-evidence"/);
	assert.equal(buildGate["continue-on-error"], undefined);
	const buildEvidence = buildSteps.find(step => step.with?.name === "extension-node-fallback-${{ github.sha }}-${{ matrix.id }}");
	assert.equal(buildEvidence.if, "always() && (matrix.smokeInBuild || startsWith(matrix.id, 'windows-'))");
	assert.match(buildEvidence.with.path, /extension-node-fallback-evidence\/receipt\.json/);
	assert.equal(buildEvidence.with["include-hidden-files"], true);

	const acceptSteps = workflow.jobs["accept-release-candidate"].steps;
	const acceptGate = acceptSteps.find(step => step.name === "Verify extension node fallback without a system node");
	assert.equal(acceptGate.if, "matrix.target == 'linux-x64-gnu-modern'");
	assert.match(acceptGate.run, /release-manifest\.json/);
	assert.match(acceptGate.run, /e2e-extension-node-fallback\.mjs "\$candidate\/\$archive" "\$RUNNER_TEMP\/extension-node-fallback-evidence"/);
	assert.equal(acceptGate["continue-on-error"], undefined);
	const acceptEvidence = acceptSteps.find(step => step.with?.name === "extension-node-fallback-${{ github.sha }}");
	assert.equal(acceptEvidence.if, "always() && matrix.target == 'linux-x64-gnu-modern'");
	assert.equal(acceptEvidence.with["include-hidden-files"], true);
	assert.equal(acceptEvidence.with["if-no-files-found"], "error");
});

test("windows bun builds package the native node launcher while node builds skip it", () => {
	const builder = readFileSync(new URL("./build-binaries.sh", import.meta.url), "utf8");
	assert.match(builder, /if \[\[ "\$\{PI_BUILD_RUNTIME:-node\}" == "bun" \]\]; then\s+build_bun\s+else/);
	assert.match(builder, /build_bun\(\) \{[\s\S]*?if \[\[ "\$target" == windows-\* \]\]; then[\s\S]*?launcher_dir="\$build_dir\/extension-node-fallback"\s+bash native\/extension-node-fallback\/build-zig\.sh "\$launcher_dir"\s+asset_args\+=\(--asset="\$launcher_dir"\)/);
});
