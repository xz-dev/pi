/** Bundle one extension entry with Bun.build, which the compiled binary already contains. */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { countExtensionBuild } from "./extension-startup-diagnostics.ts";
import { EXTENSION_COMPAT_RULE_VERSION } from "./extension-startup-store.ts";
import {
	EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE,
	EXTENSION_NODE_FALLBACK_MODULE_MODULE,
} from "./node-fallback-transform.ts";

export type PrebundleResult =
	| {
			ok: true;
			relativePath: string;
			absolutePath: string;
			digest: string;
			bytes: number;
			ms: number;
			warnings: string[];
			inputs: string[];
			ruleVersion: number;
	  }
	| { ok: false; error: string; transient: boolean };

const BUNDLE_DIR = ".pi-bundles";
const SOURCE_LOADER: Record<string, "ts" | "tsx" | "js" | "jsx" | "json"> = {
	".ts": "ts",
	".tsx": "tsx",
	".js": "js",
	".mjs": "js",
	".cjs": "js",
	".jsx": "jsx",
	".json": "json",
};

interface BunBuildOutput {
	path: string;
	text(): Promise<string>;
}

interface BunBuildResult {
	success: boolean;
	logs: Array<{ message: string }>;
	outputs: BunBuildOutput[];
	metafile?: { inputs?: Record<string, unknown> };
}

interface BunResolveArgs {
	path: string;
	importer: string;
	kind: string;
}

interface BunLoadArgs {
	path: string;
}

interface BunPluginBuilder {
	onResolve(
		options: { filter: RegExp },
		callback: (args: BunResolveArgs) => { path: string; external?: boolean } | undefined,
	): void;
	onLoad(
		options: { filter: RegExp },
		callback: (args: BunLoadArgs) => { contents: string; loader: string } | undefined,
	): void;
}

declare const Bun:
	| {
			build(options: {
				entrypoints: string[];
				outdir: string;
				naming: string;
				target: "bun";
				format: "esm";
				packages: "bundle";
				conditions: string[];
				sourcemap: "none";
				metafile: true;
				plugins: Array<{ name: string; setup(build: BunPluginBuilder): void }>;
			}): Promise<BunBuildResult>;
	  }
	| undefined;

/** Host SDK specifiers. They match the keys of `VIRTUAL_MODULES` and stay one shared copy. */
export function isHostExtensionSpecifier(specifier: string): boolean {
	return (
		specifier === "typebox" ||
		specifier.startsWith("typebox/") ||
		specifier.startsWith("@sinclair/typebox") ||
		specifier.startsWith("@earendil-works/pi-") ||
		specifier.startsWith("@mariozechner/pi-")
	);
}

function rewriteImportMeta(source: string, filename: string): string {
	if (!source.includes("import.meta.")) return source;
	const url = JSON.stringify(pathToFileURL(filename).href);
	const file = JSON.stringify(filename);
	const dir = JSON.stringify(dirname(filename));
	return source
		.replaceAll("import.meta.dirname", dir)
		.replaceAll("import.meta.filename", file)
		.replaceAll("import.meta.url", url);
}

