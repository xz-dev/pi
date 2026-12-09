# extension-node-fallback Specification

## Purpose

让用户在没有外部 Node 的机器上使用独立 Pi 加载的扩展和本地 MCP 服务。允许这些来源及其子进程使用内嵌 Bun，同时让用户按来源关闭回退，不改变 agent 在项目 shell 中看到的运行时。

## Requirements

### Requirement: 按来源选择回退

Pi SHALL 用一个列表 `extensionNodeFallbackExclude` 决定哪些来源不参与回退。基础默认值 SHALL 是 `["*"]`，`xz-dev` 发行配置 SHALL 是 `[]`；用户显式设置的列表替换发行默认值，不做拼接。`*` 出现在任意位置都表示全部排除；插件按 Pi 的包身份匹配，不按工具显示名、版本或提交匹配。`mcp:<server>` 指一个配置或注册的 MCP 服务，沿用 Pi 对服务名称的等价规则；`mcp:*` 指全部 MCP 服务，不排除其他插件。除这两个通配形式外不解释 glob。

#### Scenario: 用户不需要逐个配置新安装的扩展
- **WHEN** 用户在 `xz-dev` 独立版安装新扩展，且未覆盖发行默认列表
- **THEN** 新扩展自动适用回退规则；用户改设 `["*"]` 后，后续会话的扩展和 MCP 都不再回退。

#### Scenario: 从 Pi 之外准备的本地插件启动子进程
- **WHEN** 插件及其 JS 依赖已在 Pi 之外安装或解包到本地目录，用户用独立 Pi 正常加载它，机器没有外部 Node，插件未被排除且其启动调用可归属
- **THEN** 插件启动兼容的 `node script.js` 子进程时 SHALL 使用内嵌 Bun，无需重装或登记原安装器；Pi MUST NOT 为提供该回退而改动插件清单、锁文件或已安装依赖。同一会话的内置 Bash 仍按原行为找不到 `node`。

#### Scenario: 排除一个插件但不排除相邻插件
- **WHEN** 设置包含 `git:github.com/nicobailon/pi-intercom`，且同一会话另有一个 npm 扩展
- **THEN** 不论该 Git 源固定在哪个提交，`pi-intercom` 均使用原始启动行为；另一个扩展不因它被排除。

#### Scenario: 排除一个或全部 MCP 服务
- **WHEN** `docs-search` 与 `index` 都是本地服务，设置仅包含 `mcp:docs-search`
- **THEN** `docs-search` 不回退，`index` 仍可回退；换成 `mcp:*` 后两个服务都不回退，普通扩展仍可回退。一个服务的所有工具共用该服务设置。

### Requirement: 真实 Node 优先，仅为裸命令回退

对于有内置 Bun 且可以归属到未排除来源的调用，Pi SHALL 保留裸 `node`（Windows 包括 `node.exe`）的正常命令解析；仅在该子进程原本无法从有效 PATH 找到 Node 时才回退。Pi MUST NOT 因为真实 Node 返回非零、参数不支持或脚本抛错而换 Bun 重试。Pi MUST NOT 改写显式的绝对或相对可执行路径，即使它指向不存在的 Node。非独立宿主不得把自己的普通可执行文件当作嵌入式 Bun。

#### Scenario: 真实 Node 已存在
- **WHEN** 扩展运行 `node script.js`，子进程 PATH 中已有可执行的 Node
- **THEN** 实际运行的是真实 Node；其退出码、输出和错误保持原样，即使脚本失败也不重试。

#### Scenario: 透明启动未改造的真实扩展
- **WHEN** 无外部 Node 的独立发行版加载未改造的 `pi-intercom@918f973`，无 broker 配置覆盖，排除列表为空
- **THEN** 扩展按其原有参数启动 broker，真实健康请求返回匹配请求 ID 的 `health_ok`；关停后观察到进程退出及其端点清理，而不只是 Pi 启动未报错。

#### Scenario: 宿主已预载且无法归属的调用
- **WHEN** 某个依赖已由宿主加载，Pi 无法确认其中一次 `node` 启动属于哪个插件或本地 MCP 服务
- **THEN** Pi SHALL 保留该调用的正常结果或错误，不猜测来源，不要求重新求值该模块以补做回退。若原调用找不到 `node`，保留该错误是首版的预期行为。

#### Scenario: 插件指定可执行文件路径
- **WHEN** 插件执行 `/opt/node/bin/node`、`./bin/node` 或相应 Windows 路径
- **THEN** Pi 按原路径调用，不检查文件名来替换；若文件不存在，保留原错误。

### Requirement: 继承到本地子进程，不污染内置 shell

能够归属到未排除扩展或本地 MCP 服务的子进程启动及其继承环境的后代 SHALL 得到同一回退能力，包括经辅助程序或 shell 间接启动的裸 `node`。已有的排除不得因多一层进程而失效；在 Pi 知道服务名的 MCP 启动边界，还须应用该服务的排除规则。Pi MUST NOT 修改宿主全局 PATH 或全局设置 `BUN_BE_BUN`，也 MUST NOT 改写 shell 命令文本或远程 MCP 服务的环境。

#### Scenario: 本地 MCP 服务通过辅助程序调用 Node
- **WHEN** 一个未排除的 stdio 服务先启动非 Node 的辅助程序，再由它从继承的 PATH 启动 `node`，机器没有真实 Node
- **THEN** 该进程可用内置 Bun 运行兼容的脚本并返回 MCP 工具结果；指定 `mcp:<server>` 排除它后，根进程和后代均不获得回退。

#### Scenario: 内置工具和扩展并行运行
- **WHEN** 在同一台无 Node 的机器上，同时由插件调用 `node`，由 agent 的内置 Bash、PowerShell 或用户 `!` / `!!` shell 查询或执行 `node`
- **THEN** 插件可回退，而内置命令执行路径及其后代与关闭本功能时一致，仍然找不到 Node；包裹或委托同一内置 shell 工具也不能取消这项隔离。

#### Scenario: 远程 MCP 不受本地运行时影响
- **WHEN** Pi 调用通过 HTTP 连接的 MCP 服务
- **THEN** 不向远端发送兼容启动器、PATH 或 Bun 模式设置，其工具名和传输方式保持原样。
