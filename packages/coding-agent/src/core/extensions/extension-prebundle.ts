/** Load the checkout's esbuild bundler when this process can see it. */

export type PrebundleResult =
	| { ok: true; relativePath: string; bytes: number; ms: number; warnings: string[] }
	| { ok: false; error: string };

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

function prebundleScriptHref(): string {
	// Five levels up from src/core/extensions or dist/core/extensions is the repo root.
	// A published package and a compiled binary do not contain scripts/, and the import fails.
	const relativePath = ["..", "..", "..", "..", "..", "scripts", "extension-prebundle.mjs"].join("/");
	return new URL(relativePath, import.meta.url).href;
}

/** Bundle `entry` to a content-addressed file under `root/.pi-bundles`. */
export async function prebundleExtensionEntry(entry: string, root: string): Promise<PrebundleResult> {
	let loaded: unknown;
	try {
		loaded = await import(prebundleScriptHref());
	} catch {
		return { ok: false, error: "esbuild is not available" };
	}
	// The script is this repo's bundler, loaded only when the checkout is present.
	if (
		typeof loaded !== "object" ||
		loaded === null ||
		!("prebundleExtensionEntry" in loaded) ||
		typeof loaded.prebundleExtensionEntry !== "function"
	) {
		return { ok: false, error: "esbuild is not available" };
	}
	const result: unknown = await loaded.prebundleExtensionEntry(entry, root);
	if (typeof result !== "object" || result === null || !("ok" in result)) {
		return { ok: false, error: "esbuild is not available" };
	}
	return result as PrebundleResult;
}
