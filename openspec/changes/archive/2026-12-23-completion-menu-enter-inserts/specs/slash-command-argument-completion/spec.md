## MODIFIED Requirements

### Requirement: Separate command name completion from argument completion

命令名菜单只有一个候选时，`Tab` SHALL 写入该命令名及分隔空格。多个候选时，`Tab` SHALL 只浏览候选。命令名菜单打开时，无论此前是否用 `Tab` 或方向键浏览，按 `Enter` SHALL 只写入高亮的命令名及分隔空格并关闭菜单，MUST NOT 执行命令。确认方式均不打开参数菜单。确认后再按 `Enter` SHALL 执行无参命令。

#### Scenario: Tab confirms a single command name

- **GIVEN** 命令名菜单只有 `/ponytail` 一个候选
- **WHEN** 用户按 `Tab`
- **THEN** 输入为 `/ponytail `，光标在空格后
- **AND** 参数菜单未打开，命令未执行

#### Scenario: Enter fills a single command name from the menu

- **GIVEN** 输入 `/mo`，命令名菜单已显示且只有 `/model` 一个候选，用户没有按过 `Tab`
- **WHEN** 用户按 `Enter`
- **THEN** 输入为 `/model `，菜单关闭，命令未执行
- **AND** 用户再按 `Enter` 时执行 `/model`

#### Scenario: Model selector remains available without arguments

- **GIVEN** 用户已按 `Tab` 确认 `/model`，且没有打开参数菜单
- **WHEN** 用户按 `Enter`
- **THEN** 打开原有模型选择器，不会选中第一个补全候选

### Requirement: Browse ambiguous completions without editing the draft

当文件、命令名或命令参数有多个候选时，`Tab` SHALL 打开补全菜单。菜单已显示时，`Tab` SHALL 将高亮移至下一项，并从末项循环至首项。上下方向键 SHALL 移动同一高亮。浏览期间不得改变输入文字。菜单打开时按 `Enter` SHALL 写入高亮候选并关闭菜单，MUST NOT 提交输入或执行命令；文件、`@`、命令名和命令参数菜单均如此。

#### Scenario: Browse and cancel

- **GIVEN** 输入 `src` 且匹配 `src/` 和 `src.txt`
- **WHEN** 按 `Tab` 打开菜单，再按 `Tab` 浏览，最后按 `Esc`
- **THEN** 菜单关闭，草稿仍为 `src`

#### Scenario: Confirm a command after browsing

- **GIVEN** 输入 `/mo`，菜单已有 `/model` 和 `/models`
- **WHEN** 用 `Tab` 和方向键选中 `/model` 并按 `Enter`
- **THEN** 仅填入 `/model `，不执行命令

#### Scenario: Confirm an automatically opened command menu

- **GIVEN** 输入 `/mo` 后自动显示包含 `/model` 和 `/models` 的命令名菜单，用户没有按过 `Tab`
- **WHEN** 用户用方向键选中 `/models` 并按 `Enter`
- **THEN** 仅填入 `/models `，菜单关闭，不执行命令
