import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "rebuild-from-inputs.sh");

// Disposable fixture repo input vector (rebuilt per test run; SHAs are
// resolved dynamically, so the fixture never depends on recorded object ids).
// Replay contract: each input's own commits are cherry-picked, keeping the
// original author. Chain descendants (common → model, common → seam → mte →
// esc here) replay only the predecessor-relative commits and must keep the
// predecessor patch tip in their ancestry.
function buildFixture() {
	const dir = mkdtempSync(join(tmpdir(), "replay-fixture-"));
	const run = (cmd) =>
		execSync(cmd, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	run("git init -q -b upstream-main .");
	run("git config user.name t");
	run("git config user.email t@invalid");
	run("git config commit.gpgsign false");
	const commit = (msg) => {
		run(`git commit -q --allow-empty -m ${JSON.stringify(msg)}`);
		return run("git rev-parse HEAD").trim();
	};
	const file = (name, content, msg, branch, from = "upstream-main") => {
		if (branch) run(`git checkout -q -B ${branch} ${from}`);
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), content);
		execFileSync("git", ["add", "--", name], { cwd: dir });
		return commit(msg);
	};
	execFileSync("bash", ["-c", "printf 'base\\n' > f.txt && git add f.txt"], { cwd: dir });
	const upstream = commit("base");
	// ci branch: the replay helpers plus ci.txt, and an f.txt edit so the
	// conflict fixture patch conflicts with it deterministically.
	run("git checkout -q -B ci upstream-main");
	mkdirSync(join(dir, "scripts"), { recursive: true });
	writeFileSync(join(dir, "scripts", "rebuild-from-inputs.sh"), readFileSync(SCRIPT));
	execFileSync("bash", ["-c", "printf 'ci\\n' > ci.txt && printf 'ci-edited\\n' > f.txt && git add scripts ci.txt f.txt"], { cwd: dir });
	run("git commit -q -m ci-content");
	const ciSha = run("git rev-parse HEAD").trim();
	const common = file("shutdown-contract.txt", "permanent admission\n", "shared shutdown contract", "patch/session-shutdown-contract");
	const aaa = file("aaa.txt", "aaa\n", "aaa", "patch/model-refresh", "patch/session-shutdown-contract");
	const seam = file("seam.txt", "seam\n", "seam", "patch/agent-run-failure-seam", "patch/session-shutdown-contract");
	const mte = file("mte.txt", "mte\n", "mte", "patch/managed-tool-executions", "patch/agent-run-failure-seam");
	const esc = file("esc.txt", "esc\n", "esc", "patch/esc-abort", "patch/managed-tool-executions");
	// Conflict fixture: touches f.txt which ci already edited.
	const conf = file("f.txt", "base\nconflict\n", "conf", "patch/ws-cached-empty-delta");
	// Changelog offender fixture.
	const offender = (() => {
		run("git checkout -q -B patch/quarantine-auth-storage-flake upstream-main");
		mkdirSync(join(dir, "packages", "coding-agent"), { recursive: true });
		writeFileSync(join(dir, "packages", "coding-agent", "CHANGELOG.md"), "offender\n");
		execFileSync("git", ["add", "--", "packages/coding-agent/CHANGELOG.md"], { cwd: dir });
		return commit("offender");
	})();
	run("git checkout -q upstream-main");
	return { dir, run, file, upstream, ci: ciSha, common, aaa, seam, mte, esc, conf, offender };
}

const CHAIN = (fixture) => [
	"--patch", `session-shutdown-contract=${fixture.common}`,
	"--patch", `agent-run-failure-seam=${fixture.seam}`,
	"--patch", `managed-tool-executions=${fixture.mte}`,
	"--patch", `esc-abort=${fixture.esc}`,
];

function replay(fixture, args, { expectFail = false, target, diagnostic = true } = {}) {
	const targetPath = target ?? `${mkdtempSync(join(tmpdir(), "replay-target-"))}-fresh`;
	const proc = spawnSync("bash", [SCRIPT, "--source", fixture.dir, "--target", targetPath, ...(diagnostic ? ["--diagnostic"] : []), ...args], {
		cwd: fixture.dir,
		encoding: "utf8",
	});
	const status = proc.status ?? 1;
	const out = `${proc.stdout ?? ""}${proc.stderr ?? ""}`;
	if (expectFail) {
		assert.notEqual(status, 0, `expected failure, got exit 0\n${out}`);
	} else {
		assert.equal(status, 0, `expected success, got exit ${status}\n${out}`);
	}
	return { status, out, target: targetPath };
}

// Chronological commit subjects (oldest first).
const log = (repo) =>
	execSync("git log --format=%s", { cwd: repo, encoding: "utf8" })
		.trim()
		.split("\n")
		.reverse();

const HEAD = (repo) => execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();

function cleanup(fixture, target) {
	rmSync(fixture.dir, { recursive: true, force: true });
	if (target) rmSync(target, { recursive: true, force: true });
}

test("applies recorded inputs in the declared fixed order", () => {
	const fixture = buildFixture();
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `model-refresh=${fixture.aaa}`,
		...CHAIN(fixture),
	]);
	try {
		const subjects = log(target);
		assert.equal(subjects[0], "base");
		assert.equal(subjects[1], "ci-content");
		assert.equal(subjects[2], "shared shutdown contract");
		assert.equal(subjects[3], "aaa");
		assert.equal(subjects[4], "seam");
		assert.equal(subjects[5], "mte");
		assert.equal(subjects[6], "esc");
		assert.equal(subjects[subjects.length - 1], "record upstream sync inputs (diagnostic subset)");
		// The marker records the exact frozen input vector.
		const body = execSync("git show -s --format=%B HEAD", { cwd: target, encoding: "utf8" });
		assert.match(body, new RegExp(`origin/patch/esc-abort ${fixture.esc}`));
		assert.match(body, new RegExp(`origin/ci ${fixture.ci}`));
		// The marker commit is empty: the replay is content-stable.
		const diff = execSync("git show --stat --format= HEAD", { cwd: target, encoding: "utf8" });
		assert.equal(diff.trim(), "");
		// Content actually present: independent patch merged, chain applied.
		assert.ok(existsSync(join(target, "aaa.txt")));
		assert.ok(existsSync(join(target, "seam.txt")));
		assert.ok(existsSync(join(target, "mte.txt")));
		assert.ok(existsSync(join(target, "esc.txt")));
	} finally {
		cleanup(fixture, target);
	}
});

test("shared shutdown contract is integrated once before both real child ranges", () => {
	const fixture = buildFixture();
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream, "--ci", fixture.ci,
		"--patch", `agent-run-failure-seam=${fixture.seam}`,
		"--patch", `model-refresh=${fixture.aaa}`,
		"--patch", `session-shutdown-contract=${fixture.common}`,
	]);
	try {
		assert.deepEqual(log(target), [
			"base", "ci-content", "shared shutdown contract",
			"aaa", "seam",
			"record upstream sync inputs (diagnostic subset)",
		]);
		assert.equal(readFileSync(join(target, "shutdown-contract.txt"), "utf8"), "permanent admission\n");
		for (const [revision, path] of [["HEAD~3", "shutdown-contract.txt"], ["HEAD~2", "aaa.txt"], ["HEAD~1", "seam.txt"]]) {
			assert.equal(execFileSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", revision], { cwd: target, encoding: "utf8" }).trim(), path);
		}
		for (const child of [fixture.aaa, fixture.seam]) {
			assert.ok(fixture.run(`git rev-list --first-parent ${child}`).trim().split("\n").includes(fixture.common));
			assert.equal(fixture.run(`git rev-list --count ${fixture.common}..${child}`).trim(), "1");
		}
	} finally {
		cleanup(fixture, target);
	}
});

for (const name of ["model-refresh", "agent-run-failure-seam"]) {
	test(`${name} rejects a stale shared shutdown predecessor`, () => {
		const fixture = buildFixture();
		const newerCommon = fixture.file("shutdown-contract.txt", "permanent admission\nindependent cancellation\n", "new shared contract", "patch/session-shutdown-contract", fixture.common);
		const child = name === "model-refresh" ? fixture.aaa : fixture.seam;
		const { target, out } = replay(fixture, [
			"--upstream", fixture.upstream, "--ci", fixture.ci,
			"--patch", `session-shutdown-contract=${newerCommon}`,
			"--patch", `${name}=${child}`,
		], { expectFail: true });
		try {
			assert.ok(out.includes(`patch/${name} must descend from patch/session-shutdown-contract`));
			assert.ok(!existsSync(join(target, name === "model-refresh" ? "aaa.txt" : "seam.txt")));
		} finally {
			cleanup(fixture, target);
		}
	});

	test(`${name} rejects a shared shutdown ancestor outside its product first-parent chain`, () => {
		const fixture = buildFixture();
		const child = name === "model-refresh" ? fixture.aaa : fixture.seam;
		const merged = execFileSync("git", ["commit-tree", `${child}^{tree}`, "-p", fixture.upstream, "-p", child, "-m", "secondary-only shared contract"], { cwd: fixture.dir, encoding: "utf8" }).trim();
		fixture.run(`git update-ref refs/heads/patch/${name} ${merged}`);
		const { target, out } = replay(fixture, [
			"--upstream", fixture.upstream, "--ci", fixture.ci,
			"--patch", `session-shutdown-contract=${fixture.common}`,
			"--patch", `${name}=${merged}`,
		], { expectFail: true });
		try {
			assert.match(out, /predecessor must be on the product first-parent chain/);
			assert.ok(!existsSync(join(target, name === "model-refresh" ? "aaa.txt" : "seam.txt")));
		} finally {
			cleanup(fixture, target);
		}
	});
}

