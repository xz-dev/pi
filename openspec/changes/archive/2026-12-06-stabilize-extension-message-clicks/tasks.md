## 1. 先复现整屏跳动

- [x] 1.1 在 `packages/coding-agent/test/message-origin-rendering.test.ts` 加全屏用例：真实编辑器、非空页脚/挂件、多行草稿、足以滚动的历史。底部点击可见静态报告和长隐藏消息，分别记录标题屏幕行、输入区占用行、焦点和草稿；验证旧实现至少在输入区或标题断言失败，而不是只断言正文出现。
- [x] 1.2 用全屏回归覆盖历史中的标题定位、收起越界、同名标题和标题已离屏的点击；在含紧凑输入区补丁的候选树用 tmux 验证紧凑和手动展开两种输入区状态。

## 2. 在消息外壳判断点击有没有意义

- [x] 2.1 在 `OriginMessageComponent` 生成默认预览时记录有无省略，在同一热区上先判断再切换。用短文本、恰好 10 行、11 行、窄屏软换行、多个文本块、可见图片、隐藏短文及隐藏图片验证：静态点击不触发外层重建/重绘，隐藏消息仍能收起。
- [x] 2.2 为 `MessageRenderer` 返回的组件增加可选的单消息能力声明，并更新 `packages/coding-agent/docs/extensions.md` 和 `examples/extensions/message-renderer.ts`。用同一 renderer 的有/无详情、两态等高、未声明、回退到默认正文以及子控件已处理点击的用例，验证调用计数：已知静态不再调用，实际切换不额外试画，旧插件和子控件仍能正常交互。

## 3. 在原地重排，不触发输入模式切换

- [x] 3.1 在全屏鼠标分发和 `ScrollView` 布局路径中为消息局部切换实现标题定位，不改变通用 `preserveScroll` 的既有行为。用 `packages/tui/test/tui-alt-screen.test.ts` 与消息集成测试验证：隐藏标签/带内边距的标题对齐、展开收起双向夹紧、浮层和已替换布局不调整背后的聊天视口。
- [x] 3.2 把消息局部定位与跟随意图区分，只在真实输出或主动导航时结束临时定位。验证底部展开后的状态/页脚刷新不跳、后续真实输出仍跟随，历史中收到新消息不跳；在三种输入区状态下均保留草稿、焦点和光标。验证主动滚动、手动切换输入区、“回到最新”仍按原行为工作。

## 4. 联合验收

- [x] 4.1 将对应下游补丁组合到同一候选树验证，不覆盖现有热区工作。分别从包目录运行定向测试：`packages/coding-agent` 的 `test/message-origin-rendering.test.ts` 和 `test/chat-viewport.test.ts`，`packages/tui` 的 `node --test test/tui-alt-screen.test.ts`；从仓库根运行 `npm run check`。确认全局展开快捷键、插件子动作和既有点击热区的回归测试仍通过。
- [x] 4.2 在全屏终端复查录屏中的操作：底部带有多行输入和挂件，反复点击静态报告、隐藏长消息、可展开的插件消息。核对静态消息没有可见跳动，长消息优先保留标题行，三者都不自行收起输入区；再主动滚动并返回最新，确认两种导航仍有效。

## 验证记录

- 工作树 `/var/tmp/pi-stabilize-extension-message-clicks` 基于已有 `patch/message-origin`。补丁单独的定向测试通过；原基线已有构建/类型检查错误，包括消息来源类型不一致和型号 fixture 过期，未混进本次修改。
- 工作树 `/var/tmp/pi-stabilize-extension-message-clicks-integration` 含本地已整合的紧凑输入区及其余补丁。定向测试 33 + 75 项、全量 `npm run check` 和 tmux 全屏验收通过。未提交、未推送，另一工作树未提交的热区改动未合入。
