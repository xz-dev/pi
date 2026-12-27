# Android /proc fallback and static musl builds

## Why
Android kernels (and minimal Linux kernels built without `CONFIG_PROC_CHILDREN`) lack
`/proc/thread-self/children` and `/proc/<pid>/task/<tid>/children`. Static musl helpers
built with `rust-lld` allow `procward` to run without a dynamic loader in `adb shell`,
Termux, and native Android apps (such as `xz-dev/pi`).

## What changed
- Ported the `/proc/<pid>/stat` parent-PID scan fallback from `xz-dev/pi` (`c3d4eb1e2f`)
  into `src/linux_inventory.rs` when `children` files return `NotFound` while the task
  directory still exists, skipping vanished entries and `PermissionDenied`.
- Added `.github/scripts/build-android.py` to build and verify static ELF musl binaries
  for `android-arm64`, `android-arm`, `android-x64`, and `android-x86`.
- Added the build-only `android-static` matrix job in `.github/workflows/ci.yml` without
  expanding the 12 VM-tested release targets in `release.yml`.
- Updated `README.md`, `docs/platforms.md`, `docs/ci-release.md`, and both agent skills.
