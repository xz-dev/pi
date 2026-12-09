# Extension Node fallback

The xz-dev standalone build of Pi ships with an embedded Bun runtime and does not require Node.js. Many extensions and MCP servers were written for Node and start their helpers with a bare `node` command. On a machine without Node.js those calls fail with `Executable not found in $PATH: "node"` even though Pi itself runs fine.

The Node fallback closes this gap. While an extension callback runs, and for child processes it spawns, Pi prepends a private toolchain directory so bare `node`, `npm`, `npx`, and `corepack` resolve to the bundled runtime. JavaScript that is compatible with Bun runs without any change to the extension. That includes CommonJS packages loaded with `require()` (for example `yaml` from an ESM extension) and dependencies of a `.js` extension entry, not only TypeScript entries.

`node --version` and `process.versions.node` report Bun's Node-compatible version, which is Node 24 or newer. The shim does not set `process.versions.bun`, so a program that re-executes `node` when it sees Bun — pi-fabric's default `agents.run` runner is one — stays on this shim and does not need `PI_FABRIC_NODE_BINARY`. `process.execPath` inside the shim is still the Pi binary.

## What the fallback does and does not do

- The toolchain directory is **first on `PATH`** for an attributed extension callback and the processes it spawns, so it wins over a system Node. `npm` and `npx` run the real npm CLI (`npm@12.2.3`) on the bundled runtime; `corepack` runs `corepack@0.37.0` the same way. The first call downloads that CLI into Bun's cache.
- Set `extensionNodeToolchain` to `"system"`, or export `PI_EXTENSION_NODE_TOOLCHAIN=system`, to append the directory instead. A real Node then wins, and the toolchain is only used when `node` is missing. `PI_EXTENSION_NODE_TOOLCHAIN=off` injects nothing.
- It applies only to code attributed to an extension package or an extension-registered local MCP server. Pi's built-in Bash and PowerShell tools, the interactive `!` / `!!` shell, and everything the agent itself runs keep the original environment — they still fail to find `node` when there is no real Node, exactly as before.
- It is a runtime compatibility mechanism. Pi never reinstalls extensions, never rewrites their `package.json`, lockfiles, or `node_modules` trees, and never migrates them between package managers. A local plugin whose dependencies were prepared outside Pi loads through its normal local entry without `pi install`, and that tree stays as it was.
- It is not a full Node.js. Bun implements a large compatible subset, but native Node addons (`.node` binaries) and Node-specific behavior outside that subset still fail. Bun-specific incompatibilities are not masked or retried.
- Explicit executable paths are never redirected. Only the bare command names resolved through `PATH` are affected.

Remote MCP servers (HTTP transports) are unaffected: there is no local process to launch, and no launcher, `PATH`, or Bun-mode setting is ever sent to them.

## Settings

The fallback is controlled by settings in `settings.json`:

```json
{
  "extensionNodeFallbackExclude": [],
  "extensionNodeToolchain": "fork"
}
```

`extensionNodeToolchain` is `"fork"` (prepend, the default) or `"system"` (append). The environment variable `PI_EXTENSION_NODE_TOOLCHAIN` overrides it for one process and also accepts `off`.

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

## Limits

- Modules already loaded by the host before attribution exists, and subprocesses that cannot be attributed to any extension, keep the original behavior and original errors.
- The Windows fallback requires a packaged native launcher (`node.exe` shim). Builds without that launcher fail closed: no fallback, original errors.
- PowerShell interleaving on Windows and the built-in shell isolation there follow the same rules as on POSIX: built-in shells never receive the fallback environment.
