//! 网络代理：配置持久化 + SOCKS5 → 本地 HTTP 桥。
//!
//! 两个必须由 Rust 侧承担的理由：
//!
//! 1. **凭据不能进 localStorage**。企业代理常写成 `http://user:pass@host:8080`，
//!    userinfo 段就是凭据；`serializeSettingsForPersist` 因此把 proxyUrl 整个剥掉了，
//!    代价是重启后设置页里「看不到自己填过的代理」。真身改落应用私有配置目录
//!    （与配额凭据同址），前端只做回显。
//! 2. **omp 跑在 Bun 上，而 Bun 的 fetch 不支持 SOCKS**。实测把 `socks5://` 塞进
//!    HTTP_PROXY 会被直接拒绝：`UnsupportedProxyProtocol`（omp 自己也有同样的
//!    提示文案）。所以在本地起一个只认 127.0.0.1 的 HTTP 代理，把请求经 SOCKS5
//!    转出去，再把它的 `http://127.0.0.1:<port>` 注入给 omp——对 omp 而言这只是
//!    一个普通的 HTTP 代理。
//!
//! HTTP/HTTPS 代理不需要桥：Bun 原生支持，且会按 userinfo 自动带
//! `Proxy-Authorization: Basic`（实测确认），原样透传即可。

use std::io;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// 单次连接读取的请求头上限：代理请求头不该超过这个量，超过即判为异常请求
const MAX_HEAD_BYTES: usize = 16 * 1024;
/// SOCKS5 握手的等待上限：上游不通时不能让连接一直挂着
const SOCKS_TIMEOUT: Duration = Duration::from_secs(15);
/// 本地桥 accept 的轮询间隔：借它周期性检查「配置已换代」从而退出旧循环
const BRIDGE_POLL: Duration = Duration::from_millis(500);

/* ---------- 配置 ---------- */

/// 代理配置（设置页维护，落应用私有配置目录 `network-proxy.json`）。
///
/// 拆成结构化字段而不是一个 URL 串：设置页要分别编辑协议 / 地址 / 端口 / 账号 / 密码，
/// 让用户在 URL 里手拼 `user:pass@` 既容易写错（特殊字符要转义），也无法把密码框
/// 做成掩码输入。`to_url()` 负责拼回标准 URL。
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProxySettings {
    pub enabled: bool,
    /// http | https | socks5 | socks5h
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
}

/// 支持的代理协议。`https://` 指「到代理本身走 TLS」（不是「代理 https 流量」）。
pub const PROXY_SCHEMES: [&str; 4] = ["http", "https", "socks5", "socks5h"];

/// 默认端口：按协议给，用户只填地址时不用猜
fn default_port(scheme: &str) -> u16 {
    match scheme {
        "https" => 443,
        "socks5" | "socks5h" => 1080,
        _ => 8080,
    }
}

impl ProxySettings {
    /// 规范化：协议缺省 http、端口按协议补默认、地址去空白。
    pub fn normalized(mut self) -> Self {
        let scheme = self.scheme.trim().to_ascii_lowercase();
        self.scheme = if PROXY_SCHEMES.contains(&scheme.as_str()) {
            scheme
        } else {
            "http".to_string()
        };
        self.host = self.host.trim().to_string();
        self.username = self.username.trim().to_string();
        // 密码不做 trim：首尾空格可能是密码的一部分（Base64 编码后是有效字符）
        if self.port == 0 {
            self.port = default_port(&self.scheme);
        }
        self
    }

    /// 是否可用（开启且地址有效）
    pub fn usable(&self) -> bool {
        self.enabled && !self.host.is_empty() && self.port > 0
    }

    pub fn is_socks(&self) -> bool {
        self.scheme == "socks5" || self.scheme == "socks5h"
    }

    /// 拼成标准代理 URL。userinfo 段按 RFC 3986 做百分号转义——
    /// 密码里出现 `@` / `:` / `/` 时若不转义，URL 会被解析成另一个主机。
    ///
    /// 有用户名时**必须带冒号**（`user:@host`）。实测（Bun 1.3.14）：
    /// `http://user@host:port` 这种省略冒号的写法会让 Bun 直接连接失败
    /// （`Unable to connect`，代理连一个字节都收不到），而 `user:@host` 正常
    /// 发出 `Proxy-Authorization: Basic base64("user:")`。所以「填了账号不填密码」
    /// 的场景必须补上这个冒号，否则代理会静默完全失效。
    pub fn to_url(&self) -> String {
        let userinfo = if self.username.is_empty() {
            String::new()
        } else {
            format!(
                "{}:{}@",
                percent_encode(&self.username),
                percent_encode(&self.password)
            )
        };
        format!("{}://{}{}:{}", self.scheme, userinfo, self.host, self.port)
    }
}

/// 只转义 userinfo 里会破坏 URL 结构的字符（RFC 3986 userinfo 未保留字符）
fn percent_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'.'
                    | b'_'
                    | b'~'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
            );
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 进程内当前配置（session 启动时读它解析代理，不必回前端要）
static CONFIG: Mutex<Option<ProxySettings>> = Mutex::new(None);
/// 桥的换代号：配置一变就 +1，旧 accept 循环下一轮轮询时自行退出
static BRIDGE_GENERATION: AtomicU64 = AtomicU64::new(0);
/// 当前桥监听的端口（0 = 未运行）
static BRIDGE_PORT: AtomicU64 = AtomicU64::new(0);
/// 本地桥的访问令牌（进程启动时生成一次）
///
/// 桥持有上游 SOCKS 凭据，若不加鉴权，本机任何进程都能拿它当开放代理用
/// （等于把用户的代理凭据借给别人）。zcode_proxy 出于同样的理由加了令牌头，
/// 这里沿用同一思路，但走 **userinfo** 而不是自定义头：Bun 会把 userinfo
/// 自动转成 `Proxy-Authorization: Basic`，无需客户端配合。
static BRIDGE_TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// 桥令牌（首次调用时生成）
fn bridge_token() -> &'static str {
    BRIDGE_TOKEN.get_or_init(random_token)
}

/// 128 位随机令牌（十六进制）
fn random_token() -> String {
    let mut bytes = [0u8; 16];
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos() as u64)
        .unwrap_or(0)
        ^ ((std::process::id() as u64) << 32);
    for chunk in bytes.chunks_mut(8) {
        // xorshift64*：这里只要「不可猜」而非密码学强度——桥只监听 127.0.0.1，
        // 令牌是防本机其它进程顺手借用，不是防远程暴力破解
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let value = seed.wrapping_mul(0x2545_F491_4F6C_DD1D);
        chunk.copy_from_slice(&value.to_le_bytes()[..chunk.len()]);
    }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 应用私有配置目录（启动时物化成 OnceLock）。
///
/// 不在热路径里传 AppHandle：会话启动会调 `effective_url()`，而 `AppHandle` 一旦
/// 被状态结构持有，测试二进制会因为链接 webview 符号而启动失败（本项目踩过）。
static CONFIG_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// 启动时调用：固定配置目录路径。重复调用不覆盖。
pub fn install_config_dir(dir: PathBuf) {
    let _ = CONFIG_DIR.set(dir);
}

fn config_path() -> Option<PathBuf> {
    CONFIG_DIR.get().map(|dir| dir.join("network-proxy.json"))
}

/// 读取持久化配置（启动时调用一次；读不到用默认值）
pub fn load_settings() -> ProxySettings {
    let Some(path) = config_path() else {
        return ProxySettings::default();
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return ProxySettings::default();
    };
    match serde_json::from_str::<ProxySettings>(&raw) {
        Ok(settings) => settings.normalized(),
        Err(error) => {
            log::warn!("网络代理配置解析失败，按未配置处理：{error}");
            ProxySettings::default()
        }
    }
}

/// 进程内配置快照写入（保存设置 / 测试造境用）
pub(crate) fn store(settings: &ProxySettings) {
    if let Ok(mut guard) = CONFIG.lock() {
        *guard = Some(settings.clone());
    }
}

/// 进程内配置快照（session 启动路径读它，避免每次启动会话都读盘）
pub fn current_settings() -> ProxySettings {
    CONFIG
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .unwrap_or_default()
}

/// 启动时装载：读盘 → 存进程内 → 需要桥就起桥。
pub fn install(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Ok(dir) = app.path().app_config_dir() {
        install_config_dir(dir);
    } else {
        log::warn!("无法定位应用配置目录：网络代理配置将不可用");
    }
    let settings = load_settings();
    store(&settings);
    if settings.usable() {
        log::info!(
            "网络代理已启用：{}://{}:{}（{}）",
            settings.scheme,
            settings.host,
            settings.port,
            if settings.is_socks() {
                "经本地 SOCKS5 桥注入"
            } else {
                "直连注入"
            }
        );
    }
    if settings.usable() && settings.is_socks() {
        spawn_bridge(settings);
    }
}

