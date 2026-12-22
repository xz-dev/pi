## Context

`process-ownership/tool-wrapping` 只要求 pi 自己拥有的启动点（bash、powershell、MCP server、managed tool execution）经 `procward run --control-fd <fd> -- <cmd>` 启动。扩展注册的工具（`pi.registerTool`）的实现使用 `node:child_process`；pi 目前不介入它们的 spawn，因此这些进程不在 registry、不出现在 `process_list`，也没有 abort/timeout/会话退出的进程树清理。

`patch/process-ownership`（`cf4a396f42`）上的草稿已经加入 `src/core/tool-process-scope.ts`：用 `AsyncLocalStorage` 传递作用域，并在进程内一次性修补 `ChildProcess.prototype.spawn` 与 `process.binding("spawn_sync").spawn`，配合 `wrapRegisteredTool` 和 `AgentSession.executeBash` 在每次 tool call 外层建立 `runWithToolProcessScope`。本 change 将其固化为严格契约与设计。

本 change 依赖 `patch/long-turn-runner` 提供的 `registerManagedExecutionCleanup`（`packages/agent/src/managed-executions.ts`）；`origin/patch/process-ownership` 单独不含该导出，`npm run build` 在 `packages/coding-agent` 失败。验证必须在该依赖组合下进行。

## Goals / Non-Goals

**Goals:**

- host 包住每次 tool call：扩展用 `node:child_process` 直接 `spawn` 的子进程出现在 `process_list`，带该 tool call 的 provenance。
- 内置 bash/powershell 与扩展工具走同一层，内置工具不再携带 ownership 选项。
- abort、timeout、tool call 返回、会话退出都清理该作用域的进程树；作用域关闭后的 spawn 立即取消。
- 总开关 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP=1` 时零 wrapper 行为。保留既有后台策略与 `process-ownership/execution-completion`、`process-tools` 语义。
- 测试分层：协议 peer 覆盖宿主接缝与协议时序，真实 helper 覆盖原生进程树清理。

**Non-Goals:**

- 不要求扩展作者传 registry、改 API 或读环境变量。
- 不把 ownership 变成阻止恶意进程逃逸的安全沙箱。
- 不改 `process_list` / `process_kill` 的字段和取消语义。
- 不支持把 `ipc` stdio 的子进程包装为 control-fd 任务（草稿按 group pid 清理）。

## Decisions

### D1. 作用域在宿主接缝，而非工具

`runWithToolProcessScope(registry, { provenance, signal }, fn)` 用 `AsyncLocalStorage` 保存当前作用域；作用域持有 `OwnedSession`、provenance、AbortSignal、已登记任务与 group pid 集合。宿主在两个点建立作用域：

- `wrapRegisteredTool(registeredTool, runner)`：每个注册工具（含内置经 `wrapRegisteredTools`）的 `execute` 外层。provenance = `{ toolName: tool.name, toolCallId }`。
- `AgentSession.executeBash`：user `!` bash 外层。

`ExtensionRunner.processRegistry()` 读 `sessionProcessRegistries.get(sessionManager)`。工具实现看不到作用域，也不需要。

### D2. 进程级 child_process 接缝

`installHook()` 每进程一次：

- `ChildProcess.prototype.spawn`：读 ALS 当前作用域；`isNormalized(options)`（`file` string、`args` array、`stdio` array）后决策：
  - 非作用域或无归一化选项：原样通过。
  - `stdio` 含 `"ipc"`：`group` 模式，不改命令，spawn 后记录 pid，作用域取消时 `killProcessTree(pid)`。
  - 其余：`owned` 模式，`prepareOwnedSpawn` 构造 `procward run --quiet --control-fd <n> -- <cmd> <args>`，在 `stdio` 末尾追加 `pipe` 作为 control fd，登记进 registry，并把 `OwnedSpawn` 挂到子进程（symbol）。
- 同步路径修补 `process.binding("spawn_sync").spawn`：`spawnSync` / `execSync` 走同一 binding（已验证 ESM 命名导入与 CJS require 命中同一函数）。sync 无 control fd，只把命令替换为 `procward run --quiet -- <cmd>`，不登记 registry。
- `isSupervisor(file, binary)` 排除 procward 自身与 `taskkill`，避免递归包装。
- `options.detached = false`；剥离 `CONTRACT_ENV_KEYS` 与 `PI_PROCWARD_BOOTSTRAP_NONCE`。

**已验证的草稿缺陷**：`syncSpawnBinding()` 返回 `{ spawn: value.spawn }` 的副本对象，`installHook` 把 `binding.spawn = ...` 写在副本上，真实 binding 未修补（probe 实测 `wrapper patched: true, real binding patched: false`，`spawnSync` 子进程未被接管）。实现必须直接在真实 binding 对象上赋值。

**已知边界**：`hasIpc(stdio)` 只在 async 归一化字符串 stdio 下成立；sync stdio 是 `{type}` 对象数组，且 `spawnSync` 不接受 `ipc`，不构成遗漏。

### D3. 生命周期与清理

- abort：作用域 `signal` 的 `abort` 监听调用 `cancelScope(scope)`；`finally` 置 `scope.closed = true` 并再调一次 `cancelScope`（幂等）。
- `cancelScope`：同步 `killProcessTree` 所有 group pid，然后 `task.cancel()` 全部已登记任务并等待。
- 作用域关闭后才 spawn：async hook 在 `owned` 分支 spawn 后检查 `decision.scope.closed` 并 `owned.cancel()`；`group` 分支的 `spawn` 事件在 `closed` 时直接 `killProcessTree(pid)`。延迟回调（timer）继承 ALS 上下文仍被归属。
- 会话退出：`registry.close()` 已经会取消所有 pending 与已登记任务（`process-registry.ts`），作用域随会话关闭自然失效。

### D4. 内置 shell 走同一层

`bash.ts` 调 `noteOwnedSpawnContext({ provenance, displayCommand })` 记录要显示的 shell 命令文本，然后正常 `spawn`，由宿主作用域接管。为了不固化删除既有 API，`ShellOwnershipOptions`、`BashToolOptions.ownership`、`PowerShellToolOptions.ownership` 保留为兼容入口：当 `ownership.enabled` 时，`createLocalShellOperations` 把 exec 放进 `runWithToolProcessScope(ownership.registry, { provenance, signal, procwardBinary })`（同一 host scope 机制，不恢复独立包装路径）；`procwardBinary` 透传为 scope 的显式 helper 覆盖。新旧入口最终只走一套归属机制。

### D5. 缺失 helper 与 opt-out

- `requireBinary()` 在 ownership 开启但 `resolveProcwardBinary()` 为空时抛 `MISSING_HELPER`，提示 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP=1`。
- opt-out 时 `getProcessOwnership().enabled` 为 false，`AgentSession._processRegistry` 为 undefined，`runWithToolProcessScope(undefined, ...)` 直接执行 `fn()`，`process_list`/`process_kill` 不注册。`installHook` 只在首次有作用域时调用。

