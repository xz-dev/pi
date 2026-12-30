import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AnyModel,
	type Api,
	InMemoryModelsStore,
	isModelType,
	type Model,
	type ModelsStoreEntry,
	type ModelsStoreOperationOptions,
	type Provider,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import type { ExtensionAPI, LoadExtensionsResult } from "../src/core/extensions/types.ts";
import { ModelConfig } from "../src/core/model-config.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const storedModel: Model<"openai-completions"> = {
	id: "stored-native-model",
	name: "Stored native model",
	api: "openai-completions",
	provider: "startup-native",
	baseUrl: "https://example.test/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000,
	maxTokens: 100,
};

class BarrierModelsStore extends InMemoryModelsStore {
	readonly firstTargetReadStarted = deferred();
	readonly secondTargetReadStarted = deferred();
	readonly releaseFirstTargetRead = deferred();
	readonly releaseSecondTargetRead = deferred();
	private targetReads = 0;

	override async read(
		providerId: string,
		options?: ModelsStoreOperationOptions,
	): Promise<ModelsStoreEntry | undefined> {
		if (providerId === storedModel.provider) {
			this.targetReads += 1;
			if (this.targetReads === 1) {
				this.firstTargetReadStarted.resolve();
				await this.releaseFirstTargetRead.promise;
			} else if (this.targetReads === 2) {
				this.secondTargetReadStarted.resolve();
				await this.releaseSecondTargetRead.promise;
			}
		}
		return super.read(providerId, options);
	}
}

function makeNativeProvider(models: { current: readonly AnyModel[] }, onPublished?: () => void): Provider {
	return {
		id: storedModel.provider,
		name: "Startup native",
		auth: {},
		getModels: () => models.current.filter((model): model is Model<Api> => isModelType(model, "chat")),
		refreshModels: async ({ stored, publish }) => {
			if (!stored) return;
			await publish({
				update: () => {
					models.current = stored.models;
					onPublished?.();
				},
			});
		},
		stream: () => {
			throw new Error("unused");
		},
		streamSimple: () => {
			throw new Error("unused");
		},
	};
}

function extensionResultWithNativeProvider(provider: Provider): LoadExtensionsResult {
	const runtime = createExtensionRuntime();
	runtime.pendingNativeProviderRegistrations.push({ provider, extensionPath: "<startup-native>" });
	return { extensions: [], errors: [], runtime };
}

it.each(["unrelated", "replacement", "credential"])(
	"keeps a running catalog request only for an unchanged provider: %s",
	async (change) => {
		const runtime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null });
		const started = deferred();
		const finish = deferred();
		const settled = deferred();
		const models = { current: [] as readonly AnyModel[] };
		const provider: Provider = {
			...makeNativeProvider(models),
			auth: { apiKey: { name: "test", resolve: async () => ({ auth: { apiKey: "test" }, source: "test" }) } },
		};
		let accepted: boolean | undefined;
		let request: AbortSignal | undefined;
		provider.refreshModels = async ({ allowNetwork, publish, signal }) => {
			if (!allowNetwork) return;
			request = signal;
			started.resolve();
			await finish.promise;
			try {
				accepted = await publish({
					update: () => {
						models.current = [storedModel];
					},
				});
			} catch (error) {
				if (!signal.aborted) throw error;
				accepted = false;
			} finally {
				settled.resolve();
			}
		};
		runtime.registerNativeProvider(provider);
		await runtime.refreshAfterRegistrationConvergence({ allowNetwork: false });
		const refresh = runtime.refresh({ providers: [provider.id], allowNetwork: true });
		try {
			await started.promise;
			if (change === "credential") await runtime.setRuntimeApiKey(provider.id, "changed");
			else {
				const id = change === "replacement" ? provider.id : "another-provider";
				runtime.registerNativeProvider({ ...makeNativeProvider({ current: [] }), id });
				await runtime.refreshAfterRegistrationConvergence({ providers: [id], allowNetwork: false });
			}
			expect(request?.aborted).toBe(change !== "unrelated");
		} finally {
			finish.resolve();
			await Promise.all([refresh, settled.promise]);
			await runtime.dispose();
		}
		expect(accepted).toBe(change === "unrelated");
		expect(models.current).toEqual(change === "unrelated" ? [storedModel] : []);
	},
);

