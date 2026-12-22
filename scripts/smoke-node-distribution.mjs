#!/usr/bin/env node
// Exercise the assembled package, not the workspace CLI. Run: node scripts/smoke-node-distribution.mjs <dir>.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { startRegistry } from "./e2e-extension-startup-scenarios.mjs";

const root = realpathSync(process.argv[2]);
const pi = join(root, "pi");
const node = join(root, "runtime/bin/node");
const rpc = ["--no-session", "--mode", "rpc"];
const command = '{"type":"get_commands"}\n';
function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "pi node smoke-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const bin = join(home, "system");
	mkdirSync(bin);
	const agent = join(home, "agent");
	const cache = join(agent, "cache/node");
	const env = { HOME: home, PI_CODING_AGENT_DIR: agent, PATH: bin, PI_SKIP_VERSION_CHECK: "1", SHELL: "/bin/bash" };
	const options = { cwd: home, env, timeout: 30000, encoding: "utf8" };
	const run = (...args) => execFileSync(pi, args, { ...options, input: command, stdio: ["pipe", "pipe", "pipe"] });
	return { home, bin, agent, cache, env, options, run };
}

test("private Node wins during an extension callback, without changing an explicit path or the agent shell", (t) => {
	const { home, bin, run } = fixture(t);
	const extension = join(home, "fixture.ts");
	const alternate = join(home, "other-node");
	writeFileSync(alternate, "#!/bin/sh\necho explicit-node\n", { mode: 0o755 });
	writeFileSync(
		extension,
		`import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createBashTool } from "@earendil-works/pi-coding-agent";
export default function(pi) {
 pi.on("session_start", async () => {
  const exec = (file, args) => execFileSync(file, args, {encoding:"utf8"}).trim();
  const actual = exec("node", ["-p", "process.execPath"]);
  const shell = await createBashTool(process.cwd()).execute("probe", { command: "command -v node || echo absent" });
  writeFileSync("result.json", JSON.stringify({actual, host:process.execPath, shell:shell.content[0].text.trim(),
   npm:exec("npm", ["--version"]), npx:exec("npx", ["--version"]), corepack:exec("corepack", ["--version"]), explicit:exec(${JSON.stringify(alternate)}, ["--version"]) }));
 });
}`,
	);
	for (const conflict of [false, true]) {
		if (conflict) for (const name of ["node", "npm", "npx", "corepack"]) symlinkSync("/bin/false", join(bin, name));
		rmSync(join(home, "result.json"), { force: true });
		run(...rpc, "-ne", "-e", extension);
		const result = JSON.parse(readFileSync(join(home, "result.json"), "utf8"));
		assert.equal(result.actual, node);
		assert.equal(result.host, node);
		assert.match(result.npm, /^\d+\.\d+\.\d+$/);
		assert.equal(result.npx, result.npm);
		assert.equal(result.corepack, "0.37.0");
		assert.equal(result.explicit, "explicit-node");
		assert.equal(result.shell, conflict ? join(bin, "node") : "absent");
	}
});