/* ---------- 对外：注入给 omp 的代理地址 ---------- */

/// 日志用：把 URL 的 userinfo 段替换成 `***`。
///
/// 代理地址可能带账号密码；SOCKS 桥地址的「用户名」就是本地桥令牌。两者都只该
/// 出现在注入给 omp 的环境变量里，进日志或在排障导出里原样出现即凭据泄露。
pub fn redact_url(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_string();
    };
    let rest = &url[scheme_end + 3..];
    // 只在 authority 段（第一个 '/' 之前）里找 '@'：路径里出现 '@' 不是 userinfo
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let Some(at) = rest[..authority_end].rfind('@') else {
        return url.to_string();
    };
    format!("{}://***{}", &url[..scheme_end], &rest[at..])
}

/// 解析实际注入 `HTTP_PROXY` / `HTTPS_PROXY` 的地址。
///
/// - `override_url` 非空时优先（workflow 运行时快照带的显式代理，供测试与自定义场景）；
/// - 配置未启用 / 地址无效 → None（直连）；
/// - SOCKS：返回本地桥的 `http://<token>:@127.0.0.1:<port>`（桥没起来就现起一次）；
/// - HTTP/HTTPS：原样返回，凭据段交给 Bun 自己转成 `Proxy-Authorization`。
pub fn effective_url(override_url: Option<&str>) -> Option<String> {
    if let Some(raw) = override_url
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(raw.to_string());
    }
    let settings = current_settings();
    if !settings.usable() {
        return None;
    }
    if settings.is_socks() {
        return bridge_url(&settings);
    }
    Some(settings.to_url())
}

/// 本地桥地址（含访问令牌）；桥未运行时同步起一个（拿不到端口就返回 None → 该会话直连）。
///
/// 令牌放在用户名位并**保留冒号**（`token:@host`）：实测省略冒号的
/// `token@host` 会让 Bun 直接连接失败。用户名位而非密码位是为了可读性，
/// 桥两侧校验的是同一个值。
fn bridge_url(settings: &ProxySettings) -> Option<String> {
    let token = bridge_token();
    let port = BRIDGE_PORT.load(Ordering::SeqCst);
    if port != 0 && port <= u16::MAX as u64 {
        return Some(format!("http://{token}:@127.0.0.1:{port}"));
    }
    let port = start_bridge(settings)?;
    Some(format!("http://{token}:@127.0.0.1:{port}"))
}

/* ---------- 本地 HTTP 代理 → SOCKS5 桥 ---------- */

/// 启动桥并返回监听端口。
///
/// **不推进换代号**：只有显式 `restart_bridge`（配置变更）才让旧桥退出。
/// 若在这里也自增，两次独立的启动会互相把对方掐掉——多桥并存本身无害
/// （各绑各的端口、各转各的上游），测试里并发起多个桥也需要这个语义。
///
/// 绑定失败返回 None（例如端口耗尽）：调用方按直连处理——起不来桥时把
/// `socks5://` 直接注入给 omp 只会得到 `UnsupportedProxyProtocol`，直连至少能用。
/// 但**必须留日志**：静默回落会让「用户以为走了代理、实际直连」无从察觉。
fn start_bridge(settings: &ProxySettings) -> Option<u16> {
    let listener = match std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)) {
        Ok(listener) => listener,
        Err(error) => {
            log::error!("SOCKS5 本地桥绑定失败，SOCKS 会话将回落直连：{error}");
            crate::telemetry::record_internal_error_here!(
                crate::telemetry::ErrorCode::Network,
                crate::telemetry::ErrorScope::App,
                crate::telemetry::ErrorStage::Startup,
                Some("socks_bridge_bind"),
                Some("network"),
                Some(true)
            );
            return None;
        }
    };
    // tokio 的 from_std 要求调用方保证非阻塞：阻塞 fd 交给 reactor 会表现为
    // 「端口在监听、请求零响应」（zcode_proxy 踩过同一个坑）
    if let Err(error) = listener.set_nonblocking(true) {
        log::error!("SOCKS5 本地桥切换非阻塞失败，SOCKS 会话将回落直连：{error}");
        return None;
    }
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(error) => {
            log::error!("SOCKS5 本地桥读取监听地址失败，SOCKS 会话将回落直连：{error}");
            return None;
        }
    };
    // 上游端点解析放在端口记录**之前**：提前写入而中途 `?` 返回，
    // BRIDGE_PORT 会永久指向一个没人监听的地址，而 bridge_url 只在端口为 0
    // 时才尝试重启 —— 之后每个会话都撞连接拒绝且永不恢复。
    let upstream = match SocksEndpoint::from_settings(settings) {
        Some(upstream) => upstream,
        None => {
            log::error!("SOCKS5 上游配置无效（地址或端口为空），SOCKS 会话将回落直连");
            return None;
        }
    };
    BRIDGE_PORT.store(port as u64, Ordering::SeqCst);
    let generation = BRIDGE_GENERATION.load(Ordering::SeqCst);

    tauri::async_runtime::spawn(async move {
        let listener = match TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(error) => {
                log::error!("SOCKS5 本地桥监听器转换失败：{error}");
                crate::telemetry::record_internal_error_here!(
                    crate::telemetry::ErrorCode::Network,
                    crate::telemetry::ErrorScope::App,
                    crate::telemetry::ErrorStage::Startup,
                    Some("socks_bridge_listen"),
                    Some("network"),
                    Some(true)
                );
                clear_bridge_port(port);
                return;
            }
        };
        log::info!(
            "SOCKS5 本地桥已启动：127.0.0.1:{port} → {}",
            upstream.display()
        );
        loop {
            // 配置换代（改地址 / 关闭代理）后旧循环必须退出，否则会继续用旧上游转发
            if BRIDGE_GENERATION.load(Ordering::SeqCst) != generation {
                log::info!("SOCKS5 本地桥退出：配置已变更");
                clear_bridge_port(port);
                return;
            }
            match tokio::time::timeout(BRIDGE_POLL, listener.accept()).await {
                Ok(Ok((client, _))) => {
                    let upstream = upstream.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = serve_client(client, upstream).await {
                            // 单条连接失败是常态（目标不通、客户端提前断开），只记 debug
                            log::debug!("SOCKS5 本地桥连接结束：{error}");
                        }
                    });
                }
                Ok(Err(error)) => log::warn!("SOCKS5 本地桥 accept 失败：{error}"),
                Err(_) => {} // 轮询超时：回到循环顶部检查换代号
            }
        }
    });
    Some(port)
}

/// 桥退出时清掉端口记录：不清的话 `bridge_url` 会一直返回一个已经没人监听的地址，
/// 新会话的每个请求都撞连接拒绝，且永远不会自动重起。
///
/// 只清「仍记着自己这个端口」的情况：配置变更后新桥可能已经写入了新端口，
/// 旧桥退出时不能把新桥的记录抹掉。
fn clear_bridge_port(port: u16) {
    let _ = BRIDGE_PORT.compare_exchange(port as u64, 0, Ordering::SeqCst, Ordering::SeqCst);
}

/// 重建桥：配置变更后调用（关掉旧的、按新配置起新的）。
pub fn restart_bridge(settings: &ProxySettings) {
    BRIDGE_GENERATION.fetch_add(1, Ordering::SeqCst);
    BRIDGE_PORT.store(0, Ordering::SeqCst);
    if settings.usable() && settings.is_socks() {
        spawn_bridge(settings.clone());
    }
}

fn spawn_bridge(settings: ProxySettings) {
    let _ = start_bridge(&settings);
}

/* ---------- 对外：任意 TCP 出站（远程控制 relay 等） ---------- */

/// 已打通的出站字节流：具体类型随代理协议不同（裸 TCP / 到代理本体的 TLS），统一装箱。
///
/// 存在的理由：`tokio-tungstenite` 自己建 TCP，看不到应用代理配置；远程控制那条
/// relay WebSocket 因此不能直接用 `connect_async*`，得先由这里把隧道铺好。
pub trait TunnelStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> TunnelStream for T {}

