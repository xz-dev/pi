/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentRequestUpdate,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type AgentToolResult,
	type BackgroundToolCallRule,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	MAX_RENEWAL_SECONDS,
	type ManagedExecutionLeaseExpiration,
	type ManagedExecutionNotification,
	type PrepareNextTurnContext,
	runToolCall,
	type StreamFn,
	startLongTurnToolCall,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	contentText,
	getAssistantRetryPlan,
	getCurrentSystemMessage,
	getCurrentTools,
	prepareAssistantRetry,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Message,
	MessageOrigin,
	Model,
	ProviderHeaders,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	type RetryPolicy,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { getProcessOwnership } from "../utils/procward.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type AgentRetryLimit,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionActivity,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type SlowExtensionHookEntry,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { getExtensionOrigin } from "./extensions/origin.ts";
import {
	type BeforeAgentStartTrigger,
	type ExtensionShutdownProgressListener,
	emitSessionShutdownEvent,
} from "./extensions/runner.ts";
import {
	createLongTurnToolDefinition,
	LONG_TURN_EXPIRATION_NOTICE,
	type LongTurnInput,
	readLongTurnNotice,
	visibleLongTurnNotices,
} from "./long-turn.ts";
import { type ContinuationPlan, planContinuation } from "./manual-retry.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import {
	type BashExecutionMessage,
	type CustomMessage,
	convertToLlm,
	inputOrigin,
	type ManualRetryRecoveryMessage,
	sameImages,
} from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import {
	catalogUnavailableMessage,
	isEmptyCatalog,
	isScopeSelectionPending,
	resolveStartupScope,
	selectScopedModel,
} from "./model-resolver.ts";
import type { CatalogRefresh, ModelRuntime } from "./model-runtime.ts";
import { NestedToolCallRunner } from "./nested-tool-calls.ts";
import {
	assertSessionProcessesOpen,
	closePendingSessionSpawns,
	sessionProcessRegistries,
} from "./process-ownership.ts";
import { createProcessRegistry, type OwnedSession, type OwnedTaskProvenance } from "./process-registry.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import { setRawInputText } from "./raw-input-text.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	getEntriesAfterLatestCompaction,
	getLatestCompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "./session-manager.ts";
import { cleanupBinding } from "./session-route.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	type SystemPromptModel,
} from "./system-prompt.ts";
import { runWithToolProcessScope } from "./tool-process-scope.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createProcessKillToolDefinition } from "./tools/process-kill.ts";
import { createProcessListToolDefinition } from "./tools/process-list.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { createToolTaskTool } from "./tools/tool-task.ts";
import { addUsageToTotals, combineUsage, createUsageTotals } from "./usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	type ModelRoute,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

const MANAGEMENT_TOOL_NAMES = new Set(["tool_task", "long_turn"]);
const OWNED_SHELL_TOOL_NAMES = new Set(["bash", "powershell"]);
// The approved opaque adapter identity is its package/tool pairing, not an MCP server name. The
// path fallback recognizes the same git checkout when package metadata is unavailable in tests.
const PI_MCP_ADAPTER_SOURCE = "git:github.com/nicobailon/pi-mcp-adapter";
const PI_MCP_ADAPTER_PATH_PART = "/github.com/nicobailon/pi-mcp-adapter/";

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(streamFn: StreamFn, modelRuntime: ModelRuntime): void {
	runtimeStreamFunctions.set(streamFn, modelRuntime);
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

function abortError(signal?: AbortSignal): Error {
	return new Error(
		signal?.reason instanceof Error ? signal.reason.message : String(signal?.reason ?? "Agent run aborted"),
	);
}

async function abortable<T>(promise: Promise<T> | T, signal?: AbortSignal): Promise<T> {
	if (!signal) return await promise;
	if (signal.aborted) throw abortError(signal);

	return await new Promise<T>((resolve, reject) => {
		let settled = false;
		const cleanup = () => signal.removeEventListener("abort", onAbort);
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(abortError(signal));
		};

		signal.addEventListener("abort", onAbort, { once: true });
		Promise.resolve(promise).then(
			(value) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			},
		);
	});
}

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "compaction_wait_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "background_compaction_state"; active: boolean }
	| {
			type: "background_compaction_end";
			/** Set when the background summary attempt failed; absent when cleared. */
			errorMessage?: string;
	  }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "request_sent";
			selection: { provider: string; id: string; thinkingLevel: ThinkingLevel };
			provider: string;
			model: string;
			thinkingLevel: ThinkingLevel;
	  }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			reused?: boolean;
			errorMessage?: string;
	  }
	| {
			type: "auto_retry_start";
			attempt: number;
			maxAttempts: AgentRetryLimit;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Remove the ordinary automatic retry cap for this session (CLI --forever-retry). */
	foreverRetry?: boolean;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
	onSlowHook?: (entry: SlowExtensionHookEntry) => void;
	onShutdownProgress?: ExtensionShutdownProgressListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "sdk". */
	source?: InputSource;
	/** Recorded message provenance. SDK calls without a source are not terminal input. */
	origin?: MessageOrigin;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
	/**
	 * Cancels this interactive submission's preparation. Input hooks, credential checks,
	 * image normalization, and before_agent_start stop being awaited. Callers that omit it,
	 * including SDK and RPC, wait for those steps as before.
	 */
	preparationSignal?: AbortSignal;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

type ModelSelectionOptions = ModelMutationOptions & {
	/** Notify the selecting UI after applying the model and effort, before asynchronous model_select hooks. */
	onSelected?: (previous: Model<string>, selected: Model<string>, previousThinkingLevel: ThinkingLevel) => void;
};

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

/** Threshold compaction summarized ahead of time while the agent keeps working. */
interface BackgroundCompaction {
	/** Branch leaf when the snapshot was taken; the result applies only while it remains on the branch. */
	leafId: string;
	/** Latest compaction when the snapshot was taken; a newer one (inserted before the leaf) invalidates the result. */
	compactionId: string | null;
	/** Entries folded into the summary; a later context edit of any of them invalidates the result. */
	summarizedIds: ReadonlySet<string>;
	controller: AbortController;
	/** Settles when summarization finishes; never rejects. */
	settled: Promise<void>;
	done: boolean;
	result?: CompactionResult;
	fromExtension: boolean;
	/** True once any native summary attempt recorded usage for this job. */
	usageRecorded: boolean;
	/** Settings toggles cannot revoke a summary already claimed by foreground compaction. */
	claimed?: boolean;
	/** Joined foreground callers reuse the same committed result rather than appending it twice. */
	adopted?: { entryId: string; result: CompactionResult };
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

/** Where the leaf moves when the tree is navigated to an entry. */
export interface TreeNavigationTarget {
	/** New leaf, or null for the root */
	newLeafId: string | null;
	/** Text of a selected user or custom message, put back in the editor */
	editorText?: string;
}

/**
 * Resolve where the leaf moves when navigating the tree to an entry. A user or custom message
 * moves the leaf to its parent and returns its text for the editor; any other entry becomes the leaf.
 */
export function resolveTreeNavigationTarget(entry: SessionEntry): TreeNavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.message.content, "") };
	}
	if (entry.type === "custom_message") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.content, "") };
	}
	return { newLeafId: entry.id };
}

