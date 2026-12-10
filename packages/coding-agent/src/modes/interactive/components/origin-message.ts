import type { MessageOrigin, UserMessage } from "@earendil-works/pi-ai";
import {
	Box,
	type Component,
	Container,
	hasBackgroundAtColumn,
	Image,
	MouseRegion,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import type { MessageRenderer } from "../../../core/extensions/types.ts";
import { type CustomMessage, hasMeaningfulContent } from "../../../core/messages.ts";
import { theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

export function formatMessageOrigin(origin: MessageOrigin | undefined): string {
	switch (origin?.type) {
		case "extension":
			return `Extension · ${origin.extensionName ?? origin.extensionId}`;
		case "rpc":
			return "RPC";
		case "cli":
			return "CLI";
		case "sdk":
			return "SDK";
		case "interactive":
			return "Interactive";
		default:
			return "Source unrecorded";
	}
}

/** Core-owned attribution shell, independent of extension body renderers. */
export class OriginMessageComponent extends Container {
	private readonly message: UserMessage | CustomMessage;
	private readonly renderer?: MessageRenderer;
	private expanded = false;
	private canToggle = false;
	private outputPad: number;
	private showImages: boolean;
	private imageWidthCells: number;

	constructor(
		message: UserMessage | CustomMessage,
		renderer?: MessageRenderer,
		outputPad = 1,
		showImages = true,
		imageWidthCells = 60,
	) {
		super();
		this.message = message;
		this.renderer = renderer;
		this.outputPad = outputPad;
		this.showImages = showImages;
		this.imageWidthCells = imageWidthCells;
		this.rebuild();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.rebuild();
	}
	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.rebuild();
	}
	setShowImages(show: boolean): void {
		this.showImages = show;
		this.rebuild();
	}
	setImageWidthCells(width: number): void {
		this.imageWidthCells = width;
		this.rebuild();
	}
	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	private toggleOnClick(component: Component, titleRow: number): MouseRegion {
		// Body children still handle their own clicks first.
		return new MouseRegion(component, (event) => {
			if (event.type !== "click" || event.button !== "left" || !this.canToggle) return undefined;
			const painted = component.render(event.width)[event.y];
			if (!painted || !hasBackgroundAtColumn(painted, event.x)) return undefined;
			const row = event.screenY - event.y + titleRow;
			this.setExpanded(!this.expanded);
			const nextTitleRow = this.message.role === "custom" && !this.message.display && !this.expanded ? 0 : 1;
			return { handled: true, scrollAnchor: { row, delta: nextTitleRow - titleRow } };
		});
	}

	private rebuild(): void {
		this.clear();
		this.canToggle = false;
		if (!hasMeaningfulContent(this.message.content)) return;
		this.addChild(new Spacer(1));
		this.canToggle = this.message.role === "custom" && !this.message.display;
		if (this.canToggle && !this.expanded) {
			// Collapsed hidden message: one low-key italic line, background under the text only.
			const line = new Text(
				theme.bg(
					"toolPendingBg",
					theme.italic(theme.fg("muted", `[${formatMessageOrigin(this.message.origin)} · hidden]`)),
				),
				0,
				0,
			);
			this.addChild(this.toggleOnClick(line, 0));
			return;
		}
		const box = new Box(this.outputPad, 1, (text) => theme.bg("toolPendingBg", text));
		box.addChild(new Text(theme.fg("muted", `[${formatMessageOrigin(this.message.origin)}]`), 0, 0));
		this.addChild(this.toggleOnClick(box, 1));

		let body: ReturnType<MessageRenderer>;
		if (this.renderer && this.message.role === "custom") {
			try {
				body = this.renderer(this.message, { expanded: this.expanded, outputPad: 0, keyText, keyHint }, theme);
			} catch {
				/* Fall back to the stored body, retaining the source heading. */
			}
		}
		if (body) {
			this.canToggle ||= body.canExpand !== false;
			const component = body;
			box.addChild({
				render: (width) =>
					component.render(width).map((line) =>
						// Keep image and link protocols; replace text styling with the uniform source-message color.
						theme.fg("muted", line.replace(/\x1b\[[0-9;:]*m/g, "")),
					),
				invalidate: () => component.invalidate(),
				handleMouse: component.handleMouse?.bind(component),
			});
			return;
		}
		const content =
			typeof this.message.content === "string"
				? [{ type: "text" as const, text: this.message.content }]
				: this.message.content;
		for (const part of content) {
			if (part.type === "text") {
				const lines = part.text.replace(/\x1b\[[0-9;:]*m/g, "").split("\n");
				this.canToggle ||= lines.length > 10;
				box.addChild(new Text(theme.fg("muted", (this.expanded ? lines : lines.slice(0, 10)).join("\n")), 0, 0));
			} else if (this.showImages) {
				box.addChild(
					new Image(
						part.data,
						part.mimeType,
						{ fallbackColor: (text) => theme.fg("muted", text) },
						{ maxWidthCells: this.imageWidthCells },
					),
				);
			} else {
				box.addChild(new Text(theme.fg("muted", `[image: ${part.mimeType}]`), 0, 0));
			}
		}
	}
}
