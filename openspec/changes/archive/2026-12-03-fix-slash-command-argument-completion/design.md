## Context

`packages/tui/src/components/editor.ts` 中，命令名菜单的 `Tab` 会应用选项并关闭菜单。菜单关闭时，输入空格不会主动请求补全；光标已在命令名后时，显式 `Tab` 走文件补全分支，而不是参数分支。`packages/tui/src/autocomplete.ts` 的现有提供器已经能调用命令的 `getArgumentCompletions` 并返回空前缀候选。复现时，Ponytail 对空前缀返回 9 项；问题不在扩展的候选生成。

上游 [#7479](https://github.com/earendil-works/pi/issues/7479) 用内置命令复现了同样的问题，[#5593](https://github.com/earendil-works/pi/issues/5593) 讨论了空格路径。上游 [#1481](https://github.com/earendil-works/pi/pull/1481) 曾在确认命令名后自动查询参数，但 [#2577 的修复](https://github.com/earendil-works/pi/commit/21950c5ba434fcbd2f29f1264b329da0b130082d) 移除了该行为，避免菜单截获原本要打开 `/model` 选择器的 `Enter`。未发现可直接采用的现行补丁。Pi Durable 没有这条终端按键补全链路；复用现有 Pi TUI 提供器和编辑器，不引入平行实现。

## Goals / Non-Goals

**Goals:**

- 保持命令名确认和参数查询是两次独立操作；空格与再次 `Tab` 都能查询空参数。
- 复用已有命令注册、候选列表和异步请求保护；修复可在独立补丁与完整下游发行版分别验证。

**Non-Goals:**

- 不恢复 #1481 的全局自动串接；不改变 `Enter` 的提交规则。
- 不为 Ponytail、`/model` 或其他单个命令写特判，不新增扩展 API、设置、绑定或包依赖。
- 不改变已输入参数时的 `Tab` 和文件补全优先级，不另设发布渠道或放宽现有门禁。

## Decisions

### 只在空参数位置发起第二阶段查询

- 从现有的首行斜杠上下文识别光标前的「命令名 + 一个或多个 ASCII 空格」。空格插入后，即便当前没有打开菜单也可发起查询；在该位置按已配置的 `tui.input.tab` 同样发起查询。命令名菜单接受 `Tab` 的路径只应用选项并关闭菜单，不新增自动查询。
- 空参数位置使用普通补全请求，让现有提供器查找准确命令名并调用其参数补全函数，不使用文件强制补全模式，避免只剩一个候选时自动填入。对连续分隔空格，既不给补全器传入这些空格，也不把它们算进选项的替换范围；首个参数字符及之后的前缀仍原样处理。这样 `/ponytail  ` 弹出列表后再输入 `l` 仍能过滤，不会吞掉分隔符或草稿后缀。无命令、无补全函数或无候选保持无参数菜单。空参数之外继续走已有的文件路径与 `@` 逻辑。
- 继续使用编辑器已有的请求取消、文本与光标快照检查以及选择列表。验证入口使用 `packages/tui/test/editor.test.ts` 的真实 `Editor`、`CombinedAutocompleteProvider` 和虚拟终端，只用确定性命令候选替代外部扩展；检查可见菜单、草稿及提交，而不是私有方法调用顺序。

### 从持久分支交付并验证发布产物

- 从实施时的最新 `upstream/main` 创建独立的 `patch/slash-command-argument-completion`，仅承载产品代码及其测试。完整回放决定与现有 TUI 补丁的集成位置；如有冲突，修复所属补丁，不在回放脚本中加运行时代码合并逻辑。
- `ci` 在 `scripts/rebuild-from-inputs.sh` 的 `PATCH_ORDER`、对应 squash 步骤，以及 `.github/workflows/upstream-sync.yml` 的抓取 refspec 和 `rebuild_args` 登记新补丁。把回归放进已在推送前运行的 `packages/tui/test/editor.test.ts`，不重复加一套 CI；按 `MAINTAIN.md` 更新下游 `README.md` 和 `docs/downstream-changes.md`。
- 推送前用更新后的 `ci` 驱动做一次完整的本地回放并验证候选。推送后从 `ci` 触发现有 `Upstream Sync`，取得它推送的完整 `main` SHA，并跟踪针对该 SHA 的 `Publish GitHub Release`。验收以 `xz-dev/pi` 已公开的 Release 为准：核对标签、已验证的 `release-manifest.json` 和 `binary-acceptance.json`，确认构建使用的源码包含补丁；再从对应平台的已发布 ZIP 验证签名和哈希，解出二进制复现空格、两次 `Tab` 和无参提交。二进制验证在仓库外用隔离环境和确定性命令夹具进行，不依赖在线模型请求。

## Risks / Trade-offs

- 全局在第一个 `Tab` 后弹菜单会挡住无参 `Enter`；用 `/model` 的 `Tab` → `Enter` 做回归保护。
- 错把命令后的第二个空格传给扩展，会让使用 `startsWith(prefix)` 的补全器返回空列表；回归夹具不自行修剪前缀。
- 文件路径也可能以 `/` 开头；只在已有命令名分隔语境处理空参数，回归覆盖文件与 `@` 补全。菜单出现后继续用原有选择操作。
- 同步成功不等于发版成功，版本号也不能单独证明内容。以匹配源码提交的成功发布和下载后行为为准；失败则记录阻塞并回到所属分支，不把中间状态称作已交付。
