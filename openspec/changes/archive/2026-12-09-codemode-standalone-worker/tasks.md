## 1. 规格

- [x] 1.1 在 `openspec` 分支写下 proposal、design、spec 与 tasks，并用 `openspec validate codemode-standalone-worker --strict` 通过

## 2. 运行时地址

- [x] 2.1 独立二进制返回 `new URL("./src/extensions/codemode/worker.ts", moduleUrl)`。单元测试同时覆盖 `file:///B:/~BUN/root/pi` 与 `file:///$bunfs/root/pi`，并保持 Node 打包与未打包的原有结果

## 3. 发布编译入口

- [x] 3.1 `scripts/build-binaries.sh` 用包根的一次性入口编译，worker 参数仍是 `./src/extensions/codemode/worker.ts`。打包测试断言 bun 收到包根入口、脚本源码仍导入 `./src/bun/cli-portable.ts`，构建结束后入口文件不留下

## 4. 发布验收

- [x] 4.1 `smoke-binary-release.mjs` 在空目录里调用 `scripts/smoke-test-codemode-binary.mjs`，`requiredCommands` 含 `codemode`，使每个平台的 Publish 都跑它
- [x] 4.2 用修复后的编译二进制在没有源码树的目录复跑该冒烟，对照修复前的 `PI_CODEMODE_BINARY_SMOKE_FAILED`；并跑 worker 地址单元测试

## 验证记录

- `openspec validate codemode-standalone-worker --strict` 通过。
- 发布二进制 `xz-v1.8.0-xz.475.1.ge21479a6`（Linux x64 baseline）在 `/tmp` 下执行 codemode，工具结果为 `Cannot find module './src/extensions/codemode/worker.ts'`。同一二进制上 `scripts/smoke-test-codemode-binary.mjs` 退出 1，stdout 为 `PI_CODEMODE_BINARY_SMOKE_FAILED`。
- 修复后的编译产物内嵌 `/$bunfs/root/src/extensions/codemode/worker.js`。从 `/tmp` 运行同一冒烟脚本，stdout 为 `PI_CODEMODE_BINARY_SMOKE_OK`，退出 0。本地产物用 `PI_PROCWARD_INCLUDED=false`，因为本机 Cargo 1.83 不能编 edition 2024 的 procward；worker 地址不依赖 procward。
- 重放 `scripts/rebuild-from-inputs.sh` 全量顺序完成，marker 含 `codemode-standalone-worker`。在该树上跑 upstream-sync 的 “Test update retries and safety” 命令，加上 `test/codemode-worker-config.test.ts`，10 个文件 414 个测试通过。