it("uses a fresh registration deadline after extension loading", async () => {
	const timeoutControllers: AbortController[] = [];
	const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const controller = new AbortController();
		timeoutControllers.push(controller);
		return controller.signal;
	});
	const provider = makeNativeProvider({ current: [] });
	const agentDir = mkdtempSync(join(tmpdir(), "pi-startup-deadline-"));

	try {
		const services = await createAgentSessionServices({
			cwd: agentDir,
			agentDir,
			modelRuntimeTimeoutMs: 15_000,
			settingsManager: SettingsManager.inMemory(),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [
					async (pi: ExtensionAPI) => {
						expect(timeoutControllers).toHaveLength(1);
						timeoutControllers[0].abort(new DOMException("The operation timed out.", "TimeoutError"));
						pi.registerProvider(provider);
					},
				],
			},
		});

		expect(timeoutControllers).toHaveLength(2);
		expect(timeoutControllers[1].signal.aborted).toBe(false);
		expect(services.diagnostics).toEqual([]);
	} finally {
		timeoutSpy.mockRestore();
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("keeps the initial model deadline fatal", async () => {
	const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const controller = new AbortController();
		controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
		return controller.signal;
	});
	const agentDir = mkdtempSync(join(tmpdir(), "pi-initial-model-deadline-"));

	try {
		await expect(
			createAgentSessionServices({
				cwd: agentDir,
				agentDir,
				modelRuntimeTimeoutMs: 15_000,
				settingsManager: SettingsManager.inMemory(),
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			}),
		).rejects.toMatchObject({ name: "TimeoutError" });
	} finally {
		timeoutSpy.mockRestore();
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("continues with cached model state when registration convergence reaches its own deadline", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const timeoutControllers: AbortController[] = [];
	const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const controller = new AbortController();
		timeoutControllers.push(controller);
		controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
		return controller.signal;
	});
	const provider = makeNativeProvider({ current: [] });

	try {
		const services = await createAgentSessionServices({
			cwd: process.cwd(),
			agentDir: process.cwd(),
			modelRuntime: runtime,
			modelRuntimeTimeoutMs: 15_000,
			settingsManager: SettingsManager.inMemory(),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [(pi: ExtensionAPI) => pi.registerProvider(provider)],
			},
		});

		expect(services.diagnostics).toEqual([
			{
				type: "warning",
				message: "Model startup refresh timed out after 15000ms; continuing with cached model state.",
			},
		]);
	} finally {
		timeoutSpy.mockRestore();
	}
});

it("continues with cached model state when the registration refresh itself reaches its deadline", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const controller = new AbortController();
		controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
		return controller.signal;
	});

	try {
		const services = await createAgentSessionServices({
			cwd: process.cwd(),
			agentDir: process.cwd(),
			modelRuntime: runtime,
			modelRuntimeTimeoutMs: 15_000,
			settingsManager: SettingsManager.inMemory(),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});

		expect(services.diagnostics).toEqual([
			{
				type: "warning",
				message: "Model startup refresh timed out after 15000ms; continuing with cached model state.",
			},
		]);
	} finally {
		timeoutSpy.mockRestore();
	}
});

