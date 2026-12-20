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

Long AI tool calls can detach from the conversation according to `backgroundToolCalls` rules in [Settings](settings.md#tools). The detached call returns a background task ID in place of its result, and the work continues under its original timeout.

Once a call detaches, Pi adds the `tool_task` tool to the model's tools for the rest of the session:

- `list` and `info` inspect managed executions.
- `wait` returns the final output. `timeoutSeconds` is required, greater than 0, and at most 1800. Repeated waits return the cached outcome without re-running the tool.
- `cancel` requests cancellation through the tool call's abort signal. It does not prove that a tool ignoring the signal has stopped.

Escape does not cancel a detached execution; use `tool_task cancel`. Completion notifications carry task metadata only; raw output comes from `tool_task wait`. Executions survive `/reload`; `/new`, `/resume`, `/fork`, and shutdown cancel the executions owned by the replaced session. `--tools` is a strict allowlist, so include `tool_task` there to keep management controls. User-entered `!` and `!!` commands never become managed executions.

## Copy, export, or share results

Press `Ctrl+X` or run `/copy` to copy the last assistant response. Use `/export` to save the session as HTML or JSONL.

Use `/share` to upload the session and get a viewer link. By default, Radius authentication makes the artifact visible to your Radius organization; otherwise, Pi creates a private GitHub gist through the GitHub CLI. The [`sessionShareDestination`](settings.md#sessions-and-context) setting can force either destination. Review the session first because it can contain prompts, tool output, file contents, and credentials exposed during the conversation.

## Adjust the terminal

Fullscreen mode, the default, keeps the editor and status area fixed while the transcript scrolls within the terminal window. Regular mode uses the terminal's normal scrollback. Choose a mode through `/settings` or `--tui-mode`.

Terminal support for mouse input, keyboard shortcuts, and inline images varies. See [Terminal Setup](terminal-setup.md) for platform-specific configuration and [Keybindings](keybindings.md) for every configurable shortcut. Run `/hotkeys` to inspect the shortcuts active in your current session.

## Collect diagnostic information

When troubleshooting terminal rendering or conversation state, run `/debug`. Pi writes the rendered terminal lines and current session messages to `pi-debug.log` in your [agent directory](configuration.md#agent-directory).

Review this file before sharing it. It can contain prompts, model responses, tool output, file contents, and terminal data.
