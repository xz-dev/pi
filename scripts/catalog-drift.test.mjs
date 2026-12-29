import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createModelDataManifest, readModelDataStructure } from "../packages/ai/scripts/model-data.ts";

const root = resolve(import.meta.dirname, "..");

// Exercise the real AI config: filtering a whole title would also lose the live price check.
test("CI isolates only retired upstream fixtures and reactivates them when the catalog changes", (t) => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-catalog-drift-"));
	t.after(() => rmSync(tmp, { recursive: true, force: true }));
	const ai = join(tmp, "packages/ai");
	const data = join(ai, "src/providers/data");
	mkdirSync(data, { recursive: true });
	mkdirSync(join(ai, "test"));
	writeFileSync(join(ai, "src/models.generated.ts"), [
		'import { ZAI_CLASSIFIER_MODELS, ZAI_IMAGE_MODELS, ZAI_MODELS } from "./providers/zai.models.ts";',
		'import { GITHUB_COPILOT_CLASSIFIER_MODELS, GITHUB_COPILOT_IMAGE_MODELS, GITHUB_COPILOT_MODELS } from "./providers/github-copilot.models.ts";',
	].join("\n"));
	writeFileSync(join(ai, "src/providers/zai.models.ts"), "");
	writeFileSync(join(ai, "src/providers/github-copilot.models.ts"), "");
	function catalog(ids) {
		const api = "openai-completions";
		const rows = ids.map((id) => [`chat:${id}`, {
			id, api, type: "chat", name: id, provider: "zai", input: ["text"], baseUrl: "https://example.invalid",
			reasoning: true, contextWindow: 1000, maxTokens: 100, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		}]);
		const contents = JSON.stringify({ [api]: Object.fromEntries(rows) });
		writeFileSync(join(data, "zai.json"), contents);
		const copilot = JSON.stringify({ [api]: Object.fromEntries(rows.map(([key, model]) => [key, { ...model, provider: "github-copilot" }])) });
		writeFileSync(join(data, "github-copilot.json"), copilot);
		const manifest = createModelDataManifest(readModelDataStructure(ai), { "zai.json": contents, "github-copilot.json": copilot }, new Date().toISOString());
		writeFileSync(join(data, ".manifest.json"), JSON.stringify(manifest));
	}
	function run(price, ci = "true", file = "zai-coding-plan-models.test.ts") {
		writeFileSync(join(ai, "test/zai-coding-plan-models.test.ts"), `
			const getBuiltinModel = () => ({ cost: 1 });
			it("uses API-equivalent reference costs for Coding Plan models", () => {
				expect(getBuiltinModel("zai", "gone").cost, "restored price").toBe(2);
				expect(getBuiltinModel("zai", "live").cost, "live price").toBe(${price});
			});
		`);
		const result = spawnSync(process.execPath, [
			join(root, "node_modules/vitest/dist/cli.js"), "--run", "--config", join(root, "packages/ai/vitest.config.ts"),
			`test/${file}`,
		], { cwd: ai, encoding: "utf8", env: { ...process.env, CI: ci, GITHUB_ACTIONS: "" }, timeout: 30000 });
		if (result.error) throw result.error;
		return { status: result.status, log: result.stdout + result.stderr };
	}
	catalog(["live"]);
	const masked = run(1);
	assert.equal(masked.status, 0, masked.log);
	assert.match(masked.log, /::warning::.*zai chat models gone/);
	const unfiltered = run(1, "");
	assert.equal(unfiltered.status, 1, unfiltered.log);
	assert.match(unfiltered.log, /restored price/);
	const regression = run(2);
	assert.equal(regression.status, 1, regression.log);
	assert.match(regression.log, /live price/);
	const choices = "openai-completions-tool-choice.test.ts";
	writeFileSync(join(ai, "test", choices), `
		const getModel = (_, id) => id === "live" ? { cost: 1 } : undefined;
		describe("openai-completions tool_choice", () => {
			it("omits tool_stream when no tools are provided", () => {
				const retired = getModel("zai", "gone");
				expect(getModel("zai", "live").cost, "independent check").toBe(2);
			});
		});
	`);
	const mixed = run(1, "true", choices);
	assert.equal(mixed.status, 1, mixed.log);
	assert.match(mixed.log, /independent check/);
	const types = "model-catalog-types.test.ts";
	function copilotCase(extra = "") {
		writeFileSync(join(ai, "test", types), `
			const GITHUB_COPILOT_MODELS = { live: { api: "wrong" } };
			it("routes GitHub Copilot Grok 4.5 through the Responses API", () => {
				expectTypeOf(GITHUB_COPILOT_MODELS["gone"].api).toEqualTypeOf<"openai-responses">();
				expect(GITHUB_COPILOT_MODELS["gone"].api).toBe("openai-responses");
				${extra}
			});
			it("other live models", () => { expect(GITHUB_COPILOT_MODELS["live"].api).toBe("wrong"); });
		`);
		return run(1, "true", types);
	}
	const unavailable = copilotCase();
	assert.equal(unavailable.status, 0, unavailable.log);
	assert.match(unavailable.log, /::warning::.*github-copilot chat models gone/);
	const live = copilotCase('expect(GITHUB_COPILOT_MODELS["live"].api).toBe("openai-responses");');
	assert.equal(live.status, 1, live.log);
	assert.match(live.log, /wrong/);
	catalog(["live", "gone"]);
	const available = copilotCase();
	assert.equal(available.status, 1, available.log);
	assert.match(available.log, /reading 'api'/);
	assert.doesNotMatch(available.log, /::warning::/);
	const restored = run(1);
	assert.equal(restored.status, 1, restored.log);
	assert.match(restored.log, /restored price/);
	assert.doesNotMatch(restored.log, /::warning::/);
	writeFileSync(join(data, "zai.json"), "{}");
	const corrupt = run(1);
	assert.equal(corrupt.status, 1, corrupt.log);
	assert.match(corrupt.log, /no generated model data/);
});
