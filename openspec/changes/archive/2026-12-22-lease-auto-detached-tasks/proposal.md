## Why

普通工具超过前台等待阈值后，Pi 会在执行结束时通知 Agent。但如果调用一直不返回，Agent 就没有重新决定是否继续运行的机会。显式 `long_turn` 已有到期提醒和续租机制，普通后台任务应复用它。

## What Changes

- 普通调用实际转后台时开始 600 秒清醒时间租期，不扣除前台等待时间。
- **BREAKING**：普通后台任务不再拒绝续租。每个租期到期提醒一次，唤醒 Agent 决定续租或取消。提醒送达后的第 11 个模型轮次开始时仍未续租，Pi 静默请求取消。
- 保留 `ordinary` 分类、任务 ID、完成通知、原工具超时和清理语义。600 秒不是硬超时，空闲不会推进轮次。

## Capabilities

### New Capabilities

### Modified Capabilities

- `long-turn-runner`：两种后台入口共用租期、提醒、续租和到期取消规则，仍按入口区分任务。

## Impact

影响 `packages/agent` 的受管执行注册表、`packages/coding-agent` 的会话通知、`tool_task` 文案、使用文档及测试。原先长期无人处理的普通任务现在可能唤醒模型并被取消。不新增配置、依赖或后台入口。
