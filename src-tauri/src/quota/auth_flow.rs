//! 配额登录器：把「静态凭据 → 可用会话」的全过程描述成**声明式配置**。
//!
//! # 为什么要有这一层
//!
//! 中转站的查询接口普遍要登录态，而登录形态各不相同：有的要账号密码换
//! Bearer token，有的要 RSA 加密密码换 Cookie 会话，有的再要求带一个
//! 账号 id 头。此前每条链路都在各自的适配器里手写一遍（MiniMax 会话、
//! StepFun 续期、智谱 OAuth 各一套），新增一家就要新写一段异步流程。
//!
//! 这里把流程抽成数据：一个 [`AuthFlow`] 描述「取密钥 → 编码密码 → 登录 →
//! 提取会话 → 判过期 → 续期」的全过程，**引擎只有一份**，新站点只是多一份
//! 预设配置（见 [`super::auth_presets`]）。
//!
//! # 与查询侧的边界
//!
//! 登录器**只管会话**，产出物是一个字符串（Cookie 值或 Bearer token），
//! 通过 `{{token}}` 占位符进查询脚本的请求头。查询侧因此完全不用改：
//! 用户在提取脚本顶部写 `@quota-requests` 声明块，凭据放请求头，
//! 与现有 `providerKey` / `custom` / `accountToken` 三条通道同一套写法。
//!
//! # 安全边界
//!
//! - 密码经 [`super::mod`] 的 `custom_credential` 同一条路落应用私有目录
//!   （`quota-sources.json`，`atomic_write_credential` 收紧权限）；
//! - 登录器**不执行任何用户脚本**：全部字段都是数据，Rust 侧串行执行；
//! - 会话缓存单独一份文件（`quota-sessions.json`），与凭据分离——会话过期
//!   重登即可，凭据丢了要用户重新填。
//!
//! # 续期语义
//!
//! 没有 `refresh_endpoint` 的站点（绝大多数中转站）续期就是**重新登录**：
//! 服务端不下发 refresh token，session 过期后唯一续命方式是再登一次。
//! 所以这里的「续期」统一实现为「提前重登」：距过期还有
//! [`RENEW_MARGIN_SEC`] 就重登，避免查询正好撞在过期边界上。

use std::collections::BTreeMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 会话文件名（应用私有配置目录，与 account-tokens.json 同级）
pub(crate) const SESSIONS_FILE: &str = "quota-sessions.json";

/// 距过期还有多久就提前重登（秒）。
///
/// 取 5 分钟：轮询周期是 30 秒，一次重登耗时通常 1 秒内，5 分钟足以覆盖
/// 一次失败的边沿；取得更小会让「每次查询前都重登」，白白多打登录接口。
const RENEW_MARGIN_SEC: i64 = 300;

/// 密码编码方式。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PasswordEncoding {
    /// 明文提交（站点没开加密策略时）
    #[default]
    Plain,
    /// RSA-OAEP / SHA-256 加密后 base64：先取公钥，再加密密码
    RsaOaepSha256,
}

/// 会话从登录响应的哪里取。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub enum SessionSource {
    /// 响应体路径（点路径，如 `data.access_token`）
    #[default]
    BodyPath,
    /// `Set-Cookie` 里的某个 cookie 名（取第一个匹配的）
    SetCookie,
}

/// 会话注入到查询请求的方式。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SessionInject {
    /// `Cookie: <name>=<value>`（New API 的 session 会话）
    #[default]
    Cookie,
    /// `Authorization: Bearer <value>`
    Bearer,
    /// 自定义头，头名来自 `inject_header`
    Header,
}

/// 一个登录器的完整描述。**所有字段都可空**，空即跳过该步——
/// 一个预设用不上的步骤就不填，不需要为少数站点撑出通用外壳。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthFlow {
    /// 取密码加密公钥的地址（GET）。不填 = 站点没开加密策略。
    pub key_endpoint: String,
    /// 公钥在响应体里的点路径（默认 `data.public_key`）
    pub key_path: String,
    /// 加密密钥 id 在响应体里的点路径（默认 `data.kid`）
    pub key_id_path: String,
    /// 密码编码方式
    #[serde(default)]
    pub password_encoding: PasswordEncoding,
    /// 登录接口地址（POST），如 `/api/user/login`
    pub login_endpoint: String,
    /// 登录请求体模板。占位符：`{{username}}` / `{{password}}` /
    /// `{{passwordEncrypted}}` / `{{encryptionKeyId}}`
    ///
    /// 占位符名是引擎内部的，与站点实际的 JSON 字段名无关——字段名写在
    /// `login_body` 模板里（不同 New API 分支用驼峰或下划线两种）。
    pub login_body: String,
    /// 会话从哪取
    #[serde(default)]
    pub session_source: SessionSource,
    /// `SessionSource::BodyPath` 时的点路径（如 `data.access_token`）
    pub session_path: String,
    /// `SessionSource::SetCookie` 时的 cookie 名（如 `session`）
    pub session_cookie_name: String,
    /// 会话注入方式
    #[serde(default)]
    pub session_inject: SessionInject,
    /// `SessionInject::Cookie` / `Header` 时的头名 / cookie 名
    pub inject_name: String,
    /// 过期时刻从哪读：`set-cookie` 的 `Max-Age` / `Expires`，或响应体点路径（unix 秒）
    pub expiry_from_max_age: bool,
    /// 过期时刻的响应体点路径（unix 秒）。空 = 服务端不给，按「永不过期」处理
    pub expiry_path: String,
    /// 过期时刻是**相对秒数**（如 `expires_in: 3600`）而非绝对值。
    /// 真值由登录时刻 + 该秒数算出。
    #[serde(default)]
    pub expiry_relative: bool,
    /// 刷新端点（POST）。**空 = 不支持刷新**，续期退化为重新登录
    pub refresh_endpoint: String,
    /// 刷新请求体模板。占位符与 `login_body` 相同
    pub refresh_body: String,
    /// 登录成功后还要从响应里提取哪些额外变量（点路径 → 变量名），
    /// 供查询脚本用（如 New API 的 `New-Api-User` 头要 userId）
    pub extra_vars: BTreeMap<String, String>,
}

