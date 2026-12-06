import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";

const CONTEXT_MODE_EXCLUDE_TOOLS = ["web_search", "fetch_content", "get_search_content", "source_check"];

describe("distribution settings", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	let settingsPath: string;
	let projectSettingsPath: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-distribution-settings-"));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		settingsPath = join(agentDir, "settings.json");
		projectSettingsPath = join(cwd, ".pi", "settings.json");
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function writeGlobalSettings(settings: unknown) {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(settingsPath, JSON.stringify(settings));
	}

	function writeProjectSettings(settings: unknown) {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(projectSettingsPath, JSON.stringify(settings));
	}

	it("exposes the context-mode default only through the distribution boundary", () => {
		expect(SettingsManager.create(cwd, agentDir).getSettings()).not.toHaveProperty("contextMode");

		const manager = SettingsManager.createForDistribution(cwd, agentDir);
		expect(manager.getSettings()).toMatchObject({ contextMode: { excludeTools: CONTEXT_MODE_EXCLUDE_TOOLS } });
		expect(manager.getGlobalSettings()).not.toHaveProperty("contextMode");
		expect(existsSync(settingsPath)).toBe(false);
	});

	it("does not write the distribution default into settings files", async () => {
		const manager = SettingsManager.createForDistribution(cwd, agentDir);
		manager.setTheme("light");
		manager.setProjectPackages(["npm:test-pkg"]);
		await manager.flush();

		expect(manager.getSettings()).toMatchObject({ contextMode: { excludeTools: CONTEXT_MODE_EXCLUDE_TOOLS } });
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ theme: "light" });
		expect(JSON.parse(readFileSync(projectSettingsPath, "utf8"))).toEqual({ packages: ["npm:test-pkg"] });
	});

	it("lets personal settings replace the default with an empty list", () => {
		writeGlobalSettings({ contextMode: { excludeTools: [], customDirectory: "personal" } });

		expect(SettingsManager.createForDistribution(cwd, agentDir).getSettings()).toMatchObject({
			contextMode: { excludeTools: [], customDirectory: "personal" },
		});
	});

	it("lets project settings override personal settings, including an empty list", () => {
		writeGlobalSettings({ contextMode: { excludeTools: ["user-tool"] } });
		writeProjectSettings({ contextMode: { excludeTools: [], customDirectory: "project" } });

		expect(SettingsManager.createForDistribution(cwd, agentDir).getSettings()).toMatchObject({
			contextMode: { excludeTools: [], customDirectory: "project" },
		});
	});
});
