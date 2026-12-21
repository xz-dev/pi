/**
 * Extension loader.
 *
 * The default follows the install plan: a prebundle when one was recorded, otherwise jiti.
 * A bundle that fails to evaluate falls back to jiti in the same process. `PI_EXTENSION_LOADER=jiti`
 * forces jiti, and `PI_EXTENSION_LOADER=bun-native` forces Bun's loader on the original source.
 * Node has no Bun loader, so a recorded bundle is imported through jiti there.
 *
 */

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Provider } from "@earendil-works/pi-ai";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type { KeyId } from "@earendil-works/pi-tui";
import type { createJiti } from "jiti";
import { CONFIG_DIR_NAME, getAgentDir, isBunBinary, isBundledNode, isBunRuntime } from "../../config.ts";
import { canonicalizePath, pathsEqual, resolvePath } from "../../utils/paths.ts";
import { createEventBus, type EventBus } from "../event-bus.ts";
import type { ExecOptions } from "../exec.ts";
import { execCommand } from "../exec.ts";
import { allowsMcpNodeFallback } from "../extension-node-fallback-policy.ts";
import { setMcpNodeFallbackPolicy } from "../mcp-node-fallback.ts";
import { type McpServerConfig, McpServerRegistry, validateMcpServerConfig } from "../mcp-servers.ts";
import { readPiManifest } from "../pi-manifest.ts";
import { sessionProcessRegistries } from "../process-ownership.ts";
import {
	createSyntheticSourceInfo,
	getResourcePathKey,
	getSyntheticPathSource,
	isSyntheticPath,
} from "../source-info.ts";
import { time } from "../timings.ts";
import type { ModelRouteRequest, VirtualModelDefinition } from "../virtual-models.ts";
import { getExtensionOrigin } from "./origin.ts";
import type {
	EntryRenderer,
	Extension,
	ExtensionAPI,
	ExtensionFactory,
	ExtensionRuntime,
	ExtensionVirtualModel,
	LoadExtensionsResult,
	MarkdownMessageType,
	MarkdownTransformer,
	MarkdownTransformerOptions,
	MessageRenderer,
	PendingNamespace,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
	ToolNamespace,
	ToolRendererResolver,
	UsageRecord,
} from "./types.ts";
import {
	attributeExtensionNodeFallbackEntry,
	installExtensionNodeFallbackBunPlugin,
} from "./node-fallback-bun-plugin.ts";
import type { ToolRenderers } from "./types.ts";
import {
	bindExtensionNodeFallbackCallback,
	type ExtensionNodeFallbackOwner,
	type ExtensionNodeFallbackPolicy,
	extensionNodeFallbackExclusions,
	normalizeExtensionNodeFallbackPolicy,
	registerExtensionNodeFallbackOwner,
	registeredExtensionNodeFallbackAllowed,
	runWithExtensionNodeFallbackOwner,
	setExtensionNodeFallbackExclusions,
} from "./node-fallback-owner.ts";
import { extensionNodeFallbackLoaderOptions } from "./node-fallback-transform.ts";

const require = createRequire(import.meta.url);

import { extensionJitiFsCacheDir } from "./extension-jiti-prewarm.ts";
import {
	extensionInstallRevision,
	findExtensionLoadPlan,
	noteExtensionLoad,
	prepareInstalledExtension,
} from "./extension-load-plan.ts";
import { countExtensionFallback } from "./extension-startup-diagnostics.ts";
import {
	beginStartupFreshnessRound,
	endStartupFreshnessRound,
	readStartupDecision,
	verifyStartupDecision,
} from "./extension-startup-store.ts";
import {
	clearVerifiedExtensionArtifacts,
	registerExtensionNodeFallbackVirtualModules,
	registerVerifiedExtensionArtifact,
} from "./node-fallback-bun-plugin.ts";
import { invalidateChangedCommonJsRecords } from "./node-fallback-commonjs.ts";

const isNodeSeaBinary =
	("sea" in process.features && process.features.sea === true) ||
	process.getBuiltinModule("node:sea")?.isSea() === true;
const isTypeScriptSourceRuntime = !isBunBinary && path.extname(fileURLToPath(import.meta.url)) === ".ts";
const usesEmbeddedModules = isBunBinary || isNodeSeaBinary || isBundledNode;

let createJitiPromise: Promise<typeof createJiti> | undefined;

function getCreateJiti(): Promise<typeof createJiti> {
	createJitiPromise ??= (usesEmbeddedModules ? import("./jiti-static-loader.ts") : import("./jiti-loader.ts")).then(
		(module) => module.createJiti,
	);
	return createJitiPromise;
}

/** Which loader will import the next extension. Unset follows the install plan, then jiti. */
export function extensionLoaderKind(): "bun-native" | "jiti" | "installed" {
	const requested = process.env.PI_EXTENSION_LOADER;
	if (requested === "bun-native") return "bun-native";
	if (requested === "jiti" || requested === "legacy") return "jiti";
	return "installed";
}

let virtualModulesPromise: Promise<Record<string, unknown>> | undefined;

function getVirtualModules(): Promise<Record<string, unknown>> {
	virtualModulesPromise ??= import("./virtual-modules.ts").then((modules) => {
		if (isBunBinary) modules.registerBunCodingAgentModule();
		return modules.VIRTUAL_MODULES;
	});
	return virtualModulesPromise;
}