function packageRoot(resolvedFile: string): string | undefined {
	let dir = dirname(resolvedFile);
	for (;;) {
		const manifestPath = join(dir, "package.json");
		if (existsSync(manifestPath)) {
			try {
				const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (
					typeof manifest === "object" &&
					manifest !== null &&
					"name" in manifest &&
					typeof manifest.name === "string"
				) {
					return dir;
				}
			} catch {
				return undefined;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function isNativePackage(dir: string): boolean {
	return existsSync(join(dir, "binding.gyp")) || existsSync(join(dir, "prebuilds"));
}

function fallbackSpecifier(specifier: string): string | undefined {
	if (specifier === "child_process" || specifier === "node:child_process") {
		return EXTENSION_NODE_FALLBACK_CHILD_PROCESS_MODULE;
	}
	if (specifier === "module" || specifier === "node:module") return EXTENSION_NODE_FALLBACK_MODULE_MODULE;
	return undefined;
}

function rewriteModuleSpecifiers(source: string): string {
	return source.replace(
		/(\bfrom\s*|\bimport\s*\(\s*|\brequire\(\s*|\bimport\s*)(["'])((?:node:)?(?:child_process|module))\2/g,
		(match, prefix: string, quote: string, specifier: string) => {
			const replacement = fallbackSpecifier(specifier);
			if (!replacement) return match;
			return `${prefix}${quote}${replacement}${quote}`;
		},
	);
}

const bundleReads: string[] = [];

function prebundlePlugin() {
	return {
		name: "pi-extension-prebundle",
		setup(build: BunPluginBuilder) {
			// Bun does not call onResolve for node: builtins, so the specifier is rewritten here.
			// import.meta.url stays the output file unless this plugin substitutes the source URL.
			build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) => {
				bundleReads.push(args.path);
				let source: string;
				try {
					source = readFileSync(args.path, "utf8");
				} catch {
					return undefined;
				}
				const rewritten = rewriteImportMeta(rewriteModuleSpecifiers(source), args.path);
				if (rewritten === source) return undefined;
				const loader = SOURCE_LOADER[extname(args.path)] ?? "js";
				return { contents: rewritten, loader };
			});
			build.onResolve({ filter: /^pi-internal-extension-node-fallback/ }, (args) => {
				return { path: args.path, external: true };
			});
			build.onResolve({ filter: /\.node$/ }, (args) => {
				const path = args.path.startsWith("/") ? args.path : resolve(dirname(args.importer), args.path);
				return { path, external: true };
			});
			build.onResolve({ filter: /^[^./]/ }, (args) => {
				if (args.kind === "entry-point") return undefined;
				if (args.path.startsWith("node:") || isHostExtensionSpecifier(args.path)) {
					return { path: args.path, external: true };
				}
				let resolved: string;
				try {
					resolved = createRequire(args.importer).resolve(args.path);
				} catch {
					return undefined;
				}
				const root = packageRoot(resolved);
				if (root && isNativePackage(root)) return { path: resolved, external: true };
				return undefined;
			});
		},
	};
}

/** Bundle `entry` to a content-addressed file under `root/.pi-bundles`. */
export async function prebundleExtensionEntry(entry: string, root: string): Promise<PrebundleResult> {
	if (typeof Bun === "undefined" || typeof Bun.build !== "function") {
		return { ok: false, error: "Bun.build is not available", transient: true };
	}
	const bundleDir = join(root, BUNDLE_DIR);
	bundleReads.length = 0;
	mkdirSync(bundleDir, { recursive: true });
	const pendingName = `.pending-${randomBytes(8).toString("hex")}`;
	const started = performance.now();
	let result: BunBuildResult;
	try {
		result = await Bun.build({
			entrypoints: [entry],
			outdir: bundleDir,
			naming: `${pendingName}.mjs`,
			target: "bun",
			format: "esm",
			packages: "bundle",
			conditions: ["bun", "node", "import", "default"],
			sourcemap: "none",
			metafile: true,
			plugins: [prebundlePlugin()],
		});
	} catch (error) {
		const details =
			error instanceof AggregateError
				? error.errors.map((item) => (item instanceof Error ? item.message : String(item))).join("; ")
				: "";
		const message = error instanceof Error ? error.message : String(error);
		const errorText = details ? `${message}: ${details}` : message;
		const transient = /ENOSPC|EIO|EACCES|EPERM|not available/i.test(errorText);
		return { ok: false, error: errorText, transient };
	}
	countExtensionBuild();
	const output = result.outputs[0];
	if (!result.success || !output) {
		rmSync(join(bundleDir, `${pendingName}.mjs`), { force: true });
		const message = result.logs.map((log) => log.message).join("\n") || "Bun.build failed";
		return { ok: false, error: message, transient: false };
	}
	const pendingPath = output.path.length > 0 ? output.path : join(bundleDir, `${pendingName}.mjs`);
	const bytes = readFileSync(pendingPath);
	const digest = createHash("sha256").update(bytes).digest("hex");
	const relativePath = `${BUNDLE_DIR}/${digest.slice(0, 20)}.mjs`;
	const finalPath = join(root, relativePath);
	if (pendingPath !== finalPath) renameSync(pendingPath, finalPath);
	const inputs = new Set<string>();
	const addInput = (input: string) => {
		const candidates = [input, resolve(root, input), resolve(process.cwd(), input)];
		for (const candidate of candidates) {
			if (existsSync(candidate)) {
				inputs.add(candidate);
				return;
			}
		}
	};
	for (const input of bundleReads) addInput(input);
	for (const input of Object.keys(result.metafile?.inputs ?? {})) addInput(input);
	addInput(entry);
	return {
		ok: true,
		relativePath,
		absolutePath: finalPath,
		digest,
		bytes: bytes.length,
		ms: Math.round(performance.now() - started),
		warnings: result.logs.map((log) => log.message),
		inputs: [...inputs],
		ruleVersion: EXTENSION_COMPAT_RULE_VERSION,
	};
}

async function importValue(href: string): Promise<number> {
	const namespace = (await import(href)) as { value: number };
	return namespace.value;
}

/** Show what an in-process reload sees after a source edit and a rebundle. */
export async function measureReload(directory: string): Promise<{
	first: number;
	sameProcessStale: number;
	samePathAfterRebuild: number;
	queryAfterRebuild: number;
	newPath: number;
	bundleMs: number;
}> {
	const sourceDir = join(directory, "source");
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(sourceDir, { recursive: true });
	const entry = join(sourceDir, "index.js");
	writeFileSync(entry, "export const value = 1;\nexport default function () {}\n");
	const first = await prebundleExtensionEntry(entry, join(directory, "out"));
	if (!first.ok) throw new Error(first.error);
	const firstHref = pathToFileURL(join(directory, "out", first.relativePath)).href;
	const loaded = await importValue(firstHref);
	writeFileSync(entry, "export const value = 2;\nexport default function () {}\n");
	const sameProcessStale = await importValue(firstHref);
	const rebuilt = await prebundleExtensionEntry(entry, join(directory, "out"));
	if (!rebuilt.ok) throw new Error(rebuilt.error);
	const samePathAfterRebuild = await importValue(firstHref);
	const queryAfterRebuild = await importValue(`${firstHref}?rev=2`);
	const newPath = await importValue(pathToFileURL(join(directory, "out", rebuilt.relativePath)).href);
	return {
		first: loaded,
		sameProcessStale,
		samePathAfterRebuild,
		queryAfterRebuild,
		newPath,
		bundleMs: first.ms,
	};
}
