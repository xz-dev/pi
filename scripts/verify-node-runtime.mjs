// Run with the extracted Node itself. Reject cross-builds that silently lost startup or language features.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { createSecureContext } from "node:tls";

const libc = process.platform === "linux" ? (process.report.getReport().header.glibcVersionRuntime ? "-gnu" : "-musl") : "";
const target = `${process.platform}-${process.arch}${libc}`;
assert.equal(target, process.argv[2], "Unexpected Node platform");
assert.equal(process.version, "v26.15.1");
const config = process.config.variables;
for (const name of ["node_use_node_snapshot", "node_use_node_code_cache", "node_use_amaro", "node_use_openssl"]) {
	assert.equal(config[name], true, `Missing ${name}`);
}
assert.equal(config.icu_small, false);
assert.equal(config.node_shared_openssl, false);
assert.equal(typeof Temporal, "object");
assert.deepEqual(Intl.DateTimeFormat.supportedLocalesOf(["zh-CN", "ar-EG"]), ["zh-CN", "ar-EG"]);
createSecureContext();
const bin = dirname(process.execPath);
for (const tool of ["npm", "npx"]) {
	const version = execFileSync(join(bin, tool), ["--version"], {
		env: { HOME: process.env.HOME, PATH: bin, npm_config_offline: "true" },
		encoding: "utf8",
		timeout: 30000,
	});
	assert.equal(version.trim(), "11.21.3", tool);
}
console.log(`Verified ${target}: ${process.version}, built-in snapshot and code cache, full ICU, Temporal, TLS, npm and npx`);