test("host and extension ignore inherited Node configuration; the agent shell retains it", (t) => {
	const { home, bin, env, options } = fixture(t);
	const extension = join(home, "environment.ts");
	const nestedPlugin = join(home, "child-shell.ts");
	writeFileSync(
		nestedPlugin,
		`import { writeFileSync } from "node:fs";
import { createBashTool } from "@earendil-works/pi-coding-agent";
export default function(pi) {
 pi.on("session_start", async () => {
  const shell = await createBashTool(process.cwd()).execute("child", {command:'printf "node-options=%s" "$NODE_OPTIONS"'});
  writeFileSync("child-shell.txt", shell.content[0].text);
 });
}`,
	);
	const externalCache = join(home, "external-cache");
	const preload = join(home, "system.cjs");
	writeFileSync(preload, 'throw Error("unexpected system Node preload");');
	const foreign = {
		NODE_OPTIONS: `--require="${preload}"`,
		NODE_COMPILE_CACHE: externalCache,
		NODE_PATH: join(home, "global modules"),
		npm_execpath: join(bin, "npm"),
		npm_node_execpath: join(bin, "node"),
		NPM_CONFIG_PREFIX: bin,
	};
	Object.assign(env, foreign);
	for (const name of ["node", "npm", "npx"]) symlinkSync("/bin/false", join(bin, name));
	writeFileSync(
		extension,
		`import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { globalPaths } from "node:module";
import { createBashTool } from "@earendil-works/pi-coding-agent";
export default function(pi) {
 pi.on("session_start", async () => {
  const keys = ${JSON.stringify(Object.keys(foreign))};
  const read = (file,args,opts) => execFileSync(file,args,{encoding:"utf8",...opts}).trim();
  const inspect = 'JSON.stringify([process.execPath,require("node:module").globalPaths,process.env.NODE_PATH,process.env.npm_execpath])';
  const shell = await createBashTool(process.cwd()).execute("probe", {command:'/usr/bin/printenv ' + keys.join(' ')});
  read("pi", ${JSON.stringify([...rpc, "-ne", "-e", nestedPlugin])}, {input:${JSON.stringify(command)}});
  writeFileSync("environment.json",JSON.stringify({
   host:[process.execPath,globalPaths,process.env.NODE_PATH,process.env.npm_execpath],
   child:JSON.parse(read("node",["-p",inspect])),
   scrubbed:JSON.parse(read("node",["-p",inspect],{env:{}})),
   npmRoot:read("npm",["root","-g"]),
   shell:shell.content[0].text.trim().split("\\n"),
   leaked: Object.keys(process.env).filter(key=>key.startsWith("PI_SHELL_NODE_"))
  }));
 });
}`,
	);
	const result = spawnSync(pi, [...rpc, "-ne", "-e", extension], { ...options, input: command });
	assert.equal(result.status, 0, result.stderr);
	const report = join(home, "environment.json");
	assert.ok(existsSync(report), result.stderr);
	const info = JSON.parse(readFileSync(report, "utf8"));
	for (const subject of [info.host, info.child, info.scrubbed]) assert.deepEqual(subject, [node, [], null, null]);
	assert.equal(info.npmRoot, join(root, "runtime/lib/node_modules"));
	assert.equal(readFileSync(join(home, "child-shell.txt"), "utf8").trim(), "node-options=");
	assert.deepEqual(info.shell, Object.values(foreign));
	assert.deepEqual(info.leaked, []);
	assert.ok(!existsSync(externalCache));
});

test("explicit system and off modes keep the host private and do not pass private options to system Node", (t) => {
	const { home, bin, env, run } = fixture(t);
	const extension = join(home, "system.ts");
	writeFileSync(join(bin, "node"), '#!/bin/sh\nprintf "external:%s" "$NODE_OPTIONS"\n', { mode: 0o755 });
	writeFileSync(
		extension,
		`import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
export default function() {
 writeFileSync("system.json", JSON.stringify([process.execPath, execFileSync("node",[],{encoding:"utf8"})]));
}`,
	);
	for (const mode of ["system", "off"]) {
		env.PI_EXTENSION_NODE_TOOLCHAIN = mode;
		rmSync(join(home, "system.json"), { force: true });
		run(...rpc, "-ne", "-e", extension);
		assert.deepEqual(JSON.parse(readFileSync(join(home, "system.json"), "utf8")), [node, "external:"]);
	}
});

test("a missing private npm never falls through to a system executable", (t) => {
	const { home, bin, options } = fixture(t);
	const copy = join(home, "incomplete");
	mkdirSync(join(copy, "runtime/bin"), { recursive: true });
	cpSync(pi, join(copy, "pi"));
	symlinkSync(node, join(copy, "runtime/bin/node"));
	symlinkSync(join(root, "app"), join(copy, "app"));
	writeFileSync(join(bin, "npm"), "#!/bin/sh\\n: > system-used\\n", { mode: 0o755 });
	const result = spawnSync(join(copy, "pi"), ["--version"], options);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /private.*npm/i);
	assert.ok(!existsSync(join(home, "system-used")));
});

test("self-update never falls through to a global or Bun install", (t) => {
	const { options } = fixture(t);
	for (const args of [["update"], ["update", "self"], ["update", "--self", "--force"]]) {
		const result = spawnSync(pi, args, options);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /node-preview; self-update is disabled/);
	}
});

