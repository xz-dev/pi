# Extension Node fallback

The xz-dev standalone build of Pi ships with an embedded Bun runtime and does not require Node.js. Many extensions and MCP servers were written for Node and start their helpers with a bare `node` command. On a machine without Node.js those calls fail with `Executable not found in $PATH: "node"` even though Pi itself runs fine.

The Node fallback closes this gap. While an extension callback runs, and for child processes it spawns, Pi prepends a private toolchain directory so bare `node`, `npm`, `npx`, and `corepack` resolve to the bundled runtime. JavaScript that is compatible with Bun runs without any change to the extension. An ESM extension that loads a relative CommonJS hook with `createRequire(import.meta.url)` (ponytail's `pi-extension/index.js` requires `../hooks/ponytail-config.js`) also works: the fallback evaluates that CommonJS file synchronously, because Bun rejects `require()` of a module whose load returned a promise (`require() async module ... is unsupported`). Releases up to `xz-v1.8.0-xz.477.1.g1df97cfd` returned a promise from that load and failed on such extensions; later builds do not. That includes CommonJS packages loaded with `require()` (for example `yaml` from an ESM extension) and dependencies of a `.js` extension entry, not only TypeScript entries. `require()` of such a package returns its `module.exports` value itself. The CommonJS graph is evaluated with Node's live `module.exports`, so a circular `require()` sees the class or function assigned before the cycle, and a second spelling of the same path (slash direction or letter case on Windows) is the same module. Exported classes can be constructed on the first load, including inside that cycle. Releases `xz-v1.8.0-xz.483.1.g2bd4c237` through `xz-v1.9.0-xz.488.1.g90835aa9` returned a wrapper from the first `require()`, and extensions that import `semver` failed with `ProxyObject is not a constructor (evaluating 'new Comparator('>=0.0.0-0')')`. Publishing that value under the name `module.exports` fixed the finished module on Linux; Windows still failed on `new Comparator(value)` inside the cycle (Publish run [48482817867](https://github.com/xz-dev/pi/actions/runs/48482817867)). In the default `auto` mode, a fast Bun incompatibility is rerun on a real Node toolchain when one exists.

`node --version` and `process.versions.node` report Bun's Node-compatible version, which is Node 24 or newer. The shim does not set `process.versions.bun`, so a program that re-executes `node` when it sees Bun — pi-fabric's default `agents.run` runner is one — stays on this shim and does not need `PI_FABRIC_NODE_BINARY`. `process.execPath` inside the shim is still the Pi binary.

## What the fallback does and does not do

- The toolchain directory is **first on `PATH`** for an attributed extension callback and the processes it spawns, so it wins over a system Node. `npm` and `npx` run the real npm CLI (`npm@12.2.3`) on the bundled runtime; `corepack` runs `corepack@0.37.0` the same way. The first call downloads that CLI into Bun's cache.
- The default mode is `auto`. Pi runs the command on Bun, and reruns it on the real toolchain only when all of these hold: a real `node` exists on `PATH` outside the shim directory; stdin can be replayed; the process exits non-zero within 3000 ms; and stderr contains a Bun incompatibility (`is unsupported`, `NODE_MODULE_VERSION`, `ERR_DLOPEN_FAILED`, `dlopen`, `was compiled against a different Node.js version`, `No such built-in module`, `not implemented`, `NotImplementedError`, `Cannot find native binding`, `Module did not self-register`, `.node: cannot open shared object`, or `registerHooks is not a function`). The rerun's stdout and stderr replace Bun's. A normal non-zero exit is returned as-is. With no system Node, `auto` provisions a managed Node for a `node` command that hits one of these signatures (next bullet); `npm`, `npx`, and `corepack` still behave as `bundled` without a real Node.
- Stdin is replayable when it is not a TTY and it reaches EOF within 50 ms in at most 1 MiB. A closed spawn pipe is replayable, including the socketpair Node uses for stdin. A pipe or socket that stays open streams immediately and is never rerun, so a stdio MCP server is not held for the window. A regular file larger than 1 MiB is not replayed.
- The same rule applies to `npm`, `npx`, and `corepack`. The rerun uses that command on `PATH` outside the shim when it exists, otherwise the system `node` plus the npm CLI already in Bun's cache (`~/.bun/install/cache`). If neither exists, Pi keeps Bun's result and writes a `skip-fallback` line to the toolchain log.
- **Managed Node.** Bun 1.4.5 has no `module.registerHooks`, which pi-fabric's shared daemon needs (it also requires Node 24+), so the default `agents.run` runner (`pi-durable`, a hosted daemon) cannot run on the shim alone. When no real `node` is on `PATH`, the command is `node`, and a fast signed failure happens, `auto` installs a private Node into `<agent dir>/extension-node-toolchain/real-node/` with the embedded Bun (`bun install --ignore-scripts`; npm package `node-<os>-<cpu>` pinned to Node 24.23.0, integrity checked by the package manager), probes that `module.registerHooks` exists, then reruns the failed command on it with its directory first on `PATH`. The package supports Linux glibc (x64, arm64), macOS (x64, arm64), and Windows (x64, arm64); musl Linux and FreeBSD never download and keep Bun's failure. The download happens at most once, takes a lock so parallel runs share it, and its first use can take longer than the 15-second start timeout of a hosted pi-fabric run: that first `agents.run` may report a daemon start timeout; run it again. A failed download is logged as `provision-failed` in `auto.log`, keeps Bun's result, and is not retried for one hour. The success is remembered in `auto-cache.json` like any other fallback, so later runs of that package go straight to the managed Node. `PI_EXTENSION_NODE_TOOLCHAIN_DOWNLOAD=0` disables the download; `PI_EXTENSION_NODE_MANAGED_VERSION` overrides the pinned version (the package must exist on the registry and be at least Node 24).
- **Stopping a shimmed command.** SIGTERM, SIGINT, and SIGHUP sent to a shimmed `node`, `npm`, `npx`, or `corepack` reach the Bun process or the real/managed Node it reran, so an extension that stops a long-running child (for example a pi-fabric daemon) gets its exit and the closed stdout/stderr. Older builds exited the supervisor alone and left the rerun running, so the extension waited forever for `close`. SIGKILL cannot be forwarded: prefer SIGTERM when stopping a child that may run on the real toolchain.
- Before a mutating npm, npx, or corepack command (`install`, `ci`, `update`, `uninstall`, `dedupe`, `prune`, `link`, and the other names in `NPM_MUTATING_COMMANDS`; `npm audit` only with `fix`; npx unless `--no-install` or `-n`; corepack `enable`, `disable`, `install`, `hydrate`, `prepare`), `auto` snapshots `node_modules`, `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, and `bun.lockb`. The snapshot is a whole directory, so a hand edit inside `node_modules` is kept. It uses `cp -a --reflink=auto` on Linux and `cp -c` on macOS, then a recursive copy that preserves symlinks, modes, and timestamps. Windows uses that recursive copy. The snapshot directory is a sibling of the project, on the same filesystem. Fallback restores it (Bun's new files are removed, deleted files come back) and then runs the real toolchain. No fallback deletes the snapshot and keeps Bun's writes. A non-reflink copy larger than 512 MiB, or a copy that exceeds 2 seconds, skips the snapshot and disables fallback for that run. `PI_EXTENSION_NODE_TOOLCHAIN_SNAPSHOT_MAX_BYTES` changes the byte cap. A snapshot left by a crash is deleted on the next toolchain start when its process is gone.
- A successful fallback is remembered under the agent directory in `extension-node-toolchain/auto-cache.json`, keyed by the package root (or the script path's package). The entry is dropped when `package.json`'s mtime changes. `node -e` and `node -p` are not cached. The next run of a remembered key goes straight to the system toolchain. The debug line (`fallback <command> ...`) is appended to `extension-node-toolchain/auto.log` and is not written to the command's stdout or stderr. `PI_EXTENSION_NODE_TOOLCHAIN_DEBUG=1` also prints one line to stderr.
- Set `extensionNodeToolchain` to `"bundled"` to prepend the toolchain and never rerun. `"system"`, or `PI_EXTENSION_NODE_TOOLCHAIN=system`, appends the directory so a real Node wins. `"off"` injects nothing. The environment variable accepts the same four values and overrides the setting for one process. `/settings` offers the four values as a list.
- It applies only to code attributed to an extension package or an extension-registered local MCP server. Pi's built-in Bash and PowerShell tools, the interactive `!` / `!!` shell, and everything the agent itself runs keep the original environment — they still fail to find `node` when there is no real Node, exactly as before.
- It is a runtime compatibility mechanism. Pi never reinstalls extensions, never rewrites their `package.json`, lockfiles, or `node_modules` trees, and never migrates them between package managers. A local plugin whose dependencies were prepared outside Pi loads through its normal local entry without `pi install`, and that tree stays as it was.
- It is not a full Node.js. Bun implements a large compatible subset, but native Node addons (`.node` binaries) and Node-specific behavior outside that subset still fail. `auto` reruns only the fast signed failures above. A long-running command that passes the 3000 ms window stays on Bun even if it later exits with a signature, which is what keeps a partial `npm install` from being half-applied by Bun and then continued by npm.
- Explicit executable paths are never redirected. Only the bare command names resolved through `PATH` are affected.

Remote MCP servers (HTTP transports) are unaffected: there is no local process to launch, and no launcher, `PATH`, or Bun-mode setting is ever sent to them.

## Settings

The fallback is controlled by settings in `settings.json`:

```json
{
  "extensionNodeFallbackExclude": [],
  "extensionNodeToolchain": "auto"
}
```

`extensionNodeToolchain` is `"auto"` (prepend, and rerun a fast Bun incompatibility on a real Node; the default), `"bundled"` (prepend, never rerun), `"system"` (append), or `"off"`. The environment variable `PI_EXTENSION_NODE_TOOLCHAIN` overrides it for one process and accepts the same four values. `PI_EXTENSION_NODE_TOOLCHAIN_WINDOW_MS` overrides the 3000 ms window.

The xz-dev distribution default is `[]` (fallback enabled for everything attributable). The list contains exclusions, not inclusions: every entry names something that must **not** use the fallback. A user-provided list replaces the default wholesale — entries are never merged across settings files beyond the normal user/project precedence.

### Exclude one package

Packages are matched by their canonical identity, the same identity `pi install` records:

```json
{
  "extensionNodeFallbackExclude": ["npm:pi-intercom"]
}
```

- npm packages: `npm:<name>` (for example `npm:pi-web-access`)
- git packages: `git:<host>/<path>` (for example `git:github.com/xz-dev/pi-intercom`)
- local packages: `local:<path>` as installed

### Exclude one MCP server, or all of them

```json
{
  "extensionNodeFallbackExclude": ["mcp:intercom-broker"]
}
```

`mcp:<server>` excludes a single server by its configured name (`-` and `_` are equivalent, matching MCP tool namespacing). `mcp:*` excludes every MCP server while leaving extension subprocesses eligible.

### Disable the fallback entirely

```json
{
  "extensionNodeFallbackExclude": ["*"]
}
```

`*` anywhere in the list disables the whole feature. This is also the upstream default: in a build without the xz-dev distribution defaults the feature is off unless a distribution or user opts in. Rolling back the feature is exactly this one-line change.

### Combined example

```json
{
  "extensionNodeFallbackExclude": ["npm:pi-intercom", "mcp:legacy-search", "mcp:docs_search"]
}
```

Here `npm:pi-intercom` subprocesses and the two named MCP servers keep the original no-fallback behavior; everything else attributable may fall back.

## Verifying what runs where

Extension child processes that use the shim report `process.execPath` as the Pi binary, `process.versions.node` as Bun's Node-compatible version (24 or newer), and no `process.versions.bun`. `PI_EXTENSION_NODE_SHIM=1` is set only inside the shim. If an extension misbehaves, compare it with `PI_EXTENSION_NODE_TOOLCHAIN=system` on a machine that has Node. Problems that only appear under the shim belong to the Bun compatibility surface, not to Pi, and excluding the package is a valid workaround.

Release acceptance runs `scripts/e2e-extension-node-fallback.mjs` against each built binary, on every target including Windows. Its offline `cjs-cycle` case loads a TypeScript entry that imports a CommonJS package laid out like semver (two classes that require each other, and a class constructed at load time, whose constructor constructs the other class) and fails if either class cannot be constructed. The `git-extension` case needs github.com and the npm registry, so it runs only when requested with `--case git-extension`: it installs `xz-dev/pi-hermes-skill-memory` (which imports `semver`) at a pinned commit with `pi install git:...` and checks that its tools are registered.

## Limits

- Modules already loaded by the host before attribution exists, and subprocesses that cannot be attributed to any extension, keep the original behavior and original errors.
- The Windows fallback requires a packaged native launcher (`node.exe` shim). Builds without that launcher fail closed: no fallback, original errors. `npm`, `npx`, and `corepack` are `.cmd` shims that cmd.exe runs; the launcher passes its standard handles to the runtime explicitly, so their output and exit codes reach the extension that spawned them. As on POSIX, an unset `PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE` means `auto` for `node.exe` and the `.cmd` shims. When `auto` reruns on a system tool that is a batch file (the usual `npm.cmd`), it starts it through `cmd.exe` with cross-spawn's quoting, because Windows does not start `.cmd` files directly.
- PowerShell interleaving on Windows and the built-in shell isolation there follow the same rules as on POSIX: built-in shells never receive the fallback environment.
