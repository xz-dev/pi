// Per-window cleanup. The public session id stays shared; this key does not.

const cleanups = new Map<string, Set<() => void>>();

/** Run `cleanup` when this binding is closed. Returns an unregister function. */
export function registerBindingCleanup(bindingId: string, cleanup: () => void): () => void {
	let set = cleanups.get(bindingId);
	if (!set) {
		set = new Set();
		cleanups.set(bindingId, set);
	}
	set.add(cleanup);
	return () => {
		set.delete(cleanup);
	};
}

/** Run and drop cleanups for one binding. Other bindings are left alone. */
export function cleanupBinding(bindingId: string): void {
	const set = cleanups.get(bindingId);
	if (!set) return;
	cleanups.delete(bindingId);
	for (const cleanup of set) cleanup();
}
