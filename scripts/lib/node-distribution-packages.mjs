// Stage the Node distribution's own copies of the host SDK packages.
// Child processes resolve the official package names to these copies, which are
// real ESM packages built by this fork. Dynamic CommonJS forwarding is not used.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative, sep } from "node:path";

const HOST_PACKAGES = [
	{ name: "@earendil-works/pi-coding-agent", dir: "packages/coding-agent", entries: ["package.json", "dist"] },
	{ name: "@earendil-works/pi-agent-core", dir: "packages/agent", entries: ["package.json", "dist"] },
	{ name: "@earendil-works/pi-tui", dir: "packages/tui", entries: ["package.json", "dist", "native"] },
	{ name: "@earendil-works/pi-ai", dir: "packages/ai", entries: ["package.json", "dist"] },
	{ name: "@earendil-works/chord", dir: "packages/chord", entries: ["package.json", "dist"] },
	{ name: "@earendil-works/pi-schema", dir: "packages/schema", entries: ["package.json", "dist"] },
	{ name: "@earendil-works/pi-telemetry", dir: "packages/telemetry", entries: ["package.json", "dist"] },
	{ name: "typebox", dir: "node_modules/typebox", entries: null },
];

const REQUIRED_SPECIFIERS = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-agent-core",
	"@earendil-works/pi-agent-core/node",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-ai/compat",
	"@earendil-works/pi-ai/models",
	"@earendil-works/pi-ai/oauth",
	"@earendil-works/pi-ai/providers/all",
	"typebox",
	"typebox/compile",
	"typebox/value",
	"@earendil-works/chord",
	"@earendil-works/chord/context",
];

