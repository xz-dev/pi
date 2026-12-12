import {
	type Component,
	Container,
	dispatchMouseEvent,
	type TuiMouseEvent,
	truncateToWidth,
} from "@earendil-works/pi-tui";

/** Explicit compact presentation for built-in selectors; ordinary containers stay unbounded. */
export abstract class SelectorPanel extends Container {
	private compactView?: Container;

	protected abstract getCompactView(width: number, height: number): Container;

	override render(width: number): readonly string[] {
		this.compactView = undefined;
		return super.render(width);
	}

	renderInBounds(width: number, height: number): readonly string[] {
		const natural = this.render(width);
		const available = Math.max(0, Math.floor(height));
		// Even a zero allocation must update the compact view's input eligibility.
		if (natural.length <= available) return natural;
		this.compactView = this.getCompactView(width, available);
		return this.compactView.render(width).slice(0, available);
	}

	override handleMouse(event: TuiMouseEvent) {
		return this.compactView ? this.compactView.handleMouse(event) : super.handleMouse(event);
	}
}

/** Keep the retry key visible before spending scarce rows on general model selector help. */
export function compactModelFooter(
	width: number,
	height: number,
	status: Component | undefined,
	help: Component,
): Component[] {
	if (!status) return [help];
	const rows = height - 2; // Reserve the search field and one model.
	if (rows <= 0) return [];
	const lines = status.render(width);
	if (lines.length < rows) return [status, help];
	// compactSelector would replace the last status line with its resize hint.
	return [{ render: () => lines.slice(-rows), invalidate: () => {} }];
}

/** Compose essential headers and a height-aware list; footer content is supplemental help. */
export function compactSelector(
	width: number,
	height: number,
	header: readonly Component[],
	list: Component | ((height: number) => readonly string[]),
	footer: readonly Component[] = [],
): Container {
	const view = new Container();
	const headerLines = header.flatMap((component) => component.render(width));
	const headerHeight = headerLines.length;
	const footerLines = footer.flatMap((component) => component.render(width));
	const visibleFooter = footerLines.slice(0, Math.max(0, height - headerHeight - 1));
	if (visibleFooter.length > 0 && visibleFooter.length < footerLines.length) {
		visibleFooter[visibleFooter.length - 1] = truncateToWidth("… resize for full details", width);
	}
	if (headerHeight >= height) {
		view.addChild({
			render: () =>
				height > 0
					? [...headerLines.slice(0, height - 1), truncateToWidth("… resize for full details", width)]
					: [],
			invalidate: () => {},
		});
	} else {
		for (const component of header) view.addChild(component);
	}
	const listHeight = Math.max(0, height - headerHeight - visibleFooter.length);
	view.addChild({
		render: () =>
			typeof list === "function"
				? list(listHeight)
				: (list.renderInBounds?.(width, listHeight) ?? list.render(width)),
		handleMouse: (event) => (typeof list === "function" ? undefined : dispatchMouseEvent(list, event)),
		invalidate: () => {
			if (typeof list !== "function") list.invalidate();
		},
	});
	view.addChild({ render: () => visibleFooter, invalidate: () => {} });
	return view;
}
