# distribution-default-settings Specification

## Purpose
让下游 Pi 的新老用户都能使用发行版维护的默认设置，并在显式启用后使用发行版维护的包清单，而无需复制配置。用户可以只改一个字段、接管某个包的完整声明，或永久停用发行版提供的包，不因重启或升级丢失选择。

## Requirements

### Requirement: 普通设置按字段覆盖发行默认值

发行版 SHALL 从随 Pi 分发的单一 JSON 模板读取其普通默认值与包清单。模板 MUST NOT 被复制到用户配置。发行版 SHALL 提供以下普通默认值。用户显式设置的字段 SHALL 替换对应的发行字段，不影响同级未设置的字段。除 `packages` 外，数组 SHALL 整体替换，不拼接。读取发行默认值 MUST NOT 将它们写作用户的显式设置。

```json
{
  "terminal": { "showTerminalProgress": true, "clearOnShrink": true },
  "retry": {
    "maxRetries": 9,
    "nonRetryableErrorPatterns": [
      "quota threshold",
      "使用上限",
      "quota exhausted",
      "exceeded your current quota",
      "usage limit reached",
      "usage limit exceeded",
      "usage_limit_reached",
      "spending limit reached",
      "insufficient balance",
      "insufficient credits",
      "credit balance is too low",
      "credits exhausted"
    ]
  },
  "compaction": { "background": true }
}
```

发行配置 SHALL 沿用 Pi 对 `retry.enabled` 和 `thinkingDisplay` 的默认值，不声明 `compaction.remoteEnabled`。`insufficient_quota` 和 `quota exceeded` 由核心规则处理，不重复列入发行词表。

#### Scenario: 用户只改重试次数

- **WHEN** 用户仅设置 `{"retry":{"maxRetries":2}}`
- **THEN** 自动重试上限为 2，发行词表仍然生效；`429: 使用上限` 不会触发自动重试。

#### Scenario: 用户清空附加词表

- **WHEN** 用户设置 `{"retry":{"nonRetryableErrorPatterns":[]}}`
- **THEN** 附加词表为空，重试上限仍为 9；`429: insufficient_quota` 仍由核心规则阻止重试。

#### Scenario: 显式关闭一个终端选项

- **WHEN** 用户仅设置 `{"terminal":{"clearOnShrink":false}}`
- **THEN** 内容缩短时不清屏，`terminal.showTerminalProgress` 仍为 `true`。

### Requirement: 发行版提供默认包清单

发行版 SHALL 随 Pi 提供下列 `packages` 清单（其中的条目下称“发行包”），作为可选的用户级后备来源。只有在个人 `settings.json` 显式设置 `{"enableBuiltinPackages":true}` 时，清单条目 SHALL 参与自动安装、加载和更新；未设置或设为 `false` 时，Pi MUST NOT 仅因发行清单安装、加载或更新其中任何包。仅因包来自发行版，Pi MUST NOT 把该包声明写入用户 `packages`。参与解析的发行包 SHALL 沿用普通包的安装和离线策略。

```json
[
  {
    "source": "git:github.com/mattpocock/skills",
    "skillOverrides": { "grill-with-docs": { "disableModelInvocation": false } }
  },
  "npm:context-mode",
  "git:github.com/xz-dev/conventional-commits-skill",
  "git:github.com/xz-dev/bdd-skill",
  "git:github.com/xz-dev/pi-continuity",
  "git:github.com/xz-dev/downstream-fork-maintain-skill",
  "git:github.com/xz-dev/acceptance-test-driven-development-skill",
  "git:github.com/xz-dev/pi-notify",
  "git:github.com/xz-dev/pi-retry",
  "git:github.com/xz-dev/pi-continue-watchdog",
  "git:github.com/xz-dev/pi-reflect-watchdog",
  "git:github.com/championswimmer/pi-cache-graph",
  "npm:pi-cache-optimizer",
  "git:github.com/xz-dev/pi-double-confirm-interrupt",
  "git:github.com/DietrichGebert/ponytail",
  "git:github.com/nicobailon/pi-subagents",
  "git:github.com/nicobailon/pi-intercom",
  "git:github.com/xz-dev/pi-abort-command",
  "git:github.com/xz-dev/openai-api-pi-extension",
  "git:github.com/leanprover/skills",
  "npm:pi-web-access",
  "git:github.com/xz-dev/SuperAgents-skill",
  "git:github.com/xz-dev/pi-herdr-extension",
  "git:github.com/xz-dev/pi-llm-as-jev",
  "git:github.com/xz-dev/pi-hermes-skill-memory",
  "npm:@nicknisi/pi-session-name",
  "git:github.com/xz-dev/pi-end-conversation",
  "git:github.com/microsoft/TokenEconomizer",
  "git:github.com/xz-dev/pi-audit-todo",
  "git:github.com/xz-dev/pi-audit-ask"
]
```

