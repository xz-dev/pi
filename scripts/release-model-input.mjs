#!/usr/bin/env node
// Pack and install the release run's single raw model-input artifact without archive extraction.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	MODEL_DATA_MANIFEST_FILE,
	readModelDataProviderIds,
	validateGeneratedModelData,
} from "../packages/ai/scripts/model-data.ts";

const BUNDLE_SCHEMA_VERSION = 1;

function fail(message) {
	console.error(`release model input: ${message}`);
	process.exit(1);
}

function sorted(values) {
	return [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function usage() {
	fail("usage: node scripts/release-model-input.mjs pack <output-file> | install <downloaded-artifact-directory>");
}

function packageRoot() {
	return join(process.cwd(), "packages", "ai");
}

function expectedFiles(root) {
	const providerIds = readModelDataProviderIds(root);
	return {
		providerIds,
		files: sorted([...providerIds.map((providerId) => `${providerId}.json`), MODEL_DATA_MANIFEST_FILE]),
	};
}

function describeFileMismatch(expectedFiles, actualFiles) {
	const expected = new Set(expectedFiles);
	const actual = new Set(actualFiles);
	const missing = expectedFiles.filter((file) => !actual.has(file));
	const extra = actualFiles.filter((file) => !expected.has(file));
	return (
		`${missing.length > 0 ? `; missing: ${missing.join(", ")}` : ""}` +
		`${extra.length > 0 ? `; extra: ${extra.join(", ")}` : ""}`
	);
}

function assertExactFileSet(label, expected, actual) {
	if (actual.length !== expected.length || actual.some((file, index) => file !== expected[index])) {
		fail(`${label} do not match the generated catalog${describeFileMismatch(expected, actual)}`);
	}
}

function fingerprint(contents) {
	const hash = createHash("sha256");
	for (const [file, content] of contents) {
		hash.update(file).update("\0").update(content).update("\0");
	}
	return hash.digest("hex");
}

function readGeneratedInput(root) {
	const dataDirectory = join(root, "src", "providers", "data");
	if (!statSync(dataDirectory, { throwIfNoEntry: false })?.isDirectory()) {
		fail(`Generated model data directory does not exist: ${dataDirectory}`);
	}
	validateGeneratedModelData(root);
	const { providerIds, files } = expectedFiles(root);
	const entries = readdirSync(dataDirectory, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile()) fail(`generated data entry is not a regular file: ${entry.name}`);
	}
	assertExactFileSet("generated data files", files, sorted(entries.map((entry) => entry.name)));
	const contents = new Map(files.map((file) => [file, readFileSync(join(dataDirectory, file))]));
	return { providerIds, contents, fingerprint: fingerprint(contents) };
}

function pack(outputFile) {
	const root = packageRoot();
	const input = readGeneratedInput(root);
	const files = Object.fromEntries(
		[...input.contents].map(([file, content]) => [file, content.toString("base64")]),
	);
	writeFileSync(
		outputFile,
		`${JSON.stringify({ schemaVersion: BUNDLE_SCHEMA_VERSION, fingerprint: input.fingerprint, files })}\n`,
	);
	console.log(`Packed release model input (${input.providerIds.length} providers, sha256:${input.fingerprint}).`);
}

function readBundleFile(artifactDirectory) {
	if (!statSync(artifactDirectory, { throwIfNoEntry: false })?.isDirectory()) {
		fail(`artifact directory does not exist: ${artifactDirectory}`);
	}
	const entries = readdirSync(artifactDirectory, { withFileTypes: true });
	if (entries.length !== 1) fail(`artifact directory must contain exactly one raw input file, found ${entries.length}`);
	const [entry] = entries;
	if (!entry.isFile()) fail(`artifact entry is not a regular file: ${entry.name}`);
	return readFileSync(join(artifactDirectory, entry.name), "utf8");
}

function decodeBundle(rawBundle, root) {
	let bundle;
	try {
		bundle = JSON.parse(rawBundle);
	} catch (error) {
		fail(`raw input is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (typeof bundle !== "object" || bundle === null || Array.isArray(bundle)) fail("raw input must contain an object");
	if (bundle.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
		fail(`raw input schema is ${JSON.stringify(bundle.schemaVersion)}, expected ${BUNDLE_SCHEMA_VERSION}`);
	}
	if (typeof bundle.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(bundle.fingerprint)) {
		fail("raw input has no valid content fingerprint");
	}
	if (typeof bundle.files !== "object" || bundle.files === null || Array.isArray(bundle.files)) {
		fail("raw input has no file object");
	}

	const { providerIds, files } = expectedFiles(root);
	assertExactFileSet("raw input files", files, sorted(Object.keys(bundle.files)));
	const contents = new Map();
	for (const file of files) {
		const encoded = bundle.files[file];
		if (typeof encoded !== "string") fail(`raw input file ${file} is not base64 text`);
		const content = Buffer.from(encoded, "base64");
		if (content.toString("base64") !== encoded) fail(`raw input file ${file} is not canonical base64`);
		contents.set(file, content);
	}
	const actualFingerprint = fingerprint(contents);
	if (actualFingerprint !== bundle.fingerprint) {
		fail(`raw input fingerprint mismatch: expected ${bundle.fingerprint}, got ${actualFingerprint}`);
	}
	return { providerIds, contents, fingerprint: actualFingerprint };
}

function install(artifactDirectory) {
	const root = packageRoot();
	const input = decodeBundle(readBundleFile(artifactDirectory), root);
	const dataDirectory = join(root, "src", "providers", "data");
	rmSync(dataDirectory, { recursive: true, force: true });
	mkdirSync(dataDirectory, { recursive: true });
	for (const [file, content] of input.contents) {
		writeFileSync(join(dataDirectory, file), content);
	}
	validateGeneratedModelData(root);
	console.log(`Installed release model input (${input.providerIds.length} providers, sha256:${input.fingerprint}).`);
}

const [command, argument] = process.argv.slice(2);
if (process.argv.length !== 4) usage();
if (command === "pack") {
	pack(resolve(argument));
} else if (command === "install") {
	install(resolve(argument));
} else {
	usage();
}
