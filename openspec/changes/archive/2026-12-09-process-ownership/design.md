## Context

pi 当前在 `packages/coding-agent/src/core/tools/bash.ts`（`child_process.spawn`）、powershell tool、MCP server 启动等处直接 spawn 子进程；取消依赖 AbortSignal → kill，`cmd &` 的后台进程在 tool call 结束后脱离控制。启动入口为 `src/cli-entry.ts` → `src/cli.ts`，无 bootstrap 分层。native 资源已有按平台分发机制（`getEmbeddedAssetPath("native")`，见 `src/config.ts`）。

procward（`~/Code/Linux/procward`，xz-dev/procward）v0.1.1 提供：`run [options] -- <cmd>`（grace 6s / fatal-grace 3s / cleanup-deadline 7.5s 可配）、`--control-fd <fd>`（Unix domain socket，`PROCWARD/1 CANCEL` → `S`/`X`/`C <scope>` + EOF）、lifecycle pipe 契约（`PROCWARD_PROTOCOL=1` 等 5 个环境变量 + READY 记录）、owner-loss 自动清理、嵌套默认支持、Linux/FreeBSD/Windows 内核级（cgroup/pidfd/Job）、Darwin best-effort。契约细节见 procward 仓库 `docs/contract.md`；pi 集成契约见其 `openspec/changes/extract-procward-core/specs/pi-integration-contract/spec.md`（本 change 的落地对象）。

## Implementation gate: Transparent ownership

用户最新澄清：只监管常规进程，其他行为保持与未集成 procward 时一致，不让会话退出后仍有常规后代遗留给 pid1。本 change SHALL 保留原有输出、退出码、交互、超时/取消、tool 返回时机及后台命令存活语义；不把托管扩展为防恶意逃逸的安全沙箱。

直接把原 shell 作为默认 `procward run` 的 primary 会在 shell 退出后触发树清理，不足以满足上述透明性。不得用提前结束后台工作来适配实现。

用户已明确授权同时修改 `~/Code/Linux/procward`，修改直接落在该仓库 `main`，修复验证后必须发布包含改动的新版本。pi 随后固定到该 release 对应的源码 commit 重新编译；不下载 release 二进制。扩展任务模式时保留默认 `run` 行为，不另造长期 keeper 框架。

真实 Linux 生命周期差分须在独立内核 VM 中验证。pi 的普通 Node 协议 peer/observer 测试可独立运行，但不能替代 procward 的原生验收。

## Goals / Non-Goals

**Goals:**

- pi 进程树在 pi 任意退出路径下被整树带走（内核级，Darwin best-effort 除外）
- AI 可列出/取消受管任务，含 tool call 已返回但后台孤儿仍存活的
- procward 源码进 pi 仓库，构建期编译，不依赖外部 release
- opt-out 后与现状完全一致，零额外依赖

**Non-Goals:**

- 不做跨 pi 会话的进程接管（pi 死后孤儿由顶层 procward 清理，不转移给新 pi）
- 不做资源计量（CPU/内存）类监控，仅生命周期管理
- procward 默认 `run` 的行为保持不变；所需透明任务能力在用户已授权的 procward `main` 中实现、验证并正式发版后，由 pi 更新源码 pin 复用
- 不覆盖 macOS 内核级保证（上游明确 best-effort，如实标注）
- 不为 RPC/print 等非交互模式做特殊 UI（进程工具是普通 tool，各模式自然可用）

## Decisions

### D1. 两层所有权：顶层自托管 + 每 tool call 一层

```
procward (顶层, pi re-exec 自身)
└─ pi (内层, 消费 bootstrap marker)
   ├─ procward (bash tool call, --control-fd A)
   │  └─ bash -c "npm dev &" + 后台 npm + 孤儿
   ├─ procward (MCP server, --control-fd B)
   └─ procward (process_kill 目标, CANCEL)
```

顶层负责"pi 退出带走一切"；每 tool call 层负责"单任务取消 + 后台孤儿跟踪"。嵌套由 procward 原生支持。替代方案（只顶层、只 tool 层）分别失去单任务取消与整树兜底，故两层都要。pi 正常退出 = 内层退出 → 顶层 owner loss → 各 tool 层连带清理；pi 被 kill -9 亦同（顶层独立于 pi 存活）。

### D2. Bootstrap re-exec 与 handoff 验证

`cli-entry.ts` 最前置加轻量 bootstrap 段（不 import 完整 CLI 图）：

