import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import lazyCjs from "lazy-cjs";
import lazyEsm from "lazy-esm";

const require2 = createRequire(import.meta.url);
const nodeEval = "process.stdout.write(process.env.PI_EXTENSION_NODE_SHIM === '1' ? 'NODE_OK' : 'NODE_NO')";

function direct(asyncSpawn: boolean): string | Promise<string> {
	const args = ["-e", nodeEval];
	if (!asyncSpawn) {
		const child = spawnSync("node", args, { encoding: "utf8" });
		return child.stdout || child.error?.code || "ERR";
	}
	return new Promise((resolve) => {
		const child = spawn("node", args);
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.once("error", (error) => resolve(error.code ?? "ERR"));
		child.once("close", () => resolve(out));
	});
}

async function probe() {
	return {
		sync: direct(false),
		spawn: await direct(true),
		cjs: lazyCjs.run(),
		esm: lazyEsm.run(),
		dyn: (await import("lazy-dyn")).run(),
	};
}

function readCjs(specifier: string) {
	try {
		return require2(specifier).hello();
	} catch (error) {
		return `ERROR ${error instanceof Error ? error.message : String(error)}`;
	}
}

const requireResults = {
	bare: readCjs("cjsdep"),
	resolved: readCjs(fileURLToPath(import.meta.resolve("cjsdep"))),
};

export default async function () {
	const load = await probe();
	console.error(`REPRO require ${JSON.stringify(requireResults)}`);
	console.error(`REPRO load ${JSON.stringify(load)}`);
	const execute = await probe();
	console.error(`REPRO execute ${JSON.stringify(execute)}`);
}
