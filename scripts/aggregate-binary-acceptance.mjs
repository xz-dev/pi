#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BUN_TARGET_IDS, bunTarget, CROSS_PACKAGED_TARGETS, PROCESS_OWNER_ENABLED, smokeLimits } from "./lib/bun-targets.mjs";
import { assertColdStart, measureColdStart } from "./lib/cold-start.mjs";
import { readTargetArchive, releaseArchiveName } from "./lib/github-release.mjs";
import { muslSmokeLibraries } from "./prepare-musl-smoke.mjs";
import { assertOwnerLifecycle } from "./smoke-owner-lifecycle.mjs";
import { assertWindowsOwnerGate } from "./smoke-windows-owner-gate.mjs";

const [recordsArg, manifestArg, outputArg] = process.argv.slice(2);
if (!recordsArg || !manifestArg || !outputArg) throw new Error("Usage: aggregate-binary-acceptance.mjs <records-dir> <manifest> <output>");
const recordsDir = resolve(recordsArg); const manifestPath = resolve(manifestArg); const output = resolve(outputArg);
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const files = readdirSync(recordsDir, { recursive: true }).filter((file) => file.endsWith(".json"));
const records = files.map((file) => JSON.parse(readFileSync(join(recordsDir, file), "utf8")));
if (records.length !== BUN_TARGET_IDS.length) throw new Error(`expected exactly ${BUN_TARGET_IDS.length} smoke records, found ${records.length}`);
const byTarget = new Map(records.map((record) => [record.target, record]));
if (byTarget.size !== BUN_TARGET_IDS.length || BUN_TARGET_IDS.some((id) => !byTarget.has(id))) throw new Error("smoke records do not cover exact authoritative targets");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const normalizeRunnerArch = (value) => value === "ARM64" ? "arm64" : value === "X64" ? "x64" : value;
// Darwin targets are cross-packaged on Linux. Their record states honestly that no native runtime
// check ran; it must never claim "passed" or a macOS runner, and it must carry passed structural checks.
const assertCrossPackaged = (id, record) => {
	if (record.status !== "not_run" || record.reason !== "cross_packaged_on_linux") throw new Error(`${id} must be recorded as not_run (cross_packaged_on_linux)`);
	if (record.runner != null || record.executor != null || record.commands != null || record.tui != null || record.clipboard != null || record.timingsMs != null || record.ownerLifecycle != null) throw new Error(`${id} not_run record must not carry native runtime evidence`);
	if (record.packager?.os !== "Linux" || normalizeRunnerArch(record.packager?.arch) !== "x64") throw new Error(`${id} packager must be an x64 Linux host`);
	if (record.nativeRuntimeChecks?.status !== "not_run" || record.nativeRuntimeChecks?.reason !== "cross_packaged_on_linux") throw new Error(`${id} native runtime checks must be recorded as not_run`);
	const structural = record.structuralChecks;
	if (structural?.status !== "passed" || structural.footer?.embeddedArchiveDigests !== true || structural.nodeRuntime?.byteIdenticalToOfficial !== true || structural.clipboardHelper?.byteIdenticalToCommittedPrebuild !== true) throw new Error(`${id} missing passed structural checks`);
	if (structural.systemNodeVariant?.unixModes0755 !== true || structural.systemNodeVariant?.emptyPathExitCode !== 127) throw new Error(`${id} missing system-node structural checks`);
	const descriptor = bunTarget(id);
	const launcherMinos = descriptor.arch === "arm64" ? "11.0.0" : "10.12.0";
	for (const [name, minos] of [["launcher", launcherMinos], ["procward", launcherMinos], ["sessionLock", "13.5.0"]]) {
		if (structural[name]?.arch !== descriptor.arch || structural[name]?.minos !== minos) throw new Error(`${id} ${name} architecture or deployment target mismatch`);
	}
	if (structural.clipboardHelper?.arch !== descriptor.arch) throw new Error(`${id} clipboard helper architecture mismatch`);
	if (descriptor.arch === "arm64") for (const name of ["launcher", "procward", "sessionLock", "clipboardHelper"]) {
		const signature = structural[name]?.signature;
		if (signature?.present !== true || signature.endsAtEof !== true || !Number.isSafeInteger(signature.pageHashesVerified) || signature.pageHashesVerified <= 0) throw new Error(`${id} ${name} missing verified arm64 code signature`);
	}
};
const assertLimit = (id, name, actual, maximum) => { if (!Number.isSafeInteger(actual) || actual < 0 || actual > maximum) throw new Error(`${id} ${name} ${actual} exceeds authoritative limit ${maximum}`); };
for (const id of BUN_TARGET_IDS) {
	const descriptor = bunTarget(id); const record = byTarget.get(id); const bundle = manifest.bundles?.[id]; const SMOKE_LIMITS = smokeLimits(id);
	if (!bundle?.executable || record.schemaVersion !== 1 || record.asset?.file !== bundle.executable.file || record.asset.sha256 !== bundle.executable.sha256 || record.asset.bytes !== bundle.executable.bytes) throw new Error(`${id} asset identity mismatch`);
	if (CROSS_PACKAGED_TARGETS.includes(id)) { assertCrossPackaged(id, record); continue; }
	if (record.status === "not_run") throw new Error(`${id} requires a native passed acceptance record`);
	if (record.runner?.os !== descriptor.runnerOs || normalizeRunnerArch(record.runner?.arch) !== descriptor.arch || record.runner?.osArchitecture !== descriptor.arch) throw new Error(`${id} runner OS/architecture does not match authoritative descriptor`);
	if (record.executor?.kind !== descriptor.executor || record.executor?.emulated !== descriptor.emulated) throw new Error(`${id} executor does not match authoritative descriptor`);
	if ((record.executor.containerDigest ?? null) !== (descriptor.containerImage ?? null)) throw new Error(`${id} container digest does not match authoritative descriptor`);
	if (descriptor.libc === "musl" && JSON.stringify(record.executor.libraries) !== JSON.stringify(muslSmokeLibraries(descriptor.arch))) throw new Error(`${id} musl library evidence does not match fixed inputs`);
	const features = String(record.runner.cpuFeatures ?? "").toLowerCase().replaceAll(".", "_");
	for (const feature of descriptor.requiredCpuFeatures) if (!features.includes(feature)) throw new Error(`${id} CPU lacks required ${feature}`);
	if (PROCESS_OWNER_ENABLED) assertOwnerLifecycle(record.ownerLifecycle, descriptor.os);
	if (PROCESS_OWNER_ENABLED && descriptor.os === "windows") assertWindowsOwnerGate(record.ownerLifecycle.windowsRuntimeGate, id, record.asset.sha256, record.ownerLifecycle.identity, record.ownerLifecycle.artifactBunVersion, { nodeDistribution: record.ownerLifecycle.nodeDistribution === true });
	const commands = record.commands ?? [];
	if (JSON.stringify(commands.map(({ name }) => name)) !== JSON.stringify(descriptor.requiredCommands)) throw new Error(`${id} command inventory does not match authoritative descriptor`);
	for (const command of commands) if (command.status !== 0 || !Number.isSafeInteger(command.elapsedMs) || command.elapsedMs < 0) throw new Error(`${id} invalid command evidence: ${command.name}`);
	assertLimit(id, "assetBytes", record.asset.bytes, SMOKE_LIMITS.assetBytes);
	// A missing trace cannot turn the Node launcher into a Bun executable. Use the actual signed subject.
	const executable = readTargetArchive(join(dirname(manifestPath), releaseArchiveName(id)), id);
	if (executable.length !== record.asset.bytes || createHash("sha256").update(executable).digest("hex") !== record.asset.sha256) throw new Error(`${id} archived executable identity mismatch`);
	const cold = measureColdStart(id, commands[0], executable);
	if (PROCESS_OWNER_ENABLED && (record.ownerLifecycle.nodeDistribution === true) !== (cold.coldExtract !== undefined)) throw new Error(`${id} owner runtime differs from archived executable`);
	if (record.timingsMs?.coldVersion !== cold.coldVersion || record.timingsMs.coldExtract !== cold.coldExtract || record.timingsMs.coldOther !== cold.coldOther) throw new Error(`${id} cold-version timings differ from command evidence`);
	assertColdStart(id, cold, SMOKE_LIMITS);
	assertLimit(id, "versionMs", record.timingsMs?.version, SMOKE_LIMITS.versionMs);
	assertLimit(id, "helpMs", record.timingsMs?.help, SMOKE_LIMITS.helpMs);
	assertLimit(id, "listModelsMs", record.timingsMs?.listModels, SMOKE_LIMITS.listModelsMs);
	assertLimit(id, "interactiveMs", record.tui?.elapsedMs, SMOKE_LIMITS.interactiveMs);
	if (JSON.stringify(record.limits) !== JSON.stringify(SMOKE_LIMITS)) throw new Error(`${id} self-reported limits do not equal authoritative limits`);
	const expectedTui = descriptor.os === "windows" ? { harness: "Bun.Terminal ConPTY", input: "startup-benchmark", exitSent: false, benchmarkCompleted: true } : { harness: "Bun.Terminal PTY", input: "ctrl-c,ctrl-d", exitSent: true, benchmarkCompleted: null };
	if (!Number.isSafeInteger(record.tui?.outputBytes) || record.tui.outputBytes <= 0 || record.tui.harness !== expectedTui.harness || (record.tui.input !== "ctrl-v,ctrl-c,ctrl-d" && record.tui.input !== expectedTui.input) || record.tui.childExitCode !== 0 || !record.tui.terminalClosed || !Number.isSafeInteger(record.tui.terminalExitCode) || !record.tui.observedOutput || record.tui.benchmarkCompleted !== expectedTui.benchmarkCompleted || record.tui.exitSent !== expectedTui.exitSent || !record.tui.cleanExit) throw new Error(`${id} missing bounded TUI acceptance`);
	// The shipped native helper was materialized out of the single executable and
	// called for real text/image reads under an isolated display.
	if (record.clipboard?.loadedAndCalled !== true || record.clipboard.textRead !== true || record.clipboard.imageRead !== true || record.clipboard.helper !== `${descriptor.nativeHelperDir}/${descriptor.nativeHelperFile}` || !/^[0-9a-f]{64}$/.test(record.clipboard.sha256 ?? "")) throw new Error(`${id} missing native clipboard read evidence`);
	assertLimit(id, "clipboardMs", record.clipboard.elapsedMs, SMOKE_LIMITS.clipboardMs);
}
const acceptance = { schemaVersion: 1, manifest: { file: basename(manifestPath), sha256: sha256(manifestPath), schemaVersion: manifest.schemaVersion, commit: manifest.commit }, targetCount: BUN_TARGET_IDS.length, targets: BUN_TARGET_IDS.map((id) => byTarget.get(id)) };
writeFileSync(output, `${JSON.stringify(acceptance, null, 2)}\n`);
const releaseDir = resolve(output, "..");
const sumsPath = join(releaseDir, "SHA256SUMS");
const subjectsPath = join(releaseDir, manifest.attestation.subjectsFile);
const outputName = basename(output);
const sums = readFileSync(sumsPath, "utf8").trimEnd().split(/\r?\n/).filter((line) => !line.endsWith(`  ${outputName}`));
sums.push(`${sha256(output)}  ${outputName}`); sums.sort((a, b) => a.slice(66).localeCompare(b.slice(66)));
writeFileSync(sumsPath, `${sums.join("\n")}\n`);
const subjects = readFileSync(subjectsPath, "utf8").trimEnd().split(/\r?\n/).filter((line) => line !== outputName);
subjects.push(outputName); writeFileSync(subjectsPath, `${subjects.join("\n")}\n`);
console.log(`${output} ${sha256(output)}`);
