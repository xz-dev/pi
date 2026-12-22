# extension-node-toolchain Specification

## Purpose

让扩展及其子进程在没有系统 Node 的环境中也能使用 `node`、`npm`、`npx` 与 `corepack`，并让 pi-fabric 等依赖 Node 的扩展正确识别运行时；`auto` 模式只在捆绑运行时出现已知不兼容时才改用系统工具链，回退前还原会改动项目树的写入。

## Requirements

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

### Requirement: auto 模式只在 Bun 不兼容时改用系统工具链

`extensionNodeToolchain` SHALL 为 `auto`、`bundled`、`system` 或 `off`，默认 MUST 为 `auto`。`PI_EXTENSION_NODE_TOOLCHAIN` SHALL 接受同样的四个值并覆盖设置。`/settings` SHALL 用固定列表选择该值。`auto` SHALL 在捆绑 Bun 上运行命令，并且 SHALL 仅当以下全部成立时用系统工具链重跑：shim 目录之外存在真实 `node`；标准输入可重放；进程在 3000 ms 内以非零状态退出；stderr 含实现里唯一的 Bun 不兼容签名列表中的一条。任一不成立时 MUST 返回 Bun 的退出码，并且 MUST NOT 重跑。没有系统 `node` 时 `auto` MUST 与 `bundled` 行为相同。重跑的 stdout 与 stderr MUST 只来自系统那一次。调试记录 MUST NOT 写入该命令的 stdout 或 stderr。

#### Scenario: 带签名的快速失败透明改跑系统 Node

- **WHEN** 系统 PATH 上有真实 `node`，扩展执行的脚本在 Bun shim 下向 stderr 打印一条已知签名并在窗口内以非零退出
- **THEN** 调用方看到的输出只来自系统 Node 的那一次运行，退出码是系统 Node 的退出码

#### Scenario: 普通非零退出不重跑

- **WHEN** 脚本在窗口内以状态 1 退出，且 stderr 不含签名列表中的任何一条
- **THEN** 调用方得到该次 Bun 运行的输出和退出码，系统 Node 没有执行该脚本

#### Scenario: 没有系统 Node 时与 bundled 相同

- **WHEN** PATH 上除 shim 目录外没有 `node`，脚本在 Bun 下以一条签名失败
- **THEN** 调用方得到 Bun 的输出和退出码

### Requirement: 会改项目树的 npm 命令在回退前还原整目录快照

在 `auto` 模式下，会改变 `node_modules`、`package.json` 或锁文件的 `npm`、`npx` 与 `corepack` 命令 SHALL 在 Bun 执行前为这些路径做整目录快照。快照 MUST 保留符号链接、文件权限和时间戳，并 MUST 放在与项目同一文件系统的临时目录。回退发生时 MUST 先把项目恢复成快照（删掉 Bun 新建的文件，恢复被删或被改的文件，包括 `node_modules` 内的手工修改），再执行系统工具链。不回退时 MUST 删除快照并保留 Bun 的写入。非写时复制且体积超过上限的树 MUST 跳过快照并关闭这一次的回退，同时记录原因。进程崩溃留下的快照目录 MUST 在下次工具链启动时被删除。

#### Scenario: Bun 部分写入后的回退与干净的系统运行一致

- **WHEN** 一次会改树的 `npm` 命令在 Bun 下写入了 `node_modules`、删掉了其中的手工修改、以签名失败，并且系统上有可用的 `npm`
- **THEN** 回退前项目树回到快照，系统 `npm` 的结果与在原始树上直接运行同一个系统 `npm` 的结果一致，命令输出不含 Bun 的 stderr

#### Scenario: 没有签名时保留 Bun 的写入

- **WHEN** 一次会改树的 `npm` 命令在 Bun 下改了 `node_modules` 并以不含签名的非零状态退出
- **THEN** Bun 新建的文件仍在，系统 `npm` 没有运行，快照目录已被删除
