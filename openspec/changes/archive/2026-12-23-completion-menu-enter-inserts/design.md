# Design Notes

- 归属层是 `packages/tui/src/components/editor.ts` 的 `Editor.confirmAutocomplete()`：`tui.select.confirm` 与 coding-agent `CustomEditor` 的后续消息键都通过它确认补全。
- 默认实现不再返回 `"submit"`，确认后一律返回 `"applied"` 并消费按键；返回类型保留 `"submit"`，供子类覆盖时使用。
- 随之删除只用于区分「是否用 Tab 浏览过」的 `browsingWithTab`，以及只服务于旧提交判断的 `autocompletePrefix` 字段。
- `SelectList` 本身不改动，`/model` 选择器、设置菜单等非补全 `SelectList` 对话框的 `Enter` 行为不变。
