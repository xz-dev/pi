/** Parse extension-load debug lines. A missing field is a failure, not a zero. */

export const REQUIRED_LOAD_FIELDS = [
	"planned",
	"actual",
	"hit",
	"compatParses",
	"builds",
	"jitiTransforms",
	"fallbacks",
	"verifyFiles",
	"verifyBytes",
	"verifyMs",
	"dirEnums",
];

/** One `pi: extension-load` line, or undefined when the line is not a load record. */
export function parseExtensionLoadLine(line) {
	const prefix = "pi: extension-load ";
	if (!line.startsWith(prefix)) return undefined;
	const body = line.slice(prefix.length);
	const choice = body.split(" ")[0];
	if (choice !== "bundle" && choice !== "jiti") {
		throw new Error(`extension-load choice is not bundle or jiti: ${line}`);
	}
	const fields = { choice };
	for (const key of REQUIRED_LOAD_FIELDS) {
		const match = body.match(new RegExp(`(?:^|\\s)${key}=(\\S*)`));
		if (!match) throw new Error(`extension-load line is missing ${key}: ${line}`);
		fields[key] = match[1];
	}
	for (const key of ["compatParses", "builds", "jitiTransforms", "fallbacks", "verifyFiles", "verifyBytes", "dirEnums"]) {
		if (!/^\d+$/.test(fields[key])) throw new Error(`extension-load ${key} is not a count: ${line}`);
		fields[key] = Number(fields[key]);
	}
	if (fields.hit !== "0" && fields.hit !== "1") throw new Error(`extension-load hit is not 0 or 1: ${line}`);
	fields.hit = fields.hit === "1";
	return fields;
}

export function loadLines(stderr) {
	const lines = [];
	for (const line of stderr.split(/\r?\n/)) {
		if (!line.includes("pi: extension-load ")) continue;
		const parsed = parseExtensionLoadLine(line.trim());
		if (parsed) lines.push(parsed);
	}
	if (lines.length === 0) throw new Error("extension-load debug produced no records");
	return lines;
}

export function median(values) {
	if (values.length === 0) throw new Error("median of an empty sample");
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

/** Hard relative limit from the design: slower median <= faster * 1.25 + 100ms. */
export function withinRelativeLimit(slower, faster) {
	return slower <= faster * 1.25 + 100;
}
