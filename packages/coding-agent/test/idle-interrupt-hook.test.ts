import { type Component, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext, IdleInterruptEvent, IdleInterruptHandler } from "../src/core/extensions/types.ts";
import { KeybindingsManager, type KeyId } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

const ESCAPE = "\x1b";
const CTRL_X = "\x18";

type IdleContext = {
	defaultEditor: CustomEditor;
	editor: CustomEditor;
	session: {
		isStreaming: boolean;
		isBashRunning: boolean;
		abortBash: ReturnType<typeof vi.fn>;
	};
	restoreQueuedMessagesToEditor: ReturnType<typeof vi.fn>;
	isBashMode: boolean;
	updateEditorBorderColor: ReturnType<typeof vi.fn>;
	settingsManager: { getDoubleEscapeAction: () => "tree" | "fork" | "none" };
	lastEscapeTime: number;
	showTreeSelector: ReturnType<typeof vi.fn>;
	showUserMessageSelector: ReturnType<typeof vi.fn>;
	cancelStartupRecovery: ReturnType<typeof vi.fn>;
	ui: { onDebug?: () => void };
	idleInterruptHandlers: Set<IdleInterruptHandler>;
	showError: ReturnType<typeof vi.fn>;
	addIdleInterruptHandler: (handler: IdleInterruptHandler) => () => void;
	dispatchIdleInterrupt: (data: string) => boolean;
};

type IdlePrototype = {
	setupKeyHandlers(this: IdleContext): void;
	addIdleInterruptHandler(this: IdleContext, handler: IdleInterruptHandler): () => void;
	dispatchIdleInterrupt(this: IdleContext, data: string): boolean;
	createExtensionUIContext(this: IdleContext): ExtensionUIContext;
};

const idlePrototype = InteractiveMode.prototype as unknown as IdlePrototype;

class RecordingOverlay implements Component {
	inputs: string[] = [];

	render(): string[] {
		return ["OVERLAY"];
	}

	invalidate(): void {}

	handleInput(data: string): void {
		this.inputs.push(data);
	}
}

let stopTui: (() => void) | undefined;

afterEach(() => {
	stopTui?.();
	stopTui = undefined;
	setKeybindings(new KeybindingsManager());
});

function setup(interrupt?: KeyId): {
	terminal: VirtualTerminal;
	tui: TuiMainScreen;
	editor: CustomEditor;
	ctx: IdleContext;
	ui: ExtensionUIContext;
	events: IdleInterruptEvent[];
} {
	const keybindings = new KeybindingsManager(interrupt ? { "app.interrupt": interrupt } : {});
	setKeybindings(keybindings);
	const terminal = new VirtualTerminal(80, 24);
	const tui = new TuiMainScreen(terminal);
	const editor = new CustomEditor(tui, defaultEditorTheme, keybindings);
	tui.addChild(editor);
	tui.setFocus(editor);
	tui.start();
	stopTui = () => tui.stop();

	const ctx = {
		defaultEditor: editor,
		editor,
		session: {
			isStreaming: false,
			isBashRunning: false,
			abortBash: vi.fn(),
		},
		restoreQueuedMessagesToEditor: vi.fn(),
		isBashMode: false,
		updateEditorBorderColor: vi.fn(),
		settingsManager: { getDoubleEscapeAction: () => "tree" as const },
		lastEscapeTime: 0,
		showTreeSelector: vi.fn(),
		showUserMessageSelector: vi.fn(),
		cancelStartupRecovery: vi.fn(),
		ui: {},
		idleInterruptHandlers: new Set<IdleInterruptHandler>(),
		showError: vi.fn(),
	} as IdleContext;
	ctx.addIdleInterruptHandler = idlePrototype.addIdleInterruptHandler;
	ctx.dispatchIdleInterrupt = idlePrototype.dispatchIdleInterrupt;
	idlePrototype.setupKeyHandlers.call(ctx);

	const events: IdleInterruptEvent[] = [];
	const ui = idlePrototype.createExtensionUIContext.call(ctx);
	ui.onIdleInterrupt((event) => {
		events.push(event);
	});
	return { terminal, tui, editor, ctx, ui, events };
}

