import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
		const extractDir = join(work, "extracted");
		mkdirSync(join(appDir, "dist/bundle"), { recursive: true });
		mkdirSync(extractDir, { recursive: true });
		writeFileSync(join(appDir, "dist/bundle/node-runtime.js"), "console.log('ok');\n");
		const archive = writeSystemNodeVariant(appDir, { id: "linux-x64-gnu-modern", os: "linux" }, outDir);
		assert.ok(existsSync(archive));
		execFileSync("unzip", ["-q", archive, "-d", extractDir]);
		assert.equal(
			readFileSync(join(extractDir, "pi-linux-x64-gnu-modern-system-node/app/dist/bundle/node-runtime.js"), "utf8"),
			"console.log('ok');\n",
		);
		assert.ok(existsSync(join(extractDir, "pi-linux-x64-gnu-modern-system-node/pi")));
		assert.ok(existsSync(join(extractDir, "pi-linux-x64-gnu-modern-system-node/pi-system-node.mjs")));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});
