/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type ClientIdentity,
	createRequestProgress,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	mergeClientIdentity,
	normalizeContext,
	PI_ATTRIBUTION,
	type SystemMessage,
	type ToolResultMessage,
	type ToolStateChanges,
	toToolDeclaration,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { abortable, callAbortable, throwIfAborted } from "./abort.ts";
import type { BackgroundDetachRequest } from "./background-executions.ts";
import {
	createManagedExecutionOutcome,
	getManagedExecutionReplayError,
	type ManagedExecutionOutcome,
	type ManagedExecutionRegistry,
} from "./managed-executions.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

async function emitAbortable(emit: AgentEventSink, event: AgentEvent, signal?: AbortSignal): Promise<void> {
	await abortable(emit(event), signal);
	throwIfAborted(signal);
}

// Unlike emitAbortable, an abort does not end the tool batch: every tool call still gets its
// events and result (#9986). The abort only stops waiting for a blocked listener.
async function emitToolBatchEvent(emit: AgentEventSink, event: AgentEvent, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		await emit(event);
		return;
	}
	await abortable(emit(event), signal).catch((error) => {
		if (!signal?.aborted) throw error;
	});
}

/**
 * Request identity of agent loops: pi-ai's defaults with `client: "pi-agent-core"` and provider attribution to pi.
 * `AgentLoopConfig.identity` overrides it field by field.
 */
export const DEFAULT_AGENT_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION, client: "pi-agent-core" };

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();
	const producedMessages: AgentMessage[] = [];

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			if (event.type === "message_end") producedMessages.push(event.message);
			stream.push(event);
		},
		signal,
		streamFn,
	).then(
		(messages) => {
			stream.end(messages);
		},
		(error) => {
			if (signal?.aborted) {
				// An aborted run still returns what it produced, such as the answered tool calls (#9986).
				stream.end(producedMessages);
				return;
			}
			throw error;
		},
	);

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();
	const producedMessages: AgentMessage[] = [];

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			if (event.type === "message_end") producedMessages.push(event.message);
			stream.push(event);
		},
		signal,
		streamFn,
	).then(
		(messages) => {
			stream.end(messages);
		},
		(error) => {
			if (signal?.aborted) {
				// An aborted run still returns what it produced, such as the answered tool calls (#9986).
				stream.end(producedMessages);
				return;
			}
			throw error;
		},
	);

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	let currentContext: AgentContext = { ...context, messages: [...context.messages] };

	await emitAbortable(emit, { type: "agent_start" }, signal);
	await emitAbortable(emit, { type: "turn_start" }, signal);
	const pending = declareToolChanges(context, prompts);
	const newMessages: AgentMessage[] = [];
	const prepared = await prepareInput(currentContext, pending, config, signal, newMessages, emit);
	currentContext = prepared.context;
	config = prepared.config;

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emitAbortable(emit, { type: "agent_start" }, signal);
	await emitAbortable(emit, { type: "turn_start" }, signal);

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

