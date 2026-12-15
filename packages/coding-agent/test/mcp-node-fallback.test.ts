import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpClient } from "@earendil-works/pi-mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fallback from "../src/core/extension-node-fallback-env.ts";
import { allowsMcpNodeFallback } from "../src/core/extension-node-fallback-policy.ts";
import { mcpLaunchEntry } from "../src/extensions/mcp/launch.ts";
import { createDefaultTransport } from "../src/extensions/mcp/runtime.ts";

const fixture = resolve(import.meta.dirname, "../../mcp/test/fixtures/stdio-server.mjs");
const helper = `const {spawnSync} = require('node:child_process'); const p = spawnSync('node', [process.argv[1]], {stdio: 'inherit'}); process.exitCode = p.status ?? 1;`;
const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const bunProbe = process.platform === "win32" ? null : spawnSync("bun", ["--version"], { encoding: "utf8" });
const bunAvailable = bunProbe?.status === 0;

describe("MCP Node fallback launch boundary", () => {
	const dirs: string[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it.each(["direct", "via helper"])(
		"starts an allowed server %s without changing another server's PATH",
		async (mode) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-mcp-node-"));
			dirs.push(dir);
			const bin = join(dir, "fallback bin");
			const empty = join(dir, "empty");
			mkdirSync(bin);
			mkdirSync(empty);
			// Substitute only the launcher provider; the client, transport, child processes and protocol are real.
			copyFileSync(process.execPath, join(bin, process.platform === "win32" ? "node.exe" : "node"));
			const scope = vi.spyOn(fallback, "extensionNodeChildEnv").mockImplementation((env, allowed) => {
				expect(env.PATH).toBe(empty);
				return allowed ? { ...env, PATH: `${empty}${delimiter}${bin}` } : env;
			});
			const config = {
				command: mode === "direct" ? "node" : process.execPath,
				args: mode === "direct" ? [fixture] : ["-e", helper, fixture],
				env: { PATH: empty },
			};
			const allowed = (name: string) => allowsMcpNodeFallback(["mcp:docs-search"], name);
			const client = new McpClient({ name: "scope-test", version: "1" });
			try {
				const entry = mcpLaunchEntry({ config, source: dir, name: "index" }, allowed);
				await client.connect(createDefaultTransport(entry, dir, undefined));
				expect((await client.listTools()).map((tool) => tool.name)).toContain("echo");
				expect((await client.callTool("echo", { text: "space preserved" })).content).toContainEqual({
					type: "text",
					text: "space preserved",
				});
			} finally {
				await client.close();
			}
			const blocked = new McpClient({ name: "scope-test", version: "1" });
			try {
				const entry = mcpLaunchEntry({ config, source: dir, name: "docs_search" }, allowed);
				await expect(blocked.connect(createDefaultTransport(entry, dir, undefined))).rejects.toThrow();
			} finally {
				await blocked.close();
			}
			expect(scope.mock.calls.map(([, allowed]) => allowed)).toEqual([true, false]);
		},
	);

	it.skipIf(!bunAvailable)(
		"runs direct and helper-launched servers through the real embedded fallback chain",
		{ timeout: 30_000 },
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-mcp-compiled-"));
			dirs.push(dir);
			const fixtureDir = join(dir, "fixture");
			const empty = join(dir, "empty");
			const agentDir = join(dir, "agent");
			mkdirSync(fixtureDir);
			mkdirSync(empty);
			mkdirSync(agentDir);
			// Report the actual runtime in serverInfo so an accidentally used real Node cannot pass as the fallback.
			const serverSource = readFileSync(fixture, "utf8").replace('version: "1.0.0"', "Version_PLACEHOLDER");
			writeFileSync(
				join(fixtureDir, "server.mjs"),
				serverSource.replace(
					"Version_PLACEHOLDER",
					`version: process.env.PI_EXTENSION_NODE_SHIM === "1" ? "bun" : "node"`,
				),
			);
			const helperPath = join(fixtureDir, "helper.sh");
			writeFileSync(helperPath, '#!/bin/sh\nexec node "$@"\n', { mode: 0o755 });

			const codingAgentSource = join(repositoryRoot, "packages/coding-agent/src");
			const mcpSource = join(repositoryRoot, "packages/mcp/src/index.ts");
			const driverPath = join(dir, "driver.ts");
			const binaryPath = join(dir, "driver-bin");
			writeFileSync(
				driverPath,
				`import { writeFileSync } from "node:fs";
import { McpClient } from ${JSON.stringify(mcpSource)};
import { allowsMcpNodeFallback } from ${JSON.stringify(`${codingAgentSource}/core/extension-node-fallback-policy.ts`)};
import { mcpLaunchEntry } from ${JSON.stringify(`${codingAgentSource}/extensions/mcp/launch.ts`)};
import { createDefaultTransport } from ${JSON.stringify(`${codingAgentSource}/extensions/mcp/runtime.ts`)};

const [mode, exclusionsJson, fixtureDir, emptyPath, output] = process.argv.slice(2);
const exclusions = JSON.parse(exclusionsJson);
const server = fixtureDir + "/server.mjs";
const config =
	mode === "direct"
		? { command: "node", args: [server], env: { PATH: emptyPath } }
		: { command: fixtureDir + "/helper.sh", args: [server], env: { PATH: emptyPath } };
const attempts = [];
for (const name of ["index", "docs_search"]) {
	const entry = mcpLaunchEntry({ config, source: fixtureDir, name }, (serverName) => allowsMcpNodeFallback(exclusions, serverName));
	const client = new McpClient({ name: "compiled-probe", version: "1" });
	let transport;
	try {
		transport = createDefaultTransport(entry, fixtureDir, undefined);
		await client.connect(transport);
		const tools = await client.listTools();
		const result = await client.callTool("echo", { text: "token-" + mode + "-" + name });
		attempts.push({ name, runtime: client.serverInfo?.version, tools: tools.map((tool) => tool.name), echo: result.content });
	} catch (error) {
		attempts.push({
			name,
			error: String(error instanceof Error ? error.message : error),
			serverStderr: transport && typeof transport.stderr === "string" ? transport.stderr.trim() : undefined,
		});
	} finally {
		await client.close().catch(() => {});
	}
}
writeFileSync(output, JSON.stringify(attempts));
`,
			);
			const compile = spawnSync("bun", ["build", "--compile", driverPath, "--outfile", binaryPath], {
				cwd: repositoryRoot,
				encoding: "utf8",
			});
			expect(compile.status, compile.stderr).toBe(0);

			const runDriver = (mode: string, exclusions: string[], output: string) => {
				const run = spawnSync(binaryPath, [mode, JSON.stringify(exclusions), fixtureDir, empty, output], {
					encoding: "utf8",
					env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
				});
				expect(run.status, run.stderr).toBe(0);
				return JSON.parse(readFileSync(output, "utf8")) as Array<{
					name: string;
					runtime?: string;
					tools?: string[];
					echo?: Array<{ type: string; text: string }>;
					error?: string;
					serverStderr?: string;
				}>;
			};

			for (const mode of ["direct", "helper"]) {
				const attempts = runDriver(mode, ["mcp:docs-search"], join(dir, `out-${mode}.json`));
				const index = attempts.find((attempt) => attempt.name === "index");
				const excluded = attempts.find((attempt) => attempt.name === "docs_search");
				expect(index?.runtime, `${mode} index runtime`).toBe("bun");
				expect(index?.tools).toContain("echo");
				expect(index?.echo).toContainEqual({ type: "text", text: `token-${mode}-index` });
				if (mode === "helper") {
					// The shell helper starts but cannot find node inside; its own error proves no fallback ran.
					expect(excluded?.serverStderr, "helper excluded stderr").toMatch(
						/node.*(not found|No such file)|command not found/i,
					);
				}
				expect(excluded?.error, `${mode} excluded error`).toBeTruthy();
				expect(excluded?.echo, `${mode} excluded must not connect`).toBeUndefined();
			}
			const allBlocked = runDriver("direct", ["mcp:*"], join(dir, "out-all.json"));
			expect(allBlocked.every((attempt) => attempt.error && !attempt.echo)).toBe(true);
		},
	);

	it("never prepares a local child environment for HTTP", () => {
		const scope = vi.spyOn(fallback, "extensionNodeChildEnv");
		createDefaultTransport(
			{
				name: "remote",
				source: "mcp.json",
				config: { url: "https://example.invalid/mcp" },
				nodeFallbackAllowed: true,
			},
			".",
			undefined,
		);
		expect(scope).not.toHaveBeenCalled();
	});
});
