# process-ownership/bootstrap Specification

## Purpose
pi 启动时为自身建立 procward 托管层：未被托管则 re-exec 套一层 vendored procward，使 pi 退出（正常或异常）时其整棵进程树被内核级清理兜底；支持显式 opt-out 与嵌套分层。

## Requirements

### Requirement: Bootstrap 默认自托管

pi SHALL 先验证已有的 bootstrap handoff。验证失败时不得进入快捷路径。仅当参数列表为 `--version` 或 `-v` 单个参数时，pi SHALL 直接输出版本并退出，不查找或启动 procward。此快捷路径不解除外部托管。

除上述版本查询外，pi 启动时 SHALL 检测自身是否已被 procward 托管（通过 procward 契约环境变量与 lifecycle pipe 的版本化 READY 记录验证）。未托管时 SHALL 使用 vendored procward 二进制以 `procward run -- <原命令行>` re-exec 自己；已托管（外部 procward 或嵌套 pi）时 pi SHALL 额外添加自己的 procward 层。bootstrap 外层 SHALL 保持轻量：完整 CLI 依赖图 SHALL 只在内层受管运行时或显式 opt-out 路径加载。

#### Scenario: 单独查询版本
- **WHEN** 用户仅运行 `pi --version` 或 `pi -v`，且 vendored procward 缺失
- **THEN** pi 输出版本并以状态码 0 退出，不启动 helper

#### Scenario: 版本查询携带无效 handoff
- **WHEN** `pi --version` 携带私有 bootstrap marker 但缺少对应契约
- **THEN** pi 拒绝该 handoff，不以版本查询成功退出

#### Scenario: 版本参数不是独立查询
- **WHEN** 用户运行 `pi --model --version`、`pi -- -v` 或 `pi --version bad`
- **THEN** pi 仍执行正常的 ownership 启动检查

#### Scenario: 完整帮助保留托管
- **WHEN** 用户未关闭 ownership，运行 `pi --help` 或 `pi -h`
- **THEN** pi 先按通常路径建立托管，再加载扩展并显示完整帮助

#### Scenario: 默认启动受管
- **WHEN** 受支持平台上的 pi 以 ownership 开启启动普通会话且自身未被托管
- **THEN** pi 使用 vendored procward re-exec，内层运行时受 procward 托管，外层 bootstrap 不加载完整 CLI 依赖图

#### Scenario: 外部 procward 环绕
- **WHEN** 用户以 `procward run -- pi` 启动 pi 且未显式 opt-out
- **THEN** pi 添加自己的 procward 层，而非把外部就绪记录当作自己的 bootstrap handoff

#### Scenario: pi 启动嵌套 pi
- **WHEN** pi 启动另一个普通 pi 会话且嵌套层未继承 opt-out
- **THEN** 嵌套 pi 添加自己的 ownership 层

### Requirement: Bootstrap handoff 单次且严格验证

pi 的 bootstrap re-exec SHALL 使用私有 one-shot marker 与版本化 READY 记录标识自己的 handoff。内层 SHALL 在接受 handoff 前验证：marker 存在且单次有效、READY 记录的 owner PID 与 launch ID 匹配当前环境、READY 的 primary PID 等于内层自身存活 PID、Unix 上 `getppid()` 与声明的 owner 一致。任何不匹配、陈旧或不完整的 handoff SHALL fail closed（拒绝该 marker，按未托管或失败处理，不得静默放行）。

#### Scenario: 自身 handoff 通过
- **WHEN** pi 收到自己的私有 one-shot marker 及匹配的合法 READY 记录
- **THEN** 消费 marker，直接启动完整 CLI，不再为该 handoff 添加新层

#### Scenario: 陈旧 marker 拒绝
- **WHEN** bootstrap metadata 与实际 READY 记录或直接父子关系不一致
- **THEN** pi 在任何应用副作用之前拒绝该 handoff

### Requirement: Ownership opt-out 总开关

`--no-process-ownership` SHALL 对单次调用关闭 pi 自身的托管层（含 re-exec 与 tool 包装）；`PI_NO_PROCESS_OWNERSHIP=1` SHALL 作为继承式开关，使嵌套 pi 调用同样不添加本地托管层。opt-out SHALL 正确处理该 flag 作为其他选项值出现的情形（不得误判），并遵守 `--` 分隔。opt-out SHALL NOT 声称逃逸外部施加的 procward 作用域。opt-out 时 SHALL 跳过 pi 自加的 session/task 包装与托管提示，行为如同 procward 不存在。

#### Scenario: 单次 flag 关闭
- **WHEN** `pi --no-process-ownership` 启动
- **THEN** 不发生 re-exec，tool call 直接 spawn，行为与未集成 procward 的版本一致

#### Scenario: 环境变量继承关闭嵌套层
- **WHEN** pi 调用继承 `PI_NO_PROCESS_OWNERSHIP=1`
- **THEN** 该调用及其嵌套调用不添加任何本地 session/task 包装

#### Scenario: flag 作为选项值
- **WHEN** `--no-process-ownership` 作为另一选项的值出现（如 `--prompt "--no-process-ownership"`）
- **THEN** bootstrap 不将其误判为 ownership opt-out

### Requirement: vendored procward 缺失时显式失败

除单独查询版本外，ownership 开启时，若 vendored procward 二进制缺失、无法执行或契约版本不兼容，pi SHALL 以指向显式 opt-out 的可见诊断启动失败，而非静默降级为无托管运行。

