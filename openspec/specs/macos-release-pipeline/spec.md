# macos-release-pipeline Specification

## Purpose
在不放宽其余目标发布验收和更新信任要求的前提下，让下游 darwin 发版不再依赖 macOS runner 分配：darwin 目标在 Linux 上交叉打包并以结构校验为准，验收记录如实标明原生 macOS 检查未运行，原生 macOS 冒烟和自更新保留为按需手动验证。

## Requirements

### Requirement: 发布产物必须与原生验收证据一致

发布流程 SHALL 校验各目标的验收记录与最终 ZIP 内可执行文件身份一致，并在原有 GitHub 签证之后、公开发布之前，对同一份候选的非 darwin 目标执行原生自更新验证。发布流程 SHALL 保留现有权限边界、目标集合和拒绝篡改或无效证明的检查。对上一个公开版本已有 ZIP 的目标，获取不到该 ZIP 不算自更新验证通过。

#### Scenario: 验收产物或更新证据不可用
- **WHEN** 任一目标的验收记录缺失、最终 ZIP 内的可执行文件摘要与验收证据不一致、签证验证失败，或非 darwin 目标的签证后原生自更新未通过
- **THEN** 不发布该候选，也不将其设为 Latest。

### Requirement: darwin 目标在 Linux 上交叉打包

正式发布 SHALL 在 `ubuntu-24.04` Linux runner 上交叉编译并打包 `darwin-arm64`、`darwin-x64-baseline` 和 `darwin-x64-modern`，SHALL NOT 在正式发布流程中为 darwin 目标申请 macOS runner。交叉编译工具链 SHALL 固定版本：zig 0.15.2，cargo-zigbuild 0.25.1 并校验其发布包 sha256。launcher 与 procward 的 macOS 部署目标 SHALL 保持 arm64 11.0、x64 10.12；`session-lock.node` 的 macOS 部署目标 SHALL 为 13.5。arm64 Mach-O SHALL 保留链接器生成的 ad-hoc 签名（CodeDirectory flags 含 `CS_ADHOC`），不得用会改写签名 flags 或在签名后留下填充的重新签名工具处理。

#### Scenario: 正式发布 darwin 目标
- **WHEN** 正式发布流程构建三个 darwin 目标
- **THEN** 它们在 Linux runner 上完成构建和打包，没有任何强制 job 运行在 macOS runner 上。

### Requirement: darwin 交叉打包以结构校验为准

darwin 目标在 Linux 打包后 SHALL 通过结构校验，至少包括：launcher、procward、`session-lock.node` 和剪贴板 helper 的 Mach-O 架构与目标一致；部署目标为 launcher/procward arm64 11.0、x64 10.12，`session-lock.node` 13.5；只链接允许的系统库；arm64 的 `LC_CODE_SIGNATURE` 存在、结束于文件末尾且每个 SHA-256 页哈希匹配；内置 `node` 与固定的官方 Node.js 发布包中的二进制逐字节一致（未 strip、未重新签名）；剪贴板 helper 与仓库中提交的 prebuild 逐字节一致；`system-node` ZIP 中可执行文件和原生文件的 Unix 权限为 0755、不含 Node.js 二进制，且在 Linux 上以空 `PATH` 运行 `/bin/sh` launcher 时退出码为 127。任一结构校验失败 SHALL 使该 darwin 构建 job 失败。

#### Scenario: 结构校验失败
- **WHEN** darwin 候选的架构、部署目标、arm64 签名、官方 node 一致性、剪贴板 prebuild 或 system-node 权限/退出码任一不符合
- **THEN** 该 darwin 构建 job 失败，不产生可用于发布的记录。

### Requirement: darwin 验收如实记录为未运行

darwin 目标在 `binary-acceptance.json` 中 SHALL 记录为 `status: "not_run"`、`reason: "cross_packaged_on_linux"`，并包含 `packager`（Linux 打包机，`os: "Linux"`）和 `structuralChecks`。该记录 SHALL NOT 写成 `passed`，SHALL NOT 包含 `runner.os: "macOS"`，也 SHALL NOT 携带原生运行时证据（commands、TUI、clipboard、timings）。聚合与发布校验 SHALL 只对 darwin 目标接受这种 `not_run` 记录，并校验其结构校验结果；其余 11 个目标（linux-*、windows-*、freebsd-*）SHALL 继续要求原生验收通过，保留原有命令、TUI、剪贴板、进程所有权和后续命令的时间门槛。`binary-acceptance.json` SHALL 继续作为签证 subject。

#### Scenario: darwin 记录声称通过或冒充 macOS
- **WHEN** darwin 记录的 `status` 不是 `not_run`、reason 不是 `cross_packaged_on_linux`、携带 macOS runner 信息，或结构校验结果缺失
- **THEN** 验收聚合失败，不发布该候选。

#### Scenario: 非 darwin 目标记录为未运行
- **WHEN** 任一 linux、windows 或 freebsd 目标的记录为 `not_run` 或缺少原生通过证据
- **THEN** 验收聚合失败，不发布该候选。

### Requirement: 首次启动分阶段验收

捆绑 Node 的原生冒烟 SHALL 在空缓存中执行首次 `--version`，记录总耗时、启动器原始计时、解压耗时和其余耗时。解压耗时 SHALL 取应用与运行时解压区间的并集，不重复计算重叠时间或 `.ready` 写入。其余耗时 SHALL 等于总耗时减去解压耗时。执行端和聚合端 SHALL 分别核验这两项，不以总耗时替代。显式 Bun 回退无 Node 启动器，仍按原冷启动总限验收。

#### Scenario: 解压与其余耗时分别超限
- **WHEN** Windows 解压超过 35 秒
- **THEN** 发出告警。Windows 解压超过 300 秒、仿真 FreeBSD arm64 解压超过 120 秒、其他原生目标解压超过 5 秒时，验收失败。
- **AND** 无论解压多快，其余耗时超过 2.5 秒（仿真 FreeBSD arm64 为 37.5 秒）时，验收失败。

#### Scenario: 冷启动证据不完整或不一致
- **WHEN** 启动器计时缺失、重复、损坏、命中缓存、与归档载荷不符，或聚合复算结果与记录不符
- **THEN** 验收失败，不发布该候选。

### Requirement: 原生 macOS 验证可按需手动执行

仓库 SHALL 提供仅由 `workflow_dispatch` 触发的手动 workflow，在原生 macOS runner 上对指定的已发布 Release tag 或发布 run 的签证候选执行 darwin 原生冒烟和签名自更新验证。该 workflow SHALL NOT 被正式发布流程自动触发，其结果只作为证据保存。

#### Scenario: 操作者手动验证 darwin 发布
- **WHEN** 操作者手动触发 macOS 验证 workflow 并给出 Release tag 或 run id
- **THEN** 三个 darwin 目标分别在对应原生 macOS runner 上运行冒烟和签名自更新，结果作为 artifact 保存，不影响已发布内容。
