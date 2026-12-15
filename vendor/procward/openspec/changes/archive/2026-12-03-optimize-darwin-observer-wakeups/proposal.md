## Why

The Darwin owner and anchor repeatedly scan process identities even when a noninteractive workload is idle. In a Sequoia Intel VM, scanning less often reduced CPU but lost observations of short-lived children; adding process event hints recovered those observations in the measured workload. That makes the hybrid a reasonable default optimization for noninteractive tasks, not a stronger containment guarantee or a measured gain on every Mac.

## What Changes

- In steady-state noninteractive Darwin tasks only, use fork/exit notifications to request earlier identity scans between bounded periodic scans.
- Keep independent owner and anchor inventories, conservative polling fallback, normal task-control responsiveness, final cleanup checks and the public `best-effort` scope.
- Enable the hybrid by default with the behavior-preserving fast-scan fallback. Use the earlier Intel prototype and the reduced scan frequency as the performance rationale; new hardware benchmarks are not required for default adoption. Keep native behavior and ordinary CI checks before landing. A slow-scan-only backend is not the feature being proposed.

## Capabilities

### New Capabilities

- `darwin-observer-scheduling`: Noninteractive tasks spend less time scanning while idle and continue to discover and validate descendants when notifications coalesce or cannot be used.

### Modified Capabilities

None.

## Impact

Darwin inventory and its steady-state callers in `src/darwin.rs`, `src/owner.rs`, and `src/reaper.rs`; native fixtures and benchmark evidence. No interactive terminal change, dependency on the PTY fix, CLI switch, task-protocol revision, or other platform change.