#### Scenario: 新用户使用原生 MCP 且不加载 Caveman

- **WHEN** 新用户在个人设置中显式设置 `{"enableBuiltinPackages":true}`，没有显式包声明或禁用记录，且默认包已安装
- **THEN** 默认清单不引入 `npm:pi-mcp-adapter`；不包含 `npm:@caveman-ai/pi` 和 `git:github.com/JuliusBrussee/caveman`；`git:github.com/microsoft/TokenEconomizer` 只出现一次。

### Requirement: 相关分发插件首次启用时创建 TokenEconomizer 配置

当个人设置显式启用发行清单，且发行清单包含并启用 `git:github.com/microsoft/TokenEconomizer` 与 `git:github.com/xz-dev/openai-api-pi-extension` 时，Pi SHALL 为 TokenEconomizer 创建默认配置。

配置内容、路径解析、已有文件保护、提示与不创建的条件见下列场景。

#### Scenario: 首次启用时创建默认配置

- **WHEN** 上述条件成立，实际安装的 `openai-api-pi-extension/index.ts` 入口已就绪，且 `~/.tokeneconomizer/config.json` 不存在
- **THEN** Pi 创建其父目录与该文件，内容包含 `loopguard` 为 `nudge`、`microskills` 为 `envfacts`、`pi_extensions` 数组指向实际安装的入口路径；入口路径 SHALL 按当前 Pi agent/git 目录解析，不得写入打包的固定个人路径

#### Scenario: 已有配置不被覆盖

- **WHEN** `~/.tokeneconomizer/config.json` 已存在
- **THEN** 已有文件 MUST NOT 被覆盖；创建 MUST 排他处理并发，权限错误 MUST NOT 使 Pi 启动失败

#### Scenario: 新建成功后的提示

- **WHEN** 配置文件真正新建成功
- **THEN** 交互式运行 SHALL 提示一次 `TokenEconomizer 已配置：<实际配置路径>`；非交互模式 MUST NOT 输出该提示

#### Scenario: 条件不满足时不创建配置

- **WHEN** 未启用发行包、相关插件被禁用或入口未就绪
- **THEN** Pi MUST NOT 创建或写入配置

#### Scenario: 已有配置的用户升级

- **WHEN** 用户已在个人设置中显式设置 `{"enableBuiltinPackages":true}`，发行版新增一个用户未声明也未禁用的包，而用户已有自己的 `settings.json` 和其他包
- **THEN** 新包和用户原有包都参与解析；新包不会被追加到用户 `packages`。

### Requirement: 显式安装整条覆盖同身份的发行包

Pi SHALL 按现有包身份合并发行清单和用户清单：npm 按包名，不区分版本；Git 按仓库，不区分 ref 或等价的 SSH/HTTPS 地址。`pi install` SHALL 照常持久化用户声明，即使发行版已提供该包；该显式声明 MUST NOT 被 `enableBuiltinPackages` 屏蔽。发行清单参与解析时，显式声明 SHALL 整条取代同身份的发行声明，只加载一次，不继承发行条目的资源过滤或 `skillOverrides`。

#### Scenario: 用户接管带有 skillOverrides 的发行包

- **WHEN** 用户在个人设置中显式设置 `{"enableBuiltinPackages":true}` 后执行 `pi install git:github.com/mattpocock/skills`，此前只有发行版声明了这个包
- **THEN** 用户 `packages` 中出现该来源字符串，包只加载一次；发行版给 `grill-with-docs` 设置的 `disableModelInvocation: false` 不再应用。

### Requirement: 个人总开关默认停用发行包

