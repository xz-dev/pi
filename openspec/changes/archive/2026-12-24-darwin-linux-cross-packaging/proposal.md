# Darwin Linux Cross-Packaging (Stage B)

## Why

正式发布的三个 darwin 目标（`darwin-arm64`、`darwin-x64-baseline`、`darwin-x64-modern`）此前每次发布都要占用多个 macOS hosted runner，macOS runner 经常长时间排不到，导致发布被阻塞。现在发布产物内置的是官方 Node.js 二进制，V8 编译缓存在用户机器首次启动时生成，打包本身与宿主平台无关；launcher、procward 和 session-lock 都可以在 Linux 上用固定版本的 zig / cargo-zigbuild 交叉编译。

## What Changes

- 三个 darwin 目标全部改为在 `ubuntu-24.04` 上交叉编译打包：launcher 与 procward 使用 zig 0.15.2 + cargo-zigbuild 0.25.1（按 sha256 固定），部署目标保持 arm64 11.0、x64 10.12；`session-lock.node` 使用 `zig cc -target <arch>-macos.13.5`，部署目标明确为 13.5。
- 正式发布流程不再为 darwin 申请任何 macOS runner：取消强制性的 macOS 原生冒烟和签证后自更新。
- darwin 目标在 `binary-acceptance.json` 中如实记录为 `status: "not_run"`、`reason: "cross_packaged_on_linux"`，附带 Linux 打包机信息和结构校验结果；不得写成 `passed`，也不得声称 `runner.os: "macOS"`。
- 其余 11 个目标（linux-*、windows-*、freebsd-*）的原生验收与自更新门槛保持不变，包括 `coldVersionMs: 5000`。
- 新增仅手动触发的 `macos-manual-verify.yml`，可按需在原生 macOS runner 上对已发布 tag 或发布 run 的签证候选执行 darwin 冒烟和签名自更新。
- 切换前不做真实 Mac 对照；依据 Linux 结构校验切换。

## Capabilities

### Modified Capabilities

- `macos-release-pipeline`：darwin 目标改为 Linux 交叉打包，darwin 验收记录为显式 `not_run`，保留手动 macOS 验证入口。
