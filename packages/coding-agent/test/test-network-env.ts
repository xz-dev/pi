import { onTestFinished, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";

/** Enable network code paths for tests that replace external I/O with local fixtures or mocks. */
export function allowNetwork(): void {
	vi.stubEnv("PI_OFFLINE", undefined);
	// In-process CLI tests should only resolve packages that their fixtures declare.
	const create = vi
		.spyOn(SettingsManager, "createForDistribution")
		.mockImplementation((cwd, agentDir, options) => SettingsManager.create(cwd, agentDir, options));
	onTestFinished(() => {
		create.mockRestore();
	});
}