个人 `settings.json` 的 `enableBuiltinPackages` SHALL 是布尔值，未设置时按 `false` 处理。只有个人 `settings.json` 中显式写入的 `true` 能启用发行清单；默认值、项目配置或发行模板中的取值 MUST NOT 启用它。未设置、设为 `false` 或移除该字段时，Pi MUST NOT 仅因发行清单自动安装、加载或更新任何包。该开关 MUST NOT 影响用户或项目显式包、Pi 的 `builtin:` 扩展、普通默认值或已有 `disabledPackages`；MUST NOT 因缺省、设为 `false` 或移除该字段而卸载或删除已有发行包缓存。Pi MUST NOT 根据 `disableBuiltinPackages` 启用或停用发行清单。

#### Scenario: 未显式启用时不使用发行包

- **WHEN** 个人 `settings.json` 没有 `enableBuiltinPackages` 字段，且用户和项目清单都没有显式声明发行清单中的包
- **THEN** Pi 不因发行清单安装、加载或更新这些包；已有发行包缓存保留，`builtin:` 扩展和普通发行默认值不受影响。

#### Scenario: 禁用发行包但继续使用自己的包

- **WHEN** 个人设置 `{"enableBuiltinPackages":false}`，用户清单显式声明一个发行包，且当前项目清单显式声明另一个发行包
- **THEN** 两个显式声明都按原有作用域规则参与解析；同身份的发行条目不参与解析，其他仅由发行清单提供的包不参与加载，原生 MCP 不被关闭。

#### Scenario: 显式启用发行清单时保留逐包禁用

- **WHEN** 用户将个人 `enableBuiltinPackages` 显式设为 `true`
- **THEN** Pi 启用发行清单，继续跳过 `disabledPackages` 中仍被禁用的发行包。

#### Scenario: 移除开关字段不启用发行清单

- **WHEN** 用户移除个人 `enableBuiltinPackages` 字段
- **THEN** Pi 按缺省 `false` 处理，不因发行清单安装、加载或更新发行包，已有发行包缓存不被删除。

### Requirement: 禁用与移除只屏蔽发行包来源

个人 `settings.json` 的 `disabledPackages` SHALL 是来源字符串数组，省略等同于 `[]`。发行清单仅在个人 `enableBuiltinPackages` 显式为 `true` 时参与解析；此时，对身份匹配的包，该列表 SHALL 排除发行版的整条声明，使它不因发行清单而加载、自动安装或更新。该列表 MUST NOT 屏蔽用户或项目的显式声明。

对发行包执行用户级 `pi remove` 时，Pi SHALL 按原行为卸载并移除已有的用户声明，同时把发行包的来源字符串记入 `disabledPackages`，同一身份只记一次。即使没有用户声明，也 SHALL 能移除仅由发行版提供的包。移除非发行包 MUST NOT 新增禁用记录。

#### Scenario: 手工禁用一条对象声明

- **WHEN** 用户设置 `{"enableBuiltinPackages":true,"disabledPackages":["git:github.com/mattpocock/skills"]}`，且没有显式声明这个包
- **THEN** 该发行包连同它的 `skillOverrides` 均不生效，不因发行清单重新安装；其他发行包不受影响。

#### Scenario: 移除仅由发行版提供的包

- **WHEN** 用户在个人设置中显式设置 `{"enableBuiltinPackages":true}` 后执行 `pi remove npm:context-mode`，该包只存在于发行清单
- **THEN** 移除成功，`disabledPackages` 包含 `npm:context-mode`；重启或发行版更换该包版本后，均不会因发行清单而重新安装。

#### Scenario: 移除自己也安装过的发行包

- **WHEN** 用户在个人设置中显式设置 `{"enableBuiltinPackages":true}` 后移除 `git:github.com/mattpocock/skills`，且用户清单显式声明过该仓库的某个 ref
- **THEN** 用户声明被删除，禁用列表只保留一条 `git:github.com/mattpocock/skills`；发行版的对象声明不会重新生效。

#### Scenario: 禁用后显式重装

- **WHEN** 用户在个人设置中显式设置 `{"enableBuiltinPackages":true}` 后再次安装已列入 `disabledPackages` 的包
- **THEN** 用户声明照常写入并生效，禁用记录保留；若用户随后手工删掉显式声明，仍不会回退到发行包。

#### Scenario: 移除普通用户包

- **WHEN** 用户移除一个没有列入发行清单的显式包
- **THEN** Pi 按原行为卸载并删除用户声明，`disabledPackages` 保持不变。
