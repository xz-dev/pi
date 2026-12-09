## Why

普通受管命令返回后，`cmd &` 留下的后代和专属 procward 能一直活到会话结束。调用已经没有工作要做，却继续占用进程、端口或文件；下一次调用还可能撞上这些资源。

## What Changes

- **BREAKING**：普通受管命令结束时回收其整棵进程树；shell 的 `&` 不再把任务提升为会话级后台任务。清理经确认后才按主命令的退出状态返回；证据不足时明确报告未确认。
- 有独立执行所有者的工作按自己的生命周期收尾：Pi 返回后台任务 ID 不算执行结束；共享 MCP stdio server 不随单次请求关闭。关闭 process ownership 的直连模式不变。
- 修正用户文档、工具描述和发行验收中承诺普通孤儿继续存活的部分；不增加配置开关或新工具。

## Capabilities

### New Capabilities
- `process-ownership/execution-completion`：定义调用结果、实际执行结束与进程树清理确认之间的边界。

### Modified Capabilities

无已归档能力需要修改。活跃变更 `process-ownership` 的 `tool-wrapping` 明确要求保留普通后台后代；本提案替代该条旧保证。归档时需消除冲突，不把两套相反要求同时发布。

## Impact

运行时、包内测试、所有权文档属于 `patch/process-ownership`；若发行门禁固定了旧行为，门禁改动归 `ci`。两者均不直接开发在重建的 `main` 上。不修改 procward 的独立 CLI 契约，也不引入新依赖。
