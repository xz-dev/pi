# process-ownership/execution-completion Specification

## Purpose
区分受管命令的执行结束、Pi 返回后台任务标识、共享服务断开三种事件，使调用方能从终态结果判断自己的进程树是否已回收，又不会误停其他执行者仍然需要的进程。

## Requirements

### Requirement: 普通命令随执行结束回收

开启所有权时，Pi SHALL 在普通命令主进程退出后回收其任务树和专属 procward，不以 shell 后台语法延长所有权；SHALL 仅影响该次执行。此规则适用于内置 bash、PowerShell 及使用同一受管命令执行路径的 `!` 与 `pi.exec`。关闭所有权时 SHALL 保留原直连语义。

#### Scenario: 后台后代和专属所有者均退出
- **WHEN** 普通 bash 启动长时间运行且重定向输出的后台子进程，shell 随即退出，并行的另一受管命令仍在执行
- **THEN** 普通调用成功返回时，子进程和本次 procward 均已退出，`process_list` 无本任务；另一命令仍然存活。

#### Scenario: 主命令失败也清理
- **WHEN** 主命令留下后台后代并以状态 7 退出
- **THEN** 清理经确认后 Pi 按原命令状态 7 报告失败，而不是采用清理程序的退出码。

### Requirement: 终态结果区分主进程退出与清理确认

Pi SHALL 在收到合法的 S、X、同 scope 的 C、控制通道 EOF 并确认专属 helper 已关闭后，才报告清理完成。清理等待 SHALL 有界；未获得完整证据时 SHALL 报告 `unconfirmed` 而非成功。已注册且未确认的条目 SHALL 保持可见。取消或超时 SHALL 保留原终止原因，并区分清理是否确认。

#### Scenario: 已有主进程退出码但缺清理记录
- **WHEN** 收到状态 0 的 X 后控制通道提前关闭，没有合法的 C
- **THEN** 调用报告清理未确认；不能把 0 或 helper 退出当作成功证明。

#### Scenario: 清理证明不再推进
- **WHEN** 主命令已结束但余下的完成证据一直未到
- **THEN** Pi 在既定清理预算及有界排空时间内结束等待，并报告清理未确认。

### Requirement: 长生命周期的所有者不随单次返回关闭

Pi SHALL 允许显式托管的后台执行在返回任务 ID 后继续，并在真正结束或取消时回收其子树。共享 MCP stdio server SHALL 由连接所有者管理，不随单次 RPC 返回关闭。

#### Scenario: 已分离的执行仍可管理
- **WHEN** Pi 对仍在执行的命令返回后台任务 ID
- **THEN** 命令继续执行并可按现有机制取消；其终态清理遵守同一确认规则。

#### Scenario: 同一 MCP 连接连续请求
- **WHEN** 两次请求依次使用同一共享 stdio server
- **THEN** 第一次返回后第二次仍能使用该连接；关闭连接时才回收该连接的任务树。
