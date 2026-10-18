import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type Model,
	type Provider,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import * as sessions from "../src/core/agent-session-runtime.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { restoreStdout } from "../src/core/output-guard.ts";
import type { ExtensionFactory } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { main } from "../src/main.ts";
import { refreshModelCatalogs } from "../src/modes/interactive/model-catalog-refresh.ts";
import { allowNetwork } from "./test-network-env.ts";

function model(id: string, provider = "list-refresh-test"): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000,
		maxTokens: 100,
	};
}

function catalogExtension(options: {
	id?: string;
	getDefaultModelId?: () => string;
	cached?: Model<"openai-completions">;
	cachedKey?: string;
	refreshed?: Model<"openai-completions">;
	failure?: Error;
	onNetworkRefresh?: (key?: string) => void | Promise<void>;
	checkPublished?: () => Promise<void>;
}): ExtensionFactory {
	return (pi) => {
		let models: readonly Model<"openai-completions">[] = options.cached ? [options.cached] : [];
		const provider: Provider<"openai-completions"> = {
			id: options.id ?? "list-refresh-test",
			getDefaultModelId: options.getDefaultModelId,
			name: "List refresh test",
			auth: {
				apiKey: {
					name: "Test API key",
					resolve: async ({ credential }) => {
						if (models.length) await options.checkPublished?.();
						return { auth: { apiKey: credential?.key ?? "test-key" }, source: "test" };
					},
				},
			},
			getModels: () => models,
			refreshModels: async ({ allowNetwork, publish, stored, credential }) => {
				const storedModels = stored?.models.filter(
					(model): model is Model<"openai-completions"> => model.api === "openai-completions",
				);
				if (options.cachedKey && credential?.type === "api_key" && credential.key !== options.cachedKey) {
					await publish({
						update: () => {
							models = [];
						},
					});
				} else if (storedModels && storedModels.length > 0) {
					await publish({
						update: () => {
							models = storedModels;
						},
					});
				}
				if (!allowNetwork) return;
				await options.onNetworkRefresh?.(credential?.type === "api_key" ? credential.key : undefined);
				if (options.failure) throw options.failure;
				if (options.refreshed) {
					await publish({
						persist: { models: [options.refreshed], checkedAt: 1 },
						update: () => {
							models = [options.refreshed!];
						},
					});
				}
			},
			stream: () => {
				throw new Error("unused");
			},
			streamSimple: () => {
				throw new Error("unused");
			},
		};
		pi.registerProvider(provider);
	};
}

