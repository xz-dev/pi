#!/usr/bin/env bun
// Load extension entries with whichever loader PI_EXTENSION_LOADER selects and write a JSON receipt.
// Stdout is not used for the receipt: importing the agent can log. Set PI_LOADER_PROBE_OUT.

import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const started = performance.now();
const outPath = process.env.PI_LOADER_PROBE_OUT;

function userArgs() {
	const args = process.argv.slice(1);
	const scriptArg = args[0] ?? "";
	if (scriptArg.includes("extension-loader-probe")) return args.slice(1);
	return args;
}

function emit(payload) {
	const text = `${JSON.stringify(payload)}\n`;
	if (outPath) writeFileSync(outPath, text);
	else process.stdout.write(text);
}

const args = userArgs();
const { extensionLoaderKind, loadExtensions } = await import(
	"../packages/coding-agent/src/core/extensions/loader.ts"
);
const importMs = Math.round(performance.now() - started);

if (args[0] === "--import-only") {
	emit({
		ok: true,
		phase: "import",
		loader: extensionLoaderKind(),
		importMs,
		bun: process.versions.bun ?? null,
		binary: import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN"),
	});
	process.exit(0);
}

const entries = args.filter((arg) => arg !== "--");
if (entries.length === 0) {
	emit({ ok: false, phase: "load", loader: extensionLoaderKind(), importMs, error: "no extension entries" });
	process.exit(2);
}

async function sealProbe(probe) {
	if (!probe || typeof probe !== "object" || !("sdk" in probe)) return probe ?? null;
	try {
		const { hostExtensionModule } = await import(
			"../packages/coding-agent/src/core/extensions/bun-native-loader.ts"
		);
		const host = hostExtensionModule("typebox");
		const hostType = host && typeof host === "object" ? host.Type : undefined;
		probe.singleton = probe.sdk === hostType;
	} catch (error) {
		probe.singleton = false;
		probe.singletonError = error instanceof Error ? error.message : String(error);
	}
	delete probe.sdk;
	return probe;
}

const loadStarted = performance.now();
try {
	// Match the fork default: attributed extension callbacks may use the Node toolchain.
	// An omitted policy disables it, which would hide the process-boundary PATH shim.
	const result = await loadExtensions(entries, process.cwd(), undefined, undefined, {
		exclusions: [],
		isExtensionAllowed: () => true,
	});
	const loadMs = Math.round(performance.now() - loadStarted);
	const extensions = result.extensions.map((extension) => ({
		path: extension.path,
		tools: [...extension.tools.keys()],
		commands: [...extension.commands.keys()],
		handlers: [...extension.handlers.keys()],
		flags: [...extension.flags.keys()],
	}));
	const failed = result.errors.length > 0 || extensions.length !== entries.length;
	emit({
		ok: !failed,
		phase: "load",
		loader: extensionLoaderKind(),
		importMs,
		loadMs,
		bun: process.versions.bun ?? null,
		binary: import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN"),
		errors: result.errors,
		extensions,
		load: globalThis.__piExtensionLoad ?? null,
		probe: await sealProbe(globalThis.__piLoaderProbe ?? null),
	});
	process.exit(failed ? 1 : 0);
} catch (error) {
	const loadMs = Math.round(performance.now() - loadStarted);
	emit({
		ok: false,
		phase: "load",
		loader: extensionLoaderKind(),
		importMs,
		loadMs,
		bun: process.versions.bun ?? null,
		binary: import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN"),
		error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
		stack: error instanceof Error ? error.stack : undefined,
		load: globalThis.__piExtensionLoad ?? null,
		probe: await sealProbe(globalThis.__piLoaderProbe ?? null),
	});
	process.exit(1);
}
