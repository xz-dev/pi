// Task 4.2 (openspec/changes/support-concurrent-session-branches, C1b, D2):
// while the first window is between the persisted question and the model reply,
// a second window attaches at that question and does not see the reply.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("fork during an in-flight prompt", () => {
	const dirs: string[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		for (const harness of harnesses) harness.session.dispose();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		harnesses.length = 0;
		dirs.length = 0;
	});

	it("attaches the second window at the persisted question", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "fork-during-prompt-"));
		dirs.push(tempDir);
		let seen: { fork: string | null; texts: string[] } | undefined;
		const harness = await createHarness({
			sessionManagerFactory: () => SessionManager.create(tempDir, tempDir),
			extensionFactories: [
				(pi) => {
					pi.on("message_start", (event) => {
						if (event.message.role !== "assistant" || seen) return;
						const file = harness.sessionManager.getSessionFile();
						if (!file) return;
						const other = SessionManager.open(file, tempDir);
						const texts = other.getBranch().flatMap((entry) => {
							if (entry.type !== "message") return [];
							const content = entry.message.content;
							if (typeof content === "string") return content ? [content] : [];
							return content.flatMap((part) => (part.type === "text" ? [part.text] : []));
						});
						seen = { fork: other.forkPoint(), texts };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("A1")]);
		await harness.session.prompt("Q");
		expect(seen).toBeDefined();
		expect(seen?.texts).toEqual(["Q"]);
		const question = harness.sessionManager.getBranch().find((entry) => {
			if (entry.type !== "message") return false;
			const content = entry.message.content;
			return Array.isArray(content) && content.some((part) => part.type === "text" && part.text === "Q");
		});
		expect(seen?.fork).toBe(question?.id);
	});
});
