## Why

Pi 的 Bun 单文件版内置了扩展 SDK，但没有把它作为磁盘上的 npm 包安装。Fabric 等扩展能正常加载入口，却可能在第一次动态导入 SDK 时才报找不到 `@earendil-works/pi-coding-agent`，导致已经注册的工具不可用。

## What Changes

- Bun 单文件版中的扩展可以从 JavaScript 入口或其子模块延迟导入 `@earendil-works/pi-coding-agent`，无需另装 SDK，取得的导出与宿主一致。
- 用真正的 Pi 单文件可执行程序验收这个行为，而不是只在源码测试进程里模拟加载器。

## Capabilities

### New Capabilities

- `extension-sdk-resolution`：规定 Bun 单文件宿主如何为同进程扩展解析 SDK 包名。

### Modified Capabilities

## Impact

涉及 `packages/coding-agent` 的扩展加载器与单文件二进制回归测试。不修改 Fabric、扩展安装或更新命令、Node/npm 版解析行为，也不新增依赖或配置。
