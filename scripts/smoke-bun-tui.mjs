#!/usr/bin/env bun

import { writeFileSync } from "node:fs";
import { dirname } from "node:path";

const [executable] = process.argv.slice(2);
if (!executable) throw new Error("Usage: smoke-bun-tui.mjs <executable>");

const started = performance.now();
const elapsed = () => Math.round(performance.now() - started);
// PI_XZ_TUI_DIAGNOSTICS names a file that receives the bounded failure evidence
// JSON before this process exits; the smoke wrapper archives it outside the
// deleted work directory. Success runs never write it.
const diagnosticsPath = process.env.PI_XZ_TUI_DIAGNOSTICS;
// Emulation scales the overall deadline, not the time needed to type after a confirmed frame.
const timeoutMs = Number(process.env.PI_XZ_TUI_TIMEOUT_MS ?? 7000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`Invalid PI_XZ_TUI_TIMEOUT_MS: ${process.env.PI_XZ_TUI_TIMEOUT_MS}`);
const startupBenchmark = ["1", "true", "yes"].includes((process.env.PI_STARTUP_BENCHMARK ?? "").toLowerCase());
// PI_XZ_TUI_PASTE_PROBE sends ctrl+v after output settles so the session issues
// a real clipboard read before exit (resource materialization evidence).
const pasteProbe = ["1", "true", "yes"].includes((process.env.PI_XZ_TUI_PASTE_PROBE ?? "").toLowerCase());
const waitForFrame = process.argv[3] === "--wait-for-frame" && !pasteProbe && !startupBenchmark;
let firstFrameMs = null;
let childExitMs = null;
let terminalExitMs = null;
const launcher = {};
let timingLine = "";

// The PTY mixes launcher stderr and arbitrary UI output. Keep only the first complete
// numeric record for each phase, never the raw stream or a suffix of an oversized line.
function captureLauncherTiming(chunk) {
	for (const part of chunk.split(/([\r\n])/)) {
		if (part !== "\r" && part !== "\n") {
			if (timingLine.length <= 160) timingLine += part.slice(0, 161 - timingLine.length);
			continue;
		}
		const line = timingLine;
		timingLine = "";
		if (line.length > 160) continue;
		const handoff = /^pi-launcher-timing: spawn_handoff=(\d+\.\d)ms$/.exec(line);
		if (handoff) {
			launcher.handoffMs = Number(handoff[1]);
			return;
		}
		const match = /^pi-launcher-timing: (app|runtime)_extract=(\d+\.\d)ms \(t=(\d+\.\d)ms\) cached=(true|false bytes=(\d+) files=(\d+))$/.exec(line);
		if (!match) continue;
		const [, phase, ms, endMs, state, bytes, files] = match;
		launcher[phase] ??= { ms: Number(ms), endMs: Number(endMs), cached: state === "true",
			...(bytes ? { bytes: Number(bytes), files: Number(files) } : {}) };
	}
}
let frameTail = "";
let frameOpen = false;
let painted = false;