/**
 * Get aliases for jiti (used in built Node.js mode).
 * In compiled binary mode, virtualModules is used instead.
 */
let _aliases: Record<string, string> | null = null;

function getAliases(): Record<string, string> {
	if (_aliases) return _aliases;

	const __dirname = path.dirname(fileURLToPath(import.meta.url));
	const packageIndex = path.resolve(__dirname, "../..", "index.js");

	const typeboxEntry = require.resolve("typebox");
	const typeboxCompileEntry = require.resolve("typebox/compile");
	const typeboxValueEntry = require.resolve("typebox/value");

	const packagesRoot = path.resolve(__dirname, "../../../../");
	const resolveWorkspaceOrImport = (workspaceRelativePath: string, specifier: string): string => {
		const workspacePath = path.join(packagesRoot, workspaceRelativePath);
		if (fs.existsSync(workspacePath)) {
			return workspacePath;
		}
		return fileURLToPath(import.meta.resolve(specifier));
	};

	const piCodingAgentEntry = packageIndex;
	const piAgentCoreEntry = resolveWorkspaceOrImport("agent/dist/index.js", "@earendil-works/pi-agent-core");
	const piTuiEntry = resolveWorkspaceOrImport("tui/dist/index.js", "@earendil-works/pi-tui");
	// Extensions resolve the pi-ai root to the extension view: the compat
	// entrypoint (a strict superset of the core entrypoint) plus TypeBox's Type,
	// Static and TSchema, so extensions using the old global API and pi-ai's
	// former TypeBox re-exports keep working.
	const piAiCompatEntry = path.resolve(__dirname, "pi-ai-extension-view.js");
	const piAiModelsEntry = resolveWorkspaceOrImport("ai/dist/models.js", "@earendil-works/pi-ai/models");
	const piAiOauthEntry = resolveWorkspaceOrImport("ai/dist/oauth.js", "@earendil-works/pi-ai/oauth");
	const piAiProvidersEntry = resolveWorkspaceOrImport(
		"ai/dist/providers/all.js",
		"@earendil-works/pi-ai/providers/all",
	);

	_aliases = {
		"@earendil-works/pi-coding-agent": piCodingAgentEntry,
		"@earendil-works/pi-agent-core": piAgentCoreEntry,
		"@earendil-works/pi-tui": piTuiEntry,
		"@earendil-works/pi-ai/providers/all": piAiProvidersEntry,
		"@earendil-works/pi-ai/compat": piAiCompatEntry,
		"@earendil-works/pi-ai/models": piAiModelsEntry,
		"@earendil-works/pi-ai/oauth": piAiOauthEntry,
		"@earendil-works/pi-ai": piAiCompatEntry,
		"@mariozechner/pi-coding-agent": piCodingAgentEntry,
		"@mariozechner/pi-agent-core": piAgentCoreEntry,
		"@mariozechner/pi-tui": piTuiEntry,
		"@mariozechner/pi-ai/providers/all": piAiProvidersEntry,
		"@mariozechner/pi-ai/compat": piAiCompatEntry,
		"@mariozechner/pi-ai/models": piAiModelsEntry,
		"@mariozechner/pi-ai/oauth": piAiOauthEntry,
		"@mariozechner/pi-ai": piAiCompatEntry,
		typebox: typeboxEntry,
		"typebox/compile": typeboxCompileEntry,
		"typebox/value": typeboxValueEntry,
		"@sinclair/typebox": typeboxEntry,
		"@sinclair/typebox/compile": typeboxCompileEntry,
		"@sinclair/typebox/value": typeboxValueEntry,
	};

	return _aliases;
}

type HandlerFn = (...args: unknown[]) => unknown;

let extensionCacheCwd: string | undefined;
let extensionCacheGeneration = 0;
const extensionCache = new Map<string, ExtensionFactory>();

interface ExtensionCacheToken {
	cwd: string;
	generation: number;
}

export function clearExtensionCache(): void {
	extensionCache.clear();
	extensionCacheCwd = undefined;
	extensionCacheGeneration++;
	clearVerifiedExtensionArtifacts();
	invalidateChangedCommonJsRecords();
}

function useExtensionCacheCwd(cwd: string): ExtensionCacheToken {
	const resolvedCwd = resolvePath(cwd);
	if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
		clearExtensionCache();
	}
	extensionCacheCwd = resolvedCwd;
	return { cwd: resolvedCwd, generation: extensionCacheGeneration };
}

/**
 * Create a runtime with throwing stubs for action methods.
 * Runner.bindCore() replaces these with real implementations.
 */
