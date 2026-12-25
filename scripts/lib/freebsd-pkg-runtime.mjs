// FreeBSD Node runtime assembled from official FreeBSD binary packages (pkg.freebsd.org),
// bundling the ports shared libraries and ICU data so users need no pkg install.
// FreeBSD base libraries (libc, libc++, libthr, base OpenSSL, ...) stay from the base system.
import { execFileSync } from "node:child_process";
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

// Runtime package names. Versions and repository paths are resolved at build time from
// https://pkg.freebsd.org/<abi>/latest/packagesite.pkg, because the "latest" repository
// replaces hashed package files whenever a package is rebuilt.
// The list is the runtime closure of node26, npm-node26 and corepack: their catalog deps
// also name build-only tools (python, gmake, googletest, ...), which are not bundled.
const FREEBSD_PKG_RUNTIME_PACKAGES = Object.freeze([
	"node26",
	"npm-node26",
	"corepack",
	"icu",
	"brotli",
	"c-ares",
	"hdr_histogram",
	"highway",
	"libada",
	"libffi",
	"libfmt",
	"libnghttp2",
	"libuv",
	"lief",
	"llhttp",
	"mbedtls3",
	"nbytes",
	"simdjson",
	"spdlog",
	"sqlite3",
	"uvwasi",
	"zstd",
]);

export const FREEBSD_PKG_RUNTIMES = Object.freeze({
	"freebsd-x64": { abi: "FreeBSD:15:amd64", packages: FREEBSD_PKG_RUNTIME_PACKAGES },
	"freebsd-arm64": { abi: "FreeBSD:15:aarch64", packages: FREEBSD_PKG_RUNTIME_PACKAGES },
});

// pkg.freebsd.org is occasionally unreachable from CI runners for a short time (connect ETIMEDOUT /
// EHOSTUNREACH surfaced as "TypeError: fetch failed"), so transient network failures are retried a
// bounded number of times with exponential backoff. HTTP error responses other than 408, 429 and 5xx
// (for example 404) are not retried.
const DOWNLOAD_ATTEMPTS = 5;
const DOWNLOAD_BACKOFF_MS = 2000;
const TRANSIENT_NETWORK_CODES = new Set([
	"ETIMEDOUT",
	"ESOCKETTIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EHOSTDOWN",
	"ENETDOWN",
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"EAI_AGAIN",
	"EPIPE",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_SOCKET",
]);
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

class HttpStatusError extends Error {
	constructor(message, status) {
		super(message);
		this.status = status;
	}
}

function errorChain(error, seen = new Set()) {
	if (!error || typeof error !== "object" || seen.has(error)) return [];
	seen.add(error);
	const nested = Array.isArray(error.errors) ? error.errors.flatMap((e) => errorChain(e, seen)) : [];
	return [error, ...errorChain(error.cause, seen), ...nested];
}

export function isTransientDownloadFailure(error) {
	if (error instanceof HttpStatusError) return TRANSIENT_HTTP_STATUSES.has(error.status);
	const chain = errorChain(error);
	if (chain.some((e) => typeof e.code === "string" && TRANSIENT_NETWORK_CODES.has(e.code))) return true;
	// undici reports every network-level fetch failure as "TypeError: fetch failed".
	return chain.some((e) => e instanceof TypeError && e.message === "fetch failed");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchBody(url) {
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) throw new HttpStatusError(`Failed to download ${url}: HTTP ${response.status}`, response.status);
	if (response.url && new URL(response.url).protocol !== "https:") {
		throw new Error(`Refusing non-HTTPS redirect for ${url}: ${response.url}`);
	}
	return Buffer.from(await response.arrayBuffer());
}

async function download(url, dest) {
	for (let attempt = 1; ; attempt++) {
		let body;
		try {
			body = await fetchBody(url);
		} catch (error) {
			if (attempt >= DOWNLOAD_ATTEMPTS || !isTransientDownloadFailure(error)) throw error;
			const delay = DOWNLOAD_BACKOFF_MS * 2 ** (attempt - 1);
			const reason = errorChain(error).find((e) => typeof e.code === "string")?.code ?? error.message;
			console.error(`Download of ${url} failed (${reason}); retry ${attempt}/${DOWNLOAD_ATTEMPTS - 1} in ${delay} ms`);
			await sleep(delay);
			continue;
		}
		writeFileSync(dest, body);
		return;
	}
}

/** Resolve package names to the versions and repository paths currently published for `abi`. */
export async function resolveFreebsdPackages(abi, names, workDir) {
	const url = `${PKG_BASE}/${abi}/latest/packagesite.pkg`;
	const archive = join(workDir, "packagesite.pkg");
	await download(url, archive);
	const extracted = join(workDir, "packagesite");
	mkdirSync(extracted, { recursive: true });
	execFileSync("tar", ["--zstd", "-xf", archive, "-C", extracted], { stdio: ["ignore", "inherit", "ignore"] });
	const byName = new Map();
	for (const line of readFileSync(join(extracted, "packagesite.yaml"), "utf8").split("\n")) {
		if (!line) continue;
		const pkg = JSON.parse(line);
		if (byName.has(pkg.name)) throw new Error(`Duplicate FreeBSD package ${pkg.name} in ${abi} packagesite`);
		byName.set(pkg.name, pkg);
	}
	return names.map((name) => {
		const pkg = byName.get(name);
		if (!pkg) throw new Error(`FreeBSD package ${name} is not in ${abi} packagesite`);
		const repopath = pkg.repopath ?? pkg.path;
		if (
			typeof repopath !== "string" ||
			!repopath.startsWith("All/") ||
			repopath.includes("..") ||
			typeof pkg.version !== "string"
		) {
			throw new Error(`Unexpected packagesite entry for ${name} in ${abi}`);
		}
		return { name, version: pkg.version, repopath };
	});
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
		const resolved = await resolveFreebsdPackages(spec.abi, spec.packages, work);
		for (const { name, repopath } of resolved) {
			// Cache by the published file name so a rebuilt package is never served from an older download.
			const file = join(cache, basename(repopath));
			if (!existsSync(file)) await download(`${PKG_BASE}/${spec.abi}/latest/${repopath}`, file);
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
		const nodeVersion = resolved.find((pkg) => pkg.name === "node26").version;
		return { nodeVersion, libraries: [...bundled.keys()].sort() };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
