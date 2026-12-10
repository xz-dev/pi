// Child environment for extensions that may use Pi's embedded Bun as a `node` fallback.
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { getBinDir, getPackageDir, isBunBinary } from "../config.ts";
import { pathsEqual } from "../utils/paths.ts";

const LAUNCHER_FORMAT_VERSION = 1;
const CLEAR_BUN_MODE_SOURCE = "delete process.env.BUN_BE_BUN;";
const CLEAR_BUN_MODE_PRELOAD = `data:text/javascript;base64,${Buffer.from(CLEAR_BUN_MODE_SOURCE).toString("base64")}`;

interface LauncherLocation {
	key: string;
	directory: string;
	executablePath: string;
	prepared: boolean;
}

let launcherLocation: LauncherLocation | undefined;

/**
 * Return `env` for an extension child process, adding Pi's private `node` launcher last on PATH when allowed.
 * Excluded children only lose Pi's own launcher component, so nested exclusions do not remove user paths.
 */
export function extensionNodeChildEnv(env: NodeJS.ProcessEnv, allowed: boolean): NodeJS.ProcessEnv {
	if (!isBunBinary) return env;
	const location = getExtensionNodeFallbackLauncherLocation();
	if (!location) return env;

	const pathKey = getPathEnvKey(env);
	const pathValue = env[pathKey];
	const pathComponents = pathValue ? pathValue.split(delimiter) : [];
	const withoutLauncher = pathComponents.filter(
		(component) => component.length === 0 || !isAbsolute(component) || !pathsEqual(component, location.directory),
	);

	if (!allowed) {
		if (withoutLauncher.length === pathComponents.length) return env;
		return { ...env, [pathKey]: withoutLauncher.join(delimiter) };
	}

	// A missing PATH uses the operating system's default search path. Replacing that with only
	// the fallback directory would hide a real Node there, and would also bypass an explicit env scrub.
	if (pathValue === undefined || !prepareLauncherLocation(location)) return env;

	const nextPath = [...withoutLauncher, location.directory].join(delimiter);
	if (nextPath === pathValue) return env;
	return { ...env, [pathKey]: nextPath };
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
	if (process.platform !== "win32") return "PATH";
	return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

function getExtensionNodeFallbackLauncherLocation(): LauncherLocation | undefined {
	const executablePath = process.execPath;
	if (!executablePath) return undefined;

	const binDir = getBinDir();
	const key = `${binDir}\0${executablePath}`;
	if (launcherLocation?.key === key) return launcherLocation;
	const executableKey = createHash("sha256")
		.update(`pi-extension-node-fallback-v${LAUNCHER_FORMAT_VERSION}\0${executablePath}\0${CLEAR_BUN_MODE_PRELOAD}`)
		.digest("hex")
		.slice(0, 16);
	launcherLocation = {
		key,
		directory: join(binDir, "extension-node-fallback", executableKey),
		executablePath,
		prepared: false,
	};
	return launcherLocation;
}

function prepareLauncherLocation(location: LauncherLocation): boolean {
	if (location.prepared) return true;
	try {
		const windowsLauncher = process.platform === "win32" ? readPackagedWindowsLauncher() : undefined;
		if (process.platform === "win32" && !windowsLauncher) return false;
		accessSync(location.executablePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
		const root = dirname(location.directory);
		if (!ensurePrivateDirectory(root) || !ensurePrivateDirectory(location.directory)) return false;
		if (process.platform === "win32" && windowsLauncher) {
			prepareWindowsLauncher(location, windowsLauncher);
		} else {
			writeFileIfNeeded(
				join(location.directory, "node"),
				Buffer.from(makePosixLauncher(location.executablePath)),
				0o700,
			);
		}
		location.prepared = true;
		return true;
	} catch {
		return false;
	}
}

// The Windows asset is a target-native executable copied into the private directory as `node.exe`.
// Its two UTF-8 sibling files tell it which Pi executable to start and which preload clears Bun mode.
function prepareWindowsLauncher(location: { directory: string; executablePath: string }, launcher: Buffer): void {
	writeFileIfNeeded(join(location.directory, "node.exe"), launcher, 0o700);
	writeFileIfNeeded(
		join(location.directory, "pi-node-target.txt"),
		Buffer.from(location.executablePath, "utf8"),
		0o600,
	);
	writeFileIfNeeded(
		join(location.directory, "pi-node-preload.txt"),
		Buffer.from(CLEAR_BUN_MODE_PRELOAD, "utf8"),
		0o600,
	);
}

function readPackagedWindowsLauncher(): Buffer | undefined {
	if (process.arch !== "x64" && process.arch !== "arm64") return undefined;
	const assetPath = join(getPackageDir(), "extension-node-fallback", `win32-${process.arch}`, "node-launcher.exe");
	try {
		return readFileSync(assetPath);
	} catch {
		return undefined;
	}
}

function ensurePrivateDirectory(directory: string): boolean {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const stat = lstatSync(directory);
	if (!stat.isDirectory()) return false;
	if (process.getuid && stat.uid !== process.getuid()) return false;
	// Windows mode bits are not ACLs; the private user agent directory controls access there.
	if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
	return true;
}

function writeFileIfNeeded(path: string, content: Buffer, mode: 0o600 | 0o700): void {
	if (hasExpectedFileContent(path, content, mode)) return;
	const temporaryPath = join(dirname(path), `.node-${process.pid}-${randomUUID()}.tmp`);
	try {
		writeFileSync(temporaryPath, content, { flag: "wx", mode });
		chmodSync(temporaryPath, mode);
		try {
			renameSync(temporaryPath, path);
		} catch (error) {
			// A concurrent Pi process may have installed the same launcher first.
			if (!hasExpectedFileContent(path, content, mode)) throw error;
		}
	} finally {
		rmSync(temporaryPath, { force: true });
	}
}

function hasExpectedFileContent(path: string, content: Buffer, mode: 0o600 | 0o700): boolean {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile()) return false;
		if (process.platform !== "win32" && (stat.mode & 0o777) !== mode) return false;
		if (process.getuid && stat.uid !== process.getuid()) return false;
		return readFileSync(path).equals(content);
	} catch {
		return false;
	}
}

function makePosixLauncher(executablePath: string): string {
	return `#!/bin/sh
# The preload removes Bun mode before extension code can inherit it into grandchildren.
BUN_BE_BUN=1 exec ${quotePosixShell(executablePath)} --preload ${quotePosixShell(CLEAR_BUN_MODE_PRELOAD)} "$@"
`;
}

function quotePosixShell(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}