async function prepareInput(
	context: AgentContext,
	messages: AgentMessage[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	newMessages: AgentMessage[],
	emit: AgentEventSink,
): Promise<{ context: AgentContext; config: AgentLoopConfig }> {
	let preparationFailure: { error: unknown } | undefined;
	try {
		if (messages.length > 0 && config.prepareInput) {
			signal?.throwIfAborted();
			const update = await callAbortable(async () => {
				const update = await config.prepareInput?.(
					{ context, messages, model: config.model, thinkingLevel: config.reasoning ?? "off" },
					signal,
				);
				context = update?.context ?? context;
				return update;
			}, signal);
			signal?.throwIfAborted();
			config = {
				...config,
				model: update?.model ?? config.model,
				reasoning:
					update?.thinkingLevel === undefined
						? config.reasoning
						: update.thinkingLevel === "off"
							? undefined
							: update.thinkingLevel,
			};
		}
	} catch (error) {
		// Keep accepted input even when preparation fails or aborts. Persistence and
		// retries must see the same input tail as a failure in prepareRequest.
		preparationFailure = { error };
	}
	// Deliver outside the preparation try: listener failures must never replay input.
	// An input-preparation abort still commits accepted input, like terminal tool
	// results. Ordinary delivery remains abortable, including listener waits.
	await deliverInput(
		context,
		declareToolChanges(context, messages),
		newMessages,
		emit,
		preparationFailure && signal?.aborted ? undefined : signal,
	);
	if (preparationFailure) throw preparationFailure.error;
	return { context, config };
}

async function deliverInput(
	context: AgentContext,
	messages: AgentMessage[],
	newMessages: AgentMessage[],
	emit: AgentEventSink,
	signal?: AbortSignal,
): Promise<void> {
	for (const message of messages) {
		await emitAbortable(emit, { type: "message_start", message }, signal);
		await emitAbortable(emit, { type: "message_end", message }, signal);
		context.messages.push(message);
		newMessages.push(message);
	}
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let explicitContinuation = false;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await callAbortable(() => config.getSteeringMessages?.(), signal)) || [];

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			let preparedMessages: AgentMessage[] = [];
			if (lastCompletedTurn) {
				const completedTurn = lastCompletedTurn;
				throwIfAborted(signal);
				const nextTurnSnapshot = await callAbortable(() => config.prepareNextTurn?.(completedTurn), signal);
				if (nextTurnSnapshot) {
					currentContext = nextTurnSnapshot.context ?? currentContext;
					preparedMessages = nextTurnSnapshot.messages ?? [];
					config = {
						...config,
						model: nextTurnSnapshot.model ?? config.model,
						reasoning:
							nextTurnSnapshot.thinkingLevel === undefined
								? config.reasoning
								: nextTurnSnapshot.thinkingLevel === "off"
									? undefined
									: nextTurnSnapshot.thinkingLevel,
					};
				}
				// Preparation can be long-running (for example, compaction). Pick up steering
				// queued while it ran. Only poll again if the earlier poll returned nothing;
				// otherwise one-at-a-time mode would deliver two messages in this turn.
				if (pendingMessages.length === 0) {
					pendingMessages = (await callAbortable(() => config.getSteeringMessages?.(), signal)) || [];
				}
				await emitAbortable(emit, { type: "turn_start" }, signal);
			}

			const retryingTruncatedCall =
				lastCompletedTurn?.message.stopReason === "length" &&
				lastCompletedTurn.toolResults.length > 0 &&
				!pendingMessages.some((entry) => entry.role === "user");

			// Process prepared and queued messages before the next assistant response.
			const input = declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages]);
			const prepared = await prepareInput(currentContext, input, config, signal, newMessages, emit);
			currentContext = prepared.context;
			config = prepared.config;
			pendingMessages = [];

			const requestUpdate = await config.prepareRequest?.(
				{
					context: currentContext,
					model: config.model,
					thinkingLevel: config.reasoning ?? "off",
				},
				signal,
			);
			if (requestUpdate) {
				currentContext = requestUpdate.context ?? currentContext;
				config = {
					...config,
					model: requestUpdate.model ?? config.model,
					reasoning:
						requestUpdate.thinkingLevel === undefined
							? config.reasoning
							: requestUpdate.thinkingLevel === "off"
								? undefined
								: requestUpdate.thinkingLevel,
				};
			}

			// A transport fallback or HTTP retry can report several attempts for this one request.
			throwIfAborted(signal);
			let onSent = requestUpdate?.onSent;
			const { model, reasoning, onResponse } = config;
			const onRequestSent = () => {
				if (!onSent || signal?.aborted) return;
				const notify = onSent;
				onSent = undefined;
				notify({ provider: model.provider, model: model.id, thinkingLevel: reasoning ?? "off" });
			};
			const request = { ...config, onRequestSent };
			request.onResponse = (response, responseModel) => {
				onRequestSent();
				return onResponse?.(response, responseModel);
			};
			let message: AssistantMessage;
			try {
				message = await streamAssistantResponse(
					currentContext,
					onSent ? request : config,
					signal,
					emit,
					streamFunction,
				);
			} finally {
				onSent = undefined;
			}
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				lastCompletedTurn = {
					message,
					toolResults: [],
					context: currentContext,
					newMessages,
				};
				await config.finishTurn?.(lastCompletedTurn, signal);
				await emitAbortable(emit, { type: "turn_end", message, toolResults: [] }, signal);
				await emitAbortable(emit, { type: "agent_end", messages: newMessages }, signal);
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit, signal)
						: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				// Allow one reissue, then leave repeated truncation to session-level recovery.
				hasMoreToolCalls =
					!executedToolBatch.terminate && !(retryingTruncatedCall && message.stopReason === "length");

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			lastCompletedTurn = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const completedTurn = lastCompletedTurn;
			config.managedExecutions?.finishModelTurn();
			const decision = await callAbortable(() => config.finishTurn?.(completedTurn, signal), signal);
			await emitAbortable(emit, { type: "turn_end", message, toolResults }, signal);

			if (decision?.action === "end") {
				await emitAbortable(emit, { type: "agent_end", messages: newMessages }, signal);
				return;
			}

			explicitContinuation = decision?.action === "continue";
			pendingMessages = (await callAbortable(() => config.getSteeringMessages?.(), signal)) || [];
			if (hasMoreToolCalls || pendingMessages.length > 0) {
				explicitContinuation = false;
			}
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await callAbortable(() => config.getFollowUpMessages?.(), signal)) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			explicitContinuation = false;
			pendingMessages = followUpMessages;
			continue;
		}

		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (explicitContinuation) {
			explicitContinuation = false;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emitAbortable(emit, { type: "agent_end", messages: newMessages }, signal);
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const changes = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		(context.tools ?? []).map(toToolDeclaration),
	);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage> {
	// The transport and phase hooks are scoped to this request: callbacks arriving
	// after the request settled (adapter internals, or a cancelled/replaced request)
	// or after the run's signal aborted must not emit stale labels.
	let requestSettled = false;
	let lastTransport: string | undefined;
	// Events expose model identifiers only; headers and other caller-supplied
	// credentials stay on the full model object passed to the original observers.
	const eventModel = { id: config.model.id, api: config.model.api, provider: config.model.provider };
	const notifyTransport = async (transport: string | undefined) => {
		await emit({ type: "transport_status", transport, model: eventModel });
		try {
			await config.onTransport?.(transport, config.model);
		} catch {
			// Optional observer errors must not fail the request.
		}
	};
	const clearTransport = async () => {
		if (lastTransport === undefined) return;
		lastTransport = undefined;
		await notifyTransport(undefined);
	};
	let phaseReported = false;
	const progress = createRequestProgress(async (phase, transport) => {
		if (requestSettled) return;
		phaseReported = true;
		await emit({ type: "request_phase", phase, ...(transport ? { transport } : {}), model: eventModel });
		if (!requestSettled && !signal?.aborted) await config.onRequestPhase?.(phase, transport);
	}, signal);
	// Abort retires the request synchronously and clears a known transport
	// promptly; a late-arriving stream factory can no longer report or clear.
	const onAbort = () => {
		requestSettled = true;
		void clearTransport().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	// The stream function receives the original callbacks chained through the
	// scoped progress observer where the provider already exposes evidence.
	// `onPayload` passes through unchanged: payload submission is not dispatch.
	const scopedStreamFn: StreamFn = (model, llmContext, options) => {
		const callerOnRequestSent = options?.onRequestSent;
		const callerOnResponse = options?.onResponse;
		const callerOnProviderStreamEvent = options?.onProviderStreamEvent;
		const stream = streamFunction(model, llmContext, {
			...options,
			onRequestSent: () => {
				progress.report("waiting");
				callerOnRequestSent?.();
			},
			onResponse: (response, responseModel) => {
				// Adapters can expose a failed attempt before an internal retry.
				progress.report(response.status >= 200 && response.status < 300 ? "waiting output" : "request");
				return callerOnResponse?.(response, responseModel);
			},
			onProviderStreamEvent: (data, eventModel) => {
				progress.report("waiting output");
				return callerOnProviderStreamEvent?.(data, eventModel);
			},
			onRequestPhase: progress.report,
			onTransport: async (transport) => {
				if (requestSettled || signal?.aborted) return;
				lastTransport = transport;
				await notifyTransport(transport);
				progress.setTransport(transport);
			},
		});
		// A synchronous factory failure never started a request. Do not reset an already active phase.
		if (!phaseReported) progress.report("request");
		return stream;
	};

	try {
		return await consumeAssistantResponse(context, config, signal, emit, scopedStreamFn, progress.observeOutput);
	} finally {
		requestSettled = true;
		signal?.removeEventListener("abort", onAbort);
		await clearTransport();
	}
}

async function consumeAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
	onAssistantEvent: (event: AssistantMessageEvent) => void,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	throwIfAborted(signal);
	if (config.transformContext) {
		const transformContext = config.transformContext;
		messages = await callAbortable(() => transformContext(messages, signal), signal);
	}
	throwIfAborted(signal);

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await callAbortable(() => config.convertToLlm(messages), signal);
	throwIfAborted(signal);

	const llmContext = normalizeContext({ messages: llmMessages });

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await callAbortable(() => config.getApiKey?.(config.model.provider), signal) : undefined) ||
		config.apiKey;
	throwIfAborted(signal);

	const response = await callAbortable(() => {
		config.beforeModelRequest?.(messages, llmContext.messages);
		return streamFunction(config.model, llmContext, {
			...config,
			apiKey: resolvedApiKey,
			identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
			signal,
		});
	}, signal);
	// Record the requested level, whichever stream function answered.
	const result = async () =>
		Object.assign(await callAbortable(() => response.result(), signal), { thinkingLevel: config.reasoning ?? "off" });

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;
	const responseIterator = response[Symbol.asyncIterator]();

	while (true) {
		const nextEvent = await callAbortable(() => responseIterator.next(), signal);
		if (nextEvent.done) break;
		const event = nextEvent.value;
		throwIfAborted(signal);
		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emitAbortable(emit, { type: "message_start", message: { ...partialMessage } }, signal);
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				onAssistantEvent(event);
				if (partialMessage) {
					partialMessage = event.partial;
					context.messages[context.messages.length - 1] = partialMessage;
					await emitAbortable(
						emit,
						{
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
						},
						signal,
					);
				}
				break;

			case "done":
			case "error": {
				const finalMessage = await result();
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emitAbortable(emit, { type: "message_start", message: { ...finalMessage } }, signal);
				}
				await emitAbortable(emit, { type: "message_end", message: finalMessage }, signal);
				return finalMessage;
			}
		}
	}

	const finalMessage = await result();
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emitAbortable(emit, { type: "message_start", message: { ...finalMessage } }, signal);
	}
	await emitAbortable(emit, { type: "message_end", message: finalMessage }, signal);
	return finalMessage;
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emitToolBatchEvent(
			emit,
			{
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			},
			signal,
		);
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit, signal);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit, signal);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const toolCall of toolCalls) {
		await emitToolBatchEvent(
			emit,
			{
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			},
			signal,
		);

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const execution = createPreparedToolExecution(
				currentContext,
				assistantMessage,
				preparation,
				config,
				signal,
				emit,
			);
			finalized = await awaitPreparedToolExecution(preparation, execution, config, signal);
		}

		await emitToolExecutionEnd(finalized, emit, signal);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit, signal);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const toolCall of toolCalls) {
		await emitToolBatchEvent(
			emit,
			{
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			},
			signal,
		);

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit, signal);
			finalizedCalls.push(finalized);
			continue;
		}

		finalizedCalls.push(async () => {
			// A later preflight can abort the whole batch before execution (#8935).
			if (signal?.aborted) {
				const finalized = {
					toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				} satisfies FinalizedToolCallOutcome;
				await emitToolExecutionEnd(finalized, emit, signal);
				return finalized;
			}
			const execution = createPreparedToolExecution(
				currentContext,
				assistantMessage,
				preparation,
				config,
				signal,
				emit,
			);
			const finalized = await awaitPreparedToolExecution(preparation, execution, config, signal);
			await emitToolExecutionEnd(finalized, emit, signal);
			return finalized;
		});
	}

	const finalizedCallResults = Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : entry)),
	);
	let orderedFinalizedCalls: FinalizedToolCallOutcome[];
	try {
		orderedFinalizedCalls = await abortable(finalizedCallResults, signal);
	} catch (error) {
		if (!signal?.aborted) throw error;
		orderedFinalizedCalls = await finalizedCallResults;
	}
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit, signal);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
};

