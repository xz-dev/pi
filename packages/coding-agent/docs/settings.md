# Settings Reference

This reference lists user-configurable settings, their types, defaults, and purposes. Project settings override agent-directory settings. Resource lists are combined. See [Configuration](configuration.md) for file locations and trust behavior.

Add `"$schema": "https://pi.dev/schemas/settings.schema.json"` to `settings.json` for editor validation and completion.

## Model and thinking

<a id="model-cycling"></a>

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultProvider` | string | Automatic | Startup AI provider. |
| `defaultModel` | string | Automatic | Startup model ID. |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | `"medium"` | Startup thinking level. |
| `modelThinkingLevels` | object | None | Per-model startup thinking levels keyed by exact `provider/modelId`. |
| `thinkingBudgets` | object | Built-in budgets | Token budgets for `minimal`, `low`, `medium`, and `high` thinking levels. |
| `enabledModels` | `string[]` | All available models | Model patterns used for startup selection and model cycling. Uses the same format as `--models`. |
| `thinkingDisplay` | `"preview" \| "expanded" \| "collapsed"` | `"preview"` | Thinking block display style. `preview` shows a one-line rolling tail of the rendered reasoning with a muted `… (N chars)` marker for hidden content, while streaming and after it ends; `expanded` renders full reasoning Markdown; `collapsed` shows the Thinking... label. |
| `notices.cacheMisses` | boolean | `false` | Show a notice when a response re-bills a significant part of the prompt cache, such as after a model switch or an idle gap. |
| `notices.cacheWarming` | boolean | `false` | Show the cost of cache warming requests. |
| `notices.compactionCosts` | boolean | `false` | Show the cost of compactions and branch summaries. |
| `notices.reasoningDrops` | boolean | `false` | Show a notice when a provider drops reasoning items from a request, such as OpenAI reasoning items after a prefix mismatch or Anthropic thinking blocks during recovery. |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"idle"` | Keep eligible provider prompt caches warm during active runs and, with `"idle"`, for up to 30 minutes between runs. `"streaming"` warms only during active runs. Global setting only. |

