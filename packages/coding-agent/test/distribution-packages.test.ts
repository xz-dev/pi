import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DISTRIBUTION_PACKAGES } from "../src/core/distribution-packages.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { type PackageSource, type Settings, SettingsManager } from "../src/core/settings-manager.ts";

const source = "git:github.com/example/skills";
const explicit = "git:https://github.com/example/skills.git";
const defaults = [{ source, skillOverrides: { demo: { disableModelInvocation: false } } }] satisfies PackageSource[];

describe("distribution packages", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	let settingsPath: string;
	let skillPath: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-distribution-packages-"));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		settingsPath = join(agentDir, "settings.json");
		skillPath = join(agentDir, "git", "github.com", "example", "skills", "skills", "demo", "SKILL.md");
		mkdirSync(cwd);
		mkdirSync(dirname(skillPath), { recursive: true });
		writeFileSync(skillPath, "---\nname: demo\ndescription: A local fixture.\n---\nDemo.\n");
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function open(initial?: Settings) {
		if (initial) writeFileSync(settingsPath, JSON.stringify(initial));
		const settingsManager = SettingsManager.create(cwd, agentDir, { distributionPackages: defaults });
		return {
			settingsManager,
			manager: new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions: ["mcp"] }),
		};
	}

	it("offers native MCP and includes only the selected Caveman skill from the Git source", () => {
		const sources = DISTRIBUTION_PACKAGES.map((pkg) => (typeof pkg === "string" ? pkg : pkg.source));
		expect(sources).toHaveLength(32);
		expect(new Set(sources).size).toBe(sources.length);
		expect(sources).not.toContain("npm:pi-mcp-adapter");
		expect(sources).toContain("npm:@caveman-ai/pi");
		expect(DISTRIBUTION_PACKAGES).toContainEqual({
			source: "git:github.com/JuliusBrussee/caveman",
			skills: ["skills/caveman/SKILL.md"],
			extensions: [],
			prompts: [],
			themes: [],
		});
	});

	it("resolves and lists the fallback without saving it in an existing user file", async () => {
		const { manager } = open({ packages: [] });
		expect(manager.listConfiguredPackages()).toMatchObject([{ source, scope: "user", filtered: true }]);
		const skill = (await manager.resolve()).skills.find((item) => item.path === skillPath);
		expect(skill?.metadata.skillOverrides).toEqual({ demo: { disableModelInvocation: false } });
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ packages: [] });
	});

	it("skips all distribution packages without hiding explicit packages or built-in extensions", async () => {
		vi.stubEnv("PI_OFFLINE", "0");
		const { manager } = open({ disableBuiltinPackages: true });
		const onMissing = vi.fn(async () => "skip" as const);
		const resolved = await manager.resolve(onMissing);
		expect(resolved.skills.some((item) => item.path === skillPath)).toBe(false);
		expect(resolved.extensions.some((item) => item.path === "builtin:mcp" && item.enabled)).toBe(true);
		expect(existsSync(skillPath)).toBe(true);
		rmSync(join(agentDir, "git", "github.com", "example", "skills"), { recursive: true });
		await manager.resolve(onMissing);
		expect(onMissing).not.toHaveBeenCalled();
		expect(manager.listConfiguredPackages()).toEqual([]);
		await expect(manager.update(source)).rejects.toThrow();
		const explicitManager = open({ disableBuiltinPackages: true, packages: [explicit] }).manager;
		expect(explicitManager.listConfiguredPackages()).toMatchObject([{ source: explicit, filtered: false }]);
		await explicitManager.resolve(onMissing);
		expect(onMissing).toHaveBeenCalledExactlyOnceWith(explicit);
	});

	it("reads the switch only from personal settings and preserves per-package exclusions", () => {
		const disabledPackages = [source];
		expect(open({ disableBuiltinPackages: true, disabledPackages }).manager.listConfiguredPackages()).toEqual([]);
		expect(open({ disableBuiltinPackages: false, disabledPackages }).manager.listConfiguredPackages()).toEqual([]);
		expect(open().settingsManager.getGlobalSettings().disabledPackages).toEqual(disabledPackages);
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ disableBuiltinPackages: true }));
		const reenabled = open({ disableBuiltinPackages: false });
		expect(reenabled.settingsManager.getProjectSettings().disableBuiltinPackages).toBe(true);
		expect(reenabled.manager.listConfiguredPackages()).toMatchObject([{ source }]);
	});

	it("uses the entire explicit declaration and keeps physically installed packages discoverable", async () => {
		const { manager } = open({ packages: [explicit], disabledPackages: [source] });
		expect(manager.listConfiguredPackages()).toMatchObject([{ source: explicit, filtered: false }]);
		const skills = (await manager.resolve()).skills.filter((item) => item.path === skillPath);
		expect(skills).toHaveLength(1);
		expect(skills[0].metadata.skillOverrides).toBeUndefined();
		const userReplacement = open({ packages: [explicit] }).manager;
		expect(userReplacement.listConfiguredPackages()).toMatchObject([{ source: explicit, filtered: false }]);
	});

	it("does not offer disabled defaults to resolve, list, install, or update", async () => {
		const { manager } = open({ disabledPackages: ["git:github.com/example/skills@previous"] });
		vi.stubEnv("PI_OFFLINE", "0");
		const onMissing = vi.fn(async () => "skip" as const);
		expect((await manager.resolve(onMissing)).skills.some((item) => item.path === skillPath)).toBe(false);
		rmSync(join(agentDir, "git", "github.com", "example", "skills"), { recursive: true });
		await manager.resolve(onMissing);
		expect(onMissing).not.toHaveBeenCalled();
		expect(manager.listConfiguredPackages()).toEqual([]);
		await expect(manager.update(source)).rejects.toThrow();
	});

	it.each([{}, { packages: [explicit] }])(
		"uninstalls and disables a fallback with user settings %j",
		async (initial) => {
			const { manager, settingsManager } = open(initial);
			await expect(manager.removeAndPersist(source)).resolves.toBe(true);
			await settingsManager.flush();
			expect(existsSync(skillPath)).toBe(false);
			const restarted = open();
			expect(restarted.settingsManager.getGlobalSettings().packages ?? []).toEqual([]);
			expect(restarted.settingsManager.getGlobalSettings().disabledPackages).toEqual([source]);
			expect(restarted.manager.listConfiguredPackages()).toEqual([]);
			await restarted.manager.removeAndPersist(explicit);
			await restarted.settingsManager.flush();
			expect(open().settingsManager.getGlobalSettings().disabledPackages).toEqual([source]);
		},
	);

	it("persists an explicit reinstall without clearing a disable record", async () => {
		const { manager, settingsManager } = open({ disabledPackages: [source] });
		vi.spyOn(manager, "install").mockResolvedValue();
		await manager.installAndPersist(explicit);
		await settingsManager.flush();
		const restarted = open();
		expect(restarted.settingsManager.getGlobalSettings().disabledPackages).toEqual([source]);
		expect(restarted.manager.listConfiguredPackages()).toMatchObject([{ filtered: false }]);
		expect(restarted.settingsManager.getGlobalSettings().packages).toHaveLength(1);
	});

	it("does not disable a fallback when removing a project package or an unrelated user package", async () => {
		const other = "git:github.com/example/other";
		const { manager, settingsManager } = open({ packages: [other] });
		settingsManager.setProjectPackages([source]);
		await settingsManager.flush();
		await expect(manager.removeAndPersist(source, { local: true })).resolves.toBe(true);
		await expect(manager.removeAndPersist(other)).resolves.toBe(true);
		await settingsManager.flush();
		expect(settingsManager.getProjectSettings().packages).toEqual([]);
		expect(settingsManager.getGlobalSettings().disabledPackages).toBeUndefined();
		expect(manager.listConfiguredPackages()).toMatchObject([{ source, scope: "user" }]);
	});
});
