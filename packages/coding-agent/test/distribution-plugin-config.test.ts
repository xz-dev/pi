import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import {
	ensureTokenEconomizerConfig,
	formatTokenEconomizerConfigNotice,
	OPENAI_API_EXTENSION_PACKAGE_SOURCE,
	TOKEN_ECONOMIZER_PACKAGE_SOURCE,
} from "../src/core/distribution-plugin-config.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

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
			JSON.stringify({ name: "TokenEconomizer", version: "0.0.0", pi: { extensions: ["./index.ts"] } }),
		);
		writeFileSync(join(tokenEconomizerRoot, "index.ts"), "export default function() {}\n");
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

	async function resolveManager(settingsManager: SettingsManager, onMissing?: () => Promise<"skip">) {
		const packageManager = createManager(settingsManager);
		const resolved = await packageManager.resolve(onMissing);
		return { packageManager, resolvedExtensions: resolved.extensions };
	}

	it("creates the config once with the resolved extension path and exact notice", async () => {
		const settingsManager = createSettings();
		const { packageManager, resolvedExtensions } = await resolveManager(settingsManager);
		const result = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager,
			resolvedExtensions,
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

	it("does not rewrite or notify again on repeated runs", async () => {
		const settingsManager = createSettings();
		const { packageManager, resolvedExtensions } = await resolveManager(settingsManager);
		const first = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager,
			resolvedExtensions,
			homeDir,
		});
		expect(first.status).toBe("created");
		const configPath = join(homeDir, ".tokeneconomizer", "config.json");
		const custom = `${JSON.stringify({ custom: true })}\n`;
		writeFileSync(configPath, custom);
		const second = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager,
			resolvedExtensions,
			homeDir,
		});
		expect(second).toEqual({ status: "exists", path: configPath });
		expect(readFileSync(configPath, "utf8")).toBe(custom);
	});

	it("preserves an existing user config without overwriting", async () => {
		const settingsManager = createSettings();
		const { packageManager, resolvedExtensions } = await resolveManager(settingsManager);
		const configPath = join(homeDir, ".tokeneconomizer", "config.json");
		mkdirSync(join(homeDir, ".tokeneconomizer"), { recursive: true });
		writeFileSync(configPath, "user-owned\n");
		const result = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager,
			resolvedExtensions,
			homeDir,
		});
		expect(result).toEqual({ status: "exists", path: configPath });
		expect(readFileSync(configPath, "utf8")).toBe("user-owned\n");
	});

	it("skips creation when distribution packages or either plugin are disabled", async () => {
		const disabled = createSettings({ enableBuiltinPackages: false });
		const disabledResolved = await resolveManager(disabled);
		expect(
			ensureTokenEconomizerConfig({
				settingsManager: disabled,
				packageManager: disabledResolved.packageManager,
				resolvedExtensions: disabledResolved.resolvedExtensions,
				homeDir,
			}),
		).toEqual({ status: "skipped" });

		const disabledPackage = createSettings({ disabledPackages: [TOKEN_ECONOMIZER_PACKAGE_SOURCE] });
		const disabledPackageResolved = await resolveManager(disabledPackage);
		expect(
			ensureTokenEconomizerConfig({
				settingsManager: disabledPackage,
				packageManager: disabledPackageResolved.packageManager,
				resolvedExtensions: disabledPackageResolved.resolvedExtensions,
				homeDir,
			}),
		).toEqual({ status: "skipped" });
		const disabledExtension = createSettings({ disabledPackages: [OPENAI_API_EXTENSION_PACKAGE_SOURCE] });
		const disabledExtensionResolved = await resolveManager(disabledExtension);
		expect(
			ensureTokenEconomizerConfig({
				settingsManager: disabledExtension,
				packageManager: disabledExtensionResolved.packageManager,
				resolvedExtensions: disabledExtensionResolved.resolvedExtensions,
				homeDir,
			}),
		).toEqual({ status: "skipped" });
		expect(existsSync(join(homeDir, ".tokeneconomizer", "config.json"))).toBe(false);
	});

	it("skips creation until the installed extension entry is ready", async () => {
		const settingsManager = createSettings();
		rmSync(join(openaiRoot, "index.ts"));
		const { packageManager, resolvedExtensions } = await resolveManager(settingsManager);
		expect(
			ensureTokenEconomizerConfig({
				settingsManager,
				packageManager,
				resolvedExtensions,
				homeDir,
			}),
		).toEqual({ status: "skipped" });
		expect(existsSync(join(homeDir, ".tokeneconomizer"))).toBe(false);
	});

	it("handles a parent path error without throwing or reporting success", async () => {
		const settingsManager = createSettings();
		const { packageManager, resolvedExtensions } = await resolveManager(settingsManager);
		mkdirSync(homeDir, { recursive: true });
		writeFileSync(join(homeDir, ".tokeneconomizer"), "not a directory");
		const result = ensureTokenEconomizerConfig({
			settingsManager,
			packageManager,
			resolvedExtensions,
			homeDir,
		});
		expect(result.status).toBe("error");
	});

	it("does not create the config when TokenEconomizer is not installed", async () => {
		rmSync(tokenEconomizerRoot, { recursive: true, force: true });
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
		await loader.reload();
		expect(existsSync(join(homeDir, ".tokeneconomizer", "config.json"))).toBe(false);
		expect(loader.takeStartupNotices()).toEqual([]);
	});

	it("does not create the config when TokenEconomizer extensions are filtered out", async () => {
		const settingsManager = createSettings({
			packages: [{ source: TOKEN_ECONOMIZER_PACKAGE_SOURCE, extensions: [] }],
		});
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
		await loader.reload();
		expect(existsSync(join(homeDir, ".tokeneconomizer", "config.json"))).toBe(false);
		expect(loader.takeStartupNotices()).toEqual([]);
	});

	it("displays the created notice once as an interactive status", async () => {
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
		await loader.reload();
		const notices = loader.takeStartupNotices();
		expect(notices).toHaveLength(1);
		const showStatus = vi.fn();
		const fake = {
			settingsManager: { getShowStartupDiagnostics: () => false },
			showStatus,
			showWarning: vi.fn(),
			showError: vi.fn(),
		};
		const showRuntimeDiagnostics = (
			InteractiveMode.prototype as unknown as {
				showRuntimeDiagnostics(
					diagnostics: readonly { type: "info" | "warning" | "error"; message: string }[],
				): void;
			}
		).showRuntimeDiagnostics;
		showRuntimeDiagnostics.call(fake, [{ type: "info", message: notices[0] }]);
		expect(showStatus).toHaveBeenCalledTimes(1);
		expect(showStatus).toHaveBeenCalledWith(notices[0]);
		expect(loader.takeStartupNotices()).toEqual([]);
	});

	it("keeps non-interactive stdout clean and leaves TokenEconomizer unconfigured with the shipped list", async () => {
		createSettings();
		const cliPath = resolve(__dirname, "../src/cli.ts");
		const resolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
		const child = spawn(
			process.execPath,
			["--import", resolverUrl, cliPath, "--mode", "json", "--help", "--approve"],
			{
				cwd,
				env: {
					...process.env,
					HOME: homeDir,
					USERPROFILE: homeDir,
					[ENV_AGENT_DIR]: agentDir,
					PI_OFFLINE: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		const code = await new Promise<number | null>((resolvePromise, rejectPromise) => {
			child.on("error", rejectPromise);
			child.on("close", resolvePromise);
		});
		expect(code).toBe(0);
		expect(stdout).toBe("");
		expect(stderr).not.toContain("TokenEconomizer 已配置");
		expect(existsSync(join(homeDir, ".tokeneconomizer", "config.json"))).toBe(false);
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
