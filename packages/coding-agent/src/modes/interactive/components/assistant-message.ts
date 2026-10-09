import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	clipLineStart,
	countVisibleGraphemes,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	sliceByColumn,
	Spacer,
	stripTerminalSequences,
	Text,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import type { ThinkingDisplayMode } from "../../../core/settings-manager.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

export type { ThinkingDisplayMode };

/** Muted prefix marking omitted thinking content: `… (N chars) ` when it fits, `… ` otherwise. */
function omissionHintText(hidden: number): string {
	return `\u2026 (${hidden} chars) `;
}

const BARE_HINT = "\u2026 ";
const MINIMAL_HINT = "\u2026";
const NEWLINE_MARK = "\u21a9 ";

/**
 * One styled reasoning row: a rolling tail window over the fully rendered
 * Markdown buffer, with line breaks shown as a muted `↩ ` so newlines never
 * reset the row. New text pushes old content off the left edge; the muted
 * `… (N chars)` hint reports hidden rendered-body grapheme clusters. Live and
 * completed runs use the identical algorithm, so thinking_end changes nothing.
 */
class ThinkingPreviewText implements Component {
	private readonly text: string;
	private readonly paddingX: number;
	private readonly markdownTheme: MarkdownTheme;
	private readonly transform: (markdown: string, availableWidth: number) => string;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		text: string,
		paddingX: number,
		markdownTheme: MarkdownTheme,
		transform: (markdown: string, availableWidth: number) => string,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.markdownTheme = markdownTheme;
		this.transform = transform;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}
		if (width <= 0) {
			const result = [""];
			this.cachedWidth = width;
			this.cachedLines = result;
			return result;
		}
		const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const availableWidth = Math.max(1, width - paddingX * 2);
		// Render the entire buffer with Markdown first; crop styled output below.
		const rendered = new Markdown(
			this.text,
			0,
			0,
			{ ...this.markdownTheme, codeBlockBorder: () => "" },
			{ color: (text) => theme.fg("thinkingText", text), italic: true },
			{ transform: this.transform, overflow: "preserve" },
		).render(availableWidth);
		// A single-row preview cannot display terminal image rows; blank rows add no content.
		const textLines = rendered.filter(
			(line) =>
				!line.includes("\x1b_G") && !line.includes("\x1b]1337;") && stripTerminalSequences(line).trim().length > 0,
		);
		// The mark hugs the previous text: drop trailing spaces, keeping trailing SGR codes.
		const bodyLines = textLines.map((line, i) =>
			i < textLines.length - 1 ? line.replace(/ +((?:\x1b\[[0-9;]*m)*)$/, "$1") : line,
		);
		const tail = theme.italic(bodyLines.join(`\x1b[0m${theme.italic(theme.fg("muted", NEWLINE_MARK))}`));
		// The omission count reports body graphemes only, so hidden `↩ ` marks are excluded.
		const markEnds: number[] = [];
		let position = 0;
		for (const line of bodyLines.slice(0, -1)) {
			position += countVisibleGraphemes(line);
			markEnds.push(position);
			position += NEWLINE_MARK.length;
		}
		const hiddenBody = (hidden: number) =>
			hidden - markEnds.reduce((sum, start) => sum + Math.min(NEWLINE_MARK.length, Math.max(0, hidden - start)), 0);

		let content: string;
		if (visibleWidth(tail) <= availableWidth) {
			// Nothing omitted: show the styled body without a false ellipsis.
			content = tail;
		} else {
			// Pick a self-consistent hint/body pair: hint width depends on the count's
			// digit length, and the count depends on the kept suffix. Digit length is
			// monotone in the hidden count, so converge upward; if the counted form
			// cannot coexist with its own suffix, fall back once to the bare ellipsis.
			let hint = MINIMAL_HINT;
			let clipped = clipLineStart(tail, Math.max(0, availableWidth - visibleWidth(hint)));
			for (;;) {
				const total = hiddenBody(clipped.hidden);
				const candidate = omissionHintText(total);
				const bodyWidth = availableWidth - visibleWidth(candidate);
				if (bodyWidth <= 0) {
					// Even the counted form alone does not fit; go bare.
					hint = availableWidth >= visibleWidth(BARE_HINT) ? BARE_HINT : MINIMAL_HINT;
					clipped = clipLineStart(tail, Math.max(0, availableWidth - visibleWidth(hint)));
					break;
				}
				const next = clipLineStart(tail, bodyWidth);
				if (hiddenBody(next.hidden) === total) {
					// Self-consistent: the printed count equals the true hidden count.
					// But if the counted form hides a final wide grapheme that fits with
					// the bare hint, the newest content wins over the count.
					const bare = availableWidth >= visibleWidth(BARE_HINT) ? BARE_HINT : MINIMAL_HINT;
					const bareClipped = clipLineStart(tail, availableWidth - visibleWidth(bare));
					if (next.width === 0 && bareClipped.width > 0) {
						hint = bare;
						clipped = bareClipped;
					} else {
						hint = candidate;
						clipped = next;
					}
					break;
				}
				hint = candidate;
				clipped = next;
			}
			content = `${theme.italic(theme.fg("muted", hint))}${clipped.text}`;
		}

		const line = `${" ".repeat(paddingX)}${content}\x1b[0m${" ".repeat(paddingX)}`;
		const paddingNeeded = Math.max(0, width - visibleWidth(line));
		const result = [line + " ".repeat(paddingNeeded)];
		this.cachedWidth = width;
		this.cachedLines = result;
		return result;
	}
}

