## Why

基础变更已经让提示词调用能够与展开正文分离，但聊天列表仍需要同时满足“默认看原命令”和“按需查看当时完整提示词”。为模板消息提供类似现有 skill 的独立可展开卡片，比在命令和大段正文之间全局切换更适合日常阅读。

## What Changes

- 依赖 `collapse-expanded-tui-input` 的稀疏 `__raw_inputText` 和历史正文关联；作为单独变更实现，后续产品分支基于基础补丁分支，不重复实现元数据保存。
- TUI 聊天列表中的可识别模板调用使用单独提示词卡片，默认折叠时显示完整原命令及参数，而非模板正文或只有模板名。
- 点击卡片展开当时已经保存的完整展开正文，再点击可折叠；沿用现有 skill 的展开交互、主题、padding 与可配置批量展开操作。
- 这是固定样式，不新增开关，也不受 `collapseExpandedInput` 控制；基础开关关闭时，聊天模板卡片仍存在，树／历史／编辑回填继续遵循基础变更的策略。
- 仅改变聊天列表中模板消息的呈现。skill、普通消息和来源消息保持现有各自策略；没有合法调用元数据的旧模板消息不猜测、不强制包装。
- 不新增 JSONL 字段、复制正文或持久化展开状态，不改变模型、RPC/SDK 或导出正文，不读取当前模板来展示历史。

## Capabilities

### New Capabilities

- `tui-prompt-invocation-cards`: 在 TUI 聊天列表中，以默认显示原调用、可交互展开历史正文且无设置开关的提示词卡片展示模板消息。

### Modified Capabilities

无。基础能力仍位于独立在途 change 中，本变更新增卡片策略；两者的组合优先级在规格与设计中显式定义，不伪造一个尚未归档的主规格修改。

## Impact

- 主要涉及 `packages/coding-agent/src/modes/interactive/interactive-mode.ts` 的模板消息组件选择，以及 `components/skill-invocation-message.ts` 附近的调用卡片呈现和对应 TUI 测试。
- 复用基础变更提供的原调用访问方式，以及 Pi 现有 `setExpanded()`、`MouseRegion`、Markdown、主题和 keybinding 机制；不新增依赖、通用 UI 框架或公共输入 API。
- 文档只需说明固定聊天样式及其与基础显示设置的边界。实施、测试及下游分支集成独立于基础变更验收；本次仅生成本地忽略的规划产物。
