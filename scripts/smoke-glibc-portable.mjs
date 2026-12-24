#!/usr/bin/env node
// Verify a portable linux-*-gnu single-file pi executable inside an isolated userspace
// (Alpine 3.25.1 with/without gcompat, or Debian/Ubuntu glibc host with compat/systemd nsswitch).
// Invoked as:
//   node scripts/smoke-glibc-portable.mjs <pi-binary> <expected-version> <arch:x64|arm64> [--mode alpine-bare|alpine-gcompat|debian] [--expect-host host=ip] [--check-https]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const positional = [];
const opts = { mode: "alpine-bare", expectHost: null, checkHttps: false, dataDir: null };
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === "--mode") opts.mode = args[++i];
	else if (a === "--expect-host") opts.expectHost = args[++i];
	else if (a === "--check-https") opts.checkHttps = true;
	else if (a === "--data-dir") opts.dataDir = args[++i];
	else positional.push(a);
}
const [piArg, expectedVersion, arch] = positional;
if (!piArg || !expectedVersion || !["x64", "arm64"].includes(arch)) {
	throw new Error("Usage: smoke-glibc-portable.mjs <pi-binary> <expected-version> <x64|arm64> [--mode alpine-bare|alpine-gcompat|debian] [--expect-host host=ip] [--check-https]");
}
const piBin = resolve(piArg);
const expectedLoader = arch === "x64" ? "ld-linux-x86-64.so.2" : "ld-linux-aarch64.so.1";
const hostLoader = arch === "x64" ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";

if (opts.mode === "alpine-bare" && existsSync(hostLoader)) {
	throw new Error("alpine-bare mode requires no host glibc loader, found " + hostLoader);
}
if (opts.mode === "alpine-gcompat" && !existsSync(hostLoader)) {
	throw new Error("alpine-gcompat mode expects gcompat host loader shim at " + hostLoader);
}

const work = mkdtempSync(join(tmpdir(), "pi-glibc-smoke-"));
const dataDir = opts.dataDir ? resolve(opts.dataDir) : join(work, "data");
const agentDir = join(work, "agent");
mkdirSync(dataDir, { recursive: true });
mkdirSync(agentDir, { recursive: true });

const cleanEnv = {
	PATH: "/usr/bin:/bin",
	HOME: work,
	XDG_DATA_HOME: dataDir,
	PI_CODING_AGENT_DIR: agentDir,
	PI_SKIP_VERSION_CHECK: "1",
	PI_OFFLINE: "1",
};
// Explicitly never set PI_NO_PROCESS_OWNERSHIP or PROCWARD=0 or LD_LIBRARY_PATH.
delete cleanEnv.PI_NO_PROCESS_OWNERSHIP;
delete cleanEnv.PROCWARD;
delete cleanEnv.LD_LIBRARY_PATH;