type FinalizedToolCallOutcome = AgentToolCallOutcome;

/** The `beforeToolCall` and `afterToolCall` hooks of {@link AgentLoopConfig}, and its `missingToolError`. */
export type ToolCallHooks = Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall" | "missingToolError">;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

type PreparedToolExecution = {
	completion: Promise<FinalizedToolCallOutcome>;
	detachAfterMs?: number;
	controller: AbortController;
	startedAt: number;
	detach: () => void;
};

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function createSyntheticBackgroundOutcome(prepared: PreparedToolCall, taskId: string): FinalizedToolCallOutcome {
	return {
		toolCall: prepared.toolCall,
		result: {
			content: [
				{
					type: "text",
					text: `Tool execution continues in background mode.\nTask ID: "${taskId}"\nUse tool_task to inspect or wait for this task.`,
				},
			],
			details: { taskId },
		},
		isError: false,
	};
}

function getDetachAfterMs(prepared: PreparedToolCall, config: AgentLoopConfig): number | undefined {
	if (prepared.toolCall.name === "tool_task" || prepared.toolCall.name === "long_turn") return undefined;
	const rule = config.getBackgroundToolCallRule
		? config.getBackgroundToolCallRule(prepared.toolCall.name)
		: config.backgroundToolCalls?.[prepared.toolCall.name];
	if (!rule || (rule.shouldDetach && !rule.shouldDetach(prepared.args))) return undefined;
	const detachAfterSeconds = rule.detachAfterSeconds ?? 600;
	return Number.isFinite(detachAfterSeconds) && detachAfterSeconds > 0 ? detachAfterSeconds * 1000 : undefined;
}

