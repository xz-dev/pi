import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { satisfies } from "semver";
import { parse } from "yaml";
import { writeSystemNodeVariant } from "./lib/system-node-variant.mjs";

const ROOT = join(import.meta.dirname, "..");
const WORKFLOW_PATH = join(
  ROOT,
  ".github",
  "workflows",
  "publish-github-release.yml",
);
const workflowText = readFileSync(WORKFLOW_PATH, "utf8");
const workflow = parse(workflowText);
const syncWorkflowText = readFileSync(join(ROOT, ".github", "workflows", "upstream-sync.yml"), "utf8");
const syncWorkflow = parse(syncWorkflowText);
const escWorkflow = parse(
  readFileSync(join(ROOT, ".github", "workflows", "esc-abort-integration.yml"), "utf8"),
);
const scoopWorkflowText = readFileSync(join(ROOT, ".github", "workflows", "scoop-bucket.yml"), "utf8");
const scoopWorkflow = parse(scoopWorkflowText);

const syncScript = readFileSync(join(ROOT, "scripts", "rebuild-from-inputs.sh"), "utf8");

function orderBlock(script) {
	return script.slice(script.indexOf("PATCH_ORDER=("), script.indexOf(")\n", script.indexOf("PATCH_ORDER=(")));
}

function assertPatchIntegrated(script, name) {
	assert.ok(
		orderBlock(script).includes(`\n\t${name}\n`),
		`PATCH_ORDER must list ${name}`,
	);
	// Integration replays each patch's own commits. Chain descendants pass
	// the predecessor so only predecessor..tip is replayed. There are no
	// per-patch call sites anymore.
	assert.match(script, /replay_input "\$p" "merge patch\/\$p branch" "" "\$local_pred"/);
	assert.match(script, /replay_input "\$p" "merge patch\/\$p branch"\n/);
	assert.match(script, /Downstream-Input:/);
	assert.match(script, /git cherry-pick -n/);
	assert.match(script, /GIT_AUTHOR_NAME="\$name"/);
	assert.match(script, /dropped empty replay of/);
	assert.match(script, /align %s replay to integration tree/);
}

function assertChainEdge(script, predecessor, descendant) {
	assert.ok(
		script.includes(`\t${predecessor}:${descendant}\n`),
		`CHAIN_EDGES must list ${predecessor}:${descendant}`,
	);
}

function pinnedUses() {
  return Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? []).flatMap((step) => (step.uses ? [step.uses] : [])),
  );
}

test("upstream sync fetches and merges the single-executable patch", () => {
	assert.match(
		syncWorkflowText,
		/\+refs\/heads\/patch\/single-executable:refs\/remotes\/origin\/patch\/single-executable/,
	);
	// The merge itself is owned by the replay script; here we prove the
	// workflow feeds the patch's frozen SHA into it.
	assert.match(syncWorkflowText, /single-executable \\\n/);
	assert.match(syncWorkflowText, /rebuild_args\+=\(--patch "\$ref=\$\(git rev-parse \"origin\/patch\/\$ref\"\)"\)/);
	assertPatchIntegrated(syncScript, "single-executable");
	// Superseded ZIP-bundle lifecycle patches stay retired.
	assert.doesNotMatch(
		syncWorkflowText,
		/patch\/(?:native-wrapper-release|update-clean|bundle-usage-claims|xz-bundle-lifecycle|freebsd-launcher|use-embedded-bun-package-manager|git-package-storage|changelog-prerelease|self-update-managed-by)\b/,
	);
	assert.doesNotMatch(syncScript, /resolve-release-self-update-squash-conflicts/);
});

test("upstream sync keeps the unsafe synchronized-cursor patch retired", () => {
  assert.doesNotMatch(syncWorkflowText, /patch\/tui-synchronized-cursor-fleet/);
  assert.match(readFileSync(join(ROOT, "docs", "downstream-changes.md"), "utf8"), /`patch\/tui-synchronized-cursor-fleet` is temporarily retired/);
  assert.match(readFileSync(join(ROOT, "MAINTAIN.md"), "utf8"), /can emit excessive terminal data/);
  assert.match(readFileSync(join(ROOT, "MAINTAIN.md"), "utf8"), /do not fetch, merge, or add a CI conflict resolver/);
});

test("upstream sync rejects patch branches that touch upstream changelogs", () => {
  // The changelog guard moved into scripts/rebuild-from-inputs.sh; the workflow
  // must run that script (which fails before merging anything when a patch
  // branch touches packages/*/CHANGELOG.md).
  assert.match(syncWorkflowText, /scripts\/rebuild-from-inputs\.sh "\$\{rebuild_args\[@\]\}"/);
  const script = readFileSync(join(ROOT, "scripts", "rebuild-from-inputs.sh"), "utf8");
  assert.match(script, /git diff --name-only "\$base\.\.\$ref" -- 'packages\/\*\/CHANGELOG\.md'/);
  assert.match(script, /modifies an upstream-maintained packages\/\*\/CHANGELOG\.md/);
  assert.ok(
    script.indexOf("offenders") < script.indexOf("replay_input ci"),
    "changelog guard must run before any input is replayed",
  );
  assert.match(readFileSync(join(ROOT, "MAINTAIN.md"), "utf8"), /never carry `packages\/\*\/CHANGELOG\.md` hunks/);
});

