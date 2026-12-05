import { BASE_EXTENSION_DEFAULTS } from "./extension-node-fallback-policy.ts";
export { BASE_EXTENSION_DEFAULTS };
import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS } from "@earendil-works/pi-ai/utils/retry";

/** Runtime defaults shared by settings accessors and the published JSON Schema. */
export const SETTINGS_DEFAULTS = {
	sessionDiskCompressionWarning: true,
	transport: "auto",
	sessionShareDestination: "auto",
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	compaction: {
		enabled: true,
		reserveTokens: 16384,
		keepRecentTokens: 20000,
		background: false,
		backgroundStartRatio: 0.85,
	},
	branchSummary: {
		reserveTokens: 16384,
		skipPrompt: false,
	},
	retry: {
		enabled: true,
		maxRetries: 9,
		nonRetryableErrorPatterns: [
			"quota threshold",
			"使用上限",
			"quota exhausted",
			"exceeded your current quota",
			"usage limit reached",
			"usage limit exceeded",
			"usage_limit_reached",
			"spending limit reached",
			"insufficient balance",
			"insufficient credits",
			"credit balance is too low",
			"credits exhausted",
		],
		baseDelayMs: 2000,
		maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		provider: {
			maxRetryDelayMs: 60000,
		},
	},
	thinkingDisplay: "preview",
	quietStartup: false,
	slowSyncHookThresholdMs: -1,
	slowAsyncHookThresholdMs: -1,
	showStartupDiagnostics: false,
	defaultProjectTrust: "ask",
	collapseChangelog: false,
	enableAnalytics: false,
	enableSkillCommands: true,
	collapseExpandedInput: true,
	terminal: {
		showImages: true,
		imageWidthCells: 60,
		clearOnShrink: false,
		showTerminalProgress: false,
	},
	images: {
		autoResize: true,
		blockImages: false,
	},
	doubleEscapeAction: "tree",
	treeFilterMode: "default",
	editorPaddingX: 0,
	outputPad: 1,
	autocompleteMaxVisible: 5,
	markdown: {
		codeBlockIndent: "  ",
		mermaid: "streaming",
		showLinkUrls: false,
	},
	warnings: {
		anthropicExtraUsage: true,
	},
	notices: {
		cacheMisses: false,
		cacheWarming: false,
		compactionCosts: false,
		reasoningDrops: false,
	},
	codemode: {
		mode: "on",
		inlineBudget: 0,
	},
	models: {
		refreshTimeoutMs: 60_000,
	},
	cacheWarming: "idle",
	// Distribution defaults override these base values with explicit properties later in the object.
	...BASE_EXTENSION_DEFAULTS,
	tuiMode: "fullscreen",
	fullscreenExitOutput: "transcript",
	fullscreenScrollbar: "auto",
	fullscreenCopyOnSelect: true,
	fullscreenWheelScrollLines: "auto",
} as const;
