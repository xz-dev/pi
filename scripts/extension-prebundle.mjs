// Install-time esbuild bundle. The coding-agent package loads this file when it is
// present (a source checkout). A published package and a compiled binary do not ship it,
// and install then records jiti.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const SOURCE_LOADER = {
	".ts": "ts",
	".tsx": "tsx",
	".js": "js",
	".mjs": "js",
	".cjs": "js",
	".jsx": "jsx",
	".json": "json",
};

const BUNDLE_DIR = ".pi-bundles";

function isHostSpecifier(specifier) {
	return (
		specifier === "typebox" ||
		specifier.startsWith("typebox/") ||
		specifier.startsWith("@sinclair/typebox") ||
		specifier.startsWith("@earendil-works/pi-") ||
		specifier.startsWith("@mariozechner/pi-")
	);
}

function rewriteImportMeta(source, filename) {
	if (!source.includes("import.meta.")) return source;
	const url = JSON.stringify(pathToFileURL(filename).href);
	const file = JSON.stringify(filename);
	const dir = JSON.stringify(dirname(filename));
	return source
		.replaceAll("import.meta.dirname", dir)
		.replaceAll("import.meta.filename", file)
		.replaceAll("import.meta.url", url);
}

function packageRoot(resolvedFile) {
	let dir = dirname(resolvedFile);
	for (;;) {
		const manifestPath = join(dir, "package.json");
		if (existsSync(manifestPath)) {
			try {
				const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (typeof manifest.name === "string") return dir;
			} catch {
				return null;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

function isNativePackage(dir) {
	return existsSync(join(dir, "binding.gyp")) || existsSync(join(dir, "prebuilds"));
}

function prebundlePlugin() {
	return {
		name: "pi-extension-prebundle",
		setup(build) {
			build.onResolve({ filter: /\.node$/ }, (args) => {
				const path = args.path.startsWith("/") ? args.path : resolve(args.resolveDir, args.path);
				return { path, external: true };
			});
			build.onResolve({ filter: /^[^./]/ }, (args) => {
				if (args.kind === "entry-point") return null;
				if (isHostSpecifier(args.path) || args.path.startsWith("node:")) {
					return { path: args.path, external: true };
				}
				const base = args.importer || join(args.resolveDir, "package.json");
				let resolved;
				try {
					resolved = createRequire(base).resolve(args.path);
				} catch {
					return null;
				}
				const root = packageRoot(resolved);
				if (root && isNativePackage(root)) return { path: resolved, external: true };
				return null;
			});
			build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) => {
				let source;
				try {
					source = readFileSync(args.path, "utf8");
				} catch {
					return null;
				}
				if (!source.includes("import.meta.")) return null;
				const loader = SOURCE_LOADER[extname(args.path)] ?? "js";
				return { contents: rewriteImportMeta(source, args.path), loader };
			});
		},
	};
}

/** Bundle one entry to a content-addressed file under `root/.pi-bundles`. */
export async function prebundleExtensionEntry(entry, root) {
	const bundleDir = join(root, BUNDLE_DIR);
	mkdirSync(bundleDir, { recursive: true });
	const pending = join(bundleDir, `.pending-${randomBytes(8).toString("hex")}.mjs`);
	const started = performance.now();
	try {
		const result = await build({
			absWorkingDir: dirname(entry),
			entryPoints: [entry],
			outfile: pending,
			bundle: true,
			format: "esm",
			platform: "node",
			target: "node22",
			conditions: ["bun", "node", "import", "default"],
			packages: "bundle",
			legalComments: "none",
			logLevel: "silent",
			plugins: [prebundlePlugin()],
		});
		const bytes = readFileSync(pending);
		const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 20);
		const relativePath = `${BUNDLE_DIR}/${hash}.mjs`;
		renameSync(pending, join(root, relativePath));
		return {
			ok: true,
			relativePath,
			bytes: bytes.length,
			ms: Math.round(performance.now() - started),
			warnings: result.warnings.map((warning) => warning.text),
		};
	} catch (error) {
		rmSync(pending, { force: true });
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

async function importValue(href) {
	const namespace = await import(href);
	return namespace.value;
}

/** Show what an in-process reload sees after a source edit and a rebundle. */
export async function measureReload(directory) {
	const sourceDir = join(directory, "source");
	const outDir = join(directory, "out");
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(sourceDir, { recursive: true });
	const entry = join(sourceDir, "index.js");
	writeFileSync(entry, "export const value = 1;\nexport default function () {}\n");
	const first = await prebundleExtensionEntry(entry, outDir);
	if (!first.ok) throw new Error(first.error);
	const firstHref = pathToFileURL(join(outDir, first.relativePath)).href;
	const loaded = await importValue(firstHref);
	writeFileSync(entry, "export const value = 2;\nexport default function () {}\n");
	const sameProcessStale = await importValue(firstHref);
	const rebuilt = await prebundleExtensionEntry(entry, outDir);
	if (!rebuilt.ok) throw new Error(rebuilt.error);
	const samePathAfterRebuild = await importValue(firstHref);
	const queryAfterRebuild = await importValue(`${firstHref}?rev=2`);
	const newPath = await importValue(pathToFileURL(join(outDir, rebuilt.relativePath)).href);
	return {
		first: loaded,
		sameProcessStale,
		samePathAfterRebuild,
		queryAfterRebuild,
		newPath,
		bundleMs: first.ms,
	};
}

const isDirect = process.argv[1]?.includes("extension-prebundle.mjs");
if (isDirect && process.argv[2] === "--reload") {
	const result = await measureReload(process.argv[3]);
	process.stdout.write(`${JSON.stringify(result)}\n`);
}
