import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

for (const group of ["", "coding-agent", "durable", "other", "invalid"]) {
	test(`isolated test runner selects ${group || "all workspaces"}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-workspace-test-"));
		try {
			mkdirSync(join(dir, "bin"));
			const log = join(dir, "calls.jsonl");
			const npm = join(dir, "bin", "npm");
			writeFileSync(npm, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({args:process.argv.slice(2), secret:process.env.PI_TEST_SECRET, home:process.env.HOME})+'\\n');\n`);
			chmodSync(npm, 0o755);
			const out = spawnSync("bash", ["test.sh"], {
				cwd: resolve(import.meta.dirname, ".."),
				env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, PI_TEST_WORKSPACE_GROUP: group, PI_TEST_SECRET: "must-not-leak" },
				encoding: "utf8",
				timeout: 10000,
			});
			if (group === "invalid") {
				assert.notEqual(out.status, 0);
				assert.match(out.stderr, /Unknown test workspace group/);
				return;
			}
			assert.equal(out.status, 0, out.stderr);
			const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			assert.ok(calls.every((call) => call.secret === undefined && call.home !== process.env.HOME));
			assert.equal(calls.some((call) => call.args.includes("test:scripts")), group === "" || group === "other");
			const integrationCalls = calls.filter((call) => call.args[1] === "test:ownership-integration");
			assert.equal(integrationCalls.length, group === "" || group === "coding-agent" ? 1 : 0);
			for (const call of integrationCalls) assert.ok(call.args.includes("packages/coding-agent"));
			const args = calls.filter((call) => call.args[1] === "test").at(-1).args;
			if (!group) assert.ok(args.includes("--workspaces"));
			else if (group === "other") {
				assert.ok(args.includes("packages/ai"));
				assert.ok(!args.includes("packages/coding-agent") && !args.includes("packages/durable"));
			} else assert.ok(args.includes(`packages/${group}`));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
for (const [suite, expectsIntegration] of [
	["coding-agent", true],
	["durable", false],
]) {
	test(`isolated test runner CI suite ${suite} ${expectsIntegration ? "runs" : "skips"} ownership integration`, () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-workspace-test-"));
		try {
			mkdirSync(join(dir, "bin"));
			const log = join(dir, "calls.jsonl");
			const npm = join(dir, "bin", "npm");
			writeFileSync(npm, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({args:process.argv.slice(2), secret:process.env.PI_TEST_SECRET, home:process.env.HOME})+'\\n');\n`);
			chmodSync(npm, 0o755);
			const out = spawnSync("bash", ["test.sh", "scripts/test-suite.sh", suite], {
				cwd: resolve(import.meta.dirname, ".."),
				env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, PI_TEST_SECRET: "must-not-leak" },
				encoding: "utf8",
				timeout: 10000,
			});
			assert.equal(out.status, 0, out.stderr);
			const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			assert.ok(calls.every((call) => call.secret === undefined && call.home !== process.env.HOME));
			assert.ok(calls.some((call) => call.args[0] === "run" && call.args[1] === "test" && call.args.includes(`packages/${suite}`)));
			const integrationCalls = calls.filter((call) => call.args[1] === "test:ownership-integration");
			assert.equal(integrationCalls.length, expectsIntegration ? 1 : 0);
			if (expectsIntegration) assert.ok(integrationCalls[0].args.includes("packages/coding-agent"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
