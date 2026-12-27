# Process ownership

Pi owns the processes it starts. When a command finishes, is cancelled or times out, or when Pi exits or loses its owner, Pi stops that command's whole process tree, including background jobs started with `cmd &`, double forks and `setsid`. Commands keep the same stdout, stderr, exit status, interaction and timeouts. An ordinary command that leaves background work returns only after that tree has been reaped, or returns an explicit unconfirmed result after bounded waiting; shell `&` does not turn it into a session-level background task.

Ownership is on by default and needs no setup, cgroup changes or administrator rights. It is ordinary process management, not a security sandbox: a process that deliberately escapes, or one the operating system forbids this user to signal, can survive.

## What is covered

| Owner | What Pi stops |
| --- | --- |
| Pi session | Everything Pi started, when Pi exits or its owner is lost |
| Every built-in and extension tool call, including a replacement `bash` | The call's ordinary child processes on return, error, cancellation or timeout |
| `!` commands and extension `pi.exec` | Each command's tree when the command ends or is cancelled |
| MCP stdio servers | The server's tree when the server is closed |

Each command has its own owner. Stopping one task never stops another task or an unrelated process of the same user.

## How it works

Pi builds [procward 0.6.1](https://github.com/xz-dev/procward/tree/5367d0bcaae9186fdf9cad97a78390424a36ab4f) from the pinned source in `vendor/procward` and embeds the helper in each Release executable. Routine notices are off by default. Pi leaves cleanup warnings enabled and uses the control channel, not stderr, to confirm cleanup.

On Linux (`linux-*-gnu`, `linux-*-musl`) and Android (`android-arm64`, `android-arm`, `android-x64`, `android-x86`) targets, packaging builds a static musl helper from `vendor/procward` using `rust-lld` and `-C target-feature=+crt-static` (verified to have no `PT_INTERP`) so it runs identically on glibc, musl (e.g. Alpine), `adb shell`, Termux, and native Android apps without a dynamic loader. When a kernel omits `CONFIG_PROC_CHILDREN`, `procward` inventories child processes by scanning `/proc`. On Linux and Android, bootstrap startup also reads an already-queued `READY` record directly from the non-blocking lifecycle pipe without waiting for observer worker startup.

```text
procward run                                        session owner
└─ pi
   ├─ procward run ... bash -c "npm run dev &"   one owner per task
   ├─ procward run ... <mcp server>
   └─ ...
```

1. **Session owner.** At startup Pi re-executes itself under `procward run` (Windows starts it as a child instead). Pi accepts the hand-off only from its live direct parent through a one-time contract, then clears it from the environment of everything it starts. Only a standalone `--version` or `-v` skips owner lookup and launch. Pi still validates any bootstrap hand-off first. `--help` and `-h` run under the owner because extensions register help flags at load time.
2. **Task owners.** Pi scopes each tool execution to its session, tool name and call ID. This includes nested calls and `long_turn` targets. Extensions need no ownership API. Pi wraps asynchronous Node `child_process` launches under `procward run` with a private control channel. Synchronous launches use procward without a task ID. IPC children keep their IPC channel and Pi tracks their PIDs for cleanup. The `!` command, `pi.exec` and MCP stdio servers also have task owners. For an ordinary command, primary exit starts cleanup of the whole task tree; Pi reports the command result only after cleanup is confirmed or bounded waiting proves it unconfirmed. Explicitly detached tool executions keep running under their task owner after Pi returns their task ID, and MCP stdio servers belong to their connection rather than to one RPC.
3. **Confirmed cleanup.** A task is confirmed clean only when its owner reports the result, reports the tree empty, and closes the control channel. Anything less is reported as `unconfirmed` and kept in the task list for inspection, never as success. Cleanup evidence never replaces the command's own exit status, cancellation or timeout reason.

## Process tools

- `process_list` shows the session owner (id 0) and each running, detached or unconfirmed task, with the tool, the tool call and the message that started it.
- `process_kill` stops tasks by id through their owner, using the task's own grace and cleanup deadlines. It reports each id as confirmed or unconfirmed, with the cleanup scope. Id 0 is the session itself and is never cancellable.

## Turning it off

- `--no-process-ownership` turns ownership off for one invocation; `PI_NO_PROCESS_OWNERSHIP=1` turns it off for Pi and every Pi it starts. Both skip the helper entirely: it is not looked up or run, and the process tools are not registered.
- A missing helper in an enabled build is an error, not a silent opt-out.
- `PROCWARD=0` at build time produces artifacts without the helper. That is a build capability, not a runtime switch; Gentoo exposes it as `USE=procward` (on by default).

## Work that must outlive Pi

For concurrent work inside the same session, use [`long_turn` and `tool_task`](../packages/coding-agent/docs/usage.md#manage-long-running-tool-calls). The shell stays owned by Pi. `tool_task` uses the session's string task ID, not the numeric process tree ID from `process_list`. On an owned shell, manual `tool_task cancel` waits for the same native cleanup result as `process_kill`. Both report `unconfirmed` if the evidence is missing.

After a successful call, Pi can transfer an unreferenced child or a detached child with independent streams to a managed session task. Failed and cancelled calls do not transfer children.

Explicitly detached work stops when it finishes, is cancelled, or Pi exits. Only for work the user explicitly wants to keep running after Pi exits, the built-in `persistent-background-tasks` skill explains how to hand it to an external service manager or an already running tmux server outside Pi's tree. `nohup` and `setsid` do not escape ownership.

## Platform guarantees

| Platform | Mechanism | Scope |
| --- | --- | --- |
| Linux (glibc, musl) | Owned cgroup v2 group, or a subreaper/pidfd fallback when the cgroup cannot be delegated | Kernel |
| FreeBSD | `procctl` reaper domain | Kernel |
| Windows | Job object assigned before the command runs | Kernel |
| macOS | Observer sweep | Best-effort: fast reparenting or `setsid` can escape |

When Pi's own owner disappears, Pi runs its shutdown hooks for at most five seconds from the first observation, and a separate watchdog ends it after seven. On Windows, closing the Job can end Pi before hooks run.

A repeated termination signal from a user or process manager still ends Pi without waiting for hooks, after at most 250 ms in which Pi checks whether the signals came from owner loss. A native cleanup wake does not restart a suspended terminal: Pi checks the Unix lifecycle pipe before reopening input. Ordinary Ctrl+Z and `fg` still suspend and resume Pi.

## Rollback

Roll back Pi and its procward helper together. For an installed executable, restore the previous verified Pi release or a [backup of that executable](updating.md#verification-backups-and-managed-installs). The executable contains the helper built for that release. For a source or npm build, use the previous Pi revision and rebuild its matching helper from that revision's pinned `vendor/procward` source. Do not mix an older adapter with a newer helper or replace only the helper. Rolling back Pi does not require downgrading the standalone `procward` you run independently.

## Verification

Release acceptance runs the installed executable of every target as an unprivileged user. It checks that normal exit and termination stop double-forked and `setsid` descendants while an unrelated process of the same user survives. On Windows it also runs the Node and Bun runtime gate and drives the real `bash`, `process_list` and `process_kill` tools of the installed CLI: an ordinary command that exits 23 leaves neither its detached descendant nor its procward helper, unrelated running work keeps causally executing until `process_kill` confirms kernel cleanup, a still-running owned task remains available for the outer normal-exit and termination lifetime checks, and a `bash` timeout cleans up its tree. Pi's Linux ownership tests that need a separate kernel are not part of the release workflow; they are run before delivery in separately booted local virtual machines. Native lifecycle tests run in procward's own CI and release workflow.
