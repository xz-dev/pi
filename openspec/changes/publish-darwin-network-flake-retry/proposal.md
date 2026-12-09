## Why

2026-12-09 的 Publish `48253302850`（`main` `32ff8ea9`）只在 `build-target (darwin-x64-baseline, macos-15-intel)` 失败。步骤 `Verify real installed extension packages without external runtimes` 报 `git fetch --depth=1 --no-tags origin 2d69229acd3037c31d4e9d566d02f6c0b92f24b9 failed with code 128`，约 30 秒后 `actions/upload-artifact` 报 `Failed to CreateArtifact: Unable to make request: ENOTFOUND`。两个互不相关的步骤同时失去 DNS，指向该 runner 的网络，不是产品代码。其余 13 个目标通过。

更早的同类记录见 `docs/handoff/2026-12-09-release-474.md`：Publish `48053873124` 的 `darwin-x64-modern` 在 `scripts/e2e-embedded-package-manager.mjs:495` 失败，stderr 为 `Could not resolve host: github.com`。当时的决定是不因这次 DNS 失败修改该脚本。

## What Changes

- 只记录上述观察、已有决定和一条未排期的候选缓解。本 change 不实现代码，不改 workflow，不改验收脚本。
- 保持 Publish Runner Retry 只重跑 runner 获取取消。不为掩盖真实缺陷而增加笼统的失败重跑。
- 候选缓解（延后）：仅当用户决定实现，或同一类故障再次出现时，才在验证步骤对固定 SHA 的 `git fetch` 外包一层有界重试。`actions/upload-artifact` 是第三方 action，不包装。

## Capabilities

### New Capabilities

- `publish-darwin-network-flake-retry`：规定 Darwin 发布验收中的网络类失败如何归因，Publish Runner Retry 的范围保持不变，以及将来若做缓解时允许改动的边界。

### Modified Capabilities

无。

## Impact

- 状态：只记录，不排期。不产生 `ci`、workflow、脚本或产品补丁。
- 若以后实现，改动应落在下游 `ci` 上验证步骤调用的固定 SHA `git fetch`，而不是验收断言、`actions/upload-artifact` 或 Publish Runner Retry 的触发条件。
