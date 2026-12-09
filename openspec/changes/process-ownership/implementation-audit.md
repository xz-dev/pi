# Implementation audit — 2026-11-09

## Current checkpoint — 2026-11-13（活动上游 1.5.2 交付）

本节仅记录已观察事实；下方记录保留为历史。

- 用户要求完成全部遗留后再做一次 sync 与发版。清单与决定：6.1 在 VM 中复现红色证据；“安装件 SDK/MCP 覆盖”不在 spec 验收内，不做；env-process-output-drain 改为在上游上的一个小修复。
- 移到活动上游 `d36266e0`（1.5.2）：ci 以普通 merge 提交 `e8068435` 合入（保留 fork 测试步骤；已发布 changelog 检查从上游取标签；采用上游 release-packages 及其测试；构建加入 #12012 的 `--compile-autoload-package-json`），再以 husky 钩子提交 `0e086f8e` 删除三个 Windows 探针 workflow 及其脚本。`patch/session-shutdown-contract` 及 19 个后继分支用 `rebase-live.py` 机械重放（作者/消息/顺序/arity/native graft 保留），冲突按显式规则解决（main.ts 保留上游 `resolveModelScopeWithDiagnostics` 取提交的 signal；build:binary 保留 #12012 标志；依赖列表按键三方规则）。`patch/env-process-output-drain` 的 5 个提交与上游 b48c675a 部分重复，先把分支自己的链路测试原样移到未改动的上游（4 绿 2 红：链路永不排空时命令不结束），再以单个提交 `6c895714` 取代（退出后至多 1 MiB 不等链路，循环在截止前取已排队消息），cargo test 21/21、fmt/clippy 干净。
- process-ownership 新增：`f4a25c71`（bun argv 期望含 #12012 标志）；`c95a2899`（husky 钩子）process_list/process_kill schema 快照、列表内容、reaping 与 unconfirmed 转换、managed execution 组合测试（去掉 reaping 赋值与改描述的消融使 4 项中 3 项变红）；`ad2cdaed`（husky 钩子）external-repeat 的第二个 SIGTERM 改为在子进程报告第一个已送达后才发（候选 `43386760577` 的 validate-source 曾因两个紧邻 kill() 合并为一个待处理信号而失败）；对 8761b182 行为仍红，40 个忙循环加 6 路并行 30/30。产品代码未变。
- 6.1：同一个 ownership 开/关差分测试（owned-bash-tool）配源码构建的 procward v0.2.1（task mode 之前）在独立内核 VM 中 cgroup/fallback 各 5/10 失败，配内置 v0.3.3 各 10/10 通过（`live-final1/task-6.1-red-green.json`）。
- 最终树 `25137cd8`（组合 `663e4f8b`）：本地 Node 22 门禁除已知 ZFS utf8only 项外全绿，clean-source 0；同树 linux-x64 二进制的全系统 VM：owner-loss（cgroup/fallback）、owned-bash 10/10（两种模式）、tmux 交互冒烟、Bun 内置 skill 全部通过。release-candidate `43402247698` 全部成功（darwin-arm64 两次容量取消后重跑成功），12 个 accept 全绿，独立 14 目标 smoke 核验全部通过（Windows 三目标六行、Node/Bun 各 10/10）。
- 所有权历史：54 个 first-parent 提交，52 个重放提交作者/消息/arity 一致，5 个 native graft，vendor 树等于 v0.3.3 标签树；新 bundle 绑定真实前驱（`ownership-live-history.json`）。
- 交付：22 个 ref 以精确租约原子推送，Upstream Sync `43434940497` 在 `d36266e0` 成功，main `616bf29f`（1.5.2）树等于 `25137cd8`。活动上游已到 `927cf8aa`（又 12 个提交，仍为 1.5.2），只读重放重建成功，由常规定时 sync 带入。
- 发布：publish `43438805872` 第 5 次尝试成功（darwin-arm64 四次因容量未被接单，仅重跑失败作业）。`xz-v1.5.2-xz.427.1.g616bf29f`：Latest、非 draft、immutable、19 个资产，标签指向 `616bf29f`。父会话独立核验（`live-publish/publication-ledger.json`）：gh release verify 通过，verify-asset 19/19，SHA256SUMS 17/17，14 个 zip 的 attestation 均来自该 run 与 `616bf29f`，binary-acceptance 14 个目标命令全为 0，独立 14 目标 smoke 全部通过（含 darwin-arm64；Windows 三目标六行、Node/Bun 各 10/10）。未在开发机上运行新 pi。临时验证分支 `ci-probe/windows-interop-20261111` 已以精确租约删除。
- 任务 28/28。按决定保留的残留：Gentoo ebuild 只在本地；处于 Ctrl+Z 挂起时 owner 消失，UI 可能短暂恢复后再有界退出（已写入 ci 文档）；重复信号到强制退出之间最多 250 ms；安装件 SDK/MCP 覆盖不属 spec 验收。