test("complete vectors require the shared shutdown owner", () => {
	const fixture = buildFixture();
	const order = readFileSync(SCRIPT, "utf8").match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	try {
		const { out } = replay(fixture, [
			"--upstream", fixture.upstream, "--ci", fixture.ci,
			...order.filter(name => name !== "session-shutdown-contract").flatMap(name => ["--patch", `${name}=${fixture.upstream}`]),
		], { expectFail: true, diagnostic: false });
		assert.match(out, /missing explicit input patch\/session-shutdown-contract/);
	} finally {
		cleanup(fixture);
	}
});

test("complete marker and workflow declare the same common-first patch vector", () => {
	const fixture = buildFixture();
	const order = readFileSync(SCRIPT, "utf8").match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	try {
		const marker = execFileSync("bash", [SCRIPT, "--print-marker", "--upstream", fixture.upstream, "--ci", fixture.ci,
			"--openspec", fixture.upstream,
			...order.flatMap(name => ["--patch", `${name}=${fixture.upstream}`]),
		], { encoding: "utf8" });
		const applied = marker.match(/^applied-order (.*)$/m)[1].split(" ");
		assert.deepEqual(applied, ["ci", ...order, "openspec"]);
		assert.equal(applied.filter(name => name === "session-shutdown-contract").length, 1);
		assert.equal((marker.match(/^origin\/patch\/session-shutdown-contract /gm) ?? []).length, 1);
		assert.equal(order.length, 86);
		assert.equal(order[order.indexOf("cold-start-retry") + 1], "retry-startup-model");
		assert.equal(order[order.indexOf("retry-startup-model") + 1], "compaction-boundary-insert");
		assert.equal(order[order.indexOf("slow-hook-tui-only") + 1], "context-clone");
		assert.equal(order[order.indexOf("ws-retry-jitter") + 1], "forever-retry");
		assert.equal(order[order.indexOf("message-origin") + 1], "request-switch-notices");
		assert.equal(order[order.indexOf("request-switch-notices") + 1], "session-model-overrides");
		assert.equal(order[order.indexOf("session-model-overrides") + 1], "model-thinking-sort");
		assert.equal(order[order.indexOf("embedded-bun-capture-env") + 1], "single-executable");
		// radius-credential-gateway-fixture retired: upstream 72e6db45af fixed the same red.
		assert.ok(!order.includes("env-connection-close-windows"));
		assert.equal(order[order.indexOf("long-turn-runner") + 1], "lease-auto-detached-tasks");
		assert.equal(order[order.indexOf("lease-auto-detached-tasks") + 1], "tui-prompt-feedback");
		assert.equal(new Set(order).size, order.length);
		assert.equal(order[order.indexOf("process-ownership") + 1], "host-tool-ownership");
		assert.equal(order[order.indexOf("host-tool-ownership") + 1], "procward-vendor");
		assert.equal(order[order.indexOf("procward-vendor") + 1], "extension-node-toolchain");
		assert.equal(order[order.indexOf("extension-node-toolchain") + 1], "bun-native-sdk-import");
		assert.ok(order.includes("zai-pricing-test-fixture"));
		assert.equal(order[order.indexOf("responsive-selectors") + 1], "slash-command-argument-completion");
		assert.equal(order[order.indexOf("slash-command-argument-completion") + 1], "tab-completion-menu");
		assert.equal(order[order.indexOf("tab-completion-menu") + 1], "thinking-preview");
		assert.equal(order[order.indexOf("ai-drop-empty-messages") + 1], "quarantine-auth-storage-flake");
		assert.equal(order[0], "session-shutdown-contract");
		assert.ok(!order.includes("openrouter-image-catalog-test"));
		assert.ok(!order.includes("chord-registry-gc-observation"));
		assert.equal(order[order.indexOf("zai-pricing-test-fixture") + 1], "env-native-test-fixtures");
		assert.ok(!order.includes("qwen-token-plan-test-fixtures"));
		assert.ok(!order.includes("retired-model-fixtures"));
		const workflow = readFileSync(join(ROOT, ".github/workflows/upstream-sync.yml"), "utf8");
		const fetched = [...workflow.matchAll(/\+refs\/heads\/patch\/([^:]+):refs\/remotes\/origin\/patch\/[^\s]+/g)].map(match => match[1]);
		const resolved = workflow.match(/          for ref in \\\n([\s\S]*?)          ; do/)[1].trim().split(/\s*\\\s*/).filter(Boolean);
		assert.equal(fetched.length, order.length);
		assert.equal(resolved.length, order.length);
		assert.equal(fetched[0], "session-shutdown-contract");
		assert.equal(resolved[0], "session-shutdown-contract");
		assert.deepEqual([...fetched].sort(), [...order].sort());
		assert.deepEqual([...resolved].sort(), [...order].sort());
	} finally {
		cleanup(fixture);
	}
});

test("chain descendant integrates as a predecessor-relative range diff", () => {
	const fixture = buildFixture();
	// esc-abort edits mte.txt too; the range diff must carry the descendant's
	// change without resurrecting a conflict with mte's own squashed content.
	const esc2 = fixture.file("mte.txt", "mte\nesc-edit\n", "esc-edit", "patch/esc-abort", "patch/esc-abort");
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `agent-run-failure-seam=${fixture.seam}`,
		"--patch", `managed-tool-executions=${fixture.mte}`,
		"--patch", `esc-abort=${esc2}`,
	]);
	try {
		assert.equal(readFileSync(join(target, "mte.txt"), "utf8"), "mte\nesc-edit\n");
	} finally {
		cleanup(fixture, target);
	}
});

test("full replay regenerates the installer lock after conflicting chain projections", () => {
	const fixture = buildFixture();
	const script = readFileSync(SCRIPT, "utf8");
	const order = script.match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	const parents = new Map(script.match(/^CHAIN_EDGES=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/).map(edge => edge.split(":").reverse()));
	const lock = "packages/coding-agent/install-lock/package-lock.json";
	const manifest = "packages/coding-agent/install-lock/package.json";
	let target;
	try {
		fixture.file("package.json", '{"name":"fixture","version":"1.0.0"}\n', "root manifest", "ci", fixture.ci);
		fixture.file("package-lock.json", '{"lockfileVersion":3,"packages":{}}\n', "root lock");
		fixture.file(lock, "ci projection\n", "ci lock");
		fixture.file("scripts/generate-coding-agent-install-lock.mjs", `
			import { readFileSync, writeFileSync } from "node:fs";
			const root = JSON.parse(readFileSync("package-lock.json", "utf8"));
			if (root.packages[""].name !== "fixture") process.exit(1);
			const value = readFileSync("${manifest}", "utf8") + readFileSync("last-input", "utf8");
			if (process.argv.includes("--check")) {
				if (readFileSync("${lock}", "utf8") !== value) process.exit(1);
				console.log("checked installer projection");
			} else writeFileSync("${lock}", value);
		`, "generator", "ci", "ci");
		for (const name of order) {
			const parent = parents.get(name);
			fixture.file(`${name}.txt`, name, name, `patch/${name}`, parent ? `patch/${parent}` : "upstream-main");
			if (name === "model-refresh") {
				fixture.file(manifest, "manifest\n", "keep manifest");
				fixture.file(lock, "leaf projection\n", "stale projection");
			}
		}
		fixture.file("last-input", "openspec\n", "last input", "openspec");
		const result = replay(fixture, [], { diagnostic: false });
		target = result.target;
		assert.match(result.out, /checked installer projection/);
		assert.equal(readFileSync(join(target, lock), "utf8"), "manifest\nopenspec\n");
		assert.equal(execSync("git status --porcelain", { cwd: target, encoding: "utf8" }), "");
		assert.equal(log(target).at(-1), "record upstream sync inputs");
	} finally {
		cleanup(fixture, target);
	}
});

test("stop-before halts exactly before the named mutation and records a partial marker", () => {
	const fixture = buildFixture();
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `model-refresh=${fixture.aaa}`,
		...CHAIN(fixture),
		"--stop-before", "managed-tool-executions",
	]);
	try {
		const subjects = log(target);
		assert.ok(subjects.includes("aaa"));
		assert.ok(subjects.includes("seam"));
		assert.ok(!subjects.includes("mte"));
		assert.ok(!existsSync(join(target, "mte.txt")));
		assert.equal(subjects[subjects.length - 1], "record upstream sync inputs (partial through managed-tool-executions)");
		const body = execSync("git show -s --format=%B HEAD", { cwd: target, encoding: "utf8" });
		assert.ok(!body.startsWith("record upstream sync inputs\n\n"), "partial marker must not match the complete key");
	} finally {
		cleanup(fixture, target);
	}
});

test("rejects a target path that already exists before any mutation", () => {
	const fixture = buildFixture();
	const existing = mkdtempSync(join(tmpdir(), "replay-existing-"));
	try {
		const { out } = replay(fixture, ["--upstream", fixture.upstream, "--ci", fixture.ci, "--patch", `model-refresh=${fixture.aaa}`], {
			expectFail: true,
			target: existing,
		});
		assert.match(out, /already exists/);
		assert.equal(HEAD(fixture.dir), fixture.upstream);
	} finally {
		cleanup(fixture);
		rmSync(existing, { recursive: true, force: true });
	}
});

test("rejects source==target before any mutation", () => {
	const fixture = buildFixture();
	try {
		const { out } = replay(
			fixture,
			["--upstream", fixture.upstream, "--ci", fixture.ci, "--patch", `model-refresh=${fixture.aaa}`],
			{ expectFail: true, target: fixture.dir },
		);
		assert.match(out, /already exists|must not equal/);
		assert.equal(HEAD(fixture.dir), fixture.upstream);
	} finally {
		cleanup(fixture);
	}
});

