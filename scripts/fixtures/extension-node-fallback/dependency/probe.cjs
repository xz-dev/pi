const token = process.argv[2] ?? "";
console.log(token);
console.log(
	JSON.stringify({
		pid: process.pid,
		execPath: process.execPath,
		nodeVersion: process.version,
		bunVersion: process.versions.bun ?? null,
		shim: process.env.PI_EXTENSION_NODE_SHIM ?? null,
	}),
);
