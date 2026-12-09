## Context

依据产品提交 `051132b5`。`packages/coding-agent/src/core/extensions/loader.ts` 用 jiti 加载插件；`pi.exec` 走 Pi 的执行接口，但插件可以直接导入 `child_process`。`pi-intercom@918f973` 就是这样启动 broker 的：`broker/spawn.ts` 默认运行 `node --import <tsx-loader> <broker.ts>`，不经过 `pi.exec`。在无 Node 的发布门禁中，裸 `update --extensions` 安装默认插件后，RPC 重载在这一步退出。Linux 隔离原型已验证：官方插件保持原始 `node --import … broker.ts` 参数时可完成握手、RPC 和退出；同时内置 Bash 仍找不到 Node。`research.md` 记录了成立条件及预载反例。这是原型证据，尚不是产品或跨平台验收。

与现有工作分开：双包验收只验证显式安装的包；`fix-bun-native-sdk-import` 处理 JS 模块解析，不解决可执行文件查找。此变更不修改二者的目的。

## Goals / Non-Goals

**Goals:** 对已由其他包管理器安装或从本地目录提供、能由 Pi 正常加载的插件，同样按运行时来源决定是否回退。一个排除列表覆盖已安装和未来插件、本地 MCP 服务及其继承环境的后代；真实 Node、内置 shell 和显式路径保持原行为。

**Non-Goals:** 不做全系统 Node alias，不安装 Node/npm/npx，不仿真完整 Node CLI/ABI，不修改插件配置或按插件名维护 argv 翻译表。不解析任意 shell 源码，不绕过子进程主动清空环境或写死路径的选择。不追溯宿主预载模块，不改写共享缓存；不扫描系统 npm 包，也不根据 `bun.lock` 或目录布局判断插件是否可以使用内置 Bun。

## Decisions

1. **只用一个列表，按启动来源而不是工具文案匹配。** `extensionNodeFallbackExclude` 基础 `['*']`，独立 `xz-dev` 配置 `[]`。沿用个人设置的显式覆盖，不要求改写现有 settings 文件。npm/Git/本地包复用 `DefaultPackageManager.getPackageIdentity()` 的身份规则；一个包有多个入口时都归该包。`mcp:<配置或注册名>`、`mcp:*` 是这个设置的新语法，不是工具名或传输 URL。`packages/mcp/src/naming.ts` 和 `docs/mcp.md` 定义了工具名 `mcp__<server>__<tool>` 和服务名中 `-`/`_` 的等价关系；按已有服务身份比较，不从生成或截断的工具名反推。`*` 优先于其他项，`mcp:*` 不影响普通插件。无来源证据不猜插件或服务名；第三方自行管理、未注册到 Pi 的 MCP 子进程只能继承其所属插件策略。
2. **在子进程边界提供回退，不在宿主环境里开关 PATH。** 候选机制是在允许的子进程有效 PATH **末尾**加入 Pi 自有、不可被其他用户写入的 `node` 启动器目录，解析父子不同 PATH 时以本次启动的环境为准。启动器仅为运行脚本的那次内嵌可执行文件调用设置 `BUN_BE_BUN=1`，不可让该标记把以后启动的普通 `pi` 意外变成 Bun。已有真 Node 无需尝试回退；调用指定路径时由操作系统照原样处理。不改 cwd、argv、stdio、退出码、信号或取消归属；不用依赖外部 Node 的脚本当作启动器。Windows 须验证原生可执行文件查找与参数保真，不能假设 POSIX 脚本可代替 `node.exe`。
3. **两类入口，不给内置工具传兼容环境。** 本地 MCP 运行时已知道服务名，`packages/mcp/src/transports/stdio.ts` 提供带 `env` 的 spawn 接口，coding-agent 的 MCP runtime 还要保留现有进程所有权。插件分支以 Pi 发现的入口及包身份为起点，在加载或调用可归属时提供回退；跨插件事件按执行的回调归属判定，不能简单继承事件发送者。既覆盖插件直接或经依赖调用的 `child_process` / `node:child_process`，也覆盖 Pi 提供的 `exec`。宿主已预载且无法归属的路径按原样执行，不为它扫描安装树或重建模块缓存。不能只改 `pi.exec`，也不能临时改全局再恢复。进入有服务身份的 MCP 边界时，合并父来源排除和 MCP 排除；若上层已携带 Pi 的回退目录，下层被排除须仅移除 Pi 自己的注入。Bash、PowerShell、`!` / `!!` 以及经其他工具委托到它们的执行，应取原始环境；按真正的内置执行入口判别，不按一个插件自称的工具名判别。
4. **以实际用户环境验收。** 在无外部 Node 的正式候选中，使用一个不经 Pi 安装、已备好依赖的本地插件，并保留原版 `pi-intercom@918f973` 的真实检查：无 `brokerCommand` / `brokerArgs` 覆盖、无假 Node、保持原始 argv，验证握手、RPC、退出清理及内置 shell 隔离。两者分别验证安装来源无关和真实 broker 可用；二者都不是单凭 Linux 原型或安装命令成功即可勾选的产品验收。不把无法归属的预载反例列为发布门槛，仍须保留原错误，不得吞错或放宽硬排除。
5. **复用边界。** 同仓 Pi Durable 的 `packages/durable/src/tools/bash.ts` 服务于 agent 工具，不是 coding-agent 的扩展加载器。已安装 `context-mode@2.2.7` 的 `nodeLaunch` 展示了用当前可执行文件与子进程级 `BUN_BE_BUN` 回退；它仅覆盖自己发起的调用。两者都不能直接解决未改造插件的拦截；不引入新的包管理器、沙箱或每插件独立进程来实现首版。

## Risks / Trade-offs

- **加载边界并非天然隔离。** 共享模块缓存、延迟导入、同步启动、显式 `env`、同一依赖用于两个不同插件，都可能造成漏替换或串用名单。用并行正反例验证；禁止通过全局补丁把这些情况伪装成已支持。
- **进程树与平台差异。** helper 脱离父进程时仍需要可用的启动器；不得在会话结束时提前删除正在使用的文件，也不能把它遗留在用户 PATH。验证 Unix 和 Windows 的生命周期与可执行文件查找。
- **Bun 不是完整 Node。** 不支持的 Node loader、原生模块或启动参数应报真实错误；用户可排除该包。验收必须同时覆盖有真实 Node、无 Node 及进程退出，不能只看版本输出。
- **回滚。** 用户设置 `["*"]` 在后续会话禁用；发行侧可将同一默认值恢复成 `["*"]`。不迁移项目文件、不修改 `bun.lock`，也不把宿主 PATH 写到持久配置。