test("the source repository is fully untouched by a replay", () => {
	const fixture = buildFixture();
	const before = execSync("git for-each-ref", { cwd: fixture.dir, encoding: "utf8" });
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `model-refresh=${fixture.aaa}`,
	]);
	try {
		assert.equal(HEAD(fixture.dir), fixture.upstream);
		assert.equal(execSync("git for-each-ref", { cwd: fixture.dir, encoding: "utf8" }), before);
		assert.equal(execSync("git status --porcelain", { cwd: fixture.dir, encoding: "utf8" }), "");
	} finally {
		cleanup(fixture, target);
	}
});

test("rejects an unknown patch name", () => {
	const fixture = buildFixture();
	try {
		const { out } = replay(fixture, [
			"--upstream", fixture.upstream,
			"--ci", fixture.ci,
			"--patch", `not-a-real-patch=${fixture.aaa}`,
		], { expectFail: true });
		assert.match(out, /unknown patch input name/);
	} finally {
		cleanup(fixture);
	}
});

test("rejects an explicit subset without --diagnostic", () => {
	const fixture = buildFixture();
	try {
		const { out } = replay(fixture, [
			"--upstream", fixture.upstream,
			"--ci", fixture.ci,
			"--patch", `model-refresh=${fixture.aaa}`,
		], { expectFail: true, diagnostic: false });
		assert.match(out, /missing explicit input/);
	} finally {
		cleanup(fixture);
	}
});

test("chain ancestry guard: descendant must contain the predecessor patch tip", () => {
	const fixture = buildFixture();
	try {
		// esc-abort built straight off seam, skipping the mte ancestor.
		const bad = fixture.file("esc.txt", "esc\n", "esc", "patch/esc-abort", "patch/agent-run-failure-seam");
		const { out } = replay(fixture, [
			"--upstream", fixture.upstream,
			"--ci", fixture.ci,
			"--patch", `agent-run-failure-seam=${fixture.seam}`,
			"--patch", `managed-tool-executions=${fixture.mte}`,
			"--patch", `esc-abort=${bad}`,
		], { expectFail: true });
		assert.match(out, /must descend from patch\/managed-tool-executions/);
	} finally {
		cleanup(fixture);
	}
});

test("a squash conflict fails closed and names the patch", () => {
	const fixture = buildFixture();
	const { out, target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `ws-cached-empty-delta=${fixture.conf}`,
	], { expectFail: true });
	try {
		assert.match(out, /merge patch\/ws-cached-empty-delta branch conflicts: f\.txt/);
		// No fixup machinery: the conflict stays exactly where git put it.
		const status = execSync("git status --porcelain", { cwd: target, encoding: "utf8" });
		assert.match(status, /UU f\.txt/);
	} finally {
		cleanup(fixture, target);
	}
});

test("rejects a patch that carries a packages/*/CHANGELOG.md hunk", () => {
	const fixture = buildFixture();
	try {
		const { out } = replay(fixture, [
			"--upstream", fixture.upstream,
			"--ci", fixture.ci,
			"--patch", `quarantine-auth-storage-flake=${fixture.offender}`,
		], { expectFail: true });
		assert.match(out, /modifies an upstream-maintained packages\/\*\/CHANGELOG\.md/);
	} finally {
		cleanup(fixture);
	}
});

test("a second replay of the same vector reports the marker already recorded", () => {
	const fixture = buildFixture();
	const args = [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `model-refresh=${fixture.aaa}`,
	];
	const first = replay(fixture, args);
	try {
		// Point the fixture's main at the recorded marker (as origin/main would
		// look after a published sync) and replay again into a fresh target.
		const marker = execSync("git rev-parse HEAD", { cwd: first.target, encoding: "utf8" }).trim();
		fixture.run(`git fetch -q --no-tags ${first.target} ${marker} && git branch -f main FETCH_HEAD`);
		const { out } = replay(fixture, args);
		assert.match(out, /skipping rebuild/);
	} finally {
		cleanup(fixture, first.target);
	}
});

test("complete vector skip checks the openspec marker before merging", () => {
	const fixture = buildFixture();
	const order = readFileSync(SCRIPT, "utf8").match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	const args = [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--openspec", fixture.upstream,
		...order.flatMap(name => ["--patch", `${name}=${fixture.upstream}`]),
	];
	const marker = execFileSync("bash", [SCRIPT, "--print-marker", ...args], { encoding: "utf8" });
	const message = join(fixture.dir, "marker.txt");
	writeFileSync(message, marker);
	fixture.run(`git commit --allow-empty -F ${message}`);
	fixture.run("git branch -f main HEAD");
	const { out, target } = replay(fixture, args, { diagnostic: false });
	try {
		assert.match(out, /skipping rebuild/);
	} finally {
		cleanup(fixture, target);
	}
});

test("--print-inputs and --print-marker resolve current refs from a source repo", () => {
	// A fixture source with every PATCH_ORDER ref as a local branch, so the test
	// does not depend on the remote-tracking refs of whichever checkout runs it.
	const fixture = buildFixture();
	try {
		const order = readFileSync(SCRIPT, "utf8").match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
		for (const name of order) fixture.run(`git branch -f patch/${name} upstream-main`);
		fixture.run(`git branch -f ci ${fixture.ci}`);
		fixture.run(`git branch -f openspec ${fixture.ci}`);
		const inputs = execFileSync("bash", [SCRIPT, "--print-inputs", "--source", fixture.dir], { encoding: "utf8" });
		assert.match(inputs, new RegExp(`^upstream/main ${fixture.upstream}$`, "m"));
		assert.match(inputs, new RegExp(`^ci ${fixture.ci}$`, "m"));
		assert.match(inputs, /^patch\/esc-abort [0-9a-f]{40}$/m);
		const marker = execFileSync("bash", [SCRIPT, "--print-marker", "--source", fixture.dir], { encoding: "utf8" });
		assert.ok(marker.startsWith(`record upstream sync inputs\n\nupstream/main ${fixture.upstream}`));
		assert.match(marker, /^applied-order ci session-shutdown-contract model-refresh /m);
	} finally {
		cleanup(fixture);
	}
});

test("model rebind applies only three own deltas after the shared model prefix without reverting upstream cache warming", () => {
	const fixture = buildFixture();
	const settings = "packages/coding-agent/src/core/settings-defaults.ts";
	const oldUpstream = fixture.file(settings, 'cacheWarming: "streaming"\n', "old cache warming", "upstream-main");
	const upstream = fixture.file(settings, 'cacheWarming: "idle"\n', "upstream idle warming", "upstream-main", oldUpstream);
	const model = fixture.file("aaa.txt", "catalog prefix\n", "model prefix", "patch/model-refresh", upstream);
	let rebind = fixture.file("aaa.txt", "catalog prefix\nsession rebind\n", "rebind metadata", "patch/model-refresh-session-rebind", model);
	rebind = fixture.file("stats.txt", "rebound stats\n", "rebind stats", "patch/model-refresh-session-rebind", rebind);
	rebind = fixture.file("extension.txt", "preserved input limits\n", "rebind extensions", "patch/model-refresh-session-rebind", rebind);
	const { target } = replay(fixture, [
		"--upstream", upstream, "--ci", fixture.ci,
		"--patch", `model-refresh=${model}`,
		"--patch", `model-refresh-session-rebind=${rebind}`,
	]);
	try {
		assert.equal(fixture.run(`git rev-list --count ${model}..${rebind}`).trim(), "3");
		assert.equal(readFileSync(join(target, "aaa.txt"), "utf8"), "catalog prefix\nsession rebind\n");
		assert.equal(readFileSync(join(target, "stats.txt"), "utf8"), "rebound stats\n");
		assert.equal(readFileSync(join(target, "extension.txt"), "utf8"), "preserved input limits\n");
		assert.equal(readFileSync(join(target, settings), "utf8"), 'cacheWarming: "idle"\n');
		assert.deepEqual(log(target), [
			"base", "old cache warming", "upstream idle warming", "ci-content",
			"model prefix", "rebind metadata", "rebind stats", "rebind extensions",
			"record upstream sync inputs (diagnostic subset)",
		]);
		assert.equal(execFileSync("git", ["show", "HEAD~4:aaa.txt"], { cwd: target, encoding: "utf8" }), "catalog prefix\n");
		assert.deepEqual(execFileSync("git", ["diff", "--name-only", "HEAD~4", "HEAD~1"], { cwd: target, encoding: "utf8" }).trim().split("\n"), ["aaa.txt", "extension.txt", "stats.txt"]);
	} finally {
		cleanup(fixture, target);
	}
});

test("single-executable preserves its catalog settings predecessor range", () => {
	const fixture = buildFixture();
	const single = fixture.file("aaa.txt", "aaa\nupdate-retries\n", "retry", "patch/single-executable", "patch/model-refresh");
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `model-refresh=${fixture.aaa}`,
		"--patch", `single-executable=${single}`,
	]);
	try {
		assert.equal(readFileSync(join(target, "aaa.txt"), "utf8"), "aaa\nupdate-retries\n");
		assert.deepEqual(log(target), [
			"base", "ci-content", "shared shutdown contract", "aaa",
			"retry", "record upstream sync inputs (diagnostic subset)",
		]);
	} finally {
		cleanup(fixture, target);
	}
});

