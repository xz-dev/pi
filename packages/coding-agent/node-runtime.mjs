// Entry for the private Node distribution. The runtime and app remain usable without a cache.
// Run only inside the owned process. The normal CLI shares this bootstrap module in the split bundle.
import "./dist/cli-bootstrap.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { enableCompileCache } from "node:module";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cachedDataVersionTag } from "node:v8";
import { applyAgentDirArg } from "./dist/cli/agent-dir-arg.js";
import { getAgentDir } from "./dist/config.js";
import { isolatePrivateNode, privateNodeOptions, privateNodeRuntimeDirKey } from "./dist/core/private-node-env.js";

const app = resolve(import.meta.dirname, "../..");
const cli = join(app, "dist/bundle/cli.js");
const runtimeEnv = process.env[privateNodeRuntimeDirKey]?.trim();
const privateRuntime = runtimeEnv && isAbsolute(runtimeEnv) ? resolve(runtimeEnv) : resolve(app, "../runtime");
const privateBin = process.platform === "win32" ? privateRuntime : join(privateRuntime, "bin");
isolatePrivateNode(privateBin);
if (process.platform === "win32") {
	for (const tool of ["npm.cmd", "npx.cmd", "corepack.cmd"]) {
		if (!lstatSync(join(privateBin, tool)).isFile()) {
			throw new Error(`pi: missing private ${tool} in bundled runtime`);
		}
	}
} else {
	// The official npm, npx and Corepack commands are symlinks into this runtime, never to a host install.
	const runtimeModules = `${realpathSync(join(privateRuntime, "lib/node_modules"))}/`;
	for (const tool of ["npm", "npx", "corepack"]) {
		if (!realpathSync(join(privateBin, tool)).startsWith(runtimeModules)) {
			throw new Error(`pi: private ${tool} points outside the bundled runtime`);
		}
	}
}
const profile = applyAgentDirArg(process.argv.slice(2));
const args = profile.kind === "ok" ? profile.args : [];
const clean = args[0] === "update" && args.includes("--clean");
const interactive =
	process.stderr.isTTY &&
	process.stdin.isTTY &&
	!args.some((arg) => ["--mode", "--print", "-p"].includes(arg) || arg.startsWith("--mode="));
const agent = resolve(getAgentDir());
const root = join(agent, "cache/node");
const lease = { realpath: false, stale: 10000, update: 3000 };
const build = readFileSync(join(app, "build-id"), "utf8");
const version = JSON.parse(readFileSync(join(app, "package.json"), "utf8")).version;
const key = `${version}-${build}-${process.platform}-${process.arch}-${process.version}-${cachedDataVersionTag()}`;
const target = join(root, key);

