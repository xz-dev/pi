import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	Agent,
	type AgentEvent,
	type AgentTool,
	type AgentToolResult,
	BackgroundExecutionCoordinator,
	type ManagedExecutionCancelResult,
	type ManagedExecutionInfo,
	type ManagedExecutionOutcome,
	ManagedExecutionRegistry,
	registerManagedExecutionCleanup,
	type StreamFn,
} from "../src/index.ts";

type ToolCallContent = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistantToolUseMessage(content: ToolCallContent[]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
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

type AgentWithManagedExecutions = Agent & {
	managedExecutions: ManagedExecutionsApi;
};

function managed(agent: Agent): ManagedExecutionsApi {
	const api = (agent as AgentWithManagedExecutions).managedExecutions;
	expect(api, "Agent.managedExecutions public registry").toBeDefined();
	return api;
}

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

function toolResultMessages(agent: Agent) {
	return agent.state.messages.filter((message) => message.role === "toolResult");
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
	return (
		result.content
			?.filter((part) => part.type === "text")
			.map((part) => part.text ?? "")
			.join("\n") ?? ""
	);
}

function createHangTool(name: string): {
	tool: AgentTool<typeof emptySchema>;
	started: ReturnType<typeof createDeferred<void>>;
	finish: ReturnType<typeof createDeferred<{ text: string; error?: boolean }>>;
	abortSeen: { current: boolean };
} {
	const started = createDeferred<void>();
	const finish = createDeferred<{ text: string; error?: boolean }>();
	hangCleanups.push(() => finish.resolve({ text: "cleanup", error: true }));
	const abortSeen = { current: false };
	const tool: AgentTool<typeof emptySchema> = {
		name,
		label: name,
		description: `${name} hang tool`,
		parameters: emptySchema,
		async execute(_toolCallId, _params, signal) {
			started.resolve(undefined);
			const onAbort = () => {
				abortSeen.current = true;
			};
			signal?.addEventListener("abort", onAbort);
			try {
				const outcome = await finish.promise;
				if (outcome.error) {
					throw new Error(outcome.text);
				}
				return {
					content: [{ type: "text", text: outcome.text }],
					details: { output: outcome.text },
				};
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		},
	};
	return { tool, started, finish, abortSeen };
}

function streamToolCallsThenStop(calls: ToolCallContent[]): StreamFn {
	let turn = 0;
	return () => {
		const stream = createAssistantMessageEventStream();
		const currentTurn = turn++;
		queueMicrotask(() => {
			if (currentTurn === 0) {
				const message = createAssistantToolUseMessage(calls);
				stream.push({ type: "done", reason: "toolUse", message });
				return;
			}
			stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
		});
		return stream;
	};
}

const hangCleanups: Array<() => void> = [];

function registerExecutionInput() {
	const finish = createDeferred<ManagedExecutionOutcome>();
	const controller = new AbortController();
	return {
		finish,
		controller,
		registration: {
			toolCallId: "shell-call",
			toolName: "bash",
			arguments: {},
			startedAt: Date.now(),
			controller,
			completion: finish.promise,
		},
	};
}

describe("managed execution leases", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps a background process for 30 minutes and renews it up to six hours without duplicate notices", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const notice = vi.fn();
		const completed = vi.fn();
		registry.setLeaseExpirationHandler(notice);
		registry.setCompletionHandler(completed);
		const cleanup = { exitCode: 143, scope: "kernel" as const, unconfirmed: false };
		const exit = Promise.withResolvers<typeof cleanup>();
		const cancel = vi.fn(() => {
			exit.resolve(cleanup);
			return exit.promise;
		});
		const id = registry.registerBackgroundProcess(
			{ toolName: "plugin", toolCallId: "launch" },
			{ completion: exit.promise, cancel },
		)!;
		expect(registry.info(id)).toMatchObject({ kind: "background_process", remainingSeconds: 1800 });
		await vi.advanceTimersByTimeAsync(1_799_000);
		expect(notice).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1000);
		expect(notice).toHaveBeenCalledOnce();
		expect(registry.renew(id, 21_600)).toMatchObject({ id, remainingSeconds: 21_600 });
		expect(() => registry.renew(id, 21_601)).toThrow("21600");
		const [first, second] = await Promise.all([registry.cancelAndWait(id), registry.cancelAndWait(id)]);
		expect(first.cleanup).toBe(cleanup);
		expect(second.cleanup).toBe(cleanup);
		expect(cancel).toHaveBeenCalledOnce();
		expect(completed).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("adopts independent processes without detaching foreground-only tool calls", () => {
		const coordinator = new BackgroundExecutionCoordinator();
		coordinator.setToolEligibility((name) => name === "ctx_execute");
		coordinator.startForeground("root", "subagent");
		expect(coordinator.allowsBackgroundProcess("root", "subagent")).toBe(true);
		expect(coordinator.allowsBackgroundProcess("root", "other")).toBe(false);
		expect(coordinator.startNested("child", "plugin", "root").allowed).toBe(true);
		expect(coordinator.allowsBackgroundProcess("child", "plugin")).toBe(true);
		expect(coordinator.requestDetach("root").detached).toBe(false);
		coordinator.finish("root");
		expect(coordinator.allowsBackgroundProcess("child", "plugin")).toBe(false);
	});

	it("renews the same execution and retains its original completion", async () => {
		const registry = new ManagedExecutionRegistry();
		const input = registerExecutionInput();
		const id = registry.registerLongTurn(input.registration, 60);

		expect(registry.info(id)).toMatchObject({ id, kind: "long_turn", remainingSeconds: 60 });
		expect(registry.renew(id, 90)).toMatchObject({ id, remainingSeconds: 90 });
		expect(registry.list()).toHaveLength(1);
		expect(input.controller.signal.aborted).toBe(false);

		const outcome: ManagedExecutionOutcome = {
			content: [{ type: "text", text: "original output" }],
			details: {},
			isError: false,
		};
		input.finish.resolve(outcome);
		expect(await registry.wait(id, 1)).toBe(outcome);
		expect(registry.info(id)?.status).toBe("completed");
		expect(() => registry.renew(id, 90)).toThrow("not a renewable task");
	});

	it("gives an ordinary task a 600-second awake-time lease and renews it without changing kind or id", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const notify = vi.fn();
		registry.setLeaseExpirationHandler(notify);
		const input = registerExecutionInput();
		const id = registry.register(input.registration);
		expect(registry.info(id)).toMatchObject({ id, kind: "ordinary", remainingSeconds: 600 });
		vi.advanceTimersByTime(420_000);
		vi.setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
		expect(registry.info(id)?.remainingSeconds).toBe(180);
		expect(notify).not.toHaveBeenCalled();

		expect(registry.renew(id, 90)).toMatchObject({
			id,
			kind: "ordinary",
			status: "running",
			remainingSeconds: 90,
		});
		expect(registry.list()).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(90_000);
		expect(notify).toHaveBeenCalledExactlyOnceWith({ id, toolName: "bash", leaseSequence: 2 });
		expect(registry.info(id)).toMatchObject({
			kind: "ordinary",
			status: "awaiting_renewal",
			remainingSeconds: 0,
		});
		expect(registry.getActiveTaskCounts()).toEqual({ ordinaryTasks: 1, longTurnTasks: 0, backgroundProcesses: 0 });
		expect(input.controller.signal.aborted).toBe(false);
		input.finish.resolve({ content: [], details: {}, isError: false });
		await input.finish.promise;
		expect(registry.info(id)?.kind).toBe("ordinary");
		expect(vi.getTimerCount()).toBe(0);
		registry.dispose();
	});

	it("rejects renewal for unknown, cancelled and ended tasks and preserves the first cancellation reason", async () => {
		const registry = new ManagedExecutionRegistry();
		const ordinary = registerExecutionInput();
		const ordinaryId = registry.register(ordinary.registration);
		const input = registerExecutionInput();
		const longId = registry.registerLongTurn(input.registration);
		expect(registry.info(ordinaryId)).toMatchObject({ kind: "ordinary" });
		expect(registry.info(longId)).toMatchObject({ kind: "long_turn" });
		expect(() => registry.renew("missing", 60)).toThrow("Unknown managed tool execution");
		for (const seconds of [0, 21_601, 1.5, Infinity, NaN]) {
			expect(() => registry.renew(ordinaryId, seconds)).toThrow("integer");
			expect(() => registry.renew(longId, seconds)).toThrow("integer");
		}
		expect(registry.info(ordinaryId)?.remainingSeconds).toBe(600);

		expect(registry.cancel(longId, "lease_expired").disposition).toBe("requested");
		expect(registry.cancel(ordinaryId, "lease_expired").disposition).toBe("requested");
		expect(registry.cancel(longId).disposition).toBe("already_requested");
		expect(input.controller.signal.aborted).toBe(true);
		expect(ordinary.controller.signal.aborted).toBe(true);
		expect(() => registry.renew(longId, 60)).toThrow("not a renewable task");
		expect(() => registry.renew(ordinaryId, 60)).toThrow("not a renewable task");
		input.finish.resolve({ content: [], details: {}, isError: true });
		await registry.wait(longId, 1);
		expect(registry.info(longId)).toMatchObject({ status: "error", cancelReason: "lease_expired" });
		expect(() => registry.renew(longId, 60)).toThrow("not a renewable task");
		registry.dispose();
	});

	it("releases a wait at expiry for an ordinary task and drops only the superseded lease notice", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const notify = vi.fn();
		registry.setLeaseExpirationHandler(notify);
		const id = registry.register(registerExecutionInput().registration);
		const waitOutcome = registry.wait(id, 900).then(
			() => "resolved",
			(error: Error) => error.message,
		);

		await vi.advanceTimersByTimeAsync(600_000);
		expect(notify).toHaveBeenCalledExactlyOnceWith({ id, toolName: "bash", leaseSequence: 1 });
		expect(await waitOutcome).toContain("requires immediate renewal or cancellation");
		expect(registry.isCurrentLeaseNotice(id, 1)).toBe(true);

		registry.renew(id, 60);
		expect(registry.isCurrentLeaseNotice(id, 1)).toBe(false);
		expect(registry.info(id)).toMatchObject({ kind: "ordinary", status: "running", remainingSeconds: 60 });
		registry.dispose();
	});

	it("counts delivered notices per ordinary task lease and stops once on entering turn eleven", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const completed = vi.fn();
		registry.setCompletionHandler(completed);
		const notify = vi.fn();
		registry.setLeaseExpirationHandler(notify);
		const cancel = vi.spyOn(registry, "cancel");
		const first = registerExecutionInput();
		const second = registerExecutionInput();
		const firstId = registry.register(first.registration);
		registry.renew(firstId, 1);
		const secondId = registry.registerLongTurn(second.registration, 1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(notify.mock.calls.map(([notice]) => notice.id).sort()).toEqual([firstId, secondId].sort());
		expect(registry.info(firstId)?.status).toBe("awaiting_renewal");
		expect(registry.info(secondId)?.status).toBe("awaiting_renewal");

		// Idle, a list, and a request that never shows the notice are not a delivered round.
		registry.beginModelTurn(() => new Map());
		registry.finishModelTurn();
		expect(registry.info(firstId)?.status).toBe("awaiting_renewal");

		const visible = new Map([
			[firstId, 2],
			[secondId, 1],
		]);
		for (let round = 1; round <= 10; round++) {
			registry.beginModelTurn(() => visible);
			registry.finishModelTurn();
		}
		expect(cancel).not.toHaveBeenCalled();
		expect(registry.renew(secondId, 60).status).toBe("running");

		registry.beginModelTurn(() => visible);
		expect(cancel).toHaveBeenCalledExactlyOnceWith(firstId, "lease_expired");
		registry.beginModelTurn(() => visible);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(registry.info(firstId)).toMatchObject({ kind: "ordinary", status: "cancel_requested" });
		expect(first.controller.signal.aborted).toBe(true);
		expect(second.controller.signal.aborted).toBe(false);

		const outcome: ManagedExecutionOutcome = {
			content: [{ type: "text", text: "retained" }],
			details: {},
			isError: true,
		};
		first.finish.resolve(outcome);
		expect(await registry.wait(firstId, 1)).toBe(outcome);
		expect(completed).not.toHaveBeenCalled();
		expect(registry.info(firstId)).toMatchObject({ status: "error", cancelReason: "lease_expired" });
		registry.dispose();
	});

	it("does not borrow a nested tool's native cleanup evidence", async () => {
		const registry = new ManagedExecutionRegistry();
		const input = registerExecutionInput();
		const cleanup = createDeferred<{ exitCode: number; scope: "kernel"; unconfirmed: false }>();
		registerManagedExecutionCleanup(input.controller.signal, "nested-call", cleanup.promise);
		const id = registry.register(input.registration);
		await expect(registry.cancelAndWait(id)).resolves.toEqual({
			disposition: "requested",
			status: "cancel_requested",
		});
		registry.dispose();
	});

	it("keeps automatic cancellation silent while native cleanup completes independently", async () => {
		const registry = new ManagedExecutionRegistry();
		const notify = vi.fn();
		registry.setCompletionHandler(notify);
		const input = registerExecutionInput();
		const cleanup = createDeferred<{ exitCode: number; scope: "kernel"; unconfirmed: false }>();
		registerManagedExecutionCleanup(input.controller.signal, input.registration.toolCallId, cleanup.promise);
		const id = registry.registerLongTurn(input.registration);
		expect(registry.cancel(id, "lease_expired").disposition).toBe("requested");
		expect(registry.info(id)).toMatchObject({ status: "cancel_requested", cleanup: undefined });
		cleanup.resolve({ exitCode: 143, scope: "kernel", unconfirmed: false });
		input.finish.resolve({ content: [], details: {}, isError: true });
		await registry.wait(id, 1);
		expect(registry.info(id)).toMatchObject({ cleanup: { exitCode: 143, scope: "kernel", unconfirmed: false } });
		expect(notify).not.toHaveBeenCalled();
		registry.dispose();
	});

	it("debits awake ticks without catching up after a suspended clock or a clock change", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const notify = vi.fn();
		registry.setLeaseExpirationHandler(notify);
		const id = registry.registerLongTurn(registerExecutionInput().registration);
		expect(registry.info(id)?.remainingSeconds).toBe(600);
		vi.advanceTimersByTime(420_000);
		vi.setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
		expect(registry.info(id)?.remainingSeconds).toBe(180);
		vi.setSystemTime(Date.now() - 24 * 60 * 60 * 1000);
		vi.advanceTimersByTime(179_000);
		expect(registry.info(id)?.remainingSeconds).toBe(1);
		expect(notify).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1000);
		expect(notify).toHaveBeenCalledExactlyOnceWith({ id, toolName: "bash", leaseSequence: 1 });
		expect(registry.info(id)).toMatchObject({ status: "awaiting_renewal", remainingSeconds: 0 });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("replaces the lease and only the new deadline expires", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const notify = vi.fn();
		registry.setLeaseExpirationHandler(notify);
		const id = registry.registerLongTurn(registerExecutionInput().registration, 3600);
		vi.advanceTimersByTime(900);
		expect(registry.renew(id, 1).remainingSeconds).toBe(1);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(999);
		expect(notify).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(notify).toHaveBeenCalledExactlyOnceWith({ id, toolName: "bash", leaseSequence: 2 });
		registry.renew(id, 1);
		await vi.advanceTimersByTimeAsync(1000);
		expect(notify).toHaveBeenLastCalledWith({ id, toolName: "bash", leaseSequence: 3 });
	});

	it("rejects invalid budgets without adding or changing a timer", () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const id = registry.registerLongTurn(registerExecutionInput().registration, 1);
		expect(() => registry.registerLongTurn(registerExecutionInput().registration, 3601)).toThrow("integer");
		for (const seconds of [0, 21_601, 1.5, Infinity, NaN]) {
			expect(() => registry.registerLongTurn(registerExecutionInput().registration, seconds)).toThrow("integer");
			expect(() => registry.renew(id, seconds)).toThrow("integer");
		}
		expect(registry.info(id)?.remainingSeconds).toBe(1);
		expect(registry.list()).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(1);
		registry.dispose();
	});

	it("disarms the timer when the task completes or is cancelled and when the session clears or disposes", async () => {
		vi.useFakeTimers();
		const registry = new ManagedExecutionRegistry();
		const notify = vi.fn();
		registry.setLeaseExpirationHandler(notify);
		const settled = registerExecutionInput();
		registry.registerLongTurn(settled.registration, 1);
		settled.finish.resolve({ content: [], details: {}, isError: false });
		await settled.finish.promise;
		expect(vi.getTimerCount()).toBe(0);
		const cancelledId = registry.registerLongTurn(registerExecutionInput().registration, 1);
		registry.cancel(cancelledId);
		expect(vi.getTimerCount()).toBe(0);
		registry.registerLongTurn(registerExecutionInput().registration, 1);
		registry.clear();
		expect(vi.getTimerCount()).toBe(0);
		registry.registerLongTurn(registerExecutionInput().registration, 1);
		registry.dispose();
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(1000);
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("background execution coordination", () => {
	it("keeps a foreground-only nested call foreground through multiple ancestors until it finishes", async () => {
		const tracker = new BackgroundExecutionCoordinator();
		tracker.setToolEligibility((toolName) => toolName !== "report");
		tracker.startForeground("outer", "codemode");
		expect(tracker.startNested("outer/gateway", "gateway", "outer")).toEqual({ allowed: true });
		expect(tracker.startNested("outer/gateway/report", "report", "outer/gateway")).toEqual({ allowed: true });

		const request = tracker.requestDetach("outer");
		expect(request.detached).toBe(false);
		let detached = false;
		void request.completion.then(() => {
			detached = true;
		});
		await Promise.resolve();
		expect(detached).toBe(false);

		tracker.finish("outer/gateway/report");
		await request.completion;
		expect(detached).toBe(true);
		const late = tracker.startNested("outer/gateway/late-report", "report", "outer/gateway");
		expect(late).toMatchObject({ allowed: false });
		if (!late.allowed) expect(late.reason).toContain('"report"');
	});

	it("admits allowed nested calls after detaching and rejects unverifiable foreground-only calls", () => {
		const tracker = new BackgroundExecutionCoordinator();
		tracker.setToolEligibility((toolName) => toolName !== "report");
		tracker.startForeground("outer", "codemode");
		expect(tracker.startNested("outer/allowed", "allowed", "outer")).toEqual({ allowed: true });
		expect(tracker.requestDetach("outer").detached).toBe(true);
		expect(tracker.startNested("outer/allowed/next", "allowed", "outer/allowed")).toEqual({ allowed: true });
		expect(tracker.startNested("outer/report", "report", "outer")).toMatchObject({ allowed: false });

		const unknown = tracker.startNested("orphan/report", "report", "missing-parent");
		expect(unknown).toMatchObject({ allowed: false });
		if (!unknown.allowed) expect(unknown.reason).toContain('"report"');
		expect(tracker.startNested("orphan/allowed", "allowed", "missing-parent")).toEqual({ allowed: true });
	});
});

describe("managed tool executions", () => {
	afterEach(() => {
		while (hangCleanups.length > 0) {
			hangCleanups.pop()?.();
		}
		vi.useRealTimers();
	});

	it("detaches an opted-in call once with a synthetic result and keeps the promise observed", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const agent = new Agent({
			initialState: { tools: [hang.tool] },
			streamFn: streamToolCallsThenStop([{ type: "toolCall", id: "call-hang", name: "hang", arguments: {} }]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");

		const originalResults = toolResultMessages(agent).filter((message) => message.toolCallId === "call-hang");
		expect(originalResults).toHaveLength(1);
		expect(originalResults[0]?.isError).toBeFalsy();
		expect(textOf(originalResults[0]!)).toContain(`\nTask ID: "${managed(agent).list()[0]!.id}"\n`);
		expect(textOf(originalResults[0]!)).not.toContain("secret-output");
		expect(originalResults[0]?.details).toEqual(
			expect.objectContaining({
				taskId: expect.any(String),
			}),
		);

		const listed = managed(agent).list();
		expect(listed).toHaveLength(1);
		expect(listed[0]).toEqual(
			expect.objectContaining({
				id: (originalResults[0]?.details as { taskId: string }).taskId,
				toolName: "hang",
				toolCallId: "call-hang",
				status: "running",
			}),
		);
		expect(JSON.stringify(listed[0])).not.toContain("secret-output");

		hang.finish.resolve({ text: "secret-output" });
		await vi.advanceTimersByTimeAsync(0);
		expect(toolResultMessages(agent).filter((message) => message.toolCallId === "call-hang")).toHaveLength(1);
		expect(managed(agent).info(listed[0]!.id)?.status).toBe("completed");
	});

	it("keeps detached tools terminal when they emit updates after the original run settles", async () => {
		vi.useFakeTimers();
		const started = createDeferred<void>();
		const finish = createDeferred<void>();
		hangCleanups.push(() => finish.resolve(undefined));
		const tool: AgentTool<typeof emptySchema> = {
			name: "updating",
			label: "updating",
			description: "emits a late update",
			parameters: emptySchema,
			async execute(_toolCallId, _params, _signal, onUpdate) {
				started.resolve(undefined);
				await finish.promise;
				onUpdate?.({ content: [{ type: "text", text: "late-update" }], details: {} });
				return { content: [{ type: "text", text: "final-output" }], details: {} };
			},
		};
		const agent = new Agent({
			initialState: { tools: [tool] },
			streamFn: streamToolCallsThenStop([
				{ type: "toolCall", id: "call-updating", name: "updating", arguments: {} },
			]),
			backgroundToolCalls: { updating: { detachAfterSeconds: 1 } },
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run updating");
		await started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");
		const taskId = managed(agent).list()[0]!.id;

		finish.resolve(undefined);
		await vi.advanceTimersByTimeAsync(0);

		expect(managed(agent).info(taskId)?.status).toBe("completed");
		expect(textOf(await managed(agent).wait(taskId, 1))).toContain("final-output");
		expect(toolResultMessages(agent).filter((message) => message.toolCallId === "call-updating")).toHaveLength(1);
	});

	it("returns the real outcome on the original call when completion wins the detach race", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const agent = new Agent({
			initialState: { tools: [hang.tool] },
			streamFn: streamToolCallsThenStop([{ type: "toolCall", id: "call-hang", name: "hang", arguments: {} }]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run hang");
		await hang.started.promise;
		hang.finish.resolve({ text: "real-output" });
		await vi.advanceTimersByTimeAsync(0);
		await expectSettled(promptPromise, "original call released after detach");
		await vi.advanceTimersByTimeAsync(1000);

		const originalResults = toolResultMessages(agent).filter((message) => message.toolCallId === "call-hang");
		expect(originalResults).toHaveLength(1);
		expect(textOf(originalResults[0]!)).toContain("real-output");
		expect(managed(agent).list()).toEqual([]);
	});

	it("never emits a second original result when detach wins, including later success or error", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const agent = new Agent({
			initialState: { tools: [hang.tool] },
			streamFn: streamToolCallsThenStop([{ type: "toolCall", id: "call-hang", name: "hang", arguments: {} }]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");
		const taskId = managed(agent).list()[0]!.id;

		hang.finish.resolve({ text: "late-error", error: true });
		await vi.advanceTimersByTimeAsync(0);

		expect(toolResultMessages(agent).filter((message) => message.toolCallId === "call-hang")).toHaveLength(1);
		expect(managed(agent).info(taskId)?.status).toBe("error");
	});

	it("keeps a successful sibling result when a task number cannot be reserved", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const fast = createHangTool("fast");
		const agent = new Agent({
			initialState: { tools: [hang.tool, fast.tool] },
			streamFn: streamToolCallsThenStop([
				{ type: "toolCall", id: "slow", name: "hang", arguments: {} },
				{ type: "toolCall", id: "done", name: "fast", arguments: {} },
			]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
			toolExecution: "parallel",
		});
		agent.managedExecutions.setTaskIdAllocator(() => {
			throw new Error("session file is busy");
		});
		const prompt = agent.prompt("run both");
		await Promise.all([hang.started.promise, fast.started.promise]);
		fast.finish.resolve({ text: "saved" });
		await vi.advanceTimersByTimeAsync(1000);
		await prompt;
		expect(hang.abortSeen.current).toBe(true);
		expect(agent.managedExecutions.list()).toEqual([]);
		const results = toolResultMessages(agent);
		expect(results).toMatchObject([
			{ toolCallId: "slow", isError: true },
			{ toolCallId: "done", isError: false },
		]);
		expect(textOf(results[0]!)).toContain("session file is busy");
		expect(textOf(results[1]!)).toBe("saved");
	});

	it("keeps sibling parallel tool results in assistant source order while one call detaches", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const fast: AgentTool<typeof emptySchema> = {
			name: "fast",
			label: "fast",
			description: "fast tool",
			parameters: emptySchema,
			async execute() {
				return { content: [{ type: "text", text: "fast-done" }], details: { ok: true } };
			},
		};
		const agent = new Agent({
			initialState: { tools: [hang.tool, fast] },
			streamFn: streamToolCallsThenStop([
				{ type: "toolCall", id: "call-hang", name: "hang", arguments: {} },
				{ type: "toolCall", id: "call-fast", name: "fast", arguments: {} },
			]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
			toolExecution: "parallel",
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run both");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");

		const results = toolResultMessages(agent);
		expect(results.map((message) => message.toolCallId)).toEqual(["call-hang", "call-fast"]);
		expect(textOf(results[1]!)).toContain("fast-done");
		expect(results[0]?.details).toEqual(expect.objectContaining({ taskId: expect.any(String) }));
	});

	it("does not abort an already-detached execution when the current run is aborted", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const agent = new Agent({
			initialState: { tools: [hang.tool] },
			streamFn: streamToolCallsThenStop([{ type: "toolCall", id: "call-hang", name: "hang", arguments: {} }]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");

		agent.abort();
		await vi.advanceTimersByTimeAsync(0);
		expect(hang.abortSeen.current).toBe(false);
		expect(managed(agent).list()[0]?.status).toBe("running");
	});

	it("treats an empty background rule as a 600-second detach and leaves omitted tools unmanaged", async () => {
		vi.useFakeTimers();
		const opted = createHangTool("opted");
		const omitted = createHangTool("omitted");
		const agent = new Agent({
			initialState: { tools: [opted.tool, omitted.tool] },
			streamFn: streamToolCallsThenStop([
				{ type: "toolCall", id: "call-opted", name: "opted", arguments: {} },
				{ type: "toolCall", id: "call-omitted", name: "omitted", arguments: {} },
			]),
			backgroundToolCalls: { opted: {} },
			toolExecution: "parallel",
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run both");
		await Promise.all([opted.started.promise, omitted.started.promise]);
		await vi.advanceTimersByTimeAsync(599_000);
		expect(agent.state.isStreaming).toBe(true);

		await vi.advanceTimersByTimeAsync(1000);
		opted.finish.resolve({ text: "opted-done" });
		omitted.finish.resolve({ text: "omitted-done" });
		await expectSettled(promptPromise, "original call released after detach");

		const optedResult = toolResultMessages(agent).find((message) => message.toolCallId === "call-opted");
		const omittedResult = toolResultMessages(agent).find((message) => message.toolCallId === "call-omitted");
		expect(optedResult?.details).toEqual(expect.objectContaining({ taskId: expect.any(String) }));
		expect(textOf(omittedResult!)).toContain("omitted-done");
	});

	it("reuses a cached wait outcome, supports concurrent waits, and never auto-backgrounds wait", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const agent = new Agent({
			initialState: { tools: [hang.tool] },
			streamFn: streamToolCallsThenStop([{ type: "toolCall", id: "call-hang", name: "hang", arguments: {} }]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 }, tool_task: {} },
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");
		const taskId = managed(agent).list()[0]!.id;

		await expect(managed(agent).wait(taskId, undefined as unknown as number)).rejects.toThrow();
		await expect(managed(agent).wait(taskId, 0)).rejects.toThrow();
		await expect(managed(agent).wait(taskId, 1801)).rejects.toThrow();

		const firstWait = managed(agent).wait(taskId, 30);
		const secondWait = managed(agent).wait(taskId, 30);
		hang.finish.resolve({ text: "wait-output" });
		const [first, second] = await Promise.all([firstWait, secondWait]);
		expect(textOf(first)).toContain("wait-output");
		expect(first.isError).toBe(false);
		expect(textOf(second)).toContain("wait-output");

		const repeated = await managed(agent).wait(taskId, 1);
		expect(textOf(repeated)).toContain("wait-output");
		expect(toolResultMessages(agent).filter((message) => message.toolCallId === "call-hang")).toHaveLength(1);

		const events: AgentEvent[] = [];
		agent.subscribe((event) => {
			events.push(event);
		});
		await vi.advanceTimersByTimeAsync(600_000);
		expect(events.filter((event) => event.type === "tool_execution_start")).toHaveLength(0);
	});

	it("requests cancel once, stops abort-aware tools, and keeps abort-ignoring tools running until they settle", async () => {
		vi.useFakeTimers();
		const abortAware = createHangTool("aware");
		const ignoringStarted = createDeferred<void>();
		const ignoringFinish = createDeferred<{ text: string }>();
		hangCleanups.push(() => ignoringFinish.resolve({ text: "cleanup" }));
		const ignoringAbortSeen = { current: false };
		const ignoring: AgentTool<typeof emptySchema> = {
			name: "ignoring",
			label: "ignoring",
			description: "ignores abort",
			parameters: emptySchema,
			async execute(_toolCallId, _params, signal) {
				ignoringStarted.resolve(undefined);
				signal?.addEventListener("abort", () => {
					ignoringAbortSeen.current = true;
				});
				const outcome = await ignoringFinish.promise;
				return { content: [{ type: "text", text: outcome.text }], details: { output: outcome.text } };
			},
		};
		const agent = new Agent({
			initialState: { tools: [abortAware.tool, ignoring] },
			streamFn: streamToolCallsThenStop([
				{ type: "toolCall", id: "call-aware", name: "aware", arguments: {} },
				{ type: "toolCall", id: "call-ignoring", name: "ignoring", arguments: {} },
			]),
			backgroundToolCalls: { aware: { detachAfterSeconds: 1 }, ignoring: { detachAfterSeconds: 1 } },
			toolExecution: "parallel",
		} as ConstructorParameters<typeof Agent>[0]);

		const promptPromise = agent.prompt("run both");
		await Promise.all([abortAware.started.promise, ignoringStarted.promise]);
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");

		const awareId = managed(agent)
			.list()
			.find((task) => task.toolName === "aware")!.id;
		const ignoringId = managed(agent)
			.list()
			.find((task) => task.toolName === "ignoring")!.id;
		expect(managed(agent).cancel(awareId)).toEqual({
			disposition: "requested",
			status: "cancel_requested",
		});
		expect(managed(agent).cancel(awareId)).toEqual({
			disposition: "already_requested",
			status: "cancel_requested",
		});
		expect(managed(agent).cancel(ignoringId)).toEqual({
			disposition: "requested",
			status: "cancel_requested",
		});
		await vi.advanceTimersByTimeAsync(0);

		expect(abortAware.abortSeen.current).toBe(true);
		expect(managed(agent).info(ignoringId)?.status).toBe("cancel_requested");
		expect(managed(agent).info(ignoringId)?.status).not.toBe("completed");

		abortAware.finish.resolve({ text: "aware-cancelled" });
		await vi.advanceTimersByTimeAsync(0);
		ignoringFinish.resolve({ text: "ignoring-finished" });
		await vi.advanceTimersByTimeAsync(0);
		expect(managed(agent).info(ignoringId)?.status).toBe("completed");
		expect(managed(agent).cancel(ignoringId)).toEqual({ disposition: "already_terminal", status: "completed" });
		expect(textOf(await managed(agent).wait(ignoringId, 1))).toContain("ignoring-finished");
	});

	it("does not let ordinary tool result fields bypass finalization", async () => {
		const tool: AgentTool<typeof emptySchema> = {
			name: "ordinary",
			label: "ordinary",
			description: "ordinary tool",
			parameters: emptySchema,
			execute: async () => {
				const outcome: AgentToolResult<unknown> = { content: [{ type: "text", text: "raw" }], details: {} };
				Object.defineProperties(outcome, {
					isError: { value: true, enumerable: true },
					skipAfterToolCall: { value: true, enumerable: true },
				});
				return outcome;
			},
		};
		let afterCalls = 0;
		const agent = new Agent({
			initialState: { tools: [tool] },
			streamFn: streamToolCallsThenStop([
				{ type: "toolCall", id: "call-ordinary", name: "ordinary", arguments: {} },
			]),
			afterToolCall: async () => {
				afterCalls++;
				return { content: [{ type: "text", text: "after" }] };
			},
		} as ConstructorParameters<typeof Agent>[0]);

		await agent.prompt("run ordinary");

		const result = toolResultMessages(agent).find((message) => message.toolCallId === "call-ordinary");
		expect(afterCalls).toBe(1);
		expect(textOf(result!)).toBe("after");
		// AgentToolResult.isError is a public failure signal; afterToolCall did not override it.
		expect(result?.isError).toBe(true);
	});

	it("cancels and clears managed executions on reset without late completion notifications", async () => {
		vi.useFakeTimers();
		const hang = createHangTool("hang");
		const onCompletion = vi.fn();
		const agent = new Agent({
			initialState: { tools: [hang.tool] },
			streamFn: streamToolCallsThenStop([{ type: "toolCall", id: "call-hang", name: "hang", arguments: {} }]),
			backgroundToolCalls: { hang: { detachAfterSeconds: 1 } },
		} as ConstructorParameters<typeof Agent>[0]);
		agent.managedExecutions.setCompletionHandler(onCompletion);

		const promptPromise = agent.prompt("run hang");
		await hang.started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await expectSettled(promptPromise, "original call released after detach");
		const taskId = managed(agent).list()[0]!.id;

		agent.reset();
		await vi.advanceTimersByTimeAsync(0);
		expect(hang.abortSeen.current).toBe(true);
		expect(managed(agent).list()).toEqual([]);

		hang.finish.resolve({ text: "late-output" });
		await vi.advanceTimersByTimeAsync(0);
		expect(onCompletion).not.toHaveBeenCalled();
		expect(managed(agent).info(taskId)).toBeUndefined();
		await expect(managed(agent).wait(taskId, 1)).rejects.toThrow(
			`Task ID: "${taskId}"\nUnknown managed tool execution.`,
		);
	});
});