export function createExtensionRuntime(): ExtensionRuntime {
	const notInitialized = () => {
		throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	};
	const state: { staleMessage?: string } = {};
	const eventBusUnsubscribers = new Set<() => void>();
	const assertActive = () => {
		if (state.staleMessage) {
			throw new Error(state.staleMessage);
		}
	};

	const runtime: ExtensionRuntime = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		appendEntry: notInitialized,
		appendUsage: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		getSettings: notInitialized,
		setActiveTools: notInitialized,
		// registerTool() is valid during extension load; refresh is only needed post-bind.
		refreshTools: () => {},
		getCommands: notInitialized,
		setModel: () => Promise.reject(new Error("Extension runtime not initialized")),
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
		flagValues: new Map(),
		pendingProviderRegistrations: [],
		pendingNativeProviderRegistrations: [],
		mcpServers: new McpServerRegistry(),
		pendingNamespaces: new Map(),
		pendingVirtualModelRegistrations: [],
		createContext: notInitialized,
		assertActive,
		invalidate: (message) => {
			if (state.staleMessage) return;
			state.staleMessage =
				message ??
				"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";
			for (const unsubscribe of eventBusUnsubscribers) unsubscribe();
			eventBusUnsubscribers.clear();
		},
		trackEventBusSubscription: (unsubscribe) => {
			let active = true;
			const trackedUnsubscribe = () => {
				if (!active) return;
				active = false;
				eventBusUnsubscribers.delete(trackedUnsubscribe);
				unsubscribe();
			};
			eventBusUnsubscribers.add(trackedUnsubscribe);
			return trackedUnsubscribe;
		},
		// Nothing can show an error yet. The runner replaces this when it is created.
		reportError: () => {},
		// Pre-bind: queue registrations so bindCore() can flush them once the
		// model registry is available. bindCore() replaces both with direct calls.
		registerProvider: (name, config, extensionPath = "<unknown>") => {
			runtime.pendingProviderRegistrations.push({ name, config, extensionPath });
		},
		registerNativeProvider: (provider, extensionPath = "<unknown>") => {
			runtime.pendingNativeProviderRegistrations.push({ provider, extensionPath });
		},
		unregisterProvider: (name) => {
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);
			runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter(
				(r) => r.provider.id !== name,
			);
		},
		registerVirtualModel: (definition, extensionPath = "<unknown>") => {
			runtime.pendingVirtualModelRegistrations.push({ definition, extensionPath });
		},
		unregisterVirtualModel: (provider, id) => {
			runtime.pendingVirtualModelRegistrations = runtime.pendingVirtualModelRegistrations.filter(
				({ definition }) => definition.provider !== provider || definition.id !== id,
			);
		},
	};

	return runtime;
}