- procward v0.3.3 正式发布 `43210514796` 成功（immutable，25 个资产）；父会话独立认证 `/var/tmp/procward-v033-gates/consumer-verification-ledger.json`：gh release verify、49 项全部通过、attestation 均来自该 run、标签提交 `523a9033`。Pi owning 分支以 `git subtree pull --squash` 固定到该标签（`717e9449`，vendor 树等于 523a903 树），不使用 release 二进制。
- 生产交付在冻结上游 U=`e8ec2029`：23 个 ref（ci 快进、22 个 patch 分支更新、新建 `patch/session-shutdown-contract`）以逐 ref 精确租约原子推送，Upstream Sync `43251699577` 成功，main 树等于本地真实组合 `0cb96df7`。该 main 的 publish `43256658464` 在 validate-source 失败：`native-term-repeat` 中 procward 的 TERM 先于 worker 发布 owner loss 到达主线程，第二个 TERM 仍跳过关闭钩子。
- 随后的修复 `8761b182` 在有已验证 owner 时让所有重复信号都不再强制退出；交付后复核发现这改变了上游行为（默认开启时，用户或进程管理器重复 SIGTERM 而 owner 存活、钩子挂起时不再退出）。其 publish `43271167251` 在发布前被取消，没有产出 release。纠正提交 `05cd014f`：重复信号照旧强制退出，只有 worker 在 250 ms 窗口内报告 owner loss 时才改由绝对 owner-loss 期限约束。新增 print/rpc 两个开启 ownership 的用例（外部重复 SIGTERM、钩子挂起），在 `8761b182` 上 2/2 红、修复后绿；信号相关 8 个文件 Node 22 与 Node 26 多轮全绿，40 个忙循环负载下 6/6 通过。
- 行为差异（需用户知悉）：有 owner 时，外部重复信号到强制退出之间多出最多 250 ms。
- U 上第三次交付：仅 `patch/process-ownership` 精确租约 `8761b182 → 05cd014f`，Upstream Sync `43287933232` 成功，main `9730a5e4`（1.5.1）树等于本地真实组合 `4d4118ca`。该树本地门禁：Node 22 build、coding-agent/durable test.sh、check、clean-source 全绿，other 仅已知 ZFS utf8only 环境项。同树 linux-x64 二进制的全系统 VM：owner-loss（cgroup/fallback，print-kill/print-term/interactive-kill，钩子约 2 s、退出约 2.05 s、无遗留）、owned-bash 10/10（两种模式）、tmux 交互冒烟、Bun 内置 skill 全部通过。
- 该 main 的 publish `43291837150`：validate-source 通过；darwin-arm64 四次因托管 macOS arm64 容量未被接单而取消（注解 “not acquired by Runner”），按用户决定仅重跑失败作业，第 5 次尝试全部成功。发布 `xz-v1.5.1-xz.424.1.g9730a5e4`：Latest、非 draft、immutable、19 个资产，标签指向 `9730a5e4`。父会话独立核验（`/var/tmp/pi-windows-pi-adapter-evidence-20261112/final-delivery5/publication-ledger.json`）：gh release verify 通过，verify-asset 19/19，SHA256SUMS 17/17，14 个 zip 的 attestation 均来自 run `43291837150` 与源提交 `9730a5e4`；binary-acceptance 14 个目标全部命令为 0；独立 smoke 核验 14 个目标全部通过（含 darwin-arm64；Windows 三个目标六行、Node/Bun 各 10/10）。未在开发机上运行新 pi。
- Windows x64 安装链在 `0cb96df7` 上 `43241721742` 独立核验通过（nonadmin、无 override、六行、Node/Bun 各 10/10）；release-candidate `43238896724`（`0cb96df7`）除 darwin-arm64 外 12 个目标 smoke 全部独立核验通过。`4d4118ca` 与 `0cb96df7` 的差异仅为上述信号修复与测试。
- 已知残留：`native-term-repeat` 等用例在 owner loss 写入后立即连发 TERM/CONT 时，Node 可能先处理 CONT 而 worker 尚未读到 loss，交互模式会短暂恢复 UI（退出仍在约 5 s 内）。本地 6 路并行约 1/36 复现，远端尚未出现；用户决定作为已知残留记录，fg 恢复保持不变。测试提交 `f695cf27`（按子进程自身 exit 计时）与 `275cf3d9`（仅在 CONT 处理时关闭已 pending 时断言 UI 不恢复，有界退出与钩子仍处处断言），6 路并行 30/30；ci 文档 `f9535972` 记录 250 ms 窗口与该残留。两个 ref 已精确租约快进推送（ci `da4a6fb0 → f9535972`，PO `05cd014f → 275cf3d9`），未调度 sync；本地重放树 `6534973d` 门禁同上。main 要在下一次成功 sync 后才含这两处变更（产品代码不变）。
- 活动上游 `d36266e0`（1.5.2，领先 U 157 个提交）的只读本地重放在 ci squash 步骤冲突（`.github/workflows/ci.yml`、`scripts/build-binaries.sh`、`scripts/release-packages.mjs` 及两个 modify/delete）。定时 sync 在 ci 变基到活动上游之前会失败且不改动 main；该变基是后续常规 sync 工作，尚未开始。
- 任务核对（按各任务字面验证，证据均在交付树 `4d4118ca` 上）：本轮勾选 18 项，共 23/28。2.4 的 “guardian 通知” 按用户移除 guardian 机制的决定改为 procward owner-loss 通知；5.3 按已决定的下游说明位置（rebuild-from-inputs 拒绝 patch 修改 `packages/*/CHANGELOG.md`）改写。当时未勾选的 3.1、3.3、4.1、4.5、6.1 已在 1.5.2 交付中补齐（见上方 2026-11-13 活动上游一节），现为 28/28。SDK/MCP 安装件覆盖按用户决定不属 spec 验收；Gentoo ebuild 按用户决定保留在本地。

## Historical checkpoint — 2026-11-12

本节仅记录已观察事实；下方原记录保留，不用局部成功替代最终安装、原生或发布验收。