// Custom-message persistence assigns its entry timestamp. Compare content, not that bookkeeping.
function snapshotMessages(messages: AgentMessage[]): string[] {
	return messages.map(({ timestamp: _timestamp, ...message }) => JSON.stringify(message));
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	private _contextWindowOverride?: number;
	private _forcedThinkingLevel?: ThinkingLevel;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private readonly _activityObservers = new Set<(activity: SessionActivity) => void>();
	private _lastActivity?: SessionActivity;
	private _unsubscribeTasks?: () => void;
	private readonly _activityQueue: SessionActivity[] = [];
	private _isAgentRunActive = false;
	private _isShuttingDown = false;
	private _promptPreflightCount = 0;
	private _agentRunAbortRequested = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	private _manualRetryActive = false;
	private _manualRetryCommit:
		| {
				expectedSessionId: string;
				expectedLeafId: string | null;
				expectedGeneration: number;
				expectedEntryCount: number;
				branchFromId: string | null;
				recoveryMessages: Message[];
				committed: boolean;
				runFailedBeforeCommit: boolean;
				runFailureMessage: string | undefined;
		  }
		| undefined;
	private _continuationAnchorId: string | undefined;
	private _continuationBranchLeafId: string | undefined;
	private _runId: string | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Queued user messages whose images are normalized when they are delivered. */
	private _queuedMessagesWithImages = new WeakSet<AgentMessage>();
	/** Parallel to _steeringMessages: the real queued UserMessage objects, carrying origin and raw input text. */
	private _queuedSteeringMessages: UserMessage[] = [];
	/** Parallel to _followUpMessages: the real queued UserMessage objects, carrying origin and raw input text. */
	private _queuedFollowUpMessages: UserMessage[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];
	/** Inputs swallowed by an extension input handler (action: "handled"), pending re-issue. */
	private _swallowedInputs: { text: string; images: ImageContent[] | undefined; origin: MessageOrigin }[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _backgroundCompaction: BackgroundCompaction | undefined = undefined;
	private _backgroundCompactionBarrier: Promise<void> | undefined;
	private _foregroundCompactionLock: Promise<void> | undefined;
	private _compactionGeneration = 0;
	private _agentAbortCancelsCompaction = true;
	/** Latest compaction entry ID (null: none) when a background attempt failed; no retry until history compacts. */
	private _backgroundCompactionFailedAt: string | null | undefined = undefined;
	/** Whether a failure notification is currently shown to listeners; cleared on recovery or discard. */
	private _backgroundCompactionFailureNotified = false;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private readonly _cliForeverRetry: boolean;
	private _retryLimitOverride: AgentRetryLimit | undefined;
	private _retryGlobalAttempt = 0;
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/** Single-use input preparation handed to the immediately following request. */
	private _preparedInputRequest:
		| {
				route?: ModelRoute;
				selectedModel: { provider: string; id: string };
				thinkingLevel: ThinkingLevel;
				messages: string[];
		  }
		| undefined;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantMessage: AssistantMessage | undefined;
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _isBeforeSettle = false;
	private _abortDuringBeforeSettle = false;
	private _isEmittingAgentSettled = false;
	private readonly _deferredSettledActions: Array<() => Promise<void>> = [];

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private readonly _processRegistry: OwnedSession | undefined;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool of that loadout or the next agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	private _extensionSlowHookSink?: (entry: SlowExtensionHookEntry) => void;
	private _extensionShutdownProgressListener?: ExtensionShutdownProgressListener;
	// Set by bindExtensions(): reload() restarts extensions only if the host started them.
	private _extensionsBound = false;

	private _modelRuntime: ModelRuntime;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	private _unsubscribeModelsChanged: () => void;
	private _startupModels?: {
		patterns: string[];
		pending: Map<string, readonly string[]>;
		selection?: {
			provider?: string;
			modelId?: string;
			previous?: { provider: string; modelId: string };
			waitingFor: Set<string>;
			continuing: boolean;
			thinkingLevel?: ThinkingLevel;
		};
		warn: (message: string) => void;
	};

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		// The concurrent-session patch supplies the file-backed sequence.
		const manager: SessionManager & { allocateTaskId?(minimum: number): number } = config.sessionManager;
		this.agent.managedExecutions.setTaskIdAllocator(manager.allocateTaskId?.bind(manager));
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		const ownership = getProcessOwnership();
		this._processRegistry = ownership.enabled ? createProcessRegistry(ownership.ownerPid, this.agent) : undefined;
		if (this._processRegistry) sessionProcessRegistries.set(this.sessionManager, this._processRegistry);
		this._modelRuntime = config.modelRuntime;
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._unsubscribeModelsChanged = this._modelRuntime.onModelsChanged((refresh) => {
			this._refreshModelsFromRuntime();
			if (refresh && this._startupModels && !this._isShuttingDown) this._resolveStartupModels(refresh);
		});
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._cliForeverRetry = config.foreverRetry === true;

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();
		this._installLongTurnRequestBoundary();
		this._syncManagedToolExecutions();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		this._assertNotShuttingDown();
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		this._assertNotShuttingDown();
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		this._assertNotShuttingDown();
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		this._assertNotShuttingDown();
		if (this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}
		if (runtimeStreamFunctions.get(this.agent.streamFunction) === this._modelRuntime) {
			return { model, thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			this._assertNotShuttingDown();
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			this._assertNotShuttingDown();
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const selected = this.model;
		const model =
			selected && isVirtualModel(selected)
				? this._modelRuntime.getPhysicalModel(message.provider, message.model)
				: selected?.provider === message.provider && selected.id === message.model
					? selected
					: undefined;
		return model && this._contextWindowOverride !== undefined
			? { ...model, contextWindow: this._contextWindowOverride }
			: model;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = this.sessionManager.getBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded || recorded.thinkingLevel === this.thinkingLevel) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _syncManagedToolExecutions(): void {
		// The denylist default cannot be enumerated before extension and MCP registration. The dynamic
		// rule is therefore authoritative; the legacy static map remains empty on this session.
		this.agent.backgroundToolCalls = {};
		this.agent.getBackgroundToolCallRule = (toolName) => this._getBackgroundToolCallRule(toolName);
		this.agent.backgroundExecutions.setToolEligibility((toolName) => this._isBackgroundToolAllowed(toolName));
		this.agent.managedExecutions.setCompletionHandler((notification) => this._notifyManagedExecution(notification));
		this.agent.managedExecutions.setLeaseExpirationHandler((notice) => this._notifyLongTurnExpiration(notice));
	}

	/** Whether settings allow the registered tool name itself to enter the background. */
	private _isBackgroundToolAllowed(toolName: string): boolean {
		if (MANAGEMENT_TOOL_NAMES.has(toolName)) return false;
		const policy = this.settingsManager.getBackgroundToolPolicy();
		if (policy.kind === "disabled") return false;
		const restricted = policy.allowlistMode || policy.disabledNames.length > 0;
		if (restricted && this._isKnownOpaqueMcpGateway(toolName)) return false;
		if (policy.disabledNames.includes(toolName)) return false;
		return policy.allowlistMode ? this._isBuiltinShell(toolName) : true;
	}

	/** Automatic-detach rule for a tool exposed to the current model, or undefined when foreground-only. */
	private _getBackgroundToolCallRule(toolName: string): BackgroundToolCallRule | undefined {
		if (!this.agent.state.tools.some((tool) => tool.name === toolName)) return undefined;
		if (!this._isBackgroundToolAllowed(toolName)) return undefined;
		const policy = this.settingsManager.getBackgroundToolPolicy();
		if (policy.kind === "disabled") return undefined;
		const configured = Object.hasOwn(policy.rules, toolName) ? policy.rules[toolName] : undefined;
		if (configured !== undefined) {
			return { ...configured };
		}
		if (this._isBuiltinShell(toolName)) {
			return {
				detachAfterSeconds: 600,
				shouldDetach: (argumentsValue) => {
					const timeout = (argumentsValue as { timeout?: unknown } | undefined)?.timeout;
					return timeout === undefined || (typeof timeout === "number" && timeout > 1200);
				},
			};
		}
		return {};
	}

	private _isBuiltinShell(toolName: string): boolean {
		if (!OWNED_SHELL_TOOL_NAMES.has(toolName)) return false;
		const base = this._baseToolDefinitions.get(toolName);
		return base !== undefined && this._toolDefinitions.get(toolName)?.definition === base;
	}

	/** A gateway that dispatches outside Pi cannot enforce restrictions on its target. */
	private _isKnownOpaqueMcpGateway(toolName: string): boolean {
		if (toolName !== "mcp") return false;
		const sourceInfo = this._toolDefinitions.get(toolName)?.sourceInfo;
		if (!sourceInfo) return false;
		if (
			sourceInfo.source === PI_MCP_ADAPTER_SOURCE ||
			sourceInfo.source === "npm:pi-mcp-adapter" ||
			sourceInfo.source.startsWith("npm:pi-mcp-adapter@")
		)
			return true;
		const path = sourceInfo.path.replaceAll("\\", "/");
		return path.includes(PI_MCP_ADAPTER_PATH_PART) || path.includes("/node_modules/pi-mcp-adapter/");
	}

	/**
	 * tool_task stays out of the tool loadout until a tool call actually moves to
	 * the background, so ordinary requests do not carry its schema.
	 */
	private _activateToolTaskForManagedExecutions(): void {
		if (!this.agent.managedExecutions.hasTasks() || !this._toolRegistry.has("tool_task")) return;
		const activeToolNames = this.getActiveToolNames();
		if (activeToolNames.includes("tool_task")) return;
		this.setActiveToolsByName([...activeToolNames, "tool_task"]);
	}

	private async _notifyManagedExecution(notification: ManagedExecutionNotification): Promise<void> {
		if (this._isShuttingDown) return;
		// The notice tells the model to call tool_task, so the next request must offer it.
		this._activateToolTaskForManagedExecutions();
		const text = `Background task ${notification.status}.\nTask ID: "${notification.id}"\nTool: ${notification.toolName}\nTo retrieve the result, call tool_task with ${JSON.stringify({ action: "wait", id: notification.id, timeoutSeconds: 30 })}.`;
		await this.sendCustomMessage(
			{
				customType: "managed-tool-execution-completed",
				content: [{ type: "text", text }],
				display: false,
				details: notification,
			},
			{ triggerTurn: true, deliverAs: this.isStreaming ? "steer" : undefined },
		);
	}

	private async _notifyLongTurnExpiration(notice: ManagedExecutionLeaseExpiration): Promise<void> {
		if (this._isShuttingDown) return;
		this._activateToolTaskForManagedExecutions();
		const { id } = notice;
		const task = this.agent.managedExecutions.info(id);
		const process = task?.kind === "background_process";
		const label = process ? "Background process" : "Task";
		const renew = JSON.stringify({ action: "renew", id, running_time_sec: process ? MAX_RENEWAL_SECONDS : 600 });
		const cancel = JSON.stringify({ action: "cancel", id });
		await this.sendCustomMessage(
			{
				customType: LONG_TURN_EXPIRATION_NOTICE,
				content: [
					{
						type: "text",
						text: `${label} runtime budget expired.\nTask ID: "${id}"\nTool: ${notice.toolName}\nYou can renew for up to 6 hours (${MAX_RENEWAL_SECONDS} seconds) at a time. If the task is still needed, call tool_task immediately with ${renew}. Otherwise call tool_task immediately with ${cancel}.`,
					},
				],
				display: false,
				details: notice,
			},
			{ triggerTurn: true },
		);
	}

	private _installLongTurnRequestBoundary(): void {
		const registry = this.agent.managedExecutions;
		const previousTransform = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransform ? await previousTransform(messages, signal) : messages;
			let kept: AgentMessage[] | undefined;
			for (const [index, message] of transformed.entries()) {
				const notice = readLongTurnNotice(message);
				if (notice && !registry.isCurrentLeaseNotice(notice.id, notice.leaseSequence)) {
					kept ??= transformed.slice(0, index);
				} else {
					kept?.push(message);
				}
			}
			return kept ?? transformed;
		};
		const previous = this.agent.beforeModelRequest;
		this.agent.beforeModelRequest = (messages, projected) => {
			previous?.(messages, projected);
			registry.beginModelTurn(() => visibleLongTurnNotices(messages, projected));
		};
	}

	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
		this.agent.missingToolError = (toolCall) => this._directCallError(toolCall.name);
	}

	/**
	 * The error text of the model's call of `name`, a tool the turn does not have: the first answer of the active tools'
	 * `directCallError`, with the loadout as it is now. Undefined: the loop's `Tool <name> not found`.
	 */
	private _directCallError(name: string): string | undefined {
		// The registered tools: the agent's carry the descriptions `prepareLoadout` replaced.
		const tools = this.getActiveToolNames().flatMap((active) => this._toolRegistry.get(active) ?? []);
		let loadout: ToolLoadout | undefined;
		for (const tool of tools) {
			const entry = this._toolDefinitions.get(tool.name);
			if (!entry?.definition.directCallError) continue;
			loadout ??= this._toolLoadout(tools);
			try {
				const error = entry.definition.directCallError(name, loadout);
				if (error !== undefined) return error;
			} catch (error) {
				this._extensionRunner.emitError({
					extensionPath: entry.sourceInfo.path,
					event: "direct_call_error",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		return undefined;
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	private async _startLongTurn(
		parentId: string,
		{ func_data: call, running_time_sec }: LongTurnInput,
		signal: AbortSignal | undefined,
	): Promise<AgentToolResult<unknown>> {
		this._assertNotShuttingDown();
		const target = this.agent.state.tools.find((tool) => tool.name === call.name);
		if (!target) {
			const reason = this._toolRegistry.has(call.name)
				? "is not directly exposed to the current model"
				: "is unknown";
			throw new Error(`long_turn target "${call.name}" ${reason}.`);
		}
		if (MANAGEMENT_TOOL_NAMES.has(call.name)) {
			throw new Error(`long_turn target "${call.name}" is a management tool and cannot run in the background.`);
		}
		if (!this._isBackgroundToolAllowed(call.name)) {
			throw new Error(`long_turn target "${call.name}" is restricted to foreground execution.`);
		}
		if (
			!this._toolRegistry.has("tool_task") ||
			this._toolDefinitions.get("tool_task")?.definition !== this._baseToolDefinitions.get("tool_task")
		) {
			throw new Error("long_turn requires access to the built-in tool_task management tool.");
		}
		const assistantMessage = this._findLastAssistantMessage();
		if (!assistantMessage) throw new Error("No assistant message started this long-turn task.");
		const { result, isError } = await startLongTurnToolCall(
			{
				type: "toolCall",
				id: `${parentId}/long-turn`,
				name: call.name,
				arguments: call.arguments,
			},
			{
				tools: [target],
				assistantMessage,
				context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
				beforeToolCall: (context) => this._beforeToolCall(context, parentId),
				afterToolCall: (context) => this._afterToolCall(context, parentId),
				registry: this.agent.managedExecutions,
				runningSeconds: running_time_sec,
				backgroundExecutions: this.agent.backgroundExecutions,
				signal,
			},
		);
		if (!isError) this._activateToolTaskForManagedExecutions();
		return { ...result, isError };
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner(
			{
				getTools: () => this._getCallableTools(),
				isSequential: () => this.agent.toolExecution === "sequential",
				runToolCall: (toolCall, parentId, signal, onUpdate) => {
					const assistantMessage = this._findLastAssistantMessage();
					if (!assistantMessage) {
						return Promise.resolve({
							toolCall,
							result: {
								content: [{ type: "text", text: "No assistant message issued this call" }],
								details: {},
							},
							isError: true,
						});
					}
					return runToolCall(toolCall, {
						tools: this._getCallableTools(),
						assistantMessage,
						context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
						beforeToolCall: (context) => this._beforeToolCall(context, parentId),
						afterToolCall: (context) => this._afterToolCall(context, parentId),
						signal,
						onUpdate,
					});
				},
				emit: async (event) => {
					await this._extensionRunner.emit(event);
					this._emit(event);
				},
			},
			this.agent.backgroundExecutions,
		);
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(
		model: Model<string>,
		projection: SessionProjection,
		additionalTokens = 0,
	): boolean {
		const contextWindow = this._contextWindowFor(model);
		if (contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens + additionalTokens,
			contextWindow,
			this.settingsManager.getCompactionSettings(this.model),
		);
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model)) return { ...context, messages: projection.messages };
		if (this._exceedsCompactionThreshold(model, projection)) {
			await this._runAutoCompaction("threshold", false);
		} else if (!(await this._advanceBackgroundCompaction(model, projection))) {
			return { ...context, messages: projection.messages };
		}
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	/**
	 * Below the threshold: commit a finished background compaction, or start one once context reaches
	 * `backgroundStartRatio` of the threshold. Returns whether history was compacted.
	 */
	private async _advanceBackgroundCompaction(
		model: Model<string>,
		projection: SessionProjection,
		additionalTokens = 0,
	): Promise<boolean> {
		if (this._foregroundCompactionLock) return false;
		const job = this._backgroundCompaction;
		if (job?.done) {
			if (job.result && this._isBackgroundCompactionCurrent(job)) {
				await this._runAutoCompaction("threshold", false);
				// The summary is inserted at its kept boundary, not at the leaf.
				return (getLatestCompactionEntry(this.sessionManager.getBranch())?.id ?? null) !== job.compactionId;
			}
			this._backgroundCompaction = undefined;
		}
		const contextWindow = this._contextWindowFor(model);
		if (this._backgroundCompaction || this._backgroundCompactionBarrier || contextWindow <= 0) return false;

		const settings = this.settingsManager.getCompactionSettings(this.model);
		const start = this.backgroundCompactionStart(contextWindow - settings.reserveTokens);
		if (!settings.enabled || start === undefined) return false;
		const branch = this.sessionManager.getBranch();
		const latestCompactionId = getLatestCompactionEntry(branch)?.id ?? null;
		if (this._backgroundCompactionFailedAt === latestCompactionId) return false;
		const tokens = estimateProjectedContextTokens(projection, branch).tokens + additionalTokens;
		if (tokens < start) return false;

		const leafId = this.sessionManager.getLeafId();
		const preparation = prepareCompaction(branch, settings);
		const sessionModel = this.model;
		if (!leafId || !preparation || !sessionModel) return false;
		const firstKeptIndex = branch.findIndex((entry) => entry.id === preparation.firstKeptEntryId);
		const controller = new AbortController();
		const flags = { fromExtension: false, cancelledByExtension: false };
		const background: BackgroundCompaction = {
			leafId,
			compactionId: latestCompactionId,
			summarizedIds: new Set(branch.slice(0, firstKeptIndex).map((entry) => entry.id)),
			controller,
			settled: Promise.resolve(),
			done: false,
			fromExtension: false,
			usageRecorded: false,
		};
		// Retry notices stay silent: the TUI would show them as a blocking compaction.
		//
		// Native attempts bill each provider-reported usage once against the session
		// that launched the job. Billing ownership is the manager's stable session id;
		// it survives ordinary appends but changes when the same in-memory manager is
		// repurposed for a new session or fork, so the check stays cheap and exact.
		// Notification ownership is separate: only a job still reachable from this
		// runtime may emit entry_appended, so a late completion after dispose/reload
		// still bills the original session without notifying the replacement UI.
		const owningManager = this.sessionManager;
		const owningSessionId = owningManager.getSessionId();
		const observeUsage = (response: AssistantMessage): void => {
			if (owningManager.getSessionId() !== owningSessionId) return;
			const usage = response.usage;
			if (
				!usage ||
				(usage.input <= 0 &&
					usage.output <= 0 &&
					usage.cacheRead <= 0 &&
					usage.cacheWrite <= 0 &&
					usage.totalTokens <= 0 &&
					usage.cost.total <= 0)
			)
				return;
			const entry = owningManager.appendUsage(
				"background_compaction",
				response.provider,
				response.responseModel ?? response.model,
				usage,
			);
			background.usageRecorded = true;
			// Notify listeners only while this job is still the session's active job.
			if (this._backgroundCompaction === background) {
				this._emit({ type: "entry_appended", entry });
			}
		};
		this._backgroundCompaction = background;
		this._notifySessionActivity();
		this._emit({ type: "background_compaction_state", active: true });
		background.settled = this._summarizeAutoCompaction(
			sessionModel,
			branch,
			preparation,
			"threshold",
			false,
			controller.signal,
			flags,
			false,
			observeUsage,
		).then(
			(result) => {
				background.result = result;
				background.fromExtension = flags.fromExtension;
				background.done = true;
				this._notifySessionActivity();
			},
			() => {
				// Extension cancellation is a normal control outcome, not a model failure.
				if (!controller.signal.aborted && !flags.cancelledByExtension) {
					this._backgroundCompactionFailedAt = latestCompactionId;
					// Controlled diagnostic only: provider error text may carry credentials.
					this._backgroundCompactionFailureNotified = true;
					this._emit({ type: "background_compaction_end", errorMessage: "Background compaction failed" });
				}
				background.done = true;
				this._notifySessionActivity();
			},
		);
		const barrier = background.settled;
		this._backgroundCompactionBarrier = barrier;
		void barrier.then(() => {
			if (this._backgroundCompactionBarrier === barrier) this._backgroundCompactionBarrier = undefined;
			if (this._backgroundCompaction === background) {
				this._emit({ type: "background_compaction_state", active: false });
			}
		});
		return false;
	}

	private _isBackgroundCompactionCurrent(job: BackgroundCompaction): boolean {
		const branch = this.sessionManager.getBranch();
		const leafIndex = branch.findIndex((entry) => entry.id === job.leafId);
		return (
			leafIndex >= 0 &&
			(getLatestCompactionEntry(branch)?.id ?? null) === job.compactionId &&
			!branch
				.slice(leafIndex + 1)
				.some((entry) => entry.type === "context_edit" && job.summarizedIds.has(entry.targetId))
		);
	}

	private _discardBackgroundCompaction(preserveClaimed = false): void {
		const background = this._backgroundCompaction;
		if (preserveClaimed && background?.claimed) {
			this._clearBackgroundCompactionFailureNotice();
			return;
		}
		background?.controller.abort();
		this._backgroundCompaction = undefined;
		if (background && !background.done) {
			this._notifySessionActivity();
			this._emit({ type: "background_compaction_state", active: false });
		}
		this._clearBackgroundCompactionFailureNotice();
	}

	/**
	 * Clear the visible failure notification without lifting per-history suppression.
	 * `_backgroundCompactionFailedAt` is only reset by an actual compaction commit,
	 * so toggling Off/On, reload, or no-op navigation cannot spend another attempt.
	 */
	private _clearBackgroundCompactionFailureNotice(): void {
		if (this._backgroundCompactionFailureNotified) {
			this._backgroundCompactionFailureNotified = false;
			this._emit({ type: "background_compaction_end" });
		}
	}

	private async _resolveRequestRoute(
		model: Model<string>,
		thinkingLevel: ThinkingLevel,
		messages: AgentMessage[],
		failed: AssistantMessage | undefined,
		signal?: AbortSignal,
	): Promise<ModelRoute> {
		const lastResponse = messages.findLastIndex((message) => message.role === "assistant");
		const userTurn = messages.slice(lastResponse + 1).some((message) => message.role === "user");
		const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
		const route = await this._modelRuntime.resolveModel(model, convertToLlm(messages), {
			reason: failed ? "retry" : userTurn ? "user" : "continuation",
			thinkingLevel,
			signal,
			failed,
			state,
		});
		signal?.throwIfAborted();
		if (route.state !== undefined && route.state !== state) {
			const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
			const entry = this.sessionManager.getEntry(
				this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
			);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		return {
			...route,
			model: this._requestModel(route.model),
			thinkingLevel: this._forcedThinkingLevel ?? route.thinkingLevel,
		};
	}

	/** Providers also clamp effort. Override only the outgoing copy, never the shared model catalog. */
	private _requestModel(model: Model<string>): Model<string> {
		const level = this._forcedThinkingLevel;
		if (this._contextWindowOverride === undefined && level === undefined) return model;
		const request = { ...model, contextWindow: this._contextWindowFor(model) };
		if (level !== undefined) {
			request.reasoning = level !== "off" || model.reasoning;
			request.thinkingLevelMap = { ...model.thinkingLevelMap, [level]: level === "off" ? undefined : level };
		}
		return request;
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareInput = this.agent.prepareInput;
		this.agent.prepareInput = async (input, signal) => {
			this._preparedInputRequest = undefined;
			signal?.throwIfAborted();
			const previous = await previousPrepareInput?.(input, signal);
			signal?.throwIfAborted();
			// Manual retry uses an uncommitted recovery context until its first response.
			// Preserve that transaction; request preparation already routes its agent-state view.
			if (this._manualRetryActive) return previous || undefined;
			let projection = this.sessionManager.buildSessionProjection();
			const model = previous?.model ?? this.agent.state.model;
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			const context = previous?.context ?? { ...input.context, messages: projection.messages };
			// Capture before awaiting routing: message_end may later mutate these objects in place.
			const contextSnapshot = snapshotMessages(context.messages);
			const inputSnapshot = snapshotMessages(input.messages);
			const route = isVirtualModel(model)
				? await this._resolveRequestRoute(
						model,
						thinkingLevel,
						[...context.messages, ...input.messages],
						this._failedResponse,
						signal,
					)
				: undefined;
			let compacted = false;
			if (
				this._exceedsCompactionThreshold(route?.model ?? model, projection, estimateMessagesTokens(input.messages))
			) {
				const abortCompaction = () => {
					if (this._agentAbortCancelsCompaction) this.abortCompaction();
				};
				signal?.addEventListener("abort", abortCompaction, { once: true });
				try {
					await this._runAutoCompaction("threshold", false);
				} finally {
					signal?.removeEventListener("abort", abortCompaction);
				}
				projection = this.sessionManager.buildSessionProjection();
				compacted = true;
			} else if (
				await this._advanceBackgroundCompaction(
					route?.model ?? model,
					projection,
					estimateMessagesTokens(input.messages),
				)
			) {
				projection = this.sessionManager.buildSessionProjection();
				compacted = true;
			}
			signal?.throwIfAborted();
			// Our compaction may replace history without rerouting: the route stands only
			// for exactly its rebuilt projection plus the captured pending input below.
			// Other content, selection, or thinking changes invalidate this single-use handoff.
			this._preparedInputRequest = {
				route,
				selectedModel: { provider: model.provider, id: model.id },
				thinkingLevel,
				messages: [...(compacted ? snapshotMessages(projection.messages) : contextSnapshot), ...inputSnapshot],
			};
			return {
				...previous,
				context: { ...context, messages: compacted ? projection.messages : context.messages },
				model: route?.model ?? model,
				thinkingLevel: route?.thinkingLevel ?? thinkingLevel,
			};
		};
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			signal?.throwIfAborted();
			const preparedInput = this._preparedInputRequest;
			this._preparedInputRequest = undefined;
			const failed = this._failedResponse;
			this._failedResponse = undefined;
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: this._manualRetryActive ? this.agent.state.messages.slice() : projection.messages,
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			signal?.throwIfAborted();
			const model = previous?.model ?? this.agent.state.model;
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			// RPC and JSON forward every session event. Only the TUI needs switch notices.
			let onSent: AgentRequestUpdate["onSent"] = previous?.onSent;
			if (this._extensionMode === "tui") {
				const selection = { provider: model.provider, id: model.id, thinkingLevel };
				onSent = (sent) => {
					previous?.onSent?.(sent);
					if (this._unsubscribeAgent) this._emit({ type: "request_sent", selection, ...sent });
				};
			}
			const currentSnapshot = snapshotMessages(context.messages);
			const inputUnchanged =
				preparedInput &&
				model.provider === preparedInput.selectedModel.provider &&
				model.id === preparedInput.selectedModel.id &&
				thinkingLevel === preparedInput.thinkingLevel &&
				currentSnapshot.length === preparedInput.messages.length &&
				currentSnapshot.every((message, index) => message === preparedInput.messages[index]);
			const contextGrowth = Math.max(
				0,
				estimateMessagesTokens(context.messages) - estimateMessagesTokens(projection.messages),
			);
			if (!isVirtualModel(model)) {
				// Threshold compaction runs here, before the request that needs it, instead of after the
				// previous run ended: a session the user never continues pays nothing.
				if (!inputUnchanged && this._exceedsCompactionThreshold(model, projection, contextGrowth)) {
					await this._runAutoCompaction("threshold", false);
					({ previous, context } = await prepare());
				}
				return {
					...previous,
					context,
					model: this._requestModel(model),
					thinkingLevel: this._forcedThinkingLevel ?? thinkingLevel,
					onSent,
				};
			}

			// Input-bearing requests already routed before their input events. Context-only
			// continuations and retries still route here, including the failed response.
			const route =
				inputUnchanged && preparedInput.route
					? preparedInput.route
					: await this._resolveRequestRoute(model, thinkingLevel, context.messages, failed, signal);
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (!inputUnchanged && this._exceedsCompactionThreshold(route.model, projection, contextGrowth)) {
				await this._runAutoCompaction("threshold", false);
				({ previous, context } = await prepare());
			}
			return { ...previous, context, model: route.model, thinkingLevel: route.thinkingLevel, onSent };
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		// A retry whose publication failed deliberately persisted nothing; its original error is reported instead.
		if (!messageEntryId && this._manualRetryCommit?.runFailedBeforeCommit && !this._manualRetryCommit.committed) {
			return false;
		}
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const boundary = await this._extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
			},
			(entries) => this._buildBoundaryContext(entries, "turn_end"),
		);
		this._commitBoundaryDrafts(boundary.entries);
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn.context);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			this._activateToolTaskForManagedExecutions();
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
						draft.origin,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		const projection = this._createBoundaryPreviewManager(drafts).buildSessionProjection();
		const pendingMessages = this._getPendingBoundaryMessages();
		const llmMessages = convertToLlm(projection.messages);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end"
					? this.agent.hasQueuedMessages()
					: finalRole === "assistant" && this.agent.hasQueuedMessages()),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: this.getSteeringMessages(),
			followUp: this.getFollowUpMessages(),
		});
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (this._startupModels?.selection) this._applyStartupSelection();
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	private async _emitAgentSettled(): Promise<void> {
		try {
			this._finishRun("finished");
		} finally {
			// A failed diagnostic write must not strand the session in a busy state.
			this._cacheWarmer?.onAgentSettled();
			this._isAgentRunActive = false;
			this._isEmittingAgentSettled = true;
			this._notifySessionActivity();
			try {
				const aborted = this._agentRunAbortRequested;
				await this._extensionRunner.emit({ type: "agent_settled", aborted });
				this._emit({ type: "agent_settled", aborted });
			} finally {
				this._isEmittingAgentSettled = false;
			}

			const deferred = this._deferredSettledActions.splice(0);
			try {
				for (const action of deferred) await action();
			} finally {
				this._resolveIdleWaitIfIdle();
			}
		}
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// An abort requested while the run was starting, e.g. during before_agent_start, stops it
		// here. agent_start is awaited before the first request.
		if (event.type === "agent_start" && this._agentRunAbortRequested) this.agent.abort();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}

		if (event.type === "run_failure" && this._manualRetryCommit && !this._manualRetryCommit.committed) {
			this._manualRetryCommit.runFailedBeforeCommit = true;
			this._manualRetryCommit.runFailureMessage = event.message.errorMessage;
		}
		if (event.type === "agent_end") this._preparedInputRequest = undefined;

		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const messageText = contentText(event.message.content, "");
			// Check steering queue first
			const steeringIndex = this._steeringMessages.indexOf(messageText);
			if (steeringIndex !== -1) {
				this._steeringMessages.splice(steeringIndex, 1);
				this._queuedSteeringMessages.splice(steeringIndex, 1);
				this._emitQueueUpdate();
			} else {
				// Check follow-up queue
				const followUpIndex = this._followUpMessages.indexOf(messageText);
				if (followUpIndex !== -1) {
					this._followUpMessages.splice(followUpIndex, 1);
					this._queuedFollowUpMessages.splice(followUpIndex, 1);
					this._emitQueueUpdate();
				}
			}
			// Normalize queued images at delivery, before events and persistence see the message,
			// so they get the same resize as idle prompts with the current model's limits (#11738).
			if (this._queuedMessagesWithImages.has(event.message)) {
				this._queuedMessagesWithImages.delete(event.message);
				await this._normalizeQueuedMessageImages(event.message);
			}
		}

		// Emit to extensions first. If the active run has already been aborted,
		// do not let an extension lifecycle hook keep the agent in Working...
		// forever; still continue with session/UI bookkeeping below.
		const signal = this.agent.signal;
		if (event.type === "message_end") {
			try {
				if (!signal?.aborted) {
					await abortable(this._emitExtensionEvent(event, signal), signal);
				}
			} catch (error) {
				if (!signal?.aborted) throw error;
			} finally {
				this._emitUninterruptibleMessageEnd(event);
			}
		} else if (!signal?.aborted) {
			try {
				await abortable(this._emitExtensionEvent(event), signal);
			} catch (error) {
				if (!signal?.aborted) throw error;
			}
		}

		// Notify all listeners
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			let bufferedFirstRetryMessage = false;
			if (
				event.message.role === "system" &&
				this._manualRetryCommit &&
				!this._manualRetryCommit.committed &&
				!this._manualRetryCommit.runFailedBeforeCommit
			) {
				this._manualRetryCommit.recoveryMessages.push(event.message);
				bufferedFirstRetryMessage = true;
			}
			let committedFirstRetryAssistant = false;
			if (
				event.message.role === "assistant" &&
				this._manualRetryCommit &&
				!this._manualRetryCommit.committed &&
				!this._manualRetryCommit.runFailedBeforeCommit
			) {
				try {
					this.sessionManager.commitContinuation({
						expectedSessionId: this._manualRetryCommit.expectedSessionId,
						expectedLeafId: this._manualRetryCommit.expectedLeafId,
						expectedGeneration: this._manualRetryCommit.expectedGeneration,
						expectedEntryCount: this._manualRetryCommit.expectedEntryCount,
						branchFromId: this._manualRetryCommit.branchFromId,
						messages: [...this._manualRetryCommit.recoveryMessages, event.message],
					});
				} catch (error) {
					this._manualRetryCommit.runFailedBeforeCommit = true;
					this._manualRetryCommit.runFailureMessage = error instanceof Error ? error.message : String(error);
					throw error;
				}
				this._manualRetryCommit.committed = true;
				committedFirstRetryAssistant = true;
			}

			let entryId: string | undefined;
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
					event.message.origin,
				);
			} else if (
				!bufferedFirstRetryMessage &&
				!committedFirstRetryAssistant &&
				!(
					event.message.role === "assistant" &&
					this._manualRetryCommit?.runFailedBeforeCommit &&
					!this._manualRetryCommit.committed
				) &&
				(event.message.role === "system" ||
					event.message.role === "user" ||
					event.message.role === "assistant" ||
					event.message.role === "toolResult")
			) {
				// Regular LLM message - persist as SessionMessageEntry
				entryId = this.sessionManager.appendMessage(event.message);
			}
			if (entryId) this._entryIdsByMessage.set(event.message, entryId);
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._lastAssistantMessage = assistantMsg;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
					this._retryGlobalAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		const policy = this._effectiveRetryPolicy();

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return (
					this._isRetryableError(message as AssistantMessage) &&
					getAssistantRetryPlan(message as AssistantMessage, policy, this._retryGlobalAttempt) !== undefined
				);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy, so match it by source entry as well.
		const entryId = this._findPersistedMessageEntryId(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _emitUninterruptibleMessageEnd(event: Extract<AgentEvent, { type: "message_end" }>): void {
		const extensionEvent: MessageEndEvent = {
			type: "message_end",
			message: event.message,
		};
		const replacement = this._extensionRunner.emitUninterruptibleMessageEnd(extensionEvent);
		if (replacement) this._applyMessageEndReplacement(event.message, replacement);
	}

	private _applyMessageEndReplacement(target: AgentMessage, replacement: AgentMessage): void {
		// Untyped extension handlers can return messages with null/missing content;
		// normalize so it never enters agent state or session history.
		const normalized =
			(replacement.role === "user" ||
				replacement.role === "assistant" ||
				replacement.role === "toolResult" ||
				replacement.role === "custom") &&
			replacement.content == null
				? ({ ...replacement, content: [] } as AgentMessage)
				: replacement;
		this._replaceMessageInPlace(target, normalized);
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent, signal?: AbortSignal): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: structuredClone(event.message),
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			// abortable() cannot cancel the underlying handler promise. Once terminal
			// cleanup starts, ignore a late ordinary replacement so it cannot overwrite
			// the authoritative redaction in agent state.
			if (replacement && !signal?.aborted) {
				this._applyMessageEndReplacement(event.message, replacement);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/** Permanently stop admitting new work before shutdown cancellation begins. */
	prepareForShutdown(): void {
		this._isShuttingDown = true;
		if (this._processRegistry) {
			// Request native cancellation before runtime abort or extension hooks can await.
			// dispose() still awaits the same native lifetimes and cleanup outcomes.
			void closePendingSessionSpawns(this._processRegistry).catch(() => {});
		}
	}

	private _assertNotShuttingDown(): void {
		if (this._isShuttingDown) throw new Error("Session is shutting down");
	}

	private _cancelSessionOperations(): void {
		this._agentRunAbortRequested = true;
		for (const cancel of [
			() => this.abortRetry(),
			() => this.abortCompaction(),
			() => this.abortBranchSummary(),
			() => this.abortBash(),
			() => this.agent.abort(),
		]) {
			try {
				cancel();
			} catch {
				// One abort hook must not skip the remaining synchronous cleanup.
			}
		}
	}

	/**
	 * Permanently close admission, cancel operations and disconnect listeners synchronously.
	 * Completion does not wait for noncooperative extension or tool code.
	 */
	async dispose(): Promise<void> {
		this.prepareForShutdown();
		const registry = this._processRegistry;
		// Close native admission and request cancellation before any shutdown hook or await.
		const pending = registry ? closePendingSessionSpawns(registry) : undefined;
		this._cancelSessionOperations();
		try {
			this._discardBackgroundCompaction();
		} catch {
			// Background cancellation must not skip the remaining shutdown cleanup.
		}
		try {
			this.agent.managedExecutions.dispose();
		} catch {
			// Managed cleanup must not skip the remaining synchronous cleanup.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this._unsubscribeModelsChanged();
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		cleanupBinding(this.sessionManager.getBindingId());
		cleanupSessionResources(this.sessionId);
		try {
			await pending;
		} finally {
			await registry?.close();
		}
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Speculate at most 32768 tokens before the foreground threshold. */
	backgroundCompactionStart(threshold: number): number | undefined {
		const ratio = this.settingsManager.getCompactionBackgroundStartRatio();
		if (ratio === undefined || threshold <= 0) return undefined;
		return threshold - Math.min(32768, (1 - ratio) * threshold);
	}

	private _contextWindowFor(model: Model<string> | undefined): number {
		return this._contextWindowOverride ?? model?.contextWindow ?? 0;
	}

	/** Effective local token budget, including a virtual model's most recent route. */
	get contextWindow(): number {
		return this._contextWindowFor(this._limitsModel());
	}

	setContextWindow(tokens: number | undefined): void {
		if (!this.model) throw new Error("Select a model first");
		const reserve = this.settingsManager.getCompactionReserveTokens(this.model);
		if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens <= reserve || tokens <= 0)) {
			throw new RangeError(`Context window must be a whole number of tokens greater than the reserve (${reserve})`);
		}
		if (tokens === this._contextWindowOverride) return;
		this._contextWindowOverride = tokens;
		// A previously prepared summary may no longer be due under the new threshold.
		this._discardBackgroundCompaction(true);
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && !this.isCompacting;
	}

	/** Specific foreground phases take precedence without hiding concurrent managed work. */
	getSessionActivity(): SessionActivity {
		const { ordinaryTasks, longTurnTasks, backgroundProcesses } = this.agent.managedExecutions.getActiveTaskCounts();
		const runActive = this._isAgentRunActive;
		let state: SessionActivity["state"] = "idle";
		if (this._branchSummaryAbortController) state = "branchSummary";
		else if (this.isCompacting) state = "compaction";
		else if (this.isRetrying) state = "retry";
		else if (runActive || ordinaryTasks || longTurnTasks || backgroundProcesses) state = "working";
		return {
			state,
			runActive,
			backgroundCompaction: this.isBackgroundCompacting,
			ordinaryTasks,
			longTurnTasks,
			backgroundProcesses,
		};
	}

	private _notifySessionActivity(): void {
		if (!this._activityObservers.size || this._isShuttingDown) return;
		const previous = this._lastActivity;
		const next = this.getSessionActivity();
		if (
			next.state === previous?.state &&
			next.runActive === previous.runActive &&
			next.backgroundCompaction === previous.backgroundCompaction &&
			next.ordinaryTasks === previous.ordinaryTasks &&
			next.longTurnTasks === previous.longTurnTasks &&
			next.backgroundProcesses === previous.backgroundProcesses
		)
			return;
		this._lastActivity = next;
		// Deliver before pending continuations resume, serializing reentrant transitions.
		if (this._activityQueue.push(next) > 1) return;
		for (const snapshot of this._activityQueue) {
			for (const listener of [...this._activityObservers]) {
				if (!this._activityObservers.has(listener)) continue;
				try {
					void Promise.resolve(listener(snapshot)).catch(() => {});
				} catch {
					// An observer must not interrupt native completion or other listeners.
				}
			}
		}
		this._activityQueue.length = 0;
	}

	private _onSessionActivityChange(listener: (activity: SessionActivity) => void): () => void {
		if (!this._activityObservers.size) {
			this._lastActivity = this.getSessionActivity();
			this._unsubscribeTasks = this.agent.managedExecutions.subscribeToActiveTasks(() =>
				this._notifySessionActivity(),
			);
		}
		const observe = (value: SessionActivity) => listener(value);
		this._activityObservers.add(observe);
		return () => {
			this._activityObservers.delete(observe);
			if (!this._activityObservers.size) {
				this._unsubscribeTasks?.();
				this._unsubscribeTasks = undefined;
			}
		};
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt({
			...(this._runSystemPromptOptions ?? this._baseSystemPromptOptions),
			model: this._promptModel(),
		});
	}

	/** The model section's identity: always the model the next request goes to. */
	private _promptModel(): SystemPromptModel {
		const { id, name, provider } = this.agent.state.model;
		return { id, name, provider };
	}

	/**
	 * The live base prompt options, set to name the model the next request goes to. A model switch does not rebuild
	 * them, so `before_agent_start` and `getSystemPromptOptions()` would otherwise show the model of the last rebuild,
	 * and a prompt an extension builds from them would send it.
	 */
	private _currentBaseSystemPromptOptions(): NormalizedBuildSystemPromptOptions {
		this._baseSystemPromptOptions.model = this._promptModel();
		return this._baseSystemPromptOptions;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter and output schemas, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const previous = this.getActiveToolNames();
		this._setActiveTools(toolNames);
		// A loadout that deactivates a tool of the restored one replaces it, and its pending tools are
		// dropped. One that only adds tools, like activating tool_search, keeps them, and so does one
		// that only deactivates tools outside the restored loadout, such as an extension's own tool that
		// the restore or reload activated as newly registered.
		const active = new Set(this.getActiveToolNames());
		if (previous.some((name) => !active.has(name) && this._restoredToolNames.has(name))) {
			this._pendingToolNames.clear();
		}
	}

	private _setActiveTools(toolNames: string[]): void {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._rebuildSystemPrompt(tools.map((tool) => tool.name));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
	 * to tools restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		return this._getToolExposure(name) !== "direct" && this._toolRegistry.has("tool_search");
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => {
			const exposure = this._getToolExposure(tool.name);
			return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
		});
	}

	/** The session's tools as `prepareLoadout` and `directCallError` see them, with `declared` the active tools. */
	private _toolLoadout(declared: AgentTool[]): ToolLoadout {
		return {
			declared,
			callable: this._getCallableTools(new Set(declared.map((tool) => tool.name))),
			registered: [...this._toolRegistry.values()],
			getExposure: (name) => this._getToolExposure(name),
			getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
			getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
		};
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout = this._toolLoadout(tools);
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		this._hiddenDeclarations = hidden;
		this.agent.state.tools = declared;
		return declared;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** This window's route key. Independent of `sessionId`. */
	get bindingId(): string {
		return this.sessionManager.getBindingId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._startupModels = undefined;
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			model: this._promptModel(),
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		// The model may have changed since the options were built (setModel, cycleModel, extensions).
		options.model = this._promptModel();
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[] = []): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		// All system messages on the branch, including those before a compaction. Compaction snapshots
		// are derived from these, so replaying them gives the current loadout.
		const systemMessages = this.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));
		// No recorded loadout: keep the current tools.
		if (systemMessages.length === 0) return;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			systemMessages
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(systemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are not registered yet, such as MCP tools of servers still connecting, are
		// activated when they register. Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		this._restoredToolNames = new Set(
			applyToolModifiers(
				getCurrentTools(systemMessages).map((tool) => tool.name),
				modifiers,
			),
		);
		// Ignores names that are not registered.
		this._setActiveTools(names);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/**
	 * Start a run from a user or custom message. The session counts as busy from here on, so
	 * messages sent while before_agent_start handlers run are queued into this run instead of
	 * starting another, and an abort requested meanwhile aborts the run as soon as it exists.
	 * @param onStarted Called once the run's messages are prepared, before the first request.
	 */
	private async _startRun(
		trigger: BeforeAgentStartTrigger,
		onStarted?: () => void,
		rawInputText?: string,
		preparationSignal?: AbortSignal,
	): Promise<void> {
		let messages: AgentMessage[];
		this._assertNotShuttingDown();
		this._assertStartupModelReady();
		this._isAgentRunActive = true;
		this._agentRunAbortRequested = false;
		this._notifySessionActivity();
		try {
			this._throwIfPreparationAborted(preparationSignal);
			messages = await this._prepareRun(trigger, rawInputText, preparationSignal);
			this._throwIfPreparationAborted(preparationSignal);
			this._assertNotShuttingDown();
		} catch (error) {
			this._isAgentRunActive = false;
			this._notifySessionActivity();
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			this._resolveIdleWaitIfIdle();
			throw error;
		}
		// Messages held while the run was starting go before its starting messages, as they would
		// have while idle. No run exists yet, so they cannot split a tool call from its result.
		this._flushPendingBashMessages();
		this._flushPendingCustomMessages();
		onStarted?.();

		// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
		this._failedResponse = undefined;
		this._recordSelection();
		// The run records the loadout in the transcript; restored tools that did not register by now
		// are dropped, so a tool that never registers does not stay pending.
		this._pendingToolNames.clear();
		this._continuationAnchorId = undefined;
		this._continuationBranchLeafId = undefined;
		this._runId = this.sessionManager.appendRunState("started");
		try {
			await this.agent.prompt(messages);
			while (!this._agentRunAbortRequested) {
				if (await this._handlePostAgentRun()) {
					if (this._agentRunAbortRequested) break;
					await this.agent.continue();
					continue;
				}
				if (this._agentRunAbortRequested || !(await this._runBeforeSettleBoundary())) break;
				if (this._agentRunAbortRequested) break;
				await this.agent.continue();
			}
		} finally {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._preparedInputRequest = undefined;
			this._failedResponse = undefined;
			this._runSystemPromptOptions = undefined;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			await this._emitAgentSettled();
		}
	}

	/**
	 * Prepare a run and return its starting messages: compact first when needed, emit
	 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
	 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
	 * system patch first when the prompt changed.
	 */
	private async _prepareRun(
		trigger: BeforeAgentStartTrigger,
		rawInputText?: string,
		preparationSignal?: AbortSignal,
	): Promise<AgentMessage[]> {
		this._assertNotShuttingDown();
		this._throwIfPreparationAborted(preparationSignal);
		// Check overflow recovery before sending (including aborted responses). Threshold
		// checks wait for prepareInput, where pending input and the routed model are known.
		// The starting message is sent below, so do not call agent.continue() here.
		// Compaction keeps its own interrupt; this signal only stops the prompt after it returns.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false, false, false);
		}

		this._throwIfPreparationAborted(preparationSignal);
		this._assertNotShuttingDown();
		const selectedToolsBefore = this._baseSystemPromptOptions.selectedTools;
		const result = await raceWithAbortSignal(
			this._extensionRunner.emitBeforeAgentStart(trigger, this._currentBaseSystemPromptOptions(), preparationSignal),
			preparationSignal,
		);
		this._throwIfPreparationAborted(preparationSignal);
		this._assertNotShuttingDown();
		// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
		// which updates the live loadout instead. An explicit edit wins; otherwise the live
		// loadout is authoritative, so a setActiveTools() call is not undone here.
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (!handlerEditedTools) result.systemPromptOptions.selectedTools = this.getActiveToolNames();

		const messages: AgentMessage[] = [];
		if (trigger.messageType === "custom") {
			messages.push(trigger.message);
		} else {
			// Normalize images after before_agent_start so extension-driven model selection
			// determines the resize profile used for the request and history.
			const normalized = await this._normalizePromptImages(trigger.images, preparationSignal);
			const text =
				normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
			const message: UserMessage = {
				role: "user",
				content: [{ type: "text", text }, ...normalized.images],
				origin: trigger.origin,
				timestamp: Date.now(),
			};
			setRawInputText(message, rawInputText);
			messages.push(message);
		}
		this._throwIfPreparationAborted(preparationSignal);
		this._assertNotShuttingDown();
		// Inject any pending "nextTurn" messages as context alongside the starting message.
		// A cancelled preparation must not consume them or apply the handler's prompt and tools.
		messages.push(...this._pendingNextTurnMessages);
		this._pendingNextTurnMessages = [];
		for (const msg of result.messages) {
			messages.push({
				role: "custom",
				customType: msg.customType,
				// Untyped extensions can pass null/missing content; normalize at ingestion.
				content: msg.content ?? [],
				display: msg.display,
				details: msg.details,
				origin: msg.origin,
				timestamp: Date.now(),
			});
		}
		const updateMessage = this._preparePromptAndToolLoadout(result.systemPromptOptions);
		this._runSystemPromptOptions = result.systemPromptOptions;
		if (updateMessage) messages.unshift(updateMessage);
		return messages;
	}

	private _finishRun(state: "finished" | "aborted"): void {
		if (!this._runId || this._isShuttingDown) return;
		const runId = this._runId;
		this._runId = undefined;
		this.sessionManager.appendRunState(state, runId);
	}

	/** Pure eligibility shared by the idle hint, cold-start recovery, and manual retry. */
	get canRetry(): boolean {
		try {
			this._planRetry();
			return true;
		} catch {
			return false;
		}
	}

	private _planRetry(): ContinuationPlan {
		const continuationAnchorId = this._continuationAnchorId;
		this._assertNotShuttingDown();
		if (this._manualRetryActive || this._isAgentRunActive) {
			throw new Error("Agent is already processing a retry.");
		}
		if (
			this.isCompacting ||
			this.isBashRunning ||
			this._retryAbortController !== undefined ||
			this._autoCompactionAbortController !== undefined
		) {
			throw new Error("Cannot retry while another session operation is in progress.");
		}
		if (this.pendingMessageCount > 0 || this.agent.hasQueuedMessages() || this._pendingNextTurnMessages.length > 0) {
			throw new Error("Cannot retry while queued messages are pending.");
		}
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}
		const branchEntries = continuationAnchorId
			? this.sessionManager.getBranch(this._continuationBranchLeafId ?? continuationAnchorId)
			: this.sessionManager.getBranch();
		return planContinuation({
			branchEntries,
			selectedEntryId: continuationAnchorId,
			recoveryTimestamp: Date.now(),
		});
	}

	/** @internal The model-refresh-session-rebind patch distinguishes a temporary fallback from a selection. */
	get retryModelPending(): boolean {
		return "isStartupModelPending" in this && this.isStartupModelPending === true;
	}

	/** Recover a safe boundary; an optional startup guard lets fresh input take priority after authentication. */
	async retry(shouldStart?: () => boolean): Promise<void> {
		if (shouldStart?.() === false) return;
		this._planRetry();
		if (this.retryModelPending)
			throw new Error("Model catalog not ready. Try /retry after refresh or select a model first.");
		const expectedSessionId = this.sessionManager.getSessionId();
		const expectedLeafId = this.sessionManager.getLeafId();
		const expectedGeneration = this.sessionManager.getGeneration();
		const expectedEntryCount = this.sessionManager.getEntryCount();
		const model = this.model!;
		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(model.provider) ||
			(await this._modelRuntime.checkAuth(model.provider)) !== undefined;
		if (shouldStart?.() === false) return;
		if (!hasConfiguredAuth) throw new Error(formatNoApiKeyFoundMessage(model.provider));
		// Authentication can yield; never redirect a pending retry to a changed target.
		const plan = this._planRetry();
		if (
			this.model !== model ||
			this.sessionManager.getSessionId() !== expectedSessionId ||
			this.sessionManager.getLeafId() !== expectedLeafId ||
			this.sessionManager.getGeneration() !== expectedGeneration
		) {
			throw new Error("Session changed while preparing retry. Try /retry again.");
		}
		this._agentRunAbortRequested = false;
		// Retry publishes a sibling branch; its retained anchor, not the failed leaf, owns the run.
		this._runId = this.sessionManager.appendRunState("started", undefined, plan.anchorEntryId);
		const recoveryCue: ManualRetryRecoveryMessage | undefined =
			plan.kind === "interrupted_assistant"
				? {
						role: "manualRetryRecovery",
						partialAssistantText: plan.partialAssistantText,
						timestamp: Date.now(),
					}
				: undefined;
		const previousMessages = this.agent.state.messages;
		this._manualRetryActive = true;
		this._isAgentRunActive = true;
		this._notifySessionActivity();
		this._lastAssistantMessage = undefined;
		this._manualRetryCommit = {
			expectedSessionId,
			expectedLeafId,
			expectedGeneration,
			expectedEntryCount,
			branchFromId: plan.anchorEntryId,
			recoveryMessages: plan.recoveryMessages,
			committed: false,
			runFailedBeforeCommit: false,
			runFailureMessage: undefined,
		};
		this.agent.state.messages = [
			...plan.contextMessages,
			...(plan.providerRecoveryMessages ?? []),
			...plan.recoveryMessages,
			...(recoveryCue ? [recoveryCue] : []),
		];
		try {
			await this.agent.continue();
			if (this._manualRetryCommit.runFailureMessage) {
				throw new Error(this._manualRetryCommit.runFailureMessage);
			}
			while (await this._handlePostAgentRun()) {
				await this.agent.continue();
				if (this._manualRetryCommit.runFailureMessage) {
					throw new Error(this._manualRetryCommit.runFailureMessage);
				}
			}
			if (this._manualRetryCommit.runFailureMessage) {
				throw new Error(this._manualRetryCommit.runFailureMessage);
			}
			if (!this._manualRetryCommit.committed) {
				throw new Error("Retry continuation ended without an assistant response");
			}
			this._continuationAnchorId = undefined;
			this._continuationBranchLeafId = undefined;
			this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
		} finally {
			if (!this._manualRetryCommit?.committed) {
				this.agent.state.messages = previousMessages;
			}
			this._manualRetryCommit = undefined;
			this._manualRetryActive = false;
			this._runSystemPromptOptions = undefined;
			await this._emitAgentSettled();
		}
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const message = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}
		if (!message) return this.agent.hasQueuedMessages();

		if (this._isRetryableError(message) && (await this._prepareRetry(message))) {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = message;
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (message.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: message.errorMessage,
			});
			this._retryAttempt = 0;
			this._retryGlobalAttempt = 0;
		}

		if (await this._checkCompaction(message, true, true)) {
			return !this._agentRunAbortRequested;
		}

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	private async _runBeforeSettleBoundary(): Promise<boolean> {
		if (!this._extensionRunner.hasHandlers("agent_before_settle")) return this.agent.hasQueuedMessages();
		this._isBeforeSettle = true;
		this._abortDuringBeforeSettle = false;
		try {
			const result = await this._extensionRunner.emitBoundary(
				{ type: "agent_before_settle", outcome: this._lastActivityOutcome },
				(entries) => this._buildBoundaryContext(entries, "agent_before_settle"),
			);
			this._commitBoundaryDrafts(result.entries);
			this._flushPendingCustomMessages();
			const finalContext = this._buildBoundaryContext([], "agent_before_settle");
			if (this._abortDuringBeforeSettle) return false;
			const shouldContinue = result.continue || this.agent.hasQueuedMessages();
			if (shouldContinue && !finalContext.canContinue) {
				if (result.continue) this._reportInvalidBoundaryContinuation("agent_before_settle");
				return false;
			}
			return shouldContinue;
		} finally {
			this._isBeforeSettle = false;
		}
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
		origin?: MessageOrigin,
		preparationSignal?: AbortSignal,
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		this._assertNotShuttingDown();
		this._throwIfPreparationAborted(preparationSignal);
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await raceWithAbortSignal(
			this._extensionRunner.emitInput(text, images, source, streamingBehavior, origin, preparationSignal),
			preparationSignal,
		);
		this._throwIfPreparationAborted(preparationSignal);
		this._assertNotShuttingDown();
		if (inputResult.action === "handled") {
			// An extension swallowed this input (e.g. takeover capture) and will re-issue it via
			// sendUserMessage. Remember the swallowed payload so the re-issue can be attributed
			// to this original origin instead of the re-issuing extension.
			this._swallowedInputs.push({ text, images, origin: origin ?? inputOrigin(source) });
			if (this._swallowedInputs.length > 8) this._swallowedInputs.shift();
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
		preparationSignal?: AbortSignal,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			this._throwIfPreparationAborted(preparationSignal);
			const processed = await raceWithAbortSignal(
				processImage(Buffer.from(image.data, "base64"), image.mimeType, {
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
				}),
				preparationSignal,
			);
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option,
	 *   also when another prompt starts a run while this one is being prepared
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		this._assertNotShuttingDown();
		const preparationSignal = options?.preparationSignal;
		this._throwIfPreparationAborted(preparationSignal);
		if (this._isEmittingAgentSettled) {
			// The deferred call runs after this prompt() has already returned to the TUI.
			// Drop it when preparation was cancelled instead of failing session settlement.
			this._deferredSettledActions.push(async () => {
				if (preparationSignal?.aborted) return;
				await this.prompt(text, options);
			});
			return;
		}
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via pi.sendMessage()
		if (expandPromptTemplates && text.startsWith("/")) {
			const handled = await this._tryExecuteExtensionCommand(text);
			if (handled) {
				// Extension command executed, no prompt to send. A command may legitimately
				// replace this session (newSession/fork/switchSession), shutting it down (#2860).
				preflightResult?.("handled");
				return;
			}
			// Unhandled text would continue into the agent; never after shutdown began.
			this._assertNotShuttingDown();
		}

		if (this._compactionAbortController !== undefined || this._branchSummaryAbortController !== undefined) {
			throw new Error(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		}

		// Reserve the context through async input hooks and auth checks so tree navigation cannot
		// start meanwhile (#9154).
		this._promptPreflightCount++;
		let prepared:
			| { text: string; images: ImageContent[] | undefined; origin: MessageOrigin; rawInputText?: string }
			| undefined;
		try {
			prepared = await this._preparePrompt(text, options);
			this._throwIfPreparationAborted(preparationSignal);
			if (!prepared) return;
			// A prompt sent while a run streams is queued into it, without requiring a model and auth.
			// Cancellation belongs to this submission and must not take another run's queue.
			if (this.isStreaming) {
				await this._queuePrompt(prepared.text, prepared.images, prepared.origin, options, prepared.rawInputText);
				return;
			}
			await this._validateModelAndAuth(preparationSignal);
			this._throwIfPreparationAborted(preparationSignal);
		} finally {
			this._promptPreflightCount--;
		}
		// Check again: validating auth and returning from the awaits above yield, so a prompt sent in
		// the same tick may have started a run meanwhile (#12186). Starting a second run would fail in
		// agent.prompt() after before_agent_start ran and nextTurn messages were consumed. No await
		// separates this check from _startRun marking the run active, so only one prompt can start.
		this._throwIfPreparationAborted(preparationSignal);
		if (this.isStreaming) {
			await this._queuePrompt(prepared.text, prepared.images, prepared.origin, options, prepared.rawInputText);
			return;
		}
		await this._startRun(
			{ messageType: "user", prompt: prepared.text, images: prepared.images, origin: prepared.origin },
			() => preflightResult?.("started"),
			prepared.rawInputText,
			preparationSignal,
		);
	}

	/** Reject when this submission's preparation was cancelled. Other callers pass no signal. */
	private _throwIfPreparationAborted(signal?: AbortSignal): void {
		if (!signal?.aborted) return;
		if (signal.reason !== undefined) throw signal.reason;
		const error = new Error("Prompt preparation cancelled");
		error.name = "AbortError";
		throw error;
	}

	/**
	 * Run input hooks and expand skills and templates.
	 * Returns the expanded prompt, or undefined when an input handler handled it.
	 */
	private async _preparePrompt(
		text: string,
		options?: PromptOptions,
	): Promise<
		{ text: string; images: ImageContent[] | undefined; origin: MessageOrigin; rawInputText?: string } | undefined
	> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		const origin = options?.origin ?? inputOrigin(options?.source);

		// Emit input event for extension interception (before skill/template expansion)
		const processedInput = await this._runInputHandlers(
			text,
			options?.images,
			origin.type,
			this.isStreaming ? options?.streamingBehavior : undefined,
			origin,
			options?.preparationSignal,
		);
		if (!processedInput) {
			preflightResult?.("handled");
			return undefined;
		}
		const { text: currentText, images: currentImages } = processedInput;

		// Running the command ends the startup warning about session disk compression.
		if (expandPromptTemplates && /^\/session-disk-compression(?:\s|$)/.test(currentText)) {
			this.settingsManager.setSessionDiskCompressionWarning(false);
		}
		// Expand skill commands (/skill:name args) and prompt templates (/template args)
		const { text: expandedText, rawInputText } = expandPromptTemplates
			? this._expandInputCommands(currentText, currentText === text, origin)
			: { text: currentText, rawInputText: undefined };

		return { text: expandedText, images: currentImages, origin, rawInputText };
	}

	/** Throw when no model is selected or its provider has no usable auth. */
	private async _validateModelAndAuth(preparationSignal?: AbortSignal): Promise<void> {
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}
		this._assertStartupModelReady();

		this._throwIfPreparationAborted(preparationSignal);
		// checkAuth may ignore the signal. Stop waiting either way, then discard a late result.
		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
			(await raceWithAbortSignal(
				this._modelRuntime.checkAuth(this.model.provider, { signal: preparationSignal }),
				preparationSignal,
			)) !== undefined;
		this._assertNotShuttingDown();
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}
	}

	/** Queue an expanded prompt into the active run by its streamingBehavior; throws without one. */
	private async _queuePrompt(
		text: string,
		images: ImageContent[] | undefined,
		origin: MessageOrigin,
		options: PromptOptions | undefined,
		rawInputText?: string,
	): Promise<void> {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			await this._queueFollowUp(text, images, origin, rawInputText);
		} else {
			await this._queueSteer(text, images, origin, rawInputText);
		}
		options.preflightResult?.("queued");
	}

	/**
	 * Expand a skill command, then a prompt template. Returns the raw interactive command only when a
	 * prompt template actually changed it: skill blocks keep their invocation in the stored content.
	 * @param unchangedInput Whether input handlers left the submitted text untouched.
	 */
	private _expandInputCommands(
		text: string,
		unchangedInput: boolean,
		origin: MessageOrigin,
	): { text: string; rawInputText: string | undefined } {
		const afterSkill = this._expandSkillCommand(text);
		const expanded = expandPromptTemplate(afterSkill, [...this.promptTemplates]);
		const recordRaw = expanded !== afterSkill && unchangedInput && origin.type === "interactive";
		return { text: expanded, rawInputText: recordRaw ? text : undefined };
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext(getExtensionOrigin(command.sourceInfo));

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
		origin: MessageOrigin,
	): Promise<QueuedInputDisposition> {
		this._assertNotShuttingDown();
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
			origin,
		);
		if (!processedInput) return "handled";

		const { text: expandedText, rawInputText } = this._expandInputCommands(
			processedInput.text,
			processedInput.text === text,
			origin,
		);

		if (behavior === "steer") {
			await this._queueSteer(expandedText, processedInput.images, origin, rawInputText);
		} else {
			await this._queueFollowUp(expandedText, processedInput.images, origin, rawInputText);
		}
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "steer", options?.source ?? "sdk", inputOrigin(options?.source));
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "followUp", options?.source ?? "sdk", inputOrigin(options?.source));
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(
		text: string,
		images?: ImageContent[],
		origin?: MessageOrigin,
		rawInputText?: string,
	): Promise<void> {
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		this._assertNotShuttingDown();
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		if (images) {
			content.push(...images);
		}
		const message: UserMessage = { role: "user", content, origin, timestamp: Date.now() };
		setRawInputText(message, rawInputText);
		if (images?.length) this._queuedMessagesWithImages.add(message);
		// Parallel to _steeringMessages; carries origin through delivery (message_start splices both).
		this._queuedSteeringMessages.push(message);
		this.agent.steer(message);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(
		text: string,
		images?: ImageContent[],
		origin?: MessageOrigin,
		rawInputText?: string,
	): Promise<void> {
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		this._assertNotShuttingDown();
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		if (images) {
			content.push(...images);
		}
		const message: UserMessage = { role: "user", content, origin, timestamp: Date.now() };
		setRawInputText(message, rawInputText);
		if (images?.length) this._queuedMessagesWithImages.add(message);
		// Parallel to _followUpMessages; carries origin through delivery (message_start splices both).
		this._queuedFollowUpMessages.push(message);
		this.agent.followUp(message);
	}

	/** Replace a queued user message's images in place with normalized ones, appending hints to its text. */
	private async _normalizeQueuedMessageImages(message: UserMessage): Promise<void> {
		if (typeof message.content === "string") return;
		const [first, ...rest] = message.content;
		if (first?.type !== "text") return;
		const images = rest.filter((block): block is ImageContent => block.type === "image");
		const normalized = await this._normalizePromptImages(images);
		const text = normalized.hints.length > 0 ? `${first.text}\n\n${normalized.hints.join("\n")}` : first.text;
		message.content = [
			{ type: "text", text },
			...rest.filter((block) => block.type !== "image"),
			...normalized.images,
		];
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
		origin: MessageOrigin = { type: "sdk" },
	): Promise<void> {
		this._assertNotShuttingDown();
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			origin,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			if (this._isEmittingAgentSettled) {
				this._deferredSettledActions.push(async () => await this.sendCustomMessage(message, options, origin));
				return;
			}
			await this._startRun({ messageType: "custom", message: appMessage, origin: appMessage.origin });
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
			appMessage.origin,
		);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
		origin: MessageOrigin = { type: "sdk" },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		// A re-issued swallowed input is attributed to its original origin, not the
		// re-issuing extension. Exact-content match, oldest first, one-time claim.
		const claim = this._swallowedInputs.findIndex(
			(s) => s.text === text && sameImages(s.images, images) && s.origin.type !== "extension",
		);
		if (claim >= 0) {
			origin = this._swallowedInputs[claim].origin;
			this._swallowedInputs.splice(claim, 1);
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: origin.type,
			origin,
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this._queuedSteeringMessages = [];
		this._queuedFollowUpMessages = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	/** Structured queue snapshots preserve origin and attachments for UI/SDK consumers. */
	getQueuedInputs(): { steering: readonly UserMessage[]; followUp: readonly UserMessage[] } {
		return { steering: this._queuedSteeringMessages.slice(), followUp: this._queuedFollowUpMessages.slice() };
	}

	/** Retrieve only terminal drafts; plugin/custom messages and image attachments stay queued. */
	takeInteractiveDrafts(): { steering: string[]; followUp: string[] } {
		const { steering, followUp } = this.takeInteractiveDraftMessages();
		return {
			steering: steering.map((message) => contentText(message.content, "")),
			followUp: followUp.map((message) => contentText(message.content, "")),
		};
	}

	/** Like takeInteractiveDrafts(), but returns the queued message objects instead of their text. */
	takeInteractiveDraftMessages(): { steering: UserMessage[]; followUp: UserMessage[] } {
		const isDraft = (message: UserMessage) =>
			message.origin?.type === "interactive" &&
			(typeof message.content === "string" || !message.content.some((part) => part.type === "image"));
		// Splice the parallel object array and upstream's text mirror at the same indices, descending.
		const removeDrafts = (messages: UserMessage[], texts: string[]): UserMessage[] => {
			const selected = messages.filter(isDraft);
			const indices = selected.map((message) => messages.indexOf(message)).sort((a, b) => b - a);
			for (const index of indices) {
				messages.splice(index, 1);
				texts.splice(index, 1);
			}
			return selected;
		};
		const steering = removeDrafts(this._queuedSteeringMessages, this._steeringMessages);
		const followUp = removeDrafts(this._queuedFollowUpMessages, this._followUpMessages);
		this.agent.removeQueuedMessages(new Set<AgentMessage>([...steering, ...followUp]));
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		return this._abortCurrentOperation(true);
	}

	private async _abortCurrentOperation(cancelCompaction: boolean): Promise<void> {
		try {
			this._finishRun("aborted");
		} finally {
			if (this._isAgentRunActive) {
				this._agentRunAbortRequested = true;
			}
			this.abortRetry();
			if (cancelCompaction) this.abortCompaction();
			this.abortBranchSummary();
			if (this._isBeforeSettle) this._abortDuringBeforeSettle = true;
			const previousPolicy = this._agentAbortCancelsCompaction;
			this._agentAbortCancelsCompaction = cancelCompaction;
			try {
				// AbortSignal listeners run synchronously and must share this stop's compaction policy.
				this.agent.abort();
			} finally {
				this._agentAbortCancelsCompaction = previousPolicy;
			}
			await this.waitForIdle();
		}
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
		options: ModelSelectionOptions,
		previousThinkingLevel: ThinkingLevel,
	): Promise<void> {
		if (previousModel) options.onSelected?.(previousModel, nextModel, previousThinkingLevel);
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelSelectionOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const previousThinkingLevel = this.thinkingLevel;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this._contextWindowOverride = undefined;
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (this._startupModels) this._startupModels.selection = undefined;
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set", options, previousThinkingLevel);
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0 && !this._startupModels?.pending.size) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const modelReference = `${model.provider}/${model.id}`;
		if (this._startupModels) this._startupModels.patterns = [...this._startupModels.patterns, modelReference];
		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelSelectionOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelSelectionOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);
		const previousThinkingLevel = this.thinkingLevel;

		// Apply model
		this._contextWindowOverride = undefined;
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (this._startupModels) this._startupModels.selection = undefined;
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle", options, previousThinkingLevel);

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelSelectionOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];
		const previousThinkingLevel = this.thinkingLevel;

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this._contextWindowOverride = undefined;
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (this._startupModels) this._startupModels.selection = undefined;
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle", options, previousThinkingLevel);

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities unless the user explicitly typed a level.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions & { force?: boolean } = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		this._forcedThinkingLevel = options.force ? level : undefined;
		const effectiveLevel =
			options.force || availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;
		if (this._startupModels?.selection) this._startupModels.selection.thinkingLevel = level;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	private async _withCompactionLock<T>(run: () => Promise<T>): Promise<T | undefined> {
		const generation = this._compactionGeneration;
		const sessionId = this.sessionManager.getSessionId();
		const previous = this._foregroundCompactionLock;
		let release!: () => void;
		const lock = new Promise<void>((resolve) => {
			release = resolve;
		});
		this._foregroundCompactionLock = lock;
		try {
			if (previous) await previous;
			if (
				this._isShuttingDown ||
				generation !== this._compactionGeneration ||
				sessionId !== this.sessionManager.getSessionId()
			) {
				return undefined;
			}
			return await run();
		} finally {
			if (this._foregroundCompactionLock === lock) {
				this._foregroundCompactionLock = undefined;
				// Keep the cohort discoverable until all joined foreground requests settle.
				const background = this._backgroundCompaction;
				if (background?.adopted) this._backgroundCompaction = undefined;
				else if (background) background.claimed = false;
			}
			release();
		}
	}

	private async _waitForBackgroundCompaction(
		background: BackgroundCompaction | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<BackgroundCompaction | undefined> {
		signal.throwIfAborted();
		const barrier = this._backgroundCompactionBarrier;
		if (barrier) {
			this._emit({ type: "compaction_wait_start", reason });
			let onAbort!: () => void;
			try {
				await new Promise<void>((resolve, reject) => {
					onAbort = () => reject(new Error("Compaction cancelled"));
					signal.addEventListener("abort", onAbort, { once: true });
					barrier.then(resolve, reject);
					if (signal.aborted) onAbort();
				});
			} finally {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted && background) background.claimed = false;
			}
		}
		signal.throwIfAborted();
		if (!background) return undefined;
		if (background.adopted) {
			return this.sessionManager.getBranch().some((entry) => entry.id === background.adopted?.entryId)
				? background
				: undefined;
		}
		if (background.controller.signal.aborted || !this._isBackgroundCompactionCurrent(background)) {
			background.result = undefined;
		}
		return background;
	}

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
		reportRetries = true,
		observe?: (response: AssistantMessage) => void,
	): Promise<CompactionResult> {
		// Resolve the request only when Pi summarizes itself: routing may call models or fail.
		const request = await this._getSummarizationRequestAuth(model, signal);
		return compact(
			preparation,
			request.model,
			request.apiKey,
			request.headers,
			customInstructions,
			signal,
			request.thinkingLevel,
			this.agent.streamFunction,
			request.env,
			this.settingsManager.getRetrySettings(),
			reportRetries ? this._summarizationRetryCallbacks({ source: "compaction", reason }) : undefined,
			undefined, // sessionId
			observe,
		);
	}

	private _clearManualCompactionState(): void {
		this._compactionAbortController = undefined;
		this._notifySessionActivity();
		this._resolveIdleWaitIfIdle();
	}

	private _startManualCompaction(): AbortController {
		this._assertNotShuttingDown();
		const controller = new AbortController();
		this._compactionAbortController = controller;
		this._notifySessionActivity();
		return controller;
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		this._assertNotShuttingDown();
		const generation = this._compactionGeneration;
		const sessionId = this.sessionManager.getSessionId();
		const pendingBackground = this._backgroundCompaction;
		// Stop the agent without cancelling the summary this request is joining.
		await this._abortCurrentOperation(false);
		if (
			this._isShuttingDown ||
			generation !== this._compactionGeneration ||
			sessionId !== this.sessionManager.getSessionId()
		) {
			throw new Error("Compaction cancelled");
		}
		const background = pendingBackground ?? this._backgroundCompaction;
		if (background) background.claimed = true;
		const result = await this._withCompactionLock(() => this._compactManual(customInstructions, background));
		if (result === undefined) throw new Error("Compaction cancelled");
		return result;
	}

	private async _compactManual(
		customInstructions: string | undefined,
		pendingBackground: BackgroundCompaction | undefined,
	): Promise<CompactionResult> {
		let fromExtension = false;
		let cancelledByExtension = false;
		const abortController = this._startManualCompaction();

		try {
			const background = await this._waitForBackgroundCompaction(
				pendingBackground,
				abortController.signal,
				"manual",
			);
			if (background?.adopted) {
				this._clearManualCompactionState();
				this._emit({
					type: "compaction_end",
					reason: "manual",
					result: undefined,
					aborted: false,
					willRetry: false,
					reused: true,
				});
				return background.adopted.result;
			}
			if (!background?.result) this._emit({ type: "compaction_start", reason: "manual" });
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const settings = this.settingsManager.getCompactionSettings(model);
			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			const compactionPlan = this.sessionManager.compactionPlan();
			if (!preparation) {
				// Check why we can't compact
				if (getEntriesAfterLatestCompaction(pathEntries)?.length === 0) {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined = background?.result
				? {
						...background.result,
						tokensBefore: preparation.tokensBefore,
						usage: background.usageRecorded ? undefined : background.result.usage,
					}
				: undefined;
			fromExtension = background?.result ? background.fromExtension : false;

			if (!extensionCompaction && this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			this._assertNotShuttingDown();
			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					abortController.signal,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (abortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			const entryId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				compactionPlan,
			);
			// A committed compaction clears any outstanding background-failure notice.
			this._clearBackgroundCompactionFailureNotice();
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			if (background) background.adopted = { entryId, result: compactionResult };
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
				reused: background?.result !== undefined,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = abortController.signal.aborted || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._clearManualCompactionState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			this._clearManualCompactionState();
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		try {
			if (this.isCompacting) this._finishRun("aborted");
		} finally {
			this._compactionGeneration++;
			this._compactionAbortController?.abort();
			this._autoCompactionAbortController?.abort();
		}
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` (retry only) or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @param retryOnly Only compact when the turn is retried (case 1). Cases 2 and 3 are left to the
	 *   next request, which compacts in `prepareRequest`, so an idle session does not compact.
	 * @param checkThreshold Whether to check case 3. Prompt preflight keeps cases 1/2 only;
	 *   prepareInput checks threshold with the complete pending batch and routed model.
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(
		assistantMessage: AssistantMessage,
		skipAbortedCheck = true,
		retryOnly = false,
		checkThreshold = true,
	): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = this._contextWindowFor(messageModel ?? this.model);

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const branch = this.sessionManager.getBranch();
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantEntry = assistantIndex >= 0 ? branch[assistantIndex] : undefined;
		const latestCompaction = getLatestCompactionEntry(branch);
		// A compaction precedes its kept entries in the tree; compare recording times instead.
		const compactedAfterAssistant =
			latestCompaction !== null &&
			assistantEntry !== undefined &&
			Date.parse(latestCompaction.timestamp) > Date.parse(assistantEntry.timestamp);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined || (!compactedAfterAssistant && latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return retryOnly ? false : await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction without retry.
		if (retryOnly || !checkThreshold) return false;
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Run `session_before_compact`, then Pi's default summary unless an extension supplied one.
	 * Throws when an extension cancels; `flags` records extension involvement for the caller.
	 */
	private async _summarizeAutoCompaction(
		model: Model<any>,
		pathEntries: SessionEntry[],
		preparation: CompactionPreparation,
		reason: "overflow" | "threshold",
		willRetry: boolean,
		signal: AbortSignal,
		flags: { fromExtension: boolean; cancelledByExtension: boolean },
		reportRetries = true,
		observe?: (response: AssistantMessage) => void,
	): Promise<CompactionResult> {
		if (this._extensionRunner.hasHandlers("session_before_compact")) {
			const extensionResult = (await this._extensionRunner.emit({
				type: "session_before_compact",
				preparation,
				branchEntries: pathEntries,
				customInstructions: undefined,
				reason,
				willRetry,
				signal,
			})) as SessionBeforeCompactResult | undefined;
			this._assertNotShuttingDown();

			if (extensionResult?.cancel) {
				flags.cancelledByExtension = true;
				throw new Error("Compaction cancelled");
			}
			if (extensionResult?.compaction) {
				flags.fromExtension = true;
				return extensionResult.compaction;
			}
		}
		signal.throwIfAborted();
		// Shared default summary generator, also used by manual compaction.
		return this._runDefaultCompaction(preparation, model, undefined, signal, reason, reportRetries, observe);
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception. Threshold compaction reuses a pending or finished background summary.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const background = this._backgroundCompaction;
		if (background) background.claimed = true;
		return (await this._withCompactionLock(() => this._compactAutomatically(reason, willRetry, background))) ?? false;
	}

	private async _compactAutomatically(
		reason: "overflow" | "threshold",
		willRetry: boolean,
		pendingBackground: BackgroundCompaction | undefined,
	): Promise<boolean> {
		const model = this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		let abortController: AbortController | undefined;
		let started = false;
		const flags = { fromExtension: false, cancelledByExtension: false };

		try {
			if (!model) {
				return false;
			}

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			this._notifySessionActivity();
			started = true;
			const waitedForBackground = this._backgroundCompactionBarrier !== undefined;
			const background = await this._waitForBackgroundCompaction(pendingBackground, abortController.signal, reason);
			if (background?.adopted) {
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: false,
					willRetry,
					reused: true,
				});
				return willRetry || this.agent.hasQueuedMessages();
			}
			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings);
			const compactionPlan = this.sessionManager.compactionPlan();
			if (!preparation) {
				if (waitedForBackground) {
					this._emit({ type: "compaction_end", reason, result: undefined, aborted: false, willRetry: false });
				}
				return false;
			}

			let compaction: CompactionResult | undefined;
			if (background?.result) {
				compaction = { ...background.result, tokensBefore: preparation.tokensBefore };
				flags.fromExtension = background.fromExtension;
				if (background.usageRecorded) compaction.usage = undefined;
			} else {
				this._emit({ type: "compaction_start", reason });
			}
			abortController.signal.throwIfAborted();
			compaction ??= await this._summarizeAutoCompaction(
				model,
				pathEntries,
				preparation,
				reason,
				willRetry,
				abortController.signal,
				flags,
			);
			abortController.signal.throwIfAborted();
			const { summary, firstKeptEntryId, tokensBefore, usage, details } = compaction;
			const fromExtension = flags.fromExtension;

			const entryId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				compactionPlan,
			);
			// A committed compaction clears any outstanding background-failure notice.
			this._clearBackgroundCompactionFailureNotice();
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			if (background) background.adopted = { entryId, result };
			this._emit({
				type: "compaction_end",
				reason,
				result,
				aborted: false,
				willRetry,
				reused: background?.result !== undefined,
			});

			if (willRetry) return true;

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || flags.cancelledByExtension;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension: flags.fromExtension,
				});
			}
			return false;
		} finally {
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
				this._notifySessionActivity();
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting. Disabling revokes a pending or ready background
	 * job so it cannot be adopted later; an already-promoted foreground compaction
	 * keeps ownership and is not aborted.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
		if (!enabled) this._discardBackgroundCompaction(true);
	}

	/**
	 * Toggle background compaction. Disabling revokes a pending or ready background
	 * job; enabling does not start work until the next request checkpoint.
	 */
	setBackgroundCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionBackgroundEnabled(enabled);
		if (!enabled) this._discardBackgroundCompaction(true);
	}

	/** Whether a background summary is currently running without blocking ordinary agent requests. */
	get isBackgroundCompacting(): boolean {
		return this._backgroundCompaction !== undefined && !this._backgroundCompaction.done;
	}

	/** Whether background compaction is enabled in settings. */
	get backgroundCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionBackgroundEnabled();
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}
		if (bindings.onSlowHook !== undefined) {
			this._extensionSlowHookSink = bindings.onSlowHook;
		}
		if (bindings.onShutdownProgress !== undefined) {
			this._extensionShutdownProgressListener = bindings.onShutdownProgress;
		}

		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		this._extensionRunner.reportUnhandledMcpServers();
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.setSlowHookSink(this._extensionSlowHookSink);
		runner.setShutdownProgressListener(this._extensionShutdownProgressListener);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	/** @internal Keep unresolved CLI intent until a catalog pass has checked model availability. */
	deferStartupModels(options: {
		patterns: string[];
		pending: Map<string, readonly string[]>;
		continuing: boolean;
		explicit: boolean;
		thinkingLevel?: ThinkingLevel;
		warn: (message: string) => void;
	}): boolean {
		const { patterns, pending, continuing, explicit, warn } = options;
		const branch = continuing && !explicit ? this.sessionManager.getBranch() : undefined;
		const previous =
			branch && getBranchSelection(branch, (provider, id) => this._modelRuntime.getModel(provider, id));
		const provider = this.settingsManager.getDefaultProvider();
		const modelId = this.settingsManager.getDefaultModel();
		const waitingFor = new Set<string>();
		// History takes priority over the saved default. Either catalog can finish first.
		if (previous && isEmptyCatalog(this._modelRuntime, previous.provider)) waitingFor.add(previous.provider);
		const restored = previous && this.model?.provider === previous.provider && this.model.id === previous.modelId;
		if (
			!restored &&
			provider &&
			modelId &&
			isEmptyCatalog(this._modelRuntime, provider) &&
			(continuing || !this._scopedModels.length)
		) {
			waitingFor.add(provider);
		}
		const select =
			!explicit &&
			(waitingFor.size > 0 ||
				(!continuing &&
					isScopeSelectionPending(patterns, pending, this._scopedModels, this._modelRuntime, provider, modelId)));
		if (select || pending.size) {
			const recorded = branch?.findLast((entry) => entry.type === "thinking_level_change");
			const thinkingLevel = options.thinkingLevel ?? (recorded?.thinkingLevel as ThinkingLevel | undefined);
			this._startupModels = {
				patterns,
				pending,
				selection: select ? { previous, provider, modelId, waitingFor, continuing, thinkingLevel } : undefined,
				warn,
			};
		}
		return select;
	}

	/** @internal The scope editor must not commit a partial startup snapshot as a user edit. */
	get startupModelPatterns(): string[] | undefined {
		return this._startupModels?.patterns;
	}

	/** @internal A startup fallback cannot serve a turn, including a recovered turn. */
	get isStartupModelPending(): boolean {
		return this._startupModels?.selection !== undefined;
	}

	private _assertStartupModelReady(): void {
		if (this.isStartupModelPending) {
			throw new Error("Model catalog not ready. Retry after refresh or choose a model explicitly with /model.");
		}
	}

	private _resolveStartupModels(refresh: CatalogRefresh): void {
		const startup = this._startupModels;
		if (!startup) return;
		const { patterns, pending, selection, warn } = startup;
		const available = this._modelRuntime.getAvailableSnapshot();
		const waiting = new Set([...pending.values()].flat());
		for (const id of selection?.waitingFor ?? []) waiting.add(id);
		const ready = new Set<string>();
		for (const id of waiting) {
			if (!refresh.has(id)) continue;
			if (refresh.get(id) === "failed" || !available.some((model) => model.provider === id)) {
				warn(catalogUnavailableMessage(id));
			} else {
				ready.add(id);
			}
		}
		// A later login or manual retry can finish the same intent without starting another request.
		if (!ready.size) return;
		for (const id of ready) {
			waiting.delete(id);
			selection?.waitingFor.delete(id);
		}
		if (pending.size) {
			const scope = resolveStartupScope(patterns, this._modelRuntime, waiting);
			this._scopedModels = scope.scopedModels;
			startup.pending = scope.pending;
			for (const diagnostic of scope.diagnostics) if (pending.has(diagnostic.pattern)) warn(diagnostic.message);
		}
		if (!selection && !startup.pending.size) this._startupModels = undefined;
		else this._applyStartupSelection();
	}

	// A cancelled tree navigation can return to the same branch after the catalog has settled.
	private _applyStartupSelection(): void {
		const startup = this._startupModels;
		if (!startup?.selection || this._isShuttingDown || !this.isIdle) return;
		const { selection, patterns, pending, warn } = startup;
		const { previous, provider, modelId, continuing, waitingFor } = selection;
		if (previous && waitingFor.has(previous.provider)) return;
		const available = this._modelRuntime.getAvailableSnapshot();
		const restored =
			previous && available.find((model) => model.provider === previous.provider && model.id === previous.modelId);
		if (!restored && provider && waitingFor.has(provider) && (continuing || !this._scopedModels.length)) return;
		if (
			!continuing &&
			isScopeSelectionPending(patterns, pending, this._scopedModels, this._modelRuntime, provider, modelId)
		)
			return;
		const preferred = available.find((model) => model.provider === provider && model.id === modelId);
		const scoped = continuing ? undefined : selectScopedModel(this._scopedModels, provider, modelId);
		startup.selection = undefined;
		if (!pending.size) this._startupModels = undefined;
		const target = restored ?? scoped?.model ?? preferred;
		if (previous && !restored) warn(`Could not restore model ${previous.provider}/${previous.modelId}.`);
		if (!target) {
			if (!previous && provider && modelId) warn(`Could not restore model ${provider}/${modelId}.`);
			return;
		}
		const previousModel = this.model;
		const level =
			selection.thinkingLevel ??
			scoped?.thinkingLevel ??
			this.settingsManager.getModelThinkingLevel(target.provider, target.id) ??
			this.settingsManager.getDefaultThinkingLevel() ??
			DEFAULT_THINKING_LEVEL;
		this.agent.state.model = target;
		this.agent.state.thinkingLevel = clampThinkingLevel(target, level) as ThinkingLevel;
		if (!modelsAreEqual(previousModel, target)) {
			void this._extensionRunner.emit({ type: "model_select", model: target, previousModel, source: "restore" });
		}
	}

	private _refreshModelsFromRuntime(): void {
		const currentModel = this.model;
		if (currentModel) {
			const refreshed = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
			if (refreshed) {
				// Spread-merge so runtime-attached fields (e.g. inputLimits set in-memory by
				// extensions/tests) survive when the registry copy lacks them. The registry
				// copy may carry inputLimits as an explicit undefined key, so use ?? fallback
				// after the spread rather than relying on key absence.
				this.agent.state.model = {
					...currentModel,
					...refreshed,
					inputLimits: refreshed.inputLimits ?? currentModel.inputLimits,
					thinkingLevelMap: refreshed.thinkingLevelMap ?? currentModel.thinkingLevelMap,
				};
			}
		}
		this._scopedModels = this._scopedModels.map((scoped) => ({
			...scoped,
			model: this._modelRuntime.getModel(scoped.model.provider, scoped.model.id) ?? scoped.model,
		}));
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options, origin) => {
					this.sendCustomMessage(message, options, origin).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options, origin) => {
					this.sendUserMessage(content, options, origin).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				appendUsage: ({ kind, provider, model, usage, note }) => {
					const entry = this.sessionManager.appendUsage(kind, provider, model, usage, note);
					this._emit({ type: "entry_appended", entry });
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				getSessionActivity: () => this.getSessionActivity(),
				onSessionActivityChange: (listener) => this._onSessionActivityChange(listener),
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				setRetryLimit: (limit) => this.setRetryLimit(limit),
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._currentBaseSystemPromptOptions(),
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});
		if (this._processRegistry && !this._baseToolsOverride) {
			Object.assign(baseToolDefinitions, {
				process_list: createProcessListToolDefinition(this._processRegistry),
				process_kill: createProcessKillToolDefinition(this._processRegistry),
			});
		}

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);
		this._baseToolDefinitions.set(
			"tool_task",
			createToolDefinitionFromAgentTool(createToolTaskTool(this.agent.managedExecutions)),
		);
		this._baseToolDefinitions.set(
			"long_turn",
			createLongTurnToolDefinition((id, input, signal) => this._startLongTurn(id, input, signal)),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
			(kind) => this.settingsManager.getSlowHookThresholdMs(kind),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write", ...(this._processRegistry ? ["process_list", "process_kill"] : [])];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		if (!options.activeToolNames && !this._baseToolsOverride && this._baseToolDefinitions.has("long_turn")) {
			baseActiveToolNames.push("long_turn");
		}
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		this._assertNotShuttingDown();
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}

		// Reload swaps settings and the extension runner; discard any background summary
		// produced under the old configuration.
		this._discardBackgroundCompaction();
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		this._startupModels = undefined;
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		this._assertNotShuttingDown();
		oldRunner.invalidate();
		this._retryLimitOverride = undefined;
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this._assertNotShuttingDown();
		this._syncManagedToolExecutions();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		this._assertNotShuttingDown();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._restoredToolNames = new Set(this.getActiveToolNames());
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		if (this._extensionsBound) {
			await options?.beforeSessionStart?.();
			this._assertNotShuttingDown();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._assertNotShuttingDown();
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	private _effectiveRetryPolicy(): RetryPolicy {
		const settings = this.settingsManager.getRetrySettings();
		const limit = this._cliForeverRetry ? "forever" : (this._retryLimitOverride ?? settings.maxRetries);
		return {
			...settings,
			maxRetries: limit === "forever" ? Number.POSITIVE_INFINITY : limit,
		};
	}

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		const { nonRetryableErrorPatterns } = this.settingsManager.getRetrySettings();
		return isRetryableAssistantError(message, { nonRetryableErrorPatterns });
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._retryGlobalAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const plan = prepareAssistantRetry(message, this._effectiveRetryPolicy(), this._retryGlobalAttempt);
		if (!plan) return false;
		this._retryAttempt = plan.attempt;
		this._retryGlobalAttempt = plan.globalAttempt;

		// Install cancellation before notifying listeners; an Esc/abort from a retry
		// listener must cancel this wait rather than miss the not-yet-created controller.
		this._retryAbortController = new AbortController();
		this._notifySessionActivity();
		try {
			this._emit({
				type: "auto_retry_start",
				attempt: plan.attempt,
				maxAttempts: Number.isFinite(plan.maxAttempts) ? plan.maxAttempts : "forever",
				delayMs: plan.delayMs,
				errorMessage: message.errorMessage || "Unknown error",
			});

			// Keep the failed attempt in raw history while durably omitting it from model projection.
			this._omitRecoveryAttempt(message);
			try {
				await sleep(plan.delayMs, this._retryAbortController.signal);
			} catch {
				this._finishCancelledRetry();
				return false;
			}
			return true;
		} finally {
			this._retryAbortController = undefined;
			this._notifySessionActivity();
		}
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		try {
			if (this._retryAbortController) this._finishRun("aborted");
		} finally {
			this._retryAbortController?.abort();
		}
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Set the ordinary automatic retry limit for this AgentSession only. 0 disables
	 * ordinary automatic retries, "forever" never exhausts the limit, and undefined
	 * clears the temporary override. Invalid values throw without changing settings.
	 */
	setRetryLimit(limit: AgentRetryLimit | undefined): void {
		if (limit !== undefined && limit !== "forever" && (!Number.isSafeInteger(limit) || limit < 0)) {
			throw new RangeError('setRetryLimit expects a non-negative safe integer, "forever", or undefined');
		}
		this._retryLimitOverride = limit;
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		this._assertNotShuttingDown();
		assertSessionProcessesOpen(this._processRegistry);
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;
		// Link only to this command's own persisted entry, never an unrelated prior user message.
		const provenance: Omit<OwnedTaskProvenance, "messageId"> & { messageId?: string } = {
			toolName: "user_bash",
			toolCallId: options?.id ?? crypto.randomUUID(),
			messageSummary: command.slice(0, 160),
		};

		try {
			const result = await runWithToolProcessScope(
				this._processRegistry,
				{ provenance, signal: abortController.signal },
				() =>
					executeBashWithOperations(
						resolvedCommand,
						this.sessionManager.getCwd(),
						options?.operations ?? createLocalBashOperations({ shellPath }),
						{
							provenance,
							onChunk: (delta) => {
								onChunk?.(delta);
								this._emit({ type: "bash_execution_update", id: options?.id, delta });
							},
							signal: abortController.signal,
						},
					),
			);

			const messageId = this.recordBashResult(command, result, options);
			if (messageId) provenance.messageId = messageId;
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): string | undefined {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			const id = this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
			return id;
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			this.sessionManager.appendMessage(bashMessage);
		}
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		this._assertNotShuttingDown();
		if (this.isStreaming || this._promptPreflightCount > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();
		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const { newLeafId, editorText } = resolveTreeNavigationTarget(targetEntry);
		const oldBranchContainsTarget = this.sessionManager.getBranch().some((entry) => entry.id === targetId);
		this._continuationAnchorId = undefined;
		this._continuationBranchLeafId = undefined;

		// No-op only when the selected entry is the leaf and stays the leaf. A user or custom message at the
		// leaf moves it to the parent; one whose parent is the leaf still returns its text for the editor.
		if (targetId === oldLeafId && newLeafId === targetId) {
			return { cancelled: false };
		}
		// Tree navigation changes the branch; discard any pending background summary.
		this._discardBackgroundCompaction();

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Collect entries to summarize (from old leaf to the common ancestor with the new leaf). A selected
		// user or custom message leaves the context too, so it is summarized with the rest of the branch.
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;
		this._notifySessionActivity();

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: abortController.signal,
				})) as SessionBeforeTreeResult | undefined;
				this._assertNotShuttingDown();

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Shutdown may have begun while session_before_tree was awaited.
			this._assertNotShuttingDown();

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = abortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await this._getSummarizationRequestAuth(this.model!, signal)),
					signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			this._assertNotShuttingDown();

			// A retried message keeps its selected entry as the continuation anchor. The leaf
			// itself still comes from resolveTreeNavigationTarget above.
			if (targetEntry.type === "message") {
				this._continuationAnchorId = targetId;
				this._continuationBranchLeafId = oldBranchContainsTarget ? (oldLeafId ?? undefined) : targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			this._startupModels = undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			this._notifySessionActivity();
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
				this._notifySessionActivity();
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = this._contextWindowFor(model);
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							calculateContextTokens(message.usage) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const hasPostCompactionUsage = getEntriesAfterLatestCompaction(branch)!.some((entry) =>
				projectedAssistants.has(entry.id),
			);
			if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
		}

		const estimate = estimateProjectedContextTokens(projection, branch);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._extensionRunner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		return generateBugReportSummary({
			...(await this._getSummarizationRequestAuth(model, options.signal)),
			messages: this.messages,
			hint: options.hint,
			signal: options.signal,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of the last assistant reply.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists or the last reply has no text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip messages without text from a turn that did not end normally: aborted, failed or only
				// calling tools (#12119). A reply that ended normally stays the last reply even without text.
				if (msg.stopReason !== "stop" && !msg.content.some((c) => c.type === "text" && c.text.trim())) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(origin: MessageOrigin = { type: "sdk" }): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext(origin)),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options, origin);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options, origin);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
