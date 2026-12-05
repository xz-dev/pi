import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { createAllTools } from "../../src/core/tools/index.ts";
import { createMcpToolDefinition, type McpToolCaller } from "../../src/extensions/mcp/tools.ts";
import { createHarness } from "./harness.ts";

const empty = Type.Object({});
const report = "mcp__reports__generate";
const result = { content: [{ type: "text" as const, text: "report ready" }], details: {} };
const wrap = (name: string) => fauxToolCall("long_turn", { func_data: { name, arguments: {} } });

function reportTool(
	callTool: McpToolCaller["callTool"],
	exposure: "direct" | "hidden" | "codemode" | "deferred" = "direct",
) {
	return createMcpToolDefinition({
		server: "reports",
		name: report,
		exposure,
		namespace: { name: "mcp__reports" },
		tool: { name: "generate", inputSchema: { type: "object", properties: {} } },
		timeoutMs: 60_000,
		getClient: async () => ({ callTool }),
	});
}

afterEach(() => vi.useRealTimers());

describe("background admission at the tool dispatch boundary", () => {
	it.for(["default", "denylist", "allowlist"] as const)(
		"applies %s policy to both direct MCP entry points",
		async (mode, { onTestFinished }) => {
			vi.useFakeTimers();
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const invoke = vi.fn(async () => {
				started.resolve();
				await finish.promise;
				return result;
			});
			const h = await createHarness({
				settings:
					mode === "default"
						? {}
						: mode === "denylist"
							? { disabledBackgroundToolCalls: [report] }
							: { backgroundToolCalls: {} },
				extensionFactories: [
					(pi) => {
						pi.registerTool(reportTool(invoke));
					},
				],
			});
			onTestFinished(() => {
				finish.resolve();
				h.cleanup();
			});
			await h.session.bindExtensions({});
			h.setResponses([fauxAssistantMessage(wrap(report)), fauxAssistantMessage("started or rejected")]);
			await h.session.prompt("Start report asynchronously");
			const registry = h.session.agent.managedExecutions;
			if (mode === "default") {
				expect(registry.list()).toMatchObject([{ kind: "long_turn", status: "running", toolName: report }]);
				expect(invoke).toHaveBeenCalledTimes(1);
			} else {
				expect(registry.list()).toEqual([]);
				expect(h.session.messages).toContainEqual(
					expect.objectContaining({ toolName: "long_turn", isError: true }),
				);
				expect(invoke).not.toHaveBeenCalled();
			}
			h.setResponses([fauxAssistantMessage(fauxToolCall(report, {})), fauxAssistantMessage("direct result")]);
			const direct = h.session.prompt("Call report directly");
			await started.promise;
			await vi.advanceTimersByTimeAsync(600_000);
			expect(registry.list().filter((t) => t.kind === "ordinary")).toHaveLength(mode === "default" ? 1 : 0);
			finish.resolve();
			await direct;
			expect(invoke).toHaveBeenCalledTimes(mode === "default" ? 2 : 1);
		},
	);

	it.for([true, false])(
		"applies background policy to a built-in shell (disabled=%s)",
		async (disabled, { onTestFinished }) => {
			vi.useFakeTimers();
			const finish = Promise.withResolvers<void>();
			const exec = vi.fn(async () => {
				await finish.promise;
				return { exitCode: 0 };
			});
			const { bash } = createAllTools(process.cwd(), { bash: { operations: { exec } } });
			const h = await createHarness({
				tools: [bash],
				initialActiveToolNames: ["bash", "long_turn"],
				settings: disabled ? { disabledBackgroundToolCalls: ["bash"] } : { backgroundToolCalls: {} },
			});
			onTestFinished(() => {
				finish.resolve();
				h.cleanup();
			});
			h.setResponses([
				fauxAssistantMessage(
					fauxToolCall("long_turn", { func_data: { name: "bash", arguments: { command: "demo" } } }),
				),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("Start shell");
			expect(exec).toHaveBeenCalledTimes(disabled ? 0 : 1);
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "demo" })),
				fauxAssistantMessage("done"),
			]);
			const p = h.session.prompt("Run shell directly");
			await vi.advanceTimersByTimeAsync(600_000);
			expect(h.session.agent.managedExecutions.list().filter((t) => t.kind === "ordinary")).toHaveLength(
				disabled ? 0 : 1,
			);
			finish.resolve();
			await p;
			expect(exec).toHaveBeenCalledTimes(disabled ? 1 : 2);
		},
	);

	it.for(["already-background", "foreground-child-in-flight"] as const)(
		"keeps a restricted MCP target foreground-only: %s",
		async (order, { onTestFinished }) => {
			vi.useFakeTimers();
			const childStarted = Promise.withResolvers<void>();
			const finishChild = Promise.withResolvers<void>();
			const callChild = Promise.withResolvers<void>();
			const childOutcome = Promise.withResolvers<boolean>();
			const rpc = vi.fn(async () => {
				childStarted.resolve();
				await finishChild.promise;
				return result;
			});
			const factory: ExtensionFactory = (pi) => {
				pi.registerTool(reportTool(rpc));
				pi.registerTool({
					name: "middle",
					label: "middle",
					description: "Forward report",
					parameters: empty,
					execute: async (_id, _args, _signal, _update, ctx) => {
						await callChild.promise;
						const outcome = await ctx.executeTool(report, {});
						childOutcome.resolve(outcome.isError);
						return outcome.result;
					},
				});
				pi.registerTool({
					name: "outer",
					label: "outer",
					description: "Run middle",
					parameters: empty,
					execute: async (_id, _args, _signal, _update, ctx) => (await ctx.executeTool("middle", {})).result,
				});
			};
			const h = await createHarness({
				settings: { disabledBackgroundToolCalls: [report] },
				extensionFactories: [factory],
			});
			onTestFinished(() => {
				callChild.resolve();
				finishChild.resolve();
				h.cleanup();
			});
			await h.session.bindExtensions({});
			const explicit = order === "already-background";
			h.setResponses([
				fauxAssistantMessage(explicit ? wrap("outer") : fauxToolCall("outer", {})),
				fauxAssistantMessage("done"),
			]);
			const prompt = h.session.prompt("Run nested report");
			if (explicit) {
				await prompt;
				expect(h.session.agent.managedExecutions.list()).toMatchObject([{ kind: "long_turn", toolName: "outer" }]);
				callChild.resolve();
				expect(await childOutcome.promise).toBe(true);
				expect(rpc).not.toHaveBeenCalled();
			} else {
				callChild.resolve();
				await childStarted.promise;
				await vi.advanceTimersByTimeAsync(600_000);
				expect(h.session.agent.managedExecutions.list()).toEqual([]);
				finishChild.resolve();
				expect(await childOutcome.promise).toBe(false);
				await prompt;
				expect(rpc).toHaveBeenCalledTimes(1);
			}
		},
	);

	it.for(["hidden", "codemode", "deferred"] as const)(
		"cannot wrap an unexposed %s MCP tool",
		async (exposure, { onTestFinished }) => {
			const rpc = vi.fn(async () => result);
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.registerTool(reportTool(rpc, exposure));
					},
				],
			});
			onTestFinished(() => h.cleanup());
			await h.session.bindExtensions({});
			expect(h.session.getActiveToolNames()).not.toContain(report);
			h.setResponses([fauxAssistantMessage(wrap(report)), fauxAssistantMessage("done")]);
			await h.session.prompt("Start report");
			expect(h.session.messages).toContainEqual(expect.objectContaining({ toolName: "long_turn", isError: true }));
			expect(h.session.agent.managedExecutions.list()).toEqual([]);
			expect(rpc).not.toHaveBeenCalled();
		},
	);

	it.for(["error", "cancel"] as const)(
		"retains the MCP result without claiming native cleanup: %s",
		async (action, { onTestFinished }) => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const aborted = vi.fn();
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.registerTool(
							reportTool(async (_name, _args, { signal }) => {
								signal?.addEventListener("abort", aborted, { once: true });
								started.resolve();
								await finish.promise;
								return { content: [{ type: "text", text: "report failed" }], isError: true };
							}),
						);
					},
				],
			});
			onTestFinished(() => {
				finish.resolve();
				h.cleanup();
			});
			await h.session.bindExtensions({});
			h.setResponses([fauxAssistantMessage(wrap(report)), fauxAssistantMessage("submitted")]);
			await h.session.prompt("Start report");
			await started.promise;
			const registry = h.session.agent.managedExecutions;
			const [{ id }] = registry.list();
			if (action === "cancel") {
				const cancel = await registry.cancelAndWait(id);
				expect(cancel.disposition).toBe("requested");
				expect(cancel.cleanup).toBeUndefined();
				expect(aborted).toHaveBeenCalledTimes(1);
			}
			finish.resolve();
			const outcome = await registry.wait(id, 1);
			expect(outcome.isError).toBe(true);
			if (action === "error") expect(outcome.content).toContainEqual({ type: "text", text: "report failed" });
		},
	);

	it.for([true, false])(
		"enforces a known opaque gateway's whole-call restriction (restricted=%s)",
		async (restricted, { onTestFinished }) => {
			vi.useFakeTimers();
			const finish = Promise.withResolvers<void>();
			const invoke = vi.fn(async () => {
				await finish.promise;
				return result;
			});
			const h = await createHarness({
				settings: { disabledBackgroundToolCalls: restricted ? [report] : [] },
				extensionFactories: [
					{
						path: "/plugins/github.com/nicobailon/pi-mcp-adapter/index.ts",
						factory: (pi) => {
							pi.registerTool({
								name: "mcp",
								label: "MCP",
								description: "Opaque gateway",
								parameters: empty,
								execute: invoke,
							});
						},
					},
				],
			});
			onTestFinished(() => {
				finish.resolve();
				h.cleanup();
			});
			await h.session.bindExtensions({});
			h.setResponses([fauxAssistantMessage(wrap("mcp")), fauxAssistantMessage("next")]);
			await h.session.prompt("Start the gateway");
			expect(invoke).toHaveBeenCalledTimes(restricted ? 0 : 1);
			h.setResponses([fauxAssistantMessage(fauxToolCall("mcp", {})), fauxAssistantMessage("done")]);
			const direct = h.session.prompt("Call the gateway");
			await vi.advanceTimersByTimeAsync(600_000);
			expect(h.session.agent.managedExecutions.list().filter((t) => t.kind === "ordinary")).toHaveLength(
				restricted ? 0 : 1,
			);
			finish.resolve();
			await direct;
			expect(invoke).toHaveBeenCalledTimes(restricted ? 1 : 2);
		},
	);
});
