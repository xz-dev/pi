const { spawn } = require("node:child_process");
const { join } = require("node:path");

function spawnNodeProbe({ token }) {
	return new Promise((resolve) => {
		setTimeout(() => {
			const child = spawn("node", [join(__dirname, "probe.cjs"), token], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			let settled = false;
			const finish = (result) => {
				if (settled) return;
				settled = true;
				resolve(result);
			};
			child.stdout.on("data", (chunk) => {
				stdout += String(chunk);
			});
			child.stderr.on("data", (chunk) => {
				stderr += String(chunk);
			});
			child.once("error", (error) => {
				finish({ status: "spawn-error", errorCode: error.code, message: error.message });
			});
			child.once("close", (code, signal) => {
				finish({ status: "exited", code, signal, stdout, stderr });
			});
		}, 2);
	});
}

module.exports = { spawnNodeProbe };
