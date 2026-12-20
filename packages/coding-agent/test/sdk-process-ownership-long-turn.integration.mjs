import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { CONTRACT_ENV_KEYS } from "../src/utils/managed-child.ts";
import * as shell from "../src/utils/shell.ts";
import { createHarness } from "./suite/harness.ts";
let directory;
const sessions = [];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "pi-session-owned-"));
  vi.stubEnv("PI_NO_PROCESS_OWNERSHIP", void 0);
  const helper = join(directory, "protocol-peer");
  writeFileSync(
    helper,
    `#!${process.execPath}
const { Socket } = require("node:net");
const control = new Socket({ fd: 3, readable: true, writable: true });
const marker = process.env.${shell.SHELL_COMMAND_ENV_VAR} ?? process.argv.at(-1);
const incomplete = marker.includes("incomplete");
const mcp = marker.includes("mcp-handshake");
const waiting = marker.includes("wait-cancel");
const mode = process.env.PI_TEST_PEER_MODE;
const handoff = Object.fromEntries(${JSON.stringify([...CONTRACT_ENV_KEYS, "PI_PROCWARD_BOOTSTRAP_NONCE"])}.map(key => [key, process.env[key]]));
if (process.env.PI_TEST_PEER_ENV_FILE) require("node:fs").writeFileSync(process.env.PI_TEST_PEER_ENV_FILE, JSON.stringify(handoff));
if (mode === "fail-before-S") process.exit(17);
let started = false;
let primary = false;
const start = () => { started = true; control.write("PROCWARD/1 S " + process.pid + " kernel\\n"); };
const timer = mode === "no-S" ? undefined : setTimeout(() => {
 start();
 if (!mcp && !waiting) {
  const finish = () => {
   primary = true;
   control.write("PROCWARD/1 X " + (marker.includes("exit7") ? 7 : 0) + "\\n");
   control.end(incomplete ? "" : "PROCWARD/1 C kernel\\n", () => process.exit(0));
  };
  const release = process.env.PI_TEST_PEER_RELEASE_FILE;
  if (!release) finish();
  else require("node:fs").watchFile(release, {interval:20}, stat => { if (stat.size) finish(); });
 }
}, mode === "delayed-S" ? 500 : mcp ? 50 : 0);
if (mcp) {
 let calls = 0;
 const { createInterface } = require("node:readline");
 createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === "initialize"
   ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "peer", version: "1" } }
   : request.method === "tools/call" ? { content: [{type:"text", text:"echo:" + (++calls) + ":" + process.pid}] }
   : { tools: [{name:"echo", inputSchema:{type:"object"}}] };
  process.stdout.write(JSON.stringify({jsonrpc: "2.0", id: request.id, result}) + "\\n");
 });
} else {
 process.stdout.write("peer stdout\\n");
 process.stderr.write("peer stderr\\n");
 if (marker.includes("env-check")) process.stdout.write(JSON.stringify(handoff) + "\\n");
}
control.on("data", data => {
 if (!data.toString().includes("PROCWARD/1 CANCEL\\n")) return;
 clearTimeout(timer);
 if (mode === "no-S") return control.end(() => process.exit(0));
 if (!started) start();
 if (!primary) { primary = true; control.write("PROCWARD/1 X 143\\n"); }
 const finish = () => control.end(incomplete ? "" : "PROCWARD/1 C kernel\\n", () => process.exit(0));
 const cleanupRelease = process.env.PI_TEST_PEER_CLEANUP_RELEASE_FILE;
 if (!cleanupRelease) finish();
 else {
  const fs = require("node:fs");
  fs.appendFileSync(cleanupRelease + ".requested", "cancel\\n");
  // The parent may release cleanup as soon as it sees .requested, before a watcher could attach.
  const poll = setInterval(() => {
   if (!fs.existsSync(cleanupRelease)) return;
   clearInterval(poll);
   finish();
  }, 20);
 }
});
control.on("end", () => process.exit(0));
`
  );
  chmodSync(helper, 493);
  vi.stubEnv("PI_PROCWARD_BIN", helper);
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session2) => session2.dispose()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});
async function session(options = {}) {
  const { session: session2 } = await createAgentSession({
    cwd: directory,
    agentDir: join(directory, "agent"),
    model: getModel("anthropic", "claude-haiku-4-5"),
    sessionManager: SessionManager.inMemory(directory),
    ...options
  });
  sessions.push(session2);
  return session2;
}
function tool(session2, name) {
  const tool2 = session2.agent.state.tools.find((item) => item.name === name);
  if (!tool2) throw new Error(`Missing tool: ${name}`);
  return tool2;
}
function data(result) {
  const content = result.content.find((part) => part.type === "text");
  if (!content || content.type !== "text") throw new Error("Missing text result");
  return JSON.parse(content.text);
}
async function processes(s, callId = "list") {
  return data(await tool(s, "process_list").execute(callId, {})).processes;
}
describe("long-turn session process ownership (Node-only protocol peer)", () => {
  test("keeps the plugin receipt and transfers each independent process to its own renewable task", async () => {
    const release = join(directory, "release-background");
    vi.stubEnv("PI_TEST_PEER_RELEASE_FILE", release);
    const receipt = { content: [{ type: "text", text: "run queued" }], details: { runId: "plugin-id" } };
    const s = await session({
      customTools: [{
        name: "launch", label: "launch", description: "Launch processes", parameters: Type.Object({}),
        async execute() {
          spawn("runner", ["finish"], { stdio: "ignore" }).unref();
          spawn("worker", ["wait-cancel"], { detached: true, stdio: "ignore" });
          return receipt;
        }
      }]
    });
    const registry = s.agent.managedExecutions;
    const notify = vi.fn();
    registry.setCompletionHandler(notify);
    expect(await tool(s, "launch").execute("plugin-call", {})).toEqual(receipt);
    const tasks = registry.list();
    expect(tasks).toHaveLength(2);
    for (const task of tasks) {
      expect(task).toMatchObject({ kind: "background_process", toolCallId: "plugin-call", status: "running", remainingSeconds: 1800 });
    }
    await vi.waitFor(async () => expect(await processes(s)).toHaveLength(2));
    expect(registry.renew(tasks[1].id, 21600).remainingSeconds).toBe(21600);
    writeFileSync(release, "finish");
    expect(await registry.wait(tasks[0].id, 5)).toMatchObject({ isError: false });
    expect(await registry.cancelAndWait(tasks[1].id)).toMatchObject({ cleanup: { unconfirmed: false, exitCode: 143 } });
    expect(await processes(s)).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
  test.for(["report", "bash"])(
    "long_turn returns a task ID for registered %s without native ownership",
    async (name) => {
      vi.stubEnv("PI_NO_PROCESS_OWNERSHIP", "1");
      vi.stubEnv("PI_PROCWARD_BIN", join(directory, "does-not-exist"));
      const finish = Promise.withResolvers();
      const execute = vi.fn(async () => {
        await finish.promise;
        return { content: [{ type: "text", text: "report ready" }], details: {} };
      });
      const harness = await createHarness();
      try {
        const s = await session({
          model: harness.getModel(),
          modelRuntime: harness.session.modelRuntime,
          customTools: [{ name, label: name, description: "Test report", parameters: Type.Object({}), execute }]
        });
        expect(s.getActiveToolNames()).toContain("long_turn");
        harness.setResponses([
          fauxAssistantMessage(fauxToolCall("long_turn", { func_data: { name, arguments: {} } })),
          fauxAssistantMessage("started")
        ]);
        await s.prompt("Start the report and continue");
        const tasks = (await tool(s, "tool_task").execute("list", { action: "list" })).details;
        expect(tasks.tasks).toMatchObject([{ toolName: name, kind: "long_turn", status: "running" }]);
        const [{ id }] = tasks.tasks;
        expect(s.messages).toContainEqual(
          expect.objectContaining({ toolName: "long_turn", details: { taskId: id } })
        );
        finish.resolve();
        const result = await tool(s, "tool_task").execute("wait", { action: "wait", id, timeoutSeconds: 1 });
        expect(result.content).toContainEqual({ type: "text", text: "report ready" });
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        finish.resolve();
        await harness.cleanup();
      }
    }
  );
  test.for(["cancel", "finish"])("a detached managed bash execution stays owned until %s", async (end) => {
    const harness = await createHarness();
    try {
      const settingsManager = SettingsManager.inMemory(
        JSON.parse('{"backgroundToolCalls":{"bash":{"detachAfterSeconds":0.2}}}')
      );
      const s = await session({
        model: harness.getModel(),
        modelRuntime: harness.session.modelRuntime,
        settingsManager
      });
      const release = join(directory, "finish-peer");
      if (end === "finish") vi.stubEnv("PI_TEST_PEER_RELEASE_FILE", release);
      harness.setResponses([
        fauxAssistantMessage(
          fauxToolCall(
            "bash",
            { command: end === "cancel" ? "wait-cancel" : "foreground" },
            { id: "managed-bash" }
          )
        ),
        fauxAssistantMessage("detached")
      ]);
      await s.prompt("Run the long job");
      const running = data(await tool(s, "process_list").execute("list", {})).processes;
      expect(running).toMatchObject([
        { status: "running", provenance: { toolName: "bash", toolCallId: "managed-bash" } }
      ]);
      const tasks = (await tool(s, "tool_task").execute("tasks", { action: "list" })).details;
      expect(tasks.tasks).toHaveLength(1);
      if (end === "cancel")
        await tool(s, "tool_task").execute("cancel", { action: "cancel", id: tasks.tasks[0].id });
      else writeFileSync(release, "finish");
      await vi.waitFor(async () => {
        expect(data(await tool(s, "process_list").execute("after", {})).processes).toEqual([]);
      });
    } finally {
      harness.cleanup();
    }
  });
  test.for([
    { expected: "confirmed", launch: "bash" },
    { expected: "unconfirmed", launch: "bash" },
    { expected: "confirmed", launch: "long_turn" },
    { expected: "unconfirmed", launch: "long_turn" }
  ])("tool_task cancel waits for $launch owned cleanup: $expected", async ({ expected, launch }) => {
    const harness = await createHarness();
    const release = join(directory, "release-cleanup");
    vi.stubEnv("PI_TEST_PEER_CLEANUP_RELEASE_FILE", release);
    try {
      const s = await session({
        model: harness.getModel(),
        modelRuntime: harness.session.modelRuntime,
        settingsManager: SettingsManager.inMemory(
          JSON.parse('{"backgroundToolCalls":{"bash":{"detachAfterSeconds":0.2}}}')
        )
      });
      const command = expected === "confirmed" ? "wait-cancel" : "wait-cancel incomplete";
      const args = launch === "bash" ? { command } : { func_data: { name: "bash", arguments: { command } } };
      harness.setResponses([
        fauxAssistantMessage(fauxToolCall(launch, args, { id: "owned-background-call" })),
        fauxAssistantMessage("detached")
      ]);
      await s.prompt("Run the long job");
      expect(s.getActiveToolNames()).toContain("tool_task");
      const tasks = (await tool(s, "tool_task").execute("tasks", { action: "list" })).details;
      expect(tasks.tasks).toMatchObject([{ kind: launch === "bash" ? "ordinary" : "long_turn" }]);
      const [{ id }] = tasks.tasks;
      await vi.waitFor(async () => expect(await processes(s)).toHaveLength(1));
      const [shell2] = await processes(s);
      expect(shell2.provenance?.toolCallId).toBe(
        launch === "bash" ? "owned-background-call" : "owned-background-call/long-turn"
      );
      let returned = false;
      const cancel = tool(s, "tool_task").execute("cancel", { action: "cancel", id }).finally(() => {
        returned = true;
      });
      const repeat = tool(s, "tool_task").execute("repeat", { action: "cancel", id });
      await vi.waitFor(() => expect(existsSync(`${release}.requested`)).toBe(true));
      expect(returned).toBe(false);
      writeFileSync(release, "finish");
      const cleanup = { exitCode: 143, scope: "kernel", unconfirmed: expected === "unconfirmed" };
      expect((await cancel).details).toMatchObject({ id, cleanup, disposition: "requested" });
      expect((await repeat).details).toMatchObject({ id, cleanup, disposition: "already_requested" });
      expect(readFileSync(`${release}.requested`, "utf8")).toBe("cancel\n");
      const output = await tool(s, "tool_task").execute("output", { action: "wait", id, timeoutSeconds: 1 });
      expect(output.content).toEqual(
        expect.arrayContaining([
          {
            type: "text",
            text: expect.stringContaining("peer stdout")
          }
        ])
      );
      const info = await tool(s, "tool_task").execute("info", { action: "info", id });
      expect(info.details).toMatchObject({ task: { id, cleanup, cancelReason: "cancelled" } });
    } finally {
      writeFileSync(release, "finish");
      await harness.cleanup();
    }
  });
  test.for([
    { tools: ["long_turn", "tool_task", "process_list"], missing: "bash" },
    { tools: ["long_turn", "bash", "process_list"], missing: "tool_task" }
  ])("long_turn does not spawn when the allowlist omits $missing", async ({ tools, missing }) => {
    const harness = await createHarness();
    try {
      const s = await session({
        model: harness.getModel(),
        modelRuntime: harness.session.modelRuntime,
        tools: [...tools]
      });
      harness.setResponses([
        fauxAssistantMessage(
          fauxToolCall("long_turn", { func_data: { name: "bash", arguments: { command: "wait-cancel" } } })
        ),
        fauxAssistantMessage("blocked")
      ]);
      await s.prompt("Run the job");
      expect(s.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "toolResult",
            toolName: "long_turn",
            isError: true,
            content: [expect.objectContaining({ text: expect.stringContaining(missing) })]
          })
        ])
      );
      expect(await processes(s)).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });
  test.for(["hook", "arguments"])("long_turn respects target admission: %s", async (reason) => {
    const hook = vi.fn();
    const harness = await createHarness({
      extensionFactories: [
        (pi) => {
          if (reason === "hook") {
            pi.on("tool_call", (event) => {
              if (event.toolName === "bash") {
                hook(event.parentToolCallId);
                return { block: true, reason: "Shell denied by the hook" };
              }
            });
          }
        }
      ]
    });
    const s = harness.session;
    try {
      await s.bindExtensions({});
      harness.setResponses([
        fauxAssistantMessage(
          fauxToolCall(
            "long_turn",
            {
              func_data: { name: "bash", arguments: reason === "arguments" ? {} : { command: "wait-cancel" } }
            },
            { id: "blocked-long-turn" }
          )
        ),
        fauxAssistantMessage("blocked")
      ]);
      await s.prompt("Try the long job");
      expect(s.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "toolResult",
            toolName: "long_turn",
            isError: true
          })
        ])
      );
      if (reason === "hook") expect(hook).toHaveBeenCalledExactlyOnceWith("blocked-long-turn");
      expect(await processes(s)).toEqual([]);
    } finally {
      await s.dispose();
      harness.cleanup();
    }
  });
  test("an automatic background rule never detaches long_turn itself during target admission", async () => {
    vi.useFakeTimers();
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    const harness = await createHarness({
      settings: { backgroundToolCalls: { long_turn: { detachAfterSeconds: 0.01 } } },
      extensionFactories: [
        (pi) => {
          pi.on("tool_call", async (event) => {
            if (event.toolName === "bash") {
              reached.resolve();
              await release.promise;
              return { block: true, reason: "declined" };
            }
          });
        }
      ]
    });
    try {
      await harness.session.bindExtensions({});
      harness.setResponses([
        fauxAssistantMessage(
          fauxToolCall("long_turn", { func_data: { name: "bash", arguments: { command: "wait-cancel" } } })
        ),
        fauxAssistantMessage("declined")
      ]);
      const run = harness.session.prompt("Try to run a long job");
      await reached.promise;
      await vi.advanceTimersByTimeAsync(100);
      expect(harness.session.agent.managedExecutions.list()).toEqual([]);
      release.resolve();
      await run;
      expect(harness.session.agent.managedExecutions.list()).toEqual([]);
    } finally {
      release.resolve();
      await harness.session.dispose();
      harness.cleanup();
      vi.useRealTimers();
    }
  });
  test("an auto-detached shell keeps its own timeout independent of the runtime budget", async () => {
    const harness = await createHarness();
    try {
      const s = await session({
        model: harness.getModel(),
        modelRuntime: harness.session.modelRuntime,
        settingsManager: SettingsManager.inMemory(
          JSON.parse('{"backgroundToolCalls":{"bash":{"detachAfterSeconds":0.2}}}')
        )
      });
      s.agent.managedExecutions.setCompletionHandler(void 0);
      harness.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command: "wait-cancel", timeout: 0.5 })),
        fauxAssistantMessage("detached")
      ]);
      await s.prompt("Run a shell that ends by its own timeout");
      const [task] = s.agent.managedExecutions.list();
      expect(task).toMatchObject({ kind: "ordinary", status: "running", remainingSeconds: 600 });
      const output = await tool(s, "tool_task").execute("result", {
        action: "wait",
        id: task.id,
        timeoutSeconds: 2
      });
      expect(output.content).toEqual([
        expect.objectContaining({
          text: expect.stringContaining("Command timed out after 0.5 seconds")
        })
      ]);
      await vi.waitFor(
        () => expect(s.agent.managedExecutions.info(task.id)).toMatchObject({ kind: "ordinary", status: "error" })
      );
      expect(await processes(s)).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });
  test("long_turn keeps the shell's original timeout independent of the runtime budget", async () => {
    const harness = await createHarness();
    try {
      const s = await session({ model: harness.getModel(), modelRuntime: harness.session.modelRuntime });
      s.agent.managedExecutions.setCompletionHandler(void 0);
      harness.setResponses([
        fauxAssistantMessage(
          fauxToolCall("long_turn", {
            func_data: { name: "bash", arguments: { command: "wait-cancel", timeout: 0.2 } },
            running_time_sec: 600
          })
        ),
        fauxAssistantMessage("detached")
      ]);
      await s.prompt("Run a shell with a hard timeout");
      const [task] = s.agent.managedExecutions.list();
      const output = await tool(s, "tool_task").execute("result", {
        action: "wait",
        id: task.id,
        timeoutSeconds: 2
      });
      expect(output.content).toEqual([
        expect.objectContaining({
          text: expect.stringContaining("Command timed out after 0.2 seconds")
        })
      ]);
      expect(await processes(s)).toEqual([]);
    } finally {
      await harness.cleanup();
    }
  });
});
