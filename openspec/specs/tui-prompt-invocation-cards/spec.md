# tui-prompt-invocation-cards Specification

## Purpose
为 Pi TUI 聊天消息列表提供提示词模板调用卡片：日常阅读时显示用户输入的原命令，用户主动展开时查看该次实际执行的完整历史正文。此能力复用基础变更的稀疏原调用元数据，仅定义固定交互样式，不引入新的设置或改变会话和模型内容。

## Requirements

### Requirement: Render identifiable template calls as collapsed cards

系统 SHALL 将具有合法 `__raw_inputText` 的真实交互模板消息显示为单独提示词卡片。除用户已显式选择展开的状态外，卡片 SHALL 默认折叠，折叠态 SHALL 显示原命令及其完整参数，不只显示模板名或展开正文。

#### Scenario: Template invocation is initially displayed
- **WHEN** `/review "src/a b.ts"` 已由基础变更记录原调用和完整正文，TUI 首次显示该消息
- **THEN** 聊天列表显示单独的折叠提示词卡片，内容为 `/review "src/a b.ts"`
- **AND** 模板展开正文默认不显示，也不另外重复显示一条相同的普通用户消息

#### Scenario: Invocation contains multiline arguments
- **WHEN** 已保存原调用包含多行参数、引号或宽字符
- **THEN** 折叠态保留原调用内容并按终端宽度布局，不将其替换成推测摘要或只有模板名的标签

### Requirement: Expand the stored historical prompt on demand

用户 SHALL 能够展开和再次折叠单张提示词卡片。展开态 SHALL 显示该消息已经保存的完整展开正文，并保留辨认原调用的标题；显示过程 MUST NOT 读取当前模板、重新替换参数或启动模型请求。

#### Scenario: User clicks a card twice
- **WHEN** 用户点击折叠卡片，再次点击展开卡片
- **THEN** 第一次显示完整历史正文，第二次恢复原调用折叠态
- **AND** 两次操作均不改变会话文件和模型上下文

#### Scenario: Template has changed or been removed
- **WHEN** 用户展开历史卡片，而对应模板在之后已修改或删除
- **THEN** 卡片显示该次调用保存的旧正文，不显示当前资源内容或文件读取错误

### Requirement: Keep card styling independent of presentation settings

提示词卡片 SHALL 是固定 TUI 样式，不提供新的启用开关。`collapseExpandedInput` MUST NOT 决定卡片是否存在、折叠标题是否使用原调用或用户能否展开正文；该基础设置 SHALL 继续只控制其负责的树、历史、复制及编辑回填等文本策略。

#### Scenario: Base presentation setting is enabled
- **WHEN** `collapseExpandedInput=true` 且用户查看可识别模板消息
- **THEN** 聊天列表显示默认折叠卡片，树与回填使用基础命令形式

#### Scenario: Base presentation setting is disabled
- **WHEN** `collapseExpandedInput=false` 且用户查看相同模板消息
- **THEN** 聊天列表仍显示默认折叠卡片，并可主动展开历史正文
- **AND** 树、历史与编辑回填仍按基础设置使用其原有展开形式

### Requirement: Follow existing invocation expansion interaction

提示词卡片 SHALL 沿用既有调用消息的主题、padding、鼠标点击与可配置展开操作。无鼠标可用的终端 SHALL 仍可通过已有键盘展开操作查看正文；系统 MUST NOT 新增硬编码按键。卡片 SHALL 在主题变更、宽度变化和重绘后保持正确布局，不吞掉既有链接、滚轮或文本选择交互。

#### Scenario: User invokes the configured expansion action
- **WHEN** 用户通过现有配置的展开操作展开或折叠消息组件
- **THEN** 提示词卡片与其他支持该操作的调用组件采用相同展开状态
- **AND** 交互不依赖默认快捷键的硬编码字符

#### Scenario: User uses regular terminal mode
- **WHEN** 常规终端模式没有应用级鼠标点击处理
- **THEN** 用户仍能通过已有键盘展开操作访问完整提示词

#### Scenario: Terminal width or theme changes
- **WHEN** 卡片在折叠态或展开态经历窄终端、宽字符、窗口变化或主题变化
- **THEN** 输出行不超过可用终端宽度，内容与颜色正确更新

### Requirement: Preserve normal fallback and other message types

系统 SHALL 仅为有可靠原调用依据的模板消息选择提示词卡片。缺少或含非法元数据的旧消息 SHALL 保持基础回退显示；skill、普通输入、工具结果、独立扩展／SDK／系统注入及其来源标识 SHALL 保持各自既有策略，不被伪装为模板调用。

#### Scenario: Historical message has no valid raw invocation
- **WHEN** 旧模板正文没有合法 `__raw_inputText`
- **THEN** 不创建提示词卡片、不反向匹配当前模板，继续使用基础显示回退

#### Scenario: Skill or injected message is displayed
- **WHEN** 消息是 skill XML 或独立扩展注入，而不是带合法调用元数据的交互模板消息
- **THEN** 继续使用该消息类型的既有呈现和来源，不增加模板卡片或新的元数据

### Requirement: Keep expansion state local and data unchanged

展开状态 SHALL 仅存在于 TUI 组件内。打开、关闭、恢复和重绘卡片 MUST NOT 新增 JSONL 字段、复制正文、保存展开状态或改变模型、重试、RPC/SDK、JSONL 和 HTML 导出正文。会话新进程恢复时 SHALL 使用正常默认折叠态，除非用户在该界面显式选择展开。

#### Scenario: A session is reopened
- **WHEN** 用户在新进程中恢复含有模板调用的会话
- **THEN** 有元数据的模板消息仍能生成默认折叠卡片，展开后显示相同历史正文
- **AND** 先前进程的展开状态没有写入会话文件

#### Scenario: User expands and collapses repeatedly
- **WHEN** 用户多次切换提示词卡片状态
- **THEN** 原会话正文和元数据不变，没有新增字段、条目、provider 请求或重复内容
