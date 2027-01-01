// Called before V8 starts the host. Empty stdout leaves the runtime's own limit intact.
if (process.arch === "x64" || process.arch === "arm64") {
	const available = process.availableMemory();
	const constrained = process.constrainedMemory();
	const bytes = constrained > 0 ? Math.min(available, constrained) : available;
	// Leave at least half for other panes and native allocations; never shrink a small host.
	const budget = Math.min(8192, Math.floor(bytes / (2 * 1024 * 1024)));
	const current = require("node:v8").getHeapStatistics().heap_size_limit / (1024 * 1024);
	if (budget > Math.max(4096, current)) process.stdout.write(`${budget}\n`);
}
