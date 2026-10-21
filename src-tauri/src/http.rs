//! 共享 HTTP 客户端：复用连接池与 TLS 会话，避免每次请求都重建。
//!
//! 各处超时不同，因此客户端本身不设默认超时，由调用方在请求上
//! `.timeout(...)` 指定（reqwest 的请求级超时覆盖客户端默认值）。
use std::sync::OnceLock;

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// 取共享客户端（首次调用时构建；构建失败退化为默认客户端）
pub fn client() -> &'static reqwest::Client {
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}