- 真正 Pi Windows bootstrap 已取得四格实机结果：`43069551434` 的 Node 22.22.2/Bun 1.4.4 × x64/arm64 全部成功。父会话逐格核验 5047 份实际 checkout 输入、fixture/workflow、源码构建的 native/addon PE 架构与静态 CRT、六个真实用例及零 guard/rescue。覆盖默认外层仅重启一次、原生 live parent/完整 16 位 FILETIME、健康状态超过七秒、错误 owner、真实 creation token 一位变异、owner 丢失后的实际管道关闭及继承 opt-out；三份 CRLF 按仓库明确 Git attributes 绑定，而非修改产品源文件。此结果绑定 owning `4cbafa69a3852141d06291ed3192a4c158f1244c` 与真实组合 `3abe98cb9cfea90263484141cf7d6e610fcd4920`，不是完整 CLI/TUI、task、SDK/MCP 或发布验收。
- Pi 原生接口直接复用现有 Windows Node-API addon，不把 HANDLE 当 CRT fd，不经 JS Number 舍入 FILETIME；原有单 Worker 和 2s/5s/7s 边界未扩展。159 项连接测试和另行显式开启 Bun 的 63 项通过，两组不相加计数。Cargo 工作目录回归通过红→绿 10 项受控脚本测试关闭，使唯一源码 builder 读取 native 项目本身的静态 CRT 配置。此前 39 项 own first-parent 的原作者/消息/顺序/arity、三个 native secondary subtree 与有真实前驱要求的 bundle 已重验；证据 `/var/tmp/pi-windows-pi-adapter-evidence-20261112/{ownership-39fp-final-history,actual-pi-windows-parent-verification}.json`。
- 当前 owning 已追加正常 hook 提交 `11f800f21b5bae3bf6006cc22db88cf6808dfc04`，共 40 项 own first-parent：去除真实 task 入口的临时 Windows 拒绝，直接复用已验证的 native CRT fd3；Bun 的用户可见 primary result 与 full-u32 native X/completion 分离。受控真实 adapter/exec/bash/registry 测试 50 pass、9 项既有 VM skip，完整 check 与正常 hook 通过；这不是 Windows task 实机验收，39 项旧 bundle 也不覆盖该新提交。
- 真正 exec/bash direct-versus-owned 首轮 `43074781528` 已完成失败：四格各前八项实际 exec/bash 的 I/O/argv/cwd/env、7/256/high/max-u32 对照均通过，completion 保持完整 u32；Bun 1.4.4 对 256/high/max 的实际直接结果分别为 0/152/255，Node 保持全值。随后 direct baseline 自身以 101 失败：旧 retained workload 明确调用 stdin.read_exact 读取一字节，而 execCommand 原本就提供 ignore stdin；不是包装后行为差异。保留原失败及逐格结果，没有把背景存活/CANCEL 当作通过。
- 仅在真实 ci 普通提交 `a61b2fa028af8c2c0636b4214cac857213c9a57f` 修正该 fixture 的调用：direct/owned 两侧都用真正 bash 的同一 `printf x | fixture retained-task` 命令提供其既有必需输入，23、1600ms 因果应答、自然完成、CANCEL、full-u32、C/EOF/child close 及原 guard 均不变；产品代码仍为 owning 40 项 `11f800f21b5bae3bf6006cc22db88cf6808dfc04`。完整 43 项真实重放为 `ad658090d9f19ea2d796697786186997dfc046cd`，全树仅该 fixture 文件不同，先前 `95448b4125634d596de2543cb149e697db4318da` 的独立依赖、正常 model-data/schema 与完整 check 的所有运行时/类型/构建/锁输入逐字未变，ci 正常 check/hook 另行通过。修正轮 `43076345575` 已全部成功，父会话逐格独立核验 5048 份 Pi 与 524 份候选 native 输入、fixture/workflow、helper/addon/fixture PE 与静态 CRT、每格六项 bootstrap 和十一项真正 exec/bash 用例、完整 native u32 与直接结果、1600ms 后后台因果应答、自然结束及严格 CANCEL completion，guard/rescue 全为 0；受限源码任务竖切已关闭，证据 `actual-task-windows-parent-verification.json`。仅精确 lease 更新原 scratch 等树 carrier 至 `7d6c9a114e34285e4447f842003ad643d45148fa`，不会流回生产成为前驱。两轮都使用现有 `PI_PROCWARD_BIN` 开发入口及另行源码构建的精确 native `6ee59376c42ae0c389ce2ed98d33d32d8fd16258` 候选，尚不替代生产 pin、最终安装或完整任务验收。
- native main 的最小签名 APT 镜像修复和 native-only 0.3.2 准备已落至上述 `6ee`，原 CI `43062200279` 全 13/13 成功。父会话从完整原日志核验七组唯一 nonce/boot 的 full-system terminal receipt、985 条 test record、数字 OOM 0、rescue false、空遗留与 membership true；既有 fallback-only cgroup 不适用项各有实际 cgroup 对应通过，未放宽 skip、产品/VM 期限、APT 信任或 suites，Alpine APK 未动。镜像恢复阻断已关闭。非发布 release dry-run `43069944511` 已出现真实 RISC-V GNU 产品测试失败：`quiet_preserves_command_streams_and_visible_exec_errors` 的错误状态 125 未伴随 stderr，complete.failed 为 1；通用 VM 校验异常不能把它误归为缺 boot 或基础设施错误。原日志与失败保留，未创建新 tag/release，Pi 仍固定已认证 v0.3.1 源码。
- 原生最小修复已在专用 main 正常提交并精确 lease 推送为 `1c23f35514994d04c2831fe1671235cbd9fbd366`：仅 Linux 捕获 FIFO 使用独立 open-file description 的 O_NONBLOCK 单次写，避免依赖新诊断线程；不通过 dup 改调用者 flags。非 Linux 诊断逻辑、原 50ms 回退、TOSTOP/满 stderr 行为及清理期限保持。独立 VM 中同 UID 管道、NPROC 0 的受控回归在去掉 fast path 时仍红；恢复后十项定向记录、fmt/clippy/no-run/Windows 编译、release/VM safety 及冻结 543 份输入的完整 168 项和独立 hazard 1 项通过，两个不同 nonce/boot、前后输入/产物未变、零宿主 procward 执行。受控结果证明不能创建线程的诊断缺口，不单独证明原 RISC-V 偶发失败必为 50ms 调度。精确新源码 CI `43082140084` 与非发布 release `43082146690` 已调度，原远端 RISC-V dist/全矩阵/24 包及正式 authenticity 仍为前置，不能提前打 tag 或更新 Pi pin。
- 旧 Windows 安装门禁已确认五项失效 guardian 源文件引用；迁移不恢复 K/lease/attach/permit 框架，也不降低 least-privilege、产物身份、透明性、递归清理/无关 peer 或严格终结保证。第一项真实 ci 修复 `5f51ca50755013f34d0622a1514cfc67530b4c43` 已用 canonical target/version/uid 缓存路径核对实际 materialized procward 与 embedded bytes，拒绝缺失/篡改，清除测试继承的 opt-out/override/旧 claim，不再用 `PI_PROCESS_OWNER_BINARY` 当产物身份。五项无 skip 的纯字节/环境回归、正常 check/hook 及真实 43 重放 `175cf37fd2cd70baf06616b094bc45c7e2310593` 通过；全树仅三个 CI fixture/script 文件不同。旧 staging/runtime 合同仍未完整迁移，ci 自身 holdout 下原 34 项 skipped 不算验收；未新增远端探针或推生产 refs。
- 精确 native `1c23` CI `43082140084` 已 13/13 成功；父会话从完整日志核验七组唯一 nonce/boot、1009 条 test record、零 rescue/OOM/遗留，`native-diagnostic-ci-parent-verification.json`。非发布 dry-run `43082146690` 的原 RISC-V GNU dist 在 cgroup/fallback 两种模式下 quiet 用例均通过。ARM GNU/musl 各 168 项与 provider-complete 也通过，失败仅在官方 upload-artifact 的 CreateArtifact 连续五次收到 HTML；已对同一 run 仅重跑这两个失败作业一次，源码、期限、信任与 skip 未变。完整 24 包/manifest 和正式真实性尚未取得，仍未打 tag 或改 Pi pin。
- 真实 ci `459a32696cf429939f6b31d818ed9e5ece6dd4be` 将旧 staging 改为当前 procward 消费者源码，缺输入在依赖安装前失败；安装链经现有 faux provider 触发真实工具调用，再通过公开 `ctx.executeTool` 调用 bash/process_list/process_kill，并检查 id0 不可取消、两项 23 后台任务、1600ms 因果应答、一项 kernel confirmed 终结及另一项存活。开发 helper 行只能报告 `passed-development-only`，常规最终 validator 拒绝该标记。46 项 feature-present 回归零 skip，正常 check/hook 通过。真实 43 重放 `a33d89590bbb99bb697c9d04ba0f45acd317ad5e` 只改变 12 个 CI 路径。首个单 job 安装运行 `43149916847` 在任何 Pi 行之前失败：pwsh 继承的 PSModulePath 使 Windows PowerShell 5.1 无法加载 ConvertTo-SecureString，因此未验证 nonadmin。随后 ci `a3d96d3ff6c112f76d687243e245e35a77f9da4d` 只为该步骤恢复 machine 模块路径；重放 `44616378cc247432f5892eeab545239948afa70e` 仅 workflow 不同，重跑为 `43151294266`。该轮在已验证的 nonadmin token 下，六行真实安装 CLI 全部通过：四行嵌入 v0.3.1 helper 的普通/强制退出都清空后代，无关 peer 存活；两行开发 helper 的 installed-task 验证了实际 toolCallId/messageId provenance、id0 not-cancellable、task1 kernel confirmed/23、1600ms 因果应答及任务 2 存活。但整体结果是失败：旧 Windows runtime gate 仍要求已不存在的 `test/windows-owner-runtime.mjs` 及 38 项名单，Node/Bun 均无结果。包装脚本当时漏查该门禁，误报 `passed-development-only`；已在 ci `60fff964d8b863d5cd9804dc3ef71befc2a8caa6` 改为 fail-closed，父会话报告 `installed-development-chain-parent-verification.json` 记录真实结论。这些结果都不等于最终嵌入式 Windows 门禁，旧契约中的 console/IPC 等适用保证仍阻断。
- 新 runtime gate 首次实机执行 `43161857383`（carrier `b0d430f4`，真实组合 `ab04e53d`）：fail-closed 包装正确报告失败，六行生命周期全部通过；10 项 gate 中除 CLI help/ConPTY Ctrl-C 外，每项带 `--control-fd` 的 scope 都是空 wire、procward 启动即退。父会话定位为真实产品缺口而非 gate bug：内嵌 v0.3.1 在 Windows 上只接受 `--control-handle`，而 Pi 任务适配器传 `--control-fd 3`；Windows CRT 描述符支持在 e1cf263（v0.3.2）才落地。此前的任务验收仅靠 PI_PROCWARD_BIN 指向 6ee 开发候选才通过。修复顺序不变：v0.3.2 正式发布完成后独立验证真实性，再更新 Pi vendor pin，用未改的同一安装链重跑。`installed-runtime-gate-first-run-classification.json` 记录全部事实。
- 正式发布 `43162168159` 全部成功：14 个构建/测试行、manifest、12 个逐目标 attest-packages、校验和 attest 与 publish。`v0.3.2` 已发布，immutable、非 draft、25 个资产。父会话按 docs/ci-release.md 消费者流程独立认证（`/var/tmp/procward-v032-gates/consumer-verification-ledger.json`）：gh release verify，25 个资产各自 verify-asset 与带源 pin 的 attestation，24 个内层 binary 带源 pin 的 attestation，SHA256SUMS 精确，标签解析到 `1c23f355`。
- Pi owning 分支已用既有 `git subtree pull --squash` 机制将 vendor pin 更新为认证后的 v0.3.2：`626f005dcaaab0b0a00d43e25613e4c94fc7f783`，两个父提交，第二父是 squash `28caa72d`（split 尾注指向 1c23，父为旧 squash `34831997`），vendor 树等于标签树 `081345f6`，524 个 blob/mode 逐一一致，只改 15 个 vendor 文件，原 pre-commit hook 通过。GPG 超时后按既有授权以命令级未签名完成 merge，与此前所有 owning 提交一致。`ownership-41fp-final-history.json` 重验 41 项 first-parent（25 original+4 tails+11 ordinary）与四个精确 native graft，新 bundle `eea2a56a…` 绑定真实前驱 `856c6dbf`；旧 39FP 报告为历史。
- 安装链已去掉开发 helper：ci `75f979aa46a12023b92b7918e1de41790ef12e96` 修复了阅读发现的 gate 编写错误（测试 2 未传 cwd/env，测试 7 把已返回的 primary pid 算作存活，测试 8/9 改为与直接运行对比，保留 Bun 低字节边界），删除 smoke-installed-owner.mjs，直接用常规 smoke-owner-lifecycle.mjs 验证，任何带 override 的行被拒绝。真实 43 重放（owner `626f005`）产品 delta 只有认证 vendor pin，48/48 feature-present 零 skip；等树 carrier `271233b2` 以精确 lease 推送，最终嵌入式运行 `43179371799` 成功，父会话独立核验（`final-embedded-windows-parent-verification.json`）：5059 份生产输入与真实组合 `74075af5` 逐字节一致，已验证 nonadmin token，六行真实安装 CLI 全部通过且无 helper override（内嵌 helper `197f765c…` 单一），两行 installed-task 验证实际 provenance、id0 not-cancellable、kernel confirmed/23、1600ms 因果应答、存活任务和 bash timeout 清理；Node 22.22.2 与 Bun 1.4.4 各自 10/10 runtime gate 零 skip。此结果只覆盖 windows-x64-baseline 安装链；其它安装目标、最终输入的 Linux full-system VM、enabled/off 打包、Bun skill、Gentoo、SDK/MCP 与交付/sync/发布仍未完成。
- 非发布 release-candidate 调度（publish-github-release 在非 main 分支上只读，attest/publish 仅 main 可运行）揭示的真实阻断已逐一归属并修复：ci 上 Swatinem/rust-cache 的 pin `f13885f1` 根本不存在（远端 ci 115e2e83 引入，生产打包路径因此一直失效），经 API 解析改为 v2.9.3 `d1527c8f`；FreeBSD x64 rustup 无默认 toolchain；musl 目标缺 std（rustup target add）；validate-source 全量 test.sh 暴露 11 项失败。本地以 Node 22.23 复现后：公共分支在已处理的扩展命令替换会话后仍报“Session is shutting down”，破坏上游 #2860 回归（在公共分支单独红→绿，`6352bb08`），并以 commit-tree 机械重放级联 19 个后继分支（作者/消息/arity/4 个 native graft 保留，树差仅为该 hunk）。process-ownership 新增三个普通提交：owner-loss 桥自发 TERM 与 native TERM 被 rpc/print 当作重复信号而在钩子运行前强退（确定性复现 3/3 红→绿，5s/7s 界限不变）；bash 容忍无 sessionManager 的 ctx；fifo 测试与打包测试不再依赖 runner。ci 的 19 项脚本失败为本人行清单变更后的夹具漂移，以共享夹具修复；另把此前混入的 Biome 重排版拆成独立 style 提交，最终树不变。
- 重放后的 43 输入组合 `c0fbabf7`（tree `222477b2`）在 Node 22 下 npm ci/model-data/build、coding-agent 与 durable test.sh、npm run check 全绿；other 组仅两项已证明属本机环境（/var/tmp 为 ZFS utf8only；单次负载下本地 fetch 失败，干净环境 3/3 绿）。远端 validate-source 在同一树上全量 test.sh 成功；npm audit prod/all 0 漏洞、签名验证通过。Windows x64 安装链 `43187888345` 在同一树上独立核验通过（无 override、nonadmin、六行、Node/Bun 各 10/10）。PROCWARD=0 关闭构建在独立克隆上实测：Rust/helper 侦测 shim 零调用、两处能力戳为排除、无 native 目录、二进制无 process-owner 资产。Bun 内置持久任务 skill 与 Linux VM 门禁脚本已在该树上完成预演（skill：广告为可读的 materialized 文件、正文未注入、--no-skills 抑制、同名用户 skill 覆盖；VM：owned-bash-tool 10/10，cgroup 与 fallback 两种模式独立启动、无 rescue/OOM、组为空），最终绑定待冻结树。
- 用户确认：托管 runner（含其内 docker）可运行 procward，开发机禁止不变；FreeBSD 的 libutil 问题走 procward 原生修复并发 v0.3.3。已在 procward main 提交 `854fb36`（FreeBSD 上改用 rustix 的 posix_openpt/grantpt/unlockpt/ptsname_r 与 setsid/TIOCSCTTY/dup2；发布依赖门禁此前因 FreeBSD 14 readelf 无括号格式从未解析到 NEEDED，已修正并红→绿）和 `523a903` 版本准备。已认证 v0.3.2 FreeBSD 二进制的静态检查显示唯一不可移植依赖是 libutil.so.9；新 CI 在真实 FreeBSD 14.3 上 NEEDED 仅余 libthr/libgcc_s/libc。原生 CI `43191381552` 与非发布 dry-run `43191423176` 运行中。
- 交付决定：生产 Upstream Sync 自 11-09 起连续失败，远端 main 停在 1.5.0；活动上游已领先冻结 U 107 个提交。本次在 U 交付（sync workflow 的 upstream_sha 输入，1.5.1-xz.N 高于已发布 1.5.0），紧接着 22 个更新+1 个新建 ref 的租约推送后立即调度，避开 05:28/17:28 UTC 定时任务；活动上游 rebase 作为下一次常规 sync。
- procward v0.3.3：原生 CI `43191381552` 13/13，父会话从完整日志核验 7 组唯一 nonce/boot、1009 条收据、零 rescue/OOM；非发布 dry-run `43191423176` 全部成功，官方 release-assets verify 确认 24 包字节与 SHA256SUMS，两个 FreeBSD 二进制 NEEDED 仅 libthr/libgcc_s/libc。已在 `523a9033` 打 `v0.3.3` 标签，正式发布 run `43210514796` 进行中，尚未认证，Pi owning 分支 pin 仍为 v0.3.2。
- 为避免在 pin 后才首次触及从未执行过的 12 目标安装验收，先用仅做证据的 scratch PO 提交（subtree merge 到 523a903，不写 owning 分支）加 ci `9b1684a8` 重放出预测最终树 `06a6b78d`：Node 22 的 build、coding-agent/durable test.sh、check 全绿，other 仅已知 ZFS utf8only 环境项。在该树上：Linux 全系统 VM owned-bash 10/10（cgroup 与 fallback，helper 为 procward 0.3.3）、Bun 安装件内置 skill 全部检查、VM 内 tmux 交互冒烟（process_kill confirmed kernel；未杀的后台任务在 /quit 后无残留）均通过。release-candidate `43205377868` 中 validate-source、两个 FreeBSD、三个 musl 及其它构建均成功，仅 darwin-arm64 因托管 macOS arm64 容量未被 runner 接单而取消，已对同一 run 重试失败作业。
- 完整任务仍为 5/28；当前 Windows最终安装
- 原生 dry-run `43082146690` 同源码 attempt2 全部完成：两个 ARM 作业的 168 项 VM 收据与 provider-complete 通过，24 包/SHA256SUMS 与下游 manifest 成功，attest/publish 在非发布 workflow_dispatch 下正确 skip；父会话用官方 `release-assets.py verify` 对下载产物独立核验 24 包内嵌 binary/licence/readme 字节与 SHA256SUMS 全部一致。原 ARM 失败仅为 GitHub upload-artifact 基础设施故障，已用同 run --failed 一次重试解决，未改源码/期限/信任。
- 正式 `v0.3.2` 标签已按发布门槛打在 `1c23f35514994d04c2831fe1671235cbd9fbd366`（Cargo 版本 0.3.2，无既有 v0.3.2 标签），push 触发的正式发布 run `43162168159` 已排队。发布完成并独立验证 gh release verify/verify-asset/带源 pin 的 attestation 之前，Pi 生产 pin 仍是 v0.3.1；`native-032-formal-release-dispatch.json` 记录全部前置。/SDK/MCP task、enabled/off 安装产物、输入绑定的原生 VM、Bun skill、其他平台/Gentoo 实建、持久分支租约交付、实际 sync/publish 均未完整闭合。原 dirty 工作区与失败证据保留，未推送 Pi ci/main/产品 refs、未变更 Pi 版本或整项勾选。

