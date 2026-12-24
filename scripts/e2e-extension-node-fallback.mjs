#!/usr/bin/env node
// Offline standalone acceptance for extension and local-MCP node fallback. The controller may use
// Node; every Pi child receives an isolated HOME, agent directory, work directory, and PATH.
import assert from "node:assert/strict";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unwatchFile,
	watchFile,
	writeFileSync,
} from "node:fs";
import { delimiter, join, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { NODE_RUNTIME_VERSION as NODE_RUNTIME_VERSION_PINNED } from "./lib/node-runtimes.mjs";
import { assertPluginTreeUnchanged } from "./lib/extension-node-fallback-tree.mjs";

const usage = `Usage: node scripts/e2e-extension-node-fallback.mjs <standalone-pi> <fresh-receipt-dir> [--case positive|mcp-excluded|plugin-excluded|real-node|compat|cjs-cycle|toolchain|auto|fabric|git-extension|intercom|all]

Runs offline product acceptance against a supplied standalone pi binary. The positive case omits
extensionNodeFallbackExclude so the xz-dev distribution default is the value under test.
`;

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const fixtureRoot = join(scriptDir, "fixtures", "extension-node-fallback");
const echoFixture = join(resolve(scriptDir, ".."), "packages", "mcp", "test", "fixtures", "stdio-server.mjs");
const isWindows = process.platform === "win32";

function findWindowsBash() {
	const candidates = [];
	if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, "Git", "bin", "bash.exe"));
	if (process.env["ProgramFiles(x86)"]) candidates.push(join(process.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"));
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	const found = spawnSync("where", ["bash.exe"], { encoding: "utf8" });
	if (found.status === 0) {
		const first = found.stdout.trim().split(/\r?\n/)[0];
		if (first && existsSync(first) && !first.toLowerCase().includes("windowsapps")) return first;
	}
	throw new Error("Windows acceptance needs Git Bash");
}

const windowsBash = isWindows ? findWindowsBash() : undefined;

const args = process.argv.slice(2);
const caseFlag = args.indexOf("--case");
const requestedCase = caseFlag === -1 ? "all" : args[caseFlag + 1];
const positional = args.filter((_, index) => caseFlag === -1 || (index !== caseFlag && index !== caseFlag + 1));
const [entryArg, receiptArg] = positional;
if (!entryArg || !receiptArg || !["positive", "mcp-excluded", "plugin-excluded", "real-node", "compat", "cjs-cycle", "toolchain", "auto", "fabric", "git-extension", "intercom", "all"].includes(requestedCase)) {
	process.stderr.write(usage);
	process.exit(2);
}
const entry = realpathSync(entryArg);
const root = resolve(receiptArg);

// The Node single-file distribution ends in a PINODE01 footer. Its extension toolchain is the
// private official Node runtime itself, so the Bun shim markers (shim "1", execPath == Pi binary,
// npm 12.2.3, auto-supervisor reruns) do not apply; the private runtime is asserted instead.
const nodeDistribution = (() => {
	const bytes = readFileSync(entry);
	return bytes.length >= 104 && bytes.subarray(bytes.length - 104, bytes.length - 96).toString("latin1") === "PINODE01";
})();
const privateRuntimeNode = /[\\/]node-distribution[\\/]runtime[\\/][0-9a-f]{64}[\\/](?:bin[\\/]node|node\.exe)$/;
function assertToolchainRuntime(runtime, label) {
	assert.equal(runtime.bunVersion, null, label + " exposed process.versions.bun");
	if (nodeDistribution) {
		assert.equal(runtime.shim, null, label + " unexpectedly ran on a Bun shim: " + JSON.stringify(runtime));
		assert.equal(runtime.nodeVersion, "v" + NODE_RUNTIME_VERSION_PINNED, label + " did not run on the bundled Node: " + JSON.stringify(runtime));
		assert.match(realpathSync(runtime.execPath), privateRuntimeNode, label + " execPath is not the private Node runtime: " + runtime.execPath);
		return;
	}
	assert.equal(runtime.shim, "1", label + " did not run on the toolchain shim");
	assert.equal(realpathSync(runtime.execPath), entry, label + " execPath is not the Pi binary: " + runtime.execPath);
}
assert.ok(!existsSync(root), "receipt directory must be fresh");

const requiredCommands = isWindows
	? ["git.exe", "bash.exe"]
	: ["git", "sh", "bash", "dirname", "basename", "uname", "tr", "sed", "grep", "cat", "mkdir", "rm", "env"];
const bin = join(root, "bin");
mkdirSync(bin, { recursive: true });
for (const folder of ["home", "agent", "work", "cache", "tmp"]) mkdirSync(join(root, folder));
symlinkSync(entry, join(bin, isWindows ? "pi.exe" : "pi"));
for (const name of requiredCommands) {
	const found = spawnSync(isWindows ? "where" : "which", [name], { encoding: "utf8" });
	assert.equal(found.status, 0, `required system command: ${name}`);
	symlinkSync(found.stdout.trim().split("\n")[0], join(bin, name));
}

// The real-node case puts a genuine Node.js on the isolated PATH and opts into system priority.
// The default toolchain is prepended and would win; PI_EXTENSION_NODE_TOOLCHAIN=system appends it.
if (requestedCase === "real-node") {
	const foundNode = spawnSync(isWindows ? "where" : "which", [isWindows ? "node.exe" : "node"], { encoding: "utf8" });
	assert.equal(foundNode.status, 0, "real-node case requires a real Node.js on the host PATH");
	symlinkSync(foundNode.stdout.trim().split("\n")[0], join(bin, isWindows ? "node.exe" : "node"));
}

const env = {
	HOME: join(root, "home"),
	PI_CODING_AGENT_DIR: join(root, "agent"),
	PATH: bin,
	TMPDIR: join(root, "tmp"),
	XDG_CACHE_HOME: join(root, "cache"),
	BUN_INSTALL_CACHE_DIR: join(root, "cache", "bun"),
	GIT_CONFIG_GLOBAL: isWindows ? "NUL" : "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	JITI_FS_CACHE: "false",
	TERM: "dumb",
};
if (isWindows) {
	// spawn() replaces the environment, and a Windows process cannot start without these.
	env.USERPROFILE = env.HOME;
	env.TEMP = env.TMPDIR;
	env.TMP = env.TMPDIR;
	for (const key of ["SystemRoot", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC"]) {
		if (process.env[key]) env[key] = process.env[key];
	}
}
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const receipt = { complete: false, entry, entrySha256: hash(entry), platform: process.platform, architecture: process.arch, checks: [] };
const save = () => writeFileSync(join(root, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
save();

function pathHasLauncherDir(pathValue) {
	// The evidence directory is named extension-node-fallback-evidence and is on PATH on purpose.
	// Only an actual launcher path component counts as a leak.
	return pathValue.split(delimiter).some((entry) => {
		const parts = entry.split(/[/\\]/);
		if (parts.includes("extension-node-fallback")) return true;
		// Node distribution toolchain: <...>node-distribution/runtime/<sha256>/bin (or the runtime dir on Windows).
		return nodeDistribution && parts.includes("node-distribution") && parts.includes("runtime");
	});
}

function runPi(label, args, options = {}) {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(join(bin, isWindows ? "pi.exe" : "pi"), args, {
			cwd: join(root, "work"),
			env: { ...env, ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let stdinEnded = false;
		let finalFileReady = !options.untilFinal;
		let stdoutReady = !options.untilStdout;
		// File receipts gate every stdin close. Without this, the first stdout line (for example the
		// excluded MCP server's "connection closed" notice) ended stdin before the plugin probe ran.
		const untilFiles = options.untilFiles ?? (options.untilFile ? [options.untilFile] : []);
		let filesReady = untilFiles.length === 0;
		// stdin closes only when every configured final condition is met, so a same-session
		// negative control (an RPC bash response) and the file receipts can both be awaited.
		const endWhenReady = () => {
			if (options.untilFinal && existsSync(options.untilFinal)) finalFileReady = true;
			if (options.untilStdout && stdout.includes(options.untilStdout)) stdoutReady = true;
			if (!stdinEnded && !options.holdOpen && filesReady && finalFileReady && stdoutReady) {
				stdinEnded = true;
				child.stdin.end();
			}
		};
		const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? 120000);
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
			if (!options.inputAfterUntil || inputWritten) endWhenReady();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		if (options.control) {
			options.control.end = () => {
				if (!stdinEnded) {
					stdinEnded = true;
					child.stdin.end();
				}
			};
			options.control.write = (text) => child.stdin.write(text);
		}
		let inputWritten = false;
		if (options.input && !options.inputAfterUntil) {
			child.stdin.write(options.input);
			inputWritten = true;
			if (!options.holdOpen) endWhenReady();
		}
		let stopWatching = () => {};
		// untilFiles: every listed receipt must exist before stdin closes. mcp-registered.json is written
		// 150 ms after session start, but the plugin probe spawns `node` through the toolchain supervisor,
		// which is slower on a slow runner, so waiting for mcp-registered alone could end Pi first.
		if (untilFiles.length > 0) {
			const check = () => {
				if (untilFiles.every((file) => existsSync(file))) {
					filesReady = true;
					stopWatching();
					if (options.inputAfterUntil) {
						child.stdin.write(options.inputAfterUntil);
						inputWritten = true;
						if (options.untilFinal) {
							const checkFinal = () => endWhenReady();
							watchFile(options.untilFinal, { interval: 25 }, checkFinal);
						}
						endWhenReady();
						return;
					}
					if (!options.holdOpen) {
						child.stdin.end();
						stdinEnded = true;
					}
				}
			};
			stopWatching = () => {
				for (const file of untilFiles) unwatchFile(file, check);
			};
			for (const file of untilFiles) watchFile(file, { interval: 25 }, check);
			check();
		} else if (!options.untilStdout && !options.inputAfterUntil && !options.holdOpen) {
			child.stdin.end();
			stdinEnded = true;
		}
		child.once("error", (error) => {
			clearTimeout(timer);
			stopWatching();
			rejectRun(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			stopWatching();
			writeFileSync(join(root, `${label}.stdout.log`), stdout);
			writeFileSync(join(root, `${label}.stderr.log`), stderr);
			receipt.checks.push({ label, code });
			save();
			resolveRun({ code, stdout, stderr });
		});
	});
}

function stagePlugin(name) {
	const pluginDir = join(root, "plugins", name);
	cpSync(join(fixtureRoot, "plugin"), pluginDir, { recursive: true });
	const dependencyDir = join(pluginDir, "node_modules", "pi-extension-node-fallback-dependency");
	mkdirSync(join(pluginDir, "node_modules"), { recursive: true });
	cpSync(join(fixtureRoot, "dependency"), dependencyDir, { recursive: true });
	// The echo implementation stays the repo's own fixture; the wrapper only records process identity.
	cpSync(echoFixture, join(pluginDir, "stdio-server.mjs"));
	return pluginDir;
}

const pluginDir = stagePlugin("acceptance");
// Package identity lowercases Windows paths. A raw path does not match, so the exclusion never applies.
const pluginIdentity = `local:${process.platform === "win32" ? win32.resolve(pluginDir).toLowerCase() : resolve(pluginDir)}`;

// The fallback must never rewrite the externally prepared plugin: snapshot file digests once at staging.
function treeDigests(dir) {
	const result = {};
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else result[full.slice(dir.length)] = createHash("sha256").update(readFileSync(full)).digest("hex");
		}
	};
	walk(dir);
	return result;
}
const pluginTreeBefore = treeDigests(pluginDir);

function writeAuth() {
	writeFileSync(
		join(env.PI_CODING_AGENT_DIR, "auth.json"),
		`${JSON.stringify({ "fallback-acceptance": { type: "api_key", key: "faux-key" } }, null, 2)}\n`,
	);
}

function settings(exclude) {
	const value = {
		disableBuiltinPackages: true,
		defaultProvider: "fallback-acceptance",
		defaultModel: "local",
		packages: [pluginDir],
	};
	if (exclude) value.extensionNodeFallbackExclude = exclude;
	if (windowsBash) value.shellPath = windowsBash;
	return `${JSON.stringify(value, null, 2)}\n`;
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function assertExitCleanup(outDir) {
	const pid = readJson(join(outDir, "mcp-server.pid.json"));
	// The server is a process-ownership child: when Pi exits, ownership kills the tree, so the
	// wrapper's graceful stdin-close receipt is never written. The load-bearing outcome is that
	// the server ran on the embedded Bun and left no survivor.
	assertToolchainRuntime(pid, "mcp server");
	let alive = true;
	try {
		process.kill(pid.pid, 0);
	} catch {
		alive = false;
	}
	assert.equal(alive, false, `mcp server pid ${pid.pid} is still running`);
	return pid;
}

async function positiveCase() {
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), settings());
	writeAuth();
	const outDir = join(root, "work", ".fallback-acceptance");
	const interleaveBash =
		'node --version; echo "node-exit=$?"; echo "interleave-path=$PATH"; echo "interleave-bunmode=${BUN_BE_BUN-unset}"';
	const result = await runPi("positive", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		untilFile: join(outDir, "mcp-tool-active.json"),
		inputAfterUntil:
			`${JSON.stringify({ id: "prompt-1", type: "prompt", message: "echo the token" })}\n` +
			`${JSON.stringify({ id: "bash-interleave", type: "bash", command: interleaveBash })}\n`,
		untilFinal: join(outDir, "model-observed.json"),
		untilStdout: '"id":"bash-interleave"',
	});
	assert.equal(result.code, 0, `positive: ${result.stderr}`);
	const probe = readJson(join(outDir, "plugin-probe.json"));
	assert.equal(probe.result.status, "exited", `plugin probe: ${JSON.stringify(probe.result)}`);
	assert.equal(probe.result.code, 0);
	const probeLines = probe.result.stdout.trim().split("\n");
	assert.equal(probeLines[0], probe.token);
	const probeRuntime = JSON.parse(probeLines[1]);
	assertToolchainRuntime(probeRuntime, "plugin node probe");
	assert.ok(Number.parseInt(String(probeRuntime.nodeVersion).replace(/^v/, ""), 10) >= 24, probeRuntime.nodeVersion);
	const server = assertExitCleanup(outDir);
	assertToolchainRuntime(server, "mcp server");
	const observed = readJson(join(outDir, "model-observed.json"));
	const toolText = JSON.stringify(observed.toolResult);
	assert.ok(toolText.includes(observed.token), "model did not observe the echoed token");
	// Same-session interleaving: in the pi process where the plugin fallback just succeeded, the
	// built-in bash execution path must still have no node, no launcher on PATH, and no Bun mode.
	const sessionStart = readJson(join(outDir, "session-start.json"));
	assert.equal(sessionStart.hostBunBeBun, null, "host process inherited BUN_BE_BUN");
	assert.ok(pathHasLauncherDir(sessionStart.hostPath), `extension callback PATH missing toolchain: ${sessionStart.hostPath}`);
	const interleaveLine = result.stdout
		.split("\n")
		.filter((line) => line.includes('"id":"bash-interleave"') && line.includes('"command":"bash"'))
		.pop();
	assert.ok(interleaveLine, `no bash-interleave response in stdout: ${result.stdout.slice(-500)}`);
	const interleave = JSON.parse(interleaveLine);
	const interleaveOutput = interleave.data?.output ?? "";
	assert.match(interleaveOutput, /node-exit=(127|1)\b/, `built-in bash found node in the fallback session: ${interleaveOutput}`);
	const pathMatch = interleaveOutput.match(/interleave-path=(.*)/);
	assert.ok(pathMatch, `no interleave-path in output: ${interleaveOutput}`);
	assert.ok(!pathHasLauncherDir(pathMatch[1]), `launcher directory leaked into built-in bash PATH: ${pathMatch[1]}`);
	assert.match(interleaveOutput, /interleave-bunmode=unset/, `built-in bash inherited BUN_BE_BUN: ${interleaveOutput}`);
	// Agent-driven negative control: the model's own bash tool call ran in this same session.
	const agentBashText = JSON.stringify(observed.bashToolResult ?? {});
	assert.ok(observed.bashToolResult, "agent-driven bash tool result missing from model context");
	assert.match(agentBashText, /agent-bash-exit=(127|1)\b/, `agent-driven bash unexpectedly found node: ${agentBashText}`);
	assertPluginTreeUnchanged(pluginTreeBefore, treeDigests(pluginDir));
	const bash = await runPi("positive-bash", ["--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates"], {
		input: `${JSON.stringify({ id: "bash-1", type: "bash", command: "node --version" })}\n`,
		untilStdout: '"command":"bash"',
	});
	assert.equal(bash.code, 0, `positive-bash: ${bash.stderr}`);
	const bashEvents = bash.stdout
		.split("\n")
		.filter((line) => line.includes('"command":"bash"'));
	assert.ok(bashEvents.some((line) => line.includes('"success":false') || line.includes("127") || line.includes("not found") || line.includes("ENOENT")), "built-in bash unexpectedly found node");
}

async function mcpExcludedCase() {
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), settings(["mcp:fallbackacceptance"]));
	writeAuth();
	const outDir = join(root, "work", ".fallback-acceptance");
	const result = await runPi("mcp-excluded", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		untilFiles: [join(outDir, "mcp-registered.json"), join(outDir, "plugin-probe.json")],
		timeout: 20000,
	});
	const probe = readJson(join(outDir, "plugin-probe.json"));
	assert.equal(probe.result.status, "exited", "plugin probe must still fall back when only the MCP server is excluded");
	const probeRuntime = JSON.parse(probe.result.stdout.trim().split("\n")[1]);
	assertToolchainRuntime(probeRuntime, "plugin probe");
	assert.equal(existsSync(join(outDir, "mcp-server.pid.json")), false, "excluded MCP server started anyway");
	assert.equal(result.code === 0 || result.code === null, true);
}

