## Why

扩展在主会话空闲时如果用 `ctx.ui.onTerminalInput` 监听原始 Escape 并 `consume`，会在 overlay 路由之前把键抢走。`/model`、会话和设置选择器、扩展自己的对话框因此关不上，同时被记成一次用户中断。自动补全、bash 模式、双击 Escape，以及用户改绑的 `app.interrupt`，这条路径都看不见。

## What Changes

- 增加 `ctx.ui.onIdleInterrupt`。只有键已经到达主编辑器、没有被编辑器自己的状态消耗、并且通过当前键绑定解析为 `app.interrupt` 时，才在 agent 空闲时通知扩展。
- 监听器全部都会被调用。返回 `{ action: "handled" }` 只抑制空编辑器上的双击 Escape（会话树或 fork）。不返回则保留该行为。编辑器里的文字不会被清掉。
- 有可中断的运行时（流式回复、正在执行的 `!` 命令、压缩、重试、分支摘要）仍走原来的中断，不通知监听器。
- RPC、print、JSON 也提供该方法，但永不触发，扩展用 `typeof ctx.ui.onIdleInterrupt === "function"` 在原版 Pi 上 no-op。

## Capabilities

### New Capabilities

- `idle-interrupt-extension-hook`：空闲时、焦点正确的 `app.interrupt` 扩展钩子，以及它与默认双击 Escape 的关系。

### Modified Capabilities

## Impact

- `packages/coding-agent` 的交互模式、`ExtensionUIContext`、扩展文档和 RPC 限制说明。
- 不改 `onTerminalInput` 的顺序，也不改 `patch/tui-unconsumed-input` 的未消费输入。
- 下游交付：`patch/idle-interrupt-hook` 基于同步标记里的 upstream，在 `ci` 的 `PATCH_ORDER` 里放在 `responses-background-replay` 之前；不改已有补丁分支。
