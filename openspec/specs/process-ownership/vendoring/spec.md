# process-ownership/vendoring Specification

## Purpose
procward 以源码形式（git subtree）内嵌于 pi 仓库并由 pi 构建流水线编译，不依赖 procward 的 GitHub release 分发；ownership 关闭时构建产物与运行行为均不依赖 procward。

## Requirements

### Requirement: 源码 vendoring 布局

procward 完整源码（含 Cargo.toml、Cargo.lock、src/、LICENSE）SHALL 以 git subtree 方式位于 `vendor/procward/`，更新通过 `git subtree pull` 进行并 pin 到上游 commit。vendor 目录 SHALL 保留上游 LICENSE 与版权信息，pi 侧分发文档 SHALL 引用其 BSD-3-Clause 许可。

#### Scenario: subtree 更新
- **WHEN** procward 上游发布新 commit 且维护者执行 subtree pull
- **THEN** `vendor/procward/` 以单次 squash commit 更新且历史可追溯

### Requirement: 构建流水线编译

pi 构建 SHALL 在打包前执行 vendored procward 的 release 编译（`cargo build --release`），产物按 target triple 命名并进入与现有 native 资源一致的资源分发路径，供 bootstrap 与 tool 包装解析。构建缓存 SHALL 遵循 cargo 惯例，不做仓库内持久化。

#### Scenario: CI 构建
- **WHEN** CI 构建受支持平台的 pi 分发产物
- **THEN** 产物包含对应平台的 procward 二进制并可被 pi 在资源路径解析

#### Scenario: 本地开发
- **WHEN** 开发者本机无 Rust 工具链且未关闭 ownership 调试
- **THEN** 构建脚本给出明确缺 cargo 诊断；开发者可用环境开关继续开发

### Requirement: 构建期可选包含（make flag）

构建 SHALL 支持一个 make-style 开关（如 `PROCWARD=0`）产出不含 procward 功能的构建：不编译 vendored 源码、不安装任何 procward 资源产物，运行时入口不注册（与 opt-out 会话等效但无二进制依赖）。默认构建 SHALL 包含 procward。Gentoo ebuild SHALL 提供对应 `USE=procward`（默认开启），off 时跳过编译与资源安装。

#### Scenario: 不含 procward 的构建
- **WHEN** 以 `PROCWARD=0` 构建
- **THEN** 产物无 procward 二进制，启动不尝试 re-exec，工具列表无进程管理工具，一切功能正常

#### Scenario: ebuild USE 关闭
- **WHEN** Gentoo 以 `USE=-procward` 安装 pi
- **THEN** ebuild 不编译 procward 且安装的 pi 行为同不含构建

### Requirement: opt-out 零依赖

`--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP=1` 生效时，pi 的启动与全部 tool 执行路径 SHALL NOT 依赖 procward 二进制存在、解析或执行，缺失该二进制不影响 opt-out 会话的一切功能。含 procward 的构建中，资源缺失（二进制不存在/损坏/契约不兼容）且 ownership 开启 SHALL 显式失败并指向 opt-out；不含 procward 的构建 SHALL 不暴露任何 ownership 入口（flag 接受但无操作或隐藏），与 opt-out 会话行为一致。

#### Scenario: opt-out 无二进制
- **WHEN** 环境无 procward 二进制且 ownership 关闭
- **THEN** pi 正常启动并执行 tool call，无任何 procward 相关失败
