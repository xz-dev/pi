import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import { setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

function createFakeTui(): TUI {
	return { requestRender: () => {} } as unknown as TUI;
}

function selectedModelId(selector: ModelSelectorComponent): string | undefined {
	const row = stripAnsi(selector.render(120).join("\n"))
		.split("\n")
		.find((line) => line.startsWith("→"));
	return row?.replace(/^→\s*(✓\s*)?/, "").split(" ")[0];
}

// The model rows, without the cursor and current-model columns.
function listedRows(selector: ModelSelectorComponent): string[] {
	return stripAnsi(selector.render(160).join("\n"))
		.split("\n")
		.filter((line) => /^(→ | {2})(✓ | {2})\S.* \[/.test(line))
		.map((line) => line.slice(4).trimEnd());
}

describe("model selector", () => {
	let harness: Harness | undefined;

	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		harness?.cleanup();
		harness = undefined;
	});

	function getRenderedRows(selector: ModelSelectorComponent): string[] {
		return stripAnsi(selector.render(120).join("\n"))
			.split("\n")
			.filter((line) => line.trimStart().startsWith("→"))
			.map((line) => line.trim());
	}

	it("keeps the current model marked while browsing", async () => {
		harness = await createHarness({
			models: [
				{ id: "current-model", name: "Current Model", reasoning: true },
				{ id: "browsed-model", name: "Browsed Model", reasoning: true },
			],
		});
		const currentModel = harness.getModel("current-model")!;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		const getModelRow = (id: string): string | undefined =>
			stripAnsi(selector.render(120).join("\n"))
				.split("\n")
				.find((line) => line.includes(`${id} [`))
				?.trimEnd();

		expect(getModelRow("current-model")).toBe(`→ ✓ current-model [${currentModel.provider}]`);
		selector.handleInput("\x1b[B");
		expect(getModelRow("current-model")).toBe(`  ✓ current-model [${currentModel.provider}]`);
		expect(getModelRow("browsed-model")).toBe(`→   browsed-model [${currentModel.provider}]`);
		selector.dispose();
	});

	// #5916
	it("shows model names that differ from the ID", async () => {
		harness = await createHarness({
			models: [
				{ id: "minimax/minimax-m3", name: "MiniMax M3 [parasail]" },
				{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
			],
		});
		const provider = harness.getModel("minimax/minimax-m3")!.provider;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		const rows = stripAnsi(selector.render(120).join("\n"))
			.split("\n")
			.map((line) => line.slice(4).trimEnd());
		expect(rows).toContain(`minimax/minimax-m3 (MiniMax M3 [parasail]) [${provider}]`);
		expect(rows).toContain(`claude-sonnet-4-5 [${provider}]`);
		selector.dispose();
	});

	it("shows model labels and finds models by them", async () => {
		harness = await createHarness({
			models: [
				{ id: "qwen3.8-27b", label: "preset" },
				{ id: "z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M", label: "hf cache · draft for qwen3.8-27b", rank: 3 },
			],
		});
		const provider = harness.getModel("qwen3.8-27b")!.provider;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
			"draft",
		);

		expect(listedRows(selector)).toEqual([
			`z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M · hf cache · draft for qwen3.8-27b [${provider}]`,
		]);
		selector.dispose();
	});

	describe("orders search matches by rank", () => {
		// llama.cpp's entries for one preset: the preset, its model file from the cache, its draft.
		const models = [
			{ id: "z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M", rank: 3 },
			{ id: "unsloth/Qwen3.8-27B-GGUF:Q4_K_M", rank: 2 },
			{ id: "bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M", rank: 1 },
			{ id: "qwen3.8-27b" },
			{ id: "gemma-3-12b" },
		];

		async function search(query: string): Promise<string[]> {
			harness = await createHarness({ models });
			const selector = new ModelSelectorComponent(
				createFakeTui(),
				undefined,
				harness.session.modelRuntime,
				[],
				() => {},
				() => {},
				query,
			);
			const ids = listedRows(selector).map((row) => row.split(" ")[0]!);
			selector.dispose();
			return ids;
		}

		it("puts the lower rank first among similar matches", async () => {
			// By score alone, the draft comes before the cached model file.
			expect(await search("27b")).toEqual([
				"qwen3.8-27b",
				"unsloth/Qwen3.8-27B-GGUF:Q4_K_M",
				"z-lab/Qwen3.8-27B-DFlash2-GGUF:Q4_K_M",
			]);
		});

		it("keeps a clearly better match of a higher rank first", async () => {
			// "3B" is a word in the Llama ID; the presets match only through a 3 and a later b.
			expect((await search("3b"))[0]).toBe("bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M");
		});
	});

	it("moves by one page with remapped selection page keys (#7629)", async () => {
		setKeybindings(new KeybindingsManager({ "tui.select.pageUp": "alt+v", "tui.select.pageDown": "ctrl+v" }));
		harness = await createHarness({
			models: Array.from({ length: 12 }, (_, index) => ({ id: `model-${String(index).padStart(2, "0")}` })),
		});
		const onSelect = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			onSelect,
			() => {},
		);

		selector.handleInput("\x16"); // Ctrl+V
		selector.handleInput("\x16");
		selector.handleInput("\x1bv"); // Alt+V
		selector.handleInput("\r");

		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "model-01" }));
		selector.dispose();
	});

	it("keeps the selection when a cursor key leaves the query unchanged", async () => {
		harness = await createHarness({
			models: [{ id: "alpha-1" }, { id: "alpha-2" }, { id: "alpha-3" }],
		});
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);
		for (const char of "alpha") selector.handleInput(char);
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		const browsed = selectedModelId(selector);
		selector.handleInput("\x1b[D"); // Left
		selector.handleInput("\x1b[H"); // Home

		expect(selectedModelId(selector)).toBe(browsed);
		expect(browsed).not.toBe("alpha-1");
		selector.dispose();
	});

	// #12676
	it("continues the search term from /model <term> when typing", async () => {
		harness = await createHarness({
			models: [{ id: "alpha-1" }, { id: "alpha-2" }, { id: "beta-1" }],
		});
		const onSelect = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			undefined,
			harness.session.modelRuntime,
			[],
			onSelect,
			() => {},
			"alpha",
		);

		selector.handleInput("-");
		selector.handleInput("2");
		expect(selector.getSearchInput().getValue()).toBe("alpha-2");

		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "alpha-2" }));
		selector.dispose();
	});

	it("preserves the browsed selection when a background refresh completes", async () => {
		harness = await createHarness({
			models: [
				{ id: "current-model", name: "Current Model", reasoning: true },
				{ id: "browsed-model", name: "Browsed Model", reasoning: true },
				{ id: "third-model", name: "Third Model", reasoning: true },
			],
		});
		let releaseRefresh: ((result: { aborted: boolean; errors: Map<string, Error> }) => void) | undefined;
		const refreshPromise = new Promise<{ aborted: boolean; errors: Map<string, Error> }>((resolve) => {
			releaseRefresh = resolve;
		});
		vi.spyOn(harness.session.modelRuntime, "refresh").mockReturnValue(refreshPromise);

		const currentModel = harness.getModel("current-model")!;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		selector.handleInput("\x1b[B"); // move highlight to browsed-model (row 1)
		expect(getRenderedRows(selector)[0]).toContain("browsed-model");

		releaseRefresh!({ aborted: false, errors: new Map() });
		await vi.waitFor(() => {
			// Refresh completed: highlight must stay on browsed-model, not snap back to row 0.
			expect(getRenderedRows(selector)).toEqual([expect.stringContaining("browsed-model")]);
		});
		selector.dispose();
	});

	it("preserves the filtered selection when a background refresh completes with an active query", async () => {
		harness = await createHarness({
			models: [
				{ id: "current-model", name: "Current Model", reasoning: true },
				{ id: "browsed-model", name: "Browsed Model", reasoning: true },
				{ id: "third-model", name: "Third Model", reasoning: true },
			],
		});
		let releaseRefresh: ((result: { aborted: boolean; errors: Map<string, Error> }) => void) | undefined;
		const refreshPromise = new Promise<{ aborted: boolean; errors: Map<string, Error> }>((resolve) => {
			releaseRefresh = resolve;
		});
		vi.spyOn(harness.session.modelRuntime, "refresh").mockReturnValue(refreshPromise);

		const currentModel = harness.getModel("current-model")!;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		selector.handleInput("m"); // filter by query; highlight moves to top match
		selector.handleInput("\x1b[B"); // move highlight off the first filtered row
		const highlighted = getRenderedRows(selector)[0];

		releaseRefresh!({ aborted: false, errors: new Map() });
		await vi.waitFor(() => {
			expect(getRenderedRows(selector)[0]).toBe(highlighted);
		});
		selector.dispose();
	});

	it("falls back to the current-model highlight when the browsed model disappears after refresh", async () => {
		harness = await createHarness({
			models: [
				{ id: "current-model", name: "Current Model", reasoning: true },
				{ id: "browsed-model", name: "Browsed Model", reasoning: true },
			],
		});
		let releaseRefresh: ((result: { aborted: boolean; errors: Map<string, Error> }) => void) | undefined;
		const refreshPromise = new Promise<{ aborted: boolean; errors: Map<string, Error> }>((resolve) => {
			releaseRefresh = resolve;
		});
		vi.spyOn(harness.session.modelRuntime, "refresh").mockImplementation(async () => {
			const result = await refreshPromise;
			// Simulate the model vanishing from the catalog between selection and refresh.
			const runtime = harness!.session.modelRuntime as unknown as {
				snapshot: { available: Array<{ id: string }> };
			};
			runtime.snapshot.available = runtime.snapshot.available.filter((model) => model.id !== "browsed-model");
			return result;
		});

		const currentModel = harness.getModel("current-model")!;
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		selector.handleInput("\x1b[B"); // highlight browsed-model
		expect(getRenderedRows(selector)[0]).toContain("browsed-model");

		releaseRefresh!({ aborted: false, errors: new Map() });
		await vi.waitFor(() => {
			// browsed-model is gone; fallback highlights the current model row instead.
			expect(getRenderedRows(selector)).toEqual([expect.stringContaining("current-model")]);
		});
		selector.dispose();
	});

	it("uses the configured save binding", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.save": "ctrl+r" }));
		harness = await createHarness();
		const currentModel = harness.getModel()!;
		const saveDefault = vi.fn();
		const selector = new ModelSelectorComponent(
			createFakeTui(),
			currentModel,
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
			undefined,
			saveDefault,
		);

		expect(stripAnsi(selector.render(120).join("\n"))).toContain("Ctrl+R to set as default");
		selector.handleInput("\x13");
		expect(saveDefault).not.toHaveBeenCalled();
		selector.handleInput("\x12");
		expect(saveDefault).toHaveBeenCalledWith(currentModel);
	});

	it("retries an empty timed-out picker, then refreshes again without losing the current search", async () => {
		harness = await createHarness({ models: [{ id: "alpha-1" }, { id: "alpha-2" }, { id: "beta" }] });
		const runtime = harness.session.modelRuntime;
		const snapshot = runtime.getAvailableSnapshot();
		vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValueOnce([]).mockReturnValue(snapshot);
		const retry = Promise.withResolvers<ModelsRefreshResult>();
		const refresh = vi
			.spyOn(runtime, "refresh")
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockReturnValueOnce(retry.promise)
			.mockResolvedValue({ aborted: false, errors: new Map() });
		vi.useFakeTimers();
		const selector = new ModelSelectorComponent(createFakeTui(), undefined, runtime, [], vi.fn(), vi.fn());
		const screen = () => stripAnsi(selector.render(120).join("\n"));
		selector.handleInput("\x12");
		expect(refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(screen()).toContain("Model refresh timed out; showing cached models.");
		expect(screen()).toContain("Press Ctrl+R to retry.");
		selector.handleInput("\x12");
		selector.handleInput("\x12");
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(refresh.mock.calls[1][0]?.force).toBe(true);
		expect(refresh.mock.calls[1][0]?.signal?.aborted).toBe(false);
		expect(screen()).toContain("Refreshing model catalogs");
		expect(screen()).not.toContain("timed out");
		retry.resolve({ aborted: false, errors: new Map() });
		await vi.advanceTimersByTimeAsync(0);
		expect(screen()).toContain("Model catalogs refreshed. · Ctrl+R refresh");
		expect(screen()).not.toContain("to retry");
		expect(screen()).toContain("alpha-1");
		selector.handleInput("\x12");
		for (const char of "alpha") selector.handleInput(char);
		selector.handleInput("\x1b[B");
		await vi.advanceTimersByTimeAsync(0);
		expect(refresh).toHaveBeenCalledTimes(3);
		expect(selector.getSearchInput().getValue()).toBe("alpha");
		expect(selectedModelId(selector)).toBe("alpha-2");
		selector.dispose();
	});

	it("uses only the rebound refresh key after an exception and a partial failure", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.refresh": "ctrl+g" }));
		harness = await createHarness({ models: [{ id: "cached" }, { id: "fresh" }] });
		const runtime = harness.session.modelRuntime;
		const snapshot = runtime.getAvailableSnapshot();
		vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValueOnce(snapshot.slice(0, 1)).mockReturnValue(snapshot);
		const refresh = vi
			.spyOn(runtime, "refresh")
			.mockRejectedValueOnce(new Error("catalog unavailable"))
			.mockResolvedValueOnce({ aborted: false, errors: new Map([["stalled", new Error("offline")]]) })
			.mockResolvedValue({ aborted: false, errors: new Map() });
		const selector = new ModelSelectorComponent(createFakeTui(), undefined, runtime, [], vi.fn(), vi.fn());
		const screen = () => stripAnsi(selector.render(120).join("\n"));
		await vi.waitFor(() => expect(screen()).toContain("catalog unavailable"));
		expect(screen()).toContain("Press Ctrl+G to retry.");
		expect(screen()).not.toContain("Ctrl+R");
		selector.handleInput("\x12");
		expect(refresh).toHaveBeenCalledOnce();
		selector.handleInput("\x07");
		await vi.waitFor(() => expect(screen()).toContain("Could not refresh stalled"));
		expect(screen()).toContain("Press Ctrl+G to retry.");
		expect(listedRows(selector).map((row) => row.split(" ")[0])).toEqual(["cached", "fresh"]);
		selector.handleInput("\x07");
		await vi.waitFor(() => expect(screen()).toContain("Ctrl+G refresh"));
		expect(screen()).not.toContain("stalled");
		selector.dispose();
	});

	it("omits the retry instruction when refresh is unbound", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.refresh": [] }));
		harness = await createHarness();
		const runtime = harness.session.modelRuntime;
		const refresh = vi.spyOn(runtime, "refresh").mockRejectedValue(new Error("catalog unavailable"));
		const selector = new ModelSelectorComponent(createFakeTui(), undefined, runtime, [], vi.fn(), vi.fn());
		const screen = () => stripAnsi(selector.render(120).join("\n"));
		await vi.waitFor(() => expect(screen()).toContain("catalog unavailable"));
		expect(screen()).not.toMatch(/Ctrl\+R|to retry/);
		selector.handleInput("\x12");
		expect(refresh).toHaveBeenCalledOnce();
		selector.dispose();
	});

	it("stops waiting when the picker closes during a manual refresh", async () => {
		harness = await createHarness();
		const runtime = harness.session.modelRuntime;
		const pending = Promise.withResolvers<ModelsRefreshResult>();
		const refresh = vi
			.spyOn(runtime, "refresh")
			.mockResolvedValueOnce({ aborted: false, errors: new Map() })
			.mockReturnValue(pending.promise);
		const selector = new ModelSelectorComponent(createFakeTui(), undefined, runtime, [], vi.fn(), vi.fn());
		await vi.waitFor(() => expect(selector.render(120).join("\n")).toContain("Model catalogs refreshed."));
		selector.handleInput("\x12");
		selector.handleInput("\x1b");
		await vi.waitFor(() => expect(refresh.mock.calls[1][0]?.signal?.aborted).toBe(true));
		pending.resolve({ aborted: false, errors: new Map() });
		await pending.promise;
		expect(selector.render(120).join("\n")).not.toContain("Model catalogs refreshed.");
	});

	it("lists every catalog that failed to refresh", async () => {
		harness = await createHarness();
		vi.spyOn(harness.session.modelRuntime, "refresh").mockResolvedValue({
			aborted: false,
			errors: new Map([
				["openai", new Error("unavailable")],
				["anthropic", new Error("unavailable")],
			]),
		});

		const selector = new ModelSelectorComponent(
			createFakeTui(),
			harness.getModel(),
			harness.session.modelRuntime,
			[],
			() => {},
			() => {},
		);

		await vi.waitFor(() => {
			const rendered = stripAnsi(selector.render(120).join("\n"));
			expect(rendered).toContain("Could not refresh 2 model catalogs (openai, anthropic); showing cached models.");
		});
	});

	// #9109
	describe("when the catalog refresh lands", () => {
		// Opens the selector with the refresh in flight, so a test can browse first and then let it land.
		async function openWithPendingRefresh(): Promise<{
			activeHarness: Harness;
			selector: ModelSelectorComponent;
			finishRefresh: () => Promise<void>;
		}> {
			const activeHarness = await createHarness({
				models: [{ id: "alpha-1" }, { id: "alpha-2" }, { id: "alpha-3" }, { id: "beta-1" }],
			});
			harness = activeHarness;
			const { promise, resolve } = Promise.withResolvers<ModelsRefreshResult>();
			vi.spyOn(activeHarness.session.modelRuntime, "refresh").mockReturnValue(promise);
			const selector = new ModelSelectorComponent(
				createFakeTui(),
				activeHarness.getModel("alpha-1"),
				activeHarness.session.modelRuntime,
				[],
				() => {},
				() => {},
			);
			const finishRefresh = async () => {
				resolve({ aborted: false, errors: new Map() });
				await vi.waitFor(() => {
					expect(stripAnsi(selector.render(120).join("\n"))).toContain("Model catalogs refreshed.");
				});
			};
			return { activeHarness, selector, finishRefresh };
		}

		it("keeps the selection on the browsed model", async () => {
			const { selector, finishRefresh } = await openWithPendingRefresh();
			selector.handleInput("\x1b[B");
			selector.handleInput("\x1b[B");

			await finishRefresh();

			expect(selectedModelId(selector)).toBe("alpha-3");
			selector.dispose();
		});

		it("keeps the selection while a search query is active", async () => {
			const { selector, finishRefresh } = await openWithPendingRefresh();
			for (const char of "alpha") selector.handleInput(char);
			selector.handleInput("\x1b[B");
			const browsed = selectedModelId(selector);

			await finishRefresh();

			expect(selectedModelId(selector)).toBe(browsed);
			expect(browsed).not.toBe("alpha-1");
			selector.dispose();
		});

		it("follows the selected model when new rows shift its position", async () => {
			const { activeHarness, selector, finishRefresh } = await openWithPendingRefresh();
			selector.handleInput("\x1b[B");
			const modelRuntime = activeHarness.session.modelRuntime;
			const snapshot = modelRuntime.getAvailableSnapshot();
			vi.spyOn(modelRuntime, "getAvailableSnapshot").mockReturnValue([
				{ ...snapshot[0], id: "added-model" },
				...snapshot,
			]);

			await finishRefresh();

			expect(selectedModelId(selector)).toBe("alpha-2");
			selector.handleInput("\x1b[A");
			selector.handleInput("\x1b[A");
			expect(selectedModelId(selector)).toBe("alpha-1");
			selector.dispose();
		});

		it("falls back to the current model when the selected model disappears", async () => {
			const { activeHarness, selector, finishRefresh } = await openWithPendingRefresh();
			selector.handleInput("\x1b[B");
			const modelRuntime = activeHarness.session.modelRuntime;
			const remaining = modelRuntime.getAvailableSnapshot().filter((model) => model.id !== "alpha-2");
			vi.spyOn(modelRuntime, "getAvailableSnapshot").mockReturnValue(remaining);

			await finishRefresh();

			expect(selectedModelId(selector)).toBe("alpha-1");
			selector.dispose();
		});
	});
});