const STATIC_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(?:[^'"\n]*?\sfrom\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT = /(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;

/** Copy built host SDK packages and the runtime dependencies their files import. */
export function writeNodeDistributionPackages(repoRoot, appDir) {
	mkdirSync(join(appDir, "node_modules"), { recursive: true });
	for (const pkg of HOST_PACKAGES) copyHostPackage(repoRoot, appDir, pkg);
	writePiAiExtensionView(repoRoot, appDir);
	copyImportedDependencies(repoRoot, appDir);
	assertDistributionResolution(appDir);
}

function copyHostPackage(repoRoot, appDir, pkg) {
	const source = join(repoRoot, pkg.dir);
	if (!existsSync(join(source, "package.json"))) {
		throw new Error(`Host SDK package missing: ${pkg.name} (${pkg.dir})`);
	}
	const dest = join(appDir, "node_modules", pkg.name);
	mkdirSync(dest, { recursive: true });
	if (pkg.entries === null) {
		copyPackageTree(source, dest);
	} else {
		for (const entry of pkg.entries) {
			const from = join(source, entry);
			if (!existsSync(from)) {
				if (entry === "native") continue;
				throw new Error(`Host SDK package ${pkg.name} is missing ${entry}; run npm run build`);
			}
			cpSync(from, join(dest, entry), { recursive: true, dereference: true });
		}
	}
	const manifest = JSON.parse(readFileSync(join(dest, "package.json"), "utf8"));
	if (manifest.name !== pkg.name) {
		throw new Error(`Host SDK package ${pkg.name} has unexpected name ${manifest.name}`);
	}
	writePackagedManifest(dest, manifest, pkg.name);
}

function writePiAiExtensionView(repoRoot, appDir) {
	const compiled = join(repoRoot, "packages/coding-agent/dist/core/extensions/pi-ai-extension-view.js");
	if (!existsSync(compiled)) {
		throw new Error("Missing pi-ai extension view; run npm run build");
	}
	const source = readFileSync(compiled, "utf8").replaceAll(
		'from "@earendil-works/pi-ai/compat"',
		'from "./compat.js"',
	);
	if (source.includes("@earendil-works/pi-ai/compat")) {
		throw new Error("pi-ai extension view still imports the package compat export");
	}
	const destDir = join(appDir, "node_modules/@earendil-works/pi-ai");
	writeFileSync(join(destDir, "dist/extension-view.js"), source);
	const manifestPath = join(destDir, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.exports = {
		...manifest.exports,
		".": exportEntry("./dist/extension-view.js", manifest.exports?.["."]),
		"./compat": exportEntry("./dist/extension-view.js", manifest.exports?.["./compat"]),
	};
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function exportEntry(importPath, previous) {
	const types = previous && typeof previous === "object" ? previous.types : undefined;
	return types ? { types, import: importPath, default: importPath } : { import: importPath, default: importPath };
}

function writePackagedManifest(dest, manifest, name) {
	const packaged = {
		name: manifest.name,
		version: manifest.version,
		type: manifest.type ?? "module",
		main: manifest.main,
		types: manifest.types,
		exports: sanitizeExports(manifest.exports),
	};
	// Keep declared runtime dependencies so the staged tree stays a normal package
	// and copyImportedDependencies can require them instead of only scanning imports.
	if (manifest.dependencies) packaged.dependencies = manifest.dependencies;
	if (manifest.optionalDependencies) packaged.optionalDependencies = manifest.optionalDependencies;
	if (manifest.peerDependencies) packaged.peerDependencies = manifest.peerDependencies;
	if (manifest.peerDependenciesMeta) packaged.peerDependenciesMeta = manifest.peerDependenciesMeta;
	if (name === "@earendil-works/pi-agent-core") {
		packaged.exports = {
			...packaged.exports,
			"./node": packaged.exports?.["."] ?? { import: "./dist/index.js", default: "./dist/index.js" },
		};
	}
	if (name === "typebox") {
		packaged.main = manifest.module ?? manifest.main;
		packaged.exports = manifest.exports;
	}
	writeFileSync(join(dest, "package.json"), `${JSON.stringify(packaged, null, 2)}\n`);
}

function sanitizeExports(exportsField) {
	if (exportsField === undefined) return undefined;
	if (typeof exportsField === "string") return exportsField;
	if (Array.isArray(exportsField)) return exportsField.map((entry) => sanitizeExports(entry));
	if (typeof exportsField !== "object" || exportsField === null) return exportsField;
	const keys = Object.keys(exportsField);
	if (!keys.some((key) => key.startsWith("."))) {
		return sanitizeCondition(exportsField);
	}
	const sanitized = {};
	for (const [key, value] of Object.entries(exportsField)) sanitized[key] = sanitizeExports(value);
	return sanitized;
}

function sanitizeCondition(condition) {
	if (typeof condition === "string") return { import: condition, default: condition };
	if (Array.isArray(condition)) return condition.map((entry) => sanitizeCondition(entry));
	if (typeof condition !== "object" || condition === null) return condition;
	const sanitized = {};
	for (const [key, value] of Object.entries(condition)) {
		if (key === "source") continue;
		sanitized[key] = typeof value === "string" ? value : sanitizeCondition(value);
	}
	if (typeof sanitized.import === "string" && sanitized.default === undefined) sanitized.default = sanitized.import;
	return sanitized;
}

function copyImportedDependencies(repoRoot, appDir) {
	const root = { source: repoRoot, dest: appDir };
	const pending = HOST_PACKAGES.map(({ name, dir }) => [
		{ source: join(repoRoot, dir), dest: join(appDir, "node_modules", name) }, root,
	]);
	const seen = new Set(pending.map(([pkg]) => pkg.dest));
	while (pending.length > 0) {
		const parents = pending.pop();
		const packageDir = parents[0].dest;
		const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
		const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
		const required = Object.keys(manifest.dependencies ?? {});
		// Mirror npm's installed tree. A dependency can be hoisted to any ancestor,
		// and two importers can bind the same name to different versions.
		for (const name of new Set([...required, ...optional, ...importedPackages(packageDir)])) {
			if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) continue;
			const index = parents.findIndex(({ source }) => existsSync(join(source, "node_modules", name, "package.json")));
			if (index < 0) {
				if (required.includes(name) && !optional.has(name)) {
					throw new Error(`Runtime dependency missing from ${manifest.name}: ${name}`);
				}
				continue;
			}
			const dest = join(parents[index].dest, "node_modules", name);
			if (seen.has(dest)) continue;
			seen.add(dest);
			const source = realpathSync(join(parents[index].source, "node_modules", name));
			if (!existsSync(join(dest, "package.json"))) copyPackageTree(source, dest);
			pending.push([{ source, dest }, ...parents.slice(index)]);
		}
	}
}

function importedPackages(packageDir) {
	const names = new Set();
	for (const file of listJsFiles(packageDir)) {
		const text = readFileSync(file, "utf8");
		for (const match of text.matchAll(STATIC_IMPORT)) {
			const name = packageNameOf(match[1]);
			if (name) names.add(name);
		}
		for (const match of text.matchAll(DYNAMIC_IMPORT)) {
			const name = packageNameOf(match[1]);
			if (name) names.add(name);
		}
	}
	return names;
}

function packageNameOf(specifier) {
	if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return null;
	if (isBuiltin(specifier)) return null;
	if (specifier.startsWith("@")) {
		const parts = specifier.split("/");
		return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
	}
	return specifier.split("/")[0];
}

function listJsFiles(dir) {
	const files = [];
	const visit = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			if (entry.name === "node_modules") continue;
			const path = join(current, entry.name);
			if (entry.isDirectory()) visit(path);
			else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) files.push(path);
		}
	};
	visit(dir);
	return files;
}