function ready(dir) {
	try {
		return (
			lstatSync(dir).isDirectory() &&
			lstatSync(join(dir, "v8")).isDirectory() &&
			lstatSync(join(dir, "ready")).isFile() &&
			readFileSync(join(dir, "ready"), "utf8") === key
		);
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}

function progress(message, started) {
	if (interactive) process.stderr.write(`\r\x1b[2KPi: ${message} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

async function prepare() {
	const { default: lockfile } = await import("proper-lockfile");
	const start = Date.now();
	mkdirSync(root, { recursive: true, mode: 0o700 });
	let release;
	let lost = false;
	while (!ready(target)) {
		try {
			release = await lockfile.lock(target, {
				...lease,
				onCompromised: () => {
					lost = true;
				},
			});
			break;
		} catch (error) {
			if (error.code !== "ELOCKED") throw error;
			progress("Waiting for another Pi instance to finish compilation", start);
			await delay(250);
		}
	}
	if (!release) return;
	let staging;
	let timer;
	try {
		if (ready(target) || hasLivePin(target)) return;
		staging = mkdtempSync(join(root, `.prepare-${key}-`));
		const message = existsSync(target) ? "Rebuilding runtime cache" : "Preparing V8 compile cache";
		progress(message, start);
		timer = setInterval(() => progress(message, start), 200);
		// Train only Pi's core, never the caller's project, models, startup hooks or extensions.
		const home = join(staging, "home");
		mkdirSync(home);
		const child = spawn(
			process.execPath,
			[
				cli,
				"--mode",
				"rpc",
				"--no-session",
				"-ne",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--no-context-files",
			],
			{
				cwd: home,
				stdio: "ignore",
				timeout: 30000,
				env: {
					HOME: home,
					...(process.platform === "win32"
						? {
								USERPROFILE: home,
								SYSTEMROOT: process.env.SYSTEMROOT ?? "C:\\Windows",
								WINDIR: process.env.WINDIR ?? "C:\\Windows",
								COMSPEC: process.env.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe",
							}
						: { PATH: "/usr/bin:/bin" }),
					PI_CODING_AGENT_DIR: join(home, "agent"),
					PI_SKIP_VERSION_CHECK: "1",
					PI_OFFLINE: "1",
					NODE_OPTIONS: privateNodeOptions,
					NODE_COMPILE_CACHE: join(staging, "v8"),
				},
			},
		);
		const [code] = await once(child, "close");
		if (code !== 0 || !existsSync(join(staging, "v8"))) throw new Error(`Core compilation failed (${code})`);
		if (lost || ready(target) || hasLivePin(target)) return;
		rmSync(home, { recursive: true, force: true });
		writeFileSync(join(staging, "ready"), key);
		if (existsSync(target)) {
			const invalid = join(staging, "invalid");
			renameSync(target, invalid);
			rmSync(invalid, { recursive: true, force: true });
		}
		renameSync(staging, target);
		staging = undefined;
	} finally {
		clearInterval(timer);
		if (staging) rmSync(staging, { recursive: true, force: true });
		if (!lost) await release();
	}
}

function directories(dir) {
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
	return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
}

function hasLivePin(dir) {
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
	return readdirSync(dir).some((name) => {
		if (!/^pid-\d+$/.test(name)) return false;
		try {
			process.kill(Number(name.slice(4)), 0);
			return true;
		} catch (error) {
			return error.code !== "ESRCH";
		}
	});
}

async function cleanCaches() {
	const { default: lockfile } = await import("proper-lockfile");
	let removed = 0;
	let busy = false;
	const stagesByKey = new Map();
	for (const { name } of directories(root)) {
		const staging = /^\.prepare-(.+)-[a-zA-Z0-9]{6}$/.exec(name);
		const id = staging ? staging[1] : name.replace(/\.lock$/, "");
		if (!new RegExp(`^\\d+\\.\\d+\\.\\d+[\\w.-]*-[0-9a-f]{16}-${process.platform}-${process.arch}-v[\\d.]+-\\d+$`).test(id)) continue;
		if (!stagesByKey.has(id)) stagesByKey.set(id, []);
		if (staging) stagesByKey.get(id).push(join(root, name));
	}
	for (const [id, stages] of stagesByKey) {
		const dir = join(root, id);
		let release;
		try {
			release = await lockfile.lock(dir, lease);
		} catch (error) {
			if (error.code !== "ELOCKED") throw error;
			busy = true;
			continue;
		}
		try {
			if (hasLivePin(dir)) {
				busy = true;
				continue;
			}
			if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && existsSync(join(dir, "ready"))) {
				rmSync(dir, { recursive: true, force: true });
				removed++;
			}
			for (const path of stages) {
				const stat = lstatSync(path, { throwIfNoEntry: false });
				if (stat?.isDirectory() && Date.now() - stat.mtimeMs > lease.stale) {
					rmSync(path, { recursive: true, force: true });
					removed++;
				}
			}
		} finally {
			await release();
		}
	}
	// Several Pi builds can share the same Node and jiti transforms.
	if (!busy) {
		const extensions = join(agent, "cache/extensions");
		for (const { name } of directories(extensions)) {
			if (!/^node-\d+\.\d+\.\d+$/.test(name)) continue;
			const dir = join(extensions, name);
			for (const entry of directories(dir)) {
				if (!/^jiti-v\d+$/.test(entry.name)) continue;
				rmSync(join(dir, entry.name), { recursive: true, force: true });
				removed++;
			}
		}
	}
	console.log(`Removed ${removed} Node cache(s)`);
}

if (clean) {
	// Leave invalid combinations to the CLI without mutating any cache.
	if (args.length === 2) await cleanCaches();
} else if (profile.kind === "ok" && !args.some((arg) => ["--help", "-h", "--version", "-v"].includes(arg))) {
	try {
		let usable = ready(target);
		if (!usable) {
			try {
				await prepare();
				usable = ready(target);
			} finally {
				if (interactive) process.stderr.write("\r\x1b[2K");
			}
		}
		if (usable) {
			const pid = join(target, `pid-${process.pid}`);
			writeFileSync(pid, "", { flag: "wx", mode: 0o600 });
			process.once("exit", () => rmSync(pid, { force: true }));
			enableCompileCache(join(target, "v8"));
		}
	} catch (error) {
		if (interactive) console.error(`Pi: continuing without prewarm: ${error.message}`);
	}
}

// A nested Pi may have inherited the extension's PATH. Restore the shell's search order first.
process.env.PATH = (process.env.PATH ?? "").split(delimiter).filter((entry) => entry !== privateBin).join(delimiter);
await import("./dist/cli.js");