1. 解析 argv 中的 `--no-process-ownership` 与 `--`、环境 `PI_NO_PROCESS_OWNERSHIP`——手写极简扫描，不加载参数解析库，正确处理"flag 作为其他选项的值"（记录：凡出现在 `--prompt <值>` 等带值参数的值位置或 `--` 之后的不算开关；对未知带值参数，bootstrap 只识别一小撮已知带值 flag 白名单，其余裸 flag 后跟非 `--` 开头 token 不吞并——edge case 由 cli.ts 二次权威解析兜底，bootstrap 误判只影响是否多包一层，不影响语义）。
2. 已托管判定：存在 `PROCWARD_PROTOCOL=1` + `PROCWARD_LIFECYCLE_FD` + 本进程私有 one-shot marker（`PI_PROCWARD_BOOTSTRAP=<contract_id>` 之类，具体名实现定）且 READY 记录验证通过（launch ID 匹配环境、primary PID 等于自身 PID、Unix `getppid()` 匹配 owner）→ 这是自己的 handoff，消费 marker 后直接进内层。
3. 有 `PROCWARD_*` 环境但非自己 marker（外部 procward / 嵌套 pi）→ 不消费，进"已托管但需加自己层"路径。
4. opt-out 或 handoff 验证失败 → 按对应路径处理；opt-out 时剥离 marker 环境变量后加载完整 CLI。
5. 未托管且开启 → 创建 socketpair + one-shot marker env，`execvp(procwardBin, ["procward", "run", "--", argv0, ...argv])`。exec 失败（二进制缺失/权限）→ 显式报错并指向 opt-out，fail closed。

替代方案：pi 不 re-exec 而是派生 procward 做 subreaper 再把自己移入——需要 PR_SET_CHILD_SUBREAPER 配合且跨平台一致性差；re-exec 是 procward 契约的标准形态。外层失败语义（找不到二进制即拒启）沿用上游集成契约的 fail-closed 要求。

### D3. Tool call 包装点：统一 spawn seam

不在每个 tool 里散改。选两个收敛点：

- **bash/powershell/managed tool execution**：`bash.ts` 的 `resolveSpawnContext`/`spawn` 一带已有 `BashSpawnHook` seam；新增 ownership 模式的 hook：创建 Unix socketpair → spawn `procward run --control-fd <fd> -- <原 spawn 行>` → 读 `S` 后注册 registry → 原 wait/abort 流程不变（AbortSignal 触发时写 `CANCEL` 替代/叠加原 kill 语义，取 procward 清理结果为准）→ 进程结束后按 X/C/EOF 判定 confirmed/unconfirmed，若仍有后台后代则保留 registry 条目为"后台存活"（通过 C 之前 procward 不退出 / 或其 ppid 仍为该 procward 判定，实现取可靠者）。
- **MCP server**：MCP 启动路径（`spawn` stdio server 处）同样注入该 seam。

替代方案：在 AgentSession 层包一层统一 spawn 代理——覆盖不了 MCP 等非 tool 路径，故选 spawn seam 直改。

### D4. Registry 与进程工具实现

`core/` 新增 `process-registry.ts`：`{ id（自增/uuid）, command, purpose（tool call 来源描述 + 触发消息摘要）, procwardPid, controlFd/socket, status: running|background|reaping|unconfirmed, startedAt, descendantCount? }`。`process_list`/`process_kill` 实现为普通内置 tool（`core/tools/process-list.ts`、`process-kill.ts`），schema 与描述同现有 tool 风格；ownership 关闭时不注册。数据全部来自本进程 registry，不与 procward 通信枚举（procward 契约无 list 命令）——decendantCount 等可选字段尽力而为。CANCEL 后按 D3 的判定规则回填状态。用户已确认沿用任务启动时的 grace、fatal-grace 与 cleanup-deadline 配置：`process_kill` 只收任务 id，不提供单次 grace 覆盖，不扩展原生控制协议。

### D5. Vendoring 与构建

- `git subtree add --prefix vendor/procward ~/Code/Linux/procward（远端 git@github.com:xz-dev/procward.git） <pin>`；后续 `git subtree pull` squash 更新。
- 构建脚本（根 `package.json` + 分发打包脚本）前置：若 `vendor/procward/Cargo.toml` 存在且 `cargo --version` 可用 → `cargo build --release --manifest-path vendor/procward/Cargo.toml --target <triple>`，产物 copy 到与 native 资源同构的 `resources/procward/<triple>/procward`；无 cargo → 打包不含 procward 并在构建输出警告（CI 必需 cargo，开发者可用 opt-out）。
- 运行时解析顺序：`PI_PROCWARD_BIN` 显式路径 → 平台资源路径 → PATH（开发场景）。解析不到且 ownership 开启 → fail closed 诊断。

替代方案：npm postinstall 编译（污染安装期、离线安装挂）；prebuilt 二进制提交进 repo（diff 污染、平台矩阵翻倍）。均弃。

