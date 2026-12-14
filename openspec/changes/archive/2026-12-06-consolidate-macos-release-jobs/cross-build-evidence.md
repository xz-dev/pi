# 发布目标与交叉构建现状

基线：下游 `28f29724e846772a6c6017cdc686f1059b9e60a0` 的 [`bun-targets.mjs`](https://github.com/xz-dev/pi/blob/28f29724e846772a6c6017cdc686f1059b9e60a0/scripts/lib/bun-targets.mjs)、[`build-binaries.sh`](https://github.com/xz-dev/pi/blob/28f29724e846772a6c6017cdc686f1059b9e60a0/scripts/build-binaries.sh) 和 [`publish-github-release.yml`](https://github.com/xz-dev/pi/blob/28f29724e846772a6c6017cdc686f1059b9e60a0/.github/workflows/publish-github-release.yml)。表中“历史通过”指 [`xz.447`](https://github.com/xz-dev/pi/releases/tag/xz-v1.7.0-xz.447.1.g31a63163) 的 `binary-acceptance.json`：14 个目标均完成正式构建与表中所列环境的验收，嵌入 Bun 均为 `1.4.5`。它不代表新候选通过，也不代表交叉构建通过。

| 发布目标 | 正式构建主机 | 冒烟验收环境 | 原生组件约束 | Linux x64 交叉路径现状 |
|---|---|---|---|---|
| `darwin-arm64` | `macos-15` | Apple Silicon，历史通过 | ARM64 剪贴板预构建件；`aarch64-apple-darwin` procward | 按源码会移除 `--bytecode`；须验证固定 SDK/链接器和 Darwin 绑定，未构建、未验收 |
| `darwin-x64-baseline` | `macos-15-intel` | 原生 Intel，历史通过 | x64 剪贴板预构建件；`x86_64-apple-darwin` procward | 同上；baseline 必须单独验证，不用 Rosetta |
| `darwin-x64-modern` | `macos-15-intel` | 原生 Intel，历史通过 | x64 剪贴板预构建件；`x86_64-apple-darwin` procward | 同上；modern 必须单独验证，不沿用 baseline 结论 |
| `linux-x64-gnu-baseline` | `ubuntu-24.04` | 原生 GNU x64，历史通过 | x64 GNU 剪贴板件、GNU Rust 目标；测试需 Xvfb/XCB | 同主机 OS/架构，不是交叉构建 |
| `linux-x64-gnu-modern` | `ubuntu-24.04` | 原生 GNU x64，历史通过 | 同上；另有完整已安装扩展套件 | 同主机 OS/架构，不是交叉构建 |
| `linux-arm64-gnu` | `ubuntu-24.04-arm` | 原生 GNU ARM64，历史通过 | ARM64 GNU 剪贴板件、GNU Rust 目标、Xvfb/XCB | x64 主机去掉字节码；无跨架构产物验收 |
| `linux-x64-musl-baseline` | `ubuntu-24.04` | 固定镜像的同架构 musl 用户空间，历史通过 | x64 musl Rust 目标和有来源记录的剪贴板件；固定 XCB 库 | 已在正式路径覆盖同架构、不同 libc 的构建和运行，不是跨架构验证 |
| `linux-x64-musl-modern` | `ubuntu-24.04` | 固定镜像的同架构 musl 用户空间，历史通过 | 同上；保留 modern 目标独立验收 | 已有同架构、不同 libc 的正式证据，无跨架构证据 |
| `linux-arm64-musl` | `ubuntu-24.04-arm` | 固定镜像的同架构 musl 用户空间，历史通过 | ARM64 musl Rust 目标和有来源记录的剪贴板件；固定 XCB 库 | x64 主机去掉字节码；无跨架构产物验收 |
| `windows-x64-baseline` | `windows-2022` | `windows-2022` 原生 x64，历史通过 | x64 剪贴板件、MSVC Rust 目标、目标可选依赖、ConPTY 和所有权测试 | 移除字节码；没有 Linux 构建加完整 Windows 原生验收的证据 |
| `windows-x64-modern` | `windows-2022` | `windows-2025` 原生 x64，历史通过 | 同上；构建和验收镜像不同但 OS/架构相同 | 同上；镜像差异不等于交叉构建 |
| `windows-arm64` | `windows-11-arm` | 原生 Windows ARM64，历史通过 | ARM64 剪贴板件、MSVC Rust 目标、目标可选依赖、ConPTY 和所有权测试 | 移除字节码；无 Linux 构建加 ARM64 原生验收的证据 |
| `freebsd-x64` | Ubuntu KVM 宿主内的 FreeBSD 14.3 x64 来宾 | 同一 FreeBSD 来宾，历史通过 | 在来宾构建 X11 剪贴板，检查 procward 不链接跨版本不兼容的 `libutil` | 在 FreeBSD 来宾原生构建；不是 Linux 交叉构建 |
| `freebsd-arm64` | Ubuntu x64 上 QEMU TCG 的 FreeBSD 14.3 ARM64 来宾 | 同一仿真来宾，历史通过；不是原生 ARM64 硬件证据 | FreeBSD ARM64 系统 Rust、来宾 X11 构建、ABI 检查和仿真时间预算 | 在 FreeBSD ARM64 来宾构建；不是 Linux 交叉构建 |

源码可生成 Bun 目标名或选择目标剪贴板件，只能说明构建输入存在。当前 `bunBuildFlags` 仍按主机 OS 和架构过滤 `--bytecode`，而验收要求实际命中嵌入字节码。Bun 已有相关修复不等于完整 Pi 已通过；本表没有将任何 macOS 目标认定为可迁移，不改变其他平台正式路径。

## Darwin procward 对照：只验证了链接

- 源码：从 `28f29724e846772a6c6017cdc686f1059b9e60a0` 分别导出干净的 vendored `procward`，保持正式启用的所有权功能。原版保持 `libproc = 0.14.11`；候选改为精确版本 `0.15.0` 后生成新锁文件。两条路径均使用 `cargo zigbuild --locked --release --bin procward`，不引入预编译 procward。
- 工具链：Linux x64 Rust `1.100.1`（`20ddd01716a87c0fcf06ae4752d85a4abc15bcdf`），任务局部 Cargo 子命令 `cargo-zigbuild 0.24.1`，Gentoo 安装的 Zig `0.17.1`（二进制 SHA-256 `840b4994a06d0c0922d0c79355a1313e4334aae487bf28bbde2fef46a2fbc298`）。未设置 `SDKROOT`，使用该 Zig 随附的 macOS 27.0 链接 stub，而不是分发 Xcode SDK；`libSystem.tbd` SHA-256 `01089e97e7372fdda64ef480f2c99d483daf0c7fc99298a137425ee3230588ab`。Bun 固定 `1.4.5`，未参与这一步的 Rust 链接。
- 原锁 SHA-256 `27d6a0397f90c41efd11a64374c029334eb980c27ce50ad872bfb9f1ac69f52e`；候选锁 SHA-256 `e60ae7dd4c7b680a7e03220d86f3e573e89db6c65c15e3435ccbd5ed197f1996`。原版两个架构都返回 101：Linux 构建主机未生成 `out/osx_libproc_bindings.rs`。候选通过，`llvm-objdump` 确认保持 Rust 的原目标最低版本：

| 目标 | Mach-O 架构 | 最低 macOS | 候选 SHA-256 |
|---|---|---|---|
| `aarch64-apple-darwin` | arm64 | 11.0 | `844f1bd20b6b588f0feca8118f6cd044d902f65fc63dbdf8bf82b54c9b6cc2e2` |
| `x86_64-apple-darwin` | x86_64 | 10.12 | `2498f28545acfe653d758f946e30944792a9928b68f5c7224f891aa392433bc3` |

两次并发的首次调用曾在共用 linker shim 缓存时遇到 `File exists`；为对照组分别设置临时目录和 XDG/Zig 缓存后成功。此处只确认依赖、链接和 Mach-O 部署属性。尚未检验 ABI 行为、Pi 字节码、安装扩展或原生进程所有权，也不算 Intel baseline 和 modern 的逐目标通过证据。原始日志和候选保存在本机 `/var/tmp/pi-darwin-link.bDwJhp`。

## 完整 Pi 候选：构建成功，原生比较进行中

带 `--bytecode`、Bun `1.4.5` 和源码构建 procward 的本地 Linux 候选已生成：ARM64 130060290 字节，Intel baseline 与 modern 各 138768688 字节。使用一次冻结的离线 catalog 快照（文件摘要清单的 SHA-256 为 `34dc6386aa385f6237338c61d736d84ee9184d9750ece951a62dc9dd84edbd82`）。这些探索构建不是两次独立的干净对照，也没有原生执行证据。

托管非发布比较每个目标固定同一提交、Bun、Rust、Zig 和依赖锁；第一台 Linux 生成目录快照并构建，第二台干净 Linux 接收同一快照，之后在一个对应架构的 Mac job 上建立原生对照并验收三份产物。

- ARM64：[46823924497](https://github.com/xz-dev/pi/actions/runs/46823924497)，提交 `6ed4f3ecee3cf9b7d27dc75eed0648786311ecb8`。
- Intel baseline 与 modern：[46824001249](https://github.com/xz-dev/pi/actions/runs/46824001249)，提交 `0b686951dbfefd275521abf95f6e5759edb74d8e`；分别产生独立比较记录。
- 早期两次 ARM64 运行未进入原生比较：`46822303211` 在工具版本记录用了错误的 `cargo zigbuild --version`；`46822883935` 的第一次 Linux 构建通过，但 artifact 默认排除隐藏的 `.manifest.json`，第二次正确拒绝不完整目录。现有运行改用独立二进制的版本命令，并明确传送及核对共同 catalog 的隐藏 manifest，没有放宽数据校验。

这两次成功运行的九个样本均通过原生冒烟（实际字节码命中、PTY/TUI、非管理员所有权、剪贴板和原生资源）及完整扩展生命周期。逐目标对比了 44 个共享 catalog 文件（含 manifest）、npm/Rust 锁的摘要和两次 Linux 链接器/SDK 摘要，均匹配。Mac 上直接计算的各候选 SHA-256 与其冒烟记录匹配。各组冷启动毫秒（原生、Linux 1、Linux 2）分别为 ARM64 `169 / 100 / 230`、Intel baseline `345 / 449 / 346`、Intel modern `598 / 547 / 416`；没有一致的明显冷启动退化，且大小均符合上限。精确摘要和原始日志见本机 `/var/tmp/pi-cross-comparisons.Jx7D1v/comparison-evidence.json` 及同目录日志。

**尚不批准切换。** 日志显示 `setup-zig` 默认恢复了全局/本地 Zig 缓存，有些来自此前同目标的构建。虽然 Cargo 工作区和原生运行独立，不能将这组结果计为两次无编译输出缓存的干净构建。资格复验关闭 Zig 编译缓存，并为每个 Linux job 分别新建 Cargo/Zig 输出目录；仅保留仓库锁、工具链下载缓存和每组复用的一份 catalog 输入。上传仅含冒烟、扩展收据和必要日志，不包含扩展测试的完整工作目录。复验运行：[ARM64 46829669695](https://github.com/xz-dev/pi/actions/runs/46829669695)（`1af3816e39e90f9fa4458ce217ac8addb0fdd18d`）与 [Intel 46829746515](https://github.com/xz-dev/pi/actions/runs/46829746515)（`d1f3808738c077521fd4ea74e90597a17b88ab3a`）。

## 无编译缓存复验：原生功能通过，暂不切换

两次干净 Linux 构建和同一次 Mac job 内的三样本对照，三个目标均完成。核对了每个 Linux job 的独立 Cargo/Zig 输出目录、未恢复 Zig 构建缓存、相同的 44 个 catalog 文件、npm/Rust 锁及两次 Linux 的编译器与 SDK stub 摘要。核对九份冒烟、安装套件收据和 job 内的 SHA-256，均绑定同一份各自的二进制。所有权、字节码、TUI、剪贴板、原生资源和每样本的 55 个扩展检查均通过。未签证、打 tag 或发布。

| 目标 | 原生冷启动 | Linux 候选 1 / 2 冷启动 | 原生大小 | 两份交叉大小 | 两次 Linux 占用 | 同机 Mac 对照排队 / 占用 |
|---|---:|---:|---:|---:|---:|---:|
| `darwin-arm64` | 163 ms | 222 / 172 ms | 130027266 B | 130060290 B | 131 / 121 s | 303 / 644 s |
| `darwin-x64-baseline` | 407 ms | 551 / 506 ms | 138752304 B | 138768688 B | 108 / 114 s | 4 / 938 s |
| `darwin-x64-modern` | 372 ms | 439 / 444 ms | 138752304 B | 138768688 B | 117 / 121 s | 3 / 885 s |

正式资格结论：**三个目标均保留原生构建加冒烟，不启用生产交叉路径。** 虽然绝对门槛和功能都通过，但每个目标的两份无缓存样本在该组均比原生对照慢，Intel baseline 多 99–144 ms，modern 多 67–72 ms，ARM64 多 9–59 ms。首轮有缓存时并非一致变慢，单次原生对照也不能排除测量顺序或宿主波动。不能断言交叉构建本身导致退化，但没有解释前也不能按规格批准。后续若重评，先做同机、交替顺序、多轮的隔离冷启动对照；不能用绝对时间上限替代这项比较。

表中 Mac 占用是一次 runner 跑三份完整样本的试验耗时，不是生产迁移后的耗时。生产未切换，三个目标继续择用已验证的原生合并路径，不混用失败候选或不同产物。完整摘要、日志和收据：本机 `/var/tmp/pi-clean-cross-comparisons.h7PWEs`。
