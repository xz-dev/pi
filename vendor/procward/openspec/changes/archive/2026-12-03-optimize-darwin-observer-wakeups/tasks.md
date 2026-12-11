## 1. Establish the comparison and invariants

- [x] 1.1 Record the existing A/B/C evidence and rationale for default enablement. Verify that the Intel diagnostic uses spawned counts, measures CPU separately from tracing, and waits for `C` plus EOF to time cancellation. Distinguish those prototype results from the production candidate and other hardware.
- [x] 1.2 Add focused checks for immediate first discovery, bounded periodic discovery with no hints, batched hints causing reconciliation, and cancellation/owner loss without waiting for the slow timer. Verify outcomes from a bounded fixture or controlled clock rather than assuming readiness after a sleep.

## 2. Implement Darwin noninteractive scheduling

- [x] 2.1 Add independent owner/anchor scheduling using the existing `rustix` kqueue interface and periodic reconciliation in noninteractive steady state. Verify fork/exit bursts wake reconciliation, control latency is bounded, and interactive PTY, cleanup and takeover paths do not select the slower schedule.
- [x] 2.2 Handle stale/vanished registrations, changed identities, coalescing, and queue or live-watch failure. Exercise fallback to the original fast scans; verify no leaked descriptors/subscriptions, tight retry loops, signaling by event PID alone, or false completion when no hints arrive.

## 3. Validate behavior and make the adoption decision

- [x] 3.1 Run Darwin native tests for retained primary/group lifetime, unknown or unsignalable targets, unrelated-process survival, cancellation and observer/owner loss. Verify real cases ran, original deadlines and primary results survive failover, and the controller still requires the expected `best-effort` scope and EOF.
- [x] 3.2 Verify the shared CI matrix, including native Intel and Apple Silicon functional tests. Do not substitute hardware performance benchmarks for correctness or claim unmeasured gains; if a target is unavailable, retain its validation task as pending before landing.
- [x] 3.3 Verify the hybrid is the default only in Darwin noninteractive steady state, with fast polling as the built-in fallback. Check the final diff and both published skills for contract or platform-documentation changes. No PTY change or release action is a prerequisite.

## Implementation checkpoint

- The earlier Intel Quickemu A/B/C diagnostic (54 CPU samples and 360 cancellation samples) is the performance rationale, not a measurement of this implementation. No new hardware performance test is required for default enablement.
- Intel Sequoia 15.8.1: 62 native functional tests passed, including fork wakeups, scan deadline, descriptor lifecycle and fallback, task cleanup, retained descendants, and Darwin owner/observer loss. The 25 unit tests also passed with default test concurrency. Linux full-system task/nesting subset: 22 records passed. Rust 1.88 host Clippy, formatting and strict OpenSpec validation passed. Raw local logs are under `/var/tmp/procward-darwin-observer.cGYowM/`; the Intel guest was shut down cleanly.
- The product path defaults to the hybrid on noninteractive macOS only. PTY and cleanup scheduling are unchanged. Reviewed both skills; updated the engineering guide for scheduler tests, with no CLI-guide changes. The [dedicated branch CI](https://github.com/xz-dev/procward/actions/runs/47085292483) passed all 13 jobs on attempt 1 at `763e8195d51c3abd4234a8c17efc8a969ed2452b`. Each native macOS job log confirms that all three new observer regressions ran and passed.
