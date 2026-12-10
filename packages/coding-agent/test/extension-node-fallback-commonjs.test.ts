import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, describe, expect, it } from "vitest";
import { loadFallbackCommonJS } from "../src/core/extensions/node-fallback-commonjs.ts";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false });
const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function writeTree(root: string, files: Record<string, string>): void {
	for (const [name, source] of Object.entries(files)) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, source);
	}
}

// The graph Publish run 48482817867 failed on, reduced from semver: two classes require each other,
// and a third file constructs one of them while the other class's constructor constructs it again.
const cycleFiles: Record<string, string> = {
	"package.json": `${JSON.stringify({ name: "cycle-semver", version: "1.0.0", main: "index.js" })}\n`,
	"classes/comparator.js":
		"class Comparator {\n\tconstructor(value) { this.value = value; }\n\ttest(version) { return new Range(this.value).has(version); }\n}\nmodule.exports = Comparator;\nconst Range = require('./range');\n",
	"classes/range.js":
		"class Range {\n\tconstructor(value) { this.value = value; this.set = [new Comparator(value)]; }\n\thas(version) { return version === this.value; }\n}\nmodule.exports = Range;\nconst Comparator = require('./comparator');\n",
	"ranges/subset.js":
		"const Range = require('../classes/range.js');\nconst Comparator = require('../classes/comparator.js');\nconst minimum = [new Comparator('>=0.0.0-0')];\nmodule.exports = (a, b) => minimum.length === 1 && new Range(a).has(b);\n",
	"index.js":
		"const Comparator = require('./classes/comparator');\nconst Range = require('./classes/range');\nmodule.exports = { Comparator, Range, subset: require('./ranges/subset') };\n",
};

describe("fallback CommonJS evaluation", () => {
	it("constructs classes across a circular require, including the constructor that runs during load", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-cjs-cycle-"));
		temporaryDirectories.push(root);
		writeTree(root, cycleFiles);
		const loaded = loadFallbackCommonJS(join(root, "index.js"), jiti) as {
			Comparator: new (value: string) => { value: string; test(version: string): boolean };
			subset: (left: string, right: string) => boolean;
		};
		const comparator = new loaded.Comparator("1.2.3");
		expect(comparator.value).toBe("1.2.3");
		expect(comparator.test("1.2.3")).toBe(true);
		expect(loaded.subset("1.2.3", "1.2.3")).toBe(true);
		// A second load is the same exports object. jiti's interop proxy is a new object on every require.
		expect(loadFallbackCommonJS(join(root, "index.js"), jiti)).toBe(loaded);
		expect(comparator.constructor).toBe(loaded.Comparator);
	});

	it("returns one module object for a symlink and for the real path", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-cjs-link-"));
		temporaryDirectories.push(root);
		const real = join(root, "real");
		mkdirSync(real);
		writeFileSync(join(real, "id.js"), "module.exports = { token: 1 };\n");
		const link = join(root, "link");
		symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
		const viaReal = loadFallbackCommonJS(join(real, "id.js"), jiti);
		const viaLink = loadFallbackCommonJS(join(link, "id.js"), jiti);
		expect(viaLink).toBe(viaReal);
	});

	it.skipIf(process.platform !== "win32")("shares one module across Windows path spellings", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-cjs-spell-"));
		temporaryDirectories.push(root);
		const filename = join(root, "id.js");
		writeFileSync(filename, "module.exports = { token: 2 };\n");
		const forward = filename.replaceAll("\\", "/");
		const back = filename.replaceAll("/", "\\");
		const lower = back.toLowerCase();
		expect(loadFallbackCommonJS(forward, jiti)).toBe(loadFallbackCommonJS(back, jiti));
		expect(loadFallbackCommonJS(lower, jiti)).toBe(loadFallbackCommonJS(back, jiti));
	});

	it("loads the real semver package, whose subset helper constructs Comparator at load time", () => {
		const semver = createRequire(join(repositoryRoot, "package.json")).resolve("semver");
		const loaded = loadFallbackCommonJS(semver, jiti) as {
			gt: (left: string, right: string) => boolean;
			satisfies: (version: string, range: string) => boolean;
			validRange: (range: string) => string | null;
			subset: (sub: string, dom: string) => boolean;
			Comparator: new (value: string) => { value: string };
		};
		expect(loaded.gt("1.2.4", "1.2.3")).toBe(true);
		expect(loaded.satisfies("1.2.3", "^1.0.0")).toBe(true);
		expect(loaded.validRange(">=1")).toBe(">=1.0.0");
		expect(loaded.subset("^1.2.0", "^1.0.0")).toBe(true);
		expect(new loaded.Comparator(">=1.0.0").value).toBe(">=1.0.0");
	});
});
