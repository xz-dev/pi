## Why

提示词模板与 `/skill:name` 在提交时展开，TUI 随后直接使用展开正文展示、生成历史和回填 `/tree`，导致用户输入的短命令变成大段正文。需要只改变交互呈现，保留 JSONL 中当时实际展开的内容和既有模型执行逻辑，避免依赖后来可能变化的模板或 skill 文件恢复历史。

## What Changes

- 新增 `collapseExpandedInput` 布尔设置，默认 `true`，可通过 `/settings`、用户 `settings.json` 和可信项目 `.pi/settings.json` 配置；关闭仅恢复本基础变更负责的 TUI 展示与回填行为，不控制另行定义的提示词卡片样式或组件局部展开状态。
- 聊天区域、`/tree` 预览／搜索／复制／回填、`/fork`、输入历史、排队消息展示与取回统一使用命令形式的展示文本。
- 保持 `message.content` 中的完整展开正文不变；模型请求、重试、会话上下文投影、RPC/SDK 消息正文及导出正文继续使用该内容。
- 仅对成功展开且无法从既有结构恢复命令的交互提示词模板消息，在对应 JSONL `message` 条目上追加可选 `__raw_inputText`，保存完整调用及参数；字段不放入 `message.content`。
- `/skill:name` 仅解析已保存的 skill XML，生成等价调用；不为 skill 增加 `__raw_inputText`。普通输入、未知命令、失败／无变化的展开和独立注入消息也不写该字段。
- 其他注入保留既有来源标识与折叠语义；只处理实际存在的 TUI 展示、复制或回填不一致，不为交互 `@路径` 补全、CLI 文件注入、粘贴或 shell 执行增加新的持久化格式。
- 对旧模板消息不反查当前模板、不猜测调用、不重写 JSONL；缺少元数据时维持现有显示。
- 独立后续变更 `add-prompt-invocation-cards` 依赖本变更的元数据，只覆盖聊天列表中模板消息的卡片样式；卡片不受 `collapseExpandedInput` 控制，不并入本变更。

## Capabilities

### New Capabilities

- `tui-input-presentation`: 在不改变持久化正文与模型输入的前提下，为展开输入提供一致的 TUI 命令显示、回填与默认开启的设置，并约束原命令元数据的稀疏保存。

### Modified Capabilities

无。当前没有已有 OpenSpec capability。

## Impact

- 主要涉及 `packages/coding-agent/src/core/agent-session.ts` 的展开、队列与消息持久化衔接，`session-manager.ts` 的可选条目元数据，以及 interactive TUI 的消息、树、fork、历史和排队显示入口。
- 设置涉及 `settings-defaults.ts`、`settings-schema.ts`、`settings-manager.ts`、settings selector 和设置文档；更新对应回归测试与生成的设置 schema（如仓库要求）。
- 不新增依赖，不迁移到 Pi Durable，不改变共享 AI `UserMessage` 的模型正文契约，不新增每条消息的伴随记录或侧数据库。
- 规划仅保存在本地 `openspec/`，由 `.git/info/exclude` 忽略；本次不修改产品代码，不进行 commit、push、版本 bump 或发版。
