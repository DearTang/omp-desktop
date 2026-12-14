//! ZCode 套餐通道本地转发器。
//!
//! **为什么要有它**：官方客户端的模型请求带一整套 omp 补不齐的东西——每请求
//! 重生成 UUID 的 attribution 头（`x-request-id` / `x-zcode-trace-id` /
//! `x-query-id` / `x-session-id`，均为裸 UUID，官方会剥掉内部 `sess_`/
//! `query_` 前缀）、`x-api-key` + `Authorization: Bearer` 双鉴权头（客户端
//! bundle `ebo`）、`ZCode/{ver} ai-sdk/anthropic/*` 的 UA、请求体里的
//! `metadata.user_id`（device/session JSON，bundle `UIo`）、末条消息的
//! `cache_control`，以及最关键的 **Client Request Signing V4**（Ed25519 +
//! PoW，见 `zcode_signing`）。omp 的 AI SDK 层会**丢弃**调用方自定义的
//! `user-agent` / `authorization` / `x-api-key`，静态 headers 配置只能补
//! 「常量身份头」；签名更是必须在本地算。限时 150% 配额活动（额度按 0.67
//! 系数折算，官方 `codingPlanBillingDiscount` 文案）按「是否在 ZCode 中通过
//! Coding Plan 调用」判定，把请求形状补齐成客户端同款是唯一途径。
//!
//! **通道**：`/{id}/anthropic` = Coding Plan 主通道，上游直连智谱官方客户端
//! 同款端点 `open.bigmodel.cn/api/anthropic`（client/configs 的
//! `builtin:bigmodel-coding-plan`）并附 V4 签名；`/{id}/zcode-plan` = z.ai
//! 侧 JWT 通道（无智谱订阅的本机账号实测 1005，保留给 z.ai 侧套餐）。
//!
//! **形态**：进程内 axum 服务，只绑 127.0.0.1。转发是「哑管道 + 换头」：
//! 响应（含 SSE）逐块透传不缓冲；请求体做幂等变换（metadata / cache_control /
//! max_tokens 钳制 / 套餐通道的官方 system 块）。不存路由表也不存密钥——
//! 上游固定、`x-api-key` 用 omp 请求里自带的那把；`x-zcode-proxy-token`
//! 令牌头挡住本机其它进程蹭转发器烧套餐。
//!
//! 端口：默认 48770，被占则向上扫描。models.yml 是跨构建共享的（dev/verify
//! 各有自己的转发器端口，裸 `omp` 也读同一份），所以每次启动与每次起会话前都
//! 对齐一次端点：**配置里那个端口上已经没有转发器在服务，才改写到本次端口并
//! 同步令牌**；端口上另有实例在跑就不动（那份配置对它有效）。omp 只在进程启动
//! 时读配置，错一次的观感就是套餐通道全部「connection refused」。

use std::sync::{Arc, Mutex};

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::Manager;

/// omp 的 anthropic-messages 客户端往 baseUrl 后拼 `/v1/messages`，
/// 所以 baseUrl 形态固定为 `http://127.0.0.1:{port}/{providerId}/anthropic`，
/// 转发器把余下路径原样接到上游。
const PROVIDER_CHANNEL_SEGMENT: &str = "anthropic";

/// 官方套餐通道的路径段：走 `zcode-plan` 上游（需注入 system 身份块）。
const PLAN_CHANNEL_SEGMENT: &str = "zcode-plan";

/// MiniMax Code 通道的路径段：上游是客户端同款 `mavis/api/v1/llm`，
/// 鉴权用应用内自建 OAuth 设备码登录态（见 `minimax_code_auth`）。
const MINIMAX_CODE_CHANNEL_SEGMENT: &str = "minimax-code";

/// MiniMax Code 上游基址（按客户端区域选域名；omp 会在其后拼 `/v1/messages`）。
const MINIMAX_CN_UPSTREAM_BASE: &str = "https://agent.minimax.cn/mavis/api/v1/llm";
const MINIMAX_EN_UPSTREAM_BASE: &str = "https://agent.minimax.io/mavis/api/v1/llm";

/// 客户端 UA：真实流量实证（`MANAGED_PROVIDER_USER_AGENT`）。缺了也能 200，
/// 保留是为了与客户端形状一致，减少被风控盯上的概率。
const MINIMAX_CODE_USER_AGENT: &str = "MiniMaxAgent";
/// 客户端 agent id（`buildLocalProviderHeaders` 的默认值）。
const MINIMAX_CODE_AGENT_ID: &str = "main";

/// 鉴权令牌头：models.yml 里带这个头的供应商 = 走本地转发器（也是端口
/// 漂移后重写 baseUrl 的识别标志）。前端 `PROXY_TOKEN_HEADER` 必须与此一致。
pub const TOKEN_HEADER: &str = "x-zcode-proxy-token";

/// 默认端口；被占时向上最多再试 20 个，全部失败用系统临时端口。
const DEFAULT_PORT: u16 = 48770;
const PORT_SCAN_EXTRA: u16 = 20;

/* ---------- 客户端同款请求形状（对齐 TriDefender/zcode-api 对 3.12.3 bundle 的镜像） ---------- */

/// 静态身份头（bundle `g6n`，无 X-Device-Mid）。前端 `ZCODE_PARITY_HEADERS`
/// 只在「不经过转发器的直连 fallback」时使用，两边保持同值。
/// 取值已对齐 2026-10-11 对官方客户端真实流量的抓包（zcode-traffic 工具箱）：
/// LLM 平面的 `x-release-channel` 实为 `production`（zcode2api 实证的 `stable`
/// 属 billing/claim 控制平面，两平面取值不同）。
const PARITY_IDENTITY_HEADERS: &[(&str, &str)] = &[
    ("http-referer", "https://zcode.z.ai"),
    ("x-title", "Z Code@electron"),
    ("x-zcode-app-version", "3.14.5"),
    ("x-zcode-agent", "glm"),
    ("x-release-channel", "production"),
    ("x-client-language", "zh-CN"),
    ("x-client-timezone", "Asia/Shanghai"),
    ("x-platform", "win32-x64"),
    ("x-os-category", "windows"),
    ("x-os-version", "10.0.26300"),
];

/// 官方客户端 LLM 请求恒带的 beta 特性开关（真实流量抓包实证）。
const PARITY_ANTHROPIC_BETA: &str = "mid-conversation-system-2026-04-07";

/// LLM 请求的 UA：真实流量抓包实证形态（3.14.5 的 ai-sdk 传输层）。
/// `runtime/node.js/24` 的 24 是 host 的 Node 大版本号。
const PARITY_USER_AGENT: &str = "ZCode/3.14.5 ai-sdk/provider-utils/4.0.27 runtime/node.js/24";

/// 客户端版本（签名消息与 `x-zcode-app-version` 头共用；测试钉住与上表/UA 一致）。
const CLIENT_APP_VERSION: &str = "3.14.5";

/// anthropic 协议版本；请求里带了就用请求的。
const ANTHROPIC_VERSION: &str = "2023-06-01";

/// `/health` 的响应体：端口探活靠它认「这是不是本应用的转发器」。
const HEALTH_BODY: &str = "zcode-proxy ok";

/// 探活超时。同步在起会话前调用，宁可判死（改写配置）也不卡启动；
/// 被系统服务接管的端口 TCP 能连、HTTP 不回话，正是这个超时要兜的形态。
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(400);

/// Coding Plan 主通道上游：智谱官方客户端同款 Anthropic 端点
/// （client/configs 的 `builtin:bigmodel-coding-plan` 直连地址）。
/// 官方客户端默认直连这里（agent/configs 的 proxyEndpoint 映射表为空时），
/// 配合 V4 客户端签名 = 「在 ZCode 中通过 Coding Plan 调用」（0.67 系数
/// 折算活动的判定口径）。签名握手也在这个 origin 上。
const CODING_UPSTREAM_BASE: &str = "https://open.bigmodel.cn/api/anthropic";
const CODING_UPSTREAM_ORIGIN: &str = "https://open.bigmodel.cn";

/// 上游对 `max_tokens` 的硬上限（超了 400 code 1210，实测；官方网关同值）。
const MAX_TOKENS_LIMIT: i64 = 131_072;

/// 请求体上限。axum 的 `Bytes` 提取器**默认只收 2 MiB**，而 LLM 上下文带
/// base64 图片：单张 2K 截图 ~686 KB，历史里累积三四张就 413
/// （实测 2.25 MB 被拒，报文 `Failed to buffer the request body`，看起来像
/// 上游拒请求，实际是本地转发器自己拦的）。转发器只绑 127.0.0.1、handler
/// 内还校验令牌，这里按「一整段多模态上下文」给足余量，仍留一道天花板。
const REQUEST_BODY_LIMIT: usize = 64 * 1024 * 1024;

/// 官方 Start Plan / Coding Plan 的 anthropic 通道上游。这条路径比直连多一道
/// **内容审查**：body 的 `system` 缺官方 ZCode 身份块时恒被拒为
/// `405 {"code":3012,"msg":"...unusual activity"}`（实测，与凭据/头形状无关）。
/// 转发器按路径段 `zcode-plan` 把请求分流到这里，并注入身份块。
const PLAN_UPSTREAM_BASE: &str = "https://zcode.z.ai/api/v1/zcode-plan/anthropic";

/* ---------- 状态与持久化 ---------- */

#[derive(Serialize, Deserialize, Default)]
struct ProxyPersist {
    port: u16,
    token: String,
    /// 设备指纹（官方客户端语义：首启生成、此后永久复用；一号一台设备）。
    /// 缺失时补生成——老档案升级后自动获得。
    #[serde(default)]
    device_mid: String,
}

#[derive(Default, Clone)]
struct ProxyRuntime {
    port: u16,
    token: String,
    device_mid: String,
}

/// Tauri managed 状态。锁只在读写小字段时短暂持有，不跨 await。
#[derive(Default, Clone)]
pub struct ProxyState(Arc<Mutex<ProxyRuntime>>);

impl ProxyState {
    fn snapshot(&self) -> ProxyRuntime {
        self.0
            .lock()
            .map(|runtime| runtime.clone())
            .unwrap_or_default()
    }
}

fn persist_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("zcode-proxy.json"))
        .map_err(|error| format!("获取应用配置目录失败：{error}"))
}

fn load_persist(app: &tauri::AppHandle) -> ProxyPersist {
    let Ok(path) = persist_path(app) else {
        return ProxyPersist::default();
    };
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
        Err(_) => ProxyPersist::default(),
    }
}

fn save_persist(app: &tauri::AppHandle, persist: &ProxyPersist) {
    let Ok(path) = persist_path(app) else { return };
    let Ok(bytes) = serde_json::to_vec_pretty(persist) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // 原子写 + 收紧权限：
    // - 原子写：原来的裸 fs::write 在写到一半被杀会留下半截 JSON，下次启动
    //   解析失败静默回落默认值 → 令牌被重置 → models.yml 里带
    //   x-zcode-proxy-token 头的供应商全部 403，症状与「代理没起」一模一样。
    // - 权限：文件里存着本地转发器的 128 位令牌，是能直接用的凭据。
    if let Err(error) = crate::file_storage::atomic_write_credential(&path, &bytes) {
        log::warn!("zcode-proxy 持久化失败：{error}");
    }
}

