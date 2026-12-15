import type { ManagedExecutionOutcome, ManagedExecutionRegistry } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { ExtensionContext, ExtensionUIContext } from "../src/core/extensions/index.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import type { WorkingStatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { stopThemeWatcher } from "../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./suite/harness.ts";

function registerTask(registry: ManagedExecutionRegistry, kind: "ordinary" | "long_turn") {
	const { promise: completion, resolve } = Promise.withResolvers<ManagedExecutionOutcome>();
	const input = {
		toolCallId: kind,
		toolName: "bash",
		arguments: {},
		startedAt: Date.now(),
		controller: new AbortController(),
		completion,
	};
	const id = kind === "ordinary" ? registry.register(input) : registry.registerLongTurn(input);
	return {
		id,
		async finish(isError = false) {
			resolve({ content: [], details: {}, isError });
			await completion;
		},
	};
}

async function setup(options?: Parameters<typeof createHarness>[0]) {
	const harness = await createHarness({ ...options, settings: { theme: "dark", quietStartup: true } });
	// These tests observe UI refresh separately from the agent's normal completion notices.
	harness.session.agent.managedExecutions.setCompletionHandler(undefined);
	const terminal = new VirtualTerminal(120, 30);
	let beforeInvalidate: () => void = () => {};
	let rebind: () => Promise<void> = async () => {};
	const runtime = {
		session: harness.session,
		setBeforeSessionInvalidate: (fn: () => void) => {
			beforeInvalidate = fn;
		},
		setRebindSession: (fn: () => Promise<void>) => {
			rebind = fn;
		},
		takeUnreportedDiagnostics: () => [],
	};
	const mode = new InteractiveMode(runtime as unknown as AgentSessionRuntime, {
		terminal,
		tuiMode: "regular",
		initialThemeSetting: "dark",
	});
	return {
		harness,
		terminal,
		mode,
		editor() {
			return Reflect.get(mode, "editor") as CustomEditor;
		},
		chat() {
			const chat = Reflect.get(mode, "chatContainer") as { render(width: number): string[] };
			return chat.render(120).join("\n");
		},
		registry: harness.session.agent.managedExecutions,
		async submit(text: string) {
			await (Reflect.get(mode, "promptWithPendingDisplay") as (text: string) => Promise<void>).call(mode, text);
		},
		async replace(session: typeof harness.session) {
			beforeInvalidate();
			runtime.session = session;
			await rebind();
		},
		async event(event: AgentSessionEvent) {
			await (Reflect.get(mode, "handleEvent") as (event: AgentSessionEvent) => Promise<void>).call(mode, event);
		},
		status() {
			return Reflect.get(mode, "activeStatusIndicator") as WorkingStatusIndicator | undefined;
		},
		cleanup() {
			mode.stop();
			stopThemeWatcher();
			harness.cleanup();
		},
	};
}

