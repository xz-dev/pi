# process-ownership/tool-call-scope Specification

## Purpose
宿主在每次 tool call 执行期间建立进程所有权作用域：内置工具与扩展注册的工具经同一层启动子进程，子进程登记为受管任务并出现在 `process_list`，在 abort、timeout、tool call 返回或会话退出时清理进程树；扩展无需改 API、传 registry 或读环境变量。

## ADDED Requirements

### Requirement: 宿主为每次 tool call 建立进程所有权作用域

ownership 开启时，pi SHALL 在每次 tool call 执行期间建立进程所有权作用域。作用域 SHALL 绑定该会话的 `OwnedSession` registry，并 SHALL 携带该 tool call 的 provenance（`toolName`、`toolCallId`）。作用域 SHALL 覆盖内置工具与扩展注册工具；工具实现 MUST NOT 需要传入 registry、读取专用环境变量或改动签名。

#### Scenario: 扩展工具的直接 spawn 成为受管任务
- **WHEN** ownership 开启，扩展注册的工具在 `execute` 中用 `node:child_process` 的 `spawn` 启动一个长时间运行的命令
- **THEN** 该进程经 `procward run` 启动并登记到会话 registry，`process_list` 列出它，且其 provenance 为当前 `toolName` 与 `toolCallId`

#### Scenario: 替换内置 bash 的扩展
- **WHEN** 扩展注册名为 `bash` 的工具，其实现只用 `node:child_process.spawn` 且不接收任何 ownership 选项
- **THEN** 它的子进程仍被宿主作用域接管并出现在 `process_list`

#### Scenario: 内置 bash 与 powershell 走同一层
- **WHEN** AI 调用内置 `bash` 或 `powershell` 工具
- **THEN** 子进程经同一宿主作用域启动，工具工厂不携带 ownership 选项

#### Scenario: opt-out 时无作用域
- **WHEN** `--no-process-ownership` 或 `PI_NO_PROCESS_OWNERSHIP=1` 生效
- **THEN** 不建立作用域，子进程直接 spawn，`process_list`/`process_kill` 不注册

### Requirement: 作用域接管的 child_process 入口

作用域 SHALL 接管在其中发起的子进程启动，覆盖异步 `ChildProcess.prototype.spawn` 路径（`spawn`、`exec` 等）与 `spawnSync` 同步路径，覆盖 CJS 与 ESM 命名导入。被接管的异步启动 SHALL 经 `procward run --quiet --control-fd <fd> -- <command> <args>` 启动并登记；同步启动 SHALL 经 `procward run` 启动（无 control fd，不登记 registry）。`procward` 自身与 `taskkill` MUST NOT 被再次包装。归一的启动选项（`file`、`args`、`stdio`）以外的对象原样通过。

#### Scenario: spawnSync（含 ESM 命名导入）被接管
- **WHEN** 作用域内的代码调用 `spawnSync`（或 `execSync`），包括 `import { spawnSync } from "node:child_process"` 的命名导入
- **THEN** 子进程经 procward 启动；同步 binding 被真实修补（不是写在一个副本对象上）

#### Scenario: 非作用域 spawn 原样通过
- **WHEN** `spawn` 不在任何作用域内发起
- **THEN** 直接 spawn，不产生 procward 包装

#### Scenario: procward 与 taskkill 不递归
- **WHEN** 作用域内启动 `procward` 自身或 Windows `taskkill`
- **THEN** 不再次包装

#### Scenario: stdio 含 ipc 的子进程
- **WHEN** 作用域内 `spawn` 的 `stdio` 含 `"ipc"`
- **THEN** 不改成 procward control-fd 命令；spawn 后其 pid 由作用域记录，作用域取消时按进程树清理

