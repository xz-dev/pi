## ADDED Requirements

### Requirement: 扩展工具链提供 node、npm、npx 与 corepack

独立 Pi SHALL 在现有扩展 Node 启动器目录中提供 `node`、`npm`、`npx` 和 `corepack`（Windows 为 `node.exe` 与对应 `.cmd`）。`npm` 与 `npx` SHALL 通过该 `node` 执行固定版本 `npm@12.2.3` 的真实 CLI；`corepack` SHALL 同样执行固定版本 `corepack@0.37.0`。实现 MUST 使用 `BUN_BE_BUN=1` 下编译二进制已有的 `x --bun`，不得另起一个包管理器或再查找系统 Node。

#### Scenario: 无系统 Node 时三个命令成功

- **WHEN** 扩展在没有系统 `node` 的 PATH 上执行 `node -e`、`npm --version` 和 `npx --no-install <本地小包>`
- **THEN** `node -e` 打印的 `process.versions.node` 主版本大于等于 24，`npm --version` 为 `12.2.3`，`npx` 运行该本地包并得到其版本输出。

#### Scenario: node --version 不是 Bun 自己的版本

- **WHEN** 扩展或子进程执行 `node --version` 或 `node -v`
- **THEN** 输出为 `v` 加 `process.versions.node`，主版本大于等于 24，而不是 Bun 的 `1.x` 版本号。

### Requirement: shim 满足 pi-fabric 的 Node 检测

工具链里的 `node` 进程 SHALL 报告 Node 24 或更新的 `process.versions.node`，并且 SHALL NOT 设置 `process.versions.bun`。`process.execPath` SHALL 仍是 Pi 二进制。扩展回调在 `process.execPath` 的文件名不是 `node` 时，SHALL 仍能在自己的 PATH 上找到名为 `node` 的可执行文件，从而使 pi-fabric 0.149.4 的默认 `agents.run`（`requireNode: true` 的 daemon）不必设置 `PI_FABRIC_NODE_BINARY`。

#### Scenario: daemon 不再因为看见 Bun 而反复执行 node

- **WHEN** 扩展通过工具链启动 pi-fabric 的 `dist/daemon/bootstrap.js`
- **THEN** 进程进入 daemon 自身的启动并失败在 daemon 的业务错误上，而不是因为找不到 Node 24+ 或因为 `process.versions.bun` 再次 `spawn("node")` 而停在 Node 缺失错误。
