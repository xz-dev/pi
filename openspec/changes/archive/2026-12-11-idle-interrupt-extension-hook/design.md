## Context

见 proposal.md。`TUI.handleTerminalInput` 先调用 `onTerminalInput`，再把键交给当前焦点。扩展监听器因此早于 overlay。`CustomEditor.handleInput` 在自动补全关闭时，用 `keybindings.matches(data, "app.interrupt")` 调用 `onEscape`。`InteractiveMode` 的 `onEscape` 顺序是：正在流式回复则中止，正在跑 `!` 命令则中止命令，bash 模式则清空并离开，空编辑器则按 `doubleEscapeAction` 做双击 Escape。压缩、重试和分支摘要会临时换掉这个处理函数，用来中止那一次操作。

`patch/tui-unconsumed-input`（在 main 上，本补丁不依赖它）把 overlay 没有拿走的原始字节交给 `onUnconsumedTerminalInput`。编辑器是否已经处理该键、键是否解析成 `app.interrupt`，它都不判断。继续用原始 Escape 仍然会误伤自动补全和改绑。

p2 的 chat `interrupt()` 使用同一顺序（运行中的 agent、正在执行的命令、bash 文本、空编辑器双击 Escape），没有扩展订阅。watchdog 用的是 coding-agent 的 `ExtensionUIContext`，不复用 p2。Pi Durable 没有对应钩子。Codex、Claude Code、OpenCode、Hermes 的同类 API 未核源码，标为未知。

## Goals / Non-Goals

**Goals:**

- 钩子只在键到达主编辑器、编辑器没有把它用于自动补全或离开 bash 模式、并且键绑定解析为 `app.interrupt` 时触发。
- 空闲时触发。有可中断运行时保持现有中止，不触发钩子。
- 监听器可以处理这次按键，从而只在被处理时抑制双击 Escape。
- 用已有的 `ctx.ui` 订阅和退订，运行时可探测。

**Non-Goals:**

- 不把原始 Escape 特殊处理，不改 `onTerminalInput` 的调用顺序。
- 不改 `patch/tui-unconsumed-input`、`managed-tool-executions`、`responses-websocket-transport`、`extension-node-fallback`。
- 不把钩子接到 p2。不新增键绑定或设置。

## Decisions

1. **挂在主编辑器的 `onEscape` 空闲分支，而不是终端输入监听器。** 焦点在 overlay 或对话框时，TUI 不会把键交给编辑器，钩子自然不触发。自动补全打开时 `CustomEditor` 把键交给父编辑器关闭菜单，不调用 `onEscape`。bash 模式仍先清空并离开，然后返回，不通知。这样改绑的 `app.interrupt` 自动生效。`onEscape` 保持 `() => void`：`patch/cold-start-retry` 在这个函数开头插入 `cancelStartupRecovery()`，改签名会在 squash 时冲突。匹配到的字节由 `onBeforeInterrupt` 在调用处理函数之前记下，空闲分支再读它。自定义编辑器复制 `onEscape` 时也复制 `onBeforeInterrupt`。
2. **每个监听器都运行。** 返回 `{ action: "handled" }` 与 `input` 事件的 `handled` 用同一个词，但这里不短路：watchdog 可以取消自己的决策，另一个扩展仍能看到同一次按键。任一监听器处理了，就不再更新双击计时，也不打开树或 fork。都不处理时，空编辑器上的双击 Escape 与现在相同。非空草稿保持不动，本来也不会被 Escape 清掉。
3. **处理函数必须同步。** 键路径要在返回前决定要不要保留双击 Escape。抛错的监听器记一条错误并视为未处理，后面的监听器继续。
4. **其它模式提供空方法。** `typeof ctx.ui.onIdleInterrupt === "function"` 在带这个补丁的 Pi 上为真，在原版 Pi 上为假。注册了也不会在 RPC、print、JSON 里触发。
5. **独立补丁，不进入现有链。** 基于 main 标记里的 upstream `8328ca75269bea8032acc31cc13e11b6f9c95340`。方法加在 `getEditorText` 旁边，避开 `tui-unconsumed-input` 改 `onTerminalInput` 的那几行，squash 时不重叠。在 `PATCH_ORDER` 里放在 `codemode-standalone-worker` 之后、`responses-background-replay` 之前，最后 13 个补丁的顺序不动。

## Risks / Trade-offs

- **自定义编辑器若自己设置 `onEscape` 且不转发 `data`，钩子收不到这次按键。** 内置复制路径会把 `data` 传给默认编辑器。扩展自己覆盖 `onEscape` 时必须调用原来的处理函数并传入字节。
- **压缩、重试、分支摘要靠替换 `onEscape` 来中止，钩子不在那些替换函数里。** 这是现有的中止路径，钩子不触发。不在原始处理函数里再判一次 `isCompacting`，避免改掉中止行为。
- **`onUnconsumedTerminalInput` 仍会在编辑器处理之后收到原始字节。** 两个 API 并存。空闲中断要用 `onIdleInterrupt`，不要用未消费输入去匹配 Escape。
