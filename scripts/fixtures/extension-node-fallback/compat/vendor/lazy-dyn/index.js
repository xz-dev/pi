import { spawnSync } from "node:child_process";
export function run() {
	const child = spawnSync("node", ["-e", "process.stdout.write(process.env.PI_EXTENSION_NODE_SHIM === '1' ? 'NODE_OK' : 'NODE_NO')"], { encoding: "utf8" });
	return child.stdout || child.error?.code || "ERR";
}
