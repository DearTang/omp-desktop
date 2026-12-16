# 应用遥测

## 目的与统计口径

按应用版本、发布渠道、应用端、操作系统与架构统计去重安装数。用户数使用客户端持久化的随机 128 位安装 ID；服务端只保存 `sha256(site|installationId)` 的前 16 字节，不保存安装 ID 明文。

- `$heartbeat`：每自然日最多一条（应用启动、首次确认及常驻期间每 6 小时检查跨日时补发），用于活跃安装统计。
- `app_start` / `app_exit`：启动与正常退出；`app_start` 附带低基数系统环境标签 `osVersion`（如 `win-10.0.26100`、`linux-ubuntu-24.04-wayland`）。
- `app_crash`：上次异常退出次数或 Rust panic 事件，仅含次数、封闭原因（`panic` / `unclean_exit`）、可选脱敏静态坐标（`src/...:行号`）、16 位聚类指纹与 `osVersion`。Linux 下通过 `/proc/<pid>/stat` 与 `/proc/stat` 判定进程存活与开机时刻，消除正常关机误报。
- `update_check` / `update_result`：更新检查与固定分类结果，不含下载地址或原始错误。
- `app_error`：仅含白名单错误分类、阶段、可选静态动作名/操作名（如 Tauri 命令名、Vue 组件名、CSP 指令、资源标签或 `session_failed`）、封闭原因枚举（21 项，含 `resource_load`）、脱敏应用内静态相对坐标（`assets/...:行:列` / `src/...:行号`，资源文件名的构建 hash 段会被剥离以保持跨版本稳定；IPC 命令失败从调用栈提取业务帧，原始堆栈不上报）、低基数 `osVersion`、可选 HTTP 状态/可重试标记、受控定位维度 `component`、`operation`、`errorType`、`errorCode`、`windowLabel`、`resourceKind`、`resourceScheme`（枚举/短 ASCII 白名单）与聚合次数；可选受控细分上下文 `detail`（封闭枚举，如 `quota_auth`、`git_invalid_path`、`resource_markdown_local`，不接受自由文本）。核心命令失败由 Rust 返回 `{ code, message }` 结构化错误，`message` 保持原 UI 文案，`code` 进入遥测 `errorCode`。事件为 `schemaVersion=2`，聚类指纹使用 `sha256("v2|app_error|component|operation|reason")[:16]`，不包含 `buildId`/`location`/时间，跨版本合并同一类异常；客户端内部按「指纹 + 窗口 + 资源类别/协议」拆分聚合行，各维度分别累计次数，合并时保留首条定位并补写缺失字段。
- `omp_session_exit`（v2）：除 `exitCode`（0..255 或 null）外，新增 `exitStatus`（`normal`/`nonzero`/`out_of_range`/`unknown`）与 `exitCodeHex`（原始退出码小写十六进制，≤8 位），越界退出码仍可定位。`startupPhase=ready` 后的非零退出判 `unclean_exit`（启动阶段仍 `startup_failed`，明确错误文案优先）；`ompVersion` 从探测输出中提取点分版本，退出路径复用 60 秒缓存。
- 辅助窗口（悬浮球/悬浮面板/桌宠/桌面活动窗）允许调用 `telemetry_record_error` 与 `telemetry_health_note`，其错误同样进入封闭白名单；前端限流/丢弃计数经 `telemetry_health` 小时窗口上报，不再静默丢失；健康桶在每小时、启动首次 flush 前与退出 flush 前结算。
- 服务端接收端要求 v2 封闭白名单先于客户端上线：新增字段由服务端 `app_error`/`omp_session_exit` 校验白名单与客户端契约同步维护，禁止 `message`、`stack`、URL、路径与原始错误串进入遥测。

统计以服务端 `count(distinct visitor)` 为准，同一安装跨多次启动不会重复计数。重装系统、清理应用数据或更换设备会生成新安装 ID，因此结果是去重安装数，不是严格自然人人数；完全离线期间不会上报。

## 首次启动与开关

新安装默认开启，但首次启动先显示一次性说明，确认前 Rust 不记录或发送事件。说明保存在应用私有目录的 `telemetry.json`：

