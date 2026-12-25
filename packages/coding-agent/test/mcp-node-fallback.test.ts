import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { McpClient } from "@earendil-works/pi-mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fallback from "../src/core/extension-node-fallback-env.ts";
import { allowsMcpNodeFallback } from "../src/core/extension-node-fallback-policy.ts";
import { mcpLaunchEntry } from "../src/extensions/mcp/launch.ts";
import { createDefaultTransport } from "../src/extensions/mcp/runtime.ts";

const fixture = resolve(import.meta.dirname, "../../mcp/test/fixtures/stdio-server.mjs");
const helper = `const {spawnSync} = require('node:child_process'); const p = spawnSync('node', [process.argv[1]], {stdio: 'inherit'}); process.exitCode = p.status ?? 1;`;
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
