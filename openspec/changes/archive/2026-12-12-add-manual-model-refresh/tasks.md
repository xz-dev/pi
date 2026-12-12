## 1. 刷新请求

- [x] 1.1 在下游 `patch/responsive-selectors` 上核对两个选择器的普通与紧凑布局。对照最新 `upstream/main`，确认尚无等价按键，并用受控目录验证当前成功或超时后按 `Ctrl+R` 不会再次刷新。
- [x] 1.2 在 `model-catalog-refresh.ts` 区分自动与手动请求，仅手动传递 `force: true`。用 `model-catalog-refresh.test.ts` 和 `remote-catalog-provider.test.ts` 验证缓存有效时仍会重新检查、离线只读取本地数据、普通请求仍可共享，以及启动请求未结束时手动重试不复用旧结果。

## 2. 选择器和提示

- [x] 2.1 注册 `app.models.refresh` 并接入 `ModelSelectorComponent`。每轮独立计时和取消，忙碌时忽略按键。用 `model-selector.test.ts` 验证成功后再刷、空列表重试、超时后恢复、重复按键和关闭后迟到的结果，确认当前搜索词、范围和高亮不被重置。
- [x] 2.2 将 `/scoped-models` 的按键回调接入 `showModelsSelector()` 的目录刷新流程。用 `scoped-models-selector.test.ts` 和 `suite/regressions/7153-scoped-models-refresh.test.ts` 验证可重复刷新、退出取消，且刷新期间的勾选、顺序和未保存标记保留，设置未写入。
- [x] 2.3 在两个选择器的普通和紧凑布局显示实际刷新键、进度、成功和失败提示。用受控超时、部分失败和异常验证错误原因与重试指引；用 `model-selector-responsive.test.ts` 等验证窄屏、改键和解除绑定，确认会话选择器的 `Ctrl+R` 仍可重命名。
- [x] 2.4 更新交互式 `/login` 后台目录刷新失败提示。模拟已保存凭据后刷新超时或失败，验证提示先打开 `/model` 再使用实际刷新键，且不改变登录结果。

## 3. 文档和整体验证

- [x] 3.1 更新 `packages/coding-agent/docs/keybindings.md` 与 `packages/coding-agent/docs/models.md`，核对两个入口、默认键位、离线行为和刷新中重复按键的说明与实际行为一致。
- [x] 3.2 运行 `npm run check` 和所有受影响的定向测试，使用受控提供方验证 `/model`、`Ctrl+L` 和 `/scoped-models` 的完整重试流程。用 `scripts/rebuild-from-inputs.sh` 在全新目录重放下游补丁，确认持久分支和重建结果均包含此行为。
