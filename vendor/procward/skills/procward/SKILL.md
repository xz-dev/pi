---
name: procward
description: Run CLI commands under procward so their owned subprocesses are cleaned up. Use when wrapping shell-tool commands or troubleshooting procward cleanup, timing, or platform limits.
---

# Run a command with procward

1. Check `procward --version`. If it is missing, use the [executable installation instructions](https://github.com/xz-dev/procward#installation); installing this skill does not install the binary.
2. Run the command as `procward run -- <command> [args...]`. Procward owns the process tree, cleans up owned descendants on primary exit by default, and handles owner loss. It does not add a shell: pass arguments directly and quote arguments containing spaces in your calling shell. Invoke a shell explicitly only when the command actually needs shell syntax.

Examples (inside a Git checkout):

```sh
procward run -- git status --short
procward run -- git rev-parse --show-toplevel
PROCWARD_DEBUG=1 procward run -- git status --short
procward run --grace 2s --fatal-grace 1s --cleanup-deadline 2500ms -- git diff --check
```

- Routine procward notices are silent by default. Set `PROCWARD_DEBUG=1` to see them on stderr.
- `--quiet` hides nonfatal cleanup warnings, not debug notices, command output or fatal errors. If you used it only to hide the Linux fallback notice, omit it to keep cleanup warnings.
- `--grace`, `--fatal-grace`, and `--cleanup-deadline` govern cleanup, **not the command's runtime**. Defaults are `6s`, `3s`, and `7500ms`. Use integer `s` or `ms` and keep `0 < fatal-grace <= grace < cleanup-deadline`.
- Use `procward --help` for the installed version's options. For controller-managed retention and cancellation, see [the task contract](https://github.com/xz-dev/procward/blob/main/docs/contract.md#per-task-control-result-and-cleanup).

## Platform keywords

Linux (and Android static musl builds): cgroup v2, or subreaper + pidfds when cgroup ownership is unavailable (falling back to `/proc/<pid>/stat` scans when `CONFIG_PROC_CHILDREN` is absent). FreeBSD: kernel reaper. Windows: Job Object with kill-on-close. macOS: identity-checked observation of descendants, **best effort, not kernel containment**. See [platform guarantees](https://github.com/xz-dev/procward/blob/main/docs/platforms.md) for the limits.
