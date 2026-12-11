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
});