### D6. 测试分层与 509 组合树验证（云报告）

云报告两点，实现前须固化：

1. **扩展测试自己（protocol peer 自证）**：`host-tool-ownership.test.ts` 的 protocol-peer 套件用测试内自写的假 procward 说话（`writePeer()` 直接发 `PROCWARD/1 S/X/C`），只证明宿主接了 `spawn` 并把 fd 3 交给这个假 peer；它没有真进程树，不能证明清理。真实 helper 套件默认被 `skipIf(realHelper === undefined)` 跳过。
   - 拆分要求：协议 peer 套件只验证宿主接缝、provenance、嵌套/延时/同步归属及时序；原生进程树清理（abort、timeout、会话退出、孙进程）必须由真实 procward helper 套件验证，且在依赖组合下实际运行，不能默认 skip 后宣称通过。
2. **清理竞态**：草稿 `onAbort` 里 `void cancelScope(scope)` 与 `finally` 中的 `cancelScope` 可并发；`cancelScope` 清理 `groupPids` 后清空集合，若 `spawn` 在 abort 之后、`scope.closed = true` 之前发出 `spawn` 事件，group pid 加入集合但 abort 的 `cancelScope` 已跑过，只能等 `finally` 再杀；若 `fn` 不 settle 则该子进程不被及时清理。另外 `spawnNote` 是单槽，同一作用域并发多次 spawn 会串命令文本。实现前先用可重复的探针复现确认，再修。

### D7. 并发与 Note 归属及兼容边界

`noteOwnedSpawnContext` 单槽只够顺序 spawn；并发 spawn 时显示命令可能错配到另一个 spawn（provenance 仍正确）。实现前决定：保留单槽并在文档标注仅用于内置 shell 的顺序 spawn，或改为按符号/弱映射挂到 `spawn` 调用点。默认取最小改动：保留单槽，因为内置 shell 每次 execute 只 spawn 一次，扩展不调用 note；但要在测试里覆盖“同一 tool call 并发两次 spawn 的 provenance 都正确”。

### D8. 509 组合树 A/B 结果与不支持场景

以 `origin/main 5f68407de5`（1.10.0-xz.509.1）为组合树做了 A/B：基线 `sdk-process-ownership` 43/43；移植草稿后 43/43。真实 procward 0.5.0 helper 覆盖 abort、timeout、session dispose、并发/嵌套归属（`host-tool-ownership` 真实 helper 4/4），协议 peer 5/5（含兼容入口、`spawnNote` 单槽、IPC 行为）。`npm run check` 在 509 组合树通过（Biome 修复格式后）。

