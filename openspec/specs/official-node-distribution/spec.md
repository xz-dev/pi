# official-node-distribution Specification

## Purpose

Deliver `xz-dev/pi` as an isolated, cross-platform single-file distribution powered by an independently built, long-term reusable official Node.js runtime, maintaining signed upgrade and rollback compatibility with schema 7 `packaging: "binary"` releases.

## Requirements

### Requirement: Independently built and long-term reusable Node.js runtime

Pi releases SHALL bundle a pinned official Node.js runtime built independently of Pi versions and reused across releases, preferring official `nodejs.org` builds, allowing `unofficial-builds.nodejs.org` with portable Alpine musl libs for `linux-arm64-musl`, `pkg.freebsd.org` packages for FreeBSD, and Termux packages for Android.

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

### Requirement: Portable Linux musl runtimes

Linux musl targets SHALL bundle pinned Alpine musl loader and C++ runtime libraries (`linux-arm64-musl` from `unofficial-builds.nodejs.org`, `linux-x64-musl` from `nodejs.org`) so the single-file launcher runs portably on glibc hosts.

#### Scenario: musl target bundles loader and runtime libraries

- **WHEN** `scripts/build-node-single-file.mjs` packages a Linux musl target
- **THEN** it invokes `scripts/lib/musl-portable-runtime.mjs` to bundle `ld-musl-<arch>.so.1` and runtime libraries with reserved `PT_INTERP` space

### Requirement: FreeBSD pkg runtime and bundled X11 clipboard helper

FreeBSD targets (`freebsd-x64`, `freebsd-arm64`) SHALL assemble their Node.js runtime from `pkg.freebsd.org`, bundling ports shared libraries, relative `npm` symlinks, ICU data for `npm`/`npx`/`corepack`, and X11 clipboard libraries (`libxcb`, `libXau`, `libXdmcp`).

#### Scenario: FreeBSD runtime wires bundled ICU data for package tools

- **WHEN** a FreeBSD package invokes `npm`, `npx`, or `corepack`
- **THEN** the bundled ICU data is passed without requiring system `pkg install`

### Requirement: Android 4-arch Termux runtimes with static musl procward

Android targets (`android-arm64`, `android-arm`, `android-x64`, `android-x86`) SHALL assemble their Node.js 26.15.1 runtime from pinned Termux packages with bundled shared libraries, OpenSSL config/CA roots, pinned registry `corepack`, and a static musl `procward` helper.

#### Scenario: Android target packaging builds a matching static procward helper

- **WHEN** `scripts/build-node-single-file.mjs` packages an Android target without `--procward-dir`
- **THEN** `scripts/lib/android-procward.mjs` compiles a static musl ELF `procward` helper from `vendor/procward` using `rust-lld` and stages it with its license

### Requirement: Combined system-node variant packaging

Every OS/CPU target packaging run SHALL emit `pi-<target>-system-node.zip` from the same staged app tree as the bundled executable, containing no bundled Node.js runtime, selecting the first `node` on `PATH`, checking supported engines `^22.22.2 || ^24.15.0 || >=26.0.0`, and exiting with status 127 when `node` is not found on `PATH`.

#### Scenario: system-node variant without Node on PATH

- **GIVEN** an extracted `pi-<target>-system-node.zip`
- **WHEN** `PATH` contains no `node` executable
- **THEN** launching `pi` exits with status 127 and prints a message stating that Node.js was not found on `PATH`

### Requirement: Portable Linux glibc runtimes

Linux `linux-*-gnu` targets SHALL bundle pinned immutable Debian 13 (`trixie`) glibc 2.41, GCC runtime, `libnss_compat`, and XCB libraries with SHA-256 verification so official Node.js v26.15.1 builds run on musl and older glibc hosts while keeping `linux-*-musl` in the release matrix.

#### Scenario: glibc target enforces DT_RPATH and strict patch order

- **WHEN** `scripts/build-node-single-file.mjs` packages a Linux `gnu` target
- **THEN** `scripts/lib/glibc-portable-runtime.mjs` patches `bin/node` in strict order (`strip` -> `patchelf --force-rpath --set-rpath '$ORIGIN/../lib'` -> `reserveInterpreterSpace(4096)`)
- **AND** `bin/node` carries `DT_RPATH` without `DT_RUNPATH` so `dlopen()`ed NSS and X11 modules resolve bundled libraries without setting `LD_LIBRARY_PATH`

### Requirement: Static musl Linux launcher and procward helpers

On Linux targets (`linux-*-gnu` and `linux-*-musl`), both `pi-node-launcher` and `procward` SHALL be compiled as static musl ELF binaries without changing `target.cargoTarget`, and `scripts/build-binaries.sh` SHALL reject any Linux `procward` binary containing `PT_INTERP`.

#### Scenario: Linux gnu executable boots on pure Alpine without gcompat

- **GIVEN** an Alpine 3.25.1 environment without `/lib64/ld-linux-x86-64.so.2` or `gcompat`
- **WHEN** a user runs `pi-linux-x64-gnu-modern` with default process ownership enabled
- **THEN** the static musl launcher relocates `bin/node` `PT_INTERP` to the bundled glibc loader without setting `LD_LIBRARY_PATH`
- **AND** `pi --version`, `pi --help`, and the static musl `procward` helper execute cleanly

### Requirement: Relocate the Linux interpreter before publishing the runtime

For bundled Linux glibc and musl runtimes, the launcher SHALL verify the archive SHA-256 before rewriting `bin/node` in private staging. It SHALL write the final absolute loader path to `PT_INTERP` and close the writable file before creating `.ready` and publishing the directory by rename. It SHALL NOT modify a published executable in place.

#### Scenario: Concurrent cold starts

- **WHEN** multiple launchers extract the same portable runtime into an empty cache
- **THEN** each sees a fully relocated executable at publication, without a second copy of `bin/node` for relocation
- **AND** no launcher executes a staging path or fails with `ETXTBSY`

#### Scenario: Verification or relocation fails

- **WHEN** the archive digest is wrong or the final loader path does not fit the interpreter slot
- **THEN** the launcher fails without publishing the staged runtime

#### Scenario: Repair a previously published cache

- **WHEN** a cached executable still refers to a different interpreter path
- **THEN** the launcher rechecks the path under the relocation lock and atomically replaces the executable only if necessary
- **AND** concurrent users of the old executable can continue without `ETXTBSY`

### Requirement: Portable Linux runtime third-party notices

Portable Linux runtimes SHALL bundle complete third-party license texts and package provenance under `runtime/THIRD_PARTY_NOTICES/` and record them in release-level `THIRD_PARTY_NOTICES.md`: LGPL-2.1+ with replaceability and source archive pointers for glibc, GPL-3.0 + GCC Runtime Library Exception 3.1 for both glibc and musl GCC runtime libraries, and MIT/X11 notices for `libxcb`, `libXau`, and `libXdmcp`.

#### Scenario: Extracted portable runtime includes required notices

- **WHEN** `makeGlibcRuntimePortable` or `makeMuslRuntimePortable` prepares a Linux runtime
- **THEN** `THIRD_PARTY_NOTICES/portable-glibc/` or `THIRD_PARTY_NOTICES/portable-musl/` contains the corresponding license texts and `NOTICE.md`
