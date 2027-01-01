import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { systemNodeZipCommand, writeSystemNodeVariant } from "./lib/system-node-variant.mjs";

test("heap probe only raises the default with enough available, constrained memory", () => {
	const code = readFileSync(new URL("../native/node-launcher/heap-budget.cjs", import.meta.url), "utf8");
	function probe(available, limit = 0, arch = "x64", heap = 4192) {
		let output = "";
		runInNewContext(code, {
			process: { arch, availableMemory: () => available * 2 ** 20, constrainedMemory: () => limit * 2 ** 20, stdout: { write: (value) => { output += value; } } },
			require: () => ({ getHeapStatistics: () => ({ heap_size_limit: heap * 2 ** 20 }) }),
		});
		return output;
	}
	assert.equal(probe(12288), "6144\n");
	assert.equal(probe(32768), "8192\n");
	assert.equal(probe(32768, 10240), "5120\n");
	assert.equal(probe(32768, 4096), "");
	assert.equal(probe(4096), "");
	assert.equal(probe(0), "");
	assert.equal(probe(16384, 0, "ia32"), "");
	assert.equal(probe(16384, 0, "x64", 9000), "");
});


test("system-node ignores invalid heap probe output and honors explicit limits", () => {
	const work = mkdtempSync(join(tmpdir(), "pi-sysnode-heap-"));
	try {
		const windows = process.platform === "win32";
		const app = join(work, "app");
		mkdirSync(join(app, "dist/bundle"), { recursive: true });
		writeFileSync(join(app, "dist/bundle/cli.js"), "console.log(JSON.stringify(process.execArgv));\n");
		const target = { id: "test", os: windows ? "windows" : "linux" };
		const archive = writeSystemNodeVariant(app, target, work);
		if (windows) execFileSync(join(process.env.SystemRoot, "System32/tar.exe"), ["-xf", archive, "-C", work]);
		else execFileSync("unzip", ["-q", archive, "-d", work]);
		const cwd = join(work, "pi-test-system-node");
		const launch = (value, options = "") => {
			writeFileSync(join(cwd, "pi-heap.cjs"), `console.log(${JSON.stringify(value)});`);
			const output = execFileSync(windows ? process.env.ComSpec : join(cwd, "pi"), windows ? ["/d", "/c", "pi.cmd"] : [], {
				cwd, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: options },
			});
			return JSON.parse(output);
		};
		for (const invalid of ["ready", "4096", "8193"]) assert.deepEqual(launch(invalid), []);
		assert.deepEqual(launch("6144"), ["--max-old-space-size=6144"]);
		assert.deepEqual(launch("6144", "--max-old-space-size=256"), []);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});

test("systemNodeZipCommand uses System32 tar.exe --format=zip on Windows", () => {
	assert.deepEqual(
		systemNodeZipCommand("D:\\out\\pi.zip", "pi-windows-x64-modern-system-node", {
			platform: "win32",
			env: { SystemRoot: "C:\\Windows" },
		}),
		{
			command: join("C:\\Windows", "System32", "tar.exe"),
			args: ["--format=zip", "-cf", "D:\\out\\pi.zip", "pi-windows-x64-modern-system-node"],
		},
	);
	assert.equal(
		systemNodeZipCommand("out.zip", "pkg", {
			platform: "win32",
			env: { WINDIR: "D:\\Win" },
		}).command,
		join("D:\\Win", "System32", "tar.exe"),
	);
	assert.equal(
		systemNodeZipCommand("out.zip", "pkg", { platform: "win32", env: {} }).command,
		join("C:\\Windows", "System32", "tar.exe"),
	);
});

test("systemNodeZipCommand uses zip -q -r -y on POSIX", () => {
	assert.deepEqual(
		systemNodeZipCommand("/tmp/pi.zip", "pi-linux-x64-gnu-modern-system-node", { platform: "linux", env: {} }),
		{
			command: "zip",
			args: ["-q", "-r", "-y", "/tmp/pi.zip", "pi-linux-x64-gnu-modern-system-node"],
		},
	);
});

test("writeSystemNodeVariant produces an unzip-compatible archive without bundling Node", { skip: process.platform === "win32" }, () => {
	const work = mkdtempSync(join(tmpdir(), "pi-sysnode-test-"));
	try {
		const appDir = join(work, "app");
		const outDir = join(work, "out");
		const extractDir = join(work, "extracted #1");
		mkdirSync(join(appDir, "dist/bundle"), { recursive: true });
		mkdirSync(extractDir, { recursive: true });
		writeFileSync(join(appDir, "dist/bundle/node-runtime.js"), "console.log('ok');\n");
		writeFileSync(join(appDir, "dist/bundle/cli.js"), "console.log(JSON.stringify(process.argv.slice(1)));\n");
		const archive = writeSystemNodeVariant(appDir, { id: "linux-x64-gnu-modern", os: "linux" }, outDir);
		assert.ok(existsSync(archive));
		execFileSync("unzip", ["-q", archive, "-d", extractDir]);
		assert.equal(
			readFileSync(join(extractDir, "pi-linux-x64-gnu-modern-system-node/app/dist/bundle/node-runtime.js"), "utf8"),
			"console.log('ok');\n",
		);
		const root = join(extractDir, "pi-linux-x64-gnu-modern-system-node");
		const link = join(work, "pi link");
		symlinkSync(join(root, "pi"), link);
		for (const launcher of [join(root, "pi"), link]) {
			const argv = execFileSync(launcher, ["--flag", "two words"], { cwd: work, encoding: "utf8" });
			assert.deepEqual(JSON.parse(argv), [realpathSync(join(root, "app/dist/bundle/cli.js")), "--flag", "two words"]);
		}
		assert.ok(existsSync(join(root, "pi-system-node.mjs")));
		writeFileSync(join(root, "app/dist/bundle/cli.js"), "console.log(JSON.stringify({ args: process.execArgv, heap: require('node:v8').getHeapStatistics().heap_size_limit / 1048576 }));\n");
		const launch = (options) => JSON.parse(execFileSync(link, [], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: options } }));
		const capped = launch("--max-old-space-size=256");
		assert.ok(capped.heap < 512);
		assert.deepEqual(capped.args, []);
		const actual = launch("");
		if (actual.args.length) {
			assert.ok(actual.heap > 4096);
			assert.match(actual.args[0], /^--max-old-space-size=\d+$/);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});
