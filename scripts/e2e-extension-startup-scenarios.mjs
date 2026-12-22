/** E1–E7 scenarios for the release binary. The 34-extension sample is not here. */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { median, withinRelativeLimit } from "./lib/extension-startup-evidence.mjs";

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function tarball(dir) {
	const archive = join(dir, "package.tgz");
	const tar = spawnSync("tar", ["-czf", archive, "-C", dir, "package"], { encoding: "utf8" });
	if (tar.status !== 0) throw new Error(tar.stderr);
	return readFileSync(archive);
}

function writePackage(dir, manifest, files) {
	mkdirSync(join(dir, "package"), { recursive: true });
	writeFileSync(join(dir, "package", "package.json"), JSON.stringify(manifest));
	for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, "package", name), body);
	return tarball(dir);
}

export async function runStartupScenarios(ctx) {
	const { run, startup, root, receipt, save, bundleLine, assertFastBundle } = ctx;
	const nodeDistribution = ctx.nodeDistribution === true;
	ctx.nodeDistribution = ctx.nodeDistribution;
	// Node distribution: extensions load through jiti with a prewarmed on-disk transform cache.
	ctx.preparedLine = (lines) => ctx.nodeDistribution
		? lines.find((line) => line.choice === "jiti" && line.builds === 0 && line.fallbacks === 0)
		: lines.find((line) => line.choice === "bundle");
	ctx.warmLine = (line) => ctx.nodeDistribution ? Boolean(line && line.choice === "jiti" && line.jitiTransforms === 0 && line.fallbacks === 0) : Boolean(line?.hit);
	ctx.preparedArtifacts = (lines) => {
		if (!ctx.nodeDistribution) return [lines.find((line) => line.choice === "bundle")?.actual];
		const dir = join(ctx.env.PI_CODING_AGENT_DIR, "cache", "extensions");
		const files = [];
		const walk = (d) => { if (!existsSync(d)) return; for (const name of readdirSync(d)) { const f = join(d, name); if (statSync(f).isDirectory()) walk(f); else files.push(f); } };
		walk(dir);
		return files.sort();
	};
	ctx.artifactStamp = (files) => files.map((f) => f + ":" + statSync(f).mtimeMs).join("|");
	const registry = await startRegistry(root);
	const git = await startGit(root, registry.base);
	try {
		const from = process.env.E2E_FROM ?? "e1";
		if (from <= "e1") await scenarioE1(ctx, registry, git);
		if (from <= "e3") await scenarioE3(ctx, registry, git);
		if (from <= "e4") await scenarioE4(ctx);
		if (from <= "e5") await scenarioE5(ctx);
		if (from <= "e6") await scenarioE6(ctx);
		if (from <= "e7") await scenarioE7Ratio(ctx);
	} finally {
		registry.close();
		git.close();
	}
	save();
}

