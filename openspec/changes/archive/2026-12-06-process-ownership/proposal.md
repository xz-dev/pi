## Why

pi 当前启动的子进程（bash tool、MCP server、AI 用 `cmd &` 留下的后台任务等）在 pi 退出后可能变成孤儿进程继续占用系统资源；AI 也无法查看或停止卡住的进程。我们已有独立成熟、经过测试的 [procward](https://github.com/xz-dev/procward)（Rust，v0.1.1 已发布）提供进程树所有权与任务控制，pi 侧此前只约定了集成契约（procward 仓库 `openspec/changes/extract-procward-core/specs/pi-integration-contract/spec.md`），尚未落地。本 change 将该契约落地到 pi，并为 AI 暴露进程管理工具。

## What Changes

- **Bootstrap 自套一层 procward（方案 B）**：pi 启动时检测自身未被托管，则用 vendored procward re-exec 自己（`procward run -- pi ...`），使 pi 退出时整个进程树（含所有 tool call 的嵌套 procward 及其后台孤儿）被内核级兜底带走。私有 one-shot bootstrap marker + 版本化 READY 记录验证 handoff，fail closed。
- **每个 tool call 一个 procward**：bash / powershell / MCP server / managed tool execution 等子进程改为经 `procward run --control-fd <fd> -- <cmd>` 启动；tool call 的 AbortSignal 现有取消路径之外，`cmd &` 遗留的后台进程在 pi 存续期间仍被对应 procward 跟踪。
- **新增进程管理 Tool（AI 可用）**：`process_list`（列出运行中的受管任务：命令、发起原因（哪个 tool call / 哪条消息）、procward pid、状态、存活时长）与 `process_kill`（按任务 id 单个或批量发送 `PROCWARD/1 CANCEL`，沿用任务启动时的宽限与截止配置，不提供单次 grace 覆盖）。
- **procward 以源码依赖存在**：procward 源码以 git subtree 方式进 `vendor/procward/`，pi 构建流水线用 cargo 编译（不用 procward 的 GitHub release），产物按平台进资源分发路径（与现有 native 资源分发机制一致）。
- **总开关与文档面**：`--no-process-ownership`（单次）与 `PI_NO_PROCESS_OWNERSHIP=1`（继承，嵌套 pi 同样生效）关闭整套机制，行为如同 procward 不存在；该 flag 进入 `--help`、shell 补全、README 等全部 CLI 文档面。
- **构建期开关（make flag / USE）**：构建支持 `PROCWARD=0`（或等价 make flag）产出**不含 procward 功能**的构建——无 vendored 源码编译、无资源产物、无运行时入口，与 opt-out 等效但省去二进制；默认构建含 procward。Gentoo ebuild 同步提供 `USE=procward`（默认 `+procward`），off 时跳过编译与资源安装。
- 嵌套默认：被外部 procward 或另一个 pi 套住时，pi 仍然加自己的层；仅上述显式 opt-out 跳过。

## Capabilities

### New Capabilities

- `process-ownership/bootstrap`: pi 启动时的自身托管（re-exec handoff、marker 验证、嵌套分层、opt-out 语义、owner-loss 有界关闭路径）。
- `process-ownership/tool-wrapping`: tool call 子进程经 procward 启动（control-fd 生命周期、CANCEL 语义、unconfirmed cleanup 报告、后台孤儿跟踪）。
- `process-ownership/process-tools`: AI 可用的 `process_list` / `process_kill` 工具（registry 数据来源、字段、取消语义与结果报告）。
- `process-ownership/vendoring`: procward 源码 vendoring 与构建（subtree 布局、cargo 编译步骤、产物路径、无 Rust 环境的降级行为、开关关闭时零依赖）。

### Modified Capabilities

（无 —— pi 侧尚无对应 specs 目录；procward 仓库侧的 pi-integration-contract 属于上游 change，不在本仓库 delta 内。）

## Impact

- **代码**：`packages/coding-agent/src/cli-entry.ts`（bootstrap 前置）、`src/cli.ts`（新 flag）、`src/core/tools/bash.ts` / `powershell.ts`（spawn 经 procward）、`src/core/tools/`（新增 process_list/process_kill 工具）、MCP server 启动路径、`src/config.ts`（vendored binary 解析）、`package.json` 构建 scripts。
- **依赖**：新增 `vendor/procward/`（git subtree，BSD-3-Clause，Rust 源码 + Cargo.lock）；构建期需要 cargo（开发者本机可选，CI 必需）；运行期零 npm 依赖。
- **构建/CI**：构建流水线加 `cargo build --release`；分发产物按平台附带 procward 二进制。
- **行为**：默认开启（新装机即受保护）；opt-out 完全回到现状 spawn 行为。
- **下游分发**：`patch/process-ownership` 分支承载 runtime 代码；workflow/构建脚本改动按仓库规则放 `ci` 分支。
