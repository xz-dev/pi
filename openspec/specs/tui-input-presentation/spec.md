# tui-input-presentation Specification

## Purpose
使用户在 Pi 交互终端中始终能够辨认并重新编辑自己调用的提示词模板或 skill，同时保持会话文件中当时实际展开的完整正文和模型执行逻辑不变。该能力只改变 TUI 的显示、搜索、复制与回填，并以稀疏元数据避免为可直接恢复或未发生展开的输入重复占用存储。

## Requirements

### Requirement: Default-enabled TUI presentation setting

系统 SHALL 提供 `collapseExpandedInput` 布尔设置，默认值为 `true`，并支持 `/settings`、用户设置文件和可信项目设置文件。设置 SHALL 只选择本能力负责的 TUI 展示形式，不改变命令执行、展开或模型上下文；项目设置的优先级与信任规则 SHALL 沿用既有设置规则。该设置 MUST NOT 控制组件的局部展开状态或另行定义的提示词卡片样式。

#### Scenario: Setting is absent
- **WHEN** 用户和项目均未配置该设置
- **THEN** TUI 对可恢复的展开输入显示命令形式
- **AND** 模型仍接收完整展开正文

#### Scenario: User disables command presentation
- **WHEN** 用户通过 `/settings` 将 `collapseExpandedInput` 设为 `false`，且消息未使用独立提示词卡片样式
- **THEN** 本基础界面的消息、树、历史和回填恢复既有展开形式
- **AND** 不重新执行命令、不修改历史正文、不影响模型请求

#### Scenario: Project configuration follows existing trust rules
- **WHEN** 用户设置为 `true`，可信项目设置为 `false`
- **THEN** 当前项目使用 `false`
- **AND** 相同的未受信任项目设置不覆盖用户设置

### Requirement: Preserve canonical expanded message content

系统 MUST 保留既有展开顺序和 `message.content` 的完整内容。TUI 展示字符串及原命令元数据 MUST NOT 替换或附加到模型正文；模型请求、上下文投影、重试、RPC/SDK 消息正文及导出正文 SHALL 保持既有语义。

#### Scenario: Template changes after a message was sent
- **WHEN** `/review src/a.ts` 已展开并写入会话，随后模板被修改或删除
- **THEN** 历史 TUI 仍显示已记录的 `/review src/a.ts`
- **AND** 历史正文及其再次进入上下文时的内容仍是当时保存的展开快照
- **AND** 展示过程不读取当前模板文件

#### Scenario: Non-TUI consumers read the message
- **WHEN** 相同会话通过 RPC、SDK、JSONL 或 HTML 导出被读取
- **THEN** 消息正文仍是完整展开内容，不被 TUI 命令字符串替换

### Requirement: Persist raw template invocation only when necessary

系统 SHALL 仅在直接交互输入成功执行提示词模板展开、输出文本与待展开文本不同且调用不能从已有展开结构恢复时，向对应 JSONL `message` 条目写入字符串字段 `__raw_inputText`。字段 SHALL 保存完整调用和参数，不只保存模板名；字段 MUST 位于会话条目层，不进入模型消息正文。是否保存符合条件的字段 SHALL 不受展示开关当前值影响。

系统 MUST NOT 为直接 skill 调用、普通文本、未知命令、失败或内容未变化的模板展开、独立扩展／SDK／系统注入消息写入此字段，也 MUST NOT 使用 `null`、空字符串或伴随空记录替代字段缺省。

#### Scenario: A template actually expands
- **WHEN** 交互输入 `/review "src/a b.ts"` 匹配模板并展开成不同正文
- **THEN** 该条目保存 `__raw_inputText` 为 `/review "src/a b.ts"`
- **AND** `message.content` 只保存完整展开正文

#### Scenario: Inputs do not need expansion metadata
- **WHEN** 输入为普通文本、未知 `/missing`、直接 `/skill:review 参数`、读取失败的 skill 或展开前后相同的模板命令
- **THEN** 对应 JSONL 条目不存在 `__raw_inputText` 字段

#### Scenario: Presentation is disabled during submission
- **WHEN** 展示开关为 `false`，交互模板命令成功展开成不同正文
- **THEN** 该条目仍按相同条件保存 `__raw_inputText`
- **AND** 之后开启展示开关无需重新展开或重写该消息

#### Scenario: An extension handles a command without submitting a user message
- **WHEN** 扩展命令自行执行并消费输入，未产生对应交互用户消息
- **THEN** 不创建原命令元数据条目

### Requirement: Derive skill display from persisted structured content

系统 SHALL 从会话已保存且格式可识别的 skill XML 中取得 skill 名称和附带用户请求，在 TUI 中生成等价 `/skill:name` 调用。系统 MUST NOT 为此读取当前 skill 文件或新增 `__raw_inputText`；来源标识 SHALL 保持不变。

#### Scenario: Skill content later changes
- **WHEN** 历史正文包含名称为 `review` 的 skill XML 和附带请求，当前 `SKILL.md` 已修改或删除
- **THEN** TUI 仍能从历史 XML 生成 `/skill:review` 和历史附带请求
- **AND** 完整旧 skill 正文仍保存在原消息中
- **AND** 该条目不包含 `__raw_inputText`

