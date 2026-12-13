## Context

`ManagedExecutionRegistry`（`packages/agent/src/managed-executions.ts`）保存当前 agent 的后台任务。`tool_task list`（`packages/coding-agent/src/core/tools/tool-task.ts`）已能读出任务快照并逐行格式化；目前 `status:"running"` 的过滤条件写在模型工具内部。注册表的完成、租约通知有模型可见的用途，且完成处理会跳过某些自动停止情形，不能把收到这些通知当成刷新显示的充分条件。

`InteractiveMode` 在 `turn_start` 显示 Working，`transport_status` 更新当前 run 的传输标签，`agent_end` 同时清掉传输和指示。`formatWorkingMessage()` 和现有 `WorkingStatusIndicator` 是显示入口；路径行属于 `FooterComponent`，不参与这项变更。

## Goals / Non-Goals

- **目标：** 同一状态口径供模型工具、TUI 计数和本地列表使用；后台单独运行时也能及时反映数量变化。
- **非目标：** 不把后台执行变成前台 streaming，不做进程树监控、历史持久化、可交互任务管理器或模型工具参数扩展。`inactive` 仅查询已保留的终态记录，不代表进程清理已获确认。

## Decisions

1. **从受管任务分类，而非从进程或工具名推断。** 在受管执行层提取共享的活跃状态判定；现有 `tool_task list` 无筛选时仍返回全部保留记录，`status:"running"` 的结果不变。TUI 对同一注册表按 `kind` 分两类计数；本地列表用同一判定或其反集筛选快照。沿用现有任务行格式，不另造 ID 或状态名称。
2. **由任务变化触发显示刷新。** 增加仅用于观察注册表变化、可取消的本地订阅，不替换 `AgentSession` 设置的完成或租约处理器。注册、进入终态或清空等改变计数的操作完成后刷新；启动 UI 或切换会话时读取当前快照，解绑旧订阅。只在相关变化时重新计数，不在 spinner 动画或每个流式 token 到达时遍历任务。这样即使上一轮模型已结束、自动停止没有模型通知，最后一项任务也会及时从指示中消失。Pi Durable 的 `packages/durable/src/timers.ts` 用于计时，不是这批工具执行的状态来源；不引入新定时器轮询。
3. **把指示可见性与前台忙闲分开。** 在现有内置 Working 标签后追加计数；`agent_end` 仍清除传输，只有后台任务时不伪造网络标签或前台中断提示。重试、压缩等专用指示照旧优先，退出后重新判断是否需要 Working；沿用嵌入和独立显示位置。扩展自定 Working 文案和可见性继续生效。只更新 TUI，不改终端进度协议、agent 状态、输入排队和 Esc 处理。
4. **命令由交互层直接处理。** 在 `core/slash-commands.ts` 注册 `tool_call_tasks`，提示 `[inactive]`；在 `InteractiveMode` 仿照 `/thinking` 注册参数候选，仿照 `/session` 在消息提交给 agent 前处理并打印快照。复用 `slash-command-argument-completion` 的空前缀和两阶段 Tab 行为，无需修改通用编辑器。命令名必须完整匹配；未知参数显示用法。

## Risks / Trade-offs

- **会话切换后旧任务仍触发回调** → 订阅归属当前会话；以不同会话和延迟完成的旧任务验证没有串数。
- **任务结束与专用状态切换相邻** → 需要恢复 Working 时重新读取当前活动状态，不恢复旧标签，后台刷新也不抢占前台提示。
- **查询误触发模型或续租** → 用只运行本地命令的测试检查输出、模型调用次数和租约状态；不调用模型版 `tool_task.execute()`。
