# long-turn-runner Specification

## Purpose

让 agent 在 Pi 会话内启动并行的长时命令，保留对其运行时间、取消和输出的控制，不要求命令在 Pi 退出后存活。

## Requirements

### Requirement: 立即托管已授权的命令

Pi SHALL 接受 `long_turn({func_data:{name,arguments}, running_time_sec?})`；`arguments` 是原工具的 JSON 对象。目标必须是当前会话可直接调用、并且按生效后台策略允许后台执行的普通工具。资格由 `backgroundToolAllowlistMode`、`disabledBackgroundToolCalls` 和内置 `bash`/`powershell` 规则决定，不由 `backgroundToolCalls` 的键决定，也不按内置、扩展、SDK 或 MCP 来源划分。Pi SHALL 沿用目标的参数校验、调用钩子和执行约束。启动成功 SHALL 返回一个会话任务 ID，使 agent 可立即使用 `tool_task`，无需等待命令完成或达到普通工具的自动转后台阈值。拒绝时 SHALL 不执行目标、不登记任务。`long_turn` 和 `tool_task` 本身不是可后台执行的目标。

#### Scenario: 构建和其他工作并行
- **WHEN** agent 用 `{"func_data":{"name":"bash","arguments":{"command":"npm run build"}}}` 启动一个尚未完成、且后台策略允许的 `bash` 构建
- **THEN** 它得到任务 ID，能在同一会话处理别的工作；命令只执行一次，不需要 `&`。

#### Scenario: 包装不扩大权限
- **WHEN** 目标未获准、后台策略不允许该注册名、参数无效、被钩子阻止，或工具白名单不允许提供 `tool_task` 管理手段
- **THEN** Pi 不执行命令，也不留下不可管理的运行任务；不能用同名覆盖工具、递归 `long_turn`、`backgroundToolCalls` 的键或外部托管来绕过限制。

#### Scenario: 启动允许后台执行的扩展或 MCP 工具
- **WHEN** 模型用有效参数包装一个可直接调用的报告插件或 MCP 工具
- **THEN** 它立即得到任务 ID，稍后用该 ID 取得原调用的结果或错误；取消没有原生所有权证明的调用只报告请求状态，不宣称远端任务已停止。

### Requirement: 仅按清醒时间消耗可续租预算

Pi SHALL 在内存中为两类后台任务维护租期。普通调用自实际转后台时获得 600 秒，前台等待不计入租期；`long_turn` 自启动时计时，省略 `running_time_sec` 时取 600 秒。显式启动和 `tool_task({action:"renew",id,running_time_sec})` 只接受 1 至 3600 的整数秒。续租 SHALL 自接受时起重置预算和该租期的提醒状态，不叠加剩余秒数，不重启命令，不改变任务类型。休眠与系统日期跳变 SHALL NOT 扣减清醒时间预算。原工具的 `timeout` 是独立的执行上限。

#### Scenario: 前台等待不消耗租期
- **WHEN** 普通工具在前台等待后实际转后台
- **THEN** `info` 显示 `ordinary` 和初始 600 秒预算，`Working` 仍计为 `task`；未转后台的调用没有租期。

#### Scenario: 休眠并恢复
- **WHEN** 默认租期已消耗 420 秒，机器休眠 8 小时后恢复
- **THEN** 约剩 180 秒，不因唤醒或改动系统时间而立即提醒。

#### Scenario: 续租不重启也不无限加时
- **WHEN** 运行中或待续租的普通或长时任务续租 3600 秒
- **THEN** 同一 ID、同一执行从现在获得 3600 秒，多次合法续租可使累计运行时间超过一小时；0、3601、小数和续租未知、已请求取消或已结束任务均被拒绝，不改变原状态。

#### Scenario: 原调用有更短的硬超时
- **WHEN** 原工具设置 `timeout:30`，租期为 600 秒，命令 30 秒后仍未完成
- **THEN** 命令沿原超时路径结束，不改为等待续租；`wait` 的等待时限也不能改变租期。

### Requirement: 到期立即提醒一次，送达后才计轮

