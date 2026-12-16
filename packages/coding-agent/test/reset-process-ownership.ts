// Clears process-ownership module state around each coding-agent test file.
// Shared workers evaluate procward.ts once, so a file that records an owner or a pending
// shutdown leaves process_list/process_kill and the shutdown guard for the files after it.
// The specifier is not a literal: this branch's own tree has no procward module, and the
// integrated tree does.

import { afterAll, beforeAll } from "vitest";

const ownershipModule = "../src/utils/procward.ts";

async function resetProcessOwnership(): Promise<void> {
	try {
		const mod = (await import(ownershipModule)) as {
			resetProcessOwnershipForTests?: () => void;
		};
		mod.resetProcessOwnershipForTests?.();
	} catch (error) {
		const missing =
			typeof error === "object" && error !== null && "code" in error && error.code === "ERR_MODULE_NOT_FOUND";
		if (!missing) throw error;
	}
}

beforeAll(resetProcessOwnership);
afterAll(resetProcessOwnership);