#### Scenario: helper 缺失
- **WHEN** ownership 开启、作用域内发生需要接管的 spawn，且解析不到 procward 二进制
- **THEN** 显式抛错并提示 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP=1`

#### Scenario: 环境清洁
- **WHEN** 作用域包装的子进程启动
- **THEN** 其环境不含 `CONTRACT_ENV_KEYS` 与 `PI_PROCWARD_BOOTSTRAP_NONCE`

#### Scenario: 自定义 argv0 不变成参数
- **WHEN** 作用域内 `spawn(file, args, { argv0: "custom" })`
- **THEN** Node 内部 `args[0]` 的 argv0 不被当作 `argv[1]` 传给被包装命令；原始自定义 argv0 值本身在 procward 包装后不保留（列为不支持）

#### Scenario: kill(0) 与信号语义
- **WHEN** 调用方对已接管的 `ChildProcess` 调用 `child.kill(0)`
- **THEN** 只做存活探测，不取消受管任务
- **WHEN** 调用方传入非 0 信号（如 `SIGTERM`）
- **THEN** 按 Node/系统信号语义转发，不吞掉 signal 参数；procward 收到信号后仍清理进程树并给出完成记录

### Requirement: 作用域生命周期清理进程树

作用域 SHALL 在以下事件取消其已登记任务并清理进程树：tool call 正常返回或抛错（`finally`）、AbortSignal abort、tool timeout 触发的 abort、会话退出。取消 SHALL 复用 `process-ownership/execution-completion` 的确认语义（`unconfirmed` 不报告为成功）。作用域关闭后才发起的 spawn SHALL 被立即取消。

#### Scenario: abort 清理
- **WHEN** 某 tool call 的 AbortSignal 在子进程运行中 abort
- **THEN** 该作用域的全部任务被取消，进程树退出，`process_list` 不再有该任务的运行条目

#### Scenario: timeout 清理
- **WHEN** 工具执行因 timeout 返回
- **THEN** 其作用域内启动的进程树被清理

#### Scenario: 作用域结束后延迟 spawn
- **WHEN** 在作用域内安排的回调（timer）在作用域关闭后调用 `spawn`
- **THEN** 该 spawn 仍归属该作用域作用域上下文，且立刻被取消（不留下运行中的进程）

#### Scenario: 会话退出
- **WHEN** 会话退出时仍有作用域内启动的任务
- **THEN** registry 关闭取消所有 pending 与已登记任务

#### Scenario: 进入时 signal 已 abort
- **WHEN** `runWithToolProcessScope` 收到已 aborted 的 signal
- **THEN** 作用域在入口即取消；其内 spawn 不停留在运行状态（procward 对过早 CANCEL 返回错误记录时保持 unconfirmed 可见）

#### Scenario: IPC 子进程已退出
- **WHEN** IPC stdio 子进程已退出后作用域取消
- **THEN** 不再用该旧 pid 调用 `killProcessTree`

#### Scenario: 嵌套作用域
- **WHEN** 一个 tool call 的作用域内又建立内层作用域（嵌套 tool call）
- **THEN** 内层 spawn 归属内层 provenance；内层结束后外层继续接管外层 spawn；外层取消时其覆盖的任务同样被清理

### Requirement: 旧 ownership 入口保留兼容

`ShellOwnershipOptions`、`BashToolOptions.ownership`、`PowerShellToolOptions.ownership` SHALL 继续存在并可被调用；传入 `ownership.enabled` 时 SHALL 通过同一 host scope 机制执行（不得恢复第二套并行归属机制）。`ownership.procwardBinary` SHALL 作为该次作用域的显式 helper 覆盖。`ownership.purpose` SHALL 在无 provenance 时作为 registry 的 purpose 字段。

#### Scenario: 旧入口仍可接管子进程
- **WHEN** 调用方用旧的 `createLocalBashOperations({ ownership: { enabled: true, registry, procwardBinary } })` 执行命令
- **THEN** 该调用经 host scope 启动受管进程并登记 provenance，行为与新入口一致

### Requirement: 测试分层与探针

协议 peer 测试 SHALL 只覆盖宿主接缝、provenance、嵌套、延时与同步归属及协议时序；真实 procward helper 测试 SHALL 覆盖真实进程树清理（abort、timeout、会话退出、孙进程）。原生清理 MUST NOT 仅由测试自写的协议 peer 证明。dist 目录下的临时 shim MUST NOT 提交。

#### Scenario: 协议 peer 与真实 helper 分开
- **WHEN** 测试套件运行
- **THEN** 协议 peer 套件不声称证明进程树清理；真实 helper 套件在具备 helper 的环境实际运行，而不是默认 skip 后算作通过

#### Scenario: 清理竞态先复现再修
- **WHEN** 修改 abort 与 finally 的并发取消、group pid 集合时序或 `spawnNote` 归属
- **THEN** 先用可重复探针复现竞态，修复后用同一探针验证
