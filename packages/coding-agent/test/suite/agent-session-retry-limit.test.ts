import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

type SetRetryLimit = (limit: number | "forever" | undefined) => void;

function errorResponse() {
	return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
}

describe("AgentSession session-local retry limits", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("CLI forever retry keeps retrying and emits a JSON-safe forever maxAttempts", async () => {
		const harness = await createHarness({
			foreverRetry: true,
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 5 } },
		});
		harnesses.push(harness);
		harness.setResponses([errorResponse(), errorResponse(), errorResponse(), fauxAssistantMessage("recovered")]);
		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.maxAttempts)).toEqual([
			"forever",
			"forever",
			"forever",
		]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, true, true, false]);
		expect(harness.eventsOfType("auto_retry_end")).toContainEqual({
			type: "auto_retry_end",
			success: true,
			attempt: 3,
		});
		const json = JSON.stringify(harness.eventsOfType("auto_retry_start"));
		expect(json).toContain('"maxAttempts":"forever"');
		expect(json).not.toContain("Infinity");
		expect(json).not.toContain('"maxAttempts":null');
	});

	it("ctx.setRetryLimit supports 0, a finite count, forever, and undefined without writing settings", async () => {
		const captured: { set?: SetRetryLimit } = {};
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						captured.set = (limit) => ctx.setRetryLimit(limit);
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const set = captured.set;
		expect(set).toBeDefined();
		if (!set) return;

		set(0);
		harness.setResponses([errorResponse(), fauxAssistantMessage("unused")]);
		await harness.session.prompt("zero");
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);

		set(1);
		harness.setResponses([errorResponse(), fauxAssistantMessage("recovered at limit one")]);
		await harness.session.prompt("finite");
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("auto_retry_start").at(-1)?.maxAttempts).toBe(1);

		set("forever");
		harness.setResponses([
			errorResponse(),
			errorResponse(),
			errorResponse(),
			errorResponse(),
			fauxAssistantMessage("forever"),
		]);
		await harness.session.prompt("forever");
		expect(
			harness
				.eventsOfType("auto_retry_start")
				.slice(-3)
				.map((event) => event.maxAttempts),
		).toEqual(["forever", "forever", "forever"]);

		set(undefined);
		harness.setResponses([
			errorResponse(),
			errorResponse(),
			errorResponse(),
			errorResponse(),
			fauxAssistantMessage("settings limit"),
		]);
		await harness.session.prompt("settings");
		expect(
			harness
				.eventsOfType("auto_retry_start")
				.slice(-3)
				.map((event) => event.maxAttempts),
		).toEqual([3, 3, 3]);
		expect(harness.settingsManager.getRetrySettings().maxRetries).toBe(3);
	});

	it("rejects invalid retry limits without changing settings", async () => {
		const captured: { set?: SetRetryLimit } = {};
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						captured.set = (limit) => ctx.setRetryLimit(limit);
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const set = captured.set;
		expect(set).toBeDefined();
		if (!set) return;
		for (const invalid of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => set(invalid)).toThrow(RangeError);
		}
		expect(() => (set as (limit: unknown) => void)("all")).toThrow(RangeError);
		expect(harness.settingsManager.getRetrySettings().maxRetries).toBe(3);
	});

	it("CLI forever takes priority over a plugin limit", async () => {
		const captured: { set?: SetRetryLimit } = {};
		const harness = await createHarness({
			foreverRetry: true,
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 5 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						captured.set = (limit) => ctx.setRetryLimit(limit);
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		captured.set?.(0);
		harness.setResponses([errorResponse(), errorResponse(), fauxAssistantMessage("recovered")]);
		await harness.session.prompt("cli priority");

		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.maxAttempts)).toEqual([
			"forever",
			"forever",
		]);
	});

	it("keeps retry.enabled=false authoritative when the user explicitly disables auto-retry", async () => {
		const harness = await createHarness({
			foreverRetry: true,
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.session.setAutoRetryEnabled(false);
		harness.setResponses([errorResponse(), fauxAssistantMessage("unused")]);
		await harness.session.prompt("disabled");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(harness.eventsOfType("agent_end").at(-1)?.willRetry).toBe(false);
	});

	it("keeps non-retryable errors terminal under forever retry", async () => {
		const harness = await createHarness({
			foreverRetry: true,
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" })]);
		await harness.session.prompt("non-retryable");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(harness.eventsOfType("agent_end").at(-1)?.willRetry).toBe(false);
	});

	it("does not leak an extension limit to another session sharing the SettingsManager", async () => {
		const shared = SettingsManager.inMemory({
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 5 },
		});
		const captured: { set?: SetRetryLimit } = {};
		const first = await createHarness({
			settingsManager: shared,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						captured.set = (limit) => ctx.setRetryLimit(limit);
					});
				},
			],
		});
		const second = await createHarness({ settingsManager: shared });
		harnesses.push(first, second);
		await first.session.bindExtensions({});
		captured.set?.(2);
		expect(shared.getRetrySettings().maxRetries).toBe(1);

		second.setResponses([errorResponse(), errorResponse(), fauxAssistantMessage("must not inherit")]);
		await second.session.prompt("second");
		expect(second.faux.state.callCount).toBe(2);
		expect(second.eventsOfType("auto_retry_start").map((event) => event.maxAttempts)).toEqual([1]);
	});
});
