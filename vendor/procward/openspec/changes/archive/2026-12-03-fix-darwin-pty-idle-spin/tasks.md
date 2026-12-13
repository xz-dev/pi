## 1. Reproduce the Darwin terminal wait failure

- [x] 1.1 Add a native foreground-PTY idle/read regression using a readiness marker, a bounded observation window and a tagged reply. On affected macOS, verify the original relay fails for repeated immediate invalid-ready returns (not for failure to start) while the payload is waiting for input.

## 2. Correct the readiness endpoints

- [x] 2.1 Correct Darwin physical-terminal readiness without changing `/dev/tty` authority in `src/terminal.rs`. Use the design's `select` alternative because inherited stdin/stdout may also be `/dev/tty`. Verify the regression waits while idle, promptly relays the tagged line with either form of stdio, preserves exit status, and changes neither the process observer nor the housekeeping timeout.
- [x] 2.2 Handle terminal loss/invalid readiness without a retry storm; add or exercise a backpressure case. Verify that a stalled reader can resume and receive the exact normal output tail, and that a lost endpoint ends via bounded cleanup rather than spinning.

## 3. Verify independently of the observer optimization

- [x] 3.1 Run the native terminal fixtures for redirects, stop/continue, foreground reclaim, owner/anchor loss, fatal blocked output and restoration. Verify unrelated foreground terminal state is untouched and no intended case was skipped.
- [x] 3.2 Build the release binaries from baseline and candidate and repeat the tagged idle/input trial in a disposable Intel macOS guest. Record wait outcomes and separate anchor/owner CPU over matched intervals; require the spin to disappear without loss of I/O. Verify the native PTY tests pass on Intel and Apple Silicon and the normal shared Unix checks stay green before landing this fix alone.

## Implementation checkpoint

- Intel Sequoia 15.8.1 reproduced 1.1: after `IDLE-TTY-READY`, the old relay reported readiness on all five idle waits. The experiment polling inherited stdio passed this regression and normal output backpressure, but regressed `</dev/tty >/dev/tty`: the baseline relayed a tagged line and exited 0, while the candidate exited 125 with `EBADF`. Inherited stdio can itself be the alias; terminal identity and access flags do not prove `poll` support.
- The incompatible candidate was withdrawn. The selected Darwin `select` alternative passed the native idle-wait test with both direct and explicit-alias stdio. It preserved the exact 256 KiB output tail under backpressure. Closing the physical PTY returned status 125 after 22 ms in the guest; the test shell was gone without harness rescue.
- Intel Sequoia: 3 terminal unit tests, all 12 terminal integration tests, and both Darwin integration tests passed. Host Rust 1.88 Clippy passed; the Linux full-system VM passed 16 focused terminal records across cgroup and forced-fallback modes. In four matched trials per binary and stdio form, median anchor CPU was 979.5 → 86.9 ms/s (direct) and 978.2 → 78.8 ms/s (alias). Every interactive trial relayed the tag and preserved status 23. Logs and the rejected candidate diff are in `/var/tmp/procward-pty-fix.t74MGU/`. The [dedicated branch CI](https://github.com/xz-dev/procward/actions/runs/47070095030) passed all 13 jobs on attempt 1 at `95165dde298ad9da361c53b8dec0c37b33fab085`. Both native macOS job logs show the idle-wait and exact-output-tail regressions each ran once and passed. Linux and FreeBSD jobs also passed.