/// 一次可用的会话：值 + 过期时刻 + 附带变量。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// 会话值（Cookie 的 value 或 Bearer token）
    pub value: String,
    /// 过期时刻（unix 秒）；0 = 服务端没给，按「不过期」处理
    pub expires_at: i64,
    /// 登录时一并提取的变量（如 userId），渲染查询请求时可用
    #[serde(default)]
    pub extra_vars: BTreeMap<String, String>,
}

impl Session {
    /// 这个会话还能用多久（秒）。负数 = 已过期。
    ///
    /// `expires_at == 0` 按「永不过期」处理：服务端不给过期信息时，
    /// 只能等查询返 401 才发现失效（见 `needs_renew` 的调用方）。
    fn ttl(&self, now: i64) -> i64 {
        if self.expires_at == 0 {
            return i64::MAX;
        }
        self.expires_at - now
    }
}

/// 是否需要重登：已过期，或临近过期（提前量 [`RENEW_MARGIN_SEC`]）。
pub fn needs_renew(session: &Session, now: i64) -> bool {
    session.value.trim().is_empty() || session.ttl(now) <= RENEW_MARGIN_SEC
}

/// 进程内的重登互斥锁：轮询是 30 秒一次，多个源可能同时触发重登，
/// 不去重就会并发打登录接口、还可能互相覆盖落盘的会话。
///
/// **必须是 tokio 的异步锁**：`std::sync::Mutex` 的 guard 跨 `.await` 不是
/// `Send`，而 tauri 命令要求 future 是 `Send`（`quota_query_test` 等一路
/// await 到这里）。换成 `tokio::sync::Mutex` 后 guard 可以跨 await。
static RENEW_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 登录 / 续期去重后的会话入口。
///
/// # 参数
/// - `flow`：登录器描述
/// - `profile`：账号档案 id（会话缓存按它分键，同一家第二个账号各有各的）
/// - `username` / `password`：静态凭据
/// - `base_url`：站点根地址
/// - `force`：无视过期时间强制重登（查询返 401 后的兜底）
///
/// # 返回
/// 可用会话；失败时给一句人能行动的原因。
pub async fn ensure_session(
    flow: &AuthFlow,
    profile: &str,
    username: &str,
    password: &str,
    base_url: &str,
    force: bool,
) -> Result<Session, String> {
    if !force {
        // 已有会话且未临近过期：直接用，不打登录接口
        if let Some(session) = load_session(profile) {
            if !needs_renew(&session, now_unix()) {
                return Ok(session);
            }
        }
    }
    // 互斥：并发重登只放一个进去，其余等它落盘后读缓存
    let _guard = RENEW_LOCK.lock().await;
    // 双重检查：等锁期间可能已被另一个调用方重登过
    if !force {
        if let Some(session) = load_session(profile) {
            if !needs_renew(&session, now_unix()) {
                return Ok(session);
            }
        }
    }
    let session = login(flow, username, password, base_url).await?;
    save_session(profile, &session);
    Ok(session)
}

