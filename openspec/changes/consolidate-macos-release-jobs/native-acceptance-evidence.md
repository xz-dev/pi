# macOS 原生合并 job 验收

## ARM64

- 非发布运行：[GitHub Actions 46818263226](https://github.com/xz-dev/pi/actions/runs/46818263226)，提交 `cb2ed6fc37abf782e758182b7c6e0fc30d1b4db0`，重建基线 `28f29724e846772a6c6017cdc686f1059b9e60a0`。
- 唯一 job：[143245234021](https://github.com/xz-dev/pi/actions/runs/46818263226/job/143245234021)，GitHub 托管 `macos-15`，冒烟记录的实际 OS 架构为 ARM64。仓库权限仅 `contents: read`；没有签证、自更新、tag 或发布 job。
- 队列约 **4 秒**（05:35:50Z 创建，05:35:54Z 开始）；runner 占用 **5 分 11 秒**（05:41:05Z 结束）。构建 workspace 35 秒，编译单文件 10 秒，隔离原生冒烟 12 秒，完整扩展套件 2 分 37 秒。
- 原生记录的字节码命中检查通过，冷启动 148 ms，Bun `1.4.5`；非管理员所有权、PTY/TUI、剪贴板和原生资源检查通过。扩展套件完成 55 项命令检查，包含真实扩展以及 Git/registry 依赖回归。
- 冒烟记录与扩展套件 receipt 的可执行文件 SHA-256 相同：`8227a4ff4a95c084e830b14dbc9342d9de837257f5bc1d9eafb50776924df1a9`。冒烟记录中的文件名为 `pi-darwin-arm64`，大小 130027266 字节。此非发布验证没有生成正式 ZIP 或签证。

## Intel baseline 与 modern

[非发布运行 46820462447](https://github.com/xz-dev/pi/actions/runs/46820462447) 的两个 job 各在独立的原生 `macos-15-intel` runner 上通过，提交 `ca8d8d27cb3365c7abe041240caa8d0c1b5bfb2c`。均使用只读权限，没有签证、自更新、tag 或发布。两份目标冒烟记录均确认 OS 架构 x64、非管理员进程所有权通过；各自完整扩展收据显示 55 项命令检查完成，并与各自冒烟记录的 SHA-256 一致。

| 目标 | 排队 | runner 占用 | 完整扩展套件 | 冷启动 |
|---|---:|---:|---:|---:|
| `darwin-x64-baseline` | 2 秒 | 8 分 33 秒 | 4 分 23 秒 | 1221 ms |
| `darwin-x64-modern` | 2 秒 | 9 分 48 秒 | 4 分 37 秒 | 563 ms |

## 调度结论与限制

`xz.447` 的[发布运行](https://github.com/xz-dev/pi/actions/runs/46653336475)在 ARM64 有三次独立的成功 runner 分配：构建 2 分 25 秒、冒烟 2 分 03 秒、签证后自更新 1 分 34 秒；构建和冒烟合计 4 分 28 秒，旧路径未在 Mac 执行完整扩展套件。新路径实际在一个 job 完成构建和冒烟，并通过新增套件；正式路径还需要一次独立的签证后原生自更新。此次 Mac 用时比历史构建加冒烟多 43 秒，但验收范围不同、runner 排队波动大，不能从这两条记录断言 Mac 分钟数或端到端发布耗时下降。收益是各目标构建与冒烟之间不再有第二次独立排队。三个目标都验证了合并路径，正式签证和自更新链未在这些非发布运行中执行。

## 上一版 ZIP 闸门：本地验证

最新公开版 `xz-v1.7.0-xz.447.1.g31a63163` 已有三种 macOS ZIP。下载 ARM64 旧 ZIP，验证 GitHub 公布的 SHA-256 `2c3cdc0d82bfef1f53ae234fe94a23f053d876b87c72d21d551c0caabb2085f7`，并用现有 ZIP 读取器验证其内有 130010754 字节的可执行文件。

在下游 `ci` 本地候选上增加 workflow 回归：模拟 HTTP 失败和连接中断对三个 Mac 目标均阻断更新，删除部分下载，并不调用同版本验证来替代真实升级；成功下载仍把上一版 ZIP 交给原签证后测试。Linux 现有过渡行为保持不变。在 `28f29724` 重建基线叠加本地候选上，99 项相关回归与 `npm run check` 通过；`actionlint` 通过。此验证不是正式候选的签证后原生自更新，3.2 的真实升级证据仍待取得。

## 原生回退：完整本地重建

在隔离镜像中，用 `28f29724` 记录的 `2e77cf4e` 上游基线、44 个冻结 patch 输入，以及含原生合并与上一版 ZIP 闸门的本地 `ci` 夹具运行 `scripts/rebuild-from-inputs.sh`。重建 SHA `19e501046f8e8ff8a127d366b31db0ee7d26b843`。`npm run check` 按现有规则重新格式化原同步已格式化的同三个文件；归一化后与 `28f29724` 比较，只剩预期的六个发布相关路径。`npm run build:offline`、`npm run check`、419 项 `npm run test:scripts` 均通过。记录位于 `/var/tmp/pi-macos-native-replay.VVJysX`；没有改动或推送持久分支。干净对照结束后确认三个目标均未达到切换资格，最终本地候选与此原生回退重建完全一致。目标矩阵和实际原生试验确认三个目标都选择合并构建加冒烟，并保留独立签证后自更新；本次没有已启用的交叉目标需要撤回。正式签证后升级仍由 3.2 跟踪。

## 正式发布前置核对

本地持久 `ci` 候选提交为 `0ce8054726bd87e77d52e9fa6c610823b9751654`。以该提交实际重放全部 44 个冻结 patch 得到本地重建 `ad9f9e170fa4b35cb5b9dd8378c4d8ffff9833a6`；其树与通过 419 个脚本测试的本地重建在标准格式化前完全相同。

最新一次正式发布 [46780241264](https://github.com/xz-dev/pi/actions/runs/46780241264) 的 Windows baseline 和 modern 均在原生所有权门槛失败，独立于 ARM64 runner 排队。用该运行的原始 EXE、相同源码、同一 Windows runner 类型和不变的验收入口做[非发布复验 46835116004](https://github.com/xz-dev/pi/actions/runs/46835116004)：baseline 通过；modern 的原生门槛仍失败，这次是 `kill-installed-task` 无有效观测。原失败发生在 Bun 所有权测试的清理确认，不应把不同报错归为已确定的同一根因。未改变 Windows 门槛。随后[带诊断复验 46836737989](https://github.com/xz-dev/pi/actions/runs/46836737989) 捕获到 `owned workload wrote an invalid leaf PID`：worker 创建 PID 文件后、内容写完以前，观察者已经读取。修复改为等待 worker 原有的 `ready` 标记，再读取 PID；PID 校验、立即清理检查和 Node/Bun 门槛不变。回归先复现该报错，修复后通过。[同一份 EXE 的修复复验 46837718984](https://github.com/xz-dev/pi/actions/runs/46837718984) 三个独立 Windows modern job 均通过，收据的 EXE SHA-256 同为 `ad5fa38db1bf3539d9f035ab08ee552182fa8630913aea84ce467e0b3e3013d7`；每个 job 的 Node 和 Bun 各通过 10 项，无跳过。先前单独出现的 Bun 清理确认缺失在这三次未重现，未声称已定位该报错的根因。完整本地重建、检查及 420 项脚本测试通过。

正式同步使用持久 `ci` 的两个独立提交：macOS 合并 `0ce8054726bd87e77d52e9fa6c610823b9751654` 和 Windows 夹具修复 `a6cb7dfdc02f66510a44a6f46309ca4cbe91853b`。推送前，实际提交重放出的 `3107c355907ecd940f5c160b639ae16602c89caf` 与已测试重建在既有格式化前一致；44 个远端 patch、`ci` 和 `main` 原值与快照一致。只更新 `ci` 并发起 [Upstream Sync 46838793683](https://github.com/xz-dev/pi/actions/runs/46838793683)，没有直接更新 `main`；正式签证、自更新和公开结果待核对。

`46838793683` 未推送 `main`：全量测试中将实时 `glm-5.4` 的报价误当成零价常量。本地以同一报价复现；`patch/zai-pricing-test-fixture` 的 `4e4286fb815d6889640936c114ab0acd41a96bcd` 改用固定的无报价目录验证零价，产品定价逻辑与测试门槛不变。`ci` 的 `38259d3cc018147d29970f9b842ae5e6d2f1123a` 注册该 patch，保留原 44 个 patch 的相对顺序。两提交对已核验的上游 `cf8c2dc0fd0e23303cdd435ab603a97f6edf2daf` 完整重放后通过构建、`npm run check`、420 项脚本测试和 AI/Chord 测试；本机 ZFS 不支持非法 UTF-8 文件名，唯一受影响的既有用例单独在 tmpfs 通过。两分支原子推送后发起 [Upstream Sync 46848090652](https://github.com/xz-dev/pi/actions/runs/46848090652)，同步全部门槛通过并推送重建 `main` `a03214650acae33b7fc3860989d7ad27cb43358f`。重建标记记录上述 `ci`、Z.AI patch 和上游 SHA；本地 `main` 已与远端对齐。自动触发的[正式发布 46853838522](https://github.com/xz-dev/pi/actions/runs/46853838522) 对应该提交，尚待签证和原生自更新验收。首次正式发布中，Intel baseline 合并 job 用时 11 分 13 秒，modern 用时 7 分 50 秒，`validate-source` 及全量测试通过；ARM64 约排队 19 分 43 秒后无执行步骤被取消，正式签证和自更新均跳过。[自动重试 46858185439](https://github.com/xz-dev/pi/actions/runs/46858185439) 发起第 2 次尝试。第 2、3 次均复用两个已验收的 Intel 构建，但 ARM64 又各排队约 15 分钟，因无托管 runner 分配在零步骤时取消。[自动重试 46866738395](https://github.com/xz-dev/pi/actions/runs/46866738395) 发起第 4 次尝试。第 4 次 ARM64 取得 runner（排队 5 分 9 秒，合并 job 占用 4 分 39 秒），通过构建、原生冒烟和完整扩展套件。正式发布随后在 [Windows baseline job 143423488559](https://github.com/xz-dev/pi/actions/runs/46853838522/job/143423488559) 的 `normal-installed-task` 失败；候选已包含 PID 就绪修复，诊断仅显示夹具未就绪、退出码 0，未记录内部断言。签证与更新均未开始，容量重试正确停止。[只读诊断 46873326667](https://github.com/xz-dev/pi/actions/runs/46873326667) 在三台 Windows 2022 runner 复用该正式 EXE 和原验收，只添加断言错误输出，3/3 均通过，未复现；收据逐一核对同一 `aafdaa20eda38135b5d3e4ab1bab701212751ab07dc7616fea9aee132acb22e7` EXE、实际非管理员身份、两个 installed task 检查点和 Bun/Node 各 10 条无跳过。[有上限的只读诊断 46874424207](https://github.com/xz-dev/pi/actions/runs/46874424207) 共执行 8 次，7 次通过、1 次失败；第三台 runner 按设计在第二次复验失败后停止。[失败收据 15600168227](https://github.com/xz-dev/pi/actions/runs/46874424207/artifacts/15600168227) 核对为同一 EXE；该次的两个 `installed-task` 均通过，Node 10/10，Bun 9/10、无跳过。Bun 的 `full native u32 status, exact stdio bytes, Unicode/empty argv, cwd/env/stdin` 已读到完整的 `S/X/C` 记录并验证退出码，却在子进程 `close` 后见到 `scope.lease.readableEnded === false`（`scripts/fixtures/owner/windows-runtime.mjs:137`）。尚未区分 fd 3 的 EOF 在稍后才交付还是确实丢失。正式运行的 `normal-installed-task` 未就绪没有复现，不能视为同一根因。两者均未修改门槛，也未重跑正式发布。

同一 SHA 的 CI、Esc Abort Integration、Slow Hook Integration 均成功；独立的 [Environments 46853838749](https://github.com/xz-dev/pi/actions/runs/46853838749) 有三个 macOS job 未分配 runner，仍未全绿。公开 Latest 仍为 `xz-v1.7.0-xz.447.1.g31a63163`。未产生可核验的正式签证、签证后原生自更新或 `xz.449` 公开产物，3.2 保持未完成。

## Windows 本机诊断

在 `win-test`（Windows 11 x64 26100，不等同正式的 Windows Server 2022 runner）复用 `a03214650a` 的正式 EXE、内嵌 `procward.exe`、Bun 1.4.5 与 Node 22.23.5。材料位于 `/var/tmp/pi-baseline-vm.I9tJhv`。

- `fd-probe.log`：普通原生退出码用例的 120 次 Bun 观测中有 1 次完整 `S/X/C` 到达后，进程 `close` 比 fd 3 EOF 早约 0.12 ms；对照 Node 120 次无此顺序。真实非管理员的 200 次 Bun 观测又见 1 次完整记录后的 EOF 晚到、2 次 `C` 和 EOF 同时晚到，另有 1 次诊断超时。已观测到晚到，不能把超时当成 EOF 丢失。
- 在本地 `ci` 工作树仅修正 `scripts/fixtures/owner/windows-runtime.mjs`：使用原完成时限等待真实 EOF，再读取并验证完整控制记录。对照验证晚到可通过、缺 EOF 或 `C` 后多余数据仍失败。用真正的非管理员账户跑 Bun/Node 各 10 项原生测试，均全过，无跳过；分别见 `runtime-aligned-stderr.log` 和 `runtime-aligned-stdout.log`。21 项发布门槛解析测试通过。未提交、推送或改发布门槛。
- 本机初次缺就绪记录可追到测试用户没有看到便携 Git Bash：登录 launcher 实际用了 `C:\Program Files`，两个 bash 任务均未登记。让诊断用户使用便携 Bash 并校验它可经真实 helper 启动后，使用同一 EXE 的两次正常退出和一次强制终止都写出就绪记录，并确认退出时后代已清理（`installed-aligned-stdout.log`）。因此不能把本机的 Bash 环境问题或已修的 Bun 测试竞态归给正式的 `normal-installed-task`；正式失败的根因仍未知。
- 本地 `installed-probe.mjs` 只增加失败诊断：写入 stderr 后重抛原错误。用故意不存在的 Bash 路径做负对照，原夹具和改后夹具都没有就绪记录，且同样打印固定的完成文案；只有改后留下 `installed owner contract failed: owned bash tasks did not register`。恢复 Bash 后就绪、立即清理且 stderr 为空。该三组对照位于 `installed-logging-stdout.log`，不是正式故障归因。
- `npm run check` 的 TypeScript 阶段未通过。使用完全相同的依赖和生成目录，仅在隔离副本撤销上述两项 `.mjs` 夹具修改，前后均为相同的 94 条 TypeScript 诊断（输出逐字一致，记录 `tsc-baseline.log`、`tsc-patched.log`），含旧模型 ID 的类型漂移。没有绕过检查、修改模型目录或改变正式发布状态。

## Windows Server 2022 同件复验

本机独立 `pi-winserver2022-lab` 使用微软官方评估介质，启动的是 Windows Server 2022 Standard Evaluation x64，build `20348`。串口证据：`/home/xz/Share/vm/pi-server2022.WzgURT/result-serial.log`。三轮均实际验证非管理员身份、候选 EXE SHA-256 `aafdaa20eda38135b5d3e4ab1bab701212751ab07dc7616fea9aee132acb22e7` 和嵌入 helper SHA-256 `d2c52a3f4a6c1dc941bf8eb77f6b863b08b172f2bcce97d6c2e9535ac96d36ad`；Node 22.23.5、Bun 1.4.5、Git 2.56.1.2。只添加本地失败诊断，保留原门槛。

- 首两轮六条所有权检查及 Node/Bun 各 10 项通过，无跳过。第三轮的 `normal-installed-task` 和其余四条普通检查亦通过；`kill-installed-task` 尚未写就绪标记时，已经执行的内层 `process_kill` 返回 `scope=kernel, exitCode=1, status=unconfirmed`，违反必须确认清理的断言。测试按计划停止。Node 仍为 10/10；Bun 计数为零，不能据此另算 EOF 失败。
- `owned-exec.ts` 中子进程 `close` 可在 fd 3 仍未结束时永久结算为 `unconfirmed`。在隔离副本重放 Windows 上实际观察到的 `S → X → close → C → EOF` 顺序，原适配器错误返回 `unconfirmed`；试修等待末条清理记录和 EOF，不延长现有总时限，四项测试通过。负对照仍拒绝缺失 `C`、缺失 EOF 或尾部数据。重放与试修在 `/var/tmp/pi-owned-eof.MScd4a`，未修改产品树或推送。
- 第三轮收据只证明该次取得 `scope` 和 `exitCode` 后无法确认清理，没记录 `C`、EOF、流错误或超时的顺序；尚无法证明该实例或正式 `normal-installed-task` 失败由相同竞态导致。本机诊断不能替代签证、签证后的 Mac 自更新和公开发布核验。
- 同一台 Server 2022 另跑了 96 对原生取消对照。经真正非管理员身份检查，使用同一内嵌 helper（摘要同上）和 Bun 1.4.5，交替加载正式 SHA 的适配器与隔离试修。原版 95 次确认、1 次误报：收到 `S` 后取消，在 `child close` 502.639ms 时还没收到退出码；502.707ms 已结算 `unconfirmed`，502.836ms 才收到 `X/C`，502.931ms 收到 EOF，未发现存活后代。试修 96 次均确认，未抽到 `close` 早于 EOF 的样本；对异常顺序的修复由同序列确定性重放验证。双方均无缺失控制记录、启动失败或存活试件。总数和事件顺序来自 `result-serial.log` 的 `ab-*` 记录；外层 PowerShell 的退出码字段为 `null`，不是此次对照的通过依据。未重新编译正式 EXE、未改产品树或发布。

## 试修对现有回归的影响

在正式 SHA `a03214650acae33b7fc3860989d7ad27cb43358f` 的隔离工作树 `/var/tmp/pi-owned-adapter-candidate.T5uD70`，按原锁文件安装（`--ignore-scripts`），复用目录定义完全相同的冻结模型数据，离线构建通过。原版 4 个文件的现有 90 项测试全过；新增的「close 先于控制流收尾」测试在原版稳定收到错误的 `unconfirmed: true`，加入适配器试修后，同一组 **91/91** 通过。叠加已在 VM 单独验证的两项测试夹具修改，35 项发布门槛测试和整仓 `npm run check` 均通过。早先在单独 `ci` 分支上的 94 条诊断未绕过；本次验证对象是正式重建树而非单独 `ci` 树。统一差异位于 `/var/tmp/pi-owned-eof.MScd4a/verified-candidate.diff`，只有适配器、回归测试和两个夹具；未提交或推送，不构成修后正式候选的发布验证。

## 修后本机 EXE 的安装态验证

从同一隔离工作树用 Bun `1.4.5+a7733435c` 构建本机诊断版 `1.7.0-local-eof-test`，`pi-windows-x64-baseline.exe` 为 132903424 字节，SHA-256 `95a15bc22a31aa7e206038bb0bd7ebd75c519259d355fd82faf5d781c9dfb845`。这是 Linux 交叉构建，未开启原生构建的字节码。仅本机 build script 将原正式候选的内嵌 helper 按 SHA-256 原样复用；其余沿用 `windows-x64-baseline` 的构建目标与当前跨平台编译参数。未生成发布 ZIP 或签证。

在现有 Windows Server 2022 x64 上核对 EXE 摘要后，以真实非管理员运行原所有权验收。三轮均通过，每轮六项生命周期检查各完成一次即时清理验证，包含正常和强制退出的两个 installed-task，Node 和 Bun 每轮各 10/10、无跳过。每轮收据均核对原内嵌 helper 摘要 `d2c52a3f4a6c1dc941bf8eb77f6b863b08b172f2bcce97d6c2e9535ac96d36ad`。三份收据和输入位于 `/var/tmp/pi-owned-eof.MScd4a/patched-receipts.jsonl`。这证明试修编入实际 CLI 后本机安装态通过；不追认正式 `normal-installed-task` 根因，不替代正式原生构建验收，不勾 3.2。

## 联合正式发布输入

procward `0.4.0` 的公开 crate、peeled tag 和 Pi vendored 源码固定到 `b5cb7fcb0292471d1d6957d248b1500a8d364524`。已核对 [procward 正式运行 47023338670](https://github.com/xz-dev/procward/actions/runs/47023338670) 成功和 [v0.4.0 不可变 Release](https://github.com/xz-dev/procward/releases/tag/v0.4.0)；Pi 使用 vendored 源码构建，不复用 procward 发布二进制。

46 个下游输入的 [本地重放证据](/var/tmp/pi-coordinated-release.dBFKHq/combined-marker.txt) 绑定 `7ca7bd63a28724d6a1be4b5fec192349a07e6362`。上游 `4fcd17e92adaf1595e206768dbbd2904b1147595`，`ci` `16f1bc8da072f338309c7befe7a517e5e04ab1a5`，所有权产品 `218fbf3a3814018e706153e7e17ac1288c5e5a04`，定价夹具 `48f52f67e15f9701736977fd9557119fcbf98330`，补全 `bf0d1d859749e59b9f51e14df469e75e6ff90ad5`。覆盖了构建、全量 check、420 项脚本、91 项所有权、295 项 TUI、3 项 Z.AI 和仓库外 Linux 二进制补全和所有权冒烟。完整 Coding Agent 复跑通过，Durable 通过；`other` 唯一本地失败为 ZFS `utf8only`，同一条在 tmpfs 通过，正式不改门槛。

三条已验证输入以显式租约原子推送（未直接推 `main`），发起 [Pi Upstream Sync 47039177996](https://github.com/xz-dev/pi/actions/runs/47039177996)。全量测试与 `Push rebuilt main` 均通过，正式远端和本地 `main` 对齐 `5cb052f94eb0e022f829dccd5d8a59303f50ec53`；48 项 marker 输入逐项匹配冻结向量，正式树与本地格式化后的通过树一致。该 SHA 自动触发 [Publish GitHub Release 47043402673](https://github.com/xz-dev/pi/actions/runs/47043402673)（run number 450）。同一 SHA 的 CI、Environments、Esc Abort 和 Slow Hook 均通过。随后同 SHA 的 Nix 核验也通过。

## 3.2 正式公开验收：xz.450

[发布 47043402673](https://github.com/xz-dev/pi/actions/runs/47043402673) 首次尝试成功；[不可变公开 Latest](https://github.com/xz-dev/pi/releases/tag/xz-v1.7.0-xz.450.1.g5cb052f9) 的 tag 与 `main` 都解析为 `5cb052f94eb0e022f829dccd5d8a59303f50ec53`。独立下载 19 个公开资产，均匹配 GitHub 下载元数据的大小与 SHA-256；`SHA256SUMS` 的 17 条通过。按正式候选工具核对 14 个 ZIP 的唯一内部可执行文件名、大小和 SHA-256 均与 manifest、验收记录完全一致；三份 Mac 扩展收据各 55 项，`entrySha256` 对应同一可执行文件。官方目标 CLI、发布 manifest 和接受记录的目标集合逐项一致。18 个签证主体全部通过公开 bundle 的匿名 OIDC 审核（`publish-github-release.yml`、`refs/heads/main`、确切 source SHA、拒绝自托管），invocation 均指向该 run 的第 1 次尝试。Windows x64 baseline 的正式非管理员所有权验收随后可在公开记录中核对：两个 installed-task 均通过且即时清理验证各 1 次，Node/Bun 各 10/10，无跳过。

| 目标 | 合并构建/冒烟 job | 排队／占用 | 独立签证后升级 job | 升级 runner 占用 |
|---|---|---|---|---|
| `darwin-arm64` | [144037254784](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144037254784) | 7m12s／5m28s | [144058420370](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144058420370) | 1m52s |
| `darwin-x64-baseline` | [144037254776](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144037254776) | 2m21s／13m14s | [144058420536](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144058420536) | 4m16s |
| `darwin-x64-modern` | [144037254727](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144037254727) | 2m00s／8m42s | [144058420461](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144058420461) | 3m21s |

[签证 job 144056141730](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144056141730) 于 06:24:14Z 结束。三个升级 job 随后在各自原生 runner 启动，从当时的公开 Latest 下载对应 `xz.447` ZIP，日志实际运行其中的 `1.7.0-xz.447.1.g31a63163`，并记录损坏资产被拒和 `xz.447 → xz.450` 成功。旧 ZIP 的公开摘要与发布前冻结值一致，三份独立重下载也全部验和。这里没有把同版本镜像用例算作真实升级；真实升级另验证写入的可执行文件与签后候选 ZIP 内字节一致。[公开 job 144062546678](https://github.com/xz-dev/pi/actions/runs/47043402673/job/144062546678) 在升级之后才执行；构建和验收权限仍只读，签证和公开写权限仍分别隔离。原发布负向测试仍执行，正式前本地 420 项无失败。三个目标本次正式路径各使用一次合并构建/验收及一次独立升级，不把这解读为实际分钟数必然下降。

保留材料：`/var/tmp/pi-coordinated-release.dBFKHq/` 的 `public-450`、`public-attestation`、`canonical-targets.txt`、`mac-update-*.log`、`previous-release-mac.json`、`formal-mac-extensions` 与 `official-publish-jobs.json`。在公开签证 ZIP 中解出的 Linux x64 GNU modern 二进制也通过仓库外 `/ponytail` `no-arg`、`space`、`two-tab` 三项检查，证据 `official-ponytail-smoke.log`；该记录交给补全变更所有者。macOS 未启用生产交叉构建。
