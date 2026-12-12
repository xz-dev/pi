export interface NodeProbeResult {
	status: "spawn-error" | "exited" | "fixture-error";
	errorCode?: string;
	message?: string;
	code?: number | null;
	signal?: string | null;
	stdout?: string;
	stderr?: string;
}

export function spawnNodeProbe(options: { token: string }): Promise<NodeProbeResult>;
