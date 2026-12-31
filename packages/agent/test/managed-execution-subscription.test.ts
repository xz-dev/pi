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
	it("numbers all task kinds in registration order without reusing a cleared task ID", () => {
		const tasks = new ManagedExecutionRegistry();
		const other = new ManagedExecutionRegistry();
		try {
			const first = pendingExecution();
			expect(tasks.register(first.registration)).toBe("1");
			expect(tasks.registerLongTurn(pendingExecution().registration)).toBe("2");
			const cleanup = { exitCode: 0, scope: undefined, unconfirmed: false };
			expect(
				tasks.registerBackgroundProcess(first.registration, {
					completion: Promise.resolve(cleanup),
					cancel: async () => cleanup,
				}),
			).toBe("3");
			expect(tasks.renew("2", 10).id).toBe("2");
			expect(tasks.list().map((task) => task.id)).toEqual(["1", "2", "3"]);
			expect(other.register(pendingExecution().registration)).toBe("1");
			tasks.clear();
			const current = pendingExecution();
			expect(tasks.register(current.registration)).toBe("4");
			expect(() => tasks.cancel("1")).toThrow("Unknown managed tool execution");
			expect(current.registration.controller.signal.aborted).toBe(false);
		} finally {
			tasks.dispose();
			other.dispose();
		}
	});
	it("aborts an already running call when it cannot reserve a task ID", () => {
		const tasks = new ManagedExecutionRegistry();
		tasks.setTaskIdAllocator(() => {
			throw new Error("session file is busy");
		});
		const call = pendingExecution();
		expect(() => tasks.register(call.registration)).toThrow("session file is busy");
		expect(call.registration.controller.signal.aborted).toBe(true);
		expect(tasks.list()).toEqual([]);
		call.resolve({ content: [], details: {}, isError: true });
	});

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
