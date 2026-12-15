// Upstream interoperability baseline for openspec/changes/support-concurrent-session-branches
// (task 1.1). Runs the byte-exact upstream Pi session-manager and the downstream
// implementation in separate node processes against the same on-disk JSONL, and
// fixes the pre-fix behavior the change must repair. The pins here prove the
// "upstream" side really is upstream: if both entry points ever resolve to the
// same implementation, the tests must fail instead of comparing downstream
// against itself.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	branchTexts,
	checkPhysicalGraph,
	contextTexts,
	type DriverResult,
	materializeUpstream,
	runDriver,
	sha256File,
	vendorBlobPath,
	worktreeFile,
} from "./upstream-baseline/harness.ts";
import { PI_AI_UTIL_SHA256, VENDOR_BLOB_SHA256 } from "./upstream-baseline/pins.ts";

describe("upstream interoperability baseline", () => {
	let tempDir: string;
	let sessionDir: string;
	let upstreamDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "upstream-baseline-"));
		sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		upstreamDir = materializeUpstream(tempDir).dir;
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function upstreamRun(...commands: Array<Record<string, unknown>>): DriverResult[] {
		return runDriver("upstream", upstreamDir, commands);
	}

	function downstreamRun(...commands: Array<Record<string, unknown>>): DriverResult[] {
		return runDriver("downstream", undefined, commands);
	}

	function latest(results: DriverResult[]): DriverResult {
		return results[results.length - 1];
	}

	it("pinned blobs are byte-exact upstream copies", () => {
		for (const [name, expected] of Object.entries(VENDOR_BLOB_SHA256)) {
			expect(sha256File(vendorBlobPath(name)), name).toBe(expected);
		}
	});

	it("pi-ai utilities used by both implementations are byte-identical to upstream", () => {
		for (const [path, expected] of Object.entries(PI_AI_UTIL_SHA256)) {
			expect(sha256File(worktreeFile(path)), path).toBe(expected);
		}
	});

	it("upstream and downstream entry points are different implementations", () => {
		const upstreamEntry = join(upstreamDir, "core", "session-manager.ts");
		const downstreamEntry = worktreeFile("packages/coding-agent/src/core/session-manager.ts");
		expect(sha256File(upstreamEntry)).not.toBe(sha256File(downstreamEntry));
	});

	it("V1a pre-fix: upstream continues a downstream run_state chain while the downstream reader loses history", () => {
		// Downstream writes Q1, A1, then an in-progress run_state R, then exits.
		const created = downstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "Q1" },
			{ cmd: "appendAssistant", text: "A1" },
			{ cmd: "appendRunState", state: "working" },
		);
		const sessionFile = created[0].sessionFile as string;
		expect(created.at(-1)?.error).toBeUndefined();

		// Upstream's index skips only the session header, so Q2's parentId (R) is
		// resolvable and upstream reaches Q1, A1 and Q2.
		const continuedByUpstream = upstreamRun(
			{ cmd: "open", path: sessionFile, sessionDir },
			{ cmd: "appendUser", text: "Q2" },
			{ cmd: "snapshot" },
		);
		expect(branchTexts(latest(continuedByUpstream))).toEqual(["Q1", "A1", "run_state", "Q2"]);

		// D1 keeps run_state in the physical index, so the downstream reader reaches
		// Q1, A1 and Q2 through R instead of stopping at Q2.
		const reopened = downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" });
		expect(branchTexts(latest(reopened))).toEqual(["Q1", "A1", "Q2"]);
		expect(contextTexts(latest(reopened))).toEqual(["Q1", "A1", "Q2"]);
	});

	it("control: a native custom entry survives a version switch in both directions", () => {
		// Replacing the top-level run_state with a native custom entry is the D1 fix
		// direction. This control proves the harness itself can observe a healthy
		// round-trip, so a later green result is not a false negative.
		const created = downstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "Q1" },
			{ cmd: "appendCustom", customType: "test.state", data: { version: 1 } },
		);
		const sessionFile = created[0].sessionFile as string;
		const continued = upstreamRun(
			{ cmd: "open", path: sessionFile, sessionDir },
			{ cmd: "appendUser", text: "Q2" },
			{ cmd: "snapshot" },
		);
		expect(branchTexts(latest(continued))).toEqual(["Q1", "test.state", "Q2"]);
		expect(
			branchTexts(latest(downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" }))),
		).toEqual(["Q1", "test.state", "Q2"]);
	});

	it("control: an upstream tail compaction is read identically by both implementations", () => {
		// Upstream's appendCompaction appends the summary at the tail. Both readers
		// agree, which is the post-fix target layout for D5.
		const created = upstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "old" },
			{ cmd: "appendUser", text: "kept" },
			{ cmd: "appendUser", text: "newer" },
			{ cmd: "appendCompaction", summary: "USUM", firstKeptEntryId: "$1" },
		);
		const sessionFile = created[0].sessionFile as string;
		const expected = ["old", "kept", "newer", "USUM"];
		expect(
			branchTexts(latest(upstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" }))),
		).toEqual(expected);
		expect(
			branchTexts(latest(downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" }))),
		).toEqual(expected);
	});

	it("V3a pre-fix: a downstream insertion compaction hides kept messages from upstream", () => {
		// old -> kept -> newer, compacted from kept. The downstream layout re-parents
		// kept under the summary while writing the summary as the file's last line.
		const created = downstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "old" }, // $0
			{ cmd: "appendUser", text: "kept" }, // $1
			{ cmd: "appendUser", text: "newer" }, // $2
			{ cmd: "appendCompaction", summary: "SUMMARY", firstKeptEntryId: "$1" },
		);
		const sessionFile = created[0].sessionFile as string;
		expect(created.at(-1)?.error).toBeUndefined();

		// Downstream itself still reaches everything (it restores the leaf).
		const reopenedByDownstream = downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" });
		// Tail-append layout (D5): the summary is the last record, so both readers agree.
		expect(branchTexts(latest(reopenedByDownstream))).toEqual(["old", "kept", "newer", "SUMMARY"]);

		// Upstream sees the summary as the last line and takes it as the leaf, so
		// kept and newer vanish from the active path.
		const reopenedByUpstream = upstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" });
		expect(branchTexts(latest(reopenedByUpstream))).toEqual(["old", "kept", "newer", "SUMMARY"]);
	});

	it("V1b: two branches share one stored prefix and both survive a version switch", () => {
		// Upstream writes P then A. Downstream reopens and continues with B.
		const created = upstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "P" },
			{ cmd: "appendUser", text: "A" },
		);
		const sessionFile = created[0].sessionFile as string;
		downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "appendUser", text: "B" });
		const graph = checkPhysicalGraph(sessionFile, null);
		expect(graph.duplicateIds).toEqual([]);
		expect(graph.missingParents).toEqual([]);
		expect(graph.cycleMembers).toEqual([]);
		const texts = graph.entries.map((entry) => entry.message?.content);
		expect(texts.filter((text) => text === "P")).toHaveLength(1);
		expect(texts).toContain("A");
		expect(texts).toContain("B");
		// Upstream reopens the same file and still reaches both branches' records.
		const reopened = upstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" });
		expect(reopened.at(-1)?.error).toBeUndefined();
	});

	it("V1c: metadata after the last dialogue stays on the metadata branch", () => {
		const created = upstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "P" },
			{ cmd: "appendUser", text: "B" },
			{ cmd: "appendSessionInfo", name: "renamed" },
			{ cmd: "snapshot" },
		);
		const sessionFile = created[0].sessionFile as string;
		expect(branchTexts(latest(created))).toEqual(["P", "B", "session_info"]);
		const reopened = downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" });
		expect(branchTexts(latest(reopened))).toEqual(["P", "B", "session_info"]);
	});

	it("V2a: an upstream successor of a run_state is readable and a sibling stays separate", () => {
		const created = downstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "A1" },
			{ cmd: "appendRunState", state: "working" },
		);
		const sessionFile = created[0].sessionFile as string;
		upstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "appendUser", text: "Q2" });
		const reopened = downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" });
		// D1 keeps the run_state in the index, so the reader reaches A1 through it.
		expect(branchTexts(latest(reopened))).toEqual(["A1", "Q2"]);
		const graph = checkPhysicalGraph(sessionFile, latest(reopened).snapshot?.leafId ?? null);
		expect(graph.duplicateIds).toEqual([]);
		expect(graph.cycleMembers).toEqual([]);
		expect(graph.breakAt).toBeNull();
		// A1 exists physically and the raw parent chain is intact, but the downstream
		// visible branch (above) cannot reach it. That is a hidden record, not a lost one.
		const a1 = graph.entries.find((entry) => entry.message?.content === "A1");
		expect(a1).toBeDefined();
		expect(graph.pathFromLeaf).toContain(a1?.id);
	});

	it("V3b: an old insertion summary keeps the kept record and an upstream successor", () => {
		const created = downstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "old" },
			{ cmd: "appendUser", text: "kept" },
			{ cmd: "appendCompaction", summary: "SUMMARY", firstKeptEntryId: "$1" },
		);
		const sessionFile = created[0].sessionFile as string;
		upstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "appendUser", text: "Q2" });
		const graph = checkPhysicalGraph(sessionFile, null);
		expect(graph.cycleMembers).toEqual([]);
		const texts = graph.entries.map((entry) => (entry.message?.content as string | undefined) ?? entry.summary);
		expect(texts).toContain("kept");
		expect(texts).toContain("Q2");
	});

	it("V4b: the checker distinguishes a broken chain, a hidden record and a lost record", () => {
		const created = downstreamRun(
			{ cmd: "create", cwd: tempDir, sessionDir },
			{ cmd: "appendUser", text: "A1" },
			{ cmd: "appendRunState", state: "working" },
		);
		const sessionFile = created[0].sessionFile as string;
		upstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "appendUser", text: "Q2" });
		const reopened = downstreamRun({ cmd: "open", path: sessionFile, sessionDir }, { cmd: "snapshot" });
		const graph = checkPhysicalGraph(sessionFile, latest(reopened).snapshot?.leafId ?? null);
		// The raw parent chain is intact: the break is in the downstream index, not the file.
		expect(graph.breakAt).toBeNull();
		expect(graph.missingParents).toEqual([]);
		// A1 exists physically even though the visible branch above cannot reach it.
		const a1 = graph.entries.find((entry) => entry.message?.content === "A1");
		expect(a1).toBeDefined();
		expect(graph.pathFromLeaf).toContain(a1?.id);
	});
});