## Historical checkpoint — 2026-11-11

以下保留该日的实际检查点；其中 then-current tip 与待定结果不得覆盖上方最新事实。

- procward v0.3.1 已正式发布并验证，pi 的源码 vendor tree 固定为 `164561d170371a9c0cd2268cb46bd1d9974f8771`。ownership 保真重放、所有 pre-S 原生生命周期登记与 native-only drain 已取得受控验证；真实 build-off SDK/npm CLI/Bun 构建与哨兵、真实 npm 安装后的内置 skill 发现也有证据。Unix owner-loss 的 5 秒/独立 7 秒实现已完成受控测试与独立复审；这些都不是最终组合/原生 VM/平台发布验收。
- 真实 43 项功能历史已完成组合：资源/managed/ownership 均继承同一实际 common tip，未使用 prospective 快照作前驱。真实 ci `a49dc13768d92e5b309350c67d2c78dca464710d` 与完整输入重放为 `fa8ce08c5af0962044f1b1ceded09bfa4efe7b8a`，独立依赖安装、正常 model-data/schema 前置与完整 check 均通过；全树差异证明此前 815 项运行时及 99 项脚本输入逐字未变。新增隔离 native 控制探针后的真实 ci `b21022730a61f5b7839e1f2e9e8dd2c1ad0e9d9f` 再次成功重放为 `a35201950b38b405905bb5fad487c894117779c9`；仅新增五个探针文件，既有生产/构建/测试字节不变。证据 `/var/tmp/pi-common-composition-evidence-20261111/real-ci-local-acceptance.json`、`/var/tmp/pi-windows-native-fd3-evidence-20261111/native-probe-composed-acceptance.json`。失败组合及原工作区均保留；未使用 main-only、resolver 或生产兼容分支。
- 用户选择的独立 `patch/session-shutdown-contract` 已交付为 `eedddf3447b4d219ffe69d08cc4ec7171235c17b`，基于冻结 upstream 的两个正常 hook 提交；它持有真实、原生/managed 无关的永久准入关闭、独立同步取消、可等待 dispose 与手动压缩边界。父会话独立验证 bundle、15 项真实 faux-provider 合同测试，以及以该 tip 为实际共同祖先的两种 merge-tree 顺序：均零冲突且得到同一 `dfbb2dbc7b975739898e0a03d668c5311a0143d7` tree。两种完整 owner-range 应用也得到同一 tree；末次测试修正不改变生产源码。证据 `/var/tmp/pi-common-parent-review-20261111/final-parent-review.json`。这些 prospective 快照仅是验证目标，不得当作开发前驱。随后真实资源四条范围的 45 项原提交，以及 managed 十四条范围的 116 项原提交与两项独立普通修复，均已由父会话逐项核验消息、作者、顺序、父节点与实际共同祖先。新 SingleExe 为 `856c6dbfa6f6e0be68ce2ac1622327dd40b2cdd0`，managed 最终 tip 为 `2aa940646967d0a69ec88649d82a0d4d3cdf1012`；后者原超时写者从保留现场续作，未重启首轮级联，父会话另跑 40 项测试通过。证据为同目录下 `real-resource-parent-review.json`、`real-managed-parent-review.json`。ownership 写者当时的 CPA `insufficient_memory` 503 仅为历史中断；用户要求后，父会话直接从保留停点续完，未再委派、换模型/CLI 或改服务配置。真实 ownership 当前为 `a52a4d4a9a76ef58125b522d06a47462aaa7088b`：25 项原提交（含三个原生 secondary 父节点）与四项原始尾部保留，另有七项独立普通修复，共 36 项 own first-parent。已修复 prepareForShutdown 提前请求 native CANCEL、observer fixture API、TERM/CONT UI 排队竞态及组合的 skill 断言/vendor whitespace/fixture manifest；前 33 项 mapping/bundle 已验证，后三项经正常 hook 与完整组合验证，最新 36 项交付 bundle/总 ledger 仍须刷新，旧 bundle 不得冒充最新候选。未增加整项任务勾选。
- ci 已注册并验证真实 43 项公共前驱向量，86 项定向测试通过。旧 ci 基线的九项 Fireworks 错误已通过沿用既有 upstream merge 模式刷新冻结 U 关闭，保留原 472 项历史 SHA；不改 fixture/类型、不绕 hook。用户明确批准保留贡献者文件删除；上游锁字节和 undici notes 已审阅。真实 ci 的功能/文档提交、完整 check 与正常 hooks 均通过，原 dirty ci 工作区未动。Pi 目前仅向已有 scratch ref 租约保护推送探针；ci/main/产品分支未推送，未触发产品 sync/publish。
- Windows stage1 真实运行 `43044369440` 的 Node 22.22.2/Bun 1.4.4 × CRT/named 四格已通过；七个源文件、workflow、driver、可执行文件 hash、EOF、child close、exit 17、零 guard/rescue 均由父会话核对。首轮缺隐藏文件的证据保留为不完整记录。stage1 直接 rustc 构建，不能证明生产 `+crt-static` procward 已互通。最小机制已选用 CRT fd3：native `main` 的 `e1cf263313cfc4187ede91e58de0d3140097321a` 显式区分 fd/HANDLE，复制不继承 HANDLE 后经 CRT 关闭来源，复用原 task 协议；文档提交后 tip 为 `37a8279992af704fde65e9d4212c4d6038ccda35`。CI `43053140977` 的真实 x64/arm64 日志已逐项确认六条新增 native 回归通过，整矩阵尚在运行。它不替代 Node/Bun 公共 spawn 证明。
- 正在执行真实 native 控制互操作 `43057490416`：Node/Bun × Windows x64/arm64 四格，源码固定上述 native main，复用原 Cargo builder 与 `+crt-static`；要求真实 S→X→kernel C→EOF、actual child close、普通 I/O/argv/cwd/env/status 差分、完整 u32、X 后保留/自然结束/CANCEL。驱动五项安全 Node 测试通过，EOF/owner 故障消融均正确失败；不是扩充 stage1。尚未取得这四格完成结果，native 新版未发布，Pi pin 仍为已认证 v0.3.1。原生父进程/live-process/完整 64 位 creation FILETIME、生命周期非继承/owner-loss 与真正 Pi Windows 适配仍为发布阻断；不静默禁用默认功能或关闭旧 gate。
- 当前仍为 5/28 完整勾选。最新最终组合的含/不含安装产物、输入 hash 绑定的原生 VM、平台与 Gentoo 实建、远端 sync 和 pi publish 尚未完成；本地完整重放已完成，不再列为未知。

