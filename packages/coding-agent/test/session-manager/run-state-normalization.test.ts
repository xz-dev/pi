// Task 2.2 (openspec/changes/support-concurrent-session-branches, V1a/V2a/V2b/V2c, D1/D3):
// planRunStateNormalization rewrites legacy top-level run_state records into native
// custom entries of type xz.pi.run-state, keeping id, parent and timestamp. It is
// idempotent and never grants recovery rights to unknown versions.

import { describe, expect, it } from "vitest";
import { type FileEntry, planRunStateNormalization } from "../../src/core/session-manager.ts";

function runState(id: string, parentId: string | null, state: string): FileEntry {
	return {
		type: "run_state",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:02Z",
		sessionId: "s",
		runId: "r",
		state,
	} as FileEntry;
}

describe("planRunStateNormalization", () => {
	it("rewrites a legacy run_state keeping id, parent and timestamp", () => {
		const [planned] = planRunStateNormalization([runState("r1", "a1", "working")]);
		expect(planned.type).toBe("custom");
		if (planned.type !== "custom") return;
		expect(planned.id).toBe("r1");
		expect(planned.parentId).toBe("a1");
		expect(planned.timestamp).toBe("2025-01-01T00:00:02Z");
		expect(planned.customType).toBe("xz.pi.run-state");
		expect(planned.data).toMatchObject({ version: 1, sessionId: "s", runId: "r", legacy: true });
	});

	it("is idempotent: a second pass does not convert again", () => {
		const once = planRunStateNormalization([runState("r1", "a1", "finished")]);
		const twice = planRunStateNormalization(once);
		expect(twice).toEqual(once);
	});

	it("leaves non-run_state records untouched", () => {
		const message = {
			type: "message",
			id: "q1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01Z",
			message: { role: "user", content: "Q1", timestamp: 1 },
		} as FileEntry;
		expect(planRunStateNormalization([message])).toEqual([message]);
	});

	it("does not grant recovery to an unknown state value", () => {
		const [planned] = planRunStateNormalization([runState("r1", "a1", "mystery")]);
		if (planned.type !== "custom") return;
		expect((planned.data as { state: string }).state).toBe("mystery");
		expect((planned.data as { legacy: boolean }).legacy).toBe(true);
	});
});
