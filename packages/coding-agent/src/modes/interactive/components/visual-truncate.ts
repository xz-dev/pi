/**
 * Shared utility for truncating text to visual lines (accounting for line wrapping).
 * Used by tool renderers and bash-execution.ts for consistent behavior.
 */

import { type Component, Container, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { Theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";

export interface VisualTruncateResult {
	/** The visual lines to display */
	visualLines: readonly string[];
	/** Number of visual lines that were skipped (hidden) */
	skippedCount: number;
}

/**
 * Truncate text to a maximum number of visual lines.
 * This accounts for line wrapping based on terminal width.
 *
 * @param text - The text content (may contain newlines)
 * @param maxVisualLines - Maximum number of visual lines to show
 * @param width - Terminal/render width
 * @param paddingX - Horizontal padding for Text component (default 0).
 *                   Use 0 when result will be placed in a Box (Box adds its own padding).
 *                   Use 1 when result will be placed in a plain Container.
 * @param keep - Which visual lines to keep: the last ones (default) or the first ones.
 * @returns The truncated visual lines and count of skipped lines
 */
export function truncateToVisualLines(
	text: string,
	maxVisualLines: number,
	width: number,
	paddingX: number = 0,
	keep: "start" | "end" = "end",
): VisualTruncateResult {
	if (!text) {
		return { visualLines: [], skippedCount: 0 };
	}

	return sliceVisualLines(new Text(text, paddingX, 0).render(width), maxVisualLines, keep);
}

function sliceVisualLines(
	allVisualLines: readonly string[],
	maxVisualLines: number,
	keep: "start" | "end",
): VisualTruncateResult {
	if (allVisualLines.length <= maxVisualLines) {
		return { visualLines: allVisualLines, skippedCount: 0 };
	}

	const truncatedLines =
		keep === "start" ? allVisualLines.slice(0, maxVisualLines) : allVisualLines.slice(-maxVisualLines);
	const skippedCount = allVisualLines.length - maxVisualLines;

	return { visualLines: truncatedLines, skippedCount };
}

/** A hint costs one row: show the extra row instead if folding would save no space. */
export function previewVisualLines(
	lines: readonly string[],
	limit: number,
	keep: "start" | "end",
): VisualTruncateResult {
	return sliceVisualLines(lines, lines.length === limit + 1 ? lines.length : limit, keep);
}

export interface VisualLinePreviewOptions {
	/** Styled text; may contain newlines. */
	text: string;
	maxVisualLines: number;
	/** Which visual lines to keep. The hint goes before kept end lines and after kept start lines. */
	keep: "start" | "end";
	/** Styled hint line for the given number of hidden visual lines. */
	formatHint: (hidden: number, total: number) => string;
}

/**
 * Collapsed tool output limited to a number of visual lines, like bash output. Limiting logical
 * lines instead lets a single long line (such as minified JSON) wrap across the whole screen.
 * Caches its lines per width, since it renders on every frame for every result in the transcript.
 */
export class VisualLinePreview implements Component {
	private options: VisualLinePreviewOptions;
	private cachedWidth: number | undefined;
	private cachedLines: readonly string[] | undefined;

	constructor(options: VisualLinePreviewOptions) {
		this.options = options;
	}

	render(width: number): readonly string[] {
		if (this.cachedLines === undefined || this.cachedWidth !== width) {
			const { text, maxVisualLines, keep, formatHint } = this.options;
			const all = new Text(text, 0, 0).render(width);
			const preview = previewVisualLines(all, maxVisualLines, keep);
			const lines = preview.visualLines;
			if (preview.skippedCount > 0) {
				const hint = truncateToWidth(formatHint(preview.skippedCount, all.length), width, "...");
				this.cachedLines = keep === "start" ? [...lines, hint] : [hint, ...lines];
			} else {
				this.cachedLines = lines;
			}
			this.cachedWidth = width;
		}
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

/** Keep leading rows of styled output. The caller's header and warnings are outside the preview budget. */
export function toolOutputPreview(text: string, limit: number, expanded: boolean, theme: Theme): Component {
	if (expanded) return new Text(text, 0, 0);
	return new VisualLinePreview({
		text,
		maxVisualLines: limit,
		keep: "start",
		formatHint: (hidden) =>
			`${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
	});
}

/** Present a plain tool result with a spacer and an optional, always visible warning. */
export function plainToolResult(
	output: string,
	limit: number,
	expanded: boolean,
	theme: Theme,
	warning: string,
): Container {
	const result = new Container();
	if (output || warning) result.addChild(new Spacer(1));
	if (output) {
		const text = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");
		result.addChild(toolOutputPreview(text, limit, expanded, theme));
	}
	if (warning) result.addChild(new Text(warning, 0, 0));
	return result;
}