## Historical status — 2026-11-09

本节保留早期竖切状态；当前事实以上方 Current checkpoint 为准。

当时已完成 procward 原生保留模式与 pi shell 主命令结果路径的本地竖切；原生修复已提交至 procward `main`，真实矩阵尚未全绿，固定版本尚未发布。MCP 与其余默认集成仍未接通。之前的 10/23、14/23 完成报告不成立：纠正时原有 24 项任务，新增经用户授权的 procward main/发布前置后现共 28 项；原生平台验收与正式发布验证完成后新增勾选 6.2、6.3，当前共 5 项完整勾选。保留已核实的源码 vendoring、二进制查找和 CLI 参数/help 文档工作；局部绿测不替代整项验收。

独立的 p2 workflow 删除和此前 sync/publish 成功，与本 change 的完成状态无关。新的 `patch/process-ownership` 本地实现尚未推送或发布；远端同名旧分支仍为 `d1446eac14f8a929d6cbaa0f2953bd7cbea60afe`。不得把旧版发布成功作为本次 procward 集成的验收。

用户已确定：全新干净编写，wip 分支仅供参考；源码编译而非下载 release；默认开启，可用 CLI/env 总开关关闭；支持编译期完全去除与 Gentoo `+procward`。这些决定不重问。

## Historical reproduced blockers — 2026-11-09