describe("idle interrupt hook", () => {
	it("fires for the idle editor and leaves double-Escape in place until a listener handles it", () => {
		const { terminal, ctx, events } = setup();

		terminal.sendInput(ESCAPE);
		expect(events).toEqual([{ keybinding: "app.interrupt", data: ESCAPE }]);
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(ctx.restoreQueuedMessagesToEditor).not.toHaveBeenCalled();

		terminal.sendInput(ESCAPE);
		expect(events).toHaveLength(2);
		expect(ctx.showTreeSelector).toHaveBeenCalledOnce();
	});

	it("suppresses double-Escape only when a listener handles the key, and still notifies every listener", () => {
		const { terminal, ctx, ui } = setup();
		const order: string[] = [];
		ui.onIdleInterrupt(() => {
			order.push("first");
			return { action: "handled" };
		});
		ui.onIdleInterrupt(() => {
			order.push("second");
		});

		terminal.sendInput(ESCAPE);
		terminal.sendInput(ESCAPE);

		expect(order).toEqual(["first", "second", "first", "second"]);
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
		expect(ctx.lastEscapeTime).toBe(0);
	});

	it("does not fire when an overlay is focused, and the overlay still receives the key", () => {
		const { terminal, tui, events } = setup();
		const overlay = new RecordingOverlay();
		tui.showOverlay(overlay);

		terminal.sendInput(ESCAPE);

		expect(overlay.inputs).toEqual([ESCAPE]);
		expect(events).toEqual([]);
	});

	it("does not fire while autocomplete is open", async () => {
		const { terminal, editor, events } = setup();
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({
				items: [{ value: "proof", label: "proof" }],
				prefix: "/",
			}),
			applyCompletion: (lines, cursorLine, _cursorCol, item) => ({
				lines: lines.map((line, index) => (index === cursorLine ? item.value : line)),
				cursorLine,
				cursorCol: item.value.length,
			}),
		});

		terminal.sendInput("/");
		await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
		terminal.sendInput(ESCAPE);

		expect(editor.isShowingAutocomplete()).toBe(false);
		expect(events).toEqual([]);
	});

	it("fires on a rebound interrupt key and not on Escape", () => {
		const { terminal, events, ctx } = setup("ctrl+x");

		terminal.sendInput(ESCAPE);
		expect(events).toEqual([]);
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();

		terminal.sendInput(CTRL_X);
		expect(events).toEqual([{ keybinding: "app.interrupt", data: CTRL_X }]);
	});

	it("aborts a streaming turn and does not fire", () => {
		const { terminal, ctx, events } = setup();
		ctx.session.isStreaming = true;

		terminal.sendInput(ESCAPE);

		expect(ctx.restoreQueuedMessagesToEditor).toHaveBeenCalledExactlyOnceWith({ abort: true });
		expect(events).toEqual([]);
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
	});

	it("aborts a running bash command and does not fire", () => {
		const { terminal, ctx, events } = setup();
		ctx.session.isBashRunning = true;

		terminal.sendInput(ESCAPE);

		expect(ctx.session.abortBash).toHaveBeenCalledOnce();
		expect(events).toEqual([]);
	});

	it("lets the editor leave bash mode without firing", () => {
		const { terminal, editor, ctx, events } = setup();

		terminal.sendInput("!");
		expect(ctx.isBashMode).toBe(true);
		terminal.sendInput(ESCAPE);

		expect(events).toEqual([]);
		expect(editor.getText()).toBe("");
		expect(ctx.isBashMode).toBe(false);
	});

	it("fires while the editor holds text and does not clear it", () => {
		const { terminal, editor, ctx, events } = setup();
		editor.setText("draft");

		terminal.sendInput(ESCAPE);
		terminal.sendInput(ESCAPE);

		expect(events).toHaveLength(2);
		expect(editor.getText()).toBe("draft");
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
	});

	it("stops notifying after unsubscribe", () => {
		const { terminal, ctx, ui } = setup();
		let calls = 0;
		const unsubscribe = ui.onIdleInterrupt(() => {
			calls += 1;
			return { action: "handled" };
		});
		unsubscribe();

		terminal.sendInput(ESCAPE);
		terminal.sendInput(ESCAPE);

		expect(calls).toBe(0);
		expect(ctx.showTreeSelector).toHaveBeenCalledOnce();
	});

	it("is feature-detectable and keeps going when one listener throws", () => {
		const { terminal, ctx, ui } = setup();
		expect(typeof ui.onIdleInterrupt).toBe("function");
		ui.onIdleInterrupt(() => {
			throw new Error("boom");
		});
		ui.onIdleInterrupt(() => ({ action: "handled" }));

		terminal.sendInput(ESCAPE);
		terminal.sendInput(ESCAPE);

		expect(ctx.showError).toHaveBeenCalledWith("Idle interrupt handler error: boom");
		expect(ctx.showTreeSelector).not.toHaveBeenCalled();
	});
});
