## Context

`patch/request-compression` 在 `packages/ai` 内置压缩策略、编码标签和 WS 协商；HTTP 发送点共五处（openai-responses、openai-codex-responses、azure-openai-responses、anthropic-messages、openai-completions），WS 代理位于 `openai-responses-websocket.ts`。

## Goals / Non-Goals

**Goals:** 内置供应商和扩展通过同一共享包获得压缩与环境代理；发送顺序、自定义 fetch 语义、连接池隔离与浏览器行为保持清晰。

**Non-Goals:** 不修改共享包本身，不安装或启动插件，不改变供应商请求构造、认证、重试或检查点语义，不引入全局 fetch 补丁。

## Decisions

1. **依赖为 git+https 完整 SHA**：`@xz-dev/ai-transport` 以 `git+https://github.com/xz-dev/pi-extension-utils.git#<完整提交>` 固定；锁由 `npm install --package-lock-only --ignore-scripts` 实际生成，npm 的 `resolved` 显示规范的 git 形式，但匿名安装实际经 codeload HTTPS 获取，无需 SSH 或本地路径。
2. **代理置于压缩内层**：通过一个薄组合函数 `createProviderCompressionFetch(fetch, env, onProbe)` = `createRequestCompressionFetch(createEnvironmentProxyFetch(fetch, env), onProbe)`，保证每次上传只压缩一次且代理携带已压缩的 body。
3. **自定义 fetch 语义**：普通四个发送点保留 `options?.fetch ?? ...`：调用方提供 fetch 时完全由调用方发送，不包压缩/代理；Codex 沿用编码自定义 fetch 契约，把代理置于该 fetch 外层、压缩器内层。
4. **WS 使用 ws/wss 解析与代理隔离**：`resolveEnvironmentProxy(wsUrl, env)` 走 `WS_PROXY`/`WSS_PROXY` 及回退，`createWebSocketProxyAgent` 创建 agent；`websocketIdentityKey` 与 `websocketRecoveryKey` 把解析后的代理并入身份，因此连接池与恢复状态按代理隔离，无代理时身份串与旧值一致。
5. **浏览器**：共享包根包含 Node-only 代理模块，`packages/ai/package.json` 的 `browser` 字段把 `@xz-dev/ai-transport` 指向 `dist/utils/ai-transport-browser.js` 浏览器安全 shim（无 zlib/代理：透传 fetch，保留纯标签与 WS 协商策略函数），浏览器 smoke 构建继续通过。

## Risks / Trade-offs

- 共享包公开提交固定后升级需同步 SHA 与锁。
- `npm install --package-lock-only` 会把 git 依赖写成 `git+ssh` 形式；已验证匿名安装走 HTTPS codeload，若 npm 改变该行为需要重新评估。
- 自定义 fetch 不包代理是既有语义；依赖自定义 fetch 又想用环境代理的调用方需自行转发 `init.dispatcher`。
- 浏览器 shim 与共享包有少量标签/WS 协商逻辑重复，是 browser-only 兼容层。
