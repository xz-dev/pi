# long-turn-runner Specification

## Purpose

让 agent 在 Pi 会话内启动并行的长时命令，保留对其运行时间、取消和输出的控制，不要求命令在 Pi 退出后存活。

## Requirements

### Requirement: 立即托管已授权的命令

Pi SHALL 接受 `long_turn({func_data:{name,arguments}, running_time_sec?})`；`arguments` 是原工具的 JSON 对象。首版只接受当前会话获准调用且实际由 Pi 接管进程树的内置 `bash` 或 `powershell`，沿用目标的参数校验、调用钩子和执行约束。启动成功 SHALL 返回一个会话任务 ID，使 agent 可立即使用 `tool_task`，无需等待命令完成或达到普通工具的自动转后台阈值。

#### Scenario: 构建和其他工作并行
- **WHEN** agent 用 `{"func_data":{"name":"bash","arguments":{"command":"npm run build"}}}` 启动一个尚未完成的构建
- **THEN** 它得到任务 ID，能在同一会话处理别的工作；命令只执行一次，不需要 `&`。

#### Scenario: 包装不扩大权限
- **WHEN** 目标未获准、不具备受管执行路径、参数无效、被钩子阻止，或工具白名单不允许提供 `tool_task` 管理手段
- **THEN** Pi 不执行命令，也不留下不可管理的运行任务；不能用同名覆盖工具、递归 `long_turn` 或外部托管来绕过限制。

### Requirement: 仅按清醒时间消耗可续租预算

Pi SHALL 在内存中维护租期；启动省略 `running_time_sec` 时取 600 秒。启动和 `tool_task({action:"renew",id,running_time_sec})` 只接受 1 至 3600 的整数秒。续租 SHALL 自接受时起重置预算和该租期的提醒状态，不叠加剩余秒数，不重启命令。休眠与系统日期跳变 SHALL NOT 扣减清醒时间预算。原工具的 `timeout` 是独立的执行上限。

#### Scenario: 休眠并恢复
- **WHEN** 默认租期已消耗 420 秒，机器休眠 8 小时后恢复
- **THEN** 约剩 180 秒，不因唤醒或改动系统时间而立即提醒。

#### Scenario: 续租不重启也不无限加时
- **WHEN** 运行中或待续租的任务续租 3600 秒
- **THEN** 同一 ID、同一执行从现在获得 3600 秒，多次合法续租可使累计运行时间超过一小时；0、3601、小数和续租普通或已停止任务均被拒绝，不改变原状态。

#### Scenario: 原调用有更短的硬超时
- **WHEN** 原工具设置 `timeout:30`，租期为 600 秒，命令 30 秒后仍未完成
- **THEN** 命令沿原超时路径结束，不改为等待续租；`wait` 的等待时限也不能改变租期。

### Requirement: 到期立即提醒一次，送达后才计轮

对仍在运行的长时任务，Pi SHALL 每个租期仅发送一次模型可见的插件消息，带任务 ID 和立即续租或立即取消的可调用示例；消息 SHALL NOT 提及十轮宽限、建议稍后处理或输出任务日志。会话空闲时该消息可唤醒 agent；繁忙时进入下一次安全的模型输入。Pi SHALL 从首次带入该提醒的模型轮次起，按任务和租期分别计数；一次模型响应及其一批工具调用算一轮。查列表、读取结果和空闲本身均不续租。

#### Scenario: 忙碌与等待都不丢失续租机会
- **WHEN** T 到期时 agent 正在处理另一批工具，或同一轮正阻塞于 `tool_task wait(T)`
- **THEN** 已经开始的轮次不追溯扣减；对 T 的等待提前释放并表明需要续租。第一个实际收到提醒的模型轮次才是第 1 轮，不另起第二条提醒。

#### Scenario: 一轮中的多次调用及多个任务
- **WHEN** 提醒送达后 agent 在同一轮调用多个工具，其中只对 T1 续租，T2 仍待续租
- **THEN** T1 开始新租期，旧提醒不再影响它；T2 只使用一次轮次机会。

### Requirement: 只有进入第十一轮才静默请求停止

Pi SHALL 接受送达提醒后第 1 至第 10 轮内的有效续租；如果实际开始第 11 个模型轮次时任务仍在运行且未续租，Pi SHALL 在该轮能执行工具前只请求取消一次。Pi SHALL NOT 为凑够轮次唤醒 agent、追加提醒、启用备用时间上限，或因这次自动停止及其完成结果插入消息。会话关闭与用户显式取消不受此宽限约束。

#### Scenario: 第十轮续租仍有效
- **WHEN** agent 在第 10 轮的工具批次中对 T 有效续租
- **THEN** 第 11 轮开始时不会因上一租期停止 T；只有新租期再次到期才可再提醒一次。

