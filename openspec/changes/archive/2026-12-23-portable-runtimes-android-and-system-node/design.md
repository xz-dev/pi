# Design Notes

- Each distribution target keeps a single staged app tree; `scripts/build-node-single-file.mjs` emits both the bundled launcher and `pi-<target>-system-node.zip` via `scripts/lib/system-node-variant.mjs` in the same packaging run.
- `scripts/lib/android-procward.mjs` compiles static musl `procward` binaries with `rust-lld` and verifies the ELF magic header before staging.
- On Linux/Android, `consumeAndObserveUnixManagedContract` checks `O_NONBLOCK` via `/proc/self/fdinfo/<fd>` before synchronously reading an already-queued `READY` record, avoiding false startup timeouts when worker creation is slow.
- `procward` scans `/proc` when `CONFIG_PROC_CHILDREN` is unavailable on the running kernel.
