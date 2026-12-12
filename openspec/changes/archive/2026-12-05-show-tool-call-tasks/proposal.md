## Why

一轮回复结束后，即使当前会话还有后台构建在跑，Pi 的 `Working` 指示也会消失。用户需要直接看到还有几项工作未结束，并能自行查出是哪几项，不必让 agent 代查。

## What Changes

- 在内置 `Working` 行的传输标签后追加任务数，例如 `Working(SSE) | 2 tasks / 1 long-turn task`。零值分类和多余分隔符不显示；路径、分支、会话名所在行不变。
- 仅后台任务仍活跃时显示不带传输名的 `Working | …`。这只改变显示，不改变输入、前台忙闲、取消或续租行为。
- 新增交互式只读命令 `/tool_call_tasks`，默认打印活跃的受管任务；可补全参数 `inactive`，仅打印当前会话保留的非活跃任务。

## Capabilities

### New Capabilities

### Modified Capabilities

- `long-turn-runner`：新增面向用户的活跃任务计数和按活跃状态查询的 TUI 入口，沿用已有的受管任务范围与状态分类。

## Impact

涉及 `packages/agent` 的受管任务注册表、`packages/coding-agent` 的交互状态指示、内置斜杠命令、补全、使用文档和定向测试。不增加模型工具、后台服务或依赖，不修改 `long_turn` / `tool_task` 的调用接口。