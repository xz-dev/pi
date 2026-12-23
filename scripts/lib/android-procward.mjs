// Build the static musl procward process-ownership helper for an Android distribution target.
// Android kernels and bionic differ from glibc Linux, so the helper is linked statically against musl
// with rust-lld; the result runs from adb shell, Termux and native Android apps without a dynamic loader.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { androidTarget } from "./android-targets.mjs";

const MUSL_TRIPLES = Object.freeze({
	"android-arm64": "aarch64-unknown-linux-musl",
	"android-arm": "armv7-unknown-linux-musleabihf",
	"android-x64": "x86_64-unknown-linux-musl",
	"android-x86": "i686-unknown-linux-musl",
});

export function androidProcwardTriple(id) {
	const triple = MUSL_TRIPLES[id];
	if (!triple) throw new Error(`Unknown Android target ${id}`);
	return triple;
}

// Returns <outDir>/host, containing the helper and its license.
export function buildAndroidProcward(id, repoRoot, outDir, { offline = false, env = process.env } = {}) {
	if (!androidTarget(id)) throw new Error(`Unknown Android target ${id}`);
	const vendor = join(repoRoot, "vendor/procward");
	if (!existsSync(join(vendor, "Cargo.toml"))) {
		throw new Error(`Android target ${id} needs vendor/procward to build its process-ownership helper; pass --procward-dir with a prebuilt static helper instead`);
	}
	const triple = androidProcwardTriple(id);
	const targetDir = resolve(env.CARGO_TARGET_DIR || join(vendor, "target"));
	const args = ["build", "--manifest-path", join(vendor, "Cargo.toml"), "--profile", "dist", "--locked", "--target-dir", targetDir, "--target", triple];
	if (offline) args.push("--offline");
	const rustflags = [env.RUSTFLAGS, "-C target-feature=+crt-static -C linker=rust-lld"].filter(Boolean).join(" ");
	try {
		execFileSync("cargo", args, { cwd: vendor, env: { ...env, RUSTFLAGS: rustflags }, stdio: "inherit" });
	} catch (error) {
		throw new Error(`Android procward build for ${id} (${triple}) failed; install the Rust target and rust-lld`, { cause: error });
	}
	const binary = join(targetDir, triple, "dist", "procward");
	const elf = readFileSync(binary);
	if (elf.length < 4 || elf[0] !== 0x7f || elf[1] !== 0x45 || elf[2] !== 0x4c || elf[3] !== 0x46) {
		throw new Error(`Android procward build for ${id} did not produce an ELF binary: ${binary}`);
	}
	const host = join(outDir, "host");
	rmSync(host, { recursive: true, force: true });
	mkdirSync(host, { recursive: true });
	copyFileSync(binary, join(host, "procward"));
	chmodSync(join(host, "procward"), 0o755);
	copyFileSync(join(vendor, "LICENSE"), join(host, "LICENSE"));
	return host;
}