test("plugin dependency updates apply only their single-executable range after the last patch", () => {
	const fixture = buildFixture();
	// A squash merge would add/add-conflict on aaa.txt; only the declared
	// single-executable..plugin-dependency-updates range applies cleanly.
	const single = fixture.file("aaa.txt", "aaa\nembedded-bun\n", "single", "patch/single-executable", "patch/model-refresh");
	const cards = fixture.file("cards.txt", "prompt card\n", "cards", "patch/prompt-invocation-cards");
	const deps = fixture.file("aaa.txt", "aaa\nembedded-bun\ndependency-refresh\n", "deps", "patch/plugin-dependency-updates", "patch/single-executable");
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `model-refresh=${fixture.aaa}`,
		"--patch", `single-executable=${single}`,
		"--patch", `prompt-invocation-cards=${cards}`,
		"--patch", `plugin-dependency-updates=${deps}`,
	]);
	try {
		assert.equal(readFileSync(join(target, "aaa.txt"), "utf8"), "aaa\nembedded-bun\ndependency-refresh\n");
		assert.equal(readFileSync(join(target, "cards.txt"), "utf8"), "prompt card\n");
		assert.deepEqual(log(target), [
			"base", "ci-content", "shared shutdown contract", "aaa",
			"single", "cards", "deps", "record upstream sync inputs (diagnostic subset)",
		]);
	} finally {
		cleanup(fixture, target);
	}
});

function buildOwnershipFixture(problem) {
	const fixture = buildFixture();
	const git = (args, input) => execFileSync("git", args, { cwd: fixture.dir, encoding: "utf8", input }).trim();
	const tree = (rows) => git(["mktree"], `${rows.join("\n")}\n`);
	const blob = (content) => git(["hash-object", "-w", "--stdin"], content);
	const commit = (root, parents, message) => git(["commit-tree", root, ...parents.flatMap(parent => ["-p", parent]), "-m", message]);
	const single = fixture.file("aaa.txt", "aaa\nembedded-bun\n", "single", "patch/single-executable", "patch/model-refresh");
	const deps = fixture.file("dependency.txt", "dependency-refresh\n", "deps", "patch/plugin-dependency-updates", "patch/single-executable");
	let ownership = fixture.file("aaa.txt", "aaa\nembedded-bun\nowner-hook\n", "ownership resources", "patch/process-ownership", single);
	ownership = fixture.file("ownership.txt", "owned child\n", "ownership", "patch/process-ownership", ownership);
	let previousSquash;
	const splits = [];
	const squashes = [];
	const nativeTrees = [];
	// Match git-subtree --squash: product merges a separate root-tree squash
	// lineage, while raw native split commits are not reachable from any ref.
	for (let i = 0; i < 3; i++) {
		const nativeTree = tree([`100644 blob ${blob(`native revision ${i}\n`)}\tCargo.toml`]);
		nativeTrees.push(nativeTree);
		const split = commit(nativeTree, splits.slice(-1), `native ${i}`);
		splits.push(split);
		let squashParents = previousSquash ? [previousSquash] : [];
		if (i === 0 && problem === "initial-parent") squashParents = [commit(nativeTree, [], `Prior squash\n\ngit-subtree-dir: vendor/procward\ngit-subtree-split: ${split}`)];
		if (i === 2 && problem === "update-root") squashParents = [];
		if (i === 2 && problem === "wrong-prior-tree") squashParents = [squashes[0]];
		if (i === 1 && problem === "merged-lineage") squashParents = [previousSquash, fixture.upstream];
		let trailers = `git-subtree-dir: vendor/procward\ngit-subtree-split: ${split}`;
		if (i === 2 && problem === "wrong-dir") trailers = trailers.replace("vendor/procward", "vendor/other");
		if (i === 2 && problem === "short-split") trailers = trailers.replace(split, split.slice(0, 12));
		if (i === 2 && problem === "missing-trailers") trailers = "";
		if (i === 2 && problem === "duplicate-trailers") trailers += `\ngit-subtree-split: ${split}`;
		if (i === 0 && problem === "bad-prior-trailers") trailers = "git-subtree-dir: vendor/procward";
		const squash = commit(nativeTree, squashParents, `Squashed vendor/procward changes\n\n${trailers}`);
		squashes.push(squash);
		const vendor = tree([`040000 tree ${nativeTree}\tprocward`]);
		const rows = git(["ls-tree", ownership]).split("\n").filter(row => !row.endsWith("\tvendor"));
		rows.push(`040000 tree ${vendor}\tvendor`);
		if (i === 2 && problem === "unrelated-path") rows.push(`100644 blob ${blob("leaked native root\n")}\tCargo.toml`);
		let root = tree(rows);
		if (i === 2 && problem === "wrong-tree") {
			const wrongVendor = tree([`040000 tree ${nativeTrees[0]}\tprocward`]);
			root = tree([...rows.filter(row => !row.endsWith("\tvendor")), `040000 tree ${wrongVendor}\tvendor`]);
		}
		const parents = [ownership, squash];
		if (i === 2 && problem === "octopus") parents.push(fixture.seam);
		ownership = commit(root, parents, `Merge vendor/procward revision ${i}`);
		previousSquash = squash;
	}
	if (problem === "empty-graft") ownership = commit(git(["rev-parse", `${ownership}^{tree}`]), [ownership, previousSquash], "empty graft");
	if (problem === "feature-merge") {
		const rows = git(["ls-tree", ownership]).split("\n");
		rows.push(`100644 blob ${blob("feature content\n")}\tfeature.txt`);
		ownership = commit(tree(rows), [ownership, fixture.seam], "ordinary feature merge");
	}
	if (problem === "secondary-predecessor") ownership = commit(git(["rev-parse", `${ownership}^{tree}`]), [fixture.upstream, ownership], "integrate ownership");
	git(["update-ref", "refs/heads/patch/process-ownership", ownership]);
	let predecessor = single;
	if (problem === "stale-predecessor") predecessor = fixture.file("new-resource.txt", "new single resource\n", "new single", "patch/single-executable", single);
	fixture.run("git checkout -q upstream-main");
	const args = [
		"--upstream", fixture.upstream, "--ci", fixture.ci,
		"--patch", `process-ownership=${ownership}`,
		"--patch", `plugin-dependency-updates=${deps}`,
		"--patch", `single-executable=${predecessor}`,
		"--patch", `model-refresh=${fixture.aaa}`,
	];
	return { ...fixture, ownership, single, deps, args, splits, nativeTrees };
}

// Capture dirty worktree bytes as well as refs/index: replay only reads source.
function ownershipSourceSnapshot(fixture) {
	return {
		head: HEAD(fixture.dir),
		refs: fixture.run("git for-each-ref"),
		status: fixture.run("git status --porcelain=v2"),
		index: readFileSync(join(fixture.dir, ".git/index")),
		file: readFileSync(join(fixture.dir, "f.txt")),
	};
}

test("process ownership applies only its SingleExe-relative resource and verified native-graft delta last", () => {
	const fixture = buildOwnershipFixture();
	writeFileSync(join(fixture.dir, "f.txt"), "dirty source must survive\n");
	const before = ownershipSourceSnapshot(fixture);
	const { target } = replay(fixture, fixture.args);
	try {
		assert.deepEqual(ownershipSourceSnapshot(fixture), before);
		assert.equal(readFileSync(join(target, "ownership.txt"), "utf8"), "owned child\n");
		assert.equal(readFileSync(join(target, "aaa.txt"), "utf8"), "aaa\nembedded-bun\nowner-hook\n");
		assert.equal(readFileSync(join(target, "dependency.txt"), "utf8"), "dependency-refresh\n");
		assert.deepEqual(log(target), [
			"base", "ci-content", "shared shutdown contract", "aaa",
			"single", "deps", "ownership resources", "ownership",
			"Merge vendor/procward revision 0", "Merge vendor/procward revision 1",
			"Merge vendor/procward revision 2", "record upstream sync inputs (diagnostic subset)",
		]);
		assert.equal(execFileSync("git", ["rev-parse", "HEAD:vendor/procward"], { cwd: target, encoding: "utf8" }).trim(), fixture.nativeTrees.at(-1));
		assert.ok(!existsSync(join(target, "Cargo.toml")), "native root files must stay below vendor/procward");
		for (const split of fixture.splits) {
			assert.notEqual(spawnSync("git", ["cat-file", "-e", `${split}^{commit}`], { cwd: target }).status, 0, "raw split objects must not be needed in the fresh squash clone");
		}
		const body = execSync("git show -s --format=%B HEAD", { cwd: target, encoding: "utf8" });
		assert.match(body, new RegExp(`^origin/patch/process-ownership ${fixture.ownership}$`, "m"));
		assert.match(body, /^applied-order ci model-refresh single-executable plugin-dependency-updates process-ownership$/m);
	} finally {
		cleanup(fixture, target);
	}
});

test("process ownership requires an explicit SingleExe predecessor even in diagnostic mode", () => {
	const fixture = buildOwnershipFixture();
	const { target, out } = replay(fixture, [
		"--upstream", fixture.upstream, "--ci", fixture.ci,
		"--patch", `process-ownership=${fixture.ownership}`,
	], { expectFail: true });
	try {
		assert.match(out, /patch\/process-ownership guard requires patch\/single-executable input/);
		assert.ok(!existsSync(join(target, "ownership.txt")));
		assert.ok(!log(target).includes("ownership resources"));
	} finally {
		cleanup(fixture, target);
	}
});

