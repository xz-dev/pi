#!/usr/bin/env node
// Decides whether a finished GitHub Actions run failed only because of the infrastructure and, if so, reruns just
// its failed jobs. Called by .github/workflows/publish-runner-retry.yml and ci-infra-retry.yml; the policy lives
// here so it is unit-tested (ci-infra-retry.test.mjs) instead of being buried in workflow shell.
//
// A job is retryable only when it was lost by the platform or died on a network / download / toolchain-fetch error.
// Anything that looks like a real test, assertion or compile failure vetoes the retry, and every attempt count is
// bounded per failure class. See docs/ci-infra-retry.md.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// attempts = highest run_attempt that may still be rerun, delay = seconds to wait before the rerun.
// Capacity outages last hours (see publish-runner-retry history), so release runs keep a long chain.
export const PROFILES = {
	release: {
		capacity: { attempts: 20, delay: 600 },
		"runner-lost": { attempts: 5, delay: 60 },
		network: { attempts: 4, delay: 60 },
	},
	ci: {
		capacity: { attempts: 6, delay: 300 },
		"runner-lost": { attempts: 3, delay: 30 },
		network: { attempts: 3, delay: 30 },
	},
};

// Cancellations a person or a newer run caused. These must never be retried.
const SUPERSEDED = [
	/The run was canceled by @/i,
	/Canceling since a higher priority waiting request/i,
	/canceled .* higher priority/i,
];

// The platform never gave the job a machine.
const CAPACITY = [/The job was not acquired by Runner of type/i];

// The machine disappeared or was shut down underneath the job.
const RUNNER_LOST = [
	/The runner has received a shutdown signal/i,
	/The hosted runner:? .*lost communication with the server/i,
	/lost communication with the server/i,
	/The hosted runner encountered an error while running your job/i,
	/Received request to deprovision/i,
	/The self-hosted runner: .* lost communication/i,
	/No space left on device/i,
	/Runner (?:has )?(?:disconnected|stopped|was shut ?down)/i,
];

// Network, package-registry, toolchain or action download errors. Checked against the tail of the failing step only.
const NETWORK = [
	/\b(?:ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EPIPE)\b/,
	/\bERR_SOCKET_TIMEOUT\b|\bUND_ERR_(?:CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT)\b/,
	/getaddrinfo (?:ENOTFOUND|EAI_AGAIN)/,
	/socket hang up/i,
	/network (?:timeout|error)|npm (?:error|ERR!) network/i,
	/TLS handshake timeout|SSL_ERROR_SYSCALL|SSL connection timeout|unexpected EOF/i,
	/Could not resolve host|Temporary failure in name resolution|Connection (?:reset by peer|timed out|refused)/i,
	/curl: \((?:6|7|18|28|35|52|55|56)\)/,
	/RPC failed;|early EOF|unexpected disconnect while reading sideband packet|fatal: unable to access .*(?:Failed to connect|Could not resolve|Connection|SSL|Empty reply|The requested URL returned error: 5\d\d)/i,
	/error sending request for url|spurious network error|failed to download from|error: failed to download|Unable to download|Failed to download (?:action|archive|artifact|file)|Failed to fetch|Could not fetch/i,
	/\b(?:502 Bad Gateway|503 Service (?:Temporarily )?Unavailable|504 Gateway Time-?out)\b|HTTP (?:502|503|504)\b|returned error: 50[234]/i,
	/Our services aren't available right now/i,
	/Artifact download failed|Unable to get ACTIONS_(?:RUNTIME|CACHE)/i,
	/API rate limit exceeded|429 Too Many Requests/i,
];

