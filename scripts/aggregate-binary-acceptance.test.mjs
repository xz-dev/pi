import assert from "node:assert/strict";
import { coldTrace, nodeFixture } from "./fixtures/cold-start.mjs";
import { passedOwnerRows } from "./fixtures/owner-lifecycle.mjs";
import { writeReleaseArchive } from "./lib/github-release.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUN_TARGETS, binaryArchiveName, PROCESS_OWNER_ENABLED, releaseArchiveName, SMOKE_LIMITS, smokeLimits } from "./lib/bun-targets.mjs";
import { muslSmokeLibraries } from "./prepare-musl-smoke.mjs";
import { passedWindowsOwnerGate } from "./fixtures/windows-owner-gate.mjs";

const ownerGate = { skip: !PROCESS_OWNER_ENABLED && "patch/process-ownership is not in this checkout" };
const nativeBytes = Buffer.from("native helper fixture");
const nativeDigest = createHash("sha256").update(nativeBytes).digest("hex");

function crossPackagedRecord(target, assetIdentity) {
	const signature = target.arch === "arm64"
		? { present: true, endsAtEof: true, pageHashesVerified: 4, codeDirectoryFlags: "0x20002", adhoc: true }
		: { present: false };
	const launcherMinos = target.arch === "arm64" ? "11.0.0" : "10.12.0";
	return {
		schemaVersion: 1,
		target: target.id,
		version: "1.0.0-xz.1.1.gbbbbbbbb",
		status: "not_run",
		reason: "cross_packaged_on_linux",
		asset: { file: binaryArchiveName(target.id), ...assetIdentity },
		packager: { os: "Linux", arch: "X64", name: "fixture", imageOs: null, imageVersion: null },
		nativeRuntimeChecks: { status: "not_run", reason: "cross_packaged_on_linux", notRun: ["native smoke", "signed self-update"] },
		structuralChecks: {
			status: "passed",
			footer: { magic: "PINODE01", embeddedArchiveDigests: true },
			launcher: { arch: target.arch, minos: launcherMinos, signature },
			nodeRuntime: { byteIdenticalToOfficial: true },
			sessionLock: { arch: target.arch, minos: "13.5.0", signature },
			procward: { arch: target.arch, minos: launcherMinos, signature },
			clipboardHelper: { arch: target.arch, signature, byteIdenticalToCommittedPrebuild: true },
			systemNodeVariant: { unixModes0755: true, emptyPathExitCode: 127 },
		},
	};
}

function record(target, assetIdentity) {
	if (target.os === "darwin") return crossPackagedRecord(target, assetIdentity);
	return {
		schemaVersion: 1,
		target: target.id,
		asset: {
			file: binaryArchiveName(target.id),
			sha256: assetIdentity.sha256,
			bytes: assetIdentity.bytes,
		},
		runner: {
			os: target.runnerOs,
			arch: target.runnerArch,
			osArchitecture: target.arch,
			cpuFeatures: target.requiredCpuFeatures.join(" "),
		},
		executor: {
			kind: target.executor,
			containerDigest: target.containerImage ?? null,
			libraries: target.libc === "musl" ? muslSmokeLibraries(target.arch) : null,
			emulated: target.emulated,
		},
		ownerLifecycle: {
			status: "passed",
			artifactBunVersion: "1.3.14",
			identity: { name: "host\\pi-owner-smoke", elevated: false, ...(target.os === "windows" ? { mediumIntegrity: true } : {}) },
			...(target.os === "windows" ? { windowsRuntimeGate: passedWindowsOwnerGate(target.id, assetIdentity.sha256) } : {}),
			rows: passedOwnerRows(target.os),
		},
		commands: target.requiredCommands.map((name) => ({ name, status: 0, elapsedMs: 1 })),
		tui: {
			harness: target.os === "windows" ? "Bun.Terminal ConPTY" : "Bun.Terminal PTY",
			elapsedMs: 1,
			outputBytes: 1,
			input: target.os === "windows" ? "startup-benchmark" : "ctrl-v,ctrl-c,ctrl-d",
			childExitCode: 0,
			terminalClosed: true,
			terminalExitCode: 1,
			observedOutput: true,
			benchmarkCompleted: target.os === "windows" ? true : null,
			exitSent: target.os !== "windows",
			cleanExit: true,
		},
		clipboard: { helper: `${target.nativeHelperDir}/${target.nativeHelperFile}`, sha256: nativeDigest, loadedAndCalled: true, textRead: true, imageRead: true, elapsedMs: 1 },
		timingsMs: { coldVersion: 1, version: 1, help: 1, listModels: 1, interactive: 1 },
		limits: smokeLimits(target.id),
	};
}

