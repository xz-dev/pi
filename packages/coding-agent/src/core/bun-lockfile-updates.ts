// Classify registry dependency movement by comparing Bun text lockfiles.
import { gt, valid } from "semver";
import { stripJsonComments } from "../utils/json.ts";

export interface BunLockfilePackageEntry {
	key: string;
	name: string;
	version: string;
}

export interface BunLockfileUpdateCandidate {
	name: string;
	version: string;
}

export type BunLockfileUpdateOutcome = { kind: "advanced" } | { kind: "unchanged" } | { kind: "unknown" };

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Parse the registry package id entries Pi needs from a supported Bun text lockfile. */
export function parseBunLockfilePackages(text: string): BunLockfilePackageEntry[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripJsonComments(text));
	} catch {
		throw new Error("Unsupported Bun lockfile: invalid JSONC");
	}
	const lock = record(parsed);
	if (!lock || lock.lockfileVersion !== 2 || (lock.configVersion !== 0 && lock.configVersion !== 1)) {
		throw new Error("Unsupported Bun lockfile format");
	}
	const packages = record(lock.packages);
	if (!packages) throw new Error("Unsupported Bun lockfile: missing packages");
	const entries: BunLockfilePackageEntry[] = [];
	for (const [key, value] of Object.entries(packages)) {
		if (!Array.isArray(value) || typeof value[0] !== "string") continue;
		const id = value[0];
		const separator = id.lastIndexOf("@");
		if (separator <= 0) continue;
		const name = id.slice(0, separator);
		const version = id.slice(separator + 1);
		if (!name || valid(version) === null) continue;
		entries.push({ key, name, version });
	}
	return entries;
}

function lockKeyMatches(key: string, name: string): boolean {
	return key === name || key.endsWith(`/${name}`);
}

/**
 * Classify candidates without inventing ownership: every matching old-version lock
 * entry must move forward together, otherwise the result is unchanged or unknown.
 */
export function classifyBunLockfileUpdates<T extends BunLockfileUpdateCandidate>(
	beforeEntries: BunLockfilePackageEntry[],
	afterEntries: BunLockfilePackageEntry[],
	candidates: T[],
): Array<{ candidate: T; outcome: BunLockfileUpdateOutcome }> {
	const afterByKey = new Map(afterEntries.map((entry) => [entry.key, entry]));
	return candidates.map((candidate) => {
		if (valid(candidate.version) === null) return { candidate, outcome: { kind: "unknown" } };
		const matches = beforeEntries.filter(
			(entry) =>
				entry.name === candidate.name &&
				entry.version === candidate.version &&
				lockKeyMatches(entry.key, candidate.name),
		);
		if (matches.length === 0) return { candidate, outcome: { kind: "unknown" } };
		let advanced = 0;
		let unchanged = 0;
		for (const match of matches) {
			const after = afterByKey.get(match.key);
			if (!after || after.name !== candidate.name || valid(after.version) === null) {
				return { candidate, outcome: { kind: "unknown" } };
			}
			if (after.version === match.version) unchanged++;
			else if (gt(after.version, match.version)) advanced++;
			else return { candidate, outcome: { kind: "unknown" } };
		}
		if (advanced === matches.length) return { candidate, outcome: { kind: "advanced" } };
		if (unchanged === matches.length) return { candidate, outcome: { kind: "unchanged" } };
		return { candidate, outcome: { kind: "unknown" } };
	});
}
