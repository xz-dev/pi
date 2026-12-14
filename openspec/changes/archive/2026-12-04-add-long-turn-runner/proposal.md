## Why

agent 明知构建需要几分钟，却要等普通工具自动转后台才能去做别的事。这个工作只需活过一次调用，不必活过 Pi 会话；Pi 应当立即接管它，并在它仍占用资源时要求 agent 明确续租。

## What Changes

- 新增 `long_turn`：接收原工具名和参数，立即返回会话内受管任务 ID。首版限于 Pi 能确认进程树清理结果的内置 `bash` / `powershell` 执行路径。
- 每次租期默认 600 秒，启动和续租每次最多 3600 秒；休眠不消耗预算。到期只提醒一次，要求立即续租或取消。提醒实际送达后的前十个模型轮次均可续租；只有实际进入第十一轮仍未续租，才静默请求停止。空闲多久都不额外扣轮次。
- 在现有 `tool_task` 上增加 `renew` 和运行中筛选；列表直接区分普通托管任务与长时任务。`info` 可查状态、停止原因和时间，`wait` 可取回已保留的输出。普通任务仍沿用原有转后台与完成通知规则。
- 手动 `tool_task cancel` 对普通转后台和长时的 procward 托管 shell 都等待原生清理结果，再报告确认范围或「清理未确认」；无原生证明的扩展仍只报告已请求。第十一轮自动停止继续静默且不阻塞下一轮。
- 更新而非删除内置 `persistent-background-tasks` skill：会话内并行优先使用 `long_turn` + `tool_task`；只有明确要求 Pi 退出后仍运行才介绍外部所有者，不把外部托管当作该工具不可用时的替代路径。

## Capabilities

### New Capabilities

- `long-turn-runner`：当前会话显式启动、续租、按模型轮次停止、查询并取回长时执行结果。

### Modified Capabilities

## Impact

涉及 `packages/agent` 的托管执行记录及模型请求边界、`packages/coding-agent` 的工具注册、会话消息和 shell 结果处理，以及对应测试和使用文档。沿用 `procward` 原生取消与清理确认，不改变 `process_list` / `process_kill`、普通 shell 回收、共享 MCP 连接或 Pi 退出后的持久化策略；不新增依赖或后台服务。
