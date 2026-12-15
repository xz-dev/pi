## ADDED Requirements

### Requirement: Working 行按类型显示当前会话活跃任务

Pi 的内置交互式 `Working` 指示 SHALL 在已有标签后以 ` | ` 分隔任务数。只统计当前会话受管的工具执行：`running`、`awaiting_renewal`、`cancel_requested` 属于活跃，`completed`、`error` 属于非活跃。`ordinary` 只计入 `task`，`long_turn` 只计入 `long-turn task`（复数 `long-turn tasks`）；普通在前、长时在后，中间用 ` / `。数量为 1 用单数，大于 1 用复数，零值分类及其分隔符不显示。路径、Git 分支和会话名所在的页脚行 SHALL 保持原样。

#### Scenario: 两类同时活跃
- **WHEN** 前台显示 `Working(SSE)`，当前会话有两个普通后台任务和一个待续租的长时任务
- **THEN** 指示显示 `Working(SSE) | 2 tasks / 1 long-turn task`；同一长时任务不计入 `2 tasks`。

#### Scenario: 只有一类或没有后台任务
- **WHEN** 前台显示 `Working(WS/full)`，普通活跃任务由两个变为零，且没有长时任务
- **THEN** 指示从 `Working(WS/full) | 2 tasks` 变为 `Working(WS/full)`，不残留 `|`、`/` 或 `0 tasks`。

### Requirement: 后台活动维持 Working 但不占用前台

前台 run 结束后，若仍有活跃受管任务，Pi SHALL 清除该 run 的传输标签并保留内置 `Working` 与计数；最后一项进入终态且无前台工作时 SHALL 移除该指示，不等下一次输入或模型请求。仅维持指示 SHALL NOT 让空闲会话变为 streaming、排队用户的新输入、触发模型轮次或改变 Esc 的后台任务取消语义。已有的重试、压缩等专用指示及扩展显式隐藏 Working 的行为不变。

#### Scenario: 模型结束，后台构建继续
- **WHEN** 最后一次传输为 SSE，前台 run 结束，只有一个正在执行的长时构建
- **THEN** 指示为 `Working | 1 long-turn task`，不再显示 SSE，用户可立即提交新消息。

#### Scenario: 正在停止与已经停止
- **WHEN** 后台仅剩一个普通任务，它收到取消请求但尚未结束，随后进入终态
- **THEN** 请求取消后仍显示 `Working | 1 task`，进入终态后即撤下该指示；这次刷新本身不发会话消息。

### Requirement: 用户可按活跃状态打印受管工具任务

内置只读命令 `/tool_call_tasks` SHALL 打印执行时刻当前会话的活跃任务快照，与 Working 计数使用同一范围。`/tool_call_tasks inactive` SHALL 只打印当前会话仍保留的终态记录；两种列表均逐项显示任务 ID、类型、工具名和状态，筛选后为空时明确提示没有对应任务。命令 SHALL 在本地处理而不发给模型，不消耗续租轮次，不等待或改变任务，不打印工具原始输出。

#### Scenario: 两种查询互斥
- **WHEN** 当前会话有正在停止的普通任务 A、待续租的长时任务 B 和已失败的长时任务 C，用户分别运行无参命令和带 `inactive` 的命令
- **THEN** 无参命令仅列 A、B；`inactive` 仅列 C。两份快照均能凭同一个 ID 识别任务，不含其他会话的任务。

#### Scenario: 清空后能区分没有活跃任务与没有历史
- **WHEN** 当前会话没有活跃任务，但保留着已完成的任务，用户运行无参命令
- **THEN** 显示没有活跃任务的提示，不自动放宽筛选；若 `inactive` 也没有记录，则该命令明确提示没有非活跃任务。

### Requirement: inactive 参数可发现并可补全

`/tool_call_tasks` SHALL 沿用内置斜杠命令的两阶段补全。确认命令名不自动选入参数；无参回车可直接查询。进入参数补全时，空前缀或匹配前缀（如 `in`）SHALL 提供 `inactive`。未知参数 SHALL 给出 `/tool_call_tasks [inactive]` 用法，不回退为普通模型输入。

#### Scenario: 不指定参数仍能立即执行
- **WHEN** 用户在命令名菜单中按 Tab 确认 `/tool_call_tasks` 后直接按 Enter
- **THEN** 打印活跃任务，不自动插入 `inactive`。

#### Scenario: 补全终态筛选
- **WHEN** 命令名已确认，用户在空参数处主动请求候选，或输入 `in` 请求补全
- **THEN** 可以选中 `inactive`；按 Enter 执行 `/tool_call_tasks inactive` 后只打印非活跃记录。
