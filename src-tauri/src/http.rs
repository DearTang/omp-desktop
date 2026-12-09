//! 共享 HTTP 客户端：复用连接池与 TLS 会话，避免每次请求都重建。
//!
//! 客户端带**应用网络代理**（设置页配置，见 `proxy.rs`）。代理有两条互不相通的
//! 注入路径，缺一条就会出现「omp 走了代理、应用自己没走」：子进程那边由
//! `session_process::apply_proxy_env` 注入环境变量，本进程内的 reqwest 请求
//! （桌宠清单/精灵图、配额、更新检查、供应商测试、OAuth……）全部经这里。
//! webview 的 `fetch` 同样看不到应用代理，前端联网走本模块的
//! `http_fetch_text` 命令（人格市场、专家库、omp 版本检查）。
//!
//! SOCKS 不引入 reqwest 的 socks 特性：`proxy::effective_url` 对 SOCKS 配置
//! 返回本地桥的 HTTP 地址（`http://<token>:@127.0.0.1:<port>`），reqwest 原生
//! 支持带 userinfo 的 HTTP 代理，与 omp（Bun）走同一座桥。
//!
//! 缓存按「生效代理地址 + connect_timeout」作键：设置页改代理后下一次取用
//! 即换新，不必重启应用。**本机回环地址永不过代理**——本地供应商（ollama）、
//! 本地 MCP 服务器、自建 npm 镜像（verdaccio）配了应用代理也必须直连才通。
//!
//! 客户端本身不设默认总超时（各处需求不同），由调用方在请求上 `.timeout(...)`
//! 指定（reqwest 的请求级超时覆盖客户端默认值）。
use std::collections::HashMap;
use std::sync::Mutex;

/// 缓存键：生效代理地址（None = 直连）+ 连接超时秒数（0 = 不设）
type CacheKey = (Option<String>, u64);

/// 客户端缓存：同键复用（连接池/TLS 会话是复用的全部意义），变键重建
static CLIENTS: Mutex<Option<HashMap<CacheKey, reqwest::Client>>> = Mutex::new(None);

/// 回环地址的 NoProxy 名单：见模块文档
const NO_PROXY_HOSTS: &str = "localhost,127.0.0.1,::1";

/// 取共享客户端（默认无 connect_timeout；按当前生效代理缓存）
pub fn client() -> reqwest::Client {
    client_for(0)
}

/// connect_timeout 变体：长连接 / 流式转发场景（zcode-proxy、签名握手）用，
/// 同样按生效代理缓存，代理变更后一起换新
pub fn client_connect_timeout(secs: u64) -> reqwest::Client {
    client_for(secs)
}

fn client_for(connect_timeout: u64) -> reqwest::Client {
    let proxy = crate::proxy::effective_url(None);
    let key: CacheKey = (proxy, connect_timeout);
    let mut guard = CLIENTS.lock().unwrap_or_else(|error| error.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    cache
        .entry(key)
        .or_insert_with(|| build(connect_timeout))
        .clone()
}

/// 带生效代理的构建器：供需要自定义超时 / 重定向 / 连接策略的调用方使用
pub fn client_builder() -> reqwest::ClientBuilder {
    let mut builder = reqwest::Client::builder();
    if let Some(url) = crate::proxy::effective_url(None) {
        builder = apply_proxy(builder, &url);
    }
    builder
}

fn build(connect_timeout: u64) -> reqwest::Client {
    let mut builder = client_builder();
    if connect_timeout > 0 {
        builder = builder.connect_timeout(std::time::Duration::from_secs(connect_timeout));
    }
    builder.build().unwrap_or_else(|_| reqwest::Client::new())
}

/// 把应用代理挂到构建器上。
///
/// 地址非法时按直连并留痕：静默回落会让「用户以为走了代理、实际直连」无从察觉
/// （与 `proxy.rs` 里 SOCKS 桥起不来时的处理同一口径）。
fn apply_proxy(builder: reqwest::ClientBuilder, proxy_url: &str) -> reqwest::ClientBuilder {
    match reqwest::Proxy::all(proxy_url) {
        Ok(proxy) => builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_string(NO_PROXY_HOSTS))),
        Err(error) => {
            log::warn!(
                "网络代理地址无效（{}），HTTP 请求按直连发出：{error}",
                crate::proxy::redact_url(proxy_url)
            );
            builder
        }
    }
}

/* ---------- 前端联网：经代理的 GET ---------- */

/// 单次响应体上限：人格市场清单约 1MB、npm packument 数百 KB，16MB 足够宽松；
/// 上限存在的意义是挡「代理被诱导拉一个无限响应」把内存吃穿
const MAX_BODY_BYTES: u64 = 16 * 1024 * 1024;
/// 超时夹取范围：调用方传 0 / 不传按默认，过大按上限夹住
const DEFAULT_TIMEOUT_MS: u64 = 15_000;
const MAX_TIMEOUT_MS: u64 = 60_000;