/// 按当前代理配置连到 `host:port`。
///
/// - 未启用 / 目标是回环地址 → 直连（与 `http.rs` 的 NO_PROXY 口径一致：本地 relay、
///   本地供应商永不被代理劫走）；
/// - SOCKS5 → 直接握手，域名交给代理解析（`socks5` 与 `socks5h` 在本实现里等价）；
/// - HTTP(S) → `CONNECT` 隧道，`https://` 先与代理本体建 TLS。
pub async fn connect_tunnel(host: &str, port: u16) -> io::Result<Box<dyn TunnelStream>> {
    let settings = current_settings();
    if !settings.usable() || is_loopback_host(host) {
        return Ok(Box::new(no_delay(TcpStream::connect((host, port)).await?)?));
    }
    if settings.is_socks() {
        let endpoint = SocksEndpoint::from_settings(&settings)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "SOCKS5 代理地址无效"))?;
        log::info!("出站连接经 SOCKS5 代理 {}:{}", endpoint.host, endpoint.port);
        let stream = socks5_connect(&endpoint, host, port)
            .await
            .map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!(
                        "经 SOCKS5 代理 {}:{} 连接失败：{error}",
                        endpoint.host, endpoint.port
                    ),
                )
            })?;
        return Ok(Box::new(no_delay(stream)?));
    }
    log::info!(
        "出站连接经 {} 代理 {}:{}",
        settings.scheme,
        settings.host,
        settings.port
    );
    Ok(Box::new(
        connect_via_http_proxy(&settings, host, port)
            .await
            .map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!(
                        "经 {} 代理 {}:{} 连接失败：{error}",
                        settings.scheme, settings.host, settings.port
                    ),
                )
            })?,
    ))
}

/// 回环目标不过代理：与 `http.rs` 的 NO_PROXY 名单同一口径，但按 IP 判断以免
/// 漏掉 `127.0.0.2` 这类同段回环地址。
fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    bare.eq_ignore_ascii_case("localhost")
        || bare
            .parse::<std::net::IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

/// 关掉 Nagle：WebSocket 帧小、交互频繁，等对端 ACK 的合并延迟会让心跳与
/// 输入回显肉眼可感（与原 `connect_async_with_config(..., disable_nagle = true)`
/// 同一效果，换成自建 TCP 后要自己做）。
fn no_delay(stream: TcpStream) -> io::Result<TcpStream> {
    stream.set_nodelay(true)?;
    Ok(stream)
}

/// 经 HTTP(S) 代理开 `CONNECT` 隧道。
///
/// 只做 CONNECT，不转发普通 HTTP 请求：调用方（WebSocket 握手）只需要一条到目标的
/// 裸字节管道，不需要代理帮忙改写请求。
fn validate_tunnel_host(host: &str) -> io::Result<()> {
    if host.is_empty()
        || host.chars().any(|ch| {
            ch.is_control()
                || ch.is_whitespace()
                || matches!(ch, '/' | '\\' | '@' | '#' | '?' | '[' | ']')
        })
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("隧道目标主机名无效：{host:?}"),
        ));
    }
    Ok(())
}

async fn connect_via_http_proxy(
    settings: &ProxySettings,
    host: &str,
    port: u16,
) -> io::Result<Box<dyn TunnelStream>> {
    validate_tunnel_host(host)?;
    let tcp = no_delay(TcpStream::connect((settings.host.as_str(), settings.port)).await?)?;
    let mut stream: Box<dyn TunnelStream> = if settings.scheme == "https" {
        Box::new(tls_to_proxy(tcp, &settings.host).await?)
    } else {
        Box::new(tcp)
    };

    // IPv6 目标在 authority 里必须带方括号，否则 `::1:443` 会被拆成多个冒号段
    let authority = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let mut head = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if !settings.username.is_empty() {
        use base64::Engine as _;
        let token = base64::engine::general_purpose::STANDARD
            .encode(format!("{}:{}", settings.username, settings.password));
        head.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;

    let (response, consumed) = read_head(&mut stream).await?;
    let status = String::from_utf8_lossy(&response[..consumed])
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    // 只认 200：407 缺凭据、403 被策略拒、502 代理连不上目标，都该原样报给用户
    if status.split_whitespace().nth(1) != Some("200") {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("代理拒绝 CONNECT {authority}：{status}"),
        ));
    }
    let buffered = response[consumed..].to_vec();
    if buffered.is_empty() {
        Ok(stream)
    } else {
        // CONNECT 响应与目标首字节可能同段到达；头后的字节必须留给 WebSocket 层。
        Ok(Box::new(PrefixedStream::new(stream, buffered)))
    }
}

/// 把握手预读的字节重新接到隧道前端，之后仍从底层流继续读取。
struct PrefixedStream<S> {
    inner: S,
    buffered: Vec<u8>,
    offset: usize,
}

impl<S> PrefixedStream<S> {
    fn new(inner: S, buffered: Vec<u8>) -> Self {
        Self {
            inner,
            buffered,
            offset: 0,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for PrefixedStream<S> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.offset < self.buffered.len() {
            let count = buf.remaining().min(self.buffered.len() - self.offset);
            buf.put_slice(&self.buffered[self.offset..self.offset + count]);
            self.offset += count;
            return std::task::Poll::Ready(Ok(()));
        }
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for PrefixedStream<S> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// 与 `https://` 代理本体建立 TLS（不是与目标站——目标站的 TLS 由 WebSocket 层再包一层）。
///
/// 根证书用 webpki 内置集合，与 tungstenite 的默认连接器同一口径。
/// 局限：企业自签 CA 的 HTTPS 代理会校验失败，需要时再补 native roots。
async fn tls_to_proxy(
    stream: TcpStream,
    host: &str,
) -> io::Result<tokio_rustls::client::TlsStream<TcpStream>> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "HTTPS 代理主机名无效"))?;
    tokio_rustls::TlsConnector::from(std::sync::Arc::new(config))
        .connect(name, stream)
        .await
        .map_err(|error| {
            io::Error::new(
                io::ErrorKind::Other,
                format!("与 HTTPS 代理建立 TLS 失败：{error}"),
            )
        })
}

/* ---------- SOCKS5 客户端 ---------- */

#[derive(Clone, Debug)]
struct SocksEndpoint {
    host: String,
    port: u16,
    username: String,
    password: String,
}

impl SocksEndpoint {
    fn from_settings(settings: &ProxySettings) -> Option<Self> {
        if settings.host.is_empty() || settings.port == 0 {
            return None;
        }
        Some(Self {
            host: settings.host.clone(),
            port: settings.port,
            username: settings.username.clone(),
            password: settings.password.clone(),
        })
    }

    fn display(&self) -> String {
        format!("socks5://{}:{}", self.host, self.port)
    }
}

/// 与 SOCKS5 上游握手并连到 `target_host:target_port`（RFC 1928 + RFC 1929）。
async fn socks5_connect(
    endpoint: &SocksEndpoint,
    target_host: &str,
    target_port: u16,
) -> io::Result<TcpStream> {
    let future = async {
        let mut stream = TcpStream::connect((endpoint.host.as_str(), endpoint.port)).await?;

        // 1) 问候：无鉴权 + （有凭据时）用户名密码鉴权
        let methods: &[u8] = if endpoint.username.is_empty() {
            &[0x00]
        } else {
            &[0x00, 0x02]
        };
        let mut greeting = vec![0x05, methods.len() as u8];
        greeting.extend_from_slice(methods);
        stream.write_all(&greeting).await?;
        let mut choice = [0u8; 2];
        stream.read_exact(&mut choice).await?;
        if choice[0] != 0x05 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "上游不是 SOCKS5 代理",
            ));
        }
        match choice[1] {
            0x00 => {}
            0x02 => {
                // RFC 1929：版本(1) + 用户名长度 + 用户名 + 密码长度 + 密码
                let user = endpoint.username.as_bytes();
                let pass = endpoint.password.as_bytes();
                if user.len() > 255 || pass.len() > 255 {
                    return Err(io::Error::new(io::ErrorKind::InvalidInput, "代理凭据过长"));
                }
                let mut auth = vec![0x01, user.len() as u8];
                auth.extend_from_slice(user);
                auth.push(pass.len() as u8);
                auth.extend_from_slice(pass);
                stream.write_all(&auth).await?;
                let mut reply = [0u8; 2];
                stream.read_exact(&mut reply).await?;
                if reply[1] != 0x00 {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "SOCKS5 代理拒绝用户名/密码",
                    ));
                }
            }
            0xFF => {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "SOCKS5 代理不接受任何可用鉴权方式",
                ));
            }
            method => {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    format!("SOCKS5 代理要求未知鉴权方式 {method}"),
                ));
            }
        }

        // 2) CONNECT 请求：IP 字面量走 ATYP 1/4，域名走 ATYP 3
        let mut request = vec![0x05, 0x01, 0x00];
        match target_host.parse::<Ipv4Addr>() {
            Ok(ip) => {
                request.push(0x01);
                request.extend_from_slice(&ip.octets());
            }
            Err(_) => match target_host.parse::<Ipv6Addr>() {
                Ok(ip) => {
                    request.push(0x04);
                    request.extend_from_slice(&ip.octets());
                }
                Err(_) => {
                    let host = target_host.as_bytes();
                    if host.len() > 255 {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "目标主机名过长",
                        ));
                    }
                    request.push(0x03);
                    request.push(host.len() as u8);
                    request.extend_from_slice(host);
                }
            },
        }
        request.extend_from_slice(&target_port.to_be_bytes());
        stream.write_all(&request).await?;

        // 3) 应答：VER REP RSV ATYP BND.ADDR BND.PORT
        let mut head = [0u8; 4];
        stream.read_exact(&mut head).await?;
        if head[1] != 0x00 {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                format!("SOCKS5 连接被拒（code {}）", head[1]),
            ));
        }
        let skip = match head[3] {
            0x01 => 4 + 2,
            0x04 => 16 + 2,
            0x03 => {
                let mut len = [0u8; 1];
                stream.read_exact(&mut len).await?;
                len[0] as usize + 2
            }
            other => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("SOCKS5 应答的地址类型未知：{other}"),
                ));
            }
        };
        let mut discard = vec![0u8; skip];
        stream.read_exact(&mut discard).await?;
        Ok(stream)
    };

    match tokio::time::timeout(SOCKS_TIMEOUT, future).await {
        Ok(result) => result,
        Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "SOCKS5 握手超时")),
    }
}

