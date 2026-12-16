## 1. 契约与依赖确认

- [x] 1.1 审阅草稿 10 个未提交文件（`git diff` 与 untracked `tool-process-scope.ts`、`host-tool-ownership.test.ts`），确认与只读备份 `~/.local/state/software-expert/ownership-20261216.patch` 字节一致。
- [x] 1.2 核对集成依赖：草稿与 `cf4a396f42` 的 `bash.ts` 都导入 `@earendil-works/pi-agent-core` 的 `registerManagedExecutionCleanup`；该导出只在 `origin/patch/long-turn-runner`（`packages/agent/src/managed-executions.ts`）与 `origin/main`，`origin/patch/process-ownership` 单独 `npm run build` 失败（`TS2305`）。
- [ ] 1.3 在用户批准的依赖组合（`patch/long-turn-runner` + `patch/process-ownership` 或 `ci` 顺序）上构建并跑定向测试。

## 2. 复现与探针

- [x] 2.1 复现 protocol-peer 自证问题：确认 protocol-peer 套件用测试内假 procward，且真实 helper 套件默认 skip。
- [x] 2.2 复现清理竞态：probe `zz-race-probe.test.ts` 复现 abort 后 ipc 子进程仍存活（`alive:true closed:false`）；在 `cancelScope` 顶部置 `scope.closed = true` 后复测 `alive:false closed:true`。另用 `stdio-shape` 探针发现 async 钩子拒绝字符串/缺省 stdio。

## 3. 实现

- [x] 3.1 修 `syncSpawnBinding()`：返回真实 binding 对象并在其上赋值；探针确认 `patched:true` 且 `spawnSync` 经 procward 启动。
- [x] 3.2 修 `host-tool-ownership.test.ts`：`beforeEach` stub `PI_NO_PROCESS_OWNERSHIP` 为 undefined（`vitest.config.ts` 默认 `"1"`），否则 `process_list` 不注册。
- [x] 3.3 修清理竞态（`cancelScope` 置 `closed`）；`spawnNote` 单槽保持现状并记录为已知限制。
- [~] 3.4 协议 peer 与真实 helper 套件已分离并实测通过；其中真实 helper 套件需显式 `PI_HOST_OWNERSHIP_REAL_HELPER`；`agent/dist` 3 个临时 shim 未应用、未提交（任务保留）。
- [ ] 3.5 按批准范围移除 `ShellOwnershipOptions` / `BashToolOptions.ownership` / `PowerShellToolOptions.ownership` 与草稿实际实现一致。

## 4. 验证

- [ ] 4.1 跑定向测试（`process-registry`、`owned-exec`、`owned-bash-tool`、`host-tool-ownership` 等），记录真实结果。
- [ ] 4.2 `npm run check`（完整输出）与依赖组合下构建。
- [ ] 4.3 验证 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP=1` 关闭时零包装行为。
