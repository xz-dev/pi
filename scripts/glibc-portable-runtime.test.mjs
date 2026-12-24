import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { portableLinuxRustTarget } from "./lib/bun-targets.mjs";
import {
	DEBIAN_SNAPSHOT_MAIN,
	DEBIAN_SNAPSHOT_SECURITY,
	GLIBC_BUNDLED_LIBRARIES,
	GLIBC_PORTABLE_INPUTS,
	parseElfNeeded,
	parseElfRpathState,
	patchGlibcNodeBinary,
	writePortableGlibcNotices,
} from "./lib/glibc-portable-runtime.mjs";
import { INTERP_RESERVED_BYTES, MUSL_PORTABLE_INPUTS, reserveInterpreterSpace, writePortableMuslNotices } from "./lib/musl-portable-runtime.mjs";

function makeMinimalElf64(interpBytes) {
	const image = Buffer.alloc(64 + 2 * 56 + 128);
	image.write("\x7fELF", 0, "latin1");
	image[4] = 2;
	image[5] = 1;
	image.writeBigUInt64LE(64n, 32);
	image.writeUInt16LE(56, 54);
	image.writeUInt16LE(2, 56);
	image.writeUInt32LE(1, 64);
	const ph = 64 + 56;
	image.writeUInt32LE(3, ph);
	image.writeBigUInt64LE(BigInt(64 + 2 * 56), ph + 8);
	image.writeBigUInt64LE(BigInt(interpBytes.length), ph + 32);
	interpBytes.copy(image, 64 + 2 * 56);
	return image;
}

test("glibc portable inputs pin immutable Debian 13 snapshots with SHA-256 for x64 and arm64", () => {
	assert.deepEqual(Object.keys(GLIBC_PORTABLE_INPUTS).sort(), ["arm64", "x64"]);
	for (const [arch, spec] of Object.entries(GLIBC_PORTABLE_INPUTS)) {
		assert.equal(spec.packages.length, 7, arch);
		assert.deepEqual(
			spec.packages.map((p) => p.pkg).sort(),
			["libatomic1", "libc6", "libgcc-s1", "libstdc++6", "libxau6", "libxcb1", "libxdmcp6"],
		);
		for (const pkg of spec.packages) {
			assert.ok(pkg.url.startsWith(DEBIAN_SNAPSHOT_MAIN) || pkg.url.startsWith(DEBIAN_SNAPSHOT_SECURITY), pkg.url);
			assert.match(pkg.sha256, /^[0-9a-f]{64}$/, pkg.pkg);
		}
		assert.equal(GLIBC_BUNDLED_LIBRARIES.includes("libnss_compat.so.2"), true);
		assert.equal(GLIBC_BUNDLED_LIBRARIES.includes("libxcb.so.1.1.0"), true);
	}
	assert.equal(GLIBC_PORTABLE_INPUTS.x64.loader, "ld-linux-x86-64.so.2");
	assert.equal(GLIBC_PORTABLE_INPUTS.arm64.loader, "ld-linux-aarch64.so.1");
	assert.equal(GLIBC_PORTABLE_INPUTS.x64.minKernel, "3.2.0");
	assert.equal(GLIBC_PORTABLE_INPUTS.arm64.minKernel, "3.7.0");
});

test("portableLinuxRustTarget returns static musl triples only for Linux without changing cargoTarget", () => {
	assert.equal(portableLinuxRustTarget("linux-x64-gnu-baseline"), "x86_64-unknown-linux-musl");
	assert.equal(portableLinuxRustTarget("linux-x64-gnu-modern"), "x86_64-unknown-linux-musl");
	assert.equal(portableLinuxRustTarget("linux-arm64-gnu"), "aarch64-unknown-linux-musl");
	assert.equal(portableLinuxRustTarget("linux-x64-musl-modern"), "x86_64-unknown-linux-musl");
	assert.equal(portableLinuxRustTarget("linux-arm64-musl"), "aarch64-unknown-linux-musl");
	assert.equal(portableLinuxRustTarget("darwin-arm64"), "aarch64-apple-darwin");
	assert.equal(portableLinuxRustTarget("windows-x64-modern"), "x86_64-pc-windows-msvc");
	assert.equal(portableLinuxRustTarget("freebsd-x64"), "x86_64-unknown-freebsd");
});

test("parseElfRpathState distinguishes DT_RPATH from DT_RUNPATH", () => {
	const rpathOut = " 0x0f (RPATH) Library rpath: [$ORIGIN/../lib]\n 0x01 (NEEDED) Shared library: [libc.so.6]";
	assert.deepEqual(parseElfRpathState(rpathOut), { hasRpath: true, hasRunpath: false, rpath: "$ORIGIN/../lib" });
	assert.deepEqual(parseElfNeeded(rpathOut), ["libc.so.6"]);
	const runpathOut = " 0x1d (RUNPATH) Library runpath: [$ORIGIN/../lib]";
	assert.deepEqual(parseElfRpathState(runpathOut), { hasRpath: false, hasRunpath: true, rpath: null });
});

