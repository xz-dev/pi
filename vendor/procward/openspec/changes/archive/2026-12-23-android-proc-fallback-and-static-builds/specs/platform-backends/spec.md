## ADDED Requirements

### Requirement: Fall back to /proc stat scanning without CONFIG_PROC_CHILDREN
When `/proc/thread-self/children` or `/proc/<pid>/task/<tid>/children` returns `NotFound` while the task directory still exists, the Linux inventory SHALL scan `/proc/<pid>/stat` for matching parent PIDs and skip vanished or `PermissionDenied` entries.

#### Scenario: Kernel omits CONFIG_PROC_CHILDREN
- **WHEN** reading a task's `children` file returns `NotFound` and the task directory exists
- **THEN** child discovery and descendant edge lookup fall back to scanning `/proc/<pid>/stat`

#### Scenario: Unreadable unrelated process stat
- **WHEN** scanning `/proc/<pid>/stat` encounters `PermissionDenied` or a vanished PID
- **THEN** the scan skips that entry without aborting discovery
