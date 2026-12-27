## ADDED Requirements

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
