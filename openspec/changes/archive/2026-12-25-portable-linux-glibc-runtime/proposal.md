# Portable Linux glibc Runtime

## Why

Official `nodejs.org` Linux `linux-*-gnu` builds dynamically link against the host loader (`/lib64/ld-linux-x86-64.so.2` or `/lib/ld-linux-aarch64.so.1`), glibc, and GCC runtime libraries, and `pi-node-launcher` / `procward` were dynamically linked against glibc. On musl distributions (such as Alpine) or older glibc hosts they fail to start. At the same time, `linux-*-musl` variants remain in the release matrix.

## What Changes

- Make `linux-*-gnu` single-file runtimes self-contained by bundling pinned immutable `snapshot.debian.org` Debian 13 (`trixie`) packages (`libc6` `2.41-12+deb13u6`, `libstdc++6` / `libgcc-s1` / `libatomic1` `14.2.0-19`, `libxcb1` `1.17.0-2+b1`, `libxau6` `1:1.0.11-1`, `libxdmcp6` `1:1.1.5-1`) with SHA-256 verification via `scripts/lib/glibc-portable-runtime.mjs`.
- Patch `bin/node` in strict order: `strip --strip-all` -> `patchelf --force-rpath --set-rpath '$ORIGIN/../lib'` (mandatory `DT_RPATH`, not `DT_RUNPATH`, so `dlopen()`ed `libnss_compat.so.2` and `libxcb.so.1` resolve bundled libraries and beat `LD_LIBRARY_PATH`) -> `reserveInterpreterSpace(4096)`.
- Generalize `native/node-launcher` loader relocation from musl-only to cover `ld-musl-x86_64.so.1`, `ld-musl-aarch64.so.1`, `ld-linux-x86-64.so.2`, and `ld-linux-aarch64.so.1`.
- Build Linux `pi-node-launcher` and `procward` helpers as static musl ELF binaries (`x86_64-unknown-linux-musl` / `aarch64-unknown-linux-musl`, `-C target-feature=+crt-static -C linker=rust-lld`, verified to have no `PT_INTERP`), keeping `cargoTarget` unchanged and making both bundled and `system-node` variants portable across glibc and musl hosts.
- Keep `linux-*-musl` in the release matrix and bundle GPL-3.0 + GCC Runtime Library Exception 3.1 notices for both portable glibc and portable musl runtimes, plus LGPL-2.1+ (glibc, replaceable `.so` files, source archive pointer) and MIT/X11 (`libxcb`/`libXau`/`libXdmcp`) notices.
- Add Alpine 3.25.1 (with and without `gcompat`) and glibc `compat`/`systemd` `nsswitch.conf` acceptance checks in `publish-github-release.yml` via `scripts/smoke-glibc-portable.mjs`.

## Capabilities

### Modified Capabilities

- `official-node-distribution`: Add portable Linux glibc runtime requirements, static musl Linux launcher and `procward` requirements, and third-party license notice requirements while keeping `linux-*-musl` in the matrix.