export async function startRegistry(root) {
	const packs = {};
	const ext = `import { value } from "startup-dep";
import { appendFileSync } from "node:fs";
if (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, value + "\\n");
export default function () { return value; }
`;
	packs["startup-dep@1.0.0"] = writePackage(join(root, "reg", "dep1"), {
		name: "startup-dep", version: "1.0.0", type: "module",
	}, { "index.js": 'export const value = "v1";\n' });
	packs["startup-dep@1.1.0"] = writePackage(join(root, "reg", "dep2"), {
		name: "startup-dep", version: "1.1.0", type: "module",
	}, { "index.js": 'export const value = "v2";\n' });
	packs["startup-ext@1.0.0"] = writePackage(join(root, "reg", "ext"), {
		name: "startup-ext", version: "1.0.0", type: "module",
		dependencies: { "startup-dep": "^1.0.0" },
		pi: { extensions: ["./index.ts"] },
	}, { "index.ts": ext });
	const statePath = join(root, "reg", "latest-dep");
	writeFileSync(statePath, "1.0.0");
	for (const [key, bytes] of Object.entries(packs)) writeFileSync(join(root, "reg", `${key}.tgz`), bytes);
	const serverScript = join(root, "reg", "server.py");
	writeFileSync(serverScript, `import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
root = Path(${JSON.stringify(join(root, "reg"))})
def packument(name):
    if name == "startup-dep":
        latest = (root / "latest-dep").read_text().strip()
        versions = ["1.0.0", "1.1.0"]
    elif name == "startup-ext":
        latest = "1.0.0"
        versions = ["1.0.0"]
    else:
        return None
    base = "http://127.0.0.1:%d" % PORT
    out = {}
    for version in versions:
        blob = (root / f"{name}@{version}.tgz").read_bytes()
        deps = {"startup-dep": "^1.0.0"} if name == "startup-ext" else {}
        out[version] = {"name": name, "version": version, "dependencies": deps, "dist": {
            "tarball": f"{base}/{name}/-/{name}-{version}.tgz",
            "shasum": __import__("hashlib").sha1(blob).hexdigest(),
        }}
    return {"name": name, "dist-tags": {"latest": latest}, "versions": out}
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        parts = self.path.split("?")[0].strip("/").split("/")
        name = parts[0] if parts else ""
        if len(parts) == 1:
            body = packument(name)
            if body is None:
                self.send_response(404); self.end_headers(); return
            raw = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers(); self.wfile.write(raw); return
        if len(parts) == 3 and parts[1] == "-":
            version = parts[2].removeprefix(name + "-").removesuffix(".tgz")
            blob = (root / f"{name}@{version}.tgz").read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(blob)))
            self.end_headers(); self.wfile.write(blob); return
        self.send_response(404); self.end_headers()
    def log_message(self, fmt, *args):
        return
PORT = 0
server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
PORT = server.server_address[1]
print(PORT, flush=True)
server.serve_forever()
`);
	const child = spawn("python3", [serverScript], { stdio: ["ignore", "pipe", "pipe"] });
	const port = await new Promise((resolve, reject) => {
		let buf = "";
		child.stdout.on("data", (chunk) => {
			buf += chunk;
			if (buf.includes("\n") || /^\d+$/.test(buf.trim())) resolve(buf.trim());
		});
		child.once("error", reject);
		child.once("exit", (code) => reject(new Error(`registry exited ${code}`)));
	});
	const base = `http://127.0.0.1:${port}`;
	return {
		base,
		setLatestDep(version) { writeFileSync(statePath, version); },
		close() { child.kill(); },
	};
}

async function startGit(root, registry) {
	const work = join(root, "git-src");
	mkdirSync(work, { recursive: true });
	const ext = `import { value } from "startup-dep";
import { appendFileSync } from "node:fs";
if (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, "git:" + value + "\\n");
export default function () { return value; }
`;
	writeFileSync(join(work, "package.json"), JSON.stringify({
		name: "startup-git", version: "1.0.0", type: "module",
		dependencies: { "startup-dep": "^1.0.0" },
		pi: { extensions: ["./index.ts"] },
	}));
	writeFileSync(join(work, "index.ts"), ext);
	const git = (args) => {
		const result = spawnSync("git", args, { cwd: work, encoding: "utf8" });
		if (result.status !== 0) throw new Error(result.stderr || result.stdout);
	};
	git(["init", "-b", "main"]);
	git(["config", "user.email", "e2e@example.com"]);
	git(["config", "user.name", "e2e"]);
	git(["add", "."]);
	git(["-c", "commit.gpgSign=false", "commit", "-m", "init"]);
	const bare = join(root, "git-root", "local", "startup-git.git");
	mkdirSync(join(root, "git-root", "local"), { recursive: true });
	spawnSync("git", ["clone", "--bare", work, bare], { encoding: "utf8" });
	writeFileSync(join(bare, "git-daemon-export-ok"), "");
	const daemon = spawn("git", ["daemon", "--reuseaddr", "--export-all", "--listen=127.0.0.1", "--port=9418", `--base-path=${join(root, "git-root")}`], {
		stdio: "ignore",
	});
	await new Promise((resolve) => setTimeout(resolve, 200));
	// `git:` is the package prefix; the URL itself is git:// so the daemon protocol is preserved.
	return { source: "git:git://127.0.0.1/local/startup-git", registry, close() { daemon.kill(); } };
}

