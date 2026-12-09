## 1. 加载器

- [x] 1.1 在安装 Bun 插件之前准备好 jiti，CommonJS 与 ESM 的 `onLoad` 同步返回。
- [x] 1.2 加载扩展前登记入口路径，`.js` 入口的 `node_modules` 与 `.ts` 入口一样替换 `child_process`。

## 2. 工具链

- [x] 2.1 在现有启动器目录前置 `node`，并加上 `npm`、`npx`、`corepack`；Windows 使用 `.cmd`。
- [x] 2.2 `node --version` 打印 Node 兼容版本；预载删除 `process.versions.bun`。
- [x] 2.3 扩展回调期间把目录放到 `process.env.PATH`，Promise 结束后恢复；内置 shell 剥离该目录。
- [x] 2.4 设置 `extensionNodeToolchain` 与 `PI_EXTENSION_NODE_TOOLCHAIN` 支持 `fork`、`system` 和 `off`。

## 3. 验证与说明

- [x] 3.1 单元测试覆盖 CJS `require`、`.js`/`.ts` 五类探测，以及 PATH 优先级。
- [x] 3.2 独立二进制 e2e 增加 compat 与 toolchain，并更新「真实 Node」为显式 system 模式；`fabric` 为可选用例。
- [x] 3.3 `ci` 把 `patch/node-fallback-pi-fabric-compat` 登记在 `extension-node-fallback` 之后；README 与 `docs/extension-node-fallback.md` 写明行为。
