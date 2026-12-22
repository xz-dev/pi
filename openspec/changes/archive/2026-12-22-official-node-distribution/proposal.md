# Change: Official Node.js Distribution and Single-File Launcher

## Why

Bundling Pi as a Bun single-file executable couples Pi's runtime and extension compatibility to Bun's embedded runtime and grows standalone binaries near the 160 MiB asset ceiling. Shipping an isolated, official Node.js runtime with a single-file launcher preserves schema 7 `packaging: "binary"` upgrade/rollback compatibility with `xz-v1.10.0-xz.520.1.ga499f530` while keeping Node.js built independently and reused long-term across Pi releases.

## What Changes

- Ship a private official Node.js v26.15.1 runtime (`nodejs.org` builds for 11 of 14 targets; official source builds for `linux-arm64-musl`, `freebsd-x64`, `freebsd-arm64`) reused long-term rather than rebuilt per Pi release.
- Package each release target as a single-file Rust launcher (`native/node-launcher`) that verifies and caches `runtime/<sha256>/` and `app/<sha256>/` separately in the user's platform data directory.
- Isolate host and extension processes from ambient `NODE_OPTIONS`, `NODE_PATH`, `NODE_COMPILE_CACHE`, and system Node toolchains by default, while preserving `extensionNodeToolchain: "system"` and restoring user Node settings for ordinary Agent Shell commands.
- Precompile extensions during startup auto-install, installation, updates, and dependency changes, and consolidate cross-tool TUI preview folding by wrapped visual rows.
- Migrate the downstream fork license to `AGPL-3.0-only` while retaining upstream MIT/BSD notices and required README disclosures.

## Impact

- Affected specs: `official-node-distribution` (new), `extension-startup`, `extension-node-toolchain`, `tui-input-presentation`
- Affected code: `native/node-launcher/`, `packages/coding-agent/node-runtime.mjs`, `packages/coding-agent/src/core/private-node-env.ts`, `packages/coding-agent/src/core/extension-node-fallback-env.ts`, `packages/coding-agent/src/config.ts`, `packages/coding-agent/src/utils/xz-release-update.ts`, `scripts/build-node-single-file.mjs`, `scripts/lib/node-runtimes.mjs`, `scripts/build-binaries.sh`, `.github/workflows/publish-github-release.yml`