/**
 * Create the ExtensionAPI for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
const DEFAULT_MARKDOWN_MESSAGE_TYPES: readonly MarkdownMessageType[] = ["user", "assistant", "assistant-thinking"];

function createExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
	owner: ExtensionNodeFallbackOwner,
): { api: ExtensionAPI; commit: () => void; discard: () => void } {
	const pendingFlagValues = new Map<string, boolean | string>();
	const pendingRuntimeChanges: Array<() => void> = [];
	const loadingUnsubscribers: Array<() => void> = [];
	let state: "loading" | "active" | "failed" = "loading";
	const assertActive = () => {
		if (state === "failed") {
			throw new Error(`Extension "${extension.path}" failed to load and its API is no longer active.`);
		}
		runtime.assertActive();
	};
	const applyRuntimeChange = (change: () => void) => {
		if (state === "loading") pendingRuntimeChanges.push(change);
		else change();
	};
	const clearPending = () => {
		pendingFlagValues.clear();
		pendingRuntimeChanges.length = 0;
		loadingUnsubscribers.length = 0;
	};

	const ownedCallback = <Args extends unknown[], Result>(
		callback: (...args: Args) => Result,
	): ((...args: Args) => Result) => bindExtensionNodeFallbackCallback(owner, callback);

	const api = {
		// Registration methods - write to extension
		on(event: string, handler: HandlerFn, options?: { uninterruptible?: boolean }): () => void {
			assertActive();
			const registeredHandler: HandlerFn = ownedCallback(handler);
			const list = extension.handlers.get(event) ?? [];
			list.push(registeredHandler);
			if (event === "message_end" && options?.uninterruptible === true) {
				extension.uninterruptibleHandlers?.add(registeredHandler);
			}
			extension.handlers.set(event, list);

			return () => {
				const handlers = extension.handlers.get(event);
				if (!handlers) return;
				const handlerIndex = handlers.indexOf(registeredHandler);
				if (handlerIndex === -1) return;
				handlers.splice(handlerIndex, 1);
				if (handlers.length === 0) extension.handlers.delete(event);
			};
		},

		registerTool(tool: ToolDefinition): void {
			assertActive();
			if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`,
				);
			}
			const ownedTool: ToolDefinition = {
				...tool,
				execute: ownedCallback(tool.execute),
				...(tool.prepareArguments ? { prepareArguments: ownedCallback(tool.prepareArguments) } : {}),
				...(tool.reachesTools ? { reachesTools: ownedCallback(tool.reachesTools) } : {}),
				...(tool.prepareLoadout ? { prepareLoadout: ownedCallback(tool.prepareLoadout) } : {}),
				...(tool.renderCall ? { renderCall: ownedCallback(tool.renderCall) } : {}),
				...(tool.renderResult ? { renderResult: ownedCallback(tool.renderResult) } : {}),
			};
			extension.tools.set(tool.name, {
				definition: ownedTool,
				sourceInfo: extension.sourceInfo,
			});
			runtime.refreshTools();
		},

		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			assertActive();
			if (typeof name !== "string" || name.length === 0) {
				throw new Error(
					`Command registered by extension "${extension.path}" must have a non-empty string name. Use pi.registerCommand("name", { description, handler }).`,
				);
			}
			if (typeof options?.handler !== "function") {
				throw new Error(`Command "/${name}" registered by extension "${extension.path}" must define handler().`);
			}
			extension.commands.set(name, {
				name,
				sourceInfo: extension.sourceInfo,
				...options,
				handler: ownedCallback(options.handler),
				...(options.getArgumentCompletions
					? { getArgumentCompletions: ownedCallback(options.getArgumentCompletions) }
					: {}),
			});
		},

		registerShortcut(
			shortcut: KeyId,
			options: {
				description?: string;
				handler: (ctx: import("./types.ts").ExtensionContext) => Promise<void> | void;
			},
		): void {
			assertActive();
			extension.shortcuts.set(shortcut, {
				shortcut,
				extensionPath: extension.path,
				...options,
				handler: ownedCallback(options.handler),
			});
		},

		registerFlag(
			name: string,
			options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
		): void {
			assertActive();
			if (options.default !== undefined && typeof options.default !== options.type) {
				throw new Error(
					`Invalid default for flag "${name}": expected ${options.type}, got ${typeof options.default}`,
				);
			}
			extension.flags.set(name, { name, extensionPath: extension.path, ...options });
			if (options.default !== undefined && !runtime.flagValues.has(name)) {
				if (state === "loading") {
					if (!pendingFlagValues.has(name)) pendingFlagValues.set(name, options.default);
				} else {
					runtime.flagValues.set(name, options.default);
				}
			}
		},

		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			assertActive();
			extension.messageRenderers.set(customType, ownedCallback(renderer) as MessageRenderer);
		},

		registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void {
			assertActive();
			extension.markdownTransformer = {
				transformer: ownedCallback(transformer),
				messageTypes: new Set(options?.messageTypes ?? DEFAULT_MARKDOWN_MESSAGE_TYPES),
			};
		},

		registerEntryRenderer<T>(customType: string, renderer: EntryRenderer<T>): void {
			assertActive();
			extension.entryRenderers ??= new Map();
			extension.entryRenderers.set(customType, ownedCallback(renderer) as EntryRenderer);
		},

		registerToolRenderer(resolver: ToolRendererResolver): void {
			assertActive();
			extension.toolRenderers ??= [];
			extension.toolRenderers.push(
				ownedCallback((toolName, next) => {
					let passed: ToolRenderers | undefined;
					const renderers = resolver(toolName, () => {
						passed = next();
						return passed;
					});
					if (!renderers) return renderers;
					// A passthrough of the next resolver's functions must stay identical.
					const keep = <Fn extends (...args: never[]) => unknown>(fn: Fn | undefined, base: Fn | undefined) =>
						fn && fn !== base ? ownedCallback(fn) : fn;
					return {
						...(renderers.renderShell ? { renderShell: renderers.renderShell } : {}),
						...(renderers.renderCall ? { renderCall: keep(renderers.renderCall, passed?.renderCall) } : {}),
						...(renderers.renderResult
							? { renderResult: keep(renderers.renderResult, passed?.renderResult) }
							: {}),
					};
				}) as ToolRendererResolver,
			);
		},

		// Flag access - checks extension registered it, reads from runtime
		getFlag(name: string): boolean | string | undefined {
			assertActive();
			if (!extension.flags.has(name)) return undefined;
			return runtime.flagValues.has(name) ? runtime.flagValues.get(name) : pendingFlagValues.get(name);
		},

		// Action methods - delegate to shared runtime
		sendMessage(message, options): void {
			assertActive();
			runtime.sendMessage(message, options, getExtensionOrigin(extension.sourceInfo));
		},

		sendUserMessage(content, options): void {
			assertActive();
			runtime.sendUserMessage(content, options, getExtensionOrigin(extension.sourceInfo));
		},

		appendEntry(customType: string, data?: unknown): void {
			assertActive();
			runtime.appendEntry(customType, data);
		},

		appendUsage(record: UsageRecord): void {
			assertActive();
			runtime.appendUsage(record);
		},

		setSessionName(name: string): void {
			assertActive();
			runtime.setSessionName(name);
		},

		getSessionName(): string | undefined {
			assertActive();
			return runtime.getSessionName();
		},

		setLabel(entryId: string, label: string | undefined): void {
			assertActive();
			runtime.setLabel(entryId, label);
		},

		exec(command: string, args: string[], options?: ExecOptions) {
			assertActive();
			return runWithExtensionNodeFallbackOwner(owner, () =>
				execCommand(command, args, options?.cwd ?? cwd, options, {
					registry: sessionProcessRegistries.get(runtime),
					purpose: `extension ${extension.path} pi.exec`,
					provenance: { toolName: "pi.exec", toolCallId: crypto.randomUUID(), extensionPath: extension.path },
				}),
			);
		},

		getActiveTools(): string[] {
			assertActive();
			return runtime.getActiveTools();
		},

		getAllTools() {
			assertActive();
			return runtime.getAllTools();
		},

		registerPendingNamespace(namespace: ToolNamespace, ready: Promise<unknown>) {
			assertActive();
			const entry: PendingNamespace = { namespace, ready: ready.then(() => undefined) };
			runtime.pendingNamespaces.set(namespace.name, entry);
			// A later declaration of the name replaced this one; its end is the later one's. Readers see a failure.
			const end = () => {
				if (runtime.pendingNamespaces.get(namespace.name) === entry)
					runtime.pendingNamespaces.delete(namespace.name);
			};
			entry.ready.then(end, end);
		},

		getPendingNamespaces() {
			assertActive();
			return [...runtime.pendingNamespaces.values()];
		},

		getSettings() {
			assertActive();
			return runtime.getSettings();
		},

		setActiveTools(toolNames: string[]): void {
			assertActive();
			runtime.setActiveTools(toolNames);
		},

		getCommands() {
			assertActive();
			return runtime.getCommands();
		},

		setModel(model) {
			assertActive();
			return runtime.setModel(model);
		},

		getThinkingLevel() {
			assertActive();
			return runtime.getThinkingLevel();
		},

		setThinkingLevel(level) {
			assertActive();
			runtime.setThinkingLevel(level);
		},

		registerProvider(providerOrName: Provider | string, config?: ProviderConfig) {
			assertActive();
			if (typeof providerOrName === "string") {
				if (!config) throw new Error("Provider config is required when registering by name");
				applyRuntimeChange(() => runtime.registerProvider(providerOrName, config, extension.path));
				return;
			}
			applyRuntimeChange(() => runtime.registerNativeProvider(providerOrName, extension.path));
		},

		unregisterProvider(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterProvider(name, extension.path));
		},

		registerMcpServer(name: string, config: McpServerConfig) {
			assertActive();
			const validated = validateMcpServerConfig(name, config);
			if (typeof validated === "string") {
				throw new Error(`Invalid MCP server registered by extension "${extension.path}": ${validated}`);
			}
			const owner = runtime.mcpServers.get(name)?.extensionPath;
			if (owner !== undefined && owner !== extension.path) {
				throw new Error(`MCP server "${name}" is already registered by extension "${owner}"`);
			}
			// Names that differ only in `-` and `_` would share a namespace.
			const clash = runtime.mcpServers
				.list()
				.find((server) => server.name !== name && mcpNamespace(server.name) === mcpNamespace(name));
			if (clash) throw new Error(`MCP server "${name}" conflicts with registered server "${clash.name}"`);
			const server = { name, config: structuredClone(validated), extensionPath: extension.path };
			applyRuntimeChange(() => runtime.mcpServers.register(server));
		},

		unregisterMcpServer(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.mcpServers.unregister(name, extension.path));
		},

		getMcpServers() {
			assertActive();
			return runtime.mcpServers.list();
		},

		registerVirtualModel<TState>(model: ExtensionVirtualModel<TState>) {
			assertActive();
			// Routing runs after the runner binds, so the context is created per request. The state
			// comes from the session branch that this router wrote.
			const definition: VirtualModelDefinition = {
				...model,
				route: (request) => model.route(request as ModelRouteRequest<TState>, runtime.createContext()),
			};
			applyRuntimeChange(() => runtime.registerVirtualModel(definition, extension.path));
		},

		unregisterVirtualModel(provider: string, id: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterVirtualModel(provider, id));
		},

		events: {
			emit(channel, data) {
				assertActive();
				eventBus.emit(channel, data);
			},
			on(channel, handler) {
				assertActive();
				// Report a throwing handler like other extension errors. The event bus would print it with
				// console.error, which draws over the interactive TUI (#11264).
				const reportingHandler = async (data: unknown) => {
					try {
						await runWithExtensionNodeFallbackOwner(owner, () => handler(data));
					} catch (error) {
						runtime.reportError({
							extensionPath: extension.path,
							event: `events:${channel}`,
							error: error instanceof Error ? error.message : String(error),
							stack: error instanceof Error ? error.stack : undefined,
						});
					}
				};
				const unsubscribe = runtime.trackEventBusSubscription(eventBus.on(channel, reportingHandler));
				if (state === "loading") loadingUnsubscribers.push(unsubscribe);
				return unsubscribe;
			},
		},
	} as ExtensionAPI;

	// MCP servers can reconnect after the registering callback returned. Read the exclusion list and the
	// registrar registry at query time so pre-trust corrections apply without rebuilding this closure.
	setMcpNodeFallbackPolicy(api, (serverName, registeringExtensionPath) => {
		if (!allowsMcpNodeFallback(extensionNodeFallbackExclusions(runtime), serverName)) return false;
		if (registeringExtensionPath === undefined) return true;
		if (registeringExtensionPath === extension.path || registeringExtensionPath === extension.resolvedPath) {
			return owner.allowed;
		}
		return registeredExtensionNodeFallbackAllowed(runtime, registeringExtensionPath) ?? false;
	});

	return {
		api,
		commit: () => {
			if (state !== "loading") return;
			runtime.assertActive();
			for (const [name, value] of pendingFlagValues) {
				if (!runtime.flagValues.has(name)) runtime.flagValues.set(name, value);
			}
			for (const apply of pendingRuntimeChanges) apply();
			state = "active";
			clearPending();
		},
		discard: () => {
			if (state !== "loading") return;
			state = "failed";
			for (const unsubscribe of loadingUnsubscribers) unsubscribe();
			clearPending();
		},
	};
}

function isCurrentCacheToken(cacheToken: ExtensionCacheToken | undefined): cacheToken is ExtensionCacheToken {
	return (
		cacheToken !== undefined &&
		extensionCacheCwd === cacheToken.cwd &&
		extensionCacheGeneration === cacheToken.generation
	);
}

async function loadWithBunNative(
	extensionPath: string,
	cacheToken: ExtensionCacheToken | undefined,
	owner: ExtensionNodeFallbackOwner | undefined,
): Promise<ExtensionFactory | undefined> {
	if (!isBunRuntime) {
		throw new Error("PI_EXTENSION_LOADER=bun-native requires the Bun runtime");
	}
	// Loaded only on this path so Node keeps deferring jiti and the virtual-module graph.
	// Bundles import the same fallback module objects jiti's rewrite selects.
	registerExtensionNodeFallbackVirtualModules();
	const nativeLoader = await import("./bun-native-loader.ts");
	const factory = await nativeLoader.loadWithBunNativeExtensionLoader(extensionPath, owner);
	if (typeof factory !== "function") return undefined;
	if (isCurrentCacheToken(cacheToken)) extensionCache.set(extensionPath, factory);
	return factory;
}

async function loadWithJiti(
	extensionPath: string,
	cacheToken: ExtensionCacheToken | undefined,
	owner: ExtensionNodeFallbackOwner | undefined,
): Promise<ExtensionFactory | undefined> {
	// Under Bun this branch is the compiled-binary loader: jiti/static, tryNative off, rewrite plugin.
	// The non-static jiti entry's Babel hook does not run under Bun (`_transform is not a function`).
	// Node never installs the plugin; it still rewrites child_process imports through jiti.
	const emulateReleaseBunLoader = isBunRuntime;
	const staticCreateJiti = () => import("./jiti-static-loader.ts").then((module) => module.createJiti);
	if (emulateReleaseBunLoader) {
		await installExtensionNodeFallbackBunPlugin({ createJiti: staticCreateJiti, virtualModules: getVirtualModules });
	}
	if (owner) attributeExtensionNodeFallbackEntry(extensionPath);
	const createJitiImpl = emulateReleaseBunLoader ? await staticCreateJiti() : await getCreateJiti();
	const fallbackLoader = extensionNodeFallbackLoaderOptions();
	const mergeVirtualModules = (base: Record<string, unknown> | undefined) => ({
		virtualModules: { ...base, ...fallbackLoader.virtualModule },
	});
	// The cache key does not include Babel plugins. The Bun loader and prewarm share one directory
	// and the same transform, so a hit is the rewritten source. Node keeps the cache off.
	const transformOptions = emulateReleaseBunLoader
		? {
				transformOptions: fallbackLoader.transformOptions,
				fsCache: extensionJitiFsCacheDir(),
				interopDefault: true as const,
			}
		: { transformOptions: fallbackLoader.transformOptions, fsCache: false as const };
	// Compiled binaries and the bundled Node distribution use embedded modules.
	// Source TypeScript reuses host modules and root tsconfig paths. Unbundled
	// Node builds use dist aliases and do not need the bundled virtual modules.
	const resolutionOptions =
		usesEmbeddedModules || emulateReleaseBunLoader
			? { ...mergeVirtualModules(await getVirtualModules()), tryNative: false, ...transformOptions }
			: isTypeScriptSourceRuntime
				? { ...mergeVirtualModules(await getVirtualModules()), tsconfigPaths: true, ...transformOptions }
				: { alias: getAliases(), ...mergeVirtualModules(undefined), ...transformOptions };
	const jiti = createJitiImpl(import.meta.url, {
		moduleCache: false,
		...resolutionOptions,
	});

	const loadModule = () => jiti.import(extensionPath, { default: true });
	const module = owner ? await runWithExtensionNodeFallbackOwner(owner, loadModule) : await loadModule();
	const factory = module as ExtensionFactory;
	if (typeof factory !== "function") {
		return undefined;
	}
	if (isCurrentCacheToken(cacheToken)) {
		extensionCache.set(extensionPath, factory);
	}
	return factory;
}

function packageRootForEntry(filename: string): string | undefined {
	let directory = path.dirname(filename);
	for (;;) {
		if (fs.existsSync(path.join(directory, "package.json"))) return directory;
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

async function ensureStartupDecision(extensionPath: string) {
	const existing = readStartupDecision(extensionPath);
	if (existing && verifyStartupDecision(existing).ok) return existing;
	const root = packageRootForEntry(extensionPath);
	const manifestPath = root ? path.join(root, "package.json") : undefined;
	let managed = false;
	if (root && manifestPath && fs.existsSync(manifestPath)) {
		try {
			const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { pi?: { extensions?: string[] } };
			managed = (manifest.pi?.extensions ?? []).some(
				(entry) => canonicalizePath(path.resolve(root, entry)) === extensionPath,
			);
		} catch {
			managed = false;
		}
	}
	await prepareInstalledExtension(root ?? path.dirname(extensionPath), {
		entries: [extensionPath],
		...(managed ? {} : { packagePlan: "skip" as const }),
		...(managed && root ? { revision: extensionInstallRevision(root) } : {}),
	});
	const decision = readStartupDecision(extensionPath);
	if (decision && verifyStartupDecision(decision).ok) return decision;
	return undefined;
}

async function loadBundle(
	bundlePath: string,
	extensionPath: string,
	cacheToken: ExtensionCacheToken | undefined,
	owner: ExtensionNodeFallbackOwner | undefined,
	verified: boolean,
): Promise<ExtensionFactory | undefined> {
	if (verified && isBunRuntime) {
		await installExtensionNodeFallbackBunPlugin({
			createJiti: () => import("./jiti-static-loader.ts").then((module) => module.createJiti),
			virtualModules: getVirtualModules,
		});
		registerVerifiedExtensionArtifact(bundlePath);
	}
	const factory = isBunRuntime
		? await loadWithBunNative(bundlePath, undefined, owner)
		: await loadWithJiti(bundlePath, undefined, owner);
	if (typeof factory !== "function") throw new Error("bundle did not export a factory");
	if (isCurrentCacheToken(cacheToken)) extensionCache.set(extensionPath, factory);
	return factory;
}

async function loadInstalledExtension(
	extensionPath: string,
	cacheToken: ExtensionCacheToken | undefined,
	owner: ExtensionNodeFallbackOwner | undefined,
): Promise<ExtensionFactory | undefined> {
	const decision = await ensureStartupDecision(extensionPath);
	const verifiedPath = decision?.choice === "bundle" ? decision.artifact?.path : undefined;
	const hinted = decision ? undefined : findExtensionLoadPlan(extensionPath);
	const hintedPath =
		hinted?.entry.choice === "bundle" && hinted.bundlePath && fs.existsSync(hinted.bundlePath)
			? hinted.bundlePath
			: undefined;
	const bundlePath = verifiedPath ?? hintedPath;
	if (bundlePath) {
		try {
			const factory = await loadBundle(bundlePath, extensionPath, cacheToken, owner, verifiedPath !== undefined);
			noteExtensionLoad({
				choice: "bundle",
				planned: "bundle",
				reason: decision?.reason ?? hinted?.entry.reason ?? "prebundle",
				entry: extensionPath,
				actualPath: bundlePath,
				hit: verifiedPath !== undefined,
			});
			return factory;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			countExtensionFallback();
			const factory = await loadWithJiti(extensionPath, cacheToken, owner);
			// The bundle may have run top-level code before throwing. jiti evaluates the original source again.
			noteExtensionLoad({
				choice: "jiti",
				planned: "bundle",
				reason: `bundle failed (${message}); side effects from the bundle's top-level evaluation may already have run`,
				entry: extensionPath,
				actualPath: extensionPath,
				hit: false,
			});
			return factory;
		}
	}
	const factory = await loadWithJiti(extensionPath, cacheToken, owner);
	noteExtensionLoad({
		choice: "jiti",
		planned: decision?.choice ?? hinted?.entry.choice ?? "jiti",
		reason: decision?.reason ?? hinted?.entry.reason ?? "no install plan",
		entry: extensionPath,
		actualPath: extensionPath,
		hit: decision?.choice === "jiti",
	});
	return factory;
}

async function loadExtensionModule(
	extensionPath: string,
	cacheToken?: ExtensionCacheToken,
	owner?: ExtensionNodeFallbackOwner,
) {
	if (isCurrentCacheToken(cacheToken)) {
		const cachedFactory = extensionCache.get(extensionPath);
		if (cachedFactory) {
			return cachedFactory;
		}
	}

	const canonicalExtensionPath = canonicalizePath(extensionPath);
	const kind = extensionLoaderKind();
	if (kind === "bun-native") return loadWithBunNative(canonicalExtensionPath, cacheToken, owner);
	if (kind === "jiti") {
		const factory = await loadWithJiti(canonicalExtensionPath, cacheToken, owner);
		noteExtensionLoad({
			choice: "jiti",
			planned: "jiti",
			reason: "PI_EXTENSION_LOADER=jiti",
			entry: canonicalExtensionPath,
			actualPath: canonicalExtensionPath,
			hit: false,
		});
		return factory;
	}
	return loadInstalledExtension(canonicalExtensionPath, cacheToken, owner);
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	const source = getSyntheticPathSource(extensionPath) ?? "local";
	const baseDir = isSyntheticPath(extensionPath) ? undefined : path.dirname(resolvedPath);

	return {
		path: extensionPath,
		resolvedPath,
		sourceInfo: createSyntheticSourceInfo(extensionPath, { source, baseDir }),
		handlers: new Map(),
		uninterruptibleHandlers: new WeakSet(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

async function initializeExtension(
	factory: ExtensionFactory,
	extensionPath: string,
	resolvedPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	owner: ExtensionNodeFallbackOwner,
): Promise<Extension> {
	const extension = createExtension(extensionPath, resolvedPath);
	const load = createExtensionAPI(extension, runtime, cwd, eventBus, owner);
	try {
		await runWithExtensionNodeFallbackOwner(owner, () => factory(load.api));
		load.commit();
	} catch (error) {
		load.discard();
		throw error;
	}
	time(`${extensionPath} factory`, "extensions");
	return extension;
}

async function loadExtension(
	extensionPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	cacheToken?: ExtensionCacheToken,
	policy?: ExtensionNodeFallbackPolicy,
): Promise<{ extension: Extension | null; error: string | null }> {
	const resolvedPath = resolvePath(extensionPath, cwd);

	try {
		const resolvedPolicy = normalizeExtensionNodeFallbackPolicy(policy);
		const owner = registerExtensionNodeFallbackOwner(
			runtime,
			extensionPath,
			resolvedPath,
			resolvedPolicy.isExtensionAllowed(resolvedPath),
		);
		const factory = await loadExtensionModule(resolvedPath, cacheToken, owner);
		time(`${extensionPath} module import`, "extensions");
		if (!factory) {
			return { extension: null, error: `Extension does not export a valid factory function: ${extensionPath}` };
		}

		const extension = await initializeExtension(factory, extensionPath, resolvedPath, cwd, eventBus, runtime, owner);

		return { extension, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	extensionPath = "<inline>",
	policy?: ExtensionNodeFallbackPolicy,
): Promise<Extension> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedPolicy = normalizeExtensionNodeFallbackPolicy(policy);
	setExtensionNodeFallbackExclusions(runtime, resolvedPolicy.exclusions);
	const owner = registerExtensionNodeFallbackOwner(
		runtime,
		extensionPath,
		extensionPath,
		resolvedPolicy.isExtensionAllowed(extensionPath),
	);
	return initializeExtension(factory, extensionPath, extensionPath, resolvedCwd, eventBus, runtime, owner);
}

/**
 * Load extensions from paths.
 */
