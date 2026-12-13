## Context

见 `proposal.md` 和 `specs/tui-prompt-feedback/spec.md`。`InteractiveMode.promptWithPendingDisplay` 已在调用 `session.prompt` 前保存提交原文，但只有压缩开始才展示它。`before_agent_start` 位于首个 `turn_start` 之前；慢钩子告警在处理结束后才出现。`turn_start` 和用户 `message_start` 也可能隔着一次输入准备或压缩，不能把它们视作同一时刻。

`updatePendingMessagesDisplay` 刷新时重建单行 `TruncatedText`。`setToolsExpanded` 已经遍历待处理容器的直接子项，但这些文本没有展开能力。全屏的 `chat-viewport.ts` 把待处理区放在输入框上方，与可滚动的聊天记录分开。

## Goals / Non-Goals

**Goals:** 让已提交的输入在正式消息出现之前可读。提交预览、工作指示和队列条目各自按真实事件更新，避免重复或残留。

**Non-Goals:** 不把临时文本当作会话条目、可取回草稿或请求已发送的证据。不改变 `AgentSession`、扩展执行顺序、慢钩子阈值、取消时机、模型请求、RPC 或存储格式。

## Decisions

### 1. 预览和工作指示使用不同的结束条件

只在交互式新请求进入 `promptWithPendingDisplay` 时启用即时反馈。沿用已有分流和 `isExtensionCommand` 判断，不在回车按键层统一拦截。保留 CLI 初始输入、本地命令、扩展命令、Bash 和已排队输入的原路径。在等待 `session.prompt` 前更新待处理区和工作指示，请求正常重绘；不靠定时器识别慢请求，也不强制为快速路径多画一帧。

| 现有信号 | 工作指示 | 提交预览 |
| --- | --- | --- |
| 接受新交互请求 | `Working(pre-process)` | `Processing:` 加提交原文 |
| 正在等待压缩 | 压缩提示优先 | 同一条切换到 `Pending:`，保留展开状态 |
| 压缩结束且仍在准备 | 恢复当前阶段的指示 | 继续处理时恢复 `Processing:` |
| 首个 `turn_start` | 原地更新为正常 `Working`，随后按真实传输报告更新 | 保留到正式消息出现 |
| 对应用户 `message_start` | 不改动 | 在同次刷新移除预览并显示正式消息 |
| 未交付就结束或切换会话 | 只撤销本次预处理状态 | 清除本次预览，沿用既有输入恢复逻辑 |

用当前会话和提交实例限定清理范围。不能仅在 `session.prompt` 返回时撤下预览，因为它通常要等整轮结束才返回；也不能假定所有路径都会产生 `agent_end`。沿用已有正式消息展示规则，不从提交原文构造聊天记录。

### 2. 复用单个工作指示，不伪造传输类型

在 `InteractiveMode` 内区分前台空闲、预处理和回合运行。将预处理文案纳入内置 `formatWorkingMessage`，不写入 `currentTransport`，不提前派发 `turn_start`。已有 `WorkingStatusIndicator` 时刷新文案而非重启动画；后台任务变化也按当前阶段刷新。扩展隐藏或自定义文案仍优先，压缩、重试等专用指示结束后按当时状态恢复。清理时没有前台但仍有后台任务就只保留任务计数和默认标签。

### 3. 各条预览持有自己的展开状态

待处理容器中直接放置支持 `setExpanded` 的预览组件，使 `app.tools.expand` 继续控制全部条目。参考 `PromptInvocationMessageComponent` 的左键切换和 `MouseRegion`，不重新注册快捷键。仅当有换行或按当前可见列宽确实发生截断时提供展开提示；完整态按纯文本换行，避免把输入当成 Markdown 或重新展开命令。保持原有来源标识和队列取回提示。

`getQueuedInputs()` 的快照保留消息对象引用。生成展示文本时保留对应的对象，以原消息、压缩队列条目或当前提交实例关联组件；刷新时复用仍在显示的条目，新条目继承全局状态。不要按文字或数组下标匹配，也不要把展开状态写回消息。保留同一区域的 Bash 组件及其独立生命周期。

### 4. 限制整个待处理区而不是逐条截断

在 `createChatViewport` 复用上下方小组件使用的 `ScrollView` 和区内滚动策略，包住待处理容器而非每条消息。按当前全屏可用行数计算上限，取三分之一向下取整；不能用已经缩小的输入区高度再除一次。布局变化时重算上限并夹紧滚动位置，短内容不预留空白。保留现有紧凑阅读模式和聊天跟随状态。普通模式直接挂载原容器，不接管终端鼠标。

### 5. 参考与复用边界

Pi Durable 的 `packages/durable/src/harness/generation.ts` 区分 `prepare` 和 `request`，但它的检查点服务于任务恢复，不适合驱动瞬时 TUI。参考 [Codex 的输入预览](https://github.com/openai/codex/blob/main/codex-rs/tui/src/chatwidget/input_queue.rs) 将不同类别分开展示的做法；Pi 已有队列和渲染组件，不再维护第二份队列。

## Risks / Trade-offs

- 同步代码占用事件循环时不能立刻绘制。验收以异步钩子未释放时的首个可渲染帧为准，不承诺缩短钩子耗时。
- 快速提交、异常返回和会话切换可能交错。用可暂停的输入钩子和受控会话验证清理，不依赖真实网络或固定睡眠。
- 过长的预览可能遮住输入框或让滚轮带动聊天。用小尺寸全屏终端验证多条合计限高、滚动边界、窗口缩放与清空后的空间回收。
