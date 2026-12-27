# CI infrastructure retry

Some CI failures say nothing about the code: the macOS arm64 pool has no free runner, a hosted runner shuts down mid-job, an npm or toolchain download times out. Two workflows rerun such failures automatically. They never hide a real failure.

| Workflow | Watches | Profile |
| --- | --- | --- |
| [Publish Runner Retry](../.github/workflows/publish-runner-retry.yml) | Publish GitHub Release | `release` |
| [CI Infra Retry](../.github/workflows/ci-infra-retry.yml) | CI, Environments, Esc Abort Integration, Slow Hook Integration, Nix, Scoop Bucket | `ci` |

Push and pull request runs of `CI` use Linux. To run all four test groups on macOS instead, select **Actions → CI → Run workflow** on the ref to test. This manual run does not cancel automatic CI and is not retried automatically. It does not verify release binaries.

Upstream Sync is not retried automatically: it rebuilds `main`, and a person decides whether to start it again.

## How a run is handled

1. The watched run finishes with `failure` or `cancelled`, on `main`, from this repository. (A run that is still going cannot be rerun: GitHub rejects a rerun until the run has completed, which is why this is a separate `workflow_run` workflow and not a job inside the watched one.)
2. `scripts/ci-infra-retry.mjs` lists the jobs of that attempt and classifies every job that did not succeed.
3. If every failed job is an infrastructure failure, the script waits for the class's delay and runs `gh run rerun --failed`. That reruns only the failed jobs and the jobs that depend on them, never the jobs that passed.
4. The decision, one row per failed job, is written to the workflow run's summary, so the reason for a retry or for no retry is always visible.

Before rerunning, the script checks again that the run is still the same attempt and completed, so a manual rerun or a cancel during the wait wins. Only the tip of `main` is retried: a run whose commit is no longer `main` can no longer produce the latest release, so retrying it would waste runners.

## What counts as infrastructure

| Class | Evidence | `release` attempts / delay | `ci` attempts / delay |
| --- | --- | --- | --- |
| `capacity` | annotation `The job was not acquired by Runner of type hosted ...` | up to 20 / 10 min | up to 6 / 5 min |
| `runner-lost` | `The runner has received a shutdown signal`, `The hosted runner ... lost communication with the server`, `The hosted runner encountered an error`, `Received request to deprovision`, `No space left on device` in the annotations or the end of the failing step | up to 5 / 1 min | up to 3 / 30 s |
| `network` | in the end of the failing step: `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `getaddrinfo ENOTFOUND`, `socket hang up`, `Could not resolve host`, `curl: (6/7/28/35/56)`, `RPC failed`, `error: failed to download`, `error sending request for url`, `502/503/504`, `Failed to download archive`, registry rate limits | up to 4 / 1 min | up to 3 / 30 s |

"Up to N attempts" means the run is rerun while `run_attempt < N`. When a run contains several classes, the lowest cap applies, so a network failure inside a capacity chain still stops at attempt 4 for `release`. Capacity outages have lasted hours (the macOS arm64 runner was only acquired on attempt 7 on 2026-11-17 and 2026-11-30), hence the long `release` chain; a lost runner or a network error either clears up at once or is not transient, so those stop early.

The step log is read only from the last `##[group]` before the first `##[error]` line (the failing step), and a network signature counts only in its last 80 lines. A `Retrying ...` warning that scrolled past earlier in a step that then failed for another reason does not qualify.

## What is never retried

- Any job whose failing step shows a test, assertion or compile failure (`AssertionError`, a vitest or `node --test` failure line, `Tests N failed`, `not ok`, a Swift Testing `✘ Test`, `error TS...`, `error[E...]`, `test result: FAILED`). This wins even when a network error is also in the log: a test that failed while offline is still a failing test.
- A failed job with no recognised infrastructure signature, including a failed log download. The default is no retry.
- A cancellation by a person (`The run was canceled by @...`) or by a newer run (`Canceling since a higher priority waiting request`). A bare `The operation was canceled.` proves nothing.
- A run that no longer is the tip of `main`, and a run that passed.
- A job that was cancelled without a platform reason (a sibling's failure cancelled it) never causes a retry by itself; it is only rerun together with a proven infrastructure failure.

## Flaky tests are fixed, not retried

A test that fails intermittently is a bug in the test or the product. The classifier deliberately has no pattern for it, so the failure stays visible until it is fixed on its own patch branch. The December 2026 flakes handled this way:

- Windows `EPERM` in the `watch reports a missing file's creation, changes, replacement and deletion` environment test: [`patch/env-windows-rename-retry`](https://github.com/xz-dev/pi/tree/patch/env-windows-rename-retry), a bounded retry of the daemon's rename on sharing violations.
- Streamed tool-call argument release tests and garbage collection: [`patch/ai-gc-weakref-settle`](https://github.com/xz-dev/pi/tree/patch/ai-gc-weakref-settle).

Both are described in [downstream-changes.md](downstream-changes.md#internal-and-ci-only).

## Changing the policy

Edit the patterns or caps in `scripts/ci-infra-retry.mjs` and extend `scripts/ci-infra-retry.test.mjs`, which uses trimmed real logs from `scripts/fixtures/ci-infra-retry/`. A new infrastructure pattern needs a real log excerpt that shows it and a test that a test failure beside it is still not retried. To try the script on a finished run without rerunning anything:

```sh
GITHUB_REPOSITORY=xz-dev/pi node scripts/ci-infra-retry.mjs --dry-run release 48460003730 1
```