对仍在运行的普通后台任务和长时任务，Pi SHALL 每个租期仅发送一次模型可见的插件消息，带任务 ID 和立即续租或立即取消的可调用示例；消息 SHALL NOT 提及十轮宽限、建议稍后处理或输出任务日志。会话空闲时该消息可唤醒 agent；繁忙时进入下一次安全的模型输入。Pi SHALL 从首次带入该提醒的模型轮次起，按任务和租期分别计数；一次模型响应及其一批工具调用算一轮。查列表、读取结果和空闲本身均不续租。

#### Scenario: 普通后台任务到期时会话空闲
- **WHEN** 普通任务转后台后消耗了 600 秒清醒时间，仍在执行且未续租
- **THEN** Pi 将任务标为 `awaiting_renewal`，唤醒 agent 一次并提供可用的 `tool_task`，不立即取消任务。

#### Scenario: 忙碌与等待都不丢失续租机会
- **WHEN** T 到期时 agent 正在处理另一批工具，或同一轮正阻塞于 `tool_task wait(T)`
- **THEN** 已经开始的轮次不追溯扣减；对 T 的等待提前释放并表明需要续租。第一个实际收到提醒的模型轮次才是第 1 轮，不另起第二条提醒。

#### Scenario: 一轮中的多次调用及多个任务
- **WHEN** 提醒送达后 agent 在同一轮调用多个工具，其中只对普通任务 T1 续租，长时任务 T2 仍待续租
- **THEN** T1 开始新租期，旧提醒不再影响它；T2 只使用一次轮次机会。

#### Scenario: 普通任务在提醒送达前结束
- **WHEN** 普通任务在到期前或到期提醒排队期间自然成功或失败
- **THEN** Pi 不向模型投递已失效的续租请求，沿原路径发送一次完成通知，`wait` 可取回结果。

### Requirement: 只有进入第十一轮才静默请求停止

对普通后台任务和长时任务，Pi SHALL 接受送达提醒后第 1 至第 10 轮内的有效续租；如果实际开始第 11 个模型轮次时任务仍在运行且未续租，Pi SHALL 在该轮能执行工具前只请求取消一次。Pi SHALL NOT 为凑够轮次唤醒 agent、追加提醒、启用备用时间上限，或因这次自动停止及其完成结果插入消息。会话关闭与用户显式取消不受此宽限约束。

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

### Requirement: 工具描述说明异步执行与预计时长两个条件

`long_turn` 的模型可见描述 SHALL 明确：只有目标允许后台执行、任务需要异步执行且调用前预计耗时超过 1 分钟，才使用 `long_turn`；否则直接调用原工具。预计时长是选择指引，不是实际运行时间、最小租期或参数校验条件。

#### Scenario: 需要并行处理且预计超过一分钟
- **WHEN** 一个允许后台执行的插件或 MCP 报告预计需要 90 秒，模型还需要并行处理别的工作
- **THEN** 描述指引使用 `long_turn` 包装该工具，而不是通过 shell 重新实现报告。

#### Scenario: 异步命令恰好一分钟或更短
- **WHEN** 目标调用需要异步执行，但预计恰好 60 秒或更短
- **THEN** 描述指引直接调用原工具，不选择 `long_turn`。

#### Scenario: 长命令不需要异步执行
- **WHEN** 目标调用预计需要 90 秒，但模型需要直接等待结果
- **THEN** 描述指引直接调用原工具；耗时长本身不是使用 `long_turn` 的理由。

### Requirement: 后台模式只由显式开关决定

Pi SHALL 用合并后的 `backgroundToolAllowlistMode` 选择后台模式：缺省与 `false` 是黑名单模式，只有 `true` 是白名单模式；MUST NOT 按 `backgroundToolCalls` 或 `disabledBackgroundToolCalls` 是否出现推断模式。`disabledBackgroundToolCalls` 在两种模式都只表示精确禁止后台的注册名数组；`backgroundToolCalls` 在两种模式都只表示 `detachAfterSeconds?` 时间条目，其键 MUST NOT 授予或取消资格，两者可共存且不报冲突。黑名单模式允许可直接调用的普通工具扣除黑名单；白名单模式只允许内置 `bash`/`powershell` 扣除黑名单，同名插件不继承内置资格。`long_turn` 和 `tool_task` 在两种模式都不能后台。

