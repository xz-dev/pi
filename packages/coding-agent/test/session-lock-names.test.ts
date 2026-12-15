// Task 3.2: lock names are stable, domain-separated and length-prefixed.

import { describe, expect, it } from "vitest";
import { commitLock, directoryGate } from "../src/core/session-lock-names.ts";

describe("session lock names", () => {
	it("is stable for the same identity", () => {
		expect(directoryGate("1", "2")).toBe(directoryGate("1", "2"));
		expect(commitLock("1", "2", "session.jsonl")).toBe(commitLock("1", "2", "session.jsonl"));
	});

	it("separates directory gates from file locks", () => {
		expect(directoryGate("1", "2")).not.toBe(commitLock("1", "2", ""));
	});

	it("distinguishes field boundaries", () => {
		expect(commitLock("12", "3", "x")).not.toBe(commitLock("1", "23", "x"));
		expect(commitLock("1", "2", "ab")).not.toBe(commitLock("1", "2", "abc"));
	});

	it("uses lowercase hex", () => {
		expect(directoryGate("1", "2")).toMatch(/^[0-9a-f]{64}$/);
	});
});
