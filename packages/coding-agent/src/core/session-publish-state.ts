// Publish-state record for a session file (task 3.6, D7). One small file per
// commit lock remembers whether the last publish finished. A crash between the
// file write and this record leaves `publishing`; recovery treats a valid file
// as published and never replays the old operation.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface PublishRecord {
	state: "publishing" | "ready";
	generation: number;
	length: number;
	digest: string;
}

export function publishRecordPath(runtimeDir: string, lockName: string): string {
	return join(runtimeDir, "files", lockName, "head");
}

export function writePublishRecord(runtimeDir: string, lockName: string, record: PublishRecord): void {
	const path = publishRecordPath(runtimeDir, lockName);
	mkdirSync(join(path, ".."), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(record));
	renameSync(temporary, path);
}

export function readPublishRecord(runtimeDir: string, lockName: string): PublishRecord | undefined {
	try {
		const parsed = JSON.parse(readFileSync(publishRecordPath(runtimeDir, lockName), "utf8")) as PublishRecord;
		if (parsed.state !== "publishing" && parsed.state !== "ready") return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}
