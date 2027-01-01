# Downstream changes

Complete reference for every patch branch integrated into this fork, grouped by topic. Each entry lists its use case, limits, and patch branch. For a short highlight list see the [README](../README.md#downstream-changes). For branch ownership and rebuild rules see [MAINTAIN.md](../MAINTAIN.md).

## Official Node.js distribution and single-file launcher

- Ships an isolated private Node.js runtime (v26.15.1) built independently and reused long-term across Pi releases, rather than rebuilding Node per Pi version.
- Uses official `nodejs.org` builds for Linux glibc/musl x64, Linux glibc arm64, macOS x64/arm64, and Windows x64/arm64; uses `unofficial-builds.nodejs.org` for `linux-arm64-musl`.
- Makes `linux-*-gnu` targets portable across musl (e.g. Alpine 3.25.1, with or without `gcompat`) and older glibc hosts by bundling pinned immutable `snapshot.debian.org` Debian 13 (`trixie`) glibc 2.41 (`2.41-12+deb13u6`, min kernel 3.2.0 x64 / 3.7.0 arm64), `libstdc++6`, `libgcc-s1`, `libatomic1`, `libnss_compat.so.2`, and `libxcb`/`libXau`/`libXdmcp` libraries (`scripts/lib/glibc-portable-runtime.mjs`). Sets `DT_RPATH` (`patchelf --force-rpath`) before reserving 4096-byte `PT_INTERP` space so `dlopen()`ed NSS and X11 native modules resolve bundled libraries without `LD_LIBRARY_PATH`; generalizes `pi-node-launcher` loader relocation to `ld-linux-x86-64.so.2` and `ld-linux-aarch64.so.1`; compiles both Linux `pi-node-launcher` and `procward` as static musl ELF binaries (making `system-node` variants portable across glibc/musl too). Note: on future glibc hosts newer than 2.41, host NSS modules such as `libnss_systemd` have a theoretical version-skew risk (tested on 2.41-on-2.41).
- Keeps `linux-*-musl` targets in the release matrix and bundles pinned Alpine musl loader/runtime libraries plus full GPL-3.0 + GCC Runtime Library Exception 3.1 notices (`scripts/lib/musl-portable-runtime.mjs`).
- Bundles full third-party license texts and replaceability/source pointers inside `runtime/THIRD_PARTY_NOTICES/` (`LGPL-2.1+` for glibc, `GPL-3.0-or-later WITH GCC-exception-3.1` for GCC runtime libs, `MIT/X11` for `libxcb`/`libXau`/`libXdmcp`) and includes them in release-level `THIRD_PARTY_NOTICES.md`.
- Assembles `freebsd-x64` and `freebsd-arm64` from official `pkg.freebsd.org` packages, bundling ports shared libraries, relative `npm` symlinks, ICU data for `npm`/`npx`/`corepack`, and a cross-built X11 clipboard helper with bundled `libxcb`/`libXau`/`libXdmcp` (`scripts/lib/freebsd-pkg-runtime.mjs`, `scripts/lib/freebsd-clipboard.mjs`).
- Assembles `android-arm64`, `android-arm`, `android-x64`, and `android-x86` from pinned Termux packages (Node.js 26.15.1, `libsqlite3.so`, `libicudata.so.79`, OpenSSL config and CA roots), pinned registry `corepack`, and static musl `procward` helpers cross-built from `vendor/procward` with `rust-lld` (`scripts/lib/android-termux-runtime.mjs`, `scripts/lib/android-procward.mjs`).
- Produces `pi-<target>-system-node.zip` in the same packaging run from the same staged app tree for every OS/CPU (`scripts/lib/system-node-variant.mjs`); it bundles no Node.js runtime, checks `^22.22.2 || ^24.15.0 || >=26.0.0` on `PATH`, and exits 127 when `node` is absent. The schema 7 manifest keeps its 14 canonical `bundles` unchanged for upgrade/rollback compatibility with `xz-v1.10.0-xz.520.1.ga499f530`, and records the companion assets under `companionAssets`: the 4 Android bundled targets as `pi-android-<arch>.zip` (single entry `pi`) and the `pi-<target>-system-node.zip` of every OS/CPU target (18). `aggregate-release-candidate` waits for `build-android` and collects the Android and system-node artifacts, so the immutable Release publishes and attests `40` subjects (36 ZIPs, manifest, acceptance record, notices, `SHA256SUMS`); full verification and publication refuse a manifest without these companions (Android device/emulator runtime acceptance remains separate from `ubuntu-24.04` builds).
- Single-file launcher (`pi-<target>.zip`, schema 7 `packaging: "binary"`) verifies and caches `runtime/<sha256>/` and `app/<sha256>/` separately in the user's platform data directory, preserving signed upgrade and rollback compatibility with `xz-v1.10.0-xz.520.1.ga499f530`.
- Isolates host and extension processes from ambient `NODE_OPTIONS`, `NODE_PATH`, `NODE_COMPILE_CACHE`, and system Node toolchains by default, while keeping `extensionNodeToolchain: "system"` and ordinary Agent Shell environment restoration working.
- Ships the fork's built host SDK packages inside the Node distribution as normal packages under `app/node_modules`, using the official names (`@earendil-works/pi-tui`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `typebox`, and their runtime dependencies). Child processes resolve those names from the distribution package root. `@earendil-works/pi-ai` and `@earendil-works/pi-ai/compat` resolve to the extension view. `@earendil-works/pi-agent-core/node` resolves to the root module. Packaging fails if a required host package does not resolve inside the distribution.
- Precompiles extensions during startup auto-install, installation, updates, and dependency changes, and folds TUI tool previews by wrapped visual rows (`patch/collapse-expanded-input`).
- Licensed under `AGPL-3.0-only` for this downstream fork, retaining upstream MIT/BSD notices.

## Distribution and self-update

The single-executable bundle, update verification, and packaging fixes. See the
[update guide](updating.md) for commands, mirrors, verification and backup handling.

- The bundled executable includes Node.js. Only the explicit `PI_BUILD_RUNTIME=bun` fallback uses the legacy embedded Bun runtime.
  - Use case: Run Pi by downloading and extracting one ZIP, on a machine with no JavaScript tooling.
  - [`patch/sigstore-pins`](https://github.com/xz-dev/pi/tree/patch/sigstore-pins) updates the verifier libraries without relaxing release proof checks.
  - Patch branch: [`patch/single-executable`](https://github.com/xz-dev/pi/tree/patch/single-executable)
- Resolve dynamic imports of `@earendil-works/pi-coding-agent` in standalone Bun extensions to the running Pi's embedded SDK. This covers extensions such as Fabric that defer SDK access until after registration.
  - Limits: Only this exact package name is mapped. Node/npm hosts and other package resolution are unchanged.
  - Patch branch: [`patch/bun-native-sdk-import`](https://github.com/xz-dev/pi/tree/patch/bun-native-sdk-import)
- Retry failed `pi update` operations up to three additional times, waiting 3, 6, and 12 seconds. Covers self-update, Git/npm extension updates and explicit model-catalog refresh without repeating completed sibling updates.
  - Use case: Recover from a transient TLS EOF or dropped connection without rerunning the command.
  - Limits: Four attempts maximum per failed operation; retries cannot repair permanent failures. Signature/checksum verification, pinned versions, rollback and final failure reports remain enforced.
  - Details: [Automatic update retries](updating.md#automatic-retries)
  - Patch branch: [`patch/single-executable`](https://github.com/xz-dev/pi/tree/patch/single-executable)
- Run the native FreeBSD amd64 and arm64 executables with CLI, TUI, extension loading, self-update, and cleanup of obsolete backup copies.
  - Use case: Use Pi on FreeBSD without a Linux compatibility layer or a separately installed JavaScript runtime.
  - Limits: FreeBSD 15.1 or newer. The arm64 ZIP is accepted in an emulated (QEMU TCG) guest because GitHub has no arm64 KVM host. Install `fd-find` and `ripgrep` for find/grep tools. X11 clipboard reads require `libxcb`; Wayland uses `wl-clipboard`, and SSH/headless copy uses OSC 52.
  - Patch branches: [`patch/freebsd-support`](https://github.com/xz-dev/pi/tree/patch/freebsd-support), [`patch/single-executable`](https://github.com/xz-dev/pi/tree/patch/single-executable)
- Keep the fork/pre-release changelog baseline, display, and version handling correct across downstream release cycles.
  - Use case: Keep downstream prerelease display and changelog lookup correct when package and release versions differ.
  - Patch branch: [`patch/single-executable`](https://github.com/xz-dev/pi/tree/patch/single-executable)
- Refuse `pi update --self` for channel-managed installations. A package manager marks its install by writing an empty `.<channel>.managed.lock` file next to the executable; `pi update --self` detects any `*.managed.lock` marker before any release lookup, refuses to replace the binary offline, and points the user at the owning channel.
  - Use case: Stop Scoop or a Gentoo ebuild install from fighting the package manager's own upgrades, while keeping the direct-download Release executable channel-neutral.
  - Patch branch: [`patch/single-executable`](https://github.com/xz-dev/pi/tree/patch/single-executable)
- Remove old executable backups with `pi update --clean`. Only regular files named exactly `pi-<distribution version>` (`.exe` on Windows) next to the running executable are deleted; the running executable, symlinks, directories, and other files are left alone, and files that cannot be deleted (for example a still-running backup on Windows) are kept and reported.
  - Use case: Free disk after several `pi update --self` cycles.
  - Patch branch: [`patch/single-executable`](https://github.com/xz-dev/pi/tree/patch/single-executable)
- Explicit `npmCommand` settings take precedence. The Node.js distribution and source/npm installations default to npm. Only the Bun-compiled fallback uses embedded Bun by default. It spawns the running Pi executable for package operations without needing `pi` on `PATH`.
  - Use case: Install a Git extension with runtime dependencies on a machine that only has Pi and Git. Managed npm updates retain version selectors and exact pins. If metadata lookup fails, Pi warns about possible downgrade and continues; successful queries still skip equal or older targets.
  - Limits: Official Bun 1.4.2 requires a project manifest for metadata queries. Registry configuration, lockfiles, dependency scripts, and native modules are not guaranteed to behave like npm; Pi does not broaden script trust or install native build tools automatically.
  - Details: [Package-manager selection](../packages/coding-agent/docs/packages.md#choose-a-source)
  - Patch branch: [`patch/single-executable`](https://github.com/xz-dev/pi/tree/patch/single-executable)

## Extension dependencies

**Available only in builds containing `patch/plugin-dependency-updates`; older binaries lack dependency refresh.** Existing package update notifications and commands also detect
and update floating runtime dependencies when the extension's npm version or Git
commit has not changed.

- Use case: Pick up an in-range library fix or eligible Git HEAD/named-branch change without waiting for the extension author to publish another version or commit.
- Commands: `pi update --extensions`, `pi update <source>` and `pi update --all`. Bare `pi update` remains self-only; the existing notification distinguishes package, dependency and combined updates without installing them automatically.
- Managers: npm/Bun cover direct and indirect registry dependencies and eligible Git HEAD/named branches in managed npm and Git-plugin roots, including Bun hoisted/isolated layouts. pnpm covers direct/indirect registry dependencies, but Git refresh is limited to direct, unaliased dependencies of Git-sourced extensions. Its default exotic-subdependency policy still blocks indirect Git, including managed npm-plugin paths; Pi does not disable it.
- Limits: Exact dependency versions, Git SHAs/tags, effective author locks and shared constraints remain enforced. Pi-generated installation locks may refresh. Dependency-only planning skips unsupported refs/native locks, unsafe or unknown graphs, workspace/override contexts and bundled/author-locked subtrees rather than downgrade another instance or advertise an impossible update. Local development directories, development dependencies and host-provided peers are not maintained. Restart Pi after updating.
- Bun-managed npm roots: one `pi update --extensions` records every selected npm package in `package.json` and, when a text `bun.lock` already exists, in that lock, even if the installed version is already current. The result line is `npm:<name> merged into the Bun-managed install`. A copy newer than the registry is left unchanged. If that `package.json` exists but is not valid JSON, the update rejects and does not rewrite the file.
- Reporting: npm and Git sources both print `<dep> (dependency of <source>) <from> -> <to>` for each refreshed direct dependency, so a Git-sourced extension whose generated `bun.lock` moved no longer reports `Packages are already up to date`.
- Details: [Extension dependencies](updating.md#extension-dependencies)
- Patch branch: [`patch/plugin-dependency-updates`](https://github.com/xz-dev/pi/tree/patch/plugin-dependency-updates)

## Distribution defaults

Ordinary fork defaults (terminal, retry word list, background compaction) come from the built-in JSON template. A user field replaces that field only. The template is not copied into `settings.json`.

The distribution package list is off until personal `settings.json` sets `enableBuiltinPackages` to `true`. Unset and `false` do not install, load, or update those packages, and they do not delete an existing cache. Project settings and the template cannot turn the list on. `disableBuiltinPackages` is not the switch. Explicit user or project packages still load. With the list on, `disabledPackages` skips matching distribution entries, and `pi remove` of a distribution-only package records that source so it is not installed again. An explicit install of the same identity replaces the distribution entry for that package and does not inherit its filters.

- Details: [spec](../openspec/specs/distribution-default-settings/spec.md)
- Patch branch: [`patch/distribution-default-settings`](https://github.com/xz-dev/pi/tree/patch/distribution-default-settings)

## Retry and recovery

Manual and automatic retry of interrupted work, plus transport-level recovery.

- Continue from the nearest protocol-safe conversation boundary with `/retry` or RPC `retry`, preserving superseded history as an append-only sibling branch, retaining completed tool results, and synthesizing explicit unknown-outcome errors only for missing results without replaying old tool calls. Trailing `model_change` entries, or those interleaved with extension `custom` state, do not move that boundary. Pi keeps those records and continues with the model selected now. A finished reply, or an interrupted reply that was already unsafe, stays rejected for the same reason. Selecting a non-message entry explicitly is still rejected.
  - Use case: Resume after Pi or its provider was interrupted, or after an extension records an unlock and selects the same or another model, without replaying completed tool calls or resending the prompt.
  - Details: [spec](../openspec/specs/session-retry-recovery/spec.md)
  - Patch branch: [`patch/manual-retry`](https://github.com/xz-dev/pi/tree/patch/manual-retry)
- Recover once on interactive cold startup, such as `pi -c` or `pi --session`, when an unfinished working run has a safe retryable conversation tail and no new input takes priority. `model_change` and extension `custom` entries appended on that same branch during shutdown or startup do not cancel the recovery or count as navigation. Closed runs and sessions without run records remain manual-only; older run records derive working flags from their state. An explicit abort stays manual: reopening does not auto-retry, and `/retry` still can. Pending recovery shows `This session will automatically run /retry shortly.`; otherwise idle retryable sessions show a dim `/retry` hint, clickable in fullscreen with `(click to run)`.
  - Use case: Continue interrupted work after Ctrl-D, including when a watchdog wrote an unlock and a model selection, or click the hint to retry manually without losing an editor draft.
  - Limits: Explicit user cancellation, natural completion, and output-limit endings do not auto-recover; in-process `/resume` does not trigger recovery. New input takes priority, including during authentication. Esc or Ctrl+C cancels pending recovery durably, and startup navigation cannot redirect it to another branch. Runtime error-retry limits and backoff are unchanged. Concurrent writers to one session file and exactly-once external tool effects are not guaranteed.
  - Details: [Interrupted work](../packages/coding-agent/docs/sessions.md#retry-interrupted-work)
  - Patch branch: [`patch/cold-start-retry`](https://github.com/xz-dev/pi/tree/patch/cold-start-retry)
- Keep input in the editor until interactive startup has bound the session and rendered its history. An early Enter shows `Session is still starting`; press Enter again after startup to submit `/retry` or an ordinary prompt. Custom editors receive the same submit handler.
  - Use case: Press `/retry` immediately after `pi -c` without losing the native Working indication when the resumed response streams.
  - Patch branch: [`patch/startup-submit-readiness`](https://github.com/xz-dev/pi/tree/patch/startup-submit-readiness)
- Recover Codex WebSocket transport after transient failures, then resume incremental context instead of leaving the session permanently on SSE.
  - `auto`: Make an initial WS attempt plus three fixed retries using Pi's global backoff (2, 4, and 8 seconds by default), even when ordinary retry is disabled. If these fail, use SSE with a fresh full global retry budget.
  - Recovery: After five minutes on SSE, the next real request starts one logical WS probe. Transport failure renews the cooldown; success sends full context once on a fresh socket, then later requests can use deltas again. Probes never run in the background.
  - Explicit `websocket` and `websocket-cached` never downgrade; they follow the global retry settings. Failed partial output is kept in history but omitted from automatic retry context.
  - Use case: Recover from a socket or proxy interruption without restarting Pi or repeatedly sending full context after WebSocket recovery.
  - Limits: Logical attempts may include existing bounded protocol repairs before output. SDK callers need a stable `sessionId` and an outer retry owner for the same policy; sessionless SDK calls retain their prior behavior.
  - Extensions can still inspect/reset session recovery state through `getOpenAICodexWebSocketDebugStatsLazy(sessionId)` and `resetOpenAICodexWebSocketDebugStatsLazy(sessionId?)` from `@earendil-works/pi-ai/compat` (or `pi-ai` in the extension runtime). Reset also clears counters; omitting the ID resets all sessions.
  - Details: [Network and retries](../packages/coding-agent/docs/settings.md#network-and-retries)
  - Patch branch: [`patch/codex-websocket-recovery`](https://github.com/xz-dev/pi/tree/patch/codex-websocket-recovery)
- Use cached WebSocket continuations for ordinary OpenAI Responses, including API-key authentication, Sign in with ChatGPT, and custom compatible endpoints.
  - `auto` tries WebSocket first for all `openai-responses` endpoints and uses the same bounded recovery and SSE cooldown policy as Codex. Unsupported proxies may incur connection attempts before fallback; choose `sse` to avoid them. Explicit WebSocket modes never silently downgrade.
  - Connections and continuation state are isolated by endpoint and authentication. Without an eligible [Response checkpoint](#response-checkpoints), a dropped connection is rebuilt with full local context, then subsequent successful requests can send only new input. Connection-local state alone does not preserve the old connection's server-side cache or guarantee prompt-cache hits.
  - Use case: Reduce repeated context uploads in tool loops while recovering from transient socket failures without restarting Pi.
  - Limits: New ChatGPT sign-in tokens use the public Responses endpoint, not the legacy Codex backend. Custom gateways must support the Responses WebSocket protocol; a Chat Completions-compatible endpoint alone is not sufficient.
  - Patch branch: [`patch/responses-websocket-transport`](https://github.com/xz-dev/pi/tree/patch/responses-websocket-transport)
- Use `--forever-retry` to keep retrying transient agent errors for the current run. Extensions can use `ctx.setRetryLimit()` to change or clear the limit for one session without writing settings.
  - Cancellation, disabled retries, non-retryable errors, backoff and separate transport budgets still apply.
  - Patch branch: [`patch/forever-retry`](https://github.com/xz-dev/pi/tree/patch/forever-retry)
- Allow `settings.retry.nonRetryableErrorPatterns` to fail-fast on gateway-specific terminal quota/limit error messages without expanding the built-in retry classifier.
  - Use case: Stop retrying when a gateway returns a known terminal quota or limit message.
  - Patch branch: [`patch/retry-non-retryable-patterns`](https://github.com/xz-dev/pi/tree/patch/retry-non-retryable-patterns)
- Send the full request instead of a cached OpenAI Codex Responses WebSocket continuation when the input delta is empty.
  - Use case: Retry an unchanged request without reusing a stale continuation that contains no new input.
  - Patch branch: [`patch/ws-cached-empty-delta`](https://github.com/xz-dev/pi/tree/patch/ws-cached-empty-delta)
- Show assistant provider errors immediately while Pi's global retry policy runs, without copying the same error into every unexecuted tool preview. Errors remain visible after a successful retry and transcript reconstruction; exhausted retries, non-retryable errors, and cancellation remain visible without pretending the previewed tools executed.
  - Use case: See why a Responses WebSocket request is retrying without seeing a separate false failure for each tool. Cancelling during retry backoff remains visible after transcript redraw or session resume; its saved display record never enters model context.
  - Limits: This changes interactive error presentation, not retry classification, attempt limits, backoff, transport fallback, or real tool execution results.
  - Patch branch: [`patch/retry-error-presentation`](https://github.com/xz-dev/pi/tree/patch/retry-error-presentation)
- [earendil-works/pi#6234](https://github.com/earendil-works/pi/issues/6234): make Esc abort recover from lifecycle hooks, extension hooks, provider setup, provider streams, or listener dispatch that never settle.
  - Use case: Recover control when Esc is pressed during a hook, provider setup, stream, or listener that does not settle.
  - Patch branch: [`patch/esc-abort`](https://github.com/xz-dev/pi/tree/patch/esc-abort)
- Extensions can subscribe to terminal input the focused UI did not consume (`ctx.ui.onUnconsumedTerminalInput`). A focused overlay receives the key first, including Escape that closes it. Only what that UI does not consume is delivered. This is interactive input, not a second abort path.
  - Use case: An extension reacts to a key that no overlay, editor, or selector took.
  - Patch branch: [`patch/tui-unconsumed-input`](https://github.com/xz-dev/pi/tree/patch/tui-unconsumed-input)

## Response checkpoints

Resume stored Responses state after a socket reconnect or session restart without replacing local conversation history.

- Use case: Send only new input after reconnecting or reopening a session when the endpoint still retains the verified response.
- Enable: Eligible cached transports default to `responseCheckpointMode: "always"` and an absent exclusion list behaves as `[]`. Use `responseCheckpointMode: "declared"` to require declared capability, or `responseCheckpointExclude: ["*"]` to opt out. See [settings](../packages/coding-agent/docs/settings.md#response-checkpoints).
- Compatibility: Use `auto` or `websocket-cached`. In `declared` mode, custom endpoints need verified persistent Responses support and `compat.supportsResponseCheckpoints: true`; generic OpenAI compatibility or a response ID is not proof. The default `always` policy can try without that declaration. SSE, uncached `websocket`, and unsupported Codex/ChatGPT modes retain their existing behavior.
- Companion plugin: The independent [OpenAI API plugin's checkpoint guide](https://github.com/xz-dev/openai-api-pi-extension/blob/main/docs/response-checkpoints.md) covers its settings, privacy and recovery. When loaded on the fork, that extension remains the sole request owner.
- Privacy: Enabling checkpoints requests remote `store: true`. An explicit payload-hook `store: false` disables durable use and capture; a server's `store: false` prevents capture. Check the service's retention policy before enabling this.
- History: Full session JSONL remains canonical. Bounded assistant metadata is reused only after exact active-branch, request and credential/endpoint scope validation; invalid metadata falls back to full history. There is no side database.
- Limits: No universal retention time, prompt/KV-cache hit, reduced billing, or live-service durability guarantee. Existing validation uses loopback fixtures, not every real gateway or account-isolation policy.
- Details: [Settings](../packages/coding-agent/docs/settings.md#response-checkpoints), [endpoint capability](../packages/coding-agent/docs/models.md#response-checkpoint-capability), [SDK policy and repair boundaries](../packages/ai/README.md#response-checkpoints), and [maintenance ownership and validation record](../MAINTAIN.md#response-checkpoint-documentation).
- [`patch/align-minimatch-pin`](https://github.com/xz-dev/pi/tree/patch/align-minimatch-pin) updates the checkpoint exclusion matcher to `minimatch` 11.0.31. The exclusion settings do not change.
- [`patch/xai-grok5-sse-request`](https://github.com/xz-dev/pi/tree/patch/xai-grok5-sse-request) pins the Grok 5 Beta request-shape checks to SSE. Auto transport enables durable checkpoints, and the SSE fallback omits `store`; those cases assert the ordinary Responses payload.
- [`patch/audit-ws-minimatch`](https://github.com/xz-dev/pi/tree/patch/audit-ws-minimatch) pins `packages/coding-agent` to `minimatch` 11.0.31, and pins `apps/roam` and `packages/chord` to `ws` 8.23.4. A root override applies the same `ws` version to transitive installs, including miniflare's exact `8.23.1`.
- Patch branch: [`patch/responses-websocket-transport`](https://github.com/xz-dev/pi/tree/patch/responses-websocket-transport)

## Request compression

Losslessly reduce model-upload bytes without changing JSON or image data. HTTP senders use a conservative encoding fallback policy; Responses WebSockets negotiate compression separately.

- Visibility: The default Working indicator appends the actual algorithm, for example `SSE Zstd` or `WS/continuation DEFLATE`. Names use their standard casing: `Zstd`, `gzip`, `DEFLATE`, `Brotli`. Uncompressed or unobservable compression keeps the protocol label unchanged.
- Details: [Request compression](request-compression.md) — supported paths, codec levels, refusal rules and compatibility limits.
- Companion plugin: [Host requirements and bridge integration](https://github.com/xz-dev/openai-api-pi-extension/blob/main/docs/request-compression.md).
- Patch branch: [`patch/request-compression`](https://github.com/xz-dev/pi/tree/patch/request-compression)
- Pin alignment: `packages/ai` pins `ws` to `8.23.4` to match `apps/roam` and `packages/chord` via leaf branch [`patch/align-ws-pin`](https://github.com/xz-dev/pi/tree/patch/align-ws-pin).
- Honor environment proxy settings for built-in provider HTTP and WebSocket transfers, sharing compression and proxy policy through `@xz-dev/ai-transport` (pinned full commit). The proxy runs inside the request compressor, `ws:`/`wss:` resolve through their own aliases, and pooled WebSockets are isolated per proxy. Caller-supplied fetch keeps its contract; browsers get a browser-safe shim.
  - Use case: Reach model endpoints through HTTP(S), SOCKS or PAC proxies from the standard environment variables without a plugin.
  - Limits: Proxy variables only affect built-in provider transports; custom fetch owns its transport on the ordinary providers. Compression and proxy are process/request scoped, not a sandbox.
  - Patch branch: [`patch/shared-transport`](https://github.com/xz-dev/pi/tree/patch/shared-transport)
  - Pure subpaths: `event-stream.ts`, `http-progress.ts`, `request-compression.ts`, and `websocket-compression.ts` import `@xz-dev/ai-transport/{transport-label,request-compression,websocket-compression}` from tag `ai-transport-0.1.0-subpaths` (`b36630ebdb27afe4b79baba1dbf37f6a54f516aa`) so Node worker bundles (such as Pi Roam's `worker.js`) stay free of eager `http`/`https`/`node:http` imports via [`patch/shared-transport-subpaths`](https://github.com/xz-dev/pi/tree/patch/shared-transport-subpaths).

## Session disk compression

Pi stores sessions as plain JSONL, exactly as upstream writes them, and does not compress them itself. Extensions, forks, `grep` and child processes keep reading ordinary text, and no compression work runs while the agent works.

- Use case: Save disk space with transparent compression from the operating system or filesystem (for example NTFS compression, btrfs or ZFS) instead of a Pi-specific format.
- Guidance: The built-in `/session-disk-compression [folder]` prompt has the agent inspect the session folder, measure it read-only and recommend the best transparent compression setup. It changes nothing without explicit approval. A same-named user or project prompt overrides it.
- Tip: The first interactive start shows a one-time tip about the prompt, then saves the global setting `sessionDiskCompressionHint` as `false`. Pi never inspects the filesystem for it.
- Compatibility: Sessions that earlier downstream releases (1.5.0-xz.399 until this change) wrote in compressed form are no longer read. They are standard Zstandard frames plus skippable frames; recover one with `zstd -dc FILE > FILE.plain`, then replace the original. The `--enable-compress-sessions` maintenance flag and the `enableCompressSessions` setting are removed.
- Details: [Disk compression](../packages/coding-agent/docs/sessions.md#disk-compression).
- Patch branch: [`patch/session-compression`](https://github.com/xz-dev/pi/tree/patch/session-compression)

## Process ownership

Pi owns every subprocess it starts and stops the whole tree, including `cmd &`, double forks and `setsid` descendants, when an ordinary command finishes, is cancelled or times out, or when Pi exits. Command output, exit status, interaction and timeouts are unchanged; an ordinary command that left background work returns only after confirmed tree cleanup or an explicit unconfirmed result.

- Use case: shell background jobs no longer outlive their command, and MCP servers no longer outlive the session; the model can see running or explicitly detached tasks with `process_list` and stop them with `process_kill`.
- Default on. Opt out per invocation with `--no-process-ownership`, or for nested invocations with `PI_NO_PROCESS_OWNERSHIP=1`; both skip the helper entirely. Only a bare `pi --version` or `pi -v` skips starting the helper. `--help` and `-h` retain ownership and load extension flags. When ownership is required, a missing helper fails startup.
- [`patch/procward-vendor`](https://github.com/xz-dev/pi/tree/patch/procward-vendor) updates the bundled helper to procward 0.6.1. A Unix cleanup deadline has one reporter. Pi keeps cleanup warnings visible without enabling routine startup notices.
- [`patch/host-tool-ownership`](https://github.com/xz-dev/pi/tree/patch/host-tool-ownership) wraps each tool call, including extension tools, without requiring plugin changes.
- Build control: `PROCWARD=0` builds without the helper (Gentoo `USE=procward`). It is a build capability, not a runtime switch.
- Work that must outlive Pi: the built-in `persistent-background-tasks` skill hands it to an external service manager or an existing tmux server.
- Android and slow-host resilience: reads an already-queued `READY` record directly from the non-blocking Unix lifecycle pipe without waiting for observer worker startup, and scans `/proc` to inventory children when `CONFIG_PROC_CHILDREN` is absent (common on Android kernels). Android targets package static musl `procward` helpers linked with `rust-lld`.
- Limits: not a security sandbox. macOS cleanup is best effort, not kernel containment. On Windows, Job close on owner loss can end Pi before shutdown hooks run.
- Details: [Process ownership](process-ownership.md): integration, process tools, platform guarantees and verification.
- Patch branch: [`patch/process-ownership`](https://github.com/xz-dev/pi/tree/patch/process-ownership)

## Long-turn runner

Run an allowed tool concurrently without leaving the Pi session. `long_turn` returns a task ID immediately; `tool_task` renews, lists, cancels, and returns retained output. Manual cancellation of an owned shell waits for native cleanup evidence rather than treating a signal as proof of cleanup.

The model-visible description says to use `long_turn` only when the target is allowed to run in the background, the call must be asynchronous, and it is expected to take more than one minute. Otherwise call the original tool. That is a choice hint, not a minimum runtime or a lease check. A call of about 60 seconds, or a longer call the model should wait on, stays direct.

The same settings decide automatic backgrounding and explicit `long_turn`. Only `backgroundToolAllowlistMode: true` selects allowlist mode (built-in `bash` and `powershell` minus `disabledBackgroundToolCalls`); omitted and `false` select denylist mode. `disabledBackgroundToolCalls` excludes exact registered tool names in both modes, and `backgroundToolCalls` only sets per-tool `detachAfterSeconds` timing overrides (keys never grant or revoke eligibility, and both fields may coexist without conflict). Layers merge before defaulting an absent switch to `false`, and invalid or unreadable settings stay fail-closed. A background gateway cannot run a foreground-only child, and a child already running in the foreground is not moved to the background when an outer call later crosses the threshold.

- Details: [Manage long-running tool calls](../packages/coding-agent/docs/usage.md#manage-long-running-tool-calls), [spec](../openspec/specs/long-turn-runner/spec.md)
- Patch branches: [`patch/long-turn-runner`](https://github.com/xz-dev/pi/tree/patch/long-turn-runner), [`patch/explicit-background-tool-mode`](https://github.com/xz-dev/pi/tree/patch/explicit-background-tool-mode)

### Session activity for extensions

`ctx.isIdle()` can be true while Pi still shows `Working | 1 long-turn task`. The foreground can accept input, but a build is still running. For example, [pi-continue-watchdog](https://github.com/xz-dev/pi-continue-watchdog/blob/master/docs/behavior-contract.md#ownership-and-aggregate-idle) waits for managed tasks to finish before starting its idle countdown.

Subscribe with `ctx.onSessionActivityChange(listener)`, then read `ctx.getSessionActivity()` for the initial snapshot. `ordinaryTasks` and `longTurnTasks` count active tasks even during retry or foreground compaction. Tasks awaiting renewal or cancellation still count; retained results do not. Background compaction is reported separately.

Notifications work without a TUI, even when the last task ends without starting a turn. Use `agent_settled` for the outcome of a run, not the transition to `idle`. On older hosts, check for both methods before using them; `ctx.isIdle()` alone cannot tell you whether detached work remains.

- Details: [Session activity API and example](../packages/coding-agent/docs/extensions.md#ctxgetsessionactivity--ctxonsessionactivitychangelistener)
- Patch branch: [`patch/long-turn-runner`](https://github.com/xz-dev/pi/tree/patch/long-turn-runner)

## TUI and display

Interactive input, layout, selectors, thinking display, and startup screen.

- Ctrl-D during the one-time Radius startup animation quits. Ctrl-C still only leaves the animation. The splash was swallowing Ctrl-D, including while its leave animation was playing, so the empty editor never saw the quit key.
  - Use case: Leave a fresh `pi` with Ctrl-C then Ctrl-D, the same sequence a terminal smoke test sends, without waiting out the intro.
  - Patch branch: [`patch/radius-intro-quit`](https://github.com/xz-dev/pi/tree/patch/radius-intro-quit)

- Extensions can subscribe with `ctx.ui.onIdleInterrupt` when `app.interrupt` reaches the main editor while the agent is idle. The user's keybinding is honored. A focused overlay, open autocomplete, or bash mode does not notify. Return `{ action: "handled" }` to suppress double-Escape on an empty editor; otherwise that behavior stays. Feature-detect with `typeof ctx.ui.onIdleInterrupt === "function"`.
  - Use case: Cancel a private idle decision without taking Escape away from `/model`, selectors, or the editor's own autocomplete.
  - Limits: Streaming, a running `!` command, compaction, retry, and branch summary still abort and do not notify. RPC, print, and JSON expose the method and never call it. This is not `onUnconsumedTerminalInput`, which still delivers raw bytes the focused UI did not consume.
  - Details: [Idle interrupt](../packages/coding-agent/docs/extensions.md#idle-interrupt)
  - Patch branch: [`patch/idle-interrupt-hook`](https://github.com/xz-dev/pi/tree/patch/idle-interrupt-hook)
- With multiple matches, Tab opens or cycles the completion menu without changing the draft. Use Up/Down to navigate, Enter to insert, or Escape to cancel. While the completion menu is open, Enter fills the highlighted item without submitting, including a slash command name whether or not the menu was browsed with Tab or the arrow keys; the next Enter submits.
  - Patch branch: [`patch/tab-completion-menu`](https://github.com/xz-dev/pi/tree/patch/tab-completion-menu)
- Slash-command completion works in two stages. Tab confirms a single command name. Space or another Tab at the empty argument position opens the argument list if the command supplies candidates.
  - Use case: Browse `/ponytail` modes and actions without guessing the first letter.
  - Limits: Only commands with argument candidates show a list. Press Enter after confirming a command name to run it without arguments, so `/model` keeps its model selector.
  - Upstream context: [#7479](https://github.com/earendil-works/pi/issues/7479), [#5593](https://github.com/earendil-works/pi/issues/5593).
  - Patch branch: [`patch/slash-command-argument-completion`](https://github.com/xz-dev/pi/tree/patch/slash-command-argument-completion)
- Show the current model request's actual established protocol beside the default Working indicator: `Working(SSE)`, `Working(WS/full)`, or `Working(WS/continuation)`.
  - Responses WebSocket requests show `full` when sending full context and `continuation` only when the prepared request uses a validated `previous_response_id`. This follows the actual request, not the configured `websocket-cached` preference; first requests and reconnects show `full`. These labels do not claim a prompt-cache hit.
  - Use case: Tell whether a request uses WebSocket or has fallen back to SSE, including Claude and custom endpoints that use built-in adapters.
  - Limits: This describes only Pi's connection to its configured endpoint, not a proxy's upstream hop. Unknown custom streams have no suffix unless they report through the optional `onTransport` callback. Tool execution and retry backoff do not retain a prior request's protocol. Explicit extension working messages remain unchanged; protocol status is not saved in conversation history.
  - Patch branch: [`patch/provider-transport-indicator`](https://github.com/xz-dev/pi/tree/patch/provider-transport-indicator)
- Preview thinking in one scrolling line by default, following the newest text without growing the transcript. Preview rows render Markdown styles and retain the same tail when thinking ends. When earlier content is hidden, `… (N chars)` reports the omitted visible characters; narrow terminals can reduce the hint to `…`. `Ctrl+T` cycles preview, full text, and static-folded styles; `Ctrl+O` also expands or folds thinking with tool output.
  - Use case: Keep the latest reasoning next to the following tool call or answer, and open the full reasoning only when needed.
  - Limits: Fullscreen mouse clicks toggle individual thinking blocks during or after streaming, and their state survives completion. A later global display action reapplies its state. Regular terminal mode uses keyboard controls and leaves mouse selection to the terminal. This changes presentation, not the model's thinking effort or saved reasoning.
  - Details: [Thinking display settings](../packages/coding-agent/docs/settings.md#model-and-thinking), [Keybindings](../packages/coding-agent/docs/keybindings.md#models-and-thinking)
  - Patch branch: [`patch/thinking-preview`](https://github.com/xz-dev/pi/tree/patch/thinking-preview)
- In fullscreen mode, the input toggle and automatic dock collapse follow the same scrollback state as `Jump to latest message`. Each visit starts collapsed: the standard editor retains one editable draft line between its borders, while completion menus, selectors, and custom panels such as ask are hidden without resetting their state. Use `Expand input` / `Collapse input` beside Jump to change the layout without leaving scrollback. On narrow terminals the toggle appears above Jump. Resizing and incoming output retain the choice; returning to latest restores the full dock.
  - Use case: Read history while an ask questionnaire is open, then expand it or return to latest to continue with the saved answers.
  - Limits: Hidden panels do not receive typing, Enter, or right-click paste. Stacked controls need at least two terminal rows; short layouts may clip editor borders to keep both controls visible.
  - Patch branch: [`patch/compact-input-dock`](https://github.com/xz-dev/pi/tree/patch/compact-input-dock)
- Size built-in selection panels to their allocated terminal rows in fullscreen and regular mode. Search and the highlighted choice stay visible as the software keyboard opens or closes; Enter confirms that highlighted choice. This covers model/scoped-model, OAuth, extension selection, fork, settings/theme, session, tree and resource configuration, including CLI `--resume` and `pi config`.
  - Use case: Open `/model` on a phone with the software keyboard shown, browse the list, and confirm the choice that is visibly highlighted without hiding the keyboard.
  - Limits: Custom components retain their existing rendering unless they opt in. Extremely small viewports cannot show every detail; resize notices mark omitted details, and extension choices cannot be confirmed while their explanation does not fit. Fullscreen PageUp/PageDown still scroll the transcript; selector page shortcuts can be rebound. Scrollback continues to hide panels without losing their state.
  - Patch branch: [`patch/responsive-selectors`](https://github.com/xz-dev/pi/tree/patch/responsive-selectors)
- Hide `[Skill conflicts]` / `[Prompt conflicts]` / `[Extension issues]` / `[Theme conflicts]` startup diagnostic blocks by default; enable them with `showStartupDiagnostics: true` in `settings.json`.
  - Use case: Keep the startup screen clean unless actively debugging resource conflicts or extension loading issues.
  - Patch branch: [`patch/slow-hook-tui-only`](https://github.com/xz-dev/pi/tree/patch/slow-hook-tui-only)
- Show the prompt-template or skill command you typed, such as `/review src/a.ts` or `/skill:review check this`, instead of its long expansion. This applies to chat messages, session restore, `/tree` preview, search, copy and refill, the `/fork` list and refill, input history, and the queued-message list. Turn it off with `collapseExpandedInput: false` or in `/settings`.
  - Use case: Find and re-edit an earlier `/review` call in `/tree` or `/fork` without scrolling through the template body.
  - Limits: Only the terminal UI changes. The model, `/retry`, RPC, SDK, JSONL `message.content` and HTML export keep the full expansion. Pi stores the typed template command as the optional `__raw_inputText` field on the message entry only when an interactive template expanded into different text. Skills are rebuilt from the stored skill block and get no extra field. Messages from older sessions, extensions or SDK calls show their stored text. Refilled commands expand again with the current template when you submit them.
  - Details: [Settings](../packages/coding-agent/docs/settings.md), [Session format](../packages/coding-agent/docs/session-format.md#sessionmessageentry)
  - Patch branch: [`patch/collapse-expanded-input`](https://github.com/xz-dev/pi/tree/patch/collapse-expanded-input)
- Show a typed prompt template in the chat as a collapsed `[prompt]` card, styled like the skill card. Click it or use the tool-output expand key (`app.tools.expand`, `Ctrl+O` by default) to read the expansion that was sent.
  - Use case: Keep long template bodies out of the chat while still being able to check exactly what the model received.
  - Limits: Only messages with a recorded command get a card, independent of `collapseExpandedInput`. The expanded state is kept in memory only; a restored session starts collapsed.
  - Details: [Prompt templates](../packages/coding-agent/docs/prompt-templates.md#use-a-template)
  - Patch branch: [`patch/prompt-invocation-cards`](https://github.com/xz-dev/pi/tree/patch/prompt-invocation-cards)
### Prompt feedback

After you submit a prompt, `Processing:` shows what you typed while `Working(pre-process)` indicates local preparation. When the turn starts, the normal Working indicator takes over. The preview disappears when the user message appears in chat. This does not signal that the message has been saved or sent.

Before the agent accepts the turn, `app.interrupt` (Escape by default) stops waiting for that preparation and puts the original text back in the editor. A draft typed meanwhile stays after it, separated by a blank line. The cancelled text is not sent, and a late hook result cannot start the turn. A completion menu, dialog, compaction, or retry still takes the key. After the agent accepts the turn, interrupt keeps its existing behavior.

Use `app.tools.expand` (default `Ctrl+O`) to expand or collapse `Processing:`, `Pending:`, `Steering:` and `Follow-up:` together. In fullscreen, click a truncated preview to toggle just that message. The whole area uses at most one third of the terminal height; scroll over it to read longer text without moving the transcript. Regular mode keeps native scrollback. Viewing messages does not dequeue them.

- [Specification](../openspec/specs/tui-prompt-feedback/spec.md) · [Patch branch](https://github.com/xz-dev/pi/tree/patch/tui-prompt-feedback)

### Model and thinking switches

The footer tracks your selection immediately. Chat shows one notice for the switch. While a run is in progress the notice stays pinned to the bottom of the transcript, including while later tool output arrives. Once the selection is what the session is using, the notice freezes where it is and later messages render below it.

- Idle: the session already has the new model or thinking level, so the notice freezes as soon as you switch. `Model: B` or `Thinking level: high`. Switching again before anything else is written updates that same notice, and a round trip back to the original removes it.
- During a run: the current request keeps the selection it was prepared with. The notice stays last until the next request adopts the new one, then freezes. Repeated edits keep the original value on the left and the latest value on the right: `Model: A → C`, not `Model: B → C`. Switching back to the original removes the notice. A local failure before that request is sent leaves it pending.
- Both in one window: one line, `Model: old_model:old_think -> new_model:new_think` while pending, and `Model: new_model:new_think` once applied.
- Controls: Keyboard cycling, commands and selectors share this behavior. Saving a default still has its own confirmation. Changes made while a request runs apply to the next request, including a tool follow-up.
- Limits: A server rejection counts as a sent request; retrying the same selection adds no duplicate. Background work and automatic routing alone add no hint. Notices are display-only: they are not saved in the session JSONL and are not sent to the model. Reloading the session does not show them. `model_change` and `thinking_level_change` entries are unchanged.
- Patch branches: [`patch/message-origin`](https://github.com/xz-dev/pi/tree/patch/message-origin), [`patch/request-switch-notices`](https://github.com/xz-dev/pi/tree/patch/request-switch-notices)

## Models and providers

Model catalog refresh, selection, and provider-facing fixes.

- `/context-window 128k` changes the local token budget for compaction. Use `/context-window` to see the window and thresholds or `/context-window reset` to restore the catalog value. This cannot raise a server limit.
- `/thinking max` explicitly requests a Pi thinking level even if the catalog disables it or maps it to a different effort. The selector and `Shift+Tab` continue to use advertised capabilities. Providers can reject unsupported values.
  - Patch branch: [`patch/session-model-overrides`](https://github.com/xz-dev/pi/tree/patch/session-model-overrides)

- Press `Ctrl+R` in `/model` (`Ctrl+L`) or `/scoped-models` to refresh after a successful check or retry after a failure. The picker shows the configured shortcut (`app.models.refresh`).
  - Use case: Check for a newly enabled model or retry a timeout without losing your search, highlighted model or unsaved scope edits.
  - Limits: Pi ignores repeated presses during a refresh. It rechecks fresh catalogs online; `PI_OFFLINE` limits it to local configuration and cached models.
  - Details: [Select a model](../packages/coding-agent/docs/models.md#select-a-model), [keybindings](../packages/coding-agent/docs/keybindings.md#models-and-thinking)
  - Patch branches: [`patch/model-refresh`](https://github.com/xz-dev/pi/tree/patch/model-refresh), [`patch/responsive-selectors`](https://github.com/xz-dev/pi/tree/patch/responsive-selectors)

- Wait for extension-provider registration refreshes before startup resolves configured models, while preserving synchronous registration and caller-owned cancellation.
  - Use case: Start with models an extension registered asynchronously instead of resolving a stale catalog.
  - Patch branch: [`patch/model-refresh`](https://github.com/xz-dev/pi/tree/patch/model-refresh)
- Interactive and RPC sessions use the existing background refresh to restore the startup model and the `enabledModels` or `--models` list. A later model selection or list edit takes precedence.
  - Use case: After an update, a provider may need a fresh catalog. You can keep the session open instead of restarting Pi.
  - Limits: While the model is uncertain, Pi rejects prompts and manual `/retry` instead of sending them to a temporary fallback. Retry after the refresh or select a model in `/model`. Eligible automatic recovery waits for the existing refresh without blocking input. New input, cancellation or navigation takes priority. For a first CLI run without a compatible cache, use `pi --refresh --list-models` online. Offline mode does not fetch catalogs.
  - With `--api-key`, Pi must know which provider will receive the key. If the scope is unresolved or the new account changes the selection, specify `--provider <name> --model <id>`.
  - Patch branches: [`patch/model-refresh-session-rebind`](https://github.com/xz-dev/pi/tree/patch/model-refresh-session-rebind), [`patch/retry-startup-model`](https://github.com/xz-dev/pi/tree/patch/retry-startup-model)
- Rebind active and scoped sessions to refreshed same-ID model metadata so context percentages and automatic compaction use the current context window.
  - Use case: Keep context percentages and compaction limits correct after a provider refreshes model metadata.
  - Patch branch: [`patch/model-refresh-session-rebind`](https://github.com/xz-dev/pi/tree/patch/model-refresh-session-rebind)
- Add `--refresh` to `pi --list-models` so the command loads extension providers, force-refreshes every loaded catalog, then prints refreshed models while preserving cached entries for failed providers. Keep `pi update --models` extension-free for Pi-managed catalog maintenance.
  - Use case: Refresh and inspect a third-party provider's latest model list from one non-interactive CLI command.
  - Patch branch: [`patch/model-refresh`](https://github.com/xz-dev/pi/tree/patch/model-refresh)
- Set a default thinking level for each model in `/settings` → Default thinking level per model. For example, choose `high` for one model and `low` for another. The picker selects the current model and lists configured models first, sorting each group by provider and model ID.
  - Patch branch: [`patch/model-thinking-sort`](https://github.com/xz-dev/pi/tree/patch/model-thinking-sort)
- Preserve the `/model` picker's highlighted row when a background model catalog refresh completes while the picker is open. The selection is restored by provider and model id after the list rebuild; a removed model falls back to the existing current-model highlight. Mirrors the scoped-models selector behavior.
  - Use case: Browse the model list and press refresh-in-progress without the cursor snapping back to the first row mid-selection.
  - Patch branch: [`patch/model-selector-refresh-selection`](https://github.com/xz-dev/pi/tree/patch/model-selector-refresh-selection)
- Drop user and assistant messages whose content is empty or whitespace-only in `transformMessages`, the choke point shared by every provider converter. Tool results, assistant messages with tool calls, and blocks carrying thinking/text signatures are always kept.
  - Use case: Extension-injected custom messages (for example watchdog inquiry fold markers) become empty user messages that some providers reject, e.g. Gemini `contents.parts must not be empty`.
  - Patch branch: [`patch/ai-drop-empty-messages`](https://github.com/xz-dev/pi/tree/patch/ai-drop-empty-messages)
- Replay tool call arguments exactly as the model sent them on OpenAI Responses (including Azure and Codex), Chat Completions, and Mistral. Pi keeps the original arguments text when a fresh encoding would change it (for example `{"command": "echo one"}` instead of `{"command":"echo one"}`) and replays it while it still encodes the current arguments; changed arguments are re-encoded. Anthropic, Bedrock, and Google send arguments as objects and are unaffected. Follows Codex, which stores Responses arguments as the raw string.
  - Use case: A gateway that emits spaced arguments no longer makes Pi's replay differ from the stored response, so [response checkpoints](#response-checkpoints) can be captured.
  - Patch branch: [`patch/preserve-tool-arguments-json`](https://github.com/xz-dev/pi/tree/patch/preserve-tool-arguments-json)
- Defer automatic threshold and successful-response overflow compaction until another model request needs the context. Completed idle replies do not generate an unused summary; tool-loop compaction, extension/queued continuations, manual `/compact`, and immediate overflow/length retry recovery remain supported. No new setting is required.
  - Use case: Stop after an answer without paying for a summary that would only be useful if the session continued.
  - Details: [Automatic compaction](../packages/coding-agent/docs/compaction.md#when-it-triggers)
  - Patch branch: [`patch/defer-threshold-compaction`](https://github.com/xz-dev/pi/tree/patch/defer-threshold-compaction)
- Insert a compaction summary at its kept boundary instead of appending it at the leaf: the summary becomes the parent of the first kept entry (`A -> S -> B -> C`), and the leaf does not move. The interactive transcript shows the summary before the kept entries both live and after reload, and `/tree` navigation back to a kept entry still uses the summary.
  - Use case: Make the visible transcript match what the model receives, and stop a rollback to a kept entry from dropping the summary and compacting again.
  - Patch branch: [`patch/compaction-boundary-insert`](https://github.com/xz-dev/pi/tree/patch/compaction-boundary-insert)
- Optionally summarize threshold compaction in the background. Off by default; turn it on with the **Background compaction** On/Off row next to Auto-compact in `/settings` (persisted as `compaction.background`). It requires Auto-compact. With threshold `T = contextWindow - reserveTokens`, Pi starts at `T - min(32768, (1 - backgroundStartRatio) * T)` (`backgroundStartRatio` defaults to `0.85` and bounds the earliest start), snapshots the branch, runs `session_before_compact` and the summary while the agent keeps working, and persists it at the next request boundary; messages appended meanwhile stay verbatim. If threshold compaction, overflow recovery or manual `/compact` arrives first, it waits for the pending summary instead of cancelling it or generating a concurrent summary. A still-valid result is committed once and reused; failure or staleness permits ordinary foreground fallback only after settlement. Manual reuse reports `Compaction skipped: reusing completed compaction`, even with custom instructions; fallback preserves those instructions and extension hooks. Cancelling a foreground waiter does not start fallback. Turning the row or Auto-compact off revokes unclaimed work; a summary already claimed by a foreground caller continues.
  - Status: a separate `Compacting(background)...` indicator uses an italic label while retaining the existing spinner and colors. It coexists with Working/transport/retry, using ` ── ` inside the editor border and ` | ` in a standalone row. Waiting does not add another foreground compaction indicator, and each status clears independently.
  - Accounting and failures: each provider attempt (including retries, discarded results and partial two-stage failures) is recorded once as a usage entry of the originating session, attributed to the response model, and not counted again through the compaction entry. A failed background summary shows one nonblocking warning without provider text and is not retried until history compacts.
  - Use case: Keep a long tool-heavy run going instead of stalling on a summarization request every time context fills.
  - Limits: compaction starts earlier, so long sessions compact somewhat more often; a summary that waited for the threshold keeps a longer tail. Late usage of a job whose in-memory session was replaced is dropped instead of being written into the new session. Latency and cost benefits depend on the provider and were not benchmarked.
  - Details: [Background compaction](../packages/coding-agent/docs/compaction.md#background-compaction)
  - Patch branch: [`patch/async-compaction`](https://github.com/xz-dev/pi/tree/patch/async-compaction)

## Extensions and environment

Extension tooling, skills, and subprocess environment.

- Detach eligible long-running AI tool calls into session-owned managed executions, with `tool_task` controls for status, bounded waits, and cancellation requests while preserving exactly one result for each original tool call.
  - Use case: Let Pi continue reasoning while opted-in shell or extension work runs, without turning untrusted tool output into a steering message or losing cancellation/lifecycle ownership.
  - Patch branch: [`patch/managed-tool-executions`](https://github.com/xz-dev/pi/tree/patch/managed-tool-executions)
- Record where each message came from — interactive terminal input, an extension, RPC, the SDK, or command-line arguments — as an optional `origin` field persisted in session history. Extensions read the structured origin through input and message events and history; identical text from different senders stays distinct for plugins, queue matching, and resume. Extension `pi.sendUserMessage()`/`pi.sendMessage()` calls and custom messages returned by hooks are attributed automatically to the calling extension without any per-extension change, and the model sees a deterministic source annotation on nonhuman entries while provider protocol roles stay unchanged. Nonhuman transcript entries render with a source heading and the same gray tool-style body used for tool output.
  - Use case: Two extensions and a human can each send the literal text `continue`; plugin code can tell which extension produced a message, and the model sees that an instruction came from extension `foo` rather than from interactive input. Display-hidden injected context still surfaces as a folded source heading in the transcript, so it stays inspectable.
  - Limits: Origin is provenance metadata, not a security boundary. It does not authenticate a remote or human sender, does not infer authorship of older unrecorded messages, does not stop a plugin or a raw PTY key injection from supplying input, and does not audit arbitrary context or provider-payload transformations. An extension message is not a system/developer instruction and grants no new authorization. Display-hidden nonempty messages render as a folded source heading; empty control markers stay invisible and keep empty model content. Legacy messages show an unrecorded-source heading rather than claiming human authorship. Per-item click toggles only in supported fullscreen mouse mode, and the existing global `Ctrl+O` expansion state supersedes item overrides. Expanding a folded source heading keeps the current transcript scroll offset instead of jumping to the end, so a heading clicked near the bottom stays in view while revealing its body.
  - Details: [Extensions](../packages/coding-agent/docs/extensions.md), [Message types](../packages/coding-agent/docs/message-types.md), [Session file format](../packages/coding-agent/docs/session-format.md)
  - Patch branch: [`patch/message-origin`](https://github.com/xz-dev/pi/tree/patch/message-origin)
- Support per-package Skill visibility overrides through `skillOverrides.<name>.disableModelInvocation`, retaining manual `/skill:<name>` invocation and project-over-global precedence.
  - Use case: Keep a skill available to `/skill:<name>` while preventing automatic model invocation.
  - Patch branch: [`patch/skill-overrides`](https://github.com/xz-dev/pi/tree/patch/skill-overrides)
- Show awaited extension handlers exceeding `slowSyncHookThresholdMs` (plain-value handlers) or `slowAsyncHookThresholdMs` (promise-returning handlers) only in interactive TUI, with synchronous handlers in warning yellow and asynchronous handlers in default gray. During shutdown, show the current handler while waiting, clear fast handlers, and keep slow handlers on the terminal without writing timing diagnostics to session history, model context, RPC/print events, or disk. Both thresholds default to `-1` (disabled); set a value `>= 0` in `settings.json` to opt in.
  - Use case: Diagnose slow extension hooks without persisting diagnostic records.
  - Patch branch: [`patch/slow-hook-tui-only`](https://github.com/xz-dev/pi/tree/patch/slow-hook-tui-only)
- Reduce the cost of copying long request contexts in Node.js for `context` and `context_with_system` hooks. Extensions can still edit complete messages and nested tool details in place without changing session history.
  - Limits: Only `context_with_system` sees system messages. No new setting, migration or higher heap limit is needed.
  - Patch branch: [`patch/context-clone`](https://github.com/xz-dev/pi/tree/patch/context-clone)
- Run codemode scripts from the standalone executable with no Pi source tree. The worker is loaded from the binary, not from `./src/extensions/codemode/worker.ts`. Publish acceptance runs that check on every target's built binary; a missing script result fails that target.
  - Details: [Codemode in the standalone binary](codemode-standalone.md)
  - Patch branch: [`patch/codemode-standalone-worker`](https://github.com/xz-dev/pi/tree/patch/codemode-standalone-worker)
- Route extension and local-MCP bare `node` subprocesses through Pi's private bundled runtime (on the official Node.js distribution, `patch/extension-node-toolchain` puts the private Node binary on `PATH` with `NODE_OPTIONS=--no-global-search-paths` and skips the Bun auto-supervisor and Zig launcher; the embedded-Bun behavior below remains on the retired legacy Bun branches). Attribution comes from the extension owner active at load and call time, including `node_modules` imported by a native `.js` entry, not from how the package was installed. While an extension callback runs, Pi prepends a private toolchain directory (`node`, `npm`, `npx`, `corepack`) so it wins over a system Node. `extensionNodeToolchain` is `auto` (default), `bundled`, `system`, or `off`. `auto` reruns on the real toolchain only after a non-zero exit within 3000 ms whose stderr matches a Bun incompatibility, and only when stdin ended within 50 ms (at most 1 MiB) and a real `node` is on `PATH` outside the shim. `npm`, `npx`, and `corepack` follow the same rule; the rerun prefers the system binary of that name, then system `node` plus the cached npm CLI. A mutating command snapshots the whole `node_modules`, `package.json`, lockfiles, and `npm-shrinkwrap.json` (reflink when the filesystem supports it, otherwise a copy that keeps symlinks, modes, and timestamps) and restores that snapshot before the rerun. No fallback discards the snapshot and keeps Bun's writes. A non-reflink tree over 512 MiB, or a copy over 2 seconds, skips the snapshot and stays on Bun. `bundled` never reruns. `system` appends the directory. `off` and `extensionNodeFallbackExclude: ["*"]` inject nothing. Built-in Bash/PowerShell, interactive `!` / `!!` shells, and their subtrees keep the original environment. The distribution ships `extensionNodeFallbackExclude: []` (enabled); exclusions name packages by canonical identity (`npm:<name>`, `git:<host>/<path>`, `local:<path>`) or MCP servers (`mcp:<server>`, `mcp:*`), and `*` disables the whole feature. CommonJS dependencies loaded with `require()` are evaluated as CommonJS: `require()` returns that package's `module.exports`, a circular require sees the class assigned before the cycle, and Windows path spellings share one module, so semver's `Comparator` can be constructed on the first load. `node --version` and `process.versions.node` report Bun's Node-compatible version (24 or newer); the shim does not expose `process.versions.bun`, so tools that re-exec `node` when they see Bun (pi-fabric's default agent runner) run once on the shim without `PI_FABRIC_NODE_BINARY`.
  - Use case: Install and use extensions written for Node — such as pi-fabric, brokers, or MCP servers spawning `node` helpers — on a machine that has only the standalone Pi binary, without installing Node.js and without reinstalling or migrating the extension. On a machine that also has Node, a package Bun cannot load falls through to that Node without the user seeing Bun's failed output.
  - Limits: Bun compatibility, not full Node.js — native addons and Node-specific behavior outside Bun's subset still fail when no system Node exists, when the failure is not a known signature, when the command is still running after 3000 ms, or when stdin is a TTY or still open. A remembered fallback is stored in the agent directory (`extension-node-toolchain/auto-cache.json`) and dropped when `package.json` changes; `node -e` is not cached. `npm`, `npx`, and `corepack` are the real CLIs pinned at `npm@12.2.3` and `corepack@0.37.0`, executed by the bundled runtime (`bun x --bun`); the first call downloads that CLI into Bun's cache and later calls reuse it. If the rerun has no system binary and no cached npm CLI, Bun's result is kept. Host-preloaded or unattributable modules keep original errors. Explicit executable paths are never redirected. Pi does not rewrite extension manifests except by restoring the snapshot of a project an extension's own `npm` command changed. Windows requires the packaged native launcher and fails closed without it; the launcher hands its standard handles to the runtime explicitly, so `npm`, `npx`, and `corepack` output reaches the caller through the `.cmd` shims, an unset mode means `auto` as on POSIX, and an `auto` rerun on a system `npm.cmd` goes through `cmd.exe`; snapshot copies there are ordinary recursive copies.
  - Managed Node: with no real Node on the machine, the default `auto` mode downloads a pinned Node 24 (`node-<os>-<cpu>` from the npm registry, no install scripts) into `extension-node-toolchain/real-node/` when a `node` command fails fast on a Bun gap such as the missing `module.registerHooks` (pi-fabric's hosted `agents.run` daemon), then reruns and remembers it. musl and FreeBSD never download; `PI_EXTENSION_NODE_TOOLCHAIN_DOWNLOAD=0` disables it.
  - Stopping: SIGTERM, SIGINT and SIGHUP sent to a shimmed command reach the Bun process or the real/managed Node it reran, so a stopped pi-fabric daemon no longer outlives its caller and holds its pipes open; SIGKILL cannot be forwarded.
  - Details: [Extension Node fallback](extension-node-fallback.md)
  - Patch branch: [`patch/extension-node-toolchain`](https://github.com/xz-dev/pi/tree/patch/extension-node-toolchain) (legacy Bun branches `patch/extension-node-fallback` and `patch/node-fallback-pi-fabric-compat` remain on remote, retired from replay)
- Bundle an installed extension after its dependencies settle, including a dependency-only `pi update --extensions`. The private decision under the agent directory is what a later process, `pi -e`, and `/reload` reuse. `.pi-extension-load.json` stays a hint. jiti loads the original source when the choice is jiti, the bundle is missing or throws, or a recorded input changed. Same length and a restored mtime are a miss. The JIT stays on.
  - Use case: Extensions that use conditional `exports` or circular CommonJS (semver, minimatch 11, pi-hermes-skill-memory) load from one bundle instead of jiti's resolver.
  - Limits: A variable `import()`, a directory entry, or a missing dependency stays on jiti. Node has no `Bun.build` and records jiti. A dependency refresh uses jiti until the next install prepare. esbuild stays a repository tool and is not on the install path.
  - Details: [Extension loading](extension-loading.md)
  - Patch branch: [`patch/node-extension-runtime`](https://github.com/xz-dev/pi/tree/patch/node-extension-runtime) (replaces legacy `patch/extension-prebundle` in replay; old branch kept on remote)
- An HTTP `timeoutMs` that does not fit in an i64 number of seconds is `EINVAL` before the daemon connects, on every OS. A longer value is not turned into the socket error of a closed port.
  - Patch branch: [`patch/env-http-timeout-range`](https://github.com/xz-dev/pi/tree/patch/env-http-timeout-range)
- Two processes can append to one JSONL session on every release target. `native/session-lock/build.mjs` is the only producer of `session-lock.node`: the release job and every test run compile it for the machine they are on. No platform binary is committed. Publish acceptance fails a target when the staged `pi` does not hold two locks.
  - Patch branch: [`patch/concurrent-session-branches`](https://github.com/xz-dev/pi/tree/patch/concurrent-session-branches)
- The upstream TUI native platform helpers build for maximum runtime performance: `packages/tui/native/darwin/build.sh` and `packages/tui/native/linux/build.sh` compile with `-O3` instead of `-Oz`/`-Os` and keep `-flto`, and `packages/tui/native/win32/build.mjs` uses MinGW `-O3` instead of `-Oz` and MSVC `/O2` instead of `/O1`. The committed prebuilds change only when they are rebuilt.
  - Patch branch: [`patch/tui-native-o3`](https://github.com/xz-dev/pi/tree/patch/tui-native-o3)
- p4-mac CI tries `macos-26` with Xcode 26.6 first and `xcode-27` with Xcode 27.2 only when the first job was cancelled before any step. A failure after a runner was acquired is not run again. The app's floor remains `MACOSX_DEPLOYMENT_TARGET` 26.2. Automatic p4-mac triggers stay paused; a dispatch runs the chain.
  - Patch branch: [`patch/p4-mac-xcode-26`](https://github.com/xz-dev/pi/tree/patch/p4-mac-xcode-26) for the Swift compile fixes. The workflow lives on `ci`.
- `patch/p4-subagent-test-rules` is retired from sync. Upstream `3169854a11` (on `692e4df200`) already compares a missing subagent row with `assert.ok(query === null)`. The branch stays; no test or assertion is removed and no exclusion is added.
- Set `LC_ALL=C.UTF-8`, `LANG=C.UTF-8`, `LANGUAGE=en` at startup so tools, MCP servers, and extension subprocesses run with an English locale while Pi's own UI locale stays unchanged. Override with global `envOverrides` (`KEY=VALUE` list, replaces the default); `[]` disables.
  - Use case: English diagnostics can take fewer tokens when Pi sends tool output to the model. Savings depend on the tool, language and tokenizer. This does not translate output from tools that ignore the locale.
  - Patch branch: [`patch/env-overrides`](https://github.com/xz-dev/pi/tree/patch/env-overrides)

- Drain already-queued output before ending native process collection at the post-exit silence deadline.
  - Use case: Preserve final protocol bytes when the process runner resumes after its deadline with output already queued.
  - Limits: The existing 100 ms silence grace is unchanged; silent descendant-held pipes still stop after that grace.
  - Patch branch: [`patch/env-process-output-drain`](https://github.com/xz-dev/pi/tree/patch/env-process-output-drain)

## Internal and CI-only

Patches with no direct user-facing surface: test stability, fork CI plumbing, benchmark bounds.

- [`patch/roam-terminal-archive`](https://github.com/xz-dev/pi/tree/patch/roam-terminal-archive) waits for the host to delete archived terminal rows after the daemon reports no terminals. The test still requires an empty result.

- [`patch/roam-vault-archive-boundary`](https://github.com/xz-dev/pi/tree/patch/roam-vault-archive-boundary) tags each archive with its own manifest sequence in the Roam secrets vault migration test. The test keeps the strict restore and file key checks.

- Preserve `BUN_BE_BUN=1` for child processes that query package metadata using the standalone executable. Apply the same noninteractive Git and SSH settings as upstream `f083a529f3` after merging the child environment.
  - Patch branch: [`patch/embedded-bun-capture-env`](https://github.com/xz-dev/pi/tree/patch/embedded-bun-capture-env)

- Bind the offline Radius test credential to the default gateway. Upstream `a777bd5ff2` requires the issuing gateway before importing a credential's cached catalog. Retire this test-only patch once the upstream fixture records its gateway.
  - Patch branch: [`patch/radius-credential-gateway-fixture`](https://github.com/xz-dev/pi/tree/patch/radius-credential-gateway-fixture)

- The llama.cpp chat-completions mock answers a compressed probe with HTTP 400 and checks the original JSON the client resends. The assertions on that body are unchanged.
  - Patch branch: [`patch/llama-compression-probe`](https://github.com/xz-dev/pi/tree/patch/llama-compression-probe)

- Retired `patch/chord-registry-gc-observation`: upstream `cd5e3d2a6242250db693d1a3e49bb7a3184c76c9` captures test WeakRefs before releasing readers, and `7e713da291119a91bdf91b0f8bba1bb801782fc9` gives file-summary fixtures deterministic timestamps. The upstream collection and exact ordering assertions remain; no skip is added.


- Diagnose native environment tests with an independent build-target architecture oracle, retained-output tool fixtures, per-stream output equality, real foreground-job readiness and monotonic cold listing cancellation/recovery observations.
  - Limits: Listing setup preserves all 10,100 entries and has its own measured 60000ms bound; the cold daemon request, actual aborted error and both same-connection recoveries retain their separate 5000ms operation deadline. Foreground readiness retains 100 polls at 20ms and the 20000ms case deadline. Independent stdout/stderr arrival order is not an equality oracle; exact content per stream, successful tool results, missing-file rejection and nonzero exit remain checked. Darwin wrong-target JSON exposes actual child status and selected failures only after strict equality-rejection checks. Observations do not prove REQUEST/CANCEL transmission or child exit.
  - Patch branch: [`patch/env-native-test-fixtures`](https://github.com/xz-dev/pi/tree/patch/env-native-test-fixtures)
- Give Chord's `ends a batch at BATCH_BYTES` sync test a 30 s timeout. It moves about 24 MB and passes the default 5 s on loaded CI runners (upstream CI and the fork's release validation both failed on it). Assertions are unchanged; retire the patch when upstream fixes the timeout.
  - Patch branch: [`patch/chord-sync-test-timeout`](https://github.com/xz-dev/pi/tree/patch/chord-sync-test-timeout)
- Retry a Windows file replacement that loses a sharing race. The pi-env daemon renames a temporary file over its target; while antivirus, the search indexer or another watcher holds the target open without delete sharing, Windows answers `ERROR_ACCESS_DENIED`, `ERROR_SHARING_VIOLATION` or `ERROR_LOCK_VIOLATION`, which the `watch reports a missing file's creation, changes, replacement and deletion` conformance test saw as `EPERM` on a hosted runner (Environments run 48460003903, attempt 1). The daemon now repeats the rename on exactly those errors, only for a plain, writable target file, with pauses of 10, 20, 40, 80, 160 and 320 ms (about 0.6 s in all), as Node's `graceful-fs` does. Any other error, a directory or read-only target, and a rename still refused after the last attempt are reported unchanged, so the test and its assertions are untouched and no skip is added.
  - Patch branch: [`patch/env-windows-rename-retry`](https://github.com/xz-dev/pi/tree/patch/env-windows-rename-retry)
- Wait for streamed JSON snapshots to be released before checking for leaks. Upstream `25e80e2cc1` uses `collectUntilReleased` in `streaming-tool-arguments.test.ts` only. The patch reuses that helper in `streaming-json.test.ts` and `isCollected` instead of assuming four garbage collections suffice. `memory-helpers.test.ts` checks immediate release, delayed release and a genuinely retained target. The release assertions still require every target to be gone.
  - Patch branch: [`patch/ai-gc-weakref-settle`](https://github.com/xz-dev/pi/tree/patch/ai-gc-weakref-settle)
- Retry only infrastructure failures, only for the failed jobs, and only a bounded number of times: [CI infrastructure retry](ci-infra-retry.md) classifies each failed job from its conclusion, annotations and failing step log (runner lost or shut down, no hosted runner acquired, network, download or toolchain-fetch error) and reruns the failed jobs of Publish (up to attempt 20 for capacity, 5 for a lost runner, 4 for network) and of CI, Environments, Esc Abort Integration, Slow Hook Integration, Nix and Scoop Bucket (6, 3 and 3). A failing test, assertion or compile error, a cancellation by a person or a newer push, and a run that is no longer the tip of `main` are never retried.
- Make the coalesced-reload auth-storage test deterministic by writing a different-size payload, so mtime-tick collisions cannot make the reader take the stale cached path.
  - Patch branch: [`patch/quarantine-auth-storage-flake`](https://github.com/xz-dev/pi/tree/patch/quarantine-auth-storage-flake)
- Bound and report startup benchmarks: emit synchronous startup stage/completion markers, exit benchmark runs without waiting on arbitrary handles, and bound fd/rg version probes.
  - Patch branch: [`patch/startup-benchmark-exit`](https://github.com/xz-dev/pi/tree/patch/startup-benchmark-exit)
- macOS release jobs: all three darwin targets (`darwin-arm64`, `darwin-x64-baseline`, `darwin-x64-modern`) are cross-compiled and packaged on `ubuntu-24.04` with pinned zig 0.15.2 and cargo-zigbuild 0.25.1 (launcher and procward keep deployment targets arm64 11.0 / x64 10.12; `session-lock.node` is built for macOS 13.5). The mandatory Release pipeline no longer acquires any macOS runner: darwin gets a Linux structural check (Mach-O architecture and deployment targets, arm64 code signature present, ending at EOF with matching page hashes, bundled `node` byte-identical to the pinned official build, clipboard helper byte-identical to the committed prebuild, system-node ZIP modes and empty-PATH exit 127) instead of a native smoke, and darwin is left out of the mandatory signed self-update matrix. `binary-acceptance.json` records each darwin target as `status: "not_run"`, `reason: "cross_packaged_on_linux"` with the Linux packager and the structural results, never as `passed` and never with a macOS runner. The other 11 targets keep their native acceptance and self-update gates unchanged. Native macOS smoke and signed self-update of a published tag or an attested run candidate remain available on demand through the manual `macOS Manual Verify` workflow. The acceptance record must match the executable inside the published ZIP. A DNS failure in one Darwin job is not a reason to skip the installed-extension check. Publish Runner Retry reruns only the failed jobs, and only when every failed job was an infrastructure failure ([policy](ci-infra-retry.md)); it never reruns a failed check or test.
  - Details: [spec](../openspec/specs/macos-release-pipeline/spec.md)
  - Branch: [`ci`](https://github.com/xz-dev/pi/tree/ci)

The Esc and manual-retry patches share [`patch/agent-run-failure-seam`](https://github.com/xz-dev/pi/tree/patch/agent-run-failure-seam). Managed tool executions are integrated before those two patches, and `patch/esc-abort` carries the managed-execution abort drain. See [downstream maintenance](../MAINTAIN.md) for the current integration rules.

## Temporarily disabled

- `patch/env-http-response-release` is retired from sync. Upstream `f8267c8ee1` (ancestor of `cda642303c`) drops `send()`'s promise settlers the same way, and `packages/env/src/http.ts` matches the patch tip. The branch stays; no test or assertion is removed and no exclusion is added.

- `patch/retired-model-fixtures` is retired from sync after upstream `a5b95c1218` and `007601739f` updated the catalog-dependent tests. Downstream-only fixtures remain on their owning patch branches.

- `patch/model-catalog-test-fixtures` is retired from sync because upstream now supplies the Xiaomi MiMo 2.6 fixture updates. Tests and assertions remain upstream; no skip is added. The retained source differs only in descriptive names.

- `patch/tui-synchronized-cursor-fleet` is temporarily retired from generated `main`. Its synchronized-output implementation can emit excessive terminal data and now conflicts with upstream's bounded main-screen writer. The source branch remains retained for a corrected design and independent validation; do not mask the product conflict with a CI resolver.

## Removed patches

- `patch/env-connection-close-windows` is no longer integrated. Upstream `f364f48035` publishes the daemon PID atomically and checks that the process is gone when `Connection.close()` resolves on all platforms. The POSIX fixture still delays exit. The source branch is retained.
- `patch/mimo-thinking-toggle-test` is no longer integrated: upstream now contains the identical Xiaomi replay assertion correction. The source branch is retained; the replay and thinking-toggle checks remain enabled upstream.
- Provider-transparent Responses remote compaction and its dependent pre-provider compaction patch have been removed, and both source branches have been permanently deleted. Classic compaction remains the default path. A third-party extension such as [`@ogulcancelik/pi-codex-compaction`](https://github.com/ogulcancelik/pi-extensions) can provide Codex-native remote compaction without adding provider-specific behavior to core.
- The remote-client run-end wait patch has been retired: upstream now waits on `run_end`/`run_suspend` operation boundaries before resolving an accepted prompt response (`operationBoundaries`/`boundaryWaiters` in `packages/coding-agent/src/experimental/client.ts`), which covers the same transcript-lifecycle guarantee without a timeout heuristic. The source branch is kept as `retired/remote-client-run-end-wait`.
