# Portable Runtimes, Android 4-Arch, System-Node Variant, and Procward Resilience

## Summary

Align the `official-node-distribution` and `process-ownership/bootstrap` specifications with the implemented distribution targets and runtime behavior:
- Official `nodejs.org` builds where available, `unofficial-builds.nodejs.org` for `linux-arm64-musl`, and portable Alpine musl loader/library bundling for both Linux musl targets.
- Official `pkg.freebsd.org` runtime assembly for `freebsd-x64` and `freebsd-arm64` with bundled shared libraries, relative `npm` symlinks, ICU data for `npm`/`npx`/`corepack`, and cross-built X11 clipboard helpers with bundled `libxcb`/`libXau`/`libXdmcp`.
- Android 4-arch (`android-arm64`, `android-arm`, `android-x64`, `android-x86`) runtime assembly from Termux packages (Node.js 26.15.1, `libsqlite3.so`, `libicudata.so.79`, OpenSSL config/CA roots), pinned registry `corepack`, and static musl `procward` helpers cross-built from `vendor/procward` with `rust-lld`.
- Combined packaging and testing of the `system-node` variant (`pi-<target>-system-node.zip`) alongside the bundled variant in the same run for every OS/CPU target.
- Direct reading of already-queued `READY` records on non-blocking Unix lifecycle pipes and `/proc` child-inventory fallback when `CONFIG_PROC_CHILDREN` is absent.
