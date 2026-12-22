## 1. 固化现有边界

- [x] 1.1 对照五个 HTTP `createRequestCompressionFetch` 调用点与 `openai-responses-websocket.ts`；确认代理位于压缩内层且不改变调用方 fetch 语义。
- [x] 1.2 确认共享包公开提交与本地验证通过的源码一致（`pi-extension-utils@978c7200512945b0ef9f1e3ef8a8980e07e77021`）。

## 2. 接入共享传输与代理

- [x] 2.1 将 `request-compression`、`websocket-compression` 与 `transportLabel` 改为共享包薄导出，并给 `packages/ai` 添加 `git+https...#完整 SHA` 依赖。
- [x] 2.2 五处 HTTP 发送点组合代理与压缩；Responses WS 改用 `ws`/`wss` 解析与 `createWebSocketProxyAgent`，代理加入 WS 连接/恢复身份。
- [x] 2.3 增加浏览器 `browser` 字段 shim，确认 `check-browser-smoke` 通过（移除映射则会失败）。

## 3. 验证与交付

- [x] 3.1 回环验证 HTTP/SSE、WS、NO_PROXY、取消、连接池代理隔离与压缩回归；`environment-proxy.test.ts` 7/7，压缩相关回归 103/103。
- [x] 3.2 实际生成根 `package-lock.json` 与 coding-agent install lock。npm 11 将 GitHub 的 `resolved` 规范化为 `git+ssh`；空 HOME、禁用 SSH 的匿名 `npm ci` 经 HTTPS codeload 获取固定提交，安装内容与共享包 dist 一致，无本地依赖。
- [x] 3.3 以固定组合（`se30-gate-7cza9j-target4@c9524f5ffe`）对照重放：新 patch 作为 `request-compression` 的独立子叶登记到 `PATCH_ORDER`/`CHAIN_EDGES` 与 `upstream-sync.yml`。
