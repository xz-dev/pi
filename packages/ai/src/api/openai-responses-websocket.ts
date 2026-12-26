import { createWebSocketProxyAgent, resolveEnvironmentProxy } from "@xz-dev/ai-transport";
import type { ResponseInput, ResponseStreamEvent } from "openai/resources/responses/responses.js";
import NodeWebSocket from "ws";

import { createRequestProgress } from "../request-progress.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type { Api, AssistantMessage, Model, ProviderEnv, ResponseCheckpoint, StreamOptions } from "../types.ts";
import { formatThrownValue } from "../utils/diagnostics.ts";
import { type AssistantMessageEventStream, emitTransport, transportLabel } from "../utils/event-stream.ts";
import { headersToRecord } from "../utils/headers.ts";
import {
	captureCheckpoint,
	isResponseCheckpoint,
	planCheckpoint,
	responseEventOutput,
	responseOutputItemsCapturable,
	sha256Hex,
} from "../utils/response-checkpoints.ts";
import { CODEX_AUTO_WEBSOCKET_RETRIES } from "../utils/retry.ts";
import { getWebSocketCompressionEncoding, getWebSocketCompressionPolicy } from "../utils/websocket-compression.ts";

// ============================================================================
// Shared Responses WebSocket transport
//
// Connection pooling, continuation (previous_response_id + input delta) and
// auto→SSE recovery for the OpenAI Responses WebSocket protocol. Extracted
// from the Codex provider so the ordinary openai-responses adapter reuses the
// same safeguards: connect/idle timeouts, abort propagation, monotonic
// emitted-start replay protection, endpoint+credential pool partitioning and
// cooldown-probe recovery. Pools and recovery state are partitioned per
// provider scope so Codex and ordinary Responses never share sockets.
// ============================================================================

export const OPENAI_BETA_RESPONSES_WEBSOCKETS = "responses_websockets=2026-02-06";
const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;
// The server closes a socket after 60 minutes, even mid-response, and the in-flight response is lost.
// New requests open a fresh socket after 45 minutes, leaving 15 minutes for long responses.
const SESSION_WEBSOCKET_MAX_AGE_MS = 45 * 60 * 1000;
const AUTO_SSE_COOLDOWN_MS = 2 * 60 * 1000;
const AUTO_SSE_MAX_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
const WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE = 1009;
const WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE = "websocket_connection_limit_reached";
const PREVIOUS_RESPONSE_NOT_FOUND_CODE = "previous_response_not_found";
const MESSAGE_ID_REJECTION = "previous_response_id must be a response.id (resp_*), not a message id";
// Checkpoint and transport cooldowns independently step from two to five minutes.
const CHECKPOINT_COOLDOWN_MS = AUTO_SSE_COOLDOWN_MS;
const MEMORY_CONTINUATION_TTL_MS = 10 * 60 * 1000;
const MEMORY_CONTINUATION_LIMIT = 32;

// ============================================================================
// Types
// ============================================================================

export type WebSocketEventType = "open" | "message" | "error" | "close";
export type WebSocketListener = (event: unknown) => void;

export interface WebSocketLike {
	readonly extensions?: string;
	close(code?: number, reason?: string): void;
	send(data: string): void;
	addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
	removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
}

export interface WebSocketRequestBody {
	previous_response_id?: string;
	input?: ResponseInput;
	store?: boolean;
	[key: string]: unknown;
}

interface CachedWebSocketContinuationState {
	lastRequestBody: WebSocketRequestBody;
	lastResponseId: string;
	lastResponseItems: ResponseInput;
	/** False when this connection still depends on caller-owned server history. */
	fullHistory: boolean;
}

interface CachedWebSocketConnection {
	socket: WebSocketLike;
	busy: boolean;
	createdAt: number;
	idleTimer?: ReturnType<typeof setTimeout>;
	continuation?: CachedWebSocketContinuationState;
}

export interface ResponsesWebSocketDebugStats {
	requests: number;
	connectionsCreated: number;
	connectionsReused: number;
	cachedContextRequests: number;
	storeTrueRequests: number;
	fullContextRequests: number;
	deltaRequests: number;
	lastInputItems: number;
	lastDeltaInputItems?: number;
	lastPreviousResponseId?: string;
	websocketFailures: number;
	sseFallbacks: number;
	websocketFallbackActive?: boolean;
	lastWebSocketError?: string;
}

export interface WebSocketRecoveryState {
	failures: number;
	retryAt: number;
	cooldownMs: number;
	nextCooldownMs: number;
	recovering: boolean;
}

/**
 * Durable-checkpoint failure cooldown for one (session, endpoint identity).
 * `retryAt` holds the cooldown deadline; `probing` marks the single in-flight
 * recovery probe permitted after the deadline passed.
 */
export interface CheckpointCooldownState {
	retryAt: number;
	cooldownMs: number;
	nextCooldownMs: number;
	probing: boolean;
}

export interface CheckpointCooldownProbe {
	state: CheckpointCooldownState;
	attempted: boolean;
	failed: boolean;
}

export class ResponsesApiError extends Error {
	readonly code?: string;
	readonly payload?: Record<string, unknown>;

	constructor(message: string, options?: { code?: string; payload?: Record<string, unknown>; cause?: unknown }) {
		super(message);
		this.name = "ResponsesApiError";
		this.code = options?.code;
		this.payload = options?.payload;
		this.cause = options?.cause;
	}
}

export class ResponsesProtocolError extends Error {
	readonly payload?: unknown;

	constructor(message: string, options?: { payload?: unknown; cause?: unknown }) {
		super(message);
		this.name = "ResponsesProtocolError";
		this.payload = options?.payload;
		this.cause = options?.cause;
	}
}

export class ProviderStreamEventCallbackError extends Error {
	constructor(cause: unknown) {
		super(formatThrownValue(cause));
		this.name = "ProviderStreamEventCallbackError";
		this.cause = cause;
	}
}

/**
 * Marks failures that happened at the real socket boundary: connect/handshake
 * refusal, close/error events, send failures, connect/idle timeouts, and
 * premature stream end. Only these consume the WS retry budget and SSE
 * cooldown. Arbitrary local exceptions (unserializable payloads, parser or
 * application errors) must stay unmarked so callers never promote them to
 * transport retries.
 */
export class ResponsesTransportError extends Error {
	readonly cause?: unknown;

	constructor(message: string, options?: { cause?: unknown }) {
		super(message);
		this.name = "ResponsesTransportError";
		this.cause = options?.cause;
	}
}

export function isResponsesTransportError(error: unknown): boolean {
	return error instanceof ResponsesTransportError;
}

class WebSocketCloseError extends Error {
	readonly code?: number;
	readonly reason?: string;
	readonly wasClean?: boolean;

	constructor(message: string, options?: { code?: number; reason?: string; wasClean?: boolean }) {
		super(message);
		this.name = "WebSocketCloseError";
		this.code = options?.code;
		this.reason = options?.reason;
		this.wasClean = options?.wasClean;
	}
}

export function isResponsesNonTransportError(error: unknown): boolean {
	return !isResponsesTransportError(error);
}

export function isWebSocketConnectionLimitReachedError(error: unknown): boolean {
	return error instanceof ResponsesApiError && error.code === WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE;
}

export function isPreviousResponseNotFoundError(error: unknown): boolean {
	return error instanceof ResponsesApiError && error.code === PREVIOUS_RESPONSE_NOT_FOUND_CODE;
}

const CHECKPOINT_REFERENCE_UNAVAILABLE_RE =
	/previous_response_id[^\n]*not available|previous[ _]response[^\n]*not found/i;
