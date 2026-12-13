import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Container, type SelectList } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, type Harness, type HarnessOptions } from "./suite/harness.ts";

describe("Interactive request switch indicators", () => {
	const harnesses: Harness[] = [];
	beforeAll(() => initTheme("dark"));
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function createView(extensionFactories?: HarnessOptions["extensionFactories"]) {
		const harness = await createHarness({
			extensionFactories,
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
			models: ["model-a", "model-b", "model-c"].map((id) => ({ id, reasoning: true })),
		});
		harnesses.push(harness);
		const { session, settingsManager, models } = harness;
		await session.bindExtensions({ mode: "tui" });
		session.setThinkingLevel("medium");
		harness.setResponses([fauxAssistantMessage("answer"), fauxAssistantMessage("again")]);
		const view = {
			session,
			settingsManager,
			chatContainer: new Container(),
			pendingTools: new Map(),
			editorContainer: new Container(),
			editor: { marker: "editor", invalidate: vi.fn() },
			footer: { invalidate: vi.fn() },
			ui: { requestRender: vi.fn(), setFocus: vi.fn(), terminal: { setProgress: vi.fn() } },
			isInitialized: true,
			programStatus: { handleEvent: vi.fn() },
			clearStatusIndicator: vi.fn(),
			updateEditorBorderColor: vi.fn(),
			maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
			findExactModelMatch: async (id: string) => models.find((model) => model.id === id),
			showError: vi.fn(),
		};
		// Exercise the real commands, selectors and event handler without starting a terminal.
		Object.setPrototypeOf(view, InteractiveMode.prototype);
		const mode = view as unknown as {
			handleEvent: InteractiveMode["handleEvent"];
			cycleThinkingLevel: InteractiveMode["cycleThinkingLevel"];
			showThinkingSelector: InteractiveMode["showThinkingSelector"];
			handleThinkingCommand: InteractiveMode["handleThinkingCommand"];
			selectThinkingLevel: InteractiveMode["selectThinkingLevel"];
			cycleModel: InteractiveMode["cycleModel"];
			handleModelCommand: InteractiveMode["handleModelCommand"];
			renderSessionEntries: InteractiveMode["renderSessionEntries"];
			renderInitialMessages: InteractiveMode["renderInitialMessages"];
		};
		const chat = () =>
			view.chatContainer
				.render(100)
				.map((line) => stripAnsi(line).trim())
				.filter(Boolean);
		const beforeReply: string[][] = [];
		session.subscribe((event) => {
			if (event.type === "turn_start" || event.type === "request_sent") void mode.handleEvent(event);
			if (event.type === "message_start" && event.message.role === "assistant") beforeReply.push(chat());
		});
		return { harness, session, view, mode, chat, beforeReply };
	}

	it("shows only the latest transition while cycling and leaves no history for a round trip", async () => {
		const { session, mode, view, chat } = await createView();
		const levels = session.getAvailableThinkingLevels();
		for (const _level of levels) {
			const previous = session.thinkingLevel;
			mode.cycleThinkingLevel();
			expect(chat()).toEqual([`Thinking level: ${previous} → ${session.thinkingLevel}`]);
		}
		expect(session.thinkingLevel).toBe("medium");
		expect(view.footer.invalidate).toHaveBeenCalledTimes(levels.length);
		expect(view.updateEditorBorderColor).toHaveBeenCalledTimes(levels.length);
		await session.prompt("go");
		expect(view.chatContainer.render(100)).toEqual([]);
	});

	it("updates the same thinking hint across selector and command changes, keeping saved defaults separate", async () => {
		const { session, mode, view, chat } = await createView();
		mode.showThinkingSelector();
		const selector = view.editorContainer.children[0] as unknown as {
			getSelectList(): SelectList;
			handleInput(key: string): void;
		};
		selector.getSelectList().setSelectedIndex(session.getAvailableThinkingLevels().indexOf("high"));
		selector.handleInput("\r");
		expect(session.thinkingLevel).toBe("high");
		expect(chat()).toEqual(["Thinking level: medium → high"]);
		mode.handleThinkingCommand("low");
		expect(chat()).toEqual(["Thinking level: high → low"]);
		mode.selectThinkingLevel("low", true);
		expect(view.settingsManager.getDefaultThinkingLevel()).toBe("low");
		expect(chat()).toEqual(["Thinking level: high → low", "Default thinking level: low"]);
		await session.prompt("go");
		expect(chat()).toEqual(["Thinking level: low", "Default thinking level: low"]);
	});

	it("shows both changes only once, using the effective level", async () => {
		const { session, mode, chat, beforeReply } = await createView();
		await mode.cycleModel("forward");
		mode.selectThinkingLevel("max", false);
		expect(session.thinkingLevel).toBe("high");
		expect(chat()).toEqual(["Model: model-a → model-b", "Thinking level: medium → high"]);
		await session.prompt("go");
		await session.prompt("again");
		const expected = ["Model: model-b", "Thinking level: high"];
		expect(beforeReply).toEqual([expected, expected]);
		expect(chat()).toEqual(expected);
	});

	it.each(["command", "cycle", "reselect"])("reconciles a level reset by model %s", async (action) => {
		const { session, harness, mode, chat, view } = await createView();
		const target = harness.models[action === "reselect" ? 0 : 1];
		view.settingsManager.setModelThinkingLevel(target.provider, target.id, "low");
		mode.handleThinkingCommand("high");
		if (action === "cycle") await mode.cycleModel("forward");
		else await mode.handleModelCommand(target.id);
		expect(view.showError).not.toHaveBeenCalled();
		expect(session.thinkingLevel).toBe("low");
		const modelHint = action === "reselect" ? [] : ["Model: model-a → model-b"];
		expect(chat()).toEqual(["Thinking level: high → low", ...modelHint]);
		await session.prompt("go");
		expect(chat()).toEqual(
			action === "reselect" ? ["Thinking level: low"] : ["Thinking level: low", "Model: model-b"],
		);
	});

	it.each([[], ["model-a"], ["model-b", "model-a"]].map((choices) => ({ choices })))(
		"does not label an unchanged first request after $choices",
		async ({ choices }) => {
			const { session, mode, chat } = await createView();
			for (const id of choices) await mode.handleModelCommand(id);
			await session.prompt("go");
			expect(chat()).toEqual([]);
		},
	);

	it("waits past turn_start and stream preparation, then shows only the last choice before the reply", async () => {
		const { session, mode, chat, harness, beforeReply } = await createView();
		await mode.handleModelCommand("model-b");
		expect(chat()).toEqual(["Model: model-a → model-b"]);
		await mode.handleModelCommand("model-c");
		expect(chat()).toEqual(["Model: model-b → model-c"]);
		const ready = Promise.withResolvers<void>();
		const send = Promise.withResolvers<void>();
		const stream = session.agent.streamFunction;
		session.agent.streamFunction = async (...args) => {
			ready.resolve();
			await send.promise;
			return stream(...args);
		};
		let atResponse: string[] = [];
		harness.setResponses([
			() => {
				atResponse = chat();
				return fauxAssistantMessage("answer");
			},
		]);
		const prompt = session.prompt("go");
		await ready.promise;
		const prepared = chat();
		send.resolve();
		await prompt;
		expect(prepared).toEqual(["Model: model-b → model-c"]);
		expect(atResponse).toEqual(["Model: model-c"]);
		expect(beforeReply).toEqual([["Model: model-c"]]);
	});

	it.each(["model-a", "model-c"])("preserves %s selected before the previous request is confirmed", async (next) => {
		const { session, mode, chat, beforeReply } = await createView();
		await mode.handleModelCommand("model-b");
		mode.handleThinkingCommand("high");
		const stream = session.agent.streamFunction;
		session.agent.streamFunction = async (...args) => {
			session.agent.streamFunction = stream;
			await mode.handleModelCommand(next);
			mode.handleThinkingCommand("medium");
			return stream(...args);
		};
		await session.prompt("first");
		const first = ["Model: model-b", "Thinking level: high"];
		const pending = [`Model: model-b → ${next}`, "Thinking level: high → medium"];
		expect(chat()).toEqual([...first, ...pending]);
		await session.prompt("next");
		expect(beforeReply).toEqual([
			[...first, ...pending],
			[...first, `Model: ${next}`, "Thinking level: medium"],
		]);
	});

	it("applies a command during a response only to the next request after a tool", async () => {
		const { harness, session, mode, beforeReply } = await createView();
		const levels: (string | undefined)[] = [];
		harness.setResponses([
			(_context, options) => {
				levels.push(options?.reasoning);
				mode.handleThinkingCommand("high");
				return fauxAssistantMessage([fauxToolCall("missing", {})], { stopReason: "toolUse" });
			},
			(_context, options) => {
				levels.push(options?.reasoning);
				return fauxAssistantMessage("answer");
			},
		]);
		await session.prompt("go");
		expect(levels).toEqual(["medium", "high"]);
		expect(beforeReply).toEqual([["Thinking level: medium → high"], ["Thinking level: high"]]);
	});

	it("keeps the two latest previews through a transcript rebuild and freezes them on send", async () => {
		const { session, mode, view, chat } = await createView();
		await mode.handleModelCommand("model-b");
		await mode.handleModelCommand("model-c");
		mode.handleThinkingCommand("low");
		mode.handleThinkingCommand("high");
		view.chatContainer.clear();
		mode.renderSessionEntries([]);
		expect(chat()).toEqual(["Model: model-b → model-c", "Thinking level: low → high"]);
		await session.prompt("go");
		await mode.handleModelCommand("model-a");
		view.chatContainer.invalidate();
		expect(chat()).toEqual(["Model: model-c", "Thinking level: high", "Model: model-c → model-a"]);
	});

	it("does not let a late model_select hook overwrite the latest preview", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, mode, chat } = await createView([
			(pi) => {
				pi.on("model_select", async ({ model }) => {
					if (model.id !== "model-b") return;
					entered.resolve();
					await release.promise;
				});
			},
		]);
		const first = mode.cycleModel("forward");
		await entered.promise;
		const duringHook = chat();
		await mode.handleModelCommand("model-c");
		release.resolve();
		await first;
		expect(duringHook).toEqual(["Model: model-a → model-b"]);
		expect(chat()).toEqual(["Model: model-b → model-c"]);
		await session.prompt("go");
		expect(chat()).toEqual(["Model: model-c"]);
	});

	it("does not keep a preview that was overridden before sending", async () => {
		const { session, mode, chat, harness } = await createView();
		await mode.handleModelCommand("model-b");
		mode.handleThinkingCommand("high");
		await session.setModel(harness.models[0]);
		session.setThinkingLevel("medium");
		await session.prompt("go");
		expect(chat()).toEqual([]);
	});

	it("coalesces default confirmations across a pending preview", async () => {
		const { mode, chat, view } = await createView();
		mode.selectThinkingLevel("medium", true);
		mode.selectThinkingLevel("high", true);
		view.chatContainer.invalidate();
		expect(chat()).toEqual(["Default thinking level: high", "Thinking level: medium → high"]);
	});

	it("does not log automatic route changes under a virtual selection", async () => {
		const { harness, session, chat } = await createView();
		let routed = harness.models[0];
		session.modelRuntime.registerVirtualModel({
			provider: "router",
			id: "auto",
			name: "Auto",
			thinkingLevels: ["medium"],
			route: () => ({ model: routed, thinkingLevel: "low" }),
		});
		await session.setModel(session.modelRuntime.getModel("router", "auto")!);
		await session.prompt("one");
		routed = harness.models[1];
		await session.prompt("two");
		expect(harness.eventsOfType("request_sent")).toMatchObject([
			{ selection: { id: "auto" }, model: "model-a", thinkingLevel: "low" },
			{ selection: { id: "auto" }, model: "model-b", thinkingLevel: "low" },
		]);
		expect(chat()).toEqual([]);
	});

	it.each(["branch", "session"])("forgets unused changes when switching %s", async (target) => {
		const { mode, session, view, chat, harness } = await createView();
		await session.prompt("first");
		const branch = harness.sessionManager.getLeafId()!;
		await mode.handleModelCommand("model-b");
		mode.handleThinkingCommand("high");
		if (target === "branch") {
			await session.navigateTree(branch);
		} else {
			const next = await createView();
			view.session = next.session;
			next.session.subscribe((event) => {
				if (event.type === "request_sent") void mode.handleEvent(event);
			});
		}
		Object.assign(view, { renderSessionEntries: vi.fn(), renderProjectTrustWarningIfNeeded: vi.fn() });
		mode.renderInitialMessages();
		await view.session.prompt("go");
		expect(chat()).toEqual([]);
	});

	it("shows the change before an HTTP error and only once across retries", async () => {
		const { session, mode, beforeReply, chat } = await createView();
		mode.handleThinkingCommand("high");
		const stream = session.agent.streamFunction;
		const observed: string[][] = [];
		session.agent.streamFunction = async (model, context, options) => {
			for (const status of [429, 500]) {
				await options?.onResponse?.({ status, headers: {} }, model);
				observed.push(chat());
			}
			return stream(model, context, options);
		};
		await session.prompt("go");
		expect([...observed, ...beforeReply]).toEqual(Array(3).fill(["Thinking level: high"]));
	});

	it("keeps one notice when the session retries a failed request", async () => {
		const { harness, session, mode, chat, beforeReply } = await createView();
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);
		mode.handleThinkingCommand("high");
		await session.prompt("retry this");
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: true }]);
		expect(beforeReply).toEqual([["Thinking level: high"], ["Thinking level: high"]]);
		expect(chat()).toEqual(["Thinking level: high"]);
	});

	it("does not consume a switch on a local credential failure", async () => {
		const { session, mode, chat } = await createView();
		await mode.handleModelCommand("model-b");
		const getApiKey = session.agent.getApiKey;
		session.agent.getApiKey = () => {
			throw new Error("local credential failure");
		};
		await session.prompt("first");
		expect(chat()).toEqual(["Model: model-a → model-b"]);
		session.agent.getApiKey = getApiKey;
		await session.prompt("again");
		expect(chat()).toEqual(["Model: model-b"]);
	});
});
