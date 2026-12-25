## Context

见 `proposal.md` 的 Why。当前代码在 `packages/coding-agent/src/core/settings-manager.ts` 用字段是否存在选择模式：只有 `backgroundToolCalls` 就是白名单，只有 `disabledBackgroundToolCalls` 就是黑名单，两个都出现则冲突并保留上一份有效策略。`packages/coding-agent/src/core/agent-session.ts` 只在白名单模式读取单工具时间；黑名单模式对允许后台的工具使用空规则，因此统一 600 秒。内置 `bash`/`powershell` 没有单独条目时，还有 `timeout` 缺省或大于 1200 秒才转后台的条件。

## Goals / Non-Goals

**Goals:**

- 三个键各有一个含义，行为不依赖另一个键是否出现。
- 黑名单模式可以给单个工具设置 `detachAfterSeconds`。
- 无效或不可读配置继续失败关闭，不放宽后台。

**Non-Goals:**

- 不增加第三个名单，也不让 `backgroundToolCalls` 的键在白名单模式表示成员。
- 不把 `shouldDetach` 一类调用参数条件放进 JSON。
- 不改变 `long_turn` 租期、`tool_task`、管理工具例外、不透明 MCP 网关限制、参数校验、钩子和取消。
- 不把主规格退回“只托管内置 shell”。代码已经接受策略允许的普通工具。

## Decisions

1. **开关名用 `backgroundToolAllowlistMode`。** 与现有 `backgroundToolCalls` 前缀一致，布尔值直接对应“白名单模式”。不使用会随字段组合改变含义的枚举。
   - 备选：继续用字段存在性。已拒绝，因为同一个键会同时表示模式、成员和时间。

2. **生效策略同时携带模式、黑名单和规则。** 黑名单模式也要能按工具取 `detachAfterSeconds`。白名单模式的资格只来自内置 `bash`/`powershell` 的实际内置定义，再减去黑名单；规则只供已获准的工具查询。
   - 备选：白名单模式把规则对象的键并入允许名单。已拒绝，这会让该键在两种模式下含义不同。

3. **先合并，再补缺省。** 布尔值走普通覆盖：项目层的明确值覆盖全局层，缺省不制造 `false`。黑名单继续并集。规则对象按工具名合并，同名条目由项目层覆盖。合并结果没有开关时才是 `false`。
   - 备选：每一层先把缺省填成 `false` 再合并。已拒绝，项目文件没写开关就会压掉全局 `true`。

4. **删除“两个名单同时出现即冲突”。** 两个字段现在可以共存。非法布尔、非法时间、以及任一设置文件无法读取，仍沿用上一份有效策略；首次加载没有有效策略时保持不开放后台。

5. **有时间条目就只用该条目。** 内置 shell 没有条目时保留现有 `timeout` 条件。有 `detachAfterSeconds` 时使用该阈值，不再叠加 `timeout > 1200`。这与当前“配置了规则就返回该规则”的行为一致，避免一个键又隐式表示第二套条件。

## Risks / Trade-offs

- [只写 `backgroundToolCalls` 的旧配置会从白名单变成黑名单加时间] → 这是接受的破坏性变更。文档写明：想限制后台工具时使用 `disabledBackgroundToolCalls`；`true` 只能回到内置 shell，不能恢复旧的任意工具白名单。
- [有人把 `backgroundToolCalls` 的键理解成白名单成员] → 设置说明和错误行为都按“键不授权”写测试，不用字段存在性做推断。
- [主规格仍写首版只托管 shell，而已完成变更 `generalize-long-turn-targets` 写着相反的模式推断] → 本变更的 delta 是后续规格。实现以当前代码加本变更为准，不回退目标范围，也不再实现旧的存在性推断。

## Migration Plan

发布说明列出破坏性变更。已有只含 `backgroundToolCalls` 的用户配置无需自动改写；升级后即按黑名单解释。需要旧式“只允许点名工具”的用户没有兼容入口，因为该含义已从键中移除。回滚是恢复旧的设置解析和准入代码；不需要迁移已保存的会话数据。

## Open Questions

无。
