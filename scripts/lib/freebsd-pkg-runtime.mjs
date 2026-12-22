// FreeBSD Node runtime assembled from official FreeBSD binary packages (pkg.freebsd.org),
// bundling the ports shared libraries and ICU data so users need no pkg install.
// FreeBSD base libraries (libc, libc++, libthr, base OpenSSL, ...) stay from the base system.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	readlinkSync,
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
import { basename, dirname, join, relative } from "node:path";

const PKG_BASE = "https://pkg.freebsd.org";

// Pinned 2026-12-22 from pkg.freebsd.org latest. User accepted FreeBSD's newest binary packages
// even though they trail the 26.15.1 pin used for other targets.
export const FREEBSD_PKG_RUNTIMES = Object.freeze({
	"freebsd-x64": {
		abi: "FreeBSD:15:amd64",
		nodeVersion: "26.15.0_1",
		packages: [["node26", "26.15.0_1", "All/Hashed/node26-26.15.0_1~2$g5yskf1g.pkg", "96d82828859f1cb839189d5258b6e0799eab28f2af6f58d82aacea41060a1859"], ["npm-node26", "12.2.3", "All/Hashed/npm-node26-12.2.3~2$gps4osu6.pkg", "c4d0e94a50b3cdb32bfb6869d727bf37dc23fef5b9736e640807f0e3347f3777"], ["corepack", "0.37.0", "All/Hashed/corepack-0.37.0~2$qax36o3s.pkg", "2c92b32e391bdcaa19a1c2131910b0c46e65a1c30436fe42220d94f332955c57"], ["icu", "76.1_1,1", "All/Hashed/icu-76.1_1,1~2$5wy4bwmq.pkg", "1c417b9ef1c4b35738864761e64fdc86f5828cf2e172eacf0b9bcc39a26784e9"], ["brotli", "1.2.1_2,1", "All/Hashed/brotli-1.2.1_2,1~2$a1einjri.pkg", "d9e00d3716f14f9fdc96b85ea09b286fdc0bc7c1e718160d06a1fa48c23d0bee"], ["c-ares", "1.34.9", "All/Hashed/c-ares-1.34.9~2$medgcoqu.pkg", "a4e19a6d1409cc6f817de2201c97b20e0ff884a5becf945ba947b60bd441aaa4"], ["hdr_histogram", "0.12.1", "All/Hashed/hdr_histogram-0.12.1~2$z6suw5io.pkg", "6db0e866d3c19213ccb06be9bb4b6191f4263fe92fb82a83d4b286c4bdeb7189"], ["highway", "1.4.0", "All/Hashed/highway-1.4.0~2$314kfyek.pkg", "2d3886a1aa3638508cbe4b493262963ebf8ac4c1b67aabbbbc27d2e6ff945c01"], ["libada", "3.4.4", "All/Hashed/libada-3.4.4~2$ysrqmc3o.pkg", "af67d674b1fb823966d8bc5762a5eabfd83c6221e7ecb4c84e6fe5ea91d7fcdf"], ["libffi", "3.8.3", "All/Hashed/libffi-3.8.3~2$a9gajqyq.pkg", "67a40be1d66c3ddf08170d16d621739d9d5a6f8b0c6b93f8c1f1e587637b7c79"], ["libfmt", "12.1.0_1", "All/Hashed/libfmt-12.1.0_1~2$igsm466d.pkg", "fb570e48496e8698ca7359554718a0432475aec82d5a5bffe7e3670796647502"], ["libnghttp2", "1.71.0_1", "All/Hashed/libnghttp2-1.71.0_1~2$io4mejj9.pkg", "872dd7abd9594d0ce4c82f8f4a9cfcc416de6e0affd9a27f035546ef5aa2075d"], ["libuv", "1.52.1_2", "All/Hashed/libuv-1.52.1_2~2$oeak55cm.pkg", "c8ace9e709a09ed8e5f41f1def3726256cf0daffae8569e63372cca11996bc7e"], ["lief", "0.17.6_1", "All/Hashed/lief-0.17.6_1~2$r11maikz.pkg", "5478052dd3ba449b9d6e4d08e1a9a98c2ba4eaa019a3de3a61b040089f1d3707"], ["llhttp", "9.5.0", "All/Hashed/llhttp-9.5.0~2$inghib5t.pkg", "9a4def87a76c51d22561974450cd7c02c51915922dc6a2b6e3dd85bb95139bc0"], ["mbedtls3", "3.6.7", "All/Hashed/mbedtls3-3.6.7~2$mwjch4xm.pkg", "27443e432962434dbb89d7c71ec7ec82f1c58f05f6f068484ebfce298d9458f0"], ["nbytes", "0.1.5", "All/Hashed/nbytes-0.1.5~2$az6d5a95.pkg", "fc6231d12b30aaccaafe23a37511b534ef71af72d1aad71cd08b63c2cdff12cd"], ["simdjson", "5.4.1", "All/Hashed/simdjson-5.4.1~2$9fxu1q1a.pkg", "7763b17474bad5bc4881488a4b31af6bfbc0ccb5829d3afdf00fb9fc811855d2"], ["spdlog", "1.17.0_1", "All/Hashed/spdlog-1.17.0_1~2$1xonisg7.pkg", "8eaa8014d3e6ddec45c045fb73214e885cd9c25cd4a710dd37a6036c02a2e343"], ["sqlite3", "3.55.0,1", "All/Hashed/sqlite3-3.55.0,1~2$pf8o1rzz.pkg", "bdedc3b8422a6c74ef9516cf67af65ad85df351cf08a2e9634f088de1d88aa3b"], ["uvwasi", "0.0.23", "All/Hashed/uvwasi-0.0.23~2$uguw3rwk.pkg", "928dd6766bc1d0954d37f59930f84e43f9a7314b99ba7f5a22b1d05436a29cf8"], ["zstd", "1.6.0_1", "All/Hashed/zstd-1.6.0_1~2$yrg3icz1.pkg", "48d215e432dc77abde2cc66533c5599313ce94b82b552977d41c68a01fe84383"]],
	},
	"freebsd-arm64": {
		abi: "FreeBSD:15:aarch64",
		nodeVersion: "26.15.0",
		packages: [["node26", "26.15.0", "All/Hashed/node26-26.15.0~2$u6kyghux.pkg", "64aa61c3595ae132f9d04e66db5fde0a4454088d9c13bdfb7e3cc11e2eb8a5a7"], ["npm-node26", "12.2.3", "All/Hashed/npm-node26-12.2.3~2$3atgwcgp.pkg", "56c04132f826978907e09faca9ba56d55e67ad2c2d1d680682effd6e36b4f162"], ["corepack", "0.37.0", "All/Hashed/corepack-0.37.0~2$1b1z95i6.pkg", "c34e118108e7dd42df788561c56fbd6c46ad1a6103f476ec75fba3fa9c08f0a5"], ["icu", "76.1_1,1", "All/Hashed/icu-76.1_1,1~2$xcxsm4fu.pkg", "eea15ee026b39d6792248b46139c2ef678d93886866b4a8a720ff1f975a52ba6"], ["brotli", "1.2.1_2,1", "All/Hashed/brotli-1.2.1_2,1~2$39rpxsh3.pkg", "6f8fddaca74685ab80a1dd48bcd7d90e958aa16fb375a7929f7c717614dc0bd4"], ["c-ares", "1.34.9", "All/Hashed/c-ares-1.34.9~2$woznxpp6.pkg", "cfaf7d67de747a8c81e6aca1cdf37b816ff4b403b1a4feef790a47acb8cd8ef8"], ["hdr_histogram", "0.12.1", "All/Hashed/hdr_histogram-0.12.1~2$n8tmewj7.pkg", "bdc673acc9bf1dd32e0309d17a60e583f0bc062f55fbf02950a14f71f3fcb22f"], ["highway", "1.4.0", "All/Hashed/highway-1.4.0~2$54nsxdqy.pkg", "8e27d0cee4af474c0e70af2a73bd2dd33e0bd353cae4ff5f5e5148a606463118"], ["libada", "3.4.4", "All/Hashed/libada-3.4.4~2$99ompbkq.pkg", "3dfa96d6794b214a02f81ea16fde245078ba08f57451e5af8dbe17f815027d66"], ["libffi", "3.8.2", "All/Hashed/libffi-3.8.2~2$agaayden.pkg", "4cae8e935a8c9fefd5d191584efe6210b75a237243ba755d0945d8e1eb9768a6"], ["libfmt", "12.1.0_1", "All/Hashed/libfmt-12.1.0_1~2$nto8rpy4.pkg", "ad13d71905e39ee3809087b50d8e4c7b0ee86bef36cfc55efbd49f67fb9d9d64"], ["libnghttp2", "1.71.0_1", "All/Hashed/libnghttp2-1.71.0_1~2$o7yzk6sj.pkg", "f3f271a08eff31305f7735ae2bce81df2cbf277809f7a2d6ef4ae383259f6358"], ["libuv", "1.52.1_2", "All/Hashed/libuv-1.52.1_2~2$c1sz8sj3.pkg", "1ffadfd976c27db606db7e83577fa7b93dbabfb505d9283fdf48dbfe689ac9d5"], ["lief", "0.17.6_1", "All/Hashed/lief-0.17.6_1~2$hz6dy5yb.pkg", "a1541728264004c25f26eaa38580e95806891073d9c5a4ee092c092dd02b52bd"], ["llhttp", "9.5.0", "All/Hashed/llhttp-9.5.0~2$pdhf53y9.pkg", "a69cdc0e338c4f57615e4483b16abd77cfbe3efdc74b099f389442662bc83b7c"], ["mbedtls3", "3.6.7", "All/Hashed/mbedtls3-3.6.7~2$f98cauq3.pkg", "0cdf951a7a6f3d5433444e7fa66cdb98460dd457332462173bc19b60b452d1dc"], ["nbytes", "0.1.5", "All/Hashed/nbytes-0.1.5~2$bqiw7jmm.pkg", "c2d7d7c00409d3ebeac5d53e036304cb5b5f6ee4309405952d6ddc08ce20385d"], ["simdjson", "5.4.1", "All/Hashed/simdjson-5.4.1~2$eipq6b1g.pkg", "2db4437026d0e3e5419b0665560d8b6a5d99c30653d972150abb47d49a309ae5"], ["spdlog", "1.17.0_1", "All/Hashed/spdlog-1.17.0_1~2$9q77nt31.pkg", "4bfa20b67e5ce793861d65c440ee2b2a40062297aaecc77c65ecd359c8ba8b6b"], ["sqlite3", "3.55.0,1", "All/Hashed/sqlite3-3.55.0,1~2$6hz6oeiz.pkg", "b594d9fbc5afc4b7ce9a373b61ffd43645b2b069f14a7ec699315ffa80b67814"], ["uvwasi", "0.0.23", "All/Hashed/uvwasi-0.0.23~2$bz1h9rut.pkg", "4a183f82e820e11ff8c4dd1cec30ef71fe073ef76318fcc8dc393c1f70de98dd"], ["zstd", "1.6.0_1", "All/Hashed/zstd-1.6.0_1~2$7ixxkd4o.pkg", "18d1c10d499d3333163ec3dd320e01caa09d0127b7351ab6611b59a702a151a1"]],
	},
});