test("patchGlibcNodeBinary runs strip -> patchelf --force-rpath -> reserveInterpreterSpace in exact order", { skip: process.platform === "win32" }, () => {
	const work = mkdtempSync(join(tmpdir(), "pi-glibc-patch-order-"));
	try {
		const logFile = join(work, "order.log");
		const binDir = join(work, "bin");
		mkdirSync(binDir);
		const nodePath = join(work, "node");
		writeFileSync(nodePath, makeMinimalElf64(Buffer.from("/lib64/ld-linux-x86-64.so.2\0")));
		const stripBin = join(binDir, "strip");
		writeFileSync(stripBin, "#!" + process.execPath + "\nrequire(\"node:fs\").appendFileSync(" + JSON.stringify(logFile) + ", \"strip \" + process.argv.slice(2).join(\" \") + \"\\n\");\n", { mode: 0o755 });
		const patchelfBin = join(binDir, "patchelf");
		writeFileSync(patchelfBin, "#!" + process.execPath + "\nconst fs=require(\"node:fs\");fs.appendFileSync(" + JSON.stringify(logFile) + ", \"patchelf \" + process.argv.slice(2).join(\" \") + \"\\n\");const t=process.argv.at(-1);const buf=Buffer.from(fs.readFileSync(t));buf.writeBigUInt64LE(28n,64+56+32);fs.writeFileSync(t,buf);\n", { mode: 0o755 });
		const readelfBin = join(binDir, "readelf");
		writeFileSync(readelfBin, "#!" + process.execPath + "\nconsole.log(\" 0x0f (RPATH) Library rpath: [$ORIGIN/../lib]\\n 0x01 (NEEDED) Shared library: [libc.so.6]\");\n", { mode: 0o755 });
		const result = patchGlibcNodeBinary(nodePath, { stripBin, patchelfBin, readelfBin });
		assert.equal(result.rpath, "$ORIGIN/../lib");
		assert.deepEqual(result.needed, ["libc.so.6"]);
		const steps = readFileSync(logFile, "utf8").trim().split("\n");
		assert.match(steps[0], /^strip --strip-all /);
		assert.match(steps[1], /^patchelf --force-rpath --set-rpath \$ORIGIN\/\.\.\/lib /);
		const patched = readFileSync(nodePath);
		assert.equal(Number(patched.readBigUInt64LE(64 + 56 + 32)), INTERP_RESERVED_BYTES);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});

test("writePortableGlibcNotices and writePortableMuslNotices bundle required license texts", () => {
	const work = mkdtempSync(join(tmpdir(), "pi-portable-notices-"));
	try {
		writePortableGlibcNotices(work, "x64", GLIBC_PORTABLE_INPUTS.x64, null);
		for (const file of ["LGPL-2.1.txt", "GPL-3.0.txt", "GCC-Runtime-Library-Exception-3.1.txt", "NOTICE.md"]) {
			assert.equal(existsSync(join(work, "THIRD_PARTY_NOTICES/portable-glibc", file)), true, file);
		}
		const glibcNotice = readFileSync(join(work, "THIRD_PARTY_NOTICES/portable-glibc/NOTICE.md"), "utf8");
		assert.match(glibcNotice, /LGPL-2\.1-or-later/);
		assert.match(glibcNotice, /GCC-exception-3\.1/);
		assert.match(glibcNotice, /replaceable/);
		assert.match(glibcNotice, /2\.41-12\+deb13u6/);
		writePortableMuslNotices(work, "x64", MUSL_PORTABLE_INPUTS.x64);
		for (const file of ["MIT.txt", "GPL-3.0.txt", "GCC-Runtime-Library-Exception-3.1.txt", "NOTICE.md"]) {
			assert.equal(existsSync(join(work, "THIRD_PARTY_NOTICES/portable-musl", file)), true, file);
		}
		const muslNotice = readFileSync(join(work, "THIRD_PARTY_NOTICES/portable-musl/NOTICE.md"), "utf8");
		assert.match(muslNotice, /GCC-exception-3\.1/);
		const outNotice = join(work, "THIRD_PARTY_NOTICES.md");
		execFileSync(process.execPath, [join(import.meta.dirname, "generate-third-party-notices.mjs"), outNotice]);
		const relNotice = readFileSync(outNotice, "utf8");
		assert.match(relNotice, /## portable-linux-glibc \(Debian 13 trixie\)/);
		assert.match(relNotice, /## portable-linux-musl \(Alpine 3\.25\.1\)/);
		assert.match(relNotice, /### GCC-Runtime-Library-Exception-3\.1\.txt/);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});

test("reserveInterpreterSpace expands PT_INTERP to 4096 bytes and preserves original path", () => {
	const work = mkdtempSync(join(tmpdir(), "pi-reserve-interp-"));
	try {
		const elfPath = join(work, "node");
		const orig = "/lib64/ld-linux-x86-64.so.2\0";
		writeFileSync(elfPath, makeMinimalElf64(Buffer.from(orig)));
		reserveInterpreterSpace(elfPath);
		const buf = readFileSync(elfPath);
		const pOffset = Number(buf.readBigUInt64LE(64 + 56 + 8));
		const pFilesz = Number(buf.readBigUInt64LE(64 + 56 + 32));
		assert.equal(pFilesz, INTERP_RESERVED_BYTES);
		assert.equal(buf.subarray(pOffset, pOffset + orig.length).toString("utf8"), orig);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});
