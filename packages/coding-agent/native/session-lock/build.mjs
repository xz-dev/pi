// The only producer of session-lock.node. Tests and the release build both run this
// script; no platform binary is committed. With no arguments it compiles for this
// host into prebuilds/<platform>-<arch>. Release passes --target and --out.
// POSIX uses the host C compiler (flock). musl is cross-compiled with zig because
// that binary is built on a glibc host. FreeBSD is cross-compiled with zig on Linux hosts. Windows uses zig cc (LockFileEx).
// Darwin release targets are cross-compiled with zig on Linux hosts, including arm64, with deployment target 13.5
// (the minimum macOS of the official Node.js runtime they ship beside).

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const source = join(scriptDir, "src", "session-lock.c");
const include = join(scriptDir, "src");

function option(name) {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const targetId = option("--target") ?? "";
const musl = targetId.includes("-musl");
const out = option("--out") ?? join(scriptDir, "prebuilds", `${process.platform}-${process.arch}`, "session-lock.node");

function hostArch() {
	if (process.arch === "x64") return "x64";
	if (process.arch === "arm64") return "arm64";
	throw new Error(`session-lock host arch ${process.arch} is not a release arch`);
}

function targetArch() {
	if (!targetId) return hostArch();
	if (targetId.includes("arm64")) return "arm64";
	if (targetId.includes("x64")) return "x64";
	throw new Error(`session-lock target ${targetId} has no arch`);
}

const freebsd = targetId.startsWith("freebsd-");
const darwinCross = targetId.startsWith("darwin-") && process.platform === "linux";
// FreeBSD artifacts are cross-compiled with zig on the Linux release hosts, including arm64.
if (targetArch() !== hostArch() && !(freebsd && process.platform === "linux") && !darwinCross) {
	throw new Error(`session-lock for ${targetId} must be built on ${targetArch()}, this host is ${hostArch()}`);
}

mkdirSync(dirname(out), { recursive: true });

function run(command, args) {
	const result = spawnSync(command, args, { stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${command} failed with ${result.status ?? result.signal ?? "no status"}`);
	}
}

const zig = process.env.ZIG ?? "zig";
if (darwinCross) {
	const triple = `${targetArch() === "arm64" ? "aarch64" : "x86_64"}-macos.13.5`;
	// Fixed install name: the linker's default records the output path, which leaks the build temp directory.
	run(zig, ["cc", "-target", triple, "-dynamiclib", "-undefined", "dynamic_lookup", "-O3", "-fno-sanitize=undefined", "-install_name", "@rpath/session-lock.node", "-I", include, "-o", out, source]);
} else if (freebsd && process.platform === "linux") {
	const triple = targetArch() === "arm64" ? "aarch64-freebsd" : "x86_64-freebsd";
	run(zig, ["cc", "-target", triple, "-shared", "-fPIC", "-O3", "-fno-sanitize=undefined", "-I", include, "-o", out, source]);
} else if (musl) {
	const triple = targetArch() === "arm64" ? "aarch64-linux-musl" : "x86_64-linux-musl";
	run(zig, ["cc", "-target", triple, "-shared", "-fPIC", "-O3", "-fno-sanitize=undefined", "-I", include, "-o", out, source]);
} else if (process.platform === "win32") {
	// Explicit target avoids zig's default -mcpu=native (which emits host-only AVX-512/AVX2 instructions on CI build runners).
	const triple = `${targetArch() === "arm64" ? "aarch64" : "x86_64"}-windows-gnu`;
	run(zig, ["cc", "-target", triple, "-shared", "-O3", "-fno-sanitize=undefined", "-I", include, "-o", out, source, "-luserenv"]);
} else if (process.platform === "darwin") {
	run("cc", ["-dynamiclib", "-undefined", "dynamic_lookup", "-O3", "-I", include, "-o", out, source]);
} else {
	run("cc", ["-shared", "-fPIC", "-O3", "-I", include, "-o", out, source]);
}

if (!darwinCross && (process.platform === "linux" || process.platform === "freebsd")) {
	const dynamic = execFileSync("readelf", ["-d", out], { encoding: "utf8" });
	const needed = [];
	for (const line of dynamic.split("\n")) {
		if (!line.includes("NEEDED")) continue;
		const bracket = line.match(/\[([^\]]+)\]/);
		if (bracket) needed.push(bracket[1]);
		else {
			const token = line.trim().split(/\s+/).at(-1);
			if (token?.includes(".so")) needed.push(token);
		}
	}
	if (needed.length === 0) throw new Error(`session-lock ${out} has no dynamic libraries`);
	const portable = musl
		? (library) => library === "libc.so" || library.startsWith("libc.musl") || library.startsWith("ld-musl")
		: (library) => /^(libc\.so|ld-linux|libgcc_s\.so|libthr\.so|libpthread\.so|libdl\.so)/.test(library);
	for (const library of needed) {
		if (!portable(library)) throw new Error(`session-lock links non-portable ${library}`);
	}
}

console.log(`built ${out}`);