async function download(url, sha256, dest) {
	if (existsSync(dest)) {
		const actual = createHash("sha256").update(readFileSync(dest)).digest("hex");
		if (actual === sha256) return;
	}
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== sha256) throw new Error(`SHA-256 mismatch for ${url}: expected ${sha256}, got ${actual}`);
	const { writeFileSync } = await import("node:fs");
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
		const st = lstatSync(p);
		if (st.isDirectory()) walk(p, visit);
		else visit(p);
	}
}

function stripAndRpath(path, rpath) {
	chmodSync(path, 0o755);
	execFileSync("llvm-strip", ["--strip-all", path]);
	execFileSync("patchelf", ["--set-rpath", rpath, path]);
}

/** FreeBSD npm packages can carry absolute symlinks into the extraction directory; make them relative. */
function relativizeSymlinks(root, mappings) {
	walk(root, (p) => {
		if (!lstatSync(p).isSymbolicLink()) return;
		const target = readlinkSync(p);
		if (!target.startsWith("/")) return;
		const mapping = mappings.find(([from]) => target.startsWith(`${from}/`));
		if (!mapping) throw new Error(`Unexpected absolute symlink ${p} -> ${target}`);
		const mapped = join(mapping[1], relative(mapping[0], target));
		rmSync(p);
		symlinkSync(relative(dirname(p), mapped), p);
	});
}

