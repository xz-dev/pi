## ADDED Requirements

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
