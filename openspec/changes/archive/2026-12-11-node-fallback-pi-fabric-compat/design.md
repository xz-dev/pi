## Context

`patch/extension-node-fallback` 用 Bun 插件把归属到扩展的 ESM 改写成 scoped `child_process`，把 CommonJS 转到 `*.pi-node-fallback.js` 并用 jiti 求值。`onLoad` 为了等待 jiti 初始化写成了 `async`。Bun 对 `require()` 的模块拒绝异步 `onLoad`，pi-fabric 的 `createRequire(...)(yaml)` 因此失败。`.js` ESM 入口由 Bun 原生链接静态导入；入口文件本身常常不经过插件的 `hooked` 集合，于是 `node_modules` 里的 `cross-spawn` 仍用宿主的 `child_process`，没有 Node 时 ENOENT。`.ts` 入口由 jiti 整图转换，所以同一依赖是好的。

pi-fabric 0.149.4 的 `resolveScriptRuntime({ requireNode: true })`（`dist/chunks/chunk-PJVOKADT.js` 的 `commandAvailable`）在 `process.env.PATH` 上找名为 `node` 的文件，不调用 `spawn`。`daemon/bootstrap.js` 在 `process.versions.bun` 为真时再次 `spawn("node", [自身])`。`worker.js` 的 `assertWorkerRuntime` 只在没有 `versions.bun` 时要求 Node 主版本 ≥ 24。Bun 1.4.5 在 `BUN_BE_BUN=1` 下报告 `process.versions.node` 为 `26.3.0`，但 `node --version` 打印的是 Bun 自己的 `1.4.5`。

## Goals / Non-Goals

**Goals:** 无系统 Node 时，CJS `require`、`.js`/`.ts` 入口的依赖、以及 pi-fabric 默认 runner 都能用独立二进制。有系统 Node 时默认仍先用我们的工具链；只有快速的 Bun 不兼容失败才透明改跑真实工具链。会改项目树的 npm 命令在此之前做整目录快照，回退时原样还原。复用现有启动器目录和预载，不另写一套运行时。

**Non-Goals:** 不把内置 Bash 变成能找到 `node`。不把工具链放进宿主在扩展回调之外的 PATH。不捆绑完整 npm 安装树。不伪装成与 Bun 1.4.5 节点兼容版本不同的 Node ABI。

## Decisions

