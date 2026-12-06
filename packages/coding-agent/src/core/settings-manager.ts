// biome-ignore-all assist/source/organizeImports: the toolchain import stays below SETTINGS_DEFAULTS so distribution-default-settings can insert its imports above the http dispatcher
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { ScrollViewScrollbar, TerminalCapabilities, WheelScrollLines } from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import distributionDefaults from "./distribution-defaults.json" with { type: "json" };
import { DISTRIBUTION_PACKAGES } from "./distribution-packages.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS, parseHttpIdleTimeoutMs } from "./http-dispatcher.ts";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";
// Kept after SETTINGS_DEFAULTS so it does not share the import site that
// patch/distribution-default-settings inserts above the http dispatcher.
import { setExtensionNodeToolchainMode } from "./extension-node-fallback-env.ts";
import type {
	BackgroundToolCallsSettings,
	CacheWarmingMode,
	CompactionModelOverride,
	DefaultProjectTrust,
	FullscreenExitOutput,
	MermaidRenderingMode,
	NoticeSettings,
	PackageSource,
	QuietStartup,
	ResponseCheckpointModeSetting,
	SessionShareDestination,
	Settings,
	ThinkingBudgetsSettings,
	ThinkingDisplayMode,
	TransportSetting,
	TuiMode,
	WarningSettings,
} from "./settings-schema.ts";

export type {
	BackgroundToolCallSetting,
	BackgroundToolCallsSettings,
	BranchSummarySettings,
	CacheWarmingMode,
	CodemodeMode,
	CodemodeSettings,
	CompactionModelOverride,
	CompactionSettings,
	DefaultProjectTrust,
	FullscreenExitOutput,
	ImageSettings,
	MarkdownSettings,
	MermaidRenderingMode,
	ModelCatalogSettings,
	NoticeSettings,
	PackageSource,
	ProviderRetrySettings,
	QuietStartup,
	ResponseCheckpointModeSetting,
	RetrySettings,
	SessionShareDestination,
	Settings,
	SkillOverride,
	SkillOverrides,
	TerminalSettings,
	ThinkingBudgetsSettings,
	ThinkingDisplayMode,
	TransportSetting,
	TuiMode,
	WarningSettings,
} from "./settings-schema.ts";
/** Cache-warming profile. "idle" also warms between agent runs. */
export const CACHE_WARMING_MODES = ["off", "streaming", "idle"] as const satisfies readonly CacheWarmingMode[];

const DEFAULT_COMPACTION_TOKEN_SETTINGS: Required<CompactionModelOverride> = {
	reserveTokens: SETTINGS_DEFAULTS.compaction.reserveTokens,
	keepRecentTokens: SETTINGS_DEFAULTS.compaction.keepRecentTokens,
};

function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeObjects(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base };

	for (const key of Object.keys(overrides)) {
		const overrideValue = overrides[key];
		if (overrideValue === undefined) {
			continue;
		}

		const baseValue = base[key];
		result[key] =
			isMergeableObject(baseValue) && isMergeableObject(overrideValue)
				? deepMergeObjects(baseValue, overrideValue)
				: overrideValue;
	}

	return result;
}

/** Tools enabled at startup when `defaultTools` does not change them. */
export const DEFAULT_TOOL_NAMES: readonly string[] = ["read", "bash", "edit", "write"];

/** Whether a tool selection entry is a `+name` or `-name` modifier. */
export function isToolModifier(entry: unknown): boolean {
	return typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-"));
}

/**
 * Validate a tool list from `--tools` or the SDK `tools` option. It is either an allowlist of plain
 * names and patterns or a list of only `+name`/`-name` entries with exact names. Returns the
 * problem, or undefined when the list is valid.
 */
export function getToolListError(entries: readonly string[]): string | undefined {
	const modifiers = entries.filter(isToolModifier);
	if (modifiers.length === 0) return undefined;
	if (modifiers.length < entries.length) return "tool names cannot be mixed with +name or -name entries";
	const pattern = modifiers.find((entry) => entry.includes("*"));
	if (pattern) return `+name and -name entries take exact tool names, not patterns: ${pattern}`;
	return undefined;
}

/**
 * Apply the `+name` and `-name` entries of `entries` to `base` in order: `+name` adds a tool and
 * `-name` removes one. Other entries are ignored.
 */
export function applyToolModifiers(base: readonly string[], entries: readonly string[]): string[] {
	const tools = [...base];
	for (const entry of entries) {
		if (!isToolModifier(entry)) continue;
		const name = entry.slice(1);
		const index = tools.indexOf(name);
		if (entry.startsWith("+") && index === -1 && name) tools.push(name);
		else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
	}
	return tools;
}

/**
 * Merge `defaultTools` of two settings layers. A list with plain tool names replaces the inherited
 * one; a list of only `+name`/`-name` entries is appended, so it modifies the inherited selection.
 */
function mergeDefaultTools(base: string[] | undefined, overrides: string[] | undefined): string[] | undefined {
	if (overrides === undefined) return base;
	// Settings files are not validated; a malformed value replaces instead of throwing here.
	if (!Array.isArray(base) || !Array.isArray(overrides) || !overrides.every(isToolModifier)) return overrides;
	return [...base, ...overrides];
}

/**
 * Resolve a merged `defaultTools` list: plain names replace `DEFAULT_TOOL_NAMES`, then `+name` adds
 * and `-name` removes a tool, in list order.
 */
function resolveDefaultTools(entries: string[]): string[] {
	const plain = entries.filter((entry) => !isToolModifier(entry));
	return applyToolModifiers(plain.length > 0 || entries.length === 0 ? plain : DEFAULT_TOOL_NAMES, entries);
}

/**
 * Merge `disabledBackgroundToolCalls` of two settings layers. Both layers keep their exact names, so a
 * layer or override cannot silently re-open a tool another layer restricted.
 */
function mergeDisabledBackgroundToolCalls(
	base: string[] | undefined,
	overrides: string[] | undefined,
): string[] | undefined {
	if (overrides === undefined) return base;
	// Settings files are not validated; a malformed value replaces instead of throwing here.
	if (!Array.isArray(base) || !Array.isArray(overrides)) return overrides;
	return [...new Set([...base, ...overrides])];
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const merged = deepMergeObjects(base as Record<string, unknown>, overrides as Record<string, unknown>) as Settings;
	const defaultTools = mergeDefaultTools(base.defaultTools, overrides.defaultTools);
	const withDefaultTools = defaultTools === undefined ? merged : { ...merged, defaultTools };
	const disabledBackgroundToolCalls = mergeDisabledBackgroundToolCalls(
		base.disabledBackgroundToolCalls,
		overrides.disabledBackgroundToolCalls,
	);
	return disabledBackgroundToolCalls === undefined
		? withDefaultTools
		: { ...withDefaultTools, disabledBackgroundToolCalls };
}

