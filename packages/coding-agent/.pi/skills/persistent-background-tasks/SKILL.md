---
name: persistent-background-tasks
description: Run work concurrently inside Pi with long_turn, or hand it to an external owner only when the user explicitly requires it to outlive Pi.
---

# Persistent background tasks

## Decide who owns the task

Ask whether the task must keep running after Pi exits. Background execution
alone does not require persistence. Unless the user explicitly requires work
to outlive Pi, keep it in Pi. An owned shell reaps its descendants when it exits;
`cmd &` does not keep work alive across calls.

## Run work concurrently in Pi

Call `long_turn` only when a tool may run in the background, the call must run
asynchronously, and you expect it to take more than 1 minute. Otherwise, call
the target tool directly. Pass its registered name and original arguments.
For a shell command, keep the command in the foreground of its shell:

```json
{"func_data":{"name":"bash","arguments":{"command":"npm run build"}}}
```

Use the returned task ID with `tool_task`. Use `list` with `status: "running"`
to see active tasks, `info` to inspect one, and `wait` with `timeoutSeconds`
to get its output. On an expiry notice, renew immediately with `renew` and
`running_time_sec`, or use `cancel` if the task is no longer needed.

If these tools are unavailable, report the limitation. Do not substitute an
external owner for work that only needs to run inside Pi. For native process
trees, `process_list` and `process_kill` use different IDs. Cleanup reported as
`unconfirmed` is not proof of cleanup.
`best-effort` scope is not a kernel guarantee.

## Submit to an external owner

Use this path only when the user explicitly requires work to outlive Pi.
Record the command, absolute working directory, required environment, log
destination, and intended stop condition before submission.

`nohup`, `setsid`, and setting `PI_NO_PROCESS_OWNERSHIP=1` inside an owned child
do not escape an outer owner. The variable prevents additional local wrapping;
it does not revoke ownership already imposed by Pi or another owner.

Choose an available service manager or an already-running external tmux server.
Use the platform's manager rather than starting a new supervisor beneath Pi.
If neither is available, report the missing prerequisite and ask the user to
establish an external owner. Keep the task owned until handoff is possible.

For a systemd user manager, use a uniquely named service, not a scope that
executes the command as a child of the submitting shell. For example, replace
these placeholders with the recorded values:

    systemd-run --user --unit=NAME --service-type=exec --working-directory=ABS /abs/program ARG

For tmux, identify the existing server by its explicit socket and verify its
PID and ownership before creating a dedicated window with `new-window` on that
server. Record the window/pane ID and arrange a file log before starting work.
If the server is missing or belongs to Pi's tree, stop this route; do not create
or restart it from an owned shell.

## Verify the handoff

Submission success or a live PID is insufficient. Obtain the actual worker PID
from the service manager or tmux pane and identify the task, not just its shell.
Inspect its parent chain and its owner's parent chain against Pi and all
relevant outer owners. Check cleanup membership too: on Linux compare cgroup
paths with the owners' scopes; on Windows inspect Job membership; on other
platforms inspect the applicable ownership mechanism and state its limits.
Reparenting or a changed session ID alone does not prove independence.

Confirm the worker is under the chosen external owner and outside every
applicable Pi cleanup scope. Read a task-specific readiness result and recent
logs. If ancestry or scope cannot be verified, report persistence as unverified
and resolve that gap before promising the task will survive Pi.

## Leave a management record

For a systemd service, give `systemctl --user status NAME`,
`journalctl --user -u NAME`, and `systemctl --user stop NAME`.
For tmux, give the socket, window/pane ID, `list-panes` status command, log file,
and the task's stop command. Remove a dedicated window only after stopping its
work; preserve a shared server and unrelated windows.

Report the owner, worker PID, independence evidence, readiness, log location,
and exact status/stop instructions. After a requested stop, verify the task's
scope is empty; PID disappearance alone does not prove descendant cleanup.