const CHECKPOINT_STORE_PARAM_RE =
	/\bstore\b[^\n]*(unsupported|not supported|unknown|invalid|not allowed|unrecognized)/i;
const CHECKPOINT_PREVIOUS_UNSUPPORTED_RE =
	/\bprevious_response_id\b[^\n]*(unsupported|not supported|unknown|invalid|unrecognized)/i;

const CHECKPOINT_UNSUPPORTED_WORDING_RE = /(unsupported|not supported|unknown|invalid|not allowed|unrecognized)/i;

// Every supported error envelope location: the frame itself, `error`, and
// `response.error` (response.failed). Conflicting values anywhere are evidence.
function errorEnvelopes(error: ResponsesApiError): Record<string, unknown>[] {
	const payload = error.payload as Record<string, unknown> | undefined;
	const nested = (value: unknown) =>
		value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
	const response = nested(payload?.response);
	return [payload, nested(payload?.error), nested(response?.error)].filter(
		(entry): entry is Record<string, unknown> => entry !== undefined,
	);
}

function errorValues(error: ResponsesApiError, field: string, type: "string" | "number"): (string | number)[] {
	const values = errorEnvelopes(error)
		.map((entry) => entry[field])
		.filter((value): value is string | number => typeof value === type);
	// The frame-level `type` is the event kind ("error"/"response.failed"), not an error type.
	return field === "type" ? values.filter((value) => value !== "error" && value !== "response.failed") : values;
}

/**
 * A rejection proving the requested durable checkpoint (`store:true` or
 * `previous_response_id`) failed before execution, warranting one repair and a
 * checkpoint cooldown. Four shapes: the coded missing-reference error, a
 * code-less "previous_response_id is not available" message, a `store` param
 * rejection, and a `previous_response_id`-is-unsupported rejection. Auth,
 * permission, quota, rate-limit, coded non-checkpoint and mid-stream failures
 * stay unclassified.
 */
export function isCheckpointReferenceError(error: unknown): boolean {
	if (!(error instanceof ResponsesApiError)) return false;
	// Every fence runs before any positive match, over every envelope location:
	// any non-400 status, non-invalid_request_error type or disagreeing code
	// (auth, quota, server error) leaves execution unknown or unsafe to replay.
	const statuses = errorValues(error, "status", "number");
	const types = errorValues(error, "type", "string");
	const codes = new Set([...errorValues(error, "code", "string"), ...(error.code ? [error.code] : [])]);
	const params = new Set(errorValues(error, "param", "string"));
	if (statuses.some((status) => status !== 400)) return false;
	if (types.some((type) => type !== "invalid_request_error")) return false;
	if (codes.size > 1 || params.size > 1) return false;
	const [code] = codes;
	const [param] = params;
	const checkpointParam = param === "store" || param === "previous_response_id";
	if (code === "unsupported_parameter" || code === "unknown_parameter") return checkpointParam;
	if (code !== undefined) return code === PREVIOUS_RESPONSE_NOT_FOUND_CODE;
	// Code-less shapes must positively prove an invalid-request rejection.
	if (statuses.length === 0 && types.length === 0) return false;
	const message = error.message ?? "";
	if (checkpointParam) {
		// The parameter names the field; match the rejection wording itself.
		return CHECKPOINT_UNSUPPORTED_WORDING_RE.test(message) || CHECKPOINT_REFERENCE_UNAVAILABLE_RE.test(message);
	}
	return (
		CHECKPOINT_REFERENCE_UNAVAILABLE_RE.test(message) ||
		CHECKPOINT_STORE_PARAM_RE.test(message) ||
		CHECKPOINT_PREVIOUS_UNSUPPORTED_RE.test(message)
	);
}

export function isStoredContinuationReferenceError(error: unknown): boolean {
	if (isCheckpointReferenceError(error)) return true;
	if (error instanceof ResponsesTransportError) {
		const close = error.cause as { code?: unknown; reason?: unknown } | undefined;
		return close?.code === 1008 && close.reason === MESSAGE_ID_REJECTION;
	}
	if (!(error instanceof ResponsesApiError)) return false;
	const types = errorValues(error, "type", "string");
	const codes = new Set([...errorValues(error, "code", "string"), ...(error.code ? [error.code] : [])]);
	if (errorValues(error, "status", "number").some((status) => status !== 400)) return false;
	if (types.length === 0 || types.some((type) => type !== "invalid_request_error")) return false;
	if (codes.size > 1 || [...codes].some((code) => code !== "invalid_request" && code !== "invalid_request_error"))
		return false;
	if (errorValues(error, "param", "string").some((param) => param !== "previous_response_id")) return false;
	return errorEnvelopes(error).some((envelope) => envelope.message === MESSAGE_ID_REJECTION);
}

export function extractEventError(event: Record<string, unknown>): { code?: string; message?: string } {
	const nested = event.error && typeof event.error === "object" ? (event.error as Record<string, unknown>) : undefined;
	return {
		code: typeof event.code === "string" ? event.code : typeof nested?.code === "string" ? nested.code : undefined,
		message:
			typeof event.message === "string"
				? event.message
				: typeof nested?.message === "string"
					? nested.message
					: undefined,
	};
}

// ============================================================================
// Per-scope connection pools, debug stats and SSE fallback state
// ============================================================================

interface MemoryContinuation {
	sessionId: string;
	createdAt: number;
	continuation?: CachedWebSocketContinuationState;
	rejected?: boolean;
}

interface WebSocketPoolScope {
	// sessionId -> identityKey -> connection
	connections: Map<string, Map<string, CachedWebSocketConnection>>;
	debugStats: Map<string, ResponsesWebSocketDebugStats>;
	// Pi's outer retry owner retries three times before an endpoint+credential
	// identity enters SSE cooldown, partitioned per session.
	sseFallbackSessions: Map<string, Map<string, WebSocketRecoveryState>>;
	// Durable-checkpoint failure cooldown, same partitioning as sseFallbackSessions.
	checkpointCooldownSessions: Map<string, Map<string, CheckpointCooldownState>>;
	// Ordinary Responses only; entries expire from capture, not from lookup/use.
	continuations: Map<string, MemoryContinuation>;
}

const poolScopes = new Map<string, WebSocketPoolScope>();

function getScope(scope: string): WebSocketPoolScope {
	let entry = poolScopes.get(scope);
	if (!entry) {
		entry = {
			connections: new Map(),
			debugStats: new Map(),
			sseFallbackSessions: new Map(),
			checkpointCooldownSessions: new Map(),
			continuations: new Map(),
		};
		poolScopes.set(scope, entry);
	}
	return entry;
}

function getOrCreateWebSocketDebugStats(scope: WebSocketPoolScope, sessionId: string): ResponsesWebSocketDebugStats {
	let stats = scope.debugStats.get(sessionId);
	if (!stats) {
		stats = {
			requests: 0,
			connectionsCreated: 0,
			connectionsReused: 0,
			cachedContextRequests: 0,
			storeTrueRequests: 0,
			fullContextRequests: 0,
			deltaRequests: 0,
			lastInputItems: 0,
			websocketFailures: 0,
			sseFallbacks: 0,
		};
		scope.debugStats.set(sessionId, stats);
	}
	return stats;
}

export function getResponsesWebSocketDebugStats(
	scope: string,
	sessionId: string,
): ResponsesWebSocketDebugStats | undefined {
	const entry = poolScopes.get(scope);
	const stats = entry?.debugStats.get(sessionId);
	return stats && entry
		? { ...stats, websocketFallbackActive: findActiveFallbackState(entry, sessionId) !== undefined }
		: undefined;
}

