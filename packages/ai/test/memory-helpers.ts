// GC-based measurements for cost guards and leak tests: bytes a function allocates, and collecting garbage on demand.
import { GCProfiler, getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** Run a full garbage collection a few times, yielding in between so finalizers and weak references settle. */
export async function collectGarbage(): Promise<void> {
	for (let round = 0; round < 4; round++) {
		await new Promise((resolve) => setImmediate(resolve));
		gc();
	}
}

/**
 * The weak references whose targets are still alive after garbage collection has had time to settle. V8 clears a weak
 * reference in the collection that finds its target unreachable, and a target can stay reachable through the previous
 * turn of the event loop (promise reactions, an async generator's frame), so a fixed number of collections sometimes
 * leaves one alive. Collect up to `maxRounds` times, stopping at the first round that leaves none: a target that is
 * still alive after that has a real owner.
 */
export async function aliveAfterCollecting(references: WeakRef<object>[], maxRounds = 25): Promise<WeakRef<object>[]> {
	let alive = references;
	for (let round = 0; round < maxRounds && alive.length > 0; round++) {
		await collectGarbage();
		alive = alive.filter((reference) => reference.deref() !== undefined);
	}
	return alive;
}

/**
 * Bytes `run` allocates on the JavaScript heap, including garbage collected while it ran: the heap growth plus what
 * every collection during the run freed.
 */
export async function allocatedBytes(run: () => unknown): Promise<number> {
	gc();
	const profiler = new GCProfiler();
	profiler.start();
	const before = getHeapStatistics().used_heap_size;
	await run();
	const after = getHeapStatistics().used_heap_size;
	const { statistics } = profiler.stop();
	let freed = 0;
	for (const collection of statistics) {
		freed += collection.beforeGC.heapStatistics.usedHeapSize - collection.afterGC.heapStatistics.usedHeapSize;
	}
	return after - before + freed;
}

/** Whether `reference` is collected once nothing else holds its target. */
export async function isCollected(reference: WeakRef<object>): Promise<boolean> {
	return (await aliveAfterCollecting([reference])).length === 0;
}