同步调用与无法支持的场景单列（不误报）：
- `spawnSync`/`execSync`：经 `procward run --quiet -- <cmd>` 包装（无 control fd），不登记 registry、不出现 `process_list`、不可单独取消；阻塞期间无法响应 abort；树清理依赖 procward 主进程退出时机。
- IPC stdio 子进程：不改成 procward control-fd 包装（fd3 与控制通道冲突），只按进程组 pid 追踪；作用域取消时 `killProcessTree`，不登记 registry、不提供 unconfirmed 确认语义，属于尽力而为。
- 无作用域的 spawn：原样通过，不接管。
- Windows/macOS 平台的真实 procward 语义未在本机验证。
- 自定义 `argv0`：已修 `commandArgs` 始终按 Node 内部 `args[0]=argv0` 剥离，`argv0` 不再被插入命令参数；但原自定义 `argv0` 值在 procward 包装下不保留，属于不支持场景。

### D9. 复核修复（透明性）

复核发现并已用短命探针复现、修复：
- `child.kill` 无条件覆盖：`kill(0)` 会取消进程而非探活，且忽略信号参数。修复为删除覆盖，沿用 Node 原生 signal 语义（探针：真实 procward 收到 SIGTERM 后树清理且 completion confirmed；SIGKILL 亦实测树死亡）。
- `groupPids` 不随 IPC 子进程退出删除：旧 pid 会在收尾被再次 `killProcessTree`。修复为 `exit` 时从集合删除；探针 spy `process.kill` 验证无旧 pid kill。
- 进入时 signal 已 aborted：`addEventListener("abort")` 永不再触发。修复为入口即 `cancelScope`。CANCEL 立即发送（不等 `S`）：若等 `S`，永不发 `S` 的 peer 只能等 15s reap deadline；A/B 实测定向用例 51.5s → 4.3s、完整 SDK 55s → 8.3s。真实 procward 对过早 CANCEL 返回 `E 125`，状态保持 unconfirmed 可见（快速结束，不伪装确认）；无 `S` 的 peer 正常收到 CANCEL（时序断言 <2s）。
- `commandArgs` 自定义 `argv0`：原先 `args[0] !== file` 时把 argv0 当参数塞进 argv[1]。修复为始终 `args.slice(1)`。
- 兼容入口无 provenance 时保留 `ownership.purpose`（此前变为 "tool process"）。
- 新增测试：并行独立作用域交错取消互不影响、kill(0)/SIGTERM、已 abort 信号、argv0、已退出 IPC pid、legacy purpose；结果 peer 8 passed、real helper 6 passed，`npm run check` 退出 0。

## Risks / Trade-offs

- 修补 `ChildProcess.prototype.spawn` 影响同进程所有 `child_process`（含非工具进程）；ALS 为空的 spawn 原样通过，但这是全局接缝，需 Node 主版本升级时复查内部签名（已验证 Node v26.15.0 `options.args` 含 argv0、sync stdio 为对象数组）。
- `process.binding("spawn_sync")` 是内部 API；Node 改动可能失效，失效时 `syncSpawnBinding()` 返回 undefined → 同步 spawn 不接管。必须在测试中断言 sync 接管实际生效。
- group 模式（ipc）不登记 registry，只在取消时 kill；不保证 `process_list` 可见，也不保证确认清理。
- non-Linux 平台（Windows/macOS）语义：procward 的 kernel/best-effort scope 不同；本 change 未在本机证明。
- `bash.ts` 依赖 `patch/long-turn-runner` 的导出；本 change 不能单独在 `patch/process-ownership` 上构建。
- 移除 `BashToolOptions.ownership` / `PowerShellToolOptions.ownership` 与 `ShellOwnershipOptions` 是对已有草稿与内部 API 的变更，需用户批准。
- 草稿测试 `vi.stubEnv("PI_NO_PROCESS_OWNERSHIP", undefined)` 缺失：`vitest.config.ts` 默认 `PI_NO_PROCESS_OWNERSHIP: "1"`，导致 ownership 关闭、`process_list` 不注册（实测 `Error: bash`，tools 只有 `bash`）。这不是产品缺陷，但草稿测试必须先修才能验证。
- 草稿 `host-tool-ownership.test.ts` 的 `spawnSync` 用例在当前实现下必然失败（binding 未修补）。

## Migration Plan

变更落在 `patch/process-ownership`；实现和测试在私有分支/工作树进行，完成后按 fork 规则同步，不直接推送或发布。回滚用 `--no-process-ownership` 或撤掉 patch 分支。

## Open Questions

- `noteOwnedSpawnContext` 单槽 vs 精确归属（D7）。
- group（ipc）子进程是否需要登记为受管任务（当前只 kill）。
- `spawnSync` 包装是否应登记 registry（sync 无 control fd，当前不登记）。
- Windows/macOS 平台上的真实 helper 验收环境。
