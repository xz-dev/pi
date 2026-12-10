// Install-time extension bundle. esbuild resolves TypeScript, conditional exports, and
// circular CommonJS while node_modules is visible. Pi then loads one ESM file.
// Host SDK packages stay external so the process keeps a single copy. Node builtins
// stay external so child_process is the real one. import.meta.url is rewritten to the
// source file so an extension can still read files next to its own source.

import { build } from "esbuild";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE_LOADER = {
	".ts": "ts",
	".tsx": "tsx",
	".js": "js",
	".mjs": "js",
	".cjs": "js",
	".jsx": "jsx",
	".json": "json",
};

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
	while (true) {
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
				// Leave the installed package in place. Bundling its JS moves __dirname and the addon cannot be found.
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

/** Bundle one extension entry. Returns the output path, byte size, and esbuild time. */
export async function prebundleExtension(entry, outfile) {
	mkdirSync(dirname(outfile), { recursive: true });
	const started = performance.now();
	const result = await build({
		absWorkingDir: dirname(entry),
		entryPoints: [entry],
		outfile,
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
	const bytes = statSync(outfile).size;
	return {
		ok: true,
		outfile,
		bytes,
		ms: Math.round(performance.now() - started),
		warnings: result.warnings.map((warning) => warning.text),
	};
}

/** Bundle every entry. One failure fails the set. */
export async function prebundleEntries(entries, directory) {
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
	const outputs = [];
	let ms = 0;
	let bytes = 0;
	try {
		for (let index = 0; index < entries.length; index++) {
			const outfile = join(directory, `bundle-${index}.mjs`);
			const bundled = await prebundleExtension(entries[index], outfile);
			outputs.push(bundled.outfile);
			ms += bundled.ms;
			bytes += bundled.bytes;
		}
		return { ok: true, outputs, ms, bytes };
	} catch (error) {
		return {
			ok: false,
			outputs,
			ms,
			bytes,
			error: error instanceof Error ? error.message : String(error),
		};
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
	const first = await prebundleExtension(entry, join(outDir, "a.mjs"));
	const firstHref = pathToFileURL(first.outfile).href;
	const loaded = await importValue(firstHref);
	writeFileSync(entry, "export const value = 2;\nexport default function () {}\n");
	const sameProcessStale = await importValue(firstHref);
	await prebundleExtension(entry, first.outfile);
	const samePathAfterRebuild = await importValue(firstHref);
	const queryAfterRebuild = await importValue(`${firstHref}?rev=2`);
	const second = await prebundleExtension(entry, join(outDir, "b.mjs"));
	const newPath = await importValue(pathToFileURL(second.outfile).href);
	return {
		first: loaded,
		sameProcessStale,
		samePathAfterRebuild,
		queryAfterRebuild,
		newPath,
		bundleMs: first.ms,
	};
}

if (process.argv[1]?.includes("extension-prebundle.mjs") && process.argv[2] === "--reload") {
	const result = await measureReload(process.argv[3]);
	process.stdout.write(`${JSON.stringify(result)}\n`);
}