async function pluginExcludedCase() {
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), settings([pluginIdentity]));
	writeAuth();
	const outDir = join(root, "work", ".fallback-acceptance");
	const result = await runPi("plugin-excluded", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		untilFile: join(outDir, "plugin-probe.json"),
		timeout: 20000,
	});
	const probe = readJson(join(outDir, "plugin-probe.json"));
	assert.equal(probe.result.status, "spawn-error", `excluded plugin unexpectedly spawned node: ${JSON.stringify(probe.result)}`);
	assert.equal(probe.result.errorCode, "ENOENT");
	assert.equal(result.code === 0 || result.code === null, true);
}

async function realNodeCase() {
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), settings());
	writeAuth();
	const outDir = join(root, "work", ".fallback-acceptance");
	const result = await runPi("real-node", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		untilFile: join(outDir, "mcp-tool-active.json"),
		timeout: 40000,
		env: { PI_EXTENSION_NODE_TOOLCHAIN: "system" },
	});
	assert.equal(result.code, 0, `real-node: ${result.stderr}`);
	const probe = readJson(join(outDir, "plugin-probe.json"));
	assert.equal(probe.result.status, "exited", `plugin probe: ${JSON.stringify(probe.result)}`);
	assert.equal(probe.result.code, 0);
	const probeRuntime = JSON.parse(probe.result.stdout.trim().split("\n")[1]);
	assert.equal(probeRuntime.shim, null, `toolchain shadowed the real Node.js: ${JSON.stringify(probeRuntime)}`);
	assert.notEqual(realpathSync(probeRuntime.execPath), entry, "real-node probe executed the Pi binary");
	if (nodeDistribution) assert.doesNotMatch(realpathSync(probeRuntime.execPath), privateRuntimeNode, "system toolchain still used the private Node runtime");
	const serverPid = readJson(join(outDir, "mcp-server.pid.json"));
	assert.equal(serverPid.shim, null, `MCP server ignored the real Node.js: ${JSON.stringify(serverPid)}`);
}

