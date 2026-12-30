import type { Api, Model, ModelsRefreshResult } from "@earendil-works/pi-ai";
import { setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import type { ScopedModelsSelectorComponent } from "../../../src/modes/interactive/components/scoped-models-selector.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { createHarness, type Harness } from "../harness.ts";

const showModelsSelector = Reflect.get(InteractiveMode.prototype, "showModelsSelector") as (this: object) => void;

function openSelector(harness: Harness, initialModels: readonly Model<Api>[]) {
	let snapshot = initialModels;
	let finishRefresh: ((result: ModelsRefreshResult) => void) | undefined;
	let refreshSignal: AbortSignal | undefined;
	let selector: ScopedModelsSelectorComponent | undefined;
	let dispose: (() => void) | undefined;
	const done = vi.fn();
	vi.spyOn(harness.session.modelRuntime, "getAvailableSnapshot").mockImplementation(() => snapshot);
	vi.spyOn(harness.session.modelRuntime, "refresh").mockImplementation(
		(options) =>
			new Promise((resolve) => {
				refreshSignal = options?.signal;
				finishRefresh = resolve;
			}),
	);
	const context = {
		session: harness.session,
		settingsManager: harness.settingsManager,
		showSelector: (
			factory: (close: () => void) => {
				component: ScopedModelsSelectorComponent;
				dispose?: () => void;
			},
		) => {
			const close = () => {
				dispose?.();
				done();
			};
			const created = factory(close);
			selector = created.component;
			dispose = created.dispose;
		},
		updateAvailableProviderCount: vi.fn(),
		ui: { requestRender: vi.fn() } as unknown as TUI,
	};

	showModelsSelector.call(context);
	if (!selector) throw new Error("Expected scoped-model selector to open");
	return {
		done,
		get refreshSignal() {
			return refreshSignal;
		},
		selector,
		complete(models: readonly Model<Api>[], result: ModelsRefreshResult) {
			snapshot = models;
			if (!finishRefresh) throw new Error("Expected model refresh to start");
			finishRefresh(result);
		},
	};
}

describe("issue #7153 scoped models refresh", () => {
	let harness: Harness | undefined;

	beforeAll(() => initTheme("dark"));
	beforeEach(() => setKeybindings(new KeybindingsManager()));
	afterEach(() => {
		vi.useRealTimers();
		harness?.cleanup();
		harness = undefined;
		vi.restoreAllMocks();
	});

	it("renders cached models immediately and updates after background refresh", async () => {
		harness = await createHarness({
			models: [
				{ id: "cached", name: "Cached" },
				{ id: "refreshed", name: "Refreshed" },
			],
		});
		const refresh = openSelector(harness, [harness.models[0]]);

		const initial = stripAnsi(refresh.selector.render(100).join("\n"));
		expect(initial).toContain("cached");
		expect(initial).toContain("Refreshing model catalogs…");
		expect(initial).not.toContain("refreshed");

		refresh.complete(harness.models, { aborted: false, errors: new Map() });
		await vi.waitFor(() => {
			const rendered = stripAnsi(refresh.selector.render(100).join("\n"));
			expect(rendered).toContain("refreshed");
			expect(rendered).toContain("Model catalogs refreshed.");
		});
	});

	it("keeps startup selection pending while browsing and leaves the recovered scope intact on retry", async () => {
		harness = await createHarness({ models: [{ id: "cached" }, { id: "other" }] });
		const { session, models } = harness;
		const cached = models[0];
		const cold = { ...cached, provider: "cold", id: "x" };
		session.setScopedModels([{ model: cached }]);
		session.deferStartupModels({
			patterns: ["cold/x", `${cached.provider}/${cached.id}`],
			pending: new Map([["cold/x", ["cold"]]]),
			continuing: false,
			explicit: false,
			warn: vi.fn(),
		});
		const { selector, complete } = openSelector(harness, models);
		const screen = () => stripAnsi(selector.render(160).join("\n"));
		complete(models, { aborted: false, errors: new Map([["cold", new Error("offline")]]) });
		await vi.waitFor(() => expect(screen()).toContain("Could not refresh cold"));
		expect(session.isStartupModelPending).toBe(true);
		expect(screen()).toContain("cold/x");

		selector.handleInput("\x12");
		// Simulate the session resolving startup intent before the refresh promise settles.
		const recovered = [{ model: cold }, { model: cached }];
		session.setScopedModels(recovered);
		const write = vi.spyOn(session, "setScopedModels");
		complete([...models, cold], { aborted: false, errors: new Map() });
		await vi.waitFor(() => expect(screen()).toContain("Model catalogs refreshed."));
		expect(screen()).toContain("2/3 enabled");
		expect(write).not.toHaveBeenCalled();
		expect(session.scopedModels).toEqual(recovered);
		selector.handleInput("\x1b");
	});

	it("gives every retry its configured timeout and preserves unsaved edits", async () => {
		harness = await createHarness({
			models: [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }, { id: "new-model" }],
			settings: { models: { refreshTimeoutMs: 80 } },
		});
		vi.useFakeTimers();
		const { selector, complete } = openSelector(harness, harness.models.slice(0, 3));
		const screen = () => stripAnsi(selector.render(140).join("\n"));
		await vi.advanceTimersByTimeAsync(80);
		expect(screen()).toContain("Model refresh timed out; showing cached models.");
		expect(screen()).toContain("Press Ctrl+R to retry.");
		selector.handleInput("\x12");
		selector.handleInput("\x12");
		expect(screen()).not.toContain("to retry");
		await vi.advanceTimersByTimeAsync(79);
		expect(screen()).toContain("Refreshing model catalogs");
		expect(harness.session.modelRuntime.refresh).toHaveBeenCalledTimes(2);
		expect(harness.session.modelRuntime.refresh).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));
		await vi.advanceTimersByTimeAsync(1);
		expect(screen()).toContain("Model refresh timed out");
		selector.handleInput("\x12");
		selector.handleInput("\r"); // Disable alpha.
		selector.handleInput("\x1b[1;3B"); // Move beta below gamma.
		complete(harness.models, { aborted: false, errors: new Map() });
		await vi.advanceTimersByTimeAsync(0);
		expect(screen()).toContain("Model catalogs refreshed.");
		expect(screen()).toContain("new-model");
		expect(screen()).toContain("(unsaved)");
		expect(harness.session.scopedModels.map(({ model }) => model.id)).toEqual(["gamma", "beta"]);
		expect(harness.settingsManager.getEnabledModels()).toBeUndefined();
		selector.handleInput("\x12");
		expect(harness.session.modelRuntime.refresh).toHaveBeenCalledTimes(4);
		selector.handleInput("\x1b");
	});

	it("retries a partial result with the configured key and shows exceptions without losing models", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.refresh": "ctrl+g" }));
		harness = await createHarness({ models: [{ id: "cached-item" }, { id: "new-item" }] });
		const { selector, complete } = openSelector(harness, harness.models.slice(0, 1));
		const screen = () => stripAnsi(selector.render(120).join("\n"));
		complete(harness.models, { aborted: false, errors: new Map([["stalled", new Error("offline")]]) });
		await vi.waitFor(() => expect(screen()).toContain("Could not refresh stalled"));
		expect(screen()).toContain("Press Ctrl+G to retry.");
		expect(screen()).not.toContain("Ctrl+R");
		const refresh = vi.mocked(harness.session.modelRuntime.refresh);
		refresh.mockRejectedValueOnce(new Error("catalog unavailable"));
		selector.handleInput("\x12");
		expect(refresh).toHaveBeenCalledOnce();
		selector.handleInput("\x07");
		await vi.waitFor(() => expect(screen()).toContain("catalog unavailable"));
		expect(screen()).toContain("Press Ctrl+G to retry.");
		expect(screen()).toContain("cached-item");
		expect(screen()).toContain("new-item");
		selector.handleInput("\x07");
		complete(harness.models, { aborted: false, errors: new Map() });
		await vi.waitFor(() => expect(screen()).toContain("Ctrl+G refresh"));
		selector.handleInput("\x1b");
	});

	it("does not suggest an unbound refresh key on an empty list", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.refresh": [] }));
		harness = await createHarness({ settings: { models: { refreshTimeoutMs: 0 } } });
		const { selector } = openSelector(harness, []);
		const screen = () => stripAnsi(selector.render(120).join("\n"));
		await vi.waitFor(() => expect(screen()).toContain("Model refresh timed out"));
		expect(screen()).not.toMatch(/Ctrl\+R|to retry/);
		selector.handleInput("\x12");
		expect(harness.session.modelRuntime.refresh).toHaveBeenCalledOnce();
		selector.handleInput("\x1b");
	});

	it("cancels the background refresh when the selector closes", async () => {
		harness = await createHarness({ models: [{ id: "cached", name: "Cached" }] });
		const refresh = openSelector(harness, harness.models);

		expect(refresh.refreshSignal).toBeDefined();
		refresh.selector.handleInput("\x1b");
		await vi.waitFor(() => expect(refresh.refreshSignal?.aborted).toBe(true));
		expect(refresh.done).toHaveBeenCalledOnce();
	});
});
