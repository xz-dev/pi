#!/usr/bin/env node
// Assemble a single-file Node.js distribution executable for one canonical xz-dev/pi target.
// Format: [Rust pi-node-launcher stub] [runtime.tar.gz] [app.tar.gz] [104-byte PINODE01 footer]

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { binaryArchiveName, bunTarget, portableLinuxRustTarget, SMOKE_LIMITS } from "./lib/bun-targets.mjs";
import {
	COREPACK_ARCHIVE,
	COREPACK_SHA512_BASE64,
	COREPACK_URL,
	fetchVerifiedAsset,
	nodeRuntimeForTarget,
} from "./lib/node-runtimes.mjs";
import { assembleFreebsdRuntime } from "./lib/freebsd-pkg-runtime.mjs";
import { makeGlibcRuntimePortable } from "./lib/glibc-portable-runtime.mjs";
import { makeMuslRuntimePortable } from "./lib/musl-portable-runtime.mjs";
import { writeSystemNodeVariant } from "./lib/system-node-variant.mjs";
import { deferPosixBundledTools, deferWindowsBundledTools } from "./lib/lazy-node-tools.mjs";
import { buildFreebsdClipboard } from "./lib/freebsd-clipboard.mjs";
import { assembleAndroidRuntime } from "./lib/android-termux-runtime.mjs";
import { androidTarget } from "./lib/android-targets.mjs";
import { buildAndroidProcward } from "./lib/android-procward.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAGIC = Buffer.from("PINODE01", "ascii");
// Absolute System32 path: under shell: bash on Windows, bare `tar` resolves to Git's GNU tar,
// which interprets drive-letter paths (C:\...) as remote hosts.
const TAR =
	process.platform === "win32"
		? join(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows", "System32", "tar.exe")
		: "tar";

function parseArgs(argv) {
	const args = { withoutX11: false };
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (flag === "--target") args.target = argv[++i];
		else if (flag === "--out") args.out = argv[++i];
		else if (flag === "--cache-dir") args.cacheDir = argv[++i];
		else if (flag === "--musl-clipboard-dir") args.muslClipboardDir = argv[++i];
		else if (flag === "--launcher") args.launcher = argv[++i];
		else if (flag === "--without-x11") args.withoutX11 = true;
		else if (flag === "--distribution-version") args.distributionVersion = argv[++i];
		else if (flag === "--procward-dir") args.procwardDir = argv[++i];
		else throw new Error(`Unknown argument: ${flag}`);
	}
	if (!args.target || !args.out) {
		throw new Error("Usage: node scripts/build-node-single-file.mjs --target <id> --out <dir-or-file> [--cache-dir <dir>] [--musl-clipboard-dir <dir>] [--launcher <path>] [--without-x11]");
	}
	return args;
}

// Android launchers are linked with the Android NDK clang (ANDROID_NDK_HOME or PI_ANDROID_NDK_HOME).
function buildAndroidLauncherStub(target) {
	const ndk = process.env.PI_ANDROID_NDK_HOME || process.env.ANDROID_NDK_HOME;
	if (!ndk) throw new Error("Android launcher build requires PI_ANDROID_NDK_HOME or ANDROID_NDK_HOME");
	const clang = join(ndk, "toolchains/llvm/prebuilt/linux-x86_64/bin", target.ndkClang);
	const manifestPath = join(REPO_ROOT, "native/node-launcher/Cargo.toml");
	const envKey = `CARGO_TARGET_${target.cargoTarget.toUpperCase().replaceAll("-", "_")}_LINKER`;
	execFileSync("cargo", ["build", "--release", "--locked", "--manifest-path", manifestPath, "--target", target.cargoTarget], {
		cwd: REPO_ROOT,
		env: { ...process.env, [envKey]: clang },
		stdio: "inherit",
	});
	const built = join(REPO_ROOT, "native/node-launcher/target", target.cargoTarget, "release", "pi-node-launcher");
	if (!existsSync(built)) throw new Error(`Built launcher stub not found: ${built}`);
	return built;
}

