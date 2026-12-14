// Canonical passing owner-lifecycle rows for aggregator/assertion unit tests.
const provenance = (id) => ({ toolName: "bash", toolCallId: `installed-owner/${id}` });

export const INSTALLED_TASK_PROOF = {
	ordinaryExitCodes: [23],
	selfOwnerPid: 20,
	sessionCancellation: { id: 0, status: "not-cancellable", reason: "session owner" },
	ordinary: {
		taskId: 1,
		procwardPid: 21,
		leafPid: 31,
		provenance: provenance(1),
	},
	unrelated: {
		taskId: 2,
		procwardPid: 22,
		leafPid: 32,
		provenance: provenance(2),
		causalAfterReap: "3".repeat(32),
		cancellation: { id: 2, status: "confirmed", exitCode: 143, scope: "kernel", unconfirmed: false },
	},
	lifetime: {
		taskId: 3,
		procwardPid: 23,
		leafPid: 33,
		provenance: provenance(3),
	},
	timeout: { leafPid: 34, cleaned: true },
};

export function passedOwnerRows(os, bun = "1.3.14") {
	const row = (name) => ({
		name,
		pi: { bun },
		status: "passed",
		aliveBefore: true,
		aliveAfter: false,
		peerAlive: true,
		immediateChecks: 1,
	});
	return [
		...["normal-double-fork", "kill-double-fork", "normal-setsid", "kill-setsid"].map(row),
		...(os === "windows"
			? ["normal-installed-task", "kill-installed-task"].map((name) => ({
					...row(name),
					pi: { bun, installed: structuredClone(INSTALLED_TASK_PROOF) },
				}))
			: []),
		...(os === "darwin"
			? [{ ...row("darwin-fast-escape"), status: "known-limitation", limitation: "unseen setsid escape" }]
			: []),
	];
}
