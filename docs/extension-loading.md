# Extension loading

How an installed extension becomes a factory in the Pi process. One mechanism owns each concern. A later layer does not reimplement an earlier one, and a single package does not get its own loader.

This is `patch/node-extension-runtime`, applied after `patch/extension-node-toolchain`. The patch branch is in `PATCH_ORDER`. (The legacy Bun branches `patch/extension-node-fallback`, `patch/node-fallback-pi-fabric-compat`, and `patch/extension-prebundle` remain intact on remote, retired from replay.)

## Node distribution

The bundled-Node and `system-node` packages use the same application build (`PI_BUNDLED_NODE=true`). Both load extensions from source through jiti. Neither needs Bun or an extension bundler.

When startup installs a missing configured package, Pi prepares its extensions after the dependencies are in place. `pi install` and extension updates use the same preparation step. `prewarmExtensionJiti` transforms the entry and resolvable static imports without evaluating the extension or calling its factory. This guarantee does not cover package-manager lifecycle scripts.

The loader reads those transforms from `<agent dir>/cache/extensions/node-<process.versions.node>/jiti-v<rewrite rule version>`. The transform key includes the source content. A changed file or a missing transform compiles on demand, including on an offline restart. An installed package needs no second preparation step at startup. Pi does not write a package load plan or use a recorded bundle on this path.

Set `PI_EXTENSION_LOAD_DEBUG=1` to compare `extension-prepare` with `extension-load`. For example, a new entry with one TypeScript import can show `jitiTransforms=2` during preparation and `jitiTransforms=0` at load. `hit=false` refers to the private startup decision, not the jiti cache. The Node distribution bypasses that decision at load and reports `Node extension cache` by default.

## Bun fallback order

