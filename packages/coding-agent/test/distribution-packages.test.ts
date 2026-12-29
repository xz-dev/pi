import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DISTRIBUTION_PACKAGES } from "../src/core/distribution-packages.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { type PackageSource, type Settings, SettingsManager } from "../src/core/settings-manager.ts";

const source = "git:github.com/example/skills";
const explicit = "git:https://github.com/example/skills.git";
const projectSource = "git:github.com/example/project-skills";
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

	it("offers only the selected distribution packages in load order", () => {
		expect(DISTRIBUTION_PACKAGES).toEqual([
			"git:github.com/xz-dev/pi-continuity",
			"git:github.com/xz-dev/pi-notify",
			"git:github.com/xz-dev/pi-retry",
			"git:github.com/xz-dev/pi-continue-watchdog",
			"git:github.com/xz-dev/pi-reflect-watchdog",
			"git:github.com/xz-dev/pi-double-confirm-interrupt",
			"git:github.com/xz-dev/pi-abort-command",
			"git:github.com/xz-dev/openai-api-pi-extension",
			"git:github.com/xz-dev/pi-end-conversation",
			"git:github.com/xz-dev/pi-audit-todo",
			"git:github.com/xz-dev/pi-audit-ask",
			"git:github.com/xz-dev/pi-the-right-shell",
			"git:github.com/xz-dev/pi-stash",
			"git:github.com/xz-dev/pi-edit-whitespace",
		]);
	});

	it("resolves and lists the fallback without saving it in an existing user file", async () => {
		const { manager } = open({ packages: [], enableBuiltinPackages: true });
		expect(manager.listConfiguredPackages()).toMatchObject([{ source, scope: "user", filtered: true }]);
		const skill = (await manager.resolve()).skills.find((item) => item.path === skillPath);
		expect(skill?.metadata.skillOverrides).toEqual({ demo: { disableModelInvocation: false } });
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ packages: [], enableBuiltinPackages: true });
	});

	const skippedInventoryCases: { label: string; initial: Settings | undefined }[] = [
		{ label: "missing settings.json", initial: undefined },
		{ label: "a fresh profile", initial: {} },
		{ label: "an explicit opt-out", initial: { enableBuiltinPackages: false } },
	];

	it.each(skippedInventoryCases)(
		"skips distribution packages with $label without hiding explicit packages or built-in extensions",
		async ({ initial }) => {
			vi.stubEnv("PI_OFFLINE", "0");
			const { settingsManager, manager } = open(initial);
			expect(settingsManager.getEnableBuiltinPackages()).toBe(false);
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

			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [projectSource] }));
			const explicitManager = open({ packages: [explicit] }).manager;
			expect(explicitManager.listConfiguredPackages()).toMatchObject([
				{ source: explicit, scope: "user", filtered: false },
				{ source: projectSource, scope: "project", filtered: false },
			]);
			const explicitResolved = await explicitManager.resolve(onMissing);
			expect(explicitResolved.extensions.some((item) => item.path === "builtin:mcp" && item.enabled)).toBe(true);
			expect(onMissing).toHaveBeenCalledTimes(2);
			expect(onMissing).toHaveBeenNthCalledWith(1, projectSource);
			expect(onMissing).toHaveBeenNthCalledWith(2, explicit);
		},
	);

	it("loads a cached explicit package without enabling distribution packages", async () => {
		const { manager } = open({ packages: [explicit] });
		const skill = (await manager.resolve()).skills.find((item) => item.path === skillPath);
		expect(skill?.metadata.skillOverrides).toBeUndefined();
		expect(manager.listConfiguredPackages()).toMatchObject([{ source: explicit, filtered: false }]);
	});

	it("reads the switch only from personal settings and preserves per-package exclusions", () => {
		const disabledPackages = [source];
		expect(open({ enableBuiltinPackages: false, disabledPackages }).manager.listConfiguredPackages()).toEqual([]);
		expect(open({ enableBuiltinPackages: true, disabledPackages }).manager.listConfiguredPackages()).toEqual([]);
		expect(open().settingsManager.getGlobalSettings().disabledPackages).toEqual(disabledPackages);
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ enableBuiltinPackages: true }));
		const projectOnly = open({ enableBuiltinPackages: false });
		expect(projectOnly.settingsManager.getProjectSettings().enableBuiltinPackages).toBe(true);
		expect(projectOnly.manager.listConfiguredPackages()).toEqual([]);
		const enabled = open({ enableBuiltinPackages: true });
		expect(enabled.manager.listConfiguredPackages()).toMatchObject([{ source }]);
	});

	it("uses the entire explicit declaration and keeps physically installed packages discoverable", async () => {
		const { manager } = open({ packages: [explicit], disabledPackages: [source], enableBuiltinPackages: true });
		expect(manager.listConfiguredPackages()).toMatchObject([{ source: explicit, filtered: false }]);
		const skills = (await manager.resolve()).skills.filter((item) => item.path === skillPath);
		expect(skills).toHaveLength(1);
		expect(skills[0].metadata.skillOverrides).toBeUndefined();
		const userReplacement = open({ packages: [explicit], enableBuiltinPackages: true }).manager;
		expect(userReplacement.listConfiguredPackages()).toMatchObject([{ source: explicit, filtered: false }]);
	});

	it("does not offer disabled defaults to resolve, list, install, or update", async () => {
		const { manager } = open({
			disabledPackages: ["git:github.com/example/skills@previous"],
			enableBuiltinPackages: true,
		});
		vi.stubEnv("PI_OFFLINE", "0");
		const onMissing = vi.fn(async () => "skip" as const);
		expect((await manager.resolve(onMissing)).skills.some((item) => item.path === skillPath)).toBe(false);
		rmSync(join(agentDir, "git", "github.com", "example", "skills"), { recursive: true });
		await manager.resolve(onMissing);
		expect(onMissing).not.toHaveBeenCalled();
		expect(manager.listConfiguredPackages()).toEqual([]);
		await expect(manager.update(source)).rejects.toThrow();
	});

	it.each([{ enableBuiltinPackages: true }, { enableBuiltinPackages: true, packages: [explicit] }])(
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
		const { manager, settingsManager } = open({ disabledPackages: [source], enableBuiltinPackages: true });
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
		const { manager, settingsManager } = open({ packages: [other], enableBuiltinPackages: true });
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
