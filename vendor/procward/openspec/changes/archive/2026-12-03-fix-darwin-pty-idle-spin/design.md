## Context

The Darwin foreground relay has two different needs: an authoritative controlling terminal for job control and termios, and endpoints that can actually report read/write readiness. At `5055abe`, `SavedTerminal::open` opens `/dev/tty` and `Terminal::wait` polls it. In a Sequoia 15.8.1 Intel VM, this valid tty returned `POLLNVAL` on 33,815/33,815 idle polls, with zero timeout returns. The unmodified anchor used 995.7 ms CPU/s; changing only the polled input fd in the same foreground fixture reduced that to 29.1 ms/s. The repeated process inventory scans were a consequence, not the trigger.

## Goals / Non-Goals

- **Goal:** repair Darwin terminal waits at their source while preserving the relay and lifecycle behavior specified in the delta.
- **Non-goals:** no changes to the periodic process observer, process-event subscriptions, noninteractive tasks, default deadlines, or other Unix terminal implementations. No production profiling knob.

## Decisions

1. **Use one Darwin-compatible readiness backend.** The inherited-descriptor experiment worked in an ordinary PTY but broke an explicit `</dev/tty >/dev/tty` invocation: valid stdin and stdout can themselves be the alias. Use the existing `rustix` Darwin `select` wrapper (which supports descriptor sets beyond `FD_SETSIZE`) for both physical input and output readiness, and keep `poll` on other Unix targets. Keep `/dev/tty` for actual relay I/O, foreground checks, and termios restoration. Do not reopen a pathname, mutate inherited stdio, or add a second Darwin wait path.
2. **Keep the existing bounded multiplexer.** Only monitor physical write readiness when output is pending, input readiness when buffering allows, and private PTY reads until EOF. Preserve wakeups on lease, keeper control, the live inner PTY, and the 5 ms housekeeping budget. Propagate readiness errors through the existing lifecycle path; distinguish pending private-PTY tail data from terminal loss. Delaying each bad poll with `sleep` would hide the fault and penalize real I/O.
3. **Use idle wait behavior as the regression oracle.** After a foreground child prints a readiness marker, withhold input across several bounded wait intervals. Count wait outcomes through a test-only observation point, or use an equivalent deterministic oracle. The old repeated immediate invalid-ready returns must fail the test; the fixed relay must actually block/time out while idle and resume on input. CPU per wall second measured on a release build is corroboration, not a fragile absolute CI threshold.

## Risks / Trade-offs

- **Lookalike file descriptors or a lost foreground:** restrict selection to the already validated interactive path. Test redirection, stop/continue, foreground handoff, hangup and owner loss; never restore another job's tty.
- **Input-only fix leaves a write-side loop or loses output:** explicitly exercise a full output buffer, pause and resume the reader, check bounded waits, exact bytes on normal exit, and bounded cleanup on fatal exit.
- **Platform difference:** the cause and ablation were confirmed on Intel Sequoia; run the native PTY gate on both macOS CI architectures. Keep other backends and noninteractive behavior unchanged. This change can land or be reverted without the observer change.
