## 1. 规格

- [x] 1.1 在 `openspec` 写下 proposal、design、spec 与 tasks，`openspec validate idle-interrupt-extension-hook --strict` 通过

## 2. 钩子

- [x] 2.1 `ctx.ui.onIdleInterrupt` 加到 `ExtensionUIContext`。交互模式在空闲且键到达主编辑器时调用；RPC、print、JSON 的方法存在但不触发
- [x] 2.2 自动补全、bash 模式、overlay 焦点、流式回复和正在执行的 bash 不触发。改绑的 `app.interrupt` 触发，Escape 在被改掉之后不触发
- [x] 2.3 监听器全部运行。`{ action: "handled" }` 抑制空编辑器双击 Escape；不处理则保留。退订后不再调用

## 3. 文档与同步

- [x] 3.1 `packages/coding-agent/docs/extensions.md` 与 RPC 限制说明写清契约、探测方式和用法
- [x] 3.2 `ci` 的 `PATCH_ORDER`、同步工作流抓取列表和长度计数登记该补丁，最后 13 项不变。README 与 `docs/downstream-changes.md` 各有一条说明
