# process-ownership/tool-wrapping Specification

## Purpose
pi 的每个 tool call 子进程（bash、powershell、MCP server、managed tool execution 等）经各自的 procward 实例启动（`--control-fd`），实现按实际执行或连接生命周期回收、单任务取消与清理确认；pi 存续期间所有任务树整体被顶层 procward 兜底。

## Requirements

### Requirement: Tool call 默认经 procward 启动

ownership 开启时，pi SHALL 将 tool call 的子进程经 `procward run --control-fd <fd> -- <command>` 启动，每个 tool call 一个 procward 实例。涵盖 bash tool、powershell tool、MCP server 进程与 managed tool execution 路径。原有直接 spawn 路径 SHALL 仅在 opt-out 时使用。

#### Scenario: bash tool 受管
- **WHEN** AI 通过 bash tool 执行 `npm run dev &` 且 ownership 开启
- **THEN** 该命令经专属 procward 实例启动，shell 退出时回收其后代；只有确认清理后才按主命令退出状态报告完成

#### Scenario: opt-out 直连
- **WHEN** ownership 关闭
- **THEN** tool call 直接 spawn，与未集成版本行为一致

### Requirement: 取消语义与结果报告

pi SHALL 通过 task control 端点发送 `PROCWARD/1 CANCEL` 取消单个 tool call 的任务树。成功取消 SHALL 要求收到 `S`、有效的 `X`、预期 scope 的 `C` 及传输 EOF。缺失 `C`、错误记录、截断、非法顺序或传输未排空/关闭 SHALL 报告为 unconfirmed cleanup，即使 `X` 为零。报告 SHALL 区分 primary 结果与树清理完成，并携带 scope（kernel / best-effort）。

#### Scenario: 正常取消
- **WHEN** pi 对运行中的受管任务发送 CANCEL 且 procward 返回 S、X、C(kernel) 及 EOF
- **THEN** pi 报告该任务已按内核 scope 清理完成并保留 primary 退出状态

#### Scenario: 清理未确认
- **WHEN** 任务报告 primary 退出但其传输在有效的清理完成记录前结束
- **THEN** pi 报告 unconfirmed cleanup 而非成功

### Requirement: 按实际执行的生命周期跟踪任务树

普通受管命令的主进程退出后，pi SHALL 回收该次执行的后代及专属 procward，不把 `cmd &` 隐式提升为会话级任务。显式分离但仍在执行的任务 SHALL 保留所有者，直到执行结束或取消；共享 MCP stdio server 的所有者 SHALL 属于连接而不是单次请求。

#### Scenario: 普通命令终态不留后台进程
- **WHEN** 普通命令以 `cmd &` 启动子进程并返回已确认的结果
- **THEN** 该子进程与专属 procward 均已退出，`process_list` 不再列出该任务

#### Scenario: 孤儿可取消
- **WHEN** AI 对后台存活任务发送 CANCEL
- **THEN** 对应整棵子树按 procward 清理流程终止，其他任务不受影响

#### Scenario: pi 退出清空
- **WHEN** pi 会话退出且仍有受管后台任务
- **THEN** 顶层 procward 收回整棵树，不将后台任务遗留在 pi 所有权之外

### Requirement: 环境清洁

经 procward 启动的 tool call 环境 SHALL 剥离 procward 自身的 bootstrap handoff marker 与可复用 claim 变量，防止 tool 内启动的嵌套进程误认托管身份；任务控制端点 SHALL 在启动前有效并在 procward 接管后不可继承。

#### Scenario: 嵌套命令不误认
- **WHEN** 受管 bash tool 内部再启动进程
- **THEN** 该进程不能凭继承的环境变量冒充托管身份获得特权清理
