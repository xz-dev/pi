## MODIFIED Requirements

### Requirement: 立即托管已授权的命令

Pi SHALL 接受 `long_turn({func_data:{name,arguments}, running_time_sec?})`；`arguments` 是原工具的 JSON 对象。目标必须是当前会话可直接调用、并且按生效后台策略允许后台执行的普通工具。资格由 `backgroundToolAllowlistMode`、`disabledBackgroundToolCalls` 和内置 `bash`/`powershell` 规则决定，不由 `backgroundToolCalls` 的键决定，也不按内置、扩展、SDK 或 MCP 来源划分。Pi SHALL 沿用目标的参数校验、调用钩子和执行约束。启动成功 SHALL 返回一个会话任务 ID，使 agent 可立即使用 `tool_task`，无需等待命令完成或达到普通工具的自动转后台阈值。拒绝时 SHALL 不执行目标、不登记任务。`long_turn` 和 `tool_task` 本身不是可后台执行的目标。

#### Scenario: 构建和其他工作并行
- **WHEN** agent 用 `{"func_data":{"name":"bash","arguments":{"command":"npm run build"}}}` 启动一个尚未完成、且后台策略允许的 `bash` 构建
- **THEN** 它得到任务 ID，能在同一会话处理别的工作；命令只执行一次，不需要 `&`。

#### Scenario: 包装不扩大权限
- **WHEN** 目标未获准、后台策略不允许该注册名、参数无效、被钩子阻止，或工具白名单不允许提供 `tool_task` 管理手段
- **THEN** Pi 不执行命令，也不留下不可管理的运行任务；不能用同名覆盖工具、递归 `long_turn`、`backgroundToolCalls` 的键或外部托管来绕过限制。

## ADDED Requirements

### Requirement: 后台模式只由显式开关决定

Pi SHALL 用合并后的 `backgroundToolAllowlistMode` 选择后台模式。该键缺省与 `false` 都是黑名单模式，只有 `true` 是白名单模式。Pi MUST NOT 根据 `backgroundToolCalls` 或 `disabledBackgroundToolCalls` 是否出现来选择模式。

`disabledBackgroundToolCalls` SHALL 保持精确注册名数组，并且在两种模式中都只表示这些工具不能后台。`backgroundToolCalls` SHALL 保持“注册名 → `{ detachAfterSeconds? }`”，并且在两种模式中都只表示该工具的自动转后台时间。它的键 MUST NOT 授予或取消后台资格。两个字段可以同时存在，这不是配置冲突。

黑名单模式 SHALL 允许当前会话可直接调用的普通工具后台，再扣除黑名单。白名单模式 SHALL 只允许内置 `bash` 和 `powershell` 后台，再扣除黑名单；同名插件不继承这两项内置资格。管理工具 `long_turn` 和 `tool_task` 在两种模式都不能后台。

普通调用和 `long_turn` SHALL 使用同一份资格和同一份时间规则。工具被允许后台、且没有自己的 `detachAfterSeconds` 时，默认阈值仍是 600 秒。内置 `bash` 或 `powershell` 没有自己的条目时，原有条件继续生效：只有 `timeout` 缺省或大于 1200 秒才自动转后台。某工具有条目时，Pi SHALL 使用该 `detachAfterSeconds`，不再额外套用这个 `timeout` 条件。不允许后台的工具，其时间条目不生效。

全局和项目设置 SHALL 先合并，再解释缺省。某一层没写开关，不得把另一层已有的值改成 `false`。项目层写了明确布尔值时覆盖全局层。合并结果仍没有该键时才是 `false`。黑名单名称继续取并集。同一工具的时间条目由项目层覆盖全局层。

非法的开关、非法的时间或无法读取的设置文件 SHALL NOT 被当成更宽的策略。Pi SHALL 保留上一份有效策略；首次加载没有有效策略时不开放后台。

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

#### Scenario: 项目层不能用缺省覆盖全局开关
- **WHEN** 全局设置 `backgroundToolAllowlistMode: true`，项目设置没有这个键，但项目设置含有 `disabledBackgroundToolCalls` 或 `backgroundToolCalls`
- **THEN** 生效模式仍是白名单。项目层若明确写 `false`，则覆盖为黑名单。

#### Scenario: 无效配置不放宽后台
- **WHEN** 开关不是布尔值、`detachAfterSeconds` 不是正的有限数，或全局或项目设置文件无法读取
- **THEN** Pi 不把该状态解释成黑名单全开放。已有上一份有效策略时继续使用它；首次加载没有有效策略时，普通调用和 `long_turn` 都不进入后台。
