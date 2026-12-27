## ADDED Requirements

### Requirement: Verify Android static musl builds separately from release targets
CI SHALL cross-build and statically verify `android-arm64`, `android-arm`, `android-x64`, and `android-x86` musl binaries using `.github/scripts/build-android.py`, labelling the job build-only without claiming Android runtime test coverage or adding untested targets to release publication.

#### Scenario: Android static build job runs in CI
- **WHEN** CI runs the `android-static` matrix
- **THEN** each binary is verified as a static ELF matching its expected class and `e_machine` with no `INTERP` or `NEEDED`
