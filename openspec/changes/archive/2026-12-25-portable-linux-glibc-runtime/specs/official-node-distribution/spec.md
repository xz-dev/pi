## ADDED Requirements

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

### Requirement: Portable Linux runtime third-party notices

Portable Linux runtimes SHALL bundle complete third-party license texts and package provenance under `runtime/THIRD_PARTY_NOTICES/` and record them in release-level `THIRD_PARTY_NOTICES.md`: LGPL-2.1+ with replaceability and source archive pointers for glibc, GPL-3.0 + GCC Runtime Library Exception 3.1 for both glibc and musl GCC runtime libraries, and MIT/X11 notices for `libxcb`, `libXau`, and `libXdmcp`.

#### Scenario: Extracted portable runtime includes required notices

- **WHEN** `makeGlibcRuntimePortable` or `makeMuslRuntimePortable` prepares a Linux runtime
- **THEN** `THIRD_PARTY_NOTICES/portable-glibc/` or `THIRD_PARTY_NOTICES/portable-musl/` contains the corresponding license texts and `NOTICE.md`