/// 登录：取公钥 → 编码密码 → POST → 提会话与过期时刻。
async fn login(
    flow: &AuthFlow,
    username: &str,
    password: &str,
    base_url: &str,
) -> Result<Session, String> {
    if flow.login_endpoint.trim().is_empty() {
        return Err("登录器没配登录地址".into());
    }
    let root = base_url.trim().trim_end_matches('/');
    if root.is_empty() {
        return Err("未配置 Base URL，登录器无从拼出登录地址".into());
    }
    let url = format!("{root}{}", flow.login_endpoint.trim());

    let mut body = flow.login_body.clone();
    // 模板形如 `"password": "{{password}}"`：占位符在双引号内，替换值必须先
    // JSON 转义——密码含引号/反斜杠时直拼会产出非法 JSON，含 `",` 时还能往
    // 请求体注入额外字段（预设见 auth_presets.rs，三个都按引号内嵌编写）
    let json_inner = |value: &str| -> String {
        let quoted = serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string());
        quoted[1..quoted.len() - 1].to_string()
    };
    let mut password_field = "password".to_string();
    match flow.password_encoding {
        PasswordEncoding::Plain => {
            body = body
                .replace("{{username}}", &json_inner(username))
                .replace("{{password}}", &json_inner(password));
        }
        PasswordEncoding::RsaOaepSha256 => {
            let key_url = format!("{root}{}", flow.key_endpoint.trim());
            if flow.key_endpoint.trim().is_empty() {
                return Err("登录器选了 RSA 加密但没配公钥地址".into());
            }
            let key_body: Value = crate::http::client()
                .get(&key_url)
                .timeout(std::time::Duration::from_secs(10))
                .send()
                .await
                .map_err(|error| format!("取加密公钥失败：{error}"))?
                .json()
                .await
                .map_err(|error| format!("加密公钥响应不是合法 JSON：{error}"))?;
            let pem = text_at(&key_body, &path_or(&flow.key_path, "data.public_key"))
                .ok_or_else(|| "加密公钥响应里没有 public_key 字段".to_string())?;
            let kid =
                text_at(&key_body, &path_or(&flow.key_id_path, "data.kid")).unwrap_or_default();
            let encrypted = rsa_encrypt_password(&pem, password)?;
            // 站点要的字段名由 login_body 模板决定（这个分支用
            // `password_encrypted` + `encryption_key_id`）；占位符名是引擎内部的
            body = body
                .replace("{{username}}", &json_inner(username))
                .replace("{{password}}", &json_inner(password))
                .replace("{{passwordEncrypted}}", &json_inner(&encrypted))
                .replace("{{encryptionKeyId}}", &json_inner(&kid));
            password_field = "password_encrypted".to_string();
        }
    }

    let response = crate::http::client()
        .post(&url)
        .header("content-type", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .body(body)
        .send()
        .await
        .map_err(|error| format!("登录请求失败：{}", crate::redact::scrub(&error.to_string())))?;
    let status = response.status();
    let headers = response.headers().clone();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取登录响应失败：{error}"))?;
    if !status.is_success() {
        return Err(format!(
            "登录接口返回 HTTP {status}：{}",
            crate::redact::scrub(&text)
        ));
    }
    let parsed: Value =
        serde_json::from_str(&text).map_err(|error| format!("登录响应不是合法 JSON：{error}"))?;
    if parsed.get("success").and_then(Value::as_bool) == Some(false) {
        let message = parsed
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("未知原因");
        return Err(format!("登录被拒：{message}"));
    }

    let value = extract_session(flow, &parsed, &headers)?;
    if value.trim().is_empty() {
        return Err(format!(
            "登录响应里取不到会话（密码字段 {password_field} 已提交）"
        ));
    }
    let expires_at = extract_expiry(flow, &parsed, &headers, now_unix());
    let mut extra = BTreeMap::new();
    for (var_name, path) in &flow.extra_vars {
        if let Some(found) = text_at(&parsed, path) {
            extra.insert(var_name.clone(), found);
        }
    }
    Ok(Session {
        value,
        expires_at,
        extra_vars: extra,
    })
}

/// 从登录响应里取出会话值。
fn extract_session(
    flow: &AuthFlow,
    body: &Value,
    headers: &reqwest::header::HeaderMap,
) -> Result<String, String> {
    match flow.session_source {
        SessionSource::BodyPath => {
            let path = if flow.session_path.trim().is_empty() {
                "data.access_token"
            } else {
                flow.session_path.trim()
            };
            text_at(body, path).ok_or_else(|| format!("登录响应里没有 {path} 字段"))
        }
        SessionSource::SetCookie => {
            let name = flow.session_cookie_name.trim();
            if name.is_empty() {
                return Err("登录器选了 Set-Cookie 取会话但没配 cookie 名".into());
            }
            // 按 name= 精确前缀匹配：`session=abc; Path=/...` 才是我们要的，
            // `sess=xyz` 不能被 `session` 的前缀匹配误中。
            for header in headers.get_all(reqwest::header::SET_COOKIE) {
                let Ok(raw) = header.to_str() else { continue };
                let pair = raw.split(';').next().unwrap_or("");
                if let Some((key, val)) = pair.split_once('=') {
                    if key.trim() == name {
                        return Ok(val.trim().to_string());
                    }
                }
            }
            Err(format!("登录响应里没有名为 {name} 的 Set-Cookie"))
        }
    }
}