function buildLauncherStub(target) {
	if (target.os === "android") return buildAndroidLauncherStub(target);
	const manifestPath = join(REPO_ROOT, "native/node-launcher/Cargo.toml");
	const env = { ...process.env };
	// Darwin launchers for Linux-packaged darwin releases are cross-linked with zig (cargo-zigbuild).
	// Keep the deployment targets of the previously native macOS builds.
	const darwinCross = target.os === "darwin" && process.platform === "linux";
	if (darwinCross && env.MACOSX_DEPLOYMENT_TARGET === undefined) {
		env.MACOSX_DEPLOYMENT_TARGET = target.arch === "arm64" ? "11.0" : "10.12";
	}
	// Linux launchers always compile as static musl so linux-*-gnu executables also start on Alpine/musl hosts.
	const launcherTarget = portableLinuxRustTarget(target);
	const cargoArgs = [darwinCross ? "zigbuild" : "build", "--release", "--locked", "--manifest-path", manifestPath, "--target", launcherTarget];
	execFileSync("cargo", cargoArgs, { cwd: REPO_ROOT, env, stdio: "inherit" });
	const ext = target.os === "windows" ? ".exe" : "";
	const built = join(REPO_ROOT, "native/node-launcher/target", launcherTarget, "release", `pi-node-launcher${ext}`);
	if (!existsSync(built)) throw new Error(`Built launcher stub not found: ${built}`);
	return built;
}

function packTarGz(sourceDir, outFile) {
	const entries = readdirSync(sourceDir).sort();
	if (entries.length === 0) throw new Error(`Cannot pack empty directory: ${sourceDir}`);
	// BSD tar (macOS/FreeBSD), GNU tar (Linux), and Windows bsdtar all support -czf with -C.
	execFileSync(TAR, ["-czf", outFile, "-C", sourceDir, ...entries], { stdio: "inherit" });
	return readFileSync(outFile);
}

function extractNodeRuntime(runtimeSpec, runtimeBytes, corepackBytes, runtimeDir, isWindows) {
	mkdirSync(runtimeDir, { recursive: true });
	if (runtimeSpec.format === "zip") {
		const zipStaging = mkdtempSync(join(dirname(runtimeDir), ".node-zip-"));
		try {
			const zipPath = join(zipStaging, "node.zip");
			writeFileSync(zipPath, runtimeBytes);
			if (process.platform === "win32") {
				execFileSync(TAR, ["-xf", zipPath, "-C", zipStaging], { stdio: "inherit" });
			} else {
				execFileSync("unzip", ["-q", zipPath, "-d", zipStaging], { stdio: "inherit" });
			}
			const topDirs = readdirSync(zipStaging).filter((name) => name !== "node.zip");
			if (topDirs.length !== 1) throw new Error(`Expected one root directory in ${runtimeSpec.file}`);
			const extractedRoot = join(zipStaging, topDirs[0]);
			for (const entry of readdirSync(extractedRoot)) {
				cpSync(join(extractedRoot, entry), join(runtimeDir, entry), { recursive: true });
			}
		} finally {
			rmSync(zipStaging, { recursive: true, force: true });
		}
		const corepackDir = join(runtimeDir, "node_modules/corepack");
		mkdirSync(corepackDir, { recursive: true });
		execFileSync(TAR, ["-xz", "--strip-components=1", "-C", corepackDir], { input: corepackBytes });
		writeFileSync(
			join(runtimeDir, "corepack.cmd"),
			'@ECHO OFF\r\n"%~dp0node.exe" "%~dp0node_modules\\corepack\\dist\\corepack.js" %*\r\n',
		);
	} else {
		try {
			execFileSync(
				TAR,
				["-xJ", "--strip-components=1", "-C", runtimeDir, "--exclude=*/include", "--exclude=*/share"],
				{ input: runtimeBytes },
			);
		} catch (err) {
			const stderr = err?.stderr?.toString?.() ?? "";
			if (!stderr.includes("xz: Cannot exec") && err?.code !== "ENOENT") throw err;
			const xzTmp = join(dirname(runtimeDir), "runtime.tar.xz");
			writeFileSync(xzTmp, runtimeBytes);
			try {
				execFileSync(
					"python3",
					[
						"-c",
						"import os, sys, tarfile; src, dst = sys.argv[1], sys.argv[2]\nwith tarfile.open(src, 'r:xz') as tf:\n  for m in tf.getmembers():\n    parts = m.name.split('/', 1)\n    if len(parts) < 2 or not parts[1]: continue\n    rel = parts[1]\n    if rel == 'include' or rel.startswith('include/') or rel == 'share' or rel.startswith('share/'): continue\n    m.name = rel\n    tf.extract(m, dst, filter='tar')",
						xzTmp,
						runtimeDir,
					],
					{ stdio: "inherit" },
				);
			} finally {
				rmSync(xzTmp, { force: true });
			}
		}
		const corepackDir = join(runtimeDir, "lib/node_modules/corepack");
		mkdirSync(corepackDir, { recursive: true });
		execFileSync(TAR, ["-xz", "--strip-components=1", "-C", corepackDir], { input: corepackBytes });
		const corepackBin = join(runtimeDir, "bin/corepack");
		rmSync(corepackBin, { force: true });
		symlinkSync("../lib/node_modules/corepack/dist/corepack.js", corepackBin);
	}
	const nodeBin = join(runtimeDir, isWindows ? "node.exe" : "bin/node");
	if (!existsSync(nodeBin)) throw new Error(`Extracted runtime missing node executable: ${nodeBin}`);
}

