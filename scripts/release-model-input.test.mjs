import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
	createModelDataManifest,
	groupProviderModelData,
	MODEL_DATA_MANIFEST_FILE,
} from "../packages/ai/scripts/model-data.ts";

const ROOT = join(import.meta.dirname, "..");
const TOOL = join(ROOT, "scripts", "release-model-input.mjs");

function writeRepo(repo, { withData = true } = {}) {
	const providersDirectory = join(repo, "packages", "ai", "src", "providers");
	mkdirSync(providersDirectory, { recursive: true });
	mkdirSync(join(repo, "scripts"), { recursive: true });
	writeFileSync(
		join(repo, "packages", "ai", "src", "models.generated.ts"),
		'import { TEST_PROVIDER_CLASSIFIER_MODELS, TEST_PROVIDER_IMAGE_MODELS, TEST_PROVIDER_MODELS } from "./providers/test-provider.models.ts";\n',
	);
	writeFileSync(join(providersDirectory, "test-provider.models.ts"), "// generated fixture shard\n");
	writeFileSync(join(repo, "scripts", "workflow-critical.txt"), "do not overwrite\n");

	const model = {
		type: "chat",
		id: "test-model",
		provider: "test-provider",
		api: "openai-completions",
		name: "Test model",
		baseUrl: "https://example.invalid/v1",
		input: ["text"],
		reasoning: false,
		contextWindow: 8192,
		maxTokens: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const { groups, structure } = groupProviderModelData("test-provider", [model]);
	const providerContent = `${JSON.stringify(groups, null, 2)}\n`;
	const manifestContent = `${JSON.stringify(createModelDataManifest({ "test-provider": structure }, { "test-provider.json": providerContent }, "2026-01-02T03:04:05.000Z"), null, 2)}\n`;
	if (withData) {
		const dataDirectory = join(providersDirectory, "data");
		mkdirSync(dataDirectory, { recursive: true });
		writeFileSync(join(dataDirectory, "test-provider.json"), providerContent);
		writeFileSync(join(dataDirectory, MODEL_DATA_MANIFEST_FILE), manifestContent);
	}
	return { providerContent, manifestContent };
}

function runTool(repo, args) {
	return spawnSync(process.execPath, [TOOL, ...args], { cwd: repo, encoding: "utf8" });
}

function writePackedFixture() {
	const directory = mkdtempSync(join(tmpdir(), "release-model-input-"));
	const repo = join(directory, "repo");
	const expected = writeRepo(repo);
	const bundle = join(directory, "github-release-model-input-test.json");
	const pack = runTool(repo, ["pack", bundle]);
	assert.equal(pack.status, 0, pack.stderr);
	const artifact = join(directory, "artifact");
	mkdirSync(artifact);
	copyFileSync(bundle, join(artifact, basename(bundle)));
	return { directory, repo, artifact, bundle, pack, expected };
}

function dataDirectory(repo) {
	return join(repo, "packages", "ai", "src", "providers", "data");
}

function fingerprintOf(output) {
	return /sha256:([0-9a-f]{64})/.exec(output)?.[1];
}

test("packs and installs byte-identical model data through one raw artifact file", () => {
	const { directory, repo, artifact, pack, expected } = writePackedFixture();
	try {
		rmSync(dataDirectory(repo), { recursive: true, force: true });
		const result = runTool(repo, ["install", artifact]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /Installed release model input \(1 providers, sha256:[0-9a-f]{64}\)/);
		assert.equal(fingerprintOf(result.stdout), fingerprintOf(pack.stdout));
		assert.equal(readFileSync(join(dataDirectory(repo), "test-provider.json"), "utf8"), expected.providerContent);
		assert.equal(readFileSync(join(dataDirectory(repo), MODEL_DATA_MANIFEST_FILE), "utf8"), expected.manifestContent);
		assert.equal(readFileSync(join(repo, "scripts", "workflow-critical.txt"), "utf8"), "do not overwrite\n");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("pack fails closed when generated data is missing", () => {
	const directory = mkdtempSync(join(tmpdir(), "release-model-input-"));
	const repo = join(directory, "repo");
	try {
		writeRepo(repo, { withData: false });
		const bundle = join(directory, "input.json");
		const result = runTool(repo, ["pack", bundle]);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Generated model data directory does not exist/);
		assert.throws(() => readFileSync(bundle), /ENOENT/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("install rejects non-regular artifact entries instead of extracting links or directories", () => {
	const { directory, repo, artifact, bundle } = writePackedFixture();
	try {
		rmSync(join(artifact, basename(bundle)));
		mkdirSync(join(artifact, "nested"));
		const result = runTool(repo, ["install", artifact]);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /artifact entry is not a regular file: nested/);
		assert.equal(readFileSync(join(repo, "scripts", "workflow-critical.txt"), "utf8"), "do not overwrite\n");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("install rejects a bundle whose file set does not match the checked-out catalog", () => {
	const { directory, repo, artifact, bundle } = writePackedFixture();
	try {
		const artifactFile = join(artifact, basename(bundle));
		const parsed = JSON.parse(readFileSync(artifactFile, "utf8"));
		delete parsed.files["test-provider.json"];
		writeFileSync(artifactFile, JSON.stringify(parsed));
		rmSync(dataDirectory(repo), { recursive: true, force: true });
		const result = runTool(repo, ["install", artifact]);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /raw input files do not match the generated catalog; missing: test-provider\.json/);
		assert.throws(() => readFileSync(join(dataDirectory(repo), MODEL_DATA_MANIFEST_FILE)), /ENOENT/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("install rejects tampered artifact content before writing model data", () => {
	const { directory, repo, artifact, bundle } = writePackedFixture();
	try {
		const artifactFile = join(artifact, basename(bundle));
		const parsed = JSON.parse(readFileSync(artifactFile, "utf8"));
		const tampered = `${Buffer.from(parsed.files["test-provider.json"], "base64").toString("utf8")}\n`;
		parsed.files["test-provider.json"] = Buffer.from(tampered).toString("base64");
		writeFileSync(artifactFile, JSON.stringify(parsed));
		rmSync(dataDirectory(repo), { recursive: true, force: true });
		const result = runTool(repo, ["install", artifact]);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /raw input fingerprint mismatch/);
		assert.throws(() => readFileSync(join(dataDirectory(repo), MODEL_DATA_MANIFEST_FILE)), /ENOENT/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