export function resetResponsesWebSocketDebugStats(scope: string, sessionId?: string): void {
	const entry = poolScopes.get(scope);
	if (!entry) return;
	if (sessionId) {
		entry.debugStats.delete(sessionId);
		entry.sseFallbackSessions.delete(sessionId);
		entry.checkpointCooldownSessions.delete(sessionId);
		return;
	}
	entry.debugStats.clear();
	entry.sseFallbackSessions.clear();
	entry.checkpointCooldownSessions.clear();
}

function getIdentityRecoveryMap(
	entry: WebSocketPoolScope,
	sessionId: string,
	create: boolean,
): Map<string, WebSocketRecoveryState> | undefined {
	let map = entry.sseFallbackSessions.get(sessionId);
	if (!map && create) {
		map = new Map();
		entry.sseFallbackSessions.set(sessionId, map);
	}
	return map;
}

function findActiveFallbackState(entry: WebSocketPoolScope, sessionId: string): WebSocketRecoveryState | undefined {
	const map = entry.sseFallbackSessions.get(sessionId);
	if (!map) return undefined;
	let active: WebSocketRecoveryState | undefined;
	for (const state of map.values()) {
		if (state.retryAt > 0 || state.recovering) {
			if (!active || state.retryAt > active.retryAt) active = state;
		}
	}
	return active;
}

function closeScopeSessions(scope: string, sessionId?: string): void {
	const entry = poolScopes.get(scope);
	if (!entry) return;
	const closeEntry = (conn: CachedWebSocketConnection) => {
		if (conn.idleTimer) clearTimeout(conn.idleTimer);
		closeWebSocketSilently(conn.socket, 1000, "debug_close");
	};
	if (sessionId) {
		for (const conn of entry.connections.get(sessionId)?.values() ?? []) closeEntry(conn);
		entry.connections.delete(sessionId);
		entry.sseFallbackSessions.delete(sessionId);
		entry.checkpointCooldownSessions.delete(sessionId);
		for (const [key, memory] of entry.continuations) {
			if (memory.sessionId === sessionId) entry.continuations.delete(key);
		}
		return;
	}
	for (const sessionEntries of entry.connections.values()) {
		for (const conn of sessionEntries.values()) closeEntry(conn);
	}
	entry.connections.clear();
	entry.continuations.clear();
	entry.sseFallbackSessions.clear();
	entry.checkpointCooldownSessions.clear();
}

registerSessionResourceCleanup((sessionId?: string) => {
	for (const scope of poolScopes.keys()) closeScopeSessions(scope, sessionId);
});

export function closeResponsesWebSocketSessions(scope: string, sessionId?: string): void {
	closeScopeSessions(scope, sessionId);
}

export function invalidateResponsesWebSocketContinuation(
	scope: string,
	sessionId: string | undefined,
	identityKey: string,
): void {
	if (!sessionId) return;
	const entry = poolScopes.get(scope);
	entry?.continuations.delete(JSON.stringify([sessionId, identityKey]));
	const connection = entry?.connections.get(sessionId)?.get(identityKey);
	if (connection) connection.continuation = undefined;
}

export function getWebSocketSseFallbackState(
	scope: string,
	sessionId: string,
	recoveryKey: string,
): WebSocketRecoveryState | undefined {
	return poolScopes.get(scope)?.sseFallbackSessions.get(sessionId)?.get(recoveryKey);
}

function isWebSocketSseFallbackActive(entry: WebSocketPoolScope, sessionId: string): boolean {
	return findActiveFallbackState(entry, sessionId) !== undefined;
}

export function recordWebSocketSseFallback(scope: string, sessionId: string | undefined): void {
	if (!sessionId) return;
	const entry = getScope(scope);
	const stats = getOrCreateWebSocketDebugStats(entry, sessionId);
	stats.sseFallbacks++;
	stats.websocketFallbackActive = isWebSocketSseFallbackActive(entry, sessionId);
}

export function recordWebSocketFailure(
	scope: string,
	sessionId: string | undefined,
	recoveryKey: string,
	error: unknown,
	autoFallback: boolean,
	probe?: WebSocketRecoveryState,
): WebSocketRecoveryState | undefined {
	if (!sessionId) return undefined;
	const entry = getScope(scope);
	let state: WebSocketRecoveryState | undefined;
	if (autoFallback) {
		const map = getIdentityRecoveryMap(entry, sessionId, true)!;
		state = map.get(recoveryKey);
		if (!state) {
			state = {
				failures: 0,
				retryAt: 0,
				cooldownMs: AUTO_SSE_COOLDOWN_MS,
				nextCooldownMs: AUTO_SSE_COOLDOWN_MS,
				recovering: false,
			};
			map.set(recoveryKey, state);
		}
		state.failures++;
		if (state.retryAt > 0 || state.failures > CODEX_AUTO_WEBSOCKET_RETRIES) {
			const now = Date.now();
			// Only a newly admitted recovery attempt advances; late original failures only renew.
			if (state.retryAt === 0 || probe === state) {
				state.cooldownMs = state.nextCooldownMs;
				state.nextCooldownMs = Math.min(state.cooldownMs + 60_000, AUTO_SSE_MAX_COOLDOWN_MS);
			}
			// Preserve ownership when an older request fails during a recovery probe.
			state.retryAt = now + state.cooldownMs;
		}
	}

	const stats = getOrCreateWebSocketDebugStats(entry, sessionId);
	stats.websocketFailures++;
	stats.lastWebSocketError = formatThrownValue(error);
	stats.websocketFallbackActive = isWebSocketSseFallbackActive(entry, sessionId);
	return state;
}

export function clearWebSocketSseFallbackIfOwned(
	scope: string,
	sessionId: string,
	recoveryKey: string,
	state: WebSocketRecoveryState | undefined,
): void {
	const map = poolScopes.get(scope)?.sseFallbackSessions.get(sessionId);
	const current = map?.get(recoveryKey);
	// Any completed WS success resets progression; only the auto owner clears its deadline.
	if (current) current.nextCooldownMs = AUTO_SSE_COOLDOWN_MS;
	if (map && current && current === state) {
		map.delete(recoveryKey);
		if (map.size === 0) poolScopes.get(scope)?.sseFallbackSessions.delete(sessionId);
	}
}

// ============================================================================
// Durable-checkpoint failure cooldown
//
// A verified store:true / previous_response_id rejection on one (session,
// endpoint identity) suspends checkpoint requests for two minutes initially,
// stepping to three, four and at most five minutes on failed recovery probes,
// like the SSE fallback cooldown but scoped to the checkpoint feature rather
// than the transport. The first request after the deadline is the single
// recovery probe: it sends store:true with full history while concurrent
// requests of the same session stay checkpoint-free. Sessionless callers keep
// no cooldown state; they still get the same single repair on a signal.
// ============================================================================

export function getCheckpointCooldownState(
	scope: string,
	sessionId: string,
	recoveryKey: string,
): CheckpointCooldownState | undefined {
	return poolScopes.get(scope)?.checkpointCooldownSessions.get(sessionId)?.get(recoveryKey);
}

