## Context

见 `proposal.md` 和 `specs/tui-prompt-feedback/spec.md`。`Processing:` 从接受输入一直显示到正式用户消息出现。它跨过了 Agent 启动的边界，不能据此判断谁负责取消。

在虚拟终端中分别阻塞三个钩子，发送一次 Esc，先观察界面，再释放钩子。使用本地模拟模型，以下路径与下游构建 `6da8af22` 一致：

| 阻塞点 | Esc 到达时 | 钩子仍阻塞时 | 释放后的模型调用次数 |
| --- | --- | --- | --- |
| `input` | 会话仍被视为空闲 | 预览保留，未退回草稿 | 1 |
| `before_agent_start` | 会话已忙，Agent 尚无信号 | 只记录中断请求 | 0，释放后才回填 |
| `agent_start` | Agent 已有信号 | 立即退回草稿 | 0 |

下游 [Esc 补丁 f0a4d9ae6c](https://github.com/xz-dev/pi/commit/f0a4d9ae6c43b12232088823a745ad59261f3b17) 在 `AgentSession._handleAgentEvent` 用 `agent.signal` 和 `abortable()` 停止等待扩展。`agent-session-concurrent.test.ts` 和 `6234-esc-abort-stuck-extension-tmux.test.ts` 分别覆盖 `agent_start` 和 `context`。`agent-session-prompt.test.ts` 的 `before_agent_start` 用例在调用 `abort()` 后主动释放钩子，验证的是最终取消，不是立即取回草稿。

## Goals / Non-Goals

**Goals:** 每次提交只有一个中断目标。准备阶段取消后，前台可以继续接收输入；原文与已有草稿的顺序沿用 `Pending:` 未交付时的恢复逻辑。

**Non-Goals:** 不改 `Pending:` 的压缩流程或已接收消息的持久化规则。不提前触发 Agent 事件，不改变 `isStreaming`、RPC 的提交回执或 SDK 默认中断语义。不为扩展新增事件，不强制终止第三方代码。

## Decisions

### 1. 用提交实例交接中断权

`InteractiveMode.promptWithPendingDisplay` 只为进入 `Processing:` 的新交互提交持有一个 `AbortController`，通过 `PromptOptions` 的内部可选准备信号传给 `AgentSession.prompt`。不把信号放在会话全局：等待 `input` 时，扩展可以启动另一条请求，不能中断那条请求或取走它的队列。

保留补全、对话框、压缩和重试的现有优先级。普通 `app.interrupt` 处理器在流式和空闲分支之前检查该提交是否仍持有准备信号。若是，只取消这次准备并消费按键；否则沿用原分支。`preflightResult` 报告 `started` 时同步交回原 Esc 路径，`handled`、`queued` 或提前退出时结束准备。不能等到 `turn_start` 或预览消失才交接，否则会拦截已经能正常中断的 `agent_start`。

### 2. 复用可取消等待，不让旧操作继续提交

沿用旧 Esc 补丁的做法：中断的是 Pi 的等待，不是整个进程。新等待点复用 `packages/coding-agent/src/utils/abort.ts` 的 `raceWithAbortSignal`。它在信号已经取消时也会接住迟到的拒绝，且保留取消原因。已运行的 Agent 继续使用原 `abortable()`，不新增竞速工具。Pi Durable 的 `packages/durable/src/harness/generation.ts` 也在准备时使用操作信号，但其任务检查点和恢复机制不适合临时草稿。

- `input` 和 `before_agent_start` 在扩展调度时按处理器中断等待。取消后不再进入下一处理器，不应用迟到的改写或消费结果，不把取消作为扩展异常或慢钩子警告上报。保持无准备信号时的调用行为。
- `ModelRuntime.checkAuth` 已接受 `{ signal }`。传递本次信号，并保证即使底层操作未响应取消，前台也能退出等待。异步图片处理等准备步骤同样在交接前受该信号约束。
- 在排队、消费 `nextTurn`、应用工具和提示词变更、报告 `started` 之前检查本次取消。沿用 `prompt` 的 `finally` 释放预检计数，沿用 `_startRun` 已有的准备失败清理释放忙状态和空闲等待者。不要只在 TUI 外层抢先返回：旧的 `session.prompt` 仍可能发送消息。

### 3. 只从未交付输入恢复一次

沿用 `restoreSubmittedInput()` 和 `clearSubmittedInput()`，不把原文再放入 `Steering:` 或 `Follow-up:`。按键只发出取消请求；提交退出时由原提交实例负责回填、清理和刷新。仅对本次准备取消抑制错误提示，其他失败保持原有报告。编辑器结果为提交原文，若还有非空草稿则追加一个空行和草稿。已换会话或被替换的提交不得再写编辑器。

`Pending:` 是回填方式的参照，不是要调用 `abortCompaction()`。压缩期间及运行阶段的专用处理、已排队草稿的既有取回规则和后台任务计数都保留。

## Risks / Trade-offs

- 旧扩展忽略取消 → 停止等待并丢弃迟到结果；扩展已自行发起的外部操作不可撤销。同步代码占用事件循环时，以主编辑器实际收到中断为起点。
- 旧提交与新提交文本相同 → 按会话和提交实例区分，不能按文本匹配。用旧钩子晚于新提交结束的场景验证。
- 下游分支基线不同 → 已发布的 `patch/tui-prompt-feedback` 继承 `patch/esc-abort`，在前者补齐交接前逻辑即可。`patch/idle-interrupt-hook` 单独合入，须在组合结果再验证空闲按键。规格以 `openspec` 分支已归档的 `tui-prompt-feedback` 为基线，不重复创建主规格。
