# reproducible-release-builds Specification

## Purpose

Allow maintainers to verify that independent builds reproduce the bytes of every downloadable procward platform archive before publishing a stable release.

## Requirements

### Requirement: Reproduce every platform archive from matched inputs

Independent release builds of the same source with matching declared build inputs SHALL produce byte-identical ordinary and debug ZIPs for all 12 supported release targets and a byte-identical `SHA256SUMS`. The declaration SHALL identify the effective toolchains, builders and relevant packaging inputs per target so that a change in those inputs can be distinguished from a byte mismatch. Archives SHALL retain their existing filenames, required payloads and usable debug symbols.

#### Scenario: Independent builders use matched inputs

- **WHEN** two clean builds use the same source commit and matching declared build inputs without reusing built binaries or packages
- **THEN** all 24 complete ZIP files and `SHA256SUMS` match byte for byte, including Windows executables and PDBs and macOS dSYM files embedded in debug packages

#### Scenario: Only archive or debug metadata changes

- **WHEN** two archives have the same program code but differ in their ZIP bytes or an embedded debug file
- **THEN** the comparison reports a mismatch rather than treating equal program code or filenames as acceptance

### Requirement: Require independent reproduction evidence before tagging

Before pushing a stable release tag, the release procedure SHALL verify two distinct, successful, non-publishing runs covering the full release matrix at the exact candidate source commit. The evidence SHALL identify both runs and attempts, the declared build inputs, and the accepted manifest and archive digests. It SHALL report affected targets or missing evidence and SHALL reject incomplete coverage, input drift, duplicate build evidence, or a byte mismatch. Ordinary push and pull-request CI SHALL NOT acquire an additional full build matrix for this check.

#### Scenario: Both non-publishing builds pass and agree

- **WHEN** two qualifying runs at the same reviewed candidate commit pass the existing release checks, have matching declared inputs, and produce identical complete outputs
- **THEN** the candidate has reproducibility evidence for the stable tag, subject to the existing release gates

#### Scenario: Evidence does not establish two matching builds

- **WHEN** evidence is missing, reused, from an unsuccessful run or a different source, or contains unequal inputs or outputs
- **THEN** reproducibility verification fails before tagging and identifies the discrepancy; a different runner or toolchain is not silently treated as a match

### Requirement: Publish only bytes that match the accepted rebuilds

The tag-triggered workflow SHALL validate the pre-tag evidence against its tagged source and SHALL verify that the rebuilt archive set, manifest and declared inputs match the accepted evidence before signing or publishing any assets. A mismatch or unavailable evidence SHALL stop publication. Existing stable-tag authorization, platform fixture gates, source-pinned attestations and immutable-release verification SHALL remain required independently of the reproducibility check.

#### Scenario: The tag rebuild reproduces the accepted bytes

- **WHEN** the formal rebuild uses the same tagged source and declared inputs and matches the accepted manifest and all archive digests
- **THEN** the existing signing and publication steps may proceed for those exact rebuilt assets, subject to all existing gates

#### Scenario: A hosted builder changes after the rehearsal

- **WHEN** the formal build has different declared inputs, different bytes, or cannot validate the evidence bound to the tag
- **THEN** the workflow neither signs nor publishes that candidate's release assets, and reports the failed comparison