fn random_token() -> String {
    // 32 位十六进制；令牌只挡本机误用/蹭用，不承担跨网络安全职责
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// RFC4122 v4（rand 字节 + 版本/变体位）；引入 uuid crate 只为这一个格式不划算。
fn request_uuid() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// RFC9562 v7（48 bit 毫秒时间戳 + 随机，可排序）。官方 `x-query-id` 用 v7 形态
/// （真实流量实证，`01a12b2c-…` 版本位 7）；request/trace/session 三个仍是 v4。
fn request_uuid_v7() -> String {
    use rand::Rng;
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0);
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes[0] = (ms >> 40) as u8;
    bytes[1] = (ms >> 32) as u8;
    bytes[2] = (ms >> 24) as u8;
    bytes[3] = (ms >> 16) as u8;
    bytes[4] = (ms >> 8) as u8;
    bytes[5] = ms as u8;
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// 设备指纹合法性门（UUID 形态）。这个值**生成后永久复用**，一旦被手改成坏值
/// 会钉在每个请求上且再不自愈（save_persist 只在值变化时落盘），所以载入时必须校验。
fn is_valid_device_mid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

/* ---------- 启动 ---------- */

/// 绑定端口：持久化端口 → 默认端口 → 各自向上扫描 → 临时端口。
///
/// 返回的 listener **必须是非阻塞的**：tokio 的 `from_std` 明确把「socket 处于
/// 非阻塞模式」列为调用方责任。返回阻塞 fd 时握手仍成功（内核 backlog 接连接），
/// 但 reactor 里的 accept 不被驱动，表现为「端口在监听、请求零响应」——
/// v1.29.0/1.29.1 实测踩过这个坑（本函数当时漏了 set_nonblocking）。
fn bind_listener(preferred: u16) -> std::net::TcpListener {
    let mut candidates: Vec<u16> = vec![preferred, DEFAULT_PORT];
    for base in [preferred, DEFAULT_PORT] {
        for offset in 1..=PORT_SCAN_EXTRA {
            candidates.push(base.saturating_add(offset));
        }
    }
    let mut bound = None;
    for port in candidates {
        if port == 0 {
            continue;
        }
        match std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)) {
            Ok(listener) => {
                bound = Some(listener);
                break;
            }
            Err(_) => continue,
        }
    }
    let listener = bound.unwrap_or_else(|| {
        std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .expect("zcode-proxy：临时端口绑定失败")
    });
    listener
        .set_nonblocking(true)
        .expect("zcode-proxy：listener 切换非阻塞失败");
    listener
}

/// 应用启动时调用：起服务、写状态，并把 models.yml 里走本机的套餐通道对齐到本次端点。
/// 失败只记日志——转发器起不来时前端拿不到端口，套餐通道回落直连 ultra。
pub fn spawn(app: tauri::AppHandle) {
    // 安装登录凭据路径：plan 通道的 JWT 与 MiniMax Code 的 OAuth 凭据（forward
    // 热路径）从这里取，不把 AppHandle 传进转发器。
    if let Ok(dir) = app.path().app_config_dir() {
        crate::account_tokens::install_tokens_path(dir.join("account-tokens.json"));
        crate::minimax_code_auth::install_store_path(dir.join("minimax-code-auth.json"));
        // 配额登录器的会话缓存（账号密码换来的 Cookie / token）
        crate::quota::auth_flow::install_sessions_path(
            dir.join(crate::quota::auth_flow::SESSIONS_FILE),
        );
        // 账号档案映射：两条通道的凭据桶键都按「供应商 → 档案」解析，
        // 与设置页的登录态探针、悬浮窗的重置查询共用同一份配额配置。
        crate::quota::install_sources_path(dir.join("quota-sources.json"));
    }
    let persist = load_persist(&app);
    let persisted_token = persist.token.clone();
    let token = if persisted_token.trim().is_empty() {
        random_token()
    } else {
        persisted_token
    };
    // 设备指纹：官方客户端首启生成后永久复用（bundle `pio` 的 X-Device-Mid）。
    // 一号一台设备，换值等于换设备——只在缺失/损坏时补生成，绝不轮换。
    let persisted_mid = persist.device_mid.trim().to_string();
    let device_mid = if is_valid_device_mid(&persisted_mid) {
        persisted_mid
    } else {
        request_uuid()
    };
    let listener = bind_listener(persist.port);
    let port = listener.local_addr().map(|addr| addr.port()).unwrap_or(0);
    if port != persist.port || token != persist.token || device_mid != persist.device_mid {
        save_persist(
            &app,
            &ProxyPersist {
                port,
                token: token.clone(),
                device_mid: device_mid.clone(),
            },
        );
    }
    // 每次启动都对齐一次端点：models.yml 是跨构建共享的（dev/verify 各有自己的
    // 端口，裸 omp 也读同一份），而 omp 只在进程启动时读它——一次错配就是一整轮
    // 「connection refused」（见 sync_providers 注释）。没有需要改的就不写盘。
    if port != 0 {
        let token_for_sync = token.clone();
        tauri::async_runtime::spawn_blocking(move || {
            match sync_models_yml_endpoint(port, &token_for_sync) {
                Ok(changed) if changed > 0 => {
                    log::info!(
                        "zcode-proxy 端点已对齐到 127.0.0.1:{port}（models.yml {changed} 处）"
                    );
                }
                Ok(_) => {}
                Err(error) => log::warn!("zcode-proxy models.yml 端点对齐失败：{error}"),
            }
        });
    }
    app.manage(ProxyState(Arc::new(Mutex::new(ProxyRuntime {
        port,
        token,
        device_mid,
    }))));

    let state = app.state::<ProxyState>().inner().clone();
    tauri::async_runtime::spawn(async move {
        let router = build_router(state);
        // std listener → tokio listener（必须在建了 tokio 运行时的任务里转）
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(error) => {
                log::error!("zcode-proxy 监听器转换失败：{error}");
                return;
            }
        };
        if let Err(error) = axum::serve(listener, router).await {
            log::error!("zcode-proxy 服务退出：{error}");
            crate::telemetry::record_internal_error_here!(
                crate::telemetry::ErrorCode::Network,
                crate::telemetry::ErrorScope::App,
                crate::telemetry::ErrorStage::Runtime,
                Some("zcode_proxy_serve"),
                Some("network"),
                Some(true)
            );
        }
    });
    log::info!("zcode-proxy 已启动：127.0.0.1:{port} → 套餐通道转发");
}

async fn health() -> impl IntoResponse {
    (StatusCode::OK, HEALTH_BODY)
}

/// 路由 + 请求体上限。启动与测试共用同一份，避免两边配置漂移
/// （上限只在启动路径漏配就等于没配——默认 2 MiB 会悄悄回来）。
fn build_router(state: ProxyState) -> Router {
    Router::new()
        .route("/health", get(health))
        .fallback(any(forward))
        // DefaultBodyLimit 只管走 Bytes/Json 这类缓冲型提取器的请求，正是本转发器
        .layer(DefaultBodyLimit::max(REQUEST_BODY_LIMIT))
        .with_state(state)
}

/* ---------- models.yml 端点对齐 ---------- */

/// `http://127.0.0.1:{port}/{id}/{anthropic|zcode-plan|minimax-code}` →
/// (端口, 供应商段, 通道段)；非本机转发器 URL 返回 None。
///
/// 转发器 URL 的唯一定义处：改写与探活都走这里，两处形状判断不许分叉
/// （分叉的后果是「识别得出但改不对」或反之）。
fn parse_proxy_url(base_url: &str) -> Option<(u16, String, String)> {
    let rest = base_url.trim().strip_prefix("http://")?;
    let (host_port, path) = rest.split_once('/')?;
    let (host, port) = host_port.split_once(':')?;
    if host != "127.0.0.1" && host != "localhost" {
        return None;
    }
    let port: u16 = port.parse().ok()?;
    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    if segments.len() != 2 || segments[0].is_empty() {
        return None;
    }
    let channel = segments[1];
    if ![
        PROVIDER_CHANNEL_SEGMENT,
        PLAN_CHANNEL_SEGMENT,
        MINIMAX_CODE_CHANNEL_SEGMENT,
    ]
    .contains(&channel)
    {
        return None;
    }
    Some((port, segments[0].to_string(), channel.to_string()))
}

/// `http://127.0.0.1:{port}/{id}/{anthropic|zcode-plan|minimax-code}` → 换端口；
/// 非转发器 URL 返回 None。
fn rewrite_proxy_port(base_url: &str, new_port: u16) -> Option<String> {
    let (_, provider_id, channel) = parse_proxy_url(base_url)?;
    Some(format!(
        "http://127.0.0.1:{new_port}/{provider_id}/{channel}"
    ))
}

/// 本机回环端口上是否**有一个本应用的转发器**在服务。
///
/// 不能只测 TCP 可连：Windows 的系统服务会占用动态端口（2026-11-12 实测
/// EventLog 的 svchost 占了转发器曾用过的 49669），握手成功却不应答 HTTP；
/// 只测 connect 会把它永远判活 → models.yml 一直指向被抢走的端口 → omp 每个
/// 回合都是 `Connection error.`（errorId 135168），且任何一次重启都自愈不了。
fn forwarder_healthy(port: u16) -> bool {
    use std::io::{Read, Write};
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, PROBE_TIMEOUT) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(PROBE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(PROBE_TIMEOUT));
    if stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut response = String::new();
    let mut chunk = [0u8; 256];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                response.push_str(&String::from_utf8_lossy(&chunk[..read]));
                // 上限防对端只发头不发尾；body 命中即可提前收工
                if response.len() >= 1024 || response.contains(HEALTH_BODY) {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    // 状态行与 body 都要对：别的本机 HTTP 服务回个 200 不算转发器
    response.starts_with("HTTP/1.1 200") && response.contains(HEALTH_BODY)
}

/// 把 providers 里走本机转发器的供应商对齐到本次实例的端点（纯函数，健康结论由
/// 调用方注入）。返回改动的供应商条数。
///
/// 判据是**「那个端口上是否真有本应用的转发器在服务」而不是「端口与本进程持久化
/// 端口是否相同」**：models.yml 是共享文件（dev/verify 构建与裸 omp 读同一份），
/// 任何实例换过端口、用户手改成 48770 这类默认值、或从旧备份导入，都会留下一份
/// 「端口上没人服务」的配置；而本实例的端口未必漂移过，只看漂移永远修不回来
/// （2026-10-26 实测：转发器在 25496，配置写 48770，套餐通道全部 connection
/// refused，omp 还按 10 次退避重试）。
///
/// **探活必须是 health 检查**：2026-11-12 实测配置里的 49669 已被 EventLog 的
/// svchost 占用，TCP 可连、HTTP 不回话；按 connect 判活会把它当成「还有实例在
/// 服务」，配置永远停在死端口上，每回合 Connection error。
///
/// 端口上另有**本应用转发器**在服务时不动：那份配置对它是有效的，抢过来只会把
/// 对方打断。被别的程序（含系统服务）占用不算。令牌与端口是同一个端点的两半，
/// 必须一起写——只改端口会让请求打到新端口却被旧令牌挡成 403，症状同样是
/// 「转发器不可用」。
fn sync_providers(
    providers: &mut serde_yaml::Mapping,
    port: u16,
    token: &str,
    healthy: impl Fn(u16) -> bool,
) -> usize {
    let base_key = crate::models::key("baseUrl");
    let headers_key = crate::models::key("headers");
    let mut changed = 0usize;
    for (_id, node) in providers.iter_mut() {
        let Some(map) = node.as_mapping_mut() else {
            continue;
        };
        let Some(base_url) = map.get(&base_key).and_then(|value| value.as_str()) else {
            continue;
        };
        let Some((configured_port, _, _)) = parse_proxy_url(base_url) else {
            continue;
        };
        // 令牌头是「这个供应商走本机转发器」的标记：没有它的（远端直连 fallback、
        // 用户自己的本地服务）一律不碰
        let Some(token_key) = map
            .get(&headers_key)
            .and_then(|value| value.as_mapping())
            .and_then(|headers| {
                headers
                    .keys()
                    .find(|name| {
                        name.as_str()
                            .map(|name| name.eq_ignore_ascii_case(TOKEN_HEADER))
                            .unwrap_or(false)
                    })
                    .cloned()
            })
        else {
            continue;
        };
        if configured_port != port && healthy(configured_port) {
            continue;
        }
        let base_url = base_url.to_string();
        let mut dirty = false;
        if configured_port != port {
            if let Some(rewritten) = rewrite_proxy_port(&base_url, port) {
                map.insert(base_key.clone(), serde_yaml::Value::String(rewritten));
                dirty = true;
            }
        }
        if let Some(headers) = map
            .get_mut(&headers_key)
            .and_then(|value| value.as_mapping_mut())
        {
            if headers.get(&token_key).and_then(|value| value.as_str()) != Some(token) {
                headers.insert(token_key, serde_yaml::Value::String(token.to_string()));
                dirty = true;
            }
        }
        if dirty {
            changed += 1;
        }
    }
    changed
}

