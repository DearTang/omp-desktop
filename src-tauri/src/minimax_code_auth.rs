//! MiniMax Code 通道的自建登录态：OAuth 设备码登录 + 自管凭据。
//!
//! **为什么不再借用客户端会话**：MiniMax Code 的 refresh token 是一次性的，
//! 谁刷新谁把对方的登录态顶掉（实测踩过）；而且「用户必须装好并登录桌面客户端」
//! 本身就是不必要的耦合。这里自己走客户端同款 OAuth 设备码登录（client_id
//! `mcode-public`，PKCE S256，audience `agent-backend`，端点与参数逐字对齐
//! 客户端 bundle 的 `@mavis/oauth-core`），凭据落在应用私有目录，刷新只动
//! 自己的一对 token。
//!
//! 流程：
//! ```text
//! start  POST {account}/oauth2/device/code   client_id+scope+audience+code_challenge(S256)
//!        → user_code + verification_uri（浏览器里输码/直接打开授权页）
//! poll   POST {account}/oauth2/token         grant_type=device_code + code_verifier
//!        → pending / done(access_token+refresh_token) / denied / expired
//! 刷新   POST {account}/oauth2/token         grant_type=refresh_token（自管 token，可安全轮换）
//! 调用   Authorization: Bearer <access_token> → agent.minimax.cn/mavis/api/v1/llm/v1/messages
//! ```
//!
//! **安全姿态**：access/refresh token 只落应用私有目录的 `minimax-code-auth.json`
//! （原子写 + 权限收紧），不进日志、不回 webview（状态命令只报形态与到期时间）。

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::lock_util::lock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// 客户端公开 client_id（桌面客户端与 CLI 共用；无第三方可用 id）
const CLIENT_ID: &str = "mcode-public";
const SCOPE: &str = "agent.default";
const AUDIENCE: &str = "agent-backend";
const DEVICE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// 登录与刷新走同一个 OAuth 网关，短请求语义
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
/// access token 提前视为过期的余量：留 2 分钟让请求飞完
const EXPIRY_MARGIN_MS: u64 = 120_000;
/// 内存缓存：登录态一小时有效，没必要每请求都读一次盘
const CACHE_TTL: Duration = Duration::from_secs(30);
/// 设备码轮询的默认间隔（上游会给 interval，缺省按标准 5s）
const DEFAULT_POLL_INTERVAL_SEC: u64 = 5;
/// 一次设备码授权的默认有效期
const DEFAULT_DEVICE_TTL_SEC: u64 = 600;

const LOGIN_HINT: &str =
    "尚未登录 MiniMax 账号：请在模型管理的 MiniMax Code 通道里点击「登录」，完成浏览器授权后重试";

/// 账号区域：决定 OAuth 网关与上游域名（cn = minimax.cn，en = minimax.io）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Region {
    Cn,
    En,
}

impl Region {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Region::Cn => "cn",
            Region::En => "en",
        }
    }

    fn from_str(value: &str) -> Option<Self> {
        match value.trim() {
            "cn" => Some(Region::Cn),
            "en" => Some(Region::En),
            _ => None,
        }
    }

    /// OAuth 网关（登录/刷新）
    fn account_origin(self) -> &'static str {
        match self {
            Region::Cn => "https://account.minimax.cn",
            Region::En => "https://account.minimax.io",
        }
    }
}

#[derive(Clone)]
pub(crate) struct CodeAuth {
    pub token: String,
    pub region: Region,
}

/// 脱敏 Debug：token 只报长度与存在性。
/// derive Debug 会把 token 明文写进任何 `{:?}` 格式化——本模块的姿态是
/// 凭据零日志，一行 `log::debug!("{auth:?}")` 就破防。
impl std::fmt::Debug for CodeAuth {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CodeAuth")
            .field("token", &"<redacted>")
            .field("region", &self.region)
            .finish()
    }
}

/* ---------- 自管凭据文件 ---------- */

/// 凭据文件路径由启动时 `install_store_path` 装入（应用私有配置目录，与
/// account-tokens.json 同级但独立，避免把 OAuth 双 token 塞进「网页抓取
/// 凭据」的形状里；转发器热路径不持有 AppHandle，运行期只读 OnceLock）。
static STORE_PATH: OnceLock<PathBuf> = OnceLock::new();

/// 应用启动时调用（`zcode_proxy::spawn` 侧）：固定凭据文件路径。
pub(crate) fn install_store_path(path: PathBuf) {
    let _ = STORE_PATH.set(path);
}

fn store_path() -> Option<&'static std::path::Path> {
    STORE_PATH.get().map(|path| path.as_path())
}

/// 存量单账号凭据的迁移目标档案：内置 MiniMax 档案 id（也是默认供应商 id）。
const LEGACY_PROFILE: &str = "minimax";

/// 凭据文件形状：**账号档案 → 登录态**。
///
/// 早期版本只存一份扁平对象（全局一把会话），第二个 MiniMax 供应商会顶掉
/// 第一个的登录态。读老文件时按 [`LEGACY_PROFILE`] 收编，无感迁移。
type Store = std::collections::BTreeMap<String, StoredAuth>;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct StoredAuth {
    region: String,
    access_token: String,
    #[serde(default)]
    refresh_token: String,
    #[serde(default)]
    expires_at_ms: u64,
}

