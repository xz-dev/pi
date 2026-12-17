import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PackageManager } from "./package-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";

export const TOKEN_ECONOMIZER_PACKAGE_SOURCE = "git:github.com/microsoft/TokenEconomizer";
export const OPENAI_API_EXTENSION_PACKAGE_SOURCE = "git:github.com/xz-dev/openai-api-pi-extension";

const TOKEN_ECONOMIZER_CONFIG_DIR = ".tokeneconomizer";
const TOKEN_ECONOMIZER_CONFIG_FILE = "config.json";

export type TokenEconomizerConfigResult =
	| { status: "created"; path: string }
	| { status: "exists"; path: string }
	| { status: "skipped" }
	| { status: "error"; path: string; error: unknown };

export interface EnsureTokenEconomizerConfigOptions {
	settingsManager: Pick<SettingsManager, "distributionPackages" | "getEnableBuiltinPackages">;
	packageManager: Pick<PackageManager, "getInstalledPath" | "listConfiguredPackages">;
	homeDir?: string;
}

/**
 * Create the TokenEconomizer bridge config once for the enabled distribution plugins.
 * Existing files and losing an exclusive-create race are left untouched.
 */
export function ensureTokenEconomizerConfig(options: EnsureTokenEconomizerConfigOptions): TokenEconomizerConfigResult {
	const { settingsManager, packageManager } = options;
	if (!settingsManager.getEnableBuiltinPackages()) return { status: "skipped" };
	const distributionSources = settingsManager.distributionPackages.map((pkg) =>
		typeof pkg === "string" ? pkg : pkg.source,
	);
	if (
		!distributionSources.includes(TOKEN_ECONOMIZER_PACKAGE_SOURCE) ||
		!distributionSources.includes(OPENAI_API_EXTENSION_PACKAGE_SOURCE)
	) {
		return { status: "skipped" };
	}
	const configured = packageManager.listConfiguredPackages();
	const active = (source: string) => configured.some((pkg) => pkg.scope === "user" && pkg.source === source);
	if (!active(TOKEN_ECONOMIZER_PACKAGE_SOURCE) || !active(OPENAI_API_EXTENSION_PACKAGE_SOURCE)) {
		return { status: "skipped" };
	}
	const installedRoot = packageManager.getInstalledPath(OPENAI_API_EXTENSION_PACKAGE_SOURCE, "user");
	if (!installedRoot) return { status: "skipped" };
	const entryPath = join(installedRoot, "index.ts");
	try {
		if (!statSync(entryPath).isFile()) return { status: "skipped" };
	} catch {
		return { status: "skipped" };
	}

	const configDir = join(options.homeDir ?? homedir(), TOKEN_ECONOMIZER_CONFIG_DIR);
	const configPath = join(configDir, TOKEN_ECONOMIZER_CONFIG_FILE);
	if (existsSync(configPath)) return { status: "exists", path: configPath };
	try {
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			configPath,
			`${JSON.stringify({ loopguard: "nudge", microskills: "envfacts", pi_extensions: [entryPath] }, null, 2)}\n`,
			{ encoding: "utf8", flag: "wx" },
		);
		return { status: "created", path: configPath };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST" && existsSync(configPath)) {
			return { status: "exists", path: configPath };
		}
		return { status: "error", path: configPath, error };
	}
}

/** Format the one-time interactive notice for a newly created config file. */
export function formatTokenEconomizerConfigNotice(configPath: string): string {
	return `TokenEconomizer 已配置：${configPath}`;
}