function createPreparedToolExecution(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): PreparedToolExecution {
	const controller = new AbortController();
	const forwardAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", forwardAbort, { once: true });
	}
	let detached = false;
	const startedAt = Date.now();
	config.backgroundExecutions?.startForeground(prepared.toolCall.id, prepared.toolCall.name);
	const updateSink = emitToolExecutionUpdate(prepared.toolCall, emit);
	const completion = executePreparedToolCall(prepared, controller.signal, (partialResult) => {
		if (detached) return;
		return updateSink(partialResult);
	})
		.then((executed) =>
			finalizeExecutedToolCall(currentContext, assistantMessage, prepared, executed, config, controller.signal),
		)
		.finally(() => {
			config.backgroundExecutions?.finish(prepared.toolCall.id);
			if (!detached && signal) signal.removeEventListener("abort", forwardAbort);
		});
	return {
		completion,
		detachAfterMs: getDetachAfterMs(prepared, config),
		controller,
		startedAt,
		detach: () => {
			detached = true;
			if (signal) signal.removeEventListener("abort", forwardAbort);
		},
	};
}

async function awaitPreparedToolExecution(
	prepared: PreparedToolCall,
	execution: PreparedToolExecution,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	if (execution.detachAfterMs === undefined || !config.managedExecutions) {
		return abortable(execution.completion, signal).catch((error) => {
			if (signal?.aborted) return settleAbortedToolExecution(prepared, execution);
			throw error;
		});
	}

	let detachTimer: ReturnType<typeof setTimeout> | undefined;
	let detachRequest: BackgroundDetachRequest | undefined;
	let detachResolved = false;
	const detach = new Promise<"detach">((resolve) => {
		detachTimer = setTimeout(() => {
			const tracker = config.backgroundExecutions;
			if (!tracker) {
				detachResolved = true;
				resolve("detach");
				return;
			}
			detachRequest = tracker.requestDetach(prepared.toolCall.id);
			void detachRequest.completion.then(() => {
				detachResolved = true;
				resolve("detach");
			});
		}, execution.detachAfterMs);
	});
	const winner = await abortable(Promise.race([execution.completion, detach]), signal)
		.catch((error): "aborted" => {
			if (signal?.aborted) return "aborted";
			throw error;
		})
		.finally(() => {
			if (detachTimer) clearTimeout(detachTimer);
			if (!detachResolved) detachRequest?.cancel();
		});
	if (winner === "aborted") {
		return settleAbortedToolExecution(prepared, execution);
	}
	if (winner !== "detach") {
		return winner;
	}

	execution.detach();
	const completion = execution.completion.then(
		(finalized): ManagedExecutionOutcome => createManagedExecutionOutcome(finalized.result, finalized.isError),
	);
	let taskId: string;
	try {
		taskId = config.managedExecutions.register({
			toolCallId: prepared.toolCall.id,
			toolName: prepared.toolCall.name,
			arguments: prepared.args,
			startedAt: execution.startedAt,
			controller: execution.controller,
			completion,
		});
	} catch (error) {
		// The registry requested cancellation. Keep the other results in this tool batch.
		return {
			toolCall: prepared.toolCall,
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
	return createSyntheticBackgroundOutcome(prepared, taskId);
}

// A tool that stops within one macrotask of the abort reports its own result (#9986); one that
// ignores the abort gets "Operation aborted" so it cannot hold up the abort.
function settleAbortedToolExecution(
	prepared: PreparedToolCall,
	execution: PreparedToolExecution,
): Promise<FinalizedToolCallOutcome> {
	const aborted: FinalizedToolCallOutcome = {
		toolCall: prepared.toolCall,
		result: createErrorToolResult("Operation aborted"),
		isError: true,
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const grace = new Promise<FinalizedToolCallOutcome>((resolve) => {
		timer = setTimeout(() => resolve(aborted), 0);
	});
	return Promise.race([execution.completion.catch(() => aborted), grace]).finally(() => clearTimeout(timer));
}

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
	tools: readonly AgentTool<any>[] = currentContext.tools ?? [],
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	// Once aborted, skip preparation and the hooks; callers still record this result, so no call
	// is left without one (#9986).
	if (signal?.aborted) {
		return {
			kind: "immediate",
			result: createErrorToolResult("Operation aborted"),
			isError: true,
		};
	}
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(config.missingToolError?.(toolCall) ?? `Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		if (config.beforeToolCall) {
			const beforeResult = await callAbortable(
				() =>
					config.beforeToolCall?.(
						{
							assistantMessage,
							toolCall,
							args: validatedArgs,
							context: currentContext,
						},
						signal,
					),
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					result,
					isError: true,
				};
			}
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		const message = signal?.aborted ? "Operation aborted" : error instanceof Error ? error.message : String(error);
		return {
			kind: "immediate",
			result: createErrorToolResult(message),
			isError: true,
		};
	}
}

function emitToolExecutionUpdate(toolCall: AgentToolCall, emit: AgentEventSink): ToolUpdateSink {
	return (partialResult) =>
		emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
}

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Tools the call resolves against. */
	tools: readonly AgentTool<any>[];
	/** Passed to the hooks as the message that issued the call. */
	assistantMessage: AssistantMessage;
	/** Passed to the hooks as the current agent context. */
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
	/** Execution ancestry shared with nested tool dispatch. */
	backgroundExecutions?: AgentLoopConfig["backgroundExecutions"];
}

/**
 * Run one tool call through the same steps as a model-issued call: argument preparation, schema
 * validation, `beforeToolCall`, execution, and `afterToolCall`. Emits no events and adds no
 * messages. Tools that call other tools use this so the hooks (for example permission checks)
 * apply to those calls too.
 *
 * Never rejects for tool failures: an aborted `signal`, unknown tools, validation errors, blocked
 * calls, and thrown errors come back as `isError: true`. An aborted `signal` is checked first,
 * before the hooks run.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const preparation = await prepareToolCall(context, assistantMessage, toolCall, options, signal, options.tools);
	if (preparation.kind === "immediate") {
		return { toolCall, result: preparation.result, isError: preparation.isError };
	}
	const executed = await executePreparedToolCall(preparation, signal, options.onUpdate ?? (() => {}));
	return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal);
}

/** Admit one validated call directly to the session registry without waiting for its outcome. */
export async function startLongTurnToolCall(
	toolCall: AgentToolCall,
	options: RunToolCallOptions & { registry: ManagedExecutionRegistry; runningSeconds?: number },
): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const prepared = await prepareToolCall(context, assistantMessage, toolCall, options, signal, options.tools);
	if (prepared.kind === "immediate") {
		return { toolCall, result: prepared.result, isError: prepared.isError };
	}
	throwIfAborted(signal);
	const controller = new AbortController();
	const { promise, resolve } = Promise.withResolvers<ManagedExecutionOutcome>();
	const id = options.registry.registerLongTurn(
		{
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			arguments: prepared.args,
			startedAt: Date.now(),
			controller,
			completion: promise,
		},
		options.runningSeconds,
	);
	options.backgroundExecutions?.startBackground(toolCall.id, toolCall.name);
	void executePreparedToolCall(prepared, controller.signal, () => {})
		.then((executed) =>
			finalizeExecutedToolCall(context, assistantMessage, prepared, executed, options, controller.signal),
		)
		.then(
			({ result, isError }) => resolve(createManagedExecutionOutcome(result, isError)),
			(error: unknown) =>
				resolve(
					createManagedExecutionOutcome(
						createErrorToolResult(error instanceof Error ? error.message : String(error)),
						true,
					),
				),
		)
		.finally(() => {
			options.backgroundExecutions?.finish(toolCall.id);
		});
	return createSyntheticBackgroundOutcome(prepared, id);
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);

	try {
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(Promise.resolve(onUpdate(partialResult)));
			},
		);
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result, isError: result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	const replayError = getManagedExecutionReplayError(result);
	let isError = replayError ?? executed.isError;

	if (config.afterToolCall && replayError === undefined) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				// Structured content not replaced along with the content may no longer match it.
				const structuredContent =
					afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (structuredContent === undefined) delete result.structuredContent;
				else result.structuredContent = structuredContent;
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		durationMs: executed.durationMs,
	};
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(
	finalized: FinalizedToolCallOutcome,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
): Promise<void> {
	const event = {
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	} as const;
	await emitToolBatchEvent(emit, event, signal);
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(
	toolResultMessage: ToolResultMessage,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
): Promise<void> {
	await emitToolBatchEvent(emit, { type: "message_start", message: toolResultMessage }, signal);
	await emitToolBatchEvent(emit, { type: "message_end", message: toolResultMessage }, signal);
}
