// Make Linux musl Node runtimes self-contained on glibc hosts.
// Official musl Node requests /lib/ld-musl-<arch>.so.1 and musl builds of libstdc++, libgcc_s and
// libatomic. Bundle the musl loader and those libraries from pinned Alpine packages, set
// RUNPATH $ORIGIN/../lib, and reserve PT_INTERP space so the launcher can point Node at the
// bundled loader by absolute path after extraction (keeping process.execPath equal to Node).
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

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LICENSES_DIR = join(REPO_ROOT, "scripts/vendor/licenses");

const ALPINE = "https://dl-cdn.alpinelinux.org/alpine/latest-stable";
export const INTERP_RESERVED_BYTES = 4096;

export const MUSL_PORTABLE_INPUTS = Object.freeze({
	x64: {
		loader: "ld-musl-x86_64.so.1",
		libcSoname: "libc.musl-x86_64.so.1",
		files: [
			["releases/x86_64/alpine-minirootfs-3.25.1-x86_64.tar.gz", "b1382140c8e6c1b83d2aa7a1e2f1ea96d049110e9e75f79ea64af63ec0fa5a53"],
			["main/x86_64/libstdc++-15.2.0-r9.apk", "f4929ec367086be137ccf13149faae1675e3a6d5affaa9ed3bb21d8202c3f37f"],
			["main/x86_64/libgcc-15.2.0-r9.apk", "fa47fc50c5b1e8d99a4419203b64042d8c022e2d51d53c3770e3931a0ee68c16"],
			["main/x86_64/libatomic-15.2.0-r9.apk", "c6fb201728605a2a3b3a336801d317b6d319bc1c7c322b2341fb25ed90423746"],
		],
	},
	arm64: {
		loader: "ld-musl-aarch64.so.1",
		libcSoname: "libc.musl-aarch64.so.1",
		files: [
			["releases/aarch64/alpine-minirootfs-3.25.1-aarch64.tar.gz", "ec3045bc27d4fdb0a6f4405f7f8a71058477832225c03f853f062e949d442964"],
			["main/aarch64/libstdc++-15.2.0-r9.apk", "c43039a3fcb19da9d81497b1a6143e77815ad84ec473ca3b63e11de5d8704775"],
			["main/aarch64/libgcc-15.2.0-r9.apk", "d6f0e4e381dc6b91d80d5d9b4754737d31b91397e708a02709eb4bec4fc0c30d"],
			["main/aarch64/libatomic-15.2.0-r9.apk", "c1374da787339d291206d5a02a68fa5145e672a34a569ffac42530b9cf28dbe6"],
		],
	},
});

async function download(url, sha256, dest) {
	if (existsSync(dest) && createHash("sha256").update(readFileSync(dest)).digest("hex") === sha256) return;
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== sha256) throw new Error(`SHA-256 mismatch for ${url}: expected ${sha256}, got ${actual}`);
	writeFileSync(dest, bytes);
}

function needed(path) {
	const out = execFileSync("llvm-readelf", ["-d", path], { encoding: "utf8" });
	return out
		.split("\n")
		.filter((l) => l.includes("(NEEDED)"))
		.map((l) => l.match(/\[(.*)\]/)[1]);
}

/** Reserve PT_INTERP space in an ELF64 little-endian file, NUL padded after the current path. */
export function reserveInterpreterSpace(path, size = INTERP_RESERVED_BYTES) {
	const buf = Buffer.from(readFileSync(path));
	if (buf.readUInt32LE(0) !== 0x464c457f || buf[4] !== 2 || buf[5] !== 1) throw new Error(`${path} is not ELF64 LE`);
	const phoff = Number(buf.readBigUInt64LE(32));
	const phentsize = buf.readUInt16LE(54);
	const phnum = buf.readUInt16LE(56);
	for (let i = 0; i < phnum; i++) {
		const ph = phoff + i * phentsize;
		if (buf.readUInt32LE(ph) !== 3) continue;
		const off = Number(buf.readBigUInt64LE(ph + 8));
		const filesz = Number(buf.readBigUInt64LE(ph + 32));
		if (filesz >= size) return;
		let end = off;
		while (end < off + filesz && buf[end] !== 0) end++;
		const interp = buf.subarray(off, end);
		const padded = Buffer.alloc(size);
		interp.copy(padded);
		const out = Buffer.concat([buf, padded]);
		const newOff = buf.length;
		out.writeBigUInt64LE(BigInt(newOff), ph + 8);
		out.writeBigUInt64LE(BigInt(newOff), ph + 16);
		out.writeBigUInt64LE(BigInt(size), ph + 32);
		out.writeBigUInt64LE(BigInt(size), ph + 40);
		writeFileSync(path, out);
		return;
	}
	throw new Error(`${path} has no PT_INTERP`);
}

