## 1. 更新工具选择指引

- [x] 1.1 在 `patch/long-turn-runner` 的 `packages/coding-agent/src/core/long-turn.ts` 中为 `description` 加上：`Use long_turn only when the command must run asynchronously and you expect it to take more than 1 minute. Otherwise, call bash or powershell directly.` 保留其余说明。按增量规格中的三个场景核对该描述；检查差异仅涉及描述文本，并运行 `npm run check`。
