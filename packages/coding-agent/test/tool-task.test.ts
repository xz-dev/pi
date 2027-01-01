import type { ManagedExecutionInfo } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { createToolTaskTool } from "../src/core/tools/tool-task.ts";

describe("tool_task list", () => {
	it("keeps all retained tasks by default and filters both kinds by active status", async () => {
		const statuses = ["running", "awaiting_renewal", "cancel_requested", "completed", "error"] as const;
		const kinds = ["ordinary", "long_turn"] as const;
		const records: ManagedExecutionInfo[] = statuses.flatMap((status) =>
			kinds.map((kind) => ({
				id: `${kind}-${status}`,
				kind,
				status,
				remainingSeconds: 600,
				toolCallId: "call",
				toolName: "bash",
				startedAt: 0,
				detachedAt: 0,
			})),
		);
		const tool = createToolTaskTool({
			list: () => records,
			info: vi.fn(),
			wait: vi.fn(),
			cancelAndWait: vi.fn(),
			renew: vi.fn(),
		});

		expect((await tool.execute("all", { action: "list" })).details).toEqual({ tasks: records });
		expect((await tool.execute("active", { action: "list", status: "running" })).details).toEqual({
			tasks: records.slice(0, 6),
		});
	});

	it("renews an ordinary task by ID without naming a task kind", async () => {
		const task: ManagedExecutionInfo = {
			id: "task-1",
			kind: "ordinary",
			status: "running",
			remainingSeconds: 60,
			toolCallId: "call",
			toolName: "bash",
			startedAt: 0,
			detachedAt: 0,
		};
		const renew = vi.fn(() => task);
		const tool = createToolTaskTool({
			list: () => [],
			info: vi.fn(),
			wait: vi.fn(),
			cancelAndWait: vi.fn(),
			renew,
		});

		const result = await tool.execute("renew", { action: "renew", id: "task-1", running_time_sec: 60 });
		expect(renew).toHaveBeenCalledWith("task-1", 60);
		expect(result.content).toEqual([
			{ type: "text", text: 'Task ID: "task-1"\nRuntime budget renewed for 60 seconds.' },
		]);
		expect(result.details).toEqual({ task });
	});
});