1. **CommonJS 的 `onLoad` 必须同步返回。** 插件安装时先 `await` 好 jiti，再注册钩子。CJS 与 ESM 的 `onLoad` 都直接使用这份实例，不再在回调里 `await`。同步是因为 Bun 把返回 Promise 的模块当成异步模块，`require()` 会抛 `async module is unsupported`。
2. **加载扩展前把入口路径记入 `attributedImporters`。** `onResolve` 在没有 AsyncLocalStorage 主人时，仍认这个入口以及已经挂钩的导入者。这样 `.js` 入口的 `node_modules` 与 `.ts` 入口走同一条 child_process 替换。CJS 文件同时登记原路径和 `*.pi-node-fallback.*` 路径，嵌套 `require` 仍能被挂钩。
3. **工具链是现有启动器目录，默认插到 PATH 最前。** `node` 仍是原来的 shell/`node.exe`，执行 `BUN_BE_BUN=1` 的 Pi 并带上预载。预载删除 `BUN_BE_BUN` 和 `process.versions.bun`。`--version`/`-v` 改成打印 `process.version`（`v26.3.0`），因为 Bun 自己的 `--version` 是 `1.4.5`，过不了解析版本字符串的 Node 24 检查。
4. **`npm`/`npx`/`corepack` 跑真实 CLI，而不是 Bun 的包管理子命令。** 在 Bun 1.4.5 的编译二进制上验证：`x --bun npm@12.2.3 --version` 得到 `12.2.3`，`x --bun -p npm@12.2.3 npx --no-install <本地包>` 能执行该包的 bin，`x --bun corepack@0.37.0 --version` 得到 `0.37.0`。`--bun` 避免 bunx 再去找另一个 Node。这比把 `npm` 映射成 `bun install` 更接近 npm 的参数、锁文件和脚本行为；代价是第一次调用要下载固定版本到 Bun 缓存，之后复用。不把约 12MB 的 npm 打进发行包。`corepack enable` 仍受「没有 Node 安装前缀」限制，但 `corepack --version` 可用。Windows 用 `npm.cmd`/`npx.cmd`/`corepack.cmd` 调用同一个 `node.exe`。
5. **扩展回调期间暂时改 `process.env.PATH`，结束时恢复。** pi-fabric 的查找读的是进程 PATH，不是子进程的 env。返回的 Promise 要等它结束再恢复，否则 `await` 之后的查找又看不见工具链。内置 shell 的 `getShellEnv` 去掉该目录，所以回调尚未恢复时启动的 Bash 也找不到 `node`。
6. **`extensionNodeToolchain` 是四值枚举，默认 `auto`。** `auto` 与 `bundled` 都把目录插到 PATH 最前。`system` 追加到末尾。`off` 不注入。环境变量 `PI_EXTENSION_NODE_TOOLCHAIN` 接受同样的四个值并覆盖设置。`/settings` 用已有的枚举选择器，不接受自由文本。先前的 `fork` 不再是合法值。
7. **`auto` 只在全部条件成立时改用系统工具链。** 条件是：PATH 上（跳过 shim 目录）存在真实 `node`；标准输入可重放（不是 TTY，并且在 50 ms 内读到 EOF、不超过 1 MiB；Node 给已关闭的 stdin 用的 socketpair 也算可重放；一直开着的管道或套接字立即透传，不再回退）；进程在 3000 ms 内以非零退出；stderr 含共享签名列表中的一条（`is unsupported`、`NODE_MODULE_VERSION`、`ERR_DLOPEN_FAILED`、`dlopen`、版本不匹配、未知 `node:` 内建、`not implemented`、`NotImplementedError`、找不到 native binding、self-register、`.node` 打不开）。缺一则原样返回 Bun 的退出码和输出。没有系统 Node 时 `auto` 等于 `bundled`。窗口是上限，进程一退出就判定，stdio MCP 不会被一直卡住。`PI_EXTENSION_NODE_TOOLCHAIN_WINDOW_MS` 可改窗口。
8. **`npm`、`npx`、`corepack` 使用同一规则。** 回退优先用 shim 目录之外的同名系统命令；没有时用系统 `node` 跑 Bun 缓存里的 `npm-cli.js`（npx 走 `exec`）。两者都没有就记 `skip-fallback` 并保留 Bun 的结果。调试行写到 agent 目录的 `extension-node-toolchain/auto.log`，不进入命令的 stdout/stderr。成功回退后按包根（`node -e`/`-p` 不缓存）记入 `auto-cache.json`，`package.json` 的 mtime 变了就失效，下次直接走系统工具链。
9. **会改项目树的 npm/npx/corepack 命令先做整目录快照。** 命令名单只有一处：`install`/`ci`/`update`/`uninstall`/`dedupe`/`prune`/`link` 及其别名，`npm audit` 仅在带 `fix` 时，npx 默认会改树除非 `--no-install` 或 `-n`，corepack 的 `enable`/`disable`/`install`/`hydrate`/`prepare`。快照包含 `node_modules`、`package.json`、锁文件和 `npm-shrinkwrap.json`。整目录而不是包列表，是因为包列表留不住用户在 `node_modules` 里的手工修改。Linux 用 `cp -a --reflink=auto`，macOS 用 `cp -c`，否则递归复制并保留符号链接、权限和时间戳。Windows 用这份递归复制。快照放在项目的同级临时目录，保证和项目同一文件系统，reflink 才能成立。回退时先按快照还原（删掉 Bun 新建的，恢复原来的），再跑真实工具链。不回退则丢掉快照，留下 Bun 的写入。非 CoW 复制超过 512 MiB（`PI_EXTENSION_NODE_TOOLCHAIN_SNAPSHOT_MAX_BYTES` 可改）或复制超过 2 秒，则跳过快照并关闭这一次的回退，同时写明原因。崩溃或被杀死时，下次工具链启动会删掉记录里进程已不在的快照目录。超过窗口的长命令不会被还原后再跑，所以一次很长的 `npm install` 不会先在 Bun 下写一半再交给系统 npm。

## Risks / Trade-offs

- 隐藏 `process.versions.bun` 后，pi-fabric 会在 Bun 上跑它原本想隔离到「真 Node」的 peer 解析。版本号是 Bun 实际报告的 26.3.0，不是另造的 24.0.0。不兼容的 API 在没有系统 Node、没有签名、或超过窗口时仍以 Bun 的真实错误失败。
- 快照复制的是目录而不是包清单。reflink 不可用且目录超过上限时，这一次不回退，避免一次普通复制卡住扩展。Windows 没有可移植的 ReFS 块克隆调用，使用保留符号链接的普通复制。
- `npm`/`npx` 的第一次解析需要网络。e2e 的 toolchain 用例因此依赖注册表；失败是可见失败，不跳过。
- 回调重叠时用深度计数共享一次保存的 PATH。一个 `allowed: false` 的回调若与允许的回调重叠，会暂时看见工具链；子进程包装仍按各自的 `allowed` 决定是否注入。

## Migration Plan

无数据迁移。已有「真实 Node 优先」的会话要保持旧行为时，设置 `extensionNodeToolchain` 为 `system` 或导出 `PI_EXTENSION_NODE_TOOLCHAIN=system`。

## Open Questions

无。pi-fabric 的检测以 0.149.4 发行包里的 `commandAvailable`、`daemon/bootstrap.js` 和 `assertWorkerRuntime` 为准。
