## 1. 规格

- [ ] 1.1 在 `openspec` 分支写下 proposal、design、spec 与 tasks，并用 `openspec validate codemode-standalone-worker --strict` 通过

## 2. 运行时地址

- [ ] 2.1 独立二进制返回 `new URL("./src/extensions/codemode/worker.ts", moduleUrl)`。单元测试同时覆盖 `file:///B:/~BUN/root/pi` 与 `file:///$bunfs/root/pi`，并保持 Node 打包与未打包的原有结果

## 3. 发布编译入口

- [ ] 3.1 `scripts/build-binaries.sh` 用包根的一次性入口编译，worker 参数仍是 `./src/extensions/codemode/worker.ts`。打包测试断言 bun 收到包根入口、脚本源码仍导入 `./src/bun/cli-portable.ts`，构建结束后入口文件不留下

## 4. 发布验收

- [ ] 4.1 `smoke-binary-release.mjs` 在空目录里调用 `scripts/smoke-test-codemode-binary.mjs`，`requiredCommands` 含 `codemode`，使每个平台的 Publish 都跑它
- [ ] 4.2 用修复后的编译二进制在没有源码树的目录复跑该冒烟，对照修复前的 `PI_CODEMODE_BINARY_SMOKE_FAILED`；并跑 worker 地址单元测试
