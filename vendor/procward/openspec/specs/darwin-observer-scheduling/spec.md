# darwin-observer-scheduling Specification

## Purpose

Reduce unnecessary process discovery work for steady-state noninteractive Darwin tasks without confusing event notifications with proof of ownership or cleanup.

## Requirements

### Requirement: Bounded observation with event hints

For a noninteractive task on macOS, procward SHALL reconcile process identities at startup and at bounded intervals even without notifications. Between periodic scans it SHALL use available process-change hints to discover changes earlier. Coalesced events SHALL NOT imply a child count, child identity, or a completed tree. If notification support is lost or insufficient, procward SHALL continue observation at the existing conservative polling cadence rather than relying on a slower timer alone.

#### Scenario: Idle workload becomes active

- **WHEN** a previously observed process starts several short-lived children between scheduled scans
- **THEN** a delivered hint schedules prompt reconciliation of actual process identities, without assuming one notification per child or claiming every child must be observed

#### Scenario: Quiet workload or degraded notification source

- **WHEN** no hint arrives, the queue cannot be created, or a watch cannot reliably be maintained for a live target
- **THEN** periodic discovery remains bounded, degraded coverage falls back to conservative scanning, and the caller does not need any new privilege or option

### Requirement: Lifecycle evidence remains authoritative

A wakeup SHALL NOT authorize a signal, change the reported primary result, or prove task completion. Both observation roles SHALL preserve independent identity checks, known survivors and unresolved observations. The optimization SHALL preserve the `best-effort` scope, the control channel's completion rules, and the original cleanup deadline, including during takeover.

#### Scenario: Primary exits before retained descendants

- **WHEN** a primary-exit hint arrives while retained descendants remain or an identity is unresolved
- **THEN** the primary result remains distinct from cleanup and the controller does not receive confirmed completion until the existing final reconciliation, reaping and scope checks succeed and the transport closes

#### Scenario: Observer or controller is lost

- **WHEN** cancellation, owner loss or observer loss starts cleanup
- **THEN** cleanup proceeds using the surviving role's validated inventory and original deadline; missing evidence or a surviving target is not reported as successful cleanup
