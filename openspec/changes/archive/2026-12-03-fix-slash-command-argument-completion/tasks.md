## 1. 在独立补丁分支验证并修复交互

- [x] 1.1 核对实施时的最新 `upstream/main`，从其完整 SHA 创建 `patch/slash-command-argument-completion`。在 `packages/tui/test/editor.test.ts` 用真实编辑器和提供器验证：首次 `Tab` 仅补命令名、`Tab` → `Enter` 提交无参 `/model`、菜单关闭时单按空格可列参数、首次 `Tab` 后按空格或再按 `Tab` 也可列参数。先在未修改实现时运行目标测试，确认新增的空参数断言因目标缺陷失败。
- [x] 1.2 实现空格及显式 `Tab` 的空参数查询，复用当前菜单与异步请求流程。运行 `cd packages/tui && node --test test/editor.test.ts test/autocomplete-skill-slash.test.ts` 确认通过；覆盖单项不自动填入、无候选不弹菜单、多分隔空格后仍可按字母过滤以及原有文件和 `@` 补全路径。运行完整 `npm run check`，并独立复核补丁差异只包含修复和回归覆盖。

## 2. 注册下游补丁并验证完整回放

- [x] 2.1 在 `ci` 更新 `scripts/rebuild-from-inputs.sh` 的 `PATCH_ORDER` 和 squash 步骤，以及 `.github/workflows/upstream-sync.yml` 的抓取 refspec 和 `rebuild_args`；更新下游 `README.md`、`docs/downstream-changes.md`。复用现有的 `editor.test.ts` 推送前门禁，用回放驱动的 `--check` 验证脚本顺序与工作流一致。
- [x] 2.2 推送前，使用更新后的 `ci` 驱动执行 `scripts/rebuild-from-inputs.sh --source <repo> --target <fresh-path>`（使用 `/var/tmp` 下尚不存在的目标）。核对生成的 squash 与输入标记包含新补丁；在完整候选上运行目标 TUI 测试和 `npm run check`。若有冲突或失败，在所属分支修复并重新回放，不跳过门禁。

## 3. 触发同步并验收已发布版本

- [x] 3.1 仅向 `xz-dev/pi` 的 `origin` 推送补丁分支和 `ci`，运行 `gh workflow run "Upstream Sync" --ref ci --repo xz-dev/pi`。确认同步成功、获取其推送的完整 `main` SHA，并刷新本地 `main`；核对 `origin/main` 的输入标记及产品代码、回归测试和下游文档都包含本次变更。
- [x] 3.2 跟踪指向该 SHA 的 `Publish GitHub Release`，等待现有构建、签名和验收全部通过。记录运行链接、公开标签和 Release 链接；核对标签、经过验证的 `release-manifest.json` 与 `binary-acceptance.json` 指向实际包含补丁的完整提交，而不是只看最近一次工作流状态或版本后缀。
- [x] 3.3 依照发行版的验证流程下载适配本机的官方 ZIP，核对签名、归档和可执行文件哈希。在仓库外用隔离的 tmux 会话和确定性补全夹具验证空格、两次 `Tab`、首次 `Tab` 后的无参 `Enter` 全部可用，且不请求在线模型。报告实际验收的平台、版本、完整 SHA 和 Release 链接；任一门禁失败时报告阻塞，不宣称已经发布或交付。
