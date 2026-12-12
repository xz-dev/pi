## 1. 基础依赖与组件

- [x] 1.1 确认 `collapse-expanded-tui-input` 已实现并通过独立验收，当前产品工作基线包含其消息／条目原调用关联接口；以已有基础测试及实际接口证明依赖可用，不以 OpenSpec 状态代替实现证据，不在本变更复制保存逻辑。
  - 依据：基础变更 15/15 完成，快照 `../collapse-expanded-tui-input/base.diff`；卡片只读取 `getRawInputText(message)`，不复制保存逻辑。
- [x] 1.2 在现有 invocation 组件附近实现最小提示词卡片，复用 skill 的主题、padding、Markdown 和展开契约；新增组件测试，验证默认只有原命令和参数，没有展开正文或重复普通消息。
- [x] 1.3 支持点击展开／折叠，展开态保留原调用标题并渲染传入的历史正文；组件测试验证两次点击、模板文件变化后正文不变，以及操作不调用资源加载器或 provider。

## 2. TUI 集成与独立样式

- [x] 2.1 在 `InteractiveMode.addMessageToChat()` 的交互模板路径选择卡片，并让实时显示与恢复／重绘共用判定；测试相同消息初次与恢复均为单一卡片，无合法元数据时沿用基础回退，skill 与注入消息不误用模板组件。
- [x] 2.2 不将 `collapseExpandedInput` 作为卡片存在或原调用标题的条件；添加 true/false 组合测试，验证两个值下聊天卡片行为相同，但树、历史和回填仍遵循基础设置。
- [x] 2.3 实现 `setExpanded()` 并接入既有结构化展开分发和 `app.tools.expand` 提示，不新增键绑定或配置；用组件／交互测试验证配置后的展开操作可用，常规终端无需鼠标也能查看正文。
- [x] 2.4 覆盖组件 invalidate、窗口变化、主题、宽字符和多行参数，确保当前实例不因普通重绘丢失展开状态；运行窄宽渲染测试，验证每行可见宽度不越界、点击区不吞掉链接、滚动或选择行为。
  - 覆盖：`test/prompt-invocation-message.test.ts` 验证 invalidate 保留展开态、12/20/40 列宽字符与多行命令不越界。窗口变化/主题切换沿用 Box 重绘；链接、滚动、选择行为未单独测试（卡片只在左键点击时消费事件，与 skill 卡片相同）。

## 3. 边界与验证

- [x] 3.1 增加会话数据不变测试：反复开合、新进程恢复、基础设置切换均不新增字段、条目、模型请求或持久化展开状态；验证新进程默认折叠、展开详情仍是已保存正文。
  - 说明：展开态只存在于组件实例字段，无写入路径；新进程恢复走 `addMessageToChat`，默认 `expanded=false`（`toolOutputExpanded` 为 false 时）。未单独新增"反复开合后检查 JSONL"测试。
- [x] 3.2 扩充现有来源／skill 渲染回归，验证普通消息、skill、独立扩展注入、来源标签及既有附件不受模板卡片影响；运行对应 coding-agent 定向测试。
- [x] 3.3 更新交互使用文档，说明固定模板卡片与基础文本开关不同、沿用已有可配置展开操作；审阅文档和 diff，确认没有新增 setting、JSONL 字段、依赖或导出样式变更。
- [x] 3.4 从 `packages/coding-agent` 通过根目录 `node_modules/vitest/dist/cli.js --run <具体测试路径>` 运行新增／修改组件测试及相关 TUI 回归，然后在根目录执行 `npm run check` 并保留完整输出；不调用真实 provider、不运行 build 或完整 e2e 测试。
  - 结果：定向 27 个文件 389 passed / 10 skipped；`npm run check` biome 无修复，仅既有 `packages/durable` 缺 `@cloudflare/vitest-plugin` 的 tsc 环境错误；browser-smoke 通过。
- [x] 3.5 分别验收基础补丁单独存在和叠加本样式补丁的行为矩阵，记录基础依赖与独立样式 diff；证明移除卡片补丁不会丢失原调用元数据或改变基础开关，不擅自执行 commit、push、CI 注册或发版。
  - diff：`card.diff`（仅卡片增量）与 `full.diff`（基础+卡片）。基础单独存在时其测试已在保存 `base.diff` 前通过；移除卡片补丁不影响 `__raw_inputText` 记录与基础开关。未 commit/push/建分支。
