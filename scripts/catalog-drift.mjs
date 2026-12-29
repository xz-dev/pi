// CI-only Vitest collection filter. Never infer a retired fixture from a test failure.
import { dirname, join } from "node:path";
import { readModelDataStructure, validateModelDataDirectory } from "../packages/ai/scripts/model-data.ts";

// Scope by upstream file, suite and case, not by model version. Unknown tests run normally.
const scopes = {
	"model-catalog-types.test.ts": {
		provider: "github-copilot",
		titles: ["routes GitHub Copilot Grok 4.5 through the Responses API"],
	},
	"openai-responses-compat.test.ts": {
		provider: "openai",
		suite: "openai-responses provider defaults",
		titles: [
			"sends none reasoning effort for OpenAI %s when no reasoning is requested",
			"omits reasoning effort for OpenAI %s when off is unsupported",
		],
	},
	"openai-completions-tool-choice.test.ts": {
		provider: "zai",
		suite: "openai-completions tool_choice",
		titles: [
			"enables tool_stream for supported z.ai models with tools",
			"stores z.ai tool_stream support in model compat metadata",
			"stores z.ai effort metadata",
			"maps z.ai GLM-5.2 thinking levels to reasoning_effort",
			"preserves z.ai thinking when replaying reasoning_content",
			"omits z.ai GLM-5.2 reasoning_effort when thinking is off",
			"respects explicit z.ai tool_stream compat override",
			"omits tool_stream when no tools are provided",
			"maps non-standard provider finish_reason values to stopReason error",
			"sends max_tokens for Z.AI completions models",
		],
	},
	"providers.test.ts": {
		provider: "amazon-bedrock",
		suite: "builtin providers",
		titles: ["records known direct-provider image request limits"],
	},
	"zai-coding-plan-models.test.ts": {
		provider: "zai",
		titles: ["uses API-equivalent reference costs for Coding Plan models"],
	},
};

/** Use Vite's parsed JavaScript after type erasure. No fixture or catalog files are written. */
export function catalogDrift() {
	let catalog;
	return {
		name: "pi-upstream-catalog-drift",
		transform(code, file) {
			const name = file.split("/packages/ai/test/")[1];
			if (!Object.hasOwn(scopes, name)) return;
			const { provider, suite, titles } = scopes[name];
			if (!catalog) {
				const root = dirname(dirname(file));
				const structure = readModelDataStructure(root);
				validateModelDataDirectory(structure, join(root, "src/providers/data"));
				catalog = structure;
			}
			const models = catalog[provider];
			if (!models || !Object.keys(models).some((key) => key.startsWith("chat:"))) {
				throw new Error(`No chat catalog for ${provider}`);
			}
			const { body } = this.parse(code);
			const tests = suite
				? body.find(({ expression }) => expression?.callee?.name === "describe" && expression.arguments[0]?.value === suite)
						?.expression.arguments[1]?.body?.body
				: body;
			const edits = [];
			for (const { expression: call } of tests ?? []) {
				const title = call?.arguments?.[0]?.value;
				if (!titles.includes(title)) continue;
				const missing = new Set();
				const absent = (id) => {
					if (typeof id !== "string" || Object.hasOwn(models, `chat:${id}`)) return false;
					missing.add(id);
					return true;
				};
				const changes = maskCase(call, provider, absent, code);
				if (!changes.length) continue;
				console.warn(
					`::warning::${name}: unavailable ${provider} chat models ${[...missing].join(", ")} in ${title}`,
				);
				edits.push(...changes);
			}
			if (!edits.length) return;
			for (const [node, text] of edits.reverse()) {
				const lines = code.slice(node.start, node.end).split("\n").length - 1;
				code = code.slice(0, node.start) + text + "\n".repeat(lines) + code.slice(node.end);
			}
			return { code, map: null };
		},
	};
}

function maskCase(call, provider, absent, code) {
	const fn = call.arguments[1];
	if (fn?.body?.type !== "BlockStatement") return [];
	const body = fn.body.body;
	const first = body[0];
	const lookup = (node) => {
		if (node?.callee?.name === "getModel" && node.arguments[0]?.value === provider) return node.arguments[1];
	};
	const each = call.callee.callee;
	// Never skip a callback wholesale if it acquired another independent model check.
	const rest = (node) => code.slice(node.end, fn.body.end);
	const otherLookups = (node) => /\bget(?:Builtin)?Model\s*\(/.test(rest(node));
	const skip = [[each?.object ?? call.callee, "it.skip"]];
	function filterRows(array, idOf, empty) {
		if (array?.type !== "ArrayExpression" || array.elements.some((row) => typeof idOf(row) !== "string")) return [];
		const keep = array.elements.filter((row) => !absent(idOf(row)));
		if (keep.length === array.elements.length) return [];
		if (!keep.length) return empty;
		return [[array, `[${keep.map((row) => code.slice(row.start, row.end)).join(", ")}]`]];
	}

	if (each?.object?.name === "it" && each.property.name === "each") {
		const id = lookup(first?.declarations?.[0]?.init);
		if (!id?.name || id.name !== fn.params[0]?.name || otherLookups(first)) return [];
		return filterRows(call.callee.arguments[0], (row) => row?.value, skip);
	}
	if (call.callee.name !== "it") return [];
	if (first?.type === "ForOfStatement") {
		const id = lookup(first.body.body?.[0]?.declarations?.[0]?.init);
		if (!id?.name || id.name !== first.left.declarations?.[0]?.id.name) return [];
		return filterRows(first.right, (row) => row?.value, body.length === 1 ? skip : [[first.right, "[]"]]);
	}
	// The finish_reason case sets up mock chunks before its only model lookup.
	const setup = first?.expression;
	const mock = setup?.type === "AssignmentExpression" && setup.left.object?.name === "mockState" && setup.left.property?.name === "chunks";
	const init = body[mock ? 1 : 0]?.declarations?.[0]?.init;
	if (init && otherLookups(init)) return [];
	if (absent(lookup(init)?.value)) return skip;
	if (init?.type === "ArrayExpression") return filterRows(init, (row) => lookup(row)?.value, skip);

	// Both expectTypeOf and expect evaluate the catalog lookup at runtime.
	const retired = body.filter((statement) => {
		const text = code.slice(statement.start, statement.end);
		if (provider === "github-copilot") {
			const access = /^expect(?:TypeOf)?\(GITHUB_COPILOT_MODELS\["([^"]+)"\]\.api\)\.(?:toEqualTypeOf\(\)|toBe\("openai-responses"\));?$/.exec(text);
			return absent(access?.[1]);
		}
		// A single callback can price several models. Keep every independent live assertion.
		const match = /^expect\(get(?:Builtin)?Model\("([^"]+)", "([^"]+)"\)/.exec(text);
		return match?.[1] === provider && absent(match[2]);
	});
	return retired.length && retired.length === body.length ? skip : retired.map((statement) => [statement, ""]);
}