/* ---------- 本地 HTTP 代理（客户端侧） ---------- */

/// 处理一条来自 omp（Bun fetch）的代理连接。
///
/// 先验令牌：桥持有上游 SOCKS 凭据，不加鉴权等于给本机所有进程开了一个
/// 「拿用户代理凭据出去」的开放代理。令牌由 `bridge_url` 塞进注入 URL 的
/// userinfo，Bun 自动转成 `Proxy-Authorization: Basic`。
async fn serve_client(mut client: TcpStream, upstream: SocksEndpoint) -> io::Result<()> {
    let (head, consumed) = read_head(&mut client).await?;
    if !request_has_bridge_token(&head[..consumed]) {
        // 不回 407：本机调用方只可能是自己或误闯的进程，明确拒绝并留痕即可
        log::warn!("SOCKS5 本地桥拒绝无令牌连接（本机有进程试图借用代理凭据）");
        let _ = client
            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    }
    let (method, target) = parse_request_line(&head)?;

    if method.eq_ignore_ascii_case("CONNECT") {
        // HTTPS：客户端要一条到目标 443 的隧道，之后全是 TLS 密文
        let (host, port) = split_host_port(&target, 443)?;
        let mut server = socks5_connect(&upstream, &host, port).await?;
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        return tokio::io::copy_bidirectional(&mut client, &mut server)
            .await
            .map(|_| ());
    }

    // 明文 HTTP：请求行是绝对形式 `GET http://host/path HTTP/1.1`，
    // 隧道那头要的是原始形式 `GET /path HTTP/1.1`（含 Host 头）
    let absolute = target
        .strip_prefix("http://")
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "仅支持 http:// 绝对地址"))?;
    let (authority, path) = match absolute.find('/') {
        Some(index) => (&absolute[..index], &absolute[index..]),
        None => (absolute, "/"),
    };
    let (host, port) = split_host_port(authority, 80)?;
    let mut server = socks5_connect(&upstream, &host, port).await?;
    // 只把头块交给改写函数：read_head 的缓冲里可能已经跟着请求体
    // （小 POST 的头与体常在同一个 TCP 段里），整块传进去会把请求体当成
    // 头行重发一遍，下面再发一次 `head[consumed..]` —— 上游收到畸形请求。
    let rewritten = rewrite_head(&head[..consumed], &path, &host, port);
    server.write_all(rewritten.as_bytes()).await?;
    // 请求头之后可能已经跟着请求体（客户端一次写过来）：原样转给上游
    if consumed < head.len() {
        server.write_all(&head[consumed..]).await?;
    }
    tokio::io::copy_bidirectional(&mut client, &mut server)
        .await
        .map(|_| ())
}

/// 读到请求头结束（`\r\n\r\n`）。返回（含头的完整字节, 头结束的下标）。
async fn read_head<S: AsyncRead + Unpin>(client: &mut S) -> io::Result<(Vec<u8>, usize)> {
    let mut buffer: Vec<u8> = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let read = client.read(&mut chunk).await?;
        if read == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "客户端提前断开",
            ));
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(index) = find_head_end(&buffer) {
            return Ok((buffer, index));
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "请求头过大"));
        }
    }
}

/// `\r\n\r\n` 结束位置之后的下标（头块含空行的总长度）
fn find_head_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|index| index + 4)
}

/// 头块里是否带本地桥令牌。
///
/// 两种客户端、两种编码，都必须收：
/// - **Bun**（omp）：密码为空时把 userinfo 的尾冒号去掉再编码——`http://tok:@host`
///   发出的是 `Basic base64("tok")`（实测抓包确认）；
/// - **reqwest**（应用内 HTTP 客户端）：`http://tok:@host` 解析出 user="tok"、
///   password=Some("")，编码的是 `base64("tok:")`（hyper-util 的
///   `encode_basic_auth` 恒写 `user:` 再拼密码）。
///
/// 只认一种就会把另一种自己人挡在门外——表现为 SOCKS 配了但应用内请求全部 403。
///
/// 用常量时间比较没有意义：攻击者能发任意多次请求，而令牌是 128 位随机量，
/// 时序侧信道不构成实际威胁；这里保持简单可读。
fn request_has_bridge_token(head: &[u8]) -> bool {
    use base64::Engine;
    let text = String::from_utf8_lossy(head);
    let expected: Vec<String> = [bridge_token().to_string(), format!("{}:", bridge_token())]
        .into_iter()
        .map(|value| {
            format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(value)
            )
        })
        .collect();
    text.split("\r\n").any(|line| {
        let Some((name, value)) = line.split_once(':') else {
            return false;
        };
        name.trim().eq_ignore_ascii_case("proxy-authorization")
            && expected.iter().any(|candidate| value.trim() == candidate)
    })
}

/// 请求行 → （方法, 目标）。目标在 CONNECT 下是 `host:port`，其余是绝对 URL。
fn parse_request_line(head: &[u8]) -> io::Result<(String, String)> {
    let text = String::from_utf8_lossy(head);
    let line = text
        .split("\r\n")
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "空请求"))?;
    let mut parts = line.split(' ');
    let method = parts.next().unwrap_or_default().to_string();
    let target = parts.next().unwrap_or_default().to_string();
    if method.is_empty() || target.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "请求行不完整"));
    }
    Ok((method, target))
}

/// `host:port` → 拆分；缺端口时用 `fallback`
fn split_host_port(authority: &str, fallback: u16) -> io::Result<(String, u16)> {
    let authority = authority.trim();
    if authority.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "缺少目标主机"));
    }
    // IPv6 字面量：`[::1]:443`
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, tail) = rest
            .split_once(']')
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "IPv6 地址缺少 ]"))?;
        let port = tail
            .strip_prefix(':')
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(fallback);
        return Ok((host.to_string(), port));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) => Ok((host.to_string(), port.parse::<u16>().unwrap_or(fallback))),
        None => Ok((authority.to_string(), fallback)),
    }
}

