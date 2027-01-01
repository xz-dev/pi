# xz-dev/pi

This is a downstream distribution fork of [earendil-works/pi](https://github.com/earendil-works/pi).

> [!IMPORTANT]
> An agent runtime must be built by people who genuinely understand operating systems. Otherwise, it can end up damaging your computer.

> [!NOTE]
> 🌟 Star this fork to show your support for its direction and encourage change in upstream Pi.
>
> All patches in this fork are free to submit upstream directly, or to use as a reference for your own upstream PR. I waive any code ownership over these downstream patches; please credit [this repository](https://github.com/xz-dev/pi) as the source in your PR.

It tracks upstream `main` with a minimal downstream patch stack, using [downstream-fork-maintain-skill](https://github.com/xz-dev/downstream-fork-maintain-skill) as the blueprint for ongoing maintenance.

> [!WARNING]
> This fork relies heavily on vibe coding. Logic changes are manually reviewed, and tests are also written by AI under human direction before the full test gate is run.
>
> Almost none of the code in this fork is handwritten by xz-dev. Do not use this distribution if you are uncomfortable with AI-assisted development.

Release platforms (one `pi-<target>.zip` each, see [Installation](#installation)):

| OS | Release assets |
| --- | --- |
| Linux glibc | `linux-x64-gnu-baseline`, `linux-x64-gnu-modern`, `linux-arm64-gnu` |
| Linux musl | `linux-x64-musl-baseline`, `linux-x64-musl-modern`, `linux-arm64-musl` |
| macOS | `darwin-x64-baseline`, `darwin-x64-modern`, `darwin-arm64` |
| Windows | `windows-x64-baseline`, `windows-x64-modern`, `windows-arm64` |
| FreeBSD 15.1+ | `freebsd-x64`, `freebsd-arm64` |
| Android (Termux / adb / native apps) | `android-arm64`, `android-arm`, `android-x64`, `android-x86` |

## Downstream changes

Highlights only; full details with use cases, limits, and patch branches: [docs/downstream-changes.md](docs/downstream-changes.md).

Features:

- Single executable, no system Node.js needed (private Node.js v26.15.1 runtime + V8 compile cache, long-term runtime reuse, strict environment isolation), plus a `system-node` variant (`pi-<target>-system-node.zip`) built and tested in the same run for every OS/CPU
- Node distribution carries its own copies of the host SDK packages under the official names, so extension child processes load this fork's built modules rather than a separate official install of the same name
- [Nix installation](#nix) from fixed, authenticated Release archives
- FreeBSD support (official `pkg.freebsd.org` Node runtime with bundled ports libs, ICU data for `npm`/`npx`/`corepack`, and cross-built X11 clipboard helper)
- Android 4-arch support (`arm64`, `arm`, `x64`, `x86`, Termux Node.js 26.15.1 with bundled libs, OpenSSL config/CA roots, and static musl `procward` helpers)
- Resume interrupted work (`/retry`, eligible sessions also recover on startup). A later model selection or extension `custom` state does not block a safe continuation
- WebSocket recovery and incremental context for OpenAI Responses and Codex
- [Response checkpoints](docs/downstream-changes.md#response-checkpoints) across reconnects and session restarts
- Lossless [request-body compression](docs/request-compression.md) for model JSON posts and Responses WebSocket frames, with the active algorithm beside the protocol
- [Process ownership](docs/downstream-changes.md#process-ownership) with [procward](https://github.com/xz-dev/procward): Pi stops owned process trees when their task or Pi exits, and reaps an ordinary command's background jobs with that command. Cleanup is best effort on macOS. Use `process_list` and `process_kill` to manage tasks, or `--no-process-ownership` to opt out. On slow hosts and Android kernels without `CONFIG_PROC_CHILDREN`, Pi reads already-queued `READY` records without waiting for observer worker startup and falls back to `/proc` scanning.
- Custom fail-fast patterns for terminal gateway errors
- Actual connection and request mode beside Working (`SSE`, `WS/full`, `WS/continuation`, or another reported protocol)
- Detach long tool calls, keep chatting (`tool_task`). Use `long_turn` only when the call must run asynchronously and is expected to take more than a minute; otherwise call the tool directly
- [Session activity for extensions](docs/downstream-changes.md#session-activity-for-extensions): detect ordinary and long-turn tasks still running after the foreground accepts input
- [Session disk compression](docs/downstream-changes.md#session-disk-compression): sessions stay plain JSONL; `/session-disk-compression` helps set up transparent OS or filesystem compression
- Optional background compaction: keep working while summarizing (`/settings`, off by default)
- Thinking shown as one preview line (`Ctrl+T` to expand)
- [Immediate prompt feedback](docs/downstream-changes.md#prompt-feedback): see the submitted text while hooks run, press the interrupt key to put that text back before it is sent, and expand queued messages with `Ctrl+O` or a fullscreen click
- Smaller input dock when reading fullscreen history
- See where each message came from (you, extension, RPC, SDK)
- [Typed commands instead of expansions](docs/downstream-changes.md#tui-and-display): `/review a.ts` stays `/review a.ts` in chat, `/tree`, `/fork` and history, and prompt templates fold into a `[prompt]` card (the model still gets the full text)
- [Idle interrupt hook](docs/downstream-changes.md#tui-and-display): extensions hear `app.interrupt` only when that key reaches the main editor while the agent is idle
- [Self-update and mirrors](docs/updating.md) (`pi update --self`, `--mirror`)
- [Update retries](docs/updating.md#automatic-retries) with 3, 6 and 12 second waits
- [Verified downloads](docs/updating.md#verification-backups-and-managed-installs) (Sigstore signatures)
- [Prebundled extensions](docs/extension-loading.md): `pi install` and `pi update --extensions` prepare each entry after dependencies settle. A later process reuses that private decision, including `pi -e` and `/reload`, when the input bytes still match. A missing bundle, a bundle that throws, or an input that changed loads through jiti. The JIT stays on; bytecode, transpile, and rewrite caches stay separate
- [Install and run extensions without preinstalling Node.js or npm](docs/extension-node-fallback.md)
- [Codemode in the standalone binary](docs/codemode-standalone.md): the worker is embedded, and every release target checks a script result with no source tree
- [Distribution packages](docs/downstream-changes.md#distribution-defaults) stay off until personal settings set `enableBuiltinPackages` to `true`. The optional [pi-edit-whitespace](https://github.com/xz-dev/pi-edit-whitespace) plugin highlights trailing spaces (`·`) and tabs (`⇥`) on added and removed lines in `edit` previews and results.
- [Update extension dependencies](docs/updating.md#extension-dependencies) even when the extension itself hasn't changed
- [Use English tool output](docs/downstream-changes.md#extensions-and-environment) to save tokens without changing Pi's UI language
- [Hide startup diagnostics by default](docs/downstream-changes.md#tui-and-display)
- [Refresh model catalogs](docs/downstream-changes.md#models-and-providers) with `Ctrl+R` in `/model` or `/scoped-models`, or from the CLI with `pi --list-models --refresh`
- [Set a default thinking level for each model](docs/downstream-changes.md#models-and-providers) in `/settings`
- [Model and thinking switch notices](docs/downstream-changes.md#model-and-thinking-switches) stay at the bottom until the switch applies, then freeze in place
- Per-skill automatic invocation controls; manual `/skill:<name>` stays available
- Detect slow extensions (opt-in)
- Clean old binary backups in the install directory (`pi update --clean`)
- Nix/Scoop/ebuild installs blocked from self-update fights

Fixes:

- A bare `pi --version` or `pi -v` skips starting the process owner. Help still loads extension flags under [process ownership](docs/process-ownership.md).
- [Discover slash-command arguments](docs/downstream-changes.md#tui-and-display) with Space or a second Tab, without typing a prefix
- Esc aborts stuck hooks and streams ([#6234](https://github.com/earendil-works/pi/issues/6234)). A focused overlay, including Escape that closes it, gets the key first; extensions can watch what it did not consume
- Ctrl-D quits during the Radius startup intro. Ctrl-C still only leaves that animation
- OpenAI Responses (including Codex and Azure) leaves the output limit to the server by default. Pi no longer shrinks an explicit `maxTokens` limit based on estimated context usage.
- For adapters that size output locally, Pi reserves 1% of the context window instead of 4,096 tokens. It keeps the existing input estimation margin and requests at least 1,024 output tokens unless the model or caller sets a lower limit. Automatic compaction is unchanged.
- Pi gives the model one chance to reissue a truncated tool call before returning control to session recovery. It never executes the partial call.
- Provider errors stay visible during retries without fake tool failures
- Selection panels fit small screens and phone keyboards
- No wasted summary after a finished answer
- Compaction summaries survive `/tree` navigation to retained messages
- [Restore the startup model and cycling list](docs/downstream-changes.md#models-and-providers) when an extension's catalog becomes available in the background
- Context % stays right after model list refresh
- Model picker keeps your selection during refresh
- Lower copying overhead in Node.js for [extension context hooks](docs/downstream-changes.md#extensions-and-environment) in long sessions
- Empty messages from extensions no longer break Gemini
- Two processes can append to one session on every release target. Tests and the publish build compile that target's session lock; a missing addon fails the run
- [Windows HTTP cancellation](docs/downstream-changes.md#extensions-and-environment) uses the environment daemon's connected socket so a blocked read can stop
- An HTTP timeout that no OS clock can schedule is rejected before the daemon connects

## Installation

xz-dev Pi is distributed through immutable [GitHub Releases](https://github.com/xz-dev/pi/releases). The core Release matrix covers 14 targets: FreeBSD amd64 and arm64; Darwin x64 baseline/modern and arm64; Linux GNU and musl x64 baseline/modern and arm64; and Windows x64 baseline/modern and arm64, named `pi-<target>.zip` (each holding the single-file launcher executable `pi` or `pi.exe`). Android adds 4 architecture targets (`android-arm64`, `android-arm`, `android-x64`, `android-x86`). Every OS/CPU target also emits a `pi-<target>-system-node.zip` variant in the same packaging run, sharing the exact same app tree without a bundled Node.js runtime (using the first supported `node` on `PATH`, or exiting 127 when absent). Most targets bundle official `nodejs.org` v26.15.1 builds; `linux-arm64-musl` uses `unofficial-builds.nodejs.org`. Both Linux variant families are now portable across libc environments: `linux-*-gnu` bundles pinned Debian 13 (`trixie`) glibc 2.41 + GCC runtime + `libnss_compat` + `libxcb` libraries (`DT_RPATH` + relocated `PT_INTERP`, minimum kernel 3.2.0 x64 / 3.7.0 arm64, unaffected by `gcompat`), while `linux-*-musl` remains in the release matrix and bundles pinned Alpine musl loader and C++ runtime libraries so it runs on glibc hosts too. On Linux, both `pi-node-launcher` and `procward` are statically linked against musl (including in `system-node` variants). FreeBSD bundles official `pkg.freebsd.org` packages with ports shared libs, ICU data, and X11 libraries; Android bundles Termux Node.js 26.15.1 packages with OpenSSL config/CA roots and a static musl `procward` helper. On Linux, `gnu` is recommended as the default (faster, official Node.js build, also runs on Alpine/musl), and `musl` remains available for musl-native environments. The extracted bundled executable is the complete product with no external Node.js, Bun, npm, or package manager required.

The launcher verifies and caches the bundled Node.js runtime and app separately in the user's platform data directory. Releases with the same runtime digest reuse the extracted runtime. Linux clipboard access requires an available X11 display. Its absence does not prevent basic CLI or TUI startup.

### Linux and macOS

```bash
# Download the matching pi-<target>.zip from the latest Release, then:
unzip pi-<target>.zip
./pi --version
# Optionally install it on PATH:
mv pi ~/.local/bin/pi
```

### Nix

```sh
nix run github:xz-dev/pi/nix
# Or install into your profile:
nix profile add github:xz-dev/pi/nix
nix profile upgrade pi
```

The generated `nix` branch packages a fixed prebuilt Release, not source from the selected Git revision. It advances only after the Release manifest passes Sigstore verification and native Nix builds and CLI checks pass. Pin a commit from that branch for an exact installation. The flake on `ci`/`main` is the packaging template and can refer to an older Release.

Flake packages cover Linux x64/arm64 and macOS x64/arm64. Linux uses Nixpkgs `buildFHSEnv` so the executable and its embedded native helpers share the Nix library closure. **Bubblewrap user namespaces must be available**: restrictive containers and Ubuntu AppArmor policies can block startup. An administrator must allow that mechanism; installing Pi does not change host security settings. FreeBSD and musl `callPackage` mappings are not native-validated flake outputs.

An adjacent `.nix.managed.lock` blocks `pi update --self`, including `--force`, before any download. Upgrade Pi through Nix instead; extension and model updates remain available.

### FreeBSD

Download `pi-freebsd-x64.zip` (amd64) or `pi-freebsd-arm64.zip` (arm64) on FreeBSD 15.1 or newer, then:

```sh
pkg install fd-find ripgrep
unzip pi-freebsd-<arch>.zip
./pi --version
```

`fd-find` is the Rust search tool, not FreeBSD's unrelated `fd` package. Bash is optional: command tools fall back to `/bin/sh`. No Node.js or Bun installation is needed. The X11 clipboard helper ships with bundled `libxcb`, `libXau`, and `libXdmcp` libraries; Wayland clipboard reads still use `pkg install wl-clipboard`. Without a display, copy uses terminal OSC 52; availability depends on the terminal.

### Windows Scoop

```powershell
$scoopRoot = (Resolve-Path (Join-Path (scoop prefix scoop) '..\..\..')).Path
$bucket = Join-Path $scoopRoot 'buckets\xz-dev'
git clone --branch scoop --single-branch https://github.com/xz-dev/pi.git $bucket
scoop install xz-dev/pi
```

Scoop installs the x64 `modern` ZIP, or the native arm64 ZIP on Windows arm64, and shims the extracted `pi.exe`. Update with `scoop update pi`.

The Scoop install writes an empty `.scoop.managed.lock` next to the executable, so `pi update --self` refuses and points at `scoop update pi` instead; scoop owns the upgrade. Direct ZIP downloads carry no lock file and keep self-update enabled.

### Windows PowerShell

```powershell
# Download the matching pi-<target>.zip from the latest Release, then:
Expand-Archive pi-<target>.zip -DestinationPath pi
.\pi\pi.exe --version
```

### Exact Release installation

Download `pi-<target>.zip` from the exact `xz-v<VERSION>` Release instead of Latest, then extract and run it using the same commands above. Minimal Debian/Ubuntu images need `apt install unzip` first; `bsdtar -xf pi-<target>.zip` also works.

Release assets include the 14 bundled `pi-<target>.zip` archives, the 4 Android `pi-android-<arch>.zip` archives, and a `pi-<target>-system-node.zip` for every OS/CPU, plus `SHA256SUMS`, `attestation-subjects.jsonl`, and `binary-acceptance.json` (all 14 targets). GitHub build-provenance attestations cover 40 subjects: those 36 ZIPs, the manifest, the acceptance record, the notices, and `SHA256SUMS`. Scoop and Nix installs are channel-managed and refuse `pi update --self`.

### Install through a GitHub mirror

Follow the [mirror installation and verification guide](docs/updating.md#install-through-a-mirror).
Use an independently trusted `gh` to verify the exact archive, workflow identity
and full source commit **before extraction or execution**. Missing or invalid
proof means stop; a mirror must not supply the verifier or a replacement trust root.

### Update

For the standalone executable:

```sh
pi update --self        # Pi itself
pi update --extensions  # Packages; dependency refresh requires patch/plugin-dependency-updates
pi update --models      # Pi-managed model catalogs
```

`pi update --extensions` lists every refreshed runtime dependency, for npm and Git sources alike, as `<dep> (dependency of <source>) <from> -> <to>`.

Failed eligible operations retry after **3, 6 and 12 seconds**, without repeating
successful siblings or bypassing verification. See the
[update guide](docs/updating.md) for retry scope, mirrors, saved preferences,
package sources, mandatory signatures, backups and managed-install limits.

### Building without the native X11 helper

For package-manager builds such as Gentoo `USE=-X`, pass `--without-x11` to `scripts/build-binaries.sh`. Linux and FreeBSD executables then omit the native X11 clipboard helper; musl builds also no longer need `--clipboard-musl-dir`. The default build and macOS/Windows native helpers are unchanged. This option does not disable command-line clipboard fallbacks such as `wl-paste` or `xclip`.

```bash
bash scripts/build-binaries.sh --platform linux-x64-gnu-baseline --without-x11
```

### Source checkout

A documented source installation uses the xz-dev checkout and is user-managed. Source/npm execution requires Node.js **22.22.2+ within 22.x, 24.15.0+ within 24.x, or 26+** (`^22.22.2 || ^24.15.0 || >=26.0.0`) for the hardened Sigstore verifier. Bundled Release executables include Node.js and do not require a system installation.

```bash
git clone https://github.com/xz-dev/pi.git
cd pi
npm ci --ignore-scripts
npm run build
cd packages/coding-agent
npm link
```

For this installation, `pi update --self` never runs a package-manager update and never queries official upstream Release/update sources; it prints xz-dev source-checkout update instructions that you run yourself.

## Automation upstream sync

Release CI signs accepted candidates before self-update acceptance on native, offline musl, and FreeBSD runners; publication waits for these update gates. Signature-gated update acceptance and publication run only on `refs/heads/main`. A non-main `workflow_dispatch` can build and smoke-test, but cannot pass the main-only release identity policy and therefore skips those signed-update/publication jobs.

See [`MAINTAIN.md`](MAINTAIN.md) for the authoritative downstream branch ownership, rebuild, publication, recovery, and patch-retirement rules. Upstream now supplies the websocket test dependencies; the never-published test-only repair input is retired, while real Chord websocket and thinking-preview gates remain enabled. Upstream now supplies the Xiaomi model-fixture updates, so the duplicate [`patch/model-catalog-test-fixtures`](https://github.com/xz-dev/pi/tree/patch/model-catalog-test-fixtures) input is retired. Its source ref is retained; the tests and their assertions remain upstream.

Twice daily, [Upstream Sync](https://github.com/xz-dev/pi/actions/workflows/upstream-sync.yml) rebuilds `main` from the latest `https://github.com/earendil-works/pi.git` `main`, then integrates the maintenance overlay and feature/fix branches in a fixed order:

- 01:28 Asia/Shanghai
- 13:28 Asia/Shanghai

Before a lease-protected update of `main`, the workflow installs dependencies, hydrates model data, builds, checks, runs focused integration regressions, validates the exact GitHub Release candidate, audits production and development dependencies, and verifies production dependency signatures. Conflicts, empty integrations, failed blocking gates, or a changed remote lease leave `main` unchanged. Dependency audits and production signature checks are currently advisory (`continue-on-error`); their failure alone does not block the rebuild. A successful push triggers the full [CI](https://github.com/xz-dev/pi/actions/workflows/ci.yml), [Esc Abort Integration](https://github.com/xz-dev/pi/actions/workflows/esc-abort-integration.yml), and [Publish GitHub Release](https://github.com/xz-dev/pi/actions/workflows/publish-github-release.yml) workflows for the rebuilt commit.

### Infrastructure retries

When a hosted runner is lost or never acquired, or a job dies on a network, download or toolchain-fetch error, [Publish Runner Retry](.github/workflows/publish-runner-retry.yml) and [CI Infra Retry](.github/workflows/ci-infra-retry.yml) rerun only the failed jobs, a bounded number of times. A failing test, assertion or compile error, a cancellation by a person or a newer push, and a run that is no longer the tip of `main` are never retried; flaky tests are fixed at the source. Policy, caps and the list of recognised failures: [docs/ci-infra-retry.md](docs/ci-infra-retry.md).

## Friends

- [LINUX DO](https://linux.do/)

## License

This downstream distribution fork is licensed under [AGPL-3.0-only](LICENSE), retaining upstream MIT/BSD copyright and license notices.


### Forks and the Google AI Ultra plan sign-in

pi's Google AI Ultra plan sign-in uses a Google OAuth client that Google approved for pi only (`PI_GOOGLE_AI_ULTRA_CLIENT` in [`packages/coding-agent/src/core/client-identity.ts`](packages/coding-agent/src/core/client-identity.ts)). Forks and other apps built on pi's packages must register their own Google OAuth client and replace pi's. `@earendil-works/pi-ai` ships no client; see "OAuth Providers" in [`packages/ai/README.md`](packages/ai/README.md#oauth-providers).

<p align="center">
  <a href="https://pi.dev">pi.dev</a> domain graciously donated by
  <br /><br />
  <a href="https://exe.dev"><img src="packages/coding-agent/docs/images/exy.png" alt="Exy mascot" width="48" /><br />exe.dev</a>
</p>
