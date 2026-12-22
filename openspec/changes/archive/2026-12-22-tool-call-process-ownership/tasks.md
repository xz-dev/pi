## 1. 契约与依赖确认

- [x] 1.1 审阅草稿 10 个未提交文件（`git diff` 与 untracked `tool-process-scope.ts`、`host-tool-ownership.test.ts`），确认与只读备份 `~/.local/state/software-expert/ownership-20261216.patch` 字节一致。
- [x] 1.2 核对集成依赖：草稿与 `cf4a396f42` 的 `bash.ts` 都导入 `@earendil-works/pi-agent-core` 的 `registerManagedExecutionCleanup`；该导出只在 `origin/patch/long-turn-runner`（`packages/agent/src/managed-executions.ts`）与 `origin/main`，`origin/patch/process-ownership` 单独 `npm run build` 失败（`TS2305`）。
- [x] 1.3 在 509 组合树（`origin/main 5f68407de5`）上完成 A/B 与定向测试。

## 2. 复现与探针

- [x] 2.1 复现 protocol-peer 自证问题：确认 protocol-peer 套件用测试内假 procward，且真实 helper 套件默认 skip。
- [x] 2.2 复现清理竞态：probe `zz-race-probe.test.ts` 复现 abort 后 ipc 子进程仍存活（`alive:true closed:false`）；在 `cancelScope` 顶部置 `scope.closed = true` 后复测 `alive:false closed:true`。另用 `stdio-shape` 探针发现 async 钩子拒绝字符串/缺省 stdio。

## 3. 实现

- [x] 3.1 修 `syncSpawnBinding()`：返回真实 binding 对象并在其上赋值；探针确认 `patched:true` 且 `spawnSync` 经 procward 启动。
- [x] 3.2 修 `host-tool-ownership.test.ts`：`beforeEach` stub `PI_NO_PROCESS_OWNERSHIP` 为 undefined（`vitest.config.ts` 默认 `"1"`），否则 `process_list` 不注册。
- [x] 3.3 修清理竞态（`cancelScope` 置 `closed`）；`spawnNote` 单槽保持现状并记录为已知限制。
- [~] 3.4 协议 peer 与真实 helper 套件已分离并实测通过；其中真实 helper 套件需显式 `PI_HOST_OWNERSHIP_REAL_HELPER`；`agent/dist` 3 个临时 shim 未应用、未提交（任务保留）。
- [x] 3.5 保留旧入口类型/调用兼容（`ShellOwnershipOptions` 与 `ownership` 选项），经同一 host scope 路由，不恢复第二套归属机制。

## 4. 验证

- [x] 4.1 跑定向测试：509 组合树上 `sdk-process-ownership` 43、`host-tool-ownership` 协议 peer 5 / 真实 helper 4、`owned-exec` 34、`owned-bash-tool` 1|8 skipped、`process-registry` 6、`process-tools` 4。
- [x] 4.2 509 组合树上 `npm run check` 退出 0（biome 修复后）。
- [x] 4.3 验证 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP=1` 关闭时零包装行为。2026-12-22 在本地重建 30a7648e65 上：`sdk-process-ownership.test.ts` 与 `host-tool-ownership.test.ts` 共 39 passed、6 skipped（跳过的是需 `PI_HOST_OWNERSHIP_REAL_HELPER` 的真实 helper 套件）；以真实 procward 运行真实 helper 套件 6 passed、10 skipped（跳过的是协议 peer 套件）。关闭时不注册 process_* 工具，bash、user_bash 与 pi.exec 直接执行，`--no-process-ownership` 不向子进程传递 `PI_NO_PROCESS_OWNERSHIP`。
