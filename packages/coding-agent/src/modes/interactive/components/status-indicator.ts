import { type Component, Loader, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import type { WorkingIndicatorOptions } from "../../../core/extensions/index.ts";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { keyText } from "./keybinding-hints.ts";

export type StatusIndicatorKind = "working" | "retry" | "compaction" | "branchSummary" | "backgroundCompaction";

export class StatusIndicator extends Loader {
	readonly kind: StatusIndicatorKind;

	constructor(
		kind: StatusIndicatorKind,
		ui: TUI,
		spinnerColorFn: (str: string) => string,
		messageColorFn: (str: string) => string,
		message: string,
		indicator?: WorkingIndicatorOptions,
	) {
		super(ui, spinnerColorFn, messageColorFn, message, indicator);
		this.kind = kind;
	}

	renderInBorder(width: number): string {
		const line = super.render(width + 2)[1] ?? "";
		return truncateToWidth(line.startsWith(" ") ? line.slice(1).trimEnd() : line.trimEnd(), width, "");
	}

	renderSpinnerInBorder(width: number): string {
		return truncateToWidth(this.getRenderedIndicator(), width, "");
	}

	dispose(): void {
		this.stop();
	}
}

export type StatusIndicatorRenderer = Pick<StatusIndicator, "renderInBorder" | "renderSpinnerInBorder">;

/** A view of independently owned indicators; it creates no animation timers. */
export class StatusIndicatorGroup implements Component, StatusIndicatorRenderer {
	private readonly indicators: readonly StatusIndicator[];
	private readonly borderColor: (text: string) => string;

	constructor(indicators: readonly StatusIndicator[], borderColor: (text: string) => string) {
		this.indicators = indicators;
		this.borderColor = borderColor;
	}

	invalidate(): void {
		for (const indicator of this.indicators) indicator.invalidate();
	}

	render(width: number): string[] {
		const available = Math.max(0, width - 2);
		const label = this.indicators
			.map((indicator) => indicator.renderInBorder(available))
			.join(theme.fg("muted", " | "));
		return ["", width > 0 ? ` ${truncateToWidth(label, available, "")}${width > 1 ? " " : ""}` : ""];
	}

	renderInBorder(width: number): string {
		return truncateToWidth(
			this.indicators.map((indicator) => indicator.renderInBorder(width)).join(this.borderColor(" ── ")),
			width,
			"",
		);
	}

	renderSpinnerInBorder(width: number): string {
		return truncateToWidth(
			this.indicators.map((indicator) => indicator.renderSpinnerInBorder(width)).join(this.borderColor(" ── ")),
			width,
			"",
		);
	}
}

export class WorkingStatusIndicator extends StatusIndicator {
	private baseMessage: string;
	private decorateMessage?: (message: string) => string;

	constructor(ui: TUI, message: string, indicator?: WorkingIndicatorOptions, colorFn?: (text: string) => string) {
		super(
			"working",
			ui,
			colorFn ?? ((text) => theme.fg("accent", text)),
			colorFn ?? ((text) => theme.fg("muted", text)),
			message,
			indicator,
		);
		this.baseMessage = message;
	}

	setMessageDecorator(decorateMessage: (message: string) => string): void {
		this.decorateMessage = decorateMessage;
		this.refreshMessage();
	}

	override setMessage(message: string): void {
		this.baseMessage = message;
		this.refreshMessage();
	}

	refreshMessage(): void {
		super.setMessage(this.decorateMessage?.(this.baseMessage) ?? this.baseMessage);
	}
}

export class RetryStatusIndicator extends StatusIndicator {
	private countdown: CountdownTimer | undefined;

	constructor(ui: TUI, attempt: number, maxAttempts: number | "forever", delayMs: number) {
		const limit = maxAttempts === "forever" ? "∞" : maxAttempts;
		const retryMessage = (seconds: number) =>
			`Retrying (${attempt}/${limit}) in ${seconds}s... (${keyText("app.interrupt")} to cancel)`;
		super(
			"retry",
			ui,
			(spinner) => theme.fg("warning", spinner),
			(text) => theme.fg("muted", text),
			retryMessage(Math.ceil(delayMs / 1000)),
		);
		this.countdown = new CountdownTimer(
			delayMs,
			ui,
			(seconds) => {
				this.setMessage(retryMessage(seconds));
			},
			() => {
				this.countdown = undefined;
			},
		);
	}

	override dispose(): void {
		this.countdown?.dispose();
		this.countdown = undefined;
		super.dispose();
	}
}

export type CompactionStatusReason = "manual" | "threshold" | "overflow";

export class CompactionStatusIndicator extends StatusIndicator {
	constructor(ui: TUI, reason: CompactionStatusReason, colorFn?: (text: string) => string) {
		const cancelHint = `(${keyText("app.interrupt")} to cancel)`;
		const label =
			reason === "manual"
				? `Compacting context... ${cancelHint}`
				: `${reason === "overflow" ? "Context overflow detected, " : ""}Auto-compacting... ${cancelHint}`;
		super(
			"compaction",
			ui,
			colorFn ?? ((spinner) => theme.fg("accent", spinner)),
			colorFn ?? ((text) => theme.fg("muted", text)),
			label,
		);
	}
}

export class BranchSummaryStatusIndicator extends StatusIndicator {
	constructor(ui: TUI) {
		super(
			"branchSummary",
			ui,
			(spinner) => theme.fg("accent", spinner),
			(text) => theme.fg("muted", text),
			`Summarizing branch... (${keyText("app.interrupt")} to cancel)`,
		);
	}
}

export class IdleStatus implements Component {
	invalidate(): void {
		// No cached state to invalidate.
	}

	render(width: number): string[] {
		const emptyLine = " ".repeat(width);
		return [emptyLine, emptyLine];
	}
}
