// The fold hint takes one visual row. Never replace one remaining row with that hint.
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { withBuiltInRenderers } from "../src/core/tools/renderers/index.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { truncateToVisualLines } from "../src/modes/interactive/components/visual-truncate.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const ui = { requestRender() {}, addInterval: () => ({ dispose() {} }) } as unknown as TUI;
const cases = [
	["write", 10],
	["read", 10],
	["grep", 15],
	["find", 20],
	["ls", 20],
	["custom", 10],
	["unknown", 10],
	["bash", 5],
	["powershell", 5],
] as const;

function tool(name: string, output: string) {
	const definition = withBuiltInRenderers(name, name === "unknown" ? undefined : {});
	const args = name === "write" ? { path: "file.txt", content: output } : { path: "file.txt" };
	const view = new ToolExecutionComponent(name, "id", args, {}, definition, ui, process.cwd());
	if (name !== "write") view.updateResult({ content: [{ type: "text", text: output }], isError: name === "read" });
	return view;
}

beforeAll(() => initTheme("dark"));

describe.each(cases)("%s visual preview", (name, limit) => {
	it("keeps one extra row in place of the hint", () => {
		const output = Array.from({ length: limit + 1 }, (_, i) => `row-${i}`).join("\n");
		const text = stripAnsi(tool(name, output).render(100).join("\n"));
		expect(text).toContain("row-0");
		expect(text).toContain(`row-${limit}`);
		expect(text).not.toContain("to expand");
	});

	it("recounts wrapped rows on resize and preserves the full result on expand", () => {
		const view = tool(name, "界".repeat(40 * (limit + 2)));
		const narrow = view.render(82);
		expect(narrow.every((line) => visibleWidth(line) <= 82)).toBe(true);
		const preview = stripAnsi(narrow.join("\n"));
		expect(preview).toMatch(/2 (more|earlier) lines/);
		if (name === "write") expect(preview).toContain("12 total");
		expect(preview.match(/界/g)).toHaveLength(limit * 40);
		expect(stripAnsi(view.render(162).join("\n"))).not.toContain("to expand");
		view.setExpanded(true);
		expect(stripAnsi(view.render(82).join("\n")).match(/界/g)).toHaveLength((limit + 2) * 40);
	});
});

it("keeps the public no-hint truncation utility strict", () => {
	expect(truncateToVisualLines("one\ntwo", 1, 80).skippedCount).toBe(1);
});

it("keeps the tool's real truncation warning below a folded preview", () => {
	const view = tool("grep", "");
	view.updateResult({
		content: [{ type: "text", text: "x".repeat(80 * 17) }],
		details: { matchLimitReached: 42 },
		isError: false,
	});
	const text = stripAnsi(view.render(82).join("\n"));
	expect(text).toContain("2 more lines");
	expect(text).toContain("[Truncated: 42 matches limit]");
});

it("counts manual shell output after wrapping, without charging the spacer", () => {
	const view = new BashExecutionComponent("echo", ui);
	view.appendOutput("a".repeat(80 * 22));
	view.setComplete(0, false);
	expect(stripAnsi(view.render(82).join("\n"))).toContain("2 more lines");
	expect(stripAnsi(view.render(86).join("\n"))).not.toContain("to expand");
	view.setExpanded(true);
	expect(stripAnsi(view.render(82).join("\n"))).toContain("to collapse");
	expect(view.getOutput()).toHaveLength(80 * 22);
});