/// 脱敏 Debug：access/refresh token 一律不显形（理由同 CodeAuth）。
impl std::fmt::Debug for StoredAuth {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("StoredAuth")
            .field("region", &self.region)
            .field("access_token", &"<redacted>")
            .field("refresh_token", &"<redacted>")
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

/// 读整份档案表。老形状（扁平 `StoredAuth`）会被就地收编成 `{ minimax: … }`。
fn load_store() -> Store {
    match store_path() {
        Some(path) => load_store_from(path),
        None => Store::new(),
    }
}

/// 同 [`load_store`]，但显式给路径（单测用临时目录）。
fn load_store_from(path: &std::path::Path) -> Store {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Store::new();
    };
    if text.trim().is_empty() {
        return Store::new();
    }
    if let Ok(store) = serde_json::from_str::<Store>(&text) {
        return store;
    }
    // 扁平对象 = 全局一把会话（升级前的形状）：归到内置档案下，用户不用重登。
    match serde_json::from_str::<StoredAuth>(&text) {
        Ok(auth) => Store::from([(LEGACY_PROFILE.to_string(), auth)]),
        Err(error) => {
            log::warn!("MiniMax 登录态文件无法解析，按未登录处理：{error}");
            Store::new()
        }
    }
}

fn load_profile(profile: &str) -> Option<StoredAuth> {
    load_store().remove(profile.trim())
}

/// 只改一条档案，其余原样保留（两个供应商各登各的）。
fn save_profile(profile: &str, auth: &StoredAuth) {
    match store_path() {
        Some(path) => save_profile_at(path, profile, auth),
        None => {
            // 路径没装上（启动时 app_config_dir 失败）：凭据只活在内存缓存里，
            // 重启即「未登录」。不报日志的话，用户只会看到「登录成功但下次要重登」。
            log::warn!("MiniMax 登录态未落盘：凭据路径未初始化");
        }
    }
}

/// 同 [`save_profile`]，但显式给路径（单测用临时目录）。
///
/// 整份档案表是「读-改-写」：并发两次保存（两家供应商同时登录 / 刷新）
/// 各自读到旧表、各自写回，后写的那次会把先写的那条静默抹掉。写入串行化。
fn save_profile_at(path: &std::path::Path, profile: &str, auth: &StoredAuth) {
    let profile = profile.trim();
    if profile.is_empty() {
        log::warn!("MiniMax 登录态未落盘：账号档案为空");
        return;
    }
    let _guard = lock(&WRITE_LOCK);
    let mut store = load_store_from(path);
    store.insert(profile.to_string(), auth.clone());
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match serde_json::to_vec_pretty(&store) {
        Ok(bytes) => {
            if let Err(error) = crate::file_storage::atomic_write_credential(path, &bytes) {
                log::warn!("MiniMax 登录态落盘失败：{error}");
            }
        }
        Err(error) => log::warn!("MiniMax 登录态序列化失败：{error}"),
    }
}

/* ---------- 取登录态（转发器热路径） ---------- */

static CACHE: Mutex<std::collections::BTreeMap<String, (CodeAuth, SystemTime)>> =
    Mutex::new(std::collections::BTreeMap::new());

/// 档案表写入串行化：读-改-写跨了两次文件访问，见 [`save_profile_at`]。
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// 刷新单飞锁：refresh token 一次性，并发刷新会互相顶掉登录态。
static REFRESH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 取登录态失败的原因。
///
/// 区分「凭据失效」与「凭据服务不可达」：前者要 401（引导重新登录），
/// 后者是网络/网关抖动（应 502 重试）。全当 401 会让 agent 客户端把一次
/// 瞬断当成凭据错误直接中止任务，而不是重试。
#[derive(Debug, Clone)]
pub(crate) enum AuthError {
    /// 未登录 / refresh token 不被认：需要用户重新登录
    Invalid(String),
    /// 账号服务连不上或响应异常：凭据可能仍然有效
    Unreachable(String),
}

impl AuthError {
    fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }

    fn unreachable(message: impl Into<String>) -> Self {
        Self::Unreachable(message.into())
    }

    /// 面向用户的中文说明。
    pub(crate) fn message(&self) -> &str {
        match self {
            Self::Invalid(message) | Self::Unreachable(message) => message,
        }
    }

    /// 是否属于「请重新登录」。
    pub(crate) fn needs_login(&self) -> bool {
        matches!(self, Self::Invalid(_))
    }
}

