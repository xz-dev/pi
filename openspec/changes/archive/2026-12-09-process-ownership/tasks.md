## 1. Vendoring 与构建基础

- [x] 1.1 `git subtree add --prefix vendor/procward git@github.com:xz-dev/procward.git <pin>` 引入源码，验证 `vendor/procward/src/main.rs`、`Cargo.lock`、`LICENSE` 存在且 `git log vendor/procward` 显示 squash commit
- [x] 1.2 根构建脚本新增 procward 编译步骤（cargo build --release --manifest-path vendor/procward/Cargo.toml，产物按 target triple 复制到资源路径），验证本地 Linux x64 产出 `procward` 二进制且 `procward --version` 可执行
- [x] 1.2a 构建期开关 `PROCWARD=0`：跳过编译与资源产出，运行时入口树抖/短路（启动走 opt-out 路径、工具不注册），验证两种构建的对比测试（含/不含）通过
- [x] 1.3 `src/config.ts` 新增 procward 二进制解析（PI_PROCWARD_BIN → 资源路径 → PATH），验证解析顺序单测（临时目录 fixture）通过
- [x] 1.4 CI 打包 job（ci 分支 workflow）加入 cargo 缓存与编译步骤，验证 CI 产物含 procward 二进制（先本地 replay `scripts/rebuild-from-inputs.sh` 通过再触发远端）

## 2. Bootstrap 自托管

- [x] 2.1 `cli-entry.ts` 前置轻量 bootstrap：极简 argv 扫描（`--no-process-ownership`、`--`、带值 flag 白名单）+ `PI_NO_PROCESS_OWNERSHIP` 读取，验证单元测试覆盖 flag 识别/值位置误判/`--` 后忽略三类场景
- [x] 2.2 托管状态判定与 one-shot marker：handoff 验证（环境变量 + READY 记录 + getppid 匹配 + primary PID 自校验），fail closed；验证 fixture 测试覆盖正常 handoff/陈旧 marker/外部 procward 三分支
- [x] 2.3 未托管 re-exec 路径：socketpair + marker env + `execvp(procward, [run, --, argv0, ...])`；opt-out 路径剥离 marker 环境后直接加载 CLI；验证 e2e：默认启动后 `getppid` 为 procward、`PI_NO_PROCESS_OWNERSHIP=1` 启动无 re-exec、二进制缺失时显式失败含 opt-out 提示
- [x] 2.4 Unix owner-loss 有界关闭：procward owner-loss 通知（按用户决定移除 guardian 机制后的现行设计）→ hooks ≤5s → 独立 watchdog 7s 强制退出；验证模拟 owner 死亡的集成测试（hook 阻塞时 7s 内退出）通过
- [x] 2.5 `--no-process-ownership` 进 `--help`、shell 补全、README CLI 参考与 process-tree ownership 功能链接（含 macOS caveat），验证 `pi --help` 输出断言测试与文档渲染检查通过

## 3. Tool call 包装

- [x] 3.1 `process-registry.ts`：任务条目 CRUD + 状态机（running/background/reaping/unconfirmed）+ purpose 记录，验证状态转换单测通过
- [x] 3.2 ownership 模式 BashSpawnHook：socketpair + `procward run --control-fd` spawn + `S` 记录后注册 registry；AbortSignal → 写 CANCEL 替代旧 kill；X/C/EOF 判定 confirmed/unconfirmed；后台存活条目保留；验证集成测试：普通命令、`cmd &` 后台存活、取消、EOF 截断 unconfirmed 四场景
- [x] 3.3 powershell tool 与 managed tool execution 路径接入同一 seam，验证对应单测（stub procward fixture）通过
- [x] 3.4 MCP server 启动路径接入 seam（stdio server spawn 点），验证 MCP e2e（faux server fixture）正常握手且 registry 可见该 server；慢启动场景 S 记录时序验证
- [x] 3.5 环境清洁：经 procward 的子进程剥离 bootstrap marker 与 claim 变量，验证子进程 `env` 断言不含 marker 的测试通过

## 4. 进程管理工具

- [x] 4.1 `process_list` 工具（core/tools/process-list.ts）：registry 全量 + pi 自托管条目，字段与排序按 spec；验证 schema 测试 + 列表内容单测（含 background 条目）通过
- [x] 4.2 `process_kill` 工具（core/tools/process-kill.ts）：单/批量 id → CANCEL（沿用任务启动时的宽限与截止配置，不提供单次 grace 覆盖），逐 id 报告结果（primary 状态/scope/unconfirmed/未知 id）；验证部分成功与未知 id 单测通过
- [x] 4.3 ownership 关闭时两工具不注册，验证 opt-out 下工具列表断言测试通过
- [x] 4.4 内置 skill《持久后台任务》（`.pi/skills/` 内置分发）：判据（任务是否需活过 pi）→ 外部服务管理器或 pi 树外已有 tmux 服务提交任务 → 验证实际在树外且可管理 → 树内任务用 process_list/process_kill 管理的对照；明确 nohup/setsid 及在受管子进程内设置 PI_NO_PROCESS_OWNERSHIP 都不能逃离外层所有权。验证：skill 文档 lint + 内容覆盖上述四要素
- [x] 4.5 工具描述文档（描述含取消语义与 unconfirmed 可能性），验证工具 schema 快照测试通过

## 5. 收尾与验证

- [x] 5.1 全量 `npm run check` 通过（含新增文件）；新增测试本地 `./test.sh` 相关文件全绿
- [x] 5.2 interactive 模式冒烟（tmux）：默认启动受管、AI 用 process_list/process_kill 停掉卡住的 `sleep 999 &`、pi 退出后无残留进程（`pgrep -f` 验证）
- [x] 5.3 下游说明条目（已决定：`rebuild-from-inputs.sh` 拒绝 patch 分支修改上游维护的 `packages/*/CHANGELOG.md`，下游说明写在 ci 分支 `docs/downstream-changes.md` 与 `docs/process-ownership.md`：进程所有权与进程管理工具、默认开启与 opt-out）；README 功能段落与 macOS caveat 链接就位
- [x] 5.4 `scripts/rebuild-from-inputs.sh --source . --target <fresh>` 本地 replay 绿后 push patch 分支，触发 Upstream Sync 远端验证通过

## 6. Procward 原生前置（用户已授权）

这些任务是 3.2 的透明后台行为与最终 pi 发布的前置，不以增加新任务框架代替原有命令语义。

- [x] 6.1 在 procward `main` 核对并记录最小任务生命周期补充，保留默认 `run` 行为；以同一普通命令的 ownership 开/关差分覆盖前台输出与退出码、后台返回时机与存活、单任务取消、owner-loss 收回全部常规后代，先取得可复现的红色验收证据
- [x] 6.2 在 procward `main` 干净实现透明任务模式并复用既有平台所有权机制；通过静态检查、Linux 独立内核 VM（cgroup/fallback）和其他受支持平台原生测试，不在宿主机直接执行 Linux 进程生命周期测试
- [x] 6.3 将修复提交在 procward `main`，在所需 CI 与完整 release dry-run 验证通过后发布包含修复的新版本；验证 tag 与 Cargo 版本/commit 一致、发布矩阵及 release/asset provenance 完整
- [x] 6.4 pi 的 vendor/procward 固定到新 procward release 对应的源码 commit 并自行编译，不改为下载 release 二进制；重新通过 pi 透明性差分、构建开关对比、本地 rebuild、sync 和自动 publish 验收
