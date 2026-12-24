#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [outputArg, lockArg] = process.argv.slice(2);
if (!outputArg) throw new Error("Usage: generate-third-party-notices.mjs <output> [package-lock.json]");
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(outputArg);
const lockPath = resolve(lockArg ?? join(repoRoot, "package-lock.json"));
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
if (lock.lockfileVersion !== 3 || !lock.packages?.["packages/coding-agent"]) throw new Error("Unsupported package lock");
const workspaceByName = new Map(Object.entries(lock.packages).filter(([path, value]) => path && !path.startsWith("node_modules/") && value.name).map(([path, value]) => [value.name, path]));
// npm node resolution: resolve <name> against the nearest node_modules/<name> walking up from the requiring package,
// following workspace link markers to their real lockfile path. Never flatten to a top-level version.
const resolveDependency = (parentPath, name) => {
	let current = parentPath;
	while (true) {
		const candidate = current ? `${current}/node_modules/${name}` : `node_modules/${name}`;
		const metadata = lock.packages[candidate];
		if (metadata && !metadata.extraneous) {
			if (metadata.link) return metadata.resolved ?? workspaceByName.get(name);
			return candidate;
		}
		if (!current) break;
		const slash = current.lastIndexOf("/");
		current = slash === -1 ? "" : current.slice(0, slash);
	}
	return workspaceByName.get(name);
};
const closure = new Set();
const pending = [["packages/coding-agent", ""]];
while (pending.length > 0) {
	const [path, requiredBy] = pending.shift();
	if (closure.has(path)) continue;
	closure.add(path);
	const metadata = lock.packages[path];
	if (!metadata) throw new Error(`Runtime dependency missing from exact lockfile: ${path} (required by ${requiredBy || "packages/coding-agent"})`);
	for (const name of Object.keys({ ...metadata.dependencies, ...metadata.optionalDependencies })) {
		const resolved = resolveDependency(path, name);
		if (!resolved) throw new Error(`Runtime dependency ${name} (required by ${path}) missing from exact lockfile`);
		pending.push([resolved, path]);
	}
}
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const packageName = (path) => path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
const packages = [...closure].filter((path) => path.startsWith("node_modules/")).map((path) => {
	const metadata = lock.packages[path];
	if (!metadata.version || typeof metadata.license !== "string") throw new Error(`Incomplete locked license metadata: ${path}`);
	return { path, name: packageName(path), version: metadata.version, license: metadata.license, sourceDirectory: join(repoRoot, path) };
}).sort((a, b) => `${a.path}@${a.version}`.localeCompare(`${b.path}@${b.version}`));
if (packages.length === 0) throw new Error("No locked runtime dependencies found");
// Release-level notice: single-file executables embed the platform native
// helpers, so the packaged-native component is inventoried from the
// checked-out prebuilds rather than from a staged bundle directory. Helper
// digests use paths relative to the repo root.
const nativeRoot = join(repoRoot, "packages", "tui", "native");
if (existsSync(nativeRoot)) {
	const helpers = readdirSync(nativeRoot, { recursive: true, withFileTypes: true })
		.filter((item) => item.isFile() && item.name.endsWith(".node"))
		.map((item) => join(item.parentPath ?? item.path, item.name))
		.sort();
	if (helpers.length > 0) {
		packages.push({
			path: "native", name: "@earendil-works/pi-tui", version: lock.packages["packages/tui"]?.version ?? lock.version, license: "MIT",
			sourceDirectory: repoRoot, packagedNative: true,
			helpers: helpers.map((file) => `${file.slice(repoRoot.length + 1).replaceAll("\\", "/")}: ${sha256(readFileSync(file))}`),
		});
	}
}
packages.sort((a, b) => `${a.path}@${a.version}`.localeCompare(`${b.path}@${b.version}`));
const legalFilePattern = /^(?:licen[cs]e|copying|notice)(?:$|[-_.].*)/iu;
function legalFiles(entry) {
	const files = existsSync(entry.sourceDirectory)
		? readdirSync(entry.sourceDirectory, { withFileTypes: true })
			.filter((item) => item.isFile() && legalFilePattern.test(item.name))
			.map((item) => item.name)
			.sort((a, b) => a.localeCompare(b))
		: [];
	if (files.length === 0) {
		const body = Buffer.from(`SPDX-License-Identifier: ${entry.license}\n`, "utf8");
		return [{ name: "SPDX-License-Identifier", bytes: body }];
	}
	return files.map((name) => ({ name, bytes: readFileSync(join(entry.sourceDirectory, name)) }));
}
const inventory = packages.map((entry) => {
	const files = legalFiles(entry);
	const sections = files.map(({ name, bytes }) => [
		`### ${name}`,
		`License SHA-256: ${sha256(bytes)}`,
		"",
		"```text",
		bytes.toString("utf8").trimEnd(),
		"```",
	].join("\n"));
	return [`## ${entry.path}@${entry.version}`, `License: ${entry.license}${entry.packagedNative ? " (packaged native)" : ""}`, ...(entry.packagedNative ? [`Component: ${entry.name}`, ...entry.helpers.map((helper) => `Helper SHA-256: ${helper}`)] : []), "", ...sections].join("\n");
}).join("\n\n");
const portableLicenseDir = join(repoRoot, "scripts", "vendor", "licenses");
const portableRuntimeEntries = [
	{
		heading: "portable-linux-glibc (Debian 13 trixie)",
		license: "LGPL-2.1-or-later (glibc); GPL-3.0-or-later WITH GCC-exception-3.1 (libstdc++/libgcc_s/libatomic); MIT (libxcb/libXau/libXdmcp)",
		notes: [
			"Dynamically linked shared libraries bundled under runtime/lib/ for linux-*-gnu targets so official Node.js glibc builds run portably on musl and older glibc hosts without gcompat.",
			"Bundled .so files are replaceable in the extracted runtime lib/ directory. Corresponding source packages are archived at https://snapshot.debian.org/package/<source>/ (glibc, gcc-14, libxcb, libxau, libxdmcp).",
		],
		files: ["LGPL-2.1.txt", "GPL-3.0.txt", "GCC-Runtime-Library-Exception-3.1.txt", "MIT.txt"],
	},
	{
		heading: "portable-linux-musl (Alpine 3.25.1)",
		license: "MIT (musl); GPL-3.0-or-later WITH GCC-exception-3.1 (libstdc++/libgcc_s/libatomic)",
		notes: [
			"Dynamically linked shared libraries bundled under runtime/lib/ for linux-*-musl targets so musl Node.js builds run portably on glibc hosts.",
			"Full per-package digests and source URLs are bundled inside each extracted runtime under THIRD_PARTY_NOTICES/portable-musl/NOTICE.md.",
		],
		files: ["MIT.txt", "GPL-3.0.txt", "GCC-Runtime-Library-Exception-3.1.txt"],
	},
].filter((entry) => entry.files.every((file) => existsSync(join(portableLicenseDir, file))));
const portableSection = portableRuntimeEntries.length === 0 ? "" : "\n\n## Bundled portable Linux runtime libraries\n\n" + portableRuntimeEntries.map((entry) => {
	const sections = entry.files.map((file) => {
		const bytes = readFileSync(join(portableLicenseDir, file));
		return ["### " + file, "License SHA-256: " + sha256(bytes), "", "```text", bytes.toString("utf8").trimEnd(), "```"].join("\n");
	});
	return ["## " + entry.heading, "License: " + entry.license, ...entry.notes, "", ...sections].join("\n");
}).join("\n\n");
writeFileSync(output, `# Third-Party Notices\n\nGenerated deterministically from package-lock.json's complete production dependency closure rooted at @earendil-works/pi-coding-agent, plus packaged native modules and bundled portable Linux runtime libraries.\n\n## Dependency inventory and included license texts\n\n${inventory}${portableSection}\n`);
console.log(`${packages.length} dependency notices: ${sha256(readFileSync(output))}`);