for (const [problem, diagnostic] of [
	["stale-predecessor", /must descend from patch\/single-executable/],
	["secondary-predecessor", /predecessor must be on the product first-parent chain/],
	["feature-merge", /outside vendor\/procward/],
	["unrelated-path", /outside vendor\/procward/],
	["wrong-tree", /tree must equal the secondary squash root tree/],
	["wrong-dir", /directory and full split trailers/],
	["short-split", /directory and full split trailers/],
	["missing-trailers", /directory and full split trailers/],
	["duplicate-trailers", /directory and full split trailers/],
	["bad-prior-trailers", /directory and full split trailers/],
	["initial-parent", /initial vendor graft requires a root squash/],
	["update-root", /vendor update requires a single-parent squash/],
	["wrong-prior-tree", /lineage must match the preceding vendor\/procward tree/],
	["merged-lineage", /range merge is not on the product first-parent chain|lineage must have zero or one parent|vendor update requires a single-parent squash/],
	["octopus", /only permits two-parent/],
	["empty-graft", /nonempty first-parent diff/],
]) {
	test(`ownership range rejects ${problem} without mutating source`, () => {
		const fixture = buildOwnershipFixture(problem);
		const before = ownershipSourceSnapshot(fixture);
		const { target, out } = replay(fixture, fixture.args, { expectFail: true });
		try {
			assert.match(out, diagnostic);
			assert.deepEqual(ownershipSourceSnapshot(fixture), before);
			assert.ok(!existsSync(join(target, "ownership.txt")));
			assert.ok(!log(target).includes("Merge vendor/procward revision 2"));
			assert.ok(!execSync("git show -s --format=%B HEAD", { cwd: target, encoding: "utf8" }).startsWith("record upstream sync inputs"));
		} finally {
			cleanup(fixture, target);
		}
	});
}

test("Codex recovery applies only its delta after retry and cache prerequisites", () => {
	const fixture = buildFixture();
	const patterns = fixture.file("retry-policy.txt", "terminal-patterns\n", "patterns", "patch/retry-non-retryable-patterns");
	const cached = fixture.file("retry-policy.txt", "terminal-patterns\nempty-delta\n", "cached", "patch/ws-cached-empty-delta", "patch/retry-non-retryable-patterns");
	const codex = fixture.file("retry-policy.txt", "terminal-patterns\nempty-delta\ncodex-recovery\n", "codex", "patch/codex-websocket-recovery", "patch/ws-cached-empty-delta");
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `retry-non-retryable-patterns=${patterns}`,
		"--patch", `ws-cached-empty-delta=${cached}`,
		"--patch", `codex-websocket-recovery=${codex}`,
	]);
	try {
		assert.equal(readFileSync(join(target, "retry-policy.txt"), "utf8"), "terminal-patterns\nempty-delta\ncodex-recovery\n");
		const subjects = log(target);
		assert.ok(subjects.indexOf("patterns") < subjects.indexOf("cached"));
		assert.ok(subjects.indexOf("cached") < subjects.indexOf("codex"));
	} finally {
		cleanup(fixture, target);
	}
});

test("Codex recovery rejects a tip that skips its cache predecessor", () => {
	const fixture = buildFixture();
	const patterns = fixture.file("retry-policy.txt", "terminal-patterns\n", "patterns", "patch/retry-non-retryable-patterns");
	const cached = fixture.file("cached.txt", "empty-delta\n", "cached", "patch/ws-cached-empty-delta", "patch/retry-non-retryable-patterns");
	const codex = fixture.file("codex.txt", "codex\n", "codex", "patch/codex-websocket-recovery", "patch/retry-non-retryable-patterns");
	const { target, out } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `retry-non-retryable-patterns=${patterns}`,
		"--patch", `ws-cached-empty-delta=${cached}`,
		"--patch", `codex-websocket-recovery=${codex}`,
	], { expectFail: true });
	try {
		assert.match(out, /patch\/codex-websocket-recovery must descend from patch\/ws-cached-empty-delta/);
	} finally {
		cleanup(fixture, target);
	}
});

test("Responses transport, compression and indicator preserve their predecessor deltas", () => {
	const fixture = buildFixture();
	// Compression integrates its transport-relative range immediately after
	// transport; indicator remains a sibling descendant of transport and its
	// ancestry edge stays responses-websocket-transport, not compression.
	const names = ["retry-non-retryable-patterns", "ws-cached-empty-delta", "codex-websocket-recovery", "responses-websocket-transport", "request-compression", "provider-transport-indicator"];
	const chain = names.slice(0, 5);
	let predecessor = "upstream-main";
	let content = "";
	const args = ["--upstream", fixture.upstream, "--ci", fixture.ci];
	for (const name of chain) {
		content += `${name}\n`;
		const branch = `patch/${name}`;
		const tip = fixture.file("transport.txt", content, name, branch, predecessor);
		args.push("--patch", `${name}=${tip}`);
		predecessor = branch;
	}
	// Indicator is based on the transport tip (its declared predecessor), so
	// its delta carries no compression content and applies as a clean sibling
	// range on top of the already-integrated compression step.
	const indicator = fixture.file("indicator.txt", "provider-transport-indicator\n", "indicator", "patch/provider-transport-indicator", "patch/responses-websocket-transport");
	args.push("--patch", `provider-transport-indicator=${indicator}`);
	const { target } = replay(fixture, args);
	try {
		assert.equal(readFileSync(join(target, "transport.txt"), "utf8"), content);
		assert.equal(readFileSync(join(target, "indicator.txt"), "utf8"), "provider-transport-indicator\n");
		assert.deepEqual(log(target), [
			"base", "ci-content",
			...names.slice(0, -1),
			"indicator",
			"record upstream sync inputs (diagnostic subset)",
		]);
	} finally {
		cleanup(fixture, target);
	}
});

test("recovery prerequisites replay as ordered ranges while presentation remains independent", () => {
	const fixture = buildFixture();
	const names = [
		"slow-hook-tui-only",
		"defer-threshold-compaction",
		"startup-submit-readiness",
		"cold-start-retry",
		"compaction-boundary-insert",
		"async-compaction",
		"session-compression",
		"message-origin",
	];
	let predecessor = "upstream-main";
	let content = "";
	const args = ["--upstream", fixture.upstream, "--ci", fixture.ci];
	for (const name of names) {
		content += `${name}\n`;
		const branch = `patch/${name}`;
		const tip = fixture.file("recovery.txt", content, name, branch, predecessor);
		args.push("--patch", `${name}=${tip}`);
		predecessor = branch;
	}
	const retry = fixture.file("retry.txt", "startup model\n", "retry-startup-model", "patch/retry-startup-model", "patch/cold-start-retry");
	args.push("--patch", `retry-startup-model=${retry}`);
	const presentation = fixture.file("presentation.txt", "visible errors\n", "presentation", "patch/retry-error-presentation");
	args.push("--patch", `retry-error-presentation=${presentation}`);
	const { target } = replay(fixture, args);
	try {
		assert.equal(readFileSync(join(target, "recovery.txt"), "utf8"), content);
		assert.equal(readFileSync(join(target, "retry.txt"), "utf8"), "startup model\n");
		assert.equal(readFileSync(join(target, "presentation.txt"), "utf8"), "visible errors\n");
		const boundary = names.indexOf("compaction-boundary-insert");
		assert.deepEqual(log(target), [
			"base", "ci-content",
			...names.slice(0, boundary),
			"retry-startup-model",
			...names.slice(boundary, -1),
			"presentation",
			"message-origin",
			"record upstream sync inputs (diagnostic subset)",
		]);
	} finally {
		cleanup(fixture, target);
	}
});

test("session compression applies only its async-compaction range in the next step", () => {
	const fixture = buildFixture();
	const background = fixture.file("storage.txt", "usage-aware publication\n", "background", "patch/async-compaction");
	const compression = fixture.file("storage.txt", "usage-aware publication\ncompressed publication\n", "compression", "patch/session-compression", "patch/async-compaction");
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream, "--ci", fixture.ci,
		"--patch", `async-compaction=${background}`,
		"--patch", `session-compression=${compression}`,
	]);
	try {
		assert.equal(readFileSync(join(target, "storage.txt"), "utf8"), "usage-aware publication\ncompressed publication\n");
		assert.deepEqual(log(target), [
			"base", "ci-content", "background",
			"compression", "record upstream sync inputs (diagnostic subset)",
		]);
	} finally {
		cleanup(fixture, target);
	}
});

test("upstream websocket declarations support independent consumers without duplicate repair input", () => {
	const fixture = buildFixture();
	const deps = JSON.stringify({ devDependencies: { "@types/ws": "8.18.2", ws: "8.21.0" } });
	const upstream = fixture.file("packages/chord/package.json", deps, "upstream websocket declarations", "upstream-main");
	const single = fixture.file("binary.txt", "portable entry\n", "single", "patch/single-executable");
	const thinking = fixture.file("thinking.txt", "thinking preview\n", "thinking", "patch/thinking-preview");
	const { target } = replay(fixture, [
		"--upstream", upstream, "--ci", fixture.ci,
		"--patch", `thinking-preview=${thinking}`, "--patch", `single-executable=${single}`,
	]);
	try {
		assert.equal(readFileSync(join(target, "packages/chord/package.json"), "utf8"), deps);
		assert.equal(readFileSync(join(target, "binary.txt"), "utf8"), "portable entry\n");
		assert.equal(readFileSync(join(target, "thinking.txt"), "utf8"), "thinking preview\n");
		assert.deepEqual(log(target), [
			"base", "upstream websocket declarations", "ci-content",
			"single", "thinking",
			"record upstream sync inputs (diagnostic subset)",
		]);
	} finally {
		cleanup(fixture, target);
	}
});

