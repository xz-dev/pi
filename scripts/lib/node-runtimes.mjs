#!/usr/bin/env node
// Authoritative pinned Node.js runtime archives for the xz-dev/pi official Node distribution.
// 11 of 14 targets use official nodejs.org builds directly; only linux-arm64-musl, freebsd-x64,
// and freebsd-arm64 use source builds from the official Node.js source tarball, published once
// to the immutable non-latest Release tag `node-runtime-v${NODE_RUNTIME_VERSION}` and reused long-term.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const NODE_RUNTIME_VERSION = "26.15.1";
export const NODE_RUNTIME_RELEASE_TAG = `node-runtime-v${NODE_RUNTIME_VERSION}`;
export const COREPACK_VERSION = "0.37.0";
export const COREPACK_ARCHIVE = `corepack-${COREPACK_VERSION}.tgz`;
export const COREPACK_URL = `https://registry.npmjs.org/corepack/-/corepack-${COREPACK_VERSION}.tgz`;
export const COREPACK_SHA512_BASE64 =
	"UUwGVbTx7z3torUdJiXulXyhbU5T1KCpXamE5ol0COoO17+brpf26jy5ehZvG0Lo4tj2KRI1/c7oQkhYGWrTiw==";

const OFFICIAL_BASE = `https://nodejs.org/dist/v${NODE_RUNTIME_VERSION}`;
const UNOFFICIAL_BASE = `https://unofficial-builds.nodejs.org/download/release/v${NODE_RUNTIME_VERSION}`;
const SOURCE_RELEASE_BASE = `https://github.com/xz-dev/pi/releases/download/${NODE_RUNTIME_RELEASE_TAG}`;

const OFFICIAL_RUNTIMES = Object.freeze({
	"darwin-arm64": {
		file: `node-v${NODE_RUNTIME_VERSION}-darwin-arm64.tar.xz`,
		url: `${OFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-darwin-arm64.tar.xz`,
		sha256: "6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20",
		format: "tar.xz",
		source: "nodejs.org",
	},
	"darwin-x64": {
		file: `node-v${NODE_RUNTIME_VERSION}-darwin-x64.tar.xz`,
		url: `${OFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-darwin-x64.tar.xz`,
		sha256: "ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9",
		format: "tar.xz",
		source: "nodejs.org",
	},
	"linux-arm64-gnu": {
		file: `node-v${NODE_RUNTIME_VERSION}-linux-arm64.tar.xz`,
		url: `${OFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-linux-arm64.tar.xz`,
		sha256: "47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420",
		format: "tar.xz",
		source: "nodejs.org",
	},
	"linux-x64-gnu": {
		file: `node-v${NODE_RUNTIME_VERSION}-linux-x64.tar.xz`,
		url: `${OFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-linux-x64.tar.xz`,
		sha256: "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae",
		format: "tar.xz",
		source: "nodejs.org",
	},
	"linux-x64-musl": {
		file: `node-v${NODE_RUNTIME_VERSION}-linux-x64-musl.tar.xz`,
		url: `${OFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-linux-x64-musl.tar.xz`,
		sha256: "18dbdd29d2c5f0cc99d4b08374994de8da2951cfdc505ad3cad092fcef8c4c9d",
		format: "tar.xz",
		source: "nodejs.org",
	},
	"windows-arm64": {
		file: `node-v${NODE_RUNTIME_VERSION}-win-arm64.zip`,
		url: `${OFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-win-arm64.zip`,
		sha256: "41319cc1ed09ff2ec785fcc23343867d03e9479c5ebed3546a7fa50fb220729a",
		format: "zip",
		source: "nodejs.org",
	},
	"windows-x64": {
		file: `node-v${NODE_RUNTIME_VERSION}-win-x64.zip`,
		url: `${OFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-win-x64.zip`,
		sha256: "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e",
		format: "zip",
		source: "nodejs.org",
	},
	"linux-arm64-musl": {
		file: `node-v${NODE_RUNTIME_VERSION}-linux-arm64-musl.tar.xz`,
		url: `${UNOFFICIAL_BASE}/node-v${NODE_RUNTIME_VERSION}-linux-arm64-musl.tar.xz`,
		sha256: "8c2b01a7788b44b3eeaa064af4aecfde1462ef5ce527eb4837ffc2ec45dcb712",
		format: "tar.xz",
		source: "unofficial-builds.nodejs.org",
	},
	"freebsd-x64": {
		file: `node-v${NODE_RUNTIME_VERSION}-freebsd-x64.tar.xz`,
		url: `${SOURCE_RELEASE_BASE}/node-v${NODE_RUNTIME_VERSION}-freebsd-x64.tar.xz`,
		sha256: "",
		format: "tar.xz",
		source: "xz-dev-official-source",
	},
	"freebsd-arm64": {
		file: `node-v${NODE_RUNTIME_VERSION}-freebsd-arm64.tar.xz`,
		url: `${SOURCE_RELEASE_BASE}/node-v${NODE_RUNTIME_VERSION}-freebsd-arm64.tar.xz`,
		sha256: "",
		format: "tar.xz",
		source: "xz-dev-official-source",
	},
});

export function nodeRuntimeForTarget(targetId) {
	const key = targetId.replace(/-(baseline|modern)$/, "");
	const entry = OFFICIAL_RUNTIMES[key];
	if (!entry) throw new Error(`No pinned Node runtime configured for target: ${targetId}`);
	return entry;
}

export async function fetchVerifiedAsset({ file, url, sha256, sha512Base64, cacheDir }) {
	const dir = resolve(cacheDir || process.env.PI_NODE_RUNTIME_CACHE_DIR || ".cache/node-runtimes");
	mkdirSync(dir, { recursive: true });
	const dest = join(dir, file);

	const verify = (bytes) => {
		if (sha256 !== undefined) {
			if (!/^[0-9a-f]{64}$/.test(sha256)) {
				throw new Error(`Pinned SHA-256 missing for ${file}; build and publish ${NODE_RUNTIME_RELEASE_TAG} first`);
			}
			const actual = createHash("sha256").update(bytes).digest("hex");
			if (actual !== sha256) throw new Error(`SHA-256 mismatch for ${file}: expected ${sha256}, got ${actual}`);
		}
		if (sha512Base64 !== undefined) {
			const actual = createHash("sha512").update(bytes).digest("base64");
			if (actual !== sha512Base64) {
				throw new Error(`SHA-512 mismatch for ${file}: expected ${sha512Base64}, got ${actual}`);
			}
		}
	};

	if (existsSync(dest)) {
		const cached = readFileSync(dest);
		verify(cached);
		return { path: dest, bytes: cached };
	}

	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok) {
		throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
	}
	const bytes = Buffer.from(await response.arrayBuffer());
	verify(bytes);
	const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(tmp, bytes);
	try {
		renameSync(tmp, dest);
	} catch {
		rmSync(tmp, { force: true });
	}
	return { path: dest, bytes };
}