/// 过期时刻（unix 秒）。取不到给 0 = 按「不过期」处理。
fn extract_expiry(
    flow: &AuthFlow,
    body: &Value,
    headers: &reqwest::header::HeaderMap,
    now: i64,
) -> i64 {
    if flow.expiry_from_max_age {
        for header in headers.get_all(reqwest::header::SET_COOKIE) {
            let Ok(raw) = header.to_str() else { continue };
            for attr in raw.split(';').skip(1) {
                let attr = attr.trim();
                if let Some(rest) = attr.strip_prefix("Max-Age=") {
                    if let Ok(secs) = rest.trim().parse::<i64>() {
                        return now + secs;
                    }
                }
            }
        }
    }
    if !flow.expiry_path.trim().is_empty() {
        if let Some(stamp) = number_at(body, &flow.expiry_path) {
            if flow.expiry_relative {
                // 相对秒数（expires_in）：登录时刻 + 秒数
                return now + stamp as i64;
            }
            // 秒 / 毫秒时间戳都认：上游两种都给过。毫秒阈值 1e11 ≈ 1973 年
            return if stamp > 100_000_000_000.0 {
                (stamp / 1000.0) as i64
            } else {
                stamp as i64
            };
        }
    }
    0
}

/// 密码 RSA-OAEP / SHA-256 加密 → base64。与站点前端同款算法。
///
/// 公钥走 PKCS#1 PEM（`-----BEGIN PUBLIC KEY-----` 是 pkcs8/spki 形态，
/// 但中转站普遍发的是 pkcs1；两个形态都认）。
fn rsa_encrypt_password(pem: &str, password: &str) -> Result<String, String> {
    use pkcs1::DecodeRsaPublicKey;
    let public = rsa::PublicKey::from_pkcs1_pem(pem)
        .or_else(|_| {
            use pkcs8::DecodePublicKey;
            rsa::PublicKey::from_public_key_pem(pem)
        })
        .map_err(|error| format!("解析 RSA 公钥失败：{error}"))?;
    // 空 label：站点前端用的就是无 label 的 OAEP（浏览器 WebCrypto 同样）
    let padding = rsa::Oaep::<sha2::Sha256>::new();
    let encrypted = public
        .encrypt(&mut rand::rng(), padding, password.as_bytes())
        .map_err(|error| format!("密码加密失败：{error}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(encrypted))
}

/// 点路径兜底：配置里没填时用默认值。
fn path_or<'a>(configured: &'a str, default: &'a str) -> &'a str {
    let trimmed = configured.trim();
    if trimmed.is_empty() {
        default
    } else {
        trimmed
    }
}

/// 从 JSON 里按点路径取字符串。取不到给 None。
///
/// **数字也收**：上游常把 id 一类字段给成数字（`"id":267`），而调用方
/// （登录器的 extra vars）要的是「能拼进请求头的文本」，只认字符串会让
/// 数字 id 静默丢失——表现是 `New-Api-User` 头取不到值、查询 401。
fn text_at(root: &Value, path: &str) -> Option<String> {
    let mut node = root;
    for segment in path.split('.') {
        node = node.get(segment)?;
    }
    node.as_str()
        .map(str::to_string)
        .or_else(|| node.as_i64().map(|value| value.to_string()))
        .or_else(|| node.as_u64().map(|value| value.to_string()))
}

/// 从 JSON 里按点路径取数字。
fn number_at(root: &Value, path: &str) -> Option<f64> {
    let mut node = root;
    for segment in path.split('.') {
        node = node.get(segment)?;
    }
    node.as_f64()
}

/// 当前 unix 秒。
fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

/* ---------- 会话缓存 ---------- */

/// 会话缓存路径。启动时由 `install_sessions_path` 装入（与
/// [`super::mod::install_sources_path`] 同一处），热路径不持 AppHandle。
static SESSIONS_PATH: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// 应用启动时调用（spawn 侧）：固定会话缓存路径。
pub fn install_sessions_path(path: std::path::PathBuf) {
    let _ = SESSIONS_PATH.set(path);
}

fn sessions_path() -> Option<&'static std::path::Path> {
    SESSIONS_PATH.get().map(|path| path.as_path())
}

/// 读一个档案的会话缓存。文件不存在 / 解析失败都当「没有」。
pub fn load_session(profile: &str) -> Option<Session> {
    let path = sessions_path()?;
    load_session_from(&path, profile)
}

/// 同 [`load_session`]，但显式给路径（单测用）。
fn load_session_from(path: &Path, profile: &str) -> Option<Session> {
    let text = std::fs::read_to_string(path).ok()?;
    if text.trim().is_empty() {
        return None;
    }
    let store: BTreeMap<String, Session> = serde_json::from_str(&text).ok()?;
    store.get(profile.trim()).cloned()
}

/// 写一个档案的会话缓存，其余档案原样保留。
fn save_session(profile: &str, session: &Session) {
    let Some(path) = sessions_path() else {
        log::warn!("配额会话未落盘：凭据路径未初始化");
        return;
    };
    save_session_at(&path, profile, session);
}

/// 同 [`save_session`]，但显式给路径（单测用）。
///
/// 整份表是「读-改-写」：并发两次保存（两个源同时重登）各自读到旧表、
/// 各自写回，后写的会把先写的静默抹掉。调用方已用 [`RENEW_LOCK`] 串行化，
/// 这里再兜一层：读到的文件坏了就当空表重写，不让一次坏文件永久卡住登录。
fn save_session_at(path: &Path, profile: &str, session: &Session) {
    let profile = profile.trim();
    if profile.is_empty() {
        return;
    }
    let mut store: BTreeMap<String, Session> = std::fs::read_to_string(path)
        .ok()
        .filter(|text| !text.trim().is_empty())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    store.insert(profile.to_string(), session.clone());
    if let Some(parent) = path.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            log::warn!("配额会话目录创建失败：{}", parent.display());
            return;
        }
    }
    let text = match serde_json::to_string_pretty(&store) {
        Ok(text) => text,
        Err(error) => {
            log::warn!("配额会话序列化失败：{error}");
            return;
        }
    };
    if let Err(error) = crate::file_storage::atomic_write_credential(path, text.as_bytes()) {
        log::warn!("配额会话落盘失败：{error}");
    }
}