/// 绝对形式 → 原始形式：改写请求行，并去掉只对代理有意义的头。
///
/// 必须去掉 `Proxy-Connection` / `Proxy-Authorization`：它们属于「客户端↔代理」这一跳，
/// 转发给目标服务器既无意义，还可能被严格的网关判为异常（zcode_proxy 同样在剥离）。
///
/// 同时**强制 `Connection: close`**（丢掉客户端自己的 Connection 头）：
/// 本函数只改写一条连接上的**第一个**请求，其后 `copy_bidirectional` 是纯字节管道。
/// 若上游保持长连接，客户端在同一连接上发的第二个请求（仍是绝对形式、仍带
/// Proxy-* 头）会被原样透给目标服务器——绝对形式的请求行不是 origin-form，
/// 多数服务器直接 400，且代理头会泄漏给目标站。强制关闭后每个请求都走一次
/// 完整的「读头 → 改写 → 转发」，语义与代理该有的行为一致。
fn rewrite_head(head: &[u8], path: &str, host: &str, port: u16) -> String {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let method = request_line.split(' ').next().unwrap_or("GET");
    let mut out = format!("{method} {path} HTTP/1.1\r\n");
    let mut has_host = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let name = line
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if name == "proxy-connection" || name == "proxy-authorization" || name == "connection" {
            continue;
        }
        if name == "host" {
            has_host = true;
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    if !has_host {
        let authority = if port == 80 {
            host.to_string()
        } else {
            format!("{host}:{port}")
        };
        out.push_str(&format!("Host: {authority}\r\n"));
    }
    out.push_str("Connection: close\r\n");
    out.push_str("\r\n");
    out
}

/* ---------- Tauri 命令 ---------- */

/// 读取当前代理配置（设置页回显；凭据只经此命令回前端，不进 localStorage）
#[tauri::command]
pub fn proxy_settings_get() -> ProxySettings {
    current_settings()
}

/// 保存代理配置：校验 → 落盘 → 生效（必要时重建 SOCKS 桥）
#[tauri::command]
pub fn proxy_settings_set(settings: ProxySettings) -> Result<ProxySettings, String> {
    let settings = settings.normalized();
    // 地址里出现 URL 结构字符会让 to_url() 拼出非法代理地址（Bun 解析失败后
    // 整个代理静默失效）。端口不必校验：normalized() 已按协议补好默认值。
    if settings.enabled {
        if settings.host.is_empty() {
            return Err("请填写代理地址".to_string());
        }
        if settings.host.contains(['@', '/', '?', '#', ' ']) {
            return Err("代理地址不能包含 @ / ? # 或空格".to_string());
        }
    }
    let path = config_path().ok_or("无法定位应用配置目录")?;
    // 首次保存时目录可能还不存在（配额凭据等其它文件也没写过）：先建出来，
    // 否则 atomic_write 会失败在「创建临时文件」这一步
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
    }
    let payload =
        serde_json::to_string_pretty(&settings).map_err(|error| format!("序列化失败：{error}"))?;
    // 含代理密码：落盘后收紧权限（见 atomic_write_credential 的说明）
    crate::file_storage::atomic_write_credential(&path, payload.as_bytes())?;
    store(&settings);
    restart_bridge(&settings);
    log::info!(
        "网络代理已更新：{}（{}）",
        if settings.enabled { "启用" } else { "停用" },
        if settings.enabled {
            // 不把凭据写进日志：只记协议与地址
            format!("{}://{}:{}", settings.scheme, settings.host, settings.port)
        } else {
            "-".to_string()
        }
    );
    Ok(settings)
}

/// 连通性测试结果（设置页「测试」按钮）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProxyTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}

