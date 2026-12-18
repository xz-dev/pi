import { once } from "node:events";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import {
	closeResponsesWebSocketSessions,
	resetResponsesWebSocketDebugStats,
} from "../src/api/openai-responses-websocket.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const proxyKeys = [
	"http_proxy",
	"https_proxy",
	"ws_proxy",
	"wss_proxy",
	"all_proxy",
	"no_proxy",
	"npm_config_http_proxy",
	"npm_config_https_proxy",
	"npm_config_proxy",
	"npm_config_no_proxy",
	"npm_config_noproxy",
];

const close: Array<() => Promise<void>> = [];

beforeEach(() => {
	for (const key of proxyKeys) {
		vi.stubEnv(key, undefined);
		vi.stubEnv(key.toUpperCase(), undefined);
	}
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(close.splice(0).map((stop) => stop()));
});

async function listen(server: Server): Promise<{ url: string; close: () => Promise<void> }> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}

/** Loopback HTTP proxy: plain HTTP is forwarded, ws/wss use CONNECT. */
async function startHttpProxy() {
	const forwarded: string[] = [];
	const tunnels: string[] = [];
	const server = createHttpServer((incoming, outgoing) => {
		const target = new URL(incoming.url ?? "");
		if (target.hostname !== "127.0.0.1") {
			outgoing.writeHead(502).end();
			return;
		}
		forwarded.push(target.href);
		const headers = { ...incoming.headers };
		delete headers["proxy-authorization"];
		const upstream = httpRequest(target, { method: incoming.method, headers }, (reply) => {
			outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
			reply.pipe(outgoing);
		});
		upstream.on("error", () => outgoing.destroy());
		incoming.pipe(upstream);
	});
	server.on("connect", (incoming, downstream, head) => {
		const authority = incoming.url ?? "";
		const parsed = new URL(`http://${authority}`);
		if (parsed.hostname !== "127.0.0.1") {
			downstream.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
			return;
		}
		tunnels.push(authority);
		const upstream = connect(Number(parsed.port), parsed.hostname, () => {
			downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			upstream.pipe(downstream);
			downstream.pipe(upstream);
		});
		upstream.on("error", () => downstream.destroy());
		downstream.on("close", () => upstream.destroy());
	});
	const origin = await listen(server);
	close.push(origin.close);
	return { url: origin.url, forwarded, tunnels };
}

async function readJsonBody(
	request: import("node:http").IncomingMessage,
): Promise<{ encoding?: string; json: unknown }> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	const raw = Buffer.concat(chunks);
	const encoding = request.headers["content-encoding"] as string | undefined;
	const text =
		encoding === "zstd"
			? zstdDecompressSync(raw).toString("utf8")
			: encoding === "gzip"
				? gunzipSync(raw).toString("utf8")
				: encoding === "deflate"
					? inflateSync(raw).toString("utf8")
					: raw.toString("utf8");
	return { encoding, json: JSON.parse(text) };
}

const completionsSse = [
	'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"}}]}',
	'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
	"data: [DONE]",
]
	.map((line) => `${line}\n\n`)
	.join("");

const completionsModel = (baseUrl: string): Model<"openai-completions"> => ({
	id: "test-model",
	name: "Test",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10_000,
	maxTokens: 1_000,
});

const responsesModel = (baseUrl: string): Model<"openai-responses"> => ({
	id: "test-model",
	name: "Test",
	api: "openai-responses",
	provider: "test-provider",
	baseUrl,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10_000,
	maxTokens: 1_000,
});

async function startCompletionsOrigin() {
	const uploads: Array<{ encoding?: string; json: unknown }> = [];
	const server = createHttpServer(async (request, response) => {
		uploads.push(await readJsonBody(request));
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(completionsSse);
	});
	const origin = await listen(server);
	close.push(origin.close);
	return { url: origin.url, uploads };
}

