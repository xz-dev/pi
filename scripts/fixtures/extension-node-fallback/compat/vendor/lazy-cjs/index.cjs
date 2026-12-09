const { spawnSync } = require("node:child_process");
exports.run = function () {
	const child = spawnSync("node", ["-e", "process.stdout.write(process.env.PI_EXTENSION_NODE_SHIM === '1' ? 'NODE_OK' : 'NODE_NO')"], { encoding: "utf8" });
	return child.stdout || (child.error && child.error.code) || "ERR";
};