function fixture(nodeTarget) {
	const root = mkdtempSync(join(tmpdir(), "pi-acceptance-test-"));
	const records = join(root, "records");
	mkdirSync(records);
	const bundles = {};
	for (const target of BUN_TARGETS) {
		const assetPath = join(root, binaryArchiveName(target.id));
		writeFileSync(assetPath, target.id === nodeTarget ? nodeFixture() : `executable:${target.id}`);
		const identity = {
			sha256: createHash("sha256").update(readFileSync(assetPath)).digest("hex"),
			bytes: statSync(assetPath).size,
		};
		const file = releaseArchiveName(target.id);
		const archive = join(root, file);
		writeReleaseArchive(assetPath, archive, target.id);
		bundles[target.id] = { file, bytes: statSync(archive).size, sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"), executable: { file: binaryArchiveName(target.id), ...identity } };
		const evidence = record(target, identity);
		if (target.id === nodeTarget) {
			evidence.ownerLifecycle.nodeDistribution = true;
			if (target.os === "windows") makeNodeDistributionWindowsOwner(evidence.ownerLifecycle);
			setColdTimings(evidence, 5000, 2500);
		}
		writeFileSync(join(records, `${target.id}.json`), JSON.stringify(evidence));
	}
	const manifest = {
		schemaVersion: 7,
		commit: "b".repeat(40),
		bundles,
		attestation: { subjectsFile: "attestation-subjects.jsonl" },
	};
	writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
	writeFileSync(join(root, "SHA256SUMS"), "");
	writeFileSync(join(root, "attestation-subjects.jsonl"), "manifest.json\n");
	return {
		root,
		records,
		manifest: join(root, "manifest.json"),
		output: join(root, "binary-acceptance.json"),
	};
}

function setColdTimings(record, coldExtract, coldOther) {
	const coldVersion = coldExtract + coldOther;
	Object.assign(record.commands[0], { elapsedMs: coldVersion, launcherTiming: coldTrace(coldExtract) });
	Object.assign(record.timingsMs, { coldVersion, coldExtract, coldOther });
}

function runAggregator(value) {
	return spawnSync(
		process.execPath,
		[join(import.meta.dirname, "aggregate-binary-acceptance.mjs"), value.records, value.manifest, value.output],
		{ encoding: "utf8" },
	);
}

test("aggregator accepts exact authoritative target descriptors", () => {
	const value = fixture();
	try {
		execFileSync(process.execPath, [
			join(import.meta.dirname, "aggregate-binary-acceptance.mjs"),
			value.records,
			value.manifest,
			value.output,
		]);
	} finally {
		rmSync(value.root, { recursive: true, force: true });
	}
});

test("aggregation requires the ARM64 build job's record to identify the packaged executable", () => {
	const value = fixture();
	try {
		const target = "darwin-arm64";
		const recordFile = `${target}.json`;
		const artifact = join(value.records, `github-release-smoke-${"b".repeat(40)}-${target}`);
		mkdirSync(artifact);
		const recordPath = join(artifact, recordFile);
		renameSync(join(value.records, recordFile), recordPath);
		const original = JSON.parse(readFileSync(recordPath, "utf8"));
		const pass = runAggregator(value);
		assert.equal(pass.status, 0, pass.stderr);
		const acceptance = JSON.parse(readFileSync(value.output, "utf8"));
		assert.deepEqual(acceptance.targets.find((record) => record.target === target).asset, original.asset);
		rmSync(value.output);
		for (const [field, wrong] of [["file", "pi-different"], ["bytes", original.asset.bytes + 1], ["sha256", "0".repeat(64)]]) {
			writeFileSync(recordPath, JSON.stringify({ ...original, asset: { ...original.asset, [field]: wrong } }));
			const result = runAggregator(value);
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /darwin-arm64 asset identity mismatch/);
			assert.ok(!existsSync(value.output));
		}
		rmSync(recordPath);
		const missing = runAggregator(value);
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /expected exactly 14 smoke records, found 13/);
		assert.ok(!existsSync(value.output));
	} finally {
		rmSync(value.root, { recursive: true, force: true });
	}
});

