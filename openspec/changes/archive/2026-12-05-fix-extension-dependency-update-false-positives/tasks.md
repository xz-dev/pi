## 1. 用真实锁约束复现

- [x] 1.1 在 `packages/coding-agent/test/package-dependency-updates.test.ts` 的本地 registry 夹具中加入两扩展共享浮动依赖、Bun 锁中另有精确要求的场景；在修复前重现“检查有候选 → 实际更新无变化 → 新实例仍提示”，记录前后依赖版本与锁文件摘要，不读取真实用户目录。
- [x] 1.2 加入两组对照：仅放宽精确要求时原依赖可以前进；不放宽、但为其中一个扩展增加另一项可升级依赖时只有后者前进。用发行版对应的真实 Bun 验证，而非仅断言调用参数。

## 2. 统一通知和更新的候选

- [x] 2.1 在受管 Bun 的 registry 依赖路径中保留候选与扩展、实例、旧版本及目标版本的对应关系，在仅含清单、文本锁和项目级求解配置的临时副本中批量执行 `bun update --lockfile-only --ignore-scripts`，并结构化比较锁；验证零候选与离线不调用，每个有候选的安装根仅预演一次，检查前后安装树、清单与锁不变、没有生命周期脚本标记且临时副本被清理。
- [x] 2.2 让通知和显式更新使用同一组锁 diff 确认的候选；用全受限、混合、共享、同名多版本、作用域包名和仅本体更新用例验证逐项归属。对无法归属的锁差异、拓扑重排、副本求解失败或锁格式变化，验证不会据此报“可更新”或“已是最新”，也不误吞独立的本体更新。

## 3. 按实际结果汇总

- [x] 3.1 在依赖更新后从相应扩展重新解析已安装版本，向 CLI 提供逐项结果或警告；在 `packages/coding-agent/test/package-command-paths.test.ts` 验证仅依赖变化、候选执行后全未动和部分成功，不混淆扩展数与依赖数，原生命令失败仍报告错误。
- [x] 3.2 串起“新会话检查 → `pi update --extensions` → 再开新会话”的隔离回归，同时验证指定单个扩展时不会更新无关候选。锁约束不变时通知收敛；约束随后解除时能重新发现更新；不依赖跨会话忽略记录。

## 4. 交付验证

- [x] 4.1 在 `docs/updating.md` 说明启动提示是当前约束下的预期、命令输出是实测结果。对照上面三个 CLI 结果（升级、未动、部分成功）核对示例，不建议用户删除或编辑锁文件。
- [x] 4.2 从 `packages/coding-agent` 用 `PI_TEST_PACKAGE_MANAGERS=bun` 运行依赖回归文件（覆盖 hoisted 和 isolated），并运行 CLI 与通知的定向测试；用 npm/pnpm 的现有相关用例检查非目标路径未退化。根目录运行 `npm run check`，记录命令与结果。

## 验证记录

- `PI_TEST_PACKAGE_MANAGERS=bun node ../../node_modules/vitest/dist/cli.js --run test/package-dependency-updates.test.ts`：104/104 通过（hoisted 与 isolated）。
- `PI_TEST_PACKAGE_MANAGERS=npm node ../../node_modules/vitest/dist/cli.js --run test/package-dependency-updates.test.ts`：63/63 通过。
- `PI_TEST_PACKAGE_MANAGERS=pnpm node ../../node_modules/vitest/dist/cli.js --run test/package-dependency-updates.test.ts`：51/51 通过。
- `node ../../node_modules/vitest/dist/cli.js --run test/package-command-paths.test.ts -t 'dependency|selected extension'`：6/6 通过。
- `node ../../node_modules/vitest/dist/cli.js --run test/interactive-mode-package-updates.test.ts`：1/1 通过。
- `node ../../node_modules/vitest/dist/cli.js --run test/bun-lockfile-updates.test.ts`：7/7 通过。
- 根目录 `npm run check`：退出 1；55 个 TypeScript 错误全部属于已知 model-catalog fixture drift（`claude-sonnet-4-5`、`gemini-2.5-flash`、`glm-4.6v`、`glm-5.3-highspeed`），0 个非 catalog 错误，且本次修改文件无错误。该孤立 patch 分支不包含独立的 downstream retired-model-fixtures 补丁。
- 用真实 `~/.pi/agent/npm` 的隔离副本和最小 settings（仅 `npm:pi-mcp-adapter`、`npm:pi-web-access`，真实 Bun 1.4.5）调用最终 `checkForAvailableUpdates()`：返回 `[]`，不再出现原始 `(dependencies)` 误报；检查后临时副本已删除。
- `openspec validate fix-extension-dependency-update-false-positives --strict`：通过；`git diff --check`：通过。
