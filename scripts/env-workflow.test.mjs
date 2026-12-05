import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const root = join(import.meta.dirname, "..");
const workflow = (file) => parse(readFileSync(join(root, ".github/workflows", file), "utf8"));
const matrix = (scope) => Object.fromEntries(
	execFileSync(process.execPath, [join(import.meta.dirname, "ci-platform-matrix.mjs"), "env", scope], { encoding: "utf8" })
		.trim().split("\n").map((line) => {
			const [key, value] = line.split(/=(.*)/s, 2);
			return [key, JSON.parse(value)];
		}),
);

test("Environments uses the same scheduled targets for daemon artifacts, runtime tests and package contents", () => {
	const { jobs } = workflow("env.yml");
	const reusable = workflow("env-daemons.yml");
	assert.equal(jobs.daemons.with["include-macos"], "${{ github.event_name == 'workflow_dispatch' }}");
	assert.equal(reusable.on.workflow_call.inputs["include-macos"].default, true, "standalone release callers remain build-all by default");
	assert.match(reusable.jobs["platform-matrix"].steps.find((step) => step.id === "matrix").run,
		/\(github\.event_name == 'workflow_dispatch' \|\| inputs\.include-macos\) && 'all' \|\| 'non-macos'/);
	assert.match(jobs["platform-matrix"].steps.find((step) => step.id === "matrix").run,
		/github\.event_name == 'workflow_dispatch' && 'all' \|\| 'non-macos'/);
	assert.equal(reusable.jobs.build.strategy.matrix, "${{ fromJSON(needs.platform-matrix.outputs.build) }}");
	assert.equal(jobs["release-daemons"].strategy.matrix, "${{ fromJSON(needs.platform-matrix.outputs.native) }}");
	assert.equal(jobs.tests.strategy.matrix.os, "${{ fromJSON(needs.platform-matrix.outputs.test-runners) }}");
	assert.equal(jobs.check.steps.find((step) => step.name === "Check the pi-env package contents").env.DAEMON_TARGETS,
		"${{ needs.platform-matrix.outputs.names }}");
});

test("normal CI omits only Darwin; dispatch restores both Darwin daemon targets and their shared runner", () => {
	const all = matrix("all");
	const automatic = matrix("non-macos");
	assert.deepEqual(all.names, ["linux-x64", "linux-arm64", "android-arm64", "android-x64", "darwin-arm64", "darwin-x64", "windows-x64", "windows-arm64"]);
	assert.deepEqual(automatic.names, all.names.filter((name) => !name.startsWith("darwin-")));
	for (const scope of [all, automatic]) {
		assert.deepEqual(scope.build.include.map(({ name }) => name), scope.names);
		assert.deepEqual(scope.native.include.map((row) => row.name), scope.names.filter((name) => !name.startsWith("android-")));
		assert.deepEqual(scope["test-runners"], [...new Set(scope.native.include.map(({ os }) => os))]);
	}
	assert.equal(all["test-runners"].filter((runner) => runner.startsWith("macos-")).length, 1);
	assert.ok(automatic["test-runners"].every((runner) => !runner.startsWith("macos-")));
});