/// 取某账号档案可用的 access token：未过期直接用，过期就用自管 refresh token 换新。
///
/// `profile` 由调用方按供应商解析（转发器走 [`crate::quota::account_profile_for_provider_installed`]），
/// 同一家的第二个账号各用各的凭据与缓存条目。
pub(crate) async fn resolve(profile: &str) -> Result<CodeAuth, AuthError> {
    let profile = profile.trim();
    if profile.is_empty() {
        return Err(AuthError::invalid(LOGIN_HINT));
    }
    if let Some(hit) = cached(profile) {
        return Ok(hit);
    }
    // 刷新必须单飞：refresh token 是一次性的（谁刷新谁把对方的登录态顶掉）。
    // 并发请求在缓存 miss 后同时进入刷新，只有一个能成功，其余拿到 invalid_grant
    // 被误报成「登录态已失效」——凭据其实有效。
    // 锁内重查缓存（双检）：等锁期间前一个刷新已经把新 token 写进缓存。
    let _guard = REFRESH_LOCK.lock().await;
    if let Some(hit) = cached(profile) {
        return Ok(hit);
    }
    let stored = load_profile(profile).ok_or_else(|| AuthError::invalid(LOGIN_HINT))?;
    let region = Region::from_str(&stored.region).unwrap_or(Region::Cn);
    if stored.access_token.is_empty() {
        return Err(AuthError::invalid(LOGIN_HINT));
    }
    let resolved = if stored.expires_at_ms > now_ms() + EXPIRY_MARGIN_MS {
        Ok(CodeAuth {
            token: stored.access_token.clone(),
            region,
        })
    } else if stored.refresh_token.is_empty() {
        Err(AuthError::invalid(LOGIN_HINT))
    } else {
        refresh(profile, stored, region).await
    }?;
    if let Ok(mut cache) = CACHE.lock() {
        cache.insert(profile.to_string(), (resolved.clone(), SystemTime::now()));
    }
    Ok(resolved)
}

/// 登录态变化（重新登录 / 401 被拒）后清缓存，下个请求重新取。
///
/// 传档案时只清那一条：A 账号被拒不该让 B 账号也跟着重读盘。
pub(crate) fn invalidate(profile: Option<&str>) {
    if let Ok(mut cache) = CACHE.lock() {
        match profile.map(str::trim).filter(|value| !value.is_empty()) {
            Some(profile) => {
                cache.remove(profile);
            }
            None => cache.clear(),
        }
    }
}

fn cached(profile: &str) -> Option<CodeAuth> {
    let cache = CACHE.lock().ok()?;
    let (auth, at) = cache.get(profile)?;
    (at.elapsed().ok()? < CACHE_TTL).then(|| auth.clone())
}

/// 用自管 refresh token 换新（自己的 token，轮换无副作用）。
async fn refresh(profile: &str, stored: StoredAuth, region: Region) -> Result<CodeAuth, AuthError> {
    let form = [
        ("grant_type", "refresh_token"),
        ("refresh_token", stored.refresh_token.as_str()),
        ("client_id", CLIENT_ID),
        ("scope", SCOPE),
        ("audience", AUDIENCE),
    ];
    let client = crate::http::client();
    let body = post_form(
        &client,
        &format!("{}/oauth2/token", region.account_origin()),
        &form,
    )
    .await
    .map_err(|error| AuthError::unreachable(error))?;
    // 响应能解析但没有 token：网关不认这枚 refresh token，属凭据失效。
    let grant = parse_token_grant(&body, now_ms())
        .ok_or_else(|| AuthError::invalid("MiniMax 登录态已失效，请重新登录"))?;
    let next = StoredAuth {
        region: region.as_str().to_string(),
        access_token: grant.access_token,
        refresh_token: grant.refresh_token,
        expires_at_ms: grant.expires_at_ms,
    };
    save_profile(profile, &next);
    Ok(CodeAuth {
        token: next.access_token,
        region,
    })
}

/* ---------- OAuth 小工具 ---------- */

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0)
}

/// 最小 base64url 编码（无填充）：只用于 PKCE 的 verifier/challenge（各 32 字节）。
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let byte0 = chunk[0] as u32;
        let byte1 = *chunk.get(1).unwrap_or(&0) as u32;
        let byte2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (byte0 << 16) | (byte1 << 8) | byte2;
        out.push(ALPHABET[(triple >> 18) as usize & 0x3f] as char);
        out.push(ALPHABET[(triple >> 12) as usize & 0x3f] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[(triple >> 6) as usize & 0x3f] as char);
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[triple as usize & 0x3f] as char);
        }
    }
    out
}

