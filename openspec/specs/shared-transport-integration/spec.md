# shared-transport-integration Specification

## Purpose

让 Pi 内置供应商直接消费独立维护的传输包，在不安装插件时获得与扩展一致的压缩策略和环境代理，同时保持既有公共导出、自定义发送与浏览器行为。

## Requirements

### Requirement: 内置供应商消费共享传输包

Pi 内置供应商 MUST 通过 `@xz-dev/ai-transport`（以完整 Git SHA 固定）使用 HTTP 压缩、上传编码查询、WS 压缩策略与协商查询、传输标签。公共入口的五个导出 MUST 保持原有名称与签名。

#### Scenario: 公开入口与内置调用共享策略
- **WHEN** 扩展通过公开入口查询上传编码或 WS 协商结果
- **THEN** 它与内置供应商调用看到同一实现实例与同一拒绝记忆

### Requirement: 代理位于压缩内层且不重复压缩

五个供应商 HTTP 发送点的默认 fetch MUST 组合为压缩器包裹环境代理 fetch。调用方提供的 fetch MUST 保留原有最终发送者语义。

#### Scenario: 默认 HTTP/SSE 上传
- **WHEN** 设置了 `HTTP_PROXY`（或 npm/大小写别名）且未提供自定义 fetch
- **THEN** 请求经代理发出，只有一次内容编码，服务端解码后的 JSON 与未压缩请求相等

#### Scenario: 自定义 fetch
- **WHEN** 普通供应商调用方传入 `fetch`（Codex 除外）
- **THEN** 该函数收到原始 JSON，不被代理或压缩包装；Codex 的自定义 fetch 仍接收压缩请求并作为最终发送者

#### Scenario: NO_PROXY 与取消
- **WHEN** 目标命中 `NO_PROXY` 或请求在发送前/等待响应时被取消
- **THEN** 命中时直连；取消时以 aborted 结果结束且不发送额外代理请求

### Requirement: WebSocket 代理解析与连接隔离

Responses WebSocket MUST 按 `ws:`/`wss:` 目标及 `WS_PROXY`/`WSS_PROXY`/`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 解析代理，并使用代理 agent；未设置代理时必须保持直连。连接池与恢复/检查点状态 MUST 按解析后的代理分区。

#### Scenario: 代理切换与复用边界
- **WHEN** 同一会话先经代理连接，再用 `NO_PROXY` 直连，然后回到代理
- **THEN** 直连不复用代理连接；回到代理时可复用该代理的原空闲连接，升级次数与隧道数正确

### Requirement: 浏览器行为保持

浏览器构建 MUST 继续不启用压缩与代理，且仍可从公开入口导入相同的函数集合。浏览器 smoke 构建 MUST 通过。

#### Scenario: 浏览器构建保持原有行为
- **WHEN** 以浏览器目标构建传输包，并从公开入口导入
- **THEN** 压缩与代理均不启用，公开入口导出的函数集合与原有相同，浏览器 smoke 构建通过
