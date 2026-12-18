import { createEnvironmentProxyFetch } from "@xz-dev/ai-transport";
import type { ProviderEnv } from "../types.ts";
import { createRequestCompressionFetch } from "./request-compression.ts";

type CompressionProbe = NonNullable<Parameters<typeof createRequestCompressionFetch>[1]>;

/**
 * Compose the shared environment proxy under the request compressor: the proxy
 * carries the compressed body, and a caller-supplied fetch stays the final sender.
 */
export function createProviderCompressionFetch(
	fetchImpl: typeof globalThis.fetch | undefined,
	env: ProviderEnv | undefined,
	onProbe?: CompressionProbe,
): typeof globalThis.fetch {
	return createRequestCompressionFetch(createEnvironmentProxyFetch(fetchImpl, env), onProbe);
}