fn pkce_pair() -> (String, String) {
    use rand::Rng;
    let mut raw = [0u8; 32];
    rand::rng().fill_bytes(&mut raw);
    let verifier = base64url(&raw);
    let challenge = base64url(&Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

/// 状态码是不是「服务暂时不可达」（不是凭据问题）。
///
/// 5xx 与 429 走这条：网关抽风或限流，凭据本身可能完全有效。
/// 400（invalid_grant）不在此列——那才是真正的凭据失效。
fn is_transient_status(status: u16) -> bool {
    (500..=599).contains(&status) || status == 429
}

/// 表单 POST → JSON。网络/解析错误统一转可读中文。
///
/// **5xx 与 429 单独短路**：这类响应体常常也是合法 JSON（如
/// `{"error":"temporarily_unavailable"}`），若放行到解析层，调用方会把它
/// 当成「响应里没有 token」→ 判成凭据失效（401），而账号其实只是暂时抽风。
///
/// client 走参数：测试要连本机 127.0.0.1 的服务，必须 `no_proxy`——
/// reqwest 0.12 默认探测 Windows 系统代理（WinINET），会把 127.0.0.1
/// 也发给代理外拨，直接 dns error。
async fn post_form(
    client: &reqwest::Client,
    url: &str,
    form: &[(&str, &str)],
) -> Result<Value, String> {
    let response = client
        .post(url)
        .timeout(HTTP_TIMEOUT)
        .header("accept", "application/json")
        .form(form)
        .send()
        .await
        .map_err(|error| format!("连接 MiniMax 账号服务失败：{error}"))?;
    let status = response.status();
    if is_transient_status(status.as_u16()) {
        return Err(format!("账号服务暂时不可用（HTTP {status}）"));
    }
    let text = response
        .text()
        .await
        .map_err(|error| format!("响应读取失败：{error}"))?;
    serde_json::from_str(&text)
        .map_err(|error| format!("响应不是合法 JSON（HTTP {status}）：{error}"))
}

/* ---------- 设备码登录流程 ---------- */

/// 一次设备码授权的中间态（start 产出、poll 消费）。
#[derive(Clone)]
struct LoginFlow {
    region: Region,
    /// 这次登录写入哪个账号档案（start 时定下，poll 收尾沿用）
    profile: String,
    /// 轮询用的字段名 + 码值：标准形态是 `device_code=<device_code>`，
    /// 账号式网关只发 user_code，要求按 `user_code=<user_code>` 轮询
    polling_field: &'static str,
    polling_code: String,
    code_verifier: String,
    expires_at_ms: u64,
}

static FLOW: Mutex<Option<LoginFlow>> = Mutex::new(None);

fn lock_flow() -> std::sync::MutexGuard<'static, Option<LoginFlow>> {
    lock(&FLOW)
}

fn clear_flow() {
    *lock_flow() = None;
}

/// `minimax_code_login_start` 的返回值：浏览器授权所需的信息。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoginStart {
    /// 授权页地址（直接打开；部分网关带 user_code 的完整链接）
    pub verification_uri: String,
    /// 用户码：授权页要求输入时展示
    pub user_code: String,
    /// 下次轮询的建议间隔（毫秒）
    pub poll_interval_ms: u64,
}

/// `minimax_code_login_poll` 的返回值。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoginPoll {
    /// pending | done | failed
    pub status: String,
    /// failed 时的中文原因
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `minimax_code_auth_status` 的返回值（不回 token 明文）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    /// none（从未登录）| valid | expired
    pub state: String,
    /// 到期时间（毫秒时间戳；0 = 未知）
    pub expires_at_ms: u64,
}

/// 发起设备码授权：请求授权码并把流程态存内存（每次 start 覆盖上一次）。
async fn start_login(region: Region, profile: &str) -> Result<LoginStart, String> {
    let profile = profile.trim();
    if profile.is_empty() {
        return Err("请先填写供应商 ID 再登录".into());
    }
    let (verifier, challenge) = pkce_pair();
    let form = [
        ("client_id", CLIENT_ID),
        ("scope", SCOPE),
        ("audience", AUDIENCE),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
    ];
    let client = crate::http::client();
    let body = post_form(
        &client,
        &format!("{}/oauth2/device/code", region.account_origin()),
        &form,
    )
    .await?;
    let now = now_ms();
    let parsed = parse_device_authorization(&body, now).ok_or("授权服务返回的数据不完整")?;

    *lock_flow() = Some(LoginFlow {
        region,
        profile: profile.to_string(),
        polling_field: parsed.polling_field,
        polling_code: parsed.polling_code,
        code_verifier: verifier,
        expires_at_ms: parsed.expires_at_ms,
    });
    Ok(LoginStart {
        verification_uri: parsed.verification_uri,
        user_code: parsed.user_code,
        poll_interval_ms: parsed.interval_ms,
    })
}

/// 轮询一次令牌端点：pending 继续、done 落盘、failed 带中文原因。
async fn poll_login() -> LoginPoll {
    let flow = lock_flow().clone();
    let Some(flow) = flow else {
        return LoginPoll {
            status: "failed".into(),
            error: Some("登录流程未发起".into()),
        };
    };
    if flow.expires_at_ms <= now_ms() {
        clear_flow();
        return LoginPoll {
            status: "failed".into(),
            error: Some("授权码已过期，请重新登录".into()),
        };
    }
    let form = [
        ("grant_type", DEVICE_GRANT_TYPE),
        (flow.polling_field, flow.polling_code.as_str()),
        ("client_id", CLIENT_ID),
        ("code_verifier", flow.code_verifier.as_str()),
    ];
    let client = crate::http::client();
    let body = match post_form(
        &client,
        &format!("{}/oauth2/token", flow.region.account_origin()),
        &form,
    )
    .await
    {
        Ok(body) => body,
        // 传输错误 / 5xx / 429 都是「暂时不可达」：设备码还有效，
        // 下一拍再问即可。报 failed 会让前端 stop() 掉整个流程——
        // 用户明明已在浏览器里授权成功，却因一次网络抖动被判失败、授权码作废。
        Err(error) => {
            log::warn!("MiniMax 设备码轮询暂时不可用（保持轮询）：{error}");
            return LoginPoll {
                status: "pending".into(),
                error: None,
            };
        }
    };
    match classify_token_response(&body, now_ms()) {
        TokenOutcome::Grant(grant) => {
            clear_flow();
            save_profile(
                &flow.profile,
                &StoredAuth {
                    region: flow.region.as_str().to_string(),
                    access_token: grant.access_token,
                    refresh_token: grant.refresh_token,
                    expires_at_ms: grant.expires_at_ms,
                },
            );
            invalidate(Some(&flow.profile));
            LoginPoll {
                status: "done".into(),
                error: None,
            }
        }
        TokenOutcome::Pending => LoginPoll {
            status: "pending".into(),
            error: None,
        },
        TokenOutcome::Denied => {
            clear_flow();
            LoginPoll {
                status: "failed".into(),
                error: Some("已在浏览器里拒绝授权".into()),
            }
        }
        TokenOutcome::Expired => {
            clear_flow();
            LoginPoll {
                status: "failed".into(),
                error: Some("授权码已过期，请重新登录".into()),
            }
        }
        TokenOutcome::Failed(reason) => {
            clear_flow();
            LoginPoll {
                status: "failed".into(),
                error: Some(reason),
            }
        }
    }
}

