# codemode-standalone-worker Specification

## Purpose

让独立可执行文件在没有源码树的目录里运行 codemode 脚本，worker 从可执行文件内嵌入口启动并返回脚本结果。

## Requirements

### Requirement: 没有源码树时脚本仍能返回结果

编译出的独立 Pi SHALL 在当前目录没有 Pi 源码、也没有 `src/extensions/codemode/worker.ts` 的情况下执行 codemode 脚本，并把脚本结果交回调用方。失败信息 MUST NOT 是找不到 `./src/extensions/codemode/worker.ts`。

#### Scenario: 从无关目录运行脚本

- **WHEN** 用户把独立二进制复制出来，在一个没有源码树的目录里让它执行一段返回固定文本的 codemode 脚本
- **THEN** 工具结果包含该文本，进程不因找不到 worker 源码文件而失败

#### Scenario: worker 不从当前目录的源码文件加载

- **WHEN** 上述目录里不存在 `src/extensions/codemode/worker.ts`
- **THEN** worker 仍能启动并完成脚本；Pi MUST NOT 把该相对路径当作磁盘上的模块去读取

### Requirement: 每个平台的发布验收都执行该检查

发布验收 SHALL 对每个平台的独立二进制运行同一次检查：在没有源码树的目录里执行 codemode，并确认 worker 返回了脚本结果。任一平台未通过时，该平台的验收 MUST 失败。

#### Scenario: 发布冒烟覆盖编译产物

- **WHEN** 某个平台的 Publish 验收运行该平台的编译二进制
- **THEN** 验收在没有源码树的目录里执行 codemode 脚本，并以脚本结果作为通过条件