const BACKGROUND_MODE_CONFLICT_MESSAGE =
	"Invalid background tool settings: backgroundToolCalls and disabledBackgroundToolCalls cannot both be set";

/** Raw mode a settings object selects by field presence, before any value validation. */
function backgroundLayerPresence(settings: Settings): "absent" | "conflict" | "allowlist" | "denylist" {
	const hasAllowlist = settings.backgroundToolCalls !== undefined;
	const hasDenylist = settings.disabledBackgroundToolCalls !== undefined;
	if (hasAllowlist && hasDenylist) return "conflict";
	if (hasAllowlist) return "allowlist";
	if (hasDenylist) return "denylist";
	return "absent";
}

function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}

function normalizeNonRetryableErrorPatterns(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const patterns = value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	return patterns.length > 0 ? patterns : undefined;
}

export type SettingsScope = "global" | "project";

export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
	/** Host-provided package fallbacks, not part of the stored settings. */
	distributionPackages?: readonly PackageSource[];
}

export interface SettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export interface SettingsError {
	scope: SettingsScope;
	path?: string;
	error: Error;
}

/**
 * Effective background-execution policy resolved from the settings layers. "allowlist" carries the configured
 * per-tool rules; "denylist" carries exact registered tool names excluded from background execution (empty when
 * neither setting is present); "disabled" is the fallback for conflicting or unreadable settings before any
 * valid policy exists.
 */
export type BackgroundToolPolicy =
	| { kind: "allowlist"; rules: BackgroundToolCallsSettings }
	| { kind: "denylist"; names: readonly string[] }
	| { kind: "disabled" };

/** One settings layer's valid contribution to the background tool policy. */
type BackgroundLayerData =
	| { mode: "allowlist"; rules: BackgroundToolCallsSettings }
	| { mode: "denylist"; names: readonly string[] };

/** A layer's stored last valid policy: its data, or "absent" when it sets neither field. */
type BackgroundLayerPolicy = BackgroundLayerData | { mode: "absent" };

/** A layer after validation: "invalid" when its value is malformed and no same-mode fallback exists. */
type BackgroundLayerRead = BackgroundLayerPolicy | { mode: "invalid" };

type SettingsPaths = Partial<Record<SettingsScope, string>>;

