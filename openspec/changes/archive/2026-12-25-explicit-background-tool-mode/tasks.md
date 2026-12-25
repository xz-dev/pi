## 1. 设置schema

- [x] 1.1 在 `packages/coding-agent/src/core/settings-schema.ts` 增加 `backgroundToolAllowlistMode` 布尔值，并改写 `backgroundToolCalls`、`disabledBackgroundToolCalls` 的说明：前者只表示 `detachAfterSeconds`，后者只表示禁止后台，两者可以同时存在。在 `packages/coding-agent` 运行 `npm run generate:schemas`，确认 `packages/coding-agent/schemas/settings.schema.json` 与源 schema 一致。验证：`packages/coding-agent/test/config-schemas.test.ts` 通过。

## 2. 设置合并

- [x] 2.1 按 `design.md` 的 Decisions 3 和 4 修改 `packages/coding-agent/src/core/settings-manager.ts`：先合并再把缺省开关当作 `false`；项目层的明确布尔值覆盖全局层；黑名单取并集；规则按工具名合并。删除“两个名单同时出现即冲突”。非法开关、非法时间和不可读设置文件保留上一份有效策略，首次加载不开放后台。验证：更新 `packages/coding-agent/test/settings-manager.test.ts` 与 `packages/coding-agent/test/settings-diagnostics.test.ts`，覆盖 spec 中的缺省、显式 `false`、跨层缺省和无效配置场景，并运行这两个文件。

## 3. 运行时准入

- [x] 3.1 修改 `packages/coding-agent/src/core/agent-session.ts` 的后台资格和时间查询。黑名单模式允许普通可调用工具再扣黑名单；白名单模式只允许内置 `bash`/`powershell` 再扣黑名单。`backgroundToolCalls` 的键不改变资格。两种模式都读取已获准工具的 `detachAfterSeconds`；内置 shell 没有条目时保留 `timeout` 缺省或大于 1200 秒的条件，有条目时只用该条目。`long_turn` 与普通自动转后台使用同一规则。验证：更新 `packages/coding-agent/test/suite/background-tool-admission.test.ts` 和 `packages/coding-agent/test/suite/managed-tool-executions.test.ts`，覆盖 spec 的时间条目、白名单不扩员和包装拒绝场景，并运行这两个文件。

## 4. 文档

- [x] 4.1 更新 `packages/coding-agent/docs/settings.md` 和其中引用同一规则的 `packages/coding-agent/docs/usage.md`。写明三个键各自的唯一含义、缺省 `false`、白名单只含内置 shell，以及只写 `backgroundToolCalls` 的旧配置会变成黑名单。验证：文档不再写“字段存在即白名单”或“两个名单冲突”，并包含 spec 里的 `shell` 900 秒与 `backgroundToolAllowlistMode: true` 两个例子。

## 5. 分支与总检查

- [x] 5.1 在从最新 `upstream/main` 分出的 `patch/explicit-background-tool-mode` 上完成以上修改，不要只把代码提交到重建后的 `main`。验证：`patch/explicit-background-tool-mode`（`3db7aa5c1`）基于 `patch/long-turn-runner`（`1d11312f4`，上游基线 `fedc80865`；当前 `earendil-works/pi` `upstream/main` `f51f27c29` 不含 `long_turn`/`backgroundToolCalls`），已登记到 `ci` 分支 `PATCH_ORDER` 与 `CHAIN_EDGES`（`long-turn-runner:explicit-background-tool-mode`）；与 `lease-auto-detached-tasks`、`tui-prompt-feedback` merge-tree 无冲突，cherry-pick 到 `origin/main` 无冲突；仓库根目录 `npm run check` 通过，5 个目标测试文件 150/150 通过。
