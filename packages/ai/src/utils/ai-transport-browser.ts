// Browser replacement for `@xz-dev/ai-transport`, mapped through the `browser` field in
// packages/ai/package.json. Browsers have no Node zlib, environment proxy or Undici
// dispatcher, so compression and proxy routing pass through unchanged; the label and
// WebSocket negotiation helpers stay pure and match the shared package.

const UPLOAD_ENCODING_LABELS: Record<string, string> = {
	zstd: "Zstd",
	gzip: "gzip",
	deflate: "DEFLATE",
	br: "Brotli",
};

/** Append the standard algorithm name only for a known upload encoding. */
export function transportLabel(label: string, encoding: string | undefined): string {
	return encoding && Object.hasOwn(UPLOAD_ENCODING_LABELS, encoding)
		? `${label} ${UPLOAD_ENCODING_LABELS[encoding]}`
		: label;
}

export function createRequestCompressionFetch(
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
	return fetchImpl;
}

export function getRequestCompressionEncoding(_response?: Response): undefined {
	return undefined;
}

export function resolveEnvironmentProxy(): undefined {
	return undefined;
}

export function createWebSocketProxyAgent(): undefined {
	return undefined;
}

export function createEnvironmentProxyFetch(
	fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): typeof globalThis.fetch {
	return fetchImpl;
}

/** Read the accepted extension, not the client's compression offer. */
export function getWebSocketCompressionEncoding(extensions: string | undefined): "deflate" | undefined {
	return extensions?.split(",").some((extension) => extension.trim().split(";", 1)[0] === "permessage-deflate")
		? "deflate"
		: undefined;
}

// A declined extension stays disabled for this target/auth scope until the page unloads.
const declined = new Set<string>();

export async function getWebSocketCompressionPolicy(url: string, headers: ConstructorParameters<typeof Headers>[0]) {
	const effective = new Headers(headers);
	const credentials = ["authorization", "x-api-key", "api-key", "chatgpt-account-id"].map((name) => [
		name,
		effective.get(name),
	]);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`${url}\n${JSON.stringify(credentials)}`),
	);
	const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return {
		perMessageDeflate: declined.has(key)
			? false
			: {
					clientNoContextTakeover: true,
					zlibDeflateOptions: { level: 4 },
				},
		recordNegotiated(extensions: string): void {
			if (!getWebSocketCompressionEncoding(extensions)) {
				declined.add(key);
			}
		},
	};
}
