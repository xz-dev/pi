#!/usr/bin/env bun
/** First frame, input echo, and a no-model command, through Bun's PTY. Not a startup marker. */

const [executable, ...args] = process.argv.slice(2);
if (!executable) throw new Error("Usage: e2e-extension-startup-pty.mjs <pi> [args...]");

const started = performance.now();
const elapsed = () => Math.round(performance.now() - started);
const marker = process.env.PI_E2E_ECHO ?? "zxq-echo-marker";
const commandFile = process.env.PI_E2E_COMMAND_FILE;
const decoder = new TextDecoder();
let output = "";
let firstFrameMs = null;
const terminalClosure = Promise.withResolvers();

const child = Bun.spawn([executable, ...args], {
	cwd: process.cwd(),
	env: process.env,
	terminal: {
		cols: 120,
		rows: 40,
		data(_terminal, data) {
			if (firstFrameMs === null) firstFrameMs = elapsed();
			output += decoder.decode(data, { stream: true });
		},
		exit() {
			terminalClosure.resolve(0);
		},
	},
});

const timeout = setTimeout(() => {
	child.kill();
	throw new Error(`PTY timeout firstFrame=${firstFrameMs} tail=${JSON.stringify(output.slice(-400))}`);
}, Number(process.env.PI_E2E_PTY_TIMEOUT_MS ?? 20000));

await new Promise((resolve) => setTimeout(resolve, 50));
const echoAt = elapsed();
child.terminal.write(marker);
const echoDeadline = performance.now() + 8000;
while (!output.includes(marker)) {
	if (performance.now() > echoDeadline) throw new Error(`echo missing tail=${JSON.stringify(output.slice(-400))}`);
	await new Promise((resolve) => setTimeout(resolve, 20));
}
const echoMs = elapsed() - echoAt;
child.terminal.write("\x15");
if (commandFile) {
	const commandAt = elapsed();
	child.terminal.write("/mark\r");
	const commandDeadline = performance.now() + 8000;
	while (true) {
		try {
			if ((await Bun.file(commandFile).text()).includes("mark")) {
				break;
			}
		} catch {
			// The command has not created the file yet.
		}
		if (performance.now() > commandDeadline) throw new Error(`command missing tail=${JSON.stringify(output.slice(-400))}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	const commandMs = elapsed() - commandAt;
	child.terminal.write("/exit\r");
	await Promise.race([child.exited, terminalClosure.promise]);
	clearTimeout(timeout);
	console.log(JSON.stringify({ firstFrameMs, echoMs, commandMs, exitMs: elapsed() }));
} else {
	child.terminal.write("/exit\r");
	await Promise.race([child.exited, terminalClosure.promise]);
	clearTimeout(timeout);
	console.log(JSON.stringify({ firstFrameMs, echoMs, commandMs: null, exitMs: elapsed() }));
}