function registryEnv(base) {
	return { npm_config_registry: base, NPM_CONFIG_REGISTRY: base, npm_config_loglevel: "warn" };
}

async function scenarioE1(ctx, registry, git) {
	const { run, startup, root, receipt, entry } = ctx;
	const online = { env: registryEnv(registry.base), unset: ["PI_OFFLINE"] };
	run("e1-npm-install", ["install", "npm:startup-ext"], online);
	const first = startup("e1-npm-first", [], {}, { managed: true });
	const firstLines = first.marker.split("\n");
	if (!firstLines.includes("v1")) throw new Error(`e1 first marker ${JSON.stringify(first.marker)} ${first.result.stderr}`);
	if (firstLines.includes("v2")) throw new Error("e1 first run saw v2");
	const firstBundle = ctx.preparedLine(first.lines);
	if (!firstBundle || firstBundle.builds !== 0) throw new Error(`e1 first start rebuilt ${JSON.stringify(firstBundle)}`);
	registry.setLatestDep("1.1.0");
	run("e1-npm-update", ["update", "--extensions"], online);
	const second = startup("e1-npm-second", [], {}, { managed: true });
	const secondLines = second.marker.split("\n");
	if (!secondLines.includes("v2")) throw new Error(`e1 update marker ${JSON.stringify(second.marker)}`);
	if (secondLines.includes("v1")) throw new Error("e1 update still ran v1");
	const secondBundle = ctx.preparedLine(second.lines);
	if (!secondBundle || secondBundle.builds !== 0) throw new Error(`e1 post-update rebuilt ${JSON.stringify(secondBundle)}`);
	const artifact = ctx.nodeDistribution ? ctx.preparedArtifacts(second.lines) : secondBundle.actual;
	if (ctx.nodeDistribution && artifact.length === 0) throw new Error("e1 Node distribution has no prewarmed jiti cache");
	const before = ctx.nodeDistribution ? ctx.artifactStamp(artifact) : statSync(artifact).mtimeMs;
	run("e1-npm-noop", ["update", "--extensions"], online);
	if ((ctx.nodeDistribution ? ctx.artifactStamp(ctx.preparedArtifacts(second.lines)) : statSync(artifact).mtimeMs) !== before) throw new Error("unchanged update rebuilt the bundle");
	const selfUpdateDir = join(root, "self-update");
	mkdirSync(selfUpdateDir, { recursive: true });
	const selfUpdateEntry = join(selfUpdateDir, basename(entry));
	copyFileSync(entry, selfUpdateEntry);
	chmodSync(selfUpdateEntry, 0o755);
	const entryHashBefore = sha256(entry);
	const selfHashBefore = sha256(selfUpdateEntry);
	const selfUpdate = run("e1-self-update", ["update"], {
		allowFailure: true,
		unset: ["PI_OFFLINE"],
		executable: selfUpdateEntry,
	});
	const entryHashAfter = sha256(entry);
	if (entryHashAfter !== entryHashBefore) {
		throw new Error(`bare pi update replaced the acceptance binary: ${entryHashBefore} -> ${entryHashAfter}`);
	}
	const selfHashAfter = sha256(selfUpdateEntry);
	const updated = `${selfUpdate.stdout ?? ""}\n${selfUpdate.stderr ?? ""}`.includes("Updated pi from ");
	if (updated !== (selfHashAfter !== selfHashBefore)) {
		throw new Error(
			`bare pi update output and isolated binary hash disagree: updated=${updated} ${selfHashBefore} -> ${selfHashAfter}`,
		);
	}
	receipt.e1SelfUpdate = { entryHashBefore, entryHashAfter, selfHashBefore, selfHashAfter, updated };
	if ((ctx.nodeDistribution ? ctx.artifactStamp(ctx.preparedArtifacts(second.lines)) : statSync(artifact).mtimeMs) !== before) throw new Error("bare pi update rebuilt an extension");

	run("e1-git-install", ["install", git.source], online);
	const gitFirst = startup("e1-git-first", [], {}, { managed: true });
	if (!gitFirst.marker.includes("git:v2") && !gitFirst.marker.includes("git:v1")) {
		throw new Error(`e1 git marker ${JSON.stringify(gitFirst.marker)}\n${gitFirst.result.stderr}`);
	}
	receipt.e1 = { npm: second.marker.trim(), git: gitFirst.marker.trim() };
}

