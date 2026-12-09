/** Ownership context used to decide whether an extension child process may use the embedded Node fallback. */

import { AsyncLocalStorage } from "node:async_hooks";
import { enterExtensionNodeToolchainPath } from "../extension-node-fallback-env.ts";
import type { ExtensionRuntime } from "./types.ts";

/** Policy for one extension-loading pass, with the session exclusion list already resolved. */
export interface ExtensionNodeFallbackPolicy {
	readonly exclusions: readonly string[];
	isExtensionAllowed(extensionPath: string): boolean;
}

/** Attribution of code running for one loaded extension. The decision may be corrected before a trusted session starts. */
export interface ExtensionNodeFallbackOwner {
	allowed: boolean;
}

const fallbackOwnerStorage = new AsyncLocalStorage<ExtensionNodeFallbackOwner>();

/** The owner of the currently executing extension callback, or undefined outside attributed code. */
export function currentExtensionNodeFallbackOwner(): ExtensionNodeFallbackOwner | undefined {
	return fallbackOwnerStorage.getStore();
}

/** The fallback decision of the currently executing extension callback, or undefined outside attributed code. */
export function currentExtensionNodeFallbackAllowed(): boolean | undefined {
	return fallbackOwnerStorage.getStore()?.allowed;
}

/** Run `callback` with the owning extension's fallback decision visible to synchronous and asynchronous work. */
export function runWithExtensionNodeFallbackOwner<T>(owner: ExtensionNodeFallbackOwner, callback: () => T): T {
	return fallbackOwnerStorage.run(owner, () => {
		const restore = enterExtensionNodeToolchainPath(owner.allowed);
		try {
			return keepToolchainUntilSettled(callback(), restore);
		} catch (error) {
			restore();
			throw error;
		}
	});
}

/**
 * T is a plain value or a Promise, and the signature cannot say which.
 * The thenable check is on unknown because that is the only type this boundary has.
 */
function isPromise(value: unknown): value is Promise<unknown> {
	if (typeof value !== "object" || value === null) return false;
	if (!("then" in value) || typeof value.then !== "function") return false;
	return "finally" in value && typeof value.finally === "function";
}

function keepToolchainUntilSettled<T>(result: T, restore: () => void): T {
	if (!isPromise(result)) {
		restore();
		return result;
	}
	// Promise.finally is declared to return Promise<unknown>. In this branch T is that promise.
	return result.finally(restore) as T;
}

/** Bind a host-invoked callback to the extension that registered it. */
export function bindExtensionNodeFallbackCallback<Args extends unknown[], Result>(
	owner: ExtensionNodeFallbackOwner,
	callback: (...args: Args) => Result,
): (...args: Args) => Result {
	return function (this: unknown, ...args) {
		return runWithExtensionNodeFallbackOwner(owner, () => callback.apply(this, args));
	};
}

interface ExtensionNodeFallbackRegistry {
	readonly allowedByPath: Map<string, boolean>;
	readonly ownersByPath: Map<string, Set<ExtensionNodeFallbackOwner>>;
	exclusions: readonly string[];
}

const fallbackRegistries = new WeakMap<ExtensionRuntime, ExtensionNodeFallbackRegistry>();

function getFallbackRegistry(runtime: ExtensionRuntime): ExtensionNodeFallbackRegistry {
	let registry = fallbackRegistries.get(runtime);
	if (!registry) {
		registry = { allowedByPath: new Map(), ownersByPath: new Map(), exclusions: ["*"] };
		fallbackRegistries.set(runtime, registry);
	}
	return registry;
}

/** Replace the runtime's session exclusion snapshot used by MCP policy callbacks. */
export function setExtensionNodeFallbackExclusions(runtime: ExtensionRuntime, exclusions: readonly string[]): void {
	getFallbackRegistry(runtime).exclusions = [...exclusions];
}

/** The runtime's current session exclusion snapshot. */
export function extensionNodeFallbackExclusions(runtime: ExtensionRuntime): readonly string[] {
	return getFallbackRegistry(runtime).exclusions;
}

/** Register both spellings of an extension path and return the owner used while evaluating it. */
export function registerExtensionNodeFallbackOwner(
	runtime: ExtensionRuntime,
	extensionPath: string,
	resolvedPath: string,
	allowed: boolean,
): ExtensionNodeFallbackOwner {
	const registry = getFallbackRegistry(runtime);
	const owner: ExtensionNodeFallbackOwner = { allowed };
	for (const path of new Set([extensionPath, resolvedPath])) {
		registry.allowedByPath.set(path, allowed);
		let owners = registry.ownersByPath.get(path);
		if (!owners) {
			owners = new Set();
			registry.ownersByPath.set(path, owners);
		}
		owners.add(owner);
	}
	return owner;
}

/** Correct an already loaded owner's decision before the trusted session starts using it. */
export function updateExtensionNodeFallbackOwner(
	runtime: ExtensionRuntime,
	extensionPath: string,
	resolvedPath: string,
	allowed: boolean,
): void {
	const registry = getFallbackRegistry(runtime);
	const owners = new Set<ExtensionNodeFallbackOwner>();
	for (const path of new Set([extensionPath, resolvedPath])) {
		registry.allowedByPath.set(path, allowed);
		for (const owner of registry.ownersByPath.get(path) ?? []) owners.add(owner);
	}
	for (const owner of owners) owner.allowed = allowed;
}

/** The registered decision for an extension path, or undefined when the registrar is unknown to this runtime. */
export function registeredExtensionNodeFallbackAllowed(
	runtime: ExtensionRuntime,
	extensionPath: string,
): boolean | undefined {
	return fallbackRegistries.get(runtime)?.allowedByPath.get(extensionPath);
}

/** Policy used when no resource loader supplied session metadata: the feature remains off. */
export const disabledExtensionNodeFallbackPolicy: ExtensionNodeFallbackPolicy = {
	exclusions: ["*"],
	isExtensionAllowed: () => false,
};

/** Snapshot the caller-provided exclusion list for one load pass. */
export function normalizeExtensionNodeFallbackPolicy(
	policy: ExtensionNodeFallbackPolicy | undefined,
): ExtensionNodeFallbackPolicy {
	if (!policy) return disabledExtensionNodeFallbackPolicy;
	return {
		exclusions: [...policy.exclusions],
		isExtensionAllowed: policy.isExtensionAllowed,
	};
}