/// 清掉一个档案的会话缓存（查询返 401 后的强制重登前调用）。
pub fn clear_session(profile: &str) {
    let Some(path) = sessions_path() else { return };
    let profile = profile.trim();
    let mut store: BTreeMap<String, Session> = std::fs::read_to_string(&path)
        .ok()
        .filter(|text| !text.trim().is_empty())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    if store.remove(profile).is_none() {
        return;
    }
    if let Ok(text) = serde_json::to_string_pretty(&store) {
        let _ = crate::file_storage::atomic_write_credential(&path, text.as_bytes());
    }
}

/* ---------- Tauri 命令（设置页用） ---------- */

/// 全部内置登录器预设 id（设置页下拉）。
#[tauri::command]
pub fn quota_auth_flows() -> Vec<String> {
    super::auth_presets::all()
        .iter()
        .map(|id| id.to_string())
        .collect()
}

/// 这条源的登录态状态：未配置 / 未登录 / 有效（剩余多久）/ 已过期。
///
/// 设置页要能回答「现在到底登没登上」——否则用户填完账号密码不知道
/// 是该等下一次轮询还是立刻重填。
#[tauri::command]
pub fn quota_auth_session_status(source: super::QuotaSource) -> Result<String, String> {
    if source.auth_flow.trim().is_empty() {
        return Ok("unused".into());
    }
    if super::auth_presets::flow(source.auth_flow.trim()).is_none() {
        return Ok(format!("unknown:{}", source.auth_flow.trim()));
    }
    let profile = super::account_profile_of(&source);
    let Some(session) = load_session(&profile) else {
        return Ok("none".into());
    };
    let ttl = session.ttl(now_unix());
    if session.value.trim().is_empty() {
        return Ok("none".into());
    }
    if ttl <= 0 {
        return Ok("expired".into());
    }
    // 前端按这个秒数渲染「剩余 x 小时」，所以给数字而不是文案
    Ok(format!("valid:{ttl}"))
}

