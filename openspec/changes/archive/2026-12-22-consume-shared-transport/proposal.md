## Why

内置供应商在 HTTP 和 WebSocket 上传时只识别少量代理变量（HTTP(S) 代理 URL），不支持 SOCKS/PAC；同时压缩、探测、降级和编码标签由本仓与插件各维护一份，行为容易漂移。共享传输包已经公开发布（`@xz-dev/ai-transport`），可以让内置供应商和插件共用一份压缩与环境代理策略。

## What Changes

- 以 `git+https://github.com/xz-dev/pi-extension-utils.git#完整 SHA` 依赖 `@xz-dev/ai-transport`，删除本仓重复压缩实现；公共导出保持不变。
- 五个供应商 HTTP 发送点把环境代理 fetch 组合在压缩器内层，保留调用方自定义 fetch 的既有语义，不重复压缩。
- Responses WebSocket 用共享包的 `ws:`/`wss:` 解析与代理 agent；连接池按解析后的代理隔离，无代理与浏览器行为不变。
- 重新生成根锁与 coding-agent 安装锁，在匿名环境验证安装不依赖 SSH 或本地路径。

## Capabilities

### New Capabilities
- `shared-transport-integration`: 内置供应商与扩展共用压缩、编码标签和环境代理的兼容契约。

### Modified Capabilities

## Impact

涉及 `packages/ai` 依赖、锁文件、工具模块、五个供应商 API、Responses WebSocket、测试与压缩文档。无用户配置迁移，不改变非默认传输的协议语义。
