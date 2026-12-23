import { createEnvironmentProxyFetch, transportLabel } from "@xz-dev/ai-transport";
import { observeRequestDispatch, type RequestPhaseObserver } from "@xz-dev/ai-transport/progress";
import type { StreamOptions } from "../types.ts";
import { createRequestCompressionFetch } from "./request-compression.ts";

type CompressionProbe = NonNullable<Parameters<typeof createRequestCompressionFetch>[1]>;
type HttpOptions = Pick<StreamOptions, "env" | "fetch"> & { onRequestPhase?: RequestPhaseObserver };

/** Only the final sender sees the actual encoding, after any compression probe. */
export function providerFetch(
	options: HttpOptions | undefined,
	transport = "SSE",
	send = options?.fetch ?? globalThis.fetch,
) {
	const notify = options?.onRequestPhase;
	return observeRequestDispatch(
		send,
		notify && ((encoding) => notify("waiting", transportLabel(transport, encoding))),
	);
}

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
