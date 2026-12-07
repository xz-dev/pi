# process-ownership/process-tools Specification

## Purpose
为 AI 提供进程管理工具：`process_list` 列出当前受管任务及其来源与 procward pid，`process_kill` 按任务 id 单个或批量取消任务树，使 AI 能感知并停止卡住或不再需要的进程。

## Requirements

### Requirement: process_list 工具

pi SHALL 提供 `process_list` 工具，返回当前 procward 注册表中所有任务条目，每条 SHALL 包含：任务 id、命令行、发起原因（哪个 tool call / 哪条用户消息触发）、procward pid、状态（运行中 / 后台存活 / 清理中 / unconfirmed）、存活时长、后代进程数（若可得）。列表 SHALL 按启动时间排序并包含顶层 pi 自托管条目。

#### Scenario: 列出运行任务
- **WHEN** AI 调用 `process_list` 且存在一个运行中的 bash 任务与一个后台存活任务
- **THEN** 返回两条目，各含 id、命令、原因、procward pid、状态与存活时长

#### Scenario: 无任务
- **WHEN** AI 调用 `process_list` 且无任何受管任务
- **THEN** 返回仅含 pi 自托管条目的列表

### Requirement: process_kill 工具

pi SHALL 提供 `process_kill` 工具，接受一个或多个任务 id，对每个 id 经对应 control 端点发送 `PROCWARD/1 CANCEL`，沿用任务启动时的 grace、fatal-grace 与 cleanup-deadline 配置；SHALL NOT 提供单次 grace 覆盖参数。结果 SHALL 逐 id 报告：primary 退出状态、清理 scope、成功或 unconfirmed cleanup；不存在的 id SHALL 明确报告为未知而非静默跳过。批量执行 SHALL 允许部分成功。

#### Scenario: 停止单个卡住任务
- **WHEN** AI 对运行中的任务 id 调用 `process_kill`
- **THEN** 该任务树按配置的 grace 流程终止，结果含退出状态与清理 scope

#### Scenario: 批量部分成功
- **WHEN** AI 提交两个 id，其一已结束
- **THEN** 已结束 id 报告相应状态，另一 id 正常取消，互不影响

#### Scenario: 未知 id
- **WHEN** AI 提交 registry 中不存在的 id
- **THEN** 该 id 在结果中报告为未知任务

### Requirement: 工具可见性与文档

两个工具 SHALL 出现在 AI 可用工具列表（含名称、描述与参数 schema），描述 SHALL 说明取消语义（grace 流程与 unconfirmed 可能性）。工具 SHALL 在 ownership 关闭时不可见（不注册）。

#### Scenario: 工具发现
- **WHEN** AI 查询可用工具
- **THEN** 可见 `process_list` 与 `process_kill` 及其 schema

#### Scenario: opt-out 隐藏
- **WHEN** ownership 关闭
- **THEN** 两个工具不出现在工具列表中