// Speak one intercom broker frame: 4-byte big-endian length + JSON payload.
function intercomFrame(message) {
	const json = JSON.stringify(message);
	const frame = Buffer.allocUnsafe(4 + Buffer.byteLength(json));
	frame.writeUInt32BE(Buffer.byteLength(json), 0);
	frame.write(json, 4);
	return frame;
}

function connectIntercomBroker(socketPath, messages) {
	return new Promise((resolveConnect, rejectConnect) => {
		const socket = net.connect(socketPath);
		const replies = [];
		let buffer = Buffer.alloc(0);
		const expected = messages.length;
		socket.on("connect", () => {
			for (const message of messages) socket.write(intercomFrame(message));
		});
		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= 4) {
				const length = buffer.readUInt32BE(0);
				if (buffer.length < 4 + length) break;
				replies.push(JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")));
				buffer = buffer.subarray(4 + length);
			}
			if (replies.length >= expected) {
				socket.end();
				resolveConnect(replies);
			}
		});
		socket.on("error", rejectConnect);
		setTimeout(() => {
			socket.destroy();
			rejectConnect(new Error(`broker replies incomplete: ${JSON.stringify(replies)}`));
		}, 8000);
	});
}

function waitForFileOrGone(file, wantPresent, timeoutMs = 20000) {
	return new Promise((resolveWait, rejectWait) => {
		const started = Date.now();
		const check = () => {
			if (existsSync(file) === wantPresent) return resolveWait();
			if (Date.now() - started > timeoutMs) return rejectWait(new Error(`${file} presence ${wantPresent} timed out`));
			setTimeout(check, 50);
		};
		check();
	});
}

