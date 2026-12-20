# session-model-overrides Specification

## Purpose

让用户在当前会话调整上下文窗口，以控制前台和后台压缩的启动时机。模型目录错误时，用户可手动指定思维档位，不影响其他会话或全局默认值。

## Requirements

### Requirement: Adjust the local context window

Pi SHALL 支持 `/context-window` 查询、正整数及十进制 `k`、`m` 后缀设置、`reset` 恢复。覆盖仅适用于当前会话的当前模型选择，不改变目录或全局设置。无效值、非安全整数或不高于预留量的窗口 MUST NOT 改变当前值。

#### Scenario: Set the window before another request

- **WHEN** 用户输入 `/context-window 128k`
- **THEN** 页脚立即按 128000 token 计算占用率，显示当前配置下的压缩阈值，下一次压缩检查使用新窗口
- **AND** 命令本身不发起模型请求

#### Scenario: Discard obsolete background work

- **WHEN** 窗口改变时，旧窗口对应的后台摘要尚未被前台接管
- **THEN** 该摘要不会在下一轮被直接提交

#### Scenario: Reset the override

- **WHEN** 用户输入 `/context-window reset` 或重新选择模型
- **THEN** 使用模型原有窗口

### Requirement: Honor explicitly typed thinking levels

Pi SHALL 在 `/thinking <level>` 中接受标准档位 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。手输有效档位优先于模型能力声明，普通选择器和循环操作仍遵循声明。

#### Scenario: Incorrect model metadata

- **GIVEN** 模型声明不支持思维、禁用 `max` 或把它映射为 `high`
- **WHEN** 用户输入 `/thinking max` 后发送请求
- **THEN** Pi 向提供商请求 `max`，不改写模型目录，服务端仍可拒绝请求

#### Scenario: Return to normal selection

- **WHEN** 用户通过选择器更改档位或重新选择模型
- **THEN** 恢复原有的档位选择和提供商映射
