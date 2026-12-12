## Context

见 `proposal.md` 和 `specs/tui-request-switch-indicators/spec.md`。`InteractiveMode` 的 `setPendingModelSwitch` 和 `setPendingThinkingLevelSwitch` 在选择时就向聊天区追加箭头行。再次选择会先把上一行改成确认态，`turn_start` 则确认剩余行。`packages/coding-agent/test/interactive-model-switch-indicator.test.ts` 还显式要求保留这些未使用的中间值。

`packages/agent/src/agent-loop.ts` 在 `turn_start` 后仍会准备输入、执行 `prepareRequest`、转换上下文和获取凭据。`packages/coding-agent/src/core/model-runtime.ts` 还会延迟解析服务商和认证信息。回合开始、调用流函数和发送模型请求是三个不同的时点。

## Goals / Non-Goals

**Goals:** 让交互界面识别用户切换，让请求链路确认实际使用，两者缺一不可。普通提交、工具后的下一次请求和重试使用同一判断。

**Non-Goals:** 不把聊天区变成路由日志；不改变会话树中的 `model_change`、`thinking_level_change`、默认值保存确认、底栏或错误提示。不解析各服务商的原始请求体来推断服务端内部推理量，不把提示写入模型上下文。

## Decisions

### 1. 保留选择信息，不预先创建聊天行

复用现有快捷键、命令和选择器汇合的切换入口。只记录哪些选择由用户改变，模型与推理强度分开判断。模型身份使用现有的服务商和模型 ID 比较；推理强度使用 Pi 按模型能力限制后的档位。换模型时重新核对用户尚未用过的强度，不显示被新模型淘汰的中间值。

进入会话或切换分支时以当前选择作初始基准，清除旧界面待确认的选择。之后以已发出对话请求对应的选择为准。比较的是用户选择，不是虚拟模型每次自动挑选的路由；展示的是该次请求最终使用的值。无用户切换不产生新提示。等待固定时间或覆盖上一条聊天行都不能证明选择用过，还可能留下空行。

### 2. 在请求确定时取值，在发送有依据时展示

在 `AgentSession` 确定该次请求的选择和路由时关联用户切换，在 agent 循环把最终模型与 `reasoning` 交给流函数时固定展示值（未启用推理为 `off`）。两者属于同一次请求。发送确认到达时不再读取实时 `session.model` 或 `session.thinkingLevel`。例如请求已采用 B，确认前用户又选了 C，确认只能记录 B；即使用户切回 A，也应在 B 发出后重新按 B 判断下一次 A。

复用 `streamAssistantResponse` 已有的请求级回调作用域，向交互层传递一次发送确认，仅含识别该次选择所需的信息和最终模型标识、Pi 推理档位。不得转发完整模型、请求体、密钥或请求头。只接入当前对话的生成请求，不从共享运行时收集所有流量。已关闭会话或已失效请求的迟到回调不能作用于新界面。

### 3. 区分发送依据与准备信号

- WebSocket：复用 `packages/ai/src/api/openai-responses-websocket.ts` 在 `socket.send` 成功返回后的 `onSent`。`emitTransport` 在序列化和发送之前就会触发，不能用来确认。
- HTTP：在生成请求收到响应头时即可确认，覆盖正常响应及 429、500 等错误响应，不等待正文。复用现有 `onResponse`，并核对 SDK 抛出 HTTP 错误和内部重试的路径；遗漏时在持有该次响应的适配器边界补报，不从错误字符串猜测。`onPayload` 和压缩探测都早于实际发送。
- 其他传输：使用适配器能确认已发送或已收到服务端响应的等价信号。没有这类证据时不提前确认。不能笼统使用 `message_start`，因为 `Agent.handleRunFailure` 也会为本地失败构造助手消息。

同一次请求的重复回调只确认一次。已确认时先比较再更新基准，在对应回复或错误前按需追加 `Model: …`、`Thinking level: …`，不创建空占位。传输重试和后续相同配置的请求均不重复提示。发送前取消或失败则不推进基准。

### 4. 复用边界

Pi Durable 的 `packages/durable/src/harness/generation.ts` 区分请求准备和流式进度，空的 `start` 不构成可展示内容。沿用区分阶段的做法，不引入其持久化进度机制，也不等正文才确认，否则会漏掉错误响应。[Codex 的模型客户端](https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs) 在 HTTP 和 WebSocket 路径复用 `build_responses_request`；借鉴按请求固定配置，不把构造请求等同于已发送。

## Risks / Trade-offs

- HTTP 已发出但收到响应前断线，且适配器没有可靠的发送回调：宁可不显示也不把本地失败误报为使用。保留原错误，下一次有依据的请求仍可确认该切换。
- 有些适配器仅在成功路径报告响应：用本地可控的错误响应和发送失败作对照，逐一核实，不用仅模拟 `turn_start` 的测试代替传输验证。
- 边界涉及多个下游补丁：交互行为归入现有 `patch/message-origin`，请求层改动随对应模块的维护分支验证。无需迁移会话文件，回退展示逻辑不影响已保存的选择。