/** Begin (or renew) a cooldown after a verified checkpoint failure signal. */
export function recordCheckpointCooldown(
	scope: string,
	sessionId: string | undefined,
	recoveryKey: string,
	probe?: CheckpointCooldownProbe,
): void {
	if (!sessionId) return;
	const entry = getScope(scope);
	let map = entry.checkpointCooldownSessions.get(sessionId);
	if (!map) {
		map = new Map();
		entry.checkpointCooldownSessions.set(sessionId, map);
	}
	let state = map.get(recoveryKey);
	if (!state) {
		state = {
			retryAt: 0,
			cooldownMs: CHECKPOINT_COOLDOWN_MS,
			nextCooldownMs: CHECKPOINT_COOLDOWN_MS,
			probing: false,
		};
		map.set(recoveryKey, state);
	}
	const now = Date.now();
	const advance = probe?.state === state && probe.attempted && !probe.failed;
	if (probe?.attempted) probe.failed = true;
	// Rejection and a long-running store-off repair belong to the same logical probe.
	if (state.retryAt === 0 || advance) {
		state.cooldownMs = state.nextCooldownMs;
		state.nextCooldownMs = Math.min(state.cooldownMs + 60_000, AUTO_SSE_MAX_COOLDOWN_MS);
	}
	// Renew in place so late failures cannot release an in-flight probe's ownership.
	state.retryAt = now + state.cooldownMs;
}

/**
 * Decide checkpoint use for this request. Returns `{ allowed: true }` when
 * checkpoints may be requested; after a cooldown deadline the first caller
 * also owns per-attempt probe metadata and must settle it via
 * `clearCheckpointCooldownIfOwned` on success or `recordCheckpointCooldown` on
 * a renewed failure signal. Concurrent requests during a probe stay off.
 */
export function resolveCheckpointCooldown(
	scope: string,
	sessionId: string | undefined,
	recoveryKey: string,
): { allowed: boolean; probe?: CheckpointCooldownProbe } {
	if (!sessionId) return { allowed: true };
	const state = getCheckpointCooldownState(scope, sessionId, recoveryKey);
	if (!state || state.retryAt <= 0) return { allowed: true };
	if (Date.now() < state.retryAt) return { allowed: false };
	if (state.probing) return { allowed: false };
	state.probing = true;
	return { allowed: true, probe: { state, attempted: false, failed: false } };
}

/** Checkpoint success resets progression; only its owned probe clears the deadline. */
export function clearCheckpointCooldownIfOwned(
	scope: string,
	sessionId: string,
	recoveryKey: string,
	state: CheckpointCooldownState | undefined,
): void {
	const map = poolScopes.get(scope)?.checkpointCooldownSessions.get(sessionId);
	const current = map?.get(recoveryKey);
	if (current) current.nextCooldownMs = CHECKPOINT_COOLDOWN_MS;
	if (map && current && current === state) {
		map.delete(recoveryKey);
		if (map.size === 0) poolScopes.get(scope)?.checkpointCooldownSessions.delete(sessionId);
	}
}

// ============================================================================
// WebSocket primitives
// ============================================================================

type WebSocketConstructor = new (
	url: string,
	protocols?: string | string[] | NodeWebSocket.ClientOptions,
) => WebSocketLike;

const originalWebSocket = globalThis.WebSocket;
let _cachedWebsocket: WebSocketConstructor | null = null;
async function getWebSocketConstructor(env?: ProviderEnv): Promise<WebSocketConstructor | null> {
	const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
	if (typeof ctor !== "function") return null;
	// Deliberate custom globals and browser runtimes keep ownership of their transport.
	if (ctor !== originalWebSocket || typeof process === "undefined" || !process.versions?.node) {
		return ctor as WebSocketConstructor;
	}
	if (!env && _cachedWebsocket) return _cachedWebsocket;
	const WebSocketWithProxy = class extends NodeWebSocket {
		constructor(url: string, options?: string | string[] | NodeWebSocket.ClientOptions) {
			const protocols = typeof options === "string" || Array.isArray(options) ? options : [];
			const clientOptions = options && typeof options === "object" && !Array.isArray(options) ? options : {};
			// ws and wss resolve through their own proxy aliases; no proxy leaves the socket untunnelled.
			const agent = createWebSocketProxyAgent(resolveEnvironmentProxy(url, env));
			// Match the prior native transport's unbounded frame receiver.
			super(url, protocols, { ...clientOptions, ...(agent ? { agent } : {}), maxPayload: 0 });
		}
	};
	if (!env) _cachedWebsocket = WebSocketWithProxy;
	return WebSocketWithProxy;
}

function getWebSocketReadyState(socket: WebSocketLike): number | undefined {
	const readyState = (socket as { readyState?: unknown }).readyState;
	return typeof readyState === "number" ? readyState : undefined;
}

function isWebSocketReusable(socket: WebSocketLike): boolean {
	const readyState = getWebSocketReadyState(socket);
	// If readyState is unavailable, assume the runtime keeps it open/reusable.
	return readyState === undefined || readyState === 1;
}

function isWebSocketSessionExpired(entry: CachedWebSocketConnection): boolean {
	return Date.now() - entry.createdAt >= SESSION_WEBSOCKET_MAX_AGE_MS;
}

function closeWebSocketSilently(socket: WebSocketLike, code = 1000, reason = "done"): void {
	try {
		socket.close(code, reason);
	} catch {}
}

function scheduleSessionWebSocketExpiry(
	scope: WebSocketPoolScope,
	sessionId: string,
	identityKey: string,
	entry: CachedWebSocketConnection,
): void {
	if (entry.idleTimer) {
		clearTimeout(entry.idleTimer);
	}
	entry.idleTimer = setTimeout(() => {
		if (entry.busy) return;
		closeWebSocketSilently(entry.socket, 1000, "idle_timeout");
		const sessionEntries = scope.connections.get(sessionId);
		if (sessionEntries?.get(identityKey) === entry) sessionEntries.delete(identityKey);
		if (sessionEntries?.size === 0) scope.connections.delete(sessionId);
	}, SESSION_WEBSOCKET_CACHE_TTL_MS);
}

export interface AcquireWebSocketOptions {
	scope: string;
	url: string;
	headers: Headers;
	/** Stable session id enabling connection reuse; undefined disables pooling. */
	sessionId: string | undefined;
	/**
	 * Partition key inside a session: provider-selected endpoint + effective
	 * credential/header identity. Never contains raw secret material beyond what
	 * already travels in the handshake headers.
	 */
	identityKey: string;
	signal: AbortSignal | undefined;
	connectTimeoutMs: number | undefined;
	env: ProviderEnv | undefined;
	forceFresh: boolean;
	/** Invoked only when a new socket connection attempt starts; cached socket reuse does not invoke it. */
	onConnectStart?: () => void;
}

