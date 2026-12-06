# extension-sdk-resolution Specification

## Purpose

规定 Bun 单文件版如何让扩展及其子模块通过静态或动态导入使用宿主内置的 coding-agent SDK，同时保持其他依赖和 Node/npm 版的包解析规则不变。

## Requirements

### Requirement: Bun 单文件宿主向扩展提供同一份 SDK

Pi 的 Bun 单文件可执行程序 SHALL 允许同进程扩展通过 `import("@earendil-works/pi-coding-agent")` 取得宿主内置 SDK 的导出，即使磁盘上没有可解析的 SDK 包。扩展入口及其子模块均可延迟导入；静态和动态导入得到的 `createAgentSession` MUST 是同一个函数。

#### Scenario: 入口在注册后首次使用 SDK

- **GIVEN** Bun 单文件版加载了一个 ESM `.js` 扩展，扩展及其祖先目录没有安装 SDK 包
- **WHEN** 入口完成注册后，回调第一次动态导入上述包名
- **THEN** 导入成功，`createAgentSession` 与宿主静态提供给扩展的函数严格相等

#### Scenario: 子模块延迟导入 SDK

- **GIVEN** 同一扩展的入口引用一个独立的 ESM `.js` 子模块，磁盘上没有可解析的 SDK 包
- **WHEN** 调用该子模块中延迟导入 SDK 的函数
- **THEN** 子模块取得与入口相同的 `createAgentSession` 函数

### Requirement: 原生映射仅覆盖约定的宿主包名

此兼容行为 SHALL 仅新增对 Bun 单文件版中精确包名 `@earendil-works/pi-coding-agent` 的原生解析支持。其他包名、该包名的未映射子路径，以及 Node/npm 版的解析规则 MUST 保持不变。

#### Scenario: 普通扩展依赖不被替换

- **GIVEN** 单文件版加载的扩展安装了一个与 SDK 无关的本地测试依赖
- **WHEN** 扩展动态导入该依赖
- **THEN** 扩展读到该依赖自己的导出，不是宿主 SDK 的导出

#### Scenario: Node 版保持原有解析

- **WHEN** 同一个 JavaScript 扩展在已安装 Pi npm 包的 Node 宿主中导入 SDK
- **THEN** Node 版按原有规则加载 SDK，不需要 Bun API
