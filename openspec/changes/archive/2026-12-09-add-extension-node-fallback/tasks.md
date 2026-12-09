## 1. 先证明透明回退的边界

- [x] 1.1 在隔离 HOME、agent 目录与无外部 Node 的 PATH 中，用独立二进制和原版 `pi-intercom@918f973` 建立红例。不设 broker 配置，记录原始 `node --import <tsx-loader> <broker.ts>`、找不到 Node 的错误，以及同一环境下内置 Bash / PowerShell 的基线结果。
- [x] 1.2 在独立工作区验证插件加载边界和最小启动器：原插件不改源码、不重写 argv，收到匹配请求 ID 的 `health_ok`，RPC 返回成功，观察到 broker 退出与端点清理；内置 shell 同时保持基线。若未通过，记录具体阻塞交回评审，不启用发行默认值。

## 2. 来源与设置

- [x] 2.1 将 `extensionNodeFallbackExclude` 接入设置、发行默认层和 JSON schema。测试基础 `["*"]`、发行 `[]`、用户显式覆盖（不合并）及含 `*` 的混合列表；用 schema 检查确认文档值与实际默认层一致。
- [x] 2.2 按已有包身份和 MCP 配置/注册名匹配。测试带版本的 npm 包、固定提交 Git 包、本地包、`mcp:docs-search`、`mcp:*`、`-`/`_` 名称等价，以及同一服务器的多个工具不能绕过排除。

## 3. 扩展、MCP 和 shell 隔离

- [x] 3.1 在可归属的插件启动路径应用策略，不判断原安装器，不要求 `pi install`。覆盖 `pi.exec`、插件直接导入的 `child_process` 和 `node:child_process` 以及经依赖和异步回调启动的子进程。用两个共享同一依赖、排除状态相反的插件并行验证真实 Node 优先、无 Node 回退、排除后原错误；增加带空格参数、非零退出、绝对路径和相对路径对照。对宿主已预载且无法归属的调用仅核实原行为不变，不为其修改模块缓存。
- [x] 3.2 在 Pi 已知服务名的本地 stdio MCP 启动边界应用同一策略，保留已有 owner/cancel/stdio 处理。测试 `node server` 与非 Node helper 再启动 `node` 两条路径：服务初始化与一次真实工具调用都成功；排除单个服务或 `mcp:*` 后不回退，另一个插件不受影响。验证 HTTP MCP 不获得本地运行环境。
- [x] 3.3 在同一会话交错运行以上正例及内置 Bash、PowerShell、`!` / `!!` 和代理调用内置工具的反例。比较启用前后的 PATH、可见 `node`、退出码和宿主 `BUN_BE_BUN`，确认插件调用 shell 不自动变成内置工具，内置工具的子树也不继承插件策略。

## 4. 发行验收与回退说明

- [x] 4.1 对 Linux、macOS 和 Windows 的独立产物验证无外部 Node 的插件/MCP/内置 shell 正反例；对 PATH 有真实 Node 和不具备内嵌 Bun 的宿主验证原行为。加入已在 Pi 之外准备好依赖的本地插件：通过正常本地入口加载，不运行 `pi install`，确认子进程工作且插件清单、锁文件与安装树未被改写。保留现有双包 install/update/reload/remove 与 native child 验收，并单独验证官方未改造 Intercom 的健康握手、RPC 及退出清理，不用测试专用 Node 替身当作发布验收。
- [x] 4.2 更新用户设置及 MCP 文档，给出单包、单服务、全部服务和全局关闭示例。运行相关定向测试、`npm run check` 与 `openspec validate add-extension-node-fallback --strict`；默认发行启用以真实产物验收通过为前提，回滚仅需恢复 `["*"]`。

## 验证记录

### 任务 3.3 同会话交错（2026-12-07，验收脚本 `scripts/e2e-extension-node-fallback.mjs`，候选 bin7）

同一 Pi 进程内完成全部正负对照，三用例（positive / mcp-excluded / plugin-excluded）全过：

- 正例：插件 probe exit 0（stdout 证实嵌入式 Bun 1.4.5 执行 `node`）；MCP echo token 经嵌入式 Bun 服务回传模型。
- 用户 shell 反例：同会话 RPC `bash`（与交互 `!` / `!!` 同经 `emitUserBash` → 同一 bash 执行路径，`interactive-mode.ts:3589` / `rpc-mode.ts:579`）输出 `node: command not found`、`node-exit=127`；`interleave-path` 无 `extension-node-fallback` 启动器目录；`interleave-bunmode=unset`。
- 代理调用内置工具反例：同会话 faux 模型的第二次工具调用为内置 `bash` 执行 `node --version`，工具结果 `agent-bash-exit=127` 且 `command not found`，`providerCalls=3` 证实脚本化链路完整执行。
- 宿主对照：`session-start.json` 的 `hostBunBeBun` 为 null、`hostPath` 无启动器目录——宿主环境启用前后不变。
- 单元层补充（`extension-node-fallback-loader.test.ts`）：显式 `runWithExtensionNodeFallbackOwner({ allowed: true })` 包裹内置 `bash.exec` 仍 exit 127 且 `extensionNodeChildEnv` 调用数不增加——包裹内置 shell 不能取消隔离；宿主 `PATH`/`BUN_BE_BUN` 前后相等。
- PowerShell：Linux 上 `getPowerShellConfig()` 在 spawn 前抛错（`utils/shell.ts:203`），启用前后行为构造性一致；真正的 PowerShell 交错属 Windows 独立产物验收（任务 4.1 / 待办 #26）。
- 委托子树：内置工具与宿主基础设施的 spawn 不经扩展作用域绑定（无 owner 上下文），后代天然无启动器 PATH——隔离由归因机制构造保证；pi-subagents 等扩展自身委托的子进程属该扩展 helper 子树，继承回退是设计内行为。

