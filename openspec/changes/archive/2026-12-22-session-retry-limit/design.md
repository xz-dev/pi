## Context

普通自动重试和 WebSocket 恢复共用计划函数，但计数独立。多个 AgentSession 可以共用同一个 SettingsManager。

## Goals / Non-Goals

仅改变普通代理请求的次数上限。不修改失败分类、冷却、退避、取消、手动重试、摘要请求及传输层预算。

## Decisions

- 把 CLI 标志和扩展覆盖存放在 AgentSession。优先级从高到低为 CLI、会话覆盖、原设置。重载扩展清除旧覆盖。
- `agent_end.willRetry` 和实际调度使用同一有效策略。保留原计划函数对特殊传输恢复的处理。
- 事件反映实际计划的上限。无限值仅在内部使用数值哨兵，JSON 使用字符串。

## Risks / Trade-offs

持续的可重试故障会一直消耗请求和时间。用户可以照常取消。读取 `auto_retry_start.maxAttempts` 的消费者需要区分数字和 `"forever"`。
