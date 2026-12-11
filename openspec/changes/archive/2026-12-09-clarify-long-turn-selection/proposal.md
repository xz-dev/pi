## Why

`long_turn` 的工具描述说明了如何启动和管理任务，却没有告诉模型何时值得这样做。即使一次命令只需几秒，模型也可能选择获取任务 ID，再单独查询结果，而不是直接调用 shell 获取输出。

## What Changes

- 在模型可见的工具描述中明确：只有任务需要异步执行，且调用前预计耗时超过 1 分钟，才使用 `long_turn`；否则直接调用 `bash` 或 `powershell`。
- 这是工具选择指引，不是新的运行限制。保留现有调用说明、参数、租期和执行行为；不扩展到用户手册或内置 skill。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `long-turn-runner`：规定模型可见的描述必须说明何时选择长时任务工具。

## Impact

修改范围为 `packages/coding-agent/src/core/long-turn.ts` 中 `createLongTurnToolDefinition` 返回的 `description`。不引入依赖，不改 API 或现有调用的兼容性。