async function connectWebSocket(
	url: string,
	headers: Headers,
	signal?: AbortSignal,
	connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
	env?: ProviderEnv,
	onConnectStart?: () => void,
): Promise<WebSocketLike> {
	const WebSocketCtor = await getWebSocketConstructor(env);
	onConnectStart?.();
	signal?.throwIfAborted();
	if (!WebSocketCtor) {
		// Missing WebSocket global is a runtime/environment limitation, not a
		// socket failure — leave it unmarked so callers fall back or fail fast
		// without consuming the transport retry budget.
		throw new ResponsesTransportError("WebSocket transport is not available in this runtime");
	}

	const wsHeaders = headersToRecord(headers);
	delete wsHeaders["OpenAI-Beta"];
	const compression =
		WebSocketCtor.prototype instanceof NodeWebSocket
			? await getWebSocketCompressionPolicy(url, wsHeaders)
			: undefined;

	return new Promise<WebSocketLike>((resolve, reject) => {
		let settled = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let socket: WebSocketLike;

		try {
			socket = new WebSocketCtor(url, {
				headers: wsHeaders,
				...(compression ? { perMessageDeflate: compression.perMessageDeflate } : {}),
			});
		} catch (error) {
			// A synchronous ctor throw is usually a config/programming error
			// (bad URL, unsupported protocols arg), not a network failure — leave
			// it unmarked so it never consumes the transport retry budget.
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		const cleanup = () => {
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error, closeReason?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (closeReason) {
				// ws emits an asynchronous error when close() cancels a pending handshake.
				socket.addEventListener("error", () => {});
				closeWebSocketSilently(socket, 1000, closeReason);
			}
			reject(error);
		};
		const onOpen: WebSocketListener = () => {
			if (settled) return;
			settled = true;
			cleanup();
			if (compression && typeof socket.extensions === "string") compression.recordNegotiated(socket.extensions);
			resolve(socket);
		};
		const onError: WebSocketListener = (event) => {
			fail(new ResponsesTransportError(extractWebSocketError(event).message, { cause: event }));
		};
		const onClose: WebSocketListener = (event) => {
			fail(new ResponsesTransportError(extractWebSocketCloseError(event).message, { cause: event }));
		};
		const onAbort = () => {
			fail(new Error("Request was aborted"), "aborted");
		};

		socket.addEventListener("open", onOpen);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal?.addEventListener("abort", onAbort);

		if (connectTimeoutMs > 0) {
			timeout = setTimeout(() => {
				fail(
					new ResponsesTransportError(`WebSocket connect timeout after ${connectTimeoutMs}ms`),
					"connect_timeout",
				);
			}, connectTimeoutMs);
		}
		if (signal?.aborted) {
			onAbort();
		}
	});
}

export async function acquireWebSocket(options: AcquireWebSocketOptions): Promise<{
	socket: WebSocketLike;
	entry?: CachedWebSocketConnection;
	reused: boolean;
	release: (options?: { keep?: boolean }) => void;
}> {
	const {
		scope: scopeName,
		url,
		headers,
		sessionId,
		identityKey,
		signal,
		connectTimeoutMs,
		env,
		forceFresh,
		onConnectStart,
	} = options;
	const scope = getScope(scopeName);
	if (!sessionId) {
		const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env, onConnectStart);
		return {
			socket,
			reused: false,
			release: () => closeWebSocketSilently(socket),
		};
	}

	let sessionEntries = scope.connections.get(sessionId);
	const cached = sessionEntries?.get(identityKey);
	if (cached) {
		if (cached.idleTimer) {
			clearTimeout(cached.idleTimer);
			cached.idleTimer = undefined;
		}
		if (!cached.busy && (forceFresh || isWebSocketSessionExpired(cached))) {
			closeWebSocketSilently(cached.socket, 1000, forceFresh ? "recovery" : "connection_age_limit");
			sessionEntries?.delete(identityKey);
			if (sessionEntries?.size === 0) scope.connections.delete(sessionId);
		} else if (!cached.busy && isWebSocketReusable(cached.socket)) {
			cached.busy = true;
			return {
				socket: cached.socket,
				entry: cached,
				reused: true,
				release: ({ keep } = {}) => {
					if (!keep || !isWebSocketReusable(cached.socket)) {
						closeWebSocketSilently(cached.socket);
						const currentEntries = scope.connections.get(sessionId);
						if (currentEntries?.get(identityKey) === cached) currentEntries.delete(identityKey);
						if (currentEntries?.size === 0) scope.connections.delete(sessionId);
						return;
					}
					cached.busy = false;
					scheduleSessionWebSocketExpiry(scope, sessionId, identityKey, cached);
				},
			};
		}
		if (cached.busy) {
			const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env, onConnectStart);
			return {
				socket,
				reused: false,
				release: () => {
					closeWebSocketSilently(socket);
				},
			};
		}
		if (!isWebSocketReusable(cached.socket)) {
			closeWebSocketSilently(cached.socket);
			sessionEntries?.delete(identityKey);
			if (sessionEntries?.size === 0) scope.connections.delete(sessionId);
		}
	}

	const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env, onConnectStart);
	const entry: CachedWebSocketConnection = { socket, busy: true, createdAt: Date.now() };
	sessionEntries = scope.connections.get(sessionId);
	if (!sessionEntries) {
		sessionEntries = new Map();
		scope.connections.set(sessionId, sessionEntries);
	}
	sessionEntries.set(identityKey, entry);
	return {
		socket,
		entry,
		reused: false,
		release: ({ keep } = {}) => {
			if (!keep || !isWebSocketReusable(entry.socket)) {
				closeWebSocketSilently(entry.socket);
				if (entry.idleTimer) clearTimeout(entry.idleTimer);
				const currentEntries = scope.connections.get(sessionId);
				if (currentEntries?.get(identityKey) === entry) currentEntries.delete(identityKey);
				if (currentEntries?.size === 0) scope.connections.delete(sessionId);
				return;
			}
			entry.busy = false;
			scheduleSessionWebSocketExpiry(scope, sessionId, identityKey, entry);
		},
	};
}

function extractWebSocketError(event: unknown): Error {
	if (event && typeof event === "object") {
		const message = "message" in event ? (event as { message?: unknown }).message : undefined;
		if (typeof message === "string" && message.length > 0) {
			return new Error(message);
		}

		const nestedError = "error" in event ? (event as { error?: unknown }).error : undefined;
		if (nestedError instanceof Error && nestedError.message.length > 0) {
			return nestedError;
		}
		if (nestedError && typeof nestedError === "object" && "message" in nestedError) {
			const nestedMessage = (nestedError as { message?: unknown }).message;
			if (typeof nestedMessage === "string" && nestedMessage.length > 0) {
				return new Error(nestedMessage);
			}
		}
	}
	return new Error("WebSocket error");
}

function extractWebSocketCloseError(event: unknown): Error {
	if (event && typeof event === "object") {
		const code = "code" in event ? (event as { code?: unknown }).code : undefined;
		const reason = "reason" in event ? (event as { reason?: unknown }).reason : undefined;
		const wasClean = "wasClean" in event ? (event as { wasClean?: unknown }).wasClean : undefined;
		const codeText = typeof code === "number" ? ` ${code}` : "";
		let reasonText = typeof reason === "string" && reason.length > 0 ? ` ${reason}` : "";
		if (!reasonText && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
			reasonText = " message too big";
		}
		return new WebSocketCloseError(`WebSocket closed${codeText}${reasonText}`.trim(), {
			code: typeof code === "number" ? code : undefined,
			reason: typeof reason === "string" && reason.length > 0 ? reason : undefined,
			wasClean: typeof wasClean === "boolean" ? wasClean : undefined,
		});
	}
	return new Error("WebSocket closed");
}

async function decodeWebSocketData(data: unknown): Promise<string | null> {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) {
		return new TextDecoder().decode(new Uint8Array(data));
	}
	if (ArrayBuffer.isView(data)) {
		const view = data as ArrayBufferView;
		return new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
	}
	if (data && typeof data === "object" && "arrayBuffer" in data) {
		const blobLike = data as { arrayBuffer: () => Promise<ArrayBuffer> };
		const arrayBuffer = await blobLike.arrayBuffer();
		return new TextDecoder().decode(new Uint8Array(arrayBuffer));
	}
	return null;
}

