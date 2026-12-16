/** Counts extension startup work. Printed only when PI_EXTENSION_LOAD_DEBUG=1. */

export interface ExtensionStartupWork {
	builds: number;
	compatParses: number;
	jitiTransforms: number;
	fallbacks: number;
	verifyFiles: number;
	verifyBytes: number;
	verifyMs: number;
	directoryEnumerations: number;
}

export function emptyExtensionStartupWork(): ExtensionStartupWork {
	return {
		builds: 0,
		compatParses: 0,
		jitiTransforms: 0,
		fallbacks: 0,
		verifyFiles: 0,
		verifyBytes: 0,
		verifyMs: 0,
		directoryEnumerations: 0,
	};
}

const totals = emptyExtensionStartupWork();
let marked = emptyExtensionStartupWork();

function snapshot(): ExtensionStartupWork {
	return { ...totals };
}

/** Work since the previous delta. One load records its own counts. */
export function takeExtensionStartupDelta(): ExtensionStartupWork {
	const now = snapshot();
	const delta = emptyExtensionStartupWork();
	(Object.keys(delta) as Array<keyof ExtensionStartupWork>).forEach((key) => {
		delta[key] = now[key] - marked[key];
	});
	marked = now;
	return delta;
}

/** Totals for the current process. A missing field is not zero. */
export function extensionStartupTotals(): ExtensionStartupWork {
	return snapshot();
}

export function countExtensionBuild(): void {
	totals.builds += 1;
}

export function countCompatParse(): void {
	totals.compatParses += 1;
}

export function countJitiTransform(): void {
	totals.jitiTransforms += 1;
}

export function countExtensionFallback(): void {
	totals.fallbacks += 1;
}

/** One freshness read of a known file. Shared paths call this once per round. */
export function countVerifyRead(bytes: number, ms: number): void {
	totals.verifyFiles += 1;
	totals.verifyBytes += bytes;
	totals.verifyMs += ms;
}

/** A directory listing during startup maintenance. Freshness checks must not call this. */
export function countDirectoryEnumeration(): void {
	totals.directoryEnumerations += 1;
}

export function resetExtensionStartupCounts(): void {
	const blank = emptyExtensionStartupWork();
	(Object.keys(blank) as Array<keyof ExtensionStartupWork>).forEach((key) => {
		totals[key] = 0;
		marked[key] = 0;
	});
}
