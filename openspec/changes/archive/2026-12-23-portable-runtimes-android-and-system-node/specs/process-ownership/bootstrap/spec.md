## ADDED Requirements

### Requirement: Queued READY pipe read and `/proc` child scan fallback

On Linux and Android, when the Unix lifecycle pipe is non-blocking (`O_NONBLOCK` confirmed via `/proc/self/fdinfo/<fd>`), Pi SHALL read an already-queued `READY` record directly without waiting for observer worker startup. When the running kernel omits `CONFIG_PROC_CHILDREN`, `procward` SHALL inventory child processes by scanning `/proc`.

#### Scenario: Slow worker startup does not time out an already-queued READY record

- **GIVEN** `procward` has already written a valid `READY` record to the non-blocking lifecycle pipe
- **WHEN** observer worker creation is delayed on a loaded host or Android emulator
- **THEN** Pi consumes the queued `READY` record directly and completes bootstrap without a false timeout
