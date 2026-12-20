import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Container, type SelectList, Text } from "@earendil-works/pi-tui";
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

	async function createView(extensionFactories?: HarnessOptions["extensionFactories"], reasoning = true) {
		const harness = await createHarness({
			extensionFactories,
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
			models: ["model-a", "model-b", "model-c"].map((id) => ({ id, reasoning })),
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
			handleContextWindowCommand: InteractiveMode["handleContextWindowCommand"];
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

	it("changes the current context window without writing model metadata or defaults", async () => {
		const { mode, session, view, chat } = await createView();
		const original = session.model!.contextWindow;
		mode.handleContextWindowCommand("128k");
		expect(session.getContextUsage()?.contextWindow).toBe(128000);
		expect(session.modelRuntime.getModel(session.model!.provider, session.model!.id)?.contextWindow).toBe(original);
		expect(view.footer.invalidate).toHaveBeenCalled();
		mode.handleContextWindowCommand("");
		expect(chat().join(" ")).toContain("128000");
		for (const bad of ["0", "-1", "1.5k", "10foo", "9007199254740992", "12 34"]) {
			mode.handleContextWindowCommand(bad);
			expect(session.getContextUsage()?.contextWindow).toBe(128000);
		}
		expect(view.showError).toHaveBeenCalledTimes(6);
		mode.handleContextWindowCommand("reset");
		expect(session.getContextUsage()?.contextWindow).toBe(original);
		mode.handleContextWindowCommand("1M");
		expect(session.getContextUsage()?.contextWindow).toBe(1000000);
		await mode.handleModelCommand("model-b");
		expect(session.getContextUsage()?.contextWindow).toBe(session.model!.contextWindow);
	});

	it("shows the applied level while cycling and leaves no history for a round trip", async () => {
		const { session, mode, view, chat } = await createView();
		const levels = session.getAvailableThinkingLevels();
		const start = session.thinkingLevel;
		for (const _level of levels) {
			mode.cycleThinkingLevel();
			expect(chat()).toEqual(session.thinkingLevel === start ? [] : [`Thinking level: ${session.thinkingLevel}`]);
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
		expect(chat()).toEqual(["Thinking level: high"]);
		mode.handleThinkingCommand("low");
		expect(chat()).toEqual(["Thinking level: low"]);
		mode.selectThinkingLevel("low", true);
		expect(view.settingsManager.getDefaultThinkingLevel()).toBe("low");
		expect(chat()).toEqual(["Thinking level: low", "Default thinking level: low"]);
		await session.prompt("go");
		expect(chat()).toEqual(["Thinking level: low", "Default thinking level: low"]);
	});

	it("forces a typed level on the outgoing request without changing the provider catalog or selector", async () => {
		const { mode, session, view } = await createView(undefined, false);
		const restricted = { ...session.model!, thinkingLevelMap: { max: null } };
		await session.setModel(restricted);
		const stream = vi.fn(session.agent.streamFunction);
		session.agent.streamFunction = stream;
		mode.handleThinkingCommand("max");
		expect(session.thinkingLevel).toBe("max");
		expect(session.getAvailableThinkingLevels()).toEqual(["off"]);
		mode.handleThinkingCommand("unknown");
		expect(view.showError).toHaveBeenCalledTimes(1);
		await session.prompt("think");
		expect(stream.mock.calls[0]?.[0]).toMatchObject({ reasoning: true, thinkingLevelMap: { max: "max" } });
		expect(stream.mock.calls[0]?.[2]?.reasoning).toBe("max");
		expect(restricted.reasoning).toBe(false);
		expect(restricted.thinkingLevelMap.max).toBeNull();
		mode.selectThinkingLevel("off", false);
		await session.prompt("stop");
		expect(stream.mock.calls[1]?.[0].reasoning).toBe(false);
		expect(stream.mock.calls[1]?.[2]?.reasoning).toBeUndefined();
	});

	it("shows both changes only once, using the effective level", async () => {
		const { session, mode, chat, beforeReply } = await createView();
		await mode.cycleModel("forward");
		mode.selectThinkingLevel("max", false);
		expect(session.thinkingLevel).toBe("high");
		expect(chat()).toEqual(["Model: model-b:high"]);
		await session.prompt("go");
		await session.prompt("again");
		const expected = ["Model: model-b:high"];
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
		const expected = action === "reselect" ? ["Thinking level: low"] : ["Model: model-b:low"];
		expect(chat()).toEqual(expected);
		await session.prompt("go");
		expect(chat()).toEqual(expected);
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

	it("applies an idle switch immediately and keeps that notice when the request is sent", async () => {
		const { session, mode, chat, harness, beforeReply } = await createView();
		await mode.handleModelCommand("model-b");
		expect(chat()).toEqual(["Model: model-b"]);
		await mode.handleModelCommand("model-c");
		expect(chat()).toEqual(["Model: model-c"]);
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
		expect(prepared).toEqual(["Model: model-c"]);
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
		const first = ["Model: model-b:high"];
		const pending = [`Model: model-b:high -> ${next}:medium`];
		expect(chat()).toEqual([...first, ...pending]);
		await session.prompt("next");
		expect(beforeReply).toEqual([
			[...first, ...pending],
			[...first, `Model: ${next}:medium`],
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
		expect(chat()).toEqual(["Model: model-c:high"]);
		await session.prompt("go");
		await mode.handleModelCommand("model-a");
		view.chatContainer.invalidate();
		expect(chat()).toEqual(["Model: model-c:high", "Model: model-a"]);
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
		expect(duringHook).toEqual(["Model: model-b"]);
		expect(chat()).toEqual(["Model: model-c"]);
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
		expect(chat()).toEqual(["Default thinking level: high", "Thinking level: high"]);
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
		expect(chat()).toEqual(["Model: model-b"]);
		session.agent.getApiKey = getApiKey;
		await session.prompt("again");
		expect(chat()).toEqual(["Model: model-b"]);
	});

	it("pins a pending notice under streaming transcript lines and freezes it after the next request", async () => {
		const { session, mode, view, chat, harness } = await createView();
		const line = (text: string) => new Text(text, 0, 0);
		harness.setResponses([
			async () => {
				await mode.handleModelCommand("model-b");
				mode.handleThinkingCommand("high");
				view.chatContainer.addChild(line("tool output"));
				expect(chat().at(-1)).toBe("Model: model-a:medium -> model-b:high");
				view.chatContainer.addChild(line("more output"));
				expect(chat()).toEqual(["tool output", "more output", "Model: model-a:medium -> model-b:high"]);
				return fauxAssistantMessage([fauxToolCall("missing", {})], { stopReason: "toolUse" });
			},
			() => {
				expect(chat().at(-1)).toBe("Model: model-b:high");
				view.chatContainer.addChild(line("after apply"));
				const lines = chat();
				expect(lines.at(-1)).toBe("after apply");
				expect(lines.indexOf("Model: model-b:high")).toBeLessThan(lines.indexOf("after apply"));
				return fauxAssistantMessage("answer");
			},
		]);
		await session.prompt("go");
		expect(chat().at(-1)).toBe("after apply");
	});

	it("freezes an idle switch so later transcript lines stay below it", async () => {
		const { session, mode, view, chat, harness } = await createView();
		await mode.handleModelCommand("model-b");
		mode.handleThinkingCommand("low");
		expect(chat()).toEqual(["Model: model-b:low"]);
		harness.setResponses([
			() => {
				view.chatContainer.addChild(new Text("reply", 0, 0));
				expect(chat()).toEqual(["Model: model-b:low", "reply"]);
				return fauxAssistantMessage("answer");
			},
		]);
		await session.prompt("go");
		expect(chat()[0]).toBe("Model: model-b:low");
	});

	it("keeps the original selection while a pending switch is edited and clears a return to it", async () => {
		const { session, mode, chat, harness } = await createView();
		harness.setResponses([
			async () => {
				await mode.handleModelCommand("model-b");
				await mode.handleModelCommand("model-c");
				expect(chat()).toEqual(["Model: model-a → model-c"]);
				await mode.handleModelCommand("model-a");
				expect(chat()).toEqual([]);
				return fauxAssistantMessage("answer");
			},
		]);
		await session.prompt("go");
		expect(chat()).toEqual([]);
	});

	it("does not confirm a pending switch when the next request fails before it is sent", async () => {
		const { session, mode, chat, harness } = await createView();
		const getApiKey = session.agent.getApiKey;
		session.agent.getApiKey = () => {
			if (chat().some((line) => line.includes("→"))) throw new Error("local credential failure");
			return "faux-key";
		};
		harness.setResponses([
			async () => {
				await mode.handleModelCommand("model-b");
				return fauxAssistantMessage([fauxToolCall("missing", {})], { stopReason: "toolUse" });
			},
		]);
		await session.prompt("go");
		expect(chat()).toEqual(["Model: model-a → model-b"]);
		session.agent.getApiKey = getApiKey;
		harness.setResponses([fauxAssistantMessage("recovered")]);
		await session.prompt("again");
		expect(chat()).toEqual(["Model: model-b"]);
	});

	it("keeps a notice that a router replaced before sending", async () => {
		const { session, mode, chat, harness } = await createView();
		await mode.handleModelCommand("model-b");
		// An extension replaces the selection after the user switch. The request never uses model-b.
		await session.setModel(harness.models[2]);
		await session.prompt("go");
		expect(chat()).toEqual([]);
	});

	it("does not confirm a pending notice when the command reselects the current value", async () => {
		const { session, mode, chat, harness } = await createView();
		harness.setResponses([
			async () => {
				mode.handleThinkingCommand("high");
				return fauxAssistantMessage("answer");
			},
		]);
		await session.prompt("go");
		const before = chat();
		expect(before.at(-1)).toBe("Thinking level: medium → high");
		mode.handleThinkingCommand("high");
		expect(chat()).toEqual(before);
	});

	it("replaces an idle notice text with the model the request used", async () => {
		const { session, mode, view, chat, harness } = await createView();
		const routed = harness.models[1];
		session.modelRuntime.registerVirtualModel({
			provider: "router",
			id: "auto",
			name: "Auto",
			thinkingLevels: ["medium"],
			route: () => ({ model: routed, thinkingLevel: "low" }),
		});
		const virtual = session.modelRuntime.getModel("router", "auto")!;
		view.findExactModelMatch = async (id: string) =>
			id === "auto" ? virtual : harness.models.find((m) => m.id === id);
		await mode.handleModelCommand("auto");
		expect(chat()).toEqual(["Model: auto"]);
		// The live user row arrives before request preparation, so the notice must stay reconcilable.
		view.chatContainer.addChild(new Text("user row", 0, 0));
		await session.prompt("go");
		expect(chat().filter((line) => line.startsWith("Model:"))).toEqual(["Model: model-b"]);
	});

	it("keeps an idle notice after the replayed transcript instead of inside it", async () => {
		const { session, mode, view, chat } = await createView();
		await session.prompt("first");
		await mode.handleModelCommand("model-b");
		view.chatContainer.clear();
		mode.renderSessionEntries(session.sessionManager.buildContextEntries());
		const lines = chat();
		expect(lines.at(-1)).toBe("Model: model-b");
		expect(lines.filter((line) => line === "first")).toHaveLength(1);
	});

	it("coalesces cache warm rows under a pending notice", async () => {
		const { session, mode, view, chat, harness } = await createView();
		const notices = view.settingsManager.getNotices();
		view.settingsManager.getNotices = () => ({ ...notices, cacheWarming: true });
		harness.setResponses([
			async () => {
				mode.handleThinkingCommand("high");
				return fauxAssistantMessage("answer");
			},
		]);
		await session.prompt("go");
		const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } };
		const addUsage = (mode as unknown as { addCacheWarmingUsage(entry: unknown): void }).addCacheWarmingUsage.bind(
			mode,
		);
		for (let index = 0; index < 2; index++) {
			addUsage(harness.sessionManager.appendUsage("cache_warm", "faux", "model-a", usage as never, "note"));
		}
		expect(chat().filter((line) => line.startsWith("Cache warmed"))).toHaveLength(1);
		expect(chat().at(-1)).toBe("Thinking level: medium → high");
	});

	it("uses the actual previous thinking when an auth wait froze the prior window", async () => {
		const { session, mode, view, chat, harness } = await createView();
		const target = harness.models[1];
		view.settingsManager.setModelThinkingLevel(target.provider, target.id, "medium");
		const runtime = session.modelRuntime;
		const original = runtime.checkAuth.bind(runtime);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		runtime.checkAuth = async (providerId, options) => {
			if (providerId === target.provider) {
				entered.resolve();
				await release.promise;
			}
			return original(providerId, options);
		};
		const switching = mode.handleModelCommand("model-b");
		await entered.promise;
		mode.handleThinkingCommand("high");
		view.chatContainer.addChild(new Text("next message", 0, 0));
		expect(chat()).toEqual(["Thinking level: high", "next message"]);
		release.resolve();
		await switching;
		expect(chat()).toEqual(["Thinking level: high", "next message", "Model: model-b:medium"]);
	});

	it("keeps the original window anchor while an auth wait left it open", async () => {
		const { session, mode, view, chat, harness } = await createView();
		const target = harness.models[1];
		view.settingsManager.setModelThinkingLevel(target.provider, target.id, "medium");
		const runtime = session.modelRuntime;
		const original = runtime.checkAuth.bind(runtime);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		runtime.checkAuth = async (providerId, options) => {
			if (providerId === target.provider) {
				entered.resolve();
				await release.promise;
			}
			return original(providerId, options);
		};
		const switching = mode.handleModelCommand("model-b");
		await entered.promise;
		mode.handleThinkingCommand("high");
		expect(chat()).toEqual(["Thinking level: high"]);
		release.resolve();
		await switching;
		expect(chat()).toEqual(["Model: model-b"]);
	});

	it("does not write switch notices into the session", async () => {
		const { session, mode, chat } = await createView();
		await mode.handleModelCommand("model-b");
		mode.handleThinkingCommand("high");
		expect(chat()).toEqual(["Model: model-b:high"]);
		await session.prompt("go");
		const stored = JSON.stringify(session.sessionManager.getEntries());
		const file = session.sessionManager.getSessionFile();
		const raw = file ? readFileSync(file, "utf8") : stored;
		expect(raw).not.toContain("Thinking level:");
		expect(raw).not.toContain("Model:");
		expect(raw).not.toContain("→");
		expect(stored).toContain("model_change");
		expect(stored).toContain("thinking_level_change");
		mode.renderInitialMessages();
		expect(chat().some((line) => line.startsWith("Model:") || line.startsWith("Thinking level:"))).toBe(false);
	});
});
