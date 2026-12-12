import { describe, expect, it } from "vitest";
import { collectGarbage, collectUntilReleased, isCollected } from "./memory-helpers.ts";

describe("collectUntilReleased", () => {
	it("reports nothing alive once the targets are unreachable", async () => {
		const references: WeakRef<object>[] = [];
		(() => {
			for (let index = 0; index < 10; index++) references.push(new WeakRef({ index }));
		})();
		await collectUntilReleased(references);
		expect(references.filter((reference) => reference.deref() !== undefined)).toEqual([]);
	});

	it("keeps reporting a target that something still owns", async () => {
		const owner = { held: {} };
		const reference = new WeakRef(owner.held);
		// A real owner must fail the check however many rounds it gets.
		await collectUntilReleased([reference], 6);
		expect(reference.deref()).toBe(owner.held);
		expect(await isCollected(reference)).toBe(false);
		expect(reference.deref()).toBe(owner.held);
	});

	it("waits for a target that is released several event-loop turns after the first collections", async () => {
		let held: object | null = {};
		const reference = new WeakRef(held);
		let turns = 0;
		const release = () => {
			if (++turns === 10) held = null;
			else setImmediate(release);
		};
		setImmediate(release);
		// Each collectGarbage() spans four turns. One more fixed round after this one would still see a live target.
		await collectGarbage();
		expect(held).not.toBeNull();
		expect(reference.deref()).toBeDefined();
		expect(await isCollected(reference)).toBe(true);
	});
});
