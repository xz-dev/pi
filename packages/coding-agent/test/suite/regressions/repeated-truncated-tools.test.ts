import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createHarness } from "../harness.ts";

const truncated = () =>
	fauxAssistantMessage(fauxToolCall("read", { path: "partial" }), {
		stopReason: "length",
		timestamp: Date.now() + 1000,
	});

it("hands repeated truncated calls back to bounded compaction recovery", async () => {
	const harness = await createHarness({
		models: [{ id: "faux-1", contextWindow: 8192, maxTokens: 1024 }],
		settings: { compaction: { keepRecentTokens: 1, reserveTokens: 512 } },
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", async ({ preparation }) => ({
					compaction: {
						summary: "compacted",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					},
				}));
			},
		],
	});
	try {
		harness.setResponses([
			truncated,
			truncated,
			truncated,
			truncated,
			fauxAssistantMessage("unexpected continuation"),
		]);
		await harness.session.prompt("x".repeat(5000));
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.eventsOfType("compaction_start").filter((event) => event.reason === "overflow")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)?.willRetry).toBe(false);
	} finally {
		harness.cleanup();
	}
});

it("does not keep requesting tool calls after two consecutive length stops", async () => {
	const harness = await createHarness({ settings: { compaction: { enabled: false } } });
	try {
		harness.setResponses([truncated, truncated, fauxAssistantMessage("unexpected continuation")]);

		await harness.session.prompt("start");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("tool_execution_end").map((event) => event.isError)).toEqual([true, true]);
	} finally {
		harness.cleanup();
	}
});
