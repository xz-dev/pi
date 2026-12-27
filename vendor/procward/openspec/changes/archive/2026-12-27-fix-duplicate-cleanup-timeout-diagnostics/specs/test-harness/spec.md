## ADDED Requirements

### Requirement: Regress delayed cleanup reporting end to end

The Unix regression suite SHALL drive a real `procward run` with a known denied survivor through cleanup expiry. It SHALL force late confirmation of a completed diagnostic write, prove that the fault was reached, and check both the exact count of complete timeout lines and the CLI outcome. The test SHALL NOT rely on slow hardware, reruns, a mock writer, or a fixed sleep to infer readiness. Fault controls SHALL be confined to tests and SHALL NOT be enabled by any input to a shipped binary.

#### Scenario: Delay only the confirmation of an actual write
- **WHEN** the fixture confirms the privileged descendant is ready, releases the primary and withholds acknowledgement of the successful timeout write past the writer's normal wait bound
- **THEN** a passing run requires exactly one complete procward timeout line, exit 125, the expected denied survivor and termination of the signalable descendants
- **AND** absent fault evidence, a missing line, duplicate lines, an unexpected survivor or harness rescue cannot count as a pass

#### Scenario: Separate late acknowledgement from overall delay
- **WHEN** the same case runs with prompt confirmation or an equivalent delay after confirmation
- **THEN** the same stderr, exit and survivor assertions hold without increasing the configured cleanup deadline

#### Scenario: Distinguish output paths and cleanup backends
- **WHEN** Linux runs the case with a regular file and with a pipe that requires the threaded fallback
- **THEN** each delayed case proves it exercised the intended path rather than borrowing a pass from a direct pipe write
- **AND** a directly writable nonblocking pipe remains a single-line control, and successful workload-group cleanup is not counted as a timeout reproduction