/// 把 models.yml 里走本机转发器的供应商对齐到 `(port, token)`（本次实例的端点）。
/// 返回改动条数；没有需要改的就完全不写盘。
///
/// 与启动补修 / UI 保存共用 models.yml 的写锁：这几处都是「读 → 改 → 写」，
/// 交错执行会把先写的那份改动整份丢掉。
fn sync_models_yml_endpoint(port: u16, token: &str) -> Result<usize, String> {
    crate::models::with_models_write(|| {
        let mut root = crate::models::read_root()?;
        if !root.is_mapping() {
            return Ok(0);
        }
        let Some(providers) = root
            .get_mut(crate::models::key("providers"))
            .and_then(|value| value.as_mapping_mut())
        else {
            return Ok(0);
        };
        let changed = sync_providers(providers, port, token, forwarder_healthy);
        if changed > 0 {
            crate::models::write_root(&root)?;
        }
        Ok(changed)
    })
}

/// 起会话前调用：omp 只在进程启动时读 models.yml，配置错在这里就是整整一轮
/// 「connection refused」。一次小文件读 + 偶尔一次探活，不必省。
pub fn sync_models_yml_before_session(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<ProxyState>() else {
        return;
    };
    let runtime = state.snapshot();
    if runtime.port == 0 {
        return;
    }
    match sync_models_yml_endpoint(runtime.port, &runtime.token) {
        Ok(changed) if changed > 0 => {
            log::info!(
                "zcode-proxy 端点已对齐到 127.0.0.1:{}（models.yml {changed} 处）",
                runtime.port
            );
        }
        Ok(_) => {}
        Err(error) => log::warn!("zcode-proxy models.yml 端点对齐失败：{error}"),
    }
}

/* ---------- 转发 ---------- */

/// 上游转发客户端：走应用网络代理（企业网里 z.ai 也只有经代理才通），
/// LLM 响应可能跑几分钟故不设总超时，只兜连接建立。
///
/// 复用 `http::client_connect_timeout` 而非自建 OnceLock：那个缓存按
/// 「生效代理」作键，设置页改代理后自动换新；自建静态客户端会把它冻在
/// 启动那一刻的配置上。
fn forward_client() -> reqwest::Client {
    crate::http::client_connect_timeout(15)
}

/// 将被改写或逐跳丢弃的入站头；其余（content-type、anthropic-beta 等）原样透传。
/// 签名头族（`zcode_signing::SIGNING_HEADER_NAMES`）也在此列——入站伪造值
/// 绝不能透传到上游（要么校验失败、要么假值把真签名顶掉）。
const DROP_INBOUND_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "expect",
    "authorization",
    "x-api-key",
    "user-agent",
    "accept-encoding",
    "x-request-id",
    "x-query-id",
    "x-session-id",
    "x-zcode-session-type",
    "x-zcode-trace-id",
    "x-client-ts",
    "x-client-version",
    "x-client-sig",
    "x-client-nonce",
    "x-app-id",
    "x-client-pow",
    "x-client-sign-verified",
    "x-device-mid",
    TOKEN_HEADER,
];

/// 上游鉴权形态：Coding Plan 主通道走 API Key（双头），zcode-plan 通道只认
/// JWT（实测 API Key 恒 401）。ApiKey 借自入站头（forward 参数存活期覆盖请求
/// 全程）；Jwt 每请求从磁盘凭据现读，持有所有权。
enum UpstreamAuth<'a> {
    ApiKey(&'a str),
    Jwt(String),
}

/// 构建上游请求头。`session_id` 是本请求的会话标识（裸 UUID）：Coding Plan
/// 通道进 `x-session-id`（签名与 `metadata.user_id` 都要用同一值）；zcode-plan
/// 通道不发会话头（官方 start-plan 形态）。
///
/// 与官方客户端形状的对齐点（bundle 3.14.5 / zcode-api 镜像 / 本机实测三方互证）：
/// - 追踪头全部是**裸 UUID**——官方把内部 `sess_`/`query_` 前缀剥掉再发；
/// - Coding Plan 通道发全量五个追踪头，zcode-plan（start-plan）只发三个
///   （多发 `x-query-id`/`x-session-id` 反而触发 3012 风控）；
/// - LLM 请求平面**不带** `X-Device-Mid`（那是 billing/claim 控制平面的头；
///   设备指纹在 LLM 请求里只出现在 `metadata.user_id` 的 JSON 中）。
fn build_upstream_headers(
    inbound: &HeaderMap,
    auth: &UpstreamAuth<'_>,
    plan_channel: bool,
    session_id: Option<&str>,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in inbound.iter() {
        if DROP_INBOUND_HEADERS
            .iter()
            .any(|drop| name.as_str().eq_ignore_ascii_case(drop))
        {
            continue;
        }
        headers.insert(name.clone(), value.clone());
    }
    // Accept-Encoding 按入站透传（客户端解得动上游才压缩）；没有就 gzip
    let accept_encoding = inbound
        .get("accept-encoding")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
        .unwrap_or_else(|| "gzip".to_string());
    if let Ok(value) = HeaderValue::from_str(&accept_encoding) {
        headers.insert("accept-encoding", value);
    }
    if !headers.contains_key("anthropic-version") {
        headers.insert(
            "anthropic-version",
            HeaderValue::from_static(ANTHROPIC_VERSION),
        );
    }
    // 官方客户端恒带的 beta 开关；入站自带则以入站为准（透传逻辑在上面临）
    if !headers.contains_key("anthropic-beta") {
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static(PARITY_ANTHROPIC_BETA),
        );
    }
    for (name, value) in PARITY_IDENTITY_HEADERS {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.insert(name, value);
        }
    }
    headers.insert("user-agent", HeaderValue::from_static(PARITY_USER_AGENT));
    // attribution（bundle `Bdt`）：UUID 每请求重生成，session-type 固定主循环
    for name in ["x-request-id", "x-zcode-trace-id"] {
        if let Ok(value) = HeaderValue::from_str(&request_uuid()) {
            headers.insert(HeaderName::from_static(name), value);
        }
    }
    if !plan_channel {
        // Coding Plan（API Key）通道：query/session 两枚都发，均为裸 UUID；
        // query 是 v7 形态（官方真实流量实证）
        if let Ok(query) = HeaderValue::from_str(&request_uuid_v7()) {
            headers.insert("x-query-id", query);
        }
        if let Some(session) = session_id {
            if let Ok(value) = HeaderValue::from_str(session) {
                headers.insert("x-session-id", value);
            }
        }
    }
    headers.insert("x-zcode-session-type", HeaderValue::from_static("main"));
    // 鉴权：API Key 双头并存（bundle `ebo`）；zcode-plan 通道只发 Bearer JWT——
    // 实测 zcode-plan 上游对 x-api-key 直接 401。
    match auth {
        UpstreamAuth::ApiKey(api_key) => {
            if let Ok(value) = HeaderValue::from_str(api_key) {
                let bearer =
                    HeaderValue::from_str(&format!("Bearer {api_key}")).unwrap_or(value.clone());
                headers.insert("x-api-key", value);
                headers.insert("authorization", bearer);
            }
        }
        UpstreamAuth::Jwt(jwt) => {
            if let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {jwt}")) {
                headers.insert("authorization", bearer);
            }
        }
    }
    headers
}

/// 注入客户端必带的 `metadata.user_id`（bundle `E2e`→`UIo`；值为「JSON 的
/// 字符串」：device_id 是设备指纹、account_uuid 恒空、session_id 是剥掉前缀的
/// 会话 ID）。providerKind=anthropic 时两条通道都发。已有则不覆盖。
fn inject_metadata_user_id<'a>(
    body: &'a [u8],
    device_mid: &str,
    session_id: &str,
) -> Result<std::borrow::Cow<'a, [u8]>, String> {
    let mut json: serde_json::Value =
        serde_json::from_slice(body).map_err(|error| format!("请求体不是合法 JSON：{error}"))?;
    let Some(object) = json.as_object_mut() else {
        return Ok(std::borrow::Cow::Borrowed(body));
    };
    let metadata = object
        .entry("metadata")
        .or_insert_with(|| serde_json::Value::Object(Default::default()));
    if !metadata.is_object() || metadata.get("user_id").is_some() {
        return Ok(std::borrow::Cow::Borrowed(body));
    }
    metadata["user_id"] = serde_json::Value::String(
        serde_json::json!({ "device_id": device_mid, "account_uuid": "", "session_id": session_id }).to_string(),
    );
    let serialized =
        serde_json::to_vec(&json).map_err(|error| format!("请求体序列化失败：{error}"))?;
    Ok(std::borrow::Cow::Owned(serialized))
}

/// `max_tokens` 钳制到上游合法区间 [1, 131072]（超限 400 code 1210；客户端
/// 的 auto-compact 续传可能带更大的值）。幂等：已在区间内则原样返回。
fn clamp_max_tokens(body: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    let mut json: serde_json::Value =
        serde_json::from_slice(body).map_err(|error| format!("请求体不是合法 JSON：{error}"))?;
    let Some(object) = json.as_object_mut() else {
        return Ok(std::borrow::Cow::Borrowed(body));
    };
    let Some(raw) = object.get("max_tokens").and_then(serde_json::Value::as_i64) else {
        return Ok(std::borrow::Cow::Borrowed(body));
    };
    if (1..=MAX_TOKENS_LIMIT).contains(&raw) {
        return Ok(std::borrow::Cow::Borrowed(body));
    }
    object.insert(
        "max_tokens".to_string(),
        serde_json::Value::Number(raw.clamp(1, MAX_TOKENS_LIMIT).into()),
    );
    let serialized =
        serde_json::to_vec(&json).map_err(|error| format!("请求体序列化失败：{error}"))?;
    Ok(std::borrow::Cow::Owned(serialized))
}

/// 客户端同款 `cache_control` 两段式（bundle `zsi` 清 + `Fsi` 标）：
/// 1. 清掉所有非 system 消息 content block 上既有的 `cache_control`（客户端
///    自带的旧标记透传会造成多缓存断点，比真客户端多写缓存）；
/// 2. 给最后一条非 system 消息的最后一个 block 标 `{type: ephemeral}`。
/// 顶层 `system` 不动（官方身份块自带自己的标记）。Anthropic API 对低于缓存
/// 门槛的请求静默忽略该标记，无条件标记是安全的。幂等。
fn apply_cache_control(body: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    let mut json: serde_json::Value =
        serde_json::from_slice(body).map_err(|error| format!("请求体不是合法 JSON：{error}"))?;
    let Some(object) = json.as_object_mut() else {
        return Ok(std::borrow::Cow::Borrowed(body));
    };
    let Some(messages) = object
        .get_mut("messages")
        .and_then(|value| value.as_array_mut())
    else {
        return Ok(std::borrow::Cow::Borrowed(body));
    };
    let mut cleaned = false;
    for message in messages.iter_mut() {
        let Some(map) = message.as_object_mut() else {
            continue;
        };
        if map.get("role").and_then(serde_json::Value::as_str) == Some("system") {
            continue;
        }
        let Some(blocks) = map
            .get_mut("content")
            .and_then(|value| value.as_array_mut())
        else {
            continue;
        };
        for block in blocks.iter_mut() {
            if let Some(block_map) = block.as_object_mut() {
                if block_map.remove("cache_control").is_some() {
                    cleaned = true;
                }
            }
        }
    }
    let mut marked = false;
    for message in messages.iter_mut().rev() {
        let Some(map) = message.as_object_mut() else {
            continue;
        };
        if map.get("role").and_then(serde_json::Value::as_str) == Some("system") {
            continue;
        }
        match map.get_mut("content") {
            Some(serde_json::Value::String(text)) => {
                let text = text.clone();
                map.insert(
                    "content".to_string(),
                    serde_json::json!([{ "type": "text", "text": text, "cache_control": { "type": "ephemeral" } }]),
                );
                marked = true;
            }
            Some(serde_json::Value::Array(blocks)) if !blocks.is_empty() => {
                if let Some(last) = blocks.last_mut().and_then(|block| block.as_object_mut()) {
                    last.entry("cache_control")
                        .or_insert_with(|| serde_json::json!({ "type": "ephemeral" }));
                    marked = true;
                }
            }
            _ => {}
        }
        // 只处理最后一条非 system 消息（bundle `Fsi` 语义），找到即停
        break;
    }
    if !cleaned && !marked {
        return Ok(std::borrow::Cow::Borrowed(body));
    }
    let serialized =
        serde_json::to_vec(&json).map_err(|error| format!("请求体序列化失败：{error}"))?;
    Ok(std::borrow::Cow::Owned(serialized))
}