test("aggregator rejects self-asserted emulation and runner mismatch", () => {
	const value = fixture();
	try {
		const path = join(value.records, `${BUN_TARGETS[0].id}.json`);
		const changed = JSON.parse(readFileSync(path, "utf8"));
		changed.executor.emulated = true;
		writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /executor does not match authoritative descriptor/);
	} finally {
		rmSync(value.root, { recursive: true, force: true });
	}
});

test("aggregator applies scaled timing budgets only to emulated targets", () => {
	const emulated = BUN_TARGETS.find((target) => target.emulated);
	const native = BUN_TARGETS.find((target) => !target.emulated);
	const value = fixture();
	try {
		const emulatedPath = join(value.records, `${emulated.id}.json`);
		const slow = JSON.parse(readFileSync(emulatedPath, "utf8"));
		slow.timingsMs.coldVersion = SMOKE_LIMITS.coldVersionMs + 1;
		slow.commands[0].elapsedMs = slow.timingsMs.coldVersion;
		writeFileSync(emulatedPath, JSON.stringify(slow));
		assert.equal(runAggregator(value).status, 0);
		const nativePath = join(value.records, `${native.id}.json`);
		const claimed = JSON.parse(readFileSync(nativePath, "utf8"));
		claimed.limits = smokeLimits(emulated.id);
		writeFileSync(nativePath, JSON.stringify(claimed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /self-reported limits do not equal authoritative limits/);
	} finally {
		rmSync(value.root, { recursive: true, force: true });
	}
});

test("aggregator rejects cold and warm version timings above their separate limits", () => {
	for (const [field, maximum] of [
		["coldVersion", SMOKE_LIMITS.coldVersionMs],
		["version", SMOKE_LIMITS.versionMs],
	]) {
		const value = fixture();
		try {
			const path = join(value.records, `${BUN_TARGETS[0].id}.json`);
			const changed = JSON.parse(readFileSync(path, "utf8"));
			changed.timingsMs[field] = maximum + 1;
			if (field === "coldVersion") changed.commands[0].elapsedMs = maximum + 1;
			writeFileSync(path, JSON.stringify(changed));
			const result = runAggregator(value);
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, new RegExp(`${field}Ms.*exceeds authoritative limit`));
		} finally {
			rmSync(value.root, { recursive: true, force: true });
		}
	}
});

test("aggregator enforces both cold phases independently, including TCG and the Windows warning", (t) => {
	for (const [id, extraction, other] of [["linux-x64-gnu-modern", 5000, 2500], ["freebsd-arm64", 120000, 37500], ["windows-x64-modern", 300000, 2500]]) {
		const value = fixture(id);
		t.after(() => rmSync(value.root, { recursive: true, force: true }));
		const path = join(value.records, `${id}.json`);
		const evidence = JSON.parse(readFileSync(path, "utf8"));
		function run(a, b) {
			setColdTimings(evidence, a, b);
			writeFileSync(path, JSON.stringify(evidence));
			rmSync(value.output, { force: true });
			return runAggregator(value);
		}
		const atLimit = run(extraction, other);
		assert.equal(atLimit.status, 0, atLimit.stderr);
		assert.equal(atLimit.stderr.includes("::warning::"), id.startsWith("windows-"));
		if (id.startsWith("windows-")) {
			const threshold = run(35000, 1000);
			assert.equal(threshold.status, 0, threshold.stderr);
			assert.doesNotMatch(threshold.stderr, /::warning::/);
			const slow = run(49041.8, 931.2);
			assert.equal(slow.status, 0, slow.stderr);
			assert.match(slow.stderr, /::warning::.*49973ms.*49041\.8ms.*931\.2ms/);
		}
		for (const [a, b] of [[extraction + 0.1, 99.9], [99.9, other + 0.1]]) {
			const result = run(a, b);
			assert.notEqual(result.status, 0, id);
			assert.match(result.stderr, /Limits: extraction .*other/);
			assert.ok(!existsSync(value.output));
		}
	}
});

