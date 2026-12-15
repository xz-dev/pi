import { Container, getKeybindings, setKeybindings, Text, TuiAltScreen } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, test } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { PendingMessage, PendingMessagesView } from "../src/modes/interactive/components/pending-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

describe("pending message viewport", () => {
	beforeEach(() => initTheme("dark"));
	test("caps the combined pending area at a third of the viewport and reclaims unused rows", async () => {
		const terminal = new VirtualTerminal(60, 30);
		const ui = new TuiAltScreen(terminal, false, "/var/tmp");
		const pending = new Container();
		for (const name of ["first", "second"]) {
			pending.addChild(new Text(Array.from({ length: 8 }, (_, i) => `queued ${name} ${i}`).join("\n"), 0, 0));
		}
		const viewport = createChatViewport({
			document: new Text(Array.from({ length: 50 }, (_, i) => `chat ${i}`).join("\n"), 0, 0),
			pendingMessages: new PendingMessagesView(pending, terminal),
			status: new Container(),
			editor: new Text("top\ndraft\nbottom", 0, 0),
			footer: new Text("footer", 0, 0),
		});
		const count = (prefix: string) => terminal.getViewport().filter((line) => line.startsWith(prefix)).length;
		ui.setLayoutRoot(viewport.root);
		ui.start();
		try {
			await terminal.waitForRender();
			expect(count("queued")).toBe(10);
			expect(count("chat")).toBe(16);
			terminal.resize(60, 20);
			await terminal.waitForRender();
			expect(count("queued")).toBe(6);
			pending.clear();
			pending.addChild(new Text("queued short", 0, 0));
			ui.requestRender();
			await terminal.waitForRender();
			expect(count("chat")).toBe(15);
			pending.clear();
			ui.requestRender();
			await terminal.waitForRender();
			expect(count("chat")).toBe(16);
		} finally {
			ui.stop();
		}
	});

	test("clicks and wheel gestures in a long preview keep the draft and the transcript in place", async () => {
		const previous = getKeybindings();
		const keys = new KeybindingsManager();
		setKeybindings(keys);
		const terminal = new VirtualTerminal(60, 18);
		const ui = new TuiAltScreen(terminal, false, "/var/tmp", { wheelScrollLines: 1 });
		const editor = new CustomEditor(ui, defaultEditorTheme, keys);
		editor.setText("draft\nstill editing");
		const cursor = editor.getCursor();
		const pending = new Container();
		const preview = new PendingMessage({}, false);
		preview.setContent(`Processing: first\n${Array.from({ length: 20 }, (_, i) => `part ${i}`).join("\n")}`);
		pending.addChild(preview);
		const viewport = createChatViewport({
			document: new Text(Array.from({ length: 50 }, (_, i) => `message ${i}`).join("\n"), 0, 0),
			pendingMessages: new PendingMessagesView(pending, terminal),
			status: new Container(),
			editor,
			footer: new Text("footer", 0, 0),
		});
		ui.setLayoutRoot(viewport.root);
		ui.setFocus(editor);
		const row = (text: string) => {
			const index = terminal.getViewport().findIndex((line) => line.includes(text));
			expect(index).toBeGreaterThanOrEqual(0);
			return index + 1;
		};
		const click = (y: number) => {
			terminal.sendInput(`\x1b[<0;3;${y}M`);
			terminal.sendInput(`\x1b[<0;3;${y}m`);
		};
		const checkDraft = () => {
			expect(ui.isFollowingOutput).toBe(true);
			expect(ui.getFocusedComponent()).toBe(editor);
			expect(editor.getCursor()).toEqual(cursor);
			expect(editor.getText()).toBe("draft\nstill editing");
		};
		ui.start();
		try {
			await terminal.waitForRender();
			click(row("Processing:"));
			await terminal.waitForRender();
			checkDraft();
			const top = terminal.getViewport()[0];
			const y = row("part 2");
			for (let i = 0; i < 30; i++) terminal.sendInput(`\x1b[<65;3;${y}M`);
			await terminal.waitForRender();
			checkDraft();
			expect(terminal.getViewport()[0]).toBe(top);
			click(row("part 19"));
			await terminal.waitForRender();
			checkDraft();
			expect(terminal.getViewport().join("\n")).toContain("Processing: first...");
			expect(terminal.getViewport().join("\n")).not.toContain("part 19");
		} finally {
			ui.stop();
			setKeybindings(previous);
		}
	});
});