async function scenarioE3(ctx, registry, git) {
	const { run, startup, root } = ctx;
	const dir = join(root, "direct");
	mkdirSync(dir, { recursive: true });
	const tool = `import { appendFileSync } from "node:fs";
if (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, "tool\\n");
export default function () { return "tool"; }
`;
	writeFileSync(join(dir, "tool.ts"), tool);
	chmodSync(dir, 0o555);
	chmodSync(join(dir, "tool.ts"), 0o444);
	const settingsBefore = existsSync(join(root, "agent", "settings.json")) ? readFileSync(join(root, "agent", "settings.json"), "utf8") : "";
	const first = startup("e3-file", ["-e", join(dir, "tool.ts")]);
	mkdirSync(join(root, "tmp-e3"), { recursive: true });
	const second = startup("e3-file-2", ["--extension", join(dir, "tool.ts")], { TMPDIR: join(root, "tmp-e3") });
	if (first.marker !== "tool\n" || second.marker !== "tool\n") throw new Error(`e3 file markers ${first.marker} ${second.marker}`);
	const secondLine = second.lines[0];
	if (!ctx.warmLine(secondLine)) throw new Error(`e3 second process missed ${JSON.stringify(secondLine)}`);
	if (readFileSync(join(dir, "tool.ts"), "utf8") !== tool) throw new Error("e3 rewrote the source");
	const settingsAfter = existsSync(join(root, "agent", "settings.json")) ? readFileSync(join(root, "agent", "settings.json"), "utf8") : "";
	if (settingsAfter !== settingsBefore) throw new Error("e3 changed settings");
	chmodSync(dir, 0o755);
	chmodSync(join(dir, "tool.ts"), 0o644);

	mkdirSync(join(dir, "pkg"), { recursive: true });
	writeFileSync(join(dir, "pkg", "package.json"), JSON.stringify({ name: "multi", version: "1.0.0", type: "module", pi: { extensions: ["./one.ts", "./two.ts"] } }));
	writeFileSync(join(dir, "pkg", "one.ts"), 'import { appendFileSync } from "node:fs"; if (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, "one\\n"); export default function(){}\n');
	writeFileSync(join(dir, "pkg", "two.ts"), 'import { appendFileSync } from "node:fs"; if (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, "two\\n"); export default function(){}\n');
	const folder = startup("e3-dir", ["-e", join(dir, "pkg")]);
	if (!folder.marker.includes("one") || !folder.marker.includes("two")) throw new Error(`e3 dir ${folder.marker}`);
	symlinkSync(join(dir, "tool.ts"), join(dir, "alias.ts"));
	const alias1 = startup("e3-alias", ["-e", join(dir, "alias.ts"), "-e", join(dir, "tool.ts")]);
	if (alias1.marker !== "tool\n") throw new Error(`e3 alias registered twice ${JSON.stringify(alias1.marker)}`);

	const online = { env: registryEnv(registry.base), unset: ["PI_OFFLINE"] };
	run("e3-temp-npm", ["--no-extensions", "-e", "npm:startup-ext"], { ...online, allowFailure: true });
	const tempNpm = startup("e3-temp-npm-2", ["-e", "npm:startup-ext"], registryEnv(registry.base));
	if (!tempNpm.lines.some((line) => ctx.warmLine(line))) throw new Error("e3 temp npm missed");
	run("e3-temp-git", ["--no-extensions", "-e", git.source], { ...online, allowFailure: true });
	const tempGit = startup("e3-temp-git-2", ["-e", git.source], registryEnv(registry.base));
	if (!tempGit.marker.includes("git:")) throw new Error(`e3 temp git ${tempGit.marker} ${tempGit.result.stderr}`);
}

