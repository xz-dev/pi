## 1. 锁定原生验收与分支

- [x] 1.1 从最新 `origin/patch/process-ownership` 创建独立工作区，不移动主工作区；用 `git branch --show-current`、`git status` 和基线测试确认分支及旧行为仍在。
- [x] 1.2 在 `owned-bash-tool.test.ts` 分开受管与 opt-out 预期。用真实 procward、带 PID 握手的后台子进程与并行命令验证：受管调用返回时子进程与 helper 消失、另一命令存活；opt-out 不被强行回收。先证明受管断言在旧实现上失败，夹具始终清理自己的进程。

## 2. 实现执行结束与清理证据

- [x] 2.1 在 `owned-exec.ts` 和 registry 区分命令执行与连接所有者；在 `owned-exec.test.ts` 验证普通任务在 X 后不成为后台任务，只有完整 S/X/C、EOF 及 helper 关闭才能从 registry 移除。
- [x] 2.2 接通 bash、PowerShell、`!`、`pi.exec` 的终态与有界清理；用实际入口和受控 transcript 测试命令状态 0/7、输出排空、缺 C、缺 EOF、helper 不关闭、取消与超时，验证未确认不会成为成功，保留原始原因且等待有界。
- [x] 2.3 在 `sdk-process-ownership.test.ts` 等针对性测试中验证分离执行返回 ID 后仍可运行、自然完成及取消都能回收；对同一 MCP stdio 连接发两次请求，验证两次可用且断开后清理，不影响并行任务。

## 3. 对齐文档与交付验收

- [x] 3.1 在产品分支更新 `docs/process-ownership.md`、相关工具描述与用户指引；逐条核对普通 `&`、显式后台任务、独立服务三种示例。同步规格前消除旧 `tool-wrapping` 的冲突保证，用 OpenSpec 校验最终规格。
- [x] 3.2 在 `ci` 独立工作区调整 `scripts/fixtures/owner/installed-contract.mjs` 及相应 smoke 断言；以实际安装版核验普通后代与 owner 不外留，不删除低层 `--retain-descendants` 原生协议覆盖。
- [x] 3.3 在合并视图运行所有改动的针对性测试与 `npm run check`，使用 `scripts/rebuild-from-inputs.sh` 全量本地回放分支输入，并核对普通命令无额外 stderr。交付时按授权同步后，核对持久分支及 `origin/main` 均含对应变更。