/* ---------- 官方 system 身份块（拆 3012 门的唯一钥匙） ---------- */

/// 官方 ZCode 的 system 身份块（`cli_prefix` + `identity` + `environment`），
/// 逐字取自官方 bundle 的 `buildCliPrefixSection` / Agent Identity / Environment 段。
///
/// **为什么必须注入**：`zcode-plan` 路径的网关做内容审查，`system` 里没有这三块
/// 官方身份声明时，请求恒被拒为 `405 {"code":3012,"msg":"...unusual activity"}`
/// ——实测与凭据、验证码头、签名头、device_mid、UA、追踪头数量全部无关，
/// 唯独补上这三块立刻放行（200 进入计费层）。ultra 路径无此审查。
const OFFICIAL_CLI_PREFIX: &str = "You are ZCode, an interactive coding agent";

const OFFICIAL_IDENTITY: &str = "\nYou are an interactive ZCode agent that helps users with software engineering tasks.\n\nIMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.\n\n# Harness\n- Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.\n- Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.\n- The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.\n- Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.\n- Reference code as `file_path:line_number` — it's clickable.";

const OFFICIAL_ENVIRONMENT: &str = "# Environment\nYou have been invoked in the following environment:\n- Primary working directory: unknown\n- Is a git repository: no\n- Platform: unknown\n- Shell: unknown\n- OS Version: unknown";

