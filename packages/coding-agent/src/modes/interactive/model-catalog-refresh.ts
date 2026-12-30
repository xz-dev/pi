import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "../../core/model-runtime.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { modelRefreshKey } from "./components/keybinding-hints.ts";

type ModelCatalogRuntime = Pick<ModelRuntime, "refresh"> & Partial<Pick<ModelRuntime, "waitForCatalogChecks">>;
export type CatalogRefreshSource = "automatic" | "manual";

export function modelRefreshStatus(message: string, kind: "success" | "warning"): string {
	const key = modelRefreshKey();
	if (!key) return message;
	return kind === "success" ? `${message} · ${key} refresh` : `${message}\nPress ${key} to retry.`;
}

interface ActiveModelCatalogRefresh {
	controller: AbortController;
	promise: Promise<ModelsRefreshResult>;
	waiters: number;
}

class ModelCatalogRefreshCoordinator {
	private readonly activeByRuntime = new WeakMap<ModelCatalogRuntime, ActiveModelCatalogRefresh>();

	refresh(
		modelRuntime: ModelCatalogRuntime,
		signal: AbortSignal,
		source: CatalogRefreshSource,
	): Promise<ModelsRefreshResult> {
		signal.throwIfAborted();
		// Startup may still be waiting on the ordinary refresh that timed out in the picker.
		let active = source === "manual" ? undefined : this.activeByRuntime.get(modelRuntime);
		if (!active) {
			const controller = new AbortController();
			let created!: ActiveModelCatalogRefresh;
			const operation = modelRuntime
				.refresh(source === "manual" ? { signal: controller.signal, force: true } : { signal: controller.signal })
				.then(async (result) => {
					// A concurrent getAvailable() can own the final snapshot after refresh() returns.
					await modelRuntime.waitForCatalogChecks?.(result, controller.signal);
					return result;
				});
			const promise = raceWithAbortSignal(operation, controller.signal).finally(() => {
				if (this.activeByRuntime.get(modelRuntime) === created) {
					this.activeByRuntime.delete(modelRuntime);
				}
			});
			created = { controller, promise, waiters: 0 };
			active = created;
			this.activeByRuntime.set(modelRuntime, active);
		}

		active.waiters++;
		return raceWithAbortSignal(active.promise, signal).finally(() => {
			active.waiters--;
			if (active.waiters === 0 && signal.aborted) active.controller.abort();
		});
	}
}

const modelCatalogRefreshCoordinator = new ModelCatalogRefreshCoordinator();

/** Automatic callers share the latest refresh; a manual request rechecks even fresh catalogs. */
export function refreshModelCatalogs(
	modelRuntime: ModelCatalogRuntime,
	signal: AbortSignal,
	source: CatalogRefreshSource = "automatic",
): Promise<ModelsRefreshResult> {
	return modelCatalogRefreshCoordinator.refresh(modelRuntime, signal, source);
}
