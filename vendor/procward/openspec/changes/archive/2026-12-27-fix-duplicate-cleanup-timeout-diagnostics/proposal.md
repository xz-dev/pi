## Why

A single Unix cleanup deadline can produce two identical fatal lines even though procward correctly returns 125. The FreeBSD ARM64 tag CI failure prompted a controlled reproduction on Linux x86_64: delaying acknowledgement after a successful stderr write reproduced the duplicate, whereas delaying the subsequent notification did not.

## What Changes

- Give one live role responsibility for reporting each Unix cleanup timeout. A late write acknowledgement or a lost private notification must not cause another attempt for the same expiry during normal teardown.
- Preserve bounded, best-effort output, reporting by the surviving role after owner or anchor loss, and the distinction between a cleanup failure and a primary command that exits 125. Do not change the command's streams, unrelated diagnostics, task records or cleanup deadlines.
- Add a deterministic end-to-end regression using the real CLI, a denied survivor and delayed acknowledgement. Keep the existing one-line assertion and test both sides of the timing boundary.
- Check other diagnostic consumers and neighbouring notification paths for the same error: treating an unknown write outcome as permission to replay a side effect. Document findings; keep unrelated delivery changes separate.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `diagnostic-visibility`: Specify one bounded report for the same cleanup expiry across the Unix owner and anchor, including delayed acknowledgements and role loss.
- `test-harness`: Require repeatable end-to-end coverage of the delayed-write-confirmation race with observable controls and no production fault switch.

## Impact

The affected production paths are `src/main.rs`, `src/owner.rs` and `src/reaper.rs` on Linux (including Android static helpers), FreeBSD and macOS. Test and documentation work centres on `tests/boundary.rs`, the test-only fixtures, `docs/contract.md` and `docs/development.md`. No new public option, dependency, protocol version, Windows Job behaviour or release change is proposed.
