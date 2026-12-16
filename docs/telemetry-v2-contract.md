# 遥测 v2 事件契约（服务端对齐用）

> 本文件是 `src-tauri/src/telemetry_v2.rs` 白名单的**人读副本**，供 OmniDo `analytics`
> 服务端校验实现对照。真相源是 Rust 代码里的常量；改任一白名单必须同时改这里与服务端，
> 否则客户端会因服务端拒收而静默丢事件（`telemetry.json` 的 `lastError` 是唯一线索）。

## 信封字段（所有事件共有）

| 字段 | 说明 |
|---|---|
| `eventId` | 随机事件 ID |
| `installationId` | 随机 128 位安装 ID（服务端只存 `sha256(site\|installationId)` 前 16 字节） |
| `sessionId` | 进程级会话 ID |
| `occurredAt` | 毫秒时间戳 |
| `name` | 事件名 |
| `version` | `CARGO_PKG_VERSION` |
| `buildId` | 构建号 |
| `releaseChannel` | `stable` / `dev` / `test` |
| `channel` | 固定 `desktop` |
| `platform` / `arch` | 操作系统与架构 |
| `properties` | 下述封闭属性 |

## 事件与 component 对应

| 事件 | 固定 component |
|---|---|
| `app_error` | 多值，取 `APP_ERROR_SCOPES` |
| `omp_session_exit` | `session` |
| `rpc_transport` | `rpc` |
| `update_result` | `update` |
| `telemetry_health` | `telemetry` |
| `pageview` | `browser` |

## 通用必填属性

`component`、`operation`、`reason`、`fingerprint`、`enqueuedAt`、`count`、`osVersion`。

`enqueuedAt` 必须是整数毫秒时间戳；缺失时 `validate` 直接拒绝整条事件。

`operation` 规则：长度 ≤64，首字符必须是 ASCII 字母或数字，不能全为数字，不含 `..`，
字符集为 `[A-Za-z0-9_.-]`。客户端在缺省时回退顺序为 `operation` → `action` → `{scope}_error`。

`fingerprint` = `sha256("v2|{event}|{component}|{operation}|{reason}")` 前 8 字节的小写十六进制（16 字符）。
**不含** `buildId` / `location` / `action` / 时间，因此同一问题跨版本可合并。

客户端本地聚合 key 在 `fingerprint` 之外追加 `windowLabel` / `resourceKind` / `resourceScheme` / `errorCode` / `detail`：
同一问题跨版本/跨窗口仍按 `fingerprint` 聚类，但各窗口/资源协议/受控细分维度分别成行并各自累加 `count`。
同 key 合并时保留首条定位与可选字段，首条缺 `location`（或 `errorType`/`errorCode`/`detail`/`httpStatus`/`retryable`/`action`）时由后到事件补写。

## app_error 白名单

- `reason`（21 项）：`not_found`、`timeout`、`network`、`tls`、`auth`、`permission`、
  `missing_config`、`parse`、`io`、`process`、`rate_limited`、`server_error`、`invalid_input`、
  `type_error`、`reference_error`、`dom_error`、`aborted`、`panic`、`unclean_exit`、`unknown`、`resource_load`
- `code`（12 项）：`UNCLASSIFIED`、`IPC`、`NETWORK`、`RENDER`、`RESOURCE`、`CSP`、`VUE`、
  `UPDATE`、`TELEMETRY_TRANSPORT`、`TELEMETRY_HTTP`、`TELEMETRY_RESPONSE`、`TELEMETRY_STATE`
- `scope`（8 项）：`app`、`window`、`logger`、`app_update`、`telemetry`、`ipc`、`ui`、`unknown`
- `stage`（6 项）：`startup`、`runtime`、`update`、`flush`、`ipc`、`render`
- `errorType`（8 项）：`TypeError`、`ReferenceError`、`SyntaxError`、`RangeError`、
  `DOMException`、`AbortError`、`Error`、`unknown`
- `windowLabel`（6 项）：`main`、`float-panel`、`float-ball`、`desktop-pet`、
  `desktop-activity`、`unknown`
- `resourceKind`（8 项）：`img`、`script`、`link`、`font`、`style`、`media`、`other`、`unknown`
- `resourceScheme`（9 项）：`bundled`、`http`、`https`、`file`、`data`、`blob`、`tauri`、
  `other`、`unknown`
- 可选数值：`count` ∈ 1..=1000，`httpStatus` ∈ 100..=599，`retryable` 为布尔
- `detail`（24 项，受控细分上下文）：`quota_auth`、`quota_config`、`quota_network`、`quota_subscription`、`quota_response`、`quota_timeout`、`git_invalid_path`、`git_not_repository`、`git_worktree_missing`、`git_timeout`、`git_locked`、`git_hook_failed`、`git_command_failed`、`file_probe_docs`、`file_missing_directory`、`file_missing_file`、`file_outside_root`、`resource_markdown_local`、`resource_markdown_remote`、`resource_attachment`、`resource_wallpaper`、`resource_ui`、`resource_other`、`other`
- 可选字符串：`action`、`errorCode`（短 ASCII 白名单；核心命令使用受控命令错误码如 `QUOTA_AUTH_FAILED`、`GIT_INVALID_PATH`、`FILE_MISSING_DIRECTORY`）、`location`（脱敏静态相对坐标）

