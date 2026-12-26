import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseMachO, verifyCodeSignature, verifySystemNodeZip } from "./verify-darwin-package.mjs";

test("Darwin checks the last addon even when the SDK ZIP listing exceeds 1 MiB", { skip: process.platform !== "linux" }, (t) => {
	const work = mkdtempSync(join(tmpdir(), "pi-darwin-zip-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const target = "darwin-arm64";
	const root = `pi-${target}-system-node`;
	const prefix = `${root}/app/node_modules/${("sdk".repeat(44) + "/").repeat(4)}`;
	const files = Array.from({ length: 2048 }, (_, i) => `${prefix}${i}.js`);
	const addon = `${root}/app/native/last.node`;
	const executables = [`${root}/pi`, `${root}/app/native/procward/host/procward`, addon];
	mkdirSync(join(work, prefix), { recursive: true });
	for (const name of files) writeFileSync(join(work, name), "");
	for (const name of executables) {
		mkdirSync(dirname(join(work, name)), { recursive: true });
		writeFileSync(join(work, name), "");
		chmodSync(join(work, name), 0o755);
	}
	const input = [...files, ...executables].join("\n") + "\n";
	assert.ok(input.length > 1024 * 1024);
	const pack = (name) => execFileSync("zip", ["-q", name, "-@"], { cwd: work, input });
	pack("valid.zip");
	assert.equal(verifySystemNodeZip(join(work, "valid.zip"), target, work), 3);
	chmodSync(join(work, addon), 0o644);
	pack("invalid.zip");
	assert.throws(() => verifySystemNodeZip(join(work, "invalid.zip"), target, work), /last\.node is not 0755/);
});

const CPU_ARM64 = 0x0100000c;

/** Minimal arm64 Mach-O with LC_BUILD_VERSION, LC_LOAD_DYLIB libSystem and an ad-hoc code signature. */
function fixture({ flags = 0x20002, tamper = false, trailing = 0 } = {}) {
	const code = Buffer.alloc(0x4000, 7);
	const header = Buffer.alloc(32);
	header.writeUInt32LE(0xfeedfacf, 0);
	header.writeUInt32LE(CPU_ARM64, 4);
	const build = Buffer.alloc(24);
	build.writeUInt32LE(0x32, 0); build.writeUInt32LE(24, 4); build.writeUInt32LE(1, 8);
	build.writeUInt32LE((13 << 16) | (5 << 8), 12);
	const name = Buffer.from("/usr/lib/libSystem.B.dylib\0");
	const dylib = Buffer.alloc(Math.ceil((24 + name.length) / 8) * 8);
	dylib.writeUInt32LE(0x0c, 0); dylib.writeUInt32LE(dylib.length, 4); dylib.writeUInt32LE(24, 8); name.copy(dylib, 24);
	const linkedit = Buffer.alloc(16);
	linkedit.writeUInt32LE(0x1d, 0); linkedit.writeUInt32LE(16, 4);
	const commands = Buffer.concat([build, dylib, linkedit]);
	header.writeUInt32LE(3, 16); header.writeUInt32LE(commands.length, 20);
	const image = Buffer.concat([header, commands, code.subarray(32 + commands.length)]);
	const sigOffset = image.length;
	const pageSize = 4096;
	const slots = Math.ceil(sigOffset / pageSize);
	const cdLength = 44 + slots * 32;
	const cd = Buffer.alloc(cdLength);
	cd.writeUInt32BE(0xfade0c02, 0); cd.writeUInt32BE(cdLength, 4); cd.writeUInt32BE(0x20400, 8); cd.writeUInt32BE(flags, 12);
	cd.writeUInt32BE(44, 16); cd.writeUInt32BE(slots, 28); cd.writeUInt32BE(sigOffset, 32);
	cd[36] = 32; cd[37] = 2; cd[39] = 12;
	for (let page = 0; page < slots; page++) {
		createHash("sha256").update(image.subarray(page * pageSize, Math.min((page + 1) * pageSize, sigOffset))).digest().copy(cd, 44 + page * 32);
	}
	const superBlob = Buffer.alloc(20);
	superBlob.writeUInt32BE(0xfade0cc0, 0); superBlob.writeUInt32BE(20 + cdLength, 4); superBlob.writeUInt32BE(1, 8);
	superBlob.writeUInt32BE(0, 12); superBlob.writeUInt32BE(20, 16);
	const signature = Buffer.concat([superBlob, cd, Buffer.alloc(trailing)]);
	linkedit.writeUInt32LE(sigOffset, 8); linkedit.writeUInt32LE(superBlob.readUInt32BE(4), 12);
	// Rewrite the load command inside the image (the hash covers the load commands, so recompute afterwards).
	linkedit.copy(image, 32 + build.length + dylib.length);
	for (let page = 0; page < slots; page++) {
		createHash("sha256").update(image.subarray(page * pageSize, Math.min((page + 1) * pageSize, sigOffset))).digest().copy(signature, 20 + 44 + page * 32);
	}
	if (tamper) image[0x3000] ^= 0xff;
	return Buffer.concat([image, signature]);
}

test("parses Mach-O architecture, deployment target and linked libraries", () => {
	const image = parseMachO(fixture(), "fixture");
	assert.equal(image.cpuType, CPU_ARM64);
	assert.equal(image.minos, "13.5.0");
	assert.deepEqual(image.dylibs, ["/usr/lib/libSystem.B.dylib"]);
	assert.ok(image.signature);
});

test("verifies an ad-hoc arm64 signature that ends at EOF", () => {
	const result = verifyCodeSignature(parseMachO(fixture(), "fixture"), "fixture");
	assert.equal(result.endsAtEof, true);
	assert.equal(result.codeDirectoryFlags, "0x20002");
	assert.equal(result.adhoc, true);
	assert.ok(result.pageHashesVerified > 0);
});

test("rejects tampered code, trailing bytes after the signature and missing signatures", () => {
	assert.throws(() => verifyCodeSignature(parseMachO(fixture({ tamper: true }), "fixture"), "fixture"), /page hash mismatch/);
	assert.throws(() => verifyCodeSignature(parseMachO(fixture({ trailing: 16 }), "fixture"), "fixture"), /does not end at end of file/);
	const unsigned = fixture();
	const stripped = unsigned.subarray(0, unsigned.length);
	stripped.writeUInt32LE(0x1b, 32 + 24 + (() => { const n = Buffer.from("/usr/lib/libSystem.B.dylib\0"); return Math.ceil((24 + n.length) / 8) * 8; })());
	assert.throws(() => verifyCodeSignature(parseMachO(stripped, "fixture"), "fixture"), /no LC_CODE_SIGNATURE/);
	assert.throws(() => parseMachO(Buffer.alloc(64), "fixture"), /not a thin 64-bit/);
});