async function loadExtensionsInternal(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
	useCache = false,
	policy?: ExtensionNodeFallbackPolicy,
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const warnings: Array<{ path: string; warning: string }> = [];
	beginStartupFreshnessRound();
	try {
		const cacheToken = useCache ? useExtensionCacheCwd(cwd) : undefined;
		const resolvedCwd = cacheToken?.cwd ?? resolvePath(cwd);
		const resolvedEventBus = eventBus ?? createEventBus();
		const resolvedRuntime = runtime ?? createExtensionRuntime();
		const resolvedPolicy = normalizeExtensionNodeFallbackPolicy(policy);
		setExtensionNodeFallbackExclusions(resolvedRuntime, resolvedPolicy.exclusions);

		for (const extPath of paths) {
			const { extension, error } = await loadExtension(
				extPath,
				resolvedCwd,
				resolvedEventBus,
				resolvedRuntime,
				cacheToken,
				resolvedPolicy,
			);

			if (error) {
				errors.push({ path: extPath, error });
				continue;
			}

			if (extension) {
				extensions.push(extension);
			}
		}

		return {
			extensions,
			errors,
			warnings,
			runtime: resolvedRuntime,
		};
	} finally {
		endStartupFreshnessRound();
	}
}

export async function loadExtensions(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
	policy?: ExtensionNodeFallbackPolicy,
): Promise<LoadExtensionsResult> {
	return loadExtensionsInternal(paths, cwd, eventBus, runtime, false, policy);
}