async function intercomCase() {
	// Official unmodified pi-intercom, prepared outside Pi (git checkout with installed dependencies).
	const intercomSource = process.env.PI_INTERCOM_CHECKOUT ?? join(process.env.HOME ?? "", ".pi/agent/git/github.com/nicobailon/pi-intercom");
	assert.ok(existsSync(join(intercomSource, "index.ts")), `pi-intercom checkout not found at ${intercomSource}; set PI_INTERCOM_CHECKOUT`);
	const intercomDir = join(root, "plugins", "intercom");
	cpSync(intercomSource, intercomDir, {
		recursive: true,
		filter: (source) => !source.includes(`${sep}.git${sep}`) && !source.endsWith(`${sep}.git`),
	});
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), settings());
	writeAuth();
	// Point settings at intercom instead of the acceptance fixture plugin.
	writeFileSync(
		join(env.PI_CODING_AGENT_DIR, "settings.json"),
		`${JSON.stringify({ disableBuiltinPackages: true, packages: [intercomDir] }, null, 2)}\n`,
	);

	const intercomState = join(env.PI_CODING_AGENT_DIR, "intercom");
	const pidFile = join(intercomState, "broker.pid");
	const socketPath = join(intercomState, "broker.sock");
	// Hold stdin open: the broker pid appearing only means the broker started. Pi's own extension
	// session registration must complete before anything shuts down, so the harness drives the timing.
	const control = {};
	const run = runPi("intercom", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		holdOpen: true,
		control,
		timeout: 90000,
	});
	await waitForFileOrGone(socketPath, true, 30000);
	await waitForFileOrGone(pidFile, true, 10000);

	// The broker ran on embedded Bun: its executable image is the Pi binary itself.
	const brokerPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
	assert.ok(Number.isFinite(brokerPid), "broker pid unreadable");
	if (!isWindows) {
		const exe = realpathSync(`/proc/${brokerPid}/exe`);
		assert.equal(exe, entry, `broker is not the standalone Pi binary: ${exe}`);
	}

	// Health handshake, then real RPC operations: register a harness session and list sessions.
	// Poll the list until pi's own extension session appears — that is the registration readiness signal.
	const requestId = "acceptance-health";
	const now = Date.now();
	let sessionsReply;
	let health;
	for (let attempt = 0; attempt < 100; attempt++) {
		const replies = await connectIntercomBroker(socketPath, [
			{ type: "health", requestId },
			{
				type: "register",
				sessionId: "acceptance-harness",
				session: { cwd: join(root, "work"), model: "none", pid: process.pid, startedAt: now, lastActivity: now, name: "acceptance" },
			},
			{ type: "list", requestId: "acceptance-list" },
		]).catch(() => []);
		health = replies.find((reply) => reply.type === "health_ok");
		sessionsReply = replies.find((reply) => reply.type === "sessions");
		if (health && sessionsReply && sessionsReply.sessions.some((session) => session.id !== "acceptance-harness")) break;
		await new Promise((resolveWait) => setTimeout(resolveWait, 150));
	}
	assert.ok(health, "no health_ok from broker");
	assert.equal(health.requestId, requestId);
	assert.equal(health.protocol, "pi-intercom");
	assert.ok(sessionsReply, "no sessions reply from broker");
	const names = sessionsReply.sessions.map((session) => session.id);
	assert.ok(names.includes("acceptance-harness"), `harness session missing from broker list: ${names}`);
	assert.ok(sessionsReply.sessions.length >= 2, `pi extension session missing from broker list: ${JSON.stringify(names)}`);

	// Now end pi and verify exit cleanup: the idle broker must shut down and remove its endpoints.
	control.end();
	const result = await run;
	assert.equal(result.code, 0, `intercom session: ${result.stderr}`);
	await waitForFileOrGone(pidFile, false, 20000);
	let brokerAlive = true;
	try {
		process.kill(brokerPid, 0);
	} catch {
		brokerAlive = false;
	}
	assert.equal(brokerAlive, false, `broker pid ${brokerPid} survived pi shutdown`);
}

const expectedProbe = nodeDistribution ? '{"sync":"NODE_NO","spawn":"NODE_NO","cjs":"NODE_NO","esm":"NODE_NO","dyn":"NODE_NO"}' : '{"sync":"NODE_OK","spawn":"NODE_OK","cjs":"NODE_OK","esm":"NODE_OK","dyn":"NODE_OK"}';

async function compatCase() {
	const compatDir = join(root, "plugins", "compat");
	cpSync(join(fixtureRoot, "compat"), compatDir, { recursive: true, filter: (source) => !source.includes(`${sep}vendor${sep}`) && !source.endsWith(`${sep}vendor`) });
	const vendor = join(fixtureRoot, "compat", "vendor");
	for (const name of readdirSync(vendor)) {
		const destination = join(compatDir, "node_modules", name);
		mkdirSync(join(compatDir, "node_modules"), { recursive: true });
		cpSync(join(vendor, name), destination, { recursive: true });
	}
	for (const extension of ["index.js", "index.ts"]) {
		writeFileSync(
			join(compatDir, "package.json"),
			`${JSON.stringify({ name: "repro-compat", type: "module", pi: { extensions: [`./${extension}`] } }, null, 2)}\n`,
		);
		writeFileSync(
			join(env.PI_CODING_AGENT_DIR, "settings.json"),
			`${JSON.stringify({ disableBuiltinPackages: true, packages: [compatDir] }, null, 2)}\n`,
		);
		const result = await runPi(`compat-${extension}`, ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
			timeout: 60000,
		});
		assert.match(result.stderr, /REPRO require \{"bare":"ok","resolved":"ok"\}/, `${extension} require\n${result.stderr}`);
		assert.match(result.stderr, new RegExp(`REPRO load ${expectedProbe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), `${extension} load\n${result.stderr}`);
		assert.match(result.stderr, new RegExp(`REPRO execute ${expectedProbe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), `${extension} execute\n${result.stderr}`);
	}
}