#### Scenario: 二进制缺失
- **WHEN** 所需 procward 二进制不存在于资源路径
- **THEN** 启动失败并输出包含 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP` 提示的诊断

### Requirement: CLI 文档面完整暴露开关

`--no-process-ownership` SHALL 出现在 `--help` 输出、shell 补全定义与 README 的 CLI 参考/功能说明中，描述其单次与环境变量继承两种形态及默认开启行为。

#### Scenario: help 可见
- **WHEN** 用户运行 `pi --help`
- **THEN** 输出包含 `--no-process-ownership` 及 `PI_NO_PROCESS_OWNERSHIP` 的说明

### Requirement: Unix owner-loss 有界关闭

Unix 上发生 owner loss 时，存活的原生清理角色 SHALL 先知晓丢失并发布 cleanup policy，再通知或向 pi 发送终止信号；pi SHALL 通过既有 SIGTERM 关闭路径收尾，不要求应用向 guardian 另发通知，且 SHALL NOT 重启挂起的输入。响应式关闭阶段（含 hooks）SHALL 从首次观察到 owner loss 起最多 5 秒，不因关闭重入而重新起算。独立武装的 watchdog SHALL 在观察到 owner loss 后 7 秒内强制自终止（即使主循环无法运行）。native/observer 唤醒 SHALL 允许暂停的工作进入该路径；已在关闭流程中再次发生 owner loss 时 SHALL 仍武装该有界期限。native fatal cleanup 可抢占 hooks 且其期限 SHALL NOT 被延长。

#### Scenario: hook 阻塞主循环
- **WHEN** watchdog 就绪后发生经验证的 owner loss 且主循环阻塞
- **THEN** 独立终止仍被 7 秒界限约束，native cleanup 不等待 hook

#### Scenario: 关闭中 owner 消失
- **WHEN** pi 已在等待 hooks 时发生 owner loss
- **THEN** 尽管有 shutdown 重入保护，仍武装有界 owner-loss 路径

### Requirement: 子进程不继承所有权凭据

受管 pi 启动普通子进程（tool 的底层进程等）时，子进程 SHALL NOT 继承任何私有 native lease、可复用的 direct-primary claim 或能延长所有权存活的句柄。

#### Scenario: 受管应用启动 tool
- **WHEN** pi 启动普通子进程
- **THEN** 该子进程不持有能保持所有权存活的私有句柄或可复用 claim

### Requirement: Queued READY pipe read and `/proc` child scan fallback

On Linux and Android, when the Unix lifecycle pipe is non-blocking (`O_NONBLOCK` confirmed via `/proc/self/fdinfo/<fd>`), Pi SHALL read an already-queued `READY` record directly without waiting for observer worker startup. When the running kernel omits `CONFIG_PROC_CHILDREN`, `procward` SHALL inventory child processes by scanning `/proc`.

#### Scenario: Slow worker startup does not time out an already-queued READY record

- **GIVEN** `procward` has already written a valid `READY` record to the non-blocking lifecycle pipe
- **WHEN** observer worker creation is delayed on a loaded host or Android emulator
- **THEN** Pi consumes the queued `READY` record directly and completes bootstrap without a false timeout

### Requirement: Observer 启动与 READY 到达期限分离

在没有 `/proc/self/fdinfo` 的平台（例如 FreeBSD、macOS）上，或无法确认 lifecycle pipe 为 `O_NONBLOCK` 时，`waitForManagedReady` SHALL 通过 observer worker 读取 `READY`，并 SHALL 先单独等待 observer worker 挂接 pipe 监听器，然后才开始计算保持不变的 2000 ms `READY` 到达期限（`READY_STARTUP_DEADLINE_MS`）。observer 启动 SHALL 由独立的有界期限（`OBSERVER_START_DEADLINE_MS`，15 秒）约束；observer 启动超时或 worker 初始化错误 SHALL fail closed。共享状态中的 `READY` 长度（`>= 0`）SHALL 与所有哨兵状态严格不相交，使空行 `"\n"` 仍作为无效 `READY` 记录被拒绝。Linux 与 Android 在确认 `O_NONBLOCK` 时 SHALL 保留直接读取已排队 `READY` 的快速路径。

#### Scenario: worker 启动缓慢但 READY 已排队

- **GIVEN** 在 FreeBSD 等非 fdinfo 平台上，`procward` 已将合法 `READY` 记录写入 lifecycle pipe
- **WHEN** observer worker 的 isolate 启动因模拟或高负载延迟超过 2000 ms（但未超过 observer 启动期限）
- **THEN** Pi 在 worker 挂接后读取已排队的 `READY` 并完成 bootstrap，不因 worker 启动耗时而误报 `READY startup deadline exceeded`

#### Scenario: worker 挂接后 READY 未到达

- **WHEN** observer worker 已挂接 pipe 监听器，但 2000 ms 内没有收到完整 `READY` 记录
- **THEN** Pi 以 `procward: READY startup deadline exceeded` 失败

#### Scenario: observer 启动失败

- **WHEN** observer worker 在 observer 启动期限内未挂接，或 worker 初始化时发生同步错误
- **THEN** Pi 停止 observer 并以可见错误启动失败，不放行未验证的 handoff

#### Scenario: 空 READY 行

- **WHEN** lifecycle pipe 上收到空行 `"\n"`
- **THEN** 该记录被视为长度 0 的 `READY`，与失败哨兵区分，并因不符合 `READY` 格式而被拒绝
