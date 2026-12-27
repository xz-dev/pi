## Why

The `v0.4.1` dry run and tagged release used the same commit (`233e9cc`) but none of their 24 ZIPs matched. All 20 Linux, FreeBSD, and macOS ZIPs matched after masking archive timestamps. On Windows, the four executables also differed in PE/debug timestamps and CodeView GUIDs; the two debug PDBs differed as well. The published assets passed checksum and provenance verification, but those checks show what was released, not whether an independent rebuild produces the same bytes.

## What Changes

- Produce byte-identical ordinary and debug ZIPs for all 12 current release targets, including Windows PDBs and macOS dSYMs, when the same source and declared build inputs are used. Include `SHA256SUMS` in the byte comparison.
- Require two independent, non-publishing full-matrix builds of the exact candidate before pushing a stable tag. Record the two runs, their build inputs, and the compared output hashes. Missing evidence, input drift, or any byte mismatch blocks promotion.
- Require the existing tag-triggered rebuild to match the accepted candidate before signing or publishing. Keep the ordinary push/PR matrix unchanged; do not add a second build there.
- Leave archive names, contents, debug symbols, platform fixtures, release provenance, and immutable publication intact. This does not make Cargo registry archives, attestation envelopes, or GitHub-generated source archives part of the reproducibility claim; it does not change `v0.4.1` or any past release.

## Capabilities

### New Capabilities

- `reproducible-release-builds`: Deterministic release ZIPs, documented build inputs, and byte-level pre-tag and publication gates.

### Modified Capabilities

None.

## Impact

- Release build and packaging scripts, the release workflow, verification tests, and release/development documentation. Reuse the existing target matrix and non-publishing build path.
- Release preparation costs two independent builds per candidate, not per development event. A builder image or toolchain change may require a fresh pair of builds. Existing fixture safety boundaries and release permissions remain in effect; this change grants no new publication authority.
