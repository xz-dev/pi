import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent, PromptOptions } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, stopThemeWatcher } from "../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./suite/harness.ts";

// Test private rendering seam without starting a terminal or loading real resources.
const prototype = InteractiveMode.prototype as unknown as {
	promptWithPendingDisplay(this: object, text: string, images?: ImageContent[]): Promise<void>;
	updatePendingMessagesDisplay(this: object): void;
	restoreSubmittedInput(this: object): void;
	clearSubmittedInput(this: object): void;
	handleEvent(this: object, event: AgentSessionEvent): Promise<void>;
};

describe("compaction input display", () => {
	it.each(["rejection", "error-event", "abort-event"] as const)(
		"restores undelivered text after %s",
		async (failure) => {
			initTheme("dark");
			const editor = { getText: () => "new draft", setText: vi.fn() };
			const pendingMessagesContainer = new Container();
			const fake = {
				isInitialized: true,
				submittedInput: undefined,
				isExtensionCommand: () => false,
				refreshWorkingForActiveTasks: vi.fn(),
				pendingMessagesContainer,
				pendingBashComponents: [],
				editor,
				ui: { requestRender: vi.fn() },
				footer: { invalidate: vi.fn() },
				programStatus: { handleEvent: vi.fn() },
				getAllQueuedMessages: () => ({ steering: [], followUp: [] }),
				updatePendingMessagesDisplay() {
					prototype.updatePendingMessagesDisplay.call(this);
				},
				restoreSubmittedInput() {
					prototype.restoreSubmittedInput.call(this);
				},
				clearSubmittedInput() {
					prototype.clearSubmittedInput.call(this);
				},
				maybeSuggestBugReport: vi.fn(),
				showError: vi.fn(),
				session: {
					prompt: async (_text: string, options: PromptOptions) => {
						if (failure === "rejection") throw new Error("preflight failed");
						options.preflightResult?.("started");
						await prototype.handleEvent.call(fake, {
							type: "message_end",
							message: fauxAssistantMessage("", {
								stopReason: failure === "abort-event" ? "aborted" : "error",
								errorMessage: "lifecycle failed",
							}),
						});
					},
				},
			};
			const prompt = prototype.promptWithPendingDisplay.call(fake, "saved input");
			if (failure === "rejection") await expect(prompt).rejects.toThrow("preflight failed");
			else await prompt;
			expect(editor.setText).toHaveBeenCalledWith("saved input\n\nnew draft");
			expect(pendingMessagesContainer.render(80).join("\n")).not.toContain("saved input");
		},
	);

	function compactionFake(prompt: () => Promise<void>) {
		const chat: string[] = [];
		const pendingMessagesContainer = new Container();
		const fake = {
			isInitialized: true,
			submittedInput: undefined,
			isExtensionCommand: () => false,
			refreshWorkingForActiveTasks: vi.fn(),
			pendingMessagesContainer,
			pendingBashComponents: [],
			editor: {},
			defaultEditor: { onEscape: undefined },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
			session: {
				prompt: (_text: string, options: PromptOptions) => {
					options.preflightResult?.("started");
					return prompt();
				},
				abortCompaction: vi.fn(),
			},
			getAllQueuedMessages: () => ({ steering: [], followUp: [] }),
			updatePendingMessagesDisplay() {
				prototype.updatePendingMessagesDisplay.call(this);
			},
			clearSubmittedInput() {
				prototype.clearSubmittedInput.call(this);
			},
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			settingsManager: { getShowTerminalProgress: () => false },
			sessionManager: { buildContextEntries: () => [{ type: "compaction" }] },
			chatContainer: {
				clear: () => {
					chat.length = 0;
				},
			},
			renderSessionEntries: (entries: { type: string }[]) => {
				for (const entry of entries) if (entry.type === "compaction") chat.push("compactionSummary");
			},
			addMessageToChat: (message: { role: string }) => {
				chat.push(message.role);
			},
			showStatusIndicator: vi.fn(),
			clearStatusIndicator: vi.fn(),
			flushCompactionQueue: vi.fn(),
		};
		return { fake, chat, pendingMessagesContainer };
	}

	it("shows the submission and working phase while before_agent_start is still waiting", async () => {
		const terminal = new VirtualTerminal(100, 30);
		let beforeUser = "";
		let afterUser = "";
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { theme: "dark", quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						entered.resolve();
						await release.promise;
					});
					// The session awaits each extension hook before forwarding that event to the TUI.
					pi.on("message_start", async ({ message }) => {
						if (message.role !== "user") return;
						await terminal.waitForRender();
						beforeUser = terminal.getViewport().join("\n");
					});
					pi.on("message_end", async ({ message }) => {
						if (message.role !== "user") return;
						await terminal.waitForRender();
						afterUser = terminal.getViewport().join("\n");
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("done")]);
		const runtime = {
			session: harness.session,
			setBeforeSessionInvalidate: vi.fn(),
			setRebindSession: vi.fn(),
			takeUnreportedDiagnostics: () => [],
		};
		const mode = new InteractiveMode(runtime as unknown as AgentSessionRuntime, {
			terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		let run: Promise<void> | undefined;
		try {
			await mode.init();
			terminal.sendInput("\x1b[200~check input\nextra details\x1b[201~");
			terminal.sendInput("\r");
			run = prototype.promptWithPendingDisplay.call(mode, await mode.getUserInput());
			await entered.promise;
			await terminal.waitForRender();
			const frame = terminal.getViewport().join("\n");
			expect.soft(frame).toContain("Processing: check input");
			expect.soft(frame).toContain("Working(pre-process)");
			expect(frame).not.toContain("extra details");
			terminal.sendInput("\x0f");
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("extra details");
			expect(harness.faux.state.callCount).toBe(0);
			terminal.sendInput("/retry");
			terminal.sendInput("\r");
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Working(pre-process)");
			release.resolve();
			await run;
			expect(beforeUser).toContain("Working");
			expect(beforeUser).not.toContain("pre-process");
			expect(beforeUser).toContain("Processing: check input");
			expect(afterUser).not.toContain("Processing:");
			expect(afterUser.match(/check input/g)).toHaveLength(1);
			await terminal.waitForRender();
			const settled = terminal.getViewport().join("\n");
			expect(settled).not.toMatch(/Processing:|Working\(pre-process\)/);
			expect(settled.match(/check input/g)).toHaveLength(1);
			expect(harness.faux.state.callCount).toBe(1);
		} finally {
			release.resolve();
			await run;
			mode.stop();
			stopThemeWatcher();
			harness.cleanup();
		}
	});

	it("does not replay a transient preview when the input is handled before the next frame", async () => {
		initTheme("dark");
		const { fake, pendingMessagesContainer } = compactionFake(async () => {});
		fake.session.prompt = async (_text, options) => options.preflightResult?.("handled");
		await prototype.promptWithPendingDisplay.call(fake, "handled");
		expect(pendingMessagesContainer.render(80)).toEqual([]);
	});

	it("keeps the preview until the user message starts", async () => {
		initTheme("dark");
		let release = () => {};
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { fake, pendingMessagesContainer } = compactionFake(() => pending);
		const prompt = prototype.promptWithPendingDisplay.call(fake, "quick input");
		expect(pendingMessagesContainer.render(80).join("\n")).toContain("Processing: quick input");
		await prototype.handleEvent.call(fake, {
			type: "message_end",
			message: { role: "user", content: "previous input", timestamp: Date.now() },
		});
		await prototype.handleEvent.call(fake, { type: "turn_start" });
		expect(pendingMessagesContainer.render(80).join("\n")).toContain("Processing: quick input");
		await prototype.handleEvent.call(fake, {
			type: "message_start",
			message: { role: "user", content: "quick input", timestamp: Date.now() },
		});
		expect(pendingMessagesContainer.render(80).join("\n")).not.toContain("quick input");
		release();
		await prompt;
		expect(fake.submittedInput).toBeUndefined();
	});

	it("shows submitted text as pending from compaction start until user start, after compaction summary", async () => {
		initTheme("dark");
		let release = () => {};
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { fake, chat, pendingMessagesContainer } = compactionFake(() => pending);
		const prompt = prototype.promptWithPendingDisplay.call(fake, "incoming input");
		expect(pendingMessagesContainer.render(80).join("\n")).toContain("Processing: incoming input");
		await prototype.handleEvent.call(fake, { type: "compaction_start", reason: "threshold" });
		expect(pendingMessagesContainer.render(80).join("\n")).not.toContain("Processing:");
		expect(pendingMessagesContainer.render(80).join("\n")).toContain("Pending: incoming input");
		await prototype.handleEvent.call(fake, {
			type: "compaction_end",
			reason: "threshold",
			aborted: false,
			willRetry: false,
			result: { summary: "summary", firstKeptEntryId: "old", tokensBefore: 100 },
		});
		expect(pendingMessagesContainer.render(80).join("\n")).toContain("Processing: incoming input");
		await prototype.handleEvent.call(fake, {
			type: "message_start",
			message: { role: "user", content: "incoming input", timestamp: Date.now() },
		});
		expect(chat).toEqual(["compactionSummary", "user"]);
		expect(pendingMessagesContainer.render(80).join("\n")).not.toContain("incoming input");
		release();
		await prompt;
		expect(fake.submittedInput).toBeUndefined();
	});
});
