## Why

交互式 Pi 在补完 `/ponytail` 后，按空格或再次按 `Tab` 可能看不到参数候选，用户不得不先猜一个字母。需要修复命令名到参数的切换，同时保留用户确认的类 shell 两阶段交互，以及 `/model` 的无参入口。

## What Changes

- 命令名菜单中第一次 `Tab` 仍只确认命令名并补上分隔空格，不打开参数菜单、不执行命令。
- 对提供参数补全的命令，输入分隔空格，或在空参数位置主动按 `Tab`，无需先输入字母就能打开未按前缀过滤的参数列表。首次 `Tab` 后再按空格也适用。
- 保留命令的无参提交、已有参数前缀过滤，以及路径和 `@` 文件补全的既有行为。不为 Ponytail 写专用逻辑。
- 在独立的下游补丁分支维护修复和回归测试，在 `ci` 登记同步输入；用同步后的官方下游发布流程交付，并核验发布产物确实包含修复。

## Capabilities

### New Capabilities

- `slash-command-argument-completion`: 定义 Pi 交互式 TUI 对斜杠命令的两阶段参数补全及无参提交边界。

### Modified Capabilities

## Impact

- 产品：`packages/tui` 编辑器和现有斜杠补全提供器；适用于内置命令和扩展命令。无需修改 Ponytail 或引入新依赖。
- 下游交付：`patch/slash-command-argument-completion`、`ci` 的回放脚本和同步工作流，以及 `xz-dev/pi` 的 GitHub Release 验证。版本仍由 CI 生成，不手动发版。
