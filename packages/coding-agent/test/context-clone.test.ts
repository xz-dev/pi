import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult } from "./utilities.ts";

async function runnerWith(...factories: ExtensionFactory[]): Promise<ExtensionRunner> {
	const { extensions, runtime } = await createTestExtensionsResult(factories);
	const registry = await createInMemoryModelRegistry(AuthStorage.inMemory());
	return new ExtensionRunner(extensions, runtime, process.cwd(), SessionManager.inMemory(), registry);
}

function history(): AgentMessage[] {
	const row = { id: 1, subject: "task" };
	return [
		{
			role: "system",
			content: "prompt",
			sections: { plan: "original" },
			toolsAdded: [{ name: "todo", description: "tasks", parameters: { required: ["action"] } }],
			timestamp: 0,
		},
		{
			role: "toolResult",
			toolName: "todo",
			toolCallId: "call",
			content: [{ type: "text", text: "result" }],
			details: { rows: [row], selected: row, description: "large text".repeat(10000) },
			isError: false,
			timestamp: 1,
		},
	];
}

describe("request context copies", () => {
	it("isolates plain messages without serializing the transcript, even without handlers", async () => {
		const runner = await runnerWith();
		const original = history();
		const clone = vi.spyOn(globalThis, "structuredClone");
		const result = await runner.emitContext(original);
		expect(clone.mock.calls.some(([input]) => input === original)).toBe(false);
		expect(result).toStrictEqual(original);
		expect(result).not.toBe(original);
		const [system, tool] = result;
		if (system.role !== "system" || tool.role !== "toolResult") throw new Error("missing context");
		Object.assign(system.toolsAdded![0].parameters, { required: [] });
		tool.content.length = 0;
		const details = tool.details as { rows: { subject: string }[]; selected: { subject: string } };
		expect(details.rows[0]).toBe(details.selected);
		details.selected.subject = "edited";
		expect(original).toStrictEqual(history());
	});

	it("shares in-place edits across phases but not between concurrent requests or with history", async () => {
		let request = 0;
		const runner = await runnerWith((pi) => {
			pi.on("context_with_system", ({ messages }) => {
				const [system, tool] = messages;
				if (system.role !== "system" || tool.role !== "toolResult") throw new Error("missing context");
				const details = tool.details as { selected: { subject: string } };
				system.sections!.plan = details.selected.subject;
			});
			pi.on("context", async ({ messages }) => {
				const [tool] = messages;
				if (tool.role !== "toolResult") throw new Error("expected conversation only");
				const details = tool.details as { rows: { subject: string }[] };
				details.rows[0].subject += ++request;
				await Promise.resolve();
			});
		});
		const original = history();
		const [left, right] = await Promise.all([runner.emitContext(original), runner.emitContext(original)]);
		expect(left[0]).toMatchObject({ sections: { plan: "task1" } });
		expect(right[0]).toMatchObject({ sections: { plan: "task2" } });
		expect(original).toStrictEqual(history());
	});

	it("preserves cycles and sparse arrays and does not treat data keys as prototype setters", async () => {
		const runner = await runnerWith();
		const details: unknown[] = new Array(4);
		details[1] = details;
		const message = {
			role: "custom",
			customType: "test",
			content: "",
			display: false,
			details,
			timestamp: 0,
		} as const;
		const [copy] = await runner.emitContext([message]);
		if (copy.role !== "custom") throw new Error("missing custom message");
		const items = copy.details as unknown[];
		expect(items).not.toBe(details);
		expect(items[1]).toBe(items);
		expect(items).toHaveLength(4);
		expect(Object.keys(items)).toEqual(["1"]);

		const keyed = { ["__proto__"]: { label: "data" } };
		const [other] = await runner.emitContext([{ ...message, details: keyed }]);
		if (other.role !== "custom") throw new Error("missing custom message");
		expect(Object.getPrototypeOf(other.details)).toBe(Object.prototype);
		expect(other.details).toStrictEqual(keyed);
	});

	it("keeps native clone semantics for custom details, including getters and cross-message references", async () => {
		const runner = await runnerWith();
		const original = history();
		let reads = 0;
		const details = {
			get selected() {
				reads++;
				return new Map([["tool", original[1]]]);
			},
		};
		original.push({ role: "custom", customType: "note", content: "", display: false, details, timestamp: 2 });
		const copy = await runner.emitContext(original);
		const note = copy[2];
		if (note.role !== "custom") throw new Error("missing note");
		expect((note.details as typeof details).selected.get("tool")).toBe(copy[1]);
		expect(reads).toBe(1);
		expect(copy[1]).not.toBe(original[1]);
		Object.assign(details, { invalid: () => {} });
		await expect(runner.emitContext(original)).rejects.toMatchObject({ name: "DataCloneError" });
	});
});
