# idle-interrupt-extension-hook Specification

## Purpose

让扩展在 agent 空闲、且用户按下的中断键已经到达主编辑器时得到通知，而不抢走 overlay、自动补全或编辑器自己的按键。

## Requirements

### Requirement: 只在主编辑器收到已解析的中断键时通知

交互模式 SHALL 在同时满足以下条件时调用 `ctx.ui.onIdleInterrupt` 的监听器：没有 overlay、选择器或对话框拥有焦点；编辑器没有把该键用于自己的状态（关闭自动补全，或离开 bash 模式）；该键通过当前键绑定解析为 `app.interrupt`；agent 空闲，没有可中断的运行。默认键是 Escape。用户把 `app.interrupt` 改绑到其它键时，SHALL 在该键上通知，且 MUST NOT 再把原始 Escape 当作这次通知。

#### Scenario: 空闲编辑器上的默认中断键

- **WHEN** agent 空闲，焦点在主编辑器，自动补全关闭，编辑器不在 bash 模式，用户按下当前的 `app.interrupt`（默认 Escape）
- **THEN** 每个 `onIdleInterrupt` 监听器都被调用，事件的 `keybinding` 为 `"app.interrupt"`，`data` 为这次按键的终端字节

#### Scenario: 改绑后只有新键触发

- **WHEN** 用户把 `app.interrupt` 绑到 `ctrl+x`，agent 空闲且焦点在主编辑器
- **THEN** 按下 `ctrl+x` 时监听器被调用
- **AND** 按下 Escape 时监听器 MUST NOT 被调用

#### Scenario: overlay 拥有焦点

- **WHEN** overlay、选择器或对话框拥有焦点，用户按下 `app.interrupt`
- **THEN** 监听器 MUST NOT 被调用
- **AND** 该键仍交给当前焦点组件

#### Scenario: 自动补全打开

- **WHEN** 主编辑器的自动补全菜单打开，用户按下 `app.interrupt`
- **THEN** 菜单按原有取消行为关闭，监听器 MUST NOT 被调用

#### Scenario: 离开 bash 模式

- **WHEN** 编辑器处于 bash 模式（文本以 `!` 开头），agent 空闲，用户按下 `app.interrupt`
- **THEN** 编辑器清空并离开 bash 模式，监听器 MUST NOT 被调用

### Requirement: 可中断的运行仍只做中止

正在流式回复、正在执行用户 bash 命令、压缩、重试或分支摘要时，`app.interrupt` SHALL 保持现有的中止行为，并且 MUST NOT 调用 `onIdleInterrupt`。

#### Scenario: 流式回复中按下中断键

- **WHEN** agent 正在流式回复，用户按下 `app.interrupt`
- **THEN** 本次运行被中止，监听器 MUST NOT 被调用

#### Scenario: bash 命令正在执行

- **WHEN** 用户的 `!` 命令正在执行，用户按下 `app.interrupt`
- **THEN** 该命令被中止，监听器 MUST NOT 被调用

### Requirement: 处理结果只抑制空闲默认行为

全部监听器 SHALL 被调用，先注册的先调用。任一监听器返回 `{ action: "handled" }` 时，Pi MUST NOT 执行该键的空闲默认行为（空编辑器上的双击 Escape 打开会话树或 fork）。没有任何监听器这样返回时，该默认行为 SHALL 保持不变。无论是否处理，编辑器里已有的非 bash 文本 MUST NOT 被这次按键清掉。退订函数调用之后，该监听器 MUST NOT 再被调用。

#### Scenario: 处理了就不再打开树

- **WHEN** agent 空闲，编辑器为空，`doubleEscapeAction` 为 `tree`，某个监听器对两次 `app.interrupt` 都返回 `{ action: "handled" }`
- **THEN** 两次按键都通知了监听器
- **AND** 会话树 MUST NOT 打开

#### Scenario: 未处理时双击 Escape 仍然有效

- **WHEN** agent 空闲，编辑器为空，`doubleEscapeAction` 为 `tree`，监听器不返回 `handled`，用户在 500 毫秒内按两次 `app.interrupt`
- **THEN** 两次都通知监听器，并且第二次打开会话树

#### Scenario: 退订

- **WHEN** 扩展调用 `onIdleInterrupt` 返回的退订函数，之后用户按下 `app.interrupt`
- **THEN** 该监听器 MUST NOT 被调用

### Requirement: 原版 Pi 上可以探测

`onIdleInterrupt` SHALL 出现在交互模式的 `ctx.ui` 上，并在 RPC、print 和 JSON 中存在但永不触发。扩展 MUST 能用 `typeof ctx.ui.onIdleInterrupt === "function"` 判断当前 Pi 是否提供该钩子。

#### Scenario: 方法存在且可退订

- **WHEN** 扩展在交互模式读取 `ctx.ui.onIdleInterrupt`
- **THEN** 它是函数，调用它得到退订函数