function toSettingsError(scope: SettingsScope, error: unknown, path?: string): SettingsError {
	return {
		scope,
		...(path ? { path } : {}),
		error: error instanceof Error ? error : new Error(String(error)),
	};
}

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;

	constructor(cwd: string, agentDir: string) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.globalSettingsPath = join(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const maxAttempts = 10;
		const delayMs = 20;
		let lastError: unknown;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error
						? String((error as { code?: unknown }).code)
						: undefined;
				if (code !== "ELOCKED" || attempt === maxAttempts) {
					throw error;
				}
				lastError = error;
				const start = Date.now();
				while (Date.now() - start < delayMs) {
					// Sleep synchronously to avoid changing callers to async.
				}
			}
		}

		throw (lastError as Error) ?? new Error("Failed to acquire settings lock");
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			// Only create directory and lock if file exists or we need to write
			const fileExists = existsSync(path);
			if (fileExists) {
				release = this.acquireLockSyncWithRetry(path);
			}
			const current = fileExists ? readFileSync(path, "utf-8") : undefined;
			const next = fn(current);
			if (next !== undefined) {
				// Only create directory when we actually need to write
				if (!existsSync(dir)) {
					mkdirSync(dir, { recursive: true });
				}
				if (!release) {
					release = this.acquireLockSyncWithRetry(path);
				}
				writeFileSync(path, next, "utf-8");
			}
		} finally {
			if (release) {
				release();
			}
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

export class SettingsManager {
	private storage: SettingsStorage;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private settings: Settings;
	private projectTrusted: boolean;
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private modifiedProjectNestedFields = new Map<keyof Settings, Set<string>>(); // Track project nested field modifications
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	private writeQueue: Promise<void> = Promise.resolve();
	private errors: SettingsError[];
	private settingsPaths: SettingsPaths;
	// Current and last valid policy coincide: conflicts and invalid layers always fall back to it.
	private lastValidBackgroundToolPolicy: BackgroundToolPolicy = { kind: "disabled" };
	private lastValidGlobalBackgroundLayer: BackgroundLayerPolicy = { mode: "absent" };
	private lastValidProjectBackgroundLayer: BackgroundLayerPolicy = { mode: "absent" };

	readonly distributionPackages: readonly PackageSource[];
	private includeDistributionContextMode = false;

	private constructor(
		storage: SettingsStorage,
		initialGlobal: Settings,
		initialProject: Settings,
		globalLoadError: Error | null = null,
		projectLoadError: Error | null = null,
		initialErrors: SettingsError[] = [],
		projectTrusted = true,
		settingsPaths: SettingsPaths = {},
		distributionPackages: readonly PackageSource[] = [],
	) {
		this.distributionPackages = distributionPackages;
		this.storage = storage;
		this.globalSettings = initialGlobal;
		this.projectSettings = initialProject;
		this.projectTrusted = projectTrusted;
		this.globalSettingsLoadError = globalLoadError;
		this.projectSettingsLoadError = projectLoadError;
		this.errors = [...initialErrors];
		this.settingsPaths = settingsPaths;
		this.settings = {};
		this.recomputeEffectiveSettings();
	}

	/** Create a SettingsManager that loads from files */
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		const storage = new FileSettingsStorage(resolvedCwd, resolvedAgentDir);
		return SettingsManager.fromStorageWithPaths(storage, options, {
			global: join(resolvedAgentDir, "settings.json"),
			project: join(resolvedCwd, CONFIG_DIR_NAME, "settings.json"),
		});
	}

	/** Open the CLI settings with the release's implicit package inventory. */
	static createForDistribution(
		cwd: string,
		agentDir: string,
		options: Pick<SettingsManagerCreateOptions, "projectTrusted"> = {},
	): SettingsManager {
		const manager = SettingsManager.create(cwd, agentDir, {
			...options,
			distributionPackages: DISTRIBUTION_PACKAGES,
		});
		manager.includeDistributionContextMode = true;
		return manager;
	}

	/** Create a SettingsManager from an arbitrary storage backend */
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		return SettingsManager.fromStorageWithPaths(storage, options);
	}

	/** Create a manager while retaining optional file paths for reported storage errors. */
	private static fromStorageWithPaths(
		storage: SettingsStorage,
		options: SettingsManagerCreateOptions,
		settingsPaths: SettingsPaths = {},
	): SettingsManager {
		const projectTrusted = options.projectTrusted ?? true;
		const globalLoad = SettingsManager.tryLoadFromStorage(storage, "global");
		const projectLoad = SettingsManager.tryLoadFromStorage(storage, "project", projectTrusted);
		const initialErrors: SettingsError[] = [];
		if (globalLoad.error) {
			initialErrors.push(toSettingsError("global", globalLoad.error, settingsPaths.global));
		}
		if (projectLoad.error) {
			initialErrors.push(toSettingsError("project", projectLoad.error, settingsPaths.project));
		}

		return new SettingsManager(
			storage,
			globalLoad.settings,
			projectLoad.settings,
			globalLoad.error,
			projectLoad.error,
			initialErrors,
			projectTrusted,
			settingsPaths,
			options.distributionPackages,
		);
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = SettingsManager.migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		return SettingsManager.fromStorage(storage, options);
	}

	private static loadFromStorage(storage: SettingsStorage, scope: SettingsScope, projectTrusted = true): Settings {
		if (scope === "project" && !projectTrusted) {
			return {};
		}

		let content: string | undefined;
		storage.withLock(scope, (current) => {
			content = current;
			return undefined;
		});

		if (!content) {
			return {};
		}
		const settings = JSON.parse(stripBom(content));
		return SettingsManager.migrateSettings(settings);
	}

	private static tryLoadFromStorage(
		storage: SettingsStorage,
		scope: SettingsScope,
		projectTrusted = true,
	): { settings: Settings; error: Error | null } {
		try {
			return { settings: SettingsManager.loadFromStorage(storage, scope, projectTrusted), error: null };
		} catch (error) {
			return { settings: {}, error: error as Error };
		}
	}

	/** Migrate old settings format to new format */
	private static migrateSettings(settings: Record<string, unknown>): Settings {
		// Migrate queueMode -> steeringMode
		if ("queueMode" in settings && !("steeringMode" in settings)) {
			settings.steeringMode = settings.queueMode;
			delete settings.queueMode;
		}

		// Migrate legacy websockets boolean -> transport enum
		if (!("transport" in settings) && typeof settings.websockets === "boolean") {
			settings.transport = settings.websockets ? "websocket" : "sse";
			delete settings.websockets;
		}

		// Migrate showCacheMissNotices -> notices.*; keys already set in notices win
		if (typeof settings.showCacheMissNotices === "boolean") {
			const shown = settings.showCacheMissNotices;
			const notices = typeof settings.notices === "object" && settings.notices !== null ? settings.notices : {};
			settings.notices = {
				cacheMisses: shown,
				cacheWarming: shown,
				compactionCosts: shown,
				reasoningDrops: shown,
				...notices,
			};
		}
		delete settings.showCacheMissNotices;

		// Migrate hideThinkingBlock boolean -> thinkingDisplay enum
		if ("hideThinkingBlock" in settings && !("thinkingDisplay" in settings)) {
			if (typeof settings.hideThinkingBlock === "boolean") {
				settings.thinkingDisplay = settings.hideThinkingBlock ? "collapsed" : "expanded";
			}
			delete settings.hideThinkingBlock;
		}

		// Migrate old skills object format to new array format
		if (
			"skills" in settings &&
			typeof settings.skills === "object" &&
			settings.skills !== null &&
			!Array.isArray(settings.skills)
		) {
			const skillsSettings = settings.skills as {
				enableSkillCommands?: boolean;
				customDirectories?: unknown;
			};
			if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
				settings.enableSkillCommands = skillsSettings.enableSkillCommands;
			}
			if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
				settings.skills = skillsSettings.customDirectories;
			} else {
				delete settings.skills;
			}
		}

		// Migrate retry.maxDelayMs -> retry.provider.maxRetryDelayMs
		if (
			"retry" in settings &&
			typeof settings.retry === "object" &&
			settings.retry !== null &&
			!Array.isArray(settings.retry)
		) {
			const retrySettings = settings.retry as Record<string, unknown>;
			const providerSettings =
				typeof retrySettings.provider === "object" && retrySettings.provider !== null
					? (retrySettings.provider as Record<string, unknown>)
					: undefined;
			if (
				typeof retrySettings.maxDelayMs === "number" &&
				(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
			) {
				retrySettings.provider = {
					...(providerSettings ?? {}),
					maxRetryDelayMs: retrySettings.maxDelayMs,
				};
			}
			delete retrySettings.maxDelayMs;
		}

		return settings as Settings;
	}

	/** A copy of the effective settings: global and project settings merged, with overrides. */
	getSettings(): Settings {
		const settings = structuredClone(this.settings) as Settings & { contextMode?: unknown };
		if (!this.includeDistributionContextMode) {
			return settings;
		}

		const contextMode = settings.contextMode;
		if (contextMode !== undefined && !isMergeableObject(contextMode)) {
			return settings;
		}
		settings.contextMode = {
			excludeTools: [...distributionDefaults.contextMode.excludeTools],
			...contextMode,
		};
		return settings;
	}

	private validateBackgroundToolCalls(value: unknown): BackgroundToolCallsSettings {
		if (!isMergeableObject(value)) {
			throw new Error("Invalid backgroundToolCalls setting: expected an object");
		}
		const validated: BackgroundToolCallsSettings = {};
		for (const [toolName, rule] of Object.entries(value)) {
			if (!isMergeableObject(rule)) {
				throw new Error(`Invalid backgroundToolCalls.${toolName} setting: expected an object`);
			}
			const detachAfterSeconds = rule.detachAfterSeconds;
			if (
				detachAfterSeconds !== undefined &&
				(typeof detachAfterSeconds !== "number" || !Number.isFinite(detachAfterSeconds) || detachAfterSeconds <= 0)
			) {
				throw new Error(
					`Invalid backgroundToolCalls.${toolName}.detachAfterSeconds setting: expected a positive finite number`,
				);
			}
			validated[toolName] = detachAfterSeconds === undefined ? {} : { detachAfterSeconds };
		}
		return validated;
	}

	private validateDisabledBackgroundToolCalls(value: unknown): string[] {
		if (!Array.isArray(value)) {
			throw new Error("Invalid disabledBackgroundToolCalls setting: expected an array of exact tool names");
		}
		const names: string[] = [];
		for (const [index, name] of value.entries()) {
			if (typeof name !== "string" || name.length === 0) {
				throw new Error(`Invalid disabledBackgroundToolCalls[${index}] setting: expected a non-empty tool name`);
			}
			names.push(name);
		}
		return names;
	}

	/** Validated policy data of one settings object in its present mode, or a thrown validation error. */
	private validateBackgroundLayerPolicy(settings: Settings, mode: "allowlist" | "denylist"): BackgroundLayerData {
		return mode === "allowlist"
			? { mode: "allowlist", rules: this.validateBackgroundToolCalls(settings.backgroundToolCalls) }
			: { mode: "denylist", names: this.validateDisabledBackgroundToolCalls(settings.disabledBackgroundToolCalls) };
	}

	/**
	 * Validate one layer's present field. A malformed value is reported and the layer falls back to its
	 * last valid policy when that was configured in the same mode; otherwise it is "invalid" and
	 * contributes nothing, so absence never silently widens background execution.
	 */
	private readBackgroundLayer(
		settings: Settings,
		scope: SettingsScope,
		presence: "absent" | "allowlist" | "denylist",
		previous: BackgroundLayerPolicy,
	): BackgroundLayerRead {
		if (presence === "absent") return { mode: "absent" };
		try {
			return this.validateBackgroundLayerPolicy(settings, presence);
		} catch (error) {
			this.recordError(scope, error);
			return previous.mode === presence ? previous : { mode: "invalid" };
		}
	}

	private recomputeEffectiveSettings(scope: SettingsScope = "global", overrides?: Partial<Settings>): void {
		if (overrides) {
			const nextSettings = deepMergeSettings(this.settings, overrides);
			const presence = backgroundLayerPresence(nextSettings);
			try {
				if (backgroundLayerPresence(overrides) !== "absent" && presence !== "absent") {
					if (this.globalSettingsLoadError || this.projectSettingsLoadError) {
						throw new Error("Cannot override background tool settings until both settings files can be read");
					}
					if (presence === "conflict") throw new Error(BACKGROUND_MODE_CONFLICT_MESSAGE);
					const layer = this.validateBackgroundLayerPolicy(nextSettings, presence);
					this.lastValidBackgroundToolPolicy =
						layer.mode === "allowlist"
							? { kind: "allowlist", rules: layer.rules }
							: { kind: "denylist", names: layer.names };
				}
				this.settings = nextSettings;
			} catch (error) {
				this.recordError(scope, error);
			}
			return;
		}

		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.globalSettingsLoadError || this.projectSettingsLoadError) {
			// An unreadable settings file means the layer's background intent is unknown. Keep the last
			// valid policy (disabled on first load) instead of treating the layer as unconfigured.
			return;
		}

		// Mode conflicts are decided by raw field presence, before validation fallbacks can hide a mode.
		const globalPresence = backgroundLayerPresence(this.globalSettings);
		const projectPresence = backgroundLayerPresence(this.projectSettings);
		let conflicted = false;
		if (globalPresence === "conflict") {
			this.recordError("global", new Error(BACKGROUND_MODE_CONFLICT_MESSAGE));
			conflicted = true;
		}
		if (projectPresence === "conflict") {
			this.recordError("project", new Error(BACKGROUND_MODE_CONFLICT_MESSAGE));
			conflicted = true;
		}
		if (
			!conflicted &&
			globalPresence !== "absent" &&
			projectPresence !== "absent" &&
			globalPresence !== projectPresence
		) {
			// Cross-layer mode conflict: report both sources instead of silently picking one.
			const error = new Error(
				"Invalid background tool settings: backgroundToolCalls and disabledBackgroundToolCalls are both in effect across global and project settings; set only one of them",
			);
			this.recordError("global", error);
			this.recordError("project", error);
			conflicted = true;
		}
		if (conflicted) {
			// Conflicting settings keep the last valid policy; on first load that is "disabled",
			// so a conflict never opens background execution.
			return;
		}

		// Past the gate neither presence is "conflict"; TypeScript cannot correlate that with the flag.
		const globalMode = globalPresence as "absent" | "allowlist" | "denylist";
		const projectMode = projectPresence as "absent" | "allowlist" | "denylist";
		const globalLayer = this.readBackgroundLayer(
			this.globalSettings,
			"global",
			globalMode,
			this.lastValidGlobalBackgroundLayer,
		);
		const projectLayer = this.readBackgroundLayer(
			this.projectSettings,
			"project",
			projectMode,
			this.lastValidProjectBackgroundLayer,
		);
		if (globalLayer.mode !== "invalid") {
			this.lastValidGlobalBackgroundLayer = globalLayer;
		}
		if (projectLayer.mode !== "invalid") {
			this.lastValidProjectBackgroundLayer = projectLayer;
		}

		// Raw presence is conflict-checked before validation and fallbacks keep their mode, so the
		// contributing layers never mix modes.
		const contributing = [globalLayer, projectLayer].filter(
			(layer): layer is BackgroundLayerData => layer.mode === "allowlist" || layer.mode === "denylist",
		);
		if (contributing.length === 0) {
			if (globalLayer.mode === "invalid" || projectLayer.mode === "invalid") {
				// A layer tried to configure background execution but failed validation, so absence is not
				// authoritative here; keep the last valid policy instead of the fully open default.
				return;
			}
			this.lastValidBackgroundToolPolicy = { kind: "denylist", names: [] };
			return;
		}

		let rules: BackgroundToolCallsSettings | undefined;
		const names = new Set<string>();
		for (const layer of contributing) {
			if (layer.mode === "allowlist") {
				rules = { ...rules, ...layer.rules };
			} else {
				for (const name of layer.names) names.add(name);
			}
		}
		this.lastValidBackgroundToolPolicy =
			rules !== undefined ? { kind: "allowlist", rules } : { kind: "denylist", names: [...names] };
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	isProjectTrusted(): boolean {
		return this.projectTrusted;
	}

	setProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) {
			return;
		}

		this.projectTrusted = trusted;
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		if (!trusted) {
			this.projectSettings = {};
			this.projectSettingsLoadError = null;
			this.recomputeEffectiveSettings();
			return;
		}

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", trusted);
		this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;
		if (projectLoad.error) {
			this.recordError("project", projectLoad.error);
		}
		this.recomputeEffectiveSettings("project");
	}

	async reload(): Promise<void> {
		await this.writeQueue;
		const globalLoad = SettingsManager.tryLoadFromStorage(this.storage, "global");
		if (!globalLoad.error) {
			this.globalSettings = globalLoad.settings;
			this.globalSettingsLoadError = null;
		} else {
			this.globalSettingsLoadError = globalLoad.error;
			this.recordError("global", globalLoad.error);
		}

		this.modifiedFields.clear();
		this.modifiedNestedFields.clear();
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", this.projectTrusted);
		if (!projectLoad.error) {
			this.projectSettings = projectLoad.settings;
			this.projectSettingsLoadError = null;
		} else {
			this.projectSettingsLoadError = projectLoad.error;
			this.recordError("project", projectLoad.error);
		}

		this.recomputeEffectiveSettings();
	}

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: Partial<Settings>): void {
		this.recomputeEffectiveSettings("global", overrides);
	}

	/** Mark a global field as modified during this session */
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) {
				this.modifiedNestedFields.set(field, new Set());
			}
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}

	/** Mark a project field as modified during this session */
	private markProjectModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedProjectFields.add(field);
		if (nestedKey) {
			if (!this.modifiedProjectNestedFields.has(field)) {
				this.modifiedProjectNestedFields.set(field, new Set());
			}
			this.modifiedProjectNestedFields.get(field)!.add(nestedKey);
		}
	}

	private assertProjectTrustedForWrite(): void {
		if (!this.projectTrusted) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	private recordError(scope: SettingsScope, error: unknown): void {
		this.errors.push(toSettingsError(scope, error, this.settingsPaths[scope]));
	}

	private clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
			return;
		}

		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
	}

	private enqueueWrite(scope: SettingsScope, task: () => void): void {
		this.writeQueue = this.writeQueue
			.then(() => {
				if (scope === "project") {
					this.assertProjectTrustedForWrite();
				}
				task();
				this.clearModifiedScope(scope);
			})
			.catch((error) => {
				this.recordError(scope, error);
			});
	}

	private cloneModifiedNestedFields(source: Map<keyof Settings, Set<string>>): Map<keyof Settings, Set<string>> {
		const snapshot = new Map<keyof Settings, Set<string>>();
		for (const [key, value] of source.entries()) {
			snapshot.set(key, new Set(value));
		}
		return snapshot;
	}

	private persistScopedSettings(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields: Map<keyof Settings, Set<string>>,
	): void {
		this.storage.withLock(scope, (current) => {
			const currentFileSettings = current
				? SettingsManager.migrateSettings(JSON.parse(stripBom(current)) as Record<string, unknown>)
				: {};
			const mergedSettings: Settings = { ...currentFileSettings };
			for (const field of modifiedFields) {
				const value = snapshotSettings[field];
				if (modifiedNestedFields.has(field) && typeof value === "object" && value !== null) {
					const nestedModified = modifiedNestedFields.get(field)!;
					const baseNested = (currentFileSettings[field] as Record<string, unknown>) ?? {};
					const inMemoryNested = value as Record<string, unknown>;
					const mergedNested = { ...baseNested };
					for (const nestedKey of nestedModified) {
						mergedNested[nestedKey] = inMemoryNested[nestedKey];
					}
					(mergedSettings as Record<string, unknown>)[field] = mergedNested;
				} else {
					(mergedSettings as Record<string, unknown>)[field] = value;
				}
			}

			return JSON.stringify(mergedSettings, null, 2);
		});
	}

	private save(): void {
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.globalSettingsLoadError) {
			return;
		}

		const snapshotGlobalSettings = structuredClone(this.globalSettings);
		const modifiedFields = new Set(this.modifiedFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedNestedFields);

		this.enqueueWrite("global", () => {
			this.persistScopedSettings("global", snapshotGlobalSettings, modifiedFields, modifiedNestedFields);
		});
	}

	private saveProjectSettings(settings: Settings): void {
		this.assertProjectTrustedForWrite();
		this.projectSettings = structuredClone(settings);
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.projectSettingsLoadError) {
			return;
		}

		const snapshotProjectSettings = structuredClone(this.projectSettings);
		const modifiedFields = new Set(this.modifiedProjectFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedProjectNestedFields);
		this.enqueueWrite("project", () => {
			this.persistScopedSettings("project", snapshotProjectSettings, modifiedFields, modifiedNestedFields);
		});
	}

	private updateProjectSettings(field: keyof Settings, update: (settings: Settings) => void): void {
		this.assertProjectTrustedForWrite();
		const projectSettings = structuredClone(this.projectSettings);
		update(projectSettings);
		this.markProjectModified(field);
		this.saveProjectSettings(projectSettings);
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}

	drainErrors(): SettingsError[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}

	setLastChangelogVersion(version: string): void {
		this.globalSettings.lastChangelogVersion = version;
		this.markModified("lastChangelogVersion");
		this.save();
	}

	getRadiusIntroShown(): boolean {
		return this.settings.radiusIntroShown === true;
	}

	setRadiusIntroShown(): void {
		this.globalSettings.radiusIntroShown = true;
		this.markModified("radiusIntroShown");
		this.save();
	}

	getExtensionChangelogVersion(key: string): string | undefined {
		return this.settings.extensionChangelogVersions?.[key];
	}

	setExtensionChangelogVersion(key: string, version: string): void {
		this.globalSettings.extensionChangelogVersions = {
			...(this.globalSettings.extensionChangelogVersions ?? {}),
			[key]: version,
		};
		this.markModified("extensionChangelogVersions", key);
		this.save();
	}

	/** One-time startup hint about transparent disk compression; also the global switch for it. */
	getSessionDiskCompressionWarning(): boolean {
		return this.globalSettings.sessionDiskCompressionWarning ?? SETTINGS_DEFAULTS.sessionDiskCompressionWarning;
	}

	setSessionDiskCompressionWarning(enabled: boolean): void {
		this.globalSettings.sessionDiskCompressionWarning = enabled;
		this.markModified("sessionDiskCompressionWarning");
		this.save();
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultProvider(provider: string): void {
		this.globalSettings.defaultProvider = provider;
		this.markModified("defaultProvider");
		this.save();
	}

	setDefaultModel(modelId: string): void {
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultModel");
		this.save();
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.globalSettings.defaultProvider = provider;
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultProvider");
		this.markModified("defaultModel");
		this.save();
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || SETTINGS_DEFAULTS.steeringMode;
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.steeringMode = mode;
		this.markModified("steeringMode");
		this.save();
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || SETTINGS_DEFAULTS.followUpMode;
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.followUpMode = mode;
		this.markModified("followUpMode");
		this.save();
	}

	getThemeSetting(): string | undefined {
		const value = this.settings.theme;
		if (typeof value === "string") return value;
		return undefined;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	setTheme(theme: string): void {
		this.globalSettings.theme = theme;
		this.markModified("theme");
		this.save();
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.globalSettings.defaultThinkingLevel = level;
		this.markModified("defaultThinkingLevel");
		this.save();
	}

	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		return this.settings.modelThinkingLevels?.[`${provider}/${modelId}`];
	}

	getAllModelThinkingLevels(): Record<string, ThinkingLevel> {
		return { ...(this.settings.modelThinkingLevels ?? {}) };
	}

	setModelThinkingLevel(provider: string, modelId: string, level: ThinkingLevel): void {
		if (!this.globalSettings.modelThinkingLevels) {
			this.globalSettings.modelThinkingLevels = {};
		}
		this.globalSettings.modelThinkingLevels[`${provider}/${modelId}`] = level;
		this.markModified("modelThinkingLevels");
		this.save();
	}

	removeModelThinkingLevel(provider: string, modelId: string): void {
		if (!this.globalSettings.modelThinkingLevels) return;
		delete this.globalSettings.modelThinkingLevels[`${provider}/${modelId}`];
		if (Object.keys(this.globalSettings.modelThinkingLevels).length === 0) {
			delete this.globalSettings.modelThinkingLevels;
		}
		this.markModified("modelThinkingLevels");
		this.save();
	}

	/** Raw policy; request owners apply defaults and validation. See [settings](../../docs/settings.md#response-checkpoints). */
	getResponseCheckpointExclude(): string[] | undefined {
		return this.settings.responseCheckpointExclude;
	}

	/** Raw policy; request owners apply defaults and validation. */
	getResponseCheckpointMode(): ResponseCheckpointModeSetting | undefined {
		return this.settings.responseCheckpointMode;
	}

	setResponseCheckpointMode(mode: ResponseCheckpointModeSetting): void {
		this.globalSettings.responseCheckpointMode = mode;
		this.markModified("responseCheckpointMode");
		this.save();
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? SETTINGS_DEFAULTS.transport;
	}

	setTransport(transport: TransportSetting): void {
		this.globalSettings.transport = transport;
		this.markModified("transport");
		this.save();
	}

	getSessionShareDestination(): SessionShareDestination {
		const destination = this.settings.sessionShareDestination;
		return destination === "gist" || destination === "radius"
			? destination
			: SETTINGS_DEFAULTS.sessionShareDestination;
	}

	setSessionShareDestination(destination: SessionShareDestination): void {
		this.globalSettings.sessionShareDestination = destination;
		this.markModified("sessionShareDestination");
		this.save();
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? SETTINGS_DEFAULTS.compaction.enabled;
	}

	setCompactionEnabled(enabled: boolean): void {
		if (!this.globalSettings.compaction) {
			this.globalSettings.compaction = {};
		}
		this.globalSettings.compaction.enabled = enabled;
		this.markModified("compaction", "enabled");
		this.save();
	}

	private getCompactionTokenSetting(
		field: keyof CompactionModelOverride,
		model?: Pick<Model<string>, "provider" | "id">,
	): number {
		const compaction = this.settings.compaction;
		const ordinary = compaction?.[field];
		if (ordinary !== undefined && (typeof ordinary !== "number" || !Number.isSafeInteger(ordinary) || ordinary < 0)) {
			throw new Error(
				`Invalid compaction.${field} setting: ${String(ordinary)}. Expected a non-negative safe integer.`,
			);
		}

		const modelKey = model ? `${model.provider}/${model.id}` : undefined;
		const entry = modelKey !== undefined ? compaction?.modelOverrides?.[modelKey] : undefined;
		if (entry !== undefined && !isMergeableObject(entry)) {
			throw new Error(
				`Invalid compaction.modelOverrides["${modelKey}"] setting: ${String(entry)}. Expected an object.`,
			);
		}
		const override = entry?.[field];
		if (override !== undefined && (typeof override !== "number" || !Number.isSafeInteger(override) || override < 0)) {
			throw new Error(
				`Invalid compaction.modelOverrides["${modelKey}"].${field} setting: ${String(override)}. Expected a non-negative safe integer.`,
			);
		}
		return override ?? ordinary ?? DEFAULT_COMPACTION_TOKEN_SETTINGS[field];
	}

	getCompactionBackgroundEnabled(): boolean {
		return this.settings.compaction?.background ?? SETTINGS_DEFAULTS.compaction.background;
	}

	setCompactionBackgroundEnabled(enabled: boolean): void {
		if (!this.globalSettings.compaction) {
			this.globalSettings.compaction = {};
		}
		this.globalSettings.compaction.background = enabled;
		this.markModified("compaction", "background");
		this.save();
	}

	/**
	 * Earliest-start guard for background summarization, as a fraction of the compaction
	 * threshold, or undefined when `compaction.background` is off. The actual start point
	 * is `threshold - min(32768, (1 - ratio) * threshold)`.
	 */
	getCompactionBackgroundStartRatio(): number | undefined {
		const compaction = this.settings.compaction;
		if (!(compaction?.background ?? SETTINGS_DEFAULTS.compaction.background)) return undefined;
		const ratio = compaction?.backgroundStartRatio;
		if (ratio !== undefined && (typeof ratio !== "number" || !(ratio > 0 && ratio < 1))) {
			throw new Error(
				`Invalid compaction.backgroundStartRatio setting: ${String(ratio)}. Expected a number greater than 0 and less than 1.`,
			);
		}
		return ratio ?? SETTINGS_DEFAULTS.compaction.backgroundStartRatio;
	}

	getCompactionReserveTokens(model?: Pick<Model<string>, "provider" | "id">): number {
		return this.getCompactionTokenSetting("reserveTokens", model);
	}

	getCompactionKeepRecentTokens(model?: Pick<Model<string>, "provider" | "id">): number {
		return this.getCompactionTokenSetting("keepRecentTokens", model);
	}

	/** Resolve each token setting through model override, ordinary setting, then built-in default. */
	getCompactionSettings(model?: Pick<Model<string>, "provider" | "id">): {
		enabled: boolean;
		reserveTokens: number;
		keepRecentTokens: number;
	} {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(model),
			keepRecentTokens: this.getCompactionKeepRecentTokens(model),
		};
	}

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? SETTINGS_DEFAULTS.branchSummary.reserveTokens,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? SETTINGS_DEFAULTS.branchSummary.skipPrompt,
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? SETTINGS_DEFAULTS.branchSummary.skipPrompt;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? SETTINGS_DEFAULTS.retry.enabled;
	}

	setRetryEnabled(enabled: boolean): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.enabled = enabled;
		this.markModified("retry", "enabled");
		this.save();
	}

	getRetrySettings(): {
		enabled: boolean;
		maxRetries: number;
		baseDelayMs: number;
		maxAgentDelayMs: number;
		nonRetryableErrorPatterns?: string[];
	} {
		const nonRetryableErrorPatterns = normalizeNonRetryableErrorPatterns(
			this.settings.retry?.nonRetryableErrorPatterns ?? SETTINGS_DEFAULTS.retry.nonRetryableErrorPatterns,
		);
		return {
			enabled: this.getRetryEnabled(),
			maxRetries: this.settings.retry?.maxRetries ?? SETTINGS_DEFAULTS.retry.maxRetries,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? SETTINGS_DEFAULTS.retry.baseDelayMs,
			maxAgentDelayMs: this.settings.retry?.maxAgentDelayMs ?? SETTINGS_DEFAULTS.retry.maxAgentDelayMs,
			...(nonRetryableErrorPatterns ? { nonRetryableErrorPatterns } : {}),
		};
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.globalSettings.httpIdleTimeoutMs = Math.floor(timeoutMs);
		this.markModified("httpIdleTimeoutMs");
		this.save();
	}

	/** Read from global settings only because warming costs money. */
	getCacheWarmingMode(): CacheWarmingMode {
		const mode = this.globalSettings.cacheWarming;
		return mode !== undefined && CACHE_WARMING_MODES.includes(mode) ? mode : SETTINGS_DEFAULTS.cacheWarming;
	}

	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.globalSettings.cacheWarming = mode;
		this.markModified("cacheWarming");
		this.save();
	}

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs:
				this.settings.retry?.provider?.maxRetryDelayMs ?? SETTINGS_DEFAULTS.retry.provider.maxRetryDelayMs,
		};
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getThinkingDisplayMode(): ThinkingDisplayMode {
		const mode = this.settings.thinkingDisplay;
		return mode === "preview" || mode === "expanded" || mode === "collapsed"
			? mode
			: SETTINGS_DEFAULTS.thinkingDisplay;
	}

	setThinkingDisplayMode(mode: ThinkingDisplayMode): void {
		this.globalSettings.thinkingDisplay = mode;
		this.markModified("thinkingDisplay");
		this.save();
	}

	getExternalEditorCommand(): string {
		const configuredEditor = this.settings.externalEditor;
		if (typeof configuredEditor === "string" && configuredEditor.trim() !== "") {
			return configuredEditor;
		}
		const environmentEditor = process.env.VISUAL || process.env.EDITOR;
		if (environmentEditor) {
			return environmentEditor;
		}
		return process.platform === "win32" ? "notepad" : "nano";
	}

	getShellPath(): string | undefined {
		const shellPath = this.settings.shellPath;
		return shellPath ? normalizePath(shellPath) : shellPath;
	}

	setShellPath(path: string | undefined): void {
		this.globalSettings.shellPath = path;
		this.markModified("shellPath");
		this.save();
	}

	getQuietStartup(): QuietStartup {
		const value = this.settings.quietStartup;
		return value === true || value === "header" ? value : SETTINGS_DEFAULTS.quietStartup;
	}

	getSlowHookThresholdMs(kind: "sync" | "async"): number {
		const key = kind === "sync" ? "slowSyncHookThresholdMs" : "slowAsyncHookThresholdMs";
		try {
			return parseTimeoutSetting(this.settings[key], key) ?? SETTINGS_DEFAULTS[key];
		} catch {
			return SETTINGS_DEFAULTS[key];
		}
	}

	getShowStartupDiagnostics(): boolean {
		return this.settings.showStartupDiagnostics ?? SETTINGS_DEFAULTS.showStartupDiagnostics;
	}

	setQuietStartup(quiet: QuietStartup): void {
		this.globalSettings.quietStartup = quiet;
		this.markModified("quietStartup");
		this.save();
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.globalSettings.defaultProjectTrust;
		return value === "always" || value === "never" ? value : SETTINGS_DEFAULTS.defaultProjectTrust;
	}

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void {
		this.globalSettings.defaultProjectTrust = defaultProjectTrust;
		this.markModified("defaultProjectTrust");
		this.save();
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.globalSettings.shellCommandPrefix = prefix;
		this.markModified("shellCommandPrefix");
		this.save();
	}

	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.globalSettings.npmCommand = command ? [...command] : undefined;
		this.markModified("npmCommand");
		this.save();
	}

	getUpdateMirrors(): string[] | undefined {
		return this.globalSettings.updateMirrors?.slice();
	}

	setUpdateMirrors(mirrors: string[] | undefined): void {
		this.globalSettings.updateMirrors = mirrors?.slice();
		this.markModified("updateMirrors");
		this.save();
	}

	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? SETTINGS_DEFAULTS.collapseChangelog;
	}

	setCollapseChangelog(collapse: boolean): void {
		this.globalSettings.collapseChangelog = collapse;
		this.markModified("collapseChangelog");
		this.save();
	}

	getEnableAnalytics(): boolean {
		return this.settings.enableAnalytics ?? SETTINGS_DEFAULTS.enableAnalytics;
	}

	getTrackingId(): string | undefined {
		return this.settings.trackingId;
	}

	/** Set the analytics opt-in preference; generates a tracking identifier on first opt-in */
	setEnableAnalytics(enabled: boolean): void {
		this.globalSettings.enableAnalytics = enabled;
		this.markModified("enableAnalytics");
		if (enabled && !this.globalSettings.trackingId) {
			this.globalSettings.trackingId = randomUUID();
			this.markModified("trackingId");
		}
		this.save();
	}

	/**
	 * Stable ID of this installation, e.g. sent to OpenAI as its agent host ID.
	 * Created on first use. Project settings are ignored so a committed project
	 * settings file cannot give every clone the same ID.
	 */
	getOrCreateDeviceId(): string {
		if (!this.globalSettings.deviceId) {
			this.globalSettings.deviceId = randomUUID();
			this.markModified("deviceId");
			this.save();
		}
		return this.globalSettings.deviceId;
	}

	getDisableBuiltinPackages(): boolean {
		return (this.globalSettings.disableBuiltinPackages ?? SETTINGS_DEFAULTS.disableBuiltinPackages) === true;
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	setPackages(packages: PackageSource[] | undefined, disabledPackages?: string[]): void {
		if (packages !== undefined) {
			this.globalSettings.packages = packages;
			this.markModified("packages");
		}
		if (disabledPackages !== undefined) {
			this.globalSettings.disabledPackages = disabledPackages;
			this.markModified("disabledPackages");
		}
		this.save();
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.updateProjectSettings("packages", (settings) => {
			settings.packages = packages;
		});
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.globalSettings.extensions = paths;
		this.markModified("extensions");
		this.save();
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.updateProjectSettings("extensions", (settings) => {
			settings.extensions = paths;
		});
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.globalSettings.skills = paths;
		this.markModified("skills");
		this.save();
	}

	setProjectSkillPaths(paths: string[]): void {
		this.updateProjectSettings("skills", (settings) => {
			settings.skills = paths;
		});
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.globalSettings.prompts = paths;
		this.markModified("prompts");
		this.save();
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.updateProjectSettings("prompts", (settings) => {
			settings.prompts = paths;
		});
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.globalSettings.themes = paths;
		this.markModified("themes");
		this.save();
	}

	setProjectThemePaths(paths: string[]): void {
		this.updateProjectSettings("themes", (settings) => {
			settings.themes = paths;
		});
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? SETTINGS_DEFAULTS.enableSkillCommands;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.globalSettings.enableSkillCommands = enabled;
		this.markModified("enableSkillCommands");
		this.save();
	}

	getCollapseExpandedInput(): boolean {
		return this.settings.collapseExpandedInput ?? SETTINGS_DEFAULTS.collapseExpandedInput;
	}

	setCollapseExpandedInput(enabled: boolean): void {
		this.globalSettings.collapseExpandedInput = enabled;
		this.markModified("collapseExpandedInput");
		this.save();
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities> {
		const terminal = this.settings.terminal;
		const images = terminal?.images;
		return {
			...(images === "kitty" || images === "iterm2" ? { images } : images === false ? { images: null } : {}),
			...(typeof terminal?.trueColor === "boolean" ? { trueColor: terminal.trueColor } : {}),
			...(typeof terminal?.hyperlinks === "boolean" ? { hyperlinks: terminal.hyperlinks } : {}),
		};
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? SETTINGS_DEFAULTS.terminal.showImages;
	}

	setShowImages(show: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showImages = show;
		this.markModified("terminal", "showImages");
		this.save();
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return SETTINGS_DEFAULTS.terminal.imageWidthCells;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.imageWidthCells = Math.max(1, Math.floor(width));
		this.markModified("terminal", "imageWidthCells");
		this.save();
	}

	getClearOnShrink(): boolean {
		// Settings takes precedence, then the legacy environment flag, then the distribution default.
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		if (process.env.PI_CLEAR_ON_SHRINK === "1") return true;
		return SETTINGS_DEFAULTS.terminal.clearOnShrink;
	}

	setClearOnShrink(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.clearOnShrink = enabled;
		this.markModified("terminal", "clearOnShrink");
		this.save();
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? SETTINGS_DEFAULTS.terminal.showTerminalProgress;
	}

	setShowTerminalProgress(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showTerminalProgress = enabled;
		this.markModified("terminal", "showTerminalProgress");
		this.save();
	}

	getTuiMode(): TuiMode {
		return this.settings.tuiMode === "regular" ? "regular" : SETTINGS_DEFAULTS.tuiMode;
	}

	setTuiMode(mode: TuiMode): void {
		this.globalSettings.tuiMode = mode;
		this.markModified("tuiMode");
		this.save();
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint"
			? "resume-hint"
			: SETTINGS_DEFAULTS.fullscreenExitOutput;
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.globalSettings.fullscreenExitOutput = output;
		this.markModified("fullscreenExitOutput");
		this.save();
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : SETTINGS_DEFAULTS.fullscreenScrollbar;
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.globalSettings.fullscreenScrollbar = mode;
		this.markModified("fullscreenScrollbar");
		this.save();
	}

	getFullscreenCopyOnSelect(): boolean {
		return this.settings.fullscreenCopyOnSelect ?? SETTINGS_DEFAULTS.fullscreenCopyOnSelect;
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		this.globalSettings.fullscreenCopyOnSelect = enabled;
		this.markModified("fullscreenCopyOnSelect");
		this.save();
	}

	getFullscreenWheelScrollLines(): WheelScrollLines {
		const lines = this.settings.fullscreenWheelScrollLines;
		return typeof lines === "number" && Number.isFinite(lines)
			? Math.max(1, Math.min(100, Math.floor(lines)))
			: SETTINGS_DEFAULTS.fullscreenWheelScrollLines;
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		this.globalSettings.fullscreenWheelScrollLines =
			lines === "auto" ? lines : Math.max(1, Math.min(100, Math.floor(lines)));
		this.markModified("fullscreenWheelScrollLines");
		this.save();
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? SETTINGS_DEFAULTS.images.autoResize;
	}

	setImageAutoResize(enabled: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? SETTINGS_DEFAULTS.images.blockImages;
	}

	setBlockImages(blocked: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}

	/** Returns undefined when the timeout is disabled (negative setting). */
	getModelRefreshTimeoutMs(): number | undefined {
		const value = this.settings.models?.refreshTimeoutMs;
		if (value === undefined) return SETTINGS_DEFAULTS.models.refreshTimeoutMs;
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new Error(`Invalid models.refreshTimeoutMs setting: ${String(value)}`);
		}
		return value < 0 ? undefined : Math.floor(value);
	}

	setModelRefreshTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs)) {
			throw new Error(`Invalid models.refreshTimeoutMs setting: ${String(timeoutMs)}`);
		}
		if (!this.globalSettings.models) {
			this.globalSettings.models = {};
		}
		this.globalSettings.models.refreshTimeoutMs = Math.floor(timeoutMs);
		this.markModified("models", "refreshTimeoutMs");
		this.save();
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	/** The effective background tool policy; conflicting or invalid settings never widen it. */
	getBackgroundToolPolicy(): BackgroundToolPolicy {
		return structuredClone(this.lastValidBackgroundToolPolicy);
	}

	/** The resolved `defaultTools` selection, or undefined when no settings layer sets it. */
	getDefaultTools(): string[] | undefined {
		const tools = this.settings.defaultTools;
		if (tools === undefined) return undefined;
		return resolveDefaultTools(Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : []);
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.globalSettings.enabledModels = patterns;
		this.markModified("enabledModels");
		this.save();
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? SETTINGS_DEFAULTS.doubleEscapeAction;
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.globalSettings.doubleEscapeAction = action;
		this.markModified("doubleEscapeAction");
		this.save();
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : SETTINGS_DEFAULTS.treeFilterMode;
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.globalSettings.treeFilterMode = mode;
		this.markModified("treeFilterMode");
		this.save();
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.PI_HARDWARE_CURSOR === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.globalSettings.showHardwareCursor = enabled;
		this.markModified("showHardwareCursor");
		this.save();
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? SETTINGS_DEFAULTS.editorPaddingX;
	}

	setEditorPaddingX(padding: number): void {
		this.globalSettings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		this.markModified("editorPaddingX");
		this.save();
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : SETTINGS_DEFAULTS.outputPad;
	}

	setOutputPad(padding: 0 | 1): void {
		this.globalSettings.outputPad = padding;
		this.markModified("outputPad");
		this.save();
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? SETTINGS_DEFAULTS.autocompleteMaxVisible;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.globalSettings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		this.markModified("autocompleteMaxVisible");
		this.save();
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? SETTINGS_DEFAULTS.markdown.codeBlockIndent;
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : SETTINGS_DEFAULTS.markdown.mermaid;
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.markModified("markdown", "mermaid");
		this.save();
	}

	getShowLinkUrls(): boolean {
		return this.settings.markdown?.showLinkUrls ?? SETTINGS_DEFAULTS.markdown.showLinkUrls;
	}

	setShowLinkUrls(show: boolean): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.showLinkUrls = show;
		this.markModified("markdown", "showLinkUrls");
		this.save();
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}

	/** Which transcript notices to show, with defaults filled in. */
	getNotices(): Required<NoticeSettings> {
		return { ...SETTINGS_DEFAULTS.notices, ...this.settings.notices };
	}

	/** Show or hide one transcript notice. Writes only that key, so the other notices keep following their defaults. */
	setNotice(key: keyof NoticeSettings, shown: boolean): void {
		this.globalSettings.notices = { ...this.globalSettings.notices, [key]: shown };
		this.markModified("notices", key);
		this.save();
	}

	/** Sources excluded from embedded-Bun fallback for extension and local MCP subprocesses. */
	getExtensionNodeFallbackExclude(): string[] {
		return [...(this.settings.extensionNodeFallbackExclude ?? SETTINGS_DEFAULTS.extensionNodeFallbackExclude)];
	}

	/** How extension child processes see the Bun-backed node/npm/npx/corepack toolchain. */
	getExtensionNodeToolchain(): "auto" | "bundled" | "system" | "off" {
		const value = this.settings.extensionNodeToolchain;
		if (value === "bundled" || value === "system" || value === "off" || value === "auto") return value;
		return "auto";
	}

	/** Persist the toolchain mode and apply it to this process. */
	setExtensionNodeToolchain(mode: "auto" | "bundled" | "system" | "off"): void {
		this.globalSettings.extensionNodeToolchain = mode;
		this.markModified("extensionNodeToolchain");
		this.save();
		setExtensionNodeToolchainMode(mode);
	}
}
