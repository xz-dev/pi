// Local Linux bundled single-file smoke only. Put the release executable at <dir>/pi.
// Run: node scripts/smoke-node-cache.mjs <dir>
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

const pi = join(realpathSync(process.argv[2]), "pi");

test("the first RPC fills the V8 cache itself and publishes ready only on exit", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi-cache-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const agent = join(home, "agent");
	const cache = join(agent, "cache/node");
	const env = {
		HOME: home,
		TMPDIR: home,
		PATH: "/usr/bin:/bin",
		PI_CODING_AGENT_DIR: agent,
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
	};
	const options = { cwd: home, env, timeout: 30000 };
	const clean = () => {
		const result = spawnSync(pi, ["update", "--clean"], options);
		assert.equal(result.status, 0);
	};
	const extension = join(home, "probe.ts");
	writeFileSync(extension, `import { appendFileSync } from "node:fs";
appendFileSync("calls", process.pid + "\\n");
export default function() { appendFileSync("calls", "factory\\n"); }
`);
	// Node's spawn diagnostics include the environment. Never inherit the caller's env or print the trace.
	const child = spawn(pi, ["--no-session", "--mode", "rpc", "-ne", "-e", extension], {
		...options,
		env: { ...env, NODE_DEBUG: "child_process" },
	});
	const done = once(child, "close");
	let trace = "";
	child.stderr.setEncoding("utf8").on("data", (data) => {
		trace += data;
	});
	const lines = createInterface({ input: child.stdout });
	try {
		const first = lines[Symbol.asyncIterator]().next();
		child.stdin.write('{"type":"get_commands"}\n');
		const { value } = await first;
		assert.ok(value && JSON.parse(value).success, "no successful RPC response");
		const [pid] = readFileSync(join(home, "calls"), "utf8").split("\n");
		const keys = readdirSync(cache).filter((name) => existsSync(join(cache, name, `pid-${pid}`)));
		assert.equal(keys.length, 1, "the real RPC must pin its cache");
		const [key] = keys;
		const target = join(cache, key);
		const pin = join(target, `pid-${pid}`);
		const marker = join(target, "ready");
		const premature = existsSync(marker);
		clean();
		assert.ok(existsSync(pin), "cleanup removed the running RPC's pin");
		assert.equal(existsSync(marker), premature);
		child.stdin.end();
		assert.equal((await done)[0], 0);
		assert.deepEqual(
			{ trainingCli: /\/dist\/bundle\/cli\.js['"]/.test(trace), premature },
			{ trainingCli: false, premature: false },
		);
		assert.equal(readFileSync(join(home, "calls"), "utf8"), `${pid}\nfactory\n`);
		assert.ok(!existsSync(pin));
		const assertReady = () => {
			assert.equal(readFileSync(marker, "utf8"), key);
			const files = readdirSync(join(target, "v8"), { recursive: true, withFileTypes: true });
			assert.ok(
				files.some((file) => file.isFile() && statSync(join(file.parentPath, file.name)).size > 0),
				"ready without V8 data",
			);
		};
		assertReady();
		clean();
		assert.ok(!existsSync(target));

		// Reuse the extracted runtime, but start with a cold profile cache again.
		const failed = spawnSync(pi, ["--mode", "invalid"], { ...options, encoding: "utf8" });
		assert.equal(failed.status, 1);
		assert.match(failed.stderr, /Invalid mode "invalid"/);
		assert.ok(!existsSync(marker), "failed CLI published ready");
		if (existsSync(target)) assert.ok(!readdirSync(target).some((name) => /^pid-\d+$/.test(name)), "failed CLI left a pin");
		const retry = spawnSync(pi, ["--no-session", "--mode", "rpc", "-ne"], {
			...options,
			input: '{"type":"get_commands"}\n',
			encoding: "utf8",
		});
		assert.equal(retry.status, 0);
		assert.equal(JSON.parse(retry.stdout).success, true);
		assertReady();
	} finally {
		if (!child.stdin.writableEnded) child.stdin.end();
		await done;
	}
});