以下保留当时实际源码与安全 fixture 的故障复现，不代表最新候选仍有这些缺陷；已修复片与当前未闭合门槛见 Current checkpoint。

1. **真实环境未接到 READY 验证器**：`validateOwnHandoff()` 直接传 `process.env`；`consumeManagedContract()` 却读取 `protocol`、`ownerPid` 等小写字段，而非 `PROCWARD_PROTOCOL` 等真实键。因此携带完整真实契约的输入被返回为 `undefined`。
2. **watchdog 时序与执行位置错误**：`observeOwnerLoss()` 在观察器创建时就在主事件循环上设置 7000ms 定时器，owner-loss 回调反而清掉它。健康会话可能被误杀；主循环阻塞时也不能提供独立超时保证。没有实现 hooks 5 秒、丢失后独立 7 秒与 guardian 先通知的完整要求。
3. **生命周期记录可被读丢**：`readLifecycleRecord()` 每次读取 64 字节，返回第一条 LF 前记录却丢弃同批次后续字节。合并到达的 READY 与 OWNER-LOSS 不能完整保留。读取也尚无有界 startup deadline。
4. **控制协议解析会抛异常**：`/^PROCWARD\/1 C .../.test.bind(buffer)` 将字符串绑定为 `RegExp.test` 的接收者，合法 transcript 也触发 TypeError。`cancel()` 自身只读结果，未发送 CANCEL；registry 回调则另行只写 CANCEL。尚未实现严格的 S→X→C→EOF 验证。
5. **控制端本地副本未释放**：`prepareOwnedSpawn()` 在将 accepted socket 传给子进程后仍持有该 peer 副本。该副本本身就会阻止对端收到 EOF，不能归咎于 procward。
6. **bootstrap 未启动真实 CLI 入口**：Node 场景下用 `process.execPath` 加 `process.argv.slice(2)` 重启，丢失 CLI 脚本路径及可能的运行时参数。现有测试只跑 dummy primary，未覆盖真实 CLI 重启。静态 `main.ts` import 也不满足外层不加载完整 CLI 图的要求。
7. **构建去功能尚未完成**：`PROCWARD=0` 仅让编译脚本跳过输出，没有构建期常量/入口去除，仍可能通过资源、PATH 或 override 找到 procward。构建脚本在已切换 cwd 后再使用相对 `$0` 定位 scripts，归档资源路径也与实际产物不一致，须用真实打包测试确认。
8. **PowerShell/managed 任务验收缺失**：只增了可选参数，并未接通默认会话和 managed-tool-executions 补丁的真实运行路径；Windows 包装仍直接返回 undefined。不得当作支持完成。
9. **MCP 工作副本破坏直接关闭路径**：`packages/mcp/src/transports/stdio.ts` 的 `killProcessTree()` 引用了不在作用域内的 `owned`。该文件仍是未提交草稿，不能发布；需对原有直接模式与受管模式分别做关闭回归。

