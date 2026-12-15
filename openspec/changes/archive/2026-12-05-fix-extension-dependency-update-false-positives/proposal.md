## Why

`pi update --extensions` 执行完毕后，新开的 Pi 仍可提示同一扩展有依赖更新。在 `1.8.0-xz.458.1.gd54d989f` 的隔离安装副本上，连续两轮都选中 `cross-spawn`、`undici`，Bun 两次返回成功，但依赖版本和 `bun.lock` 都没变，CLI 却显示 `Packages are already up to date`。

## What Changes

- 对 Pi 管理的 Bun 安装，判定 registry 运行时依赖能否更新时，把实际生效的锁文件约束算进去。启动通知和显式更新使用同一判定；已知不能推进的依赖既不提示，也不交给 Bun 反复更新。
- 保留真正可更新的依赖。某个依赖被固定，不应遮住同一扩展的另一个可更新依赖，也不应遮住扩展本体的新版本。
- 对已经尝试的依赖更新，以扩展实际解析到的安装版本报告结果。只有依赖变动也算更新；命令返回成功但候选未推进时明确说明，不报“已是最新”。

## Capabilities

### New Capabilities

- `extension-dependency-updates`：约定受管 Bun 扩展的 registry 依赖更新何时可提示、如何报告结果，以及重新启动后应看到什么。

### Modified Capabilities

## Impact

涉及 `packages/coding-agent` 的包管理器、CLI 结果汇总及其测试，以及 `docs/updating.md`。沿用现有命令、配置、版本约束和退出码约定；不修改用户锁文件来解除约束，不新增持久化的忽略列表。不重新设计 npm、pnpm、Git 依赖解析或 Pi 自更新。
