# official-node-distribution Specification

## Purpose

Deliver `xz-dev/pi` as an isolated, cross-platform single-file distribution powered by an independently built, long-term reusable official Node.js runtime, maintaining signed upgrade and rollback compatibility with schema 7 `packaging: "binary"` releases.

## Requirements

### Requirement: Independently built and long-term reusable Node.js runtime

Pi releases SHALL bundle a pinned official Node.js runtime built independently of Pi versions and reused across releases, preferring official `nodejs.org` builds and allowing official-source builds only for `linux-arm64-musl`, `freebsd-x64`, and `freebsd-arm64`.

#### Scenario: Upgrading Pi reuses the extracted Node runtime

- **GIVEN** a user has run Pi release A whose single-file launcher extracted `runtime/<runtime-sha256>/`
- **WHEN** the user upgrades to Pi release B sharing the same Node.js runtime SHA-256
- **THEN** the launcher verifies and reuses `runtime/<runtime-sha256>/` without re-extracting Node.js
- **AND** extracts only the new `app/<app-sha256>/` directory

### Requirement: Default runtime isolation

The launcher and `node-runtime.mjs` SHALL strip ambient `NODE_OPTIONS`, `NODE_PATH`, `NODE_COMPILE_CACHE`, `NODE_DISABLE_COMPILE_CACHE`, `NODE_COMPILE_CACHE_PORTABLE`, `NODE_ICU_DATA`, and `PI_PACKAGE_DIR` before Node loads Pi, enforce `--no-global-search-paths`, and never implicitly mix a system Node toolchain into the host or extensions by default.

#### Scenario: Ambient NODE_OPTIONS preload does not affect Pi host or extensions

- **GIVEN** `NODE_OPTIONS="--require /nonexistent/preload.cjs"` is set in the caller's environment
- **WHEN** the user runs `pi --version` or loads extensions
- **THEN** Pi starts cleanly using its private Node runtime without loading the ambient preload

### Requirement: Shell restoration and explicit system runtime opt-out

Ordinary Agent Shell commands SHALL receive the caller's restored Node environment without internal launcher variables, and `extensionNodeToolchain: "system"` SHALL remain available when intentionally selected.

#### Scenario: Ordinary Agent Shell sees restored caller NODE_OPTIONS

- **GIVEN** the caller invoked Pi with an ambient `NODE_OPTIONS` value
- **WHEN** Pi executes an ordinary Agent Shell tool call
- **THEN** the shell receives the caller's original `NODE_OPTIONS` without `PI_LAUNCHER_EXECUTABLE` or `PI_PRIVATE_NODE_RUNTIME_DIR`

### Requirement: Schema 7 single-file ZIP upgrade and rollback compatibility

Each target release asset SHALL remain a single-file executable inside `pi-<target>.zip` matching `release-manifest.json` schema 7 `packaging: "binary"`, and `pi update` SHALL replace the outer launcher executable (`PI_LAUNCHER_EXECUTABLE`) rather than the cached `node` binary.

#### Scenario: Signed upgrade from 520 and rollback

- **GIVEN** an installed `xz-v1.10.0-xz.520.1.ga499f530` binary
- **WHEN** the user upgrades to the Node single-file release and optionally rolls back to 520
- **THEN** both transitions verify manifest schema 7, SHA-256, and attestation subjects and atomically swap the outer `pi` executable