for (const diagnostic of [false, true]) {
	test(`retired test-dependency input is rejected (diagnostic=${diagnostic})`, () => {
		const fixture = buildFixture();
		try {
			const { out } = replay(fixture, [
				"--upstream", fixture.upstream, "--ci", fixture.ci,
				"--patch", `chord-websocket-test-deps=${fixture.upstream}`,
			], { expectFail: true, diagnostic });
			assert.match(out, /unknown patch input name: chord-websocket-test-deps/);
		} finally {
			cleanup(fixture);
		}
	});
}

test("replay keeps each original author and bot-authors the input marker", () => {
	const fixture = buildFixture();
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream,
		"--ci", fixture.ci,
		"--patch", `model-refresh=${fixture.aaa}`,
	]);
	try {
		const row = (rev, fmt) => execFileSync("git", ["log", "-1", `--format=${fmt}`, rev], { cwd: target, encoding: "utf8" }).trim();
		const originalDate = execFileSync("git", ["log", "-1", "--format=%aI", fixture.aaa], { cwd: fixture.dir, encoding: "utf8" }).trim();
		assert.equal(row("HEAD~1", "%s"), "aaa");
		assert.equal(row("HEAD~1", "%an"), "t");
		assert.equal(row("HEAD~1", "%ae"), "t@invalid");
		assert.equal(row("HEAD~1", "%aI"), originalDate);
		assert.equal(row("HEAD~1", "%cn"), "github-actions[bot]");
		assert.equal(row("HEAD~1", "%ce"), "41898282+github-actions[bot]@users.noreply.github.com");
		assert.match(row("HEAD~1", "%B"), new RegExp(`^Downstream-Input: patch/model-refresh ${fixture.aaa}$`, "m"));
		assert.equal(row("HEAD", "%s"), "record upstream sync inputs (diagnostic subset)");
		assert.equal(row("HEAD", "%an"), "github-actions[bot]");
		assert.equal(row("HEAD", "%ae"), "41898282+github-actions[bot]@users.noreply.github.com");
		assert.equal(row("HEAD", "%cn"), "github-actions[bot]");
	} finally {
		cleanup(fixture, target);
	}
});

test("conflict-deferred WIP and fixup commits keep their authors while generated commits stay bot-authored", () => {
	const fixture = buildFixture();
	const base = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
	const upstream = fixture.file("conflict.txt", base, "conflict base", "upstream-main");
	const commitAs = (name, email, date, message) => {
		execFileSync("git", ["add", "--", "conflict.txt"], { cwd: fixture.dir });
		execFileSync("git", ["commit", "-q", "-m", message], {
			cwd: fixture.dir,
			env: {
				...process.env,
				GIT_AUTHOR_NAME: name,
				GIT_AUTHOR_EMAIL: email,
				GIT_AUTHOR_DATE: date,
				GIT_COMMITTER_NAME: name,
				GIT_COMMITTER_EMAIL: email,
				GIT_COMMITTER_DATE: date,
			},
		});
		return fixture.run("git rev-parse HEAD").trim();
	};
	fixture.run(`git checkout -q -B patch/skill-overrides ${upstream}`);
	writeFileSync(join(fixture.dir, "conflict.txt"), base.replace("line1", "wip-line1").replace("line20", "wip-line20"));
	const wip = commitAs("WIP Author", "wip@invalid", "2020-02-03T04:05:06Z", "WIP: temporary conflicting edit");
	writeFileSync(join(fixture.dir, "conflict.txt"), base.replace("line20", "wip-line20"));
	const fixup = commitAs("Fixup Author", "fixup@invalid", "2020-02-04T05:06:07Z", "fixup! WIP: temporary conflicting edit");
	fixture.run(`git checkout -q -B ci ${upstream}`);
	writeFileSync(join(fixture.dir, "conflict.txt"), base.replace("line1", "ci-line1"));
	fixture.run("git add -- conflict.txt");
	fixture.run("git commit -q -m ci-conflict");
	const ci = fixture.run("git rev-parse HEAD").trim();
	const { target, out } = replay(fixture, [
		"--upstream", upstream,
		"--ci", ci,
		"--patch", `skill-overrides=${fixup}`,
	]);
	try {
		assert.match(out, /deferred 1 intermediate conflicts while replaying patch\/skill-overrides /);
		assert.match(out, new RegExp(`kept conflict-deferred replay of patch/skill-overrides ${wip} as empty commit`));
		assert.match(out, new RegExp(`kept conflict-deferred replay of patch/skill-overrides ${fixup} as empty commit`));
		assert.doesNotMatch(out, /dropped empty replay of patch\/skill-overrides [0-9a-f]{40} \(absorbed upstream\)/);
		assert.deepEqual(log(target), [
			"base",
			"conflict base",
			"ci-conflict",
			"WIP: temporary conflicting edit",
			"fixup! WIP: temporary conflicting edit",
			"align patch/skill-overrides replay to integration tree",
			"record upstream sync inputs (diagnostic subset)",
		]);
		const row = (rev, fmt) => execFileSync("git", ["log", "-1", `--format=${fmt}`, rev], { cwd: target, encoding: "utf8" }).trim();
		const originalDate = (sha) => execFileSync("git", ["log", "-1", "--format=%aI", sha], { cwd: fixture.dir, encoding: "utf8" }).trim();
		for (const [rev, name, email, sha] of [
			["HEAD~3", "WIP Author", "wip@invalid", wip],
			["HEAD~2", "Fixup Author", "fixup@invalid", fixup],
		]) {
			assert.equal(row(rev, "%an"), name);
			assert.equal(row(rev, "%ae"), email);
			assert.equal(row(rev, "%aI"), originalDate(sha));
			assert.equal(row(rev, "%cn"), "github-actions[bot]");
			assert.equal(row(rev, "%ce"), "41898282+github-actions[bot]@users.noreply.github.com");
			assert.match(row(rev, "%B"), new RegExp(`^Downstream-Input: patch/skill-overrides ${sha}$`, "m"));
		}
		assert.equal(row("HEAD~1", "%an"), "github-actions[bot]");
		assert.equal(row("HEAD~1", "%ae"), "41898282+github-actions[bot]@users.noreply.github.com");
		assert.equal(row("HEAD~1", "%cn"), "github-actions[bot]");
		assert.equal(row("HEAD", "%an"), "github-actions[bot]");
		assert.equal(row("HEAD", "%ae"), "41898282+github-actions[bot]@users.noreply.github.com");
		assert.equal(readFileSync(join(target, "conflict.txt"), "utf8"), base.replace("line1", "ci-line1").replace("line20", "wip-line20"));
	} finally {
		cleanup(fixture, target);
	}
});

test("a wide intermediate conflict still reaches the net-merge tree", () => {
	// More unmerged paths than a pipe buffer. grep -q must not hide them.
	const fixture = buildFixture();
	const count = 12000;
	const wide = join(fixture.dir, "wide");
	mkdirSync(wide);
	fixture.run("git checkout -q upstream-main");
	for (let i = 0; i < count; i++) writeFileSync(join(wide, String(i)), "v1\n");
	execFileSync("git", ["add", "wide"], { cwd: fixture.dir });
	fixture.run("git commit -q -m wide-base");
	const base = fixture.run("git rev-parse HEAD").trim();
	for (let i = 0; i < count; i++) writeFileSync(join(wide, String(i)), "v2\n");
	execFileSync("git", ["add", "wide"], { cwd: fixture.dir });
	fixture.run("git commit -q -m wide-upstream");
	const upstream = fixture.run("git rev-parse HEAD").trim();
	fixture.run(`git checkout -q -B patch/skill-overrides ${base}`);
	for (let i = 0; i < count; i++) writeFileSync(join(wide, String(i)), "v1-patch\n");
	execFileSync("git", ["add", "wide"], { cwd: fixture.dir });
	fixture.run("git -c user.name=wide -c user.email=wide@invalid commit -q -m wide-conflict");
	writeFileSync(join(fixture.dir, "extra.txt"), "kept\n");
	for (let i = 0; i < count; i++) writeFileSync(join(wide, String(i)), "v2\n");
	execFileSync("git", ["add", "wide", "extra.txt"], { cwd: fixture.dir });
	fixture.run("git -c user.name=wide -c user.email=wide@invalid commit -q -m wide-net");
	const tip = fixture.run("git rev-parse HEAD").trim();
	fixture.run("git checkout -q upstream-main");
	const { target, out } = replay(fixture, [
		"--upstream", upstream, "--ci", fixture.ci,
		"--patch", `skill-overrides=${tip}`,
	]);
	try {
		assert.equal(readFileSync(join(target, "extra.txt"), "utf8"), "kept\n");
		assert.equal(readFileSync(join(target, "wide", "0"), "utf8"), "v2\n");
		assert.equal(readFileSync(join(target, "wide", String(count - 1)), "utf8"), "v2\n");
		assert.match(out, /deferred [0-9]+ intermediate conflicts while replaying patch\/skill-overrides /);
		assert.doesNotMatch(out, /replay of patch\/skill-overrides [0-9a-f]{40} failed/);
		const author = execFileSync("git", ["log", "-1", "--format=%an <%ae>", "--grep", "wide-net"], { cwd: target, encoding: "utf8" }).trim();
		assert.equal(author, "wide <wide@invalid>");
	} finally {
		cleanup(fixture, target);
	}
});

test("the same inputs replay to the same commit ids", () => {
	const fixture = buildFixture();
	const args = ["--upstream", fixture.upstream, "--ci", fixture.ci, "--patch", `model-refresh=${fixture.aaa}`];
	const first = replay(fixture, args);
	const second = replay(fixture, args);
	try {
		const ids = (repo) => execSync("git log --format=%H", { cwd: repo, encoding: "utf8" });
		const tree = (repo) => execSync("git rev-parse HEAD^{tree}", { cwd: repo, encoding: "utf8" });
		assert.equal(ids(first.target), ids(second.target));
		assert.equal(tree(first.target), tree(second.target));
	} finally {
		cleanup(fixture, first.target);
		rmSync(second.target, { recursive: true, force: true });
	}
});

