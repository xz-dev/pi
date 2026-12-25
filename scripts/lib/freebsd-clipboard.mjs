// Cross-build the FreeBSD X11 clipboard helper on a Linux host with zig, and bundle the
// FreeBSD ports X11 libraries (libxcb, libXau, libXdmcp) next to it so users need no pkg install.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PKG_BASE = "https://pkg.freebsd.org";

const INPUTS = Object.freeze({
	x64: {
		abi: "FreeBSD:15:amd64",
		triple: "x86_64-freebsd",
		packages: [
			["libxcb", "All/Hashed/libxcb-1.17.0_1~2$ee9sgnqw.pkg", "abd3cef55d2d707f1a6438f4001e3369cc4bc447650cdb7403f722ddc84a4df5"],
			["libXau", "All/Hashed/libXau-1.0.12~2$h6obb67o.pkg", "9e8d340a72628838c701f85c364356ca0a21b614fdc2af2b3aa8117e5dcd0470"],
			["libXdmcp", "All/Hashed/libXdmcp-1.1.5_1~2$zeeoxnmz.pkg", "8d21d90dac543d161ca47a8fc11b1412c9263a4323a30acfb08fd212a4d6cd7d"],
			["xcb-proto", "All/Hashed/xcb-proto-1.17.0~2$anu75m4g.pkg", "1b036b65c74eb1763116e6e7ba0da2073e924f8147d7685cb2136bb2663c60bd"],
		],
	},
	arm64: {
		abi: "FreeBSD:15:aarch64",
		triple: "aarch64-freebsd",
		packages: [
			["libxcb", "All/Hashed/libxcb-1.17.0_1~2$ynmgo6xt.pkg", "b9aac22b24f5cd4c40ec6999fddd56637c1fad34959f7cb805ea8fe7fadf6745"],
			["libXau", "All/Hashed/libXau-1.0.12~2$a6bk5xoi.pkg", "c46f3254529f99add58360a6ae81281f7e816fe8b5a579c820e5fdf376f84862"],
			["libXdmcp", "All/Hashed/libXdmcp-1.1.5_1~2$k7jhmeai.pkg", "4ac3ed16edf79382fc6ff4e1bfbe2a10b7adc329b499b6a1cdc9aa287d138e87"],
			["xcb-proto", "All/Hashed/xcb-proto-1.17.0~2$hut5ruc5.pkg", "5f9d4f93db3c2706545ada4e879d891c8ff2583607bdaf5ede24d5e088540103"],
		],
	},
});

async function download(url, sha256, dest) {
	if (existsSync(dest) && createHash("sha256").update(readFileSync(dest)).digest("hex") === sha256) return;
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new Error("Failed to download " + url + ": HTTP " + response.status);
	const bytes = Buffer.from(await response.arrayBuffer());
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== sha256) throw new Error("SHA-256 mismatch for " + url + ": expected " + sha256 + ", got " + actual);
	writeFileSync(dest, bytes);
}

/** Build native/freebsd/prebuilds/freebsd-<arch>/ with the helper and its bundled X11 libraries. */
export async function buildFreebsdClipboard(arch, cacheDir) {
	const spec = INPUTS[arch];
	if (!spec) throw new Error("No FreeBSD clipboard inputs for " + arch);
	const cache = join(cacheDir || ".cache/node-runtimes", "freebsd-xcb", arch);
	mkdirSync(cache, { recursive: true });
	const work = mkdtempSync(join(tmpdir(), "pi-freebsd-xcb-"));
	try {
		const roots = {};
		for (const [name, repopath, sha256] of spec.packages) {
			const file = join(cache, name + ".pkg");
			await download(PKG_BASE + "/" + spec.abi + "/latest/" + repopath, sha256, file);
			const ex = join(work, name);
			mkdirSync(ex, { recursive: true });
			execFileSync("tar", ["--zstd", "-xf", file, "-C", ex], { stdio: ["ignore", "inherit", "ignore"] });
			roots[name] = join(ex, "usr/local");
		}
		const outDir = join(REPO_ROOT, "packages/tui/native/freebsd/prebuilds", "freebsd-" + arch);
		mkdirSync(outDir, { recursive: true });
		const out = join(outDir, "freebsd-platform-x11.node");
		const zig = process.env.ZIG ?? "zig";
		execFileSync(
			zig,
			[
				"cc",
				"-target",
				spec.triple,
				"-std=c11",
				"-D_POSIX_C_SOURCE=200809L",
				"-Wall",
				"-Wextra",
				"-Werror",
				"-O3",
				"-fno-sanitize=undefined",
				"-fPIC",
				"-fvisibility=hidden",
				"-shared",
				"-Wl,-z,nodelete",
				"-I",
				join(roots.libxcb, "include"),
				"-I",
				join(roots["xcb-proto"], "include"),
				"-o",
				out,
				join(REPO_ROOT, "packages/tui/native/linux/src/linux-platform-x11.c"),
				"-L",
				join(roots.libxcb, "lib"),
				"-lxcb",
			],
			{ stdio: "inherit" },
		);
		chmodSync(out, 0o755);
		execFileSync("llvm-strip", ["--strip-all", out]);
		execFileSync("patchelf", ["--set-rpath", "$ORIGIN", out]);
		for (const [lib, from] of [
			["libxcb.so.1", "libxcb"],
			["libXau.so.6", "libXau"],
			["libXdmcp.so.6", "libXdmcp"],
		]) {
			const dest = join(outDir, lib);
			copyFileSync(join(roots[from], "lib", lib), dest);
			chmodSync(dest, 0o755);
			execFileSync("llvm-strip", ["--strip-all", dest]);
			execFileSync("patchelf", ["--set-rpath", "$ORIGIN", dest]);
		}
		return outDir;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
