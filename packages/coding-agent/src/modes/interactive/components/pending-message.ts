import {
	type Component,
	ScrollView,
	type ScrollViewOptions,
	type Terminal,
	Text,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { keyText } from "./keybinding-hints.ts";

/** Limit only the fullscreen dock's measured height; the scroll layout still uses the entire child. */
export class PendingMessagesView extends ScrollView {
	private readonly terminal: Terminal;

	constructor(messages: Component, terminal: Terminal, options: ScrollViewOptions = {}) {
		super(messages, { ...options, overscroll: "contain" });
		this.terminal = terminal;
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		const limit = Math.floor(this.terminal.rows / 3);
		return lines.length > limit ? lines.slice(0, limit) : lines;
	}
}

/** A single-line preview in the input dock, expandable without taking the draft out of its queue. */
export class PendingMessage extends Text {
	readonly source: object;
	private content = "";
	private expanded: boolean;
	private previewWidth?: number;
	private expandable = false;

	constructor(source: object, expanded: boolean) {
		super("", 1, 0);
		this.source = source;
		this.expanded = expanded;
	}

	setContent(content: string): void {
		if (this.content === content) return;
		this.content = content;
		this.invalidate();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.expandable || event.type !== "click" || event.button !== "left") return undefined;
		this.setExpanded(!this.expanded);
		return { handled: true, preserveScroll: true };
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.invalidate();
	}

	override invalidate(): void {
		super.invalidate();
		this.previewWidth = undefined;
	}

	override render(width: number): readonly string[] {
		if (this.previewWidth !== width) {
			const available = Math.max(1, width - 2);
			const newline = this.content.search(/[\r\n]/);
			this.expandable = newline !== -1 || visibleWidth(this.content) > available;
			let display = this.content;
			if (!this.expanded && this.expandable) {
				const first = newline === -1 ? display : display.slice(0, newline);
				const key = keyText("app.tools.expand");
				const hint = key ? ` (${key} to expand)` : "";
				// Keep the label readable when the dock is too narrow for the shortcut.
				const labelWidth = first.indexOf(": ") + 2;
				const suffix = available > labelWidth + visibleWidth(hint) + 3 ? `...${hint}` : "...";
				display = truncateToWidth(first, available - visibleWidth(suffix), "") + suffix.slice(0, available);
			}
			this.setText(theme.fg("dim", display));
			this.previewWidth = width;
		}
		return super.render(width);
	}
}