- 「同意并继续」：记录已读，开始发送（弹窗不提供关闭按钮）。
- 旧版本升级不重复首次说明。
- 设置 → 基础 → 匿名使用统计是唯一开关入口，可随时开启或关闭遥测；关闭会清空本地待发队列并停止采集与发送，不会删除服务端已有统计。
- 未配置安全接收端的构建不会发送数据。
- 测试包（应用标识以 `.test` 结尾）默认锁定遥测、不弹首次说明；联调时设置 `OMP_TELEMETRY_ALLOW_TEST=1` 才放行，此时发布渠道为 `test` 且强制开启、不允许关闭（首次说明弹窗加粗提示不可关闭，设置页开关保持开启并禁用，后端亦拒绝关闭请求），可在接收端按渠道过滤。

远程 Web 端不能读取安装 ID、修改开关或注入错误事件；相关命令在两端策略中均为 deny。

## 数据最小化与保留

事件字段仅包含：随机事件/安装/会话 ID、时间、事件名、版本、构建号、发布渠道、`desktop`、操作系统、架构及白名单属性。

不采集用户名、机器名、IP 地址、项目路径、会话内容、URL、日志正文、原始错误消息或原始堆栈。前端、Rust 后端与 OmniDo 服务端三层执行同一套封闭白名单与正则净化（任何绝对路径、盘符、查询串或非白名单原因一律丢弃/拒收），单次队列有界并做时间窗/每日配额；服务端按指纹聚合真实次数与波及设备数入库。

采集数据默认保留 180 天，由遥测服务的清理任务到期删除；运行账号不拥有 DDL 权限，schema 仅在显式迁移模式执行。

## 传输与采集端安全

正式构建只接受 HTTPS，禁止重定向，响应体上限 64 KiB，请求总超时 15 秒。证书始终按内置公共根校验链、有效期与主机名/IP SAN，另提供两种编译期信任配置：

- `OMP_TELEMETRY_CA_PATH`：编译时嵌入的根证书或 PEM 证书束，遥测客户端会关闭默认公共根池并仅信任该文件中的根证书，不修改系统信任池。私有 CA 填自有根证书；公网 Let's Encrypt 端点建议在同一 PEM 中同时放入 ISRG Root X1 与 ISRG Root X2，避免上游切换根证书后旧版本校验失败。
- `OMP_TELEMETRY_SPKI_SHA256`：一个或多个标准 base64 编码的叶证书 SPKI SHA-256，逗号分隔；在正常证书校验后做常量时间匹配，支持双 pin 轮换。只匹配叶证书，会自动续期换密钥的证书不要用 pin（除非续期固定密钥）。

正式构建配置 endpoint 时，CA 与 SPKI 至少配置一项；两项都缺时遥测整体锁定，连首次说明也不弹，界面只显示「未配置接收端」。证书轮换时先发布包含新旧 pin 的版本，旧证书下线后再移除旧 pin。CA 只增强信任边界，不能替代 pin，也不能保证端点未被攻陷。

采集服务必须限制在可信内网或 VPN 后，反向代理只公开采集路径并覆盖转发头。服务端设置全局/IP/应用/安装维度限流、每安装每日事件与错误配额、数据库语句/锁/事务超时、有界并发和最小权限数据库账号。共享 site key 可被提取，不能作为认证边界；它的作用是接收来源标记，防滥用依赖上述配额与网络边界。

反向代理加固清单（部署/巡检必查）：
- 仅开放 `POST /collect/api/v1/events` 等采集接口，管理面板与静态前端（`/`、`/assets/`）不得暴露在公网采集端口上，应放入内网/VPN 或单独端口鉴权。
- 关闭 `server_tokens off`，避免响应头暴露 `Server: nginx/<version>`。
- 响应补充 `Strict-Transport-Security`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`。
- 移除采集路径上的 `Access-Control-Allow-Origin: *`（桌面原生客户端不需要 CORS，通配配置会增加第三方网页借助浏览器刷量的风险）。

## 内网部署接入

当前 OmniDo 采集入口为 `https://omnido.ggbond.fun:1688`，仅公开 `/collect/`。外部入口由 Let's Encrypt 签发证书，客户端按内置公共根校验；如证书链或主机名校验失败，应先修复证书，不得关闭校验。

构建配置取自同名环境变量；环境变量未设置时，`src-tauri/build.rs` 读取仓库根的 `.env.telemetry.local`（已被 `.gitignore` 覆盖，需手动创建；`KEY=VALUE`，支持 `#` 注释）。打包流程自动生效，不必在命令行传值：

```
OMP_TELEMETRY_ENDPOINT=https://omnido.ggbond.fun:1688
OMP_TELEMETRY_KEY=<site_key>
OMP_TELEMETRY_CA_PATH=<ISRG Root X1 证书文件>
OMP_TELEMETRY_ALLOW_TEST=1
```