test("aggregator rejects missing, cached, corrupt and inconsistent launcher evidence even below the old total limit", (t) => {
	const id = "linux-arm64-musl";
	const value = fixture(id);
	t.after(() => rmSync(value.root, { recursive: true, force: true }));
	const path = join(value.records, `${id}.json`);
	const original = JSON.parse(readFileSync(path, "utf8"));
	setColdTimings(original, 300, 200);
	for (const mutate of [
		(r) => { delete r.commands[0].launcherTiming; delete r.timingsMs.coldOther; delete r.timingsMs.coldExtract; delete r.ownerLifecycle.nodeDistribution; },
		(r, lines) => { lines.pop(); },
		(r, lines) => { lines[4] = lines[6]; },
		(r, lines) => { lines[6] = lines[6].replace(/cached=.*/, "cached=true"); },
		(r, lines) => { lines[4] = lines[4].replace("bytes=12", "bytes=13"); },
		(r, lines) => { lines[6] = lines[6].slice(0, -1); },
		(r, lines) => { lines[4] = lines[4].replace("=2.0ms", "=12.0ms"); },
		(r, lines) => { lines[5] = lines[5].replace("301.0ms", "303.0ms"); },
		(r, lines) => { lines[8] = lines[8].replace("304.0ms", "501.0ms"); },
		(r) => { r.timingsMs.coldExtract++; r.timingsMs.coldOther--; },
		(r) => { r.timingsMs.coldVersion++; },
		(r) => { delete r.timingsMs.coldOther; },
		(r) => { r.limits.coldExtractMs++; },
	]) {
		const changed = structuredClone(original);
		mutate(changed, changed.commands[0].launcherTiming);
		writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0, String(mutate));
		assert.match(result.stderr, /cold-version timing|self-reported limits/);
		assert.ok(!existsSync(value.output));
	}
});

test("aggregator accepts display-less musl TUI evidence without a paste", () => {
	const value = fixture();
	try {
		// The musl container probe has no display, so it never sends ctrl+v; the
		// in-display paste probe that materializes the helper is separate.
		for (const target of BUN_TARGETS.filter(({ libc }) => libc === "musl")) {
			const path = join(value.records, `${target.id}.json`);
			const changed = JSON.parse(readFileSync(path, "utf8"));
			changed.tui.input = "ctrl-c,ctrl-d";
			writeFileSync(path, JSON.stringify(changed));
		}
		const result = runAggregator(value);
		assert.equal(result.status, 0, result.stderr);
	} finally {
		rmSync(value.root, { recursive: true, force: true });
	}
});

test("aggregator rejects TUI evidence that does not match the target platform", () => {
	const value = fixture();
	try {
		const target = BUN_TARGETS.find(({ os }) => os !== "windows");
		const path = join(value.records, `${target.id}.json`);
		const changed = JSON.parse(readFileSync(path, "utf8"));
		changed.tui.harness = "Python standard-library PTY";
		changed.tui.input = "/exit\r";
		writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing bounded TUI acceptance/);
	} finally {
		rmSync(value.root, { recursive: true, force: true });
	}
});

for (const [label, mutate] of [
	["presence-only clipboard", (record) => { record.clipboard = { packaged: true }; }],
	["missing image call", (record) => { delete record.clipboard.imageRead; }],
	["unverified musl libraries", (record) => { delete record.executor.libraries; }],
]) test(`aggregator rejects ${label}`, () => {
	const value = fixture();
	try {
		const target = BUN_TARGETS.find(({ libc }) => libc === "musl");
		const path = join(value.records, `${target.id}.json`);
		const changed = JSON.parse(readFileSync(path, "utf8"));
		mutate(changed); writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /clipboard|native helper|musl library/);
	} finally { rmSync(value.root, { recursive: true, force: true }); }
});

test("aggregator rejects Windows owner identity without medium integrity evidence", ownerGate, () => {
	const value = fixture();
	try {
		const target = BUN_TARGETS.find(({ os }) => os === "windows");
		const path = join(value.records, `${target.id}.json`);
		const changed = JSON.parse(readFileSync(path, "utf8"));
		delete changed.ownerLifecycle.identity.mediumIntegrity;
		writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /owner lifecycle missing nonadmin identity/);
	} finally { rmSync(value.root, { recursive: true, force: true }); }
});

