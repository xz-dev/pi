## Why

独立 Pi 可以加载用户已有的扩展，但即使 JS 依赖已由 npm、pnpm 或用户在本地准备妥当，扩展在没有外部 Node 的机器上启动 `node` 子进程时仍可能失败。本变更解决运行时的命令查找，不要求用户用 Pi 的 Bun 重新安装插件，也不把 Pi 全局伪装成 Node。

## What Changes

- 对可以归属到扩展或本地 MCP 服务的裸 `node` 调用，真实 Node 优先；找不到时才使用随 Pi 嵌入的 Bun。不要求插件改用新 API，不按安装器筛选，不改动插件清单、锁文件或已安装依赖。
- 首版不追溯宿主已预载且无法归属的调用。这些调用保留原结果或原错误，不为覆盖它们改写宿主模块缓存。
- 增加一个设置 `extensionNodeFallbackExclude`：基础值 `["*"]` 表示关闭；`xz-dev` 发行配置为 `[]` 表示允许全部适用来源。支持按插件包身份、单个 MCP 服务 `mcp:<server>` 或全部 MCP `mcp:*` 排除。
- 规则延伸至插件和本地 MCP 的子进程；agent 自带的命令执行工具（包括 Bash、PowerShell 及交互 `!` / `!!` shell）始终使用原环境，不受名单控制。显式可执行路径原样运行；不向远程 MCP 注入任何内容。
- 用未改造的真实插件验证透明启动；不把“手工配置可用”“退出码为零”或“跳过默认插件的双包门禁通过”当成透明回退的证据。

## Capabilities

### New Capabilities

- `extension-node-fallback`：扩展与本地 MCP 调用 Node 时的运行时选择、排除规则、进程边界及可观察行为。

### Modified Capabilities

## Impact

涉及 coding-agent 的扩展加载、进程启动、设置及 schema，本地 MCP stdio 启动、独立二进制打包与验收。不是修改 `pi update`、重命名 MCP 工具、引入完整 Node 发行版，也不改变外部包的安装清单或用户的 shell 配置。
