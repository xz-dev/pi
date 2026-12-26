#!/usr/bin/env node
// Structural verification of a darwin release target cross-packaged on a Linux host.
// Darwin binaries cannot run on Linux, so this checks the packaged bytes instead of executing them.
// It never records a runtime result: the acceptance entry it writes says status "not_run".
//
// Usage: node scripts/verify-darwin-package.mjs <target-dir> <darwin-target> <version> <record.json> [--cache-dir <dir>]
// <target-dir> holds pi-<target> and pi-<target>-system-node.zip as produced by build-binaries.sh.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bunTarget, CROSS_PACKAGED_TARGETS, SMOKE_LIMITS } from "./lib/bun-targets.mjs";
import { fetchVerifiedAsset, nodeRuntimeForTarget, NODE_RUNTIME_VERSION } from "./lib/node-runtimes.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAGIC = Buffer.from("PINODE01", "ascii");
const CPU = { arm64: 0x0100000c, x64: 0x01000007 };
const LC_CODE_SIGNATURE = 0x1d;
const LC_BUILD_VERSION = 0x32;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_LOAD_DYLIB = 0x0c;
const LC_ID_DYLIB = 0x0d;
const CS_ADHOC = 0x2;
const ALLOWED_DYLIBS = new Set([
	"/usr/lib/libSystem.B.dylib",
	"/usr/lib/libiconv.2.dylib",
	// Re-exported by libSystem and present in the dyld shared cache of every supported macOS.
	"/usr/lib/libcharset.1.dylib",
	"/usr/lib/libc++.1.dylib",
	"/usr/lib/libobjc.A.dylib",
	"/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
	"/System/Library/Frameworks/Security.framework/Versions/A/Security",
	"/System/Library/Frameworks/AppKit.framework/Versions/C/AppKit",
	"/System/Library/Frameworks/CoreGraphics.framework/Versions/A/CoreGraphics",
	"/System/Library/Frameworks/Foundation.framework/Versions/C/Foundation",
]);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const version = (value) => [(value >>> 16) & 0xffff, (value >>> 8) & 0xff, value & 0xff].join(".");

function fail(message) {
	throw new Error("darwin structural check failed: " + message);
}

/** Parse a thin 64-bit little-endian Mach-O image. */
export function parseMachO(bytes, label) {
	if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf) fail(label + " is not a thin 64-bit little-endian Mach-O");
	const cpuType = bytes.readUInt32LE(4);
	const fileType = bytes.readUInt32LE(12);
	const ncmds = bytes.readUInt32LE(16);
	let offset = 32;
	const dylibs = [];
	let minos;
	let installName;
	let signature;
	for (let i = 0; i < ncmds; i++) {
		if (offset + 8 > bytes.length) fail(label + " has truncated load commands");
		const cmd = bytes.readUInt32LE(offset);
		const size = bytes.readUInt32LE(offset + 4);
		if (size < 8 || offset + size > bytes.length) fail(label + " has an invalid load command size");
		if (cmd === LC_LOAD_DYLIB || cmd === LC_ID_DYLIB) {
			const nameOffset = bytes.readUInt32LE(offset + 8);
			const name = bytes.subarray(offset + nameOffset, offset + size).toString("latin1").replace(/\0.*$/s, "");
			if (cmd === LC_LOAD_DYLIB) dylibs.push(name);
			else installName = name;
		} else if (cmd === LC_BUILD_VERSION) minos = version(bytes.readUInt32LE(offset + 12));
		else if (cmd === LC_VERSION_MIN_MACOSX && minos === undefined) minos = version(bytes.readUInt32LE(offset + 8));
		else if (cmd === LC_CODE_SIGNATURE) signature = { offset: bytes.readUInt32LE(offset + 8), size: bytes.readUInt32LE(offset + 12) };
		offset += size;
	}
	return { cpuType, fileType, dylibs, minos, installName, signature, bytes };
}

function archName(cpuType) {
	return cpuType === CPU.arm64 ? "arm64" : cpuType === CPU.x64 ? "x64" : "cpu-" + cpuType.toString(16);
}

/**
 * Verify an embedded code signature: SuperBlob present, signature ends at EOF, and every
 * SHA-256 code slot hash of the primary CodeDirectory matches the signed bytes.
 */