Cache warming runs only when the model declares a cache lifetime and Pi estimates at least $0.05 in avoided cache-miss cost. Refresh usage counts toward session totals but does not enter model context. `/session` shows the next decision; extensions can override it with `cache_warming_decision`. See [Prompt Cache Lifetimes](models.md#prompt-cache-lifetimes).

See [Choose a Model](models.md) for model selection and thinking controls.

## Interaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `steeringMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued steering messages are delivered. |
| `followUpMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued follow-up messages are delivered. |
| `externalEditor` | string | `$VISUAL`, `$EDITOR`, then platform default | Command opened by the external-editor keybinding. |
| `doubleEscapeAction` | `"tree" \| "fork" \| "none"` | `"tree"` | Action for double Escape with an empty editor. |
| `treeFilterMode` | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | Initial filter used by `/tree`. |
| `defaultProjectTrust` | `"ask" \| "always" \| "never"` | `"ask"` | Fallback project-trust behavior. **Can only be set in agent-directory settings.** |
| `showStartupDiagnostics` | boolean | `false` | Show extension/resource diagnostic blocks at startup or `/reload`; suppressed by `quietStartup`. |

## Tools

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultTools` | `string[]` | `read`, `bash`, `edit`, `write` | Tools enabled at startup. Plain names replace the defaults; `+name` adds a tool and `-name` removes one. An empty array disables all built-in tools but not extension or SDK tools. |
| `backgroundToolAllowlistMode` | boolean | `false` | Select the background execution mode. Only `true` enables allowlist mode (built-in `bash` and `powershell` minus `disabledBackgroundToolCalls`); omitted or `false` selects denylist mode. |
| `backgroundToolCalls` | object | `{}` | Per-tool `detachAfterSeconds` auto-detach timing overrides. Its keys never grant or revoke background eligibility; can be combined with `disabledBackgroundToolCalls`. |
| `disabledBackgroundToolCalls` | `string[]` | `[]` | Exact registered tool names that must stay in the foreground in both modes. Can be combined with `backgroundToolCalls`. |
| `codemode.mode` | `"on"` \| `"only"` | `"on"` | How the `codemode` tool presents tools while it is active. `on`: declared tools get a note on calling them from scripts appended to their description, and the `codemode` prompt section lists only tools that are not declared. `only`: the section also lists the active built-in and extension tools with their declarations, and they are hidden from the model, so it reaches them through `codemode`. |
| `codemode.inlineBudget` | number | `0` | Estimated tokens (characters / 4) the `codemode` prompt section may spend on tool declarations. Tools that do not fit are named, or only their namespace is listed, and scripts look up their APIs with `api()`. |

Available built-in tools are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`. `defaultTools` can also name `codemode` and `tool_search`, which built-in extensions register inactive, and other extension tools registered inactive.

A list of only `+name` and `-name` entries changes the inherited selection instead of replacing it. For example, this enables `codemode` next to the default tools:

```json
{
  "defaultTools": ["+codemode"]
}
```

This replaces `bash` with `powershell` and enables `grep`: `["-bash", "+powershell", "+grep"]`. Project settings apply on top of user settings: a project list with only `+name` and `-name` entries changes the user's selection, and a project list with a plain name replaces it. In one list, plain names form the selection, and `+name` and `-name` then apply in order.

`/reload` enables tools newly added to `defaultTools`. It does not disable tools removed from it or re-enable unchanged tools you turned off. `--tools` with plain names, `--no-tools`, and `--no-builtin-tools` override `defaultTools`, also on reload.

The `tool_task` management tool remains available even with an empty `defaultTools` array; when using `--tools` with plain names, include `tool_task` explicitly when needed.

The three background settings each have one meaning and do not depend on whether the others are set:

- `backgroundToolAllowlistMode` chooses the mode after user and project settings are merged. Omitted and `false` select denylist mode (every directly callable non-management tool minus `disabledBackgroundToolCalls`, including extension, SDK, and direct MCP tools). Only `true` selects allowlist mode (only built-in `bash` and `powershell` minus `disabledBackgroundToolCalls`; overriding plugins with the same name do not inherit built-in eligibility). Omitting this key in project settings does not override a user-level `true`; an explicit `false` in project settings does.
- `disabledBackgroundToolCalls` lists exact registered tool names (including the full name of a direct MCP tool) that must stay in the foreground in both modes. A direct call can still run, but it cannot detach, and `long_turn` cannot start it. Names disabled in either user or project settings are unioned and stay disabled. The restriction also applies to targets dispatched through Pi by a background tool.
- `backgroundToolCalls` only configures per-tool `detachAfterSeconds` auto-detach thresholds (positive finite numbers) for tools already allowed to run in the background. Its keys never add tools to the allowlist or remove them from the denylist. Project entries override user entries per tool name; an empty entry `{}` resets a tool's threshold to 600 seconds. Timing entries for disallowed tools are ignored.

Both `backgroundToolCalls` and `disabledBackgroundToolCalls` may be set at the same time in either mode without conflict. Invalid values (a non-boolean switch, a non-positive or non-finite `detachAfterSeconds`, or malformed disabled names) and unreadable settings files never widen background execution: Pi keeps the last valid policy, or disables background execution when no valid policy has loaded yet.

> **Breaking change:** Existing configurations that set only `backgroundToolCalls` without `backgroundToolAllowlistMode` now run in denylist mode with per-tool detach timing instead of acting as an allowlist. For example, setting only `ctx_execute` to 600 seconds no longer limits background execution to `ctx_execute`. To keep specific tools in the foreground, list them in `disabledBackgroundToolCalls`. Setting `"backgroundToolAllowlistMode": true` only allows built-in `bash` and `powershell` and does not restore an arbitrary-tool allowlist.

Example — denylist mode keeping `report` in the foreground while giving `shell` a 900-second detach threshold (other allowed tools keep the 600-second default):

```json
{
  "disabledBackgroundToolCalls": ["report"],
  "backgroundToolCalls": {
    "shell": { "detachAfterSeconds": 900 }
  }
}
```

Example — allowlist mode allowing only built-in `powershell` (`bash` is excluded by the denylist, and `shell` is ignored despite its timing entry):

```json
{
  "backgroundToolAllowlistMode": true,
  "disabledBackgroundToolCalls": ["bash"],
  "backgroundToolCalls": {
    "shell": { "detachAfterSeconds": 900 }
  }
}
```

For ordinary calls the default foreground wait is 600 seconds; waiting this long does not cancel the call. A call that detaches this way gets the same renewable lease and expiry notice as `long_turn`, counted from detach. Without an explicit shell rule, `bash` and `powershell` auto-detach only when their timeout is omitted or greater than 1200 seconds. User-entered `!` and `!!` commands are not managed. The `long_turn` and `tool_task` management tools cannot themselves run in the background. See [Manage long-running tool calls](usage.md#manage-long-running-tool-calls).

CLI tool options override this setting for one invocation. `--tools` with only `+name` and `-name` entries changes the resolved `defaultTools` selection instead, for example `pi --tools +codemode`. On `/reload`, these entries apply to the reloaded setting too, so a tool removed with `-name` stays removed. See [Command Line](cli.md#tools).

## Extension Node toolchain

| Setting | Type | Default | Description |
|---|---|---|---|
| `extensionNodeToolchain` | `"auto" \| "bundled" \| "system" \| "off"` | `"auto"` | How the bundled Node.js distribution exposes its private `node` runtime directory to extension and MCP subprocesses. `auto` (the default) and `bundled` prepend the private runtime directory and set `NODE_OPTIONS=--no-global-search-paths`. `system` appends it so an existing `node` on `PATH` wins. `off` injects nothing and strips the private runtime entry. `PI_EXTENSION_NODE_TOOLCHAIN` accepts the same four values and overrides this for one process. Choose it from the list in `/settings`; it is not free text. |

## Sessions and context

| Setting | Type | Default | Description |
|---|---|---|---|
| `sessionDir` | string | Agent session directory | Session storage directory. Relative paths resolve from the working directory. `PI_CODING_AGENT_SESSION_DIR` and `--session-dir` override this setting. |
| `sessionDiskCompressionWarning` | boolean | `true` | Show the startup warning about [transparent disk compression](sessions.md#disk-compression) for session files. Pi sets it to `false` when `/session-disk-compression` runs. Global setting only. |
| `sessionShareDestination` | `"auto" \| "gist" \| "radius"` | `"auto"` | Destination used by `/share`. `auto` uses Radius when authenticated and otherwise creates a GitHub gist. `gist` always uses a gist. `radius` requires Radius authentication and never falls back to a gist. |

### Compaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `compaction.enabled` | boolean | `true` | Enable automatic compaction. |
| `compaction.reserveTokens` | number | `16384` | Free context tokens below which automatic compaction starts. |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens retained without summarization. |
| `compaction.background` | boolean | `true` | Summarize ahead of the threshold while the agent keeps working. Requires `compaction.enabled`. |
| `compaction.backgroundStartRatio` | number | `0.85` | Earliest-start guard for background summarization, as a fraction of `contextWindow - reserveTokens`; greater than 0 and less than 1. The actual start point is `threshold - min(32768, (1 - ratio) * threshold)`. |
| `compaction.modelOverrides` | object | None | Per-model token settings keyed by exact `provider/modelId`. |

<a id="per-model-compaction-overrides"></a>

Compaction token values must be non-negative safe integers. Each value resolves independently from the matching model override, then the ordinary compaction setting, then the built-in default. Project and user objects merge before model lookup.

See [Compaction Reference](compaction.md) for trigger, summarization, and validation behavior.

### Branch summaries

| Setting | Type | Default | Description |
|---|---|---|---|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when summarizing branch history. |
| `branchSummary.skipPrompt` | boolean | `false` | Skip the branch-summary prompt and default to no summary. |

## Terminal and display

| Setting | Type | Default | Description |
|---|---|---|---|
| `theme` | string | `"system"` | Built-in or custom theme name. `system` derives colors from the terminal theme. |
| `quietStartup` | boolean \| `"header"` | `false` | `true` hides the startup header and loaded-resource listing. `"header"` keeps the header (version and key hints) but hides the model scope line and loaded-resource listing. |
| `tuiMode` | `"regular" \| "fullscreen"` | `"fullscreen"` | Interactive terminal UI mode. |
| `fullscreenExitOutput` | `"transcript" \| "resume-hint"` | `"transcript"` | Output printed when fullscreen mode exits. |
| `fullscreenScrollbar` | `"auto" \| "always" \| "hidden"` | `"auto"` | Fullscreen transcript scrollbar behavior. |
| `fullscreenCopyOnSelect` | boolean | `true` | Copy selected text automatically in fullscreen mode. |
| `fullscreenWheelScrollLines` | `"auto"` \| number | `"auto"` | Lines per mouse-wheel event in fullscreen mode, from 1 to 100. `"auto"` moves one line per event in local macOS terminals, which already accelerate wheel and trackpad input; elsewhere, and over SSH, it speeds up fast wheel spins to at most 6 lines per event. Alt+wheel moves five times as far. |
| `editorPaddingX` | number | `0` | Horizontal editor padding from 0 to 3 cells. |
| `outputPad` | `0 \| 1` | `1` | Horizontal transcript padding for messages, tool output, `!` command output, and summary blocks. |
| `autocompleteMaxVisible` | number | `5` | Visible autocomplete entries, from 3 to 20. |
| `showHardwareCursor` | boolean | `false` | Use the terminal cursor instead of Pi's drawn cursor. Pi still positions it for input methods. |
| `terminal.showImages` | boolean | `true` | Display inline images when supported. |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells. |
| `terminal.clearOnShrink` | boolean | `true` | Clear empty rows when rendered content shrinks. Set `false` to disable. |
| `terminal.showTerminalProgress` | boolean | `true` | Show OSC 9;4 progress in the terminal tab. |
| `terminal.hyperlinks` | `boolean \| "auto"` | `"auto"` | Override OSC 8 hyperlink detection. |
| `terminal.images` | `"kitty" \| "iterm2" \| "auto" \| false` | `"auto"` | Override inline-image protocol detection. |
| `terminal.trueColor` | `boolean \| "auto"` | `"auto"` | Override true-color detection. |
| `images.autoResize` | boolean | `true` | Resize images to at most 2000 by 2000 pixels before sending them to a model. |
| `images.blockImages` | boolean | `false` | Prevent images from being sent to models. |
| `markdown.codeBlockIndent` | string | `"  "` | Prefix used to indent rendered code blocks. |
| `markdown.mermaid` | `"off" \| "final" \| "streaming"` | `"streaming"` | Mermaid rendering mode. |
| `markdown.showLinkUrls` | boolean | `false` | Print link targets after link text, also when the terminal makes links clickable. |

See [Themes](themes.md) and [Terminal Setup](terminal-setup.md) for format and platform details.

## Network and retries

| Setting | Type | Default | Description |
|---|---|---|---|
| `transport` | `"auto" \| "sse" \| "websocket" \| "websocket-cached"` | `"auto"` | Preferred transport for AI providers that support multiple transports. |
| `responseCheckpointMode` | `"always" \| "auto" \| "declared"` | `"always"` | How eagerly durable Responses checkpoints (`store: true`) are requested. `always` tries regardless of the declared capability; `auto` skips an explicit `compat.supportsResponseCheckpoints: false`; `declared` requires declared capability or the official OpenAI service. |
| `responseCheckpointExclude` | `string[]` | `[]` | Exclusions for durable Responses checkpoints. Missing and `[]` both enable eligible targets; `minimatch` entries exclude matching provider/model targets. |
| `httpProxy` | string | None | Proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY` for Pi-managed HTTP clients. **Can only be set in agent-directory settings.** |
| `httpIdleTimeoutMs` | number \| `"disabled"` | `300000` | HTTP header and body idle timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `websocketConnectTimeoutMs` | number \| `"disabled"` | `15000` | WebSocket connection timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry for transient failures. |
| `retry.maxRetries` | number | `9` | Maximum agent-level retry attempts. |
| `retry.baseDelayMs` | number | `2000` | Initial exponential-backoff delay in milliseconds. |
| `retry.maxAgentDelayMs` | number | `60000` | Maximum agent-level retry delay in milliseconds. |
| `retry.nonRetryableErrorPatterns` | string[] | Distribution quota and credit phrases | Extra case-insensitive `errorMessage` substrings that skip auto-retry, in addition to built-in quota/billing patterns. An explicit list replaces the distribution list; `[]` clears it. |
| `retry.provider.timeoutMs` | number | `httpIdleTimeoutMs` | Provider request timeout in milliseconds. |
| `models.refreshTimeoutMs` | number | `60000` | Timeout in milliseconds for model-catalog refresh operations (startup, `--refresh`, `/model`, post-login, `pi update --models`). Negative values disable the timeout; `0` aborts immediately. |
| `retry.provider.maxRetries` | number | `0` | Provider-level retry attempts. |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Maximum server-requested delay in milliseconds. Set to `0` to disable the limit. |

### Request compression

Buffered JSON uploads in the OpenAI Responses, Chat Completions, Azure Responses, Anthropic Messages, and Codex HTTP adapters use lossless request compression. Unknown endpoints are actively tried with zstd level 3 without requiring an `Accept-Encoding` response header; `api.anthropic.com` starts with gzip level 4. Explicit encoding refusals can step down through gzip, deflate, Brotli, then uncompressed JSON. A payload that would grow after compression is sent unchanged.

Until a target accepts a codec, any other failed compressed request (for example a gateway 403/502, a body the backend cannot parse, or a reset connection) is resent once uncompressed. If that resend succeeds, the target stays uncompressed; if it also fails, its error is returned and the next request probes again. Authentication, payload-size, rate-limit, overload, and cancellation failures are never resent. Only one unverified compressed request per target is in flight at a time; concurrent requests wait for its verdict, so probing never multiplies concurrent load. After a target accepts a codec, later failures are returned directly. While a target is unverified, the working indicator shows each attempt as `SSE try Zstd`, `SSE try gzip`, or `SSE try plain` (the uncompressed resend); a verified upload shows the plain label, such as `SSE gzip`.

Codec state stays in process memory, isolated by request target and credentials. It is not saved to settings or sessions and never automatically upgrades after a rejection.

Node/Bun Responses WebSockets independently negotiate `permessage-deflate`; they do not use HTTP gzip/zstd bodies. A declined extension remains disabled for that target and credential scope until process exit. Compression changes neither JSON/image bytes nor token usage, and is separate from context compaction and transport/checkpoint cooldowns.

SDK callers that supply custom `fetch` own its encoding (Codex preserves its existing encoded custom-fetch contract). Codec-bridge plugins should apply the public `createRequestCompressionFetch` helper only at their final HTTP sender; they can share `getWebSocketCompressionPolicy` for WS negotiation. There is no new compression setting.

### Response checkpoints

Durable Responses checkpoints are requested by default (`responseCheckpointMode: "always"`): eligible `auto`/`websocket-cached` requests ask the service to store state (`store: true`) so the next turn sends only `previous_response_id` plus the delta. Set `"responseCheckpointMode": "declared"` to require `compat.supportsResponseCheckpoints: true` (or the official OpenAI service), or `"auto"` to skip endpoints that explicitly declare `supportsResponseCheckpoints: false`. SSE, uncached `websocket`, Codex/ChatGPT modes, any `chatgpt.com` base URL,
`cacheRetention: "none"`, and payload-hook `store: false` stay unchanged in
every mode. A verified `previous_response_id`/store rejection repairs the turn once with full history, then cools the endpoint for the session for two minutes. Each failed recovery probe increases that storage cooldown to three, four, then five minutes (capped at five); only a valid usable checkpoint resets it to two minutes. Successful store-disabled requests and successful WebSocket transport alone do not reset storage progression. Checkpoints stay off until one probe request re-verifies storage. See [checkpoint policy and privacy](../../ai/README.md#response-checkpoints).

```json
{
  "transport": "auto",
  "responseCheckpointMode": "always",
  "responseCheckpointExclude": []
}
```

`["*"]` excludes every target, including slash-containing IDs. Other entries use minimatch 10.2.6 with `{ nocase: true }` against provider ID, model ID, and `provider/model`, not display names; any match excludes that target. This is an unordered exclusion list, not an ordered exception list. For example, `["openai/**", "gpt-[45]*"]` excludes the OpenAI provider's models and matching model IDs. Lists replace rather than concatenate: trusted project settings override agent-directory settings, including an explicit empty list. Untrusted project settings are ignored.

Missing stays unconfigured in saved settings and forwarded stream options; the request owner applies the `always`/`[]` defaults (the independent [OpenAI API plugin](https://github.com/xz-dev/openai-api-pi-extension) reads the same keys). Malformed values are forwarded unchanged so the request owner can disable checkpoints rather than accidentally enable them. Saving another setting does not create these keys. Declaring `supportsResponseCheckpoints` is still useful in `auto`/`declared` modes; see [verified endpoint capability](models.md#response-checkpoint-capability).

Full conversation history remains canonical in session JSONL; checkpoints are optional bounded v1 metadata on assistant messages, alongside the existing response ID. Restore and branch rollback require an exact active-branch prefix, envelope, and scope match; invalid metadata sends full history. There is no side database, universal TTL, answer cache, or KV-cache guarantee. [SettingsManager](../src/core/settings-manager.ts) reads the raw effective values; [session request wiring](../src/core/sdk.ts) reads them on each request, including after settings reload or a project-trust change.

### Transport recovery

For Codex Responses, explicit `websocket` and `websocket-cached` never fall back to SSE. Their transient failures follow the global `retry` settings, including `enabled`, `maxRetries`, delay limits, and non-retryable error patterns.

In `auto`, Pi makes an initial WebSocket attempt plus up to three retries for transport failures. This fixed retry count is independent of `retry.enabled` and `retry.maxRetries`; delays use `retry.baseDelayMs` and `retry.maxAgentDelayMs` (2, 4, and 8 seconds by default). After exhausting these attempts, Pi switches to SSE with a fresh full global retry budget. With `retry.enabled: false`, the three WebSocket retries still run, but a failed SSE attempt is not retried.

Downgrade starts a two-minute SSE cooldown. The next real request after expiry starts one logical WebSocket probe; each failed probe increases the next cooldown to three, four, then five minutes (capped at five). A completed successful WebSocket response resets progression to two minutes; successful SSE fallbacks do not reset it or move the deadline. Auto probe success restores WebSocket and subsequent incremental-context requests. Late failures from already in-flight requests renew the current cooldown without increasing its step. Each logical WS attempt, including a recovery probe, retains the existing bounded protocol repairs for a missing cached response or an expired server connection. These repairs can open replacement sockets before output, so one logical probe is not a limit of one physical WS send. They do not add global retry budget. Probes never run in the background. Recovery sends full context on a fresh socket, without a stale response ID. Only one recovery request runs per session at a time; overlapping requests use SSE. Explicit WebSocket requests ignore, but do not clear, an auto cooldown; successful responses reset only its progression, not its current deadline.

Pi conversations and summaries supply a stable session ID. SDK callers need a stable `sessionId` across attempts and an outer retry owner such as `retryAssistantCall` with the desired policy to get the same fixed allowance and cooldown behavior. Sessionless SDK calls retain their previous behavior: a before-start failure can fall back immediately; with ordinary retry disabled, an after-start failure returns an error rather than using the fixed recovery allowance. They do not retain cooldown state.

Cancellation and non-transport errors, including provider content-filter outcomes, do not count as transport failures. If a provider response has already started, Pi ends that failed attempt before switching to SSE; it never replays SSE inside the same started provider stream. Internal protocol repair stops once assistant content exists, so failed output cannot mix into a replacement WS response either. Failed partial output remains in session history but is omitted from the context sent by an automatic retry. Session cleanup clears transport recovery state.

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are required. Provider retries can delay Pi from handling quota and usage-limit errors itself.

`retry.nonRetryableErrorPatterns` is useful when a gateway returns a terminal quota/limit error that still looks retryable (for example a plain HTTP 429 whose body is not covered by the built-in patterns).

`--forever-retry` removes the ordinary agent retry cap for one run. Extensions can set a session-local limit with `ctx.setRetryLimit(number | "forever" | undefined)`. Neither writes settings; `retry.enabled=false` still disables ordinary retries, and delay, WebSocket transport, and provider budgets are unchanged. See [Extensions](extensions.md#ctxsetretrylimitlimit) for the session-local lifecycle.

## Shell

| Setting | Type | Default | Description |
|---|---|---|---|
| `slowSyncHookThresholdMs` | number | `-1` | Interactive TUI only: show a transient reminder for synchronous extension handlers taking longer than this many milliseconds. Negative values disable it; `0` reports every such handler. Timing diagnostics are not persisted. |
| `slowAsyncHookThresholdMs` | number | `-1` | Same as `slowSyncHookThresholdMs`, for handlers that return a promise. |
| `shellPath` | string | Platform default | Custom shell executable path. Supports a leading `~`. |
| `shellCommandPrefix` | string | None | Prefix prepended to every shell command. |
| `npmCommand` | `string[]` | `npm` | Command and arguments used for npm package lookup and installation. |
| `selfUpdateCommand` | `string[]` | None | Command and arguments `pi update` runs to update Pi itself, with `{packageName}`, `{version}`, and `{installSpec}` placeholders. `PI_SELF_UPDATE_COMMAND` takes precedence. **Can only be set in agent-directory settings.** See [Custom update command](cli.md#custom-update-command). |
| `envOverrides` | `string[]` | `["LC_ALL=C.UTF-8", "LANG=C.UTF-8", "LANGUAGE=en"]` | `KEY=VALUE` entries written to the environment at startup, before extensions load, so tools, MCP servers, and extension subprocesses inherit them. A set list replaces the default entirely; `[]` disables. Pi's own UI locale is unaffected. **Can only be set in agent-directory settings.** |

See [Shell aliases](shell-aliases.md) for shell setup and [Pi Packages](packages.md) for package-manager behavior.

## Resources

Resource paths in user settings resolve from the agent directory. Paths in project settings resolve from the project `.pi` directory. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---|---|---|---|
| `packages` | array | `[]` | Explicit npm, git, or local Pi package sources. These override distribution packages with the same identity. See [Pi Packages](packages.md). |
| `enableBuiltinPackages` | boolean | `false` | Personal settings only. Enable all packages from the distribution template. Explicit packages and built-in extensions remain enabled either way. |
| `disabledPackages` | `string[]` | `[]` | Personal settings only. Blocks distribution package sources without affecting explicit installs. |
| `extensions` | `string[]` | `[]` | Extension files or directories. |
| `skills` | `string[]` | `[]` | Skill files or directories. |
| `prompts` | `string[]` | `[]` | Prompt-template files or directories. |
| `themes` | `string[]` | `[]` | Theme files or directories. |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands. |
| `collapseExpandedInput` | boolean | `true` | In the terminal UI, show the prompt-template or skill command you typed instead of its expansion. See below. |

`collapseExpandedInput` changes only what the terminal UI shows for your interactive messages: chat messages, session restore, `/tree` preview, search, copy and refill, the `/fork` list and refill, input history, and the queued-message list. The model still receives the full expansion, and the session file still stores it as the message content. For a prompt template, Pi also stores the typed command as the `__raw_inputText` field on that message entry. For a skill, Pi rebuilds `/skill:name` from the stored skill block. Older messages without this information show their stored text. The skill card in the chat keeps its current look with either value. In the chat, a prompt template always shows as a `[prompt]` card, independent of this setting (see [Prompt Templates](prompt-templates.md#use-a-template)).

Resource arrays support glob exclusions with `!pattern`, exact inclusion with `+path`, and exact exclusion with `-path`. Pi loads resources listed in both user-level and project settings.

The built-in extensions are named `builtin:mcp`, `builtin:llama.cpp`, `builtin:codemode`, and `builtin:tool-search` in `extensions`. They load by default; `-builtin:mcp` disables one. A `+builtin:<name>` or `-builtin:<name>` entry in project settings overrides the user setting. `pi config` lists them under Built-in. `--no-extensions` disables them too, and `-e builtin:<name>` loads one explicitly.

## Updates and warnings

| Setting | Type | Default | Description |
|---|---|---|---|
| `updateMirrors` | `string[]` | None | Ordered URL bases replacing `https://github.com` for xz-dev Release downloads and version checks. One URL is a one-element chain; absent or empty uses GitHub directly. **Agent-directory settings only.** |
| `collapseChangelog` | boolean | `false` | Show a condensed changelog after an update. Also condenses extension package changelogs to one line per package. |
| `enableAnalytics` | boolean | `false` | Opt in to analytics data sharing. Currently used only by the experimental first-run setup. |
| `warnings.anthropicExtraUsage` | boolean | `true` | Warn when Anthropic subscription authentication may use paid extra usage. |

Use `pi update --mirror --permanent` to save the current GH-Proxy → GHFast → GitHub list, repeat `--mirror-url <url>` with `--permanent` to save a custom ordered chain, or use `pi update --no-mirror --permanent` to clear it. These commands only change settings; they do not update or contact mirrors. Values are used verbatim, with no URL prevalidation. Custom chains do not implicitly append other sources. Mirrors do not affect extension, npm, or model-catalog downloads. See [mirror installation and updates](../../../README.md#install-through-a-github-mirror).

```json
{
  "updateMirrors": [
    "http://localhost:8080",
    "https://ghfast.top/https://github.com",
    "https://github.com"
  ]
}
```