test("upstream sync integrates and tests managed tool execution compatibility", () => {
  const script = syncScript;
  const names = ["agent-run-failure-seam", "managed-tool-executions", "esc-abort", "manual-retry"];
  for (const [index, name] of names.entries()) {
    if (index) assert.ok(orderBlock(script).indexOf(names[index - 1]) < orderBlock(script).indexOf(name));
    assertPatchIntegrated(script, name);
  }
  // The chain is integrated as predecessor-relative range diffs; each
  // descendant keeps the predecessor patch tip in its ancestry.
  assertChainEdge(script, "agent-run-failure-seam", "managed-tool-executions");
  assertChainEdge(script, "managed-tool-executions", "esc-abort");
  assertChainEdge(script, "esc-abort", "manual-retry");
  assert.match(script, /require_ancestor "\$pred" "\$name"/);
  assert.doesNotMatch(script, /resolve-(?:agent-run-failure-seam|managed-tool|esc-abort|manual-retry)/);
  const steps = syncWorkflow.jobs["sync-main-with-squash-branches"].steps;
  const focused = steps.find((step) => step.name === "Run focused integration tests").run;
  assert.match(focused, /test\/managed-tool-executions\.test\.ts/);
  assert.match(focused, /test\/managed-tool-executions-esc-abort\.test\.ts/);
  assert.match(focused, /test\/suite\/session-activity\.test\.ts/);
  assert.match(focused, /test\/interactive-tool-call-tasks\.test\.ts/);
  assert.match(readFileSync(join(ROOT, "docs", "downstream-changes.md"), "utf8"), /patch\/managed-tool-executions/);
  assert.match(readFileSync(join(ROOT, "MAINTAIN.md"), "utf8"), /declared ancestry edges only where a descendant's range truly depends on the predecessor/);
});

test("sync includes Responses transport dependencies and offline gates before publication", () => {
  const chain = ["retry-non-retryable-patterns", "ws-cached-empty-delta", "codex-websocket-recovery", "responses-websocket-transport", "provider-transport-indicator"];
  for (const [index, name] of chain.entries()) {
    assertPatchIntegrated(syncScript, name);
    assert.ok(syncWorkflowText.includes(`refs/heads/patch/${name}:refs/remotes/origin/patch/${name}`));
    assert.ok(syncWorkflowText.includes(`            ${name} \\\n`));
    if (index) {
      assertChainEdge(syncScript, chain[index - 1], name);
      assert.ok(orderBlock(syncScript).indexOf(chain[index - 1]) < orderBlock(syncScript).indexOf(name));
    }
  }
  const steps = syncWorkflow.jobs["sync-main-with-squash-branches"].steps;
  const gates = steps.findIndex((step) => step.name === "Run focused integration tests");
  const token = steps.findIndex((step) => step.name === "Require sync workflow token");
  const push = steps.findIndex((step) => step.name === "Push rebuilt main");
  assert.ok(gates >= 0 && token > gates && push > token);
  assert.match(steps[gates].run, /test\/openai-responses-websocket\.test\.ts/);
  assert.match(steps[gates].run, /test\/openai-responses-websocket-loopback\.test\.ts/);
  assert.match(steps[gates].run, /test\/provider-transport-status\.test\.ts/);
  assert.match(steps[gates].run, /test\/transport-status\.test\.ts/);
  assert.match(steps[gates].run, /test\/interactive-transport-status\.test\.ts/);
  assert.match(steps[token].env.PUSH_TOKEN, /secrets\.SYNC_WORKFLOW_TOKEN/);
  assert.match(steps[push].env.PUSH_TOKEN, /secrets\.SYNC_WORKFLOW_TOKEN/);
  assert.match(steps[push].run, /git push --force-with-lease=.*origin HEAD:main/);
  assert.ok(workflow.on.push.branches.includes("main"));
});

test("upstream sync runs the full CI test suite before publication", () => {
  const steps = syncWorkflow.jobs["sync-main-with-squash-branches"].steps;
  const full = steps.findIndex((step) => step.name === "Run full test suite");
  const daemon = steps.findIndex((step) => step.name === "Build the pi-env daemon");
  const push = steps.findIndex((step) => step.name === "Push rebuilt main");
  assert.ok(daemon >= 0 && full > daemon && push > full);
  const bun = steps.findIndex((step) => step.name === "Setup Bun");
  assert.ok(bun >= 0 && bun < full, "Bun must be installed before the full suite runs test:scripts");
  // The same workspace groups as ci.yml and upstream CI; ungrouped ./test.sh would also gate apps/*.
  assert.equal(steps[full].run.trim(), "for group in coding-agent durable other; do\n  PI_TEST_WORKSPACE_GROUP=$group ./test.sh\ndone");
  // Publication validates the source with the same workspace groups.
  const groupedTestRun = "for group in coding-agent durable other; do\n  PI_TEST_WORKSPACE_GROUP=$group ./test.sh\ndone";
  assert.ok(workflow.jobs["validate-source"].steps.some((step) => step.run?.trim() === groupedTestRun));
});

test("upstream sync requires formatter-stable rebuilt sources", () => {
  assert.match(syncWorkflowText, /status="\$\(git status --porcelain=v1 --untracked-files=all\)"/);
  assert.match(syncWorkflowText, /::error::Check mutated rebuilt main/);
  assert.match(syncWorkflowText, /git diff --name-status/);
});

test("upstream sync check tolerates only the known model-catalog drift class", () => {
  // AGENTS.md "Known Pre-existing Failures": model-ID/catalog TS2345/TS7053
  // errors in packages/*/test are always-ignore noise; anything else fails.
  assert.match(syncWorkflowText, /bash scripts\/check-allow-model-catalog-drift\.sh/);
  assert.match(workflowText, /bash scripts\/check-allow-model-catalog-drift\.sh/);
  const helper = readFileSync(join(ROOT, "scripts", "check-allow-model-catalog-drift.sh"), "utf8");
  // The filter matches concrete model/catalog markers, not every TS2345 in tests.
  assert.match(helper, /error TS2345/);
  assert.match(helper, /error TS7053/);
  assert.match(helper, /error TS2339/);
  assert.match(helper, /error TS2551/);
  assert.match(helper, /ModelId/);
  assert.match(helper, /does not exist on type '"\*Compat/);
  assert.match(helper, /packages\/ai\/test\//);
  assert.match(helper, /packages\/coding-agent\/test\//);
  assert.match(helper, /failed outside tsc/);
  assert.match(helper, /outside the known model-catalog drift class/);
});

test("model-catalog drift helper discriminates filtered vs real errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "drift-check-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const script = readFileSync(join(ROOT, "scripts", "check-allow-model-catalog-drift.sh"), "utf8");
  const writeNpm = (body) => {
    writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\n${body}\n`);
    execFileSync("chmod", ["+x", join(bin, "npm")]);
  };
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
  const runHelper = () =>
	  spawnSync("bash", [join(dir, "helper.sh")], { cwd: dir, env, encoding: "utf8" });
  writeFileSync(join(dir, "helper.sh"), script);
  try {
    // 1. check passes -> exit 0
    writeNpm('echo ok; exit 0');
    assert.equal(runHelper().status, 0);
    // 2. only drift-class errors -> exit 0 with warning
    writeNpm(`cat <<'EOF'\npackages/ai/test/x.test.ts(285,4): error TS2345: Argument of type 'Model<"anthropic-messages" | "openai-completions">' is not assignable to parameter of type 'Model<"anthropic-messages">'.\npackages/ai/test/x.test.ts(285,27): error TS2345: Argument of type '"anthropic/claude-3-haiku"' is not assignable to parameter of type '"aion-labs/aion-2.0" | "~z-ai/glm-latest"'.\npackages/ai/test/x.test.ts(286,24): error TS2339: Property 'allowEmptySignature' does not exist on type 'AnthropicMessagesCompat | OpenAICompletionsCompat'.\npackages/ai/test/x.test.ts(287,38): error TS2345: Argument of type '"glm-5.2"' is not assignable to parameter of type '"glm-5.3"'.\npackages/ai/test/x.test.ts(1526,25): error TS2339: Property 'maxTokensField' does not exist on type 'AnthropicMessagesCompat | OpenAICompletionsCompat | OpenAIResponsesCompat'.\npackages/ai/test/model-catalog-types.test.ts(17,37): error TS2551: Property 'grok-4.5' does not exist on type 'ChatModelCatalog<{ "openai-responses": { "chat:grok-4.6": { id: string } } }>'. Did you mean 'grok-4.6'?\nEOF\nexit 1`);
    const drift = runHelper();
    assert.equal(drift.status, 0, drift.stderr);
    assert.match(drift.stderr, /Ignoring known model-catalog drift/);
    // 3. a src error survives the filter -> exit 1
    writeNpm(`cat <<'EOF'\npackages/ai/test/x.test.ts(1,1): error TS2345: Argument of type '"retired-model"' is not assignable to parameter of type '"a" | "b"'.\npackages/ai/test/x.test.ts(1,2): error TS2339: Property 'unrelatedProperty' does not exist on type 'Fixture'.\npackages/ai/test/x.test.ts(1,3): error TS2551: Property 'nmae' does not exist on type 'Fixture'. Did you mean 'name'?\npackages/ai/src/providers/openrouter.ts(9,2): error TS2322: Type 'Provider<"openai-completions" | "x">' is not assignable to type 'Provider<"openai-completions">'.\nEOF\nexit 1`);
    const real = runHelper();
    assert.equal(real.status, 1);
    assert.match(real.stderr, /outside the known model-catalog drift class/);
    // 4. no TS error lines at all (a different stage failed) -> exit 1
    writeNpm('echo "biome failed"; exit 1');
    assert.equal(runHelper().status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const scenario of ["unchanged", "formatted", "check fails"]) {
  test(`post-merge skip marker: ${scenario}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "sync-marker-"));
    const repo = join(dir, "repo");
    const bin = join(dir, "bin");
    mkdirSync(repo);
    mkdirSync(bin);
    const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, RUNNER_TEMP: dir };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) delete env[key];
    const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
    try {
      git("init", "-q");
      git("config", "user.name", "fixture");
      git("config", "user.email", "fixture@invalid");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(repo, "source.txt"), "original\n");
      // The Check step delegates npm run check to the drift-filter helper;
      // commit a stub into the fixture so it is not untracked and so the
      // stubbed npm decides the outcome.
      mkdirSync(join(repo, "scripts"));
      writeFileSync(join(repo, "scripts", "check-allow-model-catalog-drift.sh"), "#!/usr/bin/env bash\nnpm run check\n", { mode: 0o755 });
      git("add", "source.txt", "scripts/check-allow-model-catalog-drift.sh");
      git("commit", "-qm", "base");
      const marker = execFileSync(
        "bash",
        [
          join(ROOT, "scripts/rebuild-from-inputs.sh"),
          "--diagnostic",
          "--upstream", "a".repeat(40),
          "--ci", "b".repeat(40),
          "--patch", `model-refresh=${"c".repeat(40)}`,
          "--print-marker",
        ],
        { encoding: "utf8" },
      ).trim();
      const markerFile = join(dir, "rebuilt-inputs-marker.txt");
      writeFileSync(markerFile, `${marker}\n`);
      git("commit", "-q", "--allow-empty", "-F", markerFile);
      const before = git("rev-parse", "HEAD");
      writeFileSync(join(bin, "npx"), scenario === "unchanged" ? "#!/bin/sh\nexit 0\n" : "#!/bin/sh\nprintf 'normalized\\n' > source.txt\n", { mode: 0o755 });
      writeFileSync(join(bin, "npm"), `#!/bin/sh\nexit ${scenario === "check fails" ? 1 : 0}\n`, { mode: 0o755 });
      const run = syncWorkflow.jobs["sync-main-with-squash-branches"].steps.find((step) => step.name === "Check rebuilt main").run;
      const check = () => execFileSync("bash", ["-eo", "pipefail", "-c", run], { cwd: repo, env, stdio: "pipe" });
      if (scenario === "check fails") {
        assert.throws(check);
        assert.equal(git("show", "-s", "--format=%s", "HEAD"), "style: apply post-merge formatting");
      } else {
        check();
        assert.equal(git("show", "-s", "--format=%B", "HEAD"), marker, "the exact workflow skip comparison must still match");
        if (scenario === "unchanged") assert.equal(git("rev-parse", "HEAD"), before);
        else assert.equal(git("show", "-s", "--format=%s", "HEAD^"), "style: apply post-merge formatting");
      }
      assert.equal(git("status", "--porcelain"), "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("upstream sync defaults to fetched latest and permits only an optional verified upstream ancestor", () => {
  const step = syncWorkflow.jobs["sync-main-with-squash-branches"].steps.find((step) => step.name === "Rebuild main from upstream and squash branches");
  assert.deepEqual(syncWorkflow.on.workflow_dispatch, {
    inputs: {
      upstream_sha: {
        description: "Optional locally verified upstream commit (full SHA); empty uses latest",
        required: false,
        type: "string",
      },
    },
  });
  assert.deepEqual(step.env, { REQUESTED_UPSTREAM_SHA: "${{ inputs.upstream_sha }}" });
  assert.doesNotMatch(step.run, /PINNED_UPSTREAM_SHA|EXPECTED_INPUTS_SHA256|Fetched inputs differ from the approved vector/);
  assert.doesNotMatch(step.run, /\$\{\{\s*inputs\./);
  assert.match(step.run, /upstream_sha="\$\(git rev-parse upstream\/main\)"/);
  assert.match(step.run, /if \[\[ -n "\$REQUESTED_UPSTREAM_SHA" \]\]; then/);
  assert.ok(step.run.includes('[[ "$REQUESTED_UPSTREAM_SHA" =~ ^[0-9a-f]{40}$ ]] || {'));
  assert.match(step.run, /git merge-base --is-ancestor "\$REQUESTED_UPSTREAM_SHA" upstream\/main \|\| \{/);
  assert.match(step.run, /upstream_sha="\$REQUESTED_UPSTREAM_SHA"/);
  assert.match(step.run, /--upstream "\$upstream_sha"/);
});

test("upstream sync carries and tests the model catalog list refresh patch", () => {
  assert.match(
    syncWorkflowText,
    /\+refs\/heads\/patch\/model-refresh:refs\/remotes\/origin\/patch\/model-refresh/,
  );
  assertPatchIntegrated(syncScript, "model-refresh");
  assert.doesNotMatch(syncWorkflowText, /patch\/(?:model-startup-refresh-barrier|model-catalog-extension-refresh|model-refresh-timeout)\b/);
  // list-models-refresh and args tests are covered by the coding-agent auto-discovery run.
  assert.match(readFileSync(join(ROOT, "docs", "downstream-changes.md"), "utf8"), /`pi --list-models`/);
  assert.match(readFileSync(join(ROOT, "docs", "downstream-changes.md"), "utf8"), /`pi update --models` extension-free/);
});

test("upstream sync carries and tests the bounded startup benchmark patch", () => {
  assert.match(syncWorkflowText, /\+refs\/heads\/patch\/startup-benchmark-exit:refs\/remotes\/origin\/patch\/startup-benchmark-exit/);
  assertPatchIntegrated(syncScript, "startup-benchmark-exit");
  assert.doesNotMatch(syncScript, /resolve-startup-benchmark-squash-conflicts/);
  // startup-benchmark and tools-manager tests are covered by the coding-agent auto-discovery run.
});

test("upstream sync retires the obsolete OpenCode completions fixture patch", () => {
  assert.doesNotMatch(syncWorkflowText, /patch\/opencode-completions-test-narrowing/);
});

test("upstream sync regenerates package-lock.json instead of merging it", () => {
  // package-lock.json is generated output: textual merge conflicts in it are
  // auto-resolved for the patch side, then the true resolution is regenerated
  // from the merged package.json set. Upstream lockfile drift (the recurring
  // patch/single-executable conflict class) therefore cannot block the sync;
  // only hand-written source conflicts still fail closed for a rebase.
  const script = readFileSync(join(ROOT, "scripts", "rebuild-from-inputs.sh"), "utf8");
  assert.match(script, /git checkout --theirs -- package-lock\.json/);
  assert.match(script, /npm install --package-lock-only --ignore-scripts/);
  assert.match(script, /bot_commit -m "regenerate package-lock\.json after upstream integration"/);
  // The regeneration must land before the input marker commit so the pushed
  // tree carries the consistent lockfile.
  assert.match(script, /\tintegrate_lockfile\n\tif \(\(DIAGNOSTIC == 0\)\); then\n\t\tnode scripts\/generate-coding-agent-install-lock\.mjs\n\t\tnode scripts\/generate-coding-agent-install-lock\.mjs --check\n[\s\S]*?\n\tfi\n\tcommit_input_marker/);
  // npm resolves with the pinned toolchain, so the workflow must select Node
  // before the rebuild, not only before the gates.
  const syncSteps = syncWorkflow.jobs["sync-main-with-squash-branches"].steps;
  const nodeIndex = syncSteps.findIndex((step) => step.name === "Select supported Node for the rebuild and pre-push gates");
  const rebuildIndex = syncSteps.findIndex((step) => step.name === "Rebuild main from upstream and squash branches");
  assert.ok(nodeIndex >= 0 && rebuildIndex > nodeIndex, "setup-node must precede the rebuild");
  const install = syncSteps.findIndex(step => step.run === "npm ci --ignore-scripts");
  const verify = syncSteps.findIndex(step => step.run === "node scripts/generate-coding-agent-install-lock.mjs --check");
  assert.ok(install > rebuildIndex && verify > install, "verify the rebuilt installer lock after npm ci");
});

test("upstream sync requires ci to merge cleanly without source rewriting", () => {
  const script = readFileSync(join(ROOT, "scripts", "rebuild-from-inputs.sh"), "utf8");
  assert.match(script, /git merge --squash "origin\/\$\(label_of "\$name"\)"/);
  assert.match(script, /Unexpected .*squash conflict/);
  assert.match(script, /replay_input ci "merge ci branch" readme-ok,skip-check/);
  // README.md and AGENTS.md are allowed conflicts: both are full fork rewrites
  // on ci, so the sync takes the ci version. .github/APPROVED_CONTRIBUTORS is
  // deleted downstream, so upstream's modify/delete conflict re-deletes it.
  assert.match(script, /git checkout --theirs -- README\.md/);
  assert.match(script, /git checkout --theirs -- AGENTS\.md/);
  assert.match(script, /git rm -f \.github\/APPROVED_CONTRIBUTORS/);
  assert.doesNotMatch(script, /resolve-ci-squash-conflicts/);
  assert.doesNotMatch(script, /contributor-approval/);
});

test("upstream sync runs the compaction characterization suite", () => {
  assert.doesNotMatch(syncWorkflowText, /compaction-test-exclusion/);
  assert.doesNotMatch(syncScript, /compaction-test-exclusion/);
  assert.doesNotMatch(syncWorkflowText, /agent-session-compaction/);
});

test("upstream sync keeps provider-transparent compaction temporarily retired", () => {
  assert.doesNotMatch(syncWorkflowText, /patch\/provider-transparent-compaction/);
  assert.doesNotMatch(syncWorkflowText, /patch\/pre-provider-compaction/);
  assert.doesNotMatch(syncWorkflowText, /Responses compaction/);
  assert.match(readFileSync(join(ROOT, "docs", "downstream-changes.md"), "utf8"), /Temporarily disabled/);
  assert.match(readFileSync(join(ROOT, "MAINTAIN.md"), "utf8"), /temporarily retired/);
});

test("upstream sync carries the unified TUI-only slow-hook patch", () => {
  assert.match(
    syncWorkflowText,
    /\+refs\/heads\/patch\/slow-hook-tui-only:refs\/remotes\/origin\/patch\/slow-hook-tui-only/,
  );
  assertPatchIntegrated(syncScript, "slow-hook-tui-only");
  assertChainEdge(syncScript, "manual-retry", "slow-hook-tui-only");
  assert.doesNotMatch(syncWorkflowText, /patch\/(?:shutdown-lifecycle-log|slow-hook-execution-kind|shutdown-screen-log)/);
  assert.doesNotMatch(syncWorkflowText, /test\/slow-extension-hook-entry\.test\.ts/);
});

test("upstream sync retires session-tree-splice and integrates env-overrides", () => {
  assert.doesNotMatch(syncScript, /resolve-(?:slow-hook|session-tree-splice)-squash-conflicts\.py/);
  assert.doesNotMatch(syncWorkflowText, /patch\/session-tree-splice/);
  assert.doesNotMatch(orderBlock(syncScript), /session-tree-splice/);
  assertPatchIntegrated(syncScript, "env-overrides");
  assert.match(syncWorkflowText, /\+refs\/heads\/patch\/env-overrides:refs\/remotes\/origin\/patch\/env-overrides/);
  assert.doesNotMatch(syncWorkflowText, /patch\/provider-transparent-compaction/);
  assert.doesNotMatch(syncWorkflowText, /patch\/pre-provider-compaction/);
});

test("upstream sync integrates model-thinking-sort as an independent patch", () => {
  assertPatchIntegrated(syncScript, "model-thinking-sort");
  assert.match(
    syncWorkflowText,
    /\+refs\/heads\/patch\/model-thinking-sort:refs\/remotes\/origin\/patch\/model-thinking-sort/,
  );
  assert.doesNotMatch(syncScript, /:model-thinking-sort\n/);
});

test("upstream sync integrates request-switch-notices through message-origin", () => {
  assertPatchIntegrated(syncScript, "request-switch-notices");
  assertChainEdge(syncScript, "message-origin", "request-switch-notices");
  assert.match(
    syncWorkflowText,
    /\+refs\/heads\/patch\/request-switch-notices:refs\/remotes\/origin\/patch\/request-switch-notices/,
  );
});

test("upstream sync integrates host-tool-ownership through process-ownership", () => {
  assertPatchIntegrated(syncScript, "host-tool-ownership");
  assertChainEdge(syncScript, "process-ownership", "host-tool-ownership");
  assert.match(
    syncWorkflowText,
    /\+refs\/heads\/patch\/host-tool-ownership:refs\/remotes\/origin\/patch\/host-tool-ownership/,
  );
});

test("upstream sync integrates lease-auto-detached-tasks on long-turn-runner", () => {
  assertPatchIntegrated(syncScript, "lease-auto-detached-tasks");
  assertChainEdge(syncScript, "long-turn-runner", "lease-auto-detached-tasks");
  assert.match(
    syncWorkflowText,
    /\+refs\/heads\/patch\/lease-auto-detached-tasks:refs\/remotes\/origin\/patch\/lease-auto-detached-tasks/,
  );
});

test("esc abort integration builds the workspace dependency graph before focused regressions", () => {
  const steps = escWorkflow.jobs["esc-abort-integration"].steps;
  assert.equal(
    steps.find((step) => step.name === "Build workspace packages")?.run,
    "npm run build:offline",
  );
  assert.match(
    steps.find((step) => step.name === "Run esc abort focused regressions")?.run ?? "",
    /test\/suite\/regressions\/6234-esc-abort-stuck-extension-tmux\.test\.ts/,
  );
});

test("Release publication workflow has trusted triggers, exact checkout, and least-privilege jobs", () => {
  assert.ok(workflow.on.push.branches.includes("main"));
  assert.ok(Object.hasOwn(workflow.on, "workflow_dispatch"));
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.jobs["release-matrix"].permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs["generate-model-input"].permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs["validate-source"].permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs["build-target"].permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs["aggregate-release-candidate"].permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs["accept-release-candidate"].permissions, {
    contents: "read",
  });
  assert.deepEqual(workflow.jobs["update-release-candidate"].permissions, {
    contents: "read",
  });
  assert.deepEqual(workflow.jobs["publish-release"].permissions, { contents: "write" });
  assert.deepEqual(workflow.jobs["attest-release-candidate"].permissions, {
    contents: "read",
    "id-token": "write",
    attestations: "write",
  });
  assert.match(workflowText, /github\.repository == 'xz-dev\/pi'/);
  assert.match(workflowText, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflowText, /github\.event_name == 'workflow_dispatch'/);
  assert.match(workflowText, /refs\/heads\/main:push\|refs\/heads\/\*:workflow_dispatch/);
  assert.equal(workflow.jobs["publish-release"].if, "github.ref == 'refs/heads/main'");
  assert.match(workflowText, /git rev-parse HEAD[^\n]*GITHUB_SHA/);
  assert.match(workflowText, /git status --porcelain=v1 --untracked-files=all/);
  // Runtime engines require ^22.22.2 || ^24.15.0 || >=26.0.0: every release job's
  // setup-node selects ^22.22.2 — the supported floor on the existing Node 22
  // major. ">=22.22.2" would wrongly admit unsupported 23.x, 24.0–24.14, and 25.
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@")) {
        assert.equal(step.with?.["node-version"], "^22.22.2", `${name} must select Node ^22.22.2`);
      }
    }
  }
  // Prove the engines range admits the floor and rejects below-floor and
  // unsupported majors, rather than asserting a raw version string.
  const enginesRange = "^22.22.2 || ^24.15.0 || >=26.0.0";
  for (const supported of ["22.22.2", "22.99.0", "24.15.0", "24.16.1", "26.0.0", "27.0.0"]) {
    assert.ok(satisfies(supported, enginesRange), `${supported} must satisfy engines`);
    assert.ok(satisfies(supported, "^22.22.2") === supported.startsWith("22."), `setup-node ^22.22.2 admits only 22.x: ${supported}`);
  }
  for (const rejected of ["22.22.1", "22.0.0", "23.0.0", "23.99.9", "24.0.0", "24.14.9", "25.0.0"]) {
    assert.ok(!satisfies(rejected, enginesRange), `${rejected} must not satisfy engines`);
    assert.ok(!satisfies(rejected, "^22.22.2"), `setup-node ^22.22.2 must reject ${rejected}`);
  }
  for (const name of ["build-freebsd", "update-freebsd-release-candidate"]) {
    const guest = workflow.jobs[name].steps.find((step) => step.uses?.startsWith("vmactions/freebsd-vm@"));
    assert.match(guest?.with?.run ?? "", /22\.22\.2 \|\| \^24\.15\.0 \|\| >=26\.0\.0/, `${name} FreeBSD guest must enforce the engines range`);
  }
  const syncSetupNode = syncWorkflow.jobs["sync-main-with-squash-branches"].steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
  assert.equal(syncSetupNode?.with?.["node-version"], "^22.22.2", "upstream sync gates must run on Node ^22.22.2");
  for (const uses of pinnedUses()) {
    assert.match(uses, /@[0-9a-f]{40}$/, `action must be SHA-pinned: ${uses}`);
  }
  assert.doesNotMatch(workflowText, /npm\.pkg\.github\.com|packages:\s*write/);
  // build-binaries.yml is persistently removed from generated main.
  assert.throws(() => readFileSync(join(ROOT, ".github", "workflows", "build-binaries.yml"), "utf8"), /ENOENT/);
});

