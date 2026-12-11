import { describe, expect, it } from "vitest";
import { aliveAfterCollecting, collectGarbage, isCollected } from "./memory-helpers.ts";

describe("aliveAfterCollecting", () => {
	it("reports nothing alive once the targets are unreachable", async () => {
		const references: WeakRef<object>[] = [];
		(() => {
			for (let index = 0; index < 10; index++) references.push(new WeakRef({ index }));
		})();
		expect(await aliveAfterCollecting(references)).toEqual([]);
	});

	it("keeps reporting a target that something still owns", async () => {
		const owner = { held: {} as object };
		const reference = new WeakRef(owner.held);
		// A real owner must fail the check however many rounds it gets.
		expect(await aliveAfterCollecting([reference], 6)).toEqual([reference]);
		expect(await isCollected(reference)).toBe(false);
		expect(owner.held).toBeDefined();
	});

	it("waits for a target that is released several event-loop turns after the first collections", async () => {
		let held: object | null = {};
		const reference = new WeakRef(held);
		let turns = 0;
		const release = () => {
			if (++turns === 6) held = null;
			else setImmediate(release);
		};
		setImmediate(release);
		// One collectGarbage() spans four turns: the target is still held at its end, which a fixed-round check would
		// report as a leak.
		await collectGarbage();
		expect(held).not.toBeNull();
		expect(reference.deref()).toBeDefined();
		expect(await aliveAfterCollecting([reference])).toEqual([]);
	});
});
