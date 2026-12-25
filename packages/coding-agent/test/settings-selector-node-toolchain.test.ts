import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import {
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
} from "../src/modes/interactive/components/settings-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

describe("SettingsSelectorComponent node toolchain", () => {
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	it("picks the node toolchain from a fixed list", () => {
		const onExtensionNodeToolchainChange = vi.fn();
		const config = {
			extensionNodeToolchain: "auto",
			warnings: {},
			defaultModel: "not set",
			availableDefaultModels: [],
			availableThinkingLevels: [],
			modelThinkingLevels: {},
			availableThemes: [],
		} as unknown as SettingsConfig;
		const callbacks = { onExtensionNodeToolchainChange } as unknown as SettingsCallbacks;
		const list = new SettingsSelectorComponent(config, callbacks).getSettingsList();
		for (const character of "Node toolchain") list.handleInput(character);
		for (let i = 0; i < 4; i++) list.handleInput("\r");
		expect(onExtensionNodeToolchainChange.mock.calls.flat()).toEqual(["bundled", "system", "off", "auto"]);
	});
});