describe("environment proxy for provider HTTP transports", () => {
	it("routes an SSE upload through the HTTP proxy and compresses it once", async () => {
		const origin = await startCompletionsOrigin();
		const proxy = await startHttpProxy();
		const transports: Array<string | undefined> = [];
		const output = await streamOpenAICompletions(
			completionsModel(`${origin.url}/v1`),
			normalizeContext({ messages: [{ role: "user", content: `say ${"hello ".repeat(400)}`, timestamp: 1 }] }),
			{
				apiKey: "test-key",
				maxRetries: 0,
				onTransport: (label) => void transports.push(label),
				env: { HTTP_PROXY: proxy.url },
			},
		).result();
		expect(output.stopReason).toBe("stop");
		expect(proxy.forwarded).toEqual([`${origin.url}/v1/chat/completions`]);
		expect(origin.uploads).toHaveLength(1);
		expect(origin.uploads[0].encoding).toBe("zstd");
		expect((origin.uploads[0].json as { model: string }).model).toBe("test-model");
		expect(transports).toEqual(["SSE try Zstd", "SSE Zstd"]);
	});

	it("bypasses the proxy for NO_PROXY hosts and keeps the request direct", async () => {
		const origin = await startCompletionsOrigin();
		const proxy = await startHttpProxy();
		const output = await streamOpenAICompletions(
			completionsModel(`${origin.url}/v1`),
			normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
			{ apiKey: "test-key", maxRetries: 0, env: { HTTP_PROXY: proxy.url, NO_PROXY: new URL(origin.url).host } },
		).result();
		expect(output.stopReason).toBe("stop");
		expect(proxy.forwarded).toEqual([]);
		expect(origin.uploads).toHaveLength(1);
	});

	it("does not dial the proxy for an already aborted upload", async () => {
		const origin = await startCompletionsOrigin();
		const proxy = await startHttpProxy();
		const controller = new AbortController();
		controller.abort();
		const output = await streamOpenAICompletions(
			completionsModel(`${origin.url}/v1`),
			normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
			{ apiKey: "test-key", maxRetries: 0, signal: controller.signal, env: { HTTP_PROXY: proxy.url } },
		).result();
		expect(output.stopReason).toBe("aborted");
		expect(proxy.forwarded).toEqual([]);
		expect(origin.uploads).toHaveLength(0);
	});

	it("aborts a proxied upload that is still waiting for the origin", async () => {
		const proxy = await startHttpProxy();
		let arrived: (() => void) | undefined;
		const reached = new Promise<void>((resolve) => {
			arrived = resolve;
		});
		const server = createHttpServer((request, response) => {
			request.resume();
			arrived?.();
			response.on("close", () => response.destroy());
		});
		const origin = await listen(server);
		close.push(origin.close);
		const controller = new AbortController();
		const pending = streamOpenAICompletions(
			completionsModel(`${origin.url}/v1`),
			normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
			{ apiKey: "test-key", maxRetries: 0, signal: controller.signal, env: { HTTP_PROXY: proxy.url } },
		).result();
		await reached;
		controller.abort();
		const output = await pending;
		expect(output.stopReason).toBe("aborted");
		expect(proxy.forwarded).toHaveLength(1);
	});

	it("keeps a custom fetch as the final sender and never wraps it with the proxy", async () => {
		const proxy = await startHttpProxy();
		const custom = vi.fn(
			async (_input: Parameters<typeof globalThis.fetch>[0], _init?: RequestInit) =>
				new Response(completionsSse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		const output = await streamOpenAICompletions(
			completionsModel("https://custom-fetch.invalid/v1"),
			normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
			{
				apiKey: "test-key",
				maxRetries: 0,
				fetch: custom as unknown as typeof globalThis.fetch,
				env: { HTTP_PROXY: proxy.url },
			},
		).result();
		expect(output.stopReason).toBe("stop");
		expect(custom).toHaveBeenCalled();
		expect(proxy.forwarded).toEqual([]);
		expect(proxy.tunnels).toEqual([]);
	});
});

async function startResponsesWebSocketOrigin() {
	const server = createHttpServer();
	const { WebSocketServer } = await import("ws");
	const wss = new WebSocketServer({ server, perMessageDeflate: false });
	const states = { upgrades: 0 };
	wss.on("connection", (socket) => {
		states.upgrades++;
		socket.on("message", () => {
			socket.send(
				JSON.stringify({ type: "response.completed", response: { id: "resp_proxy", status: "completed" } }),
			);
		});
	});
	const origin = await listen(server);
	close.push(async () => {
		for (const socket of wss.clients) socket.terminate();
		await new Promise<void>((resolve) => wss.close(() => resolve()));
		await origin.close();
	});
	return { ...origin, states };
}

describe("environment proxy for the Responses WebSocket transport", () => {
	it("tunnels ws through WS_PROXY, bypasses on NO_PROXY, and isolates pooled sockets by proxy", async () => {
		const origin = await startResponsesWebSocketOrigin();
		const proxy = await startHttpProxy();
		const sessionId = "ws-proxy-isolation";
		const model = responsesModel(`${origin.url}/v1`);
		const authority = new URL(origin.url).host;
		const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
		const transports: Array<string | undefined> = [];
		const request = (env: Record<string, string>) =>
			streamOpenAIResponses(model, context, {
				apiKey: "loopback-key",
				sessionId,
				transport: "websocket-cached",
				onTransport: (label) => void transports.push(label),
				env,
			}).result();
		try {
			for (const env of [
				{ WS_PROXY: proxy.url, NO_PROXY: "never.invalid" },
				{ WS_PROXY: proxy.url, NO_PROXY: authority },
				{ WS_PROXY: proxy.url, NO_PROXY: "never.invalid" },
			]) {
				const output = await request(env);
				expect(output.stopReason).toBe("stop");
			}
		} finally {
			closeResponsesWebSocketSessions("openai-responses", sessionId);
			resetResponsesWebSocketDebugStats("openai-responses", sessionId);
		}
		// Proxy, direct (NO_PROXY), then the still-idle proxied socket: two upgrades, one tunnel.
		expect(origin.states.upgrades).toBe(2);
		expect(proxy.tunnels).toEqual([authority]);
		expect(transports).toHaveLength(3);
	});

	it("keeps the direct socket when no proxy is configured", async () => {
		const origin = await startResponsesWebSocketOrigin();
		const sessionId = "ws-no-proxy";
		const output = await streamOpenAIResponses(
			responsesModel(`${origin.url}/v1`),
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
			{ apiKey: "loopback-key", sessionId, transport: "websocket-cached", env: {} },
		).result();
		expect(output.stopReason).toBe("stop");
		expect(origin.states.upgrades).toBe(1);
		closeResponsesWebSocketSessions("openai-responses", sessionId);
		resetResponsesWebSocketDebugStats("openai-responses", sessionId);
	});
});