test("release input fails before packing if generation adds, removes or changes provider declarations", (t) => {
  const step = workflow.jobs["generate-model-input"].steps.find((entry) => entry.name === "Generate and validate the release model input once");
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "pi-release-declaration-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const providers = join(root, "packages", "ai", "src", "providers");
  const original = join(providers, "original.models.ts");
  const added = join(providers, "added.models.ts");
  mkdirSync(providers, { recursive: true });
  writeFileSync(original, "original\n");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "packages"], { cwd: root });
  execFileSync("git", ["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"], { cwd: root });
  const guard = step.run.split("\nnode scripts/release-model-input.mjs pack")[0].replace("npm run generate:models\n", "");
  const run = () => spawnSync("bash", ["-e", "-c", guard], { cwd: root, encoding: "utf8" });
  assert.equal(run().status, 0);
  for (const mutate of [() => writeFileSync(added, "new\n"), () => rmSync(original), () => writeFileSync(original, "changed\n")]) {
    mutate();
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Generated model declarations differ from this commit/);
    rmSync(added, { force: true });
    writeFileSync(original, "original\n");
  }
});

test("release model input is generated once on Linux and reused by validate-source and every build", () => {
  const artifactName = "github-release-model-input-${{ github.sha }}.json";
  const producer = workflow.jobs["generate-model-input"];
  assert.equal(producer.needs, "release-matrix");
  assert.equal(producer["runs-on"], "ubuntu-24.04");
  assert.deepEqual(producer.permissions, { contents: "read" });
  const generateStep = producer.steps.find((step) => step.name === "Generate and validate the release model input once");
  assert.match(generateStep?.run, /^npm run generate:models\n/);
  assert.match(generateStep?.run, /git status --porcelain=v1 --untracked-files=all -- packages\/ai\/src\/models\.generated\.ts packages\/ai\/src\/providers/);
  assert.match(generateStep?.run, /exit 1\nfi\nnode scripts\/release-model-input\.mjs pack/);
  const upload = producer.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.ok(producer.steps.indexOf(generateStep) < producer.steps.indexOf(upload));
  assert.equal(upload.with.name, artifactName);
  assert.equal(upload.with.path, "${{ runner.temp }}/github-release-model-input-${{ github.sha }}.json");
  assert.equal(upload.with.archive, false, "the input must be one raw file, not an attacker-controlled zip archive");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.overwrite, false, "a completed generation must be immutable for every later retry");
  assert.equal(upload.with["retention-days"], 14);
  assert.doesNotMatch(artifactName, /run_attempt|RUN_ATTEMPT/);

  for (const name of ["validate-source", "build-target", "build-freebsd"]) {
    const needs = Array.isArray(workflow.jobs[name].needs) ? workflow.jobs[name].needs : [workflow.jobs[name].needs];
    assert.ok(needs.includes("generate-model-input"), `${name} must wait for the single generated input`);
  }

  for (const name of ["validate-source", "build-target"]) {
    const steps = workflow.jobs[name].steps;
    const downloadIndex = steps.findIndex(
      (step) => step.uses?.startsWith("actions/download-artifact@") && step.with?.name === artifactName,
    );
    assert.ok(downloadIndex >= 0, `${name} must download the SHA-scoped input artifact`);
    assert.equal(steps[downloadIndex].with.path, "${{ runner.temp }}/release-model-input");
    assert.equal(steps[downloadIndex].with["skip-decompress"], true, `${name} must never auto-extract the input artifact`);
    assert.equal(steps[downloadIndex].with["digest-mismatch"], "error", `${name} must fail closed on artifact digest mismatch`);
    const installIndex = steps.findIndex((step) => step.name === "Install the release model input");
    assert.ok(installIndex > downloadIndex, `${name} must install the downloaded input`);
    assert.equal(steps[installIndex].shell, "bash");
    assert.equal(steps[installIndex].run, 'node scripts/release-model-input.mjs install "$RUNNER_TEMP/release-model-input"');
    const runSteps = steps.flatMap((step) => (typeof step.run === "string" ? [step.run] : []));
    assert.ok(!runSteps.some((run) => run.includes("hydrate:model-data") || run.includes("generate-models")), `${name} must not regenerate model data`);
  }
  assert.ok(workflow.jobs["validate-source"].steps.some((step) => step.run === "npm run build:offline && bash scripts/check-allow-model-catalog-drift.sh"));
  assert.ok(workflow.jobs["build-target"].steps.some((step) => step.run === "npm run build:offline"));

  const freebsdSteps = workflow.jobs["build-freebsd"].steps;
  const freebsdDownloadIndex = freebsdSteps.findIndex(
    (step) => step.uses?.startsWith("actions/download-artifact@") && step.with?.name === artifactName,
  );
  const freebsdVmIndex = freebsdSteps.findIndex((step) => step.uses?.startsWith("vmactions/freebsd-vm@"));
  assert.ok(freebsdDownloadIndex >= 0 && freebsdDownloadIndex < freebsdVmIndex, "the input artifact must be present before the VM rsyncs the checkout");
  assert.equal(freebsdSteps[freebsdDownloadIndex].with.path, ".artifacts/release-model-input");
  assert.equal(freebsdSteps[freebsdDownloadIndex].with["skip-decompress"], true, "FreeBSD must never auto-extract the input artifact");
  assert.equal(freebsdSteps[freebsdDownloadIndex].with["digest-mismatch"], "error", "FreeBSD must fail closed on artifact digest mismatch");
  assert.equal(freebsdSteps[freebsdVmIndex].with.sync, "rsync");
  const freebsdScript = readFileSync(join(ROOT, "scripts", "freebsd-release.sh"), "utf8");
  const guestInstall = "node scripts/release-model-input.mjs install .artifacts/release-model-input";
  assert.ok(freebsdScript.includes(guestInstall));
  assert.ok(freebsdScript.indexOf(guestInstall) < freebsdScript.indexOf("npm run build:offline"));
  assert.ok(!freebsdScript.includes("hydrate:model-data"), "the FreeBSD guest must not fall back to remote hydration");

  const installer = readFileSync(join(ROOT, "scripts", "release-model-input.mjs"), "utf8");
  assert.match(installer, /entry\.isFile\(\)/);
  assert.match(installer, /assertExactFileSet\("raw input files"/);
  assert.match(installer, /raw input fingerprint mismatch/);
  assert.match(installer, /validateGeneratedModelData\(root\)/);
  assert.match(installer, /writeFileSync\(join\(dataDirectory, file\), content\)/);
});

