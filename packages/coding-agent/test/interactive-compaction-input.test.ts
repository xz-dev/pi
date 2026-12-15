import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent, PromptOptions } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import type { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, stopThemeWatcher } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "./suite/harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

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

describe("preparation interrupt", () => {
	const ESCAPE = "\x1b";
	const CTRL_X = "\x18";

	async function openMode(harness: Harness, agentDir?: string) {
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir;
		const terminal = new VirtualTerminal(100, 30);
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
		await mode.init();
		const editor = Reflect.get(mode, "editor") as CustomEditor;
		const chat = () => {
			const container = Reflect.get(mode, "chatContainer") as { render(width: number): string[] };
			return container.render(100).join("\n");
		};
		return {
			terminal,
			mode,
			editor,
			chat,
			async stop() {
				mode.stop();
				stopThemeWatcher();
				if (agentDir) {
					if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
					else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
				}
			},
		};
	}

	async function skillLoader(dir: string, entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>) {
		const skillPath = join(dir, "review.md");
		writeFileSync(skillPath, "# Review\n\nExpanded review body.");
		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				pi.on("before_agent_start", async () => {
					entered.resolve();
					await release.promise;
				});
			},
		]);
		return {
			...createTestResourceLoader({ extensionsResult }),
			getSkills: () => ({
				skills: [
					{
						name: "review",
						description: "Review skill",
						filePath: skillPath,
						disableModelInvocation: false,
						baseDir: dir,
						sourceInfo: createSyntheticSourceInfo(skillPath, {
							source: "local",
							scope: "project",
							origin: "top-level",
							baseDir: dir,
						}),
					},
				],
				diagnostics: [],
			}),
		};
	}

	it("restores the draft while an input hook is still blocked and does not send", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { theme: "dark", quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.on("input", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("should not run")]);
		const ui = await openMode(harness);
		let run: Promise<void> | undefined;
		try {
			run = prototype.promptWithPendingDisplay.call(ui.mode, "检查日志");
			await entered.promise;
			await ui.terminal.waitForRender();
			expect(ui.terminal.getViewport().join("\n")).toContain("Processing: 检查日志");
			ui.terminal.sendInput(ESCAPE);
			expect(Reflect.get(ui.mode, "lastEscapeTime")).toBe(0);
			await ui.terminal.waitForRender();
			expect(ui.editor.getText()).toBe("检查日志");
			const frame = ui.terminal.getViewport().join("\n");
			expect(frame).not.toContain("Processing:");
			expect(frame).not.toContain("Working(pre-process)");
			expect(ui.chat()).not.toContain("Extension");
			expect(harness.faux.state.callCount).toBe(0);
			release.resolve();
			await run;
			expect(harness.faux.state.callCount).toBe(0);
			expect(ui.editor.getText()).toBe("检查日志");
		} finally {
			release.resolve();
			await run?.catch(() => {});
			await ui.stop();
			harness.cleanup();
		}
	});

	it("restores the raw command and a typed draft while before_agent_start is blocked", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-prep-skill-"));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { theme: "dark", quietStartup: true },
			resourceLoader: await skillLoader(dir, entered, release),
		});
		harness.setResponses([fauxAssistantMessage("should not run")]);
		const ui = await openMode(harness);
		let run: Promise<void> | undefined;
		try {
			run = prototype.promptWithPendingDisplay.call(ui.mode, "/skill:review src/a.ts");
			await entered.promise;
			ui.terminal.sendInput("检查测试");
			ui.terminal.sendInput(ESCAPE);
			await ui.terminal.waitForRender();
			expect(ui.editor.getText()).toBe("/skill:review src/a.ts\n\n检查测试");
			expect(ui.editor.getText()).not.toContain("Expanded review body");
			expect(ui.terminal.getViewport().join("\n")).not.toContain("Processing:");
			expect(ui.chat()).not.toContain("Expanded review body");
			expect(harness.faux.state.callCount).toBe(0);
			release.resolve();
			await run;
			expect(harness.faux.state.callCount).toBe(0);
			expect(ui.editor.getText()).toBe("/skill:review src/a.ts\n\n检查测试");
		} finally {
			release.resolve();
			await run?.catch(() => {});
			await ui.stop();
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("restores once when agent_start is interrupted and does not send", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { theme: "dark", quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("should not run")]);
		const ui = await openMode(harness);
		let run: Promise<void> | undefined;
		try {
			run = prototype.promptWithPendingDisplay.call(ui.mode, "already running");
			await entered.promise;
			ui.terminal.sendInput(ESCAPE);
			await ui.terminal.waitForRender();
			expect(ui.editor.getText()).toBe("already running");
			expect(harness.faux.state.callCount).toBe(0);
			release.resolve();
			await run;
			expect(ui.editor.getText()).toBe("already running");
			expect(harness.faux.state.callCount).toBe(0);
		} finally {
			release.resolve();
			await run?.catch(() => {});
			await ui.stop();
			harness.cleanup();
		}
	});

	it("ignores raw Escape when interrupt is rebound and still cancels on the bound key", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-prep-keys-"));
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "keybindings.json"), JSON.stringify({ "app.interrupt": "ctrl+x" }));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { theme: "dark", quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.on("input", async (_event, ctx) => {
						ctx.ui.setWorkingVisible(false);
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("should not run")]);
		const ui = await openMode(harness, agentDir);
		let run: Promise<void> | undefined;
		try {
			run = prototype.promptWithPendingDisplay.call(ui.mode, "hidden indicator");
			await entered.promise;
			await ui.terminal.waitForRender();
			expect(ui.terminal.getViewport().join("\n")).not.toContain("Working(pre-process)");
			ui.terminal.sendInput(ESCAPE);
			await ui.terminal.waitForRender();
			expect(ui.terminal.getViewport().join("\n")).toContain("Processing: hidden indicator");
			expect(ui.editor.getText()).toBe("");
			expect(harness.faux.state.callCount).toBe(0);
			ui.terminal.sendInput(CTRL_X);
			await ui.terminal.waitForRender();
			expect(ui.editor.getText()).toBe("hidden indicator");
			expect(ui.terminal.getViewport().join("\n")).not.toContain("Processing:");
			release.resolve();
			await run;
			expect(harness.faux.state.callCount).toBe(0);
		} finally {
			release.resolve();
			await run?.catch(() => {});
			await ui.stop();
			harness.cleanup();
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("lets an open completion menu consume Escape without cancelling preparation", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness({
			settings: { theme: "dark", quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.on("input", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("should not run")]);
		const ui = await openMode(harness);
		let run: Promise<void> | undefined;
		try {
			run = prototype.promptWithPendingDisplay.call(ui.mode, "complete me");
			await entered.promise;
			ui.terminal.sendInput("/");
			await ui.terminal.waitForRender();
			expect(ui.editor.isShowingAutocomplete()).toBe(true);
			ui.terminal.sendInput(ESCAPE);
			await ui.terminal.waitForRender();
			expect(ui.editor.isShowingAutocomplete()).toBe(false);
			expect(ui.terminal.getViewport().join("\n")).toContain("Processing: complete me");
			expect(harness.faux.state.callCount).toBe(0);
			ui.terminal.sendInput(ESCAPE);
			await ui.terminal.waitForRender();
			expect(ui.editor.getText()).toContain("complete me");
			release.resolve();
			await run;
			expect(harness.faux.state.callCount).toBe(0);
		} finally {
			release.resolve();
			await run?.catch(() => {});
			await ui.stop();
			harness.cleanup();
		}
	});
});