/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text" | "thinking";
	markdown: Markdown;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private thinkingDisplayMode: ThinkingDisplayMode;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	private failureText: string | null | undefined;
	private hasToolCalls = false;
	private isStreaming = false;
	private messageId?: string;
	private timestamp?: string;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private markdownSlots: MarkdownSlot[] = [];
	private zoneLines?: { source: readonly string[]; lines: string[] };
	private thinkingBulkOverride: boolean | null = null;
	private activeThinkingContentIndex: number | null = null;

	constructor(
		message?: AssistantMessage,
		thinkingDisplayMode: ThinkingDisplayMode = "preview",
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();

		this.thinkingDisplayMode = thinkingDisplayMode;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setThinkingDisplayMode(mode: ThinkingDisplayMode): void {
		this.thinkingDisplayMode = mode;
		this.thinkingVisibilityOverrides.clear();
		this.thinkingBulkOverride = null;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	/** Bulk expand/collapse (Ctrl+O): overrides every run and clears per-run mouse overrides. */
	setExpanded(expanded: boolean): void {
		this.thinkingBulkOverride = expanded;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	/** null defers failure display until the session decides its final outcome. */
	setFailureText(text: string | null | undefined): void {
		this.failureText = text;
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown takes its padding at construction.
		this.markdownSlots = [];
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}

	updateContent(
		message: AssistantMessage,
		isStreaming = this.isStreaming,
		activeThinkingContentIndex: number | null = this.activeThinkingContentIndex,
	): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		if (!isStreaming) {
			this.activeThinkingContentIndex = null;
		} else {
			this.activeThinkingContentIndex = activeThinkingContentIndex;
		}

		// Clear content container
		this.contentContainer.clear();
		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (kind: MarkdownSlot["kind"], text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === kind ? slot.markdown : create();
			markdown.setText(text);
			this.markdownSlots.push({ kind, markdown });
			return markdown;
		};

		// Spacers are added lazily, right before the next visible content block. This puts a blank
		// line before the first visible block and after each visible thinking run that is followed
		// by more visible content, while hidden thinking runs without a label contribute nothing.
		let needsSpacer = true;
		const addVisibleChild = (child: Component) => {
			if (needsSpacer) {
				this.contentContainer.addChild(new Spacer(1));
				needsSpacer = false;
			}
			this.contentContainer.addChild(child);
		};

		// Render content in order
		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				addVisibleChild(
					markdownBlock(
						"text",
						text,
						() =>
							new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
								transform: createMarkdownTransform(
									"assistant",
									() => this.isStreaming,
									this.markdownTransformers,
									this.messageId,
									this.timestamp,
								),
							}),
					),
				);
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking") {
						break;
					}
					const thinking = thinkingContent.thinking;
					if (thinking.trim()) {
						thinkingBlocks.push(thinking);
					}
				}
				i--;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const override = this.thinkingVisibilityOverrides.get(runIndex);
				const expanded = override ?? this.thinkingBulkOverride ?? this.thinkingDisplayMode === "expanded";
				// Folded preview-mode runs show the same rolling tail window while live and after completion.
				const showPreview = this.thinkingDisplayMode === "preview" && !expanded;
				// Keep upstream's empty hidden-label behavior, including no spacer.
				if (!showPreview && !expanded && !this.hiddenThinkingLabel.trim()) continue;

				let thinkingComponent: Component;
				if (showPreview) {
					const transform = createMarkdownTransform(
						"assistant-thinking",
						() => this.isStreaming,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					);
					thinkingComponent = new ThinkingPreviewText(
						thinkingBlocks.join("\n\n"),
						this.outputPad,
						this.markdownTheme,
						transform,
					);
				} else if (expanded) {
					const thinking = thinkingBlocks.map((block) => block.trim()).join("\n\n");
					thinkingComponent = markdownBlock(
						"thinking",
						thinking,
						() =>
							new Markdown(
								thinking,
								this.outputPad,
								0,
								this.markdownTheme,
								{
									color: (text: string) => theme.fg("thinkingText", text),
									italic: true,
								},
								{
									transform: createMarkdownTransform(
										"assistant-thinking",
										() => this.isStreaming,
										this.markdownTransformers,
										this.messageId,
										this.timestamp,
									),
								},
							),
					);
				} else {
					thinkingComponent = new Text(
						theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)),
						this.outputPad,
						0,
					);
				}
				addVisibleChild(
					new MouseRegion(thinkingComponent, (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						const row = thinkingComponent.render(event.width)[event.y];
						if (!row) return undefined;
						// Include the whole grapheme under the pointer, even on the second cell of a wide glyph.
						const prefix = sliceByColumn(stripTerminalSequences(row), 0, event.x + 1);
						if (visibleWidth(prefix.trimEnd()) <= event.x) return undefined;
						this.thinkingVisibilityOverrides.set(runIndex, !expanded);
						if (this.lastMessage) this.updateContent(this.lastMessage);
						return { handled: true };
					}),
				);
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				needsSpacer = true;
			}
		}

		// Model failures belong to the assistant, not its unexecuted tool previews.
		// The session owns retry decisions; this component only renders their outcome.
		this.hasToolCalls = message.content.some((c) => c.type === "toolCall");
		if (message.stopReason === "length") {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(
				new Text(theme.fg("error", "Response was truncated before completion."), this.outputPad, 0),
			);
		} else if (this.failureText !== null) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					this.failureText ??
					(message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted");
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(new Text(theme.fg("error", abortMessage), this.outputPad, 0));
			} else if (message.stopReason === "error") {
				const errorMsg = this.failureText ?? (message.errorMessage || "Unknown error");
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(new Text(theme.fg("error", `Error: ${errorMsg}`), this.outputPad, 0));
			}
		}
	}
}
