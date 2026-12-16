## Why

现有 `process-ownership/tool-wrapping` 只覆盖 pi 自己实现的启动点（built-in bash、powershell、MCP server、managed tool execution）。扩展注册的工具用自己的 `node:child_process` 启动子进程时，这些进程不属于任何受管任务：`process_list` 看不到，tool call 返回、abort、timeout 或会话退出后进程树仍可能存活。要求扩展作者改用 pi 的 API、接收 registry 或设置环境变量会把所有现有扩展排除在外。

用户目标：宿主包住每次 tool call。扩展直接 `spawn("sleep", ...)`（例如替换内置 `bash` 的扩展）启动的进程必须出现在 `process_list`，并在 abort、timeout、会话退出时随进程树清理；不改扩展、不改工具 API、不需要扩展读取环境变量。内置 bash/powershell 走同一层。保留后台策略与 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP` 总开关。

## What Changes

- 宿主在每次 tool call 执行期间建立进程所有权作用域，绑定当前会话的 `OwnedSession` registry；作用域通过 `AsyncLocalStorage` 传播，覆盖内置工具与扩展注册的工具。
- 作用域在一次进程级安装的 child_process 接缝上接管子进程：异步 `ChildProcess.spawn` 路径与 `spawnSync` 同步路径（含 ESM 命名导入），把它们经 `procward run` 启动并登记为该 tool call 的 provenance。
- 内置 bash/powershell 经同一作用域启动，只记录要显示的 shell 命令文本；旧 `ShellOwnershipOptions` / `BashToolOptions.ownership` / `PowerShellToolOptions.ownership` 入口保留类型与调用兼容，经同一 host scope 路由（不恢复第二套归属机制，不删除既有 API）。
- tool call 返回、抛错、AbortSignal abort、timeout 与会话退出取消该作用域的任务进程树；作用域关闭后才发生的 spawn 立即取消。
- 嵌套作用域与延时 spawn 按异步上下文归属；procward 自身与 taskkill 不再二次包装。
- 维持既有后台策略、环境清洁与本 change 不改的 opt-out 语义。
- 测试分层：协议 peer 覆盖宿主接缝与协议时序；真实 helper 覆盖原生进程树清理；不提交 dist shim。

## Capabilities

### New Capabilities

- `process-ownership/tool-call-scope`: 宿主为每次 tool call 建立的进程所有权作用域 — 作用域建立与归属、接管的 child_process 入口、生命周期清理语义、进程级接缝与抑制重复包装、opt-out 与缺失 helper 诊断、测试分层要求。

### Modified Capabilities

无。`process-ownership/tool-wrapping`、`process-ownership/execution-completion`、`process-ownership/process-tools`、`process-ownership/bootstrap` 的既有要求保持有效并继续约束本 change。

## Impact

- 代码：`packages/coding-agent/src/core/tool-process-scope.ts`（新增）、`src/core/extensions/runner.ts`、`src/core/extensions/wrapper.ts`、`src/core/agent-session.ts`、`src/core/tools/bash.ts`、`src/core/tools/powershell.ts`、`src/core/tools/owned-exec.ts`、`src/core/extensions/types.ts` 的 ownership 选项面。
- API 兼容面：`ShellOwnershipOptions` 与 `BashToolOptions.ownership` / `PowerShellToolOptions.ownership` 保留为兼容入口，内部转由 host scope 执行；不删除既有 API。
- 测试：新增宿主作用域测试；协议 peer 与真实 helper 分开；不提交 `packages/agent/dist` 等临时 shim。
- 行为：ownership 开启时扩展工具的任意 child_process spawn 都经 procward 启动并出现在 `process_list`；opt-out 时与现状一致。
- 依赖：本 change 在 `origin/patch/process-ownership`（`cf4a396f42`）上不单独可构建；`bash.ts` 的 `registerManagedExecutionCleanup` 来自 `patch/long-turn-runner` 的 `@earendil-works/pi-agent-core`。实现与验证需要该分支组合，或先确认其在 `ci` 同步顺序中的位置。