export function writePortableMuslNotices(runtimeDir, arch, spec) {
	const noticeDir = join(runtimeDir, "THIRD_PARTY_NOTICES/portable-musl");
	mkdirSync(noticeDir, { recursive: true });
	for (const name of ["MIT.txt", "GPL-3.0.txt", "GCC-Runtime-Library-Exception-3.1.txt"]) {
		copyFileSync(join(LICENSES_DIR, name), join(noticeDir, name));
	}
	const fileLines = spec.files.map(([rel, sha]) => "- " + ALPINE + "/" + rel + " (SHA-256: " + sha + ")");
	writeFileSync(
		join(noticeDir, "NOTICE.md"),
		[
			"# Portable Linux musl Runtime Third-Party Notices (" + arch + ")",
			"",
			"This runtime bundles the Alpine Linux musl dynamic loader and GCC runtime libraries under lib/ so Linux musl Node.js builds run portably on glibc hosts.",
			"",
			"- musl (" + spec.loader + "): MIT (see MIT.txt; corresponding Alpine sources at https://git.musl-libc.org/cgit/musl/).",
			"- libstdc++.so.6, libgcc_s.so.1, and libatomic.so.1: GPL-3.0-or-later WITH GCC-exception-3.1 (see GPL-3.0.txt and GCC-Runtime-Library-Exception-3.1.txt; corresponding sources via https://pkgs.alpinelinux.org/package/edge/main/).",
			"",
			"## Pinned Packages",
			"",
			...fileLines,
			"",
		].join("\n"),
	);
}

export async function makeMuslRuntimePortable(arch, runtimeDir, cacheDir) {
	const spec = MUSL_PORTABLE_INPUTS[arch];
	if (!spec) throw new Error(`No musl portable inputs for ${arch}`);
	const cache = join(cacheDir || ".cache/node-runtimes", "musl-portable", arch);
	mkdirSync(cache, { recursive: true });
	const work = mkdtempSync(join(tmpdir(), `pi-musl-portable-${arch}-`));
	try {
		const lib = join(runtimeDir, "lib");
		mkdirSync(lib, { recursive: true });
		for (const [rel, sha] of spec.files) {
			const file = join(cache, rel.split("/").pop());
			await download(`${ALPINE}/${rel}`, sha, file);
			const ex = join(work, rel.split("/").pop());
			mkdirSync(ex, { recursive: true });
			execFileSync("tar", ["-xzf", file, "-C", ex], { stdio: ["ignore", "inherit", "ignore"] });
			if (rel.includes("minirootfs")) {
				copyFileSync(join(ex, "lib", spec.loader), join(lib, spec.loader));
				chmodSync(join(lib, spec.loader), 0o755);
			} else {
				for (const name of ["libstdc++.so.6.0.34", "libgcc_s.so.1", "libatomic.so.1.2.0"]) {
					const src = join(ex, "usr/lib", name);
					if (existsSync(src) && lstatSync(src).isFile()) copyFileSync(src, join(lib, name));
				}
			}
		}
		for (const [link, target] of [
			[spec.libcSoname, spec.loader],
			["libc.so", spec.loader],
			["libstdc++.so.6", "libstdc++.so.6.0.34"],
			["libatomic.so.1", "libatomic.so.1.2.0"],
		]) {
			rmSync(join(lib, link), { force: true });
			symlinkSync(target, join(lib, link));
		}
		const node = join(runtimeDir, "bin/node");
		chmodSync(node, 0o755);
		execFileSync("llvm-strip", ["--strip-all", node]);
		execFileSync("patchelf", ["--set-rpath", "$ORIGIN/../lib", node]);
		for (const name of ["libstdc++.so.6.0.34", "libgcc_s.so.1", "libatomic.so.1.2.0"]) {
			const p = join(lib, name);
			if (!existsSync(p)) throw new Error(`Missing bundled musl library ${name}`);
			chmodSync(p, 0o755);
			execFileSync("llvm-strip", ["--strip-all", p]);
		}
		reserveInterpreterSpace(node);
		writePortableMuslNotices(runtimeDir, arch, spec);
		return { needed: needed(node) };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
