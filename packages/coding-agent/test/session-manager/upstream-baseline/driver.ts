// Baseline interoperability driver. Runs one session-manager implementation
// (upstream vendored copy or downstream source) in a plain-node subprocess,
// executing a JSON command script read from stdin and printing one JSON result
// per command on stdout. Each driver run is a fresh process, so every "open"
// is a real disk round-trip with no shared in-memory state.
//
// Usage: node driver.ts --impl upstream|downstream --upstream-dir <materialized>
// stdin:  JSON array of commands, see below. "$N" string arguments resolve to
//         the id returned by the Nth earlier append command in the same run.
// stdout: JSON array of per-command results ({id}, {sessionFile}, {snapshot},
//         or {error}).

import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// The drivers run with plain node (native type stripping) and the upstream
// implementation is materialized into a temporary directory, so the package
// specifiers inside the session-manager implementations cannot resolve through
// node_modules (dist builds are intentionally not required). pi-ai maps to the
// narrow source-backed runtime module; pi-agent-core is type-only in both
// implementations but maps to an empty module defensively. cross-spawn is a
// real runtime import of the vendored upstream child-process.ts (never invoked
// on the Linux test paths) and resolves to the workspace's installed copy.
const piAiRuntime = new URL("./pi-ai-runtime.ts", import.meta.url).href;
const emptyModule = "data:text/javascript,export {}";
const crossSpawn = pathToFileURL(createRequire(import.meta.url).resolve("cross-spawn")).href;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-ai") return { url: piAiRuntime, shortCircuit: true };
		if (specifier === "@earendil-works/pi-agent-core") return { url: emptyModule, shortCircuit: true };
		if (specifier === "cross-spawn") return { url: crossSpawn, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

const { values } = parseArgs({
	options: {
		impl: { type: "string" },
		"upstream-dir": { type: "string" },
	},
});

if (values.impl !== "upstream" && values.impl !== "downstream") {
	throw new Error(`--impl must be upstream or downstream, got ${values.impl}`);
}
if (values.impl === "upstream" && !values["upstream-dir"]) {
	throw new Error("--upstream-dir is required for the upstream implementation");
}

const implPath =
	values.impl === "upstream"
		? `${values["upstream-dir"]}/core/session-manager.ts`
		: new URL("../../../src/core/session-manager.ts", import.meta.url).pathname;

const { SessionManager } = await import(implPath);

function userMessage(text: string) {
	return { role: "user", content: text, timestamp: Date.now() };
}

function assistantMessage(text: string) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function previewContent(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	return content
		.map((part) => (part && part.type === "text" ? part.text : `[${part?.type ?? "?"}]`))
		.filter(Boolean)
		.join("\n");
}

// Structural view of the manager surface the driver touches. Kept as plain
// shapes so the same driver drives both implementations without importing
// either one's entry union types.
interface DriverEntry {
	id: string;
	type: string;
	parentId: string | null;
	message?: { role?: string; content?: unknown };
	summary?: string;
	customType?: string;
	targetId?: string;
	label?: string;
	name?: string;
}

interface SessionManagerLike {
	getBranch(): DriverEntry[];
	buildSessionContext(): { messages: Array<{ role: string; content?: unknown }> };
	getLeafId(): string | null;
	getEntryCount(): number;
	getSessionFile(): string | null;
	getSessionId(): string;
	appendMessage(message: unknown): string;
	appendRunState?(state: string): string;
	appendCompaction(summary: string, firstKeptEntryId: string | null, tokensBefore: number): string;
	appendCustomEntry(customType: string, data?: unknown): string;
	appendLabelChange(targetId: string, label: string): string;
	appendSessionInfo(name: string): string;
	appendModelChange(provider: string, modelId: string): string;
	branch(branchFromId: string): void;
	resetLeaf(): void;
}

function snapshot(manager: SessionManagerLike) {
	const branch: Array<{ id: string; type: string; parentId: string | null; role?: string; text?: string }> = manager
		.getBranch()
		.map((entry) => ({
			id: entry.id,
			type: entry.type,
			parentId: entry.parentId ?? null,
			role: entry.message?.role,
			text: previewContent(entry.message?.content) ?? entry.summary ?? entry.customType,
			targetId: (entry as { targetId?: string }).targetId,
			label: (entry as { label?: string }).label,
			name: (entry as { name?: string }).name,
		}));
	let contextMessages: Array<{ role: string; text?: string }> = [];
	let contextError: string | undefined;
	try {
		contextMessages = manager.buildSessionContext().messages.map((message) => ({
			role: message.role,
			text: previewContent(message.content) ?? "",
		}));
	} catch (error) {
		contextError = error instanceof Error ? error.message : String(error);
	}
	return {
		leafId: manager.getLeafId(),
		branch,
		contextMessages,
		contextError,
		entryCount: manager.getEntryCount(),
	};
}

const stdin = await new Promise<string>((resolve, reject) => {
	let data = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		data += chunk;
	});
	process.stdin.on("end", () => resolve(data));
	process.stdin.on("error", reject);
});

