// Entry for the private Node distribution. The runtime and app remain usable without a cache.
// Run only inside the owned process. The normal CLI shares this bootstrap module in the split bundle.
import "./dist/cli-bootstrap.js";
import {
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
import { constants, enableCompileCache, flushCompileCache, getCompileCacheDir } from "node:module";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { cachedDataVersionTag } from "node:v8";
import { applyAgentDirArg } from "./dist/cli/agent-dir-arg.js";
import { getAgentDir } from "./dist/config.js";
import { isolatePrivateNode, privateNodeRuntimeDirKey } from "./dist/core/private-node-env.js";

const app = resolve(import.meta.dirname, "../..");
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
const cache = join(resolve(getAgentDir()), "cache");
const root = join(cache, "node");
const lease = { realpath: false, stale: 10000, update: 3000 };
const build = readFileSync(join(app, "build-id"), "utf8");
const version = JSON.parse(readFileSync(join(app, "package.json"), "utf8")).version;
const key = `${version}-${build}-${process.platform}-${process.arch}-${process.version}-${cachedDataVersionTag()}`;
const target = join(root, key);
const v8 = join(target, "v8");
const pending = join(target, "pending");
const ready = join(target, "ready");

function matchesKey(path) {
	return lstatSync(path, { throwIfNoEntry: false })?.isFile() && readFileSync(path, "utf8") === key;
}

function publishCache() {
	if (!matchesKey(pending)) return;
	const dir = getCompileCacheDir();
	if (!dir || dirname(dir) !== v8 || !lstatSync(dir).isDirectory()) return;
	// Node silently ignores write failures. Only publish after it has persisted a real entry.
	flushCompileCache();
	for (const file of readdirSync(dir, { withFileTypes: true })) {
		if (!file.isFile()) continue;
		const stat = lstatSync(join(dir, file.name), { throwIfNoEntry: false });
		if (stat?.isFile() && stat.size > 0) {
			renameSync(pending, ready);
			return;
		}
	}
}

async function attachCache() {
	const { default: lockfile } = await import("proper-lockfile");
	for (const dir of [cache, root]) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (!lstatSync(dir).isDirectory()) return;
	}
	const pid = join(target, `pid-${process.pid}`);
	let lost = false;
	const release = await lockfile.lock(target, {
		...lease,
		retries: { retries: 5, minTimeout: 10, maxTimeout: 80 },
		onCompromised: () => {
			lost = true;
		},
	});
	let filling = false;
	try {
		const current = lstatSync(target, { throwIfNoEntry: false });
		if (lost || (current && !current.isDirectory())) return;
		const usable = current && lstatSync(v8, { throwIfNoEntry: false })?.isDirectory();
		filling = !usable || !matchesKey(ready);
		if (filling && !(usable && matchesKey(pending))) {
			if (hasLivePin(target)) return;
			const staging = mkdtempSync(join(root, `.prepare-${key}-`));
			try {
				mkdirSync(join(staging, "v8"), { mode: 0o700 });
				writeFileSync(join(staging, "pending"), key);
				if (current) {
					const invalid = join(staging, "invalid");
					renameSync(target, invalid);
					rmSync(invalid, { recursive: true, force: true });
				}
				renameSync(staging, target);
			} finally {
				rmSync(staging, { recursive: true, force: true });
			}
		}
		// Publish the pin under the cleanup lease, then release the lease before loading user code.
		writeFileSync(pid, "", { flag: "wx", mode: 0o600 });
		process.once("exit", (code) => {
			try {
				if (code === 0 && filling && !lost) publishCache();
			} catch {
				// Another exit can win the rename. An unwritable cache must not break shutdown.
			}
			try {
				rmSync(pid, { force: true });
			} catch {
				// Cleanup ignores dead PIDs if the directory became read-only.
			}
		});
	} finally {
		if (!lost) await release();
	}
	if (lost) return;
	// Node 22 takes a directory string. Newer runtimes can override ambient read-only mode locally.
	const result = enableCompileCache(process.versions.node.startsWith("22.") ? v8 : { directory: v8, readOnly: false });
	const { ENABLED, ALREADY_ENABLED } = constants.compileCacheStatus;
	if ((result.status !== ENABLED && result.status !== ALREADY_ENABLED) || result.directory !== v8) {
		filling = false;
		throw new Error(result.message ?? "Compile cache unavailable");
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
	if (!lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
		console.log("Removed 0 Node cache(s)");
		return;
	}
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
			if (
				lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
				["ready", "pending"].some((name) => lstatSync(join(dir, name), { throwIfNoEntry: false })?.isFile())
			) {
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
		const extensions = join(cache, "extensions");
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
		await attachCache();
	} catch (error) {
		if (interactive) console.error(`Pi: continuing without prewarm: ${error.message}`);
	}
}

// A nested Pi may have inherited the extension's PATH. Restore the shell's search order first.
process.env.PATH = (process.env.PATH ?? "").split(delimiter).filter((entry) => entry !== privateBin).join(delimiter);
await import("./dist/cli.js");
