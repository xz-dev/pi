import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component, TUI, TuiInputListener } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class EmptyContent implements Component {
	render(): string[] {
		return [];
	}
	invalidate(): void {}
}

class FocusedOverlay implements Component {
	inputs: string[] = [];
	handleInput(data: string): void {
		this.inputs.push(data);
	}
	render(): string[] {
		return [];
	}
	invalidate(): void {}
}

function setup() {
	const terminal = new VirtualTerminal(80, 24);
	const tui: TUI = new TuiMainScreen(terminal);
	const overlay = new FocusedOverlay();
	tui.addChild(new EmptyContent());
	tui.start();
	tui.showOverlay(overlay);
	return { terminal, tui, overlay };
}

describe("unconsumed input listeners", () => {
	it("does not deliver a key a focused overlay consumed", () => {
		const { terminal, tui, overlay } = setup();
		try {
			const received: string[] = [];
			tui.addUnconsumedInputListener((data) => {
				received.push(data);
			});
			terminal.sendInput("\x1b");
			assert.deepStrictEqual(overlay.inputs, ["\x1b"]);
			assert.deepStrictEqual(received, []);
		} finally {
			tui.stop();
		}
	});

	it("does not deliver a key a visible overlay owns even when it handles nothing", () => {
		const terminal = new VirtualTerminal(80, 24);
		const tui: TUI = new TuiMainScreen(terminal);
		const overlay = new FocusedOverlay();
		tui.addChild(new EmptyContent());
		tui.start();
		try {
			tui.showOverlay(overlay);
			const received: string[] = [];
			tui.addUnconsumedInputListener((data) => {
				received.push(data);
			});
			terminal.sendInput("\x1b");
			assert.deepStrictEqual(received, []);
		} finally {
			tui.stop();
		}
	});

	it("delivers input no focused UI consumed and keeps the existing listener order first", () => {
		const terminal = new VirtualTerminal(80, 24);
		const tui: TUI = new TuiMainScreen(terminal);
		const editor = new FocusedOverlay();
		tui.addChild(new EmptyContent());
		tui.start();
		try {
			tui.setFocus(editor);
			const order: string[] = [];
			const existing: TuiInputListener = () => {
				order.push("existing");
			};
			tui.addInputListener(existing);
			tui.addUnconsumedInputListener((data) => {
				order.push(`unconsumed:${data}`);
			});
			terminal.sendInput("x");
			assert.deepStrictEqual(order, ["existing", "unconsumed:x"]);
		} finally {
			tui.stop();
		}
	});

	it("stops at the first unconsumed listener that consumes the key", () => {
		const terminal = new VirtualTerminal(80, 24);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.addChild(new EmptyContent());
		tui.start();
		try {
			const received: string[] = [];
			tui.addUnconsumedInputListener(() => ({ consume: true }));
			tui.addUnconsumedInputListener((data) => {
				received.push(data);
			});
			terminal.sendInput("y");
			assert.deepStrictEqual(received, []);
		} finally {
			tui.stop();
		}
	});

	it("unsubscribes a listener", () => {
		const terminal = new VirtualTerminal(80, 24);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.addChild(new EmptyContent());
		tui.start();
		try {
			let calls = 0;
			const unsubscribe = tui.addUnconsumedInputListener(() => {
				calls++;
			});
			terminal.sendInput("a");
			unsubscribe();
			terminal.sendInput("b");
			assert.strictEqual(calls, 1);
		} finally {
			tui.stop();
		}
	});
});
