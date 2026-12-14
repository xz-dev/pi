import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/publish-github-release.yml", import.meta.url), "utf8"));

test("extension node fallback gates the Darwin build and the final Linux release archive", () => {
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

	const acceptSteps = workflow.jobs["accept-release-candidate"].steps;
	const acceptGate = acceptSteps.find(step => step.name === "Verify extension node fallback without a system node");
	assert.equal(acceptGate.if, "matrix.target == 'linux-x64-gnu-modern'");
	assert.match(acceptGate.run, /release-manifest\.json/);
	assert.match(acceptGate.run, /e2e-extension-node-fallback\.mjs "\$candidate\/\$archive" "\$RUNNER_TEMP\/extension-node-fallback-evidence"/);
	assert.equal(acceptGate["continue-on-error"], undefined);
	const acceptEvidence = acceptSteps.find(step => step.with?.name === "extension-node-fallback-${{ github.sha }}");
	assert.equal(acceptEvidence.if, "always() && matrix.target == 'linux-x64-gnu-modern'");
	assert.equal(acceptEvidence.with["if-no-files-found"], "error");
});

test("windows binary builds package the native node launcher and fail without zig", () => {
	const builder = readFileSync(new URL("./build-binaries.sh", import.meta.url), "utf8");
	assert.match(builder, /if \[\[ "\$target" == windows-\* \]\]; then\n\t\tlauncher_dir="\$build_dir\/extension-node-fallback"\n\t\tbash native\/extension-node-fallback\/build-zig\.sh "\$launcher_dir"\n\t\tasset_args\+=\(--asset="\$launcher_dir"\)/);
});