- `OMP_TELEMETRY_KEY` 从 OmniDo 的 analytics「接入信息」获取，不提交到仓库。
- 这个入口用根证书而不是 pin：pin 只匹配叶证书，续期换密钥后已安装的客户端会永久停报。
- `OMP_TELEMETRY_ALLOW_TEST=1` 可省略；写上后本机打出的测试包会以 `test` 渠道真实上报。
  临时打一次带遥测的测试包不必改这个文件，直接给环境变量即可：
  `OMP_TELEMETRY_ALLOW_TEST=1 pnpm tauri:build:test`（`build.rs` 优先读环境变量，读不到才回落该文件）。
- CA 私钥保留在服务器，不进客户端安装包。

改完证书或端点后复验：`cargo test --manifest-path src-tauri/Cargo.toml telemetry -- --ignored live_flush`，会真实发送一条 `app_start`。

## 异常分析与前端坐标反解

事件白名单的人读副本在 `docs/telemetry-v2-contract.md`，与服务端校验实现对照使用；
`telemetry_v2::tests::contract_doc_values_are_accepted_by_validate` 会在文档漏写枚举值时失败，
避免两端白名单漂移。

定位粒度由 `operation` 决定：指纹是 `sha256("v2|event|component|operation|reason")`，
同一 `scope` 下不带 `operation` 的错误会塌缩成一个指纹。因此**每个 `logError` 调用点都要带
静态 `operation`**（命令名、组件名、动作名等短 ASCII 标识），新增调用点缺它会显著降低
聚类可读性。

- OmniDo `analytics` 服务端提供「异常诊断」面板与对应查询接口：`/actions/errors`（按平台、架构、版本、发布渠道、事件类型与错误码交叉筛选的指纹聚类排行）、`/actions/error-detail`（单指纹按平台/版本/`buildId`/`osVersion` 下钻及脱敏样本）、`/actions/session-timeline`（单会话事件序列回溯）、`/actions/version-health`（跨版本崩溃率与错误率回归对比）、`/actions/error-digest`（供平台定时任务与脚本消费的结构化异常摘要）。
- 前端正式构建（`pnpm build:web`）与测试包构建（`node scripts/build-web.mjs --mode test`）都会以 `sourcemap: 'hidden'` 生成映射文件，并在构建结束前自动移出 `dist/` 与 `dist-mobile/` 私有归档至仓库根 `.sourcemaps/<buildId>/{desktop,mobile}/`（已被 `.gitignore` 忽略，绝不进入安装包或公网产物）。
- 发布与测试包流程会把该归档上传到 OmniDo analytics 的私有归档（`POST /collect/sourcemaps`，请求体携带插件自动生成并加密保存的 `sourcemap_token`；在插件「应用管理 → SourceMap 上传令牌」查看或一键重新生成，无需手填）；正式发布在上传 Gitee/GitHub Release 前执行该步骤，上传失败直接阻断发布。服务端在 `/actions/error-detail` 查询时按样本 `buildId + location` 反解并返回 `resolvedLocation`（无 map 时 `null`）；查询仍要求操作员登录，归档内容不挂公网静态目录。
- 定位线上前端报错坐标时，使用本地脚本反解原始源码行：

```bash
node scripts/resolve-telemetry-location.mjs <buildId> <assets/xxx.js:行:列> [--target desktop|mobile]
```

遥测上报的坐标已剥离构建 hash（如 `assets/index.js:3:40`）：脚本先找同名 `index.js.map`，不存在时在归档目录匹配 `index-<8位hash>.js.map`（唯一匹配；多个候选报歧义）。原始坐标仍可直接传入。

## 本地状态与失败行为

本地状态上限 256 KiB、最多 100 条事件、每批最多 16 条。上报优先使用当前生效的网络代理（含设置页代理与进程代理环境变量）；若代理发送出现传输错误、代理网关异常（HTTP 407/502/503/504、重定向）或非采集协议响应，会自动改走显式禁用代理（`.no_proxy()`）的直连通道重发同一批次，并保持完全相同的 HTTPS、禁止重定向与根证书/SPKI pin 校验；未配置代理时仅直连发送一次，采集端明确返回的业务错误（如 401/404/429 或协议内逐条拒绝）不触发重复直连。发送失败采用 30 秒至 1 小时指数退避，保留事件并以 eventId 去重。正常退出时补发超时收紧为 2 秒，超时后未发事件保留在本地队列于下次启动补发，不拖死应用退出。关闭时立即清空待发队列。状态保存、网络或采集端故障均不阻塞应用启动、会话或设置使用。