export async function* parseWebSocket(
	socket: WebSocketLike,
	signal?: AbortSignal,
	idleTimeoutMs?: number,
): AsyncGenerator<Record<string, unknown>> {
	const queue: Record<string, unknown>[] = [];
	let pending: (() => void) | null = null;
	let done = false;
	let failed: Error | null = null;
	let sawCompletion = false;

	const wake = () => {
		if (!pending) return;
		const resolve = pending;
		pending = null;
		resolve();
	};

	const onMessage: WebSocketListener = (event) => {
		void (async () => {
			let text: string | null = null;
			try {
				if (!event || typeof event !== "object" || !("data" in event)) return;
				text = await decodeWebSocketData((event as { data?: unknown }).data);
				if (!text) return;
				const parsed = JSON.parse(text) as Record<string, unknown>;
				const type = typeof parsed.type === "string" ? parsed.type : "";
				if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
					sawCompletion = true;
					done = true;
				}
				queue.push(parsed);
				wake();
			} catch (cause) {
				failed = new ResponsesProtocolError(`Invalid Responses WebSocket JSON: ${formatThrownValue(cause)}`, {
					cause,
					payload: text,
				});
				done = true;
				wake();
			}
		})();
	};

	const onError: WebSocketListener = (event) => {
		failed = new ResponsesTransportError(extractWebSocketError(event).message, { cause: event });
		done = true;
		wake();
	};

	const onClose: WebSocketListener = (event) => {
		if (sawCompletion) {
			done = true;
			wake();
			return;
		}
		if (!failed) {
			failed = new ResponsesTransportError(extractWebSocketCloseError(event).message, { cause: event });
		}
		done = true;
		wake();
	};

	const onAbort = () => {
		failed = new Error("Request was aborted");
		done = true;
		wake();
	};

	socket.addEventListener("message", onMessage);
	socket.addEventListener("error", onError);
	socket.addEventListener("close", onClose);
	signal?.addEventListener("abort", onAbort);

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			if (queue.length > 0) {
				yield queue.shift()!;
				continue;
			}
			if (done) break;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			await new Promise<void>((resolve, reject) => {
				pending = resolve;
				if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
					timeout = setTimeout(() => {
						const error = new ResponsesTransportError(`WebSocket idle timeout after ${idleTimeoutMs}ms`);
						failed = error;
						done = true;
						pending = null;
						closeWebSocketSilently(socket, 1000, "idle_timeout");
						reject(error);
					}, idleTimeoutMs);
				}
			}).finally(() => {
				if (timeout) {
					clearTimeout(timeout);
				}
			});
		}

		if (failed) {
			throw failed;
		}
		if (!sawCompletion) {
			throw new ResponsesTransportError("WebSocket stream closed before response.completed");
		}
	} finally {
		socket.removeEventListener("message", onMessage);
		socket.removeEventListener("error", onError);
		socket.removeEventListener("close", onClose);
		signal?.removeEventListener("abort", onAbort);
	}
}

// ============================================================================
// Continuation (cached-context) handling
// ============================================================================

function requestBodyWithoutInput(body: WebSocketRequestBody): WebSocketRequestBody {
	const { input: _input, previous_response_id: _previousResponseId, ...rest } = body;
	return rest;
}

// max_output_tokens limits only the new response: Codex context-window clamping changes it as the input grows,
// and OpenAI applies a changed limit to a continued response (#12444). Ordinary Responses comparisons stay strict.
function codexRequestBodyWithoutInput(body: WebSocketRequestBody): WebSocketRequestBody {
	const { max_output_tokens: _maxOutputTokens, ...rest } = requestBodyWithoutInput(body);
	return rest;
}

