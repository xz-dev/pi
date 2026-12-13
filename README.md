# xz-dev/pi

This is a downstream distribution fork of [earendil-works/pi](https://github.com/earendil-works/pi).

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
| FreeBSD 14.3+ | `freebsd-x64`, `freebsd-arm64` |

## Downstream changes

Highlights only; full details with use cases, limits, and patch branches: [docs/downstream-changes.md](docs/downstream-changes.md).

Features:

- Single executable, no Node.js needed (Bun JIT + precompiled bytecode)
- [Nix installation](#nix) from fixed, authenticated Release archives
- FreeBSD support
- Resume interrupted work (`/retry`, eligible sessions also recover on startup). A later model selection or extension `custom` state does not block a safe continuation
- WebSocket recovery and incremental context for OpenAI Responses and Codex
- [Response checkpoints](docs/downstream-changes.md#response-checkpoints) across reconnects and session restarts
- Lossless [request-body compression](docs/request-compression.md) for model JSON posts and Responses WebSocket frames, with the active algorithm beside the protocol
- [Process ownership](docs/downstream-changes.md#process-ownership) with [procward](https://github.com/xz-dev/procward): Pi stops owned process trees when their task or Pi exits, and reaps an ordinary command's background jobs with that command. Cleanup is best effort on macOS. Use `process_list` and `process_kill` to manage tasks, or `--no-process-ownership` to opt out.
- Custom fail-fast patterns for terminal gateway errors
- Actual connection and request mode beside Working (`SSE`, `WS/full`, `WS/continuation`, or another reported protocol)
- Detach long tool calls, keep chatting (`tool_task`). Use `long_turn` only when the call must run asynchronously and is expected to take more than a minute; otherwise call the tool directly
- [Session activity for extensions](docs/downstream-changes.md#session-activity-for-extensions): detect ordinary and long-turn tasks still running after the foreground accepts input
- [Session disk compression](docs/downstream-changes.md#session-disk-compression): sessions stay plain JSONL; `/session-disk-compression` helps set up transparent OS or filesystem compression
- Optional background compaction: keep working while summarizing (`/settings`, off by default)
- Thinking shown as one preview line (`Ctrl+T` to expand)
- [Immediate prompt feedback](docs/downstream-changes.md#prompt-feedback): see the submitted text while hooks run and expand queued messages with `Ctrl+O` or a fullscreen click
- Smaller input dock when reading fullscreen history
- See where each message came from (you, extension, RPC, SDK)
- [Typed commands instead of expansions](docs/downstream-changes.md#tui-and-display): `/review a.ts` stays `/review a.ts` in chat, `/tree`, `/fork` and history, and prompt templates fold into a `[prompt]` card (the model still gets the full text)
- [Idle interrupt hook](docs/downstream-changes.md#tui-and-display): extensions hear `app.interrupt` only when that key reaches the main editor while the agent is idle
- [Self-update and mirrors](docs/updating.md) (`pi update --self`, `--mirror`)
- [Update retries](docs/updating.md#automatic-retries) with 3, 6 and 12 second waits
- [Verified downloads](docs/updating.md#verification-backups-and-managed-installs) (Sigstore signatures)
- [Prebundled extensions](docs/extension-loading.md): `pi install` and `pi update` record a load plan and, in the compiled binary, a `Bun.build` bundle. A missing bundle, a bundle that throws, or an install whose revision (commit or version, plus lockfile digests) no longer matches the plan, loads through jiti
- [Install extensions without npm or Node](docs/extension-node-fallback.md), including a local plugin prepared outside Pi; its manifest, lock, and install tree stay unchanged. Extension callbacks see a prepended `node`, `npm`, `npx`, and `corepack` toolchain (Node 24+; `.cmd` shims on Windows, with the same `auto` default), including CommonJS `require()` (the package's own `module.exports`, including a circular require such as semver's `Comparator`, on Linux and Windows) and `.js` entries such as pi-fabric. The default `auto` mode reruns a fast Bun incompatibility on a real Node (downloading a managed Node 24 into the agent directory when none is installed and a `node` command needs an API Bun lacks, such as pi-fabric's daemon, so the default `agents.run` runner works on a machine without Node; `PI_EXTENSION_NODE_TOOLCHAIN_DOWNLOAD=0` turns that off; SIGTERM/SIGINT/SIGHUP to a shimmed command also stop that rerun) and restores a snapshot of `node_modules` and lockfiles first; `bundled` never reruns, and `extensionNodeToolchain: "system"` or `PI_EXTENSION_NODE_TOOLCHAIN=system` keeps a real Node first
- [Codemode in the standalone binary](docs/codemode-standalone.md): the worker is embedded, and every release target checks a script result with no source tree
- [Distribution packages](docs/downstream-changes.md#distribution-defaults) stay off until personal settings set `enableBuiltinPackages` to `true`
- [Update extension dependencies](docs/updating.md#extension-dependencies) (available only in builds containing `patch/plugin-dependency-updates`; older binaries lack dependency refresh): compatible registry updates and eligible Git HEAD/branch changes even when the extension itself has not changed; manager-specific limits apply
- English locale for tools, keeps your UI language
- Quieter startup screen
- [Refresh model catalogs](docs/downstream-changes.md#models-and-providers) with `Ctrl+R` in `/model` or `/scoped-models`, or from the CLI with `pi --list-models --refresh`
- Per-model thinking level picker, sorted and preselected
- [Model and thinking switch hints](docs/downstream-changes.md#model-and-thinking-switches) (preview the latest switch, then show the value used)
- Per-skill automatic invocation controls; manual `/skill:<name>` stays available
- Detect slow extensions (opt-in)
- Clean old binary backups in the install directory (`pi update --clean`)
- Nix/Scoop/ebuild installs blocked from self-update fights

Fixes:

- [Discover slash-command arguments](docs/downstream-changes.md#tui-and-display) with Space or a second Tab, without typing a prefix
- Esc aborts stuck hooks and streams ([#6234](https://github.com/earendil-works/pi/issues/6234)). A focused overlay, including Escape that closes it, gets the key first; extensions can watch what it did not consume
- Ctrl-D quits during the Radius startup intro. Ctrl-C still only leaves that animation
- Provider errors stay visible during retries without fake tool failures
- Selection panels fit small screens and phone keyboards
- No wasted summary after a finished answer
- Compaction summaries survive `/tree` navigation to retained messages
- Models from extensions load before startup
- Context % stays right after model list refresh
- Model picker keeps your selection during refresh
- Empty messages from extensions no longer break Gemini

## Installation

xz-dev Pi is distributed through immutable [GitHub Releases](https://github.com/xz-dev/pi/releases). Each Release ships 14 ZIP archives: FreeBSD amd64 and arm64; Darwin x64 baseline/modern and arm64; Linux GNU and musl x64 baseline/modern and arm64; and Windows x64 baseline/modern and arm64, named `pi-<target>.zip`. Each ZIP holds exactly one file, the single-file executable `pi` (`pi.exe` on Windows). The x64 `baseline` and `modern` names are compatibility aliases for the same runtime-dispatched Bun target; they no longer select separate AVX2 and baseline implementations. On Linux, choose `gnu` for glibc systems and `musl` for musl systems. The extracted executable is the complete product; there is no wrapper and no companion `pi-native` binary. No Node.js, Bun, npm, package manager, or generated installer script is required.

The executable embeds Bun's JIT runtime and precompiled JavaScript bytecode. All 14 Release targets use `--minify --bytecode --format=esm`, moving parsing and initial bytecode generation to build time without disabling runtime JIT.

The executable materializes its embedded runtime assets (docs, themes, native clipboard helper) into a per-user tmpdir cache at `os.tmpdir()/pi-resources-<uid>/<target>/<version>` on first use; a nonempty cache directory is reused as-is. Linux clipboard support follows upstream: the native X11 helper uses the system's `libxcb.so.1` and an available X11 display. Their absence does not prevent basic CLI or TUI startup; clipboard availability and fallback tools depend on the desktop environment.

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

Download `pi-freebsd-x64.zip` (amd64) or `pi-freebsd-arm64.zip` (arm64) on FreeBSD 14.3 or newer, then:

```sh
pkg install fd-find ripgrep
unzip pi-freebsd-<arch>.zip
./pi --version
```

`fd-find` is the Rust search tool, not FreeBSD's unrelated `fd` package. Bash is optional: command tools fall back to `/bin/sh`. No Node.js or Bun installation is needed. Desktop clipboard reads require `pkg install libxcb xclip` for X11, or `pkg install wl-clipboard` for Wayland. Without a display, copy uses terminal OSC 52; availability depends on the terminal.

### Windows Scoop

```powershell
$scoopRoot = (Resolve-Path (Join-Path (scoop prefix scoop) '..\..\..')).Path
$bucket = Join-Path $scoopRoot 'buckets\xz-dev'
git clone --branch scoop --single-branch https://github.com/xz-dev/pi.git $bucket
scoop install xz-dev/pi
```

Scoop installs the x64 `modern` ZIP, or the native arm64 ZIP on Windows arm64, and shims the extracted `pi.exe`. The x64 asset uses the same runtime-dispatched Bun target as the `baseline` alias. Update with `scoop update pi`.

The Scoop install writes an empty `.scoop.managed.lock` next to the executable, so `pi update --self` refuses and points at `scoop update pi` instead; scoop owns the upgrade. Direct ZIP downloads carry no lock file and keep self-update enabled.

### Windows PowerShell

```powershell
# Download the matching pi-<target>.zip from the latest Release, then:
Expand-Archive pi-<target>.zip -DestinationPath pi
.\pi\pi.exe --version
```

### Exact Release installation

Download `pi-<target>.zip` from the exact `xz-v<VERSION>` Release instead of Latest, then extract and run it using the same commands above. Minimal Debian/Ubuntu images need `apt install unzip` first; `bsdtar -xf pi-<target>.zip` also works.

Release assets include `SHA256SUMS`, `attestation-subjects.jsonl`, and `binary-acceptance.json` (all 14 targets). GitHub build-provenance attestations cover the archives. Scoop and Nix installs are channel-managed and refuse `pi update --self`.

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

A documented source installation uses the xz-dev checkout and is user-managed. Source/npm execution requires Node.js **22.22.2+ within 22.x, 24.15.0+ within 24.x, or 26+** (`^22.22.2 || ^24.15.0 || >=26.0.0`) for the hardened Sigstore verifier. Standalone Release executables retain their embedded Bun runtime and do not require Node.js.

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
