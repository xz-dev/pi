import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const smoke = join(here, "smoke-concurrent-session.mjs");
const codingAgent = join(here, "..", "packages", "coding-agent");
const addonSource = join(
	codingAgent,
	"native",
	"session-lock",
	"prebuilds",
	`${process.platform}-${process.arch}`,
	"session-lock.node",
);

test("a pi executable that does not take session locks fails", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-e2e-missing-"));
	const executable = join(dir, "pi");
	writeFileSync(executable, "");
	chmodSync(executable, 0o755);
	const result = spawnSync(process.execPath, [smoke, executable], { encoding: "utf8" });
	rmSync(dir, { recursive: true, force: true });
	assert.notEqual(result.status, 0);
	assert.match(`${result.stdout}\n${result.stderr}`, /did not hold two session locks/);
});

test("a compiled binary loads the embedded session-lock addon", () => {
	const built = spawnSync(process.execPath, [join(codingAgent, "native", "session-lock", "build.mjs")], {
		encoding: "utf8",
	});
	assert.equal(built.status, 0, `${built.stdout ?? ""}\n${built.stderr ?? ""}`);
	const dir = mkdtempSync(join(tmpdir(), "pi-e2e-embedded-"));
	const entry = join(dir, "hold.ts");
	writeFileSync(
		entry,
		`import { SessionFileLock } from ${JSON.stringify(join(codingAgent, "src/core/session-file-lock.ts"))};
const session = process.argv[process.argv.indexOf("--session") + 1];
const held = SessionFileLock.acquireLive(session, String(process.pid));
process.stdin.resume();
process.stdin.on("end", () => { held.release(); process.exit(0); });
`,
	);
	const native = join(dir, "native", "session-lock", "prebuilds", `${process.platform}-${process.arch}`);
	mkdirSync(native, { recursive: true });
	copyFileSync(addonSource, join(native, "session-lock.node"));
	const executable = join(dir, "pi");
	const compiled = spawnSync(
		"bun",
		["build", "--compile", `--asset=${join(dir, "native")}`, entry, "--outfile", executable],
		{ encoding: "utf8", cwd: codingAgent },
	);
	assert.equal(compiled.status, 0, compiled.stderr);
	const result = spawnSync(process.execPath, [smoke, executable], { encoding: "utf8", timeout: 30_000 });
	rmSync(dir, { recursive: true, force: true });
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.match(result.stdout, /"status":"passed"/);
});