test("parallel startup, stale lease, invalid marker, live pin and cache cleanup", async (t) => {
	const { cache, options, run } = fixture(t);
	const start = async () => {
		const child = spawn(pi, [...rpc, "-ne"], options);
		const done = once(child, "close");
		let output = "";
		child.stdout.on("data", (chunk) => {
			output += chunk;
		});
		child.stdin.end(command);
		assert.equal((await done)[0], 0);
		assert.equal(JSON.parse(output).success, true);
	};
	await Promise.all(Array.from({ length: 6 }, start));
	const entries = readdirSync(cache);
	assert.equal(entries.length, 1);
	const target = join(cache, entries[0]);
	const marker = join(target, "ready");
	writeFileSync(marker, "corrupt");
	mkdirSync(`${target}.lock`);
	utimesSync(`${target}.lock`, 1, 1);
	await start();
	assert.equal(readFileSync(marker, "utf8"), entries[0]);
	const live = spawn(pi, [...rpc, "-ne"], options);
	const done = once(live, "close");
	try {
		const lines = createInterface({ input: live.stdout });
		live.stdin.write(command);
		const [line] = await once(lines, "line");
		assert.equal(JSON.parse(line).success, true);
		run("update", "--clean");
		assert.ok(existsSync(marker));
	} finally {
		live.stdin.end();
		await done;
	}
	assert.equal(run("update", "--clean").match(/Node cache/g)?.length, 1);
	assert.ok(!existsSync(target));
	await start();
});

test("the selected agent directory owns both prewarming and cleanup", (t) => {
	const { home, cache, run, options } = fixture(t);
	const profile = join(home, "second profile");
	const selected = join(profile, "cache/node");
	const profileArgs = ["--agent-dir", "ignored", "--agent-dir", "~/second profile"];
	run(...profileArgs, ...rpc, "-ne");
	assert.ok(!existsSync(cache));
	assert.equal(readdirSync(selected).length, 1);
	const report = spawnSync(pi, [...profileArgs, "update", "--clean", "--force"], options);
	assert.equal(report.status, 1);
	assert.equal(readdirSync(selected).length, 1);
	run("update", ...profileArgs, "--clean");
	assert.deepEqual(readdirSync(selected), []);
	assert.ok(!existsSync(cache));
});

test("cleanup removes only managed, idle caches even when no V8 cache exists", (t) => {
	const { agent, home, run } = fixture(t);
	const root = join(agent, "cache/extensions");
	const old = join(root, "node-24.16.0");
	const current = join(root, `node-${process.versions.node}`);
	for (const dir of [old, current]) {
		mkdirSync(join(dir, "jiti-v2"), { recursive: true });
		writeFileSync(join(dir, "keep"), "not a cache");
	}
	const external = join(home, "other", "jiti-v2");
	mkdirSync(external, { recursive: true });
	symlinkSync(join(home, "other"), join(root, "node-22.0.0"));
	run("update", "--clean");
	for (const dir of [old, current]) assert.deepEqual(readdirSync(dir), ["keep"]);
	assert.ok(existsSync(external));
});

test("a blocked V8 directory is rebuilt, and stale staging and locks are pruned", (t) => {
	const { cache, run } = fixture(t);
	run(...rpc, "-ne");
	const [key] = readdirSync(cache);
	const target = join(cache, key);
	const v8 = join(target, "v8");
	rmSync(v8, { recursive: true });
	writeFileSync(v8, "not a directory");
	run(...rpc, "-ne");
	assert.ok(readdirSync(v8).length > 0);
	const abandoned = join(cache, `.prepare-${key}-ABC123`);
	mkdirSync(abandoned);
	utimesSync(abandoned, 1, 1);
	mkdirSync(`${target}.lock`);
	run("update", "--clean");
	assert.ok(existsSync(target));
	assert.ok(existsSync(abandoned));
	utimesSync(`${target}.lock`, 1, 1);
	run("update", "--clean");
	assert.deepEqual(readdirSync(cache), []);
});

test("startup prepares a missing npm extension after installing its dependency", async (t) => {
	const { agent, bin, home, env, options } = fixture(t);
	const registry = await startRegistry(home);
	t.after(() => registry.close());
	for (const name of ["node", "npm", "npx"]) symlinkSync("/bin/false", join(bin, name));
	mkdirSync(agent);
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:startup-ext@1.0.0"] }));
	env.npm_config_registry = registry.base;
	env.PI_EXTENSION_LOAD_DEBUG = "1";
	env.PI_E2E_MARKER = join(home, "imports");
	const result = spawnSync(pi, rpc, { ...options, input: command });
	assert.equal(result.status, 0, result.stderr);
	assert.ok(existsSync(join(agent, "npm/node_modules/startup-ext/index.ts")), result.stderr);
	assert.match(result.stderr, /pi: extension-prepare .*startup-ext jitiTransforms=[1-9]/, result.stderr);
	assert.match(result.stderr, /startup-ext\/index\.ts .*jitiTransforms=0\b/, result.stderr);
	assert.match(readFileSync(env.PI_E2E_MARKER, "utf8"), /^v[12]\n$/);
});

