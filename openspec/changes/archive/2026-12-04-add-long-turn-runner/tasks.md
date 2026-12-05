## 1. 托管记录和租期

- [x] 1.1 扩展 `packages/agent/src/managed-executions.ts` 区分普通和长时记录，加入启动、按 ID 续租及终态原因；在 `packages/agent/test/managed-tool-executions.test.ts` 验证同一执行、同一 ID，普通/未知/已取消任务不能续租。
- [x] 1.2 用可控的内存倒计时驱动每次租期，结束、续租和释放会话时清除旧回调；用假时钟分别验证默认 600、边界 1 和 3600、非法输入无副作用、续租不叠加、8 小时休眠和日期跳变不补扣。

## 2. 启动、管理与结果

- [x] 2.1 增加 `long_turn`，复用内置受管 shell 的实际定义、原参数校验和工具钩子，把执行移交会话后立即返回并提供 `tool_task`；在 suite harness 中用受控命令验证先拿到 ID、只执行一次、下一轮可以做别的事。覆盖目标/管理工具被禁、同名覆盖、所有权关闭和钩子拒绝时不执行命令。
- [x] 2.2 扩展 `tool_task` 的 `renew`、`list` 运行中筛选及 `info` 输出；用普通运行、长时待续租和已停止三条记录验证可见文本和详情里的类型、ID、状态，以及无筛选列表仍可找到终态。
- [x] 2.3 接通普通受管 shell 和长时 shell 的手动取消：共享现有原生清理句柄，等待证据或有界地返回未确认；第十一轮自动停止只后台等待，通用扩展仍仅报告请求。用受管 shell 与 faux procward 用例验证退出早于清理、重复请求等待同一结果、缺证据、原硬超时、已捕获输出重放及其他任务不受影响。

## 3. 提醒交付与静默停止

- [x] 3.1 接入会话插件消息和同一任务的 `wait` 提前返回；用 `packages/coding-agent/test/suite/harness.ts` 和 faux provider 验证空闲可被唤醒、繁忙时等待可见模型输入、每租期只提醒一次、文案要求立即操作且不透露轮数，等待返回不丢失最终输出。
- [x] 3.2 在模型实际接收提醒后的逻辑轮次边界推进各任务的计数；用假时钟和 faux 回合验证一轮多工具只算一次、重试和空闲不算、续租 T1 不影响 T2。在第 1 轮后空闲、完成第 10 轮后再次空闲，均不停止也不制造下一轮。
- [x] 3.3 验证两个互斥结果：第 10 轮有效续租，任务继续；真正开始第 11 轮仍未续租，取消只发一次且不能被迟到的续租撤销。测试同时断言没有新增停止/完成消息或模型唤醒，`info` 仍报告相应时间与原因，`wait` 返回已捕获输出。
- [x] 3.4 验证自然结束、续租、过期提醒交付及会话释放之间的竞争；在会话 suite 中证明 `/reload` 保留租期与轮数，替换或关闭会话回收任务且不向新会话发消息，普通自动转后台和自然完成通知不变。

## 4. 内置 skill、文档与整体验收

- [x] 4.1 修改 `packages/coding-agent/.pi/skills/persistent-background-tasks/SKILL.md` 的说明和示例；更新 `packages/coding-agent/test/builtin-skills.test.ts`，核对会话内并行指向 `long_turn` / `tool_task`，工具不可用不触发外部托管，只有明确跨 Pi 退出需求才走外部交接，原发现和覆盖行为不变。
- [x] 4.2 更新 `packages/coding-agent/docs/usage.md`、`packages/coding-agent/docs/skills.md` 和 `docs/process-ownership.md` 的相关指引；对照工具 schema 核查默认启动、自定义租期、续租、筛选、取消和读取结果示例，区分工具任务 ID 与进程树 ID。
- [x] 4.3 运行改动所覆盖的 agent 托管执行、coding-agent faux suite、受管 shell 和内置 skill 的定向测试，以及 `npm run check`；用 `openspec validate add-long-turn-runner --strict` 复核规格。记录实际运行的平台和清理保证，不将未运行的平台测试视为通过。