安全 Node fixture（`/var/tmp/pi-owner-audit.mjs`）未执行 procward，已复现 1–4：真实 env 返回 undefined；观察初始已设 watchdog、EOF 时清除；合并记录丢失；合法控制 transcript 抛 TypeError。

## 撤回此前的 procward 上游故障定性

- 旧 e2e 的 Node primary 调用 `spawn()` 后没有 `unref()` 或显式退出。默认 Node 会等待 child，不能据此断言“primary 已退出而 procward 不清理”。
- EOF 不到达的测试同时保留了本地 peer socket 副本；必须先关闭父进程副本，再评价 procward 的 EOF 行为。
- 因此现有“procward v0.2.1 fallback bug”说法**未证实**。相关 skip 和被削弱的断言不能当作验收依据，需更正 fixture 后重新验证。
- `vendor/procward/docs/development.md` 明确要求 Linux 进程生命周期/杀伤测试在独立内核的 disposable VM 中执行；禁止再在宿主机直接执行此类测试，也不能用普通容器替代。

## 生命周期集成边界

原 proposal、design 与 process-tools 规范要求：tool call 返回后后台任务仍可在 pi 存续期间继续受管、列出与取消，pi 退出才整体收回。之前未获用户确认就将 tool-wrapping 改为“tool 返回即清理”，已撤回。

procward 默认 `run` 在 primary 结束时启动树清理，直接在原 shell 外套用会改变普通后台命令行为。用户随后已授权扩展 procward `main` 的任务模式并发布修复版；工程实现仍须以相同命令的透明性差分验收确定最小补充机制，不得以修改规范或测试预期消除冲突。

## 透明性约束（用户澄清）

用户原话：

> 我觉得我的需求是，只要能兜住正常的进程就行，别的什么行为，就按照原本没有我们 procward 一样，只要我们不会漏进程给 pid1 就行。

因此验收不是新建任务运行时，而是：相同普通命令在 ownership 开/关时，其前台输出、退出状态、返回时机、后台工作存活行为与原有取消语义一致；新增的只有归属、可管理性和会话退出时不遗留常规后代。该功能不承诺防恶意逃逸的安全沙箱。不再让用户重复选择 keeper 等实现细节。

默认 `procward run` 的 primary-exit 清树策略与透明保留后台工作的约束存在冲突。用户已授权扩展到 procward 本体，并进一步要求直接在其 `main` 落地、发布包含修复的新版本。后续以此授权做最小原生补充，不改变正常命令行为，不引入额外长期 keeper 框架。pi 在原生版本发布并验证后更新源码 pin。

## 修复片进展（尚非完整集成验收）

- 用独立 `npm ci --ignore-scripts` 安装本 worktree 依赖，未再操作共享 node_modules。
- MCP 未接通的草稿已撤下，stdio transport 恢复 HEAD 原有直接启动/关闭实现。
- READY 调用点已显式映射真实环境变量；Node 重启保留 execArgv、CLI 入口和用户参数，并保留显式 helper override。
- 生命周期读到 LF 即止，不吞后续记录；owner-loss 读取改为 Worker 中异步管道，丢失后才在 Worker 内设置 7 秒期限。
- 控制通道复用 Node/libuv 的额外 stdio socketpair，不再自建 listener 或保留 peer 副本；已发送实际 CANCEL 并严格校验 S/X/C/scope/EOF。
- 安全定向测试现为 8 文件、175 passed、9 skipped；跳过的是要求独立 VM 的 native shell 项，该文件已在真实 VM 单独取得 10/10。旧 configured npmCommand 失败已定位：fixture 使用 lib，Gentoo npm root 返回 lib64。改用验证 prefix 参数的受控 npm stub，保留原断言，整个 config.test.ts 已通过。日志 `/var/tmp/pi-po-safe-regressions-green.log`。
- `owned-exec` 已将 X 暴露为独立 primaryExit；bash 复用原有 stdio idle/drain 规则按主命令返回，C+EOF 只确认所有权结束。registry 在 X 后变为 background，取消变为 reaping。
- 最新完整 `npm run check` 通过。pi 修复尚未提交或发布。
- 私有 virtme 模块元数据位于 `/var/tmp/pi-virtme-kernel.e1nRgl`，未修改系统安装。已纠正只读根下的 mountpoint 与 guest scratch 初始化：独立内核 VM 正常工作。普通 native 全套 152 pass，4 个仅在强制 fallback 时不适用的 cgroup 专用项，零失败/rescue/OOM/遗留组；`/var/tmp/procward-full-linux/run-c54c3302060997dc/summary.json`。新 6 个场景在 cgroup/fallback 都通过；独立 hazard VM 也通过，`/var/tmp/procward-hazard/run-132bccf468714f66/summary.json`。
- 独立审阅为 approved-with-risk，无阻断；Windows poll→wait 缓存覆盖建议已补。Windows MSVC/FreeBSD 全目标静态检查、clippy、MSRV 1.87 和 host-only release/VM safety 回归通过。macOS 本机交叉检查缺 libproc 生成绑定，所有非 Linux 运行时仍须真实 CI 验证。
- procward `main` 已推送至 `6dbf0679d5ef4399a19f8a37d0b1acf9b4e4bd51`，候选 Cargo 0.3.0 尚未发版。`587ac71` 是原生保留模式，`f15644d` 隔离 FreeBSD libutil/ptsname 并行测试竞态，`d4153f3` 修复 Linux pidfd 死亡确认与收养进度退避；`6dbf067` 通过已有 libproc 进程组查询补上 Darwin 保留任务的首次观察窗口，并保留未回收 primary 绑定组号直至工作结束，不引入 keeper 或沙箱。用户要求“继续做，别因为 gpg”，本任务单次 Git 操作使用 `-c commit.gpgsign=false`，仓库配置仍为 true，不关闭代码检查、资产签名或 provenance 校验。
- 已完成的 `d4153f3` CI `42613325952` 共 13 行，只有 Darwin 两行失败，其余 11 行通过，原 FreeBSD PTY 与 Ubuntu hazard 失败已被新证据关闭。`6dbf067` 新 CI `42621276059` 的 Darwin x64 保留模式已通过，但默认模式用例在 `tests/support/retained_task.rs:205` 仍观察到存活 worker：主命令在首次观察前退出的同一缺口也存在于默认清理路径。正在限定复用组发现机制；默认模式仍须在 primary 退出时开始清理，不改成保留后台、不放宽断言或增加等待。
- 父会话独立重跑 `6dbf067` 的完整 Linux 独立内核 VM：154 pass + 4 cgroup-only fallback N/A，共 158 records，零失败、watchdog、problems 或遗留组；nonce `aae92ba12f67c487`、guest boot `072f9993-d9c0-4087-a188-7071331b1fd6`，见 `/var/tmp/procward-darwin-full-linux-vm/run-aae92ba12f67c487/summary.json`。父会话 fmt/clippy 通过，独立源码复审 `8a6abc7b-2519-4461-b1ba-6090fc95aeec` 无具体阻断；这些均不替代 Darwin 原生验收。真实矩阵和完整 release dry-run 通过后才打 tag、验证发布并更新 pi 的源码 pin。