function responseInputsEqual(a: ResponseInput | undefined, b: ResponseInput | undefined): boolean {
	return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function requestBodiesMatchExceptInput(
	a: WebSocketRequestBody,
	b: WebSocketRequestBody,
	ignoreMaxOutputTokens: boolean,
): boolean {
	const normalize = ignoreMaxOutputTokens ? codexRequestBodyWithoutInput : requestBodyWithoutInput;
	return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function getCachedWebSocketInputDelta(
	body: WebSocketRequestBody,
	continuation: CachedWebSocketContinuationState,
	ignoreMaxOutputTokens: boolean,
): ResponseInput | undefined {
	if (!requestBodiesMatchExceptInput(body, continuation.lastRequestBody, ignoreMaxOutputTokens)) {
		return undefined;
	}

	const currentInput = body.input ?? [];
	const baseline = [...(continuation.lastRequestBody.input ?? []), ...continuation.lastResponseItems];
	if (currentInput.length < baseline.length) {
		return undefined;
	}

	const prefix = currentInput.slice(0, baseline.length);
	if (!responseInputsEqual(prefix, baseline)) {
		return undefined;
	}

	return currentInput.slice(baseline.length);
}

function buildCachedWebSocketRequestBody(
	entry: CachedWebSocketConnection,
	body: WebSocketRequestBody,
	ignoreMaxOutputTokens: boolean,
): WebSocketRequestBody {
	const continuation = entry.continuation;
	if (!continuation) {
		return body;
	}

	const delta = getCachedWebSocketInputDelta(body, continuation, ignoreMaxOutputTokens);
	if (!delta || delta.length === 0 || !continuation.lastResponseId) {
		entry.continuation = undefined;
		return body;
	}

	return {
		...body,
		previous_response_id: continuation.lastResponseId,
		input: delta,
	};
}

// ============================================================================
// Shared WebSocket request driver
// ============================================================================

export interface ProcessResponsesWebSocketOptions<TApi extends Api> {
	scope: string;
	url: string;
	body: WebSocketRequestBody;
	headers: Headers;
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	model: Model<TApi>;
	/** Ordinary Responses provenance resolved before encoding; omitted by Codex. */
	responseAncestry?: "local" | "legacy" | "server-dependent" | "unknown";
	/** Latest active-branch assistant, including empty messages. */
	lastResponseId?: string;
	/** Plan known before acquiring a replacement socket, so failed acquisition cannot escape to HTTP. */
	onPlanned?: (fullHistory: boolean, storedReference: boolean) => void;
	/** Invoked when the first provider stream event arrives (before push of start). */
	onStart: () => void;
	/** Successful send, independent of whether any provider output has arrived. */
	onSent?: (fullHistory: boolean) => void;
	/** Invoked when the actual transport becomes known: acquired socket, loss, or stream end. */
	onTransport?: (transport: string | undefined, model: Model<TApi>) => void | Promise<void>;
	/** Recovery/cooldown partition key used by callers when passing fallback
	 * state; recorded failures are keyed by the caller's own recoveryKey. */
	recoveryKey?: string;
	idleTimeoutMs: number | undefined;
	connectTimeoutMs: number | undefined;
	cacheSessionId: string | undefined;
	identityKey: string;
	/** Maps raw socket events into SDK-shaped ResponseStreamEvents. */
	mapEvents: (events: AsyncIterable<Record<string, unknown>>) => AsyncIterable<ResponseStreamEvent>;
	processStream: (
		events: AsyncIterable<ResponseStreamEvent>,
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
		model: Model<TApi>,
	) => Promise<void>;
	/** Response items produced by this turn, appended to the continuation baseline. */
	getResponseItems: () => ResponseInput;
	/**
	 * Durable-checkpoint hooks. Without them, connection-local continuation and
	 * ordinary Responses' explicitly stored, bounded memory remain independent.
	 * See utils/response-checkpoints.ts + CONTRACT-v1.md.
	 */
	durableCheckpoints?: {
		/**
		 * Scope digest binding this request to origin + effective credential /
		 * account context. Called once per request, before planning.
		 */
		getScopeHash: () => Promise<string>;
		/** Newest active-branch assistant checkpoint candidate, if any. */
		getCandidate: () => { responseId: string; responseCheckpoint?: unknown } | undefined;
		/** Attach validated v1 metadata to the finished assistant message. */
		assign: (checkpoint: ResponseCheckpoint) => void;
	};
	/**
	 * Skip durable planning for this attempt (capture still runs). Set by the
	 * caller on a safe repair after a missing-reference rejection so the same
	 * stale candidate is not re-planned into a second failed delta.
	 */
	suppressDurablePlanning?: boolean;
	/**
	 * Send the request's full input as-is: skip connection-local continuation
	 * AND durable planning. Used while the endpoint is in checkpoint cooldown
	 * and by the cooldown probe, which must re-verify the store path itself.
	 */
	forceFullContext?: boolean;
	/**
	 * Terminal non-success outcomes (error/aborted stop reasons, content-filter
	 * incompletes, provider-asserted failures). Responses that end this way never
	 * become the cached continuation baseline; the next request sends full input.
	 */
	isTerminalError?: (output: AssistantMessage) => boolean;
	forceFresh: boolean;
	options?: StreamOptions;
}

export async function processResponsesWebSocket<TApi extends Api>(
	config: ProcessResponsesWebSocketOptions<TApi>,
): Promise<void> {
	const {
		scope,
		url,
		body,
		headers,
		output,
		stream,
		model,
		onStart,
		onTransport,
		idleTimeoutMs,
		connectTimeoutMs,
		cacheSessionId,
		identityKey,
		mapEvents,
		processStream,
		getResponseItems,
		forceFresh,
		options,
	} = config;
	const transport = options?.transport ?? "auto";
	const useCachedContext = transport === "websocket-cached" || transport === "auto";
	const durable = config.durableCheckpoints;
	const callerOwned =
		(durable !== undefined || config.forceFullContext === true) && body.previous_response_id !== undefined;
	// Keep ordinary Responses' exact encoded baseline independent of caller-held payload objects.
	const fullBody =
		config.responseAncestry === undefined ? { ...body } : (JSON.parse(JSON.stringify(body)) as WebSocketRequestBody);
	// Preserve the pre-existing opt-out wire behavior: only the checkpoint/cooldown owner retains injected parents.
	if (!callerOwned) delete fullBody.previous_response_id;
	const dependent = config.responseAncestry === "server-dependent" || config.responseAncestry === "unknown";
	const pool = getScope(scope);
	const memoryKey =
		config.responseAncestry !== undefined && model.provider !== "openai-codex" && cacheSessionId
			? JSON.stringify([cacheSessionId, identityKey])
			: undefined;
	let memory: MemoryContinuation | undefined;
	let remembered: CachedWebSocketContinuationState | undefined;
	if (memoryKey && cacheSessionId) {
		for (const [key, value] of pool.continuations) {
			if (Date.now() - value.createdAt >= MEMORY_CONTINUATION_TTL_MS) pool.continuations.delete(key);
		}
		const previous = pool.continuations.get(memoryKey);
		remembered = previous?.continuation;
		// Replacing this bounded record also revokes older in-flight publication rights.
		memory = {
			sessionId: cacheSessionId,
			createdAt: previous?.createdAt ?? Date.now(),
			continuation: callerOwned ? undefined : remembered,
			rejected: previous?.rejected,
		};
		pool.continuations.set(memoryKey, memory);
		while (pool.continuations.size > MEMORY_CONTINUATION_LIMIT)
			pool.continuations.delete(pool.continuations.keys().next().value!);
	}
	const ignoreMaxOutputTokens = model.api === "openai-codex-responses";
	const deltaFor = (continuation: CachedWebSocketContinuationState | undefined): ResponseInput | undefined => {
		if (
			memory?.rejected ||
			!continuation ||
			(config.responseAncestry !== undefined && continuation.lastResponseId !== config.lastResponseId)
		)
			return undefined;
		if (!dependent) return getCachedWebSocketInputDelta(fullBody, continuation, ignoreMaxOutputTokens);
		// A cooldown/probe changes only storage policy, never caller-owned ancestry.
		const { store: _store, ...unstored } = fullBody;
		const { store: _lastStore, ...lastUnstored } = continuation.lastRequestBody;
		return getCachedWebSocketInputDelta(
			unstored,
			{ ...continuation, lastRequestBody: lastUnstored },
			ignoreMaxOutputTokens,
		);
	};
	let requestBody = fullBody;
	let fullHistory = !callerOwned && !dependent;
	let storedReference = false;
	if (
		!callerOwned &&
		useCachedContext &&
		(!config.suppressDurablePlanning || dependent) &&
		(!config.forceFullContext || dependent)
	) {
		const delta = deltaFor(remembered);
		if (delta?.length && remembered) {
			requestBody = { ...fullBody, previous_response_id: remembered.lastResponseId, input: delta };
			fullHistory &&= remembered.fullHistory;
			storedReference = true;
		}
	}
	config.onPlanned?.(fullHistory, storedReference);
	const progress = createRequestProgress(options?.onRequestPhase, options?.signal);
	const { socket, entry, reused, release } = await acquireWebSocket({
		scope,
		url,
		headers,
		sessionId: cacheSessionId,
		identityKey,
		signal: options?.signal,
		connectTimeoutMs,
		env: options?.env,
		forceFresh,
		onConnectStart: () => progress.report("connecting"),
	});
	let keepConnection = true;
	let transportCleared = true;
	const clearTransport = async () => {
		if (transportCleared) return;
		transportCleared = true;
		await emitTransport(onTransport, undefined, model);
	};
	// Prefer the existing socket-local chain. Non-stored Responses may still chain on their own socket.
	if (
		!callerOwned &&
		(!config.suppressDurablePlanning || dependent) &&
		useCachedContext &&
		entry &&
		(!config.forceFullContext || dependent)
	) {
		const continuation = entry.continuation;
		const delta = deltaFor(continuation);
		if (delta?.length && continuation) {
			requestBody = { ...fullBody, previous_response_id: continuation.lastResponseId, input: delta };
			fullHistory = !dependent && continuation.fullHistory;
		} else if (config.responseAncestry === undefined && !config.forceFullContext) {
			requestBody = buildCachedWebSocketRequestBody(entry, fullBody, ignoreMaxOutputTokens);
			fullHistory = requestBody === fullBody || entry.continuation?.fullHistory === true;
		}
	}

	// Durable planning never overrides known dependence or a caller-owned parent.
	if (
		durable &&
		!callerOwned &&
		config.responseAncestry !== "server-dependent" &&
		!config.forceFullContext &&
		!config.suppressDurablePlanning &&
		requestBody === fullBody
	) {
		const candidate = durable.getCandidate();
		if (candidate && isResponseCheckpoint(candidate.responseCheckpoint)) {
			const scopeHash = await durable.getScopeHash();
			const plan = await planCheckpoint({
				request: fullBody,
				candidate,
				scopeHash,
				now: Date.now(),
				eligible: true,
			});
			if (plan) {
				requestBody = plan.request as WebSocketRequestBody;
				fullHistory = !dependent;
			}
		}
	}
	if (config.responseAncestry !== undefined && !requestBody.previous_response_id && dependent) {
		release({ keep: true });
		throw new ResponsesApiError("Cannot continue conversation without its server-owned ancestry", {
			code: "checkpoint_lineage_unavailable",
		});
	}
	config.onPlanned?.(fullHistory, storedReference);
	await emitTransport(
		onTransport,
		transportLabel(
			requestBody.previous_response_id ? "WS/continuation" : "WS/full",
			getWebSocketCompressionEncoding(socket.extensions),
		),
		model,
	);
	transportCleared = false;
	const stats = cacheSessionId ? getOrCreateWebSocketDebugStats(getScope(scope), cacheSessionId) : undefined;
	if (stats) {
		stats.requests++;
		if (reused) stats.connectionsReused++;
		else stats.connectionsCreated++;
		if (useCachedContext) stats.cachedContextRequests++;
		if (requestBody.store === true) stats.storeTrueRequests++;
		stats.lastInputItems = requestBody.input?.length ?? 0;
		if (requestBody.previous_response_id) {
			stats.deltaRequests++;
			stats.lastDeltaInputItems = requestBody.input?.length ?? 0;
			stats.lastPreviousResponseId = requestBody.previous_response_id;
		} else {
			stats.fullContextRequests++;
			stats.lastDeltaInputItems = undefined;
			stats.lastPreviousResponseId = undefined;
		}
	}
	try {
		// Serialize outside the send boundary: an unserializable caller payload
		// (BigInt, circular refs) is a local application failure, not a socket
		// failure, and stays unmarked so it never consumes the transport budget.
		const frame = JSON.stringify({ type: "response.create", ...requestBody });
		options?.signal?.throwIfAborted();
		try {
			socket.send(frame);
		} catch (error) {
			throw new ResponsesTransportError(formatThrownValue(error), { cause: error });
		}
		if (config.responseAncestry !== undefined && (callerOwned || (dependent && requestBody.previous_response_id)))
			output.responseAncestry = "server-dependent";
		config.onSent?.(fullHistory);
		progress.report("waiting");
		let started = false;
		const events = mapEvents(parseWebSocket(socket, options?.signal, idleTimeoutMs));
		const startedEvents = (async function* (): AsyncGenerator<ResponseStreamEvent> {
			for await (const event of events) {
				if (!started) {
					started = true;
					onStart();
				}
				yield event;
			}
		})();
		// Capture the raw completion event alongside the SDK-shaped stream so the
		// durable checkpoint can verify declared store state and output types.
		let completionEvent: Record<string, unknown> | undefined;
		const captureEvents = (async function* (): AsyncGenerator<ResponseStreamEvent> {
			for await (const event of startedEvents) {
				const type = (event as { type?: unknown }).type;
				if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
					completionEvent = event as unknown as Record<string, unknown>;
				}
				yield event;
			}
		})();
		await processStream(captureEvents, output, stream, model);
		if (memoryKey && pool.continuations.get(memoryKey) === memory) memory!.continuation = undefined;
		if (options?.signal?.aborted) {
			keepConnection = false;
			await clearTransport();
		} else if (output.responseId) {
			if (config.isTerminalError?.(output)) {
				// Terminal failures never become the delta baseline, and the socket
				// is not retained: the connection-scoped server state is poisoned.
				if (entry) entry.continuation = undefined;
				keepConnection = false;
				await clearTransport();
			} else if (useCachedContext) {
				const responseItems = getResponseItems();
				const completed = responseEventOutput(completionEvent ?? {});
				// Validate even while disabled: a later opt-in may inherit this cache.
				fullHistory &&=
					completed !== undefined && nativeResponseOutputItemsCapturable(completed.output, responseItems);
				const continuation = {
					lastRequestBody: fullBody,
					lastResponseId: output.responseId,
					lastResponseItems: responseItems,
					fullHistory,
				};
				if (entry)
					entry.continuation =
						memoryKey && pool.continuations.get(memoryKey) !== memory ? undefined : continuation;
				if (
					memoryKey &&
					pool.continuations.get(memoryKey) === memory &&
					!memory!.rejected &&
					(output.stopReason === "stop" || output.stopReason === "toolUse") &&
					requestBody.store === true &&
					completed?.store === true &&
					completed.id === output.responseId &&
					nativeResponseOutputItemsCapturable(completed.output, responseItems)
				) {
					memory!.continuation = continuation;
					memory!.createdAt = Date.now();
					pool.continuations.delete(memoryKey);
					pool.continuations.set(memoryKey, memory!);
				}
				if (fullHistory) {
					await captureDurableCheckpoint(config, output, fullBody, requestBody, responseItems, completionEvent);
				}
			} else if (fullHistory) {
				await captureDurableCheckpoint(config, output, fullBody, requestBody, getResponseItems(), completionEvent);
			}
		}
	} catch (error) {
		if (memoryKey && pool.continuations.get(memoryKey) === memory) {
			memory!.continuation = undefined;
			if (
				!callerOwned &&
				requestBody.previous_response_id &&
				isStoredContinuationReferenceError(error) &&
				!isCheckpointReferenceError(error)
			) {
				memory!.rejected = true;
				memory!.createdAt = Date.now();
			}
		}
		if (entry) {
			entry.continuation = undefined;
		}
		keepConnection = false;
		await clearTransport();
		throw error;
	} finally {
		release({ keep: keepConnection });
	}
}

export function normalizeWebSocketTimeoutMs(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`Invalid timeoutMs: ${String(value)}`);
	}
	return Math.floor(value);
}