// npm, npx and corepack are `#!/usr/bin/env node` scripts. Run directly from the extracted
// runtime they would not get the launcher's NODE_ICU_DATA, and FreeBSD package builds fail with
// "Icu error" without the bundled icudt file. These wrappers live under lib/node_modules so the
// runtime entry keeps verifying that bin/npm, bin/npx and bin/corepack resolve inside it.
function writeIcuToolWrappers(runtimeDir) {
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
				"# Generated by scripts/lib/freebsd-pkg-runtime.mjs.",
				"# bin/npm is a symlink to this wrapper, so resolve symlinks before locating the runtime.",
				"self=$0",
				'while [ -L "$self" ]; do',
				'	link=$(/usr/bin/readlink "$self")',
				'	case $link in',
				'		/*) self=$link ;;',
				'		*) self=${self%/*}/$link ;;',
				'	esac',
				'done',
				"case $self in */*) ;; *) self=./$self ;; esac",
				'tools=$(CDPATH= cd -P "${self%/*}" && pwd)',
				'runtime=$(CDPATH= cd -P "$tools/../../.." && pwd)',
				'if [ -z "${NODE_ICU_DATA:-}" ]; then',
				'\tNODE_ICU_DATA="$runtime/lib"',
				"	export NODE_ICU_DATA",
				"fi",
				`exec "$runtime/bin/node" "$tools/${cli}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(script, 0o755);
		rmSync(join(runtimeDir, "bin", name), { force: true });
		symlinkSync(`../lib/node_modules/.pi-node-tools/${name}`, join(runtimeDir, "bin", name));
	}
}

/** Assemble the FreeBSD runtime tree for `targetId` into `runtimeDir`. */
export async function assembleFreebsdRuntime(targetId, runtimeDir, cacheDir) {
	const spec = FREEBSD_PKG_RUNTIMES[targetId];
	if (!spec) throw new Error(`No FreeBSD package runtime for ${targetId}`);
	const cache = join(cacheDir || ".cache/node-runtimes", "freebsd-pkg", targetId);
	mkdirSync(cache, { recursive: true });
	const work = mkdtempSync(join(tmpdir(), `pi-freebsd-pkg-${targetId}-`));
	try {
		const roots = {};
		for (const [name, , repopath, sha256] of spec.packages) {
			const file = join(cache, `${name}.pkg`);
			await download(`${PKG_BASE}/${spec.abi}/latest/${repopath}`, sha256, file);
			const ex = join(work, name);
			mkdirSync(ex, { recursive: true });
			execFileSync("tar", ["--zstd", "-xf", file, "-C", ex], { stdio: ["ignore", "inherit", "ignore"] });
			roots[name] = ex;
		}
		const bySoname = new Map();
		for (const root of Object.values(roots)) {
			walk(root, (p) => {
				if (!isElf(p)) return;
				const { soname } = dynamicInfo(p);
				const real = realpathSync(p);
				if (soname && !bySoname.has(soname)) bySoname.set(soname, real);
				if (!bySoname.has(basename(p))) bySoname.set(basename(p), real);
			});
		}
		const node = join(roots.node26, "usr/local/bin/node");
		const bundled = new Map();
		const stack = [node];
		while (stack.length) {
			for (const dep of dynamicInfo(stack.pop()).needed) {
				if (bundled.has(dep) || !bySoname.has(dep)) continue;
				bundled.set(dep, bySoname.get(dep));
				stack.push(bySoname.get(dep));
			}
		}
		mkdirSync(join(runtimeDir, "bin"), { recursive: true });
		mkdirSync(join(runtimeDir, "lib/node_modules"), { recursive: true });
		copyFileSync(node, join(runtimeDir, "bin/node"));
		stripAndRpath(join(runtimeDir, "bin/node"), "$ORIGIN/../lib");
		for (const [soname, src] of bundled) {
			const dest = join(runtimeDir, "lib", soname);
			copyFileSync(src, dest);
			stripAndRpath(dest, "$ORIGIN");
		}
		const icuData = join(roots.icu, "usr/local/share/icu");
		let copiedIcu = false;
		walk(icuData, (p) => {
			if (/^icudt\d+l\.dat$/.test(basename(p)) && lstatSync(p).isFile()) {
				copyFileSync(p, join(runtimeDir, "lib", basename(p)));
				chmodSync(join(runtimeDir, "lib", basename(p)), 0o644);
				copiedIcu = true;
			}
		});
		if (!copiedIcu) throw new Error("FreeBSD ICU package did not contain icudt*l.dat");
		cpSync(join(roots["npm-node26"], "usr/local/lib/node_modules/npm"), join(runtimeDir, "lib/node_modules/npm"), {
			recursive: true,
		});
		cpSync(join(roots.corepack, "usr/local/lib/node_modules/corepack"), join(runtimeDir, "lib/node_modules/corepack"), {
			recursive: true,
		});
		writeIcuToolWrappers(runtimeDir);
		relativizeSymlinks(runtimeDir, [
			[join(roots["npm-node26"], "usr/local/lib/node_modules/npm"), join(runtimeDir, "lib/node_modules/npm")],
			[join(roots.corepack, "usr/local/lib/node_modules/corepack"), join(runtimeDir, "lib/node_modules/corepack")],
		]);
		return { nodeVersion: spec.nodeVersion, libraries: [...bundled.keys()].sort() };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