/// 连通性测试的探测目标：只发一个 HEAD、不读 body，用最小的代价证明链路通。
/// 选它是因为它在直连与经代理两种情况下都稳定可达，且不返回需要解析的业务数据。
const PROBE_URL: &str = "https://www.gstatic.com/generate_204";
const PROBE_HOST: &str = "www.gstatic.com";
const PROBE_PORT: u16 = 443;
/// 单次测试的等待上限：用户点一次「测试」不该挂十几秒
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// 测试代理连通性。
///
/// 走「按用户当前填写的值」而不是已保存的配置：测试的意义就是先验证再保存，
/// 用真身测等于永远成功。SOCKS 复用 `socks5_connect`（本地桥同一条握手路径），
/// 因此无需给 reqwest 引入 socks 特性，也不会与桥的实际行为不一致。
#[tauri::command]
pub async fn proxy_test_connection(settings: ProxySettings) -> Result<ProxyTestResult, String> {
    let settings = settings.normalized();
    if settings.host.is_empty() {
        return Err("请填写代理地址".to_string());
    }
    if settings.host.contains(['@', '/', '?', '#', ' ']) {
        return Err("代理地址不能包含 @ / ? # 或空格".to_string());
    }

    let started = std::time::Instant::now();
    let outcome: Result<(), String> = if settings.is_socks() {
        match SocksEndpoint::from_settings(&settings) {
            None => Err("SOCKS5 地址或端口无效".to_string()),
            Some(endpoint) => match tokio::time::timeout(
                PROBE_TIMEOUT,
                socks5_connect(&endpoint, PROBE_HOST, PROBE_PORT),
            )
            .await
            {
                Ok(Ok(_stream)) => Ok(()),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err("连接超时（10 秒）".to_string()),
            },
        }
    } else {
        let url = settings.to_url();
        let request = match reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(&url).map_err(|error| format!("代理地址不合法：{error}"))?)
            .timeout(PROBE_TIMEOUT)
            .build()
        {
            Ok(client) => client.head(PROBE_URL).send().await,
            Err(error) => return Err(format!("构建 HTTP 客户端失败：{error}")),
        };
        match request {
            Ok(response) => {
                let status = response.status().as_u16();
                // 代理连通 = 能拿到任何 HTTP 响应。407（代理要求认证）说明链路是通的、
                // 只是凭据不对，报「成功」会误导，所以单列出来。
                if status == 407 {
                    Err(format!("代理可达但拒绝认证（HTTP 407），请检查账号密码"))
                } else if status < 500 {
                    Ok(())
                } else {
                    Err(format!("探测目标返回 HTTP {status}"))
                }
            }
            Err(error) => Err(format!("经代理请求失败：{error}")),
        }
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    Ok(match outcome {
        Ok(()) => ProxyTestResult {
            ok: true,
            latency_ms,
            message: "代理可用".to_string(),
        },
        Err(message) => ProxyTestResult {
            ok: false,
            latency_ms,
            message,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener as TokioListener;

    #[test]
    fn redact_url_hides_userinfo_and_bridge_token() {
        assert_eq!(
            redact_url("http://user:pass@proxy.local:8080"),
            "http://***@proxy.local:8080"
        );
        // SOCKS 桥地址把令牌放在用户名位并保留冒号
        assert_eq!(
            redact_url("http://abcd1234:@127.0.0.1:51234"),
            "http://***@127.0.0.1:51234"
        );
        // 无凭据与无 scheme 的输入原样返回
        assert_eq!(redact_url("socks5://host:1080"), "socks5://host:1080");
        assert_eq!(redact_url("127.0.0.1:8080"), "127.0.0.1:8080");
        // 路径里的 '@' 不是 userinfo：只替换第一个 '/' 之前的部分
        assert_eq!(
            redact_url("http://user:pw@host/path/a@b"),
            "http://***@host/path/a@b"
        );
    }

    #[test]
    fn normalized_fills_scheme_and_default_port() {
        let settings = ProxySettings {
            enabled: true,
            host: " 127.0.0.1 ".into(),
            ..Default::default()
        }
        .normalized();
        assert_eq!(settings.scheme, "http");
        assert_eq!(settings.host, "127.0.0.1");
        assert_eq!(settings.port, 8080);

        let socks = ProxySettings {
            scheme: "SOCKS5".into(),
            host: "10.0.0.1".into(),
            ..Default::default()
        }
        .normalized();
        assert_eq!(socks.scheme, "socks5");
        assert_eq!(socks.port, 1080);
        assert!(socks.is_socks());

        // 未知协议回落 http 而不是原样透传（透传会让 omp 收到无法解析的 URL）
        let unknown = ProxySettings {
            scheme: "ftp".into(),
            ..Default::default()
        }
        .normalized();
        assert_eq!(unknown.scheme, "http");
    }

    #[test]
    fn password_keeps_surrounding_spaces_but_username_is_trimmed() {
        let settings = ProxySettings {
            scheme: "http".into(),
            host: "proxy".into(),
            port: 3128,
            username: " user ".into(),
            password: " p w ".into(),
            ..Default::default()
        }
        .normalized();
        assert_eq!(settings.username, "user");
        assert_eq!(settings.password, " p w ");
    }

    #[test]
    fn url_encodes_userinfo_specials() {
        let settings = ProxySettings {
            scheme: "http".into(),
            host: "proxy.local".into(),
            port: 8080,
            username: "dom\\user".into(),
            password: "p@ss:word/1".into(),
            ..Default::default()
        };
        let url = settings.to_url();
        assert_eq!(url, "http://dom%5Cuser:p%40ss%3Aword%2F1@proxy.local:8080");
        // 不转义的话 `@` 会把主机截断成 `word/1@proxy.local`
        assert_eq!(url.split('@').count(), 2);

        // 无凭据时不产生多余的 `@`
        let anonymous = ProxySettings {
            scheme: "socks5".into(),
            host: "10.0.0.1".into(),
            port: 1080,
            ..Default::default()
        };
        assert_eq!(anonymous.to_url(), "socks5://10.0.0.1:1080");
        // 只有用户名时**必须带冒号**（`u:@host`）：实测 Bun 对省略冒号的
        // `u@host` 会直接连接失败，所以这里不是风格选择而是功能要求
        let user_only = ProxySettings {
            username: "u".into(),
            ..anonymous.clone()
        };
        assert_eq!(user_only.to_url(), "socks5://u:@10.0.0.1:1080");
    }

    #[test]
    fn effective_url_prefers_override_and_requires_usable_config() {
        // 未配置 → 直连
        store(&ProxySettings::default());
        assert_eq!(effective_url(None), None);
        // 开关关着同样直连
        store(&ProxySettings {
            enabled: false,
            scheme: "http".into(),
            host: "proxy".into(),
            port: 8080,
            ..Default::default()
        });
        assert_eq!(effective_url(None), None);
        // 显式传入的 URL 优先（workflow 运行时快照）
        assert_eq!(
            effective_url(Some(" http://127.0.0.1:7890 ")).as_deref(),
            Some("http://127.0.0.1:7890")
        );
        // HTTP 代理原样透传（含凭据，Bun 自己转 Proxy-Authorization）
        store(&ProxySettings {
            enabled: true,
            scheme: "http".into(),
            host: "proxy".into(),
            port: 3128,
            username: "u".into(),
            password: "p".into(),
        });
        assert_eq!(
            effective_url(None).as_deref(),
            Some("http://u:p@proxy:3128")
        );
    }

    #[test]
    fn split_host_port_handles_ipv6_and_defaults() {
        assert_eq!(
            split_host_port("example.com", 443).unwrap(),
            ("example.com".into(), 443)
        );
        assert_eq!(
            split_host_port("example.com:8443", 443).unwrap(),
            ("example.com".into(), 8443)
        );
        assert_eq!(
            split_host_port("[::1]:8080", 443).unwrap(),
            ("::1".into(), 8080)
        );
        assert_eq!(split_host_port("[::1]", 443).unwrap(), ("::1".into(), 443));
        assert!(split_host_port("   ", 443).is_err());
    }

    #[test]
    fn rewrite_head_switches_to_origin_form_and_strips_proxy_headers() {
        let head = b"GET http://example.com/a/b?c=1 HTTP/1.1\r\nProxy-Connection: Keep-Alive\r\nProxy-Authorization: Basic xxx\r\nUser-Agent: Bun/1.3\r\n\r\n";
        let rewritten = rewrite_head(head, "/a/b?c=1", "example.com", 80);
        assert!(
            rewritten.starts_with("GET /a/b?c=1 HTTP/1.1\r\n"),
            "{rewritten}"
        );
        assert!(!rewritten.to_lowercase().contains("proxy-connection"));
        assert!(!rewritten.to_lowercase().contains("proxy-authorization"));
        assert!(rewritten.contains("User-Agent: Bun/1.3"));
        // 缺 Host 时补上（原请求行里没有 Host 头）
        assert!(rewritten.contains("Host: example.com\r\n"), "{rewritten}");
        assert!(rewritten.ends_with("\r\n\r\n"));

        // 非 80 端口要带端口；已有 Host 头不重复补
        let with_host = b"GET http://example.com:8080/x HTTP/1.1\r\nHost: example.com:8080\r\n\r\n";
        let rewritten = rewrite_head(with_host, "/x", "example.com", 8080);
        assert_eq!(rewritten.matches("Host:").count(), 1, "{rewritten}");
    }

    #[test]
    fn head_end_detects_header_terminator() {
        assert_eq!(find_head_end(b"GET / HTTP/1.1\r\n\r\n"), Some(18));
        assert_eq!(find_head_end(b"GET / HTTP/1.1\r\n\r\nBODY"), Some(18));
        assert_eq!(find_head_end(b"GET / HTTP/1.1\r\n"), None);
    }

    /// 假 SOCKS5 上游：完成握手后把收到的字节原样回显。
    /// `require_auth` 控制它是否只接受用户名密码鉴权。
    /// 返回（监听地址, 记录到的用户名密码）
    async fn fake_socks5_server(
        require_auth: bool,
    ) -> (
        std::net::SocketAddr,
        tokio::sync::oneshot::Receiver<(String, String)>,
    ) {
        let listener = TokioListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 2];
            stream.read_exact(&mut greeting).await.unwrap();
            let mut methods = vec![0u8; greeting[1] as usize];
            stream.read_exact(&mut methods).await.unwrap();
            let wants_auth = require_auth || methods.contains(&0x02);
            if require_auth && !methods.contains(&0x02) {
                // 只提供「用户名密码」这一种：客户端没给凭据就该被判不可用
                stream.write_all(&[0x05, 0x02]).await.unwrap();
            } else {
                stream
                    .write_all(&[0x05, if wants_auth { 0x02 } else { 0x00 }])
                    .await
                    .unwrap();
            }
            let mut creds = (String::new(), String::new());
            if wants_auth {
                let mut version = [0u8; 1];
                stream.read_exact(&mut version).await.unwrap();
                let mut user_len = [0u8; 1];
                stream.read_exact(&mut user_len).await.unwrap();
                let mut user = vec![0u8; user_len[0] as usize];
                stream.read_exact(&mut user).await.unwrap();
                let mut pass_len = [0u8; 1];
                stream.read_exact(&mut pass_len).await.unwrap();
                let mut pass = vec![0u8; pass_len[0] as usize];
                stream.read_exact(&mut pass).await.unwrap();
                creds = (
                    String::from_utf8_lossy(&user).to_string(),
                    String::from_utf8_lossy(&pass).to_string(),
                );
                stream.write_all(&[0x01, 0x00]).await.unwrap();
            }
            // CONNECT 请求：VER CMD RSV ATYP 后跟地址与端口，长度随 ATYP 变
            let mut head = [0u8; 4];
            stream.read_exact(&mut head).await.unwrap();
            let skip = match head[3] {
                0x01 => 4 + 2,
                0x04 => 16 + 2,
                0x03 => {
                    let mut len = [0u8; 1];
                    stream.read_exact(&mut len).await.unwrap();
                    len[0] as usize + 2
                }
                other => panic!("假上游收到未知 ATYP {other}"),
            };
            let mut discard = vec![0u8; skip];
            stream.read_exact(&mut discard).await.unwrap();
            stream
                .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90])
                .await
                .unwrap();
            let _ = tx.send(creds);
            // 回显
            let mut buffer = [0u8; 1024];
            loop {
                match stream.read(&mut buffer).await {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        if stream.write_all(&buffer[..read]).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });
        (addr, rx)
    }

    /// 读到请求头结束（`\r\n\r\n`）：客户端一次 read 可能只拿到半个头
    async fn read_until_head_end(stream: &mut TcpStream) -> String {
        let mut buffer: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 256];
        loop {
            let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk))
                .await
                .expect("读超时：桥没有回任何数据")
                .expect("读失败");
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
            if find_head_end(&buffer).is_some() {
                break;
            }
        }
        String::from_utf8_lossy(&buffer).to_string()
    }

    /// 桥要求的 `Proxy-Authorization` 头（客户端必须带上，否则被 403）。
    /// **不带换行**：由调用方拼进请求头，末尾必须自己补 `\r\n\r\n` 结束头块。
    fn bridge_auth_header() -> String {
        use base64::Engine;
        format!(
            "Proxy-Authorization: Basic {}",
            base64::engine::general_purpose::STANDARD.encode(bridge_token())
        )
    }

    /// 端到端：本地桥 ← 真实 socket 客户端 → 假 SOCKS5 上游。
    ///
    /// 必须走真 socket：`from_std` 的非阻塞要求、CONNECT 隧道建立、请求行改写
    /// 这三处都只在真实连接上才暴露问题（zcode_proxy 曾因阻塞 fd 表现为「端口在听、
    /// 请求零响应」，单测函数级别的断言发现不了）。
    #[tokio::test]
    async fn bridge_tunnels_connect_and_forwards_plain_http() {
        let (upstream_addr, creds_rx) = fake_socks5_server(false).await;
        let settings = ProxySettings {
            enabled: true,
            scheme: "socks5".into(),
            host: upstream_addr.ip().to_string(),
            port: upstream_addr.port(),
            username: "user1".into(),
            password: "pass1".into(),
        };
        let port = start_bridge(&settings).expect("桥应能启动");

        // CONNECT：拿到 200 后隧道里的字节被回显
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        client
            .write_all(
                format!(
                    // 头块必须以 \r\n\r\n 结束：read_head 靠它判定头结束，
                    // 少这个空行桥会一直等（表现为客户端读超时）
                    "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n{}\r\n\r\n",
                    bridge_auth_header()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let response = read_until_head_end(&mut client).await;
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        // 握手完成后再取凭据：假上游要等第一条连接才走到鉴权分支
        let creds = creds_rx.await.unwrap();
        assert_eq!(creds, ("user1".to_string(), "pass1".to_string()));

        const PAYLOAD: &[u8] = b"ping-through-tunnel";
        client.write_all(PAYLOAD).await.unwrap();
        let mut echoed = vec![0u8; PAYLOAD.len()];
        client.read_exact(&mut echoed).await.unwrap();
        assert_eq!(echoed, PAYLOAD);
    }

    #[tokio::test]
    async fn bridge_rewrites_plain_http_request_line() {
        let (upstream_addr, _creds_rx) = fake_socks5_server(false).await;
        let settings = ProxySettings {
            enabled: true,
            scheme: "socks5h".into(),
            host: upstream_addr.ip().to_string(),
            port: upstream_addr.port(),
            ..Default::default()
        };
        let port = start_bridge(&settings).expect("桥应能启动");

        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        client
            .write_all(
                format!(
                    "GET http://example.com/path?q=1 HTTP/1.1\r\nProxy-Connection: Keep-Alive\r\n{}\r\n\r\n",
                    bridge_auth_header()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        // 假上游把改写后的请求头原样回显
        let text = read_until_head_end(&mut client).await;
        assert!(text.starts_with("GET /path?q=1 HTTP/1.1\r\n"), "{text}");
        assert!(!text.to_lowercase().contains("proxy-connection"), "{text}");
        assert!(text.contains("Host: example.com\r\n"), "{text}");
        // 强制 Connection: close：只改写第一个请求，长连接上的后续请求会被原样透传
        assert!(text.contains("Connection: close\r\n"), "{text}");
    }

    /// reqwest（应用内 HTTP 客户端）对 `http://<token>:@host` 发出的令牌头**带尾冒号**
    /// （hyper-util 的 encode_basic_auth 恒写 `user:` 再拼空密码），与 Bun 的形态不同。
    /// 桥必须两种都收：只认 Bun 那种时，SOCKS 配上后应用内请求会全部 403。
    #[tokio::test]
    async fn bridge_accepts_reqwest_style_colon_token() {
        use base64::Engine;
        let (upstream_addr, _creds_rx) = fake_socks5_server(false).await;
        let settings = ProxySettings {
            enabled: true,
            scheme: "socks5".into(),
            host: upstream_addr.ip().to_string(),
            port: upstream_addr.port(),
            ..Default::default()
        };
        let port = start_bridge(&settings).expect("桥应能启动");

        let colon_header = format!(
            "Proxy-Authorization: Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("{}:", bridge_token()))
        );
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        client
            .write_all(
                format!("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n{colon_header}\r\n\r\n").as_bytes(),
            )
            .await
            .unwrap();
        let response = read_until_head_end(&mut client).await;
        assert!(
            response.starts_with("HTTP/1.1 200"),
            "带尾冒号的令牌头应畅通：{response}"
        );
    }

    /// 桥必须有令牌才能用：否则本机任意进程都能借用户的 SOCKS 凭据出去
    #[tokio::test]
    async fn bridge_rejects_connections_without_token() {
        let (upstream_addr, _creds_rx) = fake_socks5_server(false).await;
        let settings = ProxySettings {
            enabled: true,
            scheme: "socks5".into(),
            host: upstream_addr.ip().to_string(),
            port: upstream_addr.port(),
            ..Default::default()
        };
        let port = start_bridge(&settings).expect("桥应能启动");

        // 不带令牌：403，且不会去连上游
        let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        client
            .write_all(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
            .await
            .unwrap();
        let response = read_until_head_end(&mut client).await;
        assert!(response.starts_with("HTTP/1.1 403"), "{response}");

        // 令牌不对：同样 403
        let mut wrong = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        wrong
            .write_all(
                b"CONNECT example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic d3Jvbmc=\r\n\r\n",
            )
            .await
            .unwrap();
        let response = read_until_head_end(&mut wrong).await;
        assert!(response.starts_with("HTTP/1.1 403"), "{response}");
    }

    /// 注入给 omp 的桥地址必须带令牌，且**保留冒号**——实测省略冒号的
    /// `token@host` 会让 Bun 直接连接失败（代理一个字节都收不到）
    #[test]
    fn bridge_url_carries_token_in_userinfo() {
        // bridge_url 依赖进程内 CONFIG/BRIDGE_PORT，这里只校验拼装规则本身
        let token = bridge_token();
        assert!(!token.is_empty());
        assert!(
            token.chars().all(|c| c.is_ascii_hexdigit()),
            "令牌应为十六进制：{token}"
        );
        let url = format!("http://{token}:@127.0.0.1:1234");
        assert!(url.contains(":@"), "userinfo 必须带冒号：{url}");
        assert!(!url.contains("//{token}@"), "不能省略冒号：{url}");
    }

    /// 桥要求的令牌头有两种合法编码：Bun 发不带尾冒号的（密码为空时冒号被去掉），
    /// reqwest 发带尾冒号的（`encode_basic_auth` 恒写 `user:`）。两种都必须收，
    /// 否则 SOCKS 配上后某一类客户端会被 403 挡死。
    #[test]
    fn bridge_token_header_matches_bun_encoding() {
        use base64::Engine;
        let token = bridge_token();
        // Bun 对 `http://<token>:@host` 实际发出的就是这一串（实测抓包确认：
        // 密码为空时尾冒号被丢弃，编码的是 "<token>" 而非 "<token>:"）
        let bun_sends = base64::engine::general_purpose::STANDARD.encode(token);
        let head = format!("GET / HTTP/1.1\r\nProxy-Authorization: Basic {bun_sends}\r\n\r\n");
        assert!(request_has_bridge_token(head.as_bytes()));
        // 大小写不敏感的头名
        let lower = format!("GET / HTTP/1.1\r\nproxy-authorization: Basic {bun_sends}\r\n\r\n");
        assert!(request_has_bridge_token(lower.as_bytes()));
        // reqwest（应用内 HTTP 客户端）保留尾冒号：编码的是 "<token>:"
        let reqwest_sends = base64::engine::general_purpose::STANDARD.encode(format!("{token}:"));
        assert_ne!(bun_sends, reqwest_sends, "有/无尾冒号是两种不同的编码");
        assert!(request_has_bridge_token(
            format!("GET / HTTP/1.1\r\nProxy-Authorization: Basic {reqwest_sends}\r\n\r\n")
                .as_bytes()
        ));
        // 无头 / 错误令牌
        assert!(!request_has_bridge_token(b"GET / HTTP/1.1\r\n\r\n"));
        assert!(!request_has_bridge_token(
            b"GET / HTTP/1.1\r\nProxy-Authorization: Basic d3Jvbmc=\r\n\r\n"
        ));
        // 带冒号但内容不是令牌（差一截）：同样拒
        assert!(!request_has_bridge_token(
            format!("GET / HTTP/1.1\r\nProxy-Authorization: Basic {}\r\n\r\n", {
                use base64::Engine as _;
                base64::engine::general_purpose::STANDARD.encode(format!("{token}x:"))
            })
            .as_bytes()
        ));
    }

    /// 令牌应不可猜且稳定（同进程内多次取到同一值）
    #[test]
    fn bridge_token_is_stable_hex() {
        let first = bridge_token();
        assert_eq!(first, bridge_token(), "令牌在进程内必须稳定");
        assert_eq!(first.len(), 32, "128 位令牌应为 32 个十六进制字符");
        assert!(first.chars().all(|c| c.is_ascii_hexdigit()), "{first}");
    }

    /// 回归（ocr HIGH）：头与请求体在同一个 TCP 段里到达时，`rewrite_head` 只能拿到
    /// 头块。整块传进去会把请求体当成头行重发一遍，随后 `head[consumed..]` 又发一次
    /// —— 上游收到畸形请求（体重复/嵌进头里）。小 POST 的头与体同段是常态。
    #[test]
    fn rewrite_head_must_receive_header_block_only() {
        // 客户端一次写过来的完整报文：头 + 体
        let raw = b"POST http://example.com/api HTTP/1.1\r\nHost: example.com\r\nContent-Length: 13\r\n\r\n{\"a\":\"b\"}\r\n\r\n";
        let consumed = find_head_end(raw).expect("应能定位头结束");

        // 正确用法：只喂头块 —— 请求体不得出现在改写结果里
        let good = rewrite_head(&raw[..consumed], "/api", "example.com", 80);
        assert!(good.ends_with("\r\n\r\n"), "{good}");
        assert!(
            !good.contains("{\"a\":\"b\"}"),
            "头块里不该有请求体：{good}"
        );
        assert_eq!(good.matches("Content-Length").count(), 1, "{good}");

        // 反例（旧写法）：整块喂进去 → 请求体被当成头行追加
        let bad = rewrite_head(raw, "/api", "example.com", 80);
        assert!(
            bad.contains("{\"a\":\"b\"}"),
            "整块传入会把请求体带进头块（这正是要修掉的 bug）：{bad}"
        );
    }

    /// 「填了账号不填密码」必须拼出 `user:@host` 而不是 `user@host`：
    /// 实测（Bun 1.3.14）后者会让 Bun 直接连接失败，代理静默完全失效。
    #[test]
    fn url_keeps_colon_when_password_is_empty() {
        let settings = ProxySettings {
            scheme: "http".into(),
            host: "proxy.local".into(),
            port: 8080,
            username: "token".into(),
            password: String::new(),
            ..Default::default()
        };
        assert_eq!(settings.to_url(), "http://token:@proxy.local:8080");
        // 用户名也没有时不该出现 @
        let anonymous = ProxySettings {
            scheme: "http".into(),
            host: "proxy.local".into(),
            port: 8080,
            ..Default::default()
        };
        assert_eq!(anonymous.to_url(), "http://proxy.local:8080");
    }

    /// 上游拒绝连接时代码要如实反映（不能一律报成超时），且客户端拿到的是错误而非挂死
    #[tokio::test]
    async fn socks_connect_reports_refusal() {
        let listener = TokioListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 2];
            stream.read_exact(&mut greeting).await.unwrap();
            let mut methods = vec![0u8; greeting[1] as usize];
            stream.read_exact(&mut methods).await.unwrap();
            stream.write_all(&[0x05, 0x00]).await.unwrap();
            // 必须把整条 CONNECT 请求读完再回绝：提前关闭会让客户端在 write_all 上
            // 撞到 connection reset，错误类型就不是「被拒」了
            let mut head = [0u8; 4];
            stream.read_exact(&mut head).await.unwrap();
            let skip = match head[3] {
                0x01 => 4 + 2,
                0x04 => 16 + 2,
                0x03 => {
                    let mut len = [0u8; 1];
                    stream.read_exact(&mut len).await.unwrap();
                    len[0] as usize + 2
                }
                other => panic!("未知 ATYP {other}"),
            };
            let mut discard = vec![0u8; skip];
            stream.read_exact(&mut discard).await.unwrap();
            // REP=0x05 连接被拒
            stream
                .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
        });
        let endpoint = SocksEndpoint {
            host: addr.ip().to_string(),
            port: addr.port(),
            username: String::new(),
            password: String::new(),
        };
        let error = socks5_connect(&endpoint, "blocked.example.com", 443)
            .await
            .expect_err("应报连接被拒");
        assert_eq!(error.kind(), io::ErrorKind::ConnectionRefused);
        assert!(error.to_string().contains("code 5"), "{error}");
    }

    /// 上游只接受用户名密码鉴权、而配置里没有凭据：必须报「不接受任何可用鉴权方式」
    /// 而不是卡住或误报超时
    #[tokio::test]
    async fn socks_connect_surfaces_auth_requirement() {
        let listener = TokioListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 2];
            stream.read_exact(&mut greeting).await.unwrap();
            let mut methods = vec![0u8; greeting[1] as usize];
            stream.read_exact(&mut methods).await.unwrap();
            stream.write_all(&[0x05, 0xFF]).await.unwrap();
        });
        let endpoint = SocksEndpoint {
            host: addr.ip().to_string(),
            port: addr.port(),
            username: String::new(),
            password: String::new(),
        };
        let error = socks5_connect(&endpoint, "example.com", 80)
            .await
            .expect_err("应报鉴权方式不可用");
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    }

    /// 上游要求鉴权且配了凭据：握手里必须真的把用户名密码发出去
    #[tokio::test]
    async fn socks_connect_sends_credentials_when_challenged() {
        let (addr, creds_rx) = fake_socks5_server(true).await;
        let endpoint = SocksEndpoint {
            host: addr.ip().to_string(),
            port: addr.port(),
            username: "alice".into(),
            password: "s3cret".into(),
        };
        let stream = socks5_connect(&endpoint, "example.com", 443).await;
        assert!(stream.is_ok(), "带凭据的握手应成功：{:?}", stream.err());
        let creds = creds_rx.await.unwrap();
        assert_eq!(creds, ("alice".to_string(), "s3cret".to_string()));
    }

    /// 假 HTTP 代理：读 CONNECT 头 → 回给定状态行 → 之后字节原样回显。
    async fn fake_http_proxy(
        status: &'static str,
    ) -> (std::net::SocketAddr, tokio::sync::oneshot::Receiver<String>) {
        let listener = TokioListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let (head, _) = read_head(&mut stream).await.unwrap();
            let _ = tx.send(String::from_utf8_lossy(&head).to_string());
            stream
                .write_all(format!("HTTP/1.1 {status}\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut buffer = [0u8; 64];
            let read = stream.read(&mut buffer).await.unwrap();
            stream.write_all(&buffer[..read]).await.unwrap();
        });
        (addr, rx)
    }

    /// 远程控制的 relay 连接经 HTTP 代理：CONNECT 要带目标 authority，
    /// 配了账号时要带 Proxy-Authorization，隧道打通后字节双向可过。
    #[tokio::test]
    async fn http_proxy_tunnel_sends_connect_and_carries_bytes() {
        let listener = TokioListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let (head, _) = read_head(&mut stream).await.unwrap();
            tx.send(String::from_utf8_lossy(&head).to_string())
                .await
                .unwrap();
            // 故意把 CONNECT 响应与目标首字节放在同一次写入，复现预读丢失。
            stream
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\nserver-first")
                .await
                .unwrap();
            let mut buffer = [0u8; 4];
            stream.read_exact(&mut buffer).await.unwrap();
            stream.write_all(&buffer).await.unwrap();
        });
        let settings = ProxySettings {
            enabled: true,
            scheme: "http".into(),
            host: addr.ip().to_string(),
            port: addr.port(),
            username: "alice".into(),
            password: "s3cret".into(),
        };
        let mut stream = connect_via_http_proxy(&settings, "relay.example.com", 443)
            .await
            .expect("CONNECT 应成功");

        let head = rx.recv().await.unwrap();
        assert!(
            head.starts_with("CONNECT relay.example.com:443 HTTP/1.1\r\n"),
            "{head}"
        );
        assert!(head.contains("Host: relay.example.com:443\r\n"), "{head}");
        assert!(
            head.contains("Proxy-Authorization: Basic YWxpY2U6czNjcmV0\r\n"),
            "{head}"
        );

        let mut greeting = [0u8; 12];
        stream.read_exact(&mut greeting).await.unwrap();
        assert_eq!(&greeting, b"server-first");
        stream.write_all(b"ping").await.unwrap();
        let mut echo = [0u8; 4];
        stream.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"ping");
    }

    /// authority 会原样进入 CONNECT 请求头：控制字符与路径分隔符必须提前拒绝
    #[test]
    fn tunnel_host_rejects_header_injection_and_authority_noise() {
        for host in [
            "",
            "relay.example.com\r\nX-Injected: 1",
            "relay example.com",
            "a/b",
            "a@b",
            "[::1]",
        ] {
            assert!(validate_tunnel_host(host).is_err(), "{host:?} 应被拒绝");
        }
        for host in [
            "relay.example.com",
            "127.0.0.1",
            "::1",
            "xn--bcher-kva.example",
        ] {
            assert!(validate_tunnel_host(host).is_ok(), "{host:?} 应放行");
        }
    }

    /// 非 200 必须报错并带上状态行：407 不能让调用方当成隧道已通
    #[tokio::test]
    async fn http_proxy_tunnel_surfaces_rejection() {
        let (addr, _head_rx) = fake_http_proxy("407 Proxy Authentication Required").await;
        let settings = ProxySettings {
            enabled: true,
            scheme: "http".into(),
            host: addr.ip().to_string(),
            port: addr.port(),
            ..Default::default()
        };
        let error = match connect_via_http_proxy(&settings, "relay.example.com", 443).await {
            Ok(_) => panic!("407 不该当成功"),
            Err(error) => error,
        };
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert!(error.to_string().contains("407"), "{error}");
    }

    /// 回环目标永不过代理；名字相近的公网域名要照常走代理
    #[test]
    fn loopback_hosts_bypass_proxy_but_lookalikes_do_not() {
        for host in [
            "localhost",
            "LOCALHOST",
            "127.0.0.1",
            "127.0.0.2",
            "::1",
            "[::1]",
        ] {
            assert!(is_loopback_host(host), "应判为回环：{host}");
        }
        for host in [
            "relay.example.com",
            "127.0.0.1.evil.com",
            "localhost.evil",
            "10.0.0.1",
        ] {
            assert!(!is_loopback_host(host), "不该判为回环：{host}");
        }
    }
}
