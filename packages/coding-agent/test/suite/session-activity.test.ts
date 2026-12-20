import type { ManagedExecutionOutcome, ManagedExecutionRegistry } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { SessionActivity } from "../../src/core/extensions/index.ts";
import { createHarness } from "./harness.ts";

function start(registry: ManagedExecutionRegistry, kind: "ordinary" | "long_turn") {
	const completion = Promise.withResolvers<ManagedExecutionOutcome>();
	const input = {
		toolCallId: kind,
		toolName: "build",
		arguments: { private: "do not expose" },
		startedAt: Date.now(),
		controller: new AbortController(),
		completion: completion.promise,
	};
	const id = kind === "ordinary" ? registry.register(input) : registry.registerLongTurn(input);
	return { id, finish: () => completion.resolve({ content: [], details: {}, isError: false }) };
}

describe("extension session activity", () => {
	it("keeps managed counts through foreground retry and cancellation", async ({ onTestFinished }) => {
		const h = await createHarness({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } });
		onTestFinished(h.cleanup);
		const ctx = h.session.extensionRunner.createContext();
		const registry = h.session.agent.managedExecutions;
		registry.setCompletionHandler(undefined);
		const ordinary = start(registry, "ordinary");
		const long = start(registry, "long_turn");
		const history: SessionActivity[] = [];
		ctx.onSessionActivityChange((value) => history.push(value));
		h.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);
		await h.session.prompt("build");
		expect(history.map((s) => [s.state, s.runActive])).toEqual([
			["working", true],
			["retry", true],
			["working", true],
			["working", false],
		]);
		expect(history[1]).toEqual({
			state: "retry",
			runActive: true,
			backgroundCompaction: false,
			ordinaryTasks: 1,
			longTurnTasks: 1,
			backgroundProcesses: 0,
		});
		registry.cancel(long.id);
		expect(ctx.isIdle()).toBe(true);
		expect(ctx.getSessionActivity().longTurnTasks).toBe(1);
		long.finish();
		await registry.wait(long.id, 1);
		expect(ctx.getSessionActivity()).toMatchObject({ state: "working", ordinaryTasks: 1, longTurnTasks: 0 });
		ordinary.finish();
		await registry.wait(ordinary.id, 1);
		expect(history.at(-1)).toEqual({
			state: "idle",
			runActive: false,
			backgroundCompaction: false,
			ordinaryTasks: 0,
			longTurnTasks: 0,
			backgroundProcesses: 0,
		});
		expect(history).toHaveLength(6);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("reports branch summary and manual compaction even when they are cancelled", async ({ onTestFinished }) => {
		const h = await createHarness({
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", () => ({ cancel: true }));
					pi.on("session_before_compact", () => ({ cancel: true }));
				},
			],
		});
		onTestFinished(h.cleanup);
		h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await h.session.prompt("begin");
		const target = h.sessionManager.getLeafId()!;
		await h.session.prompt("next");
		const states: string[] = [];
		h.session.extensionRunner.createContext().onSessionActivityChange((s) => states.push(s.state));
		await h.session.navigateTree(target, { summarize: true });
		await expect(h.session.compact()).rejects.toThrow(/cancelled/i);
		expect(states).toEqual(["branchSummary", "idle", "compaction", "idle"]);
	});

	it("isolates failures, keeps short edges, and removes observers on unsubscribe and reload", async ({
		onTestFinished,
	}) => {
		const h = await createHarness();
		onTestFinished(h.cleanup);
		const ctx = h.session.extensionRunner.createContext();
		const registry = h.session.agent.managedExecutions;
		registry.setCompletionHandler(undefined);
		ctx.onSessionActivityChange(() => {
			throw new Error("observer failed");
		});
		const states: string[] = [];
		const off = ctx.onSessionActivityChange((s) => states.push(s.state));
		start(registry, "ordinary");
		registry.clear();
		// An already-queued idle confirmation must see both edges before it resumes.
		expect(states).toEqual(["working", "idle"]);
		off();
		start(registry, "long_turn");
		const old = vi.fn();
		ctx.onSessionActivityChange(old);
		await h.session.reload();
		const fresh = h.session.extensionRunner.createContext();
		expect(fresh.getSessionActivity().longTurnTasks).toBe(1);
		const next = vi.fn();
		fresh.onSessionActivityChange(next);
		registry.clear();
		await Promise.resolve();
		expect(next).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "idle" }));
		expect(old).not.toHaveBeenCalled();
		expect(states).toEqual(["working", "idle"]);
		expect(() => ctx.getSessionActivity()).toThrow(/stale/);
	});
});
