# darwin-terminal-readiness Specification

## Purpose

Keep interactive macOS jobs responsive to terminal I/O and owner loss without spending a CPU core while the job waits for input.

## Requirements

### Requirement: Idle terminal waits for useful work

A Darwin foreground interactive job with no pending input or output SHALL wait for actionable I/O, a lifecycle event, or its bounded housekeeping timeout. An invalid readiness result SHALL NOT cause an immediate retry loop or be treated as available terminal data.

#### Scenario: Shell is blocked reading a line

- **WHEN** a foreground shell signals readiness and waits without receiving input for a measured idle interval
- **THEN** the anchor does not sustain a busy loop, and a later input line is delivered with the expected reply and command exit status

#### Scenario: Readiness endpoint is no longer usable

- **WHEN** a terminal wait detects a persistent invalid descriptor or loss of the controlling terminal
- **THEN** the relay handles the terminal loss or returns a bounded error through normal cleanup rather than repeatedly waking without progress

### Requirement: Correct relay and job control across readiness transitions

Readiness selection SHALL respect the current foreground job, bounded relay buffers, existing stream destinations, and the original cleanup deadline. Waiting on the terminal SHALL NOT prevent processing owner loss, cancellation signals, pause/resume, or terminal restoration.

#### Scenario: Consumer stops and resumes reading output

- **WHEN** the foreground command produces enough output to fill the relay buffer and its consumer later resumes reading
- **THEN** the relay waits without spinning or unbounded buffering and delivers the pending output, including the normal exit tail, to its existing destination

#### Scenario: Foreground ownership changes or the owner disappears

- **WHEN** a job is paused and resumed, the shell reclaims the foreground, or the owner disappears during an idle or backpressured wait
- **THEN** existing job-control and bounded cleanup behavior is preserved, redirected streams stay redirected, and no unrelated foreground job has its terminal settings overwritten
