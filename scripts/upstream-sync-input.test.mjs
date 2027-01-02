import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { after, test } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/upstream-sync.yml", import.meta.url), "utf8");
const start = workflow.indexOf('          upstream_sha="$(git rev-parse upstream/main)"');
const end = workflow.indexOf("          git fetch origin", start);
assert(start >= 0 && end > start);
const selection = workflow.slice(start, end).replace(/^ {10}/gm, "");
const cwd = mkdtempSync(`${process.env.TMPDIR || "/var/tmp"}/pi-sync-input-test-`);
after(() => rmSync(cwd, { recursive: true, force: true }));
const env = {
	PATH: process.env.PATH,
	HOME: cwd,
	USERPROFILE: cwd,
	PI_CODING_AGENT_DIR: cwd,
	PI_OFFLINE: "1",
	GIT_AUTHOR_NAME: "Fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "Fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const git = (args, input) => execFileSync("git", args, { cwd, env, encoding: "utf8", input }).trim();
git(["init", "--quiet"]);
const tree = git(["mktree"], "");
const first = git(["-c", "commit.gpgsign=false", "commit-tree", tree, "-m", "first"]);
const latest = git(["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", first, "-m", "latest"]);
const unrelated = git(["-c", "commit.gpgsign=false", "commit-tree", tree, "-m", "unrelated"]);
git(["update-ref", "refs/remotes/upstream/main", latest]);
const select = (requested) => spawnSync("bash", ["-ceu", `${selection}\nprintf '%s\\n' "$upstream_sha"`], {
	cwd,
	env: { ...env, REQUESTED_UPSTREAM_SHA: requested },
	encoding: "utf8",
});

test("scheduled/default sync selects fetched latest", () => {
	const result = select("");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout.trim(), latest);
});

test("manual sync can replay an exact verified upstream ancestor", () => {
	const result = select(first);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout.trim(), first);
});

test("manual sync rejects malformed, unknown and unrelated commits", () => {
	for (const requested of ["main", first.slice(0, 8), first.toUpperCase(), "$(exit 0)", "f".repeat(40), unrelated]) {
		assert.notEqual(select(requested).status, 0, requested);
	}
});

test("workflow fetch and explicit replay vector include every declared patch exactly once", () => {
	const driver = readFileSync(new URL("./rebuild-from-inputs.sh", import.meta.url), "utf8");
	const order = driver.match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	const fetched = [...workflow.matchAll(/\+refs\/heads\/patch\/([^:]+):refs\/remotes\/origin\/patch\/([^\s]+)/g)];
	for (const match of fetched) assert.equal(match[1], match[2]);
	const supplied = [...workflow.match(/          for ref in \\\n([\s\S]*?)          ; do/)[1].matchAll(/^\s+([\w-]+) \\$/gm)].map(match => match[1]);
	assert.deepEqual(fetched.map(match => match[1]).sort(), [...order].sort());
	assert.deepEqual(supplied.sort(), [...order].sort());
	assert.deepEqual(order.slice(-3), ["xai-grok5-sse-request", "audit-ws-minimatch", "output-budget"]);
	assert.equal(order[order.indexOf("node-extension-runtime") + 1], "concurrent-session-branches");
	assert.equal(order[order.indexOf("concurrent-session-branches") + 1], "tui-native-o3");
	assert.equal(order[order.indexOf("tui-native-o3") + 1], "explicit-background-tool-mode");
	assert.equal(order[order.indexOf("explicit-background-tool-mode") + 1], "align-ws-pin");
	assert.equal(order[order.indexOf("align-ws-pin") + 1], "shared-transport-subpaths");
	assert.equal(order[order.indexOf("request-compression") + 1], "shared-transport");
	assert.equal(order[order.indexOf("shared-transport") + 1], "llama-compression-probe");
	assert.equal(order[order.indexOf("llama-compression-probe") + 1], "radius-intro-quit");
	assert.equal(order[order.indexOf("tui-unconsumed-input") + 1], "p4-mac-xcode-26");
	assert.match(workflow, /rebuild_args\+=\(--patch "\$ref=\$\(git rev-parse "origin\/patch\/\$ref"\)"\)/);
});

test("manual input is environment data", () => {
	assert.match(workflow, /REQUESTED_UPSTREAM_SHA: \$\{\{ inputs\.upstream_sha \}\}/);
});
