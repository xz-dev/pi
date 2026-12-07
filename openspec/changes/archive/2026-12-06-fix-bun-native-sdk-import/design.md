## Context

[上游 Pi `0cee95fc` 的扩展加载器](https://github.com/earendil-works/pi/blob/0cee95fcf33fa33e59f953e04e23d61ae31ce455/packages/coding-agent/src/core/extensions/loader.ts#L602-L616) 将 `virtualModules` 交给 Jiti，并设置 `tryNative: false`。但 [Jiti 2.7.0 的 ESM 求值路径](https://github.com/unjs/jiti/blob/v2.7.0/src/eval.ts#L37-L84) 仍可将 `.mjs` 或标记为 ESM 的 `.js` 交给运行时原生加载。若入口注册时只创建延迟回调，加载入口本身不会报错；等回调执行 `import()` 时，Bun 不认识仅向 Jiti 声明的包名。

在 `1.8.0-xz.460.1.gd1383178` 上以 Fabric `0.149.0` 的入口写法作对照：不注册原生模块时延迟导入报找不到包；注册内置 SDK 后，入口和独立子模块都能取到与宿主相同的 `createAgentSession`。这是同进程加载路径的证据，不是 Fabric Inbox 的端到端验收。

## Goals / Non-Goals

- 目标：无论这次导入由 Jiti 还是 Bun 解析，精确 SDK 包名都指向当前运行的 Pi；不加载第二份 SDK。
- 不为其他宿主、子进程或 worker 提供跨进程模块；不把整个虚拟模块表暴露给 Bun，不为 Fabric 加识别逻辑。

## Decisions

1. **在首次加载扩展模块之前注册一次。** 在 `packages/coding-agent/src/core/extensions/loader.ts` 已有的延迟初始化路径中，仅当 `isBunBinary` 为真时注册。用 `Bun.plugin` 的 `build.module()` 和 `loader: "object"` 暴露 `virtual-modules.ts` 表内现成的 SDK 导出；保留原来的 Jiti 映射。复用同一次初始化，避免每个扩展或每次 `/reload` 重复注册。参见 [Bun 原生虚拟模块示例](https://github.com/oven-sh/bun/blob/bun-v1.4.5/test/js/bun/plugin/plugins.test.ts#L270-L277)。
2. **只注册 `@earendil-works/pi-coding-agent`。** Bun 注册在进程中生效，而不是只对 Fabric 生效。按精确包名注册，不使用前缀或通配匹配，也不覆盖扩展自己的普通依赖。不要把此逻辑放进 Node SEA、打包 Node 与 Bun 共用的分支而不区分宿主。
3. **不改变扩展安装或源码。** 给扩展另装 SDK 会引入另一份运行时代码；只改 Fabric 的导入写法则无法修复同样写法的其他扩展。Durable 在此处不是加载扩展的宿主，无需修改它或引入新的加载器。

## Risks / Trade-offs

- 原生注册优先于磁盘上同名的包：这是精确 SDK 包名的预期行为；用函数引用相等验证拿到的是宿主而非另一份兼容版本。
- 如果测试入口本身静态导入 SDK，原生加载可能会提早失败并退回 Jiti，从而掩盖问题。用独立夹具取得宿主函数作对照，让被测 `.js` 入口与其子模块仅延迟导入 SDK；在仓库外运行，不继承可解析的磁盘 SDK。
- 扩展初始化报错时 Pi 仍可能正常退出。二进制回归必须断言回调执行后的成功标记，不能只看退出码。
