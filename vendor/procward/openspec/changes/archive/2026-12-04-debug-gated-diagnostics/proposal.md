## Why

On Linux without writable cgroup v2 delegation, an ordinary successful `procward run` can put a backend-selection notice on the wrapped command's stderr. Callers should not need `--quiet` to get clean output, but operators still need to distinguish an expected fallback from a descendant that could not be cleaned up.

## What Changes

- **BREAKING** (stderr only): make backend fallback and reduced-observation notices silent by default. Enable them across platforms with the existing `PROCWARD_DEBUG=1` environment setting; do not add a CLI flag.
- **BREAKING** (stderr only): keep `--quiet` valid, but give it a narrower purpose than muting all diagnostics: suppress nonfatal cleanup warnings about survivors, stopped processes and leftover resources. These warnings remain visible by default. With both controls, show debug notices but not cleanup warnings.
- Keep fatal diagnostics eligible for stderr in every mode. Do not filter the payload's output, change exit status or change how procward performs or confirms cleanup.

## Capabilities

### New Capabilities

- `diagnostic-visibility`: Which procward runtime messages are eligible for stderr in normal, debug and quiet invocations, including their combination.

### Modified Capabilities

None.

## Impact

Affects CLI help, platform diagnostic call sites, internal helpers that issue warnings, stderr-sensitive tests, integration guidance and platform documentation. Consumers matching the old fallback line must opt into debug; callers using `--quiet` just for clean startup should omit it to keep cleanup warnings. No dependency, task protocol or backend change. The active `extract-procward-core` draft still describes an unconditional Linux notice; its wording must be reconciled before both changes are archived.