## omp_session_exit 白名单

- `reason`：`normal`、`startup_failed`、`stdin_disconnected`、`model_missing`、
  `session_missing`、`runtime_outdated`、`output_spool_limit`、`unclean_exit`、`unknown`
- `exitSource`：`local`、`remote_ssh`、`remote_ui`
- `durationBucket`：`lt_1s`、`1_10s`、`10_60s`、`1_5m`、`gt_5m`
- `startupPhase`：`unknown`、`module_load`、`extensions`、`session_create`、`ready`
- `ompVersion`：`unknown` 或 ≤32 字符的点分数字
- `resumed`：布尔
- `exitCode`：0..=255 或 `null`（越界退出码落 `null`，原始值进 `exitCodeHex`）
- `exitCodeHex`：1..8 位小写十六进制
- `exitStatus`：`normal`、`nonzero`、`out_of_range`、`unknown`

## rpc_transport 白名单

- `reason`：`sequence`、`length`、`decode`、`capacity`、`backpressure`、`unknown`
- `kind`：`chunk_sequence`、`chunk_length`、`chunk_decode`、`queue_overflow`、
  `queue_drop`、`frame_drop`
- `frameBucket`：`lt_256k`、`256k_1m`、`1m_8m`、`8m_32m`、`gt_32m`
- `depthBucket`：`0_25`、`26_128`、`129_384`、`385_512`、`gt_512`
- `backpressured`：布尔
- 可选数值：`chunks` ∈ 1..=256，`dropped`，`bytesBucket`

## update_result 白名单

- `reason`：`network`、`http`、`tls`、`auth`、`not_found`、`permission`、`io`、`parse`、
  `signature`、`spawn`、`unsupported`、`unknown`
- `stage`：`check`、`download`、`verify`、`install`、`unknown`
- `result`：`ok`、`downloaded`、`failed`、`scheduled`
- `retryable`：布尔（必填），`httpStatus` 可选（100..=599），`currentVersion` 为版本串

## telemetry_health 白名单

- `reason`：`queued_dropped`、`rejected`、`quota_exhausted`、`send_failed`、`send_delayed`
- `window`：`hour`、`day`
- `metric`：同 `reason` 的五项
- `value`：1..=1000
- `delayBucket`（可选）：`lt_1s`、`1_10s`、`10_60s`、`1_10m`、`gt_10m`

客户端在每小时、启动首次 flush 前与退出 flush 前结算健康桶为 `telemetry_health` 事件（`window=hour`），
短时运行或正常退出不再丢失 `quota_exhausted` 等计数；退出阶段 2 秒内未发出的事件留在本地队列下次补发。

## pageview 白名单

- `reason`：固定 `ok`
- `path`：≤128 字符，不含 `?`、`#`、`..`
- `referrerKind`：`none`、`same_site`、`external`、`unknown`

## 客户端已知 scope → 错误码映射

前端 `src/services/omp/telemetry-errors.ts` 的 `SCOPE_MAP` 决定 `scope`/`code`/`stage`。
未登记的业务 scope 会退化为 `scope=unknown` / `code=UNCLASSIFIED`，因此新增业务日志
scope 时必须同步补 `SCOPE_MAP`。当前已覆盖：`window`、`promise`、`console`、`resource`、
`csp`、`vue`、`ui`、`runtime`、`logger`、`invoke`、`ipc`、`bridge`、`session`、`terminal`、
`remote`、`sync`、`model-sync`、`composer`、`palette`、`settings`、`feedback`、`queue`、
`schedule`、`app_update`、`update`、`telemetry`。

## 定位能力与已知边界

- 指纹聚类让「同一问题跨版本」可合并；`operation` 决定粒度。**缺 `operation` 时同 scope
  的所有错误会塌缩成一个指纹**，因此每个 `logError` 调用点都应带静态 `operation`。
- `reason` 判定优先级：显式 `reason` → `Error.name`（如 `TypeError` → `type_error`）→
  错误文案正则。正则兜底可能把带特定措辞的类型错误判成 `io` 等，故结构化字段应尽量给全。
- `location` 为脱敏静态坐标（剥离构建 hash），用于反查源码行；`buildId` 单独入信封。
  正式包与测试包都产出 SourceMap 并上传到 OmniDo 私有归档，服务端 `/actions/error-detail`
  会在每个样本上补 `resolvedLocation`（查询时懒反解；无 map 时返回 `null`）。本地离线也可用
  `scripts/resolve-telemetry-location.mjs` 配合 `.sourcemaps/<buildId>/` 反解。反解脚本先找同名
  `.map`，不存在时在归档目录匹配 `<name>-<8位hash>.<ext>.map`（唯一匹配；多个候选报歧义）。
- IPC 命令失败（`invoke`）会从调用栈提取业务帧作为 `location`（通常落到 `commands` 包装行），
  原始堆栈不进入遥测。
- 不采集：用户名、机器名、IP、项目路径、会话内容、URL、日志正文、原始错误消息、原始堆栈。
