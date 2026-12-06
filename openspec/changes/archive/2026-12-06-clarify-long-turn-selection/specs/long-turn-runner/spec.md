## ADDED Requirements

### Requirement: 工具描述说明异步执行与预计时长两个条件

`long_turn` 的模型可见描述 SHALL 明确指示：只有命令需要异步执行，且调用前预计耗时超过 1 分钟，才使用 `long_turn`；否则直接调用内置 `bash` 或 `powershell`。此门槛用于选择工具，不是最短实际运行时间或最小租期。

#### Scenario: 需要并行处理且预计超过一分钟

- **WHEN** 模型需要在命令执行期间处理其他工作，且预计命令耗时 90 秒
- **THEN** 按描述选择 `long_turn` 符合指引。

#### Scenario: 异步命令恰好一分钟或更短

- **WHEN** 命令需要异步执行，但预计耗时恰好 60 秒或更短
- **THEN** 描述指引模型直接调用对应的 shell 工具，而非 `long_turn`。

#### Scenario: 长命令不需要异步执行

- **WHEN** 命令预计耗时 90 秒，但模型需要直接等待结果
- **THEN** 描述仍指引模型直接调用对应的 shell 工具；耗时长本身不是选择 `long_turn` 的理由。
