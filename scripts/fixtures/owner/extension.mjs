// Deliberately starts work in the factory: tests the CLI owner before any model or session is needed.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bunTarget } from "../../lib/bun-targets.mjs";

export function inspectOwnerArtifact(embeddedRoot, resourcesRoot) {
	const pkg = JSON.parse(readFileSync(join(embeddedRoot, "package.json"), "utf8").replace(/^\uFEFF/, ""));
	if (typeof pkg.version !== "string" || !pkg.version || /[/\\]/.test(pkg.version) || [".", ".."].includes(pkg.version)) throw new Error("Missing or unsafe embedded artifact version");
	const target = bunTarget(pkg.piConfig?.releaseTarget);
	const name = target.os === "windows" ? "procward.exe" : "procward";
	const owner = join(resourcesRoot, target.id, pkg.version, "process-owner", name);
	const embedded = readFileSync(join(embeddedRoot, "process-owner", name));
	if (!embedded.length || !embedded.equals(readFileSync(owner))) throw new Error("Materialized owner and embedded helper bytes differ");
	return { owner, ownerSha256: createHash("sha256").update(embedded).digest("hex"), artifactVersion: pkg.version, artifactTarget: target.id };
}

export function nodeDistributionAppDir() {
	const entry = process.argv[1];
	if (!entry) return undefined;
	const marker = `${sep}dist${sep}bundle${sep}`;
	const index = entry.lastIndexOf(marker);
	if (index === -1 || !entry.includes(`${sep}node-distribution${sep}app${sep}`)) return undefined;
	return entry.slice(0, index);
}

export function inspectNodeDistributionOwner(appDir) {
	const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8").replace(/^\uFEFF/, ""));
	if (typeof pkg.version !== "string" || !pkg.version || /[/\\]/.test(pkg.version) || [".", ".."].includes(pkg.version)) throw new Error("Missing or unsafe Node distribution version");
	const target = bunTarget(pkg.piConfig?.releaseTarget);
	const name = target.os === "windows" ? "procward.exe" : "procward";
	const candidates = [
		join(appDir, "native", "procward", `${process.platform}-${process.arch}`, name),
		join(appDir, "native", "procward", "host", name),
	];
	const owner = candidates.find((candidate) => existsSync(candidate));
	if (!owner) throw new Error(`Node distribution ships no procward helper: ${candidates.join(', ')}`);
	const bytes = readFileSync(owner);
	if (!bytes.length) throw new Error("Node distribution procward helper is empty");
	return { owner, ownerSha256: createHash("sha256").update(bytes).digest("hex"), artifactVersion: pkg.version, artifactTarget: target.id };
}

// Pi calls the factory with its API only; unit drivers may inject an inspector for stub executables.
export default async function (_pi, { inspect = inspectOwnerArtifact } = {}) {
	let user;
	try { user = String(userInfo().uid); } catch { user = process.env.USER || process.env.USERNAME || "unknown"; }
	const embeddedRoot = process.platform === "win32" ? "B:/~BUN/root" : "/$bunfs/root";
	// The Node distribution ships procward as a real file under its app directory instead of a
	// Bun embedded asset, so attest that shipped helper directly.
	const nodeApp = nodeDistributionAppDir();
	const artifact = nodeApp
		? inspectNodeDistributionOwner(nodeApp)
		: inspect(embeddedRoot, join(tmpdir(), `pi-resources-${user}`));
	const child = spawn(process.env.PI_OWNER_RUNTIME, [join(process.env.PI_OWNER_FIXTURES, "descendant.mjs"), "bridge"], { stdio: "ignore" });
	await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`owner fixture bridge: ${code}`)));
	});
	// Atomic publish: the smoke polls existsSync(ready), so a plain write can be observed empty.
	writeFileSync(`${process.env.PI_OWNER_READY}.tmp`, JSON.stringify({ pid: process.pid, uid: process.getuid?.() ?? null, bun: process.versions.bun ?? null, ...artifact }));
	renameSync(`${process.env.PI_OWNER_READY}.tmp`, process.env.PI_OWNER_READY);
	while (!existsSync(process.env.PI_OWNER_RELEASE)) await delay(10);
	process.exit(0);
}
