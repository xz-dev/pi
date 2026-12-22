## Why

长任务可能遇到持续时间超过默认重试预算的临时故障。用户需要让本次运行继续等待，扩展也需要按会话调整预算，不影响共享同一份设置的其他代理。

## What Changes

- `--forever-retry` 无需扩展即可取消本次运行的普通自动重试次数上限。
- `ctx.setRetryLimit()` 可设置有限次数、无限重试或撤销覆盖。
- 无限模式的 JSON 事件使用字符串 `"forever"`，交互界面显示 `∞`。

## Capabilities

### New Capabilities

- `session-retry-limit`: 单个代理会话的临时自动重试预算。

### Modified Capabilities

无。

## Impact

Pi CLI、SDK、扩展上下文和重试事件的消费者。`pi-retry` 独立判断主代理身份。宿主不依赖该插件，不修改持久设置。
