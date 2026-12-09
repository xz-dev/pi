## Why

独立 Pi 在没有系统 Node 时，pi-fabric 0.149.4 有三处过不了：扩展用 `createRequire` 同步加载 CommonJS（例如 `yaml`）时 Bun 拒绝异步 `onLoad`；`.js` ESM 入口的 `node_modules` 没有走回退，MCP SDK 里的 `node` 变成 ENOENT；`agents.run` 的默认 runner 在 PATH 上找名为 `node` 的可执行文件并要求 Node 24+，找不到就不会进入我们对 `spawn("node")` 的拦截。

## What Changes

- CommonJS 回退加载改为同步 `onLoad`，`require()` 可以加载被标记的 `*.pi-node-fallback.js`。
- 加载扩展前把入口路径记为已归属导入者，`.js` 与 `.ts` 入口的 `node_modules`（静态 CJS、静态 ESM、动态 `import()`）都走同一套 child_process 替换。
- 扩展回调期间把现有启动器目录放在 PATH 最前，并在同一目录提供 `node`、`npm`、`npx`、`corepack`。`node --version` 与 `process.versions.node` 为 Node 24+；shim 不暴露 `process.versions.bun`。
- `extensionNodeToolchain: "system"` 或 `PI_EXTENSION_NODE_TOOLCHAIN=system` 改回追加，真实 Node 优先。`PI_EXTENSION_NODE_TOOLCHAIN=off` 或排除列表 `*` 不注入。内置 shell 仍剥离该目录。

## Capabilities

### New Capabilities

- `extension-node-toolchain`：扩展 PATH 上的 node/npm/npx/corepack 工具链、Node 24+ 版本身份，以及相对系统 Node 的优先级和退出方式。

### Modified Capabilities

- `extension-node-fallback`：默认不再把启动器追加到 PATH 末尾；CommonJS 同步加载和 `.js` 入口的依赖归属成为回退的一部分。

## Impact

- 产品在 `patch/node-fallback-pi-fabric-compat`，祖先是 `patch/extension-node-fallback`。
- `ci` 登记 PATCH_ORDER、README、`docs/extension-node-fallback.md` 和独立二进制 e2e。
- 不改 `patch/managed-tool-executions`、`patch/responses-websocket-transport`、`patch/tui-unconsumed-input`。
