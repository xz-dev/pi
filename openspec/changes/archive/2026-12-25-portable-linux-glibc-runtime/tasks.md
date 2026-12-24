# Tasks

- [x] Generalize `native/node-launcher` `PT_INTERP` relocation for both musl and glibc loaders with unit tests.
- [x] Add `scripts/lib/glibc-portable-runtime.mjs` pinning immutable Debian 13 (`trixie`) snapshot `.deb` packages with SHA-256 verification and strict `strip` -> `DT_RPATH` -> `reserveInterpreterSpace` patch ordering.
- [x] Compile Linux `pi-node-launcher` and `procward` as static musl ELF binaries without altering `target.cargoTarget`.
- [x] Bundle LGPL-2.1+, GPL-3.0 + GCC Runtime Library Exception 3.1 (glibc and musl), and MIT/X11 notices inside extracted runtimes and release-level `THIRD_PARTY_NOTICES.md`.
- [x] Wire Alpine 3.25.1 (bare and `gcompat`) and glibc `nsswitch.conf` acceptance checks into `publish-github-release.yml` via `scripts/smoke-glibc-portable.mjs`.
- [x] Verify `linux-x64-gnu-modern` and its `system-node` variant on pure Alpine 3.25.1 (bare & `gcompat`) and Debian 13 (`compat`/`systemd` `nsswitch.conf`).
- [ ] Run native `linux-arm64-gnu` runtime acceptance on ARM64 CI runner (`not_run` locally; static ELF closure verified).