/// 清掉这条源的会话缓存（设置页「重新登录」按钮）。
#[tauri::command]
pub fn quota_auth_session_clear(source: super::QuotaSource) -> Result<(), String> {
    clear_session(&super::account_profile_of(&source));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{
        auth_flow_extra_vars, auth_flow_session, fetch_one, DeclaredRequest, QuotaSource,
    };
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn flow() -> AuthFlow {
        AuthFlow {
            key_endpoint: "/api/user/login/encryption-key".into(),
            login_endpoint: "/api/user/login".into(),
            login_body: r#"{"username":"{{username}}","passwordEncrypted":"{{passwordEncrypted}}","encryptionKeyId":"{{encryptionKeyId}}"}"#.into(),
            session_source: SessionSource::SetCookie,
            session_cookie_name: "session".into(),
            session_inject: SessionInject::Cookie,
            inject_name: "session".into(),
            expiry_from_max_age: true,
            extra_vars: [("userId".to_string(), "data.id".to_string())].into_iter().collect(),
            ..Default::default()
        }
    }

    /// Set-Cookie 取值要按 `name=` 精确前缀匹配：
    /// `sess=xyz` 不能被 `session` 的前缀匹配误中（真出过这种错）。
    #[test]
    fn set_cookie_extraction_matches_the_whole_name() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::SET_COOKIE,
            reqwest::header::HeaderValue::from_static("sess=wrong; Path=/"),
        );
        headers.append(
            reqwest::header::SET_COOKIE,
            reqwest::header::HeaderValue::from_static("session=right; Path=/; Max-Age=86400"),
        );
        let value = extract_session(&flow(), &Value::Null, &headers).expect("应取到 session");
        assert_eq!(value, "right");
    }

    /// Max-Age → 绝对过期时刻：过期判定全靠它，算错会让会话提前或滞后失效。
    #[test]
    fn max_age_becomes_an_absolute_expiry() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::SET_COOKIE,
            reqwest::header::HeaderValue::from_static("session=x; Max-Age=86400"),
        );
        let now = 1_800_000_000;
        let expiry = extract_expiry(&flow(), &Value::Null, &headers, now);
        assert_eq!(expiry, now + 86_400);
    }

    /// 没配 Max-Age 时过期时刻给 0，按「不过期」处理（由 401 兜底）。
    #[test]
    fn missing_expiry_means_never_expires() {
        let flow = AuthFlow {
            expiry_from_max_age: false,
            ..flow()
        };
        let headers = reqwest::header::HeaderMap::new();
        assert_eq!(extract_expiry(&flow, &Value::Null, &headers, 100), 0);
    }

    /// 秒 / 毫秒时间戳都要认：上游两种形态都给过。
    #[test]
    fn expiry_path_accepts_seconds_and_milliseconds() {
        let flow = AuthFlow {
            expiry_path: "data.exp".into(),
            expiry_from_max_age: false,
            ..flow()
        };
        let headers = reqwest::header::HeaderMap::new();
        let seconds = serde_json::json!({ "data": { "exp": 1_800_000_000 } });
        assert_eq!(extract_expiry(&flow, &seconds, &headers, 0), 1_800_000_000);
        let millis = serde_json::json!({ "data": { "exp": 1_800_000_000_000i64 } });
        assert_eq!(extract_expiry(&flow, &millis, &headers, 0), 1_800_000_000);
    }

    /// `expires_in` 是相对秒数（OAuth 惯用形态）：要按登录时刻 + 秒数换算，
    /// 直接当绝对值会让会话「1970 年就过期」或「2106 年才过期」。
    #[test]
    fn relative_expiry_is_measured_from_login_time() {
        let flow = AuthFlow {
            expiry_path: "data.expires_in".into(),
            expiry_relative: true,
            expiry_from_max_age: false,
            ..flow()
        };
        let headers = reqwest::header::HeaderMap::new();
        let body = serde_json::json!({ "data": { "expires_in": 3600 } });
        assert_eq!(
            extract_expiry(&flow, &body, &headers, 1_800_000_000),
            1_800_003_600
        );
    }

    /// 提前续期边界：剩 5 分钟内该重登，超过 5 分钟不动。
    #[test]
    fn renew_margin_is_five_minutes() {
        let now = 1_800_000_000;
        let fresh = Session {
            value: "v".into(),
            expires_at: now + RENEW_MARGIN_SEC + 60,
            ..Default::default()
        };
        assert!(!needs_renew(&fresh, now), "还有 6 分钟不该重登");
        let stale = Session {
            value: "v".into(),
            expires_at: now + RENEW_MARGIN_SEC - 60,
            ..Default::default()
        };
        assert!(needs_renew(&stale, now), "只剩 4 分钟该重登");
        let dead = Session {
            value: "v".into(),
            expires_at: now - 1,
            ..Default::default()
        };
        assert!(needs_renew(&dead, now), "已过期该重登");
        let empty = Session {
            value: String::new(),
            expires_at: now + 86_400,
            ..Default::default()
        };
        assert!(needs_renew(&empty, now), "空会话一律重登");
    }

    /// 会话缓存读-改-写：两个档案互不覆盖。
    #[test]
    fn session_cache_keeps_every_profile() {
        let dir = std::env::temp_dir().join(format!("omp-quota-session-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("quota-sessions.json");
        let a = Session {
            value: "a-value".into(),
            expires_at: 100,
            ..Default::default()
        };
        let b = Session {
            value: "b-value".into(),
            expires_at: 200,
            ..Default::default()
        };
        save_session_at(&path, "profile-a", &a);
        save_session_at(&path, "profile-b", &b);
        assert_eq!(
            load_session_from(&path, "profile-a").map(|s| s.value),
            Some("a-value".into())
        );
        assert_eq!(
            load_session_from(&path, "profile-b").map(|s| s.value),
            Some("b-value".into())
        );
        // 清一个不影响另一个
        let mut store: BTreeMap<String, Session> =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        store.remove("profile-a");
        std::fs::write(&path, serde_json::to_string_pretty(&store).unwrap()).unwrap();
        assert_eq!(load_session_from(&path, "profile-a"), None);
        assert_eq!(
            load_session_from(&path, "profile-b").map(|s| s.value),
            Some("b-value".into())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /* ---------- 端到端：假中转站 + 完整登录链路 ---------- */

    /// 起一个最小中转站：公钥接口、登录接口（回 Set-Cookie）、self 接口。
    ///
    /// self 要求 `Cookie: session=…` 与 `New-Api-User: 267` 同时在场，
    /// 少任何一个回 401——这正是真实站点的行为（只带 Cookie 会得到
    /// "New-Api-User header not provided"）。
    ///
    /// **登录接口会校验字段名**：只认 `password_encrypted` + `encryption_key_id`
    /// （该分支的形态）。字段名写错时站点回的是 "Invalid parameters"，
    /// 不校验就抓不到这类回归——上一版就是因此漏过去。
    ///
    /// **公钥用固定测试密钥**而不是现生成：2048 位 RSA 密钥生成要几百毫秒，
    /// 且 `rsa` crate 的密钥生成在 test 线程里可能超时；固定密钥只服务本测试，
    /// 不进任何凭据路径。

    /// 请求头里 `Content-Length` 的值（没有则 None）——上面循环读完整请求体用。
    fn content_length(request: &str) -> Option<usize> {
        request.split("\r\n\r\n").next()?.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim()
                .eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())?
        })
    }

    async fn spawn_relay() -> String {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    // 循环读到请求体完整：登录断言要看 body 里的字段名，header
                    // 与 body 可能分两次到达，只读首段会让断言偶发假红。
                    // 头齐且（无 Content-Length 或已读满）即收——GET 没有请求体，
                    // 等「对端关闭」会一直阻塞到超时。
                    let mut buffer = [0u8; 8192];
                    let mut request = String::new();
                    loop {
                        let read = stream.read(&mut buffer).await.unwrap_or(0);
                        if read == 0 {
                            break;
                        }
                        request.push_str(&String::from_utf8_lossy(&buffer[..read]));
                        let Some(body_start) = request.find("\r\n\r\n").map(|i| i + 4) else {
                            continue;
                        };
                        let have = request.len() - body_start;
                        match content_length(&request) {
                            Some(len) if have < len => continue,
                            _ => break,
                        }
                    }
                    let path = request
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("")
                        .to_string();
                    let lower = request.to_lowercase();
                    let has_session = lower.contains("cookie: session=");
                    let has_user_id = lower.contains("new-api-user: 267");
                    let body_start = request.find("\r\n\r\n").map(|i| i + 4).unwrap_or(0);
                    let request_body = &request[body_start.min(request.len())..];
                    // 站点要的字段名：snake_case
                    let has_encrypted_field = request_body.contains("\"password_encrypted\"");
                    let has_key_id_field = request_body.contains("\"encryption_key_id\"");
                    let (status, extra_headers, body) = match path.as_str() {
                        "/api/user/login/encryption-key" => (
                            "200 OK",
                            String::new(),
                            r#"{"success":true,"data":{"kid":"test-kid","public_key":"-----BEGIN RSA PUBLIC KEY-----\nMIIBCgKCAQEA2uURulknXpBYJ9ZFIS6DJ50705RIsnUbZlvf3zYETpr7Tf0hQGQT\nR6BmfveMo7wjwMe8j2Ow4wZ8+zI7lZhzXulfz46L9c4N/zXuKMudZb7iqml/n5iY\n4MUvlpg5kmOPgqXPB0yOkibxY7iOwW16FXDh+pP1t+xDnf540uPs3fmg1VYOB5Df\nH1VzsSEyTA0dTfwJ1ftgN3jrpF/J36MZODS3f7abeIA46GERFe5JfReqB7qpWz3j\nTH101Qo2dcYJ6jEkvmQEDyvCYVViZWHBgR8bH+5jNB97odaMUHitNoCOvvHcl7xS\n+nrxZq9zXaL1e1CkKEOR59mHk7aHyhKtZwIDAQAB\n-----END RSA PUBLIC KEY-----"}}"#.to_string(),
                        ),
                        // 站点自述：换算系数与显示币种（自适应脚本读这两个字段）
                        "/api/status" => (
                            "200 OK",
                            String::new(),
                            r#"{"success":true,"data":{"quota_per_unit":500000,"quota_display_type":"CNY","usd_exchange_rate":1}}"#
                                .to_string(),
                        ),
                        "/api/user/login" if has_encrypted_field && has_key_id_field => (
                            "200 OK",
                            "Set-Cookie: session=e2e-session-value; Path=/; Max-Age=86400; HttpOnly\r\n"
                                .to_string(),
                            r#"{"success":true,"data":{"id":267,"username":"e2e-user"}}"#.to_string(),
                        ),
                        "/api/user/login" => (
                            "200 OK",
                            String::new(),
                            r#"{"success":false,"message":"Invalid parameters"}"#.to_string(),
                        ),
                        "/api/user/self" if has_session && has_user_id => (
                            "200 OK",
                            String::new(),
                            r#"{"success":true,"data":{"id":267,"username":"e2e-user","group":"GLOBAL","quota":100437258,"used_quota":299562742}}"#
                                .to_string(),
                        ),
                        "/api/user/self" => (
                            "401 Unauthorized",
                            String::new(),
                            r#"{"success":false,"message":"Unauthorized, New-Api-User header not provided"}"#
                                .to_string(),
                        ),
                        _ => ("404 Not Found", String::new(), r#"{"success":false}"#.to_string()),
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    /// **本次功能的主验证**：完整跑一遍「填账号密码 → 自动登录 → 拿到会话 →
    /// 带 Cookie + New-Api-User 查 self → 余额按 500 折算成元」。
    ///
    /// 覆盖三个此前各自踩过的坑：
    /// 1. 只带 Cookie 不带 New-Api-User 会 401（站点的硬要求）；
    /// 2. session 从 Set-Cookie 取、Max-Age 换算成过期时刻；
    /// 3. userId 由登录器从登录响应提取，查询时才渲染进请求头。
    #[tokio::test]
    async fn end_to_end_login_then_query_the_relay() {
        // 会话缓存落盘路径：不装的话 load_session 永远读不到，
        // auth_flow_extra_vars（userId 的来源）就是空的
        let dir = std::env::temp_dir().join(format!("omp-quota-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        install_sessions_path(dir.join(SESSIONS_FILE));
        let base = spawn_relay().await;
        let profile = format!("e2e-{}", std::process::id());
        let flow = super::super::auth_presets::flow(super::super::auth_presets::NEWAPI_ENCRYPTED)
            .expect("newapi-encrypted 预设应存在");

        // 第一次：没有缓存，触发真实登录（走 RSA 加密）
        let session = ensure_session(&flow, &profile, "e2e-user", "e2e-password", &base, false)
            .await
            .expect("应能登录成功");
        assert_eq!(session.value, "e2e-session-value", "会话值来自 Set-Cookie");
        assert_eq!(
            session.extra_vars.get("userId").map(String::as_str),
            Some("267")
        );
        // 过期时刻 = 登录时刻 + 86400（Max-Age）
        assert!(
            session.expires_at > now_unix() + 80_000,
            "应按 Max-Age 记 24 小时"
        );

        // 第二次：命中缓存，不再打登录接口
        let cached = ensure_session(&flow, &profile, "e2e-user", "e2e-password", &base, false)
            .await
            .expect("缓存应可直接用");
        assert_eq!(cached.value, session.value);

        // 第三次：强制重登（401 兜底路径），仍应成功
        let forced = ensure_session(&flow, &profile, "e2e-user", "e2e-password", &base, true)
            .await
            .expect("强制重登应成功");
        assert_eq!(forced.value, session.value);

        // 用会话拼查询请求：Cookie + New-Api-User 两个头都要在
        let source = QuotaSource {
            preset: super::super::adapters::PRESET_NEWAPI.into(),
            auth_flow: super::super::auth_presets::NEWAPI_ENCRYPTED.into(),
            base_url: base.clone(),
            account_username: "e2e-user".into(),
            account_password: "e2e-password".into(),
            account_profile: profile.clone(),
            ..Default::default()
        };
        let credential = auth_flow_session(&source, None, false)
            .await
            .expect("应能取得注入用凭据");
        assert_eq!(credential, "session=e2e-session-value", "Cookie 注入形态");
        let login_vars = auth_flow_extra_vars(&source);
        assert_eq!(login_vars.get("userId").map(String::as_str), Some("267"));

        // 默认脚本（账号密码模式）声明了 self + status 两个接口：
        // HTTP 层用 fetch_one 逐个验证，再把两路响应按真实链路（run_declarative
        // 的合并规则）拼成 { self, status } 喂给脚本。
        let script =
            super::super::scripts::default_script(&source.preset, &source).expect("应有默认脚本");
        let declared = super::super::parse_declared_requests(&script).expect("声明块可解析");
        assert_eq!(declared.len(), 2, "账号密码模式应声明 self 与 status");
        let request: DeclaredRequest = serde_json::from_str(&format!(
            r#"{{"name":"self","method":"GET","url":"{base}/api/user/self","headers":{{"Cookie":"session={{{{token}}}}","New-Api-User":"{{{{userId}}}}"}},"timeoutSec":5}}"#
        ))
        .unwrap();
        let response = fetch_one(&source, &request, &credential, &login_vars)
            .await
            .expect("带全两个头应能查到");
        let data = response.get("data").expect("响应应有 data");
        assert_eq!(data["quota"], 100437258);
        let status_request: DeclaredRequest = serde_json::from_str(&format!(
            r#"{{"name":"status","method":"GET","url":"{base}/api/status","timeoutSec":5}}"#
        ))
        .unwrap();
        let status_response = fetch_one(&source, &status_request, &credential, &login_vars)
            .await
            .expect("status 接口应能查到");
        let merged = serde_json::json!({ "self": response, "status": status_response });
        // 自适应脚本按站点自述的 quota_per_unit（这里 500000）折算
        let (out, _logs) = super::super::script::run_extractor_detailed(&script, &merged)
            .expect("默认脚本应能解析");
        assert_eq!(out.metrics.len(), 1, "应产出余额一档");
        let remaining = out.metrics[0].remaining.expect("余额应有剩余量");
        assert!((remaining - 100437258.0 * 0.000002).abs() < 1e-9);

        clear_session(&profile);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
