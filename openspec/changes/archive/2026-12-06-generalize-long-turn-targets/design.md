## Context

当前有两个入口。`AgentSession._syncManagedToolExecutions()` 给普通调用配置按名称匹配的转后台规则，`getDetachAfterMs()` 决定等多久；`long_turn` 则在工具 schema 和会话入口限制目标为内置 shell。两者后续已经共用 `ManagedExecutionRegistry`。普通调用的等待阈值、显式调用的租期，以及 MCP 请求自身的超时，虽然都以秒计，却回答三个不同的问题。

`clarify-long-turn-selection` 已有独立提案、增量规格、一个未勾选的任务以及补丁工作树中的文案修改。前序规格的“超过 1 分钟”保留；其中对 shell 的特指只适用于扩展目标之前的版本。新规格按同名 Requirement 修改前序条款，不新增第二条相互矛盾的指引。

## Goals / Non-Goals

- 用户只需决定一次哪些工具适合后台执行；显式启动、自动切换和 Pi 分发的嵌套调用不得给出相反答案。
- 保留原工具的授权和可见性。允许后台不表示允许调用隐藏的 MCP 工具，也不表示有权终止远端进程。
- 不为每个插件新增“支持后台”的注册标志，不引入第二套任务管理器，不把时长预估变成运行校验。不控制任意插件私下执行的外部代码。

## Decisions

1. **先判断是否允许，再决定何时转后台。** 保留 `backgroundToolCalls` 的“工具名 → 规则”结构；新增 `disabledBackgroundToolCalls: string[]`。按最终生效设置的字段是否存在选择模式，不能先把缺省归一成 `{}`。白名单为配置键与内置 shell 的并集；黑名单从普通可调用工具中扣除列出的名字；缺省与空黑名单相同。两字段同时生效视为无效配置，包括来自用户和项目两层的冲突；报告字段及来源，不以静默切换到默认全开放来恢复。沿用现有设置诊断和上次有效策略，首次加载遇冲突则不开放后台。`tool_task` 与 `long_turn` 是管理入口，不是可脱离前台的目标。
2. **动态解析实际目标，共用一个决定。** 普通执行只在允许时应用既有自动阈值；未显式覆盖的 shell 仍只在省略 `timeout` 或 `timeout > 1200` 时按 600 秒阈值自动切换。显式启动不等待阈值：将 `func_data.name` 从两个枚举放宽为注册名，在本次调用的可调用工具集中解析，再用相同策略判断。保留 `tool_task` 管理手段、参数校验、原钩子和结果。插件按实际执行目标处理，不因名称碰巧是 shell 就获得原生清理证明。无关设置变化不应重启已执行的工具。
3. **嵌套按实际目标判断，而不是看网关的名字。** 内置 codemode 在 `packages/coding-agent/src/extensions/codemode/execute.ts` 通过 `ctx.executeTool()` 分发，`AgentSession._executeNestedToolCall()` 已有 `parentToolCallId`。在此传递/查询所属调用是否已在后台；后台分发只限前台的目标时，在发出请求前拒绝。反方向也要保护：只限前台的子调用已开始且尚未结束时，其任一祖先都不能转后台。子调用准入和祖先转后台需使用同一份执行状态，不能在两个异步检查之间留下竞态。跨网关的封装若无法给 Pi 提供实际目标或上述保证，应在存在相关限制时保持前台，不靠解析脚本文本猜测子调用。对独立 MCP 服务只约束 Pi 发出的请求，不宣称可以审计服务内部行为。
4. **复用已有执行与取消机制。** `packages/agent/src/agent-loop.ts` 的 `startLongTurnToolCall()` 已接受通用 `AgentToolCall`；普通工具也已有按名称托管、取结果和取消的路径。继续使用现有注册表及原生取消证据。Pi Durable 的 `packages/durable/src/codemode/codemode.ts` 同样按实际子调用分发到 `api.executeTool`，可借鉴这个检查位置，但不引入 Durable 的持久会话或存储；当前任务只活在本次 Pi 会话。
5. **两个变更同批交付，规格有先后。** 前序变更的 90 秒异步、60 秒边界和无需异步三个场景沿用。候选代码中的最终提示应表达：`Use long_turn only when the target tool may run in the background, the call must run asynchronously, and you expect it to take more than 1 minute. Otherwise, call the target tool directly.` 不叠加两段描述，不把中间的 shell 专用文本当作最终交付物。两个变更都通过实际验收后，未来同步或归档规格时先合入 `clarify-long-turn-selection` 的 ADDED，再合入本变更对同名条款的 MODIFIED；不要反序。

## Risks / Trade-offs

- **升级改变缺省行为。** 没填配置的长时插件可能首次转后台。在设置与使用说明中给出恢复旧范围的 `backgroundToolCalls: {}` 和只禁止单个工具的黑名单示例；黑名单不会使该工具无法在前台调用。
- **前台/后台切换与嵌套并发。** 用可控时钟和人工挂起的假工具覆盖“先分发再到时”和“先到时再分发”；用调用计数、实际结果和状态判断，不用真实 MCP 服务或耗时等待。
- **全量检查已有阻塞。** 前序变更记录了补丁基线和文案修改后相同的 51 条 TypeScript 诊断。它们不是新功能的测试结果，也不是豁免；联合验收需在实际候选树重跑，区分基线与新增诊断。未通过前不得把联合交付标为完成。
