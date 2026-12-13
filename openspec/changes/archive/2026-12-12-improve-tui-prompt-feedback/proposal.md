## Why

用户按回车后，如果 `before_agent_start` 等异步钩子耗时十秒，正式消息和 `Working` 都还没出现。用户无法判断输入是否已被接收，已有待处理区的单行预览也无法查看被截掉的内容。

## What Changes

- 交互式提交开始处理时，立即在待处理区显示 `Processing: <提交原文>`，并在原有工作指示位置显示 `Working(pre-process)`。回合开始后恢复正常工作指示，正式用户消息出现时撤下临时预览。
- `Processing:`、`Pending:`、`Steering:` 和 `Follow-up:` 共用单行预览和全文展开交互。现有全局展开键（默认 `Ctrl+O`）控制全部，全屏模式下鼠标左键只切换点击的那条。
- 全屏模式下，整个待处理区最多占终端可用高度的三分之一。内容超出时可在区内独立滚动，普通终端保留原生滚动。
- 保留扩展对工作指示的控制、后台任务计数、压缩和重试提示，以及编辑器中的草稿、光标和焦点。

## Capabilities

### New Capabilities

- `tui-prompt-feedback`：定义提交到正式消息出现前的即时反馈，以及待处理区的展开、收起和滚动行为。

### Modified Capabilities

## Impact

仅涉及 `packages/coding-agent` 的交互式 TUI 和相关测试，复用 `packages/tui` 的组件。`Processing:` 表示正在处理，不代表已写入会话文件。不会改变会话持久化、消息生命周期、扩展钩子、队列和取消行为，也不新增设置、依赖或对外接口。
