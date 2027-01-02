import { expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

it.each(["openai-responses", "openai-codex-responses", "azure-openai-responses"] as const)(
	"%s leaves output sizing to the server unless the caller sets a limit",
	async (api) => {
		const model: Model<typeof api> = {
			api,
			provider: "test-gateway",
			id: "test-model",
			name: "Test Model",
			baseUrl: "https://gateway.example.invalid/v1",
			input: ["text"],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 4096,
		};
		const account = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }));
		const apiKey = api === "openai-codex-responses" ? `test.${account.toString("base64url")}.test` : "test";
		const payloads: unknown[] = [];
		for (const maxTokens of [undefined, 3072]) {
			await streamSimple(
				model,
				{ messages: [{ role: "user", content: "x".repeat(28_000), timestamp: 1 }] },
				{
					apiKey,
					transport: "sse",
					maxTokens,
					onPayload(payload) {
						payloads.push(payload);
					},
					fetch: async () => new Response(null, { status: 400 }),
				},
			).result();
		}
		expect(payloads).toHaveLength(2);
		expect(payloads[0]).not.toHaveProperty("max_output_tokens");
		expect(payloads[1]).toHaveProperty("max_output_tokens", 3072);
	},
);
