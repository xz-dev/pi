// Make Linux glibc Node runtimes self-contained on musl (e.g. Alpine) and older glibc hosts.
// Official nodejs.org Linux builds request /lib64/ld-linux-x86-64.so.2 or /lib/ld-linux-aarch64.so.1
// and system glibc / libstdc++ / libgcc_s / libatomic. Bundle those libraries plus libnss_compat
// (for hosts using compat in /etc/nsswitch.conf) and libxcb/libXau/libXdmcp (for linux-platform-x11.node)
// from immutable snapshot.debian.org Debian 13 (trixie) packages.
//
// Critical ELF invariants:
//   1. Use DT_RPATH (patchelf --force-rpath), NOT DT_RUNPATH: RUNPATH does not propagate to
//      dlopen()ed libnss_compat.so.2 or libxcb.so.1 from native addons. DT_RPATH also takes
//      precedence over LD_LIBRARY_PATH, so libc.so.6 does not need patching.
//   2. Patch order MUST be: strip -> patchelf --force-rpath --set-rpath -> reserveInterpreterSpace.
//      Running patchelf after reserveInterpreterSpace resets PT_INTERP p_filesz back to 28 bytes.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { INTERP_RESERVED_BYTES, reserveInterpreterSpace } from "./musl-portable-runtime.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LICENSES_DIR = join(REPO_ROOT, "scripts/vendor/licenses");

// Immutable Debian 13 (trixie) archive snapshots verified 2026-12-25.
export const DEBIAN_SNAPSHOT_MAIN = "https://snapshot.debian.org/archive/debian/20261224T143313Z";
export const DEBIAN_SNAPSHOT_SECURITY = "https://snapshot.debian.org/archive/debian-security/20261224T154318Z";

