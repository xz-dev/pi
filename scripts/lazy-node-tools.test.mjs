import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deferPosixBundledTools } from "./lib/lazy-node-tools.mjs";

function makeFakeRuntime(root, { withIcu = false, withTls = false } = {}) {
	mkdirSync(join(root, "bin"), { recursive: true });
	mkdirSync(join(root, "lib/node_modules/npm/bin"), { recursive: true });
	mkdirSync(join(root, "lib/node_modules/corepack/dist"), { recursive: true });
	const nodeStub = join(root, "bin/node");
	const stubBody = [
		"#!/bin/sh",
		'printf "script=%s icu=%s ssl=%s cert=%s args=%s\\n" "$1" "${NODE_ICU_DATA:-}" "${OPENSSL_CONF:-}" "${SSL_CERT_FILE:-}" "$2"',
		"",
	].join("\n");
	writeFileSync(nodeStub, stubBody);
	chmodSync(nodeStub, 0o755);
	writeFileSync(join(root, "lib/node_modules/npm/bin/npm-cli.js"), "// npm\n");
	writeFileSync(join(root, "lib/node_modules/npm/bin/npx-cli.js"), "// npx\n");
	writeFileSync(join(root, "lib/node_modules/corepack/dist/corepack.js"), "// corepack\n");
	if (withIcu) writeFileSync(join(root, "lib/icudt76l.dat"), "icu");
	if (withTls) {
		mkdirSync(join(root, "etc/tls"), { recursive: true });
		writeFileSync(join(root, "etc/tls/openssl.cnf"), "cnf");
		writeFileSync(join(root, "etc/tls/cert.pem"), "pem");
	}
}

