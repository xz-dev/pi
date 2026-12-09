## ADDED Requirements

### Requirement: Darwin 发布中的 DNS 失败归因于 runner 网络

当且仅当一次 Publish 的失败证据是 runner 上的网络类错误，而不是验收断言失败时，发布流程 SHALL 将该次失败记录为 runner 网络问题。验证脚本的通过条件 MUST 保持不变。流程 MUST NOT 因单独的 DNS 解析失败而修改 `scripts/e2e-embedded-package-manager.mjs` 的验收。

#### Scenario: 固定 SHA 的 fetch 与随后的产物上传都失去 DNS

- **WHEN** `build-target` 的 `Verify real installed extension packages without external runtimes` 在 `git fetch --depth=1 --no-tags origin <sha>` 上报 code 128，且同一 job 随后的 `actions/upload-artifact` 报 `ENOTFOUND`，同时其余发布目标通过
- **THEN** 失败归因于该 runner 的网络。验收断言、包安装检查和通过门槛都不改变

#### Scenario: 更早的 github.com 解析失败

- **WHEN** 某 Darwin 目标在 `scripts/e2e-embedded-package-manager.mjs` 中失败，且致命 stderr 为 `Could not resolve host: github.com`
- **THEN** 不因该 DNS 失败修改此脚本的验收

### Requirement: Publish Runner Retry 只重跑 runner 获取取消

Publish Runner Retry MUST 仅在每个失败 job 都是 hosted runner 未被获取的取消时重跑这些失败 job。它 MUST NOT 对构建、验收或上传的真实失败做笼统重跑。

#### Scenario: 验收与上传失败不是获取取消

- **WHEN** Publish 因验证步骤的 `git fetch` 或 `actions/upload-artifact` 的网络错误失败，且该失败不是“全部失败 job 均为 runner 获取取消”
- **THEN** Publish Runner Retry 不重跑这些 job，其触发条件保持不变

### Requirement: 将来的缓解只重试固定提交的 git fetch

在用户决定实现或同一类故障再次出现之前，流程 SHALL 只保留本要求而不实现它。一旦实现，重试 MUST 只包住验证步骤中对固定 SHA 的 `git fetch`，MUST 仅在网络类失败（DNS 或连接错误）时进行，并且 MUST 有上界（例如 3 次，带退避）。fetch 的 SHA、深度和 tag 参数以及其后的验证 MUST 保持不变。`actions/upload-artifact` MUST NOT 被包装或重试。

#### Scenario: 网络类 fetch 失败被有界重试

- **WHEN** 已触发实现，且固定 SHA 的 `git fetch` 因 DNS 或连接错误失败
- **THEN** 只重试该 fetch，次数与退避不超过已定上界；成功后继续原有验证，验证内容不改变

#### Scenario: 非网络类 git 失败

- **WHEN** 固定 SHA 的 `git fetch` 因拒绝的 ref、权限或仓库内容失败
- **THEN** 不重试，验证按原错误失败

#### Scenario: 产物上传失败

- **WHEN** `actions/upload-artifact` 因 `ENOTFOUND` 或其他错误失败
- **THEN** 该 action 不被包装，也不因 fetch 重试逻辑而重跑
