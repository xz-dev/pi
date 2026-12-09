import { writeFileSync } from "node:fs";

const [pidFile, exitFile] = process.argv.slice(2);
if (!pidFile || !exitFile) {
	throw new Error("usage: mcp-server-wrapper.mjs <pid-file> <exit-file>");
}

writeFileSync(
	pidFile,
	`${JSON.stringify({
		pid: process.pid,
		execPath: process.execPath,
		nodeVersion: process.version,
		bunVersion: process.versions.bun ?? null,
		shim: process.env.PI_EXTENSION_NODE_SHIM ?? null,
	})}\n`,
);

// The echo implementation is copied verbatim from packages/mcp/test/fixtures/stdio-server.mjs
// when the acceptance controller stages the local plugin outside Pi.
await import("./stdio-server.mjs");

writeFileSync(exitFile, `${JSON.stringify({ pid: process.pid, exitedAfterStdinClose: true })}\n`);