it("makes a stored native model visible before the startup-awaited refresh resolves", async () => {
	const modelsStore = new BarrierModelsStore();
	await modelsStore.write(storedModel.provider, { models: [storedModel] });
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsStore,
		modelsPath: null,
		allowModelNetwork: false,
	});

	const detachedConfigLoadStarted = deferred();
	const releaseDetachedConfigLoad = deferred();
	const detachedModelPublished = deferred();
	const originalLoad = ModelConfig.load;
	let configLoadCalls = 0;
	const loadSpy = vi.spyOn(ModelConfig, "load").mockImplementation(async (modelsPath: string | undefined) => {
		configLoadCalls += 1;
		if (configLoadCalls === 1) {
			detachedConfigLoadStarted.resolve();
			await releaseDetachedConfigLoad.promise;
		}
		return originalLoad.call(ModelConfig, modelsPath);
	});

	const models = { current: [] as readonly AnyModel[] };
	const provider = makeNativeProvider(models, () => detachedModelPublished.resolve());

	try {
		runtime.registerNativeProvider(provider);
		await detachedConfigLoadStarted.promise;

		// Startup barrier must wait for the registration-triggered refresh still held in ModelConfig.load.
		const startupRefresh = runtime.refreshAfterRegistrationConvergence({ allowNetwork: false });
		let startupSettled = false;
		void startupRefresh.then(
			() => {
				startupSettled = true;
			},
			() => {
				startupSettled = true;
			},
		);
		await Promise.resolve();
		expect(startupSettled).toBe(false);
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeUndefined();

		// Registration refresh proceeds alone: config load → first store read → publish → settle.
		releaseDetachedConfigLoad.resolve();
		await modelsStore.firstTargetReadStarted.promise;
		modelsStore.releaseFirstTargetRead.resolve();
		await detachedModelPublished.promise;

		// Barrier's own refresh then hits the second store read.
		await modelsStore.secondTargetReadStarted.promise;
		modelsStore.releaseSecondTargetRead.resolve();

		const result = await startupRefresh;
		expect(result).toMatchObject({ aborted: false, errors: new Map() });
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeDefined();
	} finally {
		releaseDetachedConfigLoad.resolve();
		modelsStore.releaseFirstTargetRead.resolve();
		modelsStore.releaseSecondTargetRead.resolve();
		loadSpy.mockRestore();
	}
});

it("makes session services wait for cached native models and forward startup cancellation", async () => {
	const modelsStore = new InMemoryModelsStore();
	await modelsStore.write(storedModel.provider, { models: [storedModel] });
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsStore,
		modelsPath: null,
		allowModelNetwork: false,
	});

	const registrationRefreshStarted = deferred();
	const releaseRegistrationRefresh = deferred();
	const published = deferred();
	const originalLoad = ModelConfig.load;
	let loadCalls = 0;
	const loadSpy = vi.spyOn(ModelConfig, "load").mockImplementation(async (modelsPath: string | undefined) => {
		loadCalls += 1;
		if (loadCalls === 1) {
			registrationRefreshStarted.resolve();
			await releaseRegistrationRefresh.promise;
		}
		return originalLoad.call(ModelConfig, modelsPath);
	});

	const models = { current: [] as readonly AnyModel[] };
	const provider = makeNativeProvider(models, () => published.resolve());
	const extensions = extensionResultWithNativeProvider(provider);
	const controller = new AbortController();

	try {
		const services = createAgentSessionServices({
			cwd: process.cwd(),
			agentDir: process.cwd(),
			modelRuntime: runtime,
			modelRuntimeSignal: controller.signal,
			settingsManager: SettingsManager.inMemory(),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionsOverride: () => extensions,
			},
		});
		await registrationRefreshStarted.promise;
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeUndefined();

		controller.abort();
		await expect(services).rejects.toMatchObject({ name: "AbortError" });

		releaseRegistrationRefresh.resolve();
		await published.promise;
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeDefined();
	} finally {
		releaseRegistrationRefresh.resolve();
		loadSpy.mockRestore();
	}
});

