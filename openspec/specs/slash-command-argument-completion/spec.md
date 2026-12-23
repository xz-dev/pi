# slash-command-argument-completion Specification

## Purpose

让 Pi 的交互式终端用户无需猜测首字母就能发现斜杠命令的参数，同时保留先确认命令名、再主动查看参数的两阶段交互，以及无参执行入口。

## Requirements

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

### Requirement: Offer argument candidates before the first character

当第一行的光标位于已知命令名之后、且尚未输入任何参数字符时，Pi SHALL 在输入 ASCII 空格后查询当前命令的空前缀参数候选；若参数菜单未打开，按 `Tab` 也 SHALL 发起同样的查询。连续的分隔空格不算参数。补全函数返回候选时，Pi SHALL 通过既有菜单提供全部返回项，不因没有前缀而过滤候选、自动填入首项或执行命令。菜单的可见行数和滚动方式保持不变。

#### Scenario: Space opens argument completion from a closed menu

- **GIVEN** 输入为 `/ponytail`，光标在末尾，命令名菜单未打开
- **WHEN** 用户输入一个空格
- **THEN** 打开参数菜单，`lite`、`full`、`ultra`、`status` 和 `default ...` 等候选均可浏览
- **AND** 不自动插入候选或执行命令

#### Scenario: Second Tab opens argument completion

- **GIVEN** 用户已按 `Tab` 确认 `/ponytail`，输入为 `/ponytail `，参数菜单未打开
- **WHEN** 用户再按一次 `Tab`
- **THEN** 打开同一空前缀参数列表，不要求先输入字母

#### Scenario: Space after command confirmation still opens argument completion

- **GIVEN** 用户已按 `Tab` 确认命令名，光标位于补上的分隔空格后，参数菜单未打开
- **WHEN** 用户再输入一个空格
- **THEN** 打开空前缀参数列表，不把多出的空格当作参数前缀

### Requirement: Preserve existing completion outside the empty argument position

没有参数补全函数或空前缀没有候选时，Pi MUST NOT 显示参数菜单。已有参数前缀的过滤，以及文件路径和 `@` 的候选查询规则 SHALL 沿用原有行为。

#### Scenario: Command has no empty-prefix candidates

- **GIVEN** 当前命令没有参数补全函数，或补全函数在空前缀时不返回候选
- **WHEN** 用户在命令后输入空格或请求补全空参数
- **THEN** 不显示参数菜单，也不执行该命令

#### Scenario: Typing an argument filters existing candidates

- **GIVEN** `/ponytail ` 的空前缀参数菜单已打开，无论命令名后有一个还是多个分隔空格
- **WHEN** 用户输入 `l`
- **THEN** 候选按命令原有的参数前缀规则过滤，`lite` 仍可选择