1. **Recorded bundle.** `pi install` and `pi update` write `.pi-extension-load.json` next to the installed package. `Bun.build`, which the compiled binary already contains, writes `.pi-bundles/<hash>.mjs`. When the entry's choice is `bundle` and that file exists, Bun imports it (`loadInstalledExtension` in `packages/coding-agent/src/core/extensions/loader.ts`). The hash is the bundle contents. Replacing the bytes means a new filename, because Bun keeps a module in the process for the lifetime of its URL. A `?rev=` query does not drop that entry. An unbundled Node process has no `Bun.build`. If preparation attempts a bundle there, it records jiti with reason `Bun.build is not available`.
2. **jiti, same process.** The choice is `jiti`, the bundle file is missing, evaluating the bundle throws, or the install's revision (git commit or package version, plus lockfile digests) no longer matches the plan. jiti then loads the original source (`jiti/static` under Bun, with the node-fallback rewrite plugin). `PI_EXTENSION_LOAD_DEBUG=1` prints `pi: extension-load <choice> <entry> <reason>` plus the planned loader, actual path, hit, and counts of builds, compatibility parses, jiti transforms, fallbacks, and freshness reads. The same record is `globalThis.__piExtensionLoad`. Ordinary output and RPC stay quiet when the variable is unset.
3. **Real Node, another process.** Only when the extension starts a `node` program. In-process `import()` never hops to Node. See [Node selection under Bun](#node-selection-under-bun) and [native addons under Bun](#native-addons-under-bun).

`PI_EXTENSION_LOADER=jiti` forces step 2. `PI_EXTENSION_LOADER=bun-native` imports the original source with Bun and does not read the plan. Unset and `installed` use the order above. With no plan, the loader uses jiti.

If a bundle throws after it has already started top-level evaluation, those side effects have already run. The fallback evaluates the original source afterwards, so they can run again. The log says so. Pi does not roll the side effects back.

`Bun.build` runs inside the compiled binary, so a shipped `pi install` can record `bundle`. esbuild remains a repository tool for the coding-agent bundle, Chord, and p4. It is not on the extension install path.

## Bun loader responsibilities

| Concern | Owner | Not owned by |
|---|---|---|
| Conditional exports, TypeScript, circular CommonJS, static `import("./file")` | `Bun.build` at install (`extension-prebundle.ts`) | the runtime loader, esbuild |
| `import.meta.url`, `.dirname`, `.filename` for files next to the extension | a `Bun.build` `onLoad` plugin. Bun otherwise leaves `import.meta.url` as the output file. There is no build flag for the source URL (Bun 1.5.0 `--help` has none). `__dirname` in CommonJS is already inlined to the source directory | a second bundler |
| Host SDK packages (`typebox`, `@sinclair/typebox`, `@earendil-works/pi-*`, `@mariozechner/pi-*`) | one shared copy: external in the bundle, virtual modules when Bun imports it, jiti aliases or virtual modules on the jiti path | a copy inside the bundle |
| Node builtins | left external (`node:`) | the bundler |
| Variable `import(name)` in the extension's own files | jiti. The install scan records `jiti` and does not bundle | `Bun.build`, which would resolve the name from the bundle file |
| Static `child_process` / `node:child_process` and `node:module` | the `Bun.build` plugin rewrites those specifiers to `pi-internal-extension-node-fallback-child-process` and `pi-internal-extension-node-fallback-module`, then marks the new names external. `Bun.build` does not call `onResolve` for `node:` builtins (observed on 1.4.5: a plugin whose filter is `.*` sees only the entry point). The names are the same objects jiti's rewrite selects, registered by `registerExtensionNodeFallbackVirtualModules` before the bundle is imported | a second copy of the PATH injection |
| A computed load of `child_process` (`require(name)` or `createRequire(...)("node:child_process")`) | jiti. The bundler cannot see the specifier | a per-package shim |
| Native addon, N-API, that Bun can `dlopen` | Bun, in this process | a package alias |
| Native addon Bun refuses (V8 C++ API, name block, ABI mismatch) | a real Node process, via `spawn("node")` and the toolchain below | an in-process alias, the bundler, jiti |
| Filesystem-relative reads through `import.meta.url` | the `Bun.build` `onLoad` plugin (the path stays the source file) | marking the extension unbundleable |

The install scan looks at the extension entry and its relative local imports. It does not read `node_modules`. A dependency that the scan cannot see still fails at runtime, and the loader then uses jiti for that entry.

Install and update prepare an entry only after that install's dependencies have settled. A package whose own version did not change is still prepared after a dependency refresh, so `pi update --extensions` does not leave the previous dependency bytes in the bundle. `pi update` with no package target does not prepare extensions. An unchanged set of input bytes is not bundled again.

## Bun startup decisions

The private decision is `<agent dir>/extension-startup/v2/entries/<sha256>`. Format is 2. It is valid only for this Pi version, Bun, platform, architecture, and rewrite rule. The package's `.pi-extension-load.json` is a hint from install: a later process may try that bundle path when no fresh private decision exists, and `hit` stays false until the private decision verifies. A forged flag inside the package does not register the fast path.

Each input is a content digest plus realpath. Absent higher-priority candidates (a missing `x.ts` when `x.js` won) and missing lockfiles are recorded too. Same length and a restored mtime are a miss. Freshness reads those known paths only. It does not list the package tree. A second process, another `TMPDIR`, and `/reload` share the decision. `/reload` drops factories whose files changed and keeps the exports object of an unchanged CommonJS dependency. `pi remove` drops the package from settings, so the next start does not load it from the decision.

`pi -e` accepts a file, a directory, several paths, a symlink to a path already named, and a temporary npm or git source. Those runs use `packagePlan: "skip"` and write bundles under the agent directory, not into the source tree. A read-only source still loads. A read-only or corrupt decision, a leftover staging file, or a lock left by an interrupted publish does not block a reader of a complete decision; a corrupt decision is rebuilt. Two processes preparing the same new entry publish one generation and do not clobber a newer one.

`PI_EXTENSION_LOAD_DEBUG=1` prints one line per entry:

```text
pi: extension-load <choice> <entry> <reason> planned= actual= hit= compatParses= builds= jitiTransforms= fallbacks= verifyFiles= verifyBytes= verifyMs= dirEnums= roundFiles= roundBytes= roundDirEnums=
```

Counts are the work since the previous line, taken after the import. The same records are `globalThis.__piExtensionLoad` and `__piExtensionLoadLog`. Missing fields are a failed record, not zeros.

The JavaScriptCore JIT stays on unless the process sets `BUN_JSC_useJIT=0`. JIT machine code is not a portable cache. The bytecode disk cache, `BUN_RUNTIME_TRANSPILER_CACHE_PATH`, jiti's `<agent dir>/jiti-fs-cache/v1`, and the native rewrite cache are separate. The rewrite cache stores the final ESM and CommonJS text, including a file that needed no rewrite, and it is not jiti's filesystem cache.

## Bun jiti cache

jiti's on-disk key is the filename, a hash of the source, and `.mjs` when the transform is async. It does not include Babel plugins. The Bun loader and the install prewarm therefore share one directory, `<agent dir>/jiti-fs-cache/v1`, and the same transform (`jiti/static`, `tryNative: false`, `interopDefault: true`, the child_process Babel plugin). Prewarm calls `transform({ async: true })` only. It does not import or evaluate the extension. Unbundled Node and SEA use `fsCache: false`. The Node distribution uses the separate directory described above. The native ESM and CommonJS rewrites keep their own result cache, including files that needed no rewrite. That cache is not jiti's, and it is not the host bytecode or the JavaScriptCore JIT.

The default jiti directory for a compiled binary is the temp dir (`import.meta.url` is inside `bunfs`), and that moves when `TMPDIR` changes. The agent directory does not.

## Native addons under Bun

Measured on Bun 1.4.5 (`process.versions.modules` 147), which both `xz-v1.8.0-xz.467` (before the node-fallback commit `67ca974c7`) and `xz-v1.9.0-xz.488` embed:

- **better-sqlite3 13** is N-API. `new Database(":memory:")` then `select 1` succeeds in-process on both binaries, with and without the node-fallback plugin. This is Bun's N-API loader. Pi does not map the package to `bun:sqlite`.
- **better-sqlite3 11 and 12** call V8 C++ (`v8::FunctionTemplate::InstanceTemplate`). Bun 1.3.2 (2025-11-08) and every later release through 1.4.5 refuse the package by name: `'better-sqlite3' is not yet supported in Bun` ([oven-sh/bun#4290](https://github.com/oven-sh/bun/issues/4290)). Bun 1.3.1 still `dlopen`s them and dies on the missing V8 symbol. An ABI-matched build does not change that. The suggestion to use `bun:sqlite` is Bun's error text, not a Pi alias. Adding that alias would be a one-package special case and is not implemented.
- better-sqlite3 13 crashed on Bun 1.3.1 and 1.3.2 (`napi_get_last_error_info`). Bun commit `f8d486af99` (2026-08-20) fixed that N-API reference, and 1.4.5 includes it. The node-fallback work did not switch this.

The jiti plugin used to treat a probe such as `better_sqlite3.node.cjs` or `better_sqlite3.node/index.cjs` as JavaScript and send jiti to open a `.pi-node-fallback.cjs` path that was never written. `bindings` then threw `ENOENT` instead of trying the next candidate. `isNativeAddonProbe` (`node-fallback-bun-plugin.ts`) leaves `.node` files and those probes to the runtime. A missing addon stays a normal failed resolve. A N-API `.node` that Bun can open is opened by Bun. A V8 addon still fails with Bun's own error, and the extension runs it by spawning `node`.

## Node selection under Bun

When an extension runs `node`, `npm`, `npx`, or `corepack`:

1. While an attributed callback runs in a compiled binary and the mode is not `off`, `enterExtensionNodeToolchainPath` (`extension-node-fallback-env.ts`, around line 113) prepends the private toolchain directory onto `process.env.PATH`. `extensionNodeChildEnv` (line 62) builds that environment: `auto` and `bundled` prepend, `system` appends, `off` injects nothing. The shim runs the Pi binary and deletes `process.versions.bun`.
2. A static import of `child_process` or `node:module` in a bundle names the same fallback objects jiti uses (`extension-prebundle.ts`). On the jiti path, the Babel plugin and the Bun module hook rewrite those specifiers (`node-fallback-transform.ts`, `node-fallback-child-process.ts`) so an explicit `env` gets that PATH. A computed specifier stays on jiti. Inherited `spawn("node")` still sees the PATH from step 1 when the callback is attributed and this is a compiled binary.
3. The shim's `main` (`extension-node-toolchain-auto.ts`, line 1039) calls `findExe("node")` (line 593), which walks `PATH` and skips `PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR`. That is the user's Node. The exported form is `findExecutable` (line 490). When that search finds nothing and the command is `node`, `managedNodeBin` (line 643) looks in `<agent dir>/extension-node-toolchain/real-node/`. `canProvisionNode` then installs npm package `node-<os>-<cpu>` at `MANAGED_NODE_VERSION` (Node 24.23.0, line 60). `auto` runs Bun first (`spawnBundled`). `decide` (line 586) reruns on the real or managed Node only for a fast signed failure (`BUN_INCOMPATIBILITY_SIGNATURES`, 3000 ms, replayable stdin). `system` lets the user's Node win. `bundled` never reruns. `off` injects nothing.

## What prebundle does not replace

These stay. They own a concern the bundle does not cover:

- The PATH shim, the auto supervisor, and managed Node (real Node process).
- The `child_process` and `module` rewrites on the jiti path (explicit `env`, `createRequire` of extension CommonJS).
- The synchronous object-loader return of `module.exports` for CommonJS `require()` (semver's `Comparator`, ponytail's hook).
- `tryNative: false` for extension JavaScript, so jiti applies the rewrite. Native `.node` files are the exception above: they are not JavaScript, and Bun's loader opens them.

## Bun install metadata

`.pi-extension-load.json` at the package root:

```json
{
  "version": 1,
  "revision": "1.2.3",
  "entries": [
    { "entry": "index.ts", "choice": "bundle", "reason": "prebundle", "bundle": ".pi-bundles/<hash>.mjs" }
  ]
}
```

`revision` is the git commit or the npm package version. `choice` is `bundle` or `jiti`. Skill-only packages have `entries: []`. Runtime does not choose again: it uses the recorded entry, then falls back as above if that choice fails. In a git checkout, Pi adds `.pi-extension-load.json` and `.pi-bundles/` to `.git/info/exclude` so the plan is not untracked package source.
