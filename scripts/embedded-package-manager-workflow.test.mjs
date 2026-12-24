import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";

const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/publish-github-release.yml", import.meta.url), "utf8"));

test("real package installation gates the final Linux release archive", () => {
  const steps = workflow.jobs["accept-release-candidate"].steps;
  const gate = steps.find(step => step.name === "Verify real installed extension packages without external runtimes");
  assert.equal(gate.if, "matrix.target == 'linux-x64-gnu-modern'");
  assert.match(gate.run, /release-manifest\.json/);
  // Single raw executable: the release asset itself is the entrypoint; nothing is extracted.
  assert.doesNotMatch(gate.run, /unzip|Expand-Archive/);
  assert.match(gate.run, /e2e-embedded-package-manager\.mjs "\$candidate\/\$archive"/);
  assert.equal(gate["continue-on-error"], undefined);
  assert.ok(workflow.jobs["acceptance-record"].needs.includes("accept-release-candidate"));
});

test("full installed package lifecycle must pass before publishing the Darwin build's acceptance record", () => {
  const steps = workflow.jobs["build-target"].steps;
  const gateIndex = steps.findIndex(step => step.run?.includes("scripts/e2e-embedded-package-manager.mjs"));
  assert.ok(gateIndex >= 0, "Darwin build must run the existing full installed package suite");
  const gate = steps[gateIndex];
  assert.equal(gate.if, "matrix.smokeInBuild");
  assert.match(gate.run, /e2e-embedded-package-manager\.mjs "\$RUNNER_TEMP\/target\/pi-\$\{\{ matrix\.id \}\}"/);
  assert.doesNotMatch(gate.run, /--dependencies-only/);
  assert.equal(gate["continue-on-error"], undefined);
  const record = steps.findIndex(step => step.with?.name === "github-release-smoke-${{ github.sha }}-${{ matrix.id }}");
  assert.ok(record > gateIndex);
  // Darwin build jobs upload their Linux structural record under the same name; they never smoke in build.
  assert.equal(steps[record].if, "matrix.smokeInBuild || startsWith(matrix.id, 'darwin-')");
});

test("installation receipts preserve exact pins and no external runtime PATH", () => {
  const source = readFileSync(new URL("./e2e-embedded-package-manager.mjs", import.meta.url), "utf8");
  assert.match(source, /2d69229acd3037c31d4e9d566d02f6c0b92f24b9/);
  assert.match(source, /88639462aae9ba97465b203a305f3abf66bd195c/);
  assert.match(source, /\["pi-subagents", "nicobailon", "88639462aae9ba97465b203a305f3abf66bd195c"\]/);
  const parentFixture = readFileSync(new URL("./fixtures/embedded-package-parent.ts", import.meta.url), "utf8");
  assert.match(parentFixture, /\.\/agent\/git\/github\.com\/nicobailon\/pi-subagents\/index\.ts/);
  assert.match(source, /PATH: bin/);
  assert.match(source, /entrySha256: hash\(entry\)/);
  assert.match(source, /receipt\.complete = true/);
  assert.match(source, /post-update-rpc/);
});
