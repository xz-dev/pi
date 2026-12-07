/** child_process binding whose process environments follow the currently attributed extension owner. */

import * as childProcess from "node:child_process";
import { promisify } from "node:util";
import { extensionNodeChildEnv } from "../extension-node-fallback-env.ts";
import { currentExtensionNodeFallbackAllowed } from "./node-fallback-owner.ts";

type VariadicFunction = (...args: unknown[]) => unknown;

type OptionsWithEnv = Record<string, unknown> & { env?: NodeJS.ProcessEnv };

function isOptionsObject(value: unknown): value is OptionsWithEnv {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withFallbackEnv(options: OptionsWithEnv, allowed: boolean): OptionsWithEnv {
	const env = options.env;
	// Invalid env values still reach the original API unchanged so its own validation error is preserved.
	if (env !== undefined && (typeof env !== "object" || env === null || Array.isArray(env))) return options;
	return {
		...options,
		env: extensionNodeChildEnv(env ?? process.env, allowed),
	};
}

function injectEnv(
	args: readonly unknown[],
	optionsIndex: number,
	allowed: boolean,
	nullIsOptions: boolean,
): unknown[] {
	const next = [...args];
	const existing = next[optionsIndex];
	if (isOptionsObject(existing)) {
		next[optionsIndex] = withFallbackEnv(existing, allowed);
		return next;
	}
	if (existing === undefined || (nullIsOptions && existing === null)) {
		next[optionsIndex] = withFallbackEnv({}, allowed);
		return next;
	}
	if (typeof existing === "function") {
		next.splice(optionsIndex, 0, withFallbackEnv({}, allowed));
	}
	return next;
}

function arrayArgumentsOptionsIndex(args: readonly unknown[]): number {
	if (Array.isArray(args[1]) || args[1] === null) return 2;
	if (args[1] === undefined && args.length !== 1) return 2;
	return 1;
}

function directCommandOptionsIndex(): number {
	return 1;
}

function wrapProcessFunction<T extends object>(
	fn: T,
	getOptionsIndex: (args: readonly unknown[]) => number,
	nullIsOptions = false,
): T {
	// Node's child_process overloads cannot be represented as one variadic type. The wrapper only
	// rewrites the already-decided options position and otherwise forwards the original argument list.
	const callable = fn as unknown as VariadicFunction;
	const wrapped = function (this: unknown, ...args: unknown[]) {
		const allowed = currentExtensionNodeFallbackAllowed();
		if (allowed === undefined) return Reflect.apply(callable, this, args);
		return Reflect.apply(callable, this, injectEnv(args, getOptionsIndex(args), allowed, nullIsOptions));
	};
	return wrapped as unknown as T;
}

type ExecCallback = (error: unknown, stdout: unknown, stderr: unknown) => void;

function callExecLike(fn: unknown, args: unknown[]): void {
	// The callback contracts of exec and execFile are runtime overloads; this helper is only used by
	// the promisify shim below, which supplies valid arguments.
	(fn as VariadicFunction)(...args);
}

function promisifiedExec(fn: unknown) {
	return (command: unknown, options?: unknown) =>
		new Promise((resolve, reject) => {
			const callback: ExecCallback = (error, stdout, stderr) => {
				if (error) reject(error);
				else resolve({ stdout, stderr });
			};
			callExecLike(fn, options === undefined ? [command, callback] : [command, options, callback]);
		});
}

function promisifiedExecFile(fn: unknown) {
	return (file: unknown, args?: unknown, options?: unknown) =>
		new Promise((resolve, reject) => {
			const callback: ExecCallback = (error, stdout, stderr) => {
				if (error) reject(error);
				else resolve({ stdout, stderr });
			};
			if (options !== undefined) {
				callExecLike(fn, [file, args ?? [], options, callback]);
			} else if (args !== undefined) {
				callExecLike(fn, [file, args, callback]);
			} else {
				callExecLike(fn, [file, callback]);
			}
		});
}

function copyPromisifyShim(wrapped: unknown, makePromise: (fn: unknown) => unknown): void {
	Object.defineProperty(wrapped, promisify.custom, {
		value: makePromise(wrapped),
		configurable: true,
		writable: true,
	});
}

const wrappedSpawn = wrapProcessFunction(childProcess.spawn, arrayArgumentsOptionsIndex);
const wrappedSpawnSync = wrapProcessFunction(childProcess.spawnSync, arrayArgumentsOptionsIndex);
const wrappedExec = wrapProcessFunction(childProcess.exec, directCommandOptionsIndex, true);
const wrappedExecSync = wrapProcessFunction(childProcess.execSync, directCommandOptionsIndex, true);
const wrappedExecFile = wrapProcessFunction(childProcess.execFile, arrayArgumentsOptionsIndex, true);
const wrappedExecFileSync = wrapProcessFunction(childProcess.execFileSync, arrayArgumentsOptionsIndex, true);
const wrappedFork = wrapProcessFunction(childProcess.fork, arrayArgumentsOptionsIndex);
copyPromisifyShim(wrappedExec, promisifiedExec);
copyPromisifyShim(wrappedExecFile, promisifiedExecFile);

/** Virtual module object used only after a loader transform explicitly selects this binding. */
export const extensionNodeFallbackChildProcess: Record<string, unknown> = {
	...childProcess,
	spawn: wrappedSpawn,
	spawnSync: wrappedSpawnSync,
	exec: wrappedExec,
	execSync: wrappedExecSync,
	execFile: wrappedExecFile,
	execFileSync: wrappedExecFileSync,
	fork: wrappedFork,
};
extensionNodeFallbackChildProcess.default = extensionNodeFallbackChildProcess;
