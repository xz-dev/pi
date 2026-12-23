## ADDED Requirements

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
