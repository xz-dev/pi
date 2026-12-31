// The smoke and the release aggregator both calculate cold startup from the launcher's original trace.

/** Measure the wall-clock union of both extractions. The outer process timer includes startup and exit. */
export function measureColdStart(id, { elapsedMs, launcherTiming }, executable) {
	const invalid = (reason) => { throw new Error(`${id} invalid cold-version timing: ${reason}`); };
	if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0) invalid("elapsed time");
	const footer = executable.subarray(-104);
	if (footer.length !== 104 || footer.toString("latin1", 0, 8) !== "PINODE01") {
		if (launcherTiming !== undefined) invalid("unexpected launcher evidence for Bun");
		return { coldVersion: elapsedMs };
	}
	if (!Array.isArray(launcherTiming) || launcherTiming.length !== 9) invalid("expected nine cold launcher events");
	// Timing::span reports both times to one decimal. Work in tenths so exact budget boundaries stay exact.
	const marks = {};
	const spans = {};
	for (const [index, line] of launcherTiming.entries()) {
		if (typeof line !== "string") invalid("malformed event");
		const mark = /^pi-launcher-timing: (entry|footer|dirs|prune|spawn_handoff)=(\d{1,9}\.\d)ms$/.exec(line);
		if (mark) {
			if (index !== { entry: 0, footer: 1, dirs: 2, prune: 7, spawn_handoff: 8 }[mark[1]]) invalid(mark[1]);
			marks[mark[1]] = Number(mark[2]) * 10;
			continue;
		}
		const span = /^pi-launcher-timing: (app|runtime)_(ready|extract)=(\d{1,9}\.\d)ms \(t=(\d{1,9}\.\d)ms\)(?: cached=false bytes=([1-9]\d{0,9}) files=([1-9]\d{0,9}))?$/.exec(line);
		if (!span || index < 3 || index > 6) invalid("missing, cached or malformed extraction");
		const [, payload, phase, duration, end, bytes] = span;
		const key = `${payload}_${phase}`;
		if (spans[key]) invalid(`duplicate ${key}`);
		const endTime = Number(end) * 10;
		const start = endTime - Number(duration) * 10;
		// Subtracting two independently rounded readings can move the inferred start by one tick.
		if (start < 0 || start < marks.dirs - 1) invalid(key);
		if (phase === "ready") {
			if (bytes !== undefined) invalid(key);
		} else {
			const ready = spans[`${payload}_ready`];
			if (!ready || ready.start < start - 1 || ready.end > endTime || start === endTime) invalid(key);
			if (Number(bytes) !== Number(footer.readBigUInt64LE(payload === "runtime" ? 16 : 64))) invalid(`${key} payload length`);
		}
		spans[key] = { start, end: endTime };
	}
	const { app_extract: app, runtime_extract: runtime } = spans;
	if (marks.entry > marks.footer || marks.footer > marks.dirs || Math.max(app.end, runtime.end) > marks.prune ||
		marks.prune > marks.spawn_handoff || marks.spawn_handoff > elapsedMs * 10) invalid("event order");
	const overlap = Math.max(0, Math.min(app.end, runtime.end) - Math.max(app.start, runtime.start));
	const extraction = (app.end - app.start) + (runtime.end - runtime.start) - overlap;
	return { coldVersion: elapsedMs, coldExtract: extraction / 10, coldOther: (elapsedMs * 10 - extraction) / 10 };
}

/** Apply independent limits only after recording the measured total and both components. */
export function assertColdStart(id, { coldVersion, coldExtract, coldOther }, limits) {
	if (coldExtract === undefined) {
		if (coldVersion > limits.coldVersionMs) throw new Error(`${id} coldVersionMs ${coldVersion} exceeds authoritative limit ${limits.coldVersionMs}`);
		return;
	}
	const summary = `${id} cold-version ${coldVersion}ms: extraction ${coldExtract}ms, other ${coldOther}ms`;
	if (limits.coldExtractWarnMs !== undefined && coldExtract > limits.coldExtractWarnMs) {
		console.warn(`::warning::${summary}. Extraction exceeds ${limits.coldExtractWarnMs}ms`);
	}
	if (coldExtract > limits.coldExtractMs || coldOther > limits.versionMs) {
		throw new Error(`${summary}. Limits: extraction ${limits.coldExtractMs}ms, other ${limits.versionMs}ms`);
	}
}
