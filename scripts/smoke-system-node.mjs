// Check the extracted system-node launcher on a matching build host, independently of bundled smoke.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";
import { bunTarget, EMULATED_SMOKE_SLOWDOWN } from "./lib/bun-targets.mjs";

const [id, directory, version] = process.argv.slice(2);
const target = bunTarget(id);
if (target.os === "darwin" || target.executor === "pinned-musl-container") {
	console.log(`::notice::${id} system-node runtime not_run: the Linux glibc build host does not match the target`);
} else {
	const windows = process.platform === "win32";
	assert.equal(target.os, windows ? "windows" : process.platform);
	assert.equal(target.arch, process.arch);
	const root = resolve(directory);
	const work = dirname(root);
	const system = windows ? join(process.env.SystemRoot, "System32") : "/usr/bin";
	const command = windows ? join(system, "cmd.exe") : "/bin/sh";
	const args = windows ? ["/d", "/c", "pi.cmd"] : ["./pi"];
	const timeout = 30000 * (target.emulated ? EMULATED_SMOKE_SLOWDOWN : 1);
	const env = {
		HOME: work,
		PI_CODING_AGENT_DIR: join(work, "agent"),
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
		...(windows ? { SystemRoot: process.env.SystemRoot, USERPROFILE: work, TEMP: work, TMP: work, PATHEXT: ".EXE;.CMD" } : {}),
	};
	function probe(path, flag, expected) {
		const result = spawnSync(command, [...args, flag], { cwd: root, env: { ...env, PATH: path }, encoding: "utf8", timeout });
		if (result.error) throw result.error;
		assert.equal(result.status, expected, `${id} system-node ${flag} exit ${result.status}: ${result.stderr}`);
		return result;
	}
	assert.match(probe(join(work, "empty"), "--version", 127).stderr, /Node\.js was not found on PATH/);
	const path = [dirname(process.execPath), system, ...(windows ? [] : ["/bin"])].join(delimiter);
	assert.equal(probe(path, "--version", 0).stdout.trim(), version);
	// Bare version queries skip the process owner. Help must still start it.
	assert.match(probe(path, "--help", 0).stdout, /Usage:/);
	console.log(`${id} system-node empty-PATH exit=127, PATH-node --version=${version}, --help OK`);
}