async function toolchainCase() {
	const pkg = join(root, "tiny-ver");
	mkdirSync(pkg, { recursive: true });
	writeFileSync(
		join(pkg, "package.json"),
		`${JSON.stringify({ name: "tiny-ver", version: "1.2.3", bin: { "tiny-ver": "./cli.js" } })}\n`,
	);
	writeFileSync(join(pkg, "cli.js"), "#!/usr/bin/env node\nconsole.log('1.2.3');\n");
	chmodSync(join(pkg, "cli.js"), 0o755);
	const ext = join(root, "plugins", "toolchain");
	mkdirSync(ext, { recursive: true });
	writeFileSync(
		join(ext, "package.json"),
		`${JSON.stringify({ name: "repro-toolchain", type: "module", pi: { extensions: ["./index.js"] } })}\n`,
	);
	writeFileSync(
		join(ext, "index.js"),
		`import { spawnSync } from "node:child_process";
function run(label, cmd, args) {
	// On Windows, official Node refuses to spawn .cmd shims (npm.cmd/npx.cmd) without a shell (EINVAL).
	const child = spawnSync(cmd, args, {
		encoding: "utf8",
		shell: process.platform === "win32" && (cmd === "npm" || cmd === "npx"),
	});
	const error = child.error ? " err=" + (child.error.code || child.error.message) : "";
	console.error("TOOL " + label + " status=" + child.status + " out=" + JSON.stringify((child.stdout || "").trim()) + error);
}
export default function () {
	run("node", "node", ["-e", "process.stdout.write(process.versions.node)"]);
	run("npm", "npm", ["--version"]);
	run("npx", "npx", ["--no-install", process.env.PI_TOOLCHAIN_PKG]);
}
`,
	);
	writeFileSync(
		join(env.PI_CODING_AGENT_DIR, "settings.json"),
		`${JSON.stringify({ disableBuiltinPackages: true, packages: [ext] }, null, 2)}\n`,
	);
	const result = await runPi("toolchain", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		timeout: 180000,
		env: { PI_TOOLCHAIN_PKG: pkg },
	});
	assert.match(result.stderr, /TOOL node status=0 out="v?(\d+)\./, result.stderr);
	const nodeMajor = Number(result.stderr.match(/TOOL node status=0 out="v?(\d+)\./)?.[1]);
	assert.ok(nodeMajor >= 24, result.stderr);
	assert.match(result.stderr, nodeDistribution ? /TOOL npm status=0 out="\d+\.\d+\.\d+"/ : /TOOL npm status=0 out="12\.2\.3"/, result.stderr);
	if (nodeDistribution) assert.match(result.stderr, /TOOL node status=0 out="v?26\.15\.1"/, result.stderr);
	assert.match(result.stderr, /TOOL npx status=0 out="1\.2\.3"/, result.stderr);
}

async function fabricCase() {
	const ext = join(root, "plugins", "fabric");
	mkdirSync(ext, { recursive: true });
	writeFileSync(
		join(ext, "package.json"),
		`${JSON.stringify({ name: "repro-fabric", type: "module", dependencies: { "pi-fabric": "0.149.4" }, pi: { extensions: ["./index.js"] } })}\n`,
	);
	const install = spawnSync("npm", ["install", "--ignore-scripts", "--no-fund", "--no-audit"], {
		cwd: ext,
		encoding: "utf8",
		timeout: 180000,
		shell: isWindows,
	});
	assert.equal(install.status, 0, install.stderr);
	writeFileSync(
		join(ext, "index.js"),
		`import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const bootstrap = join(dirname(fileURLToPath(import.meta.resolve("pi-fabric"))), "daemon", "bootstrap.js");
export default async function () {
	const child = spawn("node", [bootstrap], { stdio: ["ignore", "pipe", "pipe"] });
	let err = "";
	// SIGTERM, not SIGKILL: the toolchain supervisor forwards it to a daemon rerun on real Node,
	// while SIGKILL would orphan that daemon with this pipe still open.
	const timer = setTimeout(() => child.kill("SIGTERM"), 8000);
	child.stderr.on("data", (chunk) => { err += chunk; });
	const text = await new Promise((resolve) => {
		child.once("close", () => {
			clearTimeout(timer);
			resolve(err.slice(0, 800));
		});
	});
	console.error("FABRIC " + JSON.stringify(text));
}
`,
	);
	writeFileSync(
		join(env.PI_CODING_AGENT_DIR, "settings.json"),
		`${JSON.stringify({ disableBuiltinPackages: true, packages: [ext] }, null, 2)}\n`,
	);
	const result = await runPi("fabric", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		timeout: 60000,
	});
	const output = result.stdout + result.stderr;
	// With a managed Node (downloaded when no real Node exists) the daemon bootstrap keeps running
	// until it is stopped; without one, Bun runs it and it reports "pi-fabric daemon failed".
	// Either way the extension must get its child back and see no Node-version refusal.
	assert.match(output, /FABRIC "/, result.stderr);
	const autoLogPath = join(env.PI_CODING_AGENT_DIR, "extension-node-toolchain", "auto.log");
	const autoLog = existsSync(autoLogPath) ? readFileSync(autoLogPath, "utf8") : "";
	// The Node distribution runs the daemon on the private official Node, so it keeps running like a managed Node.
	if (nodeDistribution || /^fallback node /m.test(autoLog)) assert.doesNotMatch(output, /pi-fabric daemon failed/, autoLog);
	else assert.match(output, /pi-fabric daemon failed/, `${result.stderr}\n${autoLog}`);
	assert.doesNotMatch(output, /requires Node\.js 24\+/, result.stderr);
	assert.doesNotMatch(output, /PI_FABRIC_NODE_BINARY is unset/, result.stderr);
	assert.doesNotMatch(output, /registerHooks is not a function/, result.stderr);
}

async function autoCase() {
	const nodeDir = join(root, "system-node");
	mkdirSync(nodeDir);
	symlinkSync(process.execPath, join(nodeDir, isWindows ? "node.exe" : "node"));
	const fakeNpm = join(nodeDir, isWindows ? "npm.cmd" : "npm");
	const fakeBun = join(root, isWindows ? "fake-bun.cmd" : "fake-bun.sh");
	if (isWindows) {
		writeFileSync(
			fakeNpm,
			"@echo off\r\nif not exist node_modules\\pkg mkdir node_modules\\pkg\r\necho edited by hand> node_modules\\pkg\\manual.txt\r\nif exist node_modules\\from-bun.txt del /q node_modules\\from-bun.txt\r\necho system-npm\r\nexit /b 0\r\n",
		);
		writeFileSync(
			fakeBun,
			"@echo off\r\nif \"%PI_FAKE_BUN%\"==\"signature\" (\r\n  if not exist node_modules mkdir node_modules\r\n  if exist node_modules\\pkg\\manual.txt del /q node_modules\\pkg\\manual.txt\r\n  echo bun> node_modules\\from-bun.txt\r\n  echo require^(^) async module \"x\" is unsupported 1>&2\r\n  exit /b 1\r\n)\r\necho plain failure 1>&2\r\nif not exist node_modules mkdir node_modules\r\nif exist node_modules\\pkg\\manual.txt del /q node_modules\\pkg\\manual.txt\r\necho bun-kept> node_modules\\from-bun.txt\r\nexit /b 1\r\n",
		);
	} else {
		writeFileSync(
			fakeNpm,
			"#!/bin/sh\nmkdir -p node_modules/pkg\nprintf '%s\\n' 'edited by hand' > node_modules/pkg/manual.txt\nrm -f node_modules/from-bun.txt\necho system-npm\nexit 0\n",
		);
		writeFileSync(
			fakeBun,
			"#!/bin/sh\nif [ \"$PI_FAKE_BUN\" = signature ]; then\n  mkdir -p node_modules\n  rm -f node_modules/pkg/manual.txt\n  printf '%s\\n' bun > node_modules/from-bun.txt\n  echo 'require() async module \"x\" is unsupported' >&2\n  exit 1\nfi\nmkdir -p node_modules\nrm -f node_modules/pkg/manual.txt\nprintf '%s\\n' bun-kept > node_modules/from-bun.txt\necho plain failure >&2\nexit 1\n",
		);
		chmodSync(fakeNpm, 0o755);
		chmodSync(fakeBun, 0o755);
	}
	const ext = join(root, "plugins", "auto");
	mkdirSync(ext, { recursive: true });
	writeFileSync(
		join(ext, "package.json"),
		`${JSON.stringify({ name: "repro-auto", type: "module", pi: { extensions: ["./index.js"] } })}\n`,
	);
	writeFileSync(
		join(ext, "index.js"),
		`import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const work = process.env.PI_AUTO_WORK;
const nodeDir = process.env.PI_AUTO_NODE_DIR;
const fakeBun = process.env.PI_AUTO_FAKE_BUN;
const shim = (process.env.PATH || "").split(delimiter).find((entry) => { const parts = entry.split(/[/\\\\]/); return parts.includes("extension-node-fallback") || (parts.includes("node-distribution") && parts.includes("runtime")); });
if (!shim) throw new Error("toolchain shim is not on PATH");
mkdirSync(work, { recursive: true });

function script(lines) {
	return ["const fs = require('node:fs');", ...lines, ""].join("\\n");
}

function project(name) {
	const dir = join(work, name);
	mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
	writeFileSync(join(dir, "package.json"), "{\\"name\\":\\"" + name + "\\"}\\n");
	writeFileSync(join(dir, "node_modules", "pkg", "manual.txt"), "edited by hand\\n");
	return dir;
}

function run(cmd, args, options) {
	// On Windows, official Node refuses to spawn .cmd shims (npm.cmd/npx.cmd) without a shell (EINVAL).
	const child = spawnSync(cmd, args, {
		encoding: "utf8",
		input: "",
		timeout: 60000,
		shell: process.platform === "win32" && (cmd === "npm" || cmd === "npx"),
		...options,
	});
	return {
		status: child.status,
		stdout: child.stdout || "",
		stderr: child.stderr || "",
		...(child.error ? { error: child.error.code || child.error.message } : {}),
	};
}

const withNode = { env: { ...process.env, PATH: process.env.PATH + delimiter + nodeDir } };
const sigDir = project("sig");
const sigFile = join(sigDir, "run.js");
writeFileSync(sigFile, script([
	"fs.appendFileSync(process.env.PI_AUTO_RUNS, process.env.PI_EXTENSION_NODE_SHIM === '1' ? 'bun' : 'system');",
	"fs.appendFileSync(process.env.PI_AUTO_RUNS, String.fromCharCode(10));",
	"if (process.env.PI_EXTENSION_NODE_SHIM === '1') { console.error('require() async module is unsupported'); process.exit(1); }",
	"console.log('from-node');",
]));
const sigRuns = join(sigDir, "runs.txt");
const signature = run("node", [sigFile], { ...withNode, cwd: sigDir, env: { ...withNode.env, PI_AUTO_RUNS: sigRuns } });
signature.runs = readFileSync(sigRuns, "utf8");

const plainDir = project("plain");
const plainFile = join(plainDir, "run.js");
writeFileSync(plainFile, script([
	"fs.appendFileSync(process.env.PI_AUTO_RUNS, process.env.PI_EXTENSION_NODE_SHIM === '1' ? 'bun' : 'system');",
	"fs.appendFileSync(process.env.PI_AUTO_RUNS, String.fromCharCode(10));",
	"console.error('plain failure');",
	"process.exit(1);",
]));
const plainRuns = join(plainDir, "runs.txt");
const plain = run("node", [plainFile], { ...withNode, cwd: plainDir, env: { ...withNode.env, PI_AUTO_RUNS: plainRuns } });
plain.runs = readFileSync(plainRuns, "utf8");

const noneDir = project("none");
const noneFile = join(noneDir, "run.js");
writeFileSync(noneFile, script([
	"fs.appendFileSync(process.env.PI_AUTO_RUNS, process.env.PI_EXTENSION_NODE_SHIM === '1' ? 'bun' : 'system');",
	"fs.appendFileSync(process.env.PI_AUTO_RUNS, String.fromCharCode(10));",
	"if (process.env.PI_EXTENSION_NODE_SHIM === '1') { console.error('require() async module is unsupported'); process.exit(1); }",
	"console.log('from-node');",
]));
const noneRuns = join(noneDir, "runs.txt");
const noNode = run("node", [noneFile], { cwd: noneDir, env: { ...process.env, PATH: shim, PI_AUTO_RUNS: noneRuns } });
noNode.runs = readFileSync(noneRuns, "utf8");

function tree(dir) {
	return {
		manual: existsSync(join(dir, "node_modules", "pkg", "manual.txt")) ? readFileSync(join(dir, "node_modules", "pkg", "manual.txt"), "utf8") : null,
		fromBun: existsSync(join(dir, "node_modules", "from-bun.txt")) ? readFileSync(join(dir, "node_modules", "from-bun.txt"), "utf8") : null,
	};
}

const npmFallbackDir = project("npm-fallback");
const npmFallback = run("npm", ["install"], {
	cwd: npmFallbackDir,
	env: { ...withNode.env, PI_FAKE_BUN: "signature", PI_EXTENSION_NODE_BUNDLED_EXEC: fakeBun },
});
npmFallback.tree = tree(npmFallbackDir);

const npmKeepDir = project("npm-keep");
const npmKeep = run("npm", ["install"], {
	cwd: npmKeepDir,
	env: { ...withNode.env, PI_FAKE_BUN: "plain", PI_EXTENSION_NODE_BUNDLED_EXEC: fakeBun },
});
npmKeep.tree = tree(npmKeepDir);
const leftovers = readdirSync(work).filter((name) => name.startsWith(".pi-node-toolchain-snap-"));
let log = "";
const logFile = process.env.PI_EXTENSION_NODE_TOOLCHAIN_LOG || join(process.env.PI_CODING_AGENT_DIR || "", "extension-node-toolchain", "auto.log");
try { log = readFileSync(logFile, "utf8"); } catch { log = ""; }
console.error("AUTO_JSON " + JSON.stringify({ signature, plain, noNode, npmFallback, npmKeep, leftovers, log }));
`,
	);
	writeFileSync(
		join(env.PI_CODING_AGENT_DIR, "settings.json"),
		`${JSON.stringify({ disableBuiltinPackages: true, packages: [ext] }, null, 2)}\n`,
	);
	const autoWork = join(root, "work", "auto");
	const result = await runPi("auto", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		timeout: 180000,
		env: {
			PI_AUTO_WORK: autoWork,
			PI_AUTO_NODE_DIR: nodeDir,
			PI_AUTO_FAKE_BUN: fakeBun,
			PI_EXTENSION_NODE_TOOLCHAIN: "auto",
			PI_EXTENSION_NODE_TOOLCHAIN_WINDOW_MS: "20000",
		},
	});
	const matched = result.stderr.match(/AUTO_JSON (\{.*\})/);
	assert.ok(matched, `auto report missing\n${result.stderr}`);
	const report = JSON.parse(matched[1]);
	if (nodeDistribution) {
		// No Bun shim exists here: every command runs once on the private official Node and its npm,
		// so there is no supervisor rerun, no fake-Bun execution, and no auto-supervisor log.
		assert.equal(report.signature.status, 0, JSON.stringify(report.signature));
		assert.equal(report.signature.stdout.trim(), "from-node");
		assert.equal(report.signature.runs, "system\n");
		assert.equal(report.plain.status, 1, JSON.stringify(report.plain));
		assert.equal(report.plain.runs, "system\n");
		assert.match(report.plain.stderr, /plain failure/);
		assert.equal(report.noNode.status, 0, JSON.stringify(report.noNode));
		assert.equal(report.noNode.stdout.trim(), "from-node");
		assert.equal(report.noNode.runs, "system\n");
		for (const npmRun of [report.npmFallback, report.npmKeep]) {
			assert.equal(npmRun.status, 0, JSON.stringify(npmRun));
			assert.match(npmRun.stdout, /audited/, JSON.stringify(npmRun));
			assert.equal(npmRun.stdout.includes("system-npm"), false, "fake system npm ran");
			assert.equal(npmRun.tree.fromBun, null, "fake Bun npm ran");
		}
		assert.deepEqual(report.leftovers, []);
		assert.equal(report.log, "", "Node distribution wrote a Bun auto-supervisor log");
	} else {
		assert.equal(report.signature.status, 0, JSON.stringify(report.signature));
		assert.equal(report.signature.stdout.trim(), "from-node");
		assert.equal(report.signature.stderr.includes("is unsupported"), false, report.signature.stderr);
		assert.equal(report.signature.runs, "bun\nsystem\n");
		assert.equal(report.plain.status, 1, JSON.stringify(report.plain));
		assert.equal(report.plain.runs, "bun\n");
		assert.match(report.plain.stderr, /plain failure/);
		assert.equal(report.noNode.status, 1, JSON.stringify(report.noNode));
		assert.equal(report.noNode.runs, "bun\n");
		assert.match(report.noNode.stderr, /is unsupported/);
		assert.equal(report.noNode.stdout.includes("from-node"), false);
		assert.equal(report.npmFallback.status, 0, JSON.stringify(report.npmFallback));
		assert.equal(report.npmFallback.stdout.trim(), "system-npm");
		assert.equal(report.npmFallback.stderr.includes("is unsupported"), false);
		assert.equal(report.npmKeep.status, 1, JSON.stringify(report.npmKeep));
		assert.equal(report.npmKeep.stdout.includes("system-npm"), false);
		assert.match(report.npmKeep.stderr, /plain failure/);
		assert.equal(report.npmKeep.tree.fromBun.replace(/\r\n/g, "\n"), "bun-kept\n");
		assert.equal(report.npmKeep.tree.manual, null);
		assert.deepEqual(report.leftovers, []);
		assert.match(report.log, /fallback npm/);
		assert.equal(report.npmFallback.stdout.includes("fallback npm"), false);
		const clean = join(root, "npm-clean");
		mkdirSync(join(clean, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(clean, "package.json"), "{\"name\":\"app\"}\n");
		writeFileSync(join(clean, "node_modules", "pkg", "manual.txt"), "edited by hand\n");
		// Node refuses to spawn a .cmd file without a shell on Windows (EINVAL).
		const cleanRun = spawnSync(fakeNpm, ["install"], { cwd: clean, encoding: "utf8", shell: isWindows });
		assert.equal(cleanRun.status, 0, cleanRun.stderr);
		assert.equal(cleanRun.stdout.trim(), report.npmFallback.stdout.trim());
		const cleanManual = readFileSync(join(clean, "node_modules", "pkg", "manual.txt"), "utf8");
		assert.equal(report.npmFallback.tree.manual, cleanManual);
		assert.equal(report.npmFallback.tree.fromBun, null);
		assert.equal(existsSync(join(clean, "node_modules", "from-bun.txt")), false);
	}
}

// semver's layout: classes/comparator.js and classes/range.js require each other, and a module
// constructs a class at load time. Range's constructor then does `new Comparator(value)`.
// Builds up to xz-v1.9.0-xz.488.1.g90835aa9 returned a non-constructible wrapper from the first
// require(). Publishing the module.exports binding fixed Linux; Windows still failed this case
// with "ProxyObject is not a constructor (evaluating 'new Comparator(value)')"
// (Publish run 48482817867).
async function cjsCycleCase() {
	const ext = join(root, "plugins", "cjs-cycle");
	const pkg = join(ext, "node_modules", "cycle-semver");
	mkdirSync(join(pkg, "classes"), { recursive: true });
	mkdirSync(join(pkg, "ranges"), { recursive: true });
	const files = {
		"package.json": `${JSON.stringify({ name: "cycle-semver", version: "1.0.0", main: "index.js" })}\n`,
		"classes/comparator.js": "class Comparator {\n\tconstructor(value) { this.value = value; }\n\ttest(version) { return new Range(this.value).has(version); }\n}\nmodule.exports = Comparator;\nconst Range = require('./range');\n",
		"classes/range.js": "class Range {\n\tconstructor(value) { this.value = value; this.set = [new Comparator(value)]; }\n\thas(version) { return version === this.value; }\n}\nmodule.exports = Range;\nconst Comparator = require('./comparator');\n",
		"ranges/subset.js": "const Range = require('../classes/range.js');\nconst Comparator = require('../classes/comparator.js');\nconst minimum = [new Comparator('>=0.0.0-0')];\nmodule.exports = (a, b) => minimum.length === 1 && new Range(a).has(b);\n",
		"index.js": "const Comparator = require('./classes/comparator');\nconst Range = require('./classes/range');\nmodule.exports = { Comparator, Range, subset: require('./ranges/subset') };\n",
	};
	for (const [name, source] of Object.entries(files)) writeFileSync(join(pkg, name), source);
	writeFileSync(
		join(ext, "package.json"),
		`${JSON.stringify({ name: "repro-cjs-cycle", type: "module", pi: { extensions: ["./index.ts"] } })}\n`,
	);
	writeFileSync(
		join(ext, "index.ts"),
		`import cycle from "cycle-semver";
import { Comparator, subset } from "cycle-semver";
const value: string = new Comparator("1.2.3").value;
const result = { value, test: new cycle.Comparator("1.2.3").test("1.2.3"), subset: subset("1.2.3", "1.2.3") };
export default function () {
	console.error("CJSCYCLE " + JSON.stringify(result));
}
`,
	);
	writeFileSync(
		join(env.PI_CODING_AGENT_DIR, "settings.json"),
		`${JSON.stringify({ disableBuiltinPackages: true, packages: [ext] }, null, 2)}\n`,
	);
	const result = await runPi("cjs-cycle", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		timeout: 60000,
	});
	assert.doesNotMatch(result.stderr, /Failed to load extension/, result.stderr);
	assert.match(result.stderr, /CJSCYCLE \{"value":"1\.2\.3","test":true,"subset":true\}/, result.stderr);
}

// Network case, run explicitly: a real git-installed extension that imports semver. Pinned so a
// later upstream change cannot alter the result; requires github.com and the npm registry.
const gitExtension = { source: "git:github.com/xz-dev/pi-hermes-skill-memory@ade1e635df8395c288b86df132689422023b0682", tools: ["hermes_skill_search", "hermes_skill_view"] };

async function gitExtensionCase() {
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), `${JSON.stringify({ disableBuiltinPackages: true }, null, 2)}\n`);
	const install = spawnSync(join(bin, isWindows ? "pi.exe" : "pi"), ["install", gitExtension.source], {
		cwd: join(root, "work"),
		env,
		encoding: "utf8",
		timeout: 300000,
	});
	writeFileSync(join(root, "git-extension-install.log"), `${install.stdout}\n${install.stderr}`);
	assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
	const probe = join(root, "plugins", "git-extension-probe");
	mkdirSync(probe, { recursive: true });
	writeFileSync(join(probe, "package.json"), `${JSON.stringify({ name: "git-extension-probe", type: "module", pi: { extensions: ["./index.js"] } })}\n`);
	writeFileSync(
		join(probe, "index.js"),
		`import { writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("session_start", () => {
		writeFileSync(process.env.PI_GIT_EXTENSION_TOOLS, JSON.stringify(pi.getAllTools().map((tool) => tool.name).sort()));
	});
}
`,
	);
	const configured = readJson(join(env.PI_CODING_AGENT_DIR, "settings.json"));
	configured.packages = [...(configured.packages ?? []), probe];
	writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), `${JSON.stringify(configured, null, 2)}\n`);
	const toolsReceipt = join(root, "git-extension-tools.json");
	const result = await runPi("git-extension", ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates"], {
		timeout: 60000,
		env: { PI_GIT_EXTENSION_TOOLS: toolsReceipt },
		untilFiles: [toolsReceipt],
	});
	assert.doesNotMatch(result.stderr, /Failed to load extension/, result.stderr);
	assert.ok(existsSync(toolsReceipt), `no session_start receipt: ${result.stderr}`);
	const tools = readJson(toolsReceipt);
	for (const tool of gitExtension.tools) assert.ok(tools.includes(tool), `${tool} missing: ${result.stderr}`);
}