test("workflow generates the authoritative matrix and parallel-builds one artifact per target", () => {
  assert.match(workflowText, /bun-targets\.mjs --matrix/);
  assert.match(workflowText, /fromJSON\(needs\.release-matrix\.outputs\.matrix\)/);
  assert.match(workflowText, /--platform '\$\{\{ matrix\.id \}\}'/);
  assert.match(
    workflowText,
    /github-release-target-\$\{\{ github\.sha \}\}-\$\{\{ matrix\.id \}\}/,
  );
  const releaseArtifactReferences = Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? [])
      .flatMap((step) => [step.with?.name, step.with?.pattern])
      .filter((value) => typeof value === "string" && value.startsWith("github-release-")),
  );
  assert.ok(releaseArtifactReferences.length > 0);
  // Attempt-less artifact names keep "re-run failed jobs" working: reused
  // successful jobs keep their attempt-1 artifacts, while re-run target jobs on
  // later attempts must resolve the same names. The terminal model-input upload
  // is the one exception to overwrite:true so the shared input stays immutable.
  for (const reference of releaseArtifactReferences) {
    assert.doesNotMatch(reference, /github\.run_attempt/);
  }
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      const isUpload = typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@");
      if (isUpload && typeof step.with?.name === "string" && step.with.name.startsWith("github-release-")) {
        const expectedOverwrite = step.with.name !== "github-release-model-input-${{ github.sha }}.json";
        assert.equal(step.with?.overwrite, expectedOverwrite, `unexpected overwrite policy: ${step.with.name}`);
      }
    }
  }
  assert.match(workflowText, /--prebuilt/);
  assert.match(workflowText, /-eq 14/);
  const nativeRunnerStep = workflow.jobs["build-target"].steps.find((step) => step.name === "Assert native build runner");
  assert.equal(nativeRunnerStep?.shell, "bash");
  assert.match(nativeRunnerStep?.run ?? "", /test "\$RUNNER_OS" = '\$\{\{ matrix\.runnerOs \}\}'/);
  assert.match(nativeRunnerStep?.run ?? "", /test "\$RUNNER_ARCH" = '\$\{\{ matrix\.runnerArch \}\}'/);
  const aggregateRun = workflow.jobs["aggregate-release-candidate"].steps.find((step) => step.run)?.run;
  assert.ok(aggregateRun.indexOf("-eq 14") < aggregateRun.indexOf("prepare-github-release.mjs"));
  assert.doesNotMatch(workflowText, /macos-13/);
  assert.match(workflowText, /macos-15-intel|bun-targets\.mjs --matrix/);

  const buildStep = workflow.jobs["build-target"].steps.find(
    (step) => step.name === "Build one canonical production target",
  );
  assert.equal(buildStep.env.NODE_ENV, "production");
  // A rerun build job must embed the same version as targets from earlier attempts.
  assert.match(buildStep.run, /"-xz\." \+ process\.env\.GITHUB_RUN_NUMBER \+ "\.1\.g" \+ process\.env\.GITHUB_SHA\.slice\(0, 8\)/);
  assert.doesNotMatch(buildStep.run, /RUN_ATTEMPT|run_attempt/);
  assert.match(
    buildStep.run,
    /args=\(--skip-install --skip-deps --skip-build --platform '\$\{\{ matrix\.id \}\}' --out "\$RUNNER_TEMP\/target" --distribution-version "\$version"\)/,
  );
  assert.match(
    buildStep.run,
    /if \[\[ '\$\{\{ matrix\.id \}\}' == windows-\* \]\]; then args\+\=\(--hydrate-target-deps\); fi/,
  );
  assert.match(
    buildStep.run,
    /if \[\[ '\$\{\{ matrix\.id \}\}' == \*-musl\* \]\]; then args\+\=\(--clipboard-musl-dir "\$RUNNER_TEMP\/clipboard-musl"\); fi/,
  );
  assert.match(buildStep.run, /--skip-deps/);
  assert.match(workflowText, /build-target:[\s\S]*- run: npm ci --ignore-scripts/);
});