function gitFixture(t) {
	const base = fixture(t);
	const { home, bin } = base;
	for (const name of ["node", "npm", "npx"]) symlinkSync("/bin/false", join(bin, name));
	const repo = join(home, "source");
	mkdirSync(repo);
	symlinkSync("/usr/bin/git", join(bin, "git"));
	const git = (...args) =>
		execFileSync("/usr/bin/git", args, { cwd: repo, env: { HOME: home, PATH: "/usr/bin:/bin" } });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.invalid");
	git("config", "--global", `url.${pathToFileURL(repo).href}.insteadOf`, "https://fixture.invalid/owner/repo");
	const source = "https://fixture.invalid/owner/repo";
	writeFileSync(
		join(repo, "package.json"),
		JSON.stringify({ name: "pi-node-smoke", version: "1.0.0", pi: { extensions: ["./index.ts"] } }),
	);
	git("add", "package.json");
	return { ...base, repo, git, source, marker: join(home, "executed") };
}

test("startup installs a missing configured extension and prewarms its imports before loading", (t) => {
	const { agent, env, git, marker, options, repo, run, source } = gitFixture(t);
	writeFileSync(join(repo, "value.ts"), 'export const result: string = "startup";');
	writeFileSync(
		join(repo, "index.ts"),
		`import {appendFileSync} from "node:fs"; import {result} from "./value.ts";
		export default function(pi){appendFileSync(${JSON.stringify(marker)},result + "\\n");
		pi.registerCommand("startup-probe", {description:result,handler:async()=>{}})}`,
	);
	git("add", "index.ts", "value.ts");
	git("commit", "-qm", "startup");
	mkdirSync(agent);
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [source], enableBuiltinPackages: false }));
	env.PI_EXTENSION_LOAD_DEBUG = "1";
	env.npm_config_offline = "true";
	for (const count of [1, 2, 3]) {
		if (count === 3) {
			// Keep the previous decision but remove the transforms and the checkout. Reinstall the same revision.
			run("update", "--clean");
			rmSync(join(agent, "git/fixture.invalid/owner/repo"), { recursive: true });
			delete env.PI_OFFLINE;
		}
		const result = spawnSync(pi, rpc, { ...options, input: command });
		assert.equal(result.status, 0, result.stderr);
		assert.ok(existsSync(join(agent, "git/fixture.invalid/owner/repo/index.ts")), result.stderr);
		const response = JSON.parse(result.stdout);
		assert.ok(response.success && response.data.commands.some((entry) => entry.name === "startup-probe"));
		if (count === 2) assert.doesNotMatch(result.stderr, /pi: extension-prepare /);
		else assert.match(result.stderr, /pi: extension-prepare .* jitiTransforms=2\b/, result.stderr);
		assert.match(result.stderr, /index\.ts .*jitiTransforms=0\b/, result.stderr);
		assert.equal(readFileSync(marker, "utf8"), "startup\n".repeat(count));
		env.PI_OFFLINE = "1";
	}
});

test("local git install and update prewarm TypeScript without executing it", (t) => {
	const { home, agent, env, run, repo, git, source, marker } = gitFixture(t);
	const profile = join(home, "package profile");
	const profileArgs = ["--agent-dir", profile];
	for (const revision of ["first", "second"]) {
		writeFileSync(
			join(repo, "index.ts"),
			`import {writeFileSync} from "node:fs"; const id=(x)=>x; export default function(){writeFileSync(${JSON.stringify(marker)},id<string|true>("${revision}"))}`,
		);
		git("add", "index.ts");
		git("commit", "-qm", revision);
		const report =
			revision === "first"
				? run(...profileArgs, "install", source, "--approve")
				: run(...profileArgs, "update", "--extension", source, "--approve");
		assert.ok(existsSync(join(profile, "git/fixture.invalid/owner/repo/index.ts")), report);
		assert.ok(!existsSync(join(agent, "cache")));
		assert.ok(!existsSync(marker));
		env.PI_EXTENSION_LOAD_DEBUG = "1";
		const result = spawnSync(pi, [...profileArgs, ...rpc], {
			cwd: home,
			env,
			input: command,
			encoding: "utf8",
			timeout: 15000,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stderr, /jitiTransforms=0\b/, report + result.stderr);
		assert.equal(readFileSync(marker, "utf8"), revision);
		rmSync(marker);
	}
});