try {
	const ver = execFileSync(piBin, ["--version"], { env: cleanEnv, encoding: "utf8" }).trim();
	if (ver !== expectedVersion) throw new Error("pi --version mismatch: expected " + expectedVersion + ", got " + ver);
	const help = execFileSync(piBin, ["--help"], { env: cleanEnv, encoding: "utf8" });
	if (!help.toLowerCase().includes("usage") && !help.includes("--version")) throw new Error("pi --help output unexpected");

	// Locate extracted runtime/<sha> and app/<sha>.
	const piData = join(dataDir, "pi", "node-distribution");
	const runtimeRoot = join(piData, "runtime");
	const appRoot = join(piData, "app");
	const runtimeEntries = readdirSync(runtimeRoot).filter((n) => !n.startsWith("."));
	const appEntries = readdirSync(appRoot).filter((n) => !n.startsWith("."));
	if (runtimeEntries.length !== 1 || appEntries.length !== 1) {
		throw new Error("Expected single extracted runtime & app dir, got runtime=" + runtimeEntries + " app=" + appEntries);
	}
	const runtimeDir = join(runtimeRoot, runtimeEntries[0]);
	const appDir = join(appRoot, appEntries[0]);
	const nodeBin = join(runtimeDir, "bin/node");
	const procwardBin = join(appDir, "native/procward/host/procward");

	// Check THIRD_PARTY_NOTICES/portable-glibc.
	for (const f of ["LGPL-2.1.txt", "GPL-3.0.txt", "GCC-Runtime-Library-Exception-3.1.txt", "NOTICE.md"]) {
		if (!existsSync(join(runtimeDir, "THIRD_PARTY_NOTICES/portable-glibc", f))) {
			throw new Error("Missing bundled notice file: " + f);
		}
	}

	// Check ELF PT_INTERP and DT_RPATH (if readelf is present).
	const hasReadelf = spawnSync("readelf", ["--version"], { stdio: "ignore" }).status === 0;
	if (hasReadelf) {
		const dyn = execFileSync("readelf", ["-d", nodeBin], { encoding: "utf8" });
		if (!/\(RPATH\)/.test(dyn) || /\(RUNPATH\)/.test(dyn) || !dyn.includes("[$ORIGIN/../lib]")) {
			throw new Error("node must use DT_RPATH [$ORIGIN/../lib] without DT_RUNPATH");
		}
		const ph = execFileSync("readelf", ["-l", nodeBin], { encoding: "utf8" });
		const expectedInterp = join(runtimeDir, "lib", expectedLoader);
		if (!ph.includes(expectedInterp)) throw new Error("node PT_INTERP not relocated to " + expectedInterp);
		if (existsSync(procwardBin)) {
			const pwPh = execFileSync("readelf", ["-l", procwardBin], { encoding: "utf8" });
			if (/^\s*INTERP\b/m.test(pwPh)) throw new Error("procward must be statically linked (no PT_INTERP)");
		}
	}

	if (existsSync(procwardBin)) {
		const pwVer = execFileSync(procwardBin, ["--version"], { env: cleanEnv, encoding: "utf8" }).trim();
		if (!pwVer.startsWith("procward ")) throw new Error("Unexpected procward --version: " + pwVer);
	}

	// Probe bundled Node runtime: execPath, no LD_* leak, userInfo, TLS roots, Intl, TextDecoder, native addons, DNS.
	const probeScript = join(work, "probe.cjs");
	const probeCode = [
		'const assert = require("node:assert/strict");',
		'const cp = require("node:child_process");',
		'const dns = require("node:dns").promises;',
		'const os = require("node:os");',
		'const tls = require("node:tls");',
		'const path = require("node:path");',
		'(async () => {',
		'  assert.equal(process.execPath, process.argv[2]);',
		'  const shEnv = cp.execFileSync("/bin/sh", ["-c", "env"], { encoding: "utf8" });',
		'  const ldLines = shEnv.split("\\n").filter((l) => /^LD_/.test(l));',
		'  assert.deepEqual(ldLines, [], "child /bin/sh inherited LD_* vars: " + ldLines.join(","));',
		'  const ui = os.userInfo();',
		'  assert.equal(typeof ui.username, "string");',
		'  assert.ok(tls.rootCertificates.length > 0, "TLS root certificates empty");',
		'  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric" }).format(new Date("2026-01-01T00:00:00Z"));',
		'  assert.equal(fmt, "2026");',
		'  assert.equal(new TextDecoder("utf-8").decode(new Uint8Array([0x6f, 0x6b])), "ok");',
		'  const appDir = process.argv[3];',
		'  const arch = process.argv[4];',
		'  const lockPath = path.join(appDir, "native/session-lock/prebuilds/linux-" + arch + "/session-lock.node");',
		'  require(lockPath);',
		'  const x11Path = path.join(appDir, "native/linux/prebuilds/linux-" + arch + "/linux-platform-x11.node");',
		'  if (require("node:fs").existsSync(x11Path)) require(x11Path);',
		'  if (process.argv[5]) {',
		'    const [host, ip] = process.argv[5].split("=");',
		'    const res = await dns.lookup(host);',
		'    assert.equal(res.address, ip, "custom /etc/hosts lookup failed");',
		'  }',
		'  if (process.argv[6] === "1") {',
		'    const r = await fetch("https://nodejs.org/dist/index.json", { signal: AbortSignal.timeout(15000) });',
		'    assert.equal(r.ok, true, "HTTPS fetch failed: " + r.status);',
		'  }',
		'  console.log(JSON.stringify({ ok: true, execPath: process.execPath, roots: tls.rootCertificates.length, user: ui.username }));',
		'})().catch((e) => { console.error(e); process.exit(1); });',
	].join("\n");
	writeFileSync(probeScript, probeCode);
	const probeOut = execFileSync(
		nodeBin,
		[probeScript, nodeBin, appDir, arch, opts.expectHost || "", opts.checkHttps ? "1" : "0"],
		{ env: cleanEnv, encoding: "utf8" },
	).trim();

	// Check npm/npx/corepack lazy wrappers & npm run execPath.
	const npmVer = execFileSync(join(runtimeDir, "bin/npm"), ["--version"], { env: cleanEnv, encoding: "utf8" }).trim();
	const npxVer = execFileSync(join(runtimeDir, "bin/npx"), ["--version"], { env: cleanEnv, encoding: "utf8" }).trim();
	const cpVer = execFileSync(join(runtimeDir, "bin/corepack"), ["--version"], { env: cleanEnv, encoding: "utf8" }).trim();
	const npmPkgDir = join(work, "npm-test");
	mkdirSync(npmPkgDir, { recursive: true });
	writeFileSync(join(npmPkgDir, "package.json"), JSON.stringify({ name: "t", scripts: { who: "node -e \"console.log(process.execPath)\"" } }));
	const npmExecPath = execFileSync(join(runtimeDir, "bin/npm"), ["run", "--silent", "who"], { cwd: npmPkgDir, env: { ...cleanEnv, PATH: join(runtimeDir, "bin") + ":" + cleanEnv.PATH }, encoding: "utf8" }).trim();
	if (npmExecPath !== nodeBin) throw new Error("npm run execPath mismatch: expected " + nodeBin + ", got " + npmExecPath);

	console.log(JSON.stringify({
		mode: opts.mode,
		arch,
		version: ver,
		npm: npmVer,
		npx: npxVer,
		corepack: cpVer,
		probe: JSON.parse(probeOut),
	}));
} finally {
	rmSync(work, { recursive: true, force: true });
}