async function scenarioE4(ctx) {
	const { run, startup, root, receipt } = ctx;
	const dir = join(root, "edit");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "edit.ts");
	writeFileSync(file, 'import { appendFileSync } from "node:fs";\nif (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, "v1\\n");\nexport default function () { return "v1"; }\n');
	startup("e4-warm", ["-e", file]);
	const previous = statSync(file);
	const source = readFileSync(file, "utf8");
	writeFileSync(file, source.replace("v1", "v2"));
	utimesSync(file, previous.atime, previous.mtime);
	const edited = startup("e4-edited", ["-e", file]);
	if (!edited.marker.includes("v2")) throw new Error(`e4 saw ${JSON.stringify(edited.marker)}`);
	if (edited.marker.includes("v1")) throw new Error("e4 still ran v1");
	const reloadMark = join(root, "e4-reload.mark");
	const pty = await runPty(ctx, ["--no-extensions", "--no-process-ownership", "--offline", "-e", file], {
		PI_E2E_MARKER: reloadMark,
		PI_E2E_COMMAND_FILE: reloadMark,
		PI_E2E_READY: "v2",
		PI_E2E_DONE: "v3",
		PI_E2E_COMMAND: "/reload",
		PI_E2E_EDIT_FILE: file,
		PI_E2E_EDIT_FROM: "v2",
		PI_E2E_EDIT_TO: "v3",
	});
	const reloaded = readFileSync(reloadMark, "utf8");
	if (!reloaded.includes("v3")) throw new Error(`e4 reload ${JSON.stringify(reloaded)} pty ${JSON.stringify(pty)}`);
	const settingsPath = join(root, "agent", "settings.json");
	const packages = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")).packages ?? [] : [];
	packages.forEach((pkg, index) => {
		const source = typeof pkg === "string" ? pkg : pkg.source;
		run(`e4-remove-${index}`, ["remove", source]);
	});
	const removed = startup("e4-removed", [], {}, { managed: true, allowEmpty: true });
	if (removed.marker.trim() !== "") throw new Error(`removed extension still ran ${JSON.stringify(removed.marker)}`);
	receipt.e4 = { edited: edited.marker.trim(), reload: reloaded.trim(), removed: removed.marker, pty };
}

async function scenarioE5(ctx) {
	const { startup, root } = ctx;
	const dir = join(root, "recover");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "recover.ts");
	writeFileSync(file, 'import { appendFileSync } from "node:fs";\nif (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, "ok\\n");\nexport default function () {}\n');
	startup("e5-warm", ["-e", file]);
	const cache = join(root, "agent", "extension-startup");
	const entryFile = findEntry(cache);
	writeFileSync(`${entryFile}.torn-staging`, "{");
	const staleLock = join(cache, "locks", entryFile.split("/").pop());
	mkdirSync(staleLock, { recursive: true });
	const interruptedAt = Date.now();
	const interrupted = startup("e5-interrupted", ["-e", file]);
	if (Date.now() - interruptedAt > 4000) throw new Error("a reader waited on an interrupted publish lock");
	if (interrupted.marker !== "ok\n" || !interrupted.lines.some((line) => ctx.warmLine(line))) {
		throw new Error(`e5 interrupted publish ${interrupted.marker} ${JSON.stringify(interrupted.lines[0])}`);
	}
	rmSync(staleLock, { recursive: true, force: true });
	writeFileSync(entryFile, "{");
	const recovered = startup("e5-corrupt", ["-e", file]);
	if (recovered.marker !== "ok\n") throw new Error(`e5 corrupt ${recovered.marker} ${recovered.result.stderr}`);
	chmodSync(cache, 0o555);
	const readonly = startup("e5-readonly", ["-e", file]);
	chmodSync(cache, 0o755);
	if (readonly.marker !== "ok\n") throw new Error(`e5 readonly ${readonly.marker}`);
	const forced = startup("e5-forced", ["-e", file], { PI_EXTENSION_LOADER: "jiti" });
	if (forced.lines.some((line) => line.choice === "bundle" && line.hit)) throw new Error("explicit jiti took the bundle fast path");
	const restored = startup("e5-restored", ["-e", file]);
	if (!restored.lines.some((line) => ctx.warmLine(line))) throw new Error("e5 did not restore the fast path");
	writeFileSync(join(dir, "race.ts"), 'import { appendFileSync } from "node:fs";\nif (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, "race\\n");\nexport default function () {}\n');
	const raced = await Promise.all([
		startConcurrent(ctx, "e5-race-a", ["-e", join(dir, "race.ts")]),
		startConcurrent(ctx, "e5-race-b", ["-e", join(dir, "race.ts")]),
	]);
	for (const sample of raced) {
		if (sample.marker !== "race\n") throw new Error(`e5 race ${sample.marker}\n${sample.stderr}`);
	}
}

