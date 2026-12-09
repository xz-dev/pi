import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BASE_EXTENSION_DEFAULTS, SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function createSettingsDirs(): { agentDir: string; projectDir: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-node-fallback-settings-"));
	temporaryDirectories.push(root);
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(projectDir, ".pi"), { recursive: true });
	return { agentDir, projectDir };
}

describe("SettingsManager extensionNodeFallbackExclude", () => {
	it("keeps the upstream opt-out as the foundation and uses the active defaults layer", () => {
		expect(BASE_EXTENSION_DEFAULTS.extensionNodeFallbackExclude).toEqual(["*"]);
		expect(SettingsManager.inMemory().getExtensionNodeFallbackExclude()).toEqual([
			...SETTINGS_DEFAULTS.extensionNodeFallbackExclude,
		]);
	});

	it("preserves an explicit empty user list", () => {
		expect(SettingsManager.inMemory({ extensionNodeFallbackExclude: [] }).getExtensionNodeFallbackExclude()).toEqual(
			[],
		);
	});

	it("defaults the toolchain to auto and accepts each enum value", () => {
		expect(SettingsManager.inMemory().getExtensionNodeToolchain()).toBe("auto");
		expect(SettingsManager.inMemory({ extensionNodeToolchain: "bundled" }).getExtensionNodeToolchain()).toBe(
			"bundled",
		);
		expect(SettingsManager.inMemory({ extensionNodeToolchain: "system" }).getExtensionNodeToolchain()).toBe("system");
		expect(SettingsManager.inMemory({ extensionNodeToolchain: "off" }).getExtensionNodeToolchain()).toBe("off");
	});

	it("preserves an explicit star opt-out", () => {
		expect(
			SettingsManager.inMemory({ extensionNodeFallbackExclude: ["*"] }).getExtensionNodeFallbackExclude(),
		).toEqual(["*"]);
	});

	it("lets a project list replace the global list without merging", () => {
		const { agentDir, projectDir } = createSettingsDirs();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ extensionNodeFallbackExclude: ["npm:global-pkg", "mcp:index"] }),
		);
		writeFileSync(
			join(projectDir, ".pi", "settings.json"),
			JSON.stringify({ extensionNodeFallbackExclude: ["mcp:docs-search"] }),
		);

		expect(SettingsManager.create(projectDir, agentDir).getExtensionNodeFallbackExclude()).toEqual([
			"mcp:docs-search",
		]);
	});
});
