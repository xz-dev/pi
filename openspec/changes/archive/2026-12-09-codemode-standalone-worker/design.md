## Context

见 proposal.md。上游 `scripts/build-binaries.sh` 的主入口是 `./dist/bun/cli.js`，worker 入口是 `./src/extensions/codemode/worker.ts`。两者没有共同的 `src/` 前缀，Bun 把 worker 存在 `/$bunfs/root/src/extensions/codemode/worker.js`。运行时返回的 `./src/extensions/codemode/worker.ts` 能对上这个名字。

下游发布脚本改成三个入口都在 `src/` 下（`./src/bun/cli-portable.ts` 与两个 worker）。Bun 会去掉入口的最长公共目录，worker 实际存在 `/$bunfs/root/extensions/codemode/worker.js`。运行时仍要 `./src/extensions/...`，图里没有这个名字，于是按当前目录去磁盘上找，任何没有源码树的目录都失败。`xz-v1.8.0-xz.475.1.ge21479a6` 的 Linux x64 baseline 二进制在 `/tmp` 下复现了 `Cannot find module './src/extensions/codemode/worker.ts'`。文件已经编进二进制，字符串表里是 `/$bunfs/root/extensions/codemode/worker.js`。

Bun 1.4.5 的单文件文档要求 worker 作为额外 `--compile` 入口，并用 `new Worker(new URL("./worker.ts", import.meta.url))` 引用。相对字符串在对不上内嵌名字时会落到 cwd。`new URL(...).href` 这种 `file://` 字符串会被 `worker_threads` 拒绝，必须传 URL 对象。oven-sh/bun#40619 让 Windows 上的 `file:///B:/~BUN/...` 也能对上内嵌入口；发布钉的就是 1.4.5。用 `--minify --bytecode --format=esm` 编译时，`import.meta.url` 是 `file:///$bunfs/root/<outfile>`，相对 `./src/extensions/codemode/worker.ts` 指向内嵌的 `worker.js`。

仓库里已有 `scripts/smoke-test-codemode-binary.mjs`：在临时目录起一个本地补全服务，让二进制执行 `text("PI_CODEMODE_WORKER_OK")`。它对当前发布二进制失败（stdout 为 `PI_CODEMODE_BINARY_SMOKE_FAILED`），但 Publish 没有调用它。

Pi Durable、p2、p4 的 codemode worker 跑在源码或宿主模块里，不是这条单文件编译路径，不能直接复用。Codex、Claude Code、OpenCode、Hermes 的独立二进制如何嵌入 worker 未核源码，标为未知。

## Goals / Non-Goals

**Goals:** 独立二进制从无关目录跑通 codemode；运行时地址与编译入口的内嵌名字一致；每个平台的发布冒烟都执行现有 codemode 二进制检查。

**Non-Goals:** 不改 Node 打包版的 data URL worker，不改 pi-codemode 里 `new Worker` 的调用形状，不自写模块加载器，不改 codemode 是否默认启用，不改 image-resize 的产品代码。

## Decisions

1. **运行时返回 `new URL("./src/extensions/codemode/worker.ts", moduleUrl)`。** 这是 Bun 文档里的地址形式，并且相对包根，与入口参数一致。相对字符串 `./src/extensions/codemode/worker.ts` 只在内嵌名字碰巧相同、且解析器不再落到 cwd 时才成立；当前发布产物已经证明它会落到磁盘。传 URL 对象，不传 `.href` 字符串。
2. **发布编译的主入口放到包根，worker 入口路径不变。** 构建时写一次性的 `pi-compile-entry.ts`，内容只有 `import "./src/bun/cli-portable.ts";`，编完即删。这样公共前缀不再是 `src/`，worker 仍叫 `src/extensions/codemode/worker.js`。`npm run build:binary` 的主入口已经是 `dist/bun/cli-portable.js`，与这个名字一致，不用改。不用符号链接：Windows 发布机上的符号链接不可靠。
3. **验收复用 `scripts/smoke-test-codemode-binary.mjs`，由 `smoke-binary-release.mjs` 调用。** 该脚本自己的 cwd 是空的临时目录。把它放进每个平台已经在跑的冒烟，比再写一个加载器更接近用户路径。命令名记入 `requiredCommands`，聚合验收会拒绝缺了这一步的记录。

## Risks / Trade-offs

- **公共前缀规则是 Bun 的行为，不是我们声明的 API。** 再增加一个包根之外的入口会再次改掉内嵌名字。缓解：主入口固定在包根，worker 入口保持 `./src/extensions/codemode/worker.ts`，打包测试锁定这两条参数。
- **Windows 只在 Bun 1.4.5 的解析修复上成立，本机不能跑 Windows 二进制。** 缓解：单元测试锁定 `file:///B:/~BUN/root/pi` 生成的 URL；Linux 编译产物做端到端。发布钉死 1.4.5，不升到未读过说明的 Bun。
- **image-resize 仍用 `./src/utils/image-resize-worker.ts` 字符串，失败则进程内缩放。** 入口布局改完后，发布二进制里的这个字符串会重新对上内嵌 worker。这是同一前缀规则的结果，不在本次产品改动里单独验收。