test("aggregator rejects missing owner lifecycle evidence and uncontained Windows descendants", ownerGate, () => {
	for (const missing of [true, false]) {
		const value = fixture();
		try {
			const target = BUN_TARGETS.find(({ os }) => os === "windows");
			const path = join(value.records, `${target.id}.json`);
			const changed = JSON.parse(readFileSync(path, "utf8"));
			if (missing) delete changed.ownerLifecycle;
			else changed.ownerLifecycle.rows[0].aliveAfter = true;
			writeFileSync(path, JSON.stringify(changed));
			const result = runAggregator(value);
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /owner lifecycle/);
		} finally { rmSync(value.root, { recursive: true, force: true }); }
	}
});

for (const [label, mutate] of [
	["missing", (owner) => { delete owner.windowsRuntimeGate; }],
	["Bun version mismatch", (owner) => { owner.windowsRuntimeGate.runtimes[1].runnerBunVersion = "1.4.2"; }],
	["missing Bun match", (owner) => { delete owner.windowsRuntimeGate.runtimes[1].match; }],
	["missing embedded Bun", (owner) => { delete owner.rows[0].pi.bun; }],
	["disagreeing embedded Bun", (owner) => { owner.rows[1].pi.bun = "1.4.2"; }],
	["unbound Bun version", (owner) => { owner.artifactBunVersion = "1.4.2"; }],
	["failed Bun", (owner) => { owner.windowsRuntimeGate.runtimes[1].status = "failed"; }],
	["skipped test", (owner) => { owner.windowsRuntimeGate.runtimes[0].tests[0].status = "skipped"; owner.windowsRuntimeGate.runtimes[0].counts.skipped = 1; }],
	["incomplete inventory", (owner) => { owner.windowsRuntimeGate.runtimes[0].tests.pop(); }],
	["wrong shipped hash", (owner) => { owner.windowsRuntimeGate.runtimes[0].artifact.cliSha256 = "f".repeat(64); }],
]) test(`aggregator rejects ${label} Windows runtime gate evidence`, ownerGate, () => {
	const value = fixture();
	try {
		const target = BUN_TARGETS.find(({ os }) => os === "windows");
		const path = join(value.records, `${target.id}.json`);
		const changed = JSON.parse(readFileSync(path, "utf8"));
		mutate(changed.ownerLifecycle);
		writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Windows owner runtime gate|owner lifecycle artifact Bun version/);
	} finally { rmSync(value.root, { recursive: true, force: true }); }
});


function makeNodeDistributionWindowsOwner(owner) {
	owner.nodeDistribution = true;
	owner.artifactBunVersion = null;
	for (const row of owner.rows) row.pi.bun = null;
	owner.windowsRuntimeGate.runtimes[1].artifactBunVersion = null;
}

test("aggregator accepts Windows Node-distribution owner gate without embedded Bun", ownerGate, () => {
	const value = fixture("windows-x64-baseline");
	try {
		const result = runAggregator(value);
		assert.equal(result.status, 0, result.stderr);
	} finally { rmSync(value.root, { recursive: true, force: true }); }
});

