## Context

`ModelSelectorComponent` 打开时读取快照并调用 `refreshModels()`，整个组件只创建一个 `AbortController`。超时后该信号永久处于取消状态，直接再次调用会立即失败。`/scoped-models` 则由 `InteractiveMode.showModelsSelector()` 在打开时启动一次请求；组件自己的 `refresh()` 只过滤、重绘本地条目。

`model-catalog-refresh.ts` 按 `ModelRuntime` 共享正在进行的刷新。启动刷新与选择器可能共用一次操作，选择器超时不代表底层操作已结束。`remote-catalog-provider.ts` 在缓存有效时通常会跳过四小时内的重复检查。因此，重绘列表、重新打开选择器或重新等待旧请求都不能保证重新检查远端。

## Goals / Non-Goals

**Goals:** 让两个选择器共用按键含义和单次刷新的生命周期，继续由各自的选择器决定如何更新列表。

**Non-Goals:** 不改动超时设置及默认值、后台自动刷新的频率、提供方的传输重试或缓存格式。不接管 `/llama` 的服务端管理操作，不给主编辑器注册全局快捷键。

## Decisions

1. **按焦点处理快捷键。** 在 `APP_KEYBINDINGS` 注册 `app.models.refresh`，跟随 `app.models.save` 的模式，只在两个选择器的 `handleInput` 中处理，包括搜索无结果时。`/scoped-models` 通过回调交给 `showModelsSelector()` 刷新目录，不把网络职责放入本地过滤方法。会话选择器继续使用 `app.session.rename`。
2. **区分自动与手动刷新。** 在现有 `refreshModelCatalogs` 调用路径中区分来源。自动请求沿用原策略；手动请求像 `pi update --models` 一样传 `force: true`，但不指定 `allowNetwork: true`，让 `ModelRuntime` 保留离线限制。强制检查不删除缓存，仍可用条件请求确认内容未变。手动请求不能只复用尚未结束的普通刷新；同一运行时的旧操作结束时不能清掉新操作。沿用现有共享等待者的独立取消及 pi-ai 对过期结果的保护，不另建缓存或重试队列。
3. **每次刷新有自己的取消信号和计时器。** 打开和按键走同一条选择器内的刷新路径。开始时清除上次错误和成功状态，保留可操作的列表；本轮未结束时忽略重复按键。结束时清理本轮计时器、解除忙碌状态。沿用 `/model` 的 15 秒时限和 `/scoped-models` 的 `getModelRefreshTimeoutMs()`。关闭时取消当前等待，不再更新已关闭的组件。不能把超时和关闭都视作永久退出。
4. **在结果返回时读取最新选择。** `/model` 沿用 `loadModelsFromSnapshot()` 和 `filterModels()`，按提供方与模型 ID 恢复高亮，不按旧行号定位。`/scoped-models` 沿用 `updateModels()` 和 `selectionChanged` 判断，保留本次编辑的顺序、启用状态和未保存标记。只有用户主动保存才写设置。部分失败仍合入成功的目录，保留失败方可用缓存及错误信息。
5. **提示只给出当前可用的操作。** 普通和紧凑布局通过 `keyDisplayText` 显示实际刷新键。超时、提供方错误或抛出异常时保留原有原因，加上重试提示。`/login` 后台失败时指引用户进入 `/model`，不暗示在编辑器直接按键有效。用户解除绑定时省略按键指引，不显示空键名或硬编码默认值。

## References

- 仓库内 `packages/durable/docs/spec.md` 的模型目录面向脚本查询，不负责交互式选择器。直接复用 `packages/ai/src/models.ts` 的 `force`、取消与发布检查，以及 `packages/coding-agent/src/modes/interactive/model-catalog-refresh.ts` 的请求协调。
- [Codex 的 RefreshStrategy](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/models-manager/src/manager.rs#L129-L138) 区分主动联网与缓存失效后联网。只借鉴这一区分；Pi 已有对应选项，不引入新的策略框架。

## Risks / Trade-offs

- 主动刷新可能增加远端请求量 → 只对显式按键跳过新鲜度检查，刷新中不排队。
- 选择器超时后启动任务可能仍在等待旧操作 → 用受控的并发测试验证手动刷新能发起新检查，较晚的旧结果不覆盖新列表。
- 紧凑终端里长错误和帮助行可能挤占列表 → 使用简短的刷新键提示，验证窄屏下仍能搜索、浏览和退出。
