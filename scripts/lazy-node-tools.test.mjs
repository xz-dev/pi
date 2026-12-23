import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
