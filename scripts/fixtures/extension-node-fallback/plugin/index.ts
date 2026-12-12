import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnNodeProbe } from "pi-extension-node-fallback-dependency";

const providerName = "fallback-acceptance";
const modelId = "local";
const serverName = "fallbackacceptance";
const toolName = `mcp__${serverName}__echo`;
const token = randomUUID();
const pluginDir = dirname(fileURLToPath(import.meta.url));

export default function (pi: ExtensionAPI) {
	let outDir = join(process.cwd(), ".fallback-acceptance");
	let activePoll: ReturnType<typeof setInterval> | undefined;
	const writeJson = (name: string, value: unknown) => {
		mkdirSync(outDir, { recursive: true });
		writeFileSync(join(outDir, name), `${JSON.stringify(value, null, 2)}\n`);
	};

	const faux = fauxProvider({ provider: providerName, models: [{ id: modelId }], tokensPerSecond: 100000 });
	faux.setResponses([
		() => fauxAssistantMessage(fauxToolCall(toolName, { text: token }), { stopReason: "toolUse" }),
		// Same-session agent-driven negative control: the model's own built-in bash tool must not see the fallback.
		() =>
			fauxAssistantMessage(fauxToolCall("bash", { command: 'node --version; echo "agent-bash-exit=$?"' }), {
				stopReason: "toolUse",
			}),
		(context) => {
			const toolResults: Record<string, unknown> = {};
			for (const message of context.messages) {
				if (message.role === "toolResult") toolResults[message.toolName] = message;
			}
			writeJson("model-observed.json", {
				token,
				toolName,
				activeTools: pi.getActiveTools(),
				toolResult: toolResults[toolName],
				bashToolResult: toolResults.bash,
				providerCalls: faux.state.callCount,
			});
			return fauxAssistantMessage("fallback acceptance observed");
		},
	]);
	pi.registerProvider(faux.provider);

	pi.on("session_start", async (_event, ctx) => {
		outDir = join(ctx.cwd, ".fallback-acceptance");
		writeJson("session-start.json", {
			token,
			serverName,
			toolName,
			hostExecPath: process.execPath,
			hostBunBeBun: process.env.BUN_BE_BUN ?? null,
			hostPath: process.env.PATH ?? "",
		});
		void spawnNodeProbe({ token }).then(
			(result) => writeJson("plugin-probe.json", { token, result }),
			(error) => writeJson("plugin-probe.json", { token, result: { status: "fixture-error", message: String(error) } }),
		);

		setTimeout(() => {
			try {
				const serverWrapper = join(pluginDir, "mcp-server-wrapper.mjs");
				const pidFile = join(outDir, "mcp-server.pid.json");
				const exitFile = join(outDir, "mcp-server-exit.json");
				pi.registerMcpServer(serverName, {
					command: "node",
					args: [serverWrapper, pidFile, exitFile],
					exposure: "direct",
					description: "Offline echo server for the extension node fallback acceptance fixture.",
				});
				writeJson("mcp-registered.json", { token, serverName, toolName, command: "node" });
				activePoll = setInterval(() => {
					try {
						if (!pi.getActiveTools().includes(toolName)) return;
						clearInterval(activePoll);
						activePoll = undefined;
						writeJson("mcp-tool-active.json", { token, toolName, activeTools: pi.getActiveTools() });
					} catch {
						// The session invalidates pi during shutdown; the shutdown receipt is enough.
					}
				}, 25);
			} catch (error) {
				writeJson("mcp-registration-error.json", {
					token,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}, 150);
	});

	pi.on("session_shutdown", () => {
		if (activePoll) clearInterval(activePoll);
		activePoll = undefined;
		writeJson("extension-shutdown.json", { token, providerCalls: faux.state.callCount });
	});
}
