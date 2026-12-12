## Context

`packages/agent/src/agent-loop.ts` 已经能把正在执行的工具连同 `AbortController` 和最终结果交给 `ManagedExecutionRegistry`。`packages/coding-agent/src/core/agent-session.ts` 为符合条件的普通 shell 调用设置 600 秒转后台阈值；这是**交回控制权前的等待时间**，不是租期，也不是 shell 自己的 `timeout`。`tools/tool-task.ts` 目前支持 `list/info/wait/cancel`；自然完成时会话通过 `sendCustomMessage` 通知 agent。另一方面，`tools/owned-exec.ts` 根据 procward 控制通道判定子树清理结果。两个 ID 分别指工具执行和进程树，不能混用。

## Goals / Non-Goals

**目标：** 让控制权立即回到 agent，让任务所有权继续留在原会话；同一套执行记录既能续租，也能在事后解释「它何时、为何停下，已经输出了什么」。

**非目标：** 不让工具跨 Pi 退出运行；不替任意 MCP、远程执行适配器、不响应取消的扩展或同名覆盖工具承诺终止；不改变原工具超时，不把每个前台调用都登记为后台任务，也不为普通任务加租期。

## Decisions

1. **一个启动工具，复用 `tool_task` 管理。** `long_turn({func_data:{name:"bash",arguments:{command:"…"}},running_time_sec:1200})` 返回现有格式的 `taskId`；省略时用 600。按当前会话可调用的实际定义检查目标及本地所有权，验证目标参数并跑原调用钩子；不能根据名称直接调用 shell，也不能无视 `--tools` 激活管理工具。保留内层调用与外层 ID 的关联。允许启动前确认 `tool_task` 可激活，交回 ID 前已激活。保留串行执行约束。复用 agent loop 的执行/登记分界，在确认接管后立即返回，不用 `detachAfterSeconds:0` 模拟（现有实现把非正值视为不分离），也不先启动一个外层调用管不到的 Promise。一次准入只执行一次目标，普通自动分离策略不能为它再建一条任务记录。
2. **租期属于托管记录，不属于进程和 `wait`。** 在 `packages/agent/src/managed-executions.ts` 的记录上区分普通与长时，仅后者持有剩余预算、本租期标识、待送达/已送达状态及轮数。在会话内用可控的相对定时器逐个短间隔消耗预算（如每次到达扣 1 秒，再调度下一次），不按 `Date.now()` 的差值追赶错过的 tick；无活动租期就解除定时器。没有运行机会的时间不补扣，代价是宿主长时间阻塞时提醒可能稍晚。显示用的开始/停止时间戳仍可用日历时间，不参与控制。`renew` 验证 ID、状态与 1..3600 的整数值，作废旧回调/旧提醒，重置该记录而不重启执行。
3. **给一次提醒和十次真正的决策机会。** 到期只标为待续租并通过既有会话消息途径送达；空闲时用 `triggerTurn`，繁忙时按安全边界加入模型输入。正在阻塞本轮的 `wait(T)` 在 T 到期时提前结束等待，不取消、不消费结果。通知包含 ID 和直接可用的 `tool_task` 参数，例如「立即调用 `tool_task({action:\"renew\",id:\"T\",running_time_sec:600})`；若不再需要，立即取消」，不提轮数。以**模型输入首次实际带入该租期提醒**为第 1 轮，不以消息排队、`turn_start` 事件或时间戳为起点。每个新的逻辑模型轮次在提交请求边界检查一次；同一轮多个工具调用、网络重试、压缩和空闲都不另算。第 10 轮的整个工具批次仍可以续租；只有真实进入第 11 轮时才在其工具执行前请求取消，不增发模型请求。会话空闲不是定时停机条件。
4. **取消请求和最终结果分别记录。** 自动停止先记录本次取消原因、标记不发完成消息，再走同一 `AbortController` / 原生清理路径，防止完成回调抢先唤醒 agent。主动取消在记录上保留实际本地执行可用的原生清理句柄，复用 `process_kill` 已有的有界原生取消与确认，不按任务名、PID 或输出文字猜测。普通自动转后台与显式长时 shell 共用此路径；有原生句柄的 `tool_task cancel` 等待同一次清理的结果，返回范围或 `unconfirmed`；无句柄的通用工具保留原请求语义。不等待可能阻塞的扩展钩子来判定原生清理；自动停止只在后台消费同一结果。自然完成、续租、提醒投递和取消相遇时按同一任务及租期重新检查状态：已终止不再提醒，已续租不再处理旧提醒，已请求取消不再接受续租。等待 shell 的真实结果和清理证据，不把外层 abort 的合成错误当作实际输出或已清理证明。沿用 `bash.ts` 的输出快照、截断及溢出文件处理；`wait` 重放结果，`info` 查停止原因、时间以及清理未确认状态。不复制持续日志。无筛选 `list` 保留旧行为，`status:"running"` 包含运行中和待续租；模型可见文本和结构化详情均区分普通/长时。
5. **保留 skill，改清楚第一步。** 修改源文件 `packages/coding-agent/.pi/skills/persistent-background-tasks/SKILL.md`，不改已安装的副本或资源加载器。第一步区分「在 Pi 会话内同时做两件事」与「用户明确要求 Pi 退出后仍运行」。前者示范 `long_turn` 和 `tool_task`，不可用就说明限制；后者保留外部所有者的交接与停止验证。删除整份 skill 会一并丢掉后者；只更新工具文档则会让 agent 继续沿旧指引寻找外部服务。`builtin-skills.test.ts` 已覆盖该 skill 的发现、覆盖及交接说明，可在同一测试处核对新的选择规则。

**复用比较：** Pi Durable 的 `packages/durable/README.md`（Calling tools from tools / Tools that park）明确区分父调用结束时应回收的子工具，以及等待外部事件时不占进程的持久任务；均不是在当前 coding-agent 会话托管一个仍在运行的本地 shell。Codex 的 [unified_exec](https://github.com/openai/codex/tree/main/codex-rs/core/src/unified_exec) 也将返回控制权的 `yield_time_ms` 与后续 `write_stdin` 交互分开。这里已有托管记录、`wait` 和完成通知，直接复用，不移植另一套终端管理器。

## Risks / Trade-offs

- 提醒排队时任务可能已完成或续租 → 用任务 ID 和租期标识丢弃失效提醒；若第 10 轮续租，清掉旧租期的停止条件。
- 切换会话后旧回调仍可能完成 → 租期随会话内 registry 管理；`/reload` 保留记录，会话替换或关闭时先停止接收新任务，撤销定时器、等待订阅和待投递消息，再沿现有路径回收。
- 取消工具执行不等于确认进程树退出 → 保留原生清理证据及 `unconfirmed`；调用 ID 与 procward 的进程任务 ID 不相互替代。一个任务超期不能取消另一棵树。
- agent 收到提醒后一直没有新轮次 → 任务可能一直运行，这是选定的行为，而不是需要时间兜底的异常。用户仍可显式取消，会话关闭仍负责回收。

## Migration Plan

这是新增接口，无持久数据迁移。工具、续租规则、内置 skill 和用户文档在同一可用版本交付；不改变已有 `backgroundToolCalls` 配置。产品和测试通过持久下游补丁交付，不在重建后的 `main` 单独留下改动。撤回时整体移除显式入口、租期与对应指引，保留原来的自动转后台和进程清理路径。
