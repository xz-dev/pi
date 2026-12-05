import type { AgentMessage, AgentToolResult } from "@earendil-works/pi-agent-core";
import { contentText, type JsonObject, type Message } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "./extensions/types.ts";

const parameters = Type.Object({
	func_data: Type.Object({
		name: Type.String(),
		// The tool-call transport already supplies JSON; the target tool validates its own arguments.
		arguments: Type.Unsafe<JsonObject>({ type: "object", additionalProperties: true }),
	}),
	running_time_sec: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
});

export const LONG_TURN_EXPIRATION_NOTICE = "long-turn-lease-expired";

/** Read the lease identity from the host's typed notice, including after session projection. */
export function readLongTurnNotice(
	message: AgentMessage,
): { id: string; leaseSequence: number; text: string } | undefined {
	if (
		message.role !== "custom" ||
		message.customType !== LONG_TURN_EXPIRATION_NOTICE ||
		message.origin?.type !== "sdk"
	)
		return;
	const details = message.details;
	// Session entries and extension-produced context can contain arbitrary custom details.
	if (typeof details !== "object" || details === null) return;
	const { id, leaseSequence } = details as Record<string, unknown>;
	if (typeof id !== "string" || typeof leaseSequence !== "number") return;
	return { id, leaseSequence, text: contentText(message.content) };
}

/** Collect notices which survived both context transformation and model-message projection. */
export function visibleLongTurnNotices(
	messages: readonly AgentMessage[],
	projected: readonly Message[],
): ReadonlyMap<string, number> {
	const text = new Set<string>();
	for (const message of projected) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") text.add(message.content);
		else for (const part of message.content) if (part.type === "text") text.add(part.text);
	}
	const notices = new Map<string, number>();
	for (const message of messages) {
		const notice = readLongTurnNotice(message);
		if (notice && text.has(notice.text)) notices.set(notice.id, notice.leaseSequence);
	}
	return notices;
}

export type LongTurnInput = Static<typeof parameters>;

export function createLongTurnToolDefinition(
	start: (id: string, input: LongTurnInput, signal: AbortSignal | undefined) => Promise<AgentToolResult<unknown>>,
): ToolDefinition<typeof parameters> {
	return {
		name: "long_turn",
		label: "long_turn",
		description:
			"Use long_turn only when the target tool may run in the background, the call must run asynchronously, and you expect it to take more than 1 minute. Otherwise, call the target tool directly. Put its registered name and original arguments in func_data. This tool returns a session task ID without waiting for the result. The default runtime budget is 600 seconds, or 1–3600 seconds via running_time_sec. For shell tools, keep the command in the foreground of its shell. Use tool_task to list, inspect, renew, cancel, or get the result. The task does not survive this Pi session.",
		parameters,
		executionMode: "sequential",
		execute: (id, input, signal) => start(id, input, signal),
	};
}