export function verifyCodeSignature(image, label) {
	const sig = image.signature;
	if (!sig) fail(label + " has no LC_CODE_SIGNATURE");
	const b = image.bytes;
	if (sig.offset + sig.size > b.length) fail(label + " code signature extends past end of file");
	if (sig.offset + sig.size !== b.length) fail(label + " code signature does not end at end of file");
	if (b.readUInt32BE(sig.offset) !== 0xfade0cc0) fail(label + " code signature is not a SuperBlob");
	const count = b.readUInt32BE(sig.offset + 8);
	let cd;
	for (let i = 0; i < count; i++) {
		const slot = b.readUInt32BE(sig.offset + 12 + i * 8);
		const blobOffset = sig.offset + b.readUInt32BE(sig.offset + 16 + i * 8);
		if (slot === 0) cd = blobOffset;
	}
	if (cd === undefined || b.readUInt32BE(cd) !== 0xfade0c02) fail(label + " code signature has no CodeDirectory");
	const flags = b.readUInt32BE(cd + 12);
	const hashOffset = b.readUInt32BE(cd + 16);
	const codeSlots = b.readUInt32BE(cd + 28);
	const codeLimit = b.readUInt32BE(cd + 32);
	const hashSize = b[cd + 36];
	const hashType = b[cd + 37];
	const pageSize = 1 << b[cd + 39];
	if (hashType !== 2 || hashSize < 32) fail(label + " CodeDirectory does not use SHA-256");
	if (codeLimit !== sig.offset) fail(label + " CodeDirectory codeLimit does not match the signature offset");
	if (codeSlots !== Math.ceil(codeLimit / pageSize)) fail(label + " CodeDirectory page count mismatch");
	for (let page = 0; page < codeSlots; page++) {
		const expected = b.subarray(cd + hashOffset + page * hashSize, cd + hashOffset + page * hashSize + 32);
		const actual = createHash("sha256").update(b.subarray(page * pageSize, Math.min((page + 1) * pageSize, codeLimit))).digest().subarray(0, 32);
		if (!expected.equals(actual)) fail(label + " code signature page hash mismatch at page " + page);
	}
	return {
		present: true,
		endsAtEof: true,
		pageHashesVerified: codeSlots,
		codeDirectoryFlags: "0x" + flags.toString(16),
		adhoc: (flags & CS_ADHOC) !== 0,
	};
}

function checkMachO(bytes, label, target, { expectMinos, requireSignatureOnArm64 = true } = {}) {
	const image = parseMachO(bytes, label);
	if (image.cpuType !== CPU[target.arch]) fail(label + " is " + archName(image.cpuType) + ", expected " + target.arch);
	for (const library of image.dylibs) if (!ALLOWED_DYLIBS.has(library)) fail(label + " links unexpected library " + library);
	if (expectMinos !== undefined && image.minos !== expectMinos) fail(label + " deployment target " + image.minos + ", expected " + expectMinos);
	const result = { arch: archName(image.cpuType), minos: image.minos ?? null, dylibs: image.dylibs, sha256: sha256(bytes), bytes: bytes.length };
	if (image.installName !== undefined) result.installName = image.installName;
	if (target.arch === "arm64" && requireSignatureOnArm64) result.signature = verifyCodeSignature(image, label);
	else result.signature = image.signature ? { present: true } : { present: false };
	return result;
}

function splitSingleFile(bytes, label) {
	if (bytes.length < 104 || !bytes.subarray(bytes.length - 104, bytes.length - 96).equals(MAGIC)) fail(label + " has no PINODE01 footer");
	const footer = bytes.subarray(bytes.length - 104);
	const runtimeOffset = Number(footer.readBigUInt64LE(8));
	const runtimeLen = Number(footer.readBigUInt64LE(16));
	const runtimeSha = footer.subarray(24, 56).toString("hex");
	const appOffset = Number(footer.readBigUInt64LE(56));
	const appLen = Number(footer.readBigUInt64LE(64));
	const appSha = footer.subarray(72, 104).toString("hex");
	if (runtimeOffset <= 0 || appOffset !== runtimeOffset + runtimeLen || appOffset + appLen !== bytes.length - 104) fail(label + " footer offsets are inconsistent");
	const runtime = bytes.subarray(runtimeOffset, runtimeOffset + runtimeLen);
	const app = bytes.subarray(appOffset, appOffset + appLen);
	if (sha256(runtime) !== runtimeSha || sha256(app) !== appSha) fail(label + " embedded archive sha256 mismatch");
	return { stub: bytes.subarray(0, runtimeOffset), runtime, app };
}

function extractTarGz(archive, dir) {
	mkdirSync(dir, { recursive: true });
	const path = dir + ".tar.gz";
	writeFileSync(path, archive);
	execFileSync("tar", ["-xzf", path, "-C", dir]);
	rmSync(path, { force: true });
}

