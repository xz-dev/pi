## Context

见 [proposal.md](proposal.md)。下游 [`publish-github-release.yml`](https://github.com/xz-dev/pi/blob/28f29724e846772a6c6017cdc686f1059b9e60a0/.github/workflows/publish-github-release.yml) 当前把 macOS 构建、原生冒烟、签证后原生自更新分别调度。构建与冒烟均只读仓库；GitHub 产物签证和公开发布各有独立的写权限。`scripts/freebsd-release.sh` 已采用同一 job 构建和冒烟、签证后另跑自更新的方式。

## Goals / Non-Goals

**Goals:**

- 未达到交叉编译门槛时，macOS 目标从三次独立 runner 调度减到两次；达到门槛时，Linux 负责编译，macOS 只负责两次原生验收（冒烟与签证后自更新）。
- 通过同提交、同 Bun、同验收环境的对照实验，区分 Bun 字节码问题、Darwin 原生组件构建问题和 Pi 实际运行问题。

**Non-Goals:**

- 不为省 runner 而改写签证顺序、扩大发布权限、改变更新匹配规则或给已知失败增加跳过条件。
- 不把 Linux 上生成 Mach-O 当作在 Mac 上运行成功；不为尚未单独验证的目标启用交叉编译，也不改变非 macOS 平台的正式构建策略。

## Decisions

### 1. 合并 runner 调度，不合并验收职责

```text
macOS job 1: native build --> native smoke
                                   |
                                   v
Linux:              package --> verify hashes --> attest
                                                     |
                                                     v
macOS job 2:                            signed self-update
                                                     |
                                                     v
Linux:                                             publish
```

在同一 macOS job 中使用不同步骤执行构建和现有冒烟，仍将二进制复制到独立安装目录，使用独立的 HOME、临时目录和测试夹具；保持现有原生验收、计时门槛、非管理员进程所有权检查及失败诊断。复用原先只在 Linux x64 modern 运行的完整已安装扩展套件，在 macOS 验证真实扩展的安装、加载、更新、卸载和依赖回归；Linux 的套件和调度不变。冒烟和扩展套件都通过后才上传通过记录。只将已经在构建 job 内执行完整验收的目标移出旧的独立冒烟矩阵；不删除验收。

复用现有打包和校验机制，不新造一种 ZIP 或证据格式。冒烟记录绑定原始可执行文件的文件名、字节数及 SHA-256；`aggregate-binary-acceptance.mjs` 将记录与 manifest 对齐，`verify-github-release.mjs` 另外核对最终 ZIP 内的可执行文件与同一个摘要一致。这样测试的文件就是用户下载解包后运行的文件，不需要两份压缩包字节一致。如果任一摘要不一致、目标缺失、验收失败或自更新失败，均不得发布。

签证仍在完整验收记录生成后进行；真实自更新消费这份已签证的候选包，仍保留原生 runner 和现有拒绝无效签证、篡改产物的用例。暂不合并这两个 macOS job：要做到只用一次 runner，就得重新设计签证产生时点或让 Mac 等其他平台，前者改变信任和证据顺序，后者占着稀缺 runner 空等。

### 2. 先隔离诊断，再比较完整交叉产物

1. **单独验证 Darwin `procward`。** 现有 `libproc = 0.14.11` 的 `build.rs` 在 Linux 主机上跳过 Darwin 绑定生成，而目标代码要求该文件。候选实验优先试用已经修复此问题的 [`libproc 0.15.0`](https://docs.rs/crate/libproc/0.15.0/source/build.rs)，记录 Rust、Darwin 链接器、SDK 的版本、来源及部署目标。用同一份 vendored `procward` 源码构建，不使用第三方预编译 `procward`，也不以 `PROCWARD=0` 替代完整候选。
2. **生成原生对照和完整交叉候选。** 所有样本固定同一 Pi 提交、依赖锁（含候选 `libproc`）、Bun `1.4.5`、目标与发布构建选项，分别记录主机和工具链来源，避免把依赖升级的影响归因于交叉编译。实验明确为 Linux 构建保留 `--bytecode`，不全局删除生产的原生限制。已确认 Bun [#40270](https://github.com/oven-sh/bun/pull/40270) 和 [#40597](https://github.com/oven-sh/bun/pull/40597) 位于该版本的提交历史；这只证明功能已包含，不证明 Pi 产物可用。分别将各自从源码构建的目标 `procward` 与仓库现有的对应架构剪贴板模块嵌入候选。
3. **在对应平台的同一 runner 上验收这一目标的对照组。** ARM64 用 Apple Silicon，Intel baseline 和 modern 用原生 Intel runner，不用 Rosetta 替代 Intel 验收。分别解包到全新目录，隔离 HOME 和资源缓存；运行现有目标验收，包括 `--version`、实际字节码缓存命中、冷启动时间、伪终端内的 TUI、文本与图像剪贴板、原生资源加载、默认开启的非管理员进程所有权和完整的已安装扩展套件。记录摘要、体积和耗时；比较可观察行为与性能，不要求原生与交叉构建的二进制逐字节相同。实验只上传带来源的候选和诊断产物，不创建 tag、签证或 Release，也不把实验冒烟当作通过正式自更新。

### 3. 按目标切换，证据不足则保留合并后的原生路径

至少两次从干净 Linux 环境用固定工具链和依赖构建同一目标，交叉候选和原生对照全部通过相同的原生验收和现有时间、体积门槛；记录对照耗时，若有可重复的冷启动退化则先解释并保持原生路径。允许切换的证据跟随目标、Bun、依赖和工具链；ARM64 的结论不适用于 Intel baseline 或 modern。盘点非 macOS 目标时只记录现有路径与未验证的约束，不宣称跨平台可用。

通过后将目标的构建 runner 和验收 runner 分开声明：Linux 产出含字节码和原生组件的正式候选，原生 macOS job 只提取并验收该候选，签证和原生自更新继续使用同一摘要链。正式签证后自更新使用真实上一版本 ZIP；缺少基线不成为已发布目标的通过证据。只启用已验证目标的固定路径，不在失败时无提示回退到另一个二进制。

## Risks / Trade-offs

- **重跑粒度变粗**：合并后冒烟失败会重跑一次 macOS 构建。先测量排队时间与实际 runner 占用时间，和旧流程对照，保留失败阶段及可下载诊断，不引入跨提交的二进制缓存来抵消。
- **构建环境掩盖安装问题**：冒烟仍在隔离的安装目录内执行，并复用脱离源码工作区的现有安装验证；正式签证后更新测试仍独立运行。
- **交叉工具链与 ABI 漂移**：[Rust 的 Darwin 目标文档](https://doc.rust-lang.org/rustc/platform-support/apple-darwin.html)说明链接可能需要 macOS SDK。先固定工具链与 SDK 来源，再验证辅助程序与 Pi 产物可在目标 Mac 上真正启动；任一项没有证据，维持原生发布。

## Migration Plan

先在非发布验证中跑 ARM64 合并 job，检查相同用例、摘要绑定和失败阻断；通过后才在下游 `ci` 启用。交叉编译对照不阻塞这一步。对达标目标再切换构建到 Linux，以同一个候选通过正式签证和原生自更新才可发布；目标各自推进。若证据缺失、工具链变更后未重新验证或出现回归，撤回该目标的切换并经同步回到合并后的原生构建，不发布失败候选。

## Open Questions

- 固定 Darwin 工具链后，Linux 交叉候选的冷启动与体积和原生对照相差多少？当前没有实测数据。
- ARM64 试运行后，减少的排队时间是否足以抵消合并 job 的重跑成本？结果决定是否复制到 Intel 目标。
