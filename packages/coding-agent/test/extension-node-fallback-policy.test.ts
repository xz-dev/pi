import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allowsExtensionNodeFallback, allowsMcpNodeFallback } from "../src/core/extension-node-fallback-policy.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { getPathComparisonKey } from "../src/utils/paths.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function createPackageManager(): { packageManager: DefaultPackageManager; cwd: string; agentDir: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-node-fallback-policy-"));
	temporaryDirectories.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	return {
		packageManager: new DefaultPackageManager({ cwd, agentDir, settingsManager: SettingsManager.inMemory() }),
		cwd,
		agentDir,
	};
}

describe("allowsExtensionNodeFallback", () => {
	it("matches canonical npm and git package identities without versions or refs", () => {
		const { packageManager } = createPackageManager();
		const npmIdentity = packageManager.getPackageIdentity("npm:@example/search-tools@1.2.3");
		const gitIdentity = packageManager.getPackageIdentity("git:github.com/nicobailon/pi-intercom@918f973");

		expect(npmIdentity).toBe("npm:@example/search-tools");
		expect(gitIdentity).toBe("git:github.com/nicobailon/pi-intercom");
		expect(allowsExtensionNodeFallback(["npm:@example/search-tools"], npmIdentity)).toBe(false);
		expect(allowsExtensionNodeFallback(["git:github.com/nicobailon/pi-intercom"], gitIdentity)).toBe(false);
		expect(allowsExtensionNodeFallback(["npm:@example/search-tools@1.2.3"], npmIdentity)).toBe(true);
		expect(allowsExtensionNodeFallback(["git:github.com/nicobailon/pi-intercom@918f973"], gitIdentity)).toBe(true);
	});

	it("matches scoped local package identities resolved by the package manager", () => {
		const { packageManager, cwd, agentDir } = createPackageManager();
		const userIdentity = packageManager.getPackageIdentity("extensions/local-pkg", "user");
		const projectIdentity = packageManager.getPackageIdentity("extensions/local-pkg", "project");

		expect(userIdentity).toBe(`local:${getPathComparisonKey(resolve(agentDir, "extensions/local-pkg"))}`);
		expect(projectIdentity).toBe(`local:${getPathComparisonKey(resolve(cwd, ".pi", "extensions/local-pkg"))}`);
		expect(userIdentity).not.toBe(projectIdentity);
		expect(allowsExtensionNodeFallback([projectIdentity], projectIdentity)).toBe(false);
		expect(allowsExtensionNodeFallback([projectIdentity], userIdentity)).toBe(true);
	});

	it("treats star anywhere as a complete opt-out and does not interpret other globs", () => {
		expect(allowsExtensionNodeFallback([], "npm:pi-intercom")).toBe(true);
		expect(allowsExtensionNodeFallback(["npm:other", "*"], "npm:pi-intercom")).toBe(false);
		expect(allowsExtensionNodeFallback(["npm:pi-*"], "npm:pi-intercom")).toBe(true);
		expect(allowsExtensionNodeFallback(["mcp:*"], "npm:pi-intercom")).toBe(true);
	});
});

describe("allowsMcpNodeFallback", () => {
	it("matches configured server names with the existing dash/underscore equivalence", () => {
		expect(allowsMcpNodeFallback([], "docs-search")).toBe(true);
		expect(allowsMcpNodeFallback(["mcp:docs-search"], "docs-search")).toBe(false);
		expect(allowsMcpNodeFallback(["mcp:docs_search"], "docs-search")).toBe(false);
		expect(allowsMcpNodeFallback(["mcp:docs-search"], "docs_search")).toBe(false);
		expect(allowsMcpNodeFallback(["mcp:docs-search"], "index")).toBe(true);
	});

	it("mcp star excludes every service but not ordinary extensions", () => {
		expect(allowsMcpNodeFallback(["mcp:*"], "docs-search")).toBe(false);
		expect(allowsMcpNodeFallback(["mcp:*"], "index")).toBe(false);
		expect(allowsExtensionNodeFallback(["mcp:*"], "npm:pi-intercom")).toBe(true);
	});

	it("applies one server exclusion to repeated tool invocations for that server", () => {
		const exclusions = ["mcp:docs-search"];
		const searchCallAllowed = allowsMcpNodeFallback(exclusions, "docs-search");
		const fetchCallAllowed = allowsMcpNodeFallback(exclusions, "docs-search");

		expect([searchCallAllowed, fetchCallAllowed]).toEqual([false, false]);
		expect(allowsMcpNodeFallback(exclusions, "index")).toBe(true);
	});

	it("treats star anywhere as a complete opt-out and does not interpret other globs", () => {
		expect(allowsMcpNodeFallback(["mcp:docs-search", "*"], "index")).toBe(false);
		expect(allowsMcpNodeFallback(["mcp:docs-*"], "docs-search")).toBe(true);
	});
});
