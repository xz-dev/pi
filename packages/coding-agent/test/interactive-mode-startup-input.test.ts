import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { stopThemeWatcher } from "../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./suite/harness.ts";

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => void };
	editor: {
		addToHistory?: (text: string) => void;
		setText: (text: string) => void;
	};
	session: {
		isCompacting: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		prompt: (text: string, options?: unknown) => Promise<void>;
	};
	flushPendingBashComponents: () => void;
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type InputContext = {
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type StartupSubmitContext = {
	editor: { setText: (text: string) => void };
	showStatus: (message: string) => void;
};

type InteractiveModePrivate = {
	handleStartupSubmit(this: StartupSubmitContext, text: string): void;
	setupEditorSubmitHandler(this: SubmitContext): void;
	getUserInput(this: InputContext): Promise<string>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrivate;

function createSubmitContext(): SubmitContext {
	return {
		defaultEditor: {},
		editor: {
			addToHistory: vi.fn(),
			setText: vi.fn(),
		},
		session: {
			isCompacting: false,
			isStreaming: false,
			isBashRunning: false,
			prompt: vi.fn(async () => {}),
		},
		flushPendingBashComponents: vi.fn(),
		pendingUserInputs: [],
	};
}

describe("InteractiveMode startup input", () => {
	it.each(["/retry", "continue"])(
		"retains %s until session startup finishes, including custom editors",
		async (text) => {
			let allowSessionStart: () => void = () => {};
			let sessionStartEntered: () => void = () => {};
			const sessionStartReady = new Promise<void>((resolve) => {
				sessionStartEntered = resolve;
			});
			const sessionStartGate = new Promise<void>((resolve) => {
				allowSessionStart = resolve;
			});
			const harness = await createHarness({
				settings: { theme: "dark", quietStartup: true },
				extensionFactories: [
					(pi) => {
						pi.on("session_start", async (_event, ctx) => {
							ctx.ui.setEditorComponent((tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings));
							sessionStartEntered();
							await sessionStartGate;
						});
					},
				],
			});
			const terminal = new VirtualTerminal(100, 30);
			const runtime = {
				session: harness.session,
				setBeforeSessionInvalidate: () => {},
				setRebindSession: () => {},
			} as unknown as AgentSessionRuntime;
			const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", initialThemeSetting: "dark" });
			let initializing: Promise<void> | undefined;
			try {
				initializing = mode.init();
				await sessionStartReady;
				terminal.sendInput(text);
				terminal.sendInput("\r");
				const editor = Reflect.get(mode, "editor") as CustomEditor;
				expect(editor.getText()).toBe(text);
				expect(harness.faux.state.callCount).toBe(0);
				expect(Reflect.get(mode, "unsubscribe")).toBeUndefined();
				allowSessionStart();
				await initializing;
				expect(editor.getText()).toBe(text);
				expect(editor.onSubmit).toBe((Reflect.get(mode, "defaultEditor") as CustomEditor).onSubmit);
				if (text === "continue") {
					terminal.sendInput("\r");
					expect(await mode.getUserInput()).toBe(text);
				}
				expect(harness.faux.state.callCount).toBe(0);
			} finally {
				allowSessionStart();
				await initializing?.catch(() => {});
				mode.stop();
				stopThemeWatcher();
				harness.cleanup();
			}
		},
	);

	it("retains input submitted while a replacement session (/new) is still binding", async () => {
		const first = await createHarness({ settings: { theme: "dark", quietStartup: true } });
		let allowSessionStart: () => void = () => {};
		let sessionStartEntered: () => void = () => {};
		const sessionStartReady = new Promise<void>((resolve) => {
			sessionStartEntered = resolve;
		});
		const sessionStartGate = new Promise<void>((resolve) => {
			allowSessionStart = resolve;
		});
		const second = await createHarness({
			settings: { theme: "dark", quietStartup: true },
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async () => {
						sessionStartEntered();
						await sessionStartGate;
					});
				},
			],
		});
		let beforeInvalidate: () => void = () => {};
		let rebind: () => Promise<void> = async () => {};
		const runtime = {
			session: first.session,
			setBeforeSessionInvalidate: (fn: () => void) => {
				beforeInvalidate = fn;
			},
			setRebindSession: (fn: () => Promise<void>) => {
				rebind = fn;
			},
			takeUnreportedDiagnostics: () => [],
		};
		const terminal = new VirtualTerminal(100, 30);
		const mode = new InteractiveMode(runtime as unknown as AgentSessionRuntime, {
			terminal,
			tuiMode: "regular",
			initialThemeSetting: "dark",
		});
		let replacing: Promise<void> | undefined;
		try {
			await mode.init();
			const live = (Reflect.get(mode, "defaultEditor") as CustomEditor).onSubmit;

			// Mirror AgentSessionRuntime.newSession(): invalidate, swap, rebind.
			beforeInvalidate();
			runtime.session = second.session;
			replacing = rebind();
			await sessionStartReady;

			terminal.sendInput("continue");
			terminal.sendInput("\r");
			const editor = Reflect.get(mode, "editor") as CustomEditor;
			expect(editor.getText()).toBe("continue");
			expect(Reflect.get(mode, "pendingUserInputs")).toEqual([]);

			allowSessionStart();
			await replacing;
			const restored = (Reflect.get(mode, "defaultEditor") as CustomEditor).onSubmit;
			expect(restored).not.toBe(live);
			terminal.sendInput("\r");
			expect(await mode.getUserInput()).toBe("continue");
			expect(first.faux.state.callCount + second.faux.state.callCount).toBe(0);
		} finally {
			allowSessionStart();
			await replacing?.catch(() => {});
			mode.stop();
			stopThemeWatcher();
			first.cleanup();
			second.cleanup();
		}
	});

	describe("slash command autocomplete during startup", () => {
		const MENU_ITEM = "Select model (opens selector UI)";

		async function startWithGatedSessionStart() {
			let allowSessionStart: () => void = () => {};
			let sessionStartEntered: () => void = () => {};
			const sessionStartReady = new Promise<void>((resolve) => {
				sessionStartEntered = resolve;
			});
			const sessionStartGate = new Promise<void>((resolve) => {
				allowSessionStart = resolve;
			});
			const harness = await createHarness({
				settings: { theme: "dark", quietStartup: true },
				extensionFactories: [
					(pi) => {
						pi.on("session_start", async () => {
							sessionStartEntered();
							await sessionStartGate;
						});
					},
				],
			});
			const terminal = new VirtualTerminal(100, 30);
			const runtime = {
				session: harness.session,
				setBeforeSessionInvalidate: () => {},
				setRebindSession: () => {},
			} as unknown as AgentSessionRuntime;
			const mode = new InteractiveMode(runtime, { terminal, tuiMode: "regular", initialThemeSetting: "dark" });
			const initializing = mode.init();
			await sessionStartReady;
			return {
				mode,
				terminal,
				initializing,
				allowSessionStart,
				editor: Reflect.get(mode, "editor") as CustomEditor,
				cleanup: async () => {
					allowSessionStart();
					await initializing.catch(() => {});
					mode.stop();
					stopThemeWatcher();
					harness.cleanup();
				},
			};
		}

		// VirtualTerminal hands a whole chunk to the editor, unlike a real terminal whose StdinBuffer splits it into
		// single key sequences, so type one key at a time.
		function typeKeys(terminal: VirtualTerminal, keys: string): void {
			for (const key of keys) terminal.sendInput(key);
		}

		async function viewportText(terminal: VirtualTerminal): Promise<string> {
			await terminal.waitForRender();
			return (await terminal.flushAndGetViewport()).join("\n");
		}

		it("opens the slash command menu for /mode typed while the session is still binding", async () => {
			const t = await startWithGatedSessionStart();
			try {
				typeKeys(t.terminal, "/mode");
				expect(await viewportText(t.terminal)).toContain(MENU_ITEM);
				expect(t.editor.getText()).toBe("/mode");
			} finally {
				await t.cleanup();
			}
		});

		it("keeps /mode and shows its menu once startup finishes after an early gated submit", async () => {
			const t = await startWithGatedSessionStart();
			try {
				typeKeys(t.terminal, "/mode\r");
				const duringStartup = await viewportText(t.terminal);
				expect(duringStartup).toContain("Session is still starting");
				expect(t.editor.getText()).toBe("/mode");

				t.allowSessionStart();
				await t.initializing;
				expect(await viewportText(t.terminal)).toContain(MENU_ITEM);
				expect(t.editor.getText()).toBe("/mode");
			} finally {
				await t.cleanup();
			}
		});

		it("opens the slash command menu for /mode typed after startup", async () => {
			const t = await startWithGatedSessionStart();
			try {
				t.allowSessionStart();
				await t.initializing;
				typeKeys(t.terminal, "/mode");
				expect(await viewportText(t.terminal)).toContain(MENU_ITEM);
				expect(t.editor.getText()).toBe("/mode");
			} finally {
				await t.cleanup();
			}
		});
	});

	it("restores a prompt submitted while managed-tool setup is running", () => {
		const context: StartupSubmitContext = {
			editor: { setText: vi.fn() },
			showStatus: vi.fn(),
		};

		interactiveModePrototype.handleStartupSubmit.call(context, "early prompt");

		expect(context.editor.setText).toHaveBeenCalledWith("early prompt");
		expect(context.showStatus).toHaveBeenCalledWith("Session is still starting");
	});

	it("queues a normal prompt submitted before the input callback is installed", async () => {
		const context = createSubmitContext();
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.(" early prompt ");

		expect(context.pendingUserInputs).toEqual(["early prompt"]);
		expect(context.flushPendingBashComponents).toHaveBeenCalledTimes(1);
		expect(context.editor.addToHistory).toHaveBeenCalledWith("early prompt");
	});

	it("returns queued startup input before installing a new input callback", async () => {
		const context: InputContext = {
			pendingUserInputs: ["queued prompt"],
		};

		await expect(interactiveModePrototype.getUserInput.call(context)).resolves.toBe("queued prompt");
		expect(context.onInputCallback).toBeUndefined();
		expect(context.pendingUserInputs).toEqual([]);
	});
});
