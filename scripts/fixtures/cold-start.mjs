// Minimal staged executable and cold launcher evidence for smoke and aggregation tests.
export function nodeFixture(script = "fixture") {
	const body = Buffer.from(`${script}\n`);
	const footer = Buffer.alloc(104);
	footer.write("PINODE01");
	footer.writeBigUInt64LE(BigInt(body.length), 8);
	footer.writeBigUInt64LE(12n, 16);
	footer.writeBigUInt64LE(BigInt(body.length + 12), 56);
	footer.writeBigUInt64LE(34n, 64);
	return Buffer.concat([body, Buffer.alloc(46), footer]);
}

// App starts one millisecond after runtime and normally ends last.
export function coldTrace(extractionMs) {
	return [
		"pi-launcher-timing: entry=0.0ms",
		"pi-launcher-timing: footer=0.1ms",
		"pi-launcher-timing: dirs=1.0ms",
		"pi-launcher-timing: runtime_ready=0.1ms (t=3.0ms)",
		"pi-launcher-timing: runtime_extract=2.0ms (t=4.0ms) cached=false bytes=12 files=2",
		`pi-launcher-timing: app_ready=0.5ms (t=${(extractionMs + 1).toFixed(1)}ms)`,
		`pi-launcher-timing: app_extract=${(extractionMs - 1).toFixed(1)}ms (t=${(extractionMs + 2).toFixed(1)}ms) cached=false bytes=34 files=5`,
		`pi-launcher-timing: prune=${(extractionMs + 3).toFixed(1)}ms`,
		`pi-launcher-timing: spawn_handoff=${(extractionMs + 4).toFixed(1)}ms`,
	];
}