export async function loadExtensionsCached(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
	policy?: ExtensionNodeFallbackPolicy,
): Promise<LoadExtensionsResult> {
	return loadExtensionsInternal(paths, cwd, eventBus, runtime, true, policy);
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Resolve extension entry points from a directory.
 *
 * Checks for:
 * 1. package.json with "pi.extensions" field -> returns declared paths
 * 2. index.ts or index.js -> returns the index file
 *
 * Returns resolved paths or null if no entry points found.
 */
function resolveExtensionEntries(dir: string): string[] | null {
	// Check for package.json with "pi" field first
	const packageJsonPath = path.join(dir, "package.json");
	if (fs.existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries: string[] = [];
			for (const extPath of manifest.extensions) {
				const resolvedExtPath = path.resolve(dir, extPath);
				if (fs.existsSync(resolvedExtPath)) {
					entries.push(resolvedExtPath);
				}
			}
			if (entries.length > 0) {
				return entries;
			}
		}
	}

	// Check for index.ts or index.js
	const indexTs = path.join(dir, "index.ts");
	const indexJs = path.join(dir, "index.js");
	if (fs.existsSync(indexTs)) {
		return [indexTs];
	}
	if (fs.existsSync(indexJs)) {
		return [indexJs];
	}

	return null;
}

