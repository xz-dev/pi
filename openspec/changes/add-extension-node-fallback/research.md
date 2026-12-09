# 插件内 Node 回退：原生模块与进程隔离对照（2026-12-06）

研究记录，不是发布验收或规格变更。Linux x64 GNU，正式 Pi `1.8.0-xz.464.1.g051132b5` 自带 Bun 1.4.5，jiti 2.7.0。实验在临时 HOME/PATH 中运行，不改真实安装。`ec2f35a0` 新增的 [Bun SDK 模块注册](https://github.com/xz-dev/pi/blob/ec2f35a03291e7ed7e46a1028010704647ea4c10/packages/coding-agent/src/core/extensions/virtual-modules.ts) 返回单一共享 SDK；它不是按调用插件选择 `child_process` 的机制。

## 同一宿主：`createRequire` 不是非得漏掉

用同一物理双格式包（`exports.require` → `.cjs`，`exports.import` → `.mjs`），并发加载允许/排除的入口。调用都真正启动 `node -e …`，不是只比较函数名。

| 无外部 Node 的对照 | 允许插件直接 / 经 `createRequire` 取 `child_process` | 允许插件通过 `createRequire('shared-probe')` 间接启动 | 副作用 |
|---|---|---|---|
| 只代理 `createRequire` 返回函数的内置模块分支 | Bun / Bun | `ENOENT` | 原生 `require` 加载了库，库内部启动不经过插件绑定 |
| 所有 JS 通过同一插件的 jiti 策略求值，但每次创建新的 require 入口 | Bun / Bun | Bun | 两次 `require` 得到不同对象；与 `require.cache` 的 exports 也不相等 |
| 共享插件私有模块缓存，向 CJS 调用者返回真实 `module.exports` | Bun / Bun | Bun | 对象身份和循环引用恢复；初次求值抛错却会留下半初始化模块，第二次加载意外成功 |
| 再给同步求值失败补上私有缓存回滚 | Bun / Bun | Bun | 本组身份、循环引用、失败重试、条件导出与 JSON 对照通过 |

最终原型还覆盖静态/动态 ESM：允许插件 5 种调用路径都得到 `1.4.5`，排除插件 5 种都是 `ENOENT`；宿主 `/bin/sh` 仍找不到 Node。再把真正 Node 放回 PATH，5 种路径对两方都选择了真 Node。**这是临时修改过的 jiti，非官方公开 API。** 不应把本实验对同步 `spawnSync` 和模块缓存的结果外推到 `fork`、原生扩展、完整 ESM 语义或 Windows。对照用的源码入口见 [jiti v2.7.0](https://github.com/unjs/jiti/tree/v2.7.0/src)。

## Worker 与独立进程：环境能隔离，宿主 API 不能直接搬

分别并发启动两个 `node:worker_threads.Worker` 或两个独立子进程，用公开的 `env` 选项给允许方的 PATH 末尾加私有启动器。同一 CJS/ESM 文件、显式 `createRequire` 及异步回调均实测：允许方通过；排除方与宿主都找不到 Node。插件自己的 `/bin/sh` 也正确继承各自环境。

但这不是未经修改的 Pi 插件已经可以放进 worker 的证据。[Pi 的事件总线](https://github.com/xz-dev/pi/blob/ec2f35a03291e7ed7e46a1028010704647ea4c10/packages/coding-agent/src/core/event-bus.ts#L12-L27)在同一宿主中调用监听器；[官方 Intercom](https://github.com/nicobailon/pi-intercom/blob/918f9735e823354ade0476bf952c11cab8d8125d/index.ts#L2152-L2160) 在 `emit` 参数中传递 `claim` 闭包，紧接着读取其结果。普通异步消息无法保持这个调用次序或直接传递这个函数。Pi 的 [renderCall](https://github.com/xz-dev/pi/blob/ec2f35a03291e7ed7e46a1028010704647ea4c10/packages/coding-agent/src/core/extensions/types.ts#L686-L695) 也同步返回带方法的组件而非 JSON。全插件 worker 化需另做宿主接口桥接，不能当作此修复的一行替代。

## MCP：不用换加载器；启动器的环境变量仍需验证

直接运行产品的 [MCP 客户端及 stdio 传输](https://github.com/xz-dev/pi/blob/ec2f35a03291e7ed7e46a1028010704647ea4c10/packages/mcp/src/transports/stdio.ts#L106-L132)，使用其 echo fixture。只给允许服务传入私有 PATH，两种命令（直接 `node server` 与 `/bin/sh` 再 `exec node server`）均完成初始化、列工具、真实调用及观察退出；两种排除对照均未连接，宿主 shell 不见 Node。这里测试的是传输边界，**没有实现设置解析、Pi 的 MCP 注册/选择、或完整二进制发布链路**。

另测得：仅用 `BUN_BE_BUN=1 exec pi "$@"` 的启动器会把模式标志传给孙进程，脚本内 `pi --version` 也会误报 Bun 版本 `1.4.5`。诊断对照：以启动器私有 `--preload` 在脚本起始删除标志，同一命令返回 Pi `1.8.0-xz.464.1.g051132b5`，带空格的脚本参数保持。仅验证了 Linux `-e`，尚不是通用启动器方案。

## 合并验证：同插件内的对象身份不等于跨插件共享

把上述私有缓存、错误回滚、插件局部 `child_process` 和去除模式标志的启动器放入**同一个** Linux 独立产物的测试宿主（通过测试扩展加载，非已集成的发行版）。两个不同路径的入口通过 `createRequire` 加载同一物理 `shared.cjs`；该库既导出可写状态，也捕获 `spawnSync`。此外用同一允许策略加载未修改的官方 Intercom，不覆盖 broker 配置。

- 两个原版 jiti 实例：取到的 `module.exports` 为同一对象，入口 A 将状态置为 `17`，入口 B 读到 `17`。只切换 A 到候选加载器：A、B 得到不同对象，A 写 `17`，B 仍读到初始值 `0`。因此候选确实改变了某些既有插件间共享原生依赖的行为，不是仅有理论风险；不意味所有 Pi 插件依赖此行为。
- 同一轮，A 的 `node` 实际运行 Bun 1.4.5、保留带空格参数，其孙进程执行 `pi --version` 返回 Pi 而不是 Bun；B 仍是 `ENOENT`，内置 Bash 仍返回 `127`。未修改的 Intercom 保持原 `node --import …tsx… broker.ts` 参数，broker 握手、RPC、退出和端点清理均成功。回执：`/var/tmp/pi-fallback-combined.sL2rB7/combined.json`；复跑入口：同目录 `run.py`。
- 要维护候选，需要改 [jiti `src/require.ts:16–43`](https://github.com/unjs/jiti/blob/v2.7.0/src/require.ts#L16-L43)（内置模块优先于虚拟绑定）、[`src/eval.ts`](https://github.com/unjs/jiti/blob/v2.7.0/src/eval.ts#L35-L138)（原生求值与缓存传递）以及 [`src/jiti.ts`](https://github.com/unjs/jiti/blob/v2.7.0/src/jiti.ts#L96-L148)（`createRequire` 与缓存可见性）。可以在可审查的 TypeScript 源码实现，但不是当前 `jiti/static` 的公开配置项，而是需要持续维护的加载器改动。**不建议按当前候选启用发行默认 `[]`**。除非明确接受按插件拆分这类共享状态，否则需要保留同一模块实例、按实际调用归属分流的不同方案。尚未证明这样的方案既不碰全局入口、又能覆盖现有同步/异步调用。

## 调用方分流：在同一个 CJS 单例上兼顾 A、B

前面的 `17 → 0` 是**按插件分缓存、在加载时绑定策略**的结果，并非模块共享必然导致策略串用。在同一 Linux 产物、同一官方 Intercom 和同一原始 broker 参数下，替换单一实验变量：CJS 单例捕获一个中性的启动函数，真正 `spawn` 时查询 `AsyncLocalStorage` 中的调用来源，而不是记录首次加载它的插件。仅对允许来源的这次启动追加私有 PATH，不替换宿主 `child_process`；无可识别来源时保留原行为。

| 同宿主检查 | 结果 |
|---|---|
| 两个不同入口 `createRequire` 同一个 `shared.cjs`，A 写 `17`；定时器及 Promise 交错后分别启动 | A 和 B 持有同一个 `module.exports`，B 读到 `17`；A 实际运行 Bun，B 仍为 `ENOENT` |
| A 触发 Pi 事件，B 的监听器调用共享库 | **反例：** 仅在注册时进入 B 的上下文，执行时却继承 A，错误运行 Bun；调用监听器时显式恢复注册者 B 后得到 `ENOENT`。反向 B 通知 A 时 A 可回退。无来源直接调用不给回退 |
| A 的上下文中委托调用 SDK 内置 Bash；另在独立 RPC 请求运行 Bash | 两条 `node --version` 均退出 `127`。宿主 PATH 未变，`BUN_BE_BUN` 未设置；允许子树里再次执行 `pi --version` 返回 Pi 而非 Bun |
| 同一候选加载官方 Intercom | 原始 `node --import …tsx… broker.ts` 得到匹配请求 ID 的 `health_ok`，RPC 成功、broker 退出及端点清理、宿主正常退出 |

**第二个反例：不能把所有模块都放进共享缓存。** 未修改的两个 jiti 实例各自转译同一个静态 TS 依赖，A 写 `23`、B 读 `0`；把全部缓存共用后，B 错读 `23`。在实验中只让 `createRequire` 指向的 `.cjs` 走共享缓存，静态 TS 留在原来的实例缓存，再跑同一套对照，CJS 的 `17` 可见、TS 的 `23` 不可见。按**原有加载路径**保留模块身份与按**执行调用者**分流是两件不同的事。

**适用边界。** 这是基于临时 jiti 变体的可行性证据，不是通用模块分类器或安全隔离。产品不能用 `.cjs` 后缀代替原生求值判定；还需验证没有经 Pi 注册的回调、其他 API 回调/宿主重入、原生 ESM、模块重载与平台行为。实现评审可以排除“每插件私有缓存”及“一律共享缓存”，但不能据此发布。回执：`/var/tmp/pi-fallback-als.YNRDSt/combined.json`（共用缓存反例）、同目录 `combined-split.json`（分开两条路径）；复跑 `PROBE_SPLIT=1 python3 run.py`。

## 原生 ESM 对照：插件之间共享，不等于与原生宿主共享

两个不同的 TS 插件入口分别用静态 `import * as` 和动态 `import()` 指向同一物理 `library.mjs`；另由宿主直接 `import()` 该文件。在新的独立进程中分别跑各加载策略，隔离 HOME/PATH、实际 Pi 产物、Bun 1.4.5、jiti 2.7.0 和脚本不变。下表值由库自己的 `readValue()` 读取模块状态；四个插件视图依次为 A 静态、A 动态、B 静态、B 动态。

| 加载策略 | A 静态写 17 后四个视图 | A 动态再写 29 后，宿主直接导入读到 | 并发裸 `node`（A / B） |
|---|---|---:|---|
| 原生 Bun，不经 jiti | 17 / 17 / 17 / 17 | 29 | 找不到 / 找不到 |
| Pi 当前参数的原版 jiti | 17 / 17 / 17 / 17 | 29 | 找不到 / 找不到 |
| 上个原型（仅显式 `createRequire(.cjs)` 共享） | 17 / 17 / 0 / 0 | 0 | Bun / 找不到 |
| 候选中全插件共用求值缓存 | 17 / 17 / 17 / 17 | 0 | Bun / 找不到 |

原版 jiti 的不同 namespace 包装对象本来就不 `===`；本例从每个包装读到的库导出的对象标记却相同，也和宿主直接原生导入的标记相同。先读过的数值属性在包装上还有缓存现象，故不用单次 `namespace ===` 或属性快照断定是否同一模块。上述状态结果与导出标记相互印证。两个候选的 A 静态/动态实际启动均返回 Bun 1.4.5，B 静态/动态均为 `ENOENT`，宿主 `/bin/sh` 四轮都找不到 `node`。

**结论：** 先前针对 CJS/TS 的分缓存原型未保留原生 ESM 的跨插件共享语义。全插件共用缓存只恢复插件间的单例，不能让被 jiti 重新求值的模块与 Bun 原生缓存里的同一文件合为一份；也会改变上一组原本独立的 TS 模块。因而不能据此将排除列表默认设空。这是对两种候选的反例，不是对所有调用归属方案的不可能性证明。复现及四组 JSON：`/var/tmp/pi-fallback-esm.iK6aXn/probe.mjs`、`native.json`、`stock.json`、`split.json` 和 `all-shared.json`。

## 原生首次加载钩子：保住了单例，但不能追溯宿主预载

不用 jiti 重新求值。四个独立 Linux 进程各用 Bun 1.4.5、同一物理 `library.mjs`；两个插件分别静态和动态导入，宿主也直接导入。`Bun.plugin().onLoad` 的实验过滤器只匹配这个已知文件，把它的 `spawn` 导入指向按调用来源分流的绑定；磁盘源码、裸 `node --version` 参数及宿主的 `child_process` 均未改。

| 相对于该文件首次导入的注册时机 | 钩子命中 | A（允许）/ B（排除） |
|---|---:|---|
| 无钩子 | 0 | `ENOENT` / `ENOENT` |
| 导入前注册，随后宿主先导入 | 1 | Bun 1.4.5 / `ENOENT` |
| 导入前注册，随后插件先导入 | 1 | Bun 1.4.5 / `ENOENT` |
| 宿主先导入，再注册钩子 | 0 | `ENOENT` / `ENOENT` |

四轮中各方的原生 namespace 对象均严格相同，宿主均能读到插件写入的 `29`；无来源调用为 `ENOENT`，宿主 shell 均找不到 Node。**决定因素是钩子是否早于首次求值，不是谁先导入。** 这是已知路径的机制对照，未证明能预先识别未来插件的依赖。对已预载依赖，不能将“后来注册 `onLoad`”视为完整透明方案。本轮停在这一边界，不清理生产缓存、不扩大拦截范围、不启用默认回退。原始回执及驱动：`/var/tmp/pi-fallback-native-load.dVGo5q/`。

## 在真实 Pi 启动入口编译候选：窗口存在，不等于能识别任意依赖

取实际发布过的 `072847a42b` 源码归档，在独立目录编译 Linux x64 Pi（Bun 1.4.5、原项目 `build-host-binary.mjs`、保留 procward）。只在实验副本中接两个位置：`cli-portable.ts` 的所有权初始化之后、`sandbox-env-setup` / `runtime-setup` 之前可注册测试钩子；真实插件加载器在执行测试入口前记录顺序，并在 A、B 已注册的回调被调用时恢复各自身份。钩子只匹配一个预先知道路径的本地 ESM，不拦截宿主 `spawn`。每种顺序在新的 HOME、agent 目录和无 Node 的 PATH 里独立启动，未改用户配置或发行默认值。

| 同一候选的启动顺序 | `onLoad` 次数 | A 的静态/动态调用 | B 的静态/动态调用 |
|---|---:|---|---|
| 不装钩子，宿主先导入 | 0 | 均 `ENOENT` | 均 `ENOENT` |
| 入口注册，宿主先导入 | 1 | 均返回内置 Bun `1.4.5` | 均 `ENOENT` |
| 入口注册，插件先导入 | 1 | 均返回内置 Bun `1.4.5` | 均 `ENOENT` |
| 宿主先导入，到首个插件入口时才注册 | 0 | 均 `ENOENT` | 均 `ENOENT` |

四组中，宿主和两插件看到相同的导出对象标记；宿主都读到插件写入的 `29`。内置 RPC Bash 执行 `node --version` 均退出 `127`，`get_state` 和 Pi 正常退出。这里的宿主预载是实验主动安排的对照，不表示真实 Intercom 的依赖已被宿主预载。用原项目构建的候选证明了这个入口确实可用，但过滤的是已知文件，尚未验证如何在第三方插件及其动态依赖首次求值前决定哪些导入应接入分派；也没有把 fixture 的名字当作产品排除设置。正式设计仍需评审，不应默认启用。

回执：`/var/tmp/pi-fallback-boot.t91FXk/verified.json`（含二进制 SHA-256、逐组加载顺序、结果及诊断路径）。此 Linux 实验不替代 Windows、macOS 或完整发行验收。

## 编译后新增插件：能在冷加载上下文中归属，不等于能追到导入边

先编译 Linux 候选，再随机生成两个本地插件包、各自的 TS 入口和两个传递依赖包（插件 → 外层 ESM → 调用 `node` 的叶子 ESM）。每组都在独立 HOME 用 `pi install <本地包路径>` 安装同一对包，由真实 Pi 根据设置发现入口；不传 `--extension`，不向钩子提供依赖包名或文件名。B 的入口仅用于模拟用户排除项。候选对实验根目录以外不做处理，实验只替换一种已知的 `spawn` 导入写法；目录限制不是到达某个依赖的证据。

| 同一二进制、同一组安装包 | A / B 的实际 `node --version` | 两入口读到的叶子模块初始化标记是否相同 |
|---|---|---|
| 基线，不注册探针 | `ENOENT` / `ENOENT` | 相同 |
| 在已发现的入口播种，只按 Bun `onResolve` 的 importer 传递 | `ENOENT` / `ENOENT` | 不同 |
| 另外在 `jiti.import(入口)` 期间绑定插件调用上下文 | Bun 1.4.5 / `ENOENT` | 相同 |

**第一处断点就是入口 → 外层包。** jiti 将该包解析成文件后，Bun 探针收到的 importer 是 `/$bunfs/root/pi`，不是已发现的插件入口。两个启用探针的模式都没有记录到可归属的解析边。成功组第一次看到叶子时 `known=false, byContext=true`：成功来自加载时仍有插件上下文，不是 Bun 报告了一条完整依赖链。只按边观察的组还出现了和无钩子基线不同的模块标记；不能称它对缓存透明，具体内部原因未证实。三组 `get_state` 成功，内置 Bash 均退出 `127`。

**产品判断：** 编译时不知道名字的新装本地插件，在这个冷加载路径中可以零逐包配置地回退。不应将它表述为能拦截任意未来插件：先前的宿主预载反例仍成立；独立第三方回调缺少可证明来源及其他导入写法也未获得覆盖。保持完整契约时不启用发行默认；若接受仅支持可归属的冷加载，应明确改变规格，而非默认扩大改写范围。本轮未改正式实现。复现：`/var/tmp/pi-fallback-discovery.YfgCC8/verify-discovery.py`；回执 `runs/after-build-1oh2t1qp/verified.json` 及各组 `trace.jsonl`（相对于上述脚本目录）。

## 建议与复现

优先评估保留既有模块身份、按实际调用来源分流的同进程加载器接口；不要把压缩后的 jiti 实验补丁带入发行。Worker 适用于本就以消息通信的工作，不作为现有同步插件的透明替身。MCP 的 stdio 可用现有参数传入环境，不需要等待新的宿主架构。启动器的模式泄漏应列入共用反例。下一步若产品化，应同时验证重载/清理、真实扩展事件和渲染，以及 Linux、macOS、Windows；不要因本记录勾选产品任务或启用默认回退。

本机实验目录：`/var/tmp/pi-fallback-research.SsWzZg/`。`env-isolation.mjs` 测 worker/子进程；`scoped-create-require.mjs`、`owned-cache-control.mjs` 做同进程对照（须先准备前一轮 `/var/tmp/pi-node-fallback.c6tUsT/jiti-instance-probe/`）；`mcp-scope.mjs` 测 stdio。结果见 `env-isolation-results.json`、`owned-create-require-results.json`、`owned-rollback.json`、`owned-true-node.json`、`mcp-results.json`。全部探针仅使用独立目录、现有候选和本机源码，没有推送或触发 CI。