**构建期开关**：构建脚本读 `PROCWARD`（默认 `1`）。`PROCWARD=0` 时：跳过 cargo 编译、不产出资源目录、编译期常量（如 `process.env.PI_EMBED_PROCWARD` 之外的构建注入或 ts define）使运行时代码树抖（tree-shake）掉 ownership 入口——启动直接走 opt-out 路径，工具不注册，二进制缺失不再显式失败（因为入口已不在）。Gentoo ebuild（外部仓库，另行同步）加 `IUSE="+procward"`，off 传 `PROCWARD=0` 并跳过 cargo/rust 依赖声明。运行时 opt-out（flag/env）与构建期开关双轨并存：前者用户级临时，后者分发级永久。

### D6. 平台策略

首期目标 Linux x64-gnu（本机 + CI 现有矩阵）；macOS/Windows 的 vendored 编译与资源矩阵随后补（procward 本体已支持，仅 pi 侧打包矩阵问题）。Darwin 的 best-effort scope 如实透传到 `process_kill` 结果与文档。

### D7. 共同关闭接口的独立产品补丁

用户于 2026-11-11 明确选择独立公共补丁 `patch/session-shutdown-contract`，不扩展 `agent-run-failure-seam` 的职责。该补丁 SHALL 只持有真实的永久关闭准入、既有操作的独立同步取消、可等待 disposal 与手动压缩准入/控制器开始边界；SHALL NOT 依赖 procward、managed execution 引擎或后台压缩状态。

资源链（model → SingleExe → ownership）与 managed 链（agent-run-failure-seam → managed → 后续功能）SHALL 继承同一个公共补丁 tip，使用既有 `CHAIN_EDGES` 和真实前驱范围表达依赖。公共补丁先于两条链组合；ownership 仍保留真实 SingleExe 前驱。managed 引擎清理、async-compaction 的锁/代次与后台摘要取消、ownership 的提前关闭原生准入及有界等待 SHALL 分别由其所属补丁维护。

实际完整向量已证明：两侧从无共同关闭接口的上游基线各自重写 dispose/compact，即使复制相同检查或挪动锚点也仍冲突。新增公共补丁用于建立生产接口的真实共同历史，不是 resolver、accumulated/compat 分支或新的运行时管理框架。后续候选 MUST 先通过独立临时目标上的零冲突范围应用证明，再执行保留原消息/顺序/数量及原生 graft 的级联，并重新运行完整向量；不得在组合 main 上修补或以更改取消/压缩语义换取自动合并。

## Risks / Trade-offs

- [bootstrap 误判 `--no-process-ownership` 位置] → bootstrap 白名单式极简解析 + cli.ts 权威二次解析；spec 已覆盖"值位置不算开关"场景，测试钉死
- [每 tool call 多一层进程，延迟与 PTY 行为差异] → procward 非 PTY 模式（`--control-fd` 任务模式不建 PTY）开销为一次 fork+exec ~ms 级；交互式 bash tool 需验证 TTY 透传，task 模式继承 stdio 设计上保留 TTY 语义，e2e 冒烟覆盖
- [CANCEL 与现有 AbortSignal 双路径竞态] → 取消统一收敛到写 CANCEL + 等待 X/C/EOF；旧 kill 路径仅作 procward 缺席时的 fallback（opt-out）
- [孤儿判定误报（进程退出但 C 语义混淆）] → 以传输记录（X 后有 C + EOF）为唯一 confirmed 依据；不确定一律标 unconfirmed，宁保守
- [subtree 更新冲突/体积（procward third_party）] → subtree squash 单 commit，冲突时重 add；体积一次性 ~MiB 级可接受
- [Windows/macOS 打包矩阵延期] → 首期 Linux-only 资源，其他平台检测不到二进制时按"缺失即显式失败 + opt-out 提示"处理，不静默
- [vendored 版本漂移（pi 期望契约 v1，上游 v2）] → 解析二进制时校验 `procward --version`/契约握手，不匹配显式失败指向 opt-out

## Migration Plan

新分支 `patch/process-ownership`（runtime 代码+测试），workflow/打包脚本改动按仓库规则拆 `ci` 分支；完成后按 sync 流程进 main 并触发 publish。回滚 = 移除 patch 分支或 `--no-process-ownership`。默认开启对用户是一次性行为变化（子进程开始被整树清理），README/changelog 显著说明。

## Open Questions

- `PI_PROCWARD_BOOTSTRAP` marker 环境变量的最终命名与格式（实现时定，不影响契约形状）
- 后代存活的精确探测方式（procward 进程存续 vs C 记录时序）——实现期以 fixture 实测定，spec 已按"尽力而为字段 + 状态机"约束
- MCP server 的 stdio JSON-RPC 与 `S` 记录在 socket 上的时序（先 S 后 RPC 流）在慢启动 server 下的表现——e2e 验证，必要时对 MCP 路径延迟注册