#### Scenario: 缺省是黑名单
- **WHEN** 用户两个名单和开关都没写，或只写 `disabledBackgroundToolCalls: []`
- **THEN** 可直接调用的普通工具都能后台。普通调用达到 600 秒可以转后台；`long_turn` 不需要先等 600 秒。

#### Scenario: 时间条目不改变资格
- **WHEN** 开关缺省或为 `false`，黑名单含 `report`，并且 `backgroundToolCalls` 只给 `shell` 设置 `detachAfterSeconds: 900`
- **THEN** `report` 可以前台调用，但不能自动转后台，也不能被 `long_turn` 启动。`shell` 可以后台，普通调用按 900 秒转后台。其它未列入黑名单的普通工具仍按 600 秒转后台。

#### Scenario: 白名单不能靠时间条目扩员
- **WHEN** 用户设置 `backgroundToolAllowlistMode: true`，黑名单含 `bash`，并且 `backgroundToolCalls` 给 `shell` 设置了 `detachAfterSeconds`
- **THEN** 只有内置 `powershell` 可以后台。内置 `bash` 被黑名单扣除。`shell` 不能后台，它的时间条目不生效。

#### Scenario: 显式 false 与两个名单共存
- **WHEN** 用户同时设置 `backgroundToolAllowlistMode: false`、空的或非空的 `disabledBackgroundToolCalls`，以及 `backgroundToolCalls`
- **THEN** Pi 按黑名单模式执行，不报告模式冲突，也不把 `backgroundToolCalls` 的键当成允许名单。

### Requirement: 后台策略合并与时间规则保持失败关闭

普通调用和 `long_turn` SHALL 共享同一份资格与时间规则：获准工具无条目时默认 600 秒，内置 `bash`/`powershell` 无条目时继续要求 `timeout` 缺省或大于 1200 秒；有条目时只用该 `detachAfterSeconds`，不再叠加 `timeout` 条件；不允许后台的工具忽略其条目。全局和项目设置 SHALL 先合并再解释缺省：缺省开关不得压掉另一层已有值，项目明确布尔值覆盖全局，合并仍无该键时才是 `false`；黑名单取并集；同一工具时间条目由项目覆盖全局。非法开关、非法时间或不可读文件 SHALL 保留上一份有效策略，首次加载不开放后台。

#### Scenario: 项目层不能用缺省覆盖全局开关
- **WHEN** 全局设置 `backgroundToolAllowlistMode: true`，项目设置没有这个键，但项目设置含有 `disabledBackgroundToolCalls` 或 `backgroundToolCalls`
- **THEN** 生效模式仍是白名单。项目层若明确写 `false`，则覆盖为黑名单。

#### Scenario: 无效配置不放宽后台
- **WHEN** 开关不是布尔值、`detachAfterSeconds` 不是正的有限数，或全局或项目设置文件无法读取
- **THEN** Pi 不把该状态解释成黑名单全开放。已有上一份有效策略时继续使用它；首次加载没有有效策略时，普通调用和 `long_turn` 都不进入后台。

### Requirement: 间接调度不能绕过前台限制

在 Pi 管理的调用链上，Pi SHALL 同时检查外层调用和实际分发的目标。后台网关不得执行仅限前台的子调用；前台网关已经在执行此类子调用时，外层也不得把它带入后台。对不能检查或传递实际目标的网关，Pi SHALL 不允许以该网关绕过前台限制。此约束不改变 MCP 自身的超时，也不承诺控制 Pi 看不到的远端内部操作。

#### Scenario: 后台脚本在运行中选中被禁止的 MCP 工具
- **WHEN** 已在后台运行的 `codemode` 或 MCP 网关准备分发被禁止的注册工具，包括经过多层嵌套的目标
- **THEN** 在目标执行或发送 MCP 请求前拒绝，拒绝原因指明目标；不产生该目标的执行副作用。

#### Scenario: 前台子调用跨过外层转后台阈值
- **WHEN** 一个被禁止的目标已在前台网关内运行，外层随后达到自动转后台阈值
- **THEN** 该目标在整个执行期间保持前台；外层不能靠定时器把它移入后台，也不为此重跑目标。