function buildAndroidSessionLock(target, out) {
	const ndk = process.env.PI_ANDROID_NDK_HOME || process.env.ANDROID_NDK_HOME;
	if (!ndk) throw new Error("Android session-lock build requires PI_ANDROID_NDK_HOME or ANDROID_NDK_HOME");
	const clang = join(ndk, "toolchains/llvm/prebuilt/linux-x86_64/bin", target.ndkClang);
	const dir = join(REPO_ROOT, "packages/coding-agent/native/session-lock/src");
	execFileSync(clang, ["-shared", "-fPIC", "-I", dir, "-o", out, join(dir, "session-lock.c")], { stdio: "inherit" });
	execFileSync(join(ndk, "toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"), ["--strip-all", out]);
	console.log(`built ${out}`);
}

async function stageAppTree(target, appDir, { muslClipboardDir, withoutX11, distributionVersion, procwardDir }) {
	const source = join(REPO_ROOT, "packages/coding-agent");
	mkdirSync(appDir, { recursive: true });

	const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
	const baseVersion = manifest.version;
	if (distributionVersion) manifest.version = distributionVersion;
	manifest.piConfig = {
		...manifest.piConfig,
		distribution: "xz-dev",
		releaseTarget: target.id,
		changelogVersion: manifest.piConfig?.changelogVersion ?? baseVersion,
	};
	manifest.main = "./dist/bundle/index.js";
	manifest.exports = {
		".": { import: "./dist/bundle/index.js" },
		"./rpc-entry": { import: "./dist/bundle/rpc-entry.js" },
	};
	writeFileSync(join(appDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

	for (const rel of [
		"README.md",
		"CHANGELOG.md",
		"docs",
		"examples",
		"schemas",
		"dist/bundle",
		"dist/modes/interactive/theme",
		"dist/skills",
		"dist/modes/interactive/assets",
		"dist/core/export-html",
	]) {
		const src = join(source, rel);
		if (existsSync(src)) cpSync(src, join(appDir, rel), { recursive: true });
	}
	if (existsSync(join(source, ".pi/skills"))) {
		cpSync(join(source, ".pi/skills"), join(appDir, ".pi/skills"), { recursive: true });
	}

	// Copy procward process-owner native binary for this target.
	// The host procward is a Linux binary; Android builds ship it only when an Android build is passed explicitly.
	const procwardSrc = procwardDir ? resolve(procwardDir) : target.os === "android" ? undefined : join(source, "native/procward/host");
	if (target.os === "android") {
		// Process ownership is required on Android too: refuse to package without a matching helper.
		if (!procwardSrc || !existsSync(join(procwardSrc, "procward"))) {
			throw new Error(`Android target ${target.id} requires --procward-dir <dir containing the Android procward helper>`);
		}
		const elf = readFileSync(join(procwardSrc, "procward"));
		const machine = elf.readUInt16LE(18);
		const expected = { arm64: 183, arm: 40, x64: 62, x86: 3 }[target.arch];
		if (elf.subarray(0, 4).toString("latin1") !== "\x7fELF" || machine !== expected) {
			throw new Error(`procward helper in ${procwardSrc} is not an ELF for ${target.id} (e_machine=${machine})`);
		}
		const elf64 = elf[4] === 2;
		const phoff = elf64 ? Number(elf.readBigUInt64LE(32)) : elf.readUInt32LE(28);
		const phentsize = elf.readUInt16LE(elf64 ? 54 : 42);
		const phnum = elf.readUInt16LE(elf64 ? 56 : 44);
		for (let i = 0; i < phnum; i++) {
			if (elf.readUInt32LE(phoff + i * phentsize) === 3) {
				throw new Error(`procward helper in ${procwardSrc} is dynamically linked; Android needs a static helper`);
			}
		}
	}
	if (procwardSrc && existsSync(procwardSrc)) {
		cpSync(procwardSrc, join(appDir, "native/procward/host"), { recursive: true });
	}

	// External runtime packages required by the Node bundle.
	for (const pkgName of ["jiti", "@silvia-odwyer/photon-node", "quickjs-wasi"]) {
		cpSync(join(REPO_ROOT, "node_modules", pkgName), join(appDir, "node_modules", pkgName), {
			recursive: true,
			dereference: true,
		});
	}

	// Expose host SDK packages under app/node_modules for extensions (e.g. pi-subagents) spawning Node child processes.
	const sdkPackages = [
		{ name: "@earendil-works/pi-coding-agent", depth: 3, subpaths: { ".": "@earendil-works/pi-coding-agent" } },
		{ name: "@earendil-works/pi-agent-core", depth: 3, subpaths: { ".": "@earendil-works/pi-agent-core", "./node": "@earendil-works/pi-agent-core" } },
		{ name: "@earendil-works/pi-tui", depth: 3, subpaths: { ".": "@earendil-works/pi-tui" } },
		{
			name: "@earendil-works/pi-ai",
			depth: 3,
			subpaths: {
				".": "@earendil-works/pi-ai",
				"./compat": "@earendil-works/pi-ai/compat",
				"./models": "@earendil-works/pi-ai/models",
				"./oauth": "@earendil-works/pi-ai/oauth",
				"./providers/all": "@earendil-works/pi-ai/providers/all",
			},
		},
		{
			name: "typebox",
			depth: 2,
			subpaths: { ".": "typebox", "./compile": "typebox/compile", "./value": "typebox/value" },
		},
	];
	for (const pkg of sdkPackages) {
		const dir = join(appDir, "node_modules", pkg.name);
		mkdirSync(dir, { recursive: true });
		const relRoot = "../".repeat(pkg.depth);
		const exportsMap = {};
		for (const [subpath, key] of Object.entries(pkg.subpaths)) {
			const fileName = subpath === "." ? "index.cjs" : `${subpath.slice(2).replaceAll("/", "-")}.cjs`;
			writeFileSync(
				join(dir, fileName),
				`const { VIRTUAL_MODULES } = require(${JSON.stringify(`${relRoot}dist/bundle/virtual-modules.js`)});\nmodule.exports = VIRTUAL_MODULES[${JSON.stringify(key)}];\n`,
			);
			exportsMap[subpath] = `./${fileName}`;
		}
		writeFileSync(
			join(dir, "package.json"),
			`${JSON.stringify({ name: pkg.name, version: manifest.version, main: "./index.cjs", exports: exportsMap }, null, 2)}\n`,
		);
	}
	// Copy @earendil-works/chord dist (tiny, needed if extensions resolve @earendil-works/chord/context)
	cpSync(join(REPO_ROOT, "packages/chord/package.json"), join(appDir, "node_modules/@earendil-works/chord/package.json"));
	cpSync(join(REPO_ROOT, "packages/chord/dist"), join(appDir, "node_modules/@earendil-works/chord/dist"), { recursive: true });

	// Deterministic build-id for V8 compile cache keying.
	const digest = createHash("sha256");
	const bundleDir = join(appDir, "dist/bundle");
	if (!existsSync(join(bundleDir, "node-runtime.js"))) {
		throw new Error("Missing packages/coding-agent/dist/bundle/node-runtime.js — run npm run build:offline first");
	}
	for (const file of readdirSync(bundleDir, { recursive: true }).sort()) {
		if (String(file).endsWith(".js")) {
			digest.update(String(file)).update(readFileSync(join(bundleDir, String(file))));
		}
	}
	writeFileSync(join(appDir, "build-id"), digest.digest("hex").slice(0, 16));

	// Stage target's native clipboard helper (+ musl provenance).
	if (target.nativeHelperDir && target.nativeHelperFile && (!withoutX11 || !target.nativeHelperFile.endsWith("-x11.node"))) {
		if (target.os === "freebsd") {
			if (process.platform === "freebsd") {
				execFileSync("bash", [join(REPO_ROOT, "packages/tui/native/freebsd/build.sh")], { cwd: REPO_ROOT, stdio: "inherit" });
			} else {
				// Linux release hosts cross-build the helper and bundle its FreeBSD X11 libraries.
				await buildFreebsdClipboard(target.arch);
			}
		}
		let nativeSource = join(REPO_ROOT, "packages/tui", target.nativeHelperDir, target.nativeHelperFile);
		if (target.libc === "musl") {
			const muslDir = resolve(muslClipboardDir || process.env.PI_CLIPBOARD_MUSL_DIR || join(REPO_ROOT, ".artifacts/clipboard-musl"));
			nativeSource = join(muslDir, target.nativeHelperDir, target.nativeHelperFile);
			execFileSync(
				process.execPath,
				[join(REPO_ROOT, "scripts/verify-musl-provenance.mjs"), join(muslDir, "provenance.json"), nativeSource, target.id],
				{ cwd: REPO_ROOT, stdio: "inherit" },
			);
			mkdirSync(join(appDir, "native"), { recursive: true });
			cpSync(join(muslDir, "provenance.json"), join(appDir, "native/clipboard-native-provenance.json"));
			// The provenance names its license as `native/LICENSE` relative to the
			// provenance file, which ships inside the native tree, so the license
			// goes to native/native/LICENSE exactly as build-binaries.sh lays it out.
			const licenseSrc = join(muslDir, "native/LICENSE");
			if (existsSync(licenseSrc)) {
				mkdirSync(join(appDir, "native/native"), { recursive: true });
				cpSync(licenseSrc, join(appDir, "native/native/LICENSE"));
			}
		}
		mkdirSync(join(appDir, target.nativeHelperDir), { recursive: true });
		cpSync(nativeSource, join(appDir, target.nativeHelperDir, target.nativeHelperFile));
		if (target.os === "freebsd" && process.platform !== "freebsd") {
			const helperDir = dirname(nativeSource);
			for (const lib of ["libxcb.so.1", "libXau.so.6", "libXdmcp.so.6"]) {
				cpSync(join(helperDir, lib), join(appDir, target.nativeHelperDir, lib));
			}
		}
	}

	// Build and stage per-target session-lock native addon.
	const platformArch = `${target.os === "windows" ? "win32" : target.os}-${target.arch}`;
	const sessionLockOut = join(appDir, "native/session-lock/prebuilds", platformArch, "session-lock.node");
	mkdirSync(dirname(sessionLockOut), { recursive: true });
	if (target.os === "android") {
		buildAndroidSessionLock(target, sessionLockOut);
	} else
	execFileSync(
		process.execPath,
		[join(source, "native/session-lock/build.mjs"), "--target", target.id, "--out", sessionLockOut],
		{ cwd: source, stdio: "inherit" },
	);
}

function buildFooter({ runtimeOffset, runtimeLen, runtimeSha256, appOffset, appLen, appSha256 }) {
	const footer = Buffer.alloc(104);
	MAGIC.copy(footer, 0);
	footer.writeBigUInt64LE(BigInt(runtimeOffset), 8);
	footer.writeBigUInt64LE(BigInt(runtimeLen), 16);
	runtimeSha256.copy(footer, 24);
	footer.writeBigUInt64LE(BigInt(appOffset), 56);
	footer.writeBigUInt64LE(BigInt(appLen), 64);
	appSha256.copy(footer, 72);
	return footer;
}

async function fetchbsdSkip(skip, runtimeSpec, cacheDir) {
	if (skip) return undefined;
	return fetchVerifiedAsset({
		file: runtimeSpec.file,
		url: runtimeSpec.url,
		sha256: runtimeSpec.sha256,
		cacheDir,
	});
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const target = androidTarget(args.target) ?? bunTarget(args.target);
	const android = target.os === "android";
	const runtimeSpec = android ? undefined : nodeRuntimeForTarget(target.id);
	const isWindows = target.os === "windows";

	const freebsdPkg = target.os === "freebsd";
	const assembledRuntime = freebsdPkg || android;
	const [runtimeAsset, corepackAsset] = await Promise.all([
		fetchbsdSkip(assembledRuntime, runtimeSpec, args.cacheDir),
		fetchVerifiedAsset({
			file: COREPACK_ARCHIVE,
			url: COREPACK_URL,
			sha512Base64: COREPACK_SHA512_BASE64,
			cacheDir: args.cacheDir,
		}),
	]);

	const stubPath = args.launcher ? resolve(args.launcher) : buildLauncherStub(target);
	const stubBytes = readFileSync(stubPath);

	const work = mkdtempSync(join(tmpdir(), `pi-node-sf-${target.id}-`));
	try {
		const runtimeDir = join(work, "runtime");
		const appDir = join(work, "app");
		if (freebsdPkg) {
			const assembled = await assembleFreebsdRuntime(target.id, runtimeDir, args.cacheDir);
			console.log(`Assembled FreeBSD ${target.id} runtime from pkg node26 ${assembled.nodeVersion} with ${assembled.libraries.length} bundled libraries`);
		} else if (android) {
			// Termux ships no corepack package; use the same pinned registry corepack as other targets.
			const corepackDir = join(work, "corepack");
			mkdirSync(corepackDir, { recursive: true });
			execFileSync(TAR, ["-xz", "--strip-components=1", "-C", corepackDir], { input: corepackAsset.bytes });
			const assembled = await assembleAndroidRuntime(target.id, runtimeDir, args.cacheDir, corepackDir);
			console.log(`Assembled Android ${target.id} runtime from Termux nodejs ${assembled.nodeVersion} with ${assembled.libraries.length} bundled libraries`);
		} else {
			extractNodeRuntime(runtimeSpec, runtimeAsset.bytes, corepackAsset.bytes, runtimeDir, isWindows);
		}
		if (target.libc === "musl") {
			await makeMuslRuntimePortable(target.arch, runtimeDir, args.cacheDir);
		} else if (target.os === "linux" && target.libc === "gnu") {
			const glibc = await makeGlibcRuntimePortable(target.arch, runtimeDir, args.cacheDir);
			console.log(`Made Linux ${target.id} runtime portable with Debian 13 glibc (${glibc.loader}, min kernel ${glibc.minKernel}, ${glibc.rpath})`);
		}
		let procwardDir = args.procwardDir;
		if (android && !procwardDir) {
			// Build the matching static helper here so packaging needs no manually built binaries.
			procwardDir = buildAndroidProcward(target.id, REPO_ROOT, join(work, "procward"));
			console.log(`Built Android ${target.id} procward helper from vendor/procward`);
		}
		await stageAppTree(target, appDir, {
			muslClipboardDir: args.muslClipboardDir,
			withoutX11: args.withoutX11,
			distributionVersion: args.distributionVersion,
			procwardDir,
		});

		if (isWindows) {
			const deferred = deferWindowsBundledTools(runtimeDir, { tar: TAR });
			if (deferred.deferred) console.log("Deferred Windows bundled tools (" + deferred.tools.join(", ") + ") into lazy archive");
		} else {
			const deferred = deferPosixBundledTools(runtimeDir, { tar: TAR });
			if (deferred.deferred) console.log("Deferred POSIX bundled tools (" + deferred.tools.join(", ") + ") into lazy archive");
		}
		const runtimeTarGz = packTarGz(runtimeDir, join(work, "runtime.tar.gz"));
		const appTarGz = packTarGz(appDir, join(work, "app.tar.gz"));
		const runtimeSha256 = createHash("sha256").update(runtimeTarGz).digest();
		const appSha256 = createHash("sha256").update(appTarGz).digest();

		const runtimeOffset = stubBytes.length;
		const appOffset = runtimeOffset + runtimeTarGz.length;
		const footer = buildFooter({
			runtimeOffset,
			runtimeLen: runtimeTarGz.length,
			runtimeSha256,
			appOffset,
			appLen: appTarGz.length,
			appSha256,
		});

		const outResolved = resolve(args.out);
		const outFile =
			existsSync(outResolved) && statSync(outResolved).isDirectory()
				? join(outResolved, android ? `pi-${target.id}` : binaryArchiveName(target.id))
				: outResolved;
		mkdirSync(dirname(outFile), { recursive: true });
		const combined = Buffer.concat([stubBytes, runtimeTarGz, appTarGz, footer]);
		if (combined.length > SMOKE_LIMITS.assetBytes) {
			throw new Error(`Single-file executable ${combined.length} exceeds limit ${SMOKE_LIMITS.assetBytes}`);
		}
		writeFileSync(outFile, combined);
		if (!isWindows) chmodSync(outFile, 0o755);
		// Same staged app tree, same packaging run: emit the system-node variant (no bundled Node.js).
		const systemNodeArchive = writeSystemNodeVariant(appDir, target, dirname(outFile));
		console.log("Built " + systemNodeArchive + " (system-node variant)");
		console.log(
			`Built ${outFile}: ${(combined.length / (1024 * 1024)).toFixed(2)} MiB (stub=${(stubBytes.length / 1024).toFixed(0)} KiB, runtime=${(runtimeTarGz.length / (1024 * 1024)).toFixed(2)} MiB, app=${(appTarGz.length / (1024 * 1024)).toFixed(2)} MiB)`,
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

await main();
