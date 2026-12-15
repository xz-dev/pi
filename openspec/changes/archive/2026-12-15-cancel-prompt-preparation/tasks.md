## 1. 复现准备阶段的中断缺口

- [x] 1.1 在 `patch/tui-prompt-feedback` 的 `packages/coding-agent/test/interactive-compaction-input.test.ts` 复用虚拟终端和 `suite/harness.ts`，分别暂停 `input`、`before_agent_start` 和 `agent_start`。发送一次 Esc，先在钩子未释放时断言已退回草稿，再释放钩子检查模拟模型调用数。确认旧实现前两例失败，`agent_start` 对照例通过。

## 2. 让准备工作随本次提交取消

- [x] 2.1 在 `core/extensions/runner.ts` 的输入和启动钩子链复用可取消等待。用 `extensions-runner.test.ts` 验证中断后无需等待首个处理器返回，后续处理器不运行；迟到的结果或拒绝不改写输入、不产生误报，正常钩子仍按顺序执行。
- [x] 2.2 在 `core/agent-session.ts` 传递本次准备信号，覆盖输入、异步凭据检查、启动钩子和交接前的异步处理。用 `suite/agent-session-prompt.test.ts` 阻塞后取消，验证准备能结束、空闲等待能释放，未消费下一轮消息、未写入本次正式输入、未调用模型，下一次提交能正常完成。保留原有无信号调用和真实失败用例。
- [x] 2.3 在 `modes/interactive/interactive-mode.ts` 让 `app.interrupt` 优先取消仍由本次提交持有的准备信号，交给 Agent 后走原中断路径。复用未交付输入的回填与清理，通过 1.1，并验证未展开的原命令只出现一次，与已有草稿相隔一个空行，不显示失败提示或自动重发。

## 3. 验证迟到结果与既有交互

- [x] 3.1 在旧钩子仍阻塞时提交下一条消息，随后让旧钩子成功或失败。用 `interactive-compaction-input.test.ts` 和 `interactive-tool-call-tasks.test.ts` 验证同文重提只发送一次，切换会话后不串写，取消不会中断并发请求、取走无关队列或清除后台任务计数。
- [x] 3.2 用改绑后的中断键、打开的补全菜单、隐藏的工作指示验证按键归属。运行 `agent-session-concurrent.test.ts`、`suite/agent-session-compaction-input-order.test.ts` 和已有 `6234-esc-abort-stuck-extension-tmux.test.ts`，确认运行中 Esc、压缩及已接收输入的持久化语义不变。
- [x] 3.3 在包含 `patch/idle-interrupt-hook` 的下游组合结果上运行 `idle-interrupt-hook.test.ts` 和上述定向测试，验证取消准备不触发空闲监听或双击导航，正常空闲行为及压缩、重试按键仍生效。运行仓库根目录 `npm run check`，确认检查通过。