#### Scenario: 空闲不算第十一轮
- **WHEN** agent 收到提醒后只完成一轮便空闲数小时，后来又执行九轮再度空闲
- **THEN** 只要 T 未自然结束且未被显式取消，就继续运行；只有下一次实际进入第 11 轮才请求取消，不另发消息或唤醒。该轮再续租不能撤销已经发出的取消。

### Requirement: 手动取消等待受管进程树的结果

手动 `tool_task({action:"cancel",id})` 对有 procward 所有权的普通自动转后台及长时 shell，SHALL 通过同一个原生控制生命周期请求取消，并等待现有有界清理结果。拿到清理证据才 SHALL 报告已确认并返回范围 `kernel` 或 `best-effort`；证据缺失或无效时 SHALL 返回清理未确认，不得报告已停止。重复取消同一正在回收的任务 SHALL 等待同一结果，不重复发信号。没有原生所有权证明的工具 SHALL 保留只报告请求状态的行为。第十一轮自动停止只在后台继续等待，不阻塞模型轮次，也不插入消息。

#### Scenario: 手动取消等待原生清理
- **WHEN** 分别手动取消一个由 procward 托管的普通后台 shell 和长时 shell，原生命令已退出但清理证据尚未到齐
- **THEN** `cancel` 不提前返回；证据齐备后返回确认及范围，重复取消不发第二次信号。`info` 与 `wait` 保留已知终态和输出。

#### Scenario: 清理未确认与没有原生证明不同
- **WHEN** 原生清理证据超过原有时限仍缺失，或目标是没有 procward 所有权的扩展工具
- **THEN** 前者有界地返回清理未确认，后者保留取消请求状态；两者均不得声称进程树已停。

### Requirement: 统一查询、保留终态和输出

`tool_task` SHALL 对当前会话的受管工具执行使用同一套 ID。`list` 无筛选时包括尚存的终态记录；`list` 配 `status:"running"` SHALL 返回全部仍在运行（含待续租）的普通托管任务和长时任务。每行和 `info` 均 SHALL 显示任务类型、ID、工具和状态。`info` SHALL 区分正在停止、已停止和清理未确认，并在已知时给出开始时间、停止时间及原因。`wait` SHALL 返回同一任务已保留的输出和结果，包括自动停止前捕获的输出，沿用原工具的截断规则；读取不重跑任务。

#### Scenario: 不打开详情也能区分类型
- **WHEN** 普通自动转后台任务 A 正在运行、长时任务 B 正待续租、长时任务 C 已因未续租停止
- **THEN** 运行中列表显示 A 为普通、B 为长时且待续租，不列 C；无筛选列表仍列 C，`info(C)` 给出停止原因及已确认的停止时间。没有被托管的瞬时前台调用不计入列表。

#### Scenario: 取消不是清理确认
- **WHEN** T 已输出一行后收到自动或手动取消请求
- **THEN** 请求发出不等于已停止。若缺少原生清理证据，报告清理未确认；若确认完成，`wait(T)` 可反复读回已捕获的行和终态，且不触发再次执行。

### Requirement: 会话生命周期和现有行为保持隔离

长时任务 SHALL 存活于当前会话的多个模型轮次及 `/reload`，不因前台一轮结束而被回收；会话被替换或关闭时 SHALL 取消其仍受管的任务，不把任务或提醒转入新会话。Pi SHALL 保留普通工具的自动转后台、完成通知、普通 shell 后代清理，以及长时任务自然完成时已有的结果通知路径。

#### Scenario: 重载和替换不是同一件事
- **WHEN** agent 启动长时任务后执行 `/reload`，随后替换会话
- **THEN** 重载后同一 ID、租期和轮次仍然有效；替换时请求回收，后续提醒不得发往新会话。

### Requirement: 内置 skill 区分并行与持久运行

随 Pi 发布的 `persistent-background-tasks` skill SHALL 保留并更新：会话内并行时引导 agent 使用 `long_turn` 与 `tool_task`；只有用户明确要求任务在 Pi 退出后仍运行时，才说明如何交给外部所有者。受管工具不可用本身 SHALL NOT 成为使用外部托管的理由。

#### Scenario: 用户只想同时做两件事
- **WHEN** agent 想一边运行构建，一边处理别的工作，用户未要求构建在 Pi 退出后继续
- **THEN** skill 提供会话内启动、查询、续租或取消的指引，不推荐 systemd、tmux 或 shell 后台技巧；若缺少受管工具则报告限制。

#### Scenario: 用户明确要求跨 Pi 退出运行
- **WHEN** 用户要求 Pi 退出后服务仍需运行
- **THEN** skill 区分该需求与 `long_turn`，保留现有外部所有者交接、验证和停止指引，不承诺 `long_turn` 能跨会话运行。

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