test("a commit already present is dropped and the later author is kept", () => {
	const fixture = buildFixture();
	fixture.run("git checkout -q -B patch/skill-overrides upstream-main");
	execFileSync("bash", ["-c", "printf 'ci-edited\\n' > f.txt && git add f.txt"], { cwd: fixture.dir });
	fixture.run("git -c user.name=absorbed -c user.email=absorbed@invalid commit -q -m absorbed-same");
	execFileSync("bash", ["-c", "printf 'skill\\n' > skill.txt && git add skill.txt"], { cwd: fixture.dir });
	fixture.run("git -c user.name=skill-author -c user.email=skill@invalid commit -q -m skill-added");
	const tip = fixture.run("git rev-parse HEAD").trim();
	fixture.run("git checkout -q upstream-main");
	const { target, out } = replay(fixture, [
		"--upstream", fixture.upstream, "--ci", fixture.ci,
		"--patch", `skill-overrides=${tip}`,
	]);
	try {
		assert.match(out, /dropped empty replay of patch\/skill-overrides [0-9a-f]{40} \(absorbed upstream\)/);
		assert.ok(!log(target).includes("absorbed-same"));
		assert.ok(log(target).includes("skill-added"));
		const author = execFileSync("git", ["log", "-1", "--format=%an <%ae>", "--grep", "skill-added"], { cwd: target, encoding: "utf8" }).trim();
		assert.equal(author, "skill-author <skill@invalid>");
		assert.equal(readFileSync(join(target, "f.txt"), "utf8"), "ci-edited\n");
		assert.equal(readFileSync(join(target, "skill.txt"), "utf8"), "skill\n");
		assert.equal(execFileSync("git", ["log", "-1", "--format=%an", "HEAD"], { cwd: target, encoding: "utf8" }).trim(), "github-actions[bot]");
	} finally {
		cleanup(fixture, target);
	}
});

for (const consumer of ["single-executable", "thinking-preview", "env-native-test-fixtures"]) {
	test(`${consumer} still rejects an empty integration`, () => {
		const fixture = buildFixture();
		const { target, out } = replay(fixture, [
			"--upstream", fixture.upstream, "--ci", fixture.ci,
			"--patch", `${consumer}=${fixture.upstream}`,
		], { expectFail: true });
		try {
			assert.ok(out.includes(`Empty patch integration for merge patch/${consumer} branch`));
		} finally {
			cleanup(fixture, target);
		}
	});
}

for (const [ancestor, descendant] of [
	["session-shutdown-contract", "model-refresh"],
	["session-shutdown-contract", "agent-run-failure-seam"],
	["model-refresh", "model-refresh-session-rebind"],
	["model-refresh", "single-executable"],
	["single-executable", "plugin-dependency-updates"],
	["single-executable", "sigstore-pins"],
	["shared-transport-subpaths", "align-minimatch-pin"],
	["slow-hook-tui-only", "defer-threshold-compaction"],
	["defer-threshold-compaction", "startup-submit-readiness"],
	["startup-submit-readiness", "cold-start-retry"],
	["cold-start-retry", "retry-startup-model"],
	["cold-start-retry", "compaction-boundary-insert"],
	["session-compression", "message-origin"],
	["message-origin", "request-switch-notices"],
	["request-switch-notices", "session-model-overrides"],
	["compaction-boundary-insert", "async-compaction"],
	["async-compaction", "session-compression"],
	["message-origin", "collapse-expanded-input"],
	["long-turn-runner", "lease-auto-detached-tasks"],
	["long-turn-runner", "explicit-background-tool-mode"],
	["collapse-expanded-input", "prompt-invocation-cards"],
	["retry-non-retryable-patterns", "ws-cached-empty-delta"],
	["codex-websocket-recovery", "responses-websocket-transport"],
	["responses-websocket-transport", "request-compression"],
	["request-compression", "shared-transport"],
	["request-compression", "align-ws-pin"],
	["shared-transport", "shared-transport-subpaths"],
	["slash-command-argument-completion", "tab-completion-menu"],
	["ws-retry-jitter", "forever-retry"],
	["responses-websocket-transport", "provider-transport-indicator"],
]) {
	test(`${descendant} rejects a tip missing ${ancestor}`, () => {
		const fixture = buildFixture();
		const predecessor = fixture.file("predecessor.txt", "prerequisite\n", ancestor, `patch/${ancestor}`);
		const bad = fixture.file("descendant.txt", "missing prerequisite\n", descendant, `patch/${descendant}`);
		const { target, out } = replay(fixture, [
			"--upstream", fixture.upstream, "--ci", fixture.ci,
			"--patch", `${ancestor}=${predecessor}`,
			"--patch", `${descendant}=${bad}`,
		], { expectFail: true });
		try {
			assert.ok(out.includes(`patch/${descendant} must descend from patch/${ancestor}`));
		} finally {
			cleanup(fixture, target);
		}
	});
}

