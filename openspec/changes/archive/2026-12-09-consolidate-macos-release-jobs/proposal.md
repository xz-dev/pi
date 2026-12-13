## Why

下游 GitHub Release 为同一个 macOS 目标分别申请构建、原生冒烟和签证后自更新三个 runner。`xz.447` 的 Apple Silicon 作业六次因未获 runner 被取消，发布约耗时 3 小时 22 分；减少独立排队比增加重试次数更直接。

## What Changes

- 将 macOS 原生构建与原生冒烟合并为一个 job，保留步骤日志和失败证据；签证后原生自更新仍独立运行。优先验证 ARM64，再处理 Intel baseline 和 modern。
- 做不发版的 Linux 到 macOS 交叉编译对照：从 `darwin-arm64` 开始，同一 Pi 提交、同一 Bun，由同一个原生 runner 验收原生对照和至少两份独立构建的交叉候选。每个 macOS 目标独立取得证据；达标的目标将正式构建迁到 Linux，原生 runner 只做测试。未达标、环境不足或没有证据的目标保留原生构建加冒烟。
- 盘点其余发布目标的交叉编译现状与约束，但不将 macOS 的结果外推到 Windows、Linux 或 FreeBSD，也不改变这些平台的发布路径。保留发布平台、用例、证据、包格式、信任策略和版本规则；不引入付费 runner。`Environments` 的独立优化和 Windows 验收故障不在本 change 内。

## Capabilities

### New Capabilities

- `macos-release-pipeline`：规范下游 macOS runner 的调度、验收产物与发布产物的绑定、交叉编译实验与正式发布的隔离，以及按目标启用交叉构建的门槛。

### Modified Capabilities

无。`process-ownership` 的默认开启、源码构建和平台行为保持不变。

## Impact

- 生产改动归下游 `ci` 分支：`.github/workflows/publish-github-release.yml` 及其打包、冒烟、验收记录和 workflow 回归测试；不改上游发布流程。
- 交叉编译涉及 `scripts/lib/bun-targets.mjs` 的字节码策略、vendored `procward` 的 `libproc` 依赖及 Darwin 链接工具链。先在隔离候选验证；只有取得目标专属通过证据后才改变该目标的正式发布路径。
