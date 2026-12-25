import { transportLabel } from "@xz-dev/ai-transport/transport-label";
import { observeRequestDispatch, type RequestPhaseObserver } from "@xz-dev/ai-transport/progress";
import type { StreamOptions } from "../types.ts";

export type HttpOptions = Pick<StreamOptions, "env" | "fetch"> & { onRequestPhase?: RequestPhaseObserver };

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
