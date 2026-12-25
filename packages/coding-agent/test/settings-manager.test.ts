import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../src/core/http-dispatcher.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { type Settings, SettingsManager } from "../src/core/settings-manager.ts";

describe("SettingsManager", () => {
	const testDir = join(process.cwd(), "test-settings-tmp");
	const agentDir = join(testDir, "agent");
	const projectDir = join(testDir, "project");

	beforeEach(() => {
		// Clean up and create fresh directories
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	describe("preserves externally added settings", () => {
		it("should preserve enabledModels when changing thinking level", async () => {
			// Create initial settings file
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					defaultModel: "claude-sonnet",
				}),
			);

			// Create SettingsManager (simulates pi starting up)
			const manager = SettingsManager.create(projectDir, agentDir);

			// Simulate user editing settings.json externally to add enabledModels
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.enabledModels = ["claude-opus-4-5", "gpt-5.2-codex"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes thinking level via Shift+Tab
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// Verify enabledModels is preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.enabledModels).toEqual(["claude-opus-4-5", "gpt-5.2-codex"]);
			expect(savedSettings.defaultThinkingLevel).toBe("high");
			expect(savedSettings.theme).toBe("dark");
			expect(savedSettings.defaultModel).toBe("claude-sonnet");
		});

		it("should preserve custom settings when changing theme", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultModel: "claude-sonnet",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User adds custom settings externally
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.shellPath = "/bin/zsh";
			currentSettings.extensions = ["/path/to/extension.ts"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes theme
			manager.setTheme("light");
			await manager.flush();

			// Verify all settings preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellPath).toBe("/bin/zsh");
			expect(savedSettings.extensions).toEqual(["/path/to/extension.ts"]);
			expect(savedSettings.theme).toBe("light");
		});

		it("should let in-memory changes override file changes for same key", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User externally sets thinking level to "low"
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.defaultThinkingLevel = "low";
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// But then changes it via UI to "high"
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// In-memory change should win
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.defaultThinkingLevel).toBe("high");
		});
	});

	describe("deviceId", () => {
		it("creates one global device ID and reuses it in later processes", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ deviceId: "project-device" }));
			const first = SettingsManager.create(projectDir, agentDir);

			const deviceId = first.getOrCreateDeviceId();
			await first.flush();

			expect(deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
			expect(first.getOrCreateDeviceId()).toBe(deviceId);
			expect(SettingsManager.create(projectDir, agentDir).getOrCreateDeviceId()).toBe(deviceId);
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ theme: "dark", deviceId });
		});
	});

	describe("radiusIntroShown", () => {
		it("is recorded in global settings and resets when the key is removed", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getRadiusIntroShown()).toBe(false);

			manager.setRadiusIntroShown();
			await manager.flush();

			expect(manager.getRadiusIntroShown()).toBe(true);
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ theme: "dark", radiusIntroShown: true });
			expect(SettingsManager.create(projectDir, agentDir).getRadiusIntroShown()).toBe(true);

			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			expect(SettingsManager.create(projectDir, agentDir).getRadiusIntroShown()).toBe(false);
		});
	});

	describe("packages migration", () => {
		it("should keep local-only extensions in extensions array", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					extensions: ["/local/ext.ts", "./relative/ext.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPackages()).toEqual([]);
			expect(manager.getExtensionPaths()).toEqual(["/local/ext.ts", "./relative/ext.ts"]);
		});

		it("should handle packages with filtering objects", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					packages: [
						"npm:simple-pkg",
						{
							source: "npm:shitty-extensions",
							extensions: ["extensions/oracle.ts"],
							skills: [],
						},
					],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			const packages = manager.getPackages();
			expect(packages).toHaveLength(2);
			expect(packages[0]).toBe("npm:simple-pkg");
			expect(packages[1]).toEqual({
				source: "npm:shitty-extensions",
				extensions: ["extensions/oracle.ts"],
				skills: [],
			});
		});
	});

	describe("notices", () => {
		it("fills in defaults for unset notices", () => {
			const manager = SettingsManager.inMemory({ notices: { cacheMisses: true } });

			expect(manager.getNotices()).toEqual({ ...SETTINGS_DEFAULTS.notices, cacheMisses: true });
		});

		it("migrates showCacheMissNotices to every notice and drops it on save", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ showCacheMissNotices: false }));

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getNotices()).toEqual({
				cacheMisses: false,
				cacheWarming: false,
				compactionCosts: false,
				reasoningDrops: false,
			});

			manager.setNotice("reasoningDrops", true);
			await manager.flush();

			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({
				notices: { cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: true },
			});
		});

		it("writes only the toggled notice to global settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ notices: { cacheMisses: false } }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setNotice("cacheWarming", false);
			await manager.flush();

			// Neither the project value nor the defaults of the other notices end up in global settings.
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ notices: { cacheWarming: false } });
			expect(manager.getNotices()).toEqual({
				...SETTINGS_DEFAULTS.notices,
				cacheMisses: false,
				cacheWarming: false,
			});
		});

		it("keeps notices already set over the legacy setting", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ showCacheMissNotices: true, notices: { cacheWarming: false } }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getNotices()).toEqual({
				cacheMisses: true,
				cacheWarming: false,
				compactionCosts: true,
				reasoningDrops: true,
			});
		});
	});

	describe("reload", () => {
		it("should reload global settings from disk", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					extensions: ["/before.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "light",
					extensions: ["/after.ts"],
					defaultModel: "claude-sonnet",
				}),
			);

			await manager.reload();

			expect(manager.getTheme()).toBe("light");
			expect(manager.getExtensionPaths()).toEqual(["/after.ts"]);
			expect(manager.getDefaultModel()).toBe("claude-sonnet");
		});

		it("should keep previous settings and report the file path when the file is invalid", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(settingsPath, "{ invalid json");
			await manager.reload();

			expect(manager.getTheme()).toBe("dark");
			expect(manager.drainErrors()).toMatchObject([{ scope: "global", path: settingsPath }]);
		});
	});

	describe("theme setting", () => {
		it("stores slash-separated automatic theme settings separately from fixed theme names", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "light/dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTheme()).toBeUndefined();
			expect(manager.getThemeSetting()).toBe("light/dark");

			manager.setTheme("solarized-light/tokyo-night");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.theme).toBe("solarized-light/tokyo-night");
		});
	});

	describe("error tracking", () => {
		it("should collect and clear load errors via drainErrors", () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			const projectSettingsPath = join(projectDir, ".pi", "settings.json");
			writeFileSync(globalSettingsPath, "{ invalid global json");
			writeFileSync(projectSettingsPath, "{ invalid project json");

			const manager = SettingsManager.create(projectDir, agentDir);
			const errors = manager.drainErrors();

			expect(errors).toHaveLength(2);
			expect(errors).toMatchObject([
				{ scope: "global", path: globalSettingsPath },
				{ scope: "project", path: projectSettingsPath },
			]);
			expect(manager.drainErrors()).toEqual([]);
		});
	});

	describe("project trust", () => {
		it("should skip project settings when project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ theme: "project" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.isProjectTrusted()).toBe(false);
			expect(manager.getTheme()).toBe("global");
			expect(manager.getProjectSettings()).toEqual({});
		});

		it("should reload project settings after trust changes to true", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ theme: "project" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			manager.setProjectTrusted(true);

			expect(manager.isProjectTrusted()).toBe(true);
			expect(manager.getTheme()).toBe("project");
		});

		it("updates background tool policy when project trust changes", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ backgroundToolCalls: { global_tool: { detachAfterSeconds: 11 } } }),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ backgroundToolCalls: { project_tool: { detachAfterSeconds: 22 } } }),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: { global_tool: { detachAfterSeconds: 11 } },
			});

			manager.setProjectTrusted(true);
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: {
					global_tool: { detachAfterSeconds: 11 },
					project_tool: { detachAfterSeconds: 22 },
				},
			});

			manager.setProjectTrusted(false);
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: { global_tool: { detachAfterSeconds: 11 } },
			});
		});

		it("disables background tool policy on first load when project rules are invalid", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ backgroundToolCalls: { global_tool: { detachAfterSeconds: 11 } } }),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ backgroundToolCalls: { project_tool: { detachAfterSeconds: 0 } } }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });
			expect(manager.drainErrors()).toMatchObject([
				{ scope: "project", error: { message: expect.stringContaining("backgroundToolCalls.project_tool") } },
			]);
		});

		it("should fail project settings writes when project is not trusted", async () => {
			const projectSettingsPath = join(projectDir, ".pi", "settings.json");
			writeFileSync(projectSettingsPath, JSON.stringify({ packages: ["npm:existing"] }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(() => manager.setProjectPackages(["npm:new"])).toThrow(
				"Project is not trusted; refusing to write project settings",
			);
			await manager.flush();

			expect(manager.getProjectSettings()).toEqual({});
			expect(JSON.parse(readFileSync(projectSettingsPath, "utf-8"))).toEqual({ packages: ["npm:existing"] });
		});

		it("should read default project trust from global settings only", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("always");
		});

		it("should default invalid project trust settings to ask", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "sometimes" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("ask");
		});
	});

	describe("project settings directory creation", () => {
		it("should not create .pi folder when only reading project settings", () => {
			// Create agent dir with global settings, but NO .pi folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .pi folder that beforeEach created
			rmSync(join(projectDir, ".pi"), { recursive: true });

			// Create SettingsManager (reads both global and project settings)
			const manager = SettingsManager.create(projectDir, agentDir);

			// .pi folder should NOT have been created just from reading
			expect(existsSync(join(projectDir, ".pi"))).toBe(false);

			// Settings should still be loaded from global
			expect(manager.getTheme()).toBe("dark");
		});

		it("should create .pi folder when writing project settings", async () => {
			// Create agent dir with global settings, but NO .pi folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .pi folder that beforeEach created
			rmSync(join(projectDir, ".pi"), { recursive: true });

			const manager = SettingsManager.create(projectDir, agentDir);

			// .pi folder should NOT exist yet
			expect(existsSync(join(projectDir, ".pi"))).toBe(false);

			// Write a project-specific setting
			manager.setProjectPackages([{ source: "npm:test-pkg" }]);
			await manager.flush();

			// Now .pi folder should exist
			expect(existsSync(join(projectDir, ".pi"))).toBe(true);

			// And settings file should be created
			expect(existsSync(join(projectDir, ".pi", "settings.json"))).toBe(true);
		});
	});

	describe("terminal capability overrides", () => {
		it("enables progress and lets the user disable clearing without disabling progress", () => {
			const defaults = SettingsManager.inMemory();
			expect(defaults.getClearOnShrink()).toBe(true);
			expect(defaults.getShowTerminalProgress()).toBe(true);
			const custom = SettingsManager.inMemory({ terminal: { clearOnShrink: false } });
			expect(custom.getClearOnShrink()).toBe(false);
			expect(custom.getShowTerminalProgress()).toBe(true);
		});

		it("maps explicit values and omits auto values", () => {
			const getOverrides = (terminal: NonNullable<Settings["terminal"]>) =>
				SettingsManager.inMemory({ terminal }).getTerminalCapabilityOverrides();

			expect(getOverrides({ images: false, trueColor: false, hyperlinks: false })).toEqual({
				images: null,
				trueColor: false,
				hyperlinks: false,
			});
			expect(getOverrides({ images: "kitty", trueColor: true, hyperlinks: true })).toEqual({
				images: "kitty",
				trueColor: true,
				hyperlinks: true,
			});
			expect(getOverrides({ images: "auto", trueColor: "auto", hyperlinks: "auto" })).toEqual({});
		});
	});

	describe("retry settings", () => {
		it("defaults and overrides agent retry delay cap", () => {
			expect(SettingsManager.inMemory().getRetrySettings()).toEqual({
				enabled: true,
				maxRetries: 9,
				baseDelayMs: 2000,
				maxAgentDelayMs: 60000,
				nonRetryableErrorPatterns: SETTINGS_DEFAULTS.retry.nonRetryableErrorPatterns,
			});
			expect(
				SettingsManager.inMemory({
					retry: { enabled: true, maxRetries: 10, baseDelayMs: 500, maxAgentDelayMs: 5000 },
				}).getRetrySettings(),
			).toEqual({
				enabled: true,
				maxRetries: 10,
				baseDelayMs: 500,
				maxAgentDelayMs: 5000,
				nonRetryableErrorPatterns: SETTINGS_DEFAULTS.retry.nonRetryableErrorPatterns,
			});
		});
	});

	describe("collapseExpandedInput", () => {
		it("defaults to true", () => {
			expect(SettingsManager.create(projectDir, agentDir).getCollapseExpandedInput()).toBe(true);
		});

		it("applies trusted project settings over user settings, but not untrusted ones", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ collapseExpandedInput: true }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ collapseExpandedInput: false }));

			expect(SettingsManager.create(projectDir, agentDir).getCollapseExpandedInput()).toBe(false);
			expect(
				SettingsManager.create(projectDir, agentDir, { projectTrusted: false }).getCollapseExpandedInput(),
			).toBe(true);
		});

		it("persists the user setting", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setCollapseExpandedInput(false);
			await manager.flush();
			expect(manager.getCollapseExpandedInput()).toBe(false);
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).collapseExpandedInput).toBe(false);
		});
	});

	describe("httpIdleTimeoutMs", () => {
		it("should default to 5 minutes", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		});

		it("should use merged global and project settings", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 300000 }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getHttpIdleTimeoutMs()).toBe(0);
		});

		it("should reject invalid timeout values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: -1 }));
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(() => manager.getHttpIdleTimeoutMs()).toThrow("Invalid httpIdleTimeoutMs setting");
		});
	});

	describe("models.refreshTimeoutMs", () => {
		it("defaults to 60s, treats negative as disabled and 0 as immediate", () => {
			expect(SettingsManager.inMemory().getModelRefreshTimeoutMs()).toBe(60_000);
			expect(
				SettingsManager.inMemory({ models: { refreshTimeoutMs: -1 } }).getModelRefreshTimeoutMs(),
			).toBeUndefined();
			expect(SettingsManager.inMemory({ models: { refreshTimeoutMs: 0 } }).getModelRefreshTimeoutMs()).toBe(0);
			expect(SettingsManager.inMemory({ models: { refreshTimeoutMs: 1500.7 } }).getModelRefreshTimeoutMs()).toBe(
				1500,
			);
		});
	});

	describe("cacheWarming", () => {
		it("defaults to idle and ignores project settings", () => {
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");

			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ cacheWarming: "streaming" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "streaming" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("streaming");

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "bogus" }));
			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("idle");
		});

		it("persists the mode globally", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setCacheWarmingMode("off");
			await manager.flush();

			expect(SettingsManager.create(projectDir, agentDir).getCacheWarmingMode()).toBe("off");
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({ cacheWarming: "off" });
		});
	});

	describe("slow hook thresholds", () => {
		it("defaults both kinds to -1 (disabled) and reads each kind independently", () => {
			const defaults = SettingsManager.inMemory();
			expect(defaults.getSlowHookThresholdMs("sync")).toBe(-1);
			expect(defaults.getSlowHookThresholdMs("async")).toBe(-1);
			const manager = SettingsManager.inMemory({ slowSyncHookThresholdMs: 100, slowAsyncHookThresholdMs: 0 });
			expect(manager.getSlowHookThresholdMs("sync")).toBe(100);
			expect(manager.getSlowHookThresholdMs("async")).toBe(0);
		});

		it("keeps negative values as disabled, falls back to -1 for invalid thresholds, and ignores the legacy key", () => {
			expect(SettingsManager.inMemory({ slowSyncHookThresholdMs: -1 }).getSlowHookThresholdMs("sync")).toBe(-1);
			expect(
				SettingsManager.inMemory({
					slowAsyncHookThresholdMs: "bogus" as unknown as number,
				}).getSlowHookThresholdMs("async"),
			).toBe(-1);
			const legacy = SettingsManager.inMemory({ slowHookThresholdMs: 100 } as Settings);
			expect(legacy.getSlowHookThresholdMs("sync")).toBe(-1);
			expect(legacy.getSlowHookThresholdMs("async")).toBe(-1);
		});
	});

	describe("externalEditor", () => {
		const originalVisual = process.env.VISUAL;
		const originalEditor = process.env.EDITOR;
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

		function setEditorEnv(visual?: string, editor?: string): void {
			if (visual === undefined) delete process.env.VISUAL;
			else process.env.VISUAL = visual;
			if (editor === undefined) delete process.env.EDITOR;
			else process.env.EDITOR = editor;
		}

		afterEach(() => {
			setEditorEnv(originalVisual, originalEditor);
			if (originalPlatform) {
				Object.defineProperty(process, "platform", originalPlatform);
			}
		});

		it("should resolve editor commands by precedence", () => {
			setEditorEnv("vim", "nano");
			expect(SettingsManager.inMemory({ externalEditor: "code --wait" }).getExternalEditorCommand()).toBe(
				"code --wait",
			);
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("vim");

			setEditorEnv(undefined, "emacs");
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("emacs");
		});

		it("should fall back to platform defaults", () => {
			setEditorEnv();
			Object.defineProperty(process, "platform", { value: "win32" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("notepad");

			Object.defineProperty(process, "platform", { value: "darwin" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");

			Object.defineProperty(process, "platform", { value: "linux" });
			expect(SettingsManager.inMemory().getExternalEditorCommand()).toBe("nano");
		});
	});

	describe("TUI mode", () => {
		it("defaults to fullscreen and persists regular mode", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");

			manager.setTuiMode("regular");
			await manager.flush();

			expect(manager.getTuiMode()).toBe("regular");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.tuiMode).toBe("regular");
		});

		it("falls back to fullscreen for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode: "other" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");
		});

		it("does not recognize the old uiMode setting", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ uiMode: "regular" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("fullscreen");
		});
	});

	it("validates and persists fullscreen settings", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenExitOutput()).toBe("transcript");
		expect(manager.getFullscreenScrollbar()).toBe("auto");
		expect(manager.getFullscreenCopyOnSelect()).toBe(true);

		manager.setFullscreenExitOutput("resume-hint");
		manager.setFullscreenScrollbar("hidden");
		manager.setFullscreenCopyOnSelect(false);
		await manager.flush();
		const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
		expect(savedSettings.fullscreenExitOutput).toBe("resume-hint");
		expect(savedSettings.fullscreenScrollbar).toBe("hidden");
		expect(savedSettings.fullscreenCopyOnSelect).toBe(false);

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ fullscreenExitOutput: "nothing", fullscreenScrollbar: "sometimes" }),
		);
		const reloadedManager = SettingsManager.create(projectDir, agentDir);
		expect(reloadedManager.getFullscreenExitOutput()).toBe("transcript");
		expect(reloadedManager.getFullscreenScrollbar()).toBe("auto");
		expect(reloadedManager.getFullscreenCopyOnSelect()).toBe(true);
	});

	// #9758: wheel scrolling defaults to auto, persists line counts, and ignores invalid values.
	it("persists fullscreen wheel scroll lines", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenWheelScrollLines()).toBe("auto");

		manager.setFullscreenWheelScrollLines(3);
		await manager.flush();
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).fullscreenWheelScrollLines).toBe(3);

		for (const [value, expected] of [
			[7.9, 7],
			[0, 1],
			[1000, 100],
			["fast", "auto"],
			[null, "auto"],
		] as const) {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ fullscreenWheelScrollLines: value }));
			expect(SettingsManager.create(projectDir, agentDir).getFullscreenWheelScrollLines()).toBe(expected);
		}
	});

	describe("outputPad", () => {
		it("should default to 1 and persist binary values", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);

			manager.setOutputPad(0);
			await manager.flush();

			expect(manager.getOutputPad()).toBe(0);
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.outputPad).toBe(0);
		});

		it("should treat unsupported outputPad values as default padding", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ outputPad: 2 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getOutputPad()).toBe(1);
		});
	});

	describe("markdown.mermaid", () => {
		it("defaults to streaming and persists rendering modes", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getMermaidRenderingMode()).toBe("streaming");

			manager.setMermaidRenderingMode("final");
			await manager.flush();

			expect(manager.getMermaidRenderingMode()).toBe("final");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.markdown.mermaid).toBe("final");
		});

		it("falls back to streaming for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ markdown: { mermaid: "sometimes" } }));

			expect(SettingsManager.create(projectDir, agentDir).getMermaidRenderingMode()).toBe("streaming");
		});
	});

	describe("shellCommandPrefix", () => {
		it("should load shellCommandPrefix from settings", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBe("shopt -s expand_aliases");
		});

		it("should return undefined when shellCommandPrefix is not set", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBeUndefined();
		});

		it("should preserve shellCommandPrefix when saving unrelated settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setTheme("light");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellCommandPrefix).toBe("shopt -s expand_aliases");
			expect(savedSettings.theme).toBe("light");
		});
	});

	describe("defaultTools", () => {
		it("loads global defaults and lets project settings replace them", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "bash"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["read", "bash"]);

			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["grep"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual(["grep"]);
		});

		it("preserves an empty tool list", () => {
			expect(SettingsManager.inMemory({ defaultTools: [] }).getDefaultTools()).toEqual([]);
			expect(SettingsManager.inMemory().getDefaultTools()).toBeUndefined();
		});

		it("applies +name and -name to the default selection", () => {
			expect(SettingsManager.inMemory({ defaultTools: ["+codemode", "-write"] }).getDefaultTools()).toEqual([
				"read",
				"bash",
				"edit",
				"codemode",
			]);
			expect(SettingsManager.inMemory({ defaultTools: ["read", "+grep", "+read"] }).getDefaultTools()).toEqual([
				"read",
				"grep",
			]);
		});

		it("layers project modifiers on top of the global selection", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultTools: ["read", "bash", "+codemode"] }),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ defaultTools: ["-codemode", "+tool_search"] }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search"]);

			manager.applyOverrides({ defaultTools: ["+codemode"] });
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search", "codemode"]);
		});

		it("applies project modifiers to the built-in defaults without a global setting", () => {
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));

			expect(SettingsManager.create(projectDir, agentDir).getDefaultTools()).toEqual([
				"read",
				"bash",
				"edit",
				"write",
				"codemode",
			]);
		});
	});

	describe("backgroundToolCalls overrides", () => {
		it("applies valid SDK overrides to effective policy", () => {
			const manager = SettingsManager.inMemory({
				backgroundToolCalls: { existing: { detachAfterSeconds: 7 } },
			});

			manager.applyOverrides({ backgroundToolCalls: { added: {} } });

			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: {
					existing: { detachAfterSeconds: 7 },
					added: {},
				},
			});
		});

		it("replaces an existing per-tool rule entry when overridden with an empty object", () => {
			const manager = SettingsManager.inMemory({
				backgroundToolCalls: { existing: { detachAfterSeconds: 7 } },
			});

			manager.applyOverrides({ backgroundToolCalls: { existing: {} } });

			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: { existing: {} },
			});
		});

		it("diagnoses invalid SDK overrides and keeps the last valid effective policy", () => {
			const manager = SettingsManager.inMemory({
				backgroundToolCalls: { existing: { detachAfterSeconds: 7 } },
			});

			expect(() =>
				manager.applyOverrides({ backgroundToolCalls: { added: { detachAfterSeconds: 0 } } }),
			).not.toThrow();
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: { existing: { detachAfterSeconds: 7 } },
			});
			expect(manager.drainErrors()).toMatchObject([
				{ scope: "global", error: { message: expect.stringContaining("backgroundToolCalls.added") } },
			]);
		});
	});

	describe("background tool policy", () => {
		it("treats missing settings and an empty denylist as the same denylist default", () => {
			const unset = SettingsManager.inMemory().getBackgroundToolPolicy();
			expect(unset).toEqual({ kind: "policy", allowlistMode: false, disabledNames: [], rules: {} });
			expect(SettingsManager.inMemory({ disabledBackgroundToolCalls: [] }).getBackgroundToolPolicy()).toEqual(unset);
		});

		it("keeps denylist mode when only backgroundToolCalls is set", () => {
			expect(SettingsManager.inMemory({ backgroundToolCalls: {} }).getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: {},
			});
			expect(
				SettingsManager.inMemory({
					backgroundToolCalls: { shell: { detachAfterSeconds: 900 } },
				}).getBackgroundToolPolicy(),
			).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: { shell: { detachAfterSeconds: 900 } },
			});
		});

		it("allows explicit false mode to coexist with both disabledBackgroundToolCalls and backgroundToolCalls", () => {
			const manager = SettingsManager.inMemory({
				backgroundToolAllowlistMode: false,
				disabledBackgroundToolCalls: ["report"],
				backgroundToolCalls: { shell: { detachAfterSeconds: 900 } },
			});

			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["report"],
				rules: { shell: { detachAfterSeconds: 900 } },
			});
			expect(manager.drainErrors()).toEqual([]);

			const emptyLists = SettingsManager.inMemory({
				backgroundToolAllowlistMode: false,
				disabledBackgroundToolCalls: [],
				backgroundToolCalls: {},
			});
			expect(emptyLists.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: {},
			});
			expect(emptyLists.drainErrors()).toEqual([]);
		});

		it("preserves global allowlist mode when project omits backgroundToolAllowlistMode and overrides on explicit false", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ backgroundToolAllowlistMode: true }));
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({
					disabledBackgroundToolCalls: ["bash"],
					backgroundToolCalls: { shell: { detachAfterSeconds: 900 } },
				}),
			);
			const preserved = SettingsManager.create(projectDir, agentDir);
			expect(preserved.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: true,
				disabledNames: ["bash"],
				rules: { shell: { detachAfterSeconds: 900 } },
			});
			expect(preserved.drainErrors()).toEqual([]);

			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({
					backgroundToolAllowlistMode: false,
					disabledBackgroundToolCalls: ["report"],
				}),
			);
			const overridden = SettingsManager.create(projectDir, agentDir);
			expect(overridden.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["report"],
				rules: {},
			});
			expect(overridden.drainErrors()).toEqual([]);
		});

		it("carries exact denylist names", () => {
			expect(
				SettingsManager.inMemory({ disabledBackgroundToolCalls: ["bash", "report"] }).getBackgroundToolPolicy(),
			).toEqual({ kind: "policy", allowlistMode: false, disabledNames: ["bash", "report"], rules: {} });
		});

		it("preserves both denylist layers when an unrelated setting is overridden", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ disabledBackgroundToolCalls: ["report"] }));
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ disabledBackgroundToolCalls: ["deploy"] }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);
			manager.applyOverrides({ theme: "light" });
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["report", "deploy"],
				rules: {},
			});
		});

		it("preserves a foreground-only name when an unrelated setting is overridden", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ disabledBackgroundToolCalls: ["deploy"] }));
			const manager = SettingsManager.create(projectDir, agentDir);
			manager.applyOverrides({ theme: "light" });
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["deploy"],
				rules: {},
			});
		});

		it("treats an unreadable settings file as unavailable policy instead of the open default", async () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ disabledBackgroundToolCalls: ["deploy"] }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["deploy"],
				rules: {},
			});
			manager.drainErrors();

			writeFileSync(join(agentDir, "settings.json"), "{ invalid json");
			const corrupt = SettingsManager.create(projectDir, agentDir);
			expect(corrupt.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });
			corrupt.applyOverrides({ theme: "light" });
			expect(corrupt.getTheme()).toBe("light");
			expect(corrupt.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });
			corrupt.applyOverrides({ disabledBackgroundToolCalls: [] });
			expect(corrupt.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });

			await manager.reload();
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["deploy"],
				rules: {},
			});
		});

		it("does not treat a missing or untrusted project file as unavailable", () => {
			rmSync(join(projectDir, ".pi"), { recursive: true });
			expect(SettingsManager.create(projectDir, agentDir).getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: [],
				rules: {},
			});

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			mkdirSync(join(projectDir, ".pi"), { recursive: true });
			writeFileSync(join(projectDir, ".pi", "settings.json"), "{ invalid json");
			expect(
				SettingsManager.create(projectDir, agentDir, { projectTrusted: false }).getBackgroundToolPolicy(),
			).toEqual({ kind: "policy", allowlistMode: false, disabledNames: [], rules: {} });
		});

		it("does not open background execution when a coexisting timing rule is malformed", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ disabledBackgroundToolCalls: [] }));
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({ backgroundToolCalls: { report: { detachAfterSeconds: 0 } } }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });
		});

		it("unions denylist names and replaces per-tool timing entries across layers", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					disabledBackgroundToolCalls: ["bash"],
					backgroundToolCalls: {
						shell: { detachAfterSeconds: 900 },
						other: { detachAfterSeconds: 300 },
					},
				}),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({
					disabledBackgroundToolCalls: ["report", "bash"],
					backgroundToolCalls: {
						shell: {},
					},
				}),
			);

			expect(SettingsManager.create(projectDir, agentDir).getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["bash", "report"],
				rules: {
					shell: {},
					other: { detachAfterSeconds: 300 },
				},
			});
		});

		it("rejects non-boolean backgroundToolAllowlistMode on first load and preserves last valid policy on reload", async () => {
			const invalid = SettingsManager.inMemory({
				backgroundToolAllowlistMode: "true" as unknown as boolean,
			});
			expect(invalid.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });
			expect(invalid.drainErrors()).toMatchObject([
				{ scope: "global", error: { message: expect.stringContaining("backgroundToolAllowlistMode") } },
			]);

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ backgroundToolAllowlistMode: true }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: true,
				disabledNames: [],
				rules: {},
			});
			manager.drainErrors();

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ backgroundToolAllowlistMode: "false" }));
			await manager.reload();
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: true,
				disabledNames: [],
				rules: {},
			});
			expect(manager.drainErrors()).toMatchObject([
				{ scope: "global", error: { message: expect.stringContaining("backgroundToolAllowlistMode") } },
			]);
		});

		it("does not open background execution for invalid first-load denylist settings", () => {
			const manager = SettingsManager.inMemory({
				disabledBackgroundToolCalls: "bash" as unknown as string[],
			});

			expect(manager.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });
			expect(manager.drainErrors()).toMatchObject([
				{ scope: "global", error: { message: expect.stringContaining("disabledBackgroundToolCalls") } },
			]);
		});

		it("rejects non-string denylist entries", () => {
			const manager = SettingsManager.inMemory({
				disabledBackgroundToolCalls: [42] as unknown as string[],
			});

			expect(manager.getBackgroundToolPolicy()).toEqual({ kind: "disabled" });
			expect(manager.drainErrors()).toMatchObject([
				{ scope: "global", error: { message: expect.stringContaining("disabledBackgroundToolCalls[0]") } },
			]);
		});

		it("keeps the last valid denylist when a reload breaks the value", async () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ disabledBackgroundToolCalls: ["bash"] }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["bash"],
				rules: {},
			});
			manager.drainErrors();

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ disabledBackgroundToolCalls: [""] }));
			await manager.reload();

			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["bash"],
				rules: {},
			});
			expect(manager.drainErrors()).toMatchObject([
				{ scope: "global", error: { message: expect.stringContaining("disabledBackgroundToolCalls[0]") } },
			]);
		});

		it("allows SDK overrides combining backgroundToolCalls and disabledBackgroundToolCalls", () => {
			const manager = SettingsManager.inMemory({
				disabledBackgroundToolCalls: ["bash"],
			});

			manager.applyOverrides({ backgroundToolCalls: { shell: { detachAfterSeconds: 900 } } });

			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: false,
				disabledNames: ["bash"],
				rules: { shell: { detachAfterSeconds: 900 } },
			});
			expect(manager.drainErrors()).toEqual([]);
		});

		it("rejects non-boolean SDK overrides for backgroundToolAllowlistMode", () => {
			const manager = SettingsManager.inMemory({
				backgroundToolAllowlistMode: true,
			});

			manager.applyOverrides({ backgroundToolAllowlistMode: null as unknown as boolean });

			expect(manager.getBackgroundToolPolicy()).toEqual({
				kind: "policy",
				allowlistMode: true,
				disabledNames: [],
				rules: {},
			});
			expect(manager.drainErrors()).toMatchObject([
				{ scope: "global", error: { message: expect.stringContaining("backgroundToolAllowlistMode") } },
			]);
		});
	});

	describe("getSessionDir", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBeUndefined();
		});

		it("should return global sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/tmp/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("/tmp/sessions");
		});

		it("should return project sessionDir, overriding global", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/global/sessions" }));
			writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ sessionDir: "./sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("./sessions");
		});

		it("should expand ~ in sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe(join(homedir(), "sessions"));
		});
	});

	describe("getShellPath", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("should return an absolute shellPath unchanged", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "/bin/zsh" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe("/bin/zsh");
		});

		it("should expand ~ in shellPath", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ shellPath: "~/.local/bin/agent-shell-sandbox" }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(join(homedir(), ".local/bin/agent-shell-sandbox"));
		});

		it("should expand a bare ~ in shellPath", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "~" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getShellPath()).toBe(homedir());
		});
	});

	describe("getRetrySettings", () => {
		it("preserves distribution patterns when overriding a sibling field and clears them for an explicit empty list", () => {
			const withOverride = SettingsManager.inMemory({ retry: { maxRetries: 2 } }).getRetrySettings();
			const withoutPatterns = SettingsManager.inMemory({
				retry: { nonRetryableErrorPatterns: [] },
			}).getRetrySettings();
			const message = {
				role: "assistant",
				content: [],
				api: "openai-completions",
				provider: "openai",
				model: "test-model",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				timestamp: 0,
				errorMessage: "429: 使用上限",
			} satisfies Parameters<typeof isRetryableAssistantError>[0];
			expect(withOverride.maxRetries).toBe(2);
			expect(isRetryableAssistantError(message, withOverride)).toBe(false);
			expect(withoutPatterns.maxRetries).toBe(9);
			expect(isRetryableAssistantError(message, withoutPatterns)).toBe(true);
			expect(
				isRetryableAssistantError({ ...message, errorMessage: "429: insufficient_quota" }, withoutPatterns),
			).toBe(false);
		});

		it("omits empty or invalid nonRetryableErrorPatterns", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					retry: {
						nonRetryableErrorPatterns: ["  ", "", 1, null],
					},
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getRetrySettings()).toEqual({
				enabled: true,
				maxRetries: 9,
				baseDelayMs: 2000,
				maxAgentDelayMs: 60000,
			});
		});

		it("returns trimmed nonRetryableErrorPatterns", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					retry: {
						maxRetries: 10,
						nonRetryableErrorPatterns: [" quota threshold ", "", "reset after"],
					},
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getRetrySettings()).toEqual({
				enabled: true,
				maxRetries: 10,
				baseDelayMs: 2000,
				maxAgentDelayMs: 60000,
				nonRetryableErrorPatterns: ["quota threshold", "reset after"],
			});
		});
	});
});