/// 登录态只读状态（形态，不含明文）。有 refresh token 时按可用展示：
/// 第一次调用会自动换新，不该让用户看到一个马上要过期的红点。
fn auth_status(profile: &str) -> AuthStatus {
    let Some(stored) = load_profile(profile) else {
        return AuthStatus {
            state: "none".into(),
            expires_at_ms: 0,
        };
    };
    let state = if stored.access_token.is_empty() {
        "none"
    } else if stored.expires_at_ms > now_ms() + EXPIRY_MARGIN_MS || !stored.refresh_token.is_empty()
    {
        "valid"
    } else {
        "expired"
    };
    AuthStatus {
        state: state.into(),
        expires_at_ms: stored.expires_at_ms,
    }
}

/* ---------- 纯函数（离线可测） ---------- */

struct DeviceAuthorization {
    /// 轮询令牌端点用的字段名（device_code / user_code）
    polling_field: &'static str,
    polling_code: String,
    user_code: String,
    verification_uri: String,
    expires_at_ms: u64,
    interval_ms: u64,
}

struct TokenGrant {
    access_token: String,
    refresh_token: String,
    expires_at_ms: u64,
}

enum TokenOutcome {
    Grant(TokenGrant),
    Pending,
    Denied,
    Expired,
    Failed(String),
}

