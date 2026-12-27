## Context

See [proposal.md](proposal.md) and the [diagnostic delta](specs/diagnostic-visibility/spec.md). In `v0.6.0` (`48fe567`), `src/main.rs::diagnostic` waits up to 50 ms for a worker to return the result of a single stderr write. The bytes can already be visible when that wait expires. `owner::anchor` sends `T` only on a positive return, and ignores the result of this nonblocking pipe write. After the anchor exits, the owner drains the pipe, runs `finish_anchor` against the original policy and, without `T`, can print the same timeout again. The final drain cannot recover a byte that was never sent.

In a Linux x86_64 full-system VM, the unchanged boundary assertion passed 3/3 times each at 0 and 10 ms. Holding the acknowledgement for 100 ms after a successful write reproduced two lines 3/3 times. A separate instrumented run observed the missing marker and status 125. Moving the same delay after acknowledgement yielded one line 3/3 times. A pipe that Linux could reopen took the direct write path; a pipe it could not reopen reproduced the threaded failure. [FreeBSD ARM64 CI](https://github.com/xz-dev/procward/actions/runs/51980899122/job/160716877301) showed the same symptom, but did not trace the confirmation. The ignored `T` write is a second possible cause, not an observed failure in those runs.

## Goals / Non-Goals

**Goals:** Decide who reports a shared expiry before writing. Keep the original policy, independent cleanup and task failure intact. Reproduce the old failure deterministically and distinguish the reporting race from general slowness.

**Non-goals:** No global log deduplication, filtering of payload bytes, reliable delivery across arbitrary process crashes, change to the 50 ms bound, public fault switch, new logging dependency, platform-specific exemption or redesign of other transports.

## Decisions

### 1. The live owner reports a shared deadline; the surviving anchor reports owner loss

Use the existing private lease and published policy, not a receipt for an asynchronous write. The owner keeps the lease writer until it has observed anchor exit. When the anchor reaches a typed cleanup timeout with a live owner and a shared policy, it returns its existing private failure status without writing the line. The owner performs the final drain, inherits progress and runs fallback cleanup as today. Its own typed expiry is the authority for the one bounded fatal report. The original monotonic deadline is already expired; do not start a new wait.

If owner loss is already known or the lease shows closure at reporting time, the surviving anchor makes the bounded attempt itself. Check at expiry as well as at entry to cleanup: an owner can disappear during grace. Respect queued resume bytes and interrupted reads; neither is proof of owner loss. Keep policy-publication and lease errors distinct from a successful handoff. Do not silently defer an unshared failure to a peer that cannot observe it, or treat a transport error as cleanup success. An anchor lost during teardown still leaves the owner responsible for its own expiry or other fallback error.

Remove the post-write `T` dependency, including the reader state, obsolete marker test and cross-process `already_reported` flag. Do not reinterpret a missing acknowledgement as a completed write. Retain the typed error through `Task::complete`: an expired task gets `E 125`, not `C`, even if the command itself exited 125. Keep unrelated task/terminal failures visible. Ensure a control-drain error cannot discard the timeout diagnostic: handle a typed expiry once in the reporting role before a fallible completion step can replace it, and avoid a second top-level rendering. A successful primary status of 125 is never a timeout classifier.

**Alternatives rejected:** A longer wait moves the race and delays exit on full stderr. A tri-state write result alone still leaves a failed `T` publication. Reserving a line as delivered before writing it can silence the survivor if the reporter dies. Matching text or exit status conflates independent events. A single reporting role needs no new acknowledgement protocol.

### 2. Check for the same replay decision, not just similar timeout strings

Read-only inspection of the 17 tracked files under `src/` at `48fe567` found 14 `Diagnostic::emit` call sites. Only `owner::anchor` branches on the returned boolean; the other 13 discard it. Recheck this inventory during implementation, including indirect callers. Once that consumer is gone, keep the writer's bounded wait but do not expose its result as permission to retry.

| Path | Decision after a write or timeout | Disposition |
| --- | --- | --- |
| `main.rs`, `owner.rs`, `reaper.rs` | Missing acknowledgement or a failed `T` write lets two roles render one expiry. | Fix both through reporting ownership. |
| `linux_inventory.rs`, `freebsd_inventory.rs`, `darwin.rs`, `cgroup.rs`, `windows_wait.rs`, other owner/CLI diagnostics | Notices, warnings and other fatal messages do not replay on the writer's boolean. Named and unnamed FreeBSD denials can be distinct. | Keep existing visibility and identity rules. |
| `task.rs`, `contract.rs`, `terminal.rs` | Task and terminal buffers advance by bytes written; lifecycle records are direct writes, not a second renderer acting on a worker timeout. | Preserve byte progress, EOF, deadlines and failure semantics. |
| `policy.rs`, `reaper.rs`, `owner.rs` | Signal progress is reserved before signalling. Best-effort primary-result `X` and resume `C` writes can lose information, but they are not stderr acknowledgements. | Do not change these protocols here. Record any separately reproduced defect with its own evidence. |
| `windows.rs` | Job completion timeout is returned through a separate backend, not the Unix handoff. | Keep Windows behaviour unchanged. |

Rechecked at `48fe567` during apply: `src/main.rs:239–262` is the sole diagnostic wait. `src/owner.rs:459–460` ignores the marker write; the final drain and conditional suppression at `282–318` cannot recover it. The other discarded notifications (`owner.rs:274,278`, `reaper.rs:157,171,312`) have no matching diagnostic retry. `task.rs:120–142` and `terminal.rs:504–510` drain only accepted bytes; `contract.rs:89–101` has no asynchronous confirmation. The 50 ms Tokio shutdown in `windows.rs:137` is unrelated. This audit covers the replay mechanism, not all possible transport faults.

### 3. Force the race through the CLI, not an assertion on the marker

Follow the [test-harness delta](specs/test-harness/spec.md). Reuse the `tests/boundary.rs` denied-survivor fixture, its readiness and release signals, 300/150/1500 ms policy and independent cleanup checks. Keep ordinary tests on the actual product binary. For injection build a separate, test-only copy of the same CLI with a compile-time probe, isolated from normal and packaged outputs. Build it before entering the guest or in the existing CI guest build phase, not from a runtime fixture. Cargo integration tests do not automatically enable `cfg(test)` in the CLI. The probe binary must re-exec itself for the anchor. Never make a shipped binary react to a delay variable.

At the real successful timeout write in **whichever role reports**, record an out-of-band milestone and hold the worker's confirmation past its 50 ms wait. Use a bounded test barrier or a 100 ms injected delay with evidence that the wait expired. Do not depend on the worker still running after the reporter exits. The unmodified reporting logic must produce two lines before the fix; the same probe must still fire and produce one after it. An anchor-only hook that becomes unreachable would give a false pass. Keep the fault evidence separate from stderr and from the count of complete lines.

Run prompt and post-confirmation delay controls, a regular file and both Linux pipe paths. Check actual backend and path selection, not just the runner label. On Linux require the full-system VM forced-fallback case; a genuine cgroup kill that removes the denied helper and returns 23 is a separate positive control. Keep native FreeBSD and macOS coverage, including the original FreeBSD ARM64 case. Report unexecuted platforms explicitly. Exercise the task and owner-loss cases separately; a clean CLI status alone cannot establish the control result.

## Risks / Trade-offs

- **Death during handoff** → Preserve reporting after observed role loss and the surviving role's independent failure path. An unobservable crash between choosing the writer and delivery cannot provide exactly-once stderr. Do not claim otherwise.
- **Quiet, blocked or job-controlled stderr** → Keep fatal eligibility independent of quiet/debug, the Linux nonblocking pipe path and inherited flags, bounded writes and `TOSTOP` rules. Do not join a stalled writer or add a second wait.
- **A test passes without exercising the race** → Require the successful-write and delayed-confirmation evidence, first show the old duplicate, and keep the real one-line assertion. A skipped fixture, OOM, external rescue or missing guest record is not a pass.

## Migration Plan

The owner and anchor execute the same binary. Retire the private receipt on both sides together. No application or task wire migration is needed. Update the timeout wording in `docs/contract.md` and the test procedure in `docs/development.md`. Revert the reporting change as a unit if survivor diagnostics or task semantics regress; retain the reproducer as evidence.