const commands = JSON.parse(stdin);
const ids: string[] = [];
const results = [];
let manager: SessionManagerLike | undefined;

function resolveRefs(value: unknown): string | null | undefined {
	if (typeof value === "string" && /^\$\d+$/.test(value)) {
		const index = Number(value.slice(1));
		if (ids[index] === undefined) throw new Error(`reference ${value} has no captured id`);
		return ids[index];
	}
	return value as string | null | undefined;
}

for (const command of commands) {
	try {
		switch (command.cmd) {
			case "create": {
				const created = SessionManager.create(command.cwd, command.sessionDir);
				manager = created;
				results.push({ sessionFile: created.getSessionFile(), sessionId: created.getSessionId() });
				break;
			}
			case "open": {
				const opened = SessionManager.open(command.path, command.sessionDir);
				manager = opened;
				results.push({
					sessionFile: opened.getSessionFile(),
					sessionId: opened.getSessionId(),
					leafId: opened.getLeafId(),
				});
				break;
			}
			default:
				if (!manager) throw new Error("no open session");
				switch (command.cmd) {
					case "appendUser": {
						const id = manager.appendMessage(userMessage(command.text));
						ids.push(id);
						results.push({ id });
						break;
					}
					case "appendAssistant": {
						const id = manager.appendMessage(assistantMessage(command.text));
						ids.push(id);
						results.push({ id });
						break;
					}
					case "appendRunState": {
						const id = manager.appendRunState?.(command.state as string) as string;
						ids.push(id);
						results.push({ id });
						break;
					}
					case "appendCompaction": {
						const id = manager.appendCompaction(
							command.summary,
							resolveRefs(command.firstKeptEntryId) ?? null,
							command.tokensBefore ?? 1,
						);
						ids.push(id);
						results.push({ id });
						break;
					}
					case "appendCustom": {
						const id = manager.appendCustomEntry(command.customType, command.data);
						ids.push(id);
						results.push({ id });
						break;
					}
					case "branch": {
						manager.branch(resolveRefs(command.branchFromId) as string);
						results.push({ ok: true });
						break;
					}
					case "resetLeaf": {
						manager.resetLeaf();
						results.push({ ok: true });
						break;
					}
					case "appendLabel": {
						const id = manager.appendLabelChange(
							resolveRefs(command.targetId) as string,
							command.label as string,
						);
						ids.push(id);
						results.push({ id });
						break;
					}
					case "appendSessionInfo": {
						const id = manager.appendSessionInfo(command.name as string);
						ids.push(id);
						results.push({ id });
						break;
					}
					case "appendModelChange": {
						const id = manager.appendModelChange(command.provider as string, command.modelId as string);
						ids.push(id);
						results.push({ id });
						break;
					}
					case "snapshot": {
						results.push({ snapshot: snapshot(manager) });
						break;
					}
					default:
						throw new Error(`unknown command ${command.cmd}`);
				}
		}
	} catch (error) {
		results.push({ error: error instanceof Error ? error.message : String(error) });
	}
}

process.stdout.write(`${JSON.stringify(results)}\n`);
