import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { classifyJob, decide, failingStepLines, PROFILES } from "./ci-infra-retry.mjs";

const fixture = (name) => readFileSync(join(import.meta.dirname, "fixtures", "ci-infra-retry", name), "utf8");
const job = (conclusion, name = "build-target (x)") => ({ id: 1, name, conclusion });
const classify = (conclusion, { annotations = [], log = "" } = {}) => classifyJob({ job: job(conclusion), annotations, log });
const errorLog = (...lines) => ["##[group]Run step", ...lines, "##[error]Process completed with exit code 1."].join("\n");

test("a job that never got a hosted runner is a capacity failure", () => {
	const result = classify("cancelled", {
		annotations: ["Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.", "The job was not acquired by Runner of type hosted even after multiple attempts"],
	});
	assert.equal(result.kind, "capacity");
	assert.equal(result.retry, true);
});

test("cancellation by a person or a newer run is never retried, even next to platform messages", () => {
	for (const note of ["The run was canceled by @xz-dev.", "Canceling since a higher priority waiting request for 'ci-main' exists"]) {
		const result = classify("cancelled", { annotations: [note, "The operation was canceled.", "The job was not acquired by Runner of type hosted"] });
		assert.equal(result.kind, "superseded");
		assert.equal(result.retry, false);
	}
});

test("runner shutdown and lost communication are runner-lost failures", () => {
	for (const note of [
		"The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.",
		"The hosted runner: GitHub Actions 1000041437 lost communication with the server. Verify the machine is running and has a healthy network connection.",
		"The hosted runner encountered an error while running your job. (Error Type: Disconnect).",
		"Received request to deprovision: The request was cancelled by the remote provider.",
	]) {
		assert.equal(classify("failure", { annotations: [note] }).kind, "runner-lost", note);
	}
	assert.equal(classify("cancelled", { annotations: ["The operation was canceled."] }).retry, false, "a bare cancellation message proves nothing");
});

test("the FreeBSD VM npm ETIMEDOUT from run 48460003730's period is a network failure", () => {
	const result = classify("failure", { log: fixture("freebsd-npm-etimedout.txt") });
	assert.equal(result.kind, "network", result.reason);
});

test("network, registry and toolchain download errors are retryable only in the failing step", () => {
	for (const line of [
		"npm error code ECONNRESET",
		"error: failed to download from `https://index.crates.io/config.json`",
		"curl: (56) OpenSSL SSL_read: Connection reset by peer, errno 104",
		"fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com",
		"error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly",
		"Error: getaddrinfo EAI_AGAIN registry.npmjs.org",
		"HttpError: 503 Service Unavailable",
		"Failed to download archive https://ziglang.org/download/0.15/zig.tar.xz",
	]) {
		assert.equal(classify("failure", { log: errorLog("running install", line) }).kind, "network", line);
	}
	const early = ["##[group]Run npm ci", "npm warn ECONNRESET retrying", ...Array.from({ length: 200 }, (_, i) => `line ${i}`), "Lint found a problem", "##[error]Process completed with exit code 1."].join("\n");
	assert.equal(classify("failure", { log: early }).retry, false, "a recovered warning far above the failure is not the cause");
});

test("a Node fetch failure caused by ETIMEDOUT or EHOSTUNREACH is a network failure, other TypeErrors are not", () => {
	const fetchFailed = errorLog(
		"TypeError: fetch failed",
		"    at async download (file:///home/runner/work/pi/pi/scripts/lib/freebsd-pkg-runtime.mjs:62:19) {",
		"  [cause]: AggregateError [ETIMEDOUT]: ",
		"    code: 'ETIMEDOUT',",
		"      Error: connect ETIMEDOUT 163.237.194.42:443",
		"      Error: connect EHOSTUNREACH 2001:4978:1000:1395::50:2:443 - Local (:::0)",
	);
	const result = classify("failure", { log: fetchFailed });
	assert.equal(result.kind, "network", result.reason);
	assert.equal(result.retry, true);
	// Without a network code, "fetch failed" alone is not proof of an infrastructure failure.
	assert.equal(classify("failure", { log: errorLog("TypeError: fetch failed") }).retry, false);
	// A genuine TypeError in the code under test still vetoes, even next to a network error.
	const realTypeError = classify("failure", { log: errorLog("connect ETIMEDOUT 10.0.0.1:443", "TypeError: fetch failed", "TypeError: x.map is not a function") });
	assert.equal(realTypeError.kind, "real");
	assert.equal(classify("failure", { log: errorLog("TypeError: Cannot read properties of undefined", "code: 'ETIMEDOUT'") }).kind, "real");
	assert.equal(classify("failure", { log: errorLog("TypeError: fetch failed", "code: 'ETIMEDOUT'", "AssertionError: expected 1 to be 2") }).kind, "real");
});