it("does not let a failed registration convergence poison a later registration", async () => {
	const modelsStore = new InMemoryModelsStore();
	await modelsStore.write(storedModel.provider, { models: [storedModel] });
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsStore,
		modelsPath: null,
		allowModelNetwork: false,
	});

	const originalLoad = ModelConfig.load;
	let loadCalls = 0;
	const loadSpy = vi.spyOn(ModelConfig, "load").mockImplementation(async (modelsPath: string | undefined) => {
		loadCalls += 1;
		// First registration-triggered refresh fails; later loads succeed.
		if (loadCalls === 1) {
			throw new Error("registration refresh failed");
		}
		return originalLoad.call(ModelConfig, modelsPath);
	});

	const models = { current: [] as readonly AnyModel[] };
	const published = deferred();
	const provider = makeNativeProvider(models, () => published.resolve());

	try {
		// First registration queues a failing convergence refresh.
		runtime.registerNativeProvider({
			...provider,
			id: "failing-native",
			getModels: () => [],
			refreshModels: async () => {},
		});
		// Second registration must still converge after the failed tail.
		runtime.registerNativeProvider(provider);

		const result = await runtime.refreshAfterRegistrationConvergence({ allowNetwork: false });
		expect(result).toMatchObject({ aborted: false, errors: new Map() });
		await published.promise;
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeDefined();
	} finally {
		loadSpy.mockRestore();
	}
});

it("aborts the startup barrier promptly while registration convergence continues", async () => {
	const modelsStore = new InMemoryModelsStore();
	await modelsStore.write(storedModel.provider, { models: [storedModel] });
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsStore,
		modelsPath: null,
		allowModelNetwork: false,
	});

	const detachedConfigLoadStarted = deferred();
	const releaseDetachedConfigLoad = deferred();
	const detachedModelPublished = deferred();
	const originalLoad = ModelConfig.load;
	let configLoadCalls = 0;
	const loadSpy = vi.spyOn(ModelConfig, "load").mockImplementation(async (modelsPath: string | undefined) => {
		configLoadCalls += 1;
		if (configLoadCalls === 1) {
			detachedConfigLoadStarted.resolve();
			await releaseDetachedConfigLoad.promise;
		}
		return originalLoad.call(ModelConfig, modelsPath);
	});

	const models = { current: [] as readonly AnyModel[] };
	const provider = makeNativeProvider(models, () => detachedModelPublished.resolve());

	try {
		runtime.registerNativeProvider(provider);
		await detachedConfigLoadStarted.promise;

		const controller = new AbortController();
		const startupRefresh = runtime.refreshAfterRegistrationConvergence({
			allowNetwork: false,
			signal: controller.signal,
		});
		controller.abort();

		await expect(startupRefresh).rejects.toMatchObject({ name: "AbortError" });
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeUndefined();

		// Registration convergence must continue after the caller abandoned the barrier wait.
		releaseDetachedConfigLoad.resolve();
		await detachedModelPublished.promise;
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeDefined();
	} finally {
		releaseDetachedConfigLoad.resolve();
		loadSpy.mockRestore();
	}
});

it("applies register then unregister in order so the final state is unregistered", async () => {
	const modelsStore = new InMemoryModelsStore();
	await modelsStore.write(storedModel.provider, { models: [storedModel] });
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsStore,
		modelsPath: null,
		allowModelNetwork: false,
	});

	const firstRefreshStarted = deferred();
	const releaseFirstRefresh = deferred();
	const originalLoad = ModelConfig.load;
	let loadCalls = 0;
	const loadSpy = vi.spyOn(ModelConfig, "load").mockImplementation(async (modelsPath: string | undefined) => {
		loadCalls += 1;
		// Hold only the first registration-triggered refresh so unregister queues behind it.
		if (loadCalls === 1) {
			firstRefreshStarted.resolve();
			await releaseFirstRefresh.promise;
		}
		return originalLoad.call(ModelConfig, modelsPath);
	});

	const models = { current: [] as readonly AnyModel[] };
	const provider = makeNativeProvider(models);

	try {
		runtime.registerNativeProvider(provider);
		await firstRefreshStarted.promise;
		runtime.unregisterProvider(storedModel.provider);

		releaseFirstRefresh.resolve();
		const result = await runtime.refreshAfterRegistrationConvergence({ allowNetwork: false });
		expect(result).toMatchObject({ aborted: false, errors: new Map() });
		expect(runtime.getModel(storedModel.provider, storedModel.id)).toBeUndefined();
		expect(runtime.getProviders().some((entry) => entry.id === storedModel.provider)).toBe(false);
	} finally {
		releaseFirstRefresh.resolve();
		loadSpy.mockRestore();
	}
});