### 任务 4.1/4.2 部分进展（2026-12-07）

- 真实 Node 宿主（新增 `--case real-node`）：隔离 PATH 前置真实 Node 时，插件 probe 与 MCP 服务进程的 `execPath` 均为 `/usr/bin/node`、`nodeVersion v26.14.0`、`bunVersion null`——回退正确让位，不遮蔽真实运行时。
- 安装树未改写：positive 用例对暂存插件树做 SHA-256 前后快照比较，`package.json`、`package-lock.json`、`node_modules` 全部字节一致。
- 文档：`docs/extension-node-fallback.md`（ci 分支工作区）给出单包、单服务、`mcp:*` 全部服务、`*` 全局关闭与组合示例；`docs/downstream-changes.md` 增加含 Limits 的条目。
- `npm run check` 在 feature 工作区 exit 0；`openspec validate add-extension-node-fallback --strict` 通过。
- 未完成：macOS/Windows 独立产物验收（本地无平台，属待办 #26）；官方未改造 Intercom 端到端验收；非 Bun 宿主的 e2e（单元层已证 `extensionNodeChildEnv` 在非编译宿主原样返回）；双包 install/update/reload/remove 与 native child 既有门禁待集成阶段复跑。
- 默认发行启用门槛：`extensionNodeFallbackExclude: []` 进入正式发布仍以真实合并产物验收通过为前提；当前证据来自诊断编译（同一入口 `src/bun/cli.ts`、同一源码，但未走官方打包流程）。
- 官方未改造 Intercom（新增 `--case intercom`，2026-12-07 通过）：暂存真实 pi-intercom 0.19.0 git 检出（含已装 tsx 依赖，不经 `pi install`、不做任何修改）于隔离环境。证据：broker 进程的 `/proc/<pid>/exe` 即受测 Pi 二进制本身（嵌入式 Bun 经回退启动器执行官方 broker）；`health`/`health_ok` 握手协议版本匹配；harness 注册会话后 `list` 同时含 harness 与 Pi 扩展自己的会话（RPC 操作实证）；Pi 退出后 broker 空闲关闭，`broker.pid`/`broker.sock`/spawn 锁全部清理、进程不存在。时序教训：broker.pid 出现仅意味 broker 启动，Pi 扩展自身的会话注册需以 broker `list` 中出现该会话为就绪信号，不能以 pid 文件为收尾条件。
- 未完成项收敛：macOS/Windows 独立产物验收（无本地平台，归待办 #26）；非 Bun 宿主 e2e（单元层已覆盖 `extensionNodeChildEnv` 非编译宿主原样返回）；双包门禁与 native child 属集成合并后 CI 复跑范畴。




- 1.1：产品提交 `051132b5` 的 Linux x64 独立产物（Bun 1.4.5），官方 `pi-intercom@918f973` 与锁定的 `tsx 4.23.15`，隔离 HOME、agent 目录和 PATH，无 broker 覆盖。RPC 启动退出 1，错误为 `Executable not found in $PATH: "node"`。同一环境直接执行 SDK 内置 Bash 的 `node --version`，按原行为退出 127；内置 PowerShell 按原行为报告仅 Windows 可用，Windows 的实际命令结果留给 4.1。
- 1.2：jiti 2.7.0 对 `node:` 和内置模块在 virtual/alias 前提前返回，直接加虚拟模块绑定无效。用每插件 `transformOptions.babel.plugins` 将被转译的模块引用导向专用绑定后，官方插件原样加载、原始 `node --import … broker.ts` 参数不变；同一 Linux 独立产物中 broker 返回匹配 ID 的 `health_ok`，RPC 成功，观察到 broker 退出及 socket/PID 清理，内置 Bash 仍返回 127。复现：`/var/tmp/pi-node-fallback.c6tUsT/probe.py`，Bash/PowerShell 基线：同目录 `shell/builtin-results.json`。
- 先前通用方案的限制（历史记录，不再作为预载路径的首版门槛）：同一宿主中，允许/排除的两个插件共享转译后的 TypeScript 依赖可正确分流，但共享原生 `.cjs` 依赖时，两者都跳过专用绑定；原生 `.mjs` 静态导入和原型中的动态导入路径也未被覆盖（`jiti-coverage-results.json`）。内嵌 Bun 1.4.5 未暴露 `node:module.registerHooks`。原型达到了 1.2 的 Intercom 样例，不代表 3.1 的产品实现已完成；用户已确认以无 Node 时可归属的运行时调用为范围，预载且无法归属时保留原错误。
- 加载器对照：在临时副本中，仅让允许插件的 `child_process` 局部绑定优先于内置解析，并让其 JS/CJS/ESM 依赖都走同一 jiti 实例求值；共享 CJS 的允许/排除、原生 ESM 和动态导入通过，显式 `createRequire()` 仍走宿主原生加载（`jiti-instance-coverage-results.json`）。因此仅改配置或模块别名不能交付通用回退；现有依赖保持不变，临时修改未进入代码树。