/// 解析设备码授权响应。两套形态都要认（客户端 bundle 同款宽容度）：
/// - 标准 OAuth：`device_code` + `expires_in`（秒）+ `interval`（秒）；
/// - 账号式网关：只有 `user_code`（拿它轮询），`expired_in` 可能是绝对毫秒
///   时间戳（>= 1e12 时按剩余时间折算），`interval` 是毫秒。
fn parse_device_authorization(body: &Value, now_ms: u64) -> Option<DeviceAuthorization> {
    let user_code = body
        .get("user_code")
        .and_then(Value::as_str)?
        .trim()
        .to_string();
    if user_code.is_empty() {
        return None;
    }
    let standard = body
        .get("device_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let expired_in = body.get("expired_in").and_then(Value::as_u64);
    let account_style = standard.is_none() && expired_in.is_some();
    // 账号式网关没有 device_code：字段名与码值都用 user_code（客户端同款回退）
    let (polling_field, polling_code) = match standard {
        Some(device_code) => ("device_code", device_code.to_string()),
        None => ("user_code", user_code.clone()),
    };
    // 优先用带码的完整链接（实测两区网关都会给）：用户点开即到授权确认页，
    // 不用再手输 user_code；缺省时回落到纯授权页 + 界面展示码。
    let verification_uri = body
        .get("verification_uri_complete")
        .or_else(|| body.get("verification_uri"))
        .or_else(|| body.get("verification_url"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;

    let ttl_sec = body
        .get("expires_in")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
        .or_else(|| expired_in.map(|value| normalize_account_expiry(value, now_ms)))
        .unwrap_or(DEFAULT_DEVICE_TTL_SEC);
    let interval_ms = body
        .get("interval")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
        .map(|value| if account_style { value } else { value * 1000 })
        .unwrap_or(DEFAULT_POLL_INTERVAL_SEC * 1000);

    Some(DeviceAuthorization {
        polling_field,
        polling_code,
        user_code,
        verification_uri: verification_uri.to_string(),
        expires_at_ms: now_ms.saturating_add(ttl_sec.saturating_mul(1000)),
        interval_ms,
    })
}

/// 账号式 `expired_in`：秒数或绝对毫秒时间戳（见客户端 normalizeAccountExpirySeconds）。
fn normalize_account_expiry(expired_in: u64, now_ms: u64) -> u64 {
    if expired_in < 1_000_000_000_000 {
        return expired_in;
    }
    expired_in.saturating_sub(now_ms) / 1000
}

fn parse_token_grant(body: &Value, now_ms: u64) -> Option<TokenGrant> {
    let access_token = body
        .get("access_token")
        .and_then(Value::as_str)?
        .trim()
        .to_string();
    if access_token.is_empty() {
        return None;
    }
    let expires_in = body
        .get("expires_in")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)?;
    let refresh_token = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
        .to_string();
    Some(TokenGrant {
        access_token,
        refresh_token,
        // saturating：expires_in 来自上游响应，是外部输入——
        // 溢出后回绕成「早已过期」会引发刷新风暴。
        expires_at_ms: now_ms.saturating_add(expires_in.saturating_mul(1000)),
    })
}

/// 令牌端点响应分类：成功体 / pending / slow_down / denied / expired / 其它错误。
fn classify_token_response(body: &Value, now_ms: u64) -> TokenOutcome {
    if let Some(grant) = parse_token_grant(body, now_ms) {
        return TokenOutcome::Grant(grant);
    }
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match status {
        "pending" | "slow_down" => return TokenOutcome::Pending,
        "denied" | "access_denied" => return TokenOutcome::Denied,
        "expired" | "expired_token" => return TokenOutcome::Expired,
        _ => {}
    }
    match body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or_default()
    {
        "authorization_pending" | "slow_down" => TokenOutcome::Pending,
        "access_denied" => TokenOutcome::Denied,
        "expired_token" => TokenOutcome::Expired,
        "" => TokenOutcome::Failed("授权服务返回了无法识别的响应".into()),
        other => TokenOutcome::Failed(format!("授权失败（{other}）")),
    }
}

/* ---------- Tauri 命令 ---------- */

#[tauri::command]
pub async fn minimax_code_login_start(
    app: tauri::AppHandle,
    region: String,
    provider_id: String,
) -> Result<LoginStart, String> {
    let region = Region::from_str(&region).unwrap_or(Region::Cn);
    let profile = crate::quota::account_profile_for_provider(&app, &provider_id);
    start_login(region, &profile).await
}

#[tauri::command]
pub async fn minimax_code_login_poll() -> Result<LoginPoll, String> {
    Ok(poll_login().await)
}

#[tauri::command]
pub async fn minimax_code_auth_status(
    app: tauri::AppHandle,
    provider_id: String,
) -> Result<AuthStatus, String> {
    let profile = crate::quota::account_profile_for_provider(&app, &provider_id);
    Ok(auth_status(&profile))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_matches_reference_vectors() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn pkce_pair_shapes() {
        let (verifier, challenge) = pkce_pair();
        // 32 字节 → 43 字符无填充 base64url
        assert_eq!(verifier.len(), 43);
        assert!(verifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'));
        assert_eq!(challenge.len(), 43);
    }

    #[test]
    fn device_authorization_standard_shape() {
        let body = serde_json::json!({
            "device_code": "dc-1",
            "user_code": "ABCD-EFGH",
            "verification_uri": "https://account.minimax.cn/device",
            "verification_uri_complete": "https://account.minimax.cn/device?code=ABCD-EFGH",
            "expires_in": 600,
            "interval": 5,
        });
        let parsed = parse_device_authorization(&body, 1_000).unwrap();
        assert_eq!(parsed.polling_field, "device_code");
        assert_eq!(parsed.polling_code, "dc-1");
        assert_eq!(parsed.user_code, "ABCD-EFGH");
        // 带码的完整链接优先：用户点开即到确认页
        assert_eq!(
            parsed.verification_uri,
            "https://account.minimax.cn/device?code=ABCD-EFGH"
        );
        assert_eq!(parsed.expires_at_ms, 1_000 + 600_000);
        assert_eq!(parsed.interval_ms, 5_000);
    }

    /// 账号式网关：没有 device_code（用 user_code 轮询）、interval 是毫秒、
    /// expired_in 可能是绝对时间戳。
    #[test]
    fn device_authorization_account_style() {
        let now = 1_700_000_000_000u64;
        let body = serde_json::json!({
            "user_code": "ABCD",
            "verification_uri": "https://account.minimax.cn/device",
            "expired_in": now + 300_000,
            "interval": 5000,
        });
        let parsed = parse_device_authorization(&body, now).unwrap();
        assert_eq!(parsed.polling_field, "user_code");
        assert_eq!(parsed.polling_code, "ABCD");
        assert_eq!(parsed.interval_ms, 5000);
        assert_eq!(parsed.expires_at_ms, now + 300_000);
    }

    #[test]
    fn device_authorization_rejects_incomplete() {
        // 没有 user_code / 没有 verification_uri 一律不认
        assert!(
            parse_device_authorization(&serde_json::json!({ "device_code": "dc" }), 1).is_none()
        );
        assert!(parse_device_authorization(
            &serde_json::json!({ "user_code": "U", "device_code": "D" }),
            1
        )
        .is_none());
    }

    #[test]
    fn token_response_classification() {
        let now = 1_000_000u64;
        let grant = serde_json::json!({
            "access_token": "mmoat_x",
            "refresh_token": "mmort_x",
            "token_type": "Bearer",
            "expires_in": 3600,
            "scope": "agent.default",
        });
        match classify_token_response(&grant, now) {
            TokenOutcome::Grant(parsed) => {
                assert_eq!(parsed.access_token, "mmoat_x");
                assert_eq!(parsed.refresh_token, "mmort_x");
                assert_eq!(parsed.expires_at_ms, now + 3_600_000);
            }
            _ => panic!("应识别为成功授权"),
        }
        for body in [
            serde_json::json!({ "status": "pending" }),
            serde_json::json!({ "error": "authorization_pending" }),
            serde_json::json!({ "error": "slow_down" }),
        ] {
            assert!(
                matches!(classify_token_response(&body, now), TokenOutcome::Pending),
                "{body}"
            );
        }
        for body in [
            serde_json::json!({ "status": "denied" }),
            serde_json::json!({ "error": "access_denied" }),
        ] {
            assert!(
                matches!(classify_token_response(&body, now), TokenOutcome::Denied),
                "{body}"
            );
        }
        for body in [
            serde_json::json!({ "status": "expired" }),
            serde_json::json!({ "error": "expired_token" }),
        ] {
            assert!(
                matches!(classify_token_response(&body, now), TokenOutcome::Expired),
                "{body}"
            );
        }
        assert!(matches!(
            classify_token_response(&serde_json::json!({ "error": "invalid_grant" }), now),
            TokenOutcome::Failed(_)
        ));
        // 缺 refresh_token 的成功体仍算授权成功（后续刷新会提示重新登录）
        match classify_token_response(
            &serde_json::json!({ "access_token": "t", "expires_in": 60 }),
            now,
        ) {
            TokenOutcome::Grant(parsed) => assert_eq!(parsed.refresh_token, ""),
            _ => panic!("无 refresh_token 的成功体仍应识别为授权成功"),
        }
    }

    #[test]
    fn region_roundtrip_and_origins() {
        assert_eq!(Region::from_str("cn"), Some(Region::Cn));
        assert_eq!(Region::from_str("en"), Some(Region::En));
        assert_eq!(Region::from_str("jp"), None);
        assert_eq!(Region::Cn.account_origin(), "https://account.minimax.cn");
        assert_eq!(Region::En.account_origin(), "https://account.minimax.io");
    }

    /// 凭据文件按 camelCase 落盘/读回；老文件缺 refresh_token 不解析失败。
    #[test]
    fn store_roundtrip_keeps_camel_case() {
        let stored = StoredAuth {
            region: "cn".into(),
            access_token: "mmoat_a".into(),
            refresh_token: "mmort_a".into(),
            expires_at_ms: 123,
        };
        let text = serde_json::to_string(&stored).unwrap();
        assert!(text.contains("\"accessToken\":\"mmoat_a\""), "{text}");
        let back: StoredAuth = serde_json::from_str(&text).unwrap();
        assert_eq!(back.expires_at_ms, 123);
        let legacy: StoredAuth =
            serde_json::from_str(r#"{"region":"cn","accessToken":"a","expiresAtMs":1}"#).unwrap();
        assert_eq!(legacy.refresh_token, "");
    }

    /// expires_in 来自上游响应（外部输入）：溢出必须夹住，
    /// 否则回绕成「早已过期」引发刷新风暴。
    #[test]
    fn token_grant_expiry_saturates_instead_of_wrapping() {
        let body = serde_json::json!({
            "access_token": "t",
            "expires_in": u64::MAX,
        });
        let grant = parse_token_grant(&body, 1_000).unwrap();
        assert_eq!(grant.expires_at_ms, u64::MAX);

        // now 本身接近上限时也不能回绕
        let near_max = u64::MAX - 10;
        let grant = parse_token_grant(&body, near_max).unwrap();
        assert_eq!(grant.expires_at_ms, u64::MAX);
    }

    /// 错误分类：凭据失效与服务不可达必须能区分开——
    /// 前者回 401 引导重新登录，后者回 502 让客户端重试。
    #[test]
    fn auth_error_distinguishes_invalid_from_unreachable() {
        let invalid = AuthError::invalid("请重新登录");
        assert!(invalid.needs_login());
        assert_eq!(invalid.message(), "请重新登录");

        let unreachable = AuthError::unreachable("连接失败");
        assert!(!unreachable.needs_login());
        assert_eq!(unreachable.message(), "连接失败");
    }

    /// 刷新必须单飞：refresh token 是一次性的，并发刷新会互相顶掉。
    /// 断言锁真的互斥（临界区不重叠），而不是「任务都跑完了」。
    #[tokio::test]
    async fn refresh_lock_is_mutually_exclusive() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;

        let inside = Arc::new(AtomicBool::new(false));
        let overlapped = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();

        for _ in 0..4 {
            let inside = inside.clone();
            let overlapped = overlapped.clone();
            handles.push(tokio::spawn(async move {
                let _guard = super::REFRESH_LOCK.lock().await;
                // 临界区内发现别人也在里面 → 锁没起作用
                if inside.swap(true, Ordering::SeqCst) {
                    overlapped.fetch_add(1, Ordering::SeqCst);
                }
                // 让出一次执行权，逼出并发场景
                tokio::task::yield_now().await;
                inside.store(false, Ordering::SeqCst);
            }));
        }
        for handle in handles {
            handle.await.unwrap();
        }

        assert_eq!(overlapped.load(Ordering::SeqCst), 0, "刷新锁没有互斥");
    }

    /// 5xx / 429 是「服务暂时不可达」，不是凭据失效——
    /// 它们的响应体常常也是合法 JSON（{"error":"temporarily_unavailable"}），
    /// 放行到解析层会被判成「没拿到 token」→ 401，把网关抖动说成凭据死亡。
    #[test]
    fn transient_status_is_not_credential_problem() {
        for status in [429, 500, 502, 503, 504] {
            assert!(is_transient_status(status), "{status} 应算暂时不可达");
        }
        // 400（invalid_grant）与其它 4xx 才是凭据问题
        for status in [400, 401, 403, 404] {
            assert!(!is_transient_status(status), "{status} 不应算暂时不可达");
        }
    }

    /// Debug 不得显形 token：任何 `{:?}` 都会进日志。
    #[test]
    fn debug_output_redacts_tokens() {
        let auth = CodeAuth {
            token: "secret-access-token".into(),
            region: Region::Cn,
        };
        let text = format!("{auth:?}");
        assert!(!text.contains("secret-access-token"), "{text}");

        let stored = StoredAuth {
            region: "cn".into(),
            access_token: "mmoat_secret".into(),
            refresh_token: "mmort_secret".into(),
            expires_at_ms: 1,
        };
        let text = format!("{stored:?}");
        assert!(!text.contains("mmoat_secret"), "{text}");
        assert!(!text.contains("mmort_secret"), "{text}");
    }

    /// 端到端：503 + 合法 JSON 错误体必须被 post_form 短路成 Err，
    /// 而不是解析成功后再被上层判成「凭据失效」。
    #[tokio::test]
    async fn post_form_short_circuits_server_error_with_json_body() {
        use axum::http::StatusCode;
        use axum::response::IntoResponse;

        // 本机开了系统代理时，reqwest 0.12 会把 127.0.0.1 也发给代理外拨
        // （它默认探测 WinINET），本地测试服务会变成 dns error。
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("构建测试客户端失败");
        let router = axum::Router::new().route(
            "/oauth2/token",
            axum::routing::post(|| async {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    r#"{"error":"temporarily_unavailable"}"#,
                )
                    .into_response()
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("local_addr").port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let url = format!("http://127.0.0.1:{port}/oauth2/token");
        let error = post_form(&client, &url, &[("grant_type", "refresh_token")])
            .await
            .expect_err("503 必须短路成 Err");
        assert!(error.contains("暂时不可用"), "{error}");
        assert!(error.contains("503"), "{error}");

        server.abort();
    }

    /// 400（invalid_grant）不短路：它要走到解析层，由上层判成凭据失效。
    #[tokio::test]
    async fn post_form_keeps_client_error_for_credential_diagnosis() {
        use axum::http::StatusCode;
        use axum::response::IntoResponse;

        // 本机开了系统代理时，reqwest 0.12 会把 127.0.0.1 也发给代理外拨
        // （它默认探测 WinINET），本地测试服务会变成 dns error。
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("构建测试客户端失败");
        let router = axum::Router::new().route(
            "/oauth2/token",
            axum::routing::post(|| async {
                (StatusCode::BAD_REQUEST, r#"{"error":"invalid_grant"}"#).into_response()
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("local_addr").port();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let url = format!("http://127.0.0.1:{port}/oauth2/token");
        // 不短路：body 解析成功，由 classify_token_response 判成 Failed
        let body = post_form(&client, &url, &[("grant_type", "refresh_token")])
            .await
            .expect("400 不该被短路");
        assert_eq!(
            body.get("error").and_then(|v| v.as_str()),
            Some("invalid_grant")
        );

        server.abort();
    }

    /// 两把账号各登各的：写 A 不许动 B，读 A 不许读到 B。
    #[test]
    fn store_keeps_profiles_isolated() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-mcode-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("minimax-code-auth.json");

        let auth = |token: &str| StoredAuth {
            region: "cn".into(),
            access_token: token.into(),
            refresh_token: format!("{token}-refresh"),
            expires_at_ms: 42,
        };
        save_profile_at(&path, "minimax", &auth("token-a"));
        save_profile_at(&path, "minimax-wu", &auth("token-b"));

        let store = load_store_from(&path);
        assert_eq!(store.get("minimax").unwrap().access_token, "token-a");
        assert_eq!(store.get("minimax-wu").unwrap().access_token, "token-b");

        // 覆盖写 A：B 必须原样还在
        save_profile_at(&path, "minimax", &auth("token-a2"));
        let store = load_store_from(&path);
        assert_eq!(store.get("minimax").unwrap().access_token, "token-a2");
        assert_eq!(store.get("minimax-wu").unwrap().access_token, "token-b");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 升级前的扁平文件（全局一把会话）按内置档案收编：老用户不用重登。
    #[test]
    fn legacy_flat_store_is_adopted_by_the_builtin_profile() {
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-mcode-legacy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("minimax-code-auth.json");
        std::fs::write(
            &path,
            r#"{"region":"cn","accessToken":"old-token","refreshToken":"old-refresh","expiresAtMs":99}"#,
        )
        .unwrap();

        let store = load_store_from(&path);
        let adopted = store.get(LEGACY_PROFILE).expect("老文件该归到内置档案");
        assert_eq!(adopted.access_token, "old-token");
        assert_eq!(store.len(), 1, "不该凭空多出别的档案");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 读不到 / 坏文件一律按「未登录」处理，不 panic（凭据是可缺失资源）。
    #[test]
    fn missing_or_broken_store_reads_as_logged_out() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-mcode-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(load_store_from(&dir.join("absent.json")).is_empty());

        let broken = dir.join("broken.json");
        std::fs::write(&broken, "{not json").unwrap();
        assert!(load_store_from(&broken).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
