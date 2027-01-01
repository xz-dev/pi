import {
	type AgentTool,
	createManagedExecutionReplay,
	isManagedExecutionActive,
	MAX_RENEWAL_SECONDS,
	type ManagedExecutionCancelResult,
	type ManagedExecutionInfo,
	type ManagedExecutionOutcome,
} from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";

// Flat object schema: root-level anyOf unions are rejected by strict JSON-schema
// constrained sampling and stripped by OpenAI-compatible gateways, which made
// models emit {} and loop on validation errors.
const toolTaskSchema = Type.Object({
	action: Type.Union([
		Type.Literal("list"),
		Type.Literal("info"),
		Type.Literal("wait"),
		Type.Literal("cancel"),
		Type.Literal("renew"),
	]),
	id: Type.Optional(Type.String({ description: "Managed task ID as a string, not a process ID or tool call ID." })),
	status: Type.Optional(Type.Literal("running")),
	timeoutSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1800 })),
	running_time_sec: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_RENEWAL_SECONDS })),
});

type ToolTaskInput = Static<typeof toolTaskSchema>;

function requireId(input: ToolTaskInput): string {
	if (input.id === undefined) {
		throw new Error(`action "${input.action}" requires argument "id" (task ID string).`);
	}
	return input.id;
}

function requireTimeoutSeconds(input: ToolTaskInput): number {
	if (input.timeoutSeconds === undefined) {
		throw new Error(`action "wait" requires argument "timeoutSeconds" (number > 0 and <= 1800).`);
	}
	return input.timeoutSeconds;
}

export function formatManagedTask(task: ManagedExecutionInfo): string {
	return `Task ID: "${task.id}" | ${task.kind} ${task.status} ${task.toolName} (Tool Call ID: ${task.toolCallId})`;
}

export function createToolTaskTool(managedExecutions: {
	list(): ManagedExecutionInfo[];
	info(id: string): ManagedExecutionInfo | undefined;
	wait(id: string, timeoutSeconds: number): Promise<ManagedExecutionOutcome>;
	cancelAndWait(id: string): Promise<ManagedExecutionCancelResult>;
	renew(id: string, seconds: number): ManagedExecutionInfo;
}): AgentTool<typeof toolTaskSchema> {
	return {
		name: "tool_task",
		label: "tool_task",
		description: `List, inspect, wait for, renew, or cancel managed background tool executions. A background_process is a plugin's child process with a 30-minute initial budget. Its result reports process exit, not the plugin's output. list optionally accepts status: running, including tasks awaiting renewal or still stopping. info/cancel require id; cancel waits for cleanup if the task has a native owner, otherwise only requests cancellation. wait also requires timeoutSeconds; renew also requires running_time_sec (1–${MAX_RENEWAL_SECONDS} seconds, up to 6 hours).`,
		parameters: toolTaskSchema,
		executionMode: "sequential",
		async execute(_toolCallId, input: Static<typeof toolTaskSchema>) {
			switch (input.action) {
				case "list": {
					const all = managedExecutions.list();
					const tasks = input.status === "running" ? all.filter(isManagedExecutionActive) : all;
					return {
						content: [
							{
								type: "text",
								text:
									tasks.length > 0 ? tasks.map(formatManagedTask).join("\n") : "No managed tool executions.",
							},
						],
						details: { tasks },
					};
				}
				case "info": {
					const task = managedExecutions.info(requireId(input));
					if (!task) throw new Error(`Task ID: ${JSON.stringify(input.id)}\nUnknown managed tool execution.`);
					const lines = [formatManagedTask(task), `Started: ${new Date(task.startedAt).toISOString()}`];
					if (task.completedAt !== undefined) lines.push(`Finished: ${new Date(task.completedAt).toISOString()}`);
					if (task.cancelReason) lines.push(`Cancellation reason: ${task.cancelReason}`);
					if (task.cleanup) {
						lines.push(
							task.cleanup.unconfirmed
								? "Process-tree cleanup unconfirmed."
								: `Process-tree cleanup confirmed (${task.cleanup.scope}).`,
						);
					}
					return { content: [{ type: "text", text: lines.join("\n") }], details: { task } };
				}
				case "renew": {
					const id = requireId(input);
					if (input.running_time_sec === undefined) {
						throw new Error(
							`action "renew" requires argument "running_time_sec" (integer between 1 and ${MAX_RENEWAL_SECONDS}).`,
						);
					}
					const task = managedExecutions.renew(id, input.running_time_sec);
					return {
						content: [
							{
								type: "text",
								text: `Task ID: "${id}"\nRuntime budget renewed for ${input.running_time_sec} seconds.`,
							},
						],
						details: { task },
					};
				}
				case "wait": {
					return createManagedExecutionReplay(
						await managedExecutions.wait(requireId(input), requireTimeoutSeconds(input)),
					);
				}
				case "cancel": {
					const id = requireId(input);
					const cancellation = await managedExecutions.cancelAndWait(id);
					const cancellationRequested = cancellation.disposition === "requested";
					let text: string;
					switch (cancellation.disposition) {
						case "requested":
							text = `Cancellation requested.`;
							break;
						case "already_requested":
							text = `Cancellation was already requested.`;
							break;
						case "already_terminal":
							text = `This task is already ${cancellation.status}; no cancellation request was sent.`;
							break;
					}
					if (cancellation.cleanup) {
						text = cancellation.cleanup.unconfirmed
							? `Process-tree cleanup unconfirmed.`
							: `Process-tree cleanup confirmed (${cancellation.cleanup.scope}).`;
					}
					return {
						content: [{ type: "text", text: `Task ID: "${id}"\n${text}` }],
						details: { id, ...cancellation, cancellationRequested },
					};
				}
			}
		},
	};
}