// The fullscreen renderer wraps row paints in synchronized output. A terminal query,
// prewarm erase or cursor-only update is not an interactive frame. PTY chunks can split any token.
function consumeFrame(chunk) {
	const text = frameTail + chunk;
	let consumed = 0;
	for (const match of text.matchAll(/\x1b\[\?2026[hl]|\x1b\[\d{1,2};1H\x1b\[2K/g)) {
		consumed = match.index + match[0].length;
		if (match[0].endsWith("K")) {
			painted = frameOpen;
		} else {
			if (match[0].endsWith("l") && painted) return true;
			frameOpen = match[0].endsWith("h");
			painted = false;
		}
	}
	frameTail = text.slice(Math.max(consumed, text.length - "\x1b[40;1H\x1b[2K".length + 1));
	return false;
}

const startupBenchmarkCompleteMarker = "__PI_STARTUP_BENCHMARK_COMPLETE__";
const startupBenchmarkStagePattern = /__PI_STARTUP_BENCHMARK_STAGE__:(main-entered|session-manager-ready|runtime-ready|input-ready|interactive-created|init-entered|tools-ready|tui-started|theme-applied|session-rebound|providers-counted)/g;
const markerTailLength = Math.max(startupBenchmarkCompleteMarker.length, "__PI_STARTUP_BENCHMARK_STAGE__:session-manager-ready".length) - 1;
// JSON.stringify can expand one UTF-16 code unit to six ASCII characters (for example, ESC -> "\\u001b").
// Keep the serialized tail below 3.1 KB so the complete diagnostic remains below 5 KB.
const diagnosticTailLength = 512;
const decoder = new TextDecoder();
const prewarmPrefixes = [
	"Pi: Preparing V8 compile cache (",
	"Pi: Rebuilding runtime cache (",
	"Pi: Waiting for another Pi instance to finish compilation (",
];
const prewarmNoticePrefix = "Pi: continuing without prewarm: ";
let outputBytes = 0;
let markerTail = "";
let diagnosticTail = "";
let prewarmLine = "";
let prewarmErasePending = false;

// node-runtime.mjs writes pre-TUI compile-cache status lines to stderr before
// importing cli.js. Ignore those lines (including split PTY chunks) so Ctrl-C/Ctrl-D
// only fires once actual TUI output arrives.
function isPrewarmSegment(segment, allowShortPrefix) {
	if (segment.length === 0) return true;
	if (segment.startsWith(prewarmNoticePrefix)) return true;
	for (const prefix of prewarmPrefixes) {
		if (segment.startsWith(prefix)) {
			const rest = segment.slice(prefix.length);
			if (/^\d*(?:\.\d*)?s?\)?$/.test(rest)) return true;
			return false;
		}
		if (prefix.startsWith(segment) && (segment.startsWith("Pi:") || allowShortPrefix)) return true;
	}
	if (segment === "\x1b" || segment === "\x1b[" || segment === "\x1b[2") return true;
	return false;
}

function consumePrewarmOutput(chunk) {
	for (const part of chunk.split(/([\r\n]+)/)) {
		if (part.length === 0) continue;
		if (part[0] === "\r" || part[0] === "\n") {
			if (prewarmLine.length > 0 && !isPrewarmSegment(prewarmLine, prewarmErasePending)) return true;
			prewarmLine = "";
			prewarmErasePending = false;
			continue;
		}
		prewarmLine += part;
		if (prewarmLine.includes("\x1b[2K")) {
			prewarmErasePending = true;
			prewarmLine = prewarmLine.replace(/\x1b\[2K/g, "");
		}
		if (!isPrewarmSegment(prewarmLine, prewarmErasePending)) return true;
	}
	return false;
}
let lastBenchmarkStage = null;
let benchmarkCompleted = startupBenchmark ? false : null;
const terminalClosure = Promise.withResolvers();
let observedOutput = false;
let exitSent = false;
// Send times relative to probe start; null until sent. Preserved in failure
// evidence so a crashing child can be correlated with the input schedule.
const inputEvents = { lastPasteMs: null, interruptMs: null, exitMs: null };
let pasteTimer;
let interruptTimer;
let exitTimer;
let timeoutTimer;

function lastInputEvent(key) {
	inputEvents[key] = elapsed();
}

const child = Bun.spawn([executable], {
	cwd: dirname(executable),
	env: waitForFrame ? { ...process.env, PI_LAUNCHER_TIMING: "1" } : process.env,
	terminal: {
		cols: 120,
		rows: 40,
		data(terminal, data) {
			outputBytes += data.byteLength;
			const decodedChunk = decoder.decode(data, { stream: true });
			if (waitForFrame) {
				if (!observedOutput && launcher.handoffMs === undefined) captureLauncherTiming(decodedChunk);
			} else diagnosticTail = (diagnosticTail + decodedChunk).slice(-diagnosticTailLength);
			if (startupBenchmark && !benchmarkCompleted) {
				const decoded = markerTail + decodedChunk;
				benchmarkCompleted = decoded.includes(startupBenchmarkCompleteMarker);
				for (const match of decoded.matchAll(startupBenchmarkStagePattern)) lastBenchmarkStage = match[1];
				markerTail = decoded.slice(-markerTailLength);
			}
			if (observedOutput) return;
			if (waitForFrame) {
				if (!consumeFrame(decodedChunk)) return;
				firstFrameMs = elapsed();
			} else if (!consumePrewarmOutput(decodedChunk)) return;
			observedOutput = true;
			// The first output byte can arrive before the editor handles input, so a
			// single early ctrl+v may be dropped. Retry a few times, spaced so native
			// clipboard reads never overlap (overlapping macOS reads crashed).
			if (pasteProbe) pasteTimer = setInterval(() => {
				lastInputEvent("lastPasteMs");
				terminal.write("\x16");
			}, timeoutMs / 28);
			if (!startupBenchmark) {
				interruptTimer = setTimeout(() => {
					clearInterval(pasteTimer);
					lastInputEvent("interruptMs");
					terminal.write("\x03");
					exitTimer = setTimeout(() => {
						exitSent = true;
						lastInputEvent("exitMs");
						terminal.write("\x04");
					}, waitForFrame ? 500 : timeoutMs / 14);
				}, waitForFrame ? 1000 : timeoutMs / 7);
			}
		},
		exit(_terminal, exitCode) {
			if (waitForFrame) terminalExitMs = elapsed();
			terminalClosure.resolve(exitCode);
		},
	},
});

if (waitForFrame) child.exited.then(() => { childExitMs = elapsed(); });
const timedOut = Promise.withResolvers();
timeoutTimer = setTimeout(
	() =>
		timedOut.reject(
			new Error(
				`TUI PTY timeout: pid=${child.pid} exit=${child.exitCode} output=${outputBytes} observedOutput=${observedOutput} elapsedMs=${elapsed()} firstFrameMs=${firstFrameMs} exitSent=${exitSent} input=${JSON.stringify(inputEvents)} lastStage=${lastBenchmarkStage} tail=${JSON.stringify(diagnosticTail)}`,
			),
		),
	timeoutMs,
);
try {
	const [exitCode, terminalExitCode] = await Promise.race([Promise.all([child.exited, terminalClosure.promise]), timedOut.promise]);
	if (!observedOutput || (startupBenchmark && !benchmarkCompleted) || exitSent === startupBenchmark || exitCode !== 0) throw new Error(`TUI PTY acceptance failed: pid=${child.pid} exit=${exitCode} terminalExit=${terminalExitCode} output=${outputBytes} exitSent=${exitSent} benchmark=${startupBenchmark} benchmarkCompleted=${benchmarkCompleted} input=${JSON.stringify(inputEvents)} tail=${JSON.stringify(diagnosticTail)}`);
	console.log(JSON.stringify({
		harness: process.platform === "win32" ? "Bun.Terminal ConPTY" : "Bun.Terminal PTY",
		elapsedMs: Math.round(performance.now() - started),
		outputBytes,
		input: startupBenchmark ? "startup-benchmark" : pasteProbe ? "ctrl-v,ctrl-c,ctrl-d" : "ctrl-c,ctrl-d",
		childExitCode: exitCode,
		terminalClosed: true,
		terminalExitCode,
		observedOutput,
		benchmarkCompleted,
		lastBenchmarkStage,
		exitSent,
		cleanExit: true,
	}));
} catch (error) {
	// Bun's GitHub annotations duplicate uncaught errors; print the bounded diagnostic once.
	const message = error instanceof Error ? error.message : String(error);
	if (diagnosticsPath) {
		const evidence = {
			error: message,
			elapsedMs: elapsed(),
			executable,
			childPid: child.pid,
			childExitCode: child.exitCode,
			outputBytes,
			observedOutput,
			exitSent,
			firstFrameMs,
			inputEvents,
			benchmark: startupBenchmark,
			benchmarkCompleted,
			lastBenchmarkStage,
			tail: diagnosticTail,
		};
		try {
			writeFileSync(diagnosticsPath, `${JSON.stringify(evidence)}\n`);
		} catch {
			// Evidence persistence must never replace the acceptance error.
		}
	}
	console.error(message);
	process.exitCode = 1;
} finally {
	if (waitForFrame) {
		console.error("cold-pty-timing: " + JSON.stringify({ launcher, firstFrameMs, ...inputEvents, childExitMs, terminalExitMs, elapsedMs: elapsed() }));
	}
	clearInterval(pasteTimer);
	clearTimeout(interruptTimer);
	clearTimeout(exitTimer);
	clearTimeout(timeoutTimer);
	if (child.exitCode === null) child.kill();
	child.terminal?.close();
}
