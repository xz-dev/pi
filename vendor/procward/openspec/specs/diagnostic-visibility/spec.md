# diagnostic-visibility Specification

## Purpose

Define which procward runtime diagnostics appear on stderr without changing the wrapped command's streams, its result, or how procward performs and confirms cleanup.

## Requirements

### Requirement: Routine notices require explicit debug output

Procward SHALL attempt routine runtime notices on stderr only when the invocation inherits `PROCWARD_DEBUG` with the exact value `1`. An unset variable and every other value SHALL disable these notices. This rule SHALL cover Linux cgroup fallback, Linux pidfd unavailability, macOS observer loss and Windows incomplete individual descendant exit confirmation. It SHALL apply to standalone and retained runs, independently of `--quiet`. Enabling debug SHALL NOT introduce a success banner or repeat a notice on every retry.

#### Scenario: Ordinary command without Linux cgroup delegation
- **WHEN** procward cannot use a workload cgroup, debug is unset, and the command writes `payload` to stderr and exits 23 without cleanup problems
- **THEN** stderr contains only the command's bytes, the fallback still runs, and the exit code is 23

#### Scenario: An operator asks which Linux backend ran
- **WHEN** `PROCWARD_DEBUG=1` and procward selects the cgroup fallback
- **THEN** it attempts one startup notice on stderr naming the reason and the fallback backend, including if the invocation uses `--quiet` or retains descendants

#### Scenario: A different value does not enable debug
- **WHEN** `PROCWARD_DEBUG=true` or `PROCWARD_DEBUG=0` and a routine notice would otherwise be issued
- **THEN** procward does not emit the notice

### Requirement: Cleanup warnings are visible unless quiet is requested

Procward SHALL attempt nonfatal cleanup warnings on stderr unless the run specifies `--quiet`. These warnings include signals denied to known descendants, a failed resume or a descendant still stopped after resume, and failure to remove an owned cgroup. The rule SHALL apply whether the warning originates in the owner or a surviving helper. `--quiet` SHALL NOT suppress debug notices or fatal errors. Suppressing a warning SHALL NOT turn an unresolved cleanup into confirmed cleanup.

#### Scenario: A descendant cannot be signalled
- **WHEN** a known descendant rejects a cleanup signal and the invocation did not specify `--quiet`
- **THEN** procward attempts the survivor warning, whether or not debug is enabled

#### Scenario: Debug and quiet are both selected
- **WHEN** a `--quiet` run with `PROCWARD_DEBUG=1` selects a fallback and later encounters a nonfatal cleanup warning
- **THEN** procward attempts the fallback notice but not the warning; it reports the same cleanup outcome as without either setting

#### Scenario: Quiet alone
- **WHEN** a `--quiet` run with debug unset encounters a fallback and a nonfatal cleanup warning
- **THEN** procward emits neither message

### Requirement: Visibility affects only procward diagnostics

Procward SHALL keep fatal errors eligible for stderr in all four combinations of quiet and debug. It SHALL NOT filter command stdout or stderr, change help or version output destinations, alter exit status or task-control records, or change ownership, cleanup deadlines or confirmation criteria because of either setting. Enabled diagnostics SHALL remain bounded and best-effort: a blocked or kernel-denied write need not deliver a line and SHALL NOT delay cleanup indefinitely.

#### Scenario: Quiet does not hide an invalid invocation
- **WHEN** a caller specifies `--quiet` and an invalid cleanup duration, with writable stderr
- **THEN** procward reports the argument error on stderr and returns the usual nonzero status, even when debug is off

#### Scenario: Command output is not a diagnostic
- **WHEN** a command writes to stdout and writes its own `procward:`-prefixed line to stderr, under any combination of the settings
- **THEN** both streams retain their original destinations and bytes under the same redirection; the prefix does not cause filtering

### Requirement: Report one Unix cleanup expiry once

When a Unix owner and its anchor finish normally against the same expired cleanup policy, procward SHALL make one bounded attempt to report that expiry. If the write completes, stderr SHALL contain exactly one procward-generated `procward: cleanup deadline expired: owned children remain` line for that expiry. A delayed or missing write confirmation SHALL NOT cause a second attempt. This rule applies independently to each invocation, including nested runs. It SHALL NOT suppress a separate error, warning or command output, even if its text matches the diagnostic.

#### Scenario: A successful write is acknowledged late
- **WHEN** a denied descendant survives the cleanup deadline, the line is written to a regular file and confirmation arrives late or never arrives
- **THEN** the caller observes one complete timeout line and exit status 125
- **AND** an eligible denial warning remains visible and the original cleanup deadline is not restarted

#### Scenario: A task times out after its primary exits
- **WHEN** the controller has received `PROCWARD/1 X 23` and cleanup subsequently expires with writable stderr, even with `--quiet` and `PROCWARD_DEBUG=1`
- **THEN** the timeout remains visible once, the CLI exits 125 and a connected, draining controller receives `PROCWARD/1 E 125` followed by EOF, not a successful cleanup record or a second primary result

#### Scenario: The primary itself returns 125
- **WHEN** the primary writes the same text to stderr, exits 125 and cleanup succeeds
- **THEN** procward preserves the command's bytes and status without adding a timeout diagnostic or reporting a cleanup failure

#### Scenario: The output destination is unavailable
- **WHEN** stderr is full, closed or denied by terminal job control at expiry
- **THEN** delivery is best-effort, with no unbounded wait, repeated write loop, change to inherited descriptor flags or extension of cleanup
- **AND** the cleanup failure remains a failure even if no complete line reaches the caller

### Requirement: Preserve reporting by a surviving Unix role

If a native role is lost before the timeout is reported, the surviving role SHALL retain its bounded reporting responsibility for an expiry it observes. Lack of acknowledgement SHALL NOT be treated as proof of delivery. If the reporting process dies mid-write and delivery cannot be established, the existing best-effort fallback SHALL remain available; exactly-once delivery across a crash is not guaranteed. Reporting SHALL NOT replace fallback cleanup, terminal restoration or independent errors.

#### Scenario: The owner is lost before expiry
- **WHEN** the owner disappears before the deadline and the surviving anchor reaches it with a known survivor and writable stderr
- **THEN** the anchor reports the fatal timeout once even with `--quiet`, using the original policy

#### Scenario: The anchor is lost before reporting
- **WHEN** the anchor dies during cleanup and the surviving owner reaches the same deadline without an earlier report
- **THEN** the owner reports the timeout once on writable stderr and returns 125 without granting a fresh cleanup interval

#### Scenario: The anchor dies but the owner confirms cleanup
- **WHEN** a signal kills the anchor and takeover cleanup and terminal restoration succeed
- **THEN** the existing signal-specific diagnostic and exit status 125 are preserved without inventing a cleanup timeout
