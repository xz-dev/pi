## Why

同一个耗时报告工具可以按名称配置为自动转后台，却不能由模型通过 `long_turn` 立即启动。反过来，有些插件一旦失去前台就会出错；用户需要能让这类工具始终在前台运行，而不是只禁用一种启动方式。

## What Changes

- `long_turn` 和普通调用转后台共用一条准入规则。`long_turn` 接受当前会话可直接调用且允许后台执行的普通工具，包括插件、SDK 和直接暴露的 MCP 工具，不限于 shell。黑名单不禁止前台直接调用。
- **BREAKING**：两个设置都没写时，等价于 `disabledBackgroundToolCalls: []`。普通插件和 MCP 调用默认也可以在达到前台等待阈值后转后台。显式 `backgroundToolCalls: {}` 选择相反的模式：只启用内置白名单。
- 新增按工具注册名匹配的 `disabledBackgroundToolCalls`；该名单同时约束自动转后台、显式 `long_turn` 和 Pi 能调度的嵌套调用。保留管理工具例外、既有权限、参数校验、钩子、租期与取消语义。
- 与 `clarify-long-turn-selection` 一起验收和交付：它规定何时使用；本变更规定可调用谁，并把“否则直接调用 shell”推广为“否则直接调用目标工具”。保留“需要异步且预计超过 1 分钟”两个条件，不新增运行时下限。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `long-turn-runner`：扩展托管目标，定义共享准入策略和间接调用约束，并继承、推广前序变更的模型选择指引。

## Impact

影响工具描述及 schema、会话设置与 JSON schema、普通和显式后台入口、Pi 已知的嵌套分发路径、设置与使用文档和相关测试。不新增服务或依赖，不修改远端 MCP 服务。两个变更保持独立记录，在同一份候选代码上验收；规格合并顺序为 `clarify-long-turn-selection` 在前、本变更在后。