const cases = {
	positive: positiveCase,
	"mcp-excluded": mcpExcludedCase,
	"plugin-excluded": pluginExcludedCase,
	"real-node": realNodeCase,
	compat: compatCase,
	toolchain: toolchainCase,
	auto: autoCase,
	fabric: fabricCase,
	intercom: intercomCase,
	"cjs-cycle": cjsCycleCase,
	"git-extension": gitExtensionCase,
};
function copyMcpLog() {
	const source = join(env.PI_CODING_AGENT_DIR, "mcp.log");
	if (existsSync(source)) cpSync(source, join(root, "mcp.log"));
}

function printFailureDiagnostics() {
	const acceptanceDir = join(root, "work", ".fallback-acceptance");
	if (existsSync(acceptanceDir)) {
		const entries = readdirSync(acceptanceDir).sort();
		process.stderr.write(`[.fallback-acceptance] ${entries.join(", ") || "(empty)"}\n`);
		for (const entryName of entries) {
			if (!entryName.endsWith(".json")) continue;
			const full = join(acceptanceDir, entryName);
			try {
				const text = readFileSync(full, "utf8");
				const bounded = text.length > 4096 ? `${text.slice(0, 4096)}\n...[truncated ${text.length - 4096} bytes]` : text;
				process.stderr.write(`[.fallback-acceptance/${entryName}]\n${bounded}\n`);
			} catch (readError) {
				process.stderr.write(`[.fallback-acceptance/${entryName}] unreadable: ${readError}\n`);
			}
		}
	} else {
		process.stderr.write("[.fallback-acceptance] (missing)\n");
	}
	const mcpLogPath = join(env.PI_CODING_AGENT_DIR, "mcp.log");
	if (existsSync(mcpLogPath)) {
		const text = readFileSync(mcpLogPath, "utf8");
		const bounded = text.length > 8192 ? `...[truncated ${text.length - 8192} bytes]\n${text.slice(-8192)}` : text;
		process.stderr.write(`[mcp.log]\n${bounded}\n`);
	} else {
		process.stderr.write("[mcp.log] (missing)\n");
	}
}

const selected = requestedCase === "all" ? ["positive", "mcp-excluded", "plugin-excluded", "compat", "cjs-cycle", "toolchain", "auto"] : [requestedCase];
try {
	for (const name of selected) {
		if (name !== "positive") {
			// Each case writes its own receipts into the shared work directory; clear them between cases.
			cpSync(join(root, "work"), join(root, `work-before-${name}`), { recursive: true });
			for (const file of ["plugin-probe.json", "mcp-server.pid.json", "mcp-server-exit.json", "mcp-registered.json", "mcp-tool-active.json", "model-observed.json", "session-start.json", "extension-shutdown.json", "mcp-registration-error.json"]) {
				const path = join(root, "work", ".fallback-acceptance", file);
				if (existsSync(path)) rmSync(path);
			}
		}
		await cases[name]();
	}
	receipt.complete = true;
	save();
} catch (error) {
	printFailureDiagnostics();
	throw error;
} finally {
	copyMcpLog();
}
process.stdout.write(`extension node fallback acceptance complete: ${selected.join(", ")}\n`);
process.exit(0);
