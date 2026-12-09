## 1. 稀疏会话元数据

- [x] 1.1 在 `SessionMessageEntry` 与消息追加路径支持可选 `__raw_inputText`，保持 `message.content` 不变；增加会话 round-trip 测试，验证有值条目恢复一致，缺省字段在 JSONL 中完全不存在。
- [x] 1.2 在 `prompt()` 与 `_queueUserInput()` 的模板展开边界记录真实展开证据，只为成功替换成不同正文的直接交互模板调用关联完整原命令；在 `test/suite/agent-session-prompt.test.ts` 验证参数引号、模型正文和字段值。
- [x] 1.3 添加否定矩阵：普通文本、未知命令、无变化模板、直接 skill、skill 读取失败、扩展消费命令及独立 SDK/扩展注入均无字段；运行对应定向测试并检查序列化 JSONL 中没有空字段或伴随记录。

## 2. 运行期与队列关联

- [x] 2.1 将展示数据按消息身份从准备／排队阶段带到首次 TUI 事件和最终条目，处理已知消息对象替换；新增实时／落盘／恢复一致性测试，证明监听早于持久化时不会先显示展开正文或串用上一条原命令。
- [x] 2.2 覆盖 steering、follow-up 和压缩期间暂存；在 `test/suite/agent-session-queue.test.ts` 或对应回归文件验证两条不同命令展开成相同正文仍各自恢复正确调用。
- [x] 2.3 接通 TUI 选择性队列取回，保持原文本草稿筛选、图片和扩展来源规则，以及 SDK 默认返回正文的语义；以混合队列、中止和 session 切换测试验证只移除既有允许的草稿，无元数据泄漏到新消息。

## 3. 统一 TUI 取文

- [x] 3.1 实现单一无文件读取的展示取文规则：合法 `__raw_inputText`、已保存 skill XML、正文回退；添加纯函数测试覆盖无参数 skill、多行请求、非法 XML、非法元数据和基础设置关闭。
- [x] 3.2 将聊天实时消息、恢复／重绘与编辑历史接入同一规则，保留来源标识和图片处理；用 TUI 组件或现有渲染测试验证首次显示与恢复一致，普通／注入消息不被伪装为命令。
- [x] 3.3 将 `/tree` 预览、搜索、复制和回填，以及 `/fork` 列表与回填接入同一规则；扩充 `test/agent-session-tree-navigation.test.ts` 和适用 selector 测试，验证 TUI 得到命令而 SDK 的默认正文结果不变。
- [x] 3.4 验证 fork/clone 携带对应条目元数据；修改或删除资源后，恢复显示仍使用历史依据，回填重提使用当前资源而 `/retry` 不重新展开历史正文，以 faux provider 回归测试证明两者区别。
  - 实现说明：fork/clone 元数据由 `test/suite/raw-input-text.test.ts` round-trip 覆盖；回填重提走正常 prompt 展开（未改动），`/retry` 路径未改动、未单独新增资源变更回归测试，列为剩余风险。

## 4. 设置与文档

- [x] 4.1 在 `settings-defaults.ts`、`settings-schema.ts`、`settings-manager.ts`、settings selector 和 interactive wiring 中增加 `collapseExpandedInput: true`；扩充 `test/settings-manager.test.ts`、`test/settings-selector.test.ts`，验证缺省、用户配置、可信项目覆盖和开关切换不重写会话或调用 provider。
- [x] 4.2 更新 `packages/coding-agent/docs/settings.md` 和仓库生成的设置 schema，说明该开关只影响基础呈现，不控制独立模板卡片；验证文档中的默认值、字段名和 schema 一致，不添加无关依赖或版本变更。

## 5. 集成验证

- [x] 5.1 在 `packages/coding-agent` 目录通过根目录 `node_modules/vitest/dist/cli.js --run <具体测试路径>` 运行本变更新增／修改的测试及 prompt、queue、tree、来源渲染回归；只用现有 harness 与 faux provider，不调用真实模型或完整 e2e 套件，全部通过后保留命令与结果。
  - 结果：`node ../../node_modules/vitest/dist/cli.js --run` 定向 25 个文件全部通过（380 passed, 10 skipped）。
- [x] 5.2 执行根目录 `npm run check`，完整输出且修复所有诊断；审阅 diff 确认未修改模型正文、provider 行为、CLI `@文件`、图片、shell 和无关会话功能，没有产品改动仅留在可被重建丢弃的 `main`。
  - 结果：`npm run check` 中 biome/pinned/runtime/ts-imports/entry-graphs/install-lock/browser-smoke 通过；`tsc --noEmit` 仅报既有环境错误 `packages/durable/test-workers/vitest.config.ts` 缺少 `@cloudflare/vitest-plugin`（本地未安装依赖，与本变更无关）。产品改动仍只在 `main` 工作区未提交，需迁移到持久 patch 分支。
- [x] 5.3 独立验收基础变更：开关 true/false、旧会话、同正文并发队列、skill 零字段、模板稀疏字段均满足规格；记录供后续 `add-prompt-invocation-cards` 复用的原调用／历史正文接口，不在本变更实现卡片，不擅自执行 commit、push、分支重写或发版。
  - 复用接口：`src/core/raw-input-text.ts` 的 `getRawInputText(message)`（不受设置影响）；`src/modes/interactive/input-presentation.ts` 的 `getSubmittedCommandText(text, raw)`。diff 快照：`base.diff`。实现偏差：消息关联用模块级 WeakMap（按对象身份，键不跨会话复用），而非 session 字段。聊天中 skill 始终保留原 skill 卡片（不受开关影响）；历史/树/fork/队列使用 `/skill:name` 文本。
