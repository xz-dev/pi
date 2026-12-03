import { expect, it } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import zai from "../catalog/providers/zai.ts";
import zaiCodingCn from "../catalog/providers/zai-coding-cn.ts";
import type { ModelsDevV2Model } from "../catalog/sources/models-dev.ts";
import { getBuiltinModel } from "../src/providers/all.ts";

it("exposes GLM-5.3-Flash on the China Coding Plan catalog", () => {
	const model = getBuiltinModel("zai-coding-cn", "glm-5.3-flash");

	expect(model).toMatchObject({
		id: "glm-5.3-flash",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	expect(getBuiltinModel("zai", "glm-5.2").cost).toEqual({
		input: 1.4,
		output: 4.4,
		cacheRead: 0.26,
		cacheWrite: 0,
	});
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		for (const id of ["glm-5.3", "glm-5.4"] as const) {
			expect(getBuiltinModel(provider, id).cost).toEqual({
				input: 1.4,
				output: 4.4,
				cacheRead: 0.26,
				cacheWrite: 0,
			});
		}
	}
});

it("keeps zero costs for Coding Plan models without a matching API price", () => {
	const planModel: ModelsDevV2Model = {
		id: "glm-plan-fixture",
		name: "GLM plan fixture",
		type: "chat",
		modalities: { input: ["text"], output: ["text"] },
		capabilities: { tools: { supported: true }, reasoning: { supported: false } },
		api: {},
	};
	const plan = { models: { [planModel.id]: planModel } };
	const catalog = buildCatalog(
		[zai, zaiCodingCn],
		{
			modelsDev: { "zai-coding-plan": plan, "zhipuai-coding-plan": plan },
			modelsDevDecisions: {},
			openRouter: { chat: [], images: [], classifiers: [] },
			aiGateway: { chat: [], classifiers: [] },
			nvidiaModelIds: new Map(),
			radius: { chat: [], images: [], classifiers: [] },
		},
		true,
	);

	for (const provider of ["zai", "zai-coding-cn"]) {
		expect(catalog[provider].chat).toMatchObject([
			{ id: planModel.id, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		]);
	}
});
