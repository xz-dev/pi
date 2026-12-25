import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isTransientDownloadFailure, resolveFreebsdPackages } from "./lib/freebsd-pkg-runtime.mjs";

const ABI = "FreeBSD:15:aarch64";
const SITE = "https://pkg.freebsd.org/FreeBSD:15:aarch64/latest/packagesite.pkg";

function packagesiteArchive(dir) {
	const src = join(dir, "src");
	execFileSync("mkdir", ["-p", src]);
	writeFileSync(join(src, "packagesite.yaml"), JSON.stringify({ name: "node26", version: "26.15.0_1", repopath: "All/node26-26.15.0_1.pkg" }) + "\n");
	const archive = join(dir, "packagesite.pkg");
	execFileSync("tar", ["--zstd", "-cf", archive, "-C", src, "packagesite.yaml"]);
	return readFileSync(archive);
}

function fetchFailed(code) {
	const cause = new AggregateError([Object.assign(new Error("connect " + code), { code })], "");
	cause.code = code;
	return Object.assign(new TypeError("fetch failed"), { cause });
}

async function withMockedFetch(responses, fn) {
	const original = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		const next = responses.shift();
		if (next instanceof Error) throw next;
		return next();
	};
	const dir = mkdtempSync(join(tmpdir(), "pi-freebsd-pkg-test-"));
	try {
		return await fn({ calls, dir });
	} finally {
		globalThis.fetch = original;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("transient fetch failures (ETIMEDOUT / EHOSTUNREACH) are retried until the download succeeds", async () => {
	await withMockedFetch([], async ({ calls, dir }) => {
		const archive = packagesiteArchive(dir);
		const queue = [fetchFailed("ETIMEDOUT"), fetchFailed("EHOSTUNREACH")];
		globalThis.fetch = async (url) => {
			calls.push(String(url));
			const next = queue.shift();
			if (next) throw next;
			return new Response(archive, { status: 200 });
		};
		const started = Date.now();
		const resolved = await resolveFreebsdPackages(ABI, ["node26"], dir);
		assert.deepEqual(resolved, [{ name: "node26", version: "26.15.0_1", repopath: "All/node26-26.15.0_1.pkg" }]);
		assert.deepEqual(calls, [SITE, SITE, SITE]);
		assert.ok(Date.now() - started >= 2000 + 4000 - 50, "retries back off exponentially");
	});
});

test("HTTP 404 and other non-transient HTTP errors are not retried", async () => {
	for (const status of [404, 403]) {
		await withMockedFetch([], async ({ calls, dir }) => {
			globalThis.fetch = async (url) => {
				calls.push(String(url));
				return new Response("missing", { status });
			};
			await assert.rejects(resolveFreebsdPackages(ABI, ["node26"], dir), new RegExp("HTTP " + status));
			assert.equal(calls.length, 1, "HTTP " + status + " must not be retried");
		});
	}
});

test("transient failures stop after a bounded number of attempts", async () => {
	await withMockedFetch([], async ({ calls, dir }) => {
		globalThis.fetch = async (url) => {
			calls.push(String(url));
			throw fetchFailed("ETIMEDOUT");
		};
		await assert.rejects(resolveFreebsdPackages(ABI, ["node26"], dir), /fetch failed/);
		assert.equal(calls.length, 5);
	});
});

test("transient classification covers connection errors but not HTTP 404 or certificate errors", () => {
	assert.equal(isTransientDownloadFailure(fetchFailed("ECONNRESET")), true);
	assert.equal(isTransientDownloadFailure(fetchFailed("EAI_AGAIN")), true);
	assert.equal(isTransientDownloadFailure(Object.assign(new Error("x"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })), true);
	assert.equal(isTransientDownloadFailure(Object.assign(new Error("cert"), { cause: { code: "CERT_HAS_EXPIRED" } })), false);
	assert.equal(isTransientDownloadFailure(new Error("Failed to download x: HTTP 404")), false);
});