test("--check passes when the workflow fetch list matches the recorded inputs", () => {
	let status = 0;
	let err = "";
	try {
		execFileSync("bash", [SCRIPT, "--check"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		status = error.status ?? 1;
		err = String(error.stderr ?? "");
	}
	assert.equal(status, 0, err);
});

test("native fixture owner is independent, countable and last without changing unrelated owners", () => {
	const fixture = buildFixture();
	const overrides = fixture.file("locale.txt", "locale\n", "locale", "patch/env-overrides");
	const freebsd = fixture.file("freebsd.txt", "freebsd\n", "freebsd", "patch/freebsd-support");
	fixture.file("packages/env/test/daemon.ts", "target oracle\n", "oracle", "patch/env-native-test-fixtures");
	const native = fixture.file("packages/env/test/remote.test.ts", "native observations\n", "observations", "patch/env-native-test-fixtures", "patch/env-native-test-fixtures");
	const { target } = replay(fixture, [
		"--upstream", fixture.upstream, "--ci", fixture.ci,
		"--patch", `env-native-test-fixtures=${native}`,
		"--patch", `freebsd-support=${freebsd}`,
		"--patch", `env-overrides=${overrides}`,
	]);
	try {
		assert.deepEqual(log(target), ["base", "ci-content", "locale", "freebsd", "oracle", "observations", "record upstream sync inputs (diagnostic subset)"]);
		assert.equal(readFileSync(join(target, "locale.txt"), "utf8"), "locale\n");
		assert.equal(readFileSync(join(target, "freebsd.txt"), "utf8"), "freebsd\n");
		assert.equal(fixture.run(`git merge-base ${native} ${fixture.upstream}`).trim(), fixture.upstream);
		assert.deepEqual(execSync('git diff --name-only HEAD~3 HEAD~1', { cwd: target, encoding: "utf8" }).trim().split("\n"), ["packages/env/test/daemon.ts", "packages/env/test/remote.test.ts"]);
	} finally {
		cleanup(fixture, target);
	}
});

test("complete vectors require the native fixture owner", () => {
	const fixture = buildFixture();
	const order = readFileSync(SCRIPT, "utf8").match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	try {
		const { out } = replay(fixture, [
			"--upstream", fixture.upstream, "--ci", fixture.ci,
			...order.filter(name => name !== "env-native-test-fixtures").flatMap(name => ["--patch", `${name}=${fixture.upstream}`]),
		], { expectFail: true, diagnostic: false });
		assert.match(out, /missing explicit input patch\/env-native-test-fixtures/);
	} finally {
		cleanup(fixture);
	}
});

test("complete vectors require the process ownership owner", () => {
	const fixture = buildFixture();
	const order = readFileSync(SCRIPT, "utf8").match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	try {
		const { out } = replay(fixture, [
			"--upstream", fixture.upstream, "--ci", fixture.ci,
			...order.filter(name => name !== "process-ownership").flatMap(name => ["--patch", `${name}=${fixture.upstream}`]),
		], { expectFail: true, diagnostic: false });
		assert.match(out, /missing explicit input patch\/process-ownership/);
	} finally {
		cleanup(fixture);
	}
});

test("native workflow gate binds daemon metadata to build targets and keeps Darwin red control", () => {
	const workflow = readFileSync(join(ROOT, ".github/workflows/env.yml"), "utf8");
	const builds = readFileSync(join(ROOT, ".github/workflows/env-daemons.yml"), "utf8");
	assert.ok(builds.includes("matrix: ${{ fromJSON(needs.platform-matrix.outputs.build) }}"));
	assert.ok(workflow.includes("matrix: ${{ fromJSON(needs.platform-matrix.outputs.native) }}"));
	const generated = execFileSync(process.execPath, [join(ROOT, "scripts/ci-platform-matrix.mjs"), "all"], {
		encoding: "utf8",
	});
	const buildTargets = JSON.parse(generated.split("\n").find((line) => line.startsWith("build=")).slice(6)).include;
	const nativeTargets = JSON.parse(generated.split("\n").find((line) => line.startsWith("native=")).slice(7)).include;
	for (const [name, target] of [
		["linux-x64", "x86_64-unknown-linux-musl"], ["linux-arm64", "aarch64-unknown-linux-musl"],
		["darwin-x64", "x86_64-apple-darwin"], ["darwin-arm64", "aarch64-apple-darwin"],
		["windows-x64", "x86_64-pc-windows-msvc"], ["windows-arm64", "aarch64-pc-windows-msvc"],
	]) {
		assert.ok(buildTargets.some((row) => row.target === target && row.name === name), `missing daemon ${name}`);
		assert.ok(nativeTargets.some((row) => row.name === name), `missing native test for ${name}`);
	}
	assert.ok(workflow.includes("PI_ENV_DAEMON_TARGET: ${{ matrix.name }}"));
	assert.ok(workflow.includes("PI_ENV_DAEMON_TARGET: darwin-arm64"));
	assert.ok(workflow.includes("run: softwareupdate --install-rosetta --agree-to-license"));
	assert.ok(workflow.indexOf('PI_ENV_DAEMON="$daemon" npx vitest --run') < workflow.indexOf("Reject a wrong Darwin daemon target oracle"));
	assert.equal((workflow.match(/--reporter=verbose --disableConsoleIntercept/g) ?? []).length, 2);
	assert.ok(workflow.includes("assert.equal(run.status, 1);"));
	assert.ok(workflow.includes("assert.equal(oracle[0].status, 'failed');"));
	const sync = readFileSync(join(ROOT, ".github/workflows/upstream-sync.yml"), "utf8");
	// The pre-push gates compile with the same pinned Bun the release uses; a floating compiler is forbidden everywhere.
	assert.doesNotMatch(sync, /bun-version: ["']?latest/);
	assert.ok(sync.includes("refs/heads/patch/env-native-test-fixtures:refs/remotes/origin/patch/env-native-test-fixtures"));
	assert.ok(sync.includes("            env-native-test-fixtures \\\n"));
	const order = readFileSync(SCRIPT, "utf8").match(/^PATCH_ORDER=\(\n([\s\S]*?)^\)/m)[1].trim().split(/\s+/);
	assert.equal(order.length, 86);
	assert.ok(sync.includes("refs/heads/patch/session-model-overrides:refs/remotes/origin/patch/session-model-overrides"));
	assert.ok(sync.includes("refs/heads/patch/forever-retry:refs/remotes/origin/patch/forever-retry"));
	assert.ok(sync.includes("refs/heads/patch/request-switch-notices:refs/remotes/origin/patch/request-switch-notices"));
	assert.ok(sync.includes("            request-switch-notices \\\n"));
	assert.ok(sync.includes("refs/heads/patch/host-tool-ownership:refs/remotes/origin/patch/host-tool-ownership"));
	assert.ok(sync.includes("            host-tool-ownership \\\n"));
	assert.ok(sync.includes("refs/heads/patch/lease-auto-detached-tasks:refs/remotes/origin/patch/lease-auto-detached-tasks"));
	assert.ok(sync.includes("            lease-auto-detached-tasks \\\n"));
	assert.equal(order[order.indexOf("env-process-output-drain") + 1], "env-http-timeout-range");
	assert.equal(order[0], "session-shutdown-contract");
	assert.equal(order.filter(name => name === "session-shutdown-contract").length, 1);
	assert.equal(order[order.indexOf("async-compaction") + 1], "session-compression");
	assert.ok(sync.includes("refs/heads/patch/extension-node-toolchain:refs/remotes/origin/patch/extension-node-toolchain"));
	assert.ok(sync.includes("            extension-node-toolchain \\\n"));
	assert.equal(order[order.indexOf("process-ownership") + 1], "host-tool-ownership");
	assert.equal(order[order.indexOf("host-tool-ownership") + 1], "procward-vendor");
	assert.equal(order[order.indexOf("procward-vendor") + 1], "extension-node-toolchain");
	assert.ok(sync.includes("refs/heads/patch/session-compression:refs/remotes/origin/patch/session-compression"));
	assert.ok(sync.includes("            session-compression \\\n"));
	for (const file of ["session-disk-compression.test.ts", "agent-session-runtime-events.test.ts"]) {
		assert.ok(sync.includes(`test/${file}`));
	}
	for (const file of ["session-compression.test.ts", "session-compression-cli.test.ts", "session-compression-integration.test.ts"]) {
		assert.ok(!sync.includes(`test/${file}`));
	}
	const downstreamChanges = readFileSync(join(ROOT, "docs/downstream-changes.md"), "utf8");
	assert.equal(order.at(-1), "output-budget");
	assert.equal(order[order.indexOf("request-compression") + 1], "shared-transport");
	assert.equal(order[order.indexOf("shared-transport") + 1], "llama-compression-probe");
	assert.ok(sync.includes("refs/heads/patch/shared-transport:refs/remotes/origin/patch/shared-transport"));
	assert.ok(sync.includes("            shared-transport \\\n"));
	assert.equal(order[order.indexOf("llama-compression-probe") + 1], "radius-intro-quit");
	assert.equal(order[order.indexOf("tui-unconsumed-input") + 1], "p4-mac-xcode-26");
	assert.equal(order[order.indexOf("p4-mac-xcode-26") + 1], "node-extension-runtime");
	assert.equal(order[order.indexOf("node-extension-runtime") + 1], "concurrent-session-branches");
	assert.equal(order[order.indexOf("concurrent-session-branches") + 1], "tui-native-o3");
	assert.equal(order[order.indexOf("tui-native-o3") + 1], "explicit-background-tool-mode");
	assert.equal(order[order.indexOf("explicit-background-tool-mode") + 1], "align-ws-pin");
	assert.equal(order[order.indexOf("align-ws-pin") + 1], "shared-transport-subpaths");
	assert.ok(sync.includes("refs/heads/openspec:refs/remotes/origin/openspec"));
	assert.ok(sync.includes("refs/heads/patch/process-ownership:refs/remotes/origin/patch/process-ownership"));
	assert.ok(sync.includes("            process-ownership \\\n"));
	assert.ok(sync.includes("refs/heads/patch/host-tool-ownership:refs/remotes/origin/patch/host-tool-ownership"));
	assert.ok(sync.includes("            host-tool-ownership \\\n"));
	assert.equal(order[order.indexOf("single-executable") + 1], "env-process-output-drain");
	assert.equal(order[order.indexOf("env-process-output-drain") + 1], "env-http-timeout-range");
	assert.equal(order[order.indexOf("env-http-timeout-range") + 1], "agent-run-failure-seam");
	assert.ok(!order.includes("p4-subagent-test-rules"));
	assert.ok(!sync.includes("refs/heads/patch/p4-subagent-test-rules"));
	assert.ok(!sync.includes("            p4-subagent-test-rules \\\n"));
	assert.ok(!order.includes("env-http-response-release"));
	assert.ok(!sync.includes("refs/heads/patch/env-http-response-release"));
	assert.ok(!sync.includes("            env-http-response-release \\\n"));
	assert.ok(!order.includes("chord-registry-gc-observation"));
	assert.ok(!sync.includes("refs/heads/patch/chord-registry-gc-observation"));
	assert.ok(!sync.includes("            chord-registry-gc-observation \\\n"));
	assert.ok(!order.includes("mimo-thinking-toggle-test"));
	assert.ok(!sync.includes("refs/heads/patch/mimo-thinking-toggle-test"));
	assert.ok(!order.includes("env-windows-http-cancel"));
	assert.ok(!sync.includes("env-windows-http-cancel"));
	assert.deepEqual(order.slice(-29), [
		"sigstore-pins",
		"roam-terminal-archive",
		"roam-vault-archive-boundary",
		"collapse-expanded-input",
		"prompt-invocation-cards",
		"plugin-dependency-updates",
		"long-turn-runner",
		"lease-auto-detached-tasks",
		"tui-prompt-feedback",
		"process-ownership",
		"host-tool-ownership",
		"procward-vendor",
		"extension-node-toolchain",
		"bun-native-sdk-import",
		"distribution-retry-defaults",
		"distribution-default-settings",
		"stabilize-extension-message-clicks",
		"tui-unconsumed-input",
		"p4-mac-xcode-26",
		"node-extension-runtime",
		"concurrent-session-branches",
		"tui-native-o3",
		"explicit-background-tool-mode",
		"align-ws-pin",
		"shared-transport-subpaths",
		"align-minimatch-pin",
		"xai-grok5-sse-request",
		"audit-ws-minimatch",
		"output-budget",
	]);
	for (const name of ["retry-startup-model", "procward-vendor", "env-process-output-drain", "env-http-timeout-range", "chord-sync-test-timeout", "env-windows-rename-retry", "ai-gc-weakref-settle", "collapse-expanded-input", "prompt-invocation-cards", "plugin-dependency-updates", "long-turn-runner", "tui-prompt-feedback", "bun-native-sdk-import", "llama-compression-probe", "radius-intro-quit", "p4-mac-xcode-26", "extension-node-toolchain", "node-extension-runtime", "concurrent-session-branches", "tui-native-o3", "explicit-background-tool-mode", "align-ws-pin", "shared-transport-subpaths"]) {
		assert.ok(sync.includes(`refs/heads/patch/${name}:refs/remotes/origin/patch/${name}`));
		assert.ok(sync.includes(`            ${name} \\\n`));
		assert.ok(downstreamChanges.includes(`patch/${name}`));
	}
	assert.ok(sync.includes("refs/heads/patch/preserve-tool-arguments-json:refs/remotes/origin/patch/preserve-tool-arguments-json"));
	assert.ok(sync.includes("            preserve-tool-arguments-json \\\n"));
	assert.ok(!order.includes("model-catalog-test-fixtures"));
	assert.ok(!sync.includes("refs/heads/patch/model-catalog-test-fixtures"));
	assert.ok(!sync.includes("            model-catalog-test-fixtures \\\n"));
	assert.ok(downstreamChanges.includes("patch/env-native-test-fixtures"));
	assert.ok(downstreamChanges.includes("patch/model-catalog-test-fixtures"));
	assert.ok(downstreamChanges.includes("Tests and assertions remain upstream; no skip is added."));
});
