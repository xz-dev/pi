import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { systemNodeZipCommand, writeSystemNodeVariant } from "./lib/system-node-variant.mjs";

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
		assert.ok(existsSync(join(extractDir, "pi-linux-x64-gnu-modern-system-node/pi-system-node.mjs")));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});