test("deferPosixBundledTools archives npm/corepack behind wrappers that satisfy realpathSync check", { skip: process.platform === "win32" }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-lazy-tools-"));
	try {
		makeFakeRuntime(root, { withIcu: true, withTls: true });
		const result = deferPosixBundledTools(root);
		assert.equal(result.deferred, true);
		assert.deepEqual(result.tools, ["npm", "npx", "corepack"]);
		assert.equal(existsSync(join(root, "lib/node_modules/npm")), false);
		assert.equal(existsSync(join(root, "lib/node_modules/corepack")), false);
		assert.ok(existsSync(join(root, "lib/node_modules/.pi-node-tools/tools.tar.gz")));

		// Exact check from packages/coding-agent/node-runtime.mjs
		const runtimeModules = realpathSync(join(root, "lib/node_modules")) + "/";
		for (const tool of ["npm", "npx", "corepack"]) {
			assert.ok(realpathSync(join(root, "bin", tool)).startsWith(runtimeModules));
		}

		// Invoke with empty PATH to prove wrapper locates /usr/bin/readlink and /usr/bin/tar cleanly.
		const first = execFileSync(join(root, "bin/npm"), ["--version"], {
			encoding: "utf8",
			env: { PATH: "" },
		}).trim();
		assert.match(first, /script=.*\/npm\/bin\/npm-cli\.js/);
		assert.ok(first.includes("icu=" + realpathSync(join(root, "lib"))));
		assert.ok(first.includes("ssl=" + realpathSync(join(root, "etc/tls/openssl.cnf"))));
		assert.ok(first.includes("cert=" + realpathSync(join(root, "etc/tls/cert.pem"))));
		assert.match(first, /args=--version$/);
		assert.ok(existsSync(join(root, "lib/node_modules/npm/bin/npm-cli.js")));
		assert.ok(existsSync(join(root, "lib/node_modules/corepack/dist/corepack.js")));

		// Second call reuses the extracted tree without failing.
		const second = execFileSync(join(root, "bin/corepack"), ["enable"], {
			encoding: "utf8",
			env: { PATH: "" },
		}).trim();
		assert.match(second, /script=.*\/corepack\/dist\/corepack\.js/);
		assert.match(second, /args=enable$/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});


test("POSIX lazy wrappers extract concurrently on a fresh runtime without sharing a stage directory", { skip: process.platform === "win32" }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-lazy-posix-concurrent-"));
	try {
		makeFakeRuntime(root);
		// Many small files make the first-use extraction overlap across concurrent wrappers,
		// which is what `pi update --extensions` does when several npm view calls start together.
		for (const pkg of ["npm", "corepack"]) {
			for (let i = 0; i < 400; i++) {
				const dir = join(root, "lib/node_modules", pkg, "bulk", `d${i % 20}`);
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, `f${i}.txt`), `${pkg}-${i}\n`);
			}
		}
		deferPosixBundledTools(root);
		const wrapper = readFileSync(join(root, "lib/node_modules/.pi-node-tools/npm"), "utf8");
		assert.match(wrapper, /stage="\$modules\/\.extract-tools-\$\$-\$\{RANDOM:-0\}"/);
		assert.doesNotMatch(wrapper, /\.extract-tools-\$"/);

		const run = (tool, arg) =>
			new Promise((resolve) => {
				const child = spawn(join(root, "bin", tool), [arg], { env: { PATH: "" } });
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (c) => (stdout += c));
				child.stderr.on("data", (c) => (stderr += c));
				child.on("close", (code) => resolve({ tool, code, stdout: stdout.trim(), stderr }));
			});
		const jobs = [
			["npm", "--version"],
			["npx", "--version"],
			["corepack", "--version"],
			["npm", "view"],
			["npx", "view"],
			["corepack", "enable"],
			["npm", "root"],
			["npx", "--help"],
		];
		const results = await Promise.all(jobs.map(([tool, arg]) => run(tool, arg)));
		for (const result of results) {
			assert.equal(result.code, 0, `${result.tool} exit ${result.code}: ${result.stderr}`);
			assert.match(result.stdout, /script=/);
		}
		assert.ok(existsSync(join(root, "lib/node_modules/npm/bin/npm-cli.js")));
		assert.ok(existsSync(join(root, "lib/node_modules/corepack/dist/corepack.js")));
		const leftovers = readdirSync(join(root, "lib/node_modules")).filter((name) => name.startsWith(".extract-tools-"));
		assert.deepEqual(leftovers, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

import { deferWindowsBundledTools } from "./lib/lazy-node-tools.mjs";
import { readFileSync, lstatSync } from "node:fs";
import { spawn } from "node:child_process";

function makeFakeWindowsRuntime(root) {
	mkdirSync(join(root, "node_modules/npm/bin"), { recursive: true });
	mkdirSync(join(root, "node_modules/corepack/dist"), { recursive: true });
	writeFileSync(join(root, "node_modules/npm/bin/npm-cli.js"), "// npm\n");
	writeFileSync(join(root, "node_modules/npm/bin/npx-cli.js"), "// npx\n");
	writeFileSync(join(root, "node_modules/corepack/dist/corepack.js"), "// corepack\n");
	for (const shim of ["npm", "npx", "npm.cmd", "npx.cmd", "corepack.cmd", "npm.ps1", "npx.ps1"]) writeFileSync(join(root, shim), "original");
}

test("deferWindowsBundledTools archives npm/corepack and keeps every shim a regular file", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-lazy-win-tools-"));
	try {
		makeFakeWindowsRuntime(root);
		const result = deferWindowsBundledTools(root);
		assert.equal(result.deferred, true);
		assert.deepEqual(result.shims, ["npm", "npm.cmd", "npm.ps1", "npx", "npx.cmd", "npx.ps1", "corepack.cmd"]);
		assert.equal(existsSync(join(root, "node_modules/npm")), false);
		assert.equal(existsSync(join(root, "node_modules/corepack")), false);
		assert.ok(existsSync(join(root, "node_modules/.pi-node-tools/tools.tar.gz")));
		// node-runtime.mjs requires npm.cmd, npx.cmd and corepack.cmd to be files on Windows.
		for (const shim of result.shims) {
			assert.ok(lstatSync(join(root, shim)).isFile(), shim);
			assert.notEqual(readFileSync(join(root, shim), "utf8"), "original", shim);
		}
		for (const shim of ["npm.cmd", "npx.cmd", "corepack.cmd", "npm.ps1", "npx.ps1"]) {
			const body = readFileSync(join(root, shim), "utf8");
			assert.ok(body.includes("System32"), `${shim} uses System32 tar.exe`);
			assert.ok(!/(^|[^\r])\n/.test(body), `${shim} uses CRLF`);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Windows Git Bash shims extract the lazy archive once under concurrent first use", { skip: process.platform === "win32" }, async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-lazy-win-sh-"));
	const sysroot = mkdtempSync(join(tmpdir(), "pi-lazy-sysroot-"));
	try {
		makeFakeWindowsRuntime(root);
		deferWindowsBundledTools(root);
		mkdirSync(join(sysroot, "System32"), { recursive: true });
		execFileSync("ln", ["-s", execFileSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).trim(), join(sysroot, "System32/tar.exe")]);
		const stub = join(root, "node.exe");
		writeFileSync(stub, '#!/bin/sh\nprintf "script=%s args=%s\\n" "$1" "$2"\n');
		chmodSync(stub, 0o755);
		const runShim = (shim, arg) =>
			new Promise((resolve, reject) => {
				const child = spawn("bash", [join(root, shim), arg], { env: { PATH: process.env.PATH, SystemRoot: sysroot } });
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (c) => (stdout += c));
				child.stderr.on("data", (c) => (stderr += c));
				child.on("close", (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`${shim} exit ${code}: ${stderr}`))));
			});
		const outputs = await Promise.all([
			runShim("npm", "--version"),
			runShim("npx", "--version"),
			runShim("npm", "root"),
			runShim("npx", "--help"),
		]);
		assert.match(outputs[0], /script=.*\/node_modules\/npm\/bin\/npm-cli\.js args=--version$/);
		assert.match(outputs[1], /script=.*\/node_modules\/npm\/bin\/npx-cli\.js args=--version$/);
		assert.ok(existsSync(join(root, "node_modules/npm/bin/npm-cli.js")));
		assert.ok(existsSync(join(root, "node_modules/corepack/dist/corepack.js")));
		assert.equal(existsSync(join(root, "node_modules")) && execFileSync("sh", ["-c", `ls -A "${join(root, "node_modules")}" | grep -c '^\\.extract-tools-' || true`], { encoding: "utf8" }).trim(), "0");
		const again = await runShim("npm", "--version");
		assert.match(again, /args=--version$/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(sysroot, { recursive: true, force: true });
	}
});