#### Scenario: Skill has no additional request
- **WHEN** 已保存的合法 skill XML 不包含附带请求
- **THEN** TUI 显示 `/skill:name`，不追加虚构参数

#### Scenario: Content only resembles a skill block
- **WHEN** 正文不符合现有可识别 skill 结构
- **THEN** TUI 保留既有正文显示，不根据局部 `<skill` 文本猜测命令

### Requirement: Use consistent command text across TUI surfaces

展示开关开启时，系统 SHALL 在聊天消息、初始恢复与重绘、`/tree` 节点预览／搜索／复制／选中回填、`/fork` 列表与回填、输入历史、排队消息显示与取回中使用相同的命令文本。存在合法 `__raw_inputText` 时 SHALL 优先使用该值，否则 SHALL 尝试已保存 skill 结构，再否则 SHALL 使用原正文。

#### Scenario: A template is displayed and edited through multiple surfaces
- **WHEN** 用户查看、在 `/tree` 搜索和复制、回滚、fork 或通过输入历史取回同一条模板消息
- **THEN** 各处均得到同一原模板调用及参数，而不是模板正文

#### Scenario: A session is resumed
- **WHEN** 会话重启恢复或界面重新绘制
- **THEN** 可恢复消息与其首次实时显示采用相同命令文本
- **AND** 不依赖前一次进程内缓存或当前资源文件

### Requirement: Preserve queue identity and existing dequeue semantics

系统 SHALL 在 steering、follow-up 和压缩期间排队等路径中维持命令展示信息与对应消息的准确关联。TUI 取回 SHALL 继续只移除原本允许取回的交互文本草稿，保留扩展消息、附带图片的排队消息及其来源；既有 SDK 队列正文接口 SHALL 不因 TUI 展示设置改变语义。

#### Scenario: Multiple queued commands have equal expanded text
- **WHEN** 两条不同原命令展开为相同正文并进入排队路径
- **THEN** 排队显示和取回各自恢复正确调用，不按正文相等、时间戳或排队下标猜测对应关系

#### Scenario: A queue mixes terminal drafts and injected messages
- **WHEN** 队列同时含交互模板命令、扩展注入消息和图片消息，用户执行 TUI 取回
- **THEN** 只取回符合既有规则的交互文本草稿，并使用对应命令文本
- **AND** 其他消息、图片和来源保持原位

### Requirement: Limit presentation changes to supported provenance

系统 MUST 保留扩展、SDK、系统及未知来源的来源标识和既有折叠方式，不将其伪装为用户输入。系统 MUST NOT 仅凭 `role: user`、正文长度变化或任意扩展输入改写推断模板调用，也 MUST NOT 为了显示一致而持久化任意扩展变换前的原文。交互 `@路径` 补全、CLI 文件注入、粘贴占位符还原、图片和 `!`／`!!` 执行 SHALL 维持现有行为。

#### Scenario: Interactive file reference remains a path
- **WHEN** 用户在 TUI 使用 `@路径` 补全并提交普通请求
- **THEN** 此能力不把路径替换成文件正文，不添加原命令元数据

#### Scenario: An extension injects a large message
- **WHEN** 扩展或 SDK 注入大段内容，且不存在真实交互模板调用
- **THEN** 内容继续按其既有来源和折叠规则呈现，不新增 `__raw_inputText` 或虚构 `/` 调用

#### Scenario: An input handler redacts or otherwise rewrites input
- **WHEN** 输入处理扩展改写原文，且没有可独立确认的模板展开调用
- **THEN** 不自动保存变换前的输入，不根据改写结果反推用户原文

### Requirement: Safe fallback without historical reconstruction

系统 SHALL 对缺少或含非法 `__raw_inputText` 的条目使用 skill 结构或既有正文作为回退。系统 MUST NOT 根据当前模板目录或正文相似度猜测历史调用，也 MUST NOT 为旧会话批量回填元数据。

#### Scenario: Old template message has no raw invocation
- **WHEN** 旧消息只保存模板正文，没有合法原命令字段且不是已识别 skill 结构
- **THEN** TUI 显示和回填原正文，不反向搜索模板

#### Scenario: Metadata has the wrong type
- **WHEN** 条目的 `__raw_inputText` 为非字符串或空字符串
- **THEN** TUI 忽略该字段并使用正常回退，不丢失正文或报错

### Requirement: Distinguish editing a command from retrying a historical request

系统 SHALL 保持重新提交命令和重试已有请求的区别。TUI 回填后的命令再次提交时 SHALL 按现有规则使用当前资源执行；重试已有请求 SHALL 继续使用已保存的展开正文，不因显示命令而重新展开历史输入。

#### Scenario: User resubmits a restored command
- **WHEN** 用户通过 `/tree` 回填命令后重新提交，且对应模板或 skill 已更新
- **THEN** 新提交按当前资源展开，原历史正文不变

#### Scenario: User retries after changing a resource
- **WHEN** 历史请求可以重试，用户修改资源文件后执行 `/retry`
- **THEN** 历史请求仍使用已保存正文，不重新读取模板或 skill 来替换该正文