test("real test, assertion and compile failures veto a retry even when a network error is in the log", () => {
	assert.equal(classify("failure", { log: fixture("vitest-assertion-failure.txt") }).kind, "real");
	assert.equal(classify("failure", { log: fixture("windows-env-watch-eperm.txt") }).kind, "real");
	for (const line of [
		"AssertionError: expected 1 to be 2",
		" FAIL  test/a.test.ts > suite > case",
		"# fail 1",
		"not ok 3 - something",
		"✘ Test pastItsDeadline() failed after 15.0 seconds",
		"error TS2345: Argument of type",
		"error[E0308]: mismatched types",
		"test result: FAILED. 1 passed; 1 failed",
	]) {
		const result = classify("failure", { log: errorLog("npm error code ETIMEDOUT", line) });
		assert.equal(result.kind, "real", line);
		assert.equal(result.retry, false);
	}
});

test("release performance failures veto recovered network errors in the same step", () => {
	// Publish 550: the FreeBSD guest recovered a download before the independent cold-version gate failed.
	const annotations = ["ssh exited with code 1"];
	const guest = (line) => classify("failure", { annotations, log: [
		"##[group]Build and accept FreeBSD",
		"Download of corepack failed (ETIMEDOUT); retry 1/4 in 2000 ms",
		`2026-12-27T02:40:09.9520628Z ${line}`,
		"##[error]ssh exited with code 1",
	].join("\n") });
	for (const line of [
		"Error: cold-version 83587ms exceeds 75000ms",
		"Error: freebsd-arm64 cold-version 152000ms: extraction 114000ms, other 38000ms. Limits: extraction 120000ms, other 37500ms",
		"##[error]Error: windows-x64-modern cold-version 300932ms: extraction 300000.8ms, other 931.2ms. Limits: extraction 300000ms, other 2500ms",
		"Error: linux-arm64-gnu invalid cold-version timing: expected nine cold launcher events",
		"Error: freebsd-arm64 cold-version timings differ from command evidence",
		"Error: cold-version truncated launcher timing",
		"##[error]Error: list-models 1234ms exceeds 999ms",
		"Error: linux-arm64-gnu interactiveMs 7123 exceeds authoritative limit 7000",
	]) {
		const result = guest(line);
		assert.equal(result.kind, "real", line);
		assert.equal(result.retry, false);
	}
	assert.equal(guest("::warning::windows-x64-modern cold-version 49973ms: extraction 49041.8ms, other 931.2ms. Extraction exceeds 35000ms").kind, "network");
	const diskFull = guest("Error: cold-version failed after 423ms (1): pi launcher: No space left on device (os error 28)");
	assert.equal(diskFull.kind, "runner-lost");
	assert.equal(diskFull.retry, true);
	assert.equal(guest("Error: failed to download archive").kind, "network");
});

test("failures without any infrastructure signature are not retried", () => {
	assert.equal(classify("failure", { log: fixture("unable-to-resolve-action.txt") }).retry, false, "a bad action ref is a workflow bug");
	assert.equal(classify("failure", { log: errorLog("Verify extension node fallback without a system node") }).retry, false);
	assert.equal(classify("timed_out", { log: "still building\n" }).retry, false);
	assert.equal(classify("failure", {}).retry, false);
});

test("failingStepLines starts at the group that contains the first error", () => {
	const lines = failingStepLines(["##[group]Run a", "a ok", "##[endgroup]", "##[group]Run b", "b out", "##[error]boom", "later"].join("\n"));
	assert.deepEqual(lines.slice(0, 2), ["##[group]Run b", "b out"]);
	assert.ok(!lines.includes("a ok"));
});

const ok = { job: job("success"), kind: "ok", retry: false };
const infra = (kind, name = "j") => ({ job: job("failure", name), kind, retry: true, reason: kind });
const collateral = { job: job("cancelled", "dependent"), kind: "cancelled", retry: false };
const real = { job: job("failure", "tests"), kind: "real", retry: false, reason: "AssertionError" };

test("decide retries when every failed job is infrastructure and cancelled dependents are collateral", () => {
	const decision = decide({ results: [ok, infra("capacity"), collateral], attempt: 1, profile: "release" });
	assert.equal(decision.retry, true);
	assert.equal(decision.delay, PROFILES.release.capacity.delay);
});