test("each darwin target is cross-packaged on Linux and no mandatory job acquires a macOS runner", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-matrix-"));
  const output = join(dir, "output");
  try {
    const gitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    const matrixStep = workflow.jobs["release-matrix"].steps.find((step) => step.id === "targets");
    execFileSync("bash", ["-c", matrixStep.run], {
      cwd: ROOT,
      env: { ...process.env, GITHUB_SHA: gitSha, GITHUB_REPOSITORY: "xz-dev/pi", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push", GITHUB_OUTPUT: output },
    });
    const matrices = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => {
      const equals = line.indexOf("=");
      return [line.slice(0, equals), JSON.parse(line.slice(equals + 1)).include];
    }));
    const targetsFor = (job) => {
      const [, matrix] = /needs\.release-matrix\.outputs\.([\w-]+)/.exec(workflow.jobs[job].strategy.matrix);
      return matrices[matrix];
    };
    for (const id of ["darwin-arm64", "darwin-x64-baseline", "darwin-x64-modern"]) {
      const build = targetsFor("build-target").find((target) => target.id === id);
      assert.equal(build.runner, "ubuntu-24.04");
      assert.equal(build.runnerOs, "Linux");
      assert.equal(build.smokeInBuild, false, id + " must not claim a native smoke in its Linux build job");
      for (const job of ["accept-release-candidate", "update-release-candidate"]) {
        assert.ok(!targetsFor(job).some(({ target }) => target === id), id + " must not run in " + job);
      }
    }
    // The other targets keep their native acceptance and self-update jobs unchanged.
    const accepted = targetsFor("accept-release-candidate").map(({ target }) => target).sort();
    const updated = targetsFor("update-release-candidate").map(({ target }) => target).sort();
    assert.deepEqual(accepted, ["linux-arm64-gnu", "linux-arm64-musl", "linux-x64-gnu-baseline", "linux-x64-gnu-modern", "linux-x64-musl-baseline", "linux-x64-musl-modern", "windows-arm64", "windows-x64-baseline", "windows-x64-modern"]);
    assert.deepEqual(updated, accepted);
    for (const job of Object.values(workflow.jobs)) assert.doesNotMatch(String(job["runs-on"]), /macos/);
    const steps = workflow.jobs["build-target"].steps;
    const structural = steps.find((step) => step.run?.includes("scripts/verify-darwin-package.mjs"));
    assert.equal(structural.if, "startsWith(matrix.id, 'darwin-')");
    const zigbuild = steps.find((step) => step.name === "Install pinned cargo-zigbuild for darwin cross-packaging");
    assert.equal(zigbuild.if, "startsWith(matrix.id, 'darwin-')");
    assert.match(zigbuild.run, /cargo-zigbuild\/releases\/download\/v0\.25\.1\//);
    assert.match(zigbuild.run, /58b40e7992d49d967f0f024577d608524ef10dc125ea6edc5aa9ab5828c80ecd/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual macOS verification stays available on demand only", () => {
  const manual = parse(readFileSync(join(ROOT, ".github", "workflows", "macos-manual-verify.yml"), "utf8"));
  const triggers = manual.on ?? manual[true];
  assert.deepEqual(Object.keys(triggers), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(triggers.workflow_dispatch.inputs).sort(), ["previous_tag", "release_tag", "run_id"]);
  const verify = manual.jobs["verify-darwin"];
  assert.equal(verify["runs-on"], "$" + "{{" + " matrix.runner " + "}}" );
  const text = JSON.stringify(manual);
  assert.match(text, /smoke-binary-release\.mjs/);
  assert.match(text, /e2e-binary-self-update\.mjs/);
  assert.match(text, /PI_XZ_E2E_ALLOW_NO_OLD=0/);
});

test("acceptance matrix is generated from explicit per-target smoke descriptors", () => {
  const updateHarness = readFileSync(join(ROOT, "scripts", "e2e-binary-self-update.mjs"), "utf8");
  assert.match(updateHarness, /timeout = 60_000 \* \(target\.emulated \? EMULATED_SMOKE_SLOWDOWN : 1\)/);
  assert.match(workflowText, /bun-targets\.mjs --acceptance-matrix/);
  assert.match(workflowText, /fromJSON\(needs\.release-matrix\.outputs\.acceptance-matrix\)/);
  assert.match(workflowText, /fromJSON\(needs\.release-matrix\.outputs\.update-matrix\)/);
  assert.doesNotMatch(workflowText, /smoke-matrix/);
  assert.match(workflowText, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.match(workflowText, /matrix\.executor == 'native'/);
  assert.match(workflowText, /matrix\.executor == 'pinned-musl-container'/);
  assert.match(workflowText, /smoke-binary-release\.mjs/);
  assert.match(workflowText, /PI_XZ_VERIFY_TARGET/);
  assert.match(workflowText, /verify-github-release\.mjs all/);
  assert.match(workflowText, /smoke-bun-tui\.mjs/);
  assert.match(workflowText, /--network none[^\n]*-e NODE_ENV=production[^\n]*-e PI_OFFLINE=1[^\n]*-e PI_CODING_AGENT_DIR=\/tmp\/isolated-agent/);
  assert.doesNotMatch(workflowText, /smoke-unix-tui\.py/);
  assert.doesNotMatch(workflowText, /AppActivate|SendKeys|Docker allocated TTY|fabricated/);
  assert.match(workflowText, /e2e-binary-self-update\.mjs/);
  // The single-executable E2E serves manifest, SHA256SUMS, and the raw asset
  // from a local HTTP server and exercises `pi update --self` end to end.
  assert.match(updateHarness, /PI_XZ_RELEASE_BASE_URL/);
  assert.match(updateHarness, /manifestPayload/);
  assert.match(updateHarness, /update", "--self"\]/);
  assert.match(updateHarness, /update", "--clean"\]/);
  assert.match(updateHarness, /corrupt asset unexpectedly activated|corrupt update replaced the running executable/);
  assert.match(updateHarness, /update --clean did not remove the strict-version backup/);
  assert.match(updateHarness, /update --clean removed the running executable/);
  assert.match(updateHarness, /rmSync\(work, \{ recursive: true, force: true, maxRetries: 60, retryDelay: 500 \}\)/);
  assert.deepEqual(workflow.jobs["publish-release"].needs, ["update-release-candidate", "update-freebsd-release-candidate"]);
  assert.deepEqual(workflow.jobs["update-release-candidate"].needs, ["release-matrix", "attest-release-candidate"]);
  assert.equal(workflow.jobs["update-freebsd-release-candidate"].needs, "attest-release-candidate");
  assert.equal(workflow.jobs["attest-release-candidate"].needs, "acceptance-record");
  const publicationVerification = workflow.jobs["publish-release"].steps.find((step) => step.name === "Reverify signed Release subjects before publication");
  assert.match(publicationVerification.run, /gh attestation verify/);
  assert.match(publicationVerification.run, /--bundle "\$candidate\/attestation-subjects\.jsonl"/);
  assert.match(publicationVerification.run, /test "\$subject_count" -eq 40/);
  // The packaging verifier consumes a filename list, not the staged signed JSONL bundle.
  assert.ok(!workflow.jobs["publish-release"].steps.some((step) => step.run?.includes("verify-github-release.mjs all")));
  assert.equal(workflow.jobs["attest-release-candidate"].if, "github.ref == 'refs/heads/main'");
  for (const name of ["update-release-candidate", "update-freebsd-release-candidate", "publish-release"]) {
    const download = workflow.jobs[name].steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
    assert.equal(download.with.name, "github-release-attested-${{ github.sha }}");
  }
  assert.match(updateHarness, /manifest: manifestBytes/);
  assert.match(updateHarness, /attestation-subjects\.jsonl/);
  assert.match(updateHarness, /missing proof/);
  assert.match(updateHarness, /forged proof/);
  assert.match(updateHarness, /rewritten manifest and checksums/);
  assert.match(updateHarness, /"--force", "--mirror-url"/);
  assert.match(workflow.jobs["update-freebsd-release-candidate"].steps.at(-1).with.run, /e2e-binary-self-update\.mjs/);
});

test("a failed previous macOS ZIP download blocks the signed self-update job", () => {
  const scratch = mkdtempSync(join(tmpdir(), "release-old-zip-"));
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  const step = workflow.jobs["update-release-candidate"].steps.find((entry) => entry.name === "Update an extracted native bundle");
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash
while [[ "$1" != -o ]]; do shift; done
printf '%s\\n' "$3" > "$2"
exit "$CURL_STATUS"
`, { mode: 0o755 });
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [[ "$1" != scripts/e2e-binary-self-update.mjs ]]; then exec "$REAL_NODE" "$@"; fi
printf 'update ran; allow-no-old=%s\\n' "\${PI_XZ_E2E_ALLOW_NO_OLD:-0}"
`, { mode: 0o755 });
  const run = (target, curlStatus) => {
    const root = mkdtempSync(join(scratch, "case-"));
    const candidate = join(root, "pi-github-release");
    mkdirSync(candidate);
    writeFileSync(join(candidate, "release-manifest.json"), '{"distributionVersion":"1.7.0-xz.1.1.g12345678"}');
    const env = { ...process.env, ...step.env, PATH: `${bin}${delimiter}${process.env.PATH}`, REAL_NODE: process.execPath, RUNNER_TEMP: root, CURL_STATUS: String(curlStatus) };
    const result = spawnSync("bash", ["-c", step.run.replaceAll("${{ matrix.target }}", target)], { env, encoding: "utf8" });
    return { result, old: join(candidate, "old", `pi-${target}.zip`) };
  };
  try {
    for (const target of ["darwin-arm64", "darwin-x64-baseline", "darwin-x64-modern"]) {
      for (const transportFailure of [22, 56]) {
        const { result, old } = run(target, transportFailure);
        assert.equal(result.status, transportFailure, `${target} must fail when the real previous ZIP is unavailable`);
        assert.doesNotMatch(result.stdout, /update ran/);
        assert.equal(existsSync(old), false, "do not retain a partial baseline download");
      }
      const { result, old } = run(target, 0);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /update ran; allow-no-old=0/);
      assert.equal(readFileSync(old, "utf8").trim(), `https://github.com/xz-dev/pi/releases/latest/download/pi-${target}.zip`);
    }
    const { result } = run("linux-x64-gnu-modern", 22);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /update ran; allow-no-old=1/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("Linux archive smoke provisions a headless display without bypassing clipboard", () => {
  const smoke = readFileSync(join(ROOT, "scripts", "smoke-binary-release.mjs"), "utf8");
  const syncSteps = syncWorkflow.jobs["sync-main-with-squash-branches"].steps;
  const syncDisplay = syncSteps.find((step) => step.name === "Install test system dependencies");
  const syncSmoke = syncSteps.find((step) => step.name === "Smoke test host binary packaging path");
  assert.match(syncDisplay.run, /apt-get install -y .*xvfb libxcb1/);
  assert.equal(syncWorkflowText.match(/apt-get update/g).length, 1);
  assert.match(syncSmoke?.run ?? "", /Xvfb :99[^\n]*-nolisten tcp -ac/);
  assert.match(syncSmoke?.run ?? "", /test -S \/tmp\/\.X11-unix\/X99/);
  assert.match(syncSmoke?.run ?? "", /DISPLAY=:99 node scripts\/smoke-binary-release\.mjs/);

  const acceptSteps = workflow.jobs["accept-release-candidate"].steps;
  const displayInstall = acceptSteps.find((step) => step.name === "Install Linux smoke display");
  const nativeSmoke = acceptSteps.find((step) => step.name === "Execute final native archive");
  const muslSmoke = acceptSteps.find((step) => step.name === "Execute final archive in immutable native musl userspace");
  assert.equal(displayInstall?.if, "runner.os == 'Linux'");
  assert.match(displayInstall?.run ?? "", /apt-get install -y xvfb/);
  assert.match(nativeSmoke?.run ?? "", /if \[\[ "\$RUNNER_OS" == Linux \]\]/);
  assert.match(nativeSmoke?.run ?? "", /Xvfb :99[^\n]*-nolisten tcp -ac/);
  assert.match(nativeSmoke?.run ?? "", /export DISPLAY=:99/);
  assert.match(muslSmoke?.run ?? "", /Xvfb :99[^\n]*-nolisten tcp -ac/);
  assert.match(muslSmoke?.run ?? "", /-e DISPLAY=:99/);
  assert.match(muslSmoke?.run ?? "", /-v \/tmp\/\.X11-unix:\/tmp\/\.X11-unix:ro/);
  assert.match(smoke, /run\("clipboard", "bun"/);
  assert.match(smoke, /test-native-clipboard\.mjs/);
  const clipboardProbe = readFileSync(join(ROOT, "scripts", "test-native-clipboard.mjs"), "utf8");
  assert.match(clipboardProbe, /await helper\.getText\(\)/);
  assert.match(clipboardProbe, /await helper\.getImage\(\)/);
  const prepare = acceptSteps.find((step) => step.name === "Prepare hash-pinned musl XCB test libraries");
  assert.equal(prepare?.if, "matrix.executor == 'pinned-musl-container'");
  assert.match(prepare?.run ?? "", /prepare-musl-smoke\.mjs/);
  assert.match(muslSmoke?.run ?? "", /-e LD_LIBRARY_PATH=\/musl-libraries\/usr\/lib/);
  assert.match(muslSmoke?.run ?? "", /musl-libraries:\/musl-libraries:ro/);
  assert.match(muslSmoke?.run ?? "", /-e GITHUB_SHA/);
  const tuiCommand = muslSmoke.run.split("\n").find((line) => line.includes("bun scripts/smoke-bun-tui.mjs"));
  const pull = muslSmoke.run.indexOf('docker pull "$PI_XZ_CONTAINER_IMAGE"');
  assert.ok(pull >= 0 && pull < muslSmoke.run.indexOf(tuiCommand), "pull the pinned image before timing the TUI");
  assert.equal(muslSmoke.env.PI_XZ_CONTAINER_IMAGE, "${{ matrix.containerImage }}");
  assert.match(tuiCommand, /20s docker run --pull=never .*"\$PI_XZ_CONTAINER_IMAGE" bun scripts\/smoke-bun-tui\.mjs/);
  assert.doesNotMatch(tuiCommand, /LD_LIBRARY_PATH|musl-libraries/);
  assert.match(tuiCommand, /--network none/);
  assert.equal(syncSteps.find((step) => step.name === "Test release packaging scripts")?.run, "npm run test:scripts");
  assert.doesNotMatch(`${syncWorkflowText}\n${workflowText}\n${smoke}`, /skip[-_]clipboard|PI_XZ_SKIP_CLIPBOARD/i);
});

test("smoke failure diagnostics upload as a separate always-artifact outside acceptance", () => {
  const acceptSteps = workflow.jobs["accept-release-candidate"].steps;
  const diagnosticsUpload = acceptSteps.find(
    (step) => typeof step.with?.name === "string" && step.with.name.startsWith("smoke-diagnostics-"),
  );
  assert.ok(diagnosticsUpload, "accept-release-candidate must upload a smoke-diagnostics artifact");
  assert.equal(diagnosticsUpload.if, "always()");
  assert.match(diagnosticsUpload.with.name, /^smoke-diagnostics-\$\{\{ github\.sha \}\}-\$\{\{ matrix\.target \}\}$/);
  assert.doesNotMatch(diagnosticsUpload.with.name, /^github-release-/);
  assert.match(diagnosticsUpload.with.path, /smoke-record\/\$\{\{ matrix\.target \}\}\.json\.diagnostics/);
  assert.equal(diagnosticsUpload.with["if-no-files-found"], "ignore");
  assert.equal(diagnosticsUpload.with.overwrite, true);
  // Diagnostics never enter acceptance aggregation, the public release staging,
  // or the attested subjects: the aggregation download pattern only matches
  // github-release-smoke-*, and attest subjects are fixed.
  const aggregationDownload = workflow.jobs["acceptance-record"].steps.find((step) => step.uses?.startsWith("actions/download-artifact@") && step.with?.pattern);
  assert.match(aggregationDownload.with.pattern, /^github-release-smoke-/);
  // No other job downloads or references the diagnostics artifact.
  const downstream = ["acceptance-record", "attest-release-candidate", "update-release-candidate", "update-freebsd-release-candidate", "publish-release"];
  for (const name of downstream) {
    const text = JSON.stringify(workflow.jobs[name]);
    assert.equal(text.includes("smoke-diagnostics"), false, `${name} must not reference smoke-diagnostics`);
  }
  const attestIndex = workflowText.indexOf("Attest exact Release subjects");
  const verifyIndex = workflowText.indexOf("Stage and verify public attestation bundle");
  assert.doesNotMatch(workflowText.slice(attestIndex, verifyIndex), /diagnostics/);
});

test("native smoke requires the Node V8 compile cache or fallback Bun bytecode", () => {
  const smoke = readFileSync(join(ROOT, "scripts", "smoke-binary-release.mjs"), "utf8");
  assert.match(smoke, /nodeDistribution \? !hasV8CompileCache : !bytecode\.stderr/);
  assert.match(smoke, /Node distribution did not populate its V8 compile cache/);
  assert.match(smoke, /run\("bytecode", executable/);
  assert.match(smoke, /BUN_JSC_verboseDiskCache: "1"/);
  assert.match(smoke, /\[Disk Cache\] Cache hit for sourceCode/);
  assert.match(smoke, /did not load its entrypoint from embedded bytecode/);
});

test("only native smoke and test harnesses install host Bun", () => {
  const setup = (job) => job.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
  const build = workflow.jobs["build-target"];
  const accept = workflow.jobs["accept-release-candidate"];
  assert.equal(setup(workflow.jobs["build-android"]), undefined);
  assert.equal(setup(build).if, "matrix.smokeInBuild");
  assert.ok(build.steps.indexOf(setup(build)) > build.steps.findIndex((step) => step.id === "build"));
  assert.equal(setup(accept).if, "matrix.executor == 'native'");
  const version = setup(accept).with["bun-version"];
  for (const job of [build, workflow.jobs["validate-source"], syncWorkflow.jobs["sync-main-with-squash-branches"]]) {
    assert.equal(setup(job).with["bun-version"], version);
  }
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const script = readFileSync(join(ROOT, "scripts", "freebsd-release.sh"), "utf8");
  assert.ok(script.includes(`https://github.com/oven-sh/bun/releases/download/bun-v${version}/$bun_asset.zip`));
});

test("Windows ConPTY uses Bun's native Terminal implementation", () => {
  const smoke = readFileSync(join(ROOT, "scripts", "smoke-binary-release.mjs"), "utf8");
  const harness = readFileSync(join(ROOT, "scripts", "smoke-bun-tui.mjs"), "utf8");
  assert.match(workflowText, /bun-version: ["']?\d+\.\d+\.\d+/);
  assert.doesNotMatch(workflowText, /bun-version: ["']?latest/);
  assert.match(smoke, /platform\(\) === "win32" \? "tui-pseudoconsole" : "tui-pseudoterminal"/);
  assert.match(smoke, /"bun", \[join\(process\.cwd\(\), "scripts", "smoke-bun-tui\.mjs"\), executable\]/);
  assert.doesNotMatch(smoke, /smoke-windows-tui\.ps1/);
  assert.match(harness, /process\.platform === "win32" \? "Bun\.Terminal ConPTY" : "Bun\.Terminal PTY"/);
  assert.match(harness, /cwd: dirname\(executable\)/);
  assert.match(harness, /Promise\.all\(\[child\.exited, terminalClosure\.promise\]\)/);
  assert.match(harness, /__PI_STARTUP_BENCHMARK_COMPLETE__/);
  assert.match(harness, /decoder\.decode\(data, \{ stream: true \}\)/);
  assert.match(harness, /diagnosticTailLength = 512/);
  assert.match(harness, /slice\(-diagnosticTailLength\)/);
  assert.match(harness, /lastStage=\$\{lastBenchmarkStage\}/);
  assert.match(harness, /tail=\$\{JSON\.stringify\(diagnosticTail\)\}/);
  assert.doesNotMatch(harness, /outputText/);
  assert.match(harness, /!benchmarkCompleted/);
  assert.doesNotMatch(harness, /onExit\(/);
  assert.match(harness, /terminalClosed: true/);
  assert.match(harness, /if \(!startupBenchmark\)/);
});

test("stages upstream musl helpers with provenance and retains Bun fallback flags", () => {
  assert.match(workflowText, /build-musl-clipboard\.sh/);
  assert.match(workflowText, /--clipboard-musl-dir/);
  assert.match(workflowText, /bun-version: ["']?\d+\.\d+\.\d+/);
  assert.match(workflowText, /NODE_ENV: production/);
  const builder = readFileSync(join(ROOT, "scripts", "build-musl-clipboard.sh"), "utf8");
  assert.doesNotMatch(builder, /curl|apk add --no-cache|apk update/);
  assert.match(builder, /node "\$ROOT\/scripts\/lib\/musl-provenance\.mjs"/);
  const provenance = readFileSync(join(ROOT, "scripts", "lib", "musl-provenance.mjs"), "utf8");
  assert.match(provenance, /method: "upstream-prebuilt"/);
  assert.match(provenance, /copyFileSync\(join\(repoRoot, provenance\.source\.path\), helper\)/);
  const libraries = readFileSync(join(ROOT, "scripts", "prepare-musl-smoke.mjs"), "utf8");
  assert.match(libraries, /APK digest mismatch/);
  assert.match(libraries, /musl library digest mismatch/);
  const packager = readFileSync(join(ROOT, "scripts", "build-binaries.sh"), "utf8");
  assert.match(packager, /--hydrate-target-deps/);
  assert.match(packager, /bun-targets\.mjs --build-flags/);
  // The release artifact is the raw `pi-<target>` executable; no archives are
  // produced, so no zip/7z/normalize tooling remains in the packager.
  assert.doesNotMatch(packager, /7z |normalize-windows-zip|zip -q|cygpath -w/);
  // macOS runners ship bash 3.2 without mapfile; keep flag reading portable.
  assert.doesNotMatch(packager, /^\s*mapfile\s/m);
  assert.match(packager, /verify-musl-provenance\.mjs/);
  assert.match(packager, /clipboard-native-provenance\.json/);
});

test("publication attests final subjects before draft publication and keeps audit list separate", () => {
  const publisher = readFileSync(
    join(ROOT, "scripts", "publish-github-release.mjs"),
    "utf8",
  );
  const attestIndex = workflowText.indexOf("Attest exact Release subjects");
  const verifyIndex = workflowText.indexOf(
    "Stage and verify public attestation bundle",
  );
  const publishIndex = workflowText.indexOf("Publish immutable GitHub Release");
  assert.ok(
    attestIndex >= 0 && attestIndex < verifyIndex && verifyIndex < publishIndex,
  );
  assert.match(workflowText, /actions\/attest-build-provenance@[0-9a-f]{40}/);
  for (const subject of [
    "pi-*.zip",
    "release-manifest.json",
    "binary-acceptance.json",
    "THIRD_PARTY_NOTICES.md",
    "SHA256SUMS",
  ]) {
    assert.ok(
      workflowText.includes(subject),
      `missing attestation subject ${subject}`,
    );
  }
  const attestationBlock = workflowText.slice(attestIndex, verifyIndex);
  assert.doesNotMatch(attestationBlock, /attestation-subjects\.jsonl/);
  assert.match(workflowText, /steps\.attest\.outputs\.bundle-path/);
  assert.match(workflowText, /cp "\$BUNDLE_PATH" "\$bundle"/);
  assert.match(workflowText, /cp "\$bundle" "\$subjects"/);
  assert.match(workflowText, /GH_CONFIG_DIR="\$empty_gh_config" GH_TOKEN= GITHUB_TOKEN=/);
  assert.doesNotMatch(workflowText, /mapfile|readarray/);
  assert.match(workflowText, /while IFS= read -r subject/);
  assert.match(workflowText, /test "\$subject_count" -eq 40/);
  assert.match(workflowText, /gh attestation verify/);
  assert.match(workflowText, /--bundle "\$bundle"/);
  assert.match(workflowText, /--source-digest "\$GITHUB_SHA"/);
  assert.match(publisher, /\.\.\.subjectPaths, subjectsPath/);
});

test("publisher stages a resumable immutable draft and rechecks main before final latest decision", () => {
  const publisher = readFileSync(
    join(ROOT, "scripts", "publish-github-release.mjs"),
    "utf8",
  );
  assert.match(publisher, /draft: true/);
  assert.match(publisher, /allowSubset: true/);
  assert.match(publisher, /Existing published Release.*incomplete asset set/);
  assert.match(publisher, /Existing Release asset.*sha256 mismatch/);
  assert.match(publisher, /uploadMissingAssets/);
  assert.match(publisher, /make_latest: makeLatest \? "true" : "false"/);
  assert.ok(
    publisher.indexOf("mainBranchSha(api, token)") <
      publisher.indexOf("publishDraft(api, token"),
  );
  assert.doesNotMatch(publisher, /clobber|DELETE/);
});

test("published Releases update the isolated Scoop bucket branch", () => {
  // The scoop update is a downstream consumer of the published Release, not
  // part of the verification pipeline: a scoop push failure after the
  // immutable publication must not paint the Release run red, so the
  // publish-release job ends at the publication itself.
  const publishSteps = workflow.jobs["publish-release"].steps;
  assert.ok(publishSteps.some((step) => step.name === "Publish immutable GitHub Release"));
  assert.ok(!publishSteps.some((step) => step.name === "Update Scoop bucket branch"));

  // The dedicated workflow reruns after a successful main Release run and is
  // manually dispatchable as the repair path. It always syncs the bucket to
  // the latest published Release, which is the only version scoop serves.
  const trigger = scoopWorkflow.on ?? scoopWorkflow[true];
  assert.deepEqual(trigger.workflow_run.workflows, ["Publish GitHub Release"]);
  assert.deepEqual(trigger.workflow_run.types, ["completed"]);
  assert.deepEqual(trigger.workflow_run.branches, ["main"]);
  assert.ok("workflow_dispatch" in trigger);
  const job = scoopWorkflow.jobs.scoop;
  assert.match(job.if, /workflow_run\.conclusion == 'success'/);
  assert.match(job.if, /workflow_run\.head_branch == 'main'/);
  assert.match(job.if, /workflow_dispatch/);
  assert.equal(job.permissions.contents, "write");
  const steps = job.steps;
  const downloadIndex = steps.findIndex((step) => step.name === "Download the latest Release manifest");
  const scoopIndex = steps.findIndex((step) => step.name === "Update Scoop bucket branch");
  assert.ok(downloadIndex >= 0 && scoopIndex > downloadIndex);
  assert.match(steps[downloadIndex].run, /releases\/latest\/download\/release-manifest\.json/);
  assert.match(steps[scoopIndex].run, /bash scripts\/publish-scoop-bucket\.sh/);
  assert.deepEqual(steps[scoopIndex].env, { GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
  const publisher = readFileSync(join(ROOT, "scripts", "publish-scoop-bucket.sh"), "utf8");
  assert.match(publisher, /manifest_commit=.*require\(process\.argv\[1\]\)\.commit/);
  assert.match(publisher, /current_main=.*ls-remote "\$remote" refs\/heads\/main/);
  assert.match(publisher, /Scoop bucket update skipped for historical Release/);
  assert.match(publisher, /ls-remote --exit-code --heads origin scoop/);
  assert.match(publisher, /fetch -q --depth=1 origin scoop/);
  assert.match(publisher, /checkout -q --orphan scoop/);
  assert.match(publisher, /find "\$work"[^\n]*! -name \.git[^\n]*rm -rf/);
  assert.match(publisher, /git -C "\$work" add -A/);
  assert.match(publisher, /git -C "\$work" config commit\.gpgsign false/);
  assert.match(publisher, /push origin HEAD:scoop/);
  assert.doesNotMatch(publisher, /--force/);
});

test("upstream sync smoke packages and executes only the hydrated Linux host target", () => {
  const syncSteps = syncWorkflow.jobs["sync-main-with-squash-branches"].steps;
  assert.match(
    syncSteps.find((step) => step.name === "Setup Bun").uses,
    /oven-sh\/setup-bun@[0-9a-f]{40}/,
  );
  const smokeStep = syncSteps.find(
    (step) => step.name === "Smoke test host binary packaging path",
  );
  assert.ok(smokeStep, "host packaging smoke step must exist");
  assert.match(smokeStep.run, /rebuilt_sha=\$\(git rev-parse HEAD\)/);
  assert.match(smokeStep.run, /REBUILT_SHA="\$rebuilt_sha"[\s\S]*process\.env\.REBUILT_SHA\.slice\(0, 8\)/);
  assert.match(smokeStep.run, /"-xz\." \+ process\.env\.GITHUB_RUN_NUMBER \+ "\.1\.g"/);
  assert.doesNotMatch(smokeStep.run, /RUN_ATTEMPT|run_attempt/);
  assert.doesNotMatch(smokeStep.run, /process\.env\.GITHUB_SHA/);
  const rustTarget = syncSteps.find((step) => step.name === "Install the host smoke musl Rust target");
  assert.match(rustTarget?.run ?? "", /--portable-rust-target linux-x64-gnu-modern/);
  assert.ok(syncSteps.indexOf(rustTarget) < syncSteps.indexOf(smokeStep));
  assert.match(smokeStep.run, /scripts\/build-binaries\.sh/);
  for (const argument of [
    "--skip-install",
    "--skip-deps",
    "--skip-build",
    "--platform linux-x64-gnu-modern",
    '--out "$release_dir"',
    '--distribution-version "$version"',
  ]) {
    assert.ok(smokeStep.run.includes(argument), `missing sync packaging argument: ${argument}`);
  }
  assert.equal((smokeStep.run.match(/--platform /g) ?? []).length, 1);
  assert.match(smokeStep.run, /executable="\$release_dir\/pi-linux-x64-gnu-modern"/);
  assert.match(smokeStep.run, /test -s "\$executable"/);
  assert.match(
    smokeStep.run,
    /smoke-binary-release\.mjs[\s\S]*"\$executable"[\s\S]*linux-x64-gnu-modern[\s\S]*"\$version"/,
  );
  assert.doesNotMatch(smokeStep.run, /npm (ci|install)/);
  assert.doesNotMatch(syncWorkflowText, /prepare-github-release\.mjs/);
  assert.doesNotMatch(syncWorkflowText, /verify-github-release\.mjs local/);
});

test("smoke harness consumes the raw executable and materializes its resource cache", () => {
  const smoke = readFileSync(join(ROOT, "scripts", "smoke-binary-release.mjs"), "utf8");
  assert.match(smoke, /copyFileSync\(asset, executable\)/);
  assert.match(smoke, /PI_XZ_TUI_PASTE_PROBE/);
  assert.match(smoke, /pi-resources-\$\{userInfo\(\)\.uid\}/);
  assert.doesNotMatch(smoke, /unzip|Expand-Archive|extracted|target\.wrapper|usage-claim|win32-filesystem-snapshot/);
});

test("publish smoke runs codemode against the compiled binary from an empty directory", () => {
  const smoke = readFileSync(join(ROOT, "scripts", "smoke-binary-release.mjs"), "utf8");
  assert.match(smoke, /smoke-test-codemode-binary\.mjs/);
  assert.match(smoke, /codemode-cwd/);
  assert.match(readFileSync(join(ROOT, "scripts", "lib", "bun-targets.mjs"), "utf8"), /"codemode"/);
  assert.match(readFileSync(join(ROOT, "scripts", "rebuild-from-inputs.sh"), "utf8"), /\n\tcodemode-standalone-worker\n/);
  assert.match(syncWorkflowText, /patch\/codemode-standalone-worker/);
});

test("FreeBSD guest verifies the exact checked-out commit with Git", () => {
  const job = workflow.jobs["build-freebsd"];
  const vmStep = job.steps.find((step) => step.name === "Build and accept FreeBSD");
  assert.equal(vmStep.with.release, "15.1");
  assert.equal(vmStep.with.arch, "${{ matrix.arch }}");
  assert.deepEqual(job.strategy.matrix.include.map(({ target, arch }) => [target, arch]), [["freebsd-x64", "x86_64"], ["freebsd-arm64", "aarch64"]]);
  // Release tooling runs git rev-parse HEAD inside the guest; it needs Git and must trust the runner-owned checkout.
  assert.match(vmStep.with.prepare, /\bgit-lite\b/);
  assert.match(vmStep.with.run, /git config --global --add safe\.directory "\$PWD" && .*bash scripts\/freebsd-release\.sh/);
});

test("FreeBSD release verifies the pinned HTTPS git dependency before npm 12 root authorization", () => {
  const script = readFileSync(join(ROOT, "scripts", "freebsd-release.sh"), "utf8");
  const npmCi = "npm ci --ignore-scripts --include=dev --allow-git=root";
  assert.ok(script.includes(npmCi));
  assert.doesNotMatch(script, /allow-git=(?:all|none)/);
  assert.doesNotMatch(script, /npm config set|npm_config_allow_git/);
  const validation = script.match(/node --input-type=module - <<'NODE'\n([\s\S]*?)\nNODE\n/);
  assert.ok(validation, "freebsd-release.sh must validate git dependency sources inline");
  assert.ok(script.indexOf(validation[0]) < script.indexOf(npmCi), "git validation must run before npm ci");

  const dir = mkdtempSync(join(tmpdir(), "freebsd-npm-git-"));
  try {
    const sha = "978c7200512945b0ef9f1e3ef8a8980e07e77021";
    const goodPackages = () => ({
      "packages/ai": {
        dependencies: {
          "@xz-dev/ai-transport": `git+https://github.com/xz-dev/pi-extension-utils.git#${sha}`,
        },
      },
      "node_modules/@xz-dev/ai-transport": {
        resolved: `git+ssh://git@github.com/xz-dev/pi-extension-utils.git#${sha}`,
        integrity: "sha512-test",
      },
    });
    const check = (packages) => {
      writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
      return spawnSync(process.execPath, ["--input-type=module", "-"], {
        cwd: dir,
        input: validation[1],
        encoding: "utf8",
      });
    };
    const rejects = (packages, message) => assert.notEqual(check(packages).status, 0, message);
    assert.equal(check(goodPackages()).status, 0, "pinned HTTPS SHA and matching lock resolution must pass");

    const sshSpec = goodPackages();
    sshSpec["packages/ai"].dependencies["@xz-dev/ai-transport"] =
      `git+ssh://git@github.com/xz-dev/pi-extension-utils.git#${sha}`;
    rejects(sshSpec, "manifest git dependency must be HTTPS");

    const unpinned = goodPackages();
    unpinned["packages/ai"].dependencies["@xz-dev/ai-transport"] =
      "git+https://github.com/xz-dev/pi-extension-utils.git#main";
    rejects(unpinned, "manifest git dependency must use a full 40-hex SHA");

    const extra = goodPackages();
    extra["packages/other"] = {
      dependencies: { "@other/pkg": `git+https://github.com/other/repo.git#${sha}` },
    };
    extra["node_modules/@other/pkg"] = {
      resolved: `git+https://github.com/other/repo.git#${sha}`,
      integrity: "sha512-test",
    };
    rejects(extra, "a second git dependency must be rejected");

    const mismatched = goodPackages();
    mismatched["node_modules/@xz-dev/ai-transport"].resolved =
      `git+https://github.com/xz-dev/pi-extension-utils.git#${"0".repeat(40)}`;
    rejects(mismatched, "lock resolution must match the pinned SHA");

    const unsigned = goodPackages();
    delete unsigned["node_modules/@xz-dev/ai-transport"].integrity;
    rejects(unsigned, "the git lock entry must retain its integrity checksum");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("combined system-node verification, chmod hygiene, and Android 4-arch job stay enforced", () => {
  assert.doesNotMatch(workflowText, /chmod \+x ".*pi-\*$/m, "blanket chmod +x must not hit .zip archives");
  const sysnodeStep = workflow.jobs["build-target"].steps.find((step) => step.name === "Verify system-node variant in the same run");
  assert.ok(sysnodeStep, "build-target must verify system-node variant in the same run");
  assert.match(sysnodeStep.run, /unset PI_NO_PROCESS_OWNERSHIP/);
  assert.doesNotMatch(sysnodeStep.run, /smokeInBuild/);
  assert.match(sysnodeStep.run, /node scripts\/smoke-system-node\.mjs '\$\{\{ matrix\.id \}\}' "\$root" "\$RELEASE_VERSION"/);
  const freebsdScript = readFileSync(join(ROOT, "scripts", "freebsd-release.sh"), "utf8");
  assert.match(freebsdScript, /system-node\.zip/);
  assert.match(freebsdScript, /unset PI_NO_PROCESS_OWNERSHIP/);
  assert.match(freebsdScript, /node scripts\/smoke-system-node\.mjs "\$target" "\$sysnode_root" "\$version"/);
  const androidJob = workflow.jobs["build-android"];
  assert.ok(androidJob, "build-android job must be defined");
  assert.deepEqual(androidJob.permissions, { contents: "read" });
  assert.doesNotMatch(JSON.stringify(androidJob), /PI_NO_PROCESS_OWNERSHIP=1/);
  const ids = androidJob.strategy.matrix.include.map((entry) => entry.id);
  assert.deepEqual(ids, ["android-arm64", "android-arm", "android-x64", "android-x86"]);
  const androidBuild = androidJob.steps.find((step) => step.name === "Build and check Android bundled and system-node variants together");
  assert.ok(androidBuild, "build-android must build and check both variants together");
  assert.match(androidBuild.run, /NOT RUN/);
});

test("system-node smoke runs on the native build even without bundled smoke", { skip: process.platform !== "linux" && process.platform !== "win32" }, (t) => {
  const work = mkdtempSync(join(tmpdir(), "system-node smoke-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const app = join(work, "app");
  mkdirSync(join(app, "dist/bundle"), { recursive: true });
  writeFileSync(join(app, "dist/bundle/cli.js"), `
    if (process.argv[2] === "--version") console.log("1.2.3");
    else if (process.argv[2] === "--help" && process.env.PI_OFFLINE === "1" && !process.env.PI_NO_PROCESS_OWNERSHIP) console.log("Usage: pi");
    else process.exit(1);
  `);
  const windows = process.platform === "win32";
  const os = windows ? "windows" : "linux";
  const id = `${os}-${process.arch}${windows ? "" : "-gnu"}${process.arch === "x64" ? "-modern" : ""}`;
  const archive = writeSystemNodeVariant(app, { id, os }, work);
  mkdirSync(join(work, "empty"));
  if (windows) execFileSync(join(process.env.SystemRoot, "System32/tar.exe"), ["-xf", archive, "-C", work]);
  else execFileSync("unzip", ["-q", archive, "-d", work]);
  const probe = (target, version) => spawnSync(process.execPath, [join(ROOT, "scripts/smoke-system-node.mjs"), target, join(work, `pi-${id}-system-node`), version], { encoding: "utf8" });
  const ok = probe(id, "1.2.3");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /empty-PATH exit=127, PATH-node --version=1\.2\.3/);
  assert.notEqual(probe(id, "wrong").status, 0);
  // A working version shortcut cannot prove that the owner-backed CLI starts.
  const cli = join(work, `pi-${id}-system-node`, "app/dist/bundle/cli.js");
  writeFileSync(cli, 'console.log("1.2.3");');
  assert.notEqual(probe(id, "1.2.3").status, 0);
  writeFileSync(cli, 'if (process.argv[2] === "--help") process.exit(19); console.log("1.2.3");');
  assert.match(probe(id, "1.2.3").stderr, /--help exit 19/);
  for (const target of ["darwin-arm64", "linux-arm64-musl"]) assert.match(probe(target, "wrong").stdout, /runtime not_run/);
});

test("portable linux-gnu build installs musl Rust target, ELF tools, and runs Alpine/nsswitch acceptance", () => {
  const buildSteps = workflow.jobs["build-target"].steps;
  const rustStep = buildSteps.find((s) => s.name === "Install the canonical target's Rust standard library");
  assert.match(rustStep?.run ?? "", /--portable-rust-target/);
  const elfStep = buildSteps.find((s) => s.name === "Install portable Linux ELF tools");
  assert.equal(elfStep?.if, "startsWith(matrix.id, 'linux-')");
  const acceptSteps = workflow.jobs["accept-release-candidate"].steps;
  const glibcStep = acceptSteps.find((s) => s.name?.includes("portable linux-gnu"));
  assert.ok(glibcStep, "accept-release-candidate must verify portable linux-gnu on Alpine");
  assert.equal(glibcStep.if, "startsWith(matrix.target, 'linux-') && contains(matrix.target, '-gnu')");
  assert.match(glibcStep.run, /gcompat/);
  assert.match(glibcStep.run, /smoke-glibc-portable\.mjs/);
  assert.match(glibcStep.run, /nsswitch\.conf/);
});
