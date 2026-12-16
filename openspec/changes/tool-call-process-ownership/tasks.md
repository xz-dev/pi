## 1. 契约与依赖确认

- [x] 1.1 审阅草稿 10 个未提交文件（`git diff` 与 untracked `tool-process-scope.ts`、`host-tool-ownership.test.ts`），确认与只读备份 `~/.local/state/software-expert/ownership-20261216.patch` 字节一致。
- [x] 1.2 核对集成依赖：草稿与 `cf4a396f42` 的 `bash.ts` 都导入 `@earendil-works/pi-agent-core` 的 `registerManagedExecutionCleanup`；该导出只在 `origin/patch/long-turn-runner`（`packages/agent/src/managed-executions.ts`）与 `origin/main`，`origin/patch/process-ownership` 单独 `npm run build` 失败（`TS2305`）。
- [ ] 1.3 在用户批准的依赖组合（`patch/long-turn-runner` + `patch/process-ownership` 或 `ci` 顺序）上构建并跑定向测试。

## 2. 复现与探针

- [ ] 2.1 复现 protocol-peer 自证问题：确认 protocol-peer 套件用测试内假 procward，且真实 helper 套件默认 skip。
- [ ] 2.2 复现清理竞态：abort 后 `scope.closed` 之前 `spawn` 的 group pid 与 `spawnNote` 单槽，先用探针复现再改。

## 3. 实现

- [ ] 3.1 修 `syncSpawnBinding()`：直接修补真实 `process.binding("spawn_sync")` 对象的 `spawn`，加测试断言 `spawnSync`/`execSync` 实际被接管。
- [ ] 3.2 修 `host-tool-ownership.test.ts`：`beforeEach` stub `PI_NO_PROCESS_OWNERSHIP` 为 undefined（`vitest.config.ts` 默认 `"1"`），否则 `process_list` 不注册。
- [ ] 3.3 修清理竞态与 `spawnNote` 归属（按 2.2 复现结果）。
- [ ] 3.4 拆分协议 peer 与真实 helper 测试并让真实 helper 套件在具备 helper 时实际运行；移除任何 `agent/dist` 临时 shim。
- [ ] 3.5 按批准范围移除 `ShellOwnershipOptions` / `BashToolOptions.ownership` / `PowerShellToolOptions.ownership` 与草稿实际实现一致。

## 4. 验证

- [ ] 4.1 跑定向测试（`process-registry`、`owned-exec`、`owned-bash-tool`、`host-tool-ownership` 等），记录真实结果。
- [ ] 4.2 `npm run check`（完整输出）与依赖组合下构建。
- [ ] 4.3 验证 `--no-process-ownership` / `PI_NO_PROCESS_OWNERSHIP=1` 关闭时零包装行为。
