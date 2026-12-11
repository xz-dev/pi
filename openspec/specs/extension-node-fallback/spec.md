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

对于有内置 Bun 且可以归属到未排除来源的调用，Pi SHALL 把私有工具链目录放在该扩展回调的 `PATH` 以及其子进程 `PATH` 的最前，使裸 `node`（Windows 包括 `node.exe`）解析到该目录。`extensionNodeToolchain` 为 `system` 或 `PI_EXTENSION_NODE_TOOLCHAIN=system` 时，Pi SHALL 改为把该目录追加到末尾，使已有的真实 Node 优先，仅在找不到 Node 时使用工具链。`PI_EXTENSION_NODE_TOOLCHAIN=off` SHALL 不注入。除 `auto` 对窗口内、stderr 命中 Bun 不兼容签名且标准输入可重放的失败（由 `extension-node-toolchain` 规定）外，Pi MUST NOT 因为真实 Node 或工具链返回非零、参数不支持或脚本抛错而换另一种运行时重试。Pi MUST NOT 改写显式的绝对或相对可执行路径。非独立宿主不得把自己的普通可执行文件当作嵌入式 Bun。

#### Scenario: 真实 Node 已存在

- **WHEN** 扩展运行 `node script.js`，子进程 PATH 中已有可执行的 Node，且 `extensionNodeToolchain` 为 `system` 或 `PI_EXTENSION_NODE_TOOLCHAIN=system`
- **THEN** 实际运行的是真实 Node；其退出码、输出和错误保持原样，即使脚本失败也不重试。

#### Scenario: 默认时工具链优先于真实 Node

- **WHEN** 扩展运行 `node script.js`，子进程 PATH 中已有可执行的 Node，且未选择 `system` 或 `off`
- **THEN** 首先运行的是工具链里的 `node`，而不是 PATH 里更靠后的真实 Node。若该次运行不是 `auto` 定义的快速签名失败，调用方得到的就是这一次的结果。

#### Scenario: 显式选择系统 Node

- **WHEN** `extensionNodeToolchain` 为 `system` 或进程环境 `PI_EXTENSION_NODE_TOOLCHAIN=system`，且 PATH 中已有可执行的 Node
- **THEN** 实际运行的是真实 Node；其退出码、输出和错误保持原样。PATH 中没有 Node 时，同一调用 SHALL 仍可落到工具链。

#### Scenario: 透明启动未改造的真实扩展

- **WHEN** 无外部 Node 的独立发行版加载未改造的 `pi-intercom@918f973`，无 broker 配置覆盖，排除列表为空
- **THEN** 扩展按其原有参数启动 broker，真实健康请求返回匹配请求 ID 的 `health_ok`；关停后观察到进程退出及其端点清理，而不只是 Pi 启动未报错。

#### Scenario: 宿主已预载且无法归属的调用

- **WHEN** 某个依赖已由宿主加载，Pi 无法确认其中一次 `node` 启动属于哪个插件或本地 MCP 服务
- **THEN** Pi SHALL 保留该调用的正常结果或错误，不猜测来源，不要求重新求值该模块以补做回退。若原调用找不到 `node`，保留该错误是预期行为。

#### Scenario: 插件指定可执行文件路径

- **WHEN** 插件执行 `/opt/node/bin/node`、`./bin/node` 或相应 Windows 路径
- **THEN** Pi 按原路径调用，不检查文件名来替换；若文件不存在，保留原错误。

### Requirement: 继承到本地子进程，不污染内置 shell

能够归属到未排除扩展或本地 MCP 服务的回调 SHALL 在执行期间看到工具链目录位于 `process.env.PATH` 最前（`system` 模式为末尾），其子进程启动及其继承环境的后代 SHALL 得到同一目录。回调返回的 Promise 结束前不得提前撤掉。已有的排除不得因多一层进程而失效。内置 Bash、PowerShell 与 `!` / `!!` SHALL 使用去掉该目录之后的环境。Pi MUST NOT 把工具链留在扩展回调之外的宿主 PATH 上，也 MUST NOT 改写 shell 命令文本或远程 MCP 服务的环境。

#### Scenario: 本地 MCP 服务通过辅助程序调用 Node

- **WHEN** 一个未排除的 stdio 服务先启动非 Node 的辅助程序，再由它从继承的 PATH 启动 `node`，机器没有真实 Node
- **THEN** 该进程可用工具链运行兼容的脚本并返回 MCP 工具结果；指定 `mcp:<server>` 排除它后，根进程和后代均不获得回退。

#### Scenario: 扩展在进程内查找 node

- **WHEN** 未排除的扩展在自己的回调里读取 `process.env.PATH` 并查找名为 `node` 的可执行文件，机器没有系统 Node
- **THEN** 查找 SHALL 成功，并且随后 `spawn("node")` 的子进程使用工具链。

#### Scenario: 内置工具和扩展并行运行

- **WHEN** 在同一台无 Node 的机器上，同时由插件调用 `node`，由 agent 的内置 Bash、PowerShell 或用户 `!` / `!!` shell 查询或执行 `node`
- **THEN** 插件可使用工具链，而内置命令执行路径及其后代与关闭本功能时一致，仍然找不到 Node。

#### Scenario: 远程 MCP 不受本地运行时影响

- **WHEN** Pi 调用通过 HTTP 连接的 MCP 服务
- **THEN** 不向远端发送兼容启动器、PATH 或 Bun 模式设置，其工具名和传输方式保持原样。

### Requirement: CommonJS 依赖可被同步 require

Pi SHALL 用同步的 Bun `onLoad` 求值归属到扩展的 CommonJS 模块。扩展在 ESM 里通过 `createRequire` 加载包名或绝对路径时，MUST NOT 因为加载器返回 Promise 而失败。

#### Scenario: createRequire 加载 CJS 包

- **WHEN** `"type": "module"` 的扩展用 `createRequire(import.meta.url)` 调用 `require("cjsdep")` 和 `require(<解析后的绝对路径>)`，而 `cjsdep` 是 `module.exports` 的 CommonJS 包
- **THEN** 两次调用都返回该包的导出，并且不抛出 `require() async module`。

### Requirement: .js 入口的 node_modules 与 .ts 入口一样归属

Pi SHALL 在加载扩展模块之前把该入口路径记为已归属导入者。该入口的 `node_modules` 依赖，无论入口是 `.js` 还是 `.ts`，在加载时和稍后在已归属回调里执行时，都 SHALL 使用同一套 `child_process` 替换。

#### Scenario: .js 与 .ts 入口的五类探测

- **WHEN** 扩展入口分别是 `.js` 和 `.ts`，并在加载时以及注册工具的执行函数里探测直接 `spawnSync("node")`、直接 `spawn("node")`、静态 CJS 依赖、静态 ESM 依赖和动态 `import()` 的 ESM 依赖，机器没有系统 Node
- **THEN** 十次探测都通过工具链运行 `node`，输出表明子进程是该 shim。
