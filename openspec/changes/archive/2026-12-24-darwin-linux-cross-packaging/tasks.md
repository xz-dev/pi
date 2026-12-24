## 1. Build

- [x] session-lock darwin 交叉编译（zig，部署目标 13.5）
- [x] procward 与 launcher darwin 交叉编译（cargo-zigbuild，arm64 11.0 / x64 10.12）

## 2. Release pipeline

- [x] darwin 构建任务改到 ubuntu-24.04，安装固定版本 cargo-zigbuild
- [x] darwin 结构校验脚本与记录
- [x] 从强制验收与自更新矩阵中移除 darwin
- [x] 验收聚合与校验接受 darwin `not_run` 记录，其余目标保持原生通过要求
- [x] 手动 macOS 验证 workflow

## 3. Specs and docs

- [x] 同步 delta spec 到 `openspec/specs/macos-release-pipeline/spec.md` 并归档
- [x] 更新 `docs/downstream-changes.md`
- [x] `openspec validate --all --strict`