export const DEFAULT_RESPONSES_WEBSOCKET_CONNECT_TIMEOUT_MS = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS;

// ============================================================================
// Durable checkpoint capture
// ============================================================================

function nativeResponseOutputItemsCapturable(items: readonly unknown[], responseItems: ResponseInput): boolean {
	// Upstream includes completed tool status in the replayed prefix. The portable validator compares tool
	// contents without it; keep the original status in the request and in the checkpoint hash.
	return responseOutputItemsCapturable(
		items,
		responseItems.map((item) => {
			if (item.type !== "function_call" && item.type !== "custom_tool_call") return item;
			// The SDK does not declare status on custom calls, but the native encoder writes it on both call types.
			if (!("status" in item) || item.status !== "completed") return item;
			const { status: _status, ...content } = item;
			return content;
		}),
	);
}

/**
 * Attach v1 checkpoint metadata to the completed assistant message when every
 * contract condition holds: completed turn, server-stored response, capturable
 * output types and an independently complete local full request. Fail-closed:
 * any doubt leaves `output.responseCheckpoint` absent.
 */
async function captureDurableCheckpoint<TApi extends Api>(
	config: ProcessResponsesWebSocketOptions<TApi>,
	output: AssistantMessage,
	fullBody: WebSocketRequestBody,
	requestBody: WebSocketRequestBody,
	responseItems: ResponseInput,
	completionEvent: Record<string, unknown> | undefined,
): Promise<void> {
	const durable = config.durableCheckpoints;
	if (!durable || (output.stopReason !== "stop" && output.stopReason !== "toolUse")) return;
	const localFullInput = Array.isArray(fullBody.input) ? (fullBody.input as unknown[]) : undefined;
	if (!localFullInput) return;
	// Server-declared storage: the completion event must agree the response is
	// stored. A missing field is tolerated only because WS responses default to
	// the request's store value; an explicit store:false refuses capture.
	const completed = responseEventOutput(completionEvent ?? {});
	if (!completed || completed.id !== output.responseId) return;
	if (completed.store === false) return;
	if (requestBody.store !== true) return;
	if (!nativeResponseOutputItemsCapturable(completed.output, responseItems)) return;
	const encodedPrefix = [...localFullInput, ...responseItems];
	const scopeHash = await durable.getScopeHash();
	const checkpoint = await captureCheckpoint({
		request: fullBody,
		responseId: output.responseId,
		encodedPrefix,
		scopeHash,
		completed: true,
		stored: true,
		fullHistory: true,
		now: Date.now(),
	});
	if (checkpoint && !config.options?.signal?.aborted) durable.assign(checkpoint);
}

/**
 * Scope digest input the adapter assembles from the actual destination and
 * effective credential context. Never contains raw secrets; each part is a
 * stable identity string the caller itself already sent to the endpoint.
 */
export async function responsesCheckpointScopeHash(parts: {
	url: string;
	apiFamily: string;
	credential: string;
	headers: Record<string, string>;
}): Promise<string> {
	const credential = await sha256Hex(parts.credential);
	const headerDigests = Object.fromEntries(
		await Promise.all(Object.entries(parts.headers).map(async ([k, v]) => [k, await sha256Hex(v)] as const)),
	);
	return sha256Hex(
		JSON.stringify({
			url: parts.url,
			api: parts.apiFamily,
			credential,
			headers: headerDigests,
		}),
	);
}