// A failure that originates in the code under test. Any of these in the failing step means "do not retry".
const REAL_FAILURE = [
	// A recovered download can still be in the log tail when release smoke or aggregation rejects a timing.
	/^\s*(?:##\[error\])?Error: [\w-]+ cold-version \d+ms: extraction /m,
	/^\s*(?:##\[error\])?Error: (?:[\w-]+ (?:invalid )?cold-version timings?\b|cold-version (?:truncated|malformed) launcher timing\b)/m,
	/^\s*(?:##\[error\])?Error: [\w-]+ \d+ms exceeds \d+ms\b/m,
	/^\s*(?:##\[error\])?Error: [\w-]+ \w+Ms \d+ exceeds authoritative limit \d+\b/m,
	/\bAssertionError\b|\bAssertion failed\b|Expectation failed|expect\(.*\)\.to/i,
	/^\s*(?:FAIL|FAILED)\s+\S+/m,
	/\bTests?\s+\d+ failed\b|Test Files\s+\d+ failed|\b[1-9]\d* failing\b/,
	/^\s*# fail [1-9]\d*/m,
	/^\s*not ok \d+/m,
	/✘ Test .* (?:failed|recorded)|✖ .*failed|Test run with \d+ tests? .* failed/,
	/test result: FAILED|\bfailures:\s*$/m,
	/\berror TS\d+:|error\[E\d+\]:|error: could not compile|SyntaxError:|\bTypeError:/,
];

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const STAMP = /^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

export const cleanLog = (log) =>
	log.replace(ANSI, "").split(/\r?\n/).map((line) => line.replace(STAMP, ""));

// The log of the step that failed: from the last ##[group] before the first ##[error] to that error line.
// Without an error marker (timeouts, killed runners) the last 200 lines are used.
export function failingStepLines(log) {
	const lines = cleanLog(log);
	const error = lines.findIndex((line) => line.startsWith("##[error]"));
	if (error < 0) return lines.slice(-200);
	let start = 0;
	for (let i = error; i >= 0; i--) {
		if (lines[i].startsWith("##[group]")) {
			start = i;
			break;
		}
	}
	// Keep the error and the lines right after it (some runners print the reason after the marker).
	return lines.slice(start, error + 6);
}

// The matched text of the first pattern that hits (trimmed for the summary table), or undefined.
const matchAny = (patterns, text) => {
	for (const pattern of patterns) {
		const hit = pattern.exec(text);
		if (hit) return hit[0].trim().replace(/\s+/g, " ").slice(0, 80);
	}
	return undefined;
};

// job: { id, name, conclusion }, annotations: string[], log: string (may be empty when not needed)
export function classifyJob({ job, annotations = [], log = "" }) {
	const notes = annotations.join("\n");
	if (matchAny(SUPERSEDED, notes)) {
		return { kind: "superseded", retry: false, reason: "cancelled by a person or a newer run" };
	}
	if (job.conclusion === "success" || job.conclusion === "skipped" || job.conclusion === "neutral") {
		return { kind: "ok", retry: false, reason: job.conclusion };
	}
	const capacity = matchAny(CAPACITY, notes);
	if (capacity) return { kind: "capacity", retry: true, reason: "no hosted runner was acquired" };

	const step = failingStepLines(log);
	const stepText = step.join("\n");
	// Look for infrastructure signals in the platform's own messages and in the tail of the failing step.
	const tail = step.slice(-80).join("\n");
	const lost = matchAny(RUNNER_LOST, notes) ?? matchAny(RUNNER_LOST, tail);
	// Node reports network-level fetch failures as "TypeError: fetch failed". That is not a code
	// TypeError, so it does not veto a retry when the same step also shows a network error code.
	const vetoText = matchAny(NETWORK, stepText) ? stepText.replace(/\bTypeError: fetch failed\b/g, "fetch failed") : stepText;
	const veto = log ? matchAny(REAL_FAILURE, vetoText) : undefined;
	if (veto) return { kind: "real", retry: false, reason: `test or build failure (${veto})` };
	if (lost) return { kind: "runner-lost", retry: true, reason: `runner lost (${lost})` };
	const net = matchAny(NETWORK, notes) ?? matchAny(NETWORK, tail);
	if (net) return { kind: "network", retry: true, reason: `network or download error (${net})` };
	if (job.conclusion === "cancelled") return { kind: "cancelled", retry: false, reason: "cancelled without a platform reason" };
	return { kind: "real", retry: false, reason: `${job.conclusion}: no infrastructure signature` };
}

// results: [{ job, kind, retry, reason }], run: { attempt, headIsTip }
export function decide({ results, attempt, profile, headIsTip = true }) {
	const policy = PROFILES[profile];
	if (!policy) throw new Error(`unknown profile ${profile}`);
	const bad = results.filter((r) => r.kind !== "ok");
	if (bad.length === 0) return { retry: false, reason: "no failed jobs" };
	if (results.some((r) => r.kind === "superseded")) return { retry: false, reason: "cancelled by a person or a newer run" };
	if (!headIsTip) return { retry: false, reason: "run commit is no longer the branch tip" };
	// A job cancelled without any platform reason is collateral (a sibling's failure cancelled it), not a blocker.
	const blockers = bad.filter((r) => !r.retry && r.kind !== "cancelled");
	if (blockers.length > 0) {
		return { retry: false, reason: `not infrastructure: ${blockers.map((r) => `${r.job.name} (${r.reason})`).join("; ")}` };
	}
	const infra = bad.filter((r) => r.retry);
	if (infra.length === 0) return { retry: false, reason: "no infrastructure failure found" };
	const kinds = [...new Set(infra.map((r) => r.kind))];
	const cap = Math.min(...kinds.map((kind) => policy[kind].attempts));
	if (attempt >= cap) return { retry: false, reason: `attempt ${attempt} reached the ${profile} cap of ${cap} for ${kinds.join(", ")}` };
	const delay = Math.max(...kinds.map((kind) => policy[kind].delay));
	return { retry: true, delay, kinds, cap, reason: `${infra.length} infrastructure failure(s): ${kinds.join(", ")}` };
}

const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const ghJson = (path) => JSON.parse(gh(["api", "--paginate", "--slurp", path]).trim() || "[]");

function readRun(repo, runId, attempt) {
	const pages = ghJson(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
	return pages.flatMap((page) => page.jobs);
}

function tryGh(args, fallback = "") {
	try {
		return gh(args);
	} catch (error) {
		console.error(`gh ${args.join(" ")} failed: ${String(error.message).split("\n")[0]}`);
		return fallback;
	}
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	const flags = new Set(argv.filter((arg) => arg.startsWith("--")));
	const [profile, runId, attempt, branch] = argv.filter((arg) => !arg.startsWith("--"));
	const repo = env.GITHUB_REPOSITORY;
	const dryRun = flags.has("--dry-run");
	if (!profile || !runId || !attempt || !repo) {
		console.error("usage: ci-infra-retry.mjs [--dry-run] <release|ci> <run-id> <attempt> [branch]  (GITHUB_REPOSITORY required)");
		process.exit(2);
	}
	const run = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${runId}`]));
	let headIsTip = true;
	if (branch) {
		const tip = gh(["api", `repos/${repo}/branches/${encodeURIComponent(branch)}`, "--jq", ".commit.sha"]).trim();
		headIsTip = tip === run.head_sha;
	}
	const jobs = readRun(repo, runId, attempt).filter((job) => job.conclusion && !["success", "skipped", "neutral"].includes(job.conclusion));
	const results = [];
	for (const job of jobs) {
		const annotations = JSON.parse(tryGh(["api", `repos/${repo}/check-runs/${job.id}/annotations`], "[]")).map((a) => a.message);
		const needsLog = !annotations.some((m) => matchAny(CAPACITY, m) || matchAny(SUPERSEDED, m));
		// Job logs carry terminal colour codes, which gh refuses to print unless told otherwise (gh >= 2.65).
		const log = needsLog && job.conclusion !== "cancelled" ? tryGh(["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${job.id}/logs`]) : "";
		results.push({ job: { id: job.id, name: job.name, conclusion: job.conclusion }, ...classifyJob({ job, annotations, log }) });
	}
	const decision = decide({ results, attempt: Number(attempt), profile, headIsTip });
	const lines = [
		`### ${run.name} run ${runId} attempt ${attempt} (${profile} profile)`,
		"",
		"| job | conclusion | class | reason |",
		"| --- | --- | --- | --- |",
		...results.map((r) => `| ${r.job.name} | ${r.job.conclusion} | ${r.kind} | ${String(r.reason).replace(/\|/g, "\\|")} |`),
		"",
		decision.retry
			? `**Retry** after ${decision.delay}s (${decision.reason}; attempt ${attempt} of at most ${decision.cap}).`
			: `**No retry**: ${decision.reason}.`,
	];
	console.log(lines.join("\n"));
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
	if (!decision.retry || dryRun) return decision;
	await new Promise((resolve) => setTimeout(resolve, decision.delay * 1000));
	// A newer attempt, a cancel or a manual rerun may have happened while waiting.
	const fresh = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${runId}`]));
	if (fresh.run_attempt !== Number(attempt) || fresh.status !== "completed") {
		console.log(`Not rerunning: run ${runId} is now attempt ${fresh.run_attempt}, ${fresh.status}.`);
		return { ...decision, retry: false };
	}
	gh(["run", "rerun", String(runId), "--failed", "--repo", repo]);
	console.log(`Reran the failed jobs of run ${runId} (attempt ${attempt} -> ${Number(attempt) + 1}).`);
	return decision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
