## 1. 保持记录，直到被触发

状态：只记录，不排期。在用户决定实现，或同一类 Darwin 发布网络故障再次出现之前，不开始下列实现。

- [ ] 1.1 确认触发条件已经满足：用户明确要求实现，或又一次 Publish 在验证步骤的固定 SHA `git fetch` 上出现网络类失败，且同一 job 的无关步骤同样失去 DNS。未满足时停止，不改 `ci`、workflow 或脚本。

## 2. 仅在触发后实现有界 fetch 重试

- [ ] 2.1 在下游 `ci` 上，只给验证步骤里对固定 SHA 的 `git fetch --depth=1 --no-tags origin <sha>` 增加有界重试（例如 3 次，带退避）。重试条件限于网络类失败（DNS 或连接错误）。其他 git 失败保持立即失败。
- [ ] 2.2 保持验证本身不变：不放宽、跳过或改写 `scripts/e2e-embedded-package-manager.mjs` 的验收断言，也不因 DNS 单独修改该脚本的通过条件。
- [ ] 2.3 不包装 `actions/upload-artifact`。不扩大 `.github/workflows/publish-runner-retry.yml`：它仍然只在每个失败 job 都是 runner 获取取消时重跑，不为笼统失败增加重试。
