import { describe, expect, it } from "vitest";
import {
	type BunLockfilePackageEntry,
	classifyBunLockfileUpdates,
	parseBunLockfilePackages,
} from "../src/core/bun-lockfile-updates.ts";

function lock(packages: Record<string, [string]>): string {
	return JSON.stringify({ lockfileVersion: 2, configVersion: 1, workspaces: {}, packages });
}

function entries(key: string, name: string, version: string): BunLockfilePackageEntry[] {
	return [{ key, name, version }];
}

describe("Bun lockfile update classification", () => {
	it("parses scoped package ids from a supported text lockfile", () => {
		const parsed = parseBunLockfilePackages(lock({ "@scope/leaf": ["@scope/leaf@2.1.0"] }));
		expect(parsed).toEqual([{ key: "@scope/leaf", name: "@scope/leaf", version: "2.1.0" }]);
	});

	it("confirms only when every matching old-version entry advances", () => {
		const before = [
			...entries("leaf", "leaf", "1.0.0"),
			...entries("owner/leaf", "leaf", "1.0.0"),
			...entries("other/leaf", "leaf", "2.0.0"),
		];
		const after = [
			...entries("leaf", "leaf", "1.1.0"),
			...entries("owner/leaf", "leaf", "1.1.0"),
			...entries("other/leaf", "leaf", "2.0.0"),
		];
		expect(classifyBunLockfileUpdates(before, after, [{ name: "leaf", version: "1.0.0" }])).toEqual([
			{ candidate: { name: "leaf", version: "1.0.0" }, outcome: { kind: "advanced" } },
		]);
	});

	it.each([
		{
			name: "unchanged",
			after: entries("leaf", "leaf", "1.0.0"),
			outcome: { kind: "unchanged" },
		},
		{
			name: "missing after the solver run",
			after: [],
			outcome: { kind: "unknown" },
		},
		{
			name: "downgraded",
			after: entries("leaf", "leaf", "0.9.0"),
			outcome: { kind: "unknown" },
		},
		{
			name: "moved to a different lock key",
			beforeKey: "owner/leaf",
			after: entries("leaf", "leaf", "1.1.0"),
			outcome: { kind: "unknown" },
		},
	])("reports $name conservatively", ({ beforeKey = "leaf", after, outcome }) => {
		const before = entries(beforeKey, "leaf", "1.0.0");
		expect(classifyBunLockfileUpdates(before, after, [{ name: "leaf", version: "1.0.0" }])[0]?.outcome).toEqual(
			outcome,
		);
	});

	it("rejects unsupported lockfile formats instead of guessing", () => {
		expect(() => parseBunLockfilePackages("not json")).toThrow("Unsupported Bun lockfile");
		expect(() => parseBunLockfilePackages(JSON.stringify({ lockfileVersion: 1, packages: {} }))).toThrow(
			"Unsupported Bun lockfile format",
		);
	});
});
