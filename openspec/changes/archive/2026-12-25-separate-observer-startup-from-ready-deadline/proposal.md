# 将 observer 启动与 READY 到达期限分离

## Why

Publish GitHub Release `51629829063` 的 `build-freebsd (freebsd-arm64)` 在 concurrent session 验收中失败：两个 `pi` 进程都以 `Error: procward: READY startup deadline exceeded` 失败。Linux 与 Android 可以通过 `/proc/self/fdinfo/<fd>` 确认 lifecycle pipe 为 `O_NONBLOCK`，直接同步读取已排队的 `READY`；FreeBSD 与 macOS 上 Node 既没有 fdinfo 也没有 `fcntl(F_GETFL)`，因此总是走 observer worker 路径。此前该路径的 2000 ms `READY_STARTUP_DEADLINE_MS` 在 worker 启动之前就开始计时，把 worker isolate 启动时间也算进了 `READY` 到达期限。在 QEMU TCG 模拟的 `freebsd-arm64` 高负载下，worker 启动可能超过 2 秒，即使 `READY` 早已写入管道也会误报超时。

## What Changes

- 不放宽 2000 ms 的 `READY_STARTUP_DEADLINE_MS`。
- 在 `waitForManagedReady` 的 worker 路径上，用共享 Int32 状态字的三态握手把 observer 启动与 `READY` 到达分开：`-3` 表示 worker 尚未挂接（由独立的 `OBSERVER_START_DEADLINE_MS = 15_000` 约束），`-2` 表示 worker 已挂接 pipe 监听器，此时才开始计算不变的 2000 ms `READY` 到达期限，`-1` 表示启动错误、EOF 或读取错误，`>= 0` 表示 `READY` 长度。
- worker 同步初始化失败时立即写入 `-1` 并唤醒等待方，fail closed；observer 启动超时以 `procward: lifecycle observer startup deadline exceeded` 失败。
- `READY` 长度与哨兵值严格不相交，空行 `"\n"`（长度 0）不再与失败状态混淆，仍按 `expected READY record` 拒绝。
- Linux 与 Android 保留直接读取已排队 `READY` 的快速路径。

## Capabilities

### Modified Capabilities

- `process-ownership/bootstrap`：补充非 fdinfo 平台（以及 `O_NONBLOCK` 无法确认时）的 observer 启动与 `READY` 到达分离握手。
