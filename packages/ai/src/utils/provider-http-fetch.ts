import { createEnvironmentProxyFetch } from "@xz-dev/ai-transport";
import { type HttpOptions, providerFetch } from "./http-progress.ts";
import { createRequestCompressionFetch } from "./request-compression.ts";

type CompressionProbe = NonNullable<Parameters<typeof createRequestCompressionFetch>[1]>;

/** Except for Codex, caller-supplied fetch implementations expect uncompressed JSON. */
export function createProviderCompressionFetch(
	options: HttpOptions | undefined,
	onProbe: CompressionProbe,
	customFetch: "plain" | "compressed" = "plain",
): typeof globalThis.fetch {
	if (options?.fetch && customFetch === "plain") return providerFetch(options);
	const send = createEnvironmentProxyFetch(options?.fetch, options?.env);
	return createRequestCompressionFetch(providerFetch(options, "SSE", send), onProbe);
}
