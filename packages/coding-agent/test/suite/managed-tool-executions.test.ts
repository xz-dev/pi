import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentTool,
	type ManagedExecutionCancelResult,
	type ManagedExecutionInfo,
	type ManagedExecutionOutcome,
	ManagedExecutionRegistry,
	registerManagedExecutionCleanup,
} from "@earendil-works/pi-agent-core";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
	unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { collectSettingsDiagnostics } from "../../src/core/settings-diagnostics.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createAllTools, createToolTaskTool } from "../../src/core/tools/index.ts";
import type { AgentToolResult, ExtensionAPI, ExtensionFactory } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

type ManagedWaitResult = {
	content: Array<{ type: string; text?: string }>;
	details: unknown;
	isError: boolean;
};

type ManagedExecutionsApi = {
	list(): ManagedExecutionInfo[];
	info(id: string): ManagedExecutionInfo | undefined;
	wait(id: string, timeoutSeconds: number): Promise<ManagedWaitResult>;
	cancel(id: string): ManagedExecutionCancelResult;
};

function managedFromSession(session: { agent: { managedExecutions?: ManagedExecutionsApi } }): ManagedExecutionsApi {
	expect(session.agent.managedExecutions, "Agent.managedExecutions public registry").toBeDefined();
	return session.agent.managedExecutions!;
}

function textOf(result: { content?: Array<{ type: string; text?: string }> } | undefined): string {
	return (
		result?.content
			?.filter((part) => part.type === "text")
			.map((part) => part.text ?? "")
			.join("\n") ?? ""
	);
}

function registerLongTurnForTest(harness: Harness, seconds = 1) {
	const finish = createDeferred<ManagedExecutionOutcome>();
	const controller = new AbortController();
	const registry = harness.session.agent.managedExecutions;
	const id = registry.registerLongTurn(
		{
			toolCallId: "registered-long-turn",
			toolName: "bash",
			arguments: {},
			startedAt: Date.now(),
			controller,
			completion: finish.promise,
		},
		seconds,
	);
	return { id, finish, controller, registry };
}

function registerOrdinaryForTest(harness: Harness) {
	const finish = createDeferred<ManagedExecutionOutcome>();
	const controller = new AbortController();
	const registry = harness.session.agent.managedExecutions;
	const id = registry.register({
		toolCallId: "registered-ordinary",
		toolName: "bash",
		arguments: {},
		startedAt: Date.now(),
		controller,
		completion: finish.promise,
	});
	return { id, finish, controller, registry };
}

function toolResults(session: Harness["session"]) {
	return session.messages.filter((message) => message.role === "toolResult");
}

function createDeferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
} {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

const emptySchema = Type.Object({});

async function expectSettled(promise: Promise<unknown>, label: string): Promise<void> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let i = 0; i < 20; i++) {
		await vi.advanceTimersByTimeAsync(0);
		await Promise.resolve();
	}
	expect(settled, label).toBe(true);
}

function hangTool(name: string): {
	tool: AgentTool;
	started: ReturnType<typeof createDeferred<void>>;
	finish: ReturnType<typeof createDeferred<{ text: string; error?: boolean }>>;
} {
	const started = createDeferred<void>();
	const finish = createDeferred<{ text: string; error?: boolean }>();
	hangCleanups.push(() => finish.resolve({ text: "cleanup", error: true }));
	return {
		started,
		finish,
		tool: {
			name,
			label: name,
			description: `${name} hangs`,
			parameters: emptySchema,
			execute: async () => {
				started.resolve(undefined);
				const outcome = await finish.promise;
				if (outcome.error) throw new Error(outcome.text);
				return { content: [{ type: "text", text: outcome.text }], details: { text: outcome.text } };
			},
		},
	};
}

const hangCleanups: Array<() => void> = [];