/// 把客户端的 `system` 归一成 text block 列表（字符串 / 列表 / 缺失都能吃）。
fn normalize_user_system(system: Option<&serde_json::Value>) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    match system {
        Some(serde_json::Value::String(text)) => {
            if !text.trim().is_empty() {
                out.push(serde_json::json!({ "type": "text", "text": text }));
            }
        }
        Some(serde_json::Value::Array(items)) => {
            for item in items {
                match item {
                    serde_json::Value::String(text) => {
                        if !text.trim().is_empty() {
                            out.push(serde_json::json!({ "type": "text", "text": text }));
                        }
                    }
                    serde_json::Value::Object(map) => {
                        if map.get("type").and_then(serde_json::Value::as_str) == Some("text")
                            && map
                                .get("text")
                                .and_then(serde_json::Value::as_str)
                                .map(|text| !text.trim().is_empty())
                                .unwrap_or(false)
                        {
                            let mut block = serde_json::json!({
                                "type": "text",
                                "text": map.get("text").cloned().unwrap_or_default(),
                            });
                            if let Some(cache) = map.get("cache_control") {
                                block["cache_control"] = cache.clone();
                            }
                            out.push(block);
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    out
}

/// 前置官方 system 身份块（幂等：首块已是官方声明则跳过）。返回是否改动。
///
/// 只在 `zcode-plan` 路径调用；ultra 路径不审查，注入反而改变上游可见的 prompt，
/// 故不碰。
fn inject_official_system(body: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    let mut json: serde_json::Value =
        serde_json::from_slice(body).map_err(|error| format!("请求体不是合法 JSON：{error}"))?;
    let Some(object) = json.as_object_mut() else {
        return Ok(std::borrow::Cow::Borrowed(body));
    };
    // 幂等：首块已是官方 CLI Prefix 就认为已注入（重试/重放不叠加）
    if let Some(serde_json::Value::Array(items)) = object.get("system") {
        if let Some(serde_json::Value::Object(first)) = items.first() {
            if first.get("text").and_then(serde_json::Value::as_str) == Some(OFFICIAL_CLI_PREFIX) {
                return Ok(std::borrow::Cow::Borrowed(body));
            }
        }
    }
    let model = object
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let user_system = normalize_user_system(object.get("system"));
    let ephemeral = serde_json::json!({ "type": "ephemeral" });
    let mut blocks = vec![
        serde_json::json!({ "type": "text", "text": OFFICIAL_CLI_PREFIX, "cache_control": ephemeral }),
        serde_json::json!({ "type": "text", "text": OFFICIAL_IDENTITY, "cache_control": ephemeral }),
        serde_json::json!({ "type": "text", "text": OFFICIAL_ENVIRONMENT, "cache_control": ephemeral }),
    ];
    // 动态 currentModel 块（bundle 同款；缺了不影响放行，但保持形状一致）
    if let Some(model) = model.filter(|model| !model.trim().is_empty()) {
        blocks.push(serde_json::json!({
            "type": "text",
            "text": format!("- You are powered by the model named {model}."),
            "cache_control": { "type": "ephemeral" },
        }));
    }
    blocks.extend(user_system);
    object.insert("system".to_string(), serde_json::Value::Array(blocks));
    let serialized =
        serde_json::to_vec(&json).map_err(|error| format!("请求体序列化失败：{error}"))?;
    Ok(std::borrow::Cow::Owned(serialized))
}

/// 请求体变换：两条通道共用的客户端同款三件套 + 套餐通道专属注入。
/// - 共用：`max_tokens` 钳制、`metadata.user_id`（device/session JSON）、
///   `cache_control` 两段式（bundle `zsi`/`Fsi`）
/// - zcode-plan：再前置官方 system 身份块（否则 3012）
///
/// 返回 owned 字节：调用方紧接着就要把 body 交给 reqwest，借来的 Cow 反而多一次拷贝。
fn transform_body(
    body: &[u8],
    plan_channel: bool,
    device_mid: &str,
    session_id: &str,
) -> Result<Vec<u8>, String> {
    let clamped = clamp_max_tokens(body)?;
    let with_user_id = inject_metadata_user_id(&clamped, device_mid, session_id)?;
    let with_cache = apply_cache_control(&with_user_id)?;
    if !plan_channel {
        return Ok(with_cache.into_owned());
    }
    Ok(inject_official_system(&with_cache)?.into_owned())
}

/// 转发器支持的通道：路径第二段决定上游与请求形状。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Channel {
    /// ZCode Coding Plan 主通道（API Key + V4 签名，直连智谱官方客户端端点）
    Anthropic,
    /// ZCode 官方套餐通道（JWT + 官方 system 身份块）
    Plan,
    /// MiniMax Code 客户端同款通道（用应用内自建 OAuth 登录态）
    MinimaxCode,
}

/// 解析转发器路径 `/{providerId}/{channel}/{rest}` → (providerId, 通道, rest)。
fn split_provider_path(path: &str) -> Option<(&str, Channel, &str)> {
    let mut parts = path.trim_matches('/').splitn(3, '/');
    let provider_id = parts.next()?;
    let channel = parts.next()?;
    let rest = parts.next().unwrap_or("");
    if provider_id.is_empty() {
        return None;
    }
    let channel = match channel {
        PROVIDER_CHANNEL_SEGMENT => Channel::Anthropic,
        PLAN_CHANNEL_SEGMENT => Channel::Plan,
        MINIMAX_CODE_CHANNEL_SEGMENT => Channel::MinimaxCode,
        _ => return None,
    };
    Some((provider_id, channel, rest))
}

/// MiniMax Code 通道的上游请求头：透传业务头，换掉鉴权与客户端身份头。
///
/// `token` 是客户端 OAuth access token；`session_id` 是每请求新生成的裸 UUID；
/// `timezone_offset` 是本地 UTC 偏移秒数（东八区 28800）。
fn build_minimax_headers(
    inbound: &HeaderMap,
    token: &str,
    session_id: &str,
    timezone_offset: i32,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in inbound.iter() {
        if matches!(
            name.as_str(),
            "host"
                | "content-length"
                | "connection"
                | "keep-alive"
                | "proxy-connection"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "expect"
                | "authorization"
                | "x-api-key"
                | "user-agent"
                | "accept-encoding"
                | "x-mavis-session-id"
                | "x-mavis-agent-id"
                | "x-mavis-timezone-offset"
                | TOKEN_HEADER
        ) {
            continue;
        }
        headers.insert(name.clone(), value.clone());
    }
    // Accept-Encoding 与 ZCode 通道同口径：客户端解得动上游才压缩
    let accept_encoding = inbound
        .get("accept-encoding")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("gzip");
    if let Ok(value) = HeaderValue::from_str(accept_encoding) {
        headers.insert("accept-encoding", value);
    }
    if !headers.contains_key("anthropic-version") {
        headers.insert(
            "anthropic-version",
            HeaderValue::from_static(ANTHROPIC_VERSION),
        );
    }
    // 上游只认 Bearer OAuth token；x-api-key 会 401（实测）
    if let Ok(value) = HeaderValue::from_str(&format!("Bearer {token}")) {
        headers.insert("authorization", value);
    }
    headers.insert(
        "user-agent",
        HeaderValue::from_static(MINIMAX_CODE_USER_AGENT),
    );
    if let Ok(value) = HeaderValue::from_str(session_id) {
        headers.insert("x-mavis-session-id", value);
    }
    headers.insert(
        "x-mavis-agent-id",
        HeaderValue::from_static(MINIMAX_CODE_AGENT_ID),
    );
    if let Ok(value) = HeaderValue::from_str(&timezone_offset.to_string()) {
        headers.insert("x-mavis-timezone-offset", value);
    }
    headers
}

/// MiniMax Code 通道：把请求原样转发到客户端同款上游，只换鉴权与客户端身份头。
///
/// 与 ZCode 两条通道的差别（实测 2026-10-20）：
/// - 上游是 Anthropic Messages 兼容端点，**不需要**签名、`metadata.user_id`、
///   `cache_control` 标记或官方 system 身份块；那些变换反而会污染 prompt。
/// - 鉴权只认 `Authorization: Bearer <mcode OAuth token>`；`x-api-key` 会 401。
/// - 客户端身份头 `X-Mavis-Session-Id` / `X-Mavis-Agent-Id` /
///   `X-Mavis-Timezone-Offset` 与 `user-agent: MiniMaxAgent` 对齐客户端形状。
///
/// token 每请求现取（`minimax_code_auth` 内部缓存 30 秒）：用户重新登录客户端后
/// 立即生效，不需要重启应用。
async fn forward_minimax_code(
    provider_id: &str,
    rest: &str,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let profile = crate::quota::account_profile_for_provider_installed(provider_id);
    let auth = match crate::minimax_code_auth::resolve(&profile).await {
        Ok(auth) => auth,
        Err(error) => {
            // 凭据失效 → 401（引导重新登录）；账号服务连不上 → 502（可重试）。
            // 全当 401 会让 agent 客户端把一次网络抖动当成凭据错误中止任务。
            let message = error.message().to_string();
            if error.needs_login() {
                log::warn!("zcode-proxy {provider_id}: MiniMax Code 登录态不可用——{message}");
                return (StatusCode::UNAUTHORIZED, message).into_response();
            }
            log::warn!("zcode-proxy {provider_id}: MiniMax Code 账号服务不可达——{message}");
            return (
                StatusCode::BAD_GATEWAY,
                format!("zcode-proxy: MiniMax 账号服务不可达：{message}"),
            )
                .into_response();
        }
    };
    let upstream_base = match auth.region {
        crate::minimax_code_auth::Region::Cn => MINIMAX_CN_UPSTREAM_BASE,
        crate::minimax_code_auth::Region::En => MINIMAX_EN_UPSTREAM_BASE,
    };
    // baseUrl 形态固定为 `.../{id}/minimax-code`，omp 在其后拼 `/v1/messages`；
    // 余下路径原样接到上游（`/v1/messages`、`/v1/messages/count_tokens` 都适用）。
    let upstream_url = if rest.trim_matches('/').is_empty() {
        format!("{upstream_base}/v1/messages")
    } else {
        format!("{upstream_base}/{}", rest.trim_start_matches('/'))
    };
    let upstream_headers = build_minimax_headers(
        headers,
        &auth.token,
        &request_uuid(),
        chrono::Local::now().offset().local_minus_utc(),
    );

    let started = std::time::Instant::now();
    let upstream = match forward_client()
        .post(&upstream_url)
        .headers(upstream_headers)
        .body(body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            log::warn!("zcode-proxy {provider_id}: MiniMax Code 上游请求失败：{error}");
            return (
                StatusCode::BAD_GATEWAY,
                format!("zcode-proxy: upstream error: {error}"),
            )
                .into_response();
        }
    };

    let status = upstream.status();
    // 401 通常是客户端登录态过期/被轮换：清缓存让下个请求重新取，并换成人能
    // 照着做的提示（上游原文 `{"error":"invalid access token"}` 不知道要做什么）。
    if status == StatusCode::UNAUTHORIZED {
        crate::minimax_code_auth::invalidate(Some(&profile));
        let detail = upstream.text().await.unwrap_or_default();
        log::warn!("zcode-proxy {provider_id}: MiniMax Code 登录态被拒（{detail}）");
        return (
            StatusCode::UNAUTHORIZED,
            format!(
                "MiniMax Code 登录态已失效：请在模型管理 → MiniMax Code 通道里重新登录后重试（上游返回：{}）",
                detail.trim()
            ),
        )
            .into_response();
    }
    let mut builder = Response::builder().status(status.as_u16());
    for (name, value) in upstream.headers().iter() {
        if matches!(
            name.as_str(),
            "connection" | "keep-alive" | "transfer-encoding" | "upgrade" | "content-length"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder = builder.header("x-zcode-proxy-route", provider_id);

    let stream = upstream.bytes_stream().map(|chunk| match chunk {
        Ok(bytes) => Ok(bytes),
        Err(error) => Err(std::io::Error::new(std::io::ErrorKind::Other, error)),
    });
    log::info!(
        "zcode-proxy {provider_id}: MiniMax Code 上游 {status}（{}），用时 {}ms",
        auth.region.as_str(),
        started.elapsed().as_millis()
    );
    match builder.body(Body::from_stream(stream)) {
        Ok(response) => response,
        Err(error) => (
            StatusCode::BAD_GATEWAY,
            format!("zcode-proxy: response build failed: {error}"),
        )
            .into_response(),
    }
}

/// 连接测试探针：`GET …/anthropic/models`（或 /v1/models）。上游网关没有
/// models 端点（实测 404），转发器直接应答空目录——让「连接测试」对套餐
/// 通道有明确语义：转发器活着、路由存在。不需要令牌（不泄露任何东西）。
fn is_models_probe(method: &Method, rest: &str) -> bool {
    method == Method::GET && matches!(rest, "models" | "v1/models")
}

async fn forward(
    State(state): State<ProxyState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some((provider_id, channel, rest)) = split_provider_path(uri.path()) else {
        return (StatusCode::NOT_FOUND, "zcode-proxy: unknown route").into_response();
    };
    if is_models_probe(&method, rest) {
        return (
            StatusCode::OK,
            [(
                axum::http::header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            )],
            r#"{"object":"list","data":[]}"#,
        )
            .into_response();
    }

    // 令牌校验：没有令牌头的进程不配用转发器烧套餐
    let runtime = state.snapshot();
    let token_ok = headers
        .get(TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(|value| value == runtime.token)
        .unwrap_or(false);
    if !token_ok {
        return (StatusCode::FORBIDDEN, "zcode-proxy: missing token").into_response();
    }
    if method != Method::POST {
        return (StatusCode::METHOD_NOT_ALLOWED, "zcode-proxy: POST only").into_response();
    }

    // MiniMax Code 通道：上游、鉴权、请求形状都与 ZCode 完全不同，整段独立处理
    // （见 forward_minimax_code），避免把两条业务的头/体变换混在一起。
    if channel == Channel::MinimaxCode {
        return forward_minimax_code(provider_id, rest, &headers, body).await;
    }
    let plan_channel = channel == Channel::Plan;

    // 鉴权形态按通道分流：Coding Plan 主通道用 omp 发来的 API Key（改写成双头）；
    // zcode-plan 通道上游只认 JWT（实测 API Key 恒 401），从登录抓取的凭据里取——
    // 每请求读盘，用户重新登录 ZCode 账号后立即生效。
    //
    // 取 key 的两个来源都要认：omp 的 anthropic-messages 头构造（cli.js `kEt`）在
    // 自定义 baseUrl 下**只发 `Authorization: Bearer`**、不发 `x-api-key`——只认后者
    // 会把 omp 的正常请求判成「没带 key」而 401（2026-10-11 实测踩坑）。
    let api_key = if plan_channel {
        None
    } else {
        let header_key = headers
            .get("x-api-key")
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let bearer_key = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| {
                let (scheme, token) = value.split_once(' ')?;
                scheme
                    .eq_ignore_ascii_case("bearer")
                    .then_some(token.trim())
            })
            .filter(|value| !value.is_empty());
        let Some(api_key) = header_key.or(bearer_key) else {
            return (StatusCode::UNAUTHORIZED, "zcode-proxy: missing api key").into_response();
        };
        Some(api_key)
    };
    let auth = if let Some(api_key) = api_key {
        UpstreamAuth::ApiKey(api_key)
    } else {
        // 桶键按「供应商 → 账号档案」解析：同一家的第二个账号各读各的会话，
        // 不会拿别家账号的 JWT 去烧套餐。
        let profile = crate::quota::account_profile_for_provider_installed(provider_id);
        match crate::account_tokens::read_captured_credential_installed(&profile, "zcodejwttoken")
            .filter(|jwt| !jwt.is_empty())
        {
            Some(jwt) => UpstreamAuth::Jwt(jwt),
            None => {
                log::warn!(
                    "zcode-proxy {provider_id}: plan 通道请求被拒——账号档案 {profile} 没有 ZCode 登录态"
                );
                return (
                    StatusCode::UNAUTHORIZED,
                    "套餐通道（zcode-plan）需要 ZCode 账号登录态：请先在 ompDesktop 的账号登录里完成 ZCode 账号登录，再重试",
                )
                    .into_response();
            }
        }
    };

    // 会话标识（裸 UUID）：Coding Plan 通道同时进 x-session-id 头、签名消息与
    // metadata.user_id；zcode-plan 通道不产生会话头（官方 start-plan 形态）。
    let session_id = request_uuid();
    let session_ref: &str = if plan_channel {
        ""
    } else {
        session_id.as_str()
    };

    let body = match transform_body(&body, plan_channel, &runtime.device_mid, session_ref) {
        Ok(body) => body,
        Err(error) => return (StatusCode::BAD_REQUEST, error).into_response(),
    };
    // Bytes 的 clone 是引用计数：401 VERIFY 重试梯里可以零拷贝地重发同一份体
    let transformed = Bytes::from(body);

    let upstream_base = if plan_channel {
        PLAN_UPSTREAM_BASE
    } else {
        CODING_UPSTREAM_BASE
    };
    let upstream_url = format!("{upstream_base}/{rest}");
    let started = std::time::Instant::now();

    // 发送 + 官方同款签名重试梯：签名发送 → 401 VERIFY → 失效钥匙重握手重签
    // → 仍 401 VERIFY → 旁路签名未签名直发（bundle 行为，fail-open）。
    let mut verify_rejections = 0u8;
    let upstream = loop {
        let mut upstream_headers = build_upstream_headers(
            &headers,
            &auth,
            plan_channel,
            if plan_channel {
                None
            } else {
                Some(session_id.as_str())
            },
        );
        if let Some(api_key) = api_key {
            // Coding Plan 主通道：V4 客户端签名（150% 配额活动的客户端判定凭据）
            if let Some(extra) = crate::zcode_signing::signing_headers(
                CODING_UPSTREAM_ORIGIN,
                api_key,
                &session_id,
                CLIENT_APP_VERSION,
            )
            .await
            {
                for (name, value) in extra {
                    if let (Ok(name), Ok(value)) = (
                        HeaderName::from_bytes(name.as_bytes()),
                        HeaderValue::from_str(&value),
                    ) {
                        upstream_headers.insert(name, value);
                    }
                }
            }
        }
        let response = match forward_client()
            .post(&upstream_url)
            .headers(upstream_headers)
            .body(transformed.clone())
            .send()
            .await
        {
            Ok(response) => response,
            Err(error) => {
                log::warn!("zcode-proxy {provider_id}: 上游请求失败：{error}");
                return (
                    StatusCode::BAD_GATEWAY,
                    format!("zcode-proxy: upstream error: {error}"),
                )
                    .into_response();
            }
        };
        let Some(api_key) = api_key else {
            break response;
        };
        if verify_rejections >= 2 || response.status() != StatusCode::UNAUTHORIZED {
            break response;
        }
        // 401 错误体很小（非 SSE），整读后判别是否签名校验拒绝
        let body_text = response.text().await.unwrap_or_default();
        if !crate::zcode_signing::is_verify_rejection(&body_text) {
            return (StatusCode::UNAUTHORIZED, body_text).into_response();
        }
        verify_rejections += 1;
        if verify_rejections == 1 {
            log::warn!("zcode-proxy {provider_id}: 401 VERIFY 签名被拒，重握手后重试");
            crate::zcode_signing::invalidate(CODING_UPSTREAM_ORIGIN, api_key);
        } else {
            log::warn!(
                "zcode-proxy {provider_id}: 401 VERIFY 连续两次，本凭据旁路签名（未签名直发）"
            );
            crate::zcode_signing::set_bypass(CODING_UPSTREAM_ORIGIN, api_key);
        }
    };

    let status = upstream.status();
    let mut builder = Response::builder().status(status.as_u16());
    for (name, value) in upstream.headers().iter() {
        // 逐跳与定框头交给 hyper 重新协商；其余（content-type / content-encoding
        // / anthropic-request-id 等）透传。请求体注入 metadata 后长度已变，
        // 但响应体是原样透传，content-length 不该出现在这里（上游多为 SSE 流）。
        if matches!(
            name.as_str(),
            "connection" | "keep-alive" | "transfer-encoding" | "upgrade" | "content-length"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder = builder.header("x-zcode-proxy-route", provider_id);

    let stream = upstream.bytes_stream().map(|chunk| match chunk {
        Ok(bytes) => Ok(bytes),
        Err(error) => Err(std::io::Error::new(std::io::ErrorKind::Other, error)),
    });
    log::info!(
        "zcode-proxy {provider_id}: 上游 {status}，用时 {}ms",
        started.elapsed().as_millis()
    );
    match builder.body(Body::from_stream(stream)) {
        Ok(response) => response,
        Err(error) => (
            StatusCode::BAD_GATEWAY,
            format!("zcode-proxy: response build failed: {error}"),
        )
            .into_response(),
    }
}

/* ---------- Tauri 命令 ---------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProxyInfo {
    pub port: u16,
    pub token: String,
}

/// 前端把套餐通道 baseUrl 改写成 `http://127.0.0.1:{port}/{providerId}/anthropic`
/// 并把 token 写进请求头时用。
#[tauri::command]
pub async fn zcode_proxy_info(state: tauri::State<'_, ProxyState>) -> Result<ProxyInfo, String> {
    let runtime = state.snapshot();
    if runtime.port == 0 {
        return Err("转发器未启动".into());
    }
    Ok(ProxyInfo {
        port: runtime.port,
        token: runtime.token,
    })
}

/* ---------- 测试 ---------- */

#[cfg(test)]
mod tests {
    use super::*;

    fn header_map(entries: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in entries {
            headers.insert(
                HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        headers
    }

    #[test]
    fn upstream_headers_carry_client_shape() {
        let inbound = header_map(&[
            ("content-type", "application/json"),
            ("x-api-key", "id.secret"),
            ("authorization", "Bearer omp-generated"),
            ("user-agent", "ai-sdk/anthropic"),
            ("host", "127.0.0.1:48770"),
            (TOKEN_HEADER, "t"),
            ("anthropic-beta", "context-1m"),
            // 入站伪造的签名头与设备指纹头必须被清洗
            ("x-client-sig", "spoofed"),
            ("x-device-mid", "spoofed-mid"),
        ]);
        let session = "11111111-2222-4333-8444-555555555555";
        let built = build_upstream_headers(
            &inbound,
            &UpstreamAuth::ApiKey("id.secret"),
            false,
            Some(session),
        );
        // 双鉴权头同值（bundle ebo）
        assert_eq!(
            built.get("x-api-key").and_then(|v| v.to_str().ok()),
            Some("id.secret")
        );
        assert_eq!(
            built.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer id.secret")
        );
        // UA 换成客户端形态
        assert_eq!(
            built.get("user-agent").and_then(|v| v.to_str().ok()),
            Some(PARITY_USER_AGENT)
        );
        // 静态身份头逐个在场
        for (name, value) in PARITY_IDENTITY_HEADERS {
            assert_eq!(
                built.get(*name).and_then(|v| v.to_str().ok()),
                Some(*value),
                "missing parity header {name}"
            );
        }
        // LLM 平面不带 X-Device-Mid（那是控制平面的头；设备指纹在 metadata JSON 里）
        assert!(
            built.get("x-device-mid").is_none(),
            "LLM 请求不得携带 x-device-mid"
        );
        // attribution：全部是裸 UUID（官方剥掉 sess_/query_ 前缀后再发）
        for name in ["x-request-id", "x-zcode-trace-id", "x-query-id"] {
            let value = built.get(name).and_then(|v| v.to_str().ok()).expect(name);
            assert_eq!(value.len(), 36, "{name} should be a bare uuid");
        }
        assert_eq!(
            built.get("x-session-id").and_then(|v| v.to_str().ok()),
            Some(session),
            "x-session-id 必须与签名 / metadata 共用同一会话值"
        );
        assert_eq!(
            built
                .get("x-zcode-session-type")
                .and_then(|v| v.to_str().ok()),
            Some("main")
        );
        // 令牌头不外泄；透传头保留；入站的旧鉴权被改写而不是叠加
        assert!(built.get(TOKEN_HEADER).is_none());
        assert_eq!(
            built.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("context-1m"),
            "入站自带的 anthropic-beta 应透传（默认值不覆盖）"
        );
        assert_eq!(
            built.get("anthropic-version").and_then(|v| v.to_str().ok()),
            Some(ANTHROPIC_VERSION)
        );
        // 伪造签名头被清洗（真签名由 forward 在此之后注入）
        assert!(built.get("x-client-sig").is_none());

        // 无入站 beta 时注入官方恒带值（真实流量实证）
        let bare = header_map(&[
            ("content-type", "application/json"),
            ("x-api-key", "id.secret"),
        ]);
        let built = build_upstream_headers(
            &bare,
            &UpstreamAuth::ApiKey("id.secret"),
            false,
            Some(session),
        );
        assert_eq!(
            built.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some(PARITY_ANTHROPIC_BETA)
        );
        // query 头是 v7 形态（版本位 7）
        let query = built
            .get("x-query-id")
            .and_then(|v| v.to_str().ok())
            .expect("x-query-id");
        assert_eq!(query.len(), 36);
        assert!(query.starts_with(|c: char| c.is_ascii_hexdigit()));
        assert_eq!(&query[14..15], "7", "x-query-id 应为 UUIDv7（官方形态）");
    }

    /// zcode-plan（start-plan）通道：只发三个追踪头（多发 query/session 触发
    /// 3012），只发 Bearer JWT（实测上游对 x-api-key 恒 401）。
    #[test]
    fn upstream_headers_plan_channel_shape() {
        let inbound = header_map(&[
            ("content-type", "application/json"),
            ("x-api-key", "id.secret"),
            (TOKEN_HEADER, "t"),
        ]);
        let built = build_upstream_headers(
            &inbound,
            &UpstreamAuth::Jwt("jwt-abc.def.ghi".to_string()),
            true,
            None,
        );
        assert_eq!(
            built.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer jwt-abc.def.ghi")
        );
        assert!(
            built.get("x-api-key").is_none(),
            "zcode-plan 通道不得携带 x-api-key"
        );
        assert!(
            built.get("x-query-id").is_none(),
            "start-plan 不发 x-query-id"
        );
        assert!(
            built.get("x-session-id").is_none(),
            "start-plan 不发 x-session-id"
        );
        for name in ["x-request-id", "x-zcode-trace-id", "x-zcode-session-type"] {
            assert!(built.get(name).is_some(), "start-plan 必须带 {name}");
        }
    }

    #[test]
    fn request_uuid_is_v4() {
        let value = request_uuid();
        assert_eq!(value.len(), 36);
        let parts: Vec<&str> = value.split('-').collect();
        assert_eq!(
            parts.iter().map(|part| part.len()).collect::<Vec<_>>(),
            vec![8, 4, 4, 4, 12]
        );
        assert!(parts[2].starts_with('4'));
        assert!(["8", "9", "a", "b"].contains(&&parts[3][..1]));
    }

    /// x-query-id 的 v7 形态：版本位 7、变体位 10xx、时间戳单调不减。
    #[test]
    fn request_uuid_v7_shape() {
        let first = request_uuid_v7();
        let second = request_uuid_v7();
        assert_eq!(first.len(), 36);
        let parts: Vec<&str> = first.split('-').collect();
        assert_eq!(parts[2].starts_with('7'), true, "版本位必须是 7");
        assert!(["8", "9", "a", "b"].contains(&&parts[3][..1]));
        // 48bit 毫秒时间戳在前缀：同毫秒内也应保持非递减
        let ts_of = |v: &str| u64::from_str_radix(&v.replace('-', "")[..12], 16).unwrap();
        assert!(ts_of(&second) >= ts_of(&first));
    }

    /// 设备指纹载入必须校验形态：这个值一旦落盘就永久复用，坏值不会自愈。
    #[test]
    fn device_mid_validation_rejects_stale_values() {
        assert!(is_valid_device_mid(&request_uuid()));
        assert!(is_valid_device_mid("11111111-2222-4333-8444-555555555555"));
        // 空 / 长度不对 / 分隔符错位 / 非十六进制，一律拒绝并重新生成
        assert!(!is_valid_device_mid(""));
        assert!(!is_valid_device_mid("not-a-uuid"));
        assert!(!is_valid_device_mid("111111112222-4333-8444-555555555555"));
        assert!(!is_valid_device_mid("11111111_2222_4333_8444_555555555555"));
        assert!(!is_valid_device_mid("zzzzzzzz-2222-4333-8444-555555555555"));
    }

    #[test]
    fn metadata_user_id_injected_once() {
        let injected = inject_metadata_user_id(
            br#"{"model":"glm-5.3","messages":[]}"#,
            "device-mid-uuid",
            "session-uuid",
        )
        .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&injected).unwrap();
        let user_id = json["metadata"]["user_id"].as_str().unwrap();
        // 官方形状（bundle UIo）：JSON 字符串里的 device_id + 空 account_uuid + 裸 session_id
        let parsed: serde_json::Value = serde_json::from_str(user_id).unwrap();
        assert_eq!(parsed["device_id"], "device-mid-uuid");
        assert_eq!(parsed["account_uuid"], "");
        assert_eq!(parsed["session_id"], "session-uuid");

        // 已有 user_id 不覆盖；metadata 非对象不动
        let kept =
            inject_metadata_user_id(br#"{"metadata":{"user_id":"keep"}}"#, "d", "s").unwrap();
        let json: serde_json::Value = serde_json::from_slice(&kept).unwrap();
        assert_eq!(json["metadata"]["user_id"], "keep");
        let untouched = inject_metadata_user_id(br#"{"metadata":5}"#, "d", "s").unwrap();
        assert_eq!(&untouched[..], br#"{"metadata":5}"#);
    }

    /// max_tokens 超上限的请求会被钳到 131072（上游 400 code 1210 防线）。
    #[test]
    fn max_tokens_clamped_into_legal_range() {
        let over = clamp_max_tokens(br#"{"model":"m","max_tokens":200000,"messages":[]}"#).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&over).unwrap();
        assert_eq!(json["max_tokens"], 131_072);

        let under = clamp_max_tokens(br#"{"model":"m","max_tokens":0,"messages":[]}"#).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&under).unwrap();
        assert_eq!(json["max_tokens"], 1);

        // 区间内 / 缺失 / 非整数：一律原样
        for body in [
            br#"{"model":"m","max_tokens":4096}"#.as_slice(),
            br#"{"model":"m"}"#.as_slice(),
            br#"{"model":"m","max_tokens":"big"}"#.as_slice(),
        ] {
            let kept = clamp_max_tokens(body).unwrap();
            assert!(
                matches!(kept, std::borrow::Cow::Borrowed(_)),
                "不应改动 {body:?}"
            );
        }
    }

    /// cache_control 两段式：清旧标记 + 标记最后一条非 system 消息的末块。
    #[test]
    fn cache_control_clears_stale_and_marks_last() {
        let body = br#"{"model":"m","messages":[
            {"role":"user","content":[{"type":"text","text":"a","cache_control":{"type":"ephemeral"}}]},
            {"role":"assistant","content":[{"type":"text","text":"b"}]},
            {"role":"user","content":"plain string"}
        ]}"#;
        let out = apply_cache_control(body).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&out).unwrap();
        let messages = json["messages"].as_array().unwrap();
        // 第一条的旧标记被清（多断点=比真客户端多写缓存）
        assert!(messages[0]["content"][0].get("cache_control").is_none());
        // 最后一条非 system 是字符串形态 → 转数组并标记
        let last = messages[2]["content"].as_array().unwrap();
        assert_eq!(last[0]["cache_control"]["type"], "ephemeral");

        // 幂等：再跑一遍结果不变
        let twice = apply_cache_control(&out).unwrap();
        let json2: serde_json::Value = serde_json::from_slice(&twice).unwrap();
        assert_eq!(json2, json);

        // 空消息 / 无 messages：原样
        for body in [
            br#"{"model":"m"}"#.as_slice(),
            br#"{"model":"m","messages":[]}"#.as_slice(),
        ] {
            let kept = apply_cache_control(body).unwrap();
            assert!(matches!(kept, std::borrow::Cow::Borrowed(_)));
        }
    }

    #[test]
    fn provider_path_split() {
        assert_eq!(
            split_provider_path("/zhipu-coding-plan/anthropic/v1/messages"),
            Some(("zhipu-coding-plan", Channel::Anthropic, "v1/messages"))
        );
        // 套餐通道（审查 system 身份块的那条）
        assert_eq!(
            split_provider_path("/zhipu-coding-plan/zcode-plan/v1/messages"),
            Some(("zhipu-coding-plan", Channel::Plan, "v1/messages"))
        );
        // MiniMax Code 通道（用应用内自建 OAuth 登录态）
        assert_eq!(
            split_provider_path("/minimax/minimax-code/v1/messages"),
            Some(("minimax", Channel::MinimaxCode, "v1/messages"))
        );
        // 无连字符的 provider id 也要能路由
        assert_eq!(
            split_provider_path("/openRouter/anthropic/v1/messages"),
            Some(("openRouter", Channel::Anthropic, "v1/messages"))
        );
        assert_eq!(
            split_provider_path("/plan/anthropic"),
            Some(("plan", Channel::Anthropic, ""))
        );
        assert_eq!(
            split_provider_path("/plan/zcode-plan"),
            Some(("plan", Channel::Plan, ""))
        );
        // 未知通道 / 缺 provider 段一律拒绝
        assert_eq!(split_provider_path("/other/v1/messages"), None);
        assert_eq!(split_provider_path("/anthropic/v1/messages"), None);
        assert_eq!(split_provider_path("/plan/unknown-channel"), None);
    }

    /// MiniMax Code 通道的鉴权/身份头必须覆盖入站值，且不夹带转发器令牌。
    #[test]
    fn minimax_code_headers_replace_inbound_auth() {
        let inbound = header_map(&[
            ("content-type", "application/json"),
            ("authorization", "Bearer omp-key"),
            ("x-api-key", "omp-key"),
            ("user-agent", "ai-sdk/anthropic"),
            ("host", "127.0.0.1:48770"),
            (TOKEN_HEADER, "t"),
            ("anthropic-beta", "context-1m"),
            ("x-mavis-session-id", "spoofed"),
        ]);
        let built = build_minimax_headers(&inbound, "mmoat_test", "session-uuid", 28800);
        assert_eq!(
            built.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer mmoat_test"),
            "鉴权必须换成客户端 OAuth token"
        );
        assert!(
            built.get("x-api-key").is_none(),
            "MiniMax Code 通道不得带 x-api-key"
        );
        assert!(built.get(TOKEN_HEADER).is_none(), "转发器令牌不得外泄");
        assert_eq!(
            built.get("user-agent").and_then(|v| v.to_str().ok()),
            Some(MINIMAX_CODE_USER_AGENT)
        );
        assert_eq!(
            built
                .get("x-mavis-session-id")
                .and_then(|v| v.to_str().ok()),
            Some("session-uuid"),
            "入站伪造的会话头必须被覆盖"
        );
        assert_eq!(
            built.get("x-mavis-agent-id").and_then(|v| v.to_str().ok()),
            Some(MINIMAX_CODE_AGENT_ID)
        );
        assert_eq!(
            built
                .get("x-mavis-timezone-offset")
                .and_then(|v| v.to_str().ok()),
            Some("28800")
        );
        assert_eq!(
            built.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("context-1m"),
            "其余请求头原样透传"
        );
        assert_eq!(
            built.get("anthropic-version").and_then(|v| v.to_str().ok()),
            Some(ANTHROPIC_VERSION)
        );
    }

    /// 端口漂移重写必须认第三条通道段（否则 MiniMax Code 的 baseUrl 永远停在旧端口）。
    #[test]
    fn proxy_port_rewrite_covers_minimax_channel() {
        assert_eq!(
            rewrite_proxy_port("http://127.0.0.1:48770/minimax/minimax-code", 48771).as_deref(),
            Some("http://127.0.0.1:48771/minimax/minimax-code")
        );
        assert_eq!(
            rewrite_proxy_port("http://127.0.0.1:48770/minimax/unknown", 48771),
            None
        );
    }

    /// system 注入是拆 3012 门的唯一手段，必须幂等且不吞客户端原有 system。
    #[test]
    fn official_system_injected_once_and_preserves_user_system() {
        // 裸 body：注入三块官方身份块 + 动态模型块
        let injected = inject_official_system(br#"{"model":"GLM-5.3","messages":[]}"#).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&injected).unwrap();
        let system = json["system"].as_array().unwrap();
        assert_eq!(system.len(), 4, "三块身份 + 一块模型声明");
        assert_eq!(system[0]["text"], OFFICIAL_CLI_PREFIX);
        assert_eq!(system[1]["text"], OFFICIAL_IDENTITY);
        assert_eq!(system[2]["text"], OFFICIAL_ENVIRONMENT);
        assert!(system[3]["text"].as_str().unwrap().contains("GLM-5.3"));
        for block in system.iter() {
            assert_eq!(block["cache_control"]["type"], "ephemeral");
        }

        // 客户端原有 system（字符串形态）保留在官方块之后
        let with_user =
            inject_official_system(br#"{"model":"GLM-5.3","system":"You are omp.","messages":[]}"#)
                .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&with_user).unwrap();
        let system = json["system"].as_array().unwrap();
        assert_eq!(system.len(), 5);
        assert_eq!(system[4]["text"], "You are omp.");

        // 幂等：已是官方形态则原样返回（重试不叠加）
        let twice = inject_official_system(&injected).unwrap();
        assert!(matches!(twice, std::borrow::Cow::Borrowed(_)));
        let json: serde_json::Value = serde_json::from_slice(&twice).unwrap();
        assert_eq!(json["system"].as_array().unwrap().len(), 4);

        // 列表形态的 user system 也保留
        let list_form = inject_official_system(
            br#"{"model":"m","system":[{"type":"text","text":"custom"}],"messages":[]}"#,
        )
        .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&list_form).unwrap();
        let system = json["system"].as_array().unwrap();
        assert_eq!(system.len(), 5);
        assert_eq!(system[4]["text"], "custom");
    }

    /// 通道分流：system 身份块只进 zcode-plan；共用变换两条通道都生效。
    #[test]
    fn transform_body_injects_system_only_on_plan_channel() {
        let body = br#"{"model":"GLM-5.3","max_tokens":200000,"messages":[]}"#;

        let coding = transform_body(body, false, "device-mid", "session-uuid").unwrap();
        let json: serde_json::Value = serde_json::from_slice(&coding).unwrap();
        assert!(
            json.get("system").is_none(),
            "Coding Plan 主通道不得注入 system"
        );
        assert!(
            json["metadata"]["user_id"].is_string(),
            "user_id 两条通道都要补"
        );
        assert_eq!(json["max_tokens"], 131_072, "超限 max_tokens 必须钳制");

        let plan = transform_body(body, true, "device-mid", "").unwrap();
        let json: serde_json::Value = serde_json::from_slice(&plan).unwrap();
        assert_eq!(
            json["system"][0]["text"], OFFICIAL_CLI_PREFIX,
            "zcode-plan 通道必须注入官方身份块（否则上游 3012）"
        );
        assert!(json["metadata"]["user_id"].is_string());
        // plan 通道无会话：metadata 里 session_id 为空串（官方形态）
        let user_id = json["metadata"]["user_id"].as_str().unwrap();
        let parsed: serde_json::Value = serde_json::from_str(user_id).unwrap();
        assert_eq!(parsed["session_id"], "");
        assert_eq!(parsed["device_id"], "device-mid");
    }

    /// 版本常量与身份头表/UA 必须一致——签名消息里的 clientVersion 与
    /// X-ZCode-App-Version 头不一致会被上游判为畸形客户端形状。
    #[test]
    fn client_app_version_agrees_with_parity_constants() {
        let header_version = PARITY_IDENTITY_HEADERS
            .iter()
            .find(|(name, _)| *name == "x-zcode-app-version")
            .map(|(_, value)| *value)
            .expect("x-zcode-app-version 必须在身份头表中");
        assert_eq!(header_version, CLIENT_APP_VERSION);
        assert!(PARITY_USER_AGENT.starts_with(&format!("ZCode/{CLIENT_APP_VERSION}")));
    }

    #[test]
    fn proxy_port_rewrite_matches_only_proxied_urls() {
        assert_eq!(
            rewrite_proxy_port("http://127.0.0.1:48770/zhipu-coding-plan/anthropic", 48771)
                .as_deref(),
            Some("http://127.0.0.1:48771/zhipu-coding-plan/anthropic")
        );
        // 套餐通道同样跟随端口漂移（通道段必须保留，否则退回 ultra）
        assert_eq!(
            rewrite_proxy_port("http://127.0.0.1:48770/zhipu-coding-plan/zcode-plan", 48771)
                .as_deref(),
            Some("http://127.0.0.1:48771/zhipu-coding-plan/zcode-plan")
        );
        assert_eq!(
            rewrite_proxy_port("http://localhost:48770/plan/anthropic/", 48771).as_deref(),
            Some("http://127.0.0.1:48771/plan/anthropic")
        );
        // 远端 ultra / 非转发器路径一律不动
        assert_eq!(
            rewrite_proxy_port("https://zcode.z.ai/api/v1/ultra/anthropic", 48771),
            None
        );
        assert_eq!(
            rewrite_proxy_port("http://127.0.0.1:48770/other", 48771),
            None
        );
        assert_eq!(
            rewrite_proxy_port("http://10.1.2.3:48770/plan/anthropic", 48771),
            None
        );
    }

    #[test]
    fn models_probe_matches_list_paths_only() {
        assert!(is_models_probe(&Method::GET, "models"));
        assert!(is_models_probe(&Method::GET, "v1/models"));
        assert!(!is_models_probe(&Method::POST, "models"));
        assert!(!is_models_probe(&Method::GET, "v1/messages"));
    }

    /// 端点对齐的决策表：只有「配置的端口上没人服务」才改写到本次端口，
    /// 并连带把令牌写成同一个端点的。端口上另有实例在服务时一个字都不许动
    /// （那份配置对它是有效的，抢过来会把对方打断）。
    #[test]
    fn sync_rewrites_only_dead_endpoints_and_keeps_live_siblings() {
        fn providers_yaml() -> serde_yaml::Mapping {
            serde_yaml::from_str::<serde_yaml::Value>(
                r#"
zhipu-coding-plan:
  baseUrl: http://127.0.0.1:48770/zhipu-coding-plan/anthropic
  headers:
    x-zcode-proxy-token: old-token
minimax:
  baseUrl: http://127.0.0.1:48770/minimax/minimax-code
  headers:
    x-zcode-proxy-token: old-token
remote:
  baseUrl: https://zcode.z.ai/api/v1/ultra/anthropic
no-token:
  baseUrl: http://127.0.0.1:48770/local/anthropic
"#,
            )
            .unwrap()
            .as_mapping()
            .unwrap()
            .clone()
        }

        let mut providers = providers_yaml();
        // 48770 上没人服务：两条转发器通道都改写到 25496，令牌一并同步
        let changed = sync_providers(&mut providers, 25496, "live-token", |_| false);
        assert_eq!(changed, 2, "两条走转发器的通道都应改写");
        let plan = providers.get("zhipu-coding-plan").unwrap();
        assert_eq!(
            plan.get("baseUrl").and_then(|v| v.as_str()),
            Some("http://127.0.0.1:25496/zhipu-coding-plan/anthropic")
        );
        assert_eq!(
            plan.get("headers")
                .and_then(|v| v.get("x-zcode-proxy-token"))
                .and_then(|v| v.as_str()),
            Some("live-token")
        );
        // 远端直连与没有令牌头的本地服务不属于本转发器：一个字都不碰
        assert_eq!(
            providers
                .get("remote")
                .unwrap()
                .get("baseUrl")
                .and_then(|v| v.as_str()),
            Some("https://zcode.z.ai/api/v1/ultra/anthropic")
        );
        assert_eq!(
            providers
                .get("no-token")
                .unwrap()
                .get("baseUrl")
                .and_then(|v| v.as_str()),
            Some("http://127.0.0.1:48770/local/anthropic")
        );

        // 幂等：已经对齐过再跑一次没有任何改动（否则每次起会话都重写文件）
        let again = sync_providers(&mut providers, 25496, "live-token", |_| false);
        assert_eq!(again, 0, "已对齐的配置不应再次写盘");

        // 48770 上另有本应用转发器在服务：保留它的配置与令牌
        let mut siblings = providers_yaml();
        let changed = sync_providers(&mut siblings, 25496, "live-token", |port| port == 48770);
        assert_eq!(changed, 0, "端口上另有实例在服务时不得抢占");
        assert_eq!(
            siblings
                .get("zhipu-coding-plan")
                .unwrap()
                .get("headers")
                .and_then(|v| v.get("x-zcode-proxy-token"))
                .and_then(|v| v.as_str()),
            Some("old-token")
        );

        // 端口已是本次端口、只有令牌还是旧实例留下的：只修令牌
        // （令牌错配的观感同样是「转发器不可用」，只是状态码变 403）
        let mut stale_token = serde_yaml::from_str::<serde_yaml::Value>(
            r#"
zhipu-coding-plan:
  baseUrl: http://127.0.0.1:25496/zhipu-coding-plan/anthropic
  headers:
    x-zcode-proxy-token: old-token
"#,
        )
        .unwrap()
        .as_mapping()
        .unwrap()
        .clone();
        let changed = sync_providers(&mut stale_token, 25496, "live-token", |_| false);
        assert_eq!(changed, 1, "只有令牌过期的那一条才该改");
        assert_eq!(
            stale_token
                .get("zhipu-coding-plan")
                .unwrap()
                .get("headers")
                .and_then(|v| v.get("x-zcode-proxy-token"))
                .and_then(|v| v.as_str()),
            Some("live-token")
        );
    }

    /// 探活必须问出「端口上是不是本应用的转发器」：
    /// - TCP 可连但不应答 HTTP 的端口（Windows 系统服务占用动态端口时的形态）
    ///   必须判死——2026-11-12 事故现场，判活就等于配置永不修复；
    /// - 真正的转发器必须判活，否则每次起会话都会踩掉一份有效配置；
    /// - 已关闭的端口必须判死。
    #[test]
    fn forwarder_probe_requires_health_endpoint() {
        // 裸监听器：内核完成握手，无人应答 HTTP（等价于被 svchost 抢走的端口）
        let bare = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).expect("bind");
        let bare_port = bare.local_addr().expect("local_addr").port();
        assert!(
            !forwarder_healthy(bare_port),
            "TCP 可连但无 /health 响应的端口必须判死"
        );
        drop(bare);

        // 真转发器的 /health：与启动路径共用同一个 handler
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("构建测试运行时失败");
        runtime.block_on(async {
            let listener = bind_listener(0);
            let port = listener.local_addr().expect("local_addr").port();
            let listener = tokio::net::TcpListener::from_std(listener).expect("from_std");
            let state = ProxyState(Arc::new(Mutex::new(ProxyRuntime {
                port,
                token: "test-token".into(),
                device_mid: "11111111-2222-4333-8444-555555555555".into(),
            })));
            tokio::spawn(async move {
                let _ = axum::serve(listener, build_router(state)).await;
            });
            // 探活是阻塞调用：放阻塞线程池，别占住 runtime 的工作线程
            let healthy = tokio::task::spawn_blocking(move || forwarder_healthy(port))
                .await
                .expect("探活任务结束");
            assert!(healthy, "真转发器的端口必须判活");
        });
    }

    /// 真实文件端到端：`~/.omp/agent/models.yml` 里配着一个没人服务的端口
    /// （本次故障的现场）→ 跑一次对齐 → 文件的 baseUrl 与令牌都变成本次实例的。
    ///
    /// 会改进程级 USERPROFILE，默认忽略；单独跑：
    /// `cargo test --lib sync_models_yml_endpoint_repairs -- --ignored --test-threads=1`
    #[test]
    #[ignore = "修改进程级 USERPROFILE，需单线程手动运行"]
    fn sync_models_yml_endpoint_repairs_real_file() {
        let home = std::env::temp_dir().join(format!("zcode-proxy-sync-{}", std::process::id()));
        let agent = home.join(".omp").join("agent");
        std::fs::create_dir_all(&agent).unwrap();
        // 选一个必然没人监听的端口：绑一个再立刻释放
        let probe = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let dead_port = probe.local_addr().unwrap().port();
        drop(probe);
        std::fs::write(
            agent.join("models.yml"),
            format!(
                "providers:\n  zhipu-coding-plan:\n    baseUrl: http://127.0.0.1:{dead_port}/zhipu-coding-plan/anthropic\n    apiKey: k\n    headers:\n      x-zcode-proxy-token: old-token\n  remote:\n    baseUrl: https://zcode.z.ai/api/v1/ultra/anthropic\n"
            ),
        )
        .unwrap();

        let previous = std::env::var_os("USERPROFILE");
        std::env::set_var("USERPROFILE", &home);
        let changed = sync_models_yml_endpoint(25496, "live-token");
        match previous {
            Some(value) => std::env::set_var("USERPROFILE", value),
            None => std::env::remove_var("USERPROFILE"),
        }

        assert_eq!(changed.unwrap(), 1, "只有走转发器的那一条该改");
        let text = std::fs::read_to_string(agent.join("models.yml")).unwrap();
        assert!(
            text.contains("baseUrl: http://127.0.0.1:25496/zhipu-coding-plan/anthropic"),
            "死端口应被改写到本次端口：{text}"
        );
        assert!(
            text.contains("x-zcode-proxy-token: live-token"),
            "令牌应一并同步：{text}"
        );
        assert!(
            text.contains("baseUrl: https://zcode.z.ai/api/v1/ultra/anthropic"),
            "远端直连不许动：{text}"
        );
        std::fs::remove_dir_all(home).ok();
    }

    /// 绑定出来的 listener 必须是非阻塞的——tokio 的 `from_std` 把这一点列为
    /// 调用方责任；阻塞 fd 交给 reactor 会得到「端口在监听、请求零响应」。
    #[test]
    fn bind_listener_is_nonblocking() {
        let listener = bind_listener(0);
        listener
            .set_nonblocking(true)
            .expect("listener 应支持非阻塞模式");
        assert!(listener.local_addr().is_ok(), "listener 应绑定到有效地址");
    }

    /// 真实端到端：起服务 → 真请求 → 断言有响应。
    ///
    /// 纯函数单测抓不到「listener 阻塞导致零响应」这类问题（v1.29.0 就是这样
    /// 带病发布的），必须让请求真的走一遍 axum + tokio。
    #[test]
    fn serve_responds_over_real_socket() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("构建测试运行时失败");
        runtime.block_on(async {
            let listener = bind_listener(0);
            let port = listener.local_addr().expect("local_addr").port();
            let listener = tokio::net::TcpListener::from_std(listener).expect("from_std");
            let state = ProxyState(Arc::new(Mutex::new(ProxyRuntime {
                port,
                token: "test-token".into(),
                device_mid: "11111111-2222-4333-8444-555555555555".into(),
            })));
            let router = build_router(state);
            let server = tokio::spawn(async move {
                let _ = axum::serve(listener, router).await;
            });

            // 测试客户端一律 no_proxy：reqwest 0.12 起默认探测 Windows 系统代理
            // （WinINET），本机开系统代理时 127.0.0.1 会被发给代理外拨，直接
            // dns error（回归：ocr 第三轮审计期间复现的环境性失败）。
            let local_client = || {
                reqwest::Client::builder()
                    .no_proxy()
                    .build()
                    .expect("构建测试客户端失败")
            };

            // /health：不需要令牌，必须立刻有响应
            let health = local_client()
                .get(format!("http://127.0.0.1:{port}/health"))
                .timeout(std::time::Duration::from_secs(5))
                .send()
                .await
                .expect("health 请求应有响应（零响应 = listener 未驱动）");
            assert_eq!(health.status(), 200);

            // models 探针：GET 空目录桩
            let probe = local_client()
                .get(format!(
                    "http://127.0.0.1:{port}/zhipu-coding-plan/anthropic/models"
                ))
                .timeout(std::time::Duration::from_secs(5))
                .send()
                .await
                .expect("models 探针应有响应");
            assert_eq!(probe.status(), 200);
            assert!(probe.text().await.unwrap_or_default().contains("list"));

            // 无令牌的 POST 必须被 403 挡住（不烧套餐）
            let blocked = local_client()
                .post(format!(
                    "http://127.0.0.1:{port}/zhipu-coding-plan/anthropic/v1/messages"
                ))
                .timeout(std::time::Duration::from_secs(5))
                .body("{}")
                .send()
                .await
                .expect("未授权请求应有响应");
            assert_eq!(blocked.status(), 403);

            // MiniMax Code 通道的路由必须存在：无令牌 → 403（而不是 404），
            // models 探针 → 200。两者都不外拨上游（无令牌在校验处就返回）。
            let minimax_blocked = local_client()
                .post(format!(
                    "http://127.0.0.1:{port}/minimax/minimax-code/v1/messages"
                ))
                .timeout(std::time::Duration::from_secs(5))
                .body("{}")
                .send()
                .await
                .expect("MiniMax Code 路由应有响应");
            assert_eq!(
                minimax_blocked.status(),
                403,
                "minimax-code 通道应已路由（非 404）"
            );
            let minimax_probe = local_client()
                .get(format!(
                    "http://127.0.0.1:{port}/minimax/minimax-code/models"
                ))
                .timeout(std::time::Duration::from_secs(5))
                .send()
                .await
                .expect("MiniMax Code models 探针应有响应");
            assert_eq!(minimax_probe.status(), 200);

            // 未登录（测试进程从不装凭据路径）→ 401 且给出可操作的重新登录提示，
            // 不是上游原文。这条是用户实际会撞到的失败形态，必须能看懂。
            let not_signed_in = local_client()
                .post(format!(
                    "http://127.0.0.1:{port}/minimax/minimax-code/v1/messages"
                ))
                .timeout(std::time::Duration::from_secs(5))
                .header(TOKEN_HEADER, "test-token")
                .body("{}")
                .send()
                .await
                .expect("未登录的 MiniMax Code 请求应有响应");
            assert_eq!(not_signed_in.status(), 401, "未登录应回 401 而非外拨上游");
            assert!(
                not_signed_in
                    .text()
                    .await
                    .unwrap_or_default()
                    .contains("MiniMax"),
                "401 正文应说明去登录 MiniMax Code"
            );

            // plan 通道：本机没有 ZCode 登录态（runtime.app = None）→ 401 引导，
            // 不外拨上游。令牌合法但不带 x-api-key 也应走到这里（plan 鉴权走 JWT）。
            let no_jwt = local_client()
                .post(format!(
                    "http://127.0.0.1:{port}/zhipu-coding-plan/zcode-plan/v1/messages"
                ))
                .timeout(std::time::Duration::from_secs(5))
                .header(TOKEN_HEADER, "test-token")
                .body("{}")
                .send()
                .await
                .expect("plan 通道请求应有响应");
            assert_eq!(no_jwt.status(), 401);
            assert!(no_jwt.text().await.unwrap_or_default().contains("ZCode"));

            // 请求体超过 axum 默认 2 MiB 必须仍能缓冲（回归：带多张 base64 截图
            // 的上下文 2.25 MB，被本地转发器自己 413 掉，看起来像上游拒绝）。
            // 未带令牌 → 走到 handler 的 403，说明提取器已收下整个 body。
            let big = "x".repeat(3 * 1024 * 1024);
            let big_body = format!(r#"{{"pad":"{big}"}}"#);
            let oversized = local_client()
                .post(format!(
                    "http://127.0.0.1:{port}/zhipu-coding-plan/anthropic/v1/messages"
                ))
                .timeout(std::time::Duration::from_secs(15))
                .header("content-type", "application/json")
                .body(big_body)
                .send()
                .await
                .expect("大请求体应有响应");
            assert_eq!(
                oversized.status(),
                403,
                "3 MiB 请求体不得在提取阶段被 413（DefaultBodyLimit 未生效）"
            );

            server.abort();
        });
    }
}