// Only dependency placement belongs to the resolver. Keep package data, types, maps and licenses intact.
function copyPackageTree(source, dest) {
	mkdirSync(dest, { recursive: true });
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		if (entry.name === "node_modules") continue;
		cpSync(join(source, entry.name), join(dest, entry.name), { recursive: true, dereference: true });
	}
}

// The launcher drains its writer batch at every directory. Keep the complete Windows
// app tree but put directory entries first so small packages share a single batch.
export function packWindowsApp(appDir, archive, tar) {
	const directories = [];
	const files = [];
	function visit(prefix) {
		for (const entry of readdirSync(join(appDir, prefix), { withFileTypes: true })) {
			const name = prefix + entry.name;
			if (entry.isDirectory()) {
				directories.push(name);
				visit(`${name}/`);
			} else if (entry.isFile()) {
				files.push(name);
			} else {
				throw new Error(`Expected an independent Windows app file or directory: ${name}`);
			}
		}
	}
	visit("");
	if (files.length === 0) throw new Error(`Cannot pack empty Windows app: ${appDir}`);
	// A NUL-delimited stdin list avoids the Windows command line limit and option parsing.
	execFileSync(tar, ["-czf", archive, "--no-recursion", "--null", "-T", "-"], {
		cwd: appDir,
		input: `${directories.concat(files).join("\0")}\0`,
		stdio: ["pipe", "inherit", "inherit"],
	});
	return readFileSync(archive);
}

/** Fail packaging when a required host specifier does not resolve inside the distribution. */
export function assertDistributionResolution(appDir) {
	const appRoot = realpathSync(appDir);
	const probe = join(appDir, ".pi-distribution-resolve.mjs");
	writeFileSync(
		probe,
		`import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
for (const specifier of ${JSON.stringify(REQUIRED_SPECIFIERS)}) {
  process.stdout.write(specifier + "\\t" + realpathSync(fileURLToPath(import.meta.resolve(specifier))) + "\\n");
}
`,
	);
	let output;
	try {
		output = execFileSync(process.execPath, [probe], { cwd: appDir, encoding: "utf8" });
	} catch (error) {
		const detail = error instanceof Error && "stderr" in error ? String(error.stderr || error.message) : String(error);
		throw new Error(`Distribution cannot resolve a required host package: ${detail}`);
	} finally {
		rmSync(probe, { force: true });
	}
	for (const line of output.trim().split("\n")) {
		const tab = line.indexOf("\t");
		const specifier = line.slice(0, tab);
		const resolved = line.slice(tab + 1);
		const rel = relative(appRoot, resolved);
		if (rel.startsWith("..") || rel.startsWith(`..${sep}`)) {
			throw new Error(`Distribution resolved ${specifier} outside the package root: ${resolved}`);
		}
	}
}