function startConcurrent(ctx, label, args) {
	const { entry, env, root } = ctx;
	const marker = join(root, `${label}.mark`);
	rmSync(marker, { force: true });
	return new Promise((resolvePromise, reject) => {
		const child = spawn(entry, ["--no-extensions", "--no-process-ownership", "--offline", ...args], {
			cwd: join(root, "work"),
			env: { ...env, PI_E2E_MARKER: marker },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.once("error", reject);
		child.once("close", (status) => {
			const text = existsSync(marker) ? readFileSync(marker, "utf8") : "";
			if (status !== 0) reject(new Error(`${label} status ${status}\n${stderr}`));
			else resolvePromise({ marker: text, stderr });
		});
	});
}

function findEntry(cache) {
	const dir = join(cache, "v2", "entries");
	const name = readdirSync(dir).find((item) => !item.startsWith("."));
	if (!name) throw new Error("no startup entry to corrupt");
	return join(dir, name);
}

async function scenarioE6(ctx) {
	if (ctx.nodeDistribution) return scenarioE6Node(ctx);
	const { run, startup, root, receipt, entry } = ctx;
	const version = run("e6-version", ["--version"], { unset: ["PI_STARTUP_BENCHMARK"] });
	const bytecode = run("e6-bytecode", ["--version"], {
		env: { BUN_JSC_verboseDiskCache: "1" },
		unset: ["PI_STARTUP_BENCHMARK"],
	});
	const bytecodeHit = `${bytecode.stderr ?? ""}\n${bytecode.stdout ?? ""}`.includes("Cache hit for sourceCode");
	const jitDir = join(root, "jit");
	mkdirSync(jitDir, { recursive: true });
	writeFileSync(join(jitDir, "jit.ts"), `import { appendFileSync } from "node:fs";
import { numberOfDFGCompiles } from "bun:jsc";
function hot(n) { let x = n; for (let i = 0; i < 50; i++) x = (x + i) | 0; return x; }
for (let i = 0; i < 4000; i++) hot(i);
const compiles = numberOfDFGCompiles(hot);
if (process.env.PI_E2E_MARKER) appendFileSync(process.env.PI_E2E_MARKER, String(compiles) + "\\n");
export default function () { return compiles; }
`);
	const jitOn = startup("e6-jit-on", ["-e", join(jitDir, "jit.ts")]);
	const jitOff = startup("e6-jit-off", ["-e", join(jitDir, "jit.ts")], { BUN_JSC_useJIT: "0" });
	const onCount = Number(jitOn.marker.trim());
	const offCount = Number(jitOff.marker.trim());
	if (!(onCount > 0 && onCount < 1000000)) throw new Error(`e6 JIT default ${jitOn.marker} ${jitOn.result.stderr}`);
	if (offCount > 0 && offCount < 1000000) throw new Error(`e6 disabled JIT looked successful ${jitOff.marker}`);
	const cachePath = join(root, "transpile-cache");
	mkdirSync(cachePath, { recursive: true });
	const big = join(root, "big.ts");
	writeFileSync(big, `export const blob = ${JSON.stringify("x".repeat(8000))};\nexport default function () { return blob.length; }\n`);
	const transpileEnv = { PI_EXTENSION_LOADER: "bun-native", BUN_RUNTIME_TRANSPILER_CACHE_PATH: cachePath };
	startup("e6-transpile-1", ["-e", big], transpileEnv, { allowEmpty: true });
	const afterFirst = spawnSync("find", [cachePath, "-type", "f"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length;
	startup("e6-transpile-2", ["-e", big], transpileEnv, { allowEmpty: true });
	const afterSecond = spawnSync("find", [cachePath, "-type", "f"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length;
	const commandFile = join(root, "e6-command.mark");
	const mark = join(root, "mark.ts");
	writeFileSync(mark, `import { appendFileSync } from "node:fs";
const file = process.env.PI_E2E_COMMAND_FILE;
if (file) appendFileSync(file, "B\\n");
export default function (pi) {
  pi.registerCommand("mark", { description: "mark", handler: () => { if (file) appendFileSync(file, "mark\\n"); } });
}
`);
	const pty = await runPty(ctx, ["--no-extensions", "--no-process-ownership", "--offline", "-e", mark], {
		PI_E2E_MARKER: commandFile,
		PI_E2E_COMMAND_FILE: commandFile,
		PI_E2E_READY: "B",
		PI_E2E_DONE: "mark",
		PI_E2E_COMMAND: "/mark",
	});
	if (pty.firstFrameMs == null || pty.echoMs == null) throw new Error(`e6 pty ${JSON.stringify(pty)}`);
	receipt.e6 = {
		version: (version.stdout ?? "").trim(),
		bytecodeHit,
		jitOn: onCount,
		jitOff: offCount,
		transpileFiles: { afterFirst, afterSecond },
		pty,
	};
	const compiledBinary = readFileSync(entry).subarray(0, 2).toString() !== "#!";
	if (compiledBinary && !bytecodeHit) throw new Error(`e6 bytecode miss ${bytecode.stderr}`);
	if (afterFirst === 0) throw new Error("transpile cache was not written");
	if (afterSecond < afterFirst) throw new Error("transpile cache shrank unexpectedly");
}

// Node distribution counterpart of e6: V8 compile cache instead of Bun bytecode disk cache,
// and jiti's on-disk transform cache instead of Bun's runtime transpiler cache. bun:jsc JIT
// counters have no Node equivalent and are not asserted here.
async function scenarioE6Node(ctx) {
	const { run, startup, root, receipt, entry } = ctx;
	const version = run("e6-version", ["--version"], { unset: ["PI_STARTUP_BENCHMARK"] });
	run("e6-list-models", ["--list-models"], { unset: ["PI_STARTUP_BENCHMARK"] });
	const v8Root = join(root, "agent", "cache", "node");
	const v8Files = spawnSync("find", [v8Root, "-type", "f", "-path", "*/v8/*"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
	const readyFiles = spawnSync("find", [v8Root, "-type", "f", "-name", "ready"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
	const cachePath = join(root, "agent", "cache", "extensions");
	const big = join(root, "big.ts");
	writeFileSync(big, "export const blob = " + JSON.stringify("x".repeat(8000)) + ";\nexport default function () { return blob.length; }\n");
	startup("e6-transpile-1", ["-e", big], {}, { allowEmpty: true });
	const listCache = () => spawnSync("find", [cachePath, "-type", "f"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).sort();
	const firstFiles = listCache();
	const firstStamp = ctx.artifactStamp(firstFiles);
	startup("e6-transpile-2", ["-e", big]);
	const second = startup("e6-transpile-3", ["-e", big]);
	const secondFiles = listCache();
	const commandFile = join(root, "e6-command.mark");
	const mark = join(root, "mark.ts");
	writeFileSync(mark, 'import { appendFileSync } from "node:fs";\nconst file = process.env.PI_E2E_COMMAND_FILE;\nif (file) appendFileSync(file, "B\\n");\nexport default function (pi) {\n  pi.registerCommand("mark", { description: "mark", handler: () => { if (file) appendFileSync(file, "mark\\n"); } });\n}\n');
	const pty = await runPty(ctx, ["--no-extensions", "--no-process-ownership", "--offline", "-e", mark], {
		PI_E2E_MARKER: commandFile,
		PI_E2E_COMMAND_FILE: commandFile,
		PI_E2E_READY: "B",
		PI_E2E_DONE: "mark",
		PI_E2E_COMMAND: "/mark",
	});
	if (pty.firstFrameMs == null || pty.echoMs == null) throw new Error("e6 pty " + JSON.stringify(pty));
	receipt.e6 = {
		runtime: "node",
		version: (version.stdout ?? "").trim(),
		v8CompileCache: { files: v8Files.length, ready: readyFiles.length },
		jitiCacheFiles: { afterFirst: firstFiles.length, afterSecond: secondFiles.length },
		secondLoad: second.lines,
		pty,
	};
	if (v8Files.length === 0 || readyFiles.length === 0) throw new Error("e6 Node V8 compile cache was not written");
	if (firstFiles.length === 0) throw new Error("e6 Node jiti transform cache was not written");
	if (ctx.artifactStamp(secondFiles) !== firstStamp) throw new Error("e6 Node jiti transform cache was rewritten on a warm load");
	if (!second.lines.some((line) => ctx.warmLine(line))) throw new Error("e6 Node warm load transformed again: " + JSON.stringify(second.lines));
}

async function scenarioE7Ratio(ctx) {
	const { startup, root, receipt } = ctx;
	const pkg = join(root, "e7tree", "pkg");
	mkdirSync(pkg, { recursive: true });
	writeFileSync(join(root, "e7tree", "dep.js"), 'export const value = "v1";\n');
	const entrySource = (name) =>
		`import { value } from "../dep.js";\nimport { appendFileSync } from "node:fs";\nappendFileSync(process.env.PI_E2E_MARKER, value + ":${name}\\n");\nexport default function () { return value; }\n`;
	writeFileSync(join(pkg, "one.ts"), entrySource("one"));
	writeFileSync(join(pkg, "two.ts"), entrySource("two"));
	const paths = ["-e", join(pkg, "one.ts"), "-e", join(pkg, "two.ts")];
	startup("e7-warm", paths);
	const emptySamples = [];
	const fatSamples = [];
	for (let i = 0; i < 7; i++) {
		const started = Date.now();
		startup(`e7-empty-${i}`, paths);
		emptySamples.push(Date.now() - started);
	}
	mkdirSync(join(pkg, "unrelated"), { recursive: true });
	for (let i = 0; i < 10000; i++) writeFileSync(join(pkg, "unrelated", `f${i}.txt`), "x");
	for (let i = 0; i < 7; i++) {
		const started = Date.now();
		startup(`e7-fat-${i}`, paths);
		fatSamples.push(Date.now() - started);
	}
	const emptyMedian = median(emptySamples);
	const fatMedian = median(fatSamples);
	receipt.e7Ratio = { emptyMedian, fatMedian, limitMs: emptyMedian * 1.25 + 100 };
	if (!withinRelativeLimit(fatMedian, emptyMedian)) {
		throw new Error(`e7 ratio ${fatMedian} vs ${emptyMedian}`);
	}
}

async function runPty(ctx, args, extra) {
	const { entry, root } = ctx;
	const script = new URL("./e2e-extension-startup-pty.mjs", import.meta.url);
	// The PTY harness needs a Bun runtime; the Node distribution executable cannot run it as `bun`, so use a host Bun for the harness only.
	const bun = process.env.PI_E2E_BUN || (ctx.nodeDistribution ? "bun" : entry);
	const result = spawnSync(bun, [script.pathname, entry, ...args], {
		cwd: root,
		env: {
			...process.env,
			HOME: join(root, "home"),
			PI_CODING_AGENT_DIR: join(root, "agent"),
			PI_OFFLINE: "1",
			PI_NO_PROCESS_OWNERSHIP: "1",
			BUN_BE_BUN: "1",
			...extra,
		},
		encoding: "utf8",
		timeout: 30000,
	});
	if (result.status !== 0) throw new Error(`pty ${result.status} ${result.stderr}\n${result.stdout}`);
	const line = result.stdout.trim().split("\n").pop();
	const pty = JSON.parse(line);
	if (!pty.exitObserved) throw new Error(`pty did not exit cleanly: ${line}`);
	return pty;
}
