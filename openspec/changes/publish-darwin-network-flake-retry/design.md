## Context

见 [proposal.md](proposal.md)。`Verify real installed extension packages without external runtimes` 运行 `scripts/e2e-embedded-package-manager.mjs`。该脚本对一个固定提交执行 `git fetch --depth=1 --no-tags origin <sha>`。Publish `48253302850` 在 `macos-15-intel` 上这次 fetch 以 code 128 失败；约 30 秒后同一 job 的 `actions/upload-artifact`（`actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a`，v7.0.1）因 `ENOTFOUND` 无法 `CreateArtifact`。其他 13 个目标通过。

Publish Runner Retry（`.github/workflows/publish-runner-retry.yml`）只在每个失败 job 都是 hosted runner 未被获取（`The job was not acquired by Runner of type hosted`）时重跑失败 job。真实的构建或验收失败不重跑。

## Goals / Non-Goals

**Goals:**

- 把这次 Darwin Intel 网络故障和 2026-12-09 handoff 里 `48053873124` 的同类 DNS 失败记成同一类 runner 网络问题。
- 写明现有决定：不因 DNS 修改 `e2e-embedded-package-manager.mjs` 的验收；不扩大 Publish Runner Retry。
- 写明未排期的候选缓解边界，供以后触发时直接实现。

**Non-Goals:**

- 本 change 不实现重试，不修改任何 workflow 或脚本，不调度发版。
- 不为 `actions/upload-artifact` 加包装或镜像。
- 不用笼统的 job 级失败重跑掩盖真实缺陷。

## Decisions

1. **归因是 runner 网络，不是产品缺陷。** 同一 job 里固定 SHA 的 `git fetch` 与随后无关的产物上传都失去 DNS。验收断言、包解析和安装逻辑没有被这次日志证明为错误。沿用 handoff 对 `48053873124` 的决定：不因 `Could not resolve host: github.com` 修改 `e2e-embedded-package-manager.mjs`。
2. **Publish Runner Retry 保持原范围。** 它只重跑 runner 获取取消。`48253302850` 是验收步骤和上传步骤的失败，不属于该条件，不得为此放宽 workflow。
3. **候选缓解只包住一次 git fetch。** 触发条件是用户决定实现，或同一类故障再次出现。实现时对验证步骤里固定 SHA 的 `git fetch` 做有界重试（例如 3 次，带退避），且仅当失败属于网络类（DNS、连接错误，如 code 128 且无法解析主机，或 `ENOTFOUND`）。SHA、`--depth=1`、`--no-tags` 和 fetch 之后的验证保持不变。非网络类的 git 失败（拒绝的 ref、权限、仓库内容）不重试。`actions/upload-artifact` 不包装。

## Risks / Trade-offs

- 把非网络的 code 128 也重试会掩盖仓库或 ref 错误 → 只匹配 DNS 与连接失败，其他 128 仍立即失败。
- 重试整个验证步骤会重复安装和断言，或在部分成功后留下第二份状态 → 只重试 fetch 本身。
- 在 Publish Runner Retry 上加笼统重跑会把真实回归重新跑成绿 → 该 workflow 的触发条件保持不变。