test("decide never retries next to a real failure, a supersession or a moved branch tip", () => {
	assert.equal(decide({ results: [infra("capacity"), real], attempt: 1, profile: "release" }).retry, false);
	assert.equal(decide({ results: [infra("network"), { job: job("cancelled"), kind: "superseded", retry: false }], attempt: 1, profile: "ci" }).retry, false);
	assert.equal(decide({ results: [infra("network")], attempt: 1, profile: "ci", headIsTip: false }).retry, false);
	assert.equal(decide({ results: [ok], attempt: 1, profile: "ci" }).retry, false);
	assert.equal(decide({ results: [collateral], attempt: 1, profile: "ci" }).retry, false, "cancelled jobs alone have no proven cause");
});

test("every failure class is bounded by its own attempt cap, the lowest cap in the run wins", () => {
	for (const profile of Object.keys(PROFILES)) {
		for (const [kind, { attempts, delay }] of Object.entries(PROFILES[profile])) {
			assert.equal(decide({ results: [infra(kind)], attempt: attempts - 1, profile }).retry, true, `${profile} ${kind} below cap`);
			assert.equal(decide({ results: [infra(kind)], attempt: attempts, profile }).retry, false, `${profile} ${kind} at cap`);
			assert.equal(decide({ results: [infra(kind)], attempt: 1, profile }).delay, delay);
		}
	}
	const mixed = decide({ results: [infra("capacity"), infra("network")], attempt: PROFILES.release.network.attempts, profile: "release" });
	assert.equal(mixed.retry, false, "a network failure in a capacity chain still stops at the network cap");
	assert.ok(PROFILES.release.capacity.attempts <= 20, "the capacity chain stays within the previous 20-attempt bound");
	assert.ok(PROFILES.ci.network.attempts <= 3);
});

const workflow = (file) => parse(readFileSync(join(import.meta.dirname, "..", ".github/workflows", file), "utf8"));

test("CI reserves macOS for manual runs and does not retry them automatically", () => {
	const ci = workflow("ci.yml");
	assert.deepEqual(ci.on.push.branches, ["main"]);
	assert.deepEqual(ci.on.pull_request.branches, ["main"]);
	assert.ok(Object.hasOwn(ci.on, "workflow_dispatch"));
	assert.match(ci.concurrency.group, /github\.event_name/);
	assert.deepEqual(ci.jobs.test.strategy.matrix, { name: ["coding-agent", "durable", "chord", "other"] });
	assert.equal(ci.jobs.test["runs-on"], "${{ github.event_name == 'workflow_dispatch' && 'macos-latest' || 'ubuntu-latest' }}");
	assert.equal(ci.jobs["pi-roam-tests"].if, "github.event_name == 'push'");
	for (const job of ["build-check", "pi-roam-checks", "pi-roam-register-floor", "mcp-conformance"]) {
		assert.equal(ci.jobs[job].if, "github.event_name != 'workflow_dispatch'");
	}
	assert.ok(workflow("ci-infra-retry.yml").jobs.retry.if.includes("(github.event.workflow_run.name != 'CI' || github.event.workflow_run.event == 'push')"));
});

test("both retry workflows hand the run to the classifier with a profile and cannot loop beyond its caps", () => {
	for (const [file, profile] of [["publish-runner-retry.yml", "release"], ["ci-infra-retry.yml", "ci"]]) {
		const definition = workflow(file);
		const text = readFileSync(join(import.meta.dirname, "..", ".github/workflows", file), "utf8");
		assert.deepEqual(definition.on.workflow_run.types, ["completed"]);
		assert.deepEqual(definition.on.workflow_run.branches, ["main"]);
		assert.deepEqual(definition.permissions, {});
		assert.deepEqual(definition.jobs.retry.permissions, { actions: "write", checks: "read", contents: "read" });
		assert.ok(text.includes(`scripts/ci-infra-retry.mjs ${profile}`), `${file} runs the ${profile} profile`);
		assert.match(definition.jobs.retry.if, /head_repository\.full_name == 'xz-dev\/pi'/);
		assert.match(definition.jobs.retry.if, /conclusion == 'failure'/);
		assert.match(definition.jobs.retry.if, /conclusion == 'cancelled'/);
		assert.ok(definition.jobs.retry["timeout-minutes"] >= 20, "long enough for the capacity delay plus classification");
	}
	assert.deepEqual(workflow("publish-runner-retry.yml").on.workflow_run.workflows, ["Publish GitHub Release"]);
	const covered = workflow("ci-infra-retry.yml").on.workflow_run.workflows;
	for (const name of ["CI", "Environments", "Esc Abort Integration", "Slow Hook Integration", "Nix", "Scoop Bucket"]) {
		assert.ok(covered.includes(name), `${name} is retried on infrastructure failures`);
	}
	assert.ok(!covered.includes("Upstream Sync"), "Upstream Sync is never retried automatically");
});
