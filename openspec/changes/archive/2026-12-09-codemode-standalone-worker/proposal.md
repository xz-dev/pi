## Why

独立 Pi 的 codemode 在编译后的单文件里找不到 worker。`xz-v1.8.0-xz.475.1.ge21479a6` 的 Linux x64 二进制从没有源码的目录运行时，脚本失败并报告 `Cannot find module './src/extensions/codemode/worker.ts'`。只通过 codemode 暴露的 MCP 因此无法执行。

## What Changes

- 编译进独立二进制的 codemode worker 在运行时按可执行文件内的入口解析，不再按当前目录去磁盘上找源码路径。
- 发布编译保持 worker 为额外入口，并让该入口在可执行文件里的名字与运行时使用的地址一致。
- 每个平台的发布验收都用编译出的二进制、在没有源码树的目录里跑通一次 codemode 脚本。

## Capabilities

### New Capabilities

- `codemode-standalone-worker`：独立二进制在没有源码树时执行 codemode 脚本，worker 来自可执行文件自身，发布验收覆盖每个平台。

### Modified Capabilities

## Impact

涉及 coding-agent 里独立二进制的 worker 地址、发布用的 `bun build --compile` 入口布局，以及 `scripts/smoke-binary-release.mjs` 调用的现有 codemode 二进制冒烟。不改变 Node 打包版的 worker，不改变 codemode 脚本语言，也不改变工具是否默认启用。
