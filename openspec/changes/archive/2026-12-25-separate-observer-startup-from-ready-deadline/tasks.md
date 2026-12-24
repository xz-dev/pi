# Tasks

- [x] 1.1 在 `patch/process-ownership` 上实现 `waitForManagedReady` 的 observer 启动与 `READY` 到达分离握手（commit `2192926550`），保持 2000 ms `READY_STARTUP_DEADLINE_MS` 不变。
- [x] 1.2 覆盖 worker 延迟挂接后接受已排队 `READY`、挂接后管道静默仍在约 2000 ms 后报 `READY startup deadline exceeded`、空行 `"\n"` 报 `expected READY record` 的测试。
- [x] 1.3 在 Linux x64 上以 Node 与真实 Bun 运行 managed-child 相关测试与 `procward-bootstrap` 测试。
- [x] 2.1 将本 change 的 delta spec 同步到 `openspec/specs/process-ownership/bootstrap/spec.md`，归档本 change，并运行 `openspec validate --all --strict`。
- [ ] 3.1 在真实 `freebsd-arm64`（以及 `freebsd-x64`）发布验收中确认 concurrent session 通过。