describe("coding-agent managed tool executions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (hangCleanups.length > 0) {
			hangCleanups.pop()?.();
		}
		vi.useRealTimers();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("registers tool_task, activates it once a call detaches, and never detaches it", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);

		// Inactive until needed, so ordinary requests do not carry the tool_task schema.
		expect(harness.session.getActiveToolNames()).not.toContain("tool_task");
		expect(harness.session.getAllTools().some((tool) => tool.name === "tool_task")).toBe(true);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("tool_task", { action: "list" }, { id: "call-task" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("listed"),
		]);
		const promptPromise = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "session prompt released after detach");

		expect(harness.session.getActiveToolNames()).toContain("tool_task");
		const toolTaskResult = toolResults(harness.session).find((message) => message.toolCallId === "call-task");
		expect(toolTaskResult).toBeDefined();
		expect(JSON.stringify(toolTaskResult)).not.toContain("not found");
		expect(JSON.stringify(toolTaskResult)).not.toContain("secret-output");
		expect(managedFromSession(harness.session).list()).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(599_000);
		expect(managedFromSession(harness.session).list()[0]?.status).toBe("running");
		hang.finish.resolve({ text: "secret-output" });
	});

	it("reports tool_task cancellation dispositions truthfully", async () => {
		const dispositions = new Map<string, ManagedExecutionCancelResult>([
			["running", { disposition: "requested", status: "cancel_requested" }],
			["repeated", { disposition: "already_requested", status: "cancel_requested" }],
			["completed", { disposition: "already_terminal", status: "completed" }],
			["error", { disposition: "already_terminal", status: "error" }],
		]);
		const tool = createToolTaskTool({
			list: () => [],
			info: () => undefined,
			wait: async () => {
				throw new Error("not used");
			},
			renew: () => {
				throw new Error("not used");
			},
			cancelAndWait: async (id) => {
				const result = dispositions.get(id);
				if (!result) throw new Error(`Unknown managed tool execution: ${id}`);
				return result;
			},
		});

		const requested = await tool.execute("cancel-running", { action: "cancel", id: "running" });
		expect(requested.details).toEqual({
			id: "running",
			disposition: "requested",
			status: "cancel_requested",
			cancellationRequested: true,
		});
		expect(textOf(requested)).toContain("Cancellation requested");

		const repeated = await tool.execute("cancel-repeated", { action: "cancel", id: "repeated" });
		expect(repeated.details).toEqual({
			id: "repeated",
			disposition: "already_requested",
			status: "cancel_requested",
			cancellationRequested: false,
		});
		expect(textOf(repeated)).toContain("already requested");

		for (const status of ["completed", "error"] as const) {
			const terminal = await tool.execute(`cancel-${status}`, { action: "cancel", id: status });
			expect(terminal.details).toEqual({
				id: status,
				disposition: "already_terminal",
				status,
				cancellationRequested: false,
			});
			expect(textOf(terminal)).toContain(`already ${status}`);
			expect(textOf(terminal)).toContain("no cancellation request was sent");
		}
	});

	it("lists ordinary and long-turn work, finds stopped records, and renews an expired lease by ID", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		try {
			const ordinary = createDeferred<ManagedExecutionOutcome>();
			const live = createDeferred<ManagedExecutionOutcome>();
			const stopped = createDeferred<ManagedExecutionOutcome>();
			const registration = (toolCallId: string, completion: Promise<ManagedExecutionOutcome>) => ({
				toolCallId,
				toolName: "bash",
				arguments: {},
				startedAt: Date.now(),
				controller: new AbortController(),
				completion,
			});
			const ordinaryId = registry.register(registration("ordinary", ordinary.promise));
			const liveId = registry.registerLongTurn(registration("live", live.promise), 1);
			const stoppedId = registry.registerLongTurn(registration("stopped", stopped.promise), 1);
			const tool = createToolTaskTool(registry);
			registry.cancel(stoppedId, "lease_expired");
			const stopping = await tool.execute("stopping", { action: "list", status: "running" });
			expect(textOf(stopping)).toContain(`Task ID: "${stoppedId}" | long_turn cancel_requested bash`);
			stopped.resolve({ content: [], details: {}, isError: true });
			await vi.advanceTimersByTimeAsync(1000);

			const running = await tool.execute("running", { action: "list", status: "running" });
			expect(textOf(running)).toContain(`Task ID: "${ordinaryId}" | ordinary running bash`);
			expect(textOf(running)).toContain(`Task ID: "${liveId}" | long_turn awaiting_renewal bash`);
			expect(textOf(running)).not.toContain(stoppedId);
			expect(running.details).toMatchObject({ tasks: [{ id: ordinaryId }, { id: liveId }] });
			const all = await tool.execute("all", { action: "list" });
			expect(all.details).toMatchObject({ tasks: [{ id: ordinaryId }, { id: liveId }, { id: stoppedId }] });

			const info = await tool.execute("info", { action: "info", id: stoppedId });
			expect(textOf(info)).toContain("Finished:");
			expect(textOf(info)).toContain("Cancellation reason: lease_expired");
			expect(info.details).toMatchObject({ task: { id: stoppedId, kind: "long_turn", status: "error" } });

			const renewed = await tool.execute("renew", { action: "renew", id: liveId, running_time_sec: 120 });
			expect(renewed.details).toMatchObject({ task: { id: liveId, status: "running", remainingSeconds: 120 } });
		} finally {
			registry.dispose();
		}
	});

	it("accepts empty tool_task arguments instead of failing validation, then succeeds with corrected arguments", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);
		const firstPrompt = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(firstPrompt, "session prompt released after detach");
		const taskId = managedFromSession(harness.session).list()[0]!.id;

		// Regression: models behind OpenAI-compatible gateways previously saw a root
		// anyOf schema and emitted {} repeatedly; validation then failed forever.
		harness.appendResponses([
			fauxAssistantMessage(fauxToolCall("tool_task", {}, { id: "empty-args" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("tool_task", { action: "list" }, { id: "retry-list" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("tool_task", { action: "info", id: taskId }, { id: "retry-info" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("tool_task", { action: "cancel", id: taskId }, { id: "retry-cancel" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const retryPrompt = harness.session.prompt("manage task");
		await vi.advanceTimersByTimeAsync(0);
		hang.finish.resolve({ text: "secret-output" });
		await retryPrompt;

		const empty = toolResults(harness.session).find((message) => message.toolCallId === "empty-args");
		expect(empty?.isError).toBe(true);
		expect(textOf(empty)).toContain("action");
		expect(textOf(empty)).not.toContain("anyOf");
		const list = toolResults(harness.session).find((message) => message.toolCallId === "retry-list");
		expect(list?.isError).toBeFalsy();
		expect(textOf(list)).toContain(taskId);
		const info = toolResults(harness.session).find((message) => message.toolCallId === "retry-info");
		expect(info?.isError).toBeFalsy();
		const cancel = toolResults(harness.session).find((message) => message.toolCallId === "retry-cancel");
		expect(cancel?.isError).toBeFalsy();
		expect(textOf(cancel)).toContain("Cancellation requested");
	});

	it("rejects invalid wait arguments through tool_task and returns cached error via wait's own result", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);
		const firstPrompt = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(firstPrompt, "session prompt released after detach");
		const taskId = managedFromSession(harness.session).list()[0]!.id;

		harness.appendResponses([
			fauxAssistantMessage(fauxToolCall("tool_task", { action: "wait", id: taskId }, { id: "wait-missing" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				fauxToolCall("tool_task", { action: "wait", id: taskId, timeoutSeconds: 0 }, { id: "wait-zero" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("tool_task", { action: "wait", id: taskId, timeoutSeconds: 1801 }, { id: "wait-too-long" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("tool_task", { action: "wait", id: taskId, timeoutSeconds: 30 }, { id: "wait-ok" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("tool_task", { action: "wait", id: taskId, timeoutSeconds: 1 }, { id: "wait-repeat" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("after repeat"),
		]);

		const waitPrompt = harness.session.prompt("wait for hang");
		await vi.advanceTimersByTimeAsync(0);
		hang.finish.resolve({ text: "late-error", error: true });
		await waitPrompt;

		const missing = toolResults(harness.session).find((message) => message.toolCallId === "wait-missing");
		const zero = toolResults(harness.session).find((message) => message.toolCallId === "wait-zero");
		const tooLong = toolResults(harness.session).find((message) => message.toolCallId === "wait-too-long");
		const ok = toolResults(harness.session).find((message) => message.toolCallId === "wait-ok");
		const repeat = toolResults(harness.session).find((message) => message.toolCallId === "wait-repeat");
		expect(missing?.isError).toBe(true);
		expect(zero?.isError).toBe(true);
		expect(tooLong?.isError).toBe(true);
		expect(ok?.isError).toBe(true);
		expect(textOf(ok)).toContain("late-error");
		expect(textOf(repeat)).toContain("late-error");
		expect(toolResults(harness.session).filter((message) => message.toolCallId === "call-hang")).toHaveLength(1);
	});

	it("steers a trusted completion notice without raw output, then starts a turn when idle", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
			(context) => {
				const lastUser = [...context.messages].reverse().find((message) => message.role === "user");
				const text =
					typeof lastUser?.content === "string"
						? lastUser.content
						: lastUser?.content
								?.filter((part) => part.type === "text")
								.map((part) => ("text" in part ? part.text : ""))
								.join("\n");
				expect(text).toBeDefined();
				expect(text).toMatch(/tool_task/i);
				expect(text).not.toContain("secret-output");
				return fauxAssistantMessage("noticed completion");
			},
		]);

		const promptPromise = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "session prompt released after detach");
		const taskId = managedFromSession(harness.session).list()[0]!.id;

		hang.finish.resolve({ text: "secret-output" });
		await vi.advanceTimersByTimeAsync(0);
		await harness.session.agent.waitForIdle();

		expect(getMessageText(harness.session.messages.at(-1))).toContain("noticed completion");
		const noticeText = harness.session.messages
			.filter((message) => message.role === "user" || message.role === "custom")
			.map((message) => getMessageText(message))
			.join("\n");
		expect(noticeText).toContain(`Task ID: "${taskId}"`);
		expect(noticeText).toContain(`{"action":"wait","id":"${taskId}","timeoutSeconds":30}`);
		expect(noticeText).not.toContain("secret-output");
	});

	it("wakes an idle session once per lease with immediate instructions and no output", async () => {
		vi.useFakeTimers();
		const harness = await createHarness();
		harnesses.push(harness);
		const { id } = registerLongTurnForTest(harness);
		harness.setResponses([
			(context) => {
				const text = context.messages
					.filter((message) => message.role === "user")
					.map(getMessageText)
					.join("\n");
				expect(text).toContain(
					`call tool_task immediately with {"action":"renew","id":"${id}","running_time_sec":600}`,
				);
				expect(text).toContain(`{"action":"cancel","id":"${id}"}`);
				expect(text).not.toMatch(/\b(?:rounds?|loops?)\b/i);
				return fauxAssistantMessage("idle expiry observed");
			},
		]);
		await vi.advanceTimersByTimeAsync(1000);
		await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toContain("idle expiry observed"));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "long-turn-lease-expired",
			),
		).toHaveLength(1);
	});

	it("releases wait at expiry and delivers the notice on the subsequent model request", async () => {
		vi.useFakeTimers();
		const harness = await createHarness();
		harnesses.push(harness);
		const { id, finish, controller, registry } = registerLongTurnForTest(harness);
		harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "tool_task"]);
		const wait = vi.spyOn(registry, "wait");
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("tool_task", { action: "wait", id, timeoutSeconds: 120 }, { id: "wait-for-long-turn" }),
			),
			(context) => {
				const texts = context.messages.map(getMessageText).join("\n");
				expect(texts).toContain("requires immediate renewal or cancellation");
				expect(texts).toContain("call tool_task immediately with");
				return fauxAssistantMessage("busy expiry observed");
			},
		]);
		const run = harness.session.prompt("Wait for the task");
		await vi.waitFor(() => expect(wait).toHaveBeenCalledWith(id, 120));
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(run, "same-task wait releases without waiting for native completion");
		expect(controller.signal.aborted).toBe(false);
		expect(registry.info(id)?.status).toBe("awaiting_renewal");
		registry.setCompletionHandler(undefined);
		const outcome: ManagedExecutionOutcome = {
			content: [{ type: "text", text: "retained" }],
			details: {},
			isError: false,
		};
		finish.resolve(outcome);
		await finish.promise;
		expect(await registry.wait(id, 1)).toBe(outcome);
	});

	it("waits through idle time after round ten and silently stops immediately before the eleventh request", async () => {
		vi.useFakeTimers();
		const harness = await createHarness();
		harnesses.push(harness);
		const { id, controller, registry, finish } = registerLongTurnForTest(harness);
		const cancel = vi.spyOn(registry, "cancel");
		const cleanup = createDeferred<{ exitCode: number; scope: "kernel"; unconfirmed: false }>();
		registerManagedExecutionCleanup(controller.signal, "registered-long-turn", cleanup.promise);
		controller.signal.addEventListener("abort", () => {
			cleanup.resolve({ exitCode: 143, scope: "kernel", unconfirmed: false });
			finish.resolve({ content: [{ type: "text", text: "partial work" }], details: {}, isError: true });
		});
		harness.setResponses([fauxAssistantMessage("round 1")]);
		await vi.advanceTimersByTimeAsync(1000);
		await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toBe("round 1"));
		await harness.session.agent.waitForIdle();
		await vi.advanceTimersByTimeAsync(3600_000);
		expect(controller.signal.aborted).toBe(false);

		harness.setResponses([
			fauxAssistantMessage("failed request", {
				stopReason: "error",
				errorMessage: "test deliberately rejected this request",
			}),
		]);
		await harness.session.prompt("This attempt must not use a grace round");
		harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("tool_task", { action: "info", id }, { id: "same-round-info" }),
				fauxToolCall("tool_task", { action: "list" }, { id: "same-round-list" }),
			]),
			fauxAssistantMessage("round 3"),
		]);
		await harness.session.prompt("Inspect twice in round 2");
		for (let round = 4; round <= 10; round++) {
			harness.setResponses([fauxAssistantMessage(`round ${round}`)]);
			await harness.session.prompt(`Continue to round ${round}`);
			expect(controller.signal.aborted).toBe(false);
		}
		await vi.advanceTimersByTimeAsync(3600_000);
		expect(controller.signal.aborted).toBe(false);
		harness.setResponses([
			() => {
				expect(controller.signal.aborted).toBe(true);
				return fauxAssistantMessage("round 11");
			},
		]);
		await harness.session.prompt("Actually enter round eleven");
		await vi.advanceTimersByTimeAsync(0);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("round 11");
		expect(
			harness.session.messages.filter((message) => message.role === "custom").map((message) => message.customType),
		).toEqual(["long-turn-lease-expired"]);
		expect(registry.info(id)).toMatchObject({
			completedAt: expect.any(Number),
			cancelReason: "lease_expired",
			cleanup: { scope: "kernel", unconfirmed: false },
		});
		expect(await registry.wait(id, 1)).toMatchObject({ content: [{ type: "text", text: "partial work" }] });
		const taskTool = harness.session.agent.state.tools.find((tool) => tool.name === "tool_task")!;
		await expect(taskTool.execute("late", { action: "renew", id, running_time_sec: 600 })).rejects.toThrow(
			"not a renewable",
		);
		harness.setResponses([fauxAssistantMessage("round 12")]);
		await harness.session.prompt("Continue after cleanup");
		expect(cancel).toHaveBeenCalledExactlyOnceWith(id, "lease_expired");
	});

	it("does not start counting a notice omitted from the projected model input", async () => {
		vi.useFakeTimers();
		const harness = await createHarness();
		harnesses.push(harness);
		const { controller } = registerLongTurnForTest(harness);
		const agent = harness.session.agent;
		const convert = agent.convertToLlm;
		agent.convertToLlm = (messages) =>
			convert(
				messages.filter((message) => message.role !== "custom" || message.customType !== "long-turn-lease-expired"),
			);
		harness.setResponses([fauxAssistantMessage("notice not projected")]);
		await vi.advanceTimersByTimeAsync(1000);
		await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toBe("notice not projected"));
		await agent.waitForIdle();
		for (let attempt = 0; attempt < 11; attempt++) {
			harness.setResponses([fauxAssistantMessage("continue without notice")]);
			await harness.session.prompt("Continue without the notice in context");
		}
		expect(controller.signal.aborted).toBe(false);
		agent.convertToLlm = convert;
		harness.setResponses([
			() => {
				expect(controller.signal.aborted).toBe(false);
				return fauxAssistantMessage("first delivery");
			},
		]);
		await harness.session.prompt("See the original notice now");
	});

	it("accepts renewal from the tenth round without renewing another lease", async ({ onTestFinished }) => {
		vi.useFakeTimers();
		const harness = await createHarness();
		harnesses.push(harness);
		const first = registerLongTurnForTest(harness);
		const second = registerLongTurnForTest(harness, 2);
		for (const round of [1, 2]) {
			harness.setResponses([fauxAssistantMessage(`notice round ${round}`)]);
			await vi.advanceTimersByTimeAsync(1000);
			await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toBe(`notice round ${round}`));
			await harness.session.agent.waitForIdle();
		}
		for (let round = 3; round <= 9; round++) {
			harness.setResponses([fauxAssistantMessage(`round ${round}`)]);
			await harness.session.prompt(`Continue to round ${round}`);
			const response = harness.session.messages.at(-1);
			expect(getMessageText(response), JSON.stringify(response)).toBe(`round ${round}`);
			if (round === 7) {
				const provider = getApiProvider(harness.faux.api)!;
				await harness.session.reload();
				// Reload resets the compatibility API registry. Restore the same faux provider and response queue.
				const source = `long-turn-reload:${provider.api}`;
				registerApiProvider(provider, source);
				onTestFinished(() => unregisterApiProviders(source));
			}
		}
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_task", { action: "renew", id: first.id, running_time_sec: 600 })),
			fauxAssistantMessage("renewal applied"),
		]);
		await harness.session.prompt("Renew only the first task in its tenth round");
		expect(first.controller.signal.aborted).toBe(false);
		expect(second.controller.signal.aborted).toBe(false);
		harness.setResponses([fauxAssistantMessage("second expired")]);
		await harness.session.prompt("Continue into the second task's eleventh round");
		expect(first.registry.info(first.id)).toMatchObject({ status: "running", remainingSeconds: 600 });
		expect(second.controller.signal.aborted).toBe(true);
	});

	it.for(["renewal", "completion"] as const)("discards a queued stale expiry after $0", async (reaction) => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({ tools: [hang.tool] });
		harnesses.push(harness);
		const ordinary = registerOrdinaryForTest(harness);
		ordinary.registry.renew(ordinary.id, 1);
		const { id, finish, registry } = registerLongTurnForTest(harness);
		const checkContext = (context: TranscriptContext) => {
			const text = context.messages.map(getMessageText).join("\n");
			expect(text).not.toContain(`Task runtime budget expired.\nTask ID: "${ordinary.id}"`);
			expect(text).not.toContain(`Task runtime budget expired.\nTask ID: "${id}"`);
			return fauxAssistantMessage("stale notice omitted");
		};
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "blocks-notice" })),
			checkContext,
			checkContext,
		]);
		const run = harness.session.prompt("Wait on a different tool");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		expect(registry.info(ordinary.id)?.status).toBe("awaiting_renewal");
		expect(registry.info(id)?.status).toBe("awaiting_renewal");
		if (reaction === "renewal") {
			registry.renew(ordinary.id, 60);
			registry.renew(id, 60);
		} else {
			ordinary.finish.resolve({ content: [{ type: "text", text: "ordinary done" }], details: {}, isError: false });
			finish.resolve({ content: [{ type: "text", text: "done" }], details: {}, isError: false });
		}
		hang.finish.resolve({ text: "other tool done" });
		await expectSettled(run, "stale queued expiry does not interrupt the tool batch");
		if (reaction === "completion") {
			expect(
				harness.session.messages.some(
					(message) => message.role === "custom" && message.customType === "managed-tool-execution-completed",
				),
			).toBe(true);
		}
	});

	it("keeps tool_task active after reload while a managed execution exists", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);

		const promptPromise = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "session prompt released after detach");
		expect(harness.session.getActiveToolNames()).toContain("tool_task");

		await harness.session.reload();
		expect(harness.session.getActiveToolNames()).toContain("tool_task");
		harness.session.agent.managedExecutions.setCompletionHandler(undefined);
		hang.finish.resolve({ text: "done" });
	});

	it("offers tool_task in the completion-triggered request", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		let notifiedTools: string[] | undefined;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
			(context) => {
				// Tools reach the provider as system-message deltas; replay them in order.
				const tools = new Set<string>();
				for (const message of context.messages) {
					if (message.role !== "system") continue;
					for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
					for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
				}
				notifiedTools = [...tools];
				return fauxAssistantMessage("noticed completion");
			},
		]);

		const promptPromise = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "session prompt released after detach");
		// Simulate a loadout reset (e.g. an extension replacing active tools) before completion.
		harness.session.setActiveToolsByName(["hang"]);

		hang.finish.resolve({ text: "secret-output" });
		await vi.advanceTimersByTimeAsync(0);
		await harness.session.agent.waitForIdle();
		expect(getMessageText(harness.session.messages.at(-1))).toContain("noticed completion");
		expect(notifiedTools).toContain("tool_task");
	});

	it("queues a trusted completion notice while the agent is busy and does not notify after dispose", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const busy = hangTool("busy");
		const harness = await createHarness({
			tools: [hang.tool, busy.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
			fauxAssistantMessage(fauxToolCall("busy", {}, { id: "call-busy" }), { stopReason: "toolUse" }),
			(context) => {
				const lastUser = [...context.messages].reverse().find((message) => message.role === "user");
				const text =
					typeof lastUser?.content === "string"
						? lastUser.content
						: lastUser?.content
								?.filter((part) => part.type === "text")
								.map((part) => ("text" in part ? part.text : ""))
								.join("\n");
				expect(text).not.toContain("secret-output");
				expect(text).toMatch(/tool_task/i);
				return fauxAssistantMessage("steered after busy");
			},
			fauxAssistantMessage("busy done"),
		]);

		const first = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(first, "session prompt released after detach");

		const second = harness.session.prompt("keep busy");
		await busy.started.promise;
		hang.finish.resolve({ text: "secret-output" });
		await vi.advanceTimersByTimeAsync(0);
		expect(harness.session.agent.state.isStreaming).toBe(true);

		busy.finish.resolve({ text: "busy-done" });
		await second;
		expect(getMessageText(harness.session.messages.at(-1))).toContain("steered after busy");

		const disposedHang = hangTool("hang");
		const disposed = await createHarness({
			tools: [disposedHang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(disposed);
		disposed.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-disposed" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
			fauxAssistantMessage("should-not-run"),
		]);
		const disposedPrompt = disposed.session.prompt("run hang");
		await disposedHang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(disposedPrompt, "disposed session prompt released after detach");
		disposed.session.dispose();
		disposedHang.finish.resolve({ text: "late-secret" });
		await vi.advanceTimersByTimeAsync(0);
		expect(disposed.getPendingResponseCount()).toBe(1);
	});

	it("starts an ordinary lease at detach, wakes once with renew or cancel, and renews it without changing kind", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);
		const promptPromise = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "session prompt released after detach");
		const registry = managedFromSession(harness.session);
		const taskId = registry.list()[0]!.id;
		expect(registry.info(taskId)).toMatchObject({ kind: "ordinary", status: "running", remainingSeconds: 600 });

		await vi.advanceTimersByTimeAsync(599_000);
		expect(registry.info(taskId)).toMatchObject({ status: "running", remainingSeconds: 1 });
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "long-turn-lease-expired",
			),
		).toBe(false);

		harness.setResponses([
			(context) => {
				const text = context.messages
					.filter((message) => message.role === "user")
					.map(getMessageText)
					.join("\n");
				expect(text).toContain(`Task runtime budget expired.\nTask ID: "${taskId}"`);
				expect(text).toContain(`{"action":"renew","id":"${taskId}","running_time_sec":600}`);
				expect(text).toContain(`{"action":"cancel","id":"${taskId}"}`);
				expect(text).not.toMatch(/long-turn/i);
				expect(text).not.toContain("secret-output");
				return fauxAssistantMessage(
					fauxToolCall(
						"tool_task",
						{ action: "renew", id: taskId, running_time_sec: 60 },
						{ id: "renew-ordinary" },
					),
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("ordinary renewal applied"),
		]);
		await vi.advanceTimersByTimeAsync(1000);
		await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toBe("ordinary renewal applied"));
		const renewed = toolResults(harness.session).find((message) => message.toolCallId === "renew-ordinary");
		expect(renewed?.isError).toBeFalsy();
		expect(textOf(renewed)).toBe(`Task ID: "${taskId}"\nRuntime budget renewed for 60 seconds.`);
		expect(registry.info(taskId)).toMatchObject({
			kind: "ordinary",
			status: "running",
			remainingSeconds: 60,
		});
		await vi.advanceTimersByTimeAsync(30_000);
		expect(
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "long-turn-lease-expired",
			),
		).toHaveLength(1);
	});

	it("steers an ordinary expiry notice into the next model request after a busy tool batch", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const busy = hangTool("busy");
		const harness = await createHarness({
			tools: [hang.tool, busy.tool],
			settings: {
				backgroundToolCalls: { hang: { detachAfterSeconds: 1 }, busy: { detachAfterSeconds: 1200 } },
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);
		const first = harness.session.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(first, "session prompt released after detach");
		const taskId = managedFromSession(harness.session).list()[0]!.id;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("busy", {}, { id: "call-busy" }), { stopReason: "toolUse" }),
			(context) => {
				const text = context.messages
					.filter((message) => message.role === "user")
					.map(getMessageText)
					.join("\n");
				expect(text).toContain(`Task runtime budget expired.\nTask ID: "${taskId}"`);
				expect(text).not.toContain("secret-output");
				return fauxAssistantMessage("busy reminder seen");
			},
		]);
		const busyTurn = harness.session.prompt("stay busy across the expiry");
		await busy.started.promise;
		await vi.advanceTimersByTimeAsync(600_000);
		expect(managedFromSession(harness.session).info(taskId)?.status).toBe("awaiting_renewal");
		expect(harness.session.agent.state.isStreaming).toBe(true);
		busy.finish.resolve({ text: "busy-done" });
		await busyTurn;
		expect(getMessageText(harness.session.messages.at(-1))).toBe("busy reminder seen");
		expect(managedFromSession(harness.session).info(taskId)?.status).toBe("awaiting_renewal");
	});

	it.for(["success", "error"] as const)(
		"notifies completion only when an ordinary task ends with $0 before its lease",
		async (outcomeKind) => {
			vi.useFakeTimers();
			const hang = hangTool("hang");
			const harness = await createHarness({
				tools: [hang.tool],
				settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("detached"),
			]);
			const promptPromise = harness.session.prompt("run hang");
			await hang.started.promise;
			await vi.advanceTimersByTimeAsync(1000);
			await expectSettled(promptPromise, "session prompt released after detach");
			const registry = managedFromSession(harness.session);
			const taskId = registry.list()[0]!.id;

			harness.setResponses([fauxAssistantMessage("completion noticed")]);
			hang.finish.resolve(
				outcomeKind === "error"
					? { text: "finished-before-lease", error: true }
					: { text: "finished-before-lease" },
			);
			await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toBe("completion noticed"));
			await vi.advanceTimersByTimeAsync(600_000);

			const customTypes = harness.session.messages
				.filter((message) => message.role === "custom")
				.map((message) => message.customType);
			expect(customTypes).toEqual(["managed-tool-execution-completed"]);
			expect(registry.info(taskId)).toMatchObject({
				kind: "ordinary",
				status: outcomeKind === "success" ? "completed" : "error",
			});
			expect(textOf(await registry.wait(taskId, 1))).toContain("finished-before-lease");
		},
	);

	it("stops an ordinary task once on entering its eleventh counted turn and keeps its output", async () => {
		vi.useFakeTimers();
		const started = createDeferred<void>();
		const finish = createDeferred<string>();
		const cleanup = createDeferred<{ exitCode: number; scope: "kernel"; unconfirmed: false }>();
		const aborted = { current: false };
		hangCleanups.push(() => {
			cleanup.resolve({ exitCode: 0, scope: "kernel", unconfirmed: false });
			finish.resolve("cleanup");
		});
		const tool: AgentTool = {
			name: "hang",
			label: "hang",
			description: "hang with native cleanup",
			parameters: emptySchema,
			execute: (_toolCallId, _params, signal) => {
				started.resolve(undefined);
				registerManagedExecutionCleanup(signal!, "call-hang", cleanup.promise);
				return new Promise((resolve, reject) => {
					signal?.addEventListener("abort", () => {
						aborted.current = true;
						cleanup.resolve({ exitCode: 143, scope: "kernel", unconfirmed: false });
						reject(new Error("partial work"));
					});
					void finish.promise.then((text) => resolve({ content: [{ type: "text", text }], details: { text } }));
				});
			},
		};
		const harness = await createHarness({
			tools: [tool],
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);
		const promptPromise = harness.session.prompt("run hang");
		await started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "session prompt released after detach");
		const registry = managedFromSession(harness.session);
		const taskId = registry.list()[0]!.id;

		harness.setResponses([fauxAssistantMessage("round 1")]);
		await vi.advanceTimersByTimeAsync(600_000);
		await vi.waitFor(() => expect(getMessageText(harness.session.messages.at(-1))).toBe("round 1"));
		await harness.session.agent.waitForIdle();
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(aborted.current).toBe(false);

		for (let round = 2; round <= 10; round++) {
			harness.setResponses([fauxAssistantMessage(`round ${round}`)]);
			await harness.session.prompt(`Continue to round ${round}`);
			expect(aborted.current).toBe(false);
		}
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(aborted.current).toBe(false);

		harness.setResponses([
			() => {
				expect(aborted.current).toBe(true);
				return fauxAssistantMessage("round 11");
			},
		]);
		await harness.session.prompt("Actually enter round eleven");
		await vi.advanceTimersByTimeAsync(0);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("round 11");
		expect(
			harness.session.messages.filter((message) => message.role === "custom").map((message) => message.customType),
		).toEqual(["long-turn-lease-expired"]);
		expect(registry.info(taskId)).toMatchObject({
			kind: "ordinary",
			completedAt: expect.any(Number),
			cancelReason: "lease_expired",
			cleanup: { scope: "kernel", unconfirmed: false },
		});
		expect(await registry.wait(taskId, 1)).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "partial work" }],
		});
	});

	it("does not start a lease or send a reminder for a foreground-only call", async () => {
		vi.useFakeTimers();
		const hang = hangTool("hang");
		const harness = await createHarness({
			tools: [hang.tool],
			settings: { disabledBackgroundToolCalls: ["hang"] },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("foreground done"),
		]);
		const promptPromise = harness.session.prompt("run in the foreground");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(600_000);
		expect(managedFromSession(harness.session).list()).toEqual([]);
		hang.finish.resolve({ text: "foreground-output" });
		await promptPromise;
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "long-turn-lease-expired",
			),
		).toBe(false);
		expect(harness.session.messages.at(-1)?.role).toBe("assistant");
	});

	it("does not background user ! shell or timeout === 1200; backgrounds omitted and >1200 AI shell timeouts", async () => {
		vi.useFakeTimers();
		const pending = new Map<string, ReturnType<typeof createDeferred<void>>>();
		hangCleanups.push(() => {
			for (const gate of pending.values()) gate.resolve(undefined);
		});
		const operations = {
			exec: async (command: string) => {
				const gate = pending.get(command) ?? createDeferred<void>();
				pending.set(command, gate);
				await gate.promise;
				return { exitCode: 0 };
			},
		};
		const tools = createAllTools(process.cwd(), {
			bash: { operations },
			powershell: { operations },
		});
		const harness = await createHarness({
			tools: [tools.bash, tools.powershell],
		});
		harnesses.push(harness);

		await harness.session.executeBash("echo user-shell");
		expect(managedFromSession(harness.session).list()).toEqual([]);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo boundary", timeout: 1200 }, { id: "bash-1200" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("boundary done"),
		]);
		const boundaryPrompt = harness.session.prompt("boundary timeout");
		await vi.advanceTimersByTimeAsync(600_000);
		expect(harness.session.agent.state.isStreaming).toBe(true);
		pending.get("echo boundary")?.resolve(undefined);
		await boundaryPrompt;
		expect(toolResults(harness.session).find((message) => message.toolCallId === "bash-1200")?.details).not.toEqual(
			expect.objectContaining({ taskId: expect.any(String) }),
		);

		harness.appendResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo long", timeout: 1201 }, { id: "bash-1201" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("powershell", { command: "echo ps" }, { id: "ps-omit" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ps detached"),
		]);
		const detachPrompt = harness.session.prompt("detach shells");
		await vi.advanceTimersByTimeAsync(600_000);
		pending.get("echo long")?.resolve(undefined);
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(600_000);
		await expectSettled(detachPrompt, "AI shell prompt released after default detach");
		expect(toolResults(harness.session).find((message) => message.toolCallId === "bash-1201")?.details).toEqual(
			expect.objectContaining({ taskId: expect.any(String) }),
		);
		expect(toolResults(harness.session).find((message) => message.toolCallId === "ps-omit")?.details).toEqual(
			expect.objectContaining({ taskId: expect.any(String) }),
		);
	});

	it("diagnoses invalid backgroundToolCalls without replacing the last valid config", async () => {
		const tempDir = join(tmpdir(), `pi-managed-settings-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ backgroundToolCalls: { hang: { detachAfterSeconds: 12 } } }));

		const manager = SettingsManager.create(tempDir, agentDir);
		expect(manager.getBackgroundToolPolicy()).toEqual({
			kind: "policy",
			allowlistMode: false,
			disabledNames: [],
			rules: { hang: { detachAfterSeconds: 12 } },
		});

		writeFileSync(settingsPath, JSON.stringify({ backgroundToolCalls: { hang: { detachAfterSeconds: 0 } } }));
		await manager.reload();
		expect(manager.getBackgroundToolPolicy()).toEqual({
			kind: "policy",
			allowlistMode: false,
			disabledNames: [],
			rules: { hang: { detachAfterSeconds: 12 } },
		});
		expect(collectSettingsDiagnostics(manager).some((item) => /backgroundToolCalls/i.test(item.message))).toBe(true);
	});
});

describe("managed execution session lifecycle", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (hangCleanups.length > 0) {
			hangCleanups.pop()?.();
		}
		vi.useRealTimers();
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createRuntimeForTest(extensionFactory: ExtensionFactory) {
		const tempDir = join(tmpdir(), `pi-managed-runtime-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		const faux = registerFauxProvider({ models: [{ id: "faux-1", reasoning: false }] });
		faux.setResponses([fauxAssistantMessage("startup")]);
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const settingsManager = SettingsManager.inMemory({
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
		});
		const runtimeOptions = {
			agentDir: tempDir,
			authStorage,
			settingsManager,
			model: faux.getModel(),
			resourceLoaderOptions: {
				extensionFactories: [
					(pi: ExtensionAPI) => {
						pi.registerProvider(faux.getModel().provider, {
							baseUrl: faux.getModel().baseUrl,
							apiKey: "faux-key",
							api: faux.api,
							models: faux.models.map((registeredModel) => ({
								id: registeredModel.id,
								name: registeredModel.name,
								api: registeredModel.api,
								reasoning: registeredModel.reasoning,
								input: registeredModel.input,
								cost: registeredModel.cost,
								contextWindow: registeredModel.contextWindow,
								maxTokens: registeredModel.maxTokens,
							})),
						});
						extensionFactory(pi);
					},
				],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		};
		const runtime = await createAgentSessionRuntime(
			async ({ cwd, sessionManager, sessionStartEvent }) => {
				const services = await createAgentSessionServices({ ...runtimeOptions, cwd });
				return {
					...(await createAgentSessionFromServices({
						services,
						sessionManager,
						sessionStartEvent,
						model: runtimeOptions.model,
					})),
					services,
					diagnostics: services.diagnostics,
				};
			},
			{
				cwd: tempDir,
				agentDir: tempDir,
				sessionManager: SessionManager.create(tempDir),
			},
		);
		await runtime.session.bindExtensions({});
		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
		});
		return { runtime, faux };
	}

	it("preserves active tools when a detached extension tool completes after reload", async () => {
		const changedTools = createDeferred<void>();
		const finish = createDeferred<string>();
		hangCleanups.push(() => finish.resolve("cleanup"));
		const harness = await createHarness({
			settings: { backgroundToolCalls: { hang: { detachAfterSeconds: 1 } } },
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "hang",
						label: "hang",
						description: "adds a tool, then hangs",
						parameters: emptySchema,
						execute: async () => {
							pi.setActiveTools([...pi.getActiveTools(), "after_load"]);
							changedTools.resolve(undefined);
							const text = await finish.promise;
							return { content: [{ type: "text", text }], details: { text } };
						},
					});
					pi.registerTool({
						name: "after_load",
						label: "after_load",
						description: "tool added by hang",
						parameters: emptySchema,
						execute: async () => ({ content: [{ type: "text", text: "after" }], details: {} }),
					});
				},
			],
		});
		cleanups.push(() => harness.cleanup());

		harness.session.setActiveToolsByName(["hang", "tool_task"]);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);
		const promptPromise = harness.session.prompt("run hang");
		await changedTools.promise;
		await promptPromise;
		const taskId = managedFromSession(harness.session).list()[0]!.id;

		await harness.session.reload();
		harness.session.agent.managedExecutions.setCompletionHandler(undefined);
		expect(harness.session.getActiveToolNames()).toContain("after_load");
		expect(
			harness.sessionManager
				.getEntries()
				.some(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "system" &&
						entry.message.toolsAdded?.some((tool) => tool.name === "after_load"),
				),
		).toBe(true);

		finish.resolve("completed after reload");
		const cachedOutcome = await managedFromSession(harness.session).wait(taskId, 1);
		expect(cachedOutcome).toMatchObject({
			isError: false,
			content: [{ type: "text", text: "completed after reload" }],
		});
	}, 10_000);

	it("preserves managed executions across reload and cancels them on newSession", async () => {
		vi.useFakeTimers();
		const hangStarted = createDeferred<void>();
		const hangAbort = { current: false };
		const hangFinish = createDeferred<string>();
		hangCleanups.push(() => hangFinish.resolve("cleanup"));
		const { runtime, faux } = await createRuntimeForTest((pi) => {
			pi.registerTool({
				name: "hang",
				label: "hang",
				description: "hangs",
				parameters: emptySchema,
				execute: (_toolCallId, _params, signal) =>
					new Promise<AgentToolResult<unknown>>((resolve) => {
						hangStarted.resolve(undefined);
						signal?.addEventListener("abort", () => {
							hangAbort.current = true;
							resolve({ content: [{ type: "text", text: "aborted" }], details: {} });
						});
						void hangFinish.promise.then((text) => {
							resolve({ content: [{ type: "text", text }], details: { text } });
						});
					}),
			});
		});

		await runtime.session.prompt("startup");
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("hang", {}, { id: "call-hang" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("detached"),
		]);
		const promptPromise = runtime.session.prompt("run hang");
		await hangStarted.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "session prompt released after detach");
		const registry = runtime.session.agent.managedExecutions;
		const longController = new AbortController();
		const longFinish = createDeferred<ManagedExecutionOutcome>();
		longController.signal.addEventListener("abort", () =>
			longFinish.resolve({ content: [], details: {}, isError: true }),
		);
		const longId = registry.registerLongTurn(
			{
				toolCallId: "replace-long-turn",
				toolName: "bash",
				startedAt: Date.now(),
				arguments: {},
				controller: longController,
				completion: longFinish.promise,
			},
			10,
		);
		await vi.advanceTimersByTimeAsync(2000);
		const [ordinary, longTurn] = registry.list();
		expect(longTurn).toMatchObject({ id: longId, remainingSeconds: 8 });

		await runtime.session.reload();
		expect(hangAbort.current).toBe(false);
		expect(longController.signal.aborted).toBe(false);
		expect(registry.list().map((task) => task.id)).toEqual([ordinary.id, longId]);
		expect(registry.info(ordinary.id)).toMatchObject({ kind: "ordinary", remainingSeconds: 598 });
		expect(registry.info(longId)?.remainingSeconds).toBe(8);

		registry.renew(ordinary.id, 1);
		await runtime.newSession();
		await vi.advanceTimersByTimeAsync(11_000);
		expect(hangAbort.current).toBe(true);
		expect(longController.signal.aborted).toBe(true);
		expect(registry.info(ordinary.id)).toBeUndefined();
		expect(managedFromSession(runtime.session).list()).toEqual([]);
		expect(
			runtime.session.messages.some(
				(message) => message.role === "custom" && message.customType === "long-turn-lease-expired",
			),
		).toBe(false);
	});
});