export const GLIBC_PORTABLE_INPUTS = Object.freeze({
	x64: {
		debArch: "amd64",
		multiarch: "x86_64-linux-gnu",
		loader: "ld-linux-x86-64.so.2",
		minKernel: "3.2.0",
		packages: [
			{ pkg: "libc6", version: "2.41-12+deb13u6", source: "glibc", license: "LGPL-2.1+", url: DEBIAN_SNAPSHOT_SECURITY + "/pool/updates/main/g/glibc/libc6_2.41-12+deb13u6_amd64.deb", sha256: "e9bb3497fa0def62266ef6300d07ce830ef52d52922352723417d3719ef87f0e" },
			{ pkg: "libstdc++6", version: "14.2.0-19", source: "gcc-14", license: "GPL-3.0-or-later WITH GCC-exception-3.1", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/g/gcc-14/libstdc++6_14.2.0-19_amd64.deb", sha256: "ab1fa05837aa7a92aae748fd07a18a35f7d18bb4a71c4724fe2bbf0e32089de0" },
			{ pkg: "libgcc-s1", version: "14.2.0-19", source: "gcc-14", license: "GPL-3.0-or-later WITH GCC-exception-3.1", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/g/gcc-14/libgcc-s1_14.2.0-19_amd64.deb", sha256: "3c71917b490d1a17aed43196a2787a256ecf060526cdb20216a74bedc061b150" },
			{ pkg: "libatomic1", version: "14.2.0-19", source: "gcc-14", license: "GPL-3.0-or-later WITH GCC-exception-3.1", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/g/gcc-14/libatomic1_14.2.0-19_amd64.deb", sha256: "212b399aae2f7299203d261a57e49372e09565a9a5ea971905f94a3960366c05" },
			{ pkg: "libxcb1", version: "1.17.0-2+b1", source: "libxcb (1.17.0-2)", license: "MIT", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/libx/libxcb/libxcb1_1.17.0-2+b1_amd64.deb", sha256: "5c222a72d11b866447da31693254f738430726e3e065a384e82687b2fd2f978b" },
			{ pkg: "libxau6", version: "1:1.0.11-1", source: "libxau", license: "MIT", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/libx/libxau/libxau6_1.0.11-1_amd64.deb", sha256: "689a9f0e0ba3e2c65431f864871e303ee904de69dd28abfc462663fae030227f" },
			{ pkg: "libxdmcp6", version: "1:1.1.5-1", source: "libxdmcp", license: "MIT", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/libx/libxdmcp/libxdmcp6_1.1.5-1_amd64.deb", sha256: "0740dc760916b2008b45417a42a8fd7dd5de370fb57d31373f15034cda8acf0b" },
		],
	},
	arm64: {
		debArch: "arm64",
		multiarch: "aarch64-linux-gnu",
		loader: "ld-linux-aarch64.so.1",
		minKernel: "3.7.0",
		packages: [
			{ pkg: "libc6", version: "2.41-12+deb13u6", source: "glibc", license: "LGPL-2.1+", url: DEBIAN_SNAPSHOT_SECURITY + "/pool/updates/main/g/glibc/libc6_2.41-12+deb13u6_arm64.deb", sha256: "ebcfd639bfc151e63d4826ea573aebc2a1cda2e0558b544fe712ea0fbd58ac30" },
			{ pkg: "libstdc++6", version: "14.2.0-19", source: "gcc-14", license: "GPL-3.0-or-later WITH GCC-exception-3.1", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/g/gcc-14/libstdc++6_14.2.0-19_arm64.deb", sha256: "6669b0c52a2e7c6af9adfdabce3ff6e286065cdfbc7b85280862b5f799daebee" },
			{ pkg: "libgcc-s1", version: "14.2.0-19", source: "gcc-14", license: "GPL-3.0-or-later WITH GCC-exception-3.1", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/g/gcc-14/libgcc-s1_14.2.0-19_arm64.deb", sha256: "1108bc87879833d6d9a145f22a4a15cddb34e065b4b5f4b97bee586adbac2851" },
			{ pkg: "libatomic1", version: "14.2.0-19", source: "gcc-14", license: "GPL-3.0-or-later WITH GCC-exception-3.1", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/g/gcc-14/libatomic1_14.2.0-19_arm64.deb", sha256: "7ccff90234484bf21ae5ecb79d25b6a84b2f4038f65dd139085b2e3a937cd8dc" },
			{ pkg: "libxcb1", version: "1.17.0-2+b1", source: "libxcb (1.17.0-2)", license: "MIT", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/libx/libxcb/libxcb1_1.17.0-2+b1_arm64.deb", sha256: "d0178198e80ed4cacdececabe2c112ec88c7a9258cc11a55b8e267ab14a90d82" },
			{ pkg: "libxau6", version: "1:1.0.11-1", source: "libxau", license: "MIT", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/libx/libxau/libxau6_1.0.11-1_arm64.deb", sha256: "ac1061728670f4626adaa1288953a0e6fb801c9cae72ee1c3231e63e2609d23a" },
			{ pkg: "libxdmcp6", version: "1:1.1.5-1", source: "libxdmcp", license: "MIT", url: DEBIAN_SNAPSHOT_MAIN + "/pool/main/libx/libxdmcp/libxdmcp6_1.1.5-1_arm64.deb", sha256: "e10bbb0802181992ecf091e9425171850eee16068729c109214ba4924f81fb52" },
		],
	},
});

export const GLIBC_BUNDLED_LIBRARIES = Object.freeze([
	"libc.so.6",
	"libm.so.6",
	"libdl.so.2",
	"libpthread.so.0",
	"libnss_compat.so.2",
	"libstdc++.so.6.0.33",
	"libgcc_s.so.1",
	"libatomic.so.1.2.0",
	"libxcb.so.1.1.0",
	"libXau.so.6.0.0",
	"libXdmcp.so.6.0.0",
]);

export const GLIBC_SONAME_SYMLINKS = Object.freeze([
	["libstdc++.so.6", "libstdc++.so.6.0.33"],
	["libatomic.so.1", "libatomic.so.1.2.0"],
	["libxcb.so.1", "libxcb.so.1.1.0"],
	["libXau.so.6", "libXau.so.6.0.0"],
	["libXdmcp.so.6", "libXdmcp.so.6.0.0"],
]);

function resolveElfTool(preferred, fallback) {
	try {
		execFileSync(preferred, ["--version"], { stdio: "ignore" });
		return preferred;
	} catch {
		return fallback;
	}
}

async function downloadVerified(url, sha256, dest) {
	if (existsSync(dest) && createHash("sha256").update(readFileSync(dest)).digest("hex") === sha256) return;
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new Error("Failed to download " + url + ": HTTP " + response.status);
	const bytes = Buffer.from(await response.arrayBuffer());
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== sha256) throw new Error("SHA-256 mismatch for " + url + ": expected " + sha256 + ", got " + actual);
	writeFileSync(dest, bytes);
}

export function parseElfNeeded(readelfDynamicOutput) {
	return readelfDynamicOutput
		.split("\n")
		.filter((line) => line.includes("(NEEDED)"))
		.map((line) => line.match(/\[(.*)\]/)?.[1])
		.filter(Boolean);
}

export function parseElfRpathState(readelfDynamicOutput) {
	const hasRpath = /\(RPATH\)/.test(readelfDynamicOutput);
	const hasRunpath = /\(RUNPATH\)/.test(readelfDynamicOutput);
	const rpath = readelfDynamicOutput.match(/\(RPATH\)[^[]*\[(.*)\]/)?.[1] ?? null;
	return { hasRpath, hasRunpath, rpath };
}

/**
 * Patch an ELF binary in the exact required order:
 * strip -> patchelf --force-rpath --set-rpath '$ORIGIN/../lib' -> reserveInterpreterSpace.
 */
export function patchGlibcNodeBinary(nodePath, { stripBin, readelfBin, patchelfBin = "patchelf", reservedBytes = INTERP_RESERVED_BYTES } = {}) {
	const strip = stripBin ?? resolveElfTool("llvm-strip", "strip");
	const readelf = readelfBin ?? resolveElfTool("llvm-readelf", "readelf");
	chmodSync(nodePath, 0o755);
	execFileSync(strip, ["--strip-all", nodePath]);
	execFileSync(patchelfBin, ["--force-rpath", "--set-rpath", "$ORIGIN/../lib", nodePath]);
	reserveInterpreterSpace(nodePath, reservedBytes);
	const dynamic = execFileSync(readelf, ["-d", nodePath], { encoding: "utf8" });
	const state = parseElfRpathState(dynamic);
	if (!state.hasRpath || state.hasRunpath || state.rpath !== "$ORIGIN/../lib") {
		throw new Error("Expected DT_RPATH $ORIGIN/../lib without DT_RUNPATH on " + nodePath + ", got: " + JSON.stringify(state));
	}
	return { needed: parseElfNeeded(dynamic), rpath: state.rpath };
}

export function writePortableGlibcNotices(runtimeDir, arch, spec, extractedRoot) {
	const noticeDir = join(runtimeDir, "THIRD_PARTY_NOTICES/portable-glibc");
	mkdirSync(noticeDir, { recursive: true });
	for (const name of ["LGPL-2.1.txt", "GPL-3.0.txt", "GCC-Runtime-Library-Exception-3.1.txt"]) {
		copyFileSync(join(LICENSES_DIR, name), join(noticeDir, name));
	}
	if (extractedRoot) {
		for (const pkg of ["libc6", "libxcb1", "libxau6", "libxdmcp6"]) {
			const copyright = join(extractedRoot, "usr/share/doc", pkg, "copyright");
			if (existsSync(copyright)) copyFileSync(copyright, join(noticeDir, pkg + "-copyright.txt"));
		}
	}
	const packageLines = spec.packages.map(
		(entry) => "- `" + entry.pkg + "` (" + entry.version + ", source: `" + entry.source + "`, license: " + entry.license + ")\n  - URL: " + entry.url + "\n  - SHA-256: `" + entry.sha256 + "`",
	);
	writeFileSync(
		join(noticeDir, "NOTICE.md"),
		[
			"# Portable Linux glibc Runtime Third-Party Notices (" + arch + ")",
			"",
			"This runtime bundles unmodified shared libraries from pinned Debian 13 (trixie) snapshot packages under `lib/` so the official Node.js Linux glibc build runs portably on musl (e.g. Alpine) and older glibc hosts without requiring `gcompat` or modifying host libraries.",
			"",
			"Minimum Linux kernel ABI reported by `libc.so.6`: **" + spec.minKernel + "**.",
			"",
			"## Replaceability and Corresponding Source",
			"",
			"- The GNU C Library (`libc.so.6`, `libm.so.6`, `libdl.so.2`, `libpthread.so.0`, `libnss_compat.so.2`, and the dynamic loader) is licensed under **LGPL-2.1-or-later** (`LGPL-2.1.txt`). All bundled `.so` files are dynamically linked and replaceable inside the extracted runtime `lib/` directory.",
			"- `libstdc++.so.6`, `libgcc_s.so.1`, and `libatomic.so.1` are licensed under **GPL-3.0-or-later WITH GCC-exception-3.1** (`GPL-3.0.txt`, `GCC-Runtime-Library-Exception-3.1.txt`).",
			"- `libxcb.so.1`, `libXau.so.6`, and `libXdmcp.so.6` are licensed under **MIT/X11** (see `libxcb1-copyright.txt`, `libxau6-copyright.txt`, `libxdmcp6-copyright.txt`).",
			"- Corresponding Debian source packages are archived permanently alongside the binary packages at `https://snapshot.debian.org/package/<source>/`.",
			"",
			"## Pinned Packages",
			"",
			...packageLines,
			"",
		].join("\n"),
	);
}

export async function makeGlibcRuntimePortable(arch, runtimeDir, cacheDir) {
	const spec = GLIBC_PORTABLE_INPUTS[arch];
	if (!spec) throw new Error("No glibc portable inputs for " + arch);
	const strip = resolveElfTool("llvm-strip", "strip");
	const readelf = resolveElfTool("llvm-readelf", "readelf");
	const cache = join(cacheDir || ".cache/node-runtimes", "glibc-portable", arch);
	mkdirSync(cache, { recursive: true });
	const work = mkdtempSync(join(tmpdir(), "pi-glibc-portable-" + arch + "-"));
	try {
		const lib = join(runtimeDir, "lib");
		mkdirSync(lib, { recursive: true });
		const extracted = join(work, "extracted");
		mkdirSync(extracted, { recursive: true });

		for (const entry of spec.packages) {
			const file = join(cache, entry.url.split("/").pop());
			await downloadVerified(entry.url, entry.sha256, file);
			execFileSync("dpkg-deb", ["-x", file, extracted], { stdio: ["ignore", "inherit", "inherit"] });
		}

		const multiarchDir = join(extracted, "usr/lib", spec.multiarch);
		const loaderSrc = join(multiarchDir, spec.loader);
		if (!existsSync(loaderSrc)) throw new Error("Missing bundled glibc loader " + spec.loader + " in " + multiarchDir);
		copyFileSync(loaderSrc, join(lib, spec.loader));
		chmodSync(join(lib, spec.loader), 0o755);

		for (const name of GLIBC_BUNDLED_LIBRARIES) {
			const src = join(multiarchDir, name);
			if (!existsSync(src) || !lstatSync(src).isFile()) {
				throw new Error("Missing bundled glibc library " + name + " in " + multiarchDir);
			}
			const dst = join(lib, name);
			copyFileSync(src, dst);
			chmodSync(dst, 0o755);
			execFileSync(strip, ["--strip-unneeded", dst]);
		}

		for (const [link, target] of GLIBC_SONAME_SYMLINKS) {
			rmSync(join(lib, link), { force: true });
			symlinkSync(target, join(lib, link));
		}

		const node = join(runtimeDir, "bin/node");
		const patched = patchGlibcNodeBinary(node, { stripBin: strip, readelfBin: readelf });

		// Verify DT_NEEDED closure for node and every bundled library.
		const provided = new Set([spec.loader, ...GLIBC_BUNDLED_LIBRARIES, ...GLIBC_SONAME_SYMLINKS.map(([link]) => link)]);
		for (const dep of patched.needed) {
			if (!provided.has(dep)) throw new Error("Unbundled DT_NEEDED in bin/node: " + dep);
		}
		for (const name of GLIBC_BUNDLED_LIBRARIES) {
			const dyn = execFileSync(readelf, ["-d", join(lib, name)], { encoding: "utf8" });
			for (const dep of parseElfNeeded(dyn)) {
				if (!provided.has(dep)) throw new Error("Unbundled DT_NEEDED in " + name + ": " + dep);
			}
		}

		writePortableGlibcNotices(runtimeDir, arch, spec, extracted);
		return { loader: spec.loader, minKernel: spec.minKernel, needed: patched.needed, rpath: patched.rpath };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
