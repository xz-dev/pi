import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model, Provider } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import * as sessions from "../src/core/agent-session-runtime.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { restoreStdout } from "../src/core/output-guard.ts";
import type { ExtensionFactory } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { main } from "../src/main.ts";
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
	onNetworkRefresh?: (key?: string) => void;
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
					resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key ?? "test-key" }, source: "test" }),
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
				options.onNetworkRefresh?.(credential?.type === "api_key" ? credential.key : undefined);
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
				extensionFactories: [catalogExtension({ cached, onNetworkRefresh: () => networkRefreshes++ })],
			}),
		).rejects.toThrow("process.exit(0)");

		expect(networkRefreshes).toBe(0);
		expect(log.mock.calls.map(([message]) => String(message)).join("\n")).toContain(cached.id);
	});

	it("refreshes loaded extension providers before listing and persists their catalogs", async () => {
		let networkRefreshes = 0;
		const cached = model("cached-model");
		const refreshed = model("refreshed-model");
		const extensionFactory = catalogExtension({ cached, refreshed, onNetworkRefresh: () => networkRefreshes++ });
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
				extensionFactories: [catalogExtension({ onNetworkRefresh: () => networkRefreshes++ })],
			}),
		).rejects.toThrow("process.exit(1)");

		expect(networkRefreshes).toBe(0);
		expect(error.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
			"--refresh cannot be used with --offline or PI_OFFLINE",
		);
	});
});