## 发布门槛进展 — 2026-11-10

- procward `main` 当前为 `57297c91205ca62d32a96831a19b8073530508e7`。`0eb8358` 已将既有 Darwin 进程组发现接至默认非 PTY 路径；默认 primary 退出仍立即开始清理，不改为保留后台。该候选 CI `42638050076` 已完成，12/13 行成功，含 Darwin 双架构；唯一 ARM GNU owner-loss 场景 Rust 返回成功但 VM 记录 `rescue=true`，因此整体失败，未调度 release dry-run。
- 后续独立内核压力复现定位到测试返回后仍在收尾的 `procward __anchor`。控制 EOF 来自 owner 死亡，worker 消失也早于 anchor 完成清理，二者不能确认整个作用域已结束。`57297c9` 只加强 Linux 测试完成屏障：在原有同一 2 秒绝对期限内继续观察 anchor 消失；另加 rescue 已判定后的有界 PID 诊断。未改产品 `src/`、版本、发布 workflow、期限、rescue 判定或原有断言。历史 ARM 日志没有 PID 快照，不能声称已还原其具体残留身份。
- 压力红色记录 `b9aa2c5ea3331ad0` 为 100 例中 2 次真实 rescue；修复后原严格 harness `8a24cb69506c4162` 为 12/12，通过同压力复现 `fee231770f299f41` 为 100/100，各有独立 guest boot，均非宿主执行。父会话重验 Python 7 项、fmt、clippy；独立复核 `d062285e-ef3c-4e57-a985-cd6dc4fd690e` 无具体阻断，明确仅源码片段通过，不是 ARM 或发布验收。
- 新提交真实 CI `42653911804` 已完成 success，全 13/13 必需行通过；完整非发布 release dry-run `42663810538` 同源成功，eligibility、12 平台、hazard 和 manifest 共 15 项成功，3 个签名/发布 job 按预期 skipped。父会话独立重验原生 `release-assets.py verify --root ...`，24 个 zip 及其嵌入 binary/licence/readme 全部通过；owner release immutability API 为 enabled。
- 正式 `v0.3.0` 已发布并完整验证：tag object `0e9448b67cb12d485e18faf89c0582f8d4c0e3d0`、peeled commit `57297c91205ca62d32a96831a19b8073530508e7`，与 Cargo 0.3.0 一致。真实 tag-push Release `42681815115` attempt 2 为 completed/success，全 29 个必需 effective job 成功。第一次仅 x64 GNU guest SSH banner 超时及 macOS ARM 无 runner；源码/测试未执行，待其他健康作业完成后只做一次已授权的 `--failed` 基础设施恢复，不移动 tag 或源码。
- 不可变 release ID `439662653`，发布于 `2026-11-09T21:24:56Z`：https://github.com/xz-dev/procward/releases/tag/v0.3.0 。25 个官方资产与签名冻结产物逐字节一致，24 个 zip 校验、25 次 release-asset 验证、49 次 exact source/tag/workflow 绑定 provenance 验证和 `gh release verify` 全通过，共 75 次 CLI 验证 exit 0。父会话另行核验实时 workflow/release API、全资产 digest/size、原生 24 包 verifier、完整 ledgers，并重新运行 release 与 manifest provenance 验证。证据位于 `/var/tmp/procward-release-gates/42681815115/recovery-4838432d/`。
- 原生前置 6.2、6.3 已完整勾选，当前 5/28。pi 源码 pin 更新与用新源码 helper 的透明性 VM 验证正在执行；6.4 尚未完成，构建关闭对比、本地 replay、sync 和 pi 自动 publish 仍不得用原生 release 成功代替。

## 恢复实现的验收顺序

1. 以已经授权的 procward `main` 原生补充解决透明任务生命周期冲突，先在差分 fixture 上验证。修复一条真实启动→运行→取消→清理链路，再继续增加 MCP 接口或工具。
2. 用隔离 fixture 覆盖：真实 argv/env、完整 READY 验证、有界读取、健康会话超过 7 秒仍存活、owner-loss 后主循环阻塞仍有界退出。
3. 以完整 S/X/C+EOF 作为清理确认，不以 wrapper PID 消失、primary exit 或单条 C 代替。
4. 再接默认 bash/PowerShell/managed/MCP 路径和 registry，验证后台任务保留与单任务取消不影响其他任务。
5. 独立安装 worktree 依赖，禁止对指向主工作树的 node_modules 符号链接执行 npm install。全量 check 和指定测试通过后才重新勾任务；本地 rebuild replay 成功后才触发集成发布。
