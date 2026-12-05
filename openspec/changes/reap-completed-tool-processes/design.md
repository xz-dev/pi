## Context

`prepareOwnedSpawn` 统一添加 `--retain-descendants`。读到控制记录 X 时，它把 registry 条目标作 `background`，并兑现 `primaryExit`；后者供 bash 和 `core/exec.ts` 判断命令何时返回。另有 `completion` 等待控制协议与 helper 关闭。`owned-bash-tool.test.ts`、SDK 测试和 `scripts/fixtures/owner/installed-contract.mjs` 都编码了旧的后台存活语义，只改启动参数不够。

## Goals / Non-Goals

**目标：** 普通受管命令不遗留执行资源；保留输出、命令退出码、超时与取消原因；显式后台和共享连接各自拥有明确的结束时刻。

**非目标：** 不引入守护进程、全局 PID 扫描、配置迁移开关或新的后台 API；不改变独立 procward 的 retained 模式或提升各平台现有的 kernel / best-effort 保证。

## Decisions

1. **把清理放在启动该进程的执行路径，而非通用 tool-result 钩子。** bash、PowerShell、用户 `!` 和扩展 `pi.exec` 的受管命令使用 procward 原生 primary-exit 清理（`vendor/procward/docs/contract.md`）。不新增原生协议，不直接 kill helper：杀掉负责收尾的进程不能证明子树已清空。显式 detach 延长的是真实执行，不是已退出的 shell；其任务句柄与取消通道照旧。MCP server 的所有者是连接，保持现有连接级启动/关闭路径独立，不把普通命令的返回逻辑套到每个 RPC。
2. **分别等待命令输出和清理结果。** 继续消费 stdout/stderr、保留既有排空规则与运行时退出码映射；成功终态还须检查 `owned.completion`。X 是主命令的结果，此时普通任务尚未确认结束，可标为 `reaping` 而不是 `background`。合法 S/X/C、EOF 与 helper 关闭共同决定确认结果；原生退出码不替代清理证据，清理也不覆盖命令退出码。取消、timeout 与自然退出竞争时共用同一完成结果，不重复发起回收。
3. **把截止时间绑定到清理阶段，不绑定到命令启动。** 复用 procward 已配置的清理预算与 Pi 有界 drain；覆盖已经收到 X 却收不到 C/EOF 的路径，不把慢命令误杀，也不要用短于原生 grace 的计时器把正常清理报成失败。异常终态同时说明已知命令结果、原终止原因及 `unconfirmed`；已有 registry 条目留下供检查。
4. **沿用当前项目中实际负责进程所有权的组件。** Pi Durable 的执行持久化不是本地 OS 进程树回收机制；本问题的控制端点、清理证明和取消语义在 vendored procward 与 Pi 的 `owned-exec` 中已有对应实现，不移植第二套监督器。产品代码在既有 `patch/process-ownership` 上改；发行验收 fixture 已核实位于 `ci`，独立修改。不新增分支输入。

## Risks / Trade-offs

- 普通 `cmd &` 不再是跨调用启动服务的方式。文档应区分 Pi 管理的后台执行，以及确需独立存活时交给外部服务管理器的进程。
- 返回可能多花一次终止宽限期，这是报告真实完成的代价。平台回退启动诊断在默认与 retained 模式可能不同，须用真实 binary 核对输出，不能过滤用户 stderr 来掩盖差异。
- 避免误改测试层次：安装版 CLI 的旧行为断言需要替换；显式调用 procward `--retain-descendants` 的原生协议测试仍应通过且不应改写。
- 新增能力与未归档 `process-ownership/tool-wrapping` 有历史冲突。同步规格前先将旧变更作为历史基线，再以本次规则修订其普通后台留存要求和示例，核对最终能力库没有相反的 SHALL。
