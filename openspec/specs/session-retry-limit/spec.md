# session-retry-limit Specification

## Purpose

Allow each Pi session to set its own automatic retry limit, while keeping the invocation flag and distribution retry defaults in a defined precedence and preserving existing recovery boundaries.

## Requirements

### Requirement: Session-local automatic retry limit
Pi SHALL apply the invocation's `--forever-retry` flag before a session override and use `retry.maxRetries` when neither is active. The initial request SHALL NOT count as a retry.

#### Scenario: A transient outage exceeds the configured limit
- **WHEN** the limit is nine and ten consecutive transient failures precede a success
- **THEN** the unmodified session stops after ten requests, while `--forever-retry` permits the eleventh request without an extension
- **AND** unlimited `auto_retry_start` events report `maxAttempts` as `"forever"`

#### Scenario: An extension changes or clears a limit
- **WHEN** an extension calls `ctx.setRetryLimit()` with a non-negative safe integer, `"forever"` or `undefined`
- **THEN** Pi applies that retry count, removes the cap or clears the override respectively without writing settings or changing another session
- **AND** zero prevents ordinary automatic retries, and reload discards the previous override

#### Scenario: Invalid input
- **WHEN** an extension supplies an invalid limit
- **THEN** Pi throws a RangeError without changing the previous limit

### Requirement: Preserve existing recovery boundaries
The session limit SHALL affect only ordinary automatic retries. Eligibility previews and scheduling SHALL use the same effective policy.

#### Scenario: Automatic recovery is disabled or inappropriate
- **WHEN** the ordinary retry policy is disabled or an error is non-retryable
- **THEN** an unlimited count does not schedule an ordinary retry

#### Scenario: Cancellation during backoff
- **WHEN** the user cancels a pending unlimited retry
- **THEN** Pi ends the wait without starting a new request

#### Scenario: WebSocket recovery
- **WHEN** a dedicated transport recovery plan applies
- **THEN** Pi retains the transport plan's own budget and delay independently of the session override
