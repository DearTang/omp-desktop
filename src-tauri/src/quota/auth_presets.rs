//! 内置登录器预设表。
//!
//! 每个预设是一份 [`AuthFlow`] 配置，引擎代码只有一份（`auth_flow.rs`）。
//! **新站点要支持登录，在这里加一份配置即可**，不用改引擎。
//!
//! 预设按「站点要什么」分三类，覆盖当前已知的中转站登录形态：
//! - `newapi-encrypted`：RSA 加密密码 + Cookie 会话 + 账号 id 头（本站点）
//! - `newapi-plain`：明文密码 + Cookie 会话（站点没开加密策略的同源实现）
//! - `account-password-bearer`：明文换 Bearer token（最常见的自建中转站）
//!
//! 后续要支持第四类（如 OAuth 授权码）时，先在 `auth_flow.rs` 的
//! [`PasswordEncoding`] / [`SessionSource`] 上加枚举值，再加预设——
//! 两者必须同时改，只加预设不改枚举是无效配置。

use super::auth_flow::{AuthFlow, PasswordEncoding, SessionInject, SessionSource};

/// 按 id 取预设。不认识给 None（调用方报「未知登录器」）。
pub fn flow(preset: &str) -> Option<AuthFlow> {
    match preset {
        NEWAPI_ENCRYPTED => Some(newapi_encrypted()),
        NEWAPI_PLAIN => Some(newapi_plain()),
        ACCOUNT_PASSWORD_BEARER => Some(account_password_bearer()),
        _ => None,
    }
}

/// 全部预设 id（设置页下拉用）。
pub fn all() -> &'static [&'static str] {
    &[NEWAPI_ENCRYPTED, NEWAPI_PLAIN, ACCOUNT_PASSWORD_BEARER]
}

/// New API / one-api 中转站，**开了密码加密策略**的站点。
///
/// 登录流程（2026-11 实测）：
/// 1. `GET /api/user/login/encryption-key` → `{ data: { kid, public_key } }`
/// 2. 密码 RSA-OAEP/SHA-256 加密成 base64
/// 3. `POST /api/user/login` → `{ username, password_encrypted, encryption_key_id }`
///    （字段名是 snake_case——该分支前端 `Bii()` 的形态；写成驼峰会被服务端
///    判为参数无效，只回一句 "Invalid parameters"）
/// 4. 服务端下发 `session` Cookie（`Max-Age=86400`，24 小时）
/// 5. 查询 `/api/user/self` 时必须同时带 `Cookie: session=…` 与
///    `New-Api-User: <userId>`，只带 Cookie 会返 401
///    `"New-Api-User header not provided"`
pub const NEWAPI_ENCRYPTED: &str = "newapi-encrypted";

/// New API / one-api 中转站，**没开密码加密策略**的站点。
///
/// 与 [`NEWAPI_ENCRYPTED` 只差密码编码：站点 `enabled === false` 时
/// 前端直接发明文，公钥接口可能仍存在但不该去取（取不到会白跑一次请求）。
pub const NEWAPI_PLAIN: &str = "newapi-plain";

/// 通用「账号密码换 Bearer token」：自建中转站最常见形态。
///
/// 会话从响应体 `data.access_token` 取，注入成 `Authorization: Bearer`。
/// 过期时刻读响应体 `data.expires_in`（相对秒数，由引擎换算成绝对时刻）。
pub const ACCOUNT_PASSWORD_BEARER: &str = "account-password-bearer";

fn newapi_encrypted() -> AuthFlow {
    AuthFlow {
        key_endpoint: "/api/user/login/encryption-key".into(),
        key_path: "data.public_key".into(),
        key_id_path: "data.kid".into(),
        password_encoding: PasswordEncoding::RsaOaepSha256,
        login_endpoint: "/api/user/login".into(),
        // 字段名用 snake_case（`password_encrypted` / `encryption_key_id`）——
        // 这是站点前端 `Bii()` 实际发的形态。写成驼峰会让服务端参数绑定失败，
        // 登录被拒且只回一句 "Invalid parameters"。
        login_body: r#"{"username":"{{username}}","password_encrypted":"{{passwordEncrypted}}","encryption_key_id":"{{encryptionKeyId}}"}"#.into(),
        session_source: SessionSource::SetCookie,
        session_path: String::new(),
        session_cookie_name: "session".into(),
        session_inject: SessionInject::Cookie,
        inject_name: "session".into(),
        expiry_from_max_age: true,
        expiry_path: String::new(),
        expiry_relative: false,
        refresh_endpoint: String::new(),
        refresh_body: String::new(),
        // 查询 /api/user/self 必须带 New-Api-User 头；userId 从登录响应取，
        // 与账号密码同源，不会填错
        extra_vars: [("userId".to_string(), "data.id".to_string())].into_iter().collect(),
    }
}

fn newapi_plain() -> AuthFlow {
    AuthFlow {
        password_encoding: PasswordEncoding::Plain,
        login_body: r#"{"username":"{{username}}","password":"{{password}}"}"#.into(),
        ..newapi_encrypted()
    }
}

fn account_password_bearer() -> AuthFlow {
    AuthFlow {
        key_endpoint: String::new(),
        key_path: String::new(),
        key_id_path: String::new(),
        password_encoding: PasswordEncoding::Plain,
        login_endpoint: "/api/user/login".into(),
        login_body: r#"{"username":"{{username}}","password":"{{password}}"}"#.into(),
        session_source: SessionSource::BodyPath,
        session_path: "data.access_token".into(),
        session_cookie_name: String::new(),
        session_inject: SessionInject::Bearer,
        inject_name: String::new(),
        expiry_from_max_age: false,
        // expires_in 是相对秒数（如 3600）：由登录时刻 + 秒数换算成绝对时刻
        expiry_path: "data.expires_in".into(),
        expiry_relative: true,
        refresh_endpoint: String::new(),
        refresh_body: String::new(),
        extra_vars: Default::default(),
    }
}
