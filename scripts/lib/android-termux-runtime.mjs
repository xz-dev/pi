// Android Node runtime assembled from maintained Termux binary packages (packages.termux.dev),
// one runtime per Android architecture: arm64 (aarch64), 32-bit arm, x86_64 and 32-bit x86 (i686).
// Bionic system libraries (libc, libm, libdl) stay from Android. Everything else Termux nodejs links,
// including libsqlite3.so used by node:sqlite, is bundled. ICU data lives inside libicudata.so.79.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const TERMUX_BASE = "https://packages.termux.dev/apt/termux-main";
const TERMUX_PREFIX = "data/data/com.termux/files/usr";
const ANDROID_SYSTEM_LIBRARIES = new Set(["libc.so", "libm.so", "libdl.so"]);

export const ANDROID_TERMUX_RUNTIMES = Object.freeze({
	"android-arm64": {
		termuxArch: "aarch64",
		nodeVersion: "26.15.1",
		packages: [
			["c-ares", "c-ares_1.34.9_aarch64.deb", "pool/main/c/c-ares/c-ares_1.34.9_aarch64.deb", "623d84855e176f3f2a415d24c0e1d2f529356f4b5439bb3313e6d7ff0da4585c"],
			["ca-certificates", "ca-certificates_1:2026.12.03_all.deb", "pool/main/c/ca-certificates/ca-certificates_1:2026.12.03_all.deb", "88f0589eed0543064cf74b3c327e5dfe17a83dd00081e285c778872fddce7540"],
			["libc++", "libc++_30_aarch64.deb", "pool/main/libc/libc++/libc++_30_aarch64.deb", "53d0b84a7ba7459024257cb94d5b136fe13ef858567f65a8064b35950799f2ca"],
			["libffi", "libffi_3.8.3_aarch64.deb", "pool/main/libf/libffi/libffi_3.8.3_aarch64.deb", "b02d4d1ce52c70c621f2c550d4b79b465b5ab4b89a0f29719657ccef946de73b"],
			["libicu", "libicu_79.1_aarch64.deb", "pool/main/libi/libicu/libicu_79.1_aarch64.deb", "83c980a010e957738e3567127801d66a1b9bd7e404a4fda98788048ee57d606c"],
			["libsqlite", "libsqlite_3.55.0_aarch64.deb", "pool/main/libs/libsqlite/libsqlite_3.55.0_aarch64.deb", "0c8374c392f60b43eb61437dae1b30d1a45807960a6b80f356a398b6b722ea3a"],
			["nodejs", "nodejs_26.15.1_aarch64.deb", "pool/main/n/nodejs/nodejs_26.15.1_aarch64.deb", "bd130fc00e08c570b8e4f0041b884fc949e359ce259981417a954588e27f94c5"],
			["npm", "npm_12.2.3_all.deb", "pool/main/n/npm/npm_12.2.3_all.deb", "b867b6d931c1e6e44e3d038332dd85a0cb7b181690bc82b7f63b5f91e2b95e17"],
			["openssl", "openssl_1:4.1.1_aarch64.deb", "pool/main/o/openssl/openssl_1:4.1.1_aarch64.deb", "7fc9cc8ce4e8212cabb70d782dbfdebffab1a42a5f9aee15b706be19e51a5368"],
			["zlib", "zlib_1.4_aarch64.deb", "pool/main/z/zlib/zlib_1.4_aarch64.deb", "e3027565ae50bcd8ba5113c988b589754ae192c9cc3e6afbe3e4ed7c06b2598e"],
		],
	},
	"android-arm": {
		termuxArch: "arm",
		nodeVersion: "26.15.1",
		packages: [
			["c-ares", "c-ares_1.34.9_arm.deb", "pool/main/c/c-ares/c-ares_1.34.9_arm.deb", "6c9b77ed08a606c854ea73875f7fb8ae389f7752b49e2b473d589a418ce222d1"],
			["ca-certificates", "ca-certificates_1:2026.12.03_all.deb", "pool/main/c/ca-certificates/ca-certificates_1:2026.12.03_all.deb", "88f0589eed0543064cf74b3c327e5dfe17a83dd00081e285c778872fddce7540"],
			["libc++", "libc++_30_arm.deb", "pool/main/libc/libc++/libc++_30_arm.deb", "5d4e4dfea77402c0b3ee05b6cb4c73108bb69cc149e2d3a73d4ec6ee6919fd16"],
			["libffi", "libffi_3.8.3_arm.deb", "pool/main/libf/libffi/libffi_3.8.3_arm.deb", "c1a1bf4fc6e4bc1423f04cccc0d88d2b21d8f96b8b2669288caa3ac0a9a0e2db"],
			["libicu", "libicu_79.1_arm.deb", "pool/main/libi/libicu/libicu_79.1_arm.deb", "0cd8ea9a4719da20e8ddeb05a3901c510880c56536ce7ea80b10609fb2933c7b"],
			["libsqlite", "libsqlite_3.55.0_arm.deb", "pool/main/libs/libsqlite/libsqlite_3.55.0_arm.deb", "0c4eb6a1530ecc1b6d7db602dd2b8ce09e1460487add26d035b53dcd961a0c5b"],
			["nodejs", "nodejs_26.15.1_arm.deb", "pool/main/n/nodejs/nodejs_26.15.1_arm.deb", "73cc8d4cc07403eb8d7d64446648d1c3449d35543e82aa172a7a5108589b41de"],
			["npm", "npm_12.2.3_all.deb", "pool/main/n/npm/npm_12.2.3_all.deb", "b867b6d931c1e6e44e3d038332dd85a0cb7b181690bc82b7f63b5f91e2b95e17"],
			["openssl", "openssl_1:4.1.1_arm.deb", "pool/main/o/openssl/openssl_1:4.1.1_arm.deb", "9ef587aa03aa07441a3508759cae89b0fe3aeb5f8c609c8d655b8c87a075eb10"],
			["zlib", "zlib_1.4_arm.deb", "pool/main/z/zlib/zlib_1.4_arm.deb", "a04f6ce4f36749b49a7ee0432e6fe3f235bdde95ed53f6b9f86138d58fbdc816"],
		],
	},
	"android-x86": {
		termuxArch: "i686",
		nodeVersion: "26.15.1",
		packages: [
			["c-ares", "c-ares_1.34.9_i686.deb", "pool/main/c/c-ares/c-ares_1.34.9_i686.deb", "0ca34a88816a560da0deb76f14f1167c3f6fbb597d0316f9241f24ec0ac1b177"],
			["ca-certificates", "ca-certificates_1:2026.12.03_all.deb", "pool/main/c/ca-certificates/ca-certificates_1:2026.12.03_all.deb", "88f0589eed0543064cf74b3c327e5dfe17a83dd00081e285c778872fddce7540"],
			["libc++", "libc++_30_i686.deb", "pool/main/libc/libc++/libc++_30_i686.deb", "99eaa2dc9b0c106c7626775905922d76102e07a1a537df04c2ac790557fe31c8"],
			["libffi", "libffi_3.8.3_i686.deb", "pool/main/libf/libffi/libffi_3.8.3_i686.deb", "e61eb4605c6030651ab7da49e7af3bcc0e48fdbf856c21940b2cc94878f051c8"],
			["libicu", "libicu_79.1_i686.deb", "pool/main/libi/libicu/libicu_79.1_i686.deb", "ffa82b2ce61770da1ba73774f0c13940100c5cf84da7bad37b69a5c61a695890"],
			["libsqlite", "libsqlite_3.55.0_i686.deb", "pool/main/libs/libsqlite/libsqlite_3.55.0_i686.deb", "9d292523d3fe803075a9302f76cbbaa98ddd21359fb4b034f3a111e23ab68b70"],
			["nodejs", "nodejs_26.15.1_i686.deb", "pool/main/n/nodejs/nodejs_26.15.1_i686.deb", "2b9e504dc7093ef60f0b5555441b413f2a8f7714f4ba024f153c9c16c0ba8458"],
			["npm", "npm_12.2.3_all.deb", "pool/main/n/npm/npm_12.2.3_all.deb", "b867b6d931c1e6e44e3d038332dd85a0cb7b181690bc82b7f63b5f91e2b95e17"],
			["openssl", "openssl_1:4.1.1_i686.deb", "pool/main/o/openssl/openssl_1:4.1.1_i686.deb", "e95ee8c5adaf33bb07762d95ecab48ddd047418e49cffc2bbc002ee754bbae69"],
			["zlib", "zlib_1.4_i686.deb", "pool/main/z/zlib/zlib_1.4_i686.deb", "97988d73f615e27db5ec1432125fc01b7c73bcb5863858888c5f394a021f3fb8"],
		],
	},
	"android-x64": {
		termuxArch: "x86_64",
		nodeVersion: "26.15.1",
		packages: [
			["c-ares", "c-ares_1.34.9_x86_64.deb", "pool/main/c/c-ares/c-ares_1.34.9_x86_64.deb", "ac96c37fcc9181d1a7095f60485457fe6c3d784a83b0e8e6e7af9b3bfceda237"],
			["ca-certificates", "ca-certificates_1:2026.12.03_all.deb", "pool/main/c/ca-certificates/ca-certificates_1:2026.12.03_all.deb", "88f0589eed0543064cf74b3c327e5dfe17a83dd00081e285c778872fddce7540"],
			["libc++", "libc++_30_x86_64.deb", "pool/main/libc/libc++/libc++_30_x86_64.deb", "c9bcd9a8067a19c9c0e4893a72d314a2e37d6b67ce8dd05c67b9bbacad044b4f"],
			["libffi", "libffi_3.8.3_x86_64.deb", "pool/main/libf/libffi/libffi_3.8.3_x86_64.deb", "b75e943f172715eaea431536a82993fcb5faecbcd35594155191ba99f371e473"],
			["libicu", "libicu_79.1_x86_64.deb", "pool/main/libi/libicu/libicu_79.1_x86_64.deb", "541410d7b425ebde5d4027c86218081925b15dc1e5cffaa45449bdc4b2256251"],
			["libsqlite", "libsqlite_3.55.0_x86_64.deb", "pool/main/libs/libsqlite/libsqlite_3.55.0_x86_64.deb", "442ae4df82e7777b04f04678de190a63dad8bed5ba8fde07bfa1cfdd55c419a9"],
			["nodejs", "nodejs_26.15.1_x86_64.deb", "pool/main/n/nodejs/nodejs_26.15.1_x86_64.deb", "9112a0943025d152dccc172dc28333a04e2a59679143c1aa96e411f4cf9b4437"],
			["npm", "npm_12.2.3_all.deb", "pool/main/n/npm/npm_12.2.3_all.deb", "b867b6d931c1e6e44e3d038332dd85a0cb7b181690bc82b7f63b5f91e2b95e17"],
			["openssl", "openssl_1:4.1.1_x86_64.deb", "pool/main/o/openssl/openssl_1:4.1.1_x86_64.deb", "df37942cf8c626a925392607e920c1ba4e2afd6ff7a38c9b601bbce30c4e240c"],
			["zlib", "zlib_1.4_x86_64.deb", "pool/main/z/zlib/zlib_1.4_x86_64.deb", "55ab8f16e492d6ed03c2e2bf701af52cf54a313442dd7adedd3d6f3e3eba2e4f"],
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

function isElf(path) {
	try {
		if (!lstatSync(path).isFile()) return false;
		return readFileSync(path).subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
	} catch {
		return false;
	}
}

function dynamicInfo(path) {
	const out = execFileSync("llvm-readelf", ["-d", path], { encoding: "utf8" });
	const needed = [];
	let soname;
	for (const line of out.split("\n")) {
		const m = line.match(/\[(.*)\]/);
		if (!m) continue;
		if (line.includes("(NEEDED)")) needed.push(m[1]);
		if (line.includes("(SONAME)")) soname = m[1];
	}
	return { needed, soname };
}

function walk(dir, visit) {
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (lstatSync(p).isDirectory()) walk(p, visit);
		else visit(p);
	}
}

function stripAndRpath(path, rpath) {
	chmodSync(path, 0o755);
	execFileSync("llvm-strip", ["--strip-all", path]);
	execFileSync("patchelf", ["--set-rpath", rpath, path]);
}

function writeAndroidToolWrappers(runtimeDir) {
	const dir = join(runtimeDir, "lib/node_modules/.pi-node-tools");
	mkdirSync(dir, { recursive: true });
	const tools = [
		["npm", "../npm/bin/npm-cli.js"],
		["npx", "../npm/bin/npx-cli.js"],
		["corepack", "../corepack/dist/corepack.js"],
	];
	for (const [name, cli] of tools) {
		const script = join(dir, name);
		writeFileSync(
			script,
			[
				"#!/bin/sh",
				"# Generated by scripts/lib/android-termux-runtime.mjs.",
				"# bin/npm is a symlink to this wrapper, so resolve symlinks before locating the runtime.",
				"self=$0",
				'while [ -L "$self" ]; do',
				'	link=$(readlink "$self")',
				'	case $link in',
				'		/*) self=$link ;;',
				'		*) self=${self%/*}/$link ;;',
				'	esac',
				'done',
				"case $self in */*) ;; *) self=./$self ;; esac",
				'tools=$(CDPATH= cd -P "${self%/*}" && pwd)',
				'runtime=$(CDPATH= cd -P "$tools/../../.." && pwd)',
				'if [ -z "${OPENSSL_CONF:-}" ] && [ -f "$runtime/etc/tls/openssl.cnf" ]; then export OPENSSL_CONF="$runtime/etc/tls/openssl.cnf"; fi',
				'if [ -z "${SSL_CERT_FILE:-}" ] && [ -f "$runtime/etc/tls/cert.pem" ]; then export SSL_CERT_FILE="$runtime/etc/tls/cert.pem"; fi',
				`exec "$runtime/bin/node" "$tools/${cli}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(script, 0o755);
		rmSync(join(runtimeDir, "bin", name), { force: true });
		symlinkSync(`../lib/node_modules/.pi-node-tools/${name}`, join(runtimeDir, "bin", name));
	}
}

/** Assemble the Android runtime tree for `targetId` into `runtimeDir`. */
export async function assembleAndroidRuntime(targetId, runtimeDir, cacheDir, corepackDir) {
	const spec = ANDROID_TERMUX_RUNTIMES[targetId];
	if (!spec) throw new Error(`No Android Termux runtime for ${targetId}`);
	const cache = join(cacheDir || ".cache/node-runtimes", "termux", targetId);
	mkdirSync(cache, { recursive: true });
	const work = mkdtempSync(join(tmpdir(), `pi-termux-${targetId}-`));
	try {
		const roots = {};
		for (const [name, file, path, sha256] of spec.packages) {
			const deb = join(cache, file);
			await download(`${TERMUX_BASE}/${path}`, sha256, deb);
			const ex = join(work, name);
			mkdirSync(ex, { recursive: true });
			execFileSync("dpkg-deb", ["-x", deb, ex]);
			roots[name] = join(ex, TERMUX_PREFIX);
		}
		// Index by SONAME and by file name, following symlinks: libsqlite3.so is a symlink to libsqlite3.so.3.55.0.
		const byName = new Map();
		for (const root of Object.values(roots)) {
			walk(root, (p) => {
				let real;
				try {
					real = realpathSync(p);
				} catch {
					return; // dangling relative symlink inside a package
				}
				if (!isElf(real)) return;
				const { soname } = dynamicInfo(real);
				if (soname && !byName.has(soname)) byName.set(soname, real);
				if (!byName.has(basename(p))) byName.set(basename(p), real);
			});
		}
		const node = join(roots.nodejs, "bin/node");
		const bundled = new Map();
		const system = new Set();
		const stack = [node];
		while (stack.length) {
			for (const dep of dynamicInfo(stack.pop()).needed) {
				if (bundled.has(dep) || system.has(dep)) continue;
				if (byName.has(dep) && !ANDROID_SYSTEM_LIBRARIES.has(dep)) {
					bundled.set(dep, byName.get(dep));
					stack.push(byName.get(dep));
				} else if (ANDROID_SYSTEM_LIBRARIES.has(dep)) system.add(dep);
				else throw new Error(`Android ${targetId}: unresolved shared library ${dep}`);
			}
		}
		if (!bundled.has("libsqlite3.so")) throw new Error(`Android ${targetId}: libsqlite3.so for node:sqlite was not bundled`);
		mkdirSync(join(runtimeDir, "bin"), { recursive: true });
		mkdirSync(join(runtimeDir, "lib/node_modules"), { recursive: true });
		copyFileSync(node, join(runtimeDir, "bin/node"));
		stripAndRpath(join(runtimeDir, "bin/node"), "$ORIGIN/../lib");
		for (const [name, src] of bundled) {
			const dest = join(runtimeDir, "lib", name);
			copyFileSync(src, dest);
			stripAndRpath(dest, "$ORIGIN");
		}
		// Termux OpenSSL looks for certificates under the Termux prefix, which a native app does not have.
		mkdirSync(join(runtimeDir, "etc/tls"), { recursive: true });
		copyFileSync(join(roots["ca-certificates"], "etc/tls/cert.pem"), join(runtimeDir, "etc/tls/cert.pem"));
		// Minimal OpenSSL config; the launcher and tool wrappers select it via OPENSSL_CONF so the
		// Termux prefix default (/data/data/com.termux/...) is never read.
		writeFileSync(join(runtimeDir, "etc/tls/openssl.cnf"), "# Generated by pi packaging for the bundled Android Node runtime.\nopenssl_conf = default_conf\n\n[default_conf]\n");
		cpSync(join(roots.npm, "lib/node_modules/npm"), join(runtimeDir, "lib/node_modules/npm"), { recursive: true });
		if (corepackDir) {
			cpSync(corepackDir, join(runtimeDir, "lib/node_modules/corepack"), { recursive: true });
		}
		writeAndroidToolWrappers(runtimeDir);
		return { nodeVersion: spec.nodeVersion, libraries: [...bundled.keys()].sort(), system: [...system].sort() };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
