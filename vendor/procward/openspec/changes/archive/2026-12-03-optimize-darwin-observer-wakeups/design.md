## Context

The outer owner (`src/owner.rs`) and inner anchor (`src/reaper.rs`) keep independent Darwin inventories. In the noninteractive steady-state loop, each normally scans then waits about 5 ms. The inventory (`src/darwin.rs`) discovers children and group members, retains identities, and rechecks them before signaling or reaping. On Darwin a `NOTE_FORK` hint does not carry the child's PID, notifications can coalesce, and `NOTE_TRACK` is unsupported ([XNU `event.h`](https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/sys/event.h)).

The diagnostic A/B/C trial used real owner and anchor processes on Intel Sequoia 15.8.1 at `5055abe`: median idle CPU was 31.5/16.7/15.0 ms/s for original polling / 40 ms timer alone / 40 ms plus hints. The two observers together saw 36/36, 16/36 and 36/36 children requesting an 8 ms sleep. Cancellation to `C` plus EOF had P99 of 23.94/22.35/13.15 ms (120 trials per arm). Those are comparison data, not promises. C did not consistently beat B on CPU. No equivalent performance evidence exists here for Apple Silicon.

## Goals / Non-Goals

- **Goal:** lower steady-state scan work while retaining timely discovery, cancellation and owner-loss handling; enable the hybrid by default without requiring new hardware performance measurements.
- **Non-goals:** no PTY wait repair, sandboxing, new containment or zero-miss guarantee, privileged APIs, task wire changes, power-savings claim, or public tuning flag.

## Decisions

1. **Scope the scheduler narrowly.** Each role uses its own Darwin-only wait/scan state only during normal noninteractive operation. Scan immediately on entry; prototype the measured 40 ms maximum reconciliation interval. Use monotonic time and service control, signals and the owner lease at least as promptly as the existing loop (retain its approximately 5 ms control wait ceiling). Retained tasks remain observable after primary exit. Interactive terminal pumping, cleanup phases, pinned-primary/final group checks and takeover scans bypass the slower schedule.
2. **Use the existing `rustix` event dependency.** Subscribe to `EVFILT_PROC` fork/exit hints on relevant known roots and validated live identities; close-on-exec, role-owned queue. Coalesce a batch into one rescan. Discovery and subscription are not atomic: handle vanished PIDs, credential/identity changes, stale notifications, registration failures and PID reuse. Check current identity, not the event, before any ownership action. Keep subscriptions bounded by live targets; do not leak a queue to the payload. Reconciliation cannot be postponed indefinitely by a stream of hints.
3. **Fail back rather than weaken evidence.** If the queue or a watch needed for a still-live target is unusable, keep servicing control and use the existing fast periodic scan path. A vanished registration target needs reconciliation, not a fatal user-visible error or an immediate retry storm. A silent queue is never evidence of completion. Preserve final inventory/child waits, unknown observations as blockers, independent takeover authority and the single cleanup deadline.
4. **Use the comparison as prior evidence, not a landing requirement.** A = current fast polling, B = slow scans alone, C = slow scans plus hints. The existing Intel prototype experiment supports reducing scans and using early wakeups, but results from that experiment are not measurements of the final implementation or other hardware. Enable C in code; verify its lifecycle behavior in suitable native environments or CI before landing. Treat any future matched A/B/C measurements as follow-up. When testing performance, separate instrumentation from CPU measurements, use the spawned-child denominator, and time cancellation through `C` plus EOF.

## Risks / Trade-offs

- **Queue maintenance costs more than it saves during bursts:** include churn and idle workloads; record both roles, not just whichever one improved. Do not interpret interrupt wakeups as total energy.
- **A performance win masks a lifecycle regression:** keep deterministic native regression tests separate from benchmark statistics. Verify loss, fallback, denied/unknown identities and retained control before any default change.
- **Rollout:** no configuration migration. Keep the conservative polling path for fallback and rollback; disabling the optimized scheduler must not require or revert the independent terminal fix.