/** Verify all system-node ZIP modes and return the executable entry count. */
export function verifySystemNodeZip(archive, targetId, sysWork) {
	// The packaged SDK pushes zipinfo past Node's 1 MiB default. Fail rather than truncate a larger listing.
	const listing = execFileSync("unzip", ["-Z", archive], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	const entries = listing.split("\n").filter((line) => /^[-dl]/.test(line)).map((line) => {
		const parts = line.trim().split(/\s+/);
		return { mode: parts[0], name: parts.slice(8).join(" ") };
	});
	const mustBeExecutable = ["pi-" + targetId + "-system-node/pi", "pi-" + targetId + "-system-node/app/native/procward/host/procward"];
	for (const name of mustBeExecutable) {
		const entry = entries.find((e) => e.name === name);
		if (!entry || entry.mode !== "-rwxr-xr-x") fail("system-node ZIP entry " + name + " is not 0755");
	}
	for (const { mode, name } of entries) if (name.endsWith(".node") && mode !== "-rwxr-xr-x") fail("system-node ZIP entry " + name + " is not 0755");
	const forbidden = entries.filter(({ name }) => /(^|\/)node$/.test(name) && statSync(join(sysWork, name)).size > 1024 * 1024);
	if (forbidden.length) fail("system-node ZIP bundles a Node.js binary");
	return entries.filter(({ mode }) => mode.includes("x")).length;
}

async function main() {
	const argv = process.argv.slice(2);
	const positional = [];
	let cacheDir;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--cache-dir") cacheDir = argv[++i];
		else positional.push(argv[i]);
	}
	const [targetDir, targetId, expectedVersion, recordPath] = positional;
	if (!targetDir || !targetId || !expectedVersion || !recordPath) {
		throw new Error("Usage: verify-darwin-package.mjs <target-dir> <darwin-target> <version> <record.json> [--cache-dir <dir>]");
	}
	if (!CROSS_PACKAGED_TARGETS.includes(targetId)) throw new Error(targetId + " is not a cross-packaged darwin target");
	const target = bunTarget(targetId);
	const executablePath = join(targetDir, "pi-" + targetId);
	const systemNodeZip = join(targetDir, "pi-" + targetId + "-system-node.zip");
	if (!existsSync(executablePath) || !existsSync(systemNodeZip)) throw new Error("Missing pi-" + targetId + " or its system-node ZIP in " + targetDir);
	const executable = readFileSync(executablePath);
	if (executable.length > SMOKE_LIMITS.assetBytes) fail("pi-" + targetId + " exceeds the asset size limit");
	const checks = {};
	const work = mkdtempSync(join(tmpdir(), "pi-darwin-verify-" + targetId + "-"));
	try {
		const parts = splitSingleFile(executable, "pi-" + targetId);
		checks.footer = { magic: "PINODE01", embeddedArchiveDigests: true };

		const launcherMinos = target.arch === "arm64" ? "11.0.0" : "10.12.0";
		checks.launcher = checkMachO(parts.stub, "pi-node-launcher", target, { expectMinos: launcherMinos });

		// Bundled Node.js must be the pinned official binary, byte for byte (never stripped or re-signed).
		extractTarGz(parts.runtime, join(work, "runtime"));
		extractTarGz(parts.app, join(work, "app"));
		const runtimeSpec = nodeRuntimeForTarget(targetId);
		const official = await fetchVerifiedAsset({ ...runtimeSpec, cacheDir });
		const officialDir = join(work, "official");
		mkdirSync(officialDir);
		execFileSync("tar", ["-xJf", official.path, "-C", officialDir]);
		const officialRoots = readdirSync(officialDir);
		if (officialRoots.length !== 1) fail("unexpected official Node archive layout");
		const officialNode = readFileSync(join(officialDir, officialRoots[0], "bin/node"));
		const packagedNode = readFileSync(join(work, "runtime/bin/node"));
		if (!packagedNode.equals(officialNode)) fail("bundled node differs from the pinned official " + runtimeSpec.file);
		checks.nodeRuntime = {
			version: NODE_RUNTIME_VERSION,
			source: runtimeSpec.source,
			archive: runtimeSpec.file,
			archiveSha256: runtimeSpec.sha256,
			nodeSha256: sha256(packagedNode),
			byteIdenticalToOfficial: true,
			machO: checkMachO(packagedNode, "bundled node", target),
		};
		for (const tool of ["npm", "npx", "corepack"]) {
			const link = join(work, "runtime/bin", tool);
			const stat = execFileSync("stat", ["-c", "%F", link], { encoding: "utf8" }).trim();
			if (!/symbolic link/.test(stat)) fail("runtime bin/" + tool + " is not a symbolic link");
		}
		checks.runtimeToolSymlinks = true;

		const app = join(work, "app");
		const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
		if (manifest.version !== expectedVersion || manifest.piConfig?.releaseTarget !== targetId) fail("app package.json version/releaseTarget mismatch");
		checks.appManifest = { version: manifest.version, releaseTarget: manifest.piConfig.releaseTarget };

		const platformArch = "darwin-" + target.arch;
		const sessionLock = readFileSync(join(app, "native/session-lock/prebuilds", platformArch, "session-lock.node"));
		checks.sessionLock = checkMachO(sessionLock, "session-lock.node", target, { expectMinos: "13.5.0" });
		if (checks.sessionLock.installName !== "@rpath/session-lock.node") fail("session-lock.node install name " + checks.sessionLock.installName + " is not @rpath/session-lock.node");

		checks.procward = checkMachO(readFileSync(join(app, "native/procward/host/procward")), "procward", target, { expectMinos: launcherMinos });

		const helperRel = join(target.nativeHelperDir, target.nativeHelperFile);
		const helper = readFileSync(join(app, helperRel));
		const prebuild = readFileSync(join(REPO_ROOT, "packages/tui", helperRel));
		if (!helper.equals(prebuild)) fail(target.nativeHelperFile + " differs from the committed prebuild");
		checks.clipboardHelper = { ...checkMachO(helper, target.nativeHelperFile, target), byteIdenticalToCommittedPrebuild: true };

		// system-node variant: same app tree, Unix modes preserved, shell launcher reports 127 without node.
		const sysWork = join(work, "system-node");
		mkdirSync(sysWork);
		execFileSync("unzip", ["-q", systemNodeZip, "-d", sysWork]);
		const sysRoot = join(sysWork, "pi-" + targetId + "-system-node");
		const executableEntries = verifySystemNodeZip(systemNodeZip, targetId, sysWork);
		for (const rel of ["native/session-lock/prebuilds/" + platformArch + "/session-lock.node", "native/procward/host/procward", helperRel]) {
			if (!readFileSync(join(sysRoot, "app", rel)).equals(readFileSync(join(app, rel)))) fail("system-node variant " + rel + " differs from the bundled variant");
		}
		const emptyDir = join(sysWork, "empty");
		mkdirSync(emptyDir);
		let emptyRc = 0;
		try {
			execFileSync("/bin/sh", [join(sysRoot, "pi"), "--version"], { env: { HOME: sysWork, PATH: emptyDir }, stdio: "pipe" });
		} catch (error) {
			emptyRc = error.status ?? -1;
		}
		if (emptyRc !== 127) fail("system-node launcher without node on PATH exited " + emptyRc + ", expected 127");
		checks.systemNodeVariant = {
			zipSha256: sha256(readFileSync(systemNodeZip)),
			executableEntries,
			unixModes0755: true,
			noBundledNode: true,
			nativeFilesMatchBundledVariant: true,
			emptyPathExitCode: emptyRc,
		};
	} finally {
		rmSync(work, { recursive: true, force: true });
	}

	const record = {
		schemaVersion: 1,
		target: targetId,
		version: expectedVersion,
		status: "not_run",
		reason: "cross_packaged_on_linux",
		asset: { file: "pi-" + targetId, sha256: sha256(executable), bytes: executable.length },
		packager: {
			os: process.env.RUNNER_OS ?? (process.platform === "linux" ? "Linux" : process.platform),
			arch: process.env.RUNNER_ARCH ?? process.arch,
			name: process.env.RUNNER_NAME ?? "local",
			imageOs: process.env.ImageOS ?? null,
			imageVersion: process.env.ImageVersion ?? null,
		},
		nativeRuntimeChecks: {
			status: "not_run",
			reason: "cross_packaged_on_linux",
			notRun: ["native smoke", "installed extension packages", "extension node fallback", "signed self-update"],
		},
		structuralChecks: { status: "passed", ...checks },
	};
	if (record.packager.os === "macOS") throw new Error("darwin structural record must describe the Linux packager");
	mkdirSync(dirname(resolve(recordPath)), { recursive: true });
	writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
	console.log("Verified darwin package " + targetId + " structurally; native runtime checks not_run (cross_packaged_on_linux)");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
