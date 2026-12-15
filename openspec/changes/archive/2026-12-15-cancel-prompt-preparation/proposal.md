## Why

用户看到 `Processing:` 后按 Esc，如果 Pi 正在等待 `input` 钩子，钩子返回后消息仍会发给模型；如果正在等待 `before_agent_start`，Pi 会等钩子返回才取消。现有 `patch/esc-abort` 能打断已启动的 Agent，但这两处等待都发生在 Agent 创建取消信号之前。

## What Changes

- 主编辑器收到一次 `app.interrupt`（默认 Esc）时，立即取消该次交互提交的准备工作，包括异步输入钩子、凭据检查和 `before_agent_start`，不等扩展返回。
- `Processing:` 的中断结果与 `Pending:` 取消后退回草稿一致：撤下该次预览和预处理指示，把未交付的提交原文放回编辑器，已有新草稿保留在后面。只回填一次，不自动重发。
- 取消后，Pi 不再投递、排队或发送这条输入。旧操作后来返回或报错，都不能影响下一次提交或新会话。
- 已交给 Agent 的请求仍走现有中断路径。保留补全、对话框、压缩、重试、空闲中断和后台任务各自的行为。

## Capabilities

### New Capabilities

### Modified Capabilities

- `tui-prompt-feedback`：明确准备阶段的中断、原文恢复和取消后的交接规则，替换原来仅要求清理预览、维持取消行为不变的约定。

## Impact

涉及 `packages/coding-agent` 的交互模式、`AgentSession`、扩展钩子调度和相关测试。复用现有 Esc 补丁和可配置快捷键，不改变模型协议、会话格式或非交互调用的默认行为，不新增依赖。Pi 可以停止等待异步扩展，不能抢占同步 JavaScript 或撤销扩展已经产生的外部副作用。
