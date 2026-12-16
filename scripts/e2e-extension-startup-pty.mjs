#!/usr/bin/env bun
/** First frame, input echo, and one local command through Bun's PTY. */

import { statSync, utimesSync, writeFileSync, readFileSync } from "node:fs";

const [executable, ...args] = process.argv.slice(2);
if (!executable) throw new Error("Usage: e2e-extension-startup-pty.mjs <pi> [args...]");

const started = performance.now();
const elapsed = () => Math.round(performance.now() - started);
const echoMarker = process.env.PI_E2E_ECHO ?? "zxq-echo-marker";
const commandFile = process.env.PI_E2E_COMMAND_FILE;
const readyText = process.env.PI_E2E_READY ?? "";
const doneText = process.env.PI_E2E_DONE ?? readyText;
const command = process.env.PI_E2E_COMMAND ?? "/quit";
const editFile = process.env.PI_E2E_EDIT_FILE;
const editFrom = process.env.PI_E2E_EDIT_FROM;
const editTo = process.env.PI_E2E_EDIT_TO;
const decoder = new TextDecoder();
let output = "";
let firstFrameMs = null;
let terminalRef;
const terminalClosure = Promise.withResolvers();
const childEnv = { ...process.env };
delete childEnv.BUN_BE_BUN;
delete childEnv.PI_STARTUP_BENCHMARK;

const child = Bun.spawn([executable, ...args], {
	cwd: process.cwd(),
	env: childEnv,
	terminal: {
		cols: 120,
		rows: 40,
		data(terminal, data) {
			terminalRef = terminal;
			if (firstFrameMs === null) firstFrameMs = elapsed();
			output += decoder.decode(data, { stream: true });
		},
		exit() {
			terminalClosure.resolve(0);
		},
	},
});

const timeoutMs = Number(process.env.PI_E2E_PTY_TIMEOUT_MS ?? 25000);
const timeout = setTimeout(() => {
	child.kill();
	console.error(`PTY timeout firstFrame=${firstFrameMs} tail=${JSON.stringify(output.slice(-500))}`);
	process.exit(1);
}, timeoutMs);

function fileText() {
	try {
		return readFileSync(commandFile, "utf8");
	} catch {
		return "";
	}
}

function write(text) {
	const terminal = terminalRef ?? child.terminal;
	if (!terminal) throw new Error("pty has no terminal");
	terminal.write(text);
}

async function waitFor(predicate, label) {
	const deadline = performance.now() + 12000;
	while (!predicate()) {
		if (performance.now() > deadline) {
			const plain = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
			throw new Error(`${label} reload=${plain.includes("Reloaded")} echo=${plain.includes(echoMarker)} typed=${plain.includes(command)} file=${JSON.stringify(fileText())}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

await waitFor(() => firstFrameMs !== null, "first frame missing");
const echoAt = elapsed();
write(echoMarker);
await waitFor(() => output.includes(echoMarker), "echo missing");
const echoMs = elapsed() - echoAt;
write("\x15");

let commandMs = null;
if (commandFile && readyText) {
	await waitFor(() => fileText().includes(readyText), "ready missing");
	await new Promise((resolve) => setTimeout(resolve, 500));
	write("\x15");
	if (editFile && editFrom && editTo) {
		const previous = statSync(editFile);
		const source = readFileSync(editFile, "utf8");
		if (!source.includes(editFrom)) throw new Error(`edit source missing ${editFrom}`);
		writeFileSync(editFile, source.replace(editFrom, editTo));
		utimesSync(editFile, previous.atime, previous.mtime);
	}
	const commandAt = elapsed();
	write(`${command}\r`);
	await waitFor(() => fileText().includes(doneText), "command missing");
	commandMs = elapsed() - commandAt;
}
write("/quit\r");
let exitCode = null;
const timedOut = await Promise.race([
	child.exited.then((code) => {
		exitCode = code;
		return false;
	}),
	new Promise((resolve) => setTimeout(() => resolve(true), 8000)),
]);
if (timedOut) child.kill();
clearTimeout(timeout);
console.log(JSON.stringify({ firstFrameMs, echoMs, commandMs, exitMs: elapsed(), echoed: output.includes(echoMarker), exitObserved: exitCode === 0, exitCode }));
