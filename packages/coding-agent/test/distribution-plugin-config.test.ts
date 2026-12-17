import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ensureTokenEconomizerConfig,
	formatTokenEconomizerConfigNotice,
	OPENAI_API_EXTENSION_PACKAGE_SOURCE,
	TOKEN_ECONOMIZER_PACKAGE_SOURCE,
} from "../src/core/distribution-plugin-config.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const DISTRIBUTION_PACKAGES = [TOKEN_ECONOMIZER_PACKAGE_SOURCE, OPENAI_API_EXTENSION_PACKAGE_SOURCE];

describe("distribution plugin config", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	let homeDir: string;
	let openaiRoot: string;
	let tokenEconomizerRoot: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-distribution-plugin-config-"));
		agentDir = join(root, "custom-agent-dir");
		cwd = join(root, "project");
		homeDir = join(root, "custom-home");
		openaiRoot = join(agentDir, "git", "github.com", "xz-dev", "openai-api-pi-extension");
		tokenEconomizerRoot = join(agentDir, "git", "github.com", "microsoft", "TokenEconomizer");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(openaiRoot, { recursive: true });
		mkdirSync(tokenEconomizerRoot, { recursive: true });
		writeFileSync(
			join(openaiRoot, "package.json"),
			JSON.stringify({ name: "openai-api-pi-extension", version: "0.0.0", pi: { extensions: ["./index.ts"] } }),
		);
		writeFileSync(join(openaiRoot, "index.ts"), "export default function() {}\n");
		writeFileSync(
			join(tokenEconomizerRoot, "package.json"),
			JSON.stringify({ name: "TokenEconomizer", version: "0.0.0" }),
		);
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function createSettings(initial: Record<string, unknown> = {}) {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enableBuiltinPackages: true, ...initial }));
		return SettingsManager.create(cwd, agentDir, { distributionPackages: DISTRIBUTION_PACKAGES });
	}

	function createManager(settingsManager: SettingsManager) {
		return new DefaultPackageManager({ cwd, agentDir, settingsManager });
	}

	it("creates the config once with the resolved extension path and exact notice", () => {
		const settingsManager = createSettings();
		const result = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager: createManager(settingsManager),
			homeDir,
		});
		const configPath = join(homeDir, ".tokeneconomizer", "config.json");
		expect(result).toEqual({ status: "created", path: configPath });
		expect(existsSync(configPath)).toBe(true);
		expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
			loopguard: "nudge",
			microskills: "envfacts",
			pi_extensions: [join(openaiRoot, "index.ts")],
		});
		expect(formatTokenEconomizerConfigNotice(configPath)).toBe(`TokenEconomizer 已配置：${configPath}`);
		expect(configPath).not.toContain("/home/xz");
	});

	it("does not rewrite or notify again on repeated runs", () => {
		const settingsManager = createSettings();
		const packageManager = createManager(settingsManager);
		const first = ensureTokenEconomizerConfig({ settingsManager, packageManager, homeDir });
		expect(first.status).toBe("created");
		const configPath = join(homeDir, ".tokeneconomizer", "config.json");
		const custom = `${JSON.stringify({ custom: true })}\n`;
		writeFileSync(configPath, custom);
		const second = ensureTokenEconomizerConfig({ settingsManager, packageManager, homeDir });
		expect(second).toEqual({ status: "exists", path: configPath });
		expect(readFileSync(configPath, "utf8")).toBe(custom);
	});

	it("preserves an existing user config without overwriting", () => {
		const settingsManager = createSettings();
		const configPath = join(homeDir, ".tokeneconomizer", "config.json");
		mkdirSync(join(homeDir, ".tokeneconomizer"), { recursive: true });
		writeFileSync(configPath, "user-owned\n");
		const result = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager: createManager(settingsManager),
			homeDir,
		});
		expect(result).toEqual({ status: "exists", path: configPath });
		expect(readFileSync(configPath, "utf8")).toBe("user-owned\n");
	});

	it("skips creation when distribution packages or either plugin are disabled", () => {
		const disabled = createSettings({ enableBuiltinPackages: false });
		expect(
			ensureTokenEconomizerConfig({
				settingsManager: disabled,
				packageManager: createManager(disabled),
				homeDir,
			}),
		).toEqual({ status: "skipped" });

		const disabledPackage = createSettings({ disabledPackages: [TOKEN_ECONOMIZER_PACKAGE_SOURCE] });
		expect(
			ensureTokenEconomizerConfig({
				settingsManager: disabledPackage,
				packageManager: createManager(disabledPackage),
				homeDir,
			}),
		).toEqual({ status: "skipped" });
		const disabledExtension = createSettings({ disabledPackages: [OPENAI_API_EXTENSION_PACKAGE_SOURCE] });
		expect(
			ensureTokenEconomizerConfig({
				settingsManager: disabledExtension,
				packageManager: createManager(disabledExtension),
				homeDir,
			}),
		).toEqual({ status: "skipped" });
		expect(existsSync(join(homeDir, ".tokeneconomizer", "config.json"))).toBe(false);
	});

	it("skips creation until the installed extension entry is ready", () => {
		const settingsManager = createSettings();
		rmSync(join(openaiRoot, "index.ts"));
		expect(
			ensureTokenEconomizerConfig({
				settingsManager,
				packageManager: createManager(settingsManager),
				homeDir,
			}),
		).toEqual({ status: "skipped" });
		expect(existsSync(join(homeDir, ".tokeneconomizer"))).toBe(false);
	});

	it("handles a parent path error without throwing or reporting success", () => {
		const settingsManager = createSettings();
		mkdirSync(homeDir, { recursive: true });
		writeFileSync(join(homeDir, ".tokeneconomizer"), "not a directory");
		const result = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager: createManager(settingsManager),
			homeDir,
		});
		expect(result.status).toBe("error");
	});

	it("returns the interactive notice from the resource loader only after creating the file", async () => {
		const settingsManager = createSettings();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			homeDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await loader.reload();
			const configPath = join(homeDir, ".tokeneconomizer", "config.json");
			expect(existsSync(configPath)).toBe(true);
			expect(log).not.toHaveBeenCalled();
			expect(error).not.toHaveBeenCalled();
			expect(loader.takeStartupNotices()).toEqual([`TokenEconomizer 已配置：${configPath}`]);
			expect(loader.takeStartupNotices()).toEqual([]);
			await loader.reload();
			expect(loader.takeStartupNotices()).toEqual([]);
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	});
});
