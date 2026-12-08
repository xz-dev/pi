import { describe, expect, it, vi } from "vitest";
import { isManagedExecutionActive, type ManagedExecutionOutcome, ManagedExecutionRegistry } from "../src/index.ts";

function pendingExecution() {
	const { promise: completion, resolve } = Promise.withResolvers<ManagedExecutionOutcome>();
	return {
		registration: {
			toolCallId: "call",
			toolName: "bash",
			arguments: {},
			startedAt: Date.now(),
			controller: new AbortController(),
			completion,
		},
		resolve,
	};
}

describe("managed execution active set", () => {
	it("notifies after registration, asynchronous completion, and clear; unsubscribe stops notifications", async () => {
		const registry = new ManagedExecutionRegistry();
		const completionNotice = vi.fn();
		registry.setCompletionHandler(completionNotice);
		const counts: number[] = [];
		const unsubscribe = registry.subscribeToActiveTasks(() => {
			counts.push(registry.list().filter(isManagedExecutionActive).length);
		});
		const ordinary = pendingExecution();
		const id = registry.register(ordinary.registration);
		registry.registerLongTurn(pendingExecution().registration);
		ordinary.resolve({ content: [], details: {}, isError: false });
		await ordinary.registration.completion;
		expect(completionNotice).toHaveBeenCalledWith(expect.objectContaining({ id, status: "completed" }));
		registry.clear();
		expect(counts).toEqual([1, 2, 1, 0]);
		unsubscribe();
		registry.register(pendingExecution().registration);
		registry.dispose();
		expect(counts).toEqual([1, 2, 1, 0]);
	});

	it("notifies when a silently stopped long-turn task settles, not when cancellation is requested", async () => {
		const registry = new ManagedExecutionRegistry();
		const completionNotice = vi.fn();
		const activeChanged = vi.fn();
		registry.setCompletionHandler(completionNotice);
		registry.subscribeToActiveTasks(activeChanged);
		const longTurn = pendingExecution();
		const id = registry.registerLongTurn(longTurn.registration);
		registry.cancel(id, "lease_expired");
		expect(activeChanged).toHaveBeenCalledTimes(1);
		longTurn.resolve({ content: [], details: {}, isError: true });
		await longTurn.registration.completion;
		expect(activeChanged).toHaveBeenCalledTimes(2);
		expect(completionNotice).not.toHaveBeenCalled();
		registry.dispose();
	});
});