/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/* /index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/* /package.json` with "pi" field → load what it declares
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
function discoverExtensionsInDir(dir: string): string[] {
	if (!fs.existsSync(dir)) {
		return [];
	}

	const discovered: string[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);

			// 1. Direct files: *.ts or *.js
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				discovered.push(entryPath);
				continue;
			}

			// 2 & 3. Subdirectories
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const entries = resolveExtensionEntries(entryPath);
				if (entries) {
					discovered.push(...entries);
				}
			}
		}
	} catch {
		return [];
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	agentDir: string = getAgentDir(),
	eventBus?: EventBus,
): Promise<LoadExtensionsResult> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const allPaths: string[] = [];
	const seen = new Set<string>();

	const addPaths = (paths: string[]) => {
		for (const p of paths) {
			const pathKey = getResourcePathKey(p);
			if (!seen.has(pathKey)) {
				seen.add(pathKey);
				allPaths.push(p);
			}
		}
	};

	// 1. Project-local extensions: cwd/${CONFIG_DIR_NAME}/extensions/
	const localExtDir = path.join(resolvedCwd, CONFIG_DIR_NAME, "extensions");
	addPaths(discoverExtensionsInDir(localExtDir));

	// 2. Global extensions: agentDir/extensions/
	const globalExtDir = path.join(resolvedAgentDir, "extensions");
	addPaths(discoverExtensionsInDir(globalExtDir));

	// 3. Explicitly configured paths
	for (const p of configuredPaths) {
		const resolved = resolvePath(p, resolvedCwd);
		if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
			// Check for package.json with pi manifest or index.ts
			const entries = resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}
			// No explicit entries - discover individual files in directory
			addPaths(discoverExtensionsInDir(resolved));
			continue;
		}

		addPaths([resolved]);
	}

	return loadExtensions(allPaths, resolvedCwd, eventBus);
}