describe("--list-models --refresh", () => {
	let tempDir: string;
	let originalAgentDir: string | undefined;
	let originalPiOffline: string | undefined;
	let originalExitCode: typeof process.exitCode;

	beforeEach(() => {
		originalAgentDir = process.env[ENV_AGENT_DIR];
		originalPiOffline = process.env.PI_OFFLINE;
		originalExitCode = process.exitCode;
		allowNetwork();
		tempDir = mkdtempSync(join(tmpdir(), "pi-list-models-refresh-"));
		mkdirSync(join(tempDir, "agent"));
		process.env[ENV_AGENT_DIR] = join(tempDir, "agent");
		process.exitCode = undefined;
		vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
			process.exitCode = code === undefined || code === null ? 0 : code;
			throw new Error(`process.exit(${process.exitCode})`);
		}) as typeof process.exit);
	});

	afterEach(() => {
		restoreStdout();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		process.exitCode = originalExitCode;
		if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = originalAgentDir;
		if (originalPiOffline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = originalPiOffline;
		rmSync(tempDir, { recursive: true, force: true });
	});

	it.each(["cold", "warm", "prefix"])(
		"restores an explicit session model before starting the mode: %s",
		async (scenario) => {
			const requested = { ...model("live"), reasoning: true };
			const saved = SessionManager.create(tempDir, tempDir);
			saved.appendModelChange(requested.provider, requested.id);
			saved.appendThinkingLevelChange("low");
			saved.appendMessage({ role: "user", content: "history", timestamp: Date.now() });
			const refresh = vi.fn();
			const unrelated = vi.fn();
			const create = sessions.createAgentSessionRuntime;
			// Observe the real session before stdin, background refresh or a prompt can run.
			vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
				const runtime = await create(...args);
				try {
					expect(runtime.session.model).toMatchObject({ provider: requested.provider, id: requested.id });
					expect(runtime.session.thinkingLevel).toBe("high");
					expect(runtime.session.messages).toMatchObject([{ role: "user", content: "history" }]);
				} finally {
					await runtime.dispose();
				}
				throw new Error("session verified");
			});
			const flags =
				scenario === "prefix"
					? ["--model", `${requested.provider}/live:high`]
					: ["--provider", requested.provider.toUpperCase(), "--model", "live:high"];
			await expect(
				main(["--session", saved.getSessionFile()!, ...flags], {
					extensionFactories: [
						catalogExtension({
							cached: scenario === "warm" ? requested : undefined,
							refreshed: requested,
							onNetworkRefresh: refresh,
						}),
						catalogExtension({ id: "other", getDefaultModelId: () => "other", onNetworkRefresh: unrelated }),
					],
				}),
			).rejects.toThrow("session verified");
			expect(refresh).toHaveBeenCalledTimes(scenario === "warm" ? 0 : 1);
			expect(unrelated).not.toHaveBeenCalled();
		},
	);

	it.each(["native", "configured", "inline"])("reuses %s discovery once, then allows manual refresh", async (kind) => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
		const requested = model("live");
		if (kind === "configured") {
			writeFileSync(
				join(tempDir, "agent", "models.json"),
				JSON.stringify({
					providers: { [requested.provider]: { name: "Configured", baseUrl: "https://example.test/v1" } },
				}),
			);
		}
		const flags = kind === "inline" ? ["--api-key", "inline-test-key"] : [];
		const refresh = vi.fn();
		const other = vi.fn();
		const create = sessions.createAgentSessionRuntime;
		vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
			const runtime = await create(...args);
			try {
				const models = runtime.session.modelRuntime;
				if (kind === "configured") expect(models.getProvider(requested.provider)?.name).toBe("Configured");
				expect(refresh).toHaveBeenCalledExactlyOnceWith(kind === "inline" ? "inline-test-key" : "test-key");
				expect(other).not.toHaveBeenCalled();
				models.registerNativeProvider({
					...models.getProvider(requested.provider)!,
					id: "registered-later",
					getModels: () => [],
					refreshModels: undefined,
				});
				await models.refresh({ signal: new AbortController().signal });
				expect(models.getModel(requested.provider, requested.id)).toBeDefined();
				expect(refresh).toHaveBeenCalledOnce();
				expect(other).toHaveBeenCalledOnce();
				await models.refresh({ force: true });
				expect(refresh).toHaveBeenCalledTimes(2);
				await models.refresh();
				expect(refresh).toHaveBeenCalledTimes(3);
			} finally {
				await runtime.dispose();
			}
			throw new Error("startup refresh verified");
		});
		await expect(
			main(["--mode", "rpc", "--provider", requested.provider, "--model", requested.id, ...flags], {
				extensionFactories: [
					catalogExtension({ refreshed: requested, onNetworkRefresh: refresh }),
					catalogExtension({ id: "other", onNetworkRefresh: other }),
				],
			}),
		).rejects.toThrow("startup refresh verified");
	});

	it.each(["offline", "missing", "available"])("rechecks a warm catalog under an explicit key: %s", async (kind) => {
		const cached = model("live");
		const refreshed = { ...model(kind === "missing" ? "live-v2" : "live"), name: "New account" };
		const network = vi.fn();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const create = sessions.createAgentSessionRuntime;
		const started = vi.fn();
		vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
			const runtime = await create(...args);
			started();
			try {
				expect(runtime.session.model?.name).toBe(refreshed.name);
			} finally {
				await runtime.dispose();
			}
			throw new Error("session verified");
		});
		const flags = ["--mode", "rpc", "--provider", cached.provider, "--model", cached.id, "--api-key", "other-key"];
		if (kind === "offline") flags.push("--offline");
		await expect(
			main(flags, {
				extensionFactories: [
					catalogExtension({ cached, cachedKey: "test-key", refreshed, onNetworkRefresh: network }),
				],
			}),
		).rejects.toThrow(kind === "available" ? "session verified" : "process.exit(1)");
		expect(started).toHaveBeenCalledTimes(kind === "available" ? 1 : 0);
		if (kind === "offline") expect(network).not.toHaveBeenCalled();
		else expect(network).toHaveBeenCalledExactlyOnceWith("other-key");
	});

	it.each([
		"raw",
		"first",
		"default",
		"changed",
		"stable",
		"explicit",
		"glob-outside",
		"glob-default",
		"glob-bare",
		"glob-literal",
		"glob-spaced",
		"glob-spaced-outside",
		"glob-spaced-prefix",
	])("binds an inline key only to a settled scoped choice: %s", async (scenario) => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const globs: Record<string, string> = {
			"glob-outside": "a/x*",
			"glob-default": "a/z*:high",
			"glob-bare": "z*",
			"glob-literal": "a/z[1m]:high",
			"glob-spaced": "a/ z[1m]:high",
			"glob-spaced-outside": "a/ x[1m]:high",
			"glob-spaced-prefix": "A / Z[1M]:high",
		};
		const glob = globs[scenario];
		const requested = model(glob?.includes("[") ? "z[1m]" : glob ? "z" : "x", "a");
		const warm = model(glob ? "y" : "a/x", "b");
		const network = vi.fn();
		const bind = vi.spyOn(ModelRuntime.prototype, "setRuntimeApiKey");
		const key = "fixture-inline";
		const create = sessions.createAgentSessionRuntime;
		const started = vi.fn();
		vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
			const runtime = await create(...args);
			const { session } = runtime;
			try {
				started(session.model?.provider);
				expect(session.isStartupModelPending).toBe(false);
				await session.modelRuntime.refresh();
				expect(session.model?.provider).toBe(scenario === "explicit" ? "a" : "b");
			} finally {
				await runtime.dispose();
			}
			throw new Error("session verified");
		});
		if (scenario === "default" || glob) {
			writeFileSync(
				join(tempDir, "agent", "settings.json"),
				JSON.stringify({ defaultProvider: "a", defaultModel: requested.id }),
			);
		}
		const scope = glob
			? `b/y,${glob}`
			: scenario === "raw"
				? "a/x"
				: scenario === "first"
					? "a/x,b/a/x"
					: "b/a/x,a/x";
		const flags = scenario === "explicit" ? ["--provider", "a", "--model", "x"] : [];
		const accepted = ["stable", "explicit", "glob-outside", "glob-spaced-outside"].includes(scenario);
		await expect(
			main(["--mode", "rpc", "--no-session", "--models", scope, "--api-key", key, ...flags], {
				extensionFactories: [
					catalogExtension({ id: "a", refreshed: requested, onNetworkRefresh: network }),
					catalogExtension({
						id: "b",
						cached: warm,
						cachedKey: scenario === "changed" ? "test-key" : undefined,
					}),
				],
			}),
		).rejects.toThrow(accepted ? "session verified" : "process.exit(1)");
		expect(error.mock.calls.flat().join(" ")).not.toContain(key);
		if (accepted) {
			const provider = scenario === "explicit" ? "a" : "b";
			expect(started).toHaveBeenCalledExactlyOnceWith(provider);
			expect(bind.mock.calls.map(([id]) => id)).toEqual([provider]);
			expect(network).toHaveBeenCalledExactlyOnceWith(scenario === "explicit" ? key : "test-key");
		} else {
			expect(started).not.toHaveBeenCalled();
			expect(network).not.toHaveBeenCalled();
			expect(bind.mock.calls.map(([id]) => id)).toEqual(scenario === "changed" ? ["b"] : []);
			expect(error.mock.calls.flat().join(" ")).toContain("--model");
		}
	});

	it.each(["unknown", "bare", "offline", "failed", "missing", "empty"])(
		"does not start a fallback session: %s",
		async (scenario) => {
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const refresh = vi.fn();
			const unrelated = vi.fn();
			const flags =
				scenario === "bare" ? [] : ["--provider", scenario === "unknown" ? "unknown" : "list-refresh-test"];
			if (scenario === "offline") flags.push("--offline");
			await expect(
				main(["--mode", "rpc", ...flags, "--model", "unique-missing-model"], {
					extensionFactories: [
						catalogExtension({
							refreshed: scenario === "missing" ? model("unique-missing-model-v2") : undefined,
							failure: scenario === "failed" ? new Error("403 private detail") : undefined,
							onNetworkRefresh: refresh,
						}),
						catalogExtension({ id: "other", getDefaultModelId: () => "other", onNetworkRefresh: unrelated }),
					],
				}),
			).rejects.toThrow("process.exit(1)");
			expect(unrelated).not.toHaveBeenCalled();
			expect(refresh).toHaveBeenCalledTimes(["missing", "failed", "empty"].includes(scenario) ? 1 : 0);
			const output = error.mock.calls.flat().join("\n");
			expect(output).not.toContain("private detail");
			if (scenario === "unknown") expect(output).toContain("Unknown provider");
			else if (scenario === "bare" || scenario === "missing") expect(output).toContain("not found");
			else expect(output).toContain("pi --refresh --list-models");
		},
	);

	it.each(["default", "scope", "history", "explicit", "partial", "switch", "edit", "thinking", "retry", "missing"])(
		"resolves startup intent from the authenticated catalog: %s",
		async (scenario) => {
			vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
			const requested = { ...model("family/live"), reasoning: true };
			const first = { ...model("first", "static"), reasoning: true };
			const patterns = [`${requested.provider}/${requested.id}:low`, "static/first:high"];
			writeFileSync(
				join(tempDir, "agent", "settings.json"),
				JSON.stringify({
					defaultProvider: scenario === "history" ? first.provider : requested.provider,
					defaultModel: scenario === "history" ? first.id : requested.id,
					enabledModels: scenario === "default" ? undefined : patterns,
				}),
			);
			const flags: string[] = [];
			if (scenario === "explicit") flags.push("--model", `${requested.provider}/${requested.id}:high`);
			if (scenario === "scope") flags.push("--models", `${requested.provider}/**:minimal`);
			if (scenario === "history") {
				const saved = SessionManager.create(tempDir, tempDir);
				saved.appendModelChange(requested.provider, requested.id);
				saved.appendThinkingLevelChange("high");
				saved.appendMessage({ role: "user", content: "history", timestamp: Date.now() });
				flags.push("--session", saved.getSessionFile()!);
			}
			const network = vi.fn();
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const extension = {
				refreshed: scenario === "missing" ? model("different") : requested,
				onNetworkRefresh: network,
				failure: scenario === "retry" ? new Error("private detail") : undefined,
			};
			const create = sessions.createAgentSessionRuntime;
			vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
				const runtime = await create(...args);
				const { session } = runtime;
				try {
					expect(network).toHaveBeenCalledTimes(scenario === "explicit" ? 1 : 0);
					expect(runtime.diagnostics).toEqual([]);
					if (scenario === "switch") await session.setModel(first);
					if (scenario === "edit") session.setScopedModels([]);
					if (scenario === "thinking") session.setThinkingLevel("minimal");
					const before = session.sessionManager.getEntries().length;
					await session.modelRuntime.refresh();
					if (scenario === "retry") {
						expect(session.model?.id).toBe(first.id);
						expect(error.mock.calls.flat().join(" ")).toContain("pi --refresh --list-models");
						expect(error.mock.calls.flat().join(" ")).not.toContain("private detail");
						extension.failure = undefined;
						await session.modelRuntime.refresh({ force: true });
					}
					expect(network).toHaveBeenCalledTimes(scenario === "retry" ? 2 : 1);
					if (scenario === "missing") {
						expect(session.scopedModels.map(({ model }) => model.id)).toEqual([first.id]);
						expect(session.model?.id).toBe(first.id);
						expect(error.mock.calls.flat().join(" ")).toContain(`No models match pattern "${patterns[0]}"`);
						throw new Error("startup verified");
					}
					expect(error.mock.calls.flat().join(" ")).not.toMatch(/No models match|Could not restore/);
					const scope =
						scenario === "default" || scenario === "edit"
							? []
							: scenario === "scope"
								? [requested.id]
								: [requested.id, first.id];
					expect(session.scopedModels.map(({ model }) => model.id)).toEqual(scope);
					if (scenario === "switch" || scenario === "edit") {
						expect(session.model?.id).toBe(first.id);
					} else {
						expect(session.model?.id).toBe(requested.id);
						const levels: Record<string, string> = {
							default: "medium",
							scope: "minimal",
							thinking: "minimal",
							history: "high",
							explicit: "high",
						};
						expect(session.thinkingLevel).toBe(levels[scenario] ?? "low");
					}
					expect(session.sessionManager.getEntries()).toHaveLength(before);
				} finally {
					await runtime.dispose();
				}
				throw new Error("startup verified");
			});
			await expect(
				main(["--mode", "rpc", ...flags], {
					extensionFactories: [
						catalogExtension(extension),
						catalogExtension({ id: first.provider, cached: first }),
					],
				}),
			).rejects.toThrow("startup verified");
		},
	);

	it.each([
		"prompt",
		"custom",
		"manual",
		"explicit",
		"replacement",
		"failed",
		"no-default",
		"glob",
		"abort",
		"late",
		"persist",
		"ready-first",
		"ready-bare",
		"named-glob",
		"named-glob-custom",
		"bracket-literal",
		"suffix-literal",
		"bracket-thinking",
		"auth-failure",
		"raw-default",
		"raw-later",
		"bare",
		"bare-fuzzy",
	])("never dispatches a first turn to a provisional fallback: %s", async (scenario) => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
		const bare = scenario === "bare" || scenario === "bare-fuzzy";
		const raw = scenario === "raw-default" || scenario === "raw-later";
		const namedGlob = scenario.startsWith("named-glob");
		const literal =
			scenario === "bracket-literal" ? "m[1m]" : scenario === "suffix-literal" ? "static/first:free" : undefined;
		const bracketThinking = scenario === "bracket-thinking";
		const requested = model(
			bracketThinking
				? "static/m[1m]"
				: (literal ??
						(namedGlob
							? "static/new"
							: bare
								? "cold-unique"
								: scenario === "ready-bare"
									? "first"
									: "family/live")),
		);
		const reference = `${requested.provider}/${requested.id}`;
		let fallbackId = "first";
		if (raw) fallbackId = reference;
		if (scenario === "bare-fuzzy") fallbackId = "cold-unique-old";
		if (scenario === "bracket-literal") fallbackId = "m1";
		if (bracketThinking) fallbackId = "m[1m]:high";
		const fallback = model(fallbackId, "static");
		const preferred =
			raw || scenario === "ready-bare" || scenario === "bracket-literal"
				? fallback
				: bare || bracketThinking || scenario === "no-default" || scenario === "ready-first"
					? undefined
					: requested;
		let patterns = [reference, "static/first"];
		if (scenario === "glob") patterns = ["**:high"];
		if (namedGlob) patterns = ["static/*"];
		if (literal) patterns = [literal];
		if (bracketThinking) patterns = ["static/m[1m]:high", "third/manual"];
		if (scenario === "ready-first") patterns.reverse();
		if (scenario === "ready-bare") patterns = [fallback.id];
		if (bare) patterns = [requested.id, `static/${fallback.id}`];
		if (raw) patterns = scenario === "raw-later" ? ["third/manual", reference] : [reference];
		const manual = model("manual", "third");
		const checking = Promise.withResolvers<void>();
		const allow = Promise.withResolvers<void>();
		const controller = new AbortController();
		let failCheck = scenario === "auth-failure";
		const checkPublished = async () => {
			if (failCheck) throw new Error("auth check failed");
			if (scenario !== "abort" && scenario !== "late") return;
			checking.resolve();
			await allow.promise;
		};
		writeFileSync(
			join(tempDir, "agent", "settings.json"),
			JSON.stringify({
				defaultProvider: preferred?.provider,
				defaultModel: preferred?.id,
				enabledModels: patterns,
			}),
		);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const network = vi.fn(async () => {
			started.resolve();
			await release.promise;
			if (scenario === "no-default" && network.mock.calls.length === 1) throw new Error("not ready");
		});
		const create = sessions.createAgentSessionRuntime;
		vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
			const runtime = await create(...args);
			const { session } = runtime;
			const calls: string[] = [];
			vi.spyOn(session.modelRuntime, "streamSimple").mockImplementation((target) => {
				calls.push(`${target.provider}/${target.id}`);
				const message = {
					...fauxAssistantMessage("ok"),
					provider: target.provider,
					model: target.id,
					api: target.api,
				};
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message });
				stream.end(message);
				return stream;
			});
			const refresh = session.modelRuntime.refresh({ signal: controller.signal });
			try {
				await started.promise;
				if (scenario === "manual") await session.setModel(fallback);
				if (scenario === "persist") await session.setModel(manual, { persist: true });
				const submit = () =>
					scenario === "custom" || scenario === "named-glob-custom"
						? session.sendCustomMessage(
								{ customType: "fixture", content: "test", display: false },
								{ triggerTurn: true },
							)
						: session.prompt("test");
				if (scenario === "replacement") {
					await runtime.newSession();
					expect(runtime.session).not.toBe(session);
				} else if (scenario === "persist") {
					await submit();
					expect(calls).toEqual(["third/manual"]);
				} else if (["manual", "explicit", "ready-first", "ready-bare"].includes(scenario)) {
					await submit();
					expect(calls).toEqual(["static/first"]);
				} else {
					await expect(submit()).rejects.toThrow(/catalog/i);
					expect(calls).toEqual([]);
				}
				release.resolve();
				if (scenario === "late" || scenario === "abort") {
					await checking.promise;
					if (scenario === "abort") controller.abort();
					else {
						session.modelRuntime.registerNativeProvider({
							...session.modelRuntime.getProvider("static")!,
							id: "unrelated",
							getModels: () => [],
							refreshModels: undefined,
						});
						await session.modelRuntime.refreshAfterRegistrationConvergence({
							providers: ["unrelated"],
							allowNetwork: false,
						});
						await session.modelRuntime.refresh({ providers: ["unrelated"], allowNetwork: true });
						await expect(submit()).rejects.toThrow(/catalog/i);
						expect(calls).toEqual([]);
						expect(
							session.modelRuntime.getAvailableSnapshot().some((m) => m.provider === requested.provider),
						).toBe(false);
					}
					allow.resolve();
				}
				await refresh;
				expect(network).toHaveBeenCalledOnce();
				if (scenario === "abort" || scenario === "no-default" || scenario === "auth-failure") {
					failCheck = false;
					await expect(submit()).rejects.toThrow(/catalog/i);
					expect(calls).toEqual([]);
					await session.modelRuntime.refresh({ providers: [requested.provider], force: true });
					expect(network).toHaveBeenCalledTimes(2);
				}
				if (scenario === "persist") {
					expect(session.scopedModels.map(({ model }) => model.id)).toEqual([
						requested.id,
						fallback.id,
						manual.id,
					]);
				} else if (scenario === "ready-bare") {
					expect(session.model?.provider).toBe("static");
					expect(session.scopedModels.map(({ model }) => model.provider)).toEqual([
						requested.provider,
						fallback.provider,
					]);
				} else if (scenario === "ready-first") {
					expect(session.model?.id).toBe(fallback.id);
					expect(session.scopedModels.map(({ model }) => model.id)).toEqual([fallback.id, requested.id]);
				} else if (!["manual", "explicit", "replacement", "failed"].includes(scenario)) {
					await submit();
					expect(calls).toEqual([scenario === "raw-later" ? "third/manual" : reference]);
					expect(session.scopedModels.map(({ model }) => `${model.provider}/${model.id}`)).toContain(reference);
					if (namedGlob)
						expect(session.scopedModels.map(({ model }) => model.id)).toEqual([requested.id, fallback.id]);
				} else {
					expect(runtime.session.model?.provider).toBe("static");
					if (scenario === "failed") {
						await expect(submit()).rejects.toThrow(/catalog/i);
						expect(calls).toEqual([]);
					}
				}
			} finally {
				allow.resolve();
				release.resolve();
				await refresh;
				await runtime.dispose();
			}
			throw new Error("dispatch verified");
		});
		const flags = scenario === "explicit" ? ["--model", "static/first"] : [];
		await expect(
			main(["--mode", "rpc", "--no-session", ...flags], {
				extensionFactories: [
					catalogExtension({
						refreshed: requested,
						onNetworkRefresh: network,
						checkPublished,
						failure: scenario === "failed" ? new Error("failure") : undefined,
					}),
					catalogExtension({ id: fallback.provider, cached: fallback }),
					catalogExtension({ id: manual.provider, cached: manual }),
				],
			}),
		).rejects.toThrow("dispatch verified");
	});

	it.each([
		"raw-id",
		"missing-default",
		"persist-empty",
		"check-race",
		"scoped-check-race",
		"interactive-check-race",
		"cancel-tree",
		"history-missing",
		"outside-default",
	])("keeps startup choices through overlapping catalog and session operations: %s", async (scenario) => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
		vi.spyOn(console, "error").mockImplementation(() => {});
		const requested = model("x", "a");
		const other = model(scenario === "raw-id" ? "a/x" : "y", "b");
		const missing = scenario === "missing-default";
		const outside = scenario === "outside-default";
		const patterns = missing ? ["a/x", "b/y", "c/z"] : outside ? ["a/x", "b/y"] : ["a/x"];
		writeFileSync(
			join(tempDir, "agent", "settings.json"),
			JSON.stringify({
				defaultProvider: missing || outside ? "c" : scenario === "history-missing" ? "a" : undefined,
				defaultModel: missing || outside ? "z" : scenario === "history-missing" ? requested.id : undefined,
				enabledModels: patterns,
			}),
		);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		let checks = 0;
		let fail = missing;
		const checkPublished = async () => {
			if (!scenario.endsWith("check-race")) return;
			// The full pass checks the provider twice: availability and the auth snapshot.
			if (++checks <= 2) {
				started.resolve();
				await release.promise;
			} else {
				second.resolve();
				await finish.promise;
			}
		};
		const create = sessions.createAgentSessionRuntime;
		vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
			const runtime = await create(...args);
			const { session } = runtime;
			const models = session.modelRuntime;
			try {
				if (scenario === "raw-id") await expect(session.prompt("test")).rejects.toThrow(/catalog/i);
				if (scenario === "persist-empty") await session.setModel(other, { persist: true });
				const navigation =
					scenario === "cancel-tree" ? session.navigateTree(session.sessionManager.getLeafId()!) : undefined;
				if (navigation) await started.promise;
				const interactive = scenario === "interactive-check-race";
				const operation = vi.spyOn(models, "refresh");
				const controller = new AbortController();
				const refresh = interactive
					? refreshModelCatalogs(models, controller.signal)
					: models.refresh(scenario === "scoped-check-race" ? { providers: ["a"] } : {});
				if (scenario.endsWith("check-race")) {
					await started.promise;
					const read = models.getAvailable();
					await second.promise;
					release.resolve();
					if (interactive) {
						const completed = vi.fn();
						void refresh.then(completed);
						await operation.mock.results[0].value;
						await new Promise<void>((resolve) => setImmediate(resolve));
						expect(completed).not.toHaveBeenCalled();
						const picker = new AbortController();
						const waiting = refreshModelCatalogs(models, picker.signal);
						picker.abort();
						await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
						expect(operation).toHaveBeenCalledOnce();
					} else await refresh;
					finish.resolve();
					await read;
				}
				await refresh;
				if (navigation) {
					release.resolve();
					expect(await navigation).toMatchObject({ cancelled: true });
				}
				if (missing) {
					await expect(session.prompt("test")).rejects.toThrow(/catalog/i);
					fail = false;
					await models.refresh({ providers: ["a"] });
				}
				if (outside) {
					expect(session.isStartupModelPending).toBe(false);
					expect(session.scopedModels.map(({ model }) => model.id)).toEqual(["x", "y"]);
				}
				if (scenario === "persist-empty") {
					expect(session.scopedModels.map(({ model }) => model.provider)).toEqual(["a", "b"]);
					expect(session.model?.provider).toBe("b");
				} else expect(session.model).toMatchObject({ provider: "a", id: "x" });
			} finally {
				release.resolve();
				finish.resolve();
				await runtime.dispose();
			}
			throw new Error("choice verified");
		});
		const flags = ["--no-session"];
		if (scenario === "cancel-tree" || scenario === "history-missing") {
			const saved = SessionManager.create(tempDir, tempDir);
			saved.appendModelChange("a", scenario === "history-missing" ? "old" : "x");
			saved.appendThinkingLevelChange("off");
			saved.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
			flags.splice(0, 1, "--session", saved.getSessionFile()!);
		}
		await expect(
			main(["--mode", "rpc", ...flags], {
				extensionFactories: [
					catalogExtension({
						id: "a",
						refreshed: requested,
						checkPublished,
						onNetworkRefresh: () => {
							if (fail) throw new Error("fixture");
						},
					}),
					catalogExtension({ id: "b", cached: other }),
					catalogExtension({
						id: "c",
						refreshed: model("q", "c"),
						failure: outside ? new Error("not ready") : undefined,
					}),
					(pi) => {
						pi.on("session_before_tree", async () => {
							started.resolve();
							await release.promise;
							return { cancel: true };
						});
					},
				],
			}),
		).rejects.toThrow("choice verified");
	});

	it("waits for a raw ID when the named provider has no match and a later pattern settles first", async () => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled")));
		vi.spyOn(console, "error").mockImplementation(() => {});
		writeFileSync(join(tempDir, "agent", "settings.json"), JSON.stringify({ enabledModels: ["a/x", "c/z", "d/k"] }));
		const create = sessions.createAgentSessionRuntime;
		vi.spyOn(sessions, "createAgentSessionRuntime").mockImplementation(async (...args) => {
			const runtime = await create(...args);
			const { session } = runtime;
			try {
				await session.modelRuntime.refresh({ providers: ["c"] });
				await expect(session.prompt("test")).rejects.toThrow(/catalog/i);
				await session.modelRuntime.refresh({ providers: ["b"] });
				expect(session.model).toMatchObject({ provider: "b", id: "a/x" });
				expect(session.scopedModels.map(({ model }) => model.provider)).toEqual(["b", "c", "d"]);
			} finally {
				await runtime.dispose();
			}
			throw new Error("raw ID verified");
		});
		await expect(
			main(["--mode", "rpc", "--no-session"], {
				extensionFactories: [
					catalogExtension({ id: "a", cached: model("q", "a") }),
					catalogExtension({ id: "b", refreshed: model("a/x", "b") }),
					catalogExtension({ id: "c", refreshed: model("z", "c") }),
					catalogExtension({ id: "d", cached: model("k", "d") }),
				],
			}),
		).rejects.toThrow("raw ID verified");
	});

	it("checks enabled patterns after a forced list refresh", async () => {
		writeFileSync(
			join(tempDir, "agent", "settings.json"),
			JSON.stringify({ enabledModels: ["list-refresh-test/live"] }),
		);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		await expect(
			main(["--list-models", "--refresh"], { extensionFactories: [catalogExtension({ refreshed: model("live") })] }),
		).rejects.toThrow("process.exit(0)");
		expect(error.mock.calls.flat().join(" ")).not.toContain("No models match");
	});

	it("does not discover an explicit empty provider when only listing models", async () => {
		const refresh = vi.fn();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(
			main(["--list-models", "--provider", "list-refresh-test", "--model", "live"], {
				extensionFactories: [catalogExtension({ getDefaultModelId: () => "live", onNetworkRefresh: refresh })],
			}),
		).rejects.toThrow("process.exit(0)");
		expect(refresh).not.toHaveBeenCalled();
	});

	it("lists cached extension models without network refresh by default", async () => {
		let networkRefreshes = 0;
		const cached = model("cached-model");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await expect(
			main(["--list-models"], {
				extensionFactories: [
					catalogExtension({
						cached,
						onNetworkRefresh: () => {
							networkRefreshes++;
						},
					}),
				],
			}),
		).rejects.toThrow("process.exit(0)");

		expect(networkRefreshes).toBe(0);
		expect(log.mock.calls.map(([message]) => String(message)).join("\n")).toContain(cached.id);
	});

	it("refreshes loaded extension providers before listing and persists their catalogs", async () => {
		let networkRefreshes = 0;
		const cached = model("cached-model");
		const refreshed = model("refreshed-model");
		const extensionFactory = catalogExtension({
			cached,
			refreshed,
			onNetworkRefresh: () => {
				networkRefreshes++;
			},
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await expect(
			main(["--list-models", "--refresh"], {
				extensionFactories: [extensionFactory],
			}),
		).rejects.toThrow("process.exit(0)");

		let output = log.mock.calls.map(([message]) => String(message)).join("\n");
		expect(networkRefreshes).toBe(1);
		expect(output).toContain(refreshed.id);
		expect(output).not.toContain(cached.id);

		process.exitCode = undefined;
		log.mockClear();
		await expect(
			main(["--list-models"], {
				extensionFactories: [extensionFactory],
			}),
		).rejects.toThrow("process.exit(0)");

		output = log.mock.calls.map(([message]) => String(message)).join("\n");
		expect(networkRefreshes).toBe(1);
		expect(output).toContain(refreshed.id);
		expect(output).not.toContain(cached.id);
	});

	it("lists refreshed and cached models but exits nonzero when one provider fails", async () => {
		const cached = model("cached-model");
		const refreshed = model("refreshed-model", "successful-list-refresh-test");
		const successfulExtension: ExtensionFactory = (pi) => {
			let models: readonly Model<"openai-completions">[] = [];
			pi.registerProvider({
				id: refreshed.provider,
				name: "Successful list refresh test",
				auth: {
					apiKey: {
						name: "Test API key",
						resolve: async () => ({ auth: { apiKey: "test-key" }, source: "test" }),
					},
				},
				getModels: () => models,
				refreshModels: async ({ allowNetwork, publish }) => {
					if (!allowNetwork) return;
					await publish({
						update: () => {
							models = [refreshed];
						},
					});
				},
				stream: () => {
					throw new Error("unused");
				},
				streamSimple: () => {
					throw new Error("unused");
				},
			});
		};
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			main(["--list-models", "--refresh"], {
				extensionFactories: [
					successfulExtension,
					catalogExtension({ cached, failure: new Error("catalog unavailable") }),
				],
			}),
		).rejects.toThrow("process.exit(1)");

		const output = log.mock.calls.map(([message]) => String(message)).join("\n");
		expect(output).toContain(refreshed.id);
		expect(output).toContain(cached.id);
		expect(error.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
			"list-refresh-test: catalog unavailable",
		);
	});

	it("keeps update --models extension-free", async () => {
		let extensionLoaded = false;
		const refresh = vi.fn(async () => ({ aborted: false, errors: new Map<string, Error>() }));
		vi.spyOn(ModelRuntime, "create").mockResolvedValue({
			getProviders: () => [{ id: "openai" }],
			refresh,
		} as unknown as ModelRuntime);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await expect(
			main(["update", "--models"], {
				extensionFactories: [
					() => {
						extensionLoaded = true;
					},
				],
			}),
		).rejects.toThrow("process.exit(0)");

		expect(extensionLoaded).toBe(false);
		expect(refresh).toHaveBeenCalledWith(
			expect.objectContaining({
				allowNetwork: true,
				force: true,
				signal: expect.any(AbortSignal),
			}),
		);
		expect(log.mock.calls.map(([message]) => String(message)).join("\n")).toContain("Model catalogs refreshed");
	});

	it("rejects refresh in offline mode before contacting providers", async () => {
		let networkRefreshes = 0;
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			main(["--list-models", "--refresh", "--offline"], {
				extensionFactories: [
					catalogExtension({
						onNetworkRefresh: () => {
							networkRefreshes++;
						},
					}),
				],
			}),
		).rejects.toThrow("process.exit(1)");

		expect(networkRefreshes).toBe(0);
		expect(error.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
			"--refresh cannot be used with --offline or PI_OFFLINE",
		);
	});
});