/// 经应用代理的 HTTP GET，返回响应体文本。
///
/// 为什么存在：webview 的 `fetch` 不读设置页配的应用代理（企业网里人格市场、
/// 专家库、omp 版本检查全部静默失败），而这些请求在 Rust 侧本就无同源策略约束。
/// 非 2xx 以 `HTTP <状态码>` 为错误信息——前端三处调用方原本就按这个形态报错。
#[tauri::command]
pub async fn http_fetch_text(
    url: String,
    accept: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持 http/https 地址".to_string());
    }
    let timeout = std::time::Duration::from_millis(
        timeout_ms
            .filter(|value| *value > 0)
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .min(MAX_TIMEOUT_MS),
    );
    let mut request = crate::http::client().get(&url).timeout(timeout);
    if let Some(accept) = accept
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        request = request.header(reqwest::header::ACCEPT, accept);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("请求失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    // 分块累加并卡上限：content_length 可缺省（分块编码），不能只信它
    let mut body = Vec::new();
    let mut response = response;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取响应失败：{error}"))?
    {
        body.extend_from_slice(&chunk);
        if body.len() as u64 > MAX_BODY_BYTES {
            return Err("响应体超出大小上限".to_string());
        }
    }
    String::from_utf8(body).map_err(|_| "响应体不是有效的 UTF-8 文本".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// 最小 HTTP 服务：收一个请求、回一行 200，用来验证「代理已挂上但回环目标仍直连」
    async fn spawn_http_echo() -> (String, tokio::sync::oneshot::Receiver<String>) {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buffer = [0u8; 1024];
                let read = stream.read(&mut buffer).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let _ = tx.send(request);
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
            }
        });
        (format!("http://127.0.0.1:{}/", addr.port()), rx)
    }

    /// 回归：配了应用代理后，**回环目标必须直连**。reqwest 的 `Proxy::all`
    /// 不自动豁免 localhost，少了 NoProxy 会让本地供应商 / 本地 MCP / verdaccio
    /// 全部被送去代理而静默失败。
    #[tokio::test]
    async fn client_bypasses_proxy_for_loopback_targets() {
        // 指向一个必然连不上的「代理」：若回环目标也被送去代理，请求必然失败
        crate::proxy::store(&crate::proxy::ProxySettings {
            enabled: true,
            scheme: "http".into(),
            host: "127.0.0.1".into(),
            port: 1,
            ..Default::default()
        });
        let (url, seen) = spawn_http_echo().await;
        let response = crate::http::client().get(&url).send().await;
        // 先还原再断言：断言失败时 panic 会跳过收尾，把假代理留给同进程其它用例
        //（cargo test 默认多线程并行，别的用例此时取客户端会拿到这个连不上的代理）
        crate::proxy::store(&crate::proxy::ProxySettings::default());
        assert!(
            response.is_ok(),
            "回环目标应直连，实际：{:?}",
            response.err()
        );
        let request = seen.await.expect("本地服务应收到请求");
        // 直连的请求行是原始形式；经代理会是绝对形式 `GET http://...`
        assert!(
            request.starts_with("GET /"),
            "请求行应为原始形式：{request}"
        );
    }

    /// 代理地址非法时按直连构建并留痕，不能 panic（构建失败会连带请求路径一起挂）
    #[test]
    fn apply_proxy_falls_back_to_direct_on_invalid_url() {
        let builder = apply_proxy(reqwest::Client::builder(), "http://[not-a-url");
        assert!(builder.build().is_ok());
    }

    /// 命令只放行 http/https：file:// 等 scheme 会把它变成任意文件读取器
    #[tokio::test]
    async fn fetch_text_rejects_non_http_schemes() {
        for url in [
            "file:///C:/Windows/win.ini",
            "ftp://example.com/x",
            "data:text/plain,hi",
        ] {
            let error = http_fetch_text(url.to_string(), None, None)
                .await
                .expect_err("非 http(s) 应被拒");
            assert_eq!(error, "仅支持 http/https 地址", "url = {url}");
        }
        assert!(http_fetch_text("  ".to_string(), None, None).await.is_err());
    }

    /// 超时夹取：0 / 不传回落默认，超大按上限，都不该 panic
    #[test]
    fn fetch_text_clamps_timeout() {
        assert_eq!(
            timeout_of(None),
            std::time::Duration::from_millis(DEFAULT_TIMEOUT_MS)
        );
        assert_eq!(
            timeout_of(Some(0)),
            std::time::Duration::from_millis(DEFAULT_TIMEOUT_MS)
        );
        assert_eq!(
            timeout_of(Some(999_999)),
            std::time::Duration::from_millis(MAX_TIMEOUT_MS)
        );
        assert_eq!(
            timeout_of(Some(8_000)),
            std::time::Duration::from_millis(8_000)
        );
    }

    /// 把命令里的超时计算抽出来单测（命令本体要发真实请求，不方便直接断言）
    fn timeout_of(timeout_ms: Option<u64>) -> std::time::Duration {
        std::time::Duration::from_millis(
            timeout_ms
                .filter(|value| *value > 0)
                .unwrap_or(DEFAULT_TIMEOUT_MS)
                .min(MAX_TIMEOUT_MS),
        )
    }
}
