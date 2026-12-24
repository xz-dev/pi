## ADDED Requirements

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
