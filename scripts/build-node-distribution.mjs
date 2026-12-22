#!/usr/bin/env node
// Assemble a relocatable Linux x64 distribution from the offline build and the original nodejs.org archive.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { nodeStartupKeys, privateNodeOptions } from "../packages/coding-agent/src/core/private-node-env.ts";

const archive = "node-v26.15.1-linux-x64.tar.xz";
// https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
const checksum = "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae";
const corepack = "corepack-0.37.0.tgz";
// Registry integrity for the same Corepack version as the standalone extension toolchain.
const corepackIntegrity = "UUwGVbTx7z3torUdJiXulXyhbU5T1KCpXamE5ol0COoO17+brpf26jy5ehZvG0Lo4tj2KRI1/c7oQkhYGWrTiw==";
const [input, corepackInput, destination] = process.argv.slice(2);
if (
	!input ||
	!corepackInput ||
	!destination ||
	process.platform !== "linux" ||
	process.arch !== "x64" ||
	!process.report.getReport().header.glibcVersionRuntime
) {
	throw new Error(
		`Run from the built repository on glibc Linux x64: node scripts/build-node-distribution.mjs ${archive} ${corepack} <new-directory>`,
	);
}
const bytes = readFileSync(input);
if (createHash("sha256").update(bytes).digest("hex") !== checksum) throw new Error(`Expected the official ${archive}`);
const corepackBytes = readFileSync(corepackInput);
if (createHash("sha512").update(corepackBytes).digest("base64") !== corepackIntegrity)
	throw new Error(`Expected ${corepack}`);
const root = resolve(destination);
if (existsSync(root)) throw new Error(`Destination already exists: ${root}`);
const source = resolve("packages/coding-agent");
const staging = mkdtempSync(join(dirname(root), ".pi-node-"));
const app = join(staging, "app");
const runtime = join(staging, "runtime");
try {
	mkdirSync(runtime);
	execFileSync("tar", ["-xJ", "--strip-components=1", "-C", runtime, "--exclude=*/include", "--exclude=*/share"], {
		input: bytes,
	});
	const tools = join(runtime, "lib/node_modules/corepack");
	mkdirSync(tools);
	execFileSync("tar", ["-xz", "--strip-components=1", "-C", tools], { input: corepackBytes });
	symlinkSync("../lib/node_modules/corepack/dist/corepack.js", join(runtime, "bin/corepack"));
	mkdirSync(app);
	const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
	manifest.piConfig = { ...manifest.piConfig, distribution: "xz-dev", releaseTarget: "node-linux-x64-gnu" };
	writeFileSync(join(app, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	// The existing channel guard must not install a Bun binary or run a global npm update over a directory install.
	writeFileSync(join(app, "node-preview.managed.lock"), "");
	for (const file of [
		"README.md",
		"CHANGELOG.md",
		"docs",
		"examples",
		"schemas",
		"dist/bundle",
		"dist/modes/interactive/theme",
		"dist/skills",
		"dist/modes/interactive/assets",
		"dist/core/export-html",
		"native/procward/host",
	])
		cpSync(join(source, file), join(app, file), { recursive: true });
	for (const name of ["jiti", "@silvia-odwyer/photon-node", "quickjs-wasi"]) {
		cpSync(resolve("node_modules", name), join(app, "node_modules", name), { recursive: true, dereference: true });
	}
	const digest = createHash("sha256");
	const bundle = join(app, "dist/bundle");
	for (const file of readdirSync(bundle, { recursive: true }).sort()) {
		if (file.endsWith(".js")) digest.update(file).update(readFileSync(join(bundle, file)));
	}
	writeFileSync(join(app, "build-id"), digest.digest("hex").slice(0, 16));
	const native = "native/linux/prebuilds/linux-x64/linux-platform-x11.node";
	cpSync(resolve("packages/tui", native), join(app, native));
	execFileSync(
		process.execPath,
		[
			join(source, "native/session-lock/build.mjs"),
			"--target",
			"linux-x64-gnu-modern",
			"--out",
			join(app, "native/session-lock/prebuilds/linux-x64/session-lock.node"),
		],
		{ stdio: "inherit" },
	);
	// Use literal names, never evaluate a value supplied by the caller as shell code.
	const saveShellEnv = nodeStartupKeys.map((key) => `unset PI_SHELL_NODE_${key}
if [ "\${${key}+x}" ]; then export PI_SHELL_NODE_${key}="$${key}"; unset ${key}; fi`).join("\n");
	writeFileSync(
		join(staging, "pi"),
		`#!/bin/sh
set -eu
self=$(/usr/bin/readlink -f -- "$0")
root=\${self%/*}
for tool in node npm npx corepack; do
  if [ ! -f "$root/runtime/bin/$tool" ] || [ ! -x "$root/runtime/bin/$tool" ]; then
    echo "pi: missing private tool: $tool" >&2
    exit 1
  fi
done
if [ -L "$root/runtime/bin/node" ] || [ -L "$root/runtime/bin" ] || [ -L "$root/runtime" ]; then
  echo 'pi: expected a private Node executable, not a symlink' >&2
  exit 1
fi
${saveShellEnv}
export NODE_OPTIONS='${privateNodeOptions}'
exec "$root/runtime/bin/node" "$root/app/dist/bundle/node-runtime.js" "$@"
`,
		{ mode: 0o755 },
	);
	symlinkSync("../../pi", join(runtime, "bin/pi"));
	execFileSync(join(staging, "pi"), ["--version"], {
		env: { HOME: join(staging, "check"), PATH: "/nonexistent" },
		stdio: "inherit",
	});
	rmSync(join(staging, "check"), { recursive: true, force: true });
	renameSync(staging, root);
} finally {
	rmSync(staging, { recursive: true, force: true });
}