for (const [label, mutate, expected] of [
	["Bun record with null artifactBunVersion", (owner) => {
		delete owner.nodeDistribution;
		owner.artifactBunVersion = null;
	}, /owner lifecycle artifact Bun version|Windows owner runtime gate: Bun version mismatch/],
	["explicit non-Node record with null artifactBunVersion", (owner) => {
		owner.nodeDistribution = false;
		owner.artifactBunVersion = null;
	}, /owner lifecycle artifact Bun version|Windows owner runtime gate: Bun version mismatch/],
	["string nodeDistribution truthy value with null artifactBunVersion", (owner) => {
		makeNodeDistributionWindowsOwner(owner);
		owner.nodeDistribution = "true";
	}, /owner lifecycle artifact Bun version|Windows owner runtime gate: Bun version mismatch/],
	["Node record claiming embedded Bun in ownerLifecycle", (owner) => {
		makeNodeDistributionWindowsOwner(owner);
		owner.artifactBunVersion = "1.3.14";
	}, /owner lifecycle Node distribution rows|Node distribution Bun evidence invalid/],
	["Node record claiming embedded Bun in windowsRuntimeGate", (owner) => {
		makeNodeDistributionWindowsOwner(owner);
		owner.windowsRuntimeGate.runtimes[1].artifactBunVersion = "1.3.14";
	}, /Windows owner runtime gate: Node distribution Bun evidence invalid/],
	["Node record claiming embedded Bun in owner row", (owner) => {
		makeNodeDistributionWindowsOwner(owner);
		owner.rows[0].pi.bun = "1.3.14";
	}, /owner lifecycle Node distribution rows/],
	["Node record missing runner Bun match", (owner) => {
		makeNodeDistributionWindowsOwner(owner);
		owner.windowsRuntimeGate.runtimes[1].match = false;
	}, /Windows owner runtime gate: Node distribution Bun evidence invalid/],
]) test(`aggregator rejects ${label}`, ownerGate, () => {
	const value = fixture();
	try {
		const target = BUN_TARGETS.find(({ os }) => os === "windows");
		const path = join(value.records, `${target.id}.json`);
		const changed = JSON.parse(readFileSync(path, "utf8"));
		mutate(changed.ownerLifecycle);
		writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, expected);
		assert.ok(!existsSync(value.output));
	} finally { rmSync(value.root, { recursive: true, force: true }); }
});

test("cross-packaged darwin records must be honest not_run records with passed structural checks", () => {
	const cases = [
		["claims passed", (r) => { r.status = "passed"; }, /must be recorded as not_run/],
		["claims a macOS runner", (r) => { r.runner = { os: "macOS", arch: "ARM64", osArchitecture: "arm64" }; }, /must not carry native runtime evidence/],
		["claims cold timings", (r) => { r.timingsMs = { coldVersion: 1 }; }, /must not carry native runtime evidence/],
		["packaged on macOS", (r) => { r.packager.os = "macOS"; }, /packager must be an x64 Linux host/],
		["wrong reason", (r) => { r.reason = "skipped"; }, /must be recorded as not_run/],
		["structural checks missing", (r) => { delete r.structuralChecks; }, /missing passed structural checks/],
		["session-lock deployment target differs", (r) => { r.structuralChecks.sessionLock.minos = "15.0.0"; }, /sessionLock architecture or deployment target mismatch/],
		["system-node empty PATH differs", (r) => { r.structuralChecks.systemNodeVariant.emptyPathExitCode = 0; }, /missing system-node structural checks/],
	];
	for (const [label, mutate, pattern] of cases) {
		const value = fixture();
		try {
			const path = join(value.records, "darwin-arm64.json");
			const changed = JSON.parse(readFileSync(path, "utf8"));
			mutate(changed);
			writeFileSync(path, JSON.stringify(changed));
			const result = runAggregator(value);
			assert.notEqual(result.status, 0, label);
			assert.match(result.stderr, pattern, label);
			assert.ok(!existsSync(value.output), label);
		} finally {
			rmSync(value.root, { recursive: true, force: true });
		}
	}
});

test("cross-packaged darwin arm64 records require verified code signatures", () => {
	const value = fixture();
	try {
		const path = join(value.records, "darwin-arm64.json");
		const changed = JSON.parse(readFileSync(path, "utf8"));
		changed.structuralChecks.launcher.signature = { present: true, endsAtEof: false };
		writeFileSync(path, JSON.stringify(changed));
		const result = runAggregator(value);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /darwin-arm64 launcher missing verified arm64 code signature/);
	} finally {
		rmSync(value.root, { recursive: true, force: true });
	}
});

test("non-darwin targets cannot be recorded as not_run", () => {
	for (const target of BUN_TARGETS.filter(({ os }) => os !== "darwin")) {
		const value = fixture();
		try {
			const path = join(value.records, target.id + ".json");
			const changed = JSON.parse(readFileSync(path, "utf8"));
			changed.status = "not_run";
			writeFileSync(path, JSON.stringify(changed));
			const result = runAggregator(value);
			assert.notEqual(result.status, 0, target.id);
			assert.match(result.stderr, /requires a native passed acceptance record/, target.id);
		} finally {
			rmSync(value.root, { recursive: true, force: true });
		}
	}
});
