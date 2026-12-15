# tui-request-switch-indicators Specification

## Purpose

让交互式用户从底栏看到当前选择，从聊天区看到模型或推理强度的切换何时生效。待生效的提示钉在消息列表底部；生效后停在原地。提示只用于显示，不写入会话。

## Requirements

### Requirement: 待生效时钉在底部，生效后冻结

用户通过快捷键、命令或选择器切换模型或推理强度时，Pi SHALL 立即更新底栏。聊天区 SHALL 用一条提示表示该次切换。在切换生效前，这条提示 MUST 保持在消息列表最后一行，后续消息到达时随之下移。生效后，提示 MUST 停在当时的位置，不再跟随底部。空闲时会话状态已经是新选择，提示立即冻结。运行中的请求仍使用准备时的选择，提示保持待生效，直到下一次对话请求采用新选择。

#### Scenario: 空闲时立即生效

- **WHEN** 代理空闲，用户把模型从 A 改到 B
- **THEN** 聊天区在底部显示 `Model: B`，之后出现的消息排在该行下面

#### Scenario: 流式输出期间保持在最后

- **WHEN** 一次运行正在输出，用户切换模型或推理强度，随后仍有工具输出或新消息写入聊天区
- **THEN** 提示始终是最后一行，直到下一次请求采用该选择；采用后提示停在原地，新的回复出现在它下面

#### Scenario: 保存默认推理强度

- **WHEN** 用户把推理强度改为 `high` 并保存为默认值
- **THEN** Pi 保留 `Default thinking level: high` 的保存确认，切换提示与它分开

### Requirement: 同一待生效窗口合并为一条

同一次尚未生效的切换里，模型和推理强度 SHALL 共用一条提示。重复切换 MUST 保留窗口开始时的原值，只更新新值。两者都变时格式为 `Model: old_model:old_think -> new_model:new_think`。只改模型时为 `Model: old → new`，只改推理强度时为 `Thinking level: old → new`。生效后提示改为当时生效的值：只改一项时为 `Model: new` 或 `Thinking level: new`，两项都改时为 `Model: new_model:new_think`。切回窗口开始时的原值 MUST 去掉这条提示。

#### Scenario: 待生效期间连续改选

- **WHEN** 上一次生效的选择是 A 和 `medium`，运行尚未采用新选择，用户先改到 B 再改到 C，并把推理强度改到 `high`
- **THEN** 聊天区只有一条 `Model: A:medium -> C:high`

#### Scenario: 切回原值

- **WHEN** 用户从当前生效的选择改到别的值，又在生效前改回原值
- **THEN** 聊天区不保留切换提示

#### Scenario: 空闲时两项一起改

- **WHEN** 代理空闲，用户先改模型再改推理强度，中间没有别的聊天内容
- **THEN** 两条改动合并成一条已生效提示 `Model: new_model:new_think`，停在原处

### Requirement: 只在请求采用用户切换时确认

Pi SHALL 按对话请求实际采用的用户选择确认提示，不以回复是否成功为条件。发送前失败或取消 MUST NOT 把待生效提示冻成已生效。已发出的请求不得使用稍后选择的值。无用户切换的自动路由或后台请求 MUST NOT 产生提示。提示 MUST NOT 写入会话 JSONL，也 MUST NOT 发给模型；重新加载会话不显示这些提示。会话里的 `model_change` 和 `thinking_level_change` 不受影响。

#### Scenario: 发送前失败

- **WHEN** 用户在运行中从 A 切到 B，下一次模型请求在发出前因本地失败没有送出
- **THEN** 提示保持待生效的 `Model: A → B`，并仍在消息列表底部

#### Scenario: 服务端拒绝后重试

- **WHEN** 用户从 `medium` 切到 `high`，请求已发出但服务端返回 429 或 500，随后按相同配置重试
- **THEN** 只保留一条已生效的 `Thinking level: high`，重试不再追加

#### Scenario: 重新加载

- **WHEN** 用户看到切换提示后重新打开同一会话
- **THEN** 聊天区不恢复该提示
