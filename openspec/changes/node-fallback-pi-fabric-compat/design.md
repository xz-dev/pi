## Context

`patch/extension-node-fallback` 用 Bun 插件把归属到扩展的 ESM 改写成 scoped `child_process`，把 CommonJS 转到 `*.pi-node-fallback.js` 并用 jiti 求值。`onLoad` 为了等待 jiti 初始化写成了 `async`。Bun 对 `require()` 的模块拒绝异步 `onLoad`，pi-fabric 的 `createRequire(...)(yaml)` 因此失败。`.js` ESM 入口由 Bun 原生链接静态导入；入口文件本身常常不经过插件的 `hooked` 集合，于是 `node_modules` 里的 `cross-spawn` 仍用宿主的 `child_process`，没有 Node 时 ENOENT。`.ts` 入口由 jiti 整图转换，所以同一依赖是好的。

pi-fabric 0.149.4 的 `resolveScriptRuntime({ requireNode: true })`（`dist/chunks/chunk-PJVOKADT.js` 的 `commandAvailable`）在 `process.env.PATH` 上找名为 `node` 的文件，不调用 `spawn`。`daemon/bootstrap.js` 在 `process.versions.bun` 为真时再次 `spawn("node", [自身])`。`worker.js` 的 `assertWorkerRuntime` 只在没有 `versions.bun` 时要求 Node 主版本 ≥ 24。Bun 1.4.5 在 `BUN_BE_BUN=1` 下报告 `process.versions.node` 为 `26.3.0`，但 `node --version` 打印的是 Bun 自己的 `1.4.5`。

## Goals / Non-Goals

**Goals:** 无系统 Node 时，CJS `require`、`.js`/`.ts` 入口的依赖、以及 pi-fabric 默认 runner 都能用独立二进制。有系统 Node 时默认仍用我们的工具链，并可用设置或环境变量改回系统 Node 优先。复用现有启动器目录和预载，不另写一套运行时。

**Non-Goals:** 不把内置 Bash 变成能找到 `node`。不把工具链放进宿主在扩展回调之外的 PATH。不捆绑完整 npm 安装树。不伪装成与 Bun 1.4.5 节点兼容版本不同的 Node ABI。

## Decisions

1. **CommonJS 的 `onLoad` 必须同步返回。** 插件安装时先 `await` 好 jiti，再注册钩子。CJS 与 ESM 的 `onLoad` 都直接使用这份实例，不再在回调里 `await`。同步是因为 Bun 把返回 Promise 的模块当成异步模块，`require()` 会抛 `async module is unsupported`。
2. **加载扩展前把入口路径记入 `attributedImporters`。** `onResolve` 在没有 AsyncLocalStorage 主人时，仍认这个入口以及已经挂钩的导入者。这样 `.js` 入口的 `node_modules` 与 `.ts` 入口走同一条 child_process 替换。CJS 文件同时登记原路径和 `*.pi-node-fallback.*` 路径，嵌套 `require` 仍能被挂钩。
3. **工具链是现有启动器目录，默认插到 PATH 最前。** `node` 仍是原来的 shell/`node.exe`，执行 `BUN_BE_BUN=1` 的 Pi 并带上预载。预载删除 `BUN_BE_BUN` 和 `process.versions.bun`。`--version`/`-v` 改成打印 `process.version`（`v26.3.0`），因为 Bun 自己的 `--version` 是 `1.4.5`，过不了解析版本字符串的 Node 24 检查。
4. **`npm`/`npx`/`corepack` 跑真实 CLI，而不是 Bun 的包管理子命令。** 在 Bun 1.4.5 的编译二进制上验证：`x --bun npm@12.2.3 --version` 得到 `12.2.3`，`x --bun -p npm@12.2.3 npx --no-install <本地包>` 能执行该包的 bin，`x --bun corepack@0.37.0 --version` 得到 `0.37.0`。`--bun` 避免 bunx 再去找另一个 Node。这比把 `npm` 映射成 `bun install` 更接近 npm 的参数、锁文件和脚本行为；代价是第一次调用要下载固定版本到 Bun 缓存，之后复用。不把约 12MB 的 npm 打进发行包。`corepack enable` 仍受「没有 Node 安装前缀」限制，但 `corepack --version` 可用。Windows 用 `npm.cmd`/`npx.cmd`/`corepack.cmd` 调用同一个 `node.exe`。
5. **扩展回调期间暂时改 `process.env.PATH`，结束时恢复。** pi-fabric 的查找读的是进程 PATH，不是子进程的 env。返回的 Promise 要等它结束再恢复，否则 `await` 之后的查找又看不见工具链。内置 shell 的 `getShellEnv` 去掉该目录，所以回调尚未恢复时启动的 Bash 也找不到 `node`。
6. **退出。** `extensionNodeToolchain: "system"` 与 `PI_EXTENSION_NODE_TOOLCHAIN=system` 把目录追加到末尾，真实 Node 优先，没有 Node 时仍回退。`PI_EXTENSION_NODE_TOOLCHAIN=off` 与排除 `*` 不注入。环境变量覆盖设置。

## Risks / Trade-offs

- 隐藏 `process.versions.bun` 后，pi-fabric 会在 Bun 上跑它原本想隔离到「真 Node」的 peer 解析。版本号是 Bun 实际报告的 26.3.0，不是另造的 24.0.0。不兼容的 API 仍会以 Bun 的真实错误失败。
- `npm`/`npx` 的第一次解析需要网络。e2e 的 toolchain 用例因此依赖注册表；失败是可见失败，不跳过。
- 回调重叠时用深度计数共享一次保存的 PATH。一个 `allowed: false` 的回调若与允许的回调重叠，会暂时看见工具链；子进程包装仍按各自的 `allowed` 决定是否注入。

## Migration Plan

无数据迁移。已有「真实 Node 优先」的会话要保持旧行为时，设置 `extensionNodeToolchain` 为 `system` 或导出 `PI_EXTENSION_NODE_TOOLCHAIN=system`。

## Open Questions

无。pi-fabric 的检测以 0.149.4 发行包里的 `commandAvailable`、`daemon/bootstrap.js` 和 `assertWorkerRuntime` 为准。
