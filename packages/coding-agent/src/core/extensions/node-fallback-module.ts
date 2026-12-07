/** `node:module` binding whose createRequire returns the same scoped process API as direct imports. */

import nativeModule from "node:module";
import { extensionNodeFallbackChildProcess } from "./node-fallback-child-process.ts";

function isChildProcessId(id: unknown): id is string {
	return id === "child_process" || id === "node:child_process";
}

const nativeCreateRequire = nativeModule.createRequire;

function createRequireWithScopedProcesses(
	filename: Parameters<typeof nativeCreateRequire>[0],
): ReturnType<typeof nativeCreateRequire> {
	const requireFunction = nativeCreateRequire(filename);
	// A proxy preserves require.resolve and every other property of the original function object.
	return new Proxy(requireFunction, {
		apply(target, thisArgument, args) {
			return isChildProcessId(args[0])
				? (extensionNodeFallbackChildProcess as never)
				: Reflect.apply(target, thisArgument, args);
		},
	});
}

// Copy every own property descriptor so non-enumerable members such as prototype survive;
// only createRequire changes behavior. Self-reference through default mirrors the CJS exports object.
const exportsObject: Record<string | symbol, unknown> = {};
for (const key of Reflect.ownKeys(nativeModule)) {
	if (key === "createRequire") continue;
	const descriptor = Object.getOwnPropertyDescriptor(nativeModule, key);
	if (descriptor) Object.defineProperty(exportsObject, key, descriptor);
}
Object.defineProperty(exportsObject, "createRequire", {
	value: createRequireWithScopedProcesses,
	writable: true,
	enumerable: true,
	configurable: true,
});
exportsObject.default = exportsObject;

/** Virtual module object used only after a loader transform explicitly selects this binding. */
export const extensionNodeFallbackModule = exportsObject as Record<string, unknown>;
