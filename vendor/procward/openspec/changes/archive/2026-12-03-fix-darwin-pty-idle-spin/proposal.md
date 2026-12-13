## Why

On Intel macOS Sequoia 15.8.1, an interactive shell blocked on `read` consumed almost one CPU core in procward's anchor. The input wait on `/dev/tty` returned `POLLNVAL` immediately instead of sleeping; moving only the readiness probe to the real terminal descriptor removed the spin.

## What Changes

- Fix foreground terminal readiness on Darwin for idle input and backpressured output without slowing process observation or hiding invalid descriptors.
- Add a native regression that distinguishes an idle wait from a tight retry loop and proves the same session can still relay input, output, and exit status.
- Keep terminal restoration, job control, redirection and owner-loss handling intact. Ship and revert this fix independently of the noninteractive observer experiment.

## Capabilities

### New Capabilities

- `darwin-terminal-readiness`: A macOS interactive terminal waits without spinning and resumes on actionable I/O or lifecycle events.

### Modified Capabilities

None.

## Impact

Darwin's interactive wait in `src/terminal.rs` and focused native tests, principally `tests/terminal.rs`. No new user options, task protocol, runtime dependency, scan interval change, or changes to other platform backends.
