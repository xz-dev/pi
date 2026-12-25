# Use Pi in the terminal

Run `pi` from the folder you want to work in. Pi uses that folder to discover files, instructions, and configuration, and to group saved sessions. If you have not installed Pi or chosen a model yet, follow the [Quickstart](quickstart.md).

Pi may ask whether you trust the working folder before loading its project resources. See [Project trust](security.md#understand-project-trust).

<p align="center"><img src="images/interactive-mode.png" alt="Pi interactive mode showing a conversation, editor, and status information" width="750"></p>

The transcript shows your prompts, Pi's responses, tool calls, results, and errors. You write prompts and commands in the editor. The footer shows the current folder, session, model, context usage, and accumulated usage and cost.

## Enter a prompt

Type a request and press `Enter` to send it. Use `Shift+Enter` to add a line, or press `Ctrl+G` to work on a longer prompt in your configured external editor.

To include files or images:

- Type `@` to search for a file and insert its path into your prompt. The `@` only opens the search: selected files and folders are inserted as plain paths, and the search continues inside a selected folder.
- Press `Tab` to complete a path. With multiple matches, `Tab` opens the menu without changing your text. In an open menu, use `Tab` to cycle or `↑` and `↓` to move. `Enter` inserts the highlighted choice without sending the prompt, and `Esc` dismisses the menu.
- Paste an image or drag it into a compatible terminal.

## Follow Pi's work

Pi shows each tool call and result while it works. Press `Ctrl+O` to expand or collapse tool output and thinking blocks. Press `Ctrl+T` to cycle thinking display between preview (live one-line tail while streaming), expanded (full reasoning Markdown), and collapsed (label).

The startup header lists the instructions and resources Pi loaded. The editor border indicates the current thinking level. The footer updates as the model uses context and reports usage.

Pi does not ask before every tool call. Review commands and changed files, and use a sandbox for untrusted or unattended work. See [Security](security.md).

## Change direction

You can send more input while Pi is working:

| What you want | Action |
|---|---|
| Adjust the current task | Type a message and press `Enter` |
| Add work after the current task | Type a message and press `Alt+Enter` |
| Return queued messages to the editor | Press `Alt+Up` |
| Stop the current task | Press `Escape` |

A message sent with `Enter` waits until the current response and its tool calls finish, then guides the next response. A follow-up sent with `Alt+Enter` waits until Pi finishes the current task. Aborting returns queued messages to the editor.

Windows Terminal reserves some Alt shortcuts. See [Terminal Setup](terminal-setup.md) for the Windows alternatives.

## Change the model or settings

Type `/` to search the available commands. While the command menu is open, `Enter` fills in the highlighted name without running it, whether or not you browsed with `Tab` or the arrow keys. You can add arguments or press `Enter` again to run it.

The commands you will use most often are:

- `/model` selects a model. Press `Ctrl+L` to open the same selector.
- `/context-window` shows the local context window and automatic compaction thresholds. Use `/context-window 128k`, `/context-window 1m`, or a whole token count. `k` and `m` mean 1,000 and 1,000,000. The window must exceed the reserved tokens. The next compaction check uses the new window; no request is sent by the command. `/context-window reset` or selecting another model restores the catalog window. A larger local budget does not increase the server's limit.
- `/thinking` and `Shift+Tab` use the model's advertised levels. Type `/thinking max` to request a specific level even if the catalog reports no reasoning or maps that level incorrectly. Valid levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. A new model selection or a normal thinking selection clears the override. The provider can reject an unsupported value.

Switching the model or thinking level adds one notice to the transcript. While Pi is working, that notice stays on the last line until the next request uses the new selection, then it stays where it is. While Pi is idle, the notice freezes immediately because the footer already shows the new selection. Changing both before that happens is one line, `Model: old_model:old_think -> new_model:new_think`. The notice is not saved in the session.
- `/login` and `/logout` manage provider access.
- `/settings` changes common preferences.

Prompt templates, skills, and extensions can add more commands to the same menu. See [Choose a Model](models.md), [Configuration](configuration.md), or the complete [Slash Commands reference](slash-commands.md).

## Continue or start over

Pi saves sessions automatically unless session persistence is disabled.

- `/new` starts a new session.
- `/resume` opens another saved session.
- `/name` gives the current session a recognizable name.
- `/session` shows its file, ID, message count, token usage, and cost.

Use `/tree`, `/fork`, or `/clone` when you want to explore another approach without losing existing work. Use `/compact` to reduce the conversation history sent to the model. See [Sessions and Context](sessions.md) for these workflows.

After leaving Pi, run `pi --continue` from the same folder to resume its most recent session.

## Run a terminal command

Prefix a command with `!` to run it and include its output in the conversation:

```text
!git status
```

Use `!!` when you want to run a command without sending its output to the model.

## Manage long-running tool calls

Use `long_turn` only if the target tool may run in the background, you need the call to run asynchronously, and you expect it to take more than 1 minute. Otherwise call the tool directly. Pass its registered name and original arguments; `long_turn` returns a session task ID immediately. This works for callable built-in, extension, SDK, and direct MCP tools. For shell tools, keep the command in the foreground of its shell; do not append `&`.

Default budget, then an explicit budget:

```json
{"func_data":{"name":"bash","arguments":{"command":"npm run build"}}}
```

```json
{"running_time_sec":1200,"func_data":{"name":"bash","arguments":{"command":"npm run build"}}}
```

The default budget is 600 seconds. `long_turn` accepts 1–3600 seconds at startup. You can renew any managed task for 1–21600 seconds (up to 6 hours) at a time. A call that moves to the background on its own gets the same 600-second budget from the moment it detaches; foreground waiting is not debited. Sleep does not consume the budget. Renewal replaces the remaining budget without restarting the tool. The target tool's own timeout, if any, remains a separate execution limit.

A task ID is a short decimal string such as `"1"`. All branches and windows using the same session file share one increasing sequence. Only the window that started a task can control it. Pi does not recycle numbers when tasks finish, so an old notification cannot refer to a later task. Resuming continues the sequence without restarting tasks. Numbers can have gaps.

Forks and JSONL exports keep the highest number known to the source window, then count independently. If `/retry` replaces one of two hard-linked paths, the two files likewise count independently from then on.

Pi exposes `tool_task` as soon as a task starts. Example arguments (replace `<id>` with the returned task ID):

| Action | Arguments |
| --- | --- |
| List running tasks, including those awaiting renewal or still stopping | `{"action":"list","status":"running"}` |
| Inspect a task | `{"action":"info","id":"<id>"}` |
| Renew a task | `{"action":"renew","id":"<id>","running_time_sec":600}` |
| Cancel | `{"action":"cancel","id":"<id>"}` |
| Retrieve retained output | `{"action":"wait","id":"<id>","timeoutSeconds":1}` |

Plain `list` also shows retained terminal records. Listings distinguish `long_turn`, `ordinary` and `background_process` executions. A `background_process` is a plugin's child process that continues after a successful tool call. It gets a 30-minute budget and a separate count in `Working`. The plugin still delivers its own result. `wait` on the process reports exit and cleanup, not plugin output. `wait` takes a positive `timeoutSeconds` of at most 1800; it does not change the runtime budget, and repeated calls return the cached outcome without rerunning. If the budget expires while waiting, `wait` returns early so the agent can act on the expiry notice.

At expiry, Pi sends one notice asking the agent to renew immediately or cancel. The round that actually sees the notice is round one. Renewal through round ten is accepted; only entering round eleven without renewal silently requests cancellation. Idle time does not use rounds. `info` and `wait` remain available after automatic cancellation.

Ordinary AI tool calls can also move to the background after the foreground wait threshold. They start the same lease, expiry notice, renewal and silent stop at that point; only the task `kind` and how execution starts differ. Direct calls and `long_turn` use the same [background policy](settings.md#tools). A foreground-only tool stays in the foreground even past the threshold; wrapping it in `long_turn` fails before the target starts. Manual `tool_task cancel` waits for the native cleanup result on process-owned tasks and reports its scope or `unconfirmed`; other tools still report the cancellation request only. Tool task IDs are not the process tree IDs used by [process ownership tools](../../../docs/process-ownership.md#process-tools).

In that [background policy](settings.md#tools), `backgroundToolAllowlistMode` selects denylist mode (omitted or `false`) or built-in-shell allowlist mode (`true`), `disabledBackgroundToolCalls` excludes exact registered tool names in both modes, and `backgroundToolCalls` only overrides `detachAfterSeconds` for allowed tools (600 seconds when omitted).

In the interactive UI, `Working(SSE) | 2 tasks / 1 long-turn task` shows two ordinary background tasks and one long-turn task. After the foreground run ends, `Working | 1 long-turn task` stays visible while the remaining task is active; you can still send new messages.

Run `/tool_call_tasks` to list active tasks in the current session, including tasks waiting for renewal or still stopping. Run `/tool_call_tasks inactive` to list retained tasks that have ended. After completing the command name, press `Tab` again to see the `inactive` option. Neither query invokes the model or changes a task's lease.

Escape does not cancel a detached execution. Executions survive `/reload`; `/new`, `/resume`, `/fork`, and shutdown cancel the replaced session's tasks. An explicit `--tools` allowlist must include the target tool, `long_turn`, and `tool_task` to use all three. User-entered `!` and `!!` commands do not become managed executions.

## Copy, export, or share results

Press `Ctrl+X` or run `/copy` to copy the last assistant response. Use `/export` to save the session as HTML or JSONL.

Use `/share` to upload the session and get a viewer link. By default, Radius authentication makes the artifact visible to your Radius organization; otherwise, Pi creates a private GitHub gist through the GitHub CLI. The [`sessionShareDestination`](settings.md#sessions-and-context) setting can force either destination. Review the session first because it can contain prompts, tool output, file contents, and credentials exposed during the conversation.

## Adjust the terminal

Fullscreen mode, the default, keeps the editor and status area fixed while the transcript scrolls within the terminal window. Regular mode uses the terminal's normal scrollback. Choose a mode through `/settings` or `--tui-mode`.

Terminal support for mouse input, keyboard shortcuts, and inline images varies. See [Terminal Setup](terminal-setup.md) for platform-specific configuration and [Keybindings](keybindings.md) for every configurable shortcut. Run `/hotkeys` to inspect the shortcuts active in your current session.

## Collect diagnostic information

When troubleshooting terminal rendering or conversation state, run `/debug`. Pi writes the rendered terminal lines and current session messages to `pi-debug.log` in your [agent directory](configuration.md#agent-directory).

Review this file before sharing it. It can contain prompts, model responses, tool output, file contents, and terminal data.
