## Why

`backgroundToolCalls` 现在同时表示三件事：字段出现即进入白名单模式、对象的键是允许后台的工具、值是转后台时间。缺省和显式 `false` 无法表达，两个名单同时出现还会被当成冲突。用户无法在默认黑名单模式下只调整某一个工具的转后台时间。

## What Changes

- 新增布尔设置 `backgroundToolAllowlistMode`。不写和 `false` 都是黑名单模式，`true` 才是白名单模式。模式只由这个键决定。
- `disabledBackgroundToolCalls` 保持 `string[]`，两种模式都只表示“这些注册名不能后台”。
- `backgroundToolCalls` 保持 `{ 工具名: { detachAfterSeconds } }`，两种模式都只表示转后台时间。它的键不授予权限，也不取消权限。
- 两个名单可以同时存在，不再是配置冲突。
- **BREAKING**：只写了 `backgroundToolCalls`、没有写开关的现有配置，从白名单变成黑名单加单工具时间。例如只配置 `ctx_execute` 的 600 秒，不再表示“仅允许 `ctx_execute`”。
- 白名单模式只允许内置 `bash` 和 `powershell`，再扣除黑名单。`backgroundToolCalls` 不能把其它工具加进白名单。
- 不改变 `long_turn` 的租期、`tool_task`、管理工具例外、参数校验、钩子和取消语义。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `long-turn-runner`：后台准入改为显式模式开关。每个设置键只有一个含义；单工具时间与是否允许后台分离。

## Impact

影响设置 schema、设置合并与校验、普通调用自动转后台、`long_turn` 准入、设置文档和对应测试。不新增依赖，不改工具参数 schema。

当前主规格 `openspec/specs/long-turn-runner/spec.md` 仍写着首版只托管内置 shell。代码和已完成变更 `generalize-long-turn-targets` 已经让普通可调用工具共享同一条准入规则，并用 `backgroundToolCalls` 的字段存在性选择白名单。本变更以那份已实现行为为基线，替换其中“字段存在即白名单”和“两个名单冲突”的规则。不要把主规格退回只托管 shell，也不要在本变更之后再套用旧变更里的模式推断。
