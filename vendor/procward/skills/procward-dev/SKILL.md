---
name: procward-dev
description: Integrate procward into an application or develop and test procward itself. Use for task control, application owner-loss handoffs, platform cleanup changes, or choosing the correct test environment.
---

# Engineer with procward

## Integrate into another project

Choose the smallest interface that meets your needs:

| Need | Interface |
| --- | --- |
| Own one command's process tree | Spawn `procward run -- <command> [args...]` with an argv array. No shell is added. |
| Cancel a task, inspect its result, or confirm cleanup | Use the [task-control contract](https://github.com/xz-dev/procward/blob/main/docs/contract.md#per-task-control-result-and-cleanup). |
| Let the direct child react to owner loss | Use the separate [application lifecycle contract](https://github.com/xz-dev/procward/blob/main/docs/contract.md). Validate `READY` against the live direct parent and launch identity with a startup deadline; clear the metadata and make the endpoint non-inheritable before starting tools. Environment alone is not proof. |

For task control, create a private duplex Unix-domain stream socket or Windows byte-mode duplex named pipe before launch. Use `--control-fd N` for a Unix descriptor or Windows CRT descriptor (for example, Node/Bun `stdio[3]` uses `--control-fd 3`). Use `--control-handle N` only for an inherited raw Windows HANDLE. Send `PROCWARD/1 CANCEL` followed by LF, or close the controller endpoint, to initiate cleanup.

Read the bounded records in order: `S` means control was accepted, not that the application is ready; `X` is the primary result; `C` reports cleanup with a scope. Require valid `S`, `X`, `C` with the expected scope, **then EOF**. Report `unconfirmed` on an error, missing or malformed record, or an endpoint that fails to close within the bound. Keep the process result and the cleanup outcome separate. On macOS the scope is `best-effort`, not containment. Add `--retain-descendants` only if the controller deliberately owns work after primary exit; it is not daemonization.

Procward's stderr is not cleanup evidence. Leave `--quiet` off if the integration needs cleanup warnings; routine notices already require `PROCWARD_DEBUG=1`. Neither setting changes the control records.

**Example: [xz-dev/pi](https://github.com/xz-dev/pi/blob/a03214650acae33b7fc3860989d7ad27cb43358f/docs/process-ownership.md#how-it-works).** Pi uses a session owner for the CLI and task owners for shell commands and MCP stdio servers. It consumes the one-shot session handoff before launching tools, and uses private task channels to confirm cleanup independently of command results. A simple wrapper need not reproduce Pi's nesting or bundling. Test your adapter separately for owner loss, cancellation, and incomplete cleanup evidence; those tests do not replace procward's native fixtures.

## Develop and test procward

Start with the [development guide](https://github.com/xz-dev/procward/blob/main/docs/development.md#build-and-checks) and the [platform guarantees](https://github.com/xz-dev/procward/blob/main/docs/platforms.md). Choose a fixture that observes the behavior of the affected backend, not just a successful exit code.

**Linux: run lifecycle fixtures only in a disposable full-system VM with a separate kernel.** On the host, compile with `cargo build --locked --bins --examples` and `cargo test --locked --all-targets --no-run`, and use Clippy and formatting checks. Containers and `qemu-user` are not substitutes for the VM.

```sh
# Set kernel to an installed kernel version or image (see the development guide).
python3 ci/vm-test.py --kernel "$kernel"           # cgroup and forced fallback
python3 ci/vm-test.py --kernel "$kernel" --hazard  # separate bounded hazard run
```

On FreeBSD, macOS and Windows, build the binaries and examples, then run `cargo test --locked --all-targets` natively. For packaged behavior, use the [CI gate](https://github.com/xz-dev/procward/blob/main/.github/workflows/ci.yml) that reruns the Windows Job and FreeBSD reaper regressions from the unpacked `.crate`; a source-tree pass does not prove a packaged pass.

### What to prove

- Wait for observable fixture milestones (a ready record or an explicit response) with a fixed deadline. Do not infer readiness from a sleep.
- Assert that the owned descendants are gone within the original cleanup bound and that an unrelated control process survives. Distinguish stopped, zombie, gone, and query failure; neither primary exit alone nor a harness rescue proves cleanup.
- Confirm that the intended backend and case actually ran. Report skips and inapplicable cases separately. For the Linux VM runner, require the result and completion records; VM death, OOM, and host rescue are not passes. See [runtime fixtures](https://github.com/xz-dev/procward/blob/main/docs/development.md#runtime-fixtures) for backend-specific cases.
- For Unix timeout reporting, build both examples and follow the [delayed-confirmation regression](https://github.com/xz-dev/procward/blob/main/docs/development.md#cleanup-timeout-reporting). Require evidence of the delayed write acknowledgement and exactly one timeout line. A successful cgroup kill does not exercise this case.
- For [Darwin post-exit discovery](https://github.com/xz-dev/procward/blob/main/docs/development.md#post-exit-regression), test the detached direct worker with the primary still waitable and an unrelated orphan alive. Keep the separate no-primary escape demonstration; harness rescue is not product cleanup.
- When changing Darwin observer scheduling, test a real fork hint, periodic discovery without hints, and fast-scan fallback. Keep interactive PTY and final cleanup checks independent of the slower scan schedule.
- For Android static musl helpers, run `python3 .github/scripts/build-android.py --all` (verifies static ELF headers only; CI does not run Android device or emulator tests).
- For release build or packaging changes, run `python3 .github/scripts/test-release.py`. Follow the [release rehearsal procedure](https://github.com/xz-dev/procward/blob/main/docs/ci-release.md#reproduce-a-release-candidate-before-tagging) for full-matrix byte equality. A matching ZIP is not a substitute for the native fixtures or GitHub artifact attestations.
