import { defineConfig, mergeConfig } from "vitest/config";
import { shared } from "./vitest.config.ts";

// The combined ownership integration entry is not part of the standalone
// default include; run it through this product-owned configuration.
export default mergeConfig(
	shared,
	defineConfig({
		test: {
			name: "pi-coding-agent-ownership-integration",
			include: ["test/sdk-process-ownership-long-turn.integration.mjs"],
		},
	}),
);