describe("interactive managed tasks", () => {
	it("keeps the foreground idle at settlement while a long-turn task is still working", async () => {
		let settled: ExtensionContext | undefined;
		const ui = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", (_event, ctx) => {
						settled = ctx;
					});
				},
			],
		});
		try {
			await ui.mode.init();
			const task = registerTask(ui.registry, "long_turn");
			ui.harness.setResponses([fauxAssistantMessage("Waiting for the build.")]);
			await ui.harness.session.prompt("start");
			expect(settled?.isIdle()).toBe(true);
			expect(settled?.getSessionActivity()).toEqual({
				state: "working",
				runActive: false,
				backgroundCompaction: false,
				ordinaryTasks: 0,
				longTurnTasks: 1,
				backgroundProcesses: 0,
			});
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 long-turn task");
			const transitions: string[] = [];
			const unsubscribe = settled?.onSessionActivityChange(({ state }) => transitions.push(state));
			settled?.ui.setWorkingVisible(false);
			expect(settled?.getSessionActivity().state).toBe("working");
			settled?.ui.setWorkingVisible(true);
			await task.finish();
			await Promise.resolve();
			expect(transitions).toEqual(["idle"]);
			unsubscribe?.();
			expect(settled?.getSessionActivity()).toMatchObject({ state: "idle", longTurnTasks: 0 });
			expect(ui.status()).toBeUndefined();
		} finally {
			ui.cleanup();
		}
	});
	it("shows adopted processes independently of long turns and removes the last count on exit", async () => {
		const ui = await setup();
		try {
			await ui.mode.init();
			const task = registerTask(ui.registry, "long_turn");
			const exit = Promise.withResolvers<{ exitCode: number; scope: "kernel"; unconfirmed: boolean }>();
			const id = ui.registry.registerBackgroundProcess(
				{ toolName: "plugin", toolCallId: "launch" },
				{ completion: exit.promise, cancel: () => exit.promise },
			);
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 long-turn task / 1 background process");
			await task.finish();
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 background process");
			expect(ui.harness.session.getSessionActivity()).toMatchObject({ state: "working", backgroundProcesses: 1 });
			exit.resolve({ exitCode: 0, scope: "kernel", unconfirmed: false });
			await ui.registry.wait(id!, 1);
			expect(ui.status()).toBeUndefined();
		} finally {
			ui.cleanup();
		}
	});

	it("counts both kinds on the existing label and stays Working after the foreground ends", async () => {
		const ui = await setup();
		try {
			const ordinary = registerTask(ui.registry, "ordinary");
			const second = registerTask(ui.registry, "ordinary");
			const longTurn = registerTask(ui.registry, "long_turn");
			await ui.mode.init();
			expect(Reflect.get(ui.mode, "activeWorkingIndicatorEmbedded")).toBe(true);
			await ui.event({ type: "turn_start" });
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 2 tasks / 1 long-turn task");
			ui.status()?.setMessage("Working(SSE)");
			expect(ui.status()?.renderInBorder(110)).toContain("Working(SSE) | 2 tasks / 1 long-turn task");
			await longTurn.finish();
			ui.status()?.setMessage("Working(WS/full)");
			expect(ui.status()?.renderInBorder(110)).toContain("Working(WS/full) | 2 tasks");
			await second.finish();
			expect(ui.status()?.renderInBorder(110)).toContain("Working(WS/full) | 1 task");
			await ordinary.finish();
			expect(ui.status()?.renderInBorder(110)).toMatch(/Working\(WS\/full\)(?! \|)/);

			const firstLong = registerTask(ui.registry, "long_turn");
			const secondLong = registerTask(ui.registry, "long_turn");
			const ended = { type: "agent_end" as const, messages: [], willRetry: false };
			await ui.event(ended);
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 2 long-turn tasks");
			await secondLong.finish();
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 long-turn task");
			const editor = Reflect.get(ui.mode, "editor") as CustomEditor;
			editor.setText("continue");
			ui.terminal.sendInput("\r");
			expect(Reflect.get(ui.mode, "pendingUserInputs")).toEqual(["continue"]);
			expect(await ui.mode.getUserInput()).toBe("continue");
			ui.terminal.sendInput("\x1b");
			expect(ui.registry.info(firstLong.id)?.status).toBe("running");
			ui.registry.cancel(firstLong.id);
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 long-turn task");
			await firstLong.finish(true);
			expect(ui.status()).toBeUndefined();
			await editor.onSubmit?.("/tool_call_tasks inactive");
			expect(ui.chat()).toContain(`Task ID: "${firstLong.id}" | long_turn error bash`);
		} finally {
			ui.cleanup();
		}
	});

	it("binds to the replacement session and ignores late completion from the old session", async () => {
		const ui = await setup();
		const replacement = await createHarness({ settings: { theme: "dark", quietStartup: true } });
		replacement.session.agent.managedExecutions.setCompletionHandler(undefined);
		try {
			await ui.mode.init();
			const oldTask = registerTask(ui.registry, "long_turn");
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 long-turn task");
			const nextTask = registerTask(replacement.session.agent.managedExecutions, "ordinary");
			await ui.replace(replacement.session);
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 task");
			const boundStatus = ui.status();
			await oldTask.finish();
			expect(ui.status()).toBe(boundStatus);
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 task");
			await nextTask.finish();
			expect(ui.status()).toBeUndefined();
		} finally {
			ui.cleanup();
			replacement.cleanup();
		}
	});

	it("keeps the terminal submission visible while another run completes inside an input hook", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const ui = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", async ({ text }) => {
						if (text === "terminal draft") {
							entered.resolve();
							await release.promise;
						}
					});
				},
			],
		});
		ui.harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		let run: Promise<void> | undefined;
		try {
			await ui.mode.init();
			run = ui.submit("terminal draft");
			await entered.promise;
			await ui.harness.session.sendUserMessage("separate request");
			await ui.terminal.waitForRender();
			expect(ui.terminal.getViewport().join("\n")).toContain("Processing: terminal draft");
			expect(ui.status()?.renderInBorder(110)).toContain("Working(pre-process)");
			release.resolve();
			await run;
			expect(ui.chat().match(/terminal draft/g)).toHaveLength(1);
			expect(ui.status()).toBeUndefined();
		} finally {
			release.resolve();
			await run;
			ui.cleanup();
		}
	});

	it("replaces the retry countdown when the next turn begins", async () => {
		const ui = await setup();
		try {
			await ui.mode.init();
			await ui.event({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 5000, errorMessage: "retry" });
			expect(ui.status()?.kind).toBe("retry");
			await ui.event({ type: "agent_start" });
			await ui.event({ type: "turn_start" });
			expect(ui.status()?.kind).toBe("working");
		} finally {
			ui.cleanup();
		}
	});

	it("expands the dock without submitting or dequeuing messages", async () => {
		const ui = await setup();
		const pending = Promise.withResolvers<void>();
		try {
			await ui.mode.init();
			const { session, sessionManager, faux } = ui.harness;
			await session.steer("draft\nsecond line", undefined, { source: "interactive" });
			await session.followUp("external\nmore context", undefined, { source: "sdk" });
			const queued = session.getQueuedInputs();
			const entries = sessionManager.getEntries().length;
			vi.spyOn(session, "prompt").mockReturnValueOnce(pending.promise);
			const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
			const submission = ui.submit(`current\n${body}`);
			await ui.terminal.waitForRender();
			ui.terminal.sendInput("\x0f");
			await ui.terminal.waitForRender();
			const frame = ui.terminal.getScrollBuffer().join("\n");
			expect(frame).toContain("Processing: current");
			expect(frame).toContain("line 39");
			expect(ui.terminal.getViewport().join("\n")).not.toContain("Processing: current");
			expect(frame).toContain("Steering: draft");
			expect(frame).toContain("second line");
			expect(frame).toContain("Follow-up: [SDK] external");
			expect(frame).toContain("more context");
			expect(session.getQueuedInputs()).toEqual(queued);
			expect(sessionManager.getEntries()).toHaveLength(entries);
			expect(faux.state.callCount).toBe(0);
			(Reflect.get(ui.mode, "handleDequeue") as () => void).call(ui.mode);
			expect(ui.editor().getText()).toBe("draft\nsecond line");
			expect(session.getQueuedInputs()).toEqual({ steering: [], followUp: queued.followUp });
			pending.resolve();
			await submission;
		} finally {
			pending.resolve();
			ui.cleanup();
		}
	});

	it("does not let an old submission clear a replacement session's preview", async () => {
		const ui = await setup();
		const replacement = await createHarness({ settings: { theme: "dark", quietStartup: true } });
		const oldInput = Promise.withResolvers<void>();
		const newInput = Promise.withResolvers<void>();
		try {
			await ui.mode.init();
			vi.spyOn(ui.harness.session, "prompt").mockReturnValueOnce(oldInput.promise);
			const first = ui.submit("old input");
			await ui.replace(replacement.session);
			vi.spyOn(replacement.session, "prompt").mockReturnValueOnce(newInput.promise);
			const second = ui.submit("new input");
			oldInput.resolve();
			await first;
			await ui.terminal.waitForRender();
			const frame = ui.terminal.getViewport().join("\n");
			expect(frame).not.toContain("old input");
			expect(frame).toContain("Processing: new input");
			expect(frame).toContain("Working(pre-process)");
			newInput.resolve();
			await second;
			expect(ui.status()).toBeUndefined();
		} finally {
			oldInput.resolve();
			newInput.resolve();
			ui.cleanup();
			replacement.cleanup();
		}
	});

	it("lists only the selected task states locally, without changing the lease", async () => {
		const ui = await setup();
		try {
			await ui.mode.init();
			const editor = ui.editor();
			await editor.onSubmit?.("/tool_call_tasks");
			await editor.onSubmit?.("/tool_call_tasks inactive");
			expect(ui.chat()).toContain("No active managed tool tasks.");
			expect(ui.chat()).toContain("No inactive managed tool tasks.");
			const active = registerTask(ui.registry, "ordinary");
			ui.registry.cancel(active.id);
			const longTurn = registerTask(ui.registry, "long_turn");
			const lease = ui.registry.info(longTurn.id)?.remainingSeconds;
			const failed = registerTask(ui.registry, "ordinary");
			await failed.finish(true);
			const beforeList = ui.chat().length;
			await editor.onSubmit?.("/tool_call_tasks");
			const activeOutput = ui.chat().slice(beforeList);
			expect(activeOutput).toContain(`Task ID: "${active.id}" | ordinary cancel_requested bash`);
			expect(activeOutput).toContain(`Task ID: "${longTurn.id}" | long_turn running bash`);
			expect(activeOutput).not.toContain(`Task ID: "${failed.id}" | ordinary`);
			const beforeInactive = ui.chat().length;
			await editor.onSubmit?.("/tool_call_tasks inactive");
			const inactiveOutput = ui.chat().slice(beforeInactive);
			expect(inactiveOutput).toContain(`Task ID: "${failed.id}" | ordinary error bash`);
			expect(inactiveOutput).not.toContain(`Task ID: "${active.id}" | ordinary`);
			expect(inactiveOutput).not.toContain(`Task ID: "${longTurn.id}" | long_turn`);
			await editor.onSubmit?.("/tool_call_tasks unknown");
			expect(ui.chat()).toContain("Usage: /tool_call_tasks [inactive]");
			expect(ui.harness.faux.state.callCount).toBe(0);
			expect(ui.harness.session.messages).toHaveLength(0);
			expect(ui.registry.info(longTurn.id)?.remainingSeconds).toBe(lease);
		} finally {
			ui.cleanup();
		}
	});

	it("completes the command and its inactive filter in separate steps", async () => {
		const ui = await setup();
		try {
			await ui.mode.init();
			const editor = ui.editor();
			const active = registerTask(ui.registry, "ordinary");
			const terminal = registerTask(ui.registry, "long_turn");
			await terminal.finish();
			ui.terminal.sendInput("/tool_call_task");
			await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
			ui.terminal.sendInput("\t");
			await vi.waitFor(() => expect(editor.getText()).toBe("/tool_call_tasks "));
			expect(editor.isShowingAutocomplete()).toBe(false);
			ui.terminal.sendInput("\r");
			await vi.waitFor(() => expect(ui.chat()).toContain(`Task ID: "${active.id}" | ordinary running bash`));
			expect(ui.chat()).not.toContain(`Task ID: "${terminal.id}" | long_turn`);
			editor.setText("/tool_call_tasks ");
			ui.terminal.sendInput("\t");
			await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
			ui.terminal.sendInput("i");
			ui.terminal.sendInput("n");
			await vi.waitFor(() => expect(Reflect.get(editor, "autocompletePrefix")).toBe("in"));
			expect(editor.render(120).join("\n")).toContain("Only finished tasks");
			ui.terminal.sendInput("\t");
			await vi.waitFor(() => expect(editor.getText().trim()).toBe("/tool_call_tasks inactive"));
			ui.terminal.sendInput("\r");
			await vi.waitFor(() => expect(ui.chat()).toContain(`Task ID: "${terminal.id}" | long_turn completed bash`));
			editor.setText("/tool_call_tasks nope");
			ui.terminal.sendInput("\t");
			expect(editor.isShowingAutocomplete()).toBe(false);
			expect(ui.harness.faux.state.callCount).toBe(0);
		} finally {
			ui.cleanup();
		}
	});

	it("preserves extension controls and gives retry and compaction priority", async () => {
		let extensionUI: ExtensionUIContext | undefined;
		const ui = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, { ui }) => {
						extensionUI = ui;
						ui.setEditorComponent((tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings));
					});
				},
			],
		});
		try {
			await ui.mode.init();
			const task = registerTask(ui.registry, "ordinary");
			const pending = Promise.withResolvers<void>();
			vi.spyOn(ui.harness.session, "prompt").mockReturnValueOnce(pending.promise);
			const submission = ui.submit("preparing");
			expect(ui.status()?.renderInBorder(110)).toContain("Working(pre-process) | 1 task");
			expect(Reflect.get(ui.mode, "activeWorkingIndicatorEmbedded")).toBe(false);
			extensionUI?.setWorkingMessage("Custom progress");
			expect(ui.status()?.renderInBorder(110)).toContain("Custom progress");
			expect(ui.status()?.renderInBorder(110)).not.toContain("1 task");
			extensionUI?.setWorkingVisible(false);
			expect(ui.status()).toBeUndefined();
			extensionUI?.setWorkingMessage();
			extensionUI?.setWorkingVisible(true);
			expect(ui.status()?.renderInBorder(110)).toContain("Working(pre-process) | 1 task");
			await ui.event({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 5000, errorMessage: "retry" });
			expect(ui.status()?.kind).toBe("retry");
			const longTurn = registerTask(ui.registry, "long_turn");
			expect(ui.status()?.kind).toBe("retry");
			await ui.event({ type: "auto_retry_end", attempt: 1, success: true });
			expect(ui.status()?.renderInBorder(110)).toContain("Working(pre-process) | 1 task / 1 long-turn task");
			await ui.event({ type: "compaction_start", reason: "manual" });
			expect(ui.status()?.kind).toBe("compaction");
			await task.finish();
			await ui.event({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted: true,
				willRetry: false,
			});
			expect(ui.status()?.renderInBorder(110)).toContain("Working(pre-process) | 1 long-turn task");
			pending.reject(new Error("preflight failed"));
			await expect(submission).rejects.toThrow("preflight failed");
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 long-turn task");
			await longTurn.finish();
			expect(ui.status()).toBeUndefined();
		} finally {
			ui.cleanup();
		}
	});

	it("keeps background tasks when preparation is cancelled", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const ui = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		ui.harness.setResponses([fauxAssistantMessage("should not run")]);
		let run: Promise<void> | undefined;
		try {
			await ui.mode.init();
			const task = registerTask(ui.registry, "long_turn");
			run = ui.submit("while tasks run");
			await entered.promise;
			expect(ui.status()?.renderInBorder(110)).toContain("1 long-turn task");
			ui.terminal.sendInput("\x1b");
			await ui.terminal.waitForRender();
			expect(ui.editor().getText()).toBe("while tasks run");
			expect(ui.registry.info(task.id)?.status).toBe("running");
			expect(ui.status()?.renderInBorder(110)).toContain("1 long-turn task");
			expect(ui.harness.faux.state.callCount).toBe(0);
			release.resolve();
			await run;
			expect(ui.harness.faux.state.callCount).toBe(0);
			await task.finish();
		} finally {
			release.resolve();
			await run?.catch(() => {});
			ui.cleanup();
		}
	});

	it("does not write the old draft into the editor after a session switch", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const ui = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", async ({ text }) => {
						if (text !== "old session") return;
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		const replacement = await createHarness({ settings: { theme: "dark", quietStartup: true } });
		replacement.session.agent.managedExecutions.setCompletionHandler(undefined);
		let run: Promise<void> | undefined;
		try {
			await ui.mode.init();
			ui.harness.setResponses([fauxAssistantMessage("old")]);
			replacement.setResponses([fauxAssistantMessage("new")]);
			run = ui.submit("old session");
			await entered.promise;
			await ui.replace(replacement.session);
			const nextTask = registerTask(replacement.session.agent.managedExecutions, "ordinary");
			ui.editor().setText("kept");
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 task");
			release.resolve();
			await run?.catch(() => {});
			expect(ui.editor().getText()).toBe("kept");
			expect(ui.status()?.renderInBorder(110)).toContain("Working | 1 task");
			expect(replacement.faux.state.callCount).toBe(0);
			await nextTask.finish();
		} finally {
			release.resolve();
			await run?.catch(() => {});
			ui.cleanup();
			replacement.cleanup();
		}
	});
});
