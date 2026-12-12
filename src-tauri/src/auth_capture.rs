//! 登录抓取账号 token（按供应商可配置）：内嵌浏览器窗口加载**该供应商的登录页**，
//! 注入脚本按配置的字段名（localStorage key / cookie 名）取回 token，缺失时可选
//! 通用探测（三段式 JWT / Bearer 前缀）。
//!
//! 回传双通道（远程页面没有 Tauri API）：
//! - 主：脚本导航到同源标记 URL，Rust 侧 `on_navigation` 拦截（URL 容量 2000+，
//!   长 token 与诊断清单都装得下，导航被终止不会真的发请求）；
//! - 兜底：窗口标题（~256 字符上限，长载荷会被截断，解码失败必须留痕）。
//!
//! 落盘：应用私有配置目录 `account-tokens.json`（按 providerId 分键，凭据不进
//! webview localStorage）。下游消费（配额登录态接口等）按供应商取用。
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{Emitter, Manager};

/// 标题回传前缀（兜底通道）：`ZTOKEN::<urlencoded json>`
const TITLE_PREFIX: &str = "ZTOKEN::";
/// 诊断回传前缀：较长时间没有候选时上报页面存储清单（key + 值长度 + 前缀），
/// 用于弄清该供应商把登录凭据放在哪
const DIAG_PREFIX: &str = "ZDIAG::";
/// 主回传通道：脚本导航到该标记路径（query 带数据），Rust 侧 on_navigation 拦截
const CAPTURE_MARKER: &str = "__ompdesktop_capture__";
/// 登录窗口尺寸（逻辑像素）
const WINDOW_SIZE: (f64, f64) = (1020.0, 720.0);
/// 捕获配置文件名（应用私有配置目录；凭据文件名在读取层 account_tokens）
const PROFILES_FILE: &str = "login-capture-profiles.json";

/// 一个供应商的登录捕获档案：登录页地址 + 取回哪个字段
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct LoginCaptureProfile {
    pub provider_id: String,
    /// 显示名（按钮与列表用）
    pub label: String,
    /// 登录页地址（登录窗口直接加载）
    pub login_url: String,
    /// 期望的 token 字段名（localStorage key 或 cookie 名，按精确匹配优先）
    pub token_keys: Vec<String>,
    /// 未配置字段名时是否启用通用探测（三段式 JWT / Bearer 前缀）
    pub detect_jwt: bool,
    /// 通用探测的最小长度（防止把普通长字符串当 token）
    pub min_length: usize,
    /// 登录窗口标题
    pub window_title: String,
}

impl Default for LoginCaptureProfile {
    fn default() -> Self {
        Self {
            provider_id: String::new(),
            label: String::new(),
            login_url: String::new(),
            token_keys: Vec::new(),
            detect_jwt: true,
            min_length: 80,
            window_title: "登录账号".to_string(),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CapturedCredential {
    /// token 明文（只落应用私有目录，不 emit 给前端展示）
    pub token: String,
    /// 来源标注：`localStorage:<key>` / `cookie:<key>` / `detect`
    pub source: String,
    /// 捕获时刻（RFC3339 UTC）
    pub captured_at: String,
    /// 同一页面上的其余候选：`<localStorage/cookie 字段名> → 明文`。
    /// 单 token 的供应商用不到；需要**多把凭据同时在场**的场景（如重置接口的
    /// 账号 JWT + 业务 token）从这里取，避免为它们再开一套捕获机制。
    #[serde(default)]
    pub extras: BTreeMap<String, String>,
}

/// JWT 的第二段（payload）→ JSON。解不出返回 None。
///
/// **无签名校验**：调用方都只读 payload 做形态判断（是否匿名、是否过期、
/// 是否同一账号），不验证真伪——验证是服务端的事。
/// 同时吃 URL-safe 与标准 base64：有的 JWT 用带 `+` `/` 与填充的形式。
fn jwt_payload(segment: &str) -> Option<Value> {
    let payload_part = segment.trim().split('.').nth(1)?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_part)
        .ok()
        .or_else(|| {
            base64::engine::general_purpose::STANDARD
                .decode(payload_part)
                .ok()
        })?;
    serde_json::from_str::<Value>(&String::from_utf8(decoded).ok()?).ok()
}

/// 这个令牌是不是「匿名设备令牌」（登录前 `RegisterDevice` 颁发的那个）。
///
/// **为什么必须拦**：StepFun 控制台前端一初始化就调 `RegisterDevice`，Cookie 罐里
/// 立刻出现一把 `Oasis-Token`（JWT payload 是 `activated:false / mode:1 / age:1`）。
/// 抓取轮询每秒读一次罐，第一发就命中它并落盘——用户以为登录成功，实际存的是
/// 设备令牌，`QueryStepPlanRateLimit` 恒定回 `not a logined oasis account`。
///
/// 令牌形态：单个 JWT，或 `access...refresh` 复合（StepFun 的 `combinedToken`）。
/// 两个半段都可能是设备令牌，任一解出 `activated === false` 即判匿名。
///
/// **判据要松**：只在**能确定解出** `activated:false` 时才拒。解不出（非 JWT、
/// 字段缺失、格式变化）一律放行——宁可偶尔抓错，也不能把正常凭据拦在门外。
pub fn is_anonymous_device_token(token: &str) -> bool {
    token
        .split("...")
        .filter_map(jwt_payload)
        .any(|payload| payload.get("activated").and_then(Value::as_bool) == Some(false))
}

/// 会话段（第一个 `...` 半段）的 `exp`，unix 秒。解不出返回 None。
///
/// **只取第一段**：StepFun 的 `Oasis-Token` 是 `access...refresh` 复合 token，
/// 服务端认的是会话段，设备段有 30 天寿命、永远新鲜，看它会把「早该续期的会话」
/// 判成「还能用」。单段 JWT 只有一段，`nth(0)` 自然落在它身上。
pub(crate) fn session_exp_unix(token: &str) -> Option<i64> {
    let payload = jwt_payload(token.split("...").next()?)?;
    payload.get("exp").and_then(Value::as_i64).or_else(|| {
        payload
            .get("exp")
            .and_then(Value::as_str)
            .and_then(|raw| raw.trim().parse().ok())
    })
}

/// 会话段的 `oasis_id`（账号标识）。JSON 里可能是数字或字符串，两种都认。
///
/// 用途是续期后比对「换出来的还是不是同一个账号」：设备段满 30 天失效后，
/// 服务端不报错，而是**静默签发一把匿名 token**（`activated:false`、
/// `oasis_id` 也变），只看 `activated` 拦不住这种「续期成功但换了人」。
pub(crate) fn token_oasis_id(token: &str) -> Option<String> {
    let payload = jwt_payload(token.split("...").next()?)?;
    match payload.get("oasis_id")? {
        Value::String(value) => Some(value.trim().to_string()).filter(|value| !value.is_empty()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

/// 这把登录态是不是**会话段已过期**。
///
/// **只认 `...` 复合形态**：这是 StepFun `combinedToken`（`access...refresh`）的形状。
/// 单段 JWT 与非 JWT 一律返回 false——判据从松：读不出 exp 的东西不该被当成过期，
/// 否则将来换个供应商存了个别的形态就被误拦在门外。
/// 同理设备段过期不算：`session_exp_unix` 只看会话段，会话段活着就能续。
pub fn is_expired_session_token(token: &str, now_unix: i64) -> bool {
    if !token.contains("...") {
        return false;
    }
    match session_exp_unix(token) {
        Some(exp) => exp <= now_unix,
        None => false,
    }
}

fn profiles_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(PROFILES_FILE))
        .map_err(|error| format!("获取应用配置目录失败：{error}"))
}

/// MiniMax 捕获档案里的供应商标识（登录页是 platform.minimaxi.com）
pub(crate) const MINIMAX_PROFILE_ID: &str = "minimax";
/// MiniMax 控制台的两个登录态字段名。取自控制台前端产物（模块 44738 的
/// `ACCESS_TOKEN_KEY` 与 `removeTokenCookie`），不是猜的；两把缺一不可
/// （quota/minimax_reset.rs）。
pub(crate) const KEY_MINIMAX_ACCESS_TOKEN: &str = "access_token";
pub(crate) const KEY_MINIMAX_SESSION_COOKIE: &str = "_token";
/// StepFun 捕获档案里的供应商标识（登录页是 platform.stepfun.com）
pub(crate) const STEP_PROFILE_ID: &str = "stepfun";

/// 内置档案：首次运行时落盘，用户可在模型管理里改 URL 与字段名
fn builtin_profiles() -> Vec<LoginCaptureProfile> {
    vec![
        LoginCaptureProfile {
            provider_id: "zhipu".into(),
            label: "智谱".into(),
            login_url: "https://bigmodel.cn/usercenter/info".into(),
            token_keys: vec!["bigmodel_token_production".into()],
            detect_jwt: true,
            min_length: 80,
            window_title: "登录智谱账号".into(),
        },
        // 智谱 Coding Plan 的「可重置额度」需要两把凭据同时在场（quota/zcode_reset.rs）：
        // 账号 JWT 与业务 access token 缺一不可（实测：只给 JWT → 400，只给 token → 401）。
        // 两者都挂在登录后的站点存储里，所以一次抓取把字段名配全即可。
        LoginCaptureProfile {
            provider_id: "zcode".into(),
            label: "ZCode 账号".into(),
            login_url: "https://zcode.z.ai/cn/rewards".into(),
            token_keys: vec![
                "zcodejwttoken".into(),
                "oauth:bigmodel:access_token".into(),
                "oauth:zai:access_token".into(),
            ],
            detect_jwt: false,
            min_length: 40,
            window_title: "登录 ZCode 账号".into(),
        },
        // MiniMax 编程套餐的「额度重置券」需要两把控制台登录态同时在场
        // （quota/minimax_reset.rs）：`access_token` 放 localStorage、`_token` 放
        // Cookie，缺一把都被服务端拒成 1004 not login（2026-10-15 实测：
        // API Key 无论怎么带头都过不去，所以只能抓控制台会话）。
        // 字段名取自控制台前端产物（模块 44738 的 ACCESS_TOKEN_KEY 与
        // removeTokenCookie），不是猜的。
        LoginCaptureProfile {
            provider_id: MINIMAX_PROFILE_ID.into(),
            label: "MiniMax 账号".into(),
            login_url: "https://platform.minimaxi.com/console/usage".into(),
            token_keys: vec![
                KEY_MINIMAX_ACCESS_TOKEN.into(),
                KEY_MINIMAX_SESSION_COOKIE.into(),
            ],
            detect_jwt: false,
            min_length: 20,
            window_title: "登录 MiniMax 账号".into(),
        },
        // StepFun（阶跃星辰）Step Plan 订阅额度只在控制台登录态下可见
        // （`QueryStepPlanRateLimit`，Oasis-Token Cookie 鉴权）；按量计费的
        // 账户余额走 API Key，不在这条链上。
        // `Oasis-Webid` 与 token 所属设备不一致时服务端回 401
        // "oasis-token is embezzled"（CodexBar / Pulse 两个参考实现实证），
        // 所以一并抓；抓不到不阻塞——Cookie 罐里那把 Oasis-Token 才是必选项。
        //
        // **登录页用 `/account-overview`**：`/plan-usage` 已下线（实测 404），
        // 打开就是一个 not-found 页，用户根本登不进去；账户金额 / Credit 用量
        // 那张页面在 `/account-overview`（2026-11-02 实测，控制台路由表见
        // 前端产物里的 `personal` 菜单组）。
        LoginCaptureProfile {
            provider_id: STEP_PROFILE_ID.into(),
            label: "StepFun 账号".into(),
            login_url: "https://platform.stepfun.com/account-overview".into(),
            token_keys: vec!["Oasis-Token".into(), "Oasis-Webid".into()],
            detect_jwt: false,
            min_length: 20,
            window_title: "登录 StepFun 账号".into(),
        },
    ]
}

/// 读取捕获档案；文件缺失时用内置档案初始化落盘
fn load_profiles(app: &tauri::AppHandle) -> Result<Vec<LoginCaptureProfile>, String> {
    let path = profiles_path(app)?;
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let profiles = builtin_profiles();
            save_profiles(app, &profiles)?;
            return Ok(profiles);
        }
        Err(error) => return Err(format!("读取捕获档案失败：{error}")),
    };
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let profiles: Vec<LoginCaptureProfile> =
        serde_json::from_str(&text).map_err(|error| format!("解析捕获档案失败：{error}"))?;
    let (profiles, changed) = merge_missing_builtin_profiles(profiles);
    if changed {
        save_profiles(app, &profiles)?;
    }
    Ok(profiles)
}

/// 补齐**缺失的内置档案**，返回（合并后列表, 是否需要回写）。
///
/// 档案文件只在缺失时初始化，所以后加的内置档案对老用户永远缺席——结果是
/// 「代码里明明有 MiniMax，用户那边怎么点都抓不到凭据」。这里把缺失的补上，
/// 只补不存在的 provider_id，绝不覆盖用户在设置里改过的内容。
///
/// **唯一的例外是已知死链**：内置档案的登录页地址改了（StepFun 的
/// `/plan-usage` 实测已 404），老用户文件里还留着旧地址，打开就是 not-found 页，
/// 永远登不进去。这种地址按内置值纠正——它不是用户偏好，是失效的下游 URL。
/// 只在校正值仍是那个已知死链时才动，用户自己改成别的地址不碰。
///
/// 纯函数：合并规则要能离线验证，老用户的档案文件长什么样不该靠「跑一次看看」。
fn merge_missing_builtin_profiles(
    mut profiles: Vec<LoginCaptureProfile>,
) -> (Vec<LoginCaptureProfile>, bool) {
    let mut changed = false;
    for builtin in builtin_profiles() {
        match profiles
            .iter_mut()
            .find(|item| item.provider_id.trim() == builtin.provider_id)
        {
            Some(existing) => {
                if is_stale_builtin_url(existing.provider_id.trim(), &existing.login_url) {
                    log::info!(
                        "捕获档案 {} 的登录页 {} 已失效，纠正为 {}",
                        existing.provider_id,
                        existing.login_url,
                        builtin.login_url
                    );
                    existing.login_url = builtin.login_url.clone();
                    changed = true;
                }
            }
            None => {
                profiles.push(builtin);
                changed = true;
            }
        }
    }
    (profiles, changed)
}

/// 已落盘的内置档案登录页是不是**已知失效的下游地址**（该改但用户没主动改过）。
///
/// 与「用户自己填的地址」的区别：这里是内置档案曾经用过的地址，现已验证不可用。
/// 换成按 provider 精确匹配而非模糊包含，免得把用户自己配的同类路径也改掉。
fn is_stale_builtin_url(provider_id: &str, login_url: &str) -> bool {
    const STALE_STEPFUN_URL: &str = "https://platform.stepfun.com/plan-usage";
    provider_id == STEP_PROFILE_ID && login_url.trim() == STALE_STEPFUN_URL
}

fn save_profiles(app: &tauri::AppHandle, profiles: &[LoginCaptureProfile]) -> Result<(), String> {
    let path = profiles_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
    }
    let text = serde_json::to_string_pretty(profiles)
        .map_err(|error| format!("序列化捕获档案失败：{error}"))?;
    crate::file_storage::atomic_write(&path, text.as_bytes())
}

#[tauri::command]
pub fn login_capture_profiles_get(
    app: tauri::AppHandle,
) -> Result<Vec<LoginCaptureProfile>, String> {
    load_profiles(&app)
}

#[tauri::command]
pub fn login_capture_profiles_set(
    app: tauri::AppHandle,
    profiles: Vec<LoginCaptureProfile>,
) -> Result<(), String> {
    for profile in &profiles {
        if profile.provider_id.trim().is_empty() {
            return Err("捕获档案缺少供应商标识".into());
        }
        if profile.login_url.trim().is_empty() {
            return Err(format!("「{}」缺少登录页地址", profile.label));
        }
    }
    save_profiles(&app, &profiles)
}

/// 已捕获凭据的元信息（按供应商；token 不回传明文，只报存在性）
#[tauri::command]
pub fn account_token_status(app: tauri::AppHandle) -> Result<Value, String> {
    let path = crate::account_tokens::tokens_path(&app)?;
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(serde_json::json!({}))
        }
        Err(error) => return Err(format!("读取登录凭据失败：{error}")),
    };
    let saved: BTreeMap<String, Value> = serde_json::from_str(&text).unwrap_or_default();
    // 只回报元信息：token 值不进 webview
    let mut out = serde_json::Map::new();
    for (provider_id, item) in saved {
        out.insert(
            provider_id,
            serde_json::json!({
                "source": item.get("source").and_then(Value::as_str).unwrap_or(""),
                "capturedAt": item.get("capturedAt").and_then(Value::as_str).unwrap_or(""),
                // 「登录的是哪个账号」：登错账号时这是唯一可核对的信息。
                // 主 token 多半是会话 JWT；Cookie 通道抓到的非 JWT 值时退回 extras 里的 JWT。
                "accountLabel": account_label_of(&item),
            }),
        );
    }
    Ok(Value::Object(out))
}

/// 从一条已存凭据里解出脱敏账号标识；解不出返回空串（不是错误）。
fn account_label_of(item: &Value) -> String {
    let mut candidates: Vec<&str> = Vec::new();
    if let Some(token) = item.get("token").and_then(Value::as_str) {
        candidates.push(token);
    }
    if let Some(extras) = item.get("extras").and_then(Value::as_object) {
        candidates.extend(extras.values().filter_map(Value::as_str));
    }
    for candidate in candidates {
        let label = crate::quota::zcode_reset::jwt_account_label(candidate);
        if !label.is_empty() {
            return label;
        }
    }
    String::new()
}

/// 供配额查询复用：按供应商读已捕获的登录 token 明文（转发到读取层，旧调用点不变）
pub use crate::account_tokens::read_captured_token;

/// 登录抓取允许采集的 host：登录页与网关域的精确域名及其父域。
///
/// 登录窗口会随用户点击导航到任意第三方页面；探针若照常扫描，对方只要往
/// localStorage 种一个 JWT（`detect_jwt` 档案）就能借探针的合法 nonce 回传，
/// nonce 本身拦不住。采集范围因此限定在档案登录域与已知网关域。
fn capture_allowed_hosts(login: &tauri::Url) -> Vec<String> {
    let mut hosts: Vec<String> = Vec::new();
    let mut push = |url: &tauri::Url| {
        let Some(host) = url.host_str() else { return };
        let host = host.trim().to_ascii_lowercase();
        if host.is_empty() || hosts.contains(&host) {
            return;
        }
        hosts.push(host.clone());
        if let Some(parent) = registrable_parent(&host) {
            if !hosts.contains(&parent) {
                hosts.push(parent);
            }
        }
    };
    push(login);
    if let Ok(gateway) = tauri::Url::parse(crate::quota::minimax_reset::GATEWAY_ORIGIN) {
        push(&gateway);
    }
    hosts
}

fn registrable_parent(host: &str) -> Option<String> {
    let labels = host.split('.').collect::<Vec<_>>();
    if labels.len() < 3 {
        return None;
    }
    let suffix = format!("{}.{}", labels[labels.len() - 2], labels[labels.len() - 1]);
    // 公共后缀下的站点不能按最后两段放行，否则同后缀的任何页面都算登录域。
    const SHARED_SUFFIXES: &[&str] = &[
        "co.uk",
        "org.uk",
        "ac.uk",
        "com.cn",
        "net.cn",
        "org.cn",
        "github.io",
        "pages.dev",
        "vercel.app",
        "workers.dev",
    ];
    (!SHARED_SUFFIXES.contains(&suffix.as_str())).then_some(suffix)
}

fn host_allowed(host: &str, allowed: &[String]) -> bool {
    let host = host.trim().to_ascii_lowercase();
    allowed
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

/// 注入到登录页的扫描脚本：按配置的字段名取回 token，未命中且开启通用探测时
/// 兜底找 JWT / Bearer 形态。长 token 优先走导航通道（容量大），标题仅兜底。
fn probe_script(profile: &LoginCaptureProfile, nonce: &str, allowed_hosts: &[String]) -> String {
    let keys_json = serde_json::to_string(&profile.token_keys).unwrap_or_else(|_| "[]".into());
    let hosts_json = serde_json::to_string(allowed_hosts).unwrap_or_else(|_| "[]".into());
    let min_length = profile.min_length.clamp(8, 4096);
    format!(
        r#"(function () {{
  if (window.__ztokenProbe) return;
  window.__ztokenProbe = true;
  var TOKEN_PREFIX = '{token_prefix}';
  var DIAG_PREFIX = '{diag_prefix}';
  var MARKER = '{marker}';
  var NONCE = '{nonce}';
  var KEYS = {keys_json};
  var ALLOWED_HOSTS = {hosts_json};
  var DETECT = {detect};
  var MIN_LEN = {min_length};
  var encode = encodeURIComponent;
  var stringify = JSON.stringify;
  // 主通道：导航到同源标记 URL（Rust on_navigation 拦截，不会真的发出请求）
  var send = function (kind, data) {{
    try {{
      location.href = location.origin + '/' + MARKER + '?n=' + encode(NONCE) + '&kind=' + kind + '&d=' + encode(stringify(data));
    }} catch (e) {{
      // 兜底通道：标题（长度受限，可能被截断）
      document.title = (kind === 'diag' ? DIAG_PREFIX : TOKEN_PREFIX) + NONCE + '::' + encode(stringify(data));
    }}
  }};
  var matchesKey = function (name) {{
    for (var i = 0; i < KEYS.length; i++) {{
      var k = KEYS[i];
      if (!k) continue;
      if (name === k) return true;
      // 允许「cookie:xxx」「ls:xxx」前缀写法与结尾匹配（部分站点给 key 加前缀）
      if (k.charAt(k.length - 1) === '*' && name.indexOf(k.slice(0, -1)) === 0) return true;
      if (name.indexOf(k) !== -1 && k.length >= 8) return true;
    }}
    return false;
  }};
  var isJwt = function (v) {{
    return v.length >= MIN_LEN && v.length <= 8192 && v.split('.').length === 3;
  }};
  var stripBearer = function (v) {{ return v.replace(/^Bearer\s+/i, ''); }};
  var rounds = 0;
  var diagSent = false;
  var hostOk = function () {{
    var h = (location.hostname || '').toLowerCase();
    for (var i = 0; i < ALLOWED_HOSTS.length; i++) {{
      var d = ALLOWED_HOSTS[i];
      if (h === d || h.slice(-(d.length + 1)) === '.' + d) return true;
    }}
    return false;
  }};
  var scan = function () {{
    // 第三方页面（登录窗口会跟着用户点击导航）没有采集价值：页面自己种一个
    // JWT 就能借探针的合法 nonce 回传，nonce 拦不住。
    if (!hostOk()) {{ setTimeout(scan, 800); return; }}
    var found = [];
    try {{
      // 1) 配置字段优先：localStorage 与 cookie 各自按字段名取
      for (var i = 0; i < localStorage.length; i++) {{
        var k = localStorage.key(i);
        var v = localStorage.getItem(k) || '';
        if (matchesKey(k) && v.length >= 8) found.push({{ source: 'localStorage:' + k, value: stripBearer(v) }});
      }}
      var parts = document.cookie.split(';');
      for (var j = 0; j < parts.length; j++) {{
        var eq = parts[j].indexOf('=');
        if (eq < 0) continue;
        var ck = parts[j].slice(0, eq).trim();
        var cv = '';
        try {{ cv = decodeURIComponent(parts[j].slice(eq + 1)); }} catch (e) {{ continue; }}
        if (matchesKey(ck) && cv.length >= 8) found.push({{ source: 'cookie:' + ck, value: stripBearer(cv) }});
      }}
      // 2) 没配到才走通用探测
      if (!found.length && DETECT) {{
        for (var d = 0; d < localStorage.length; d++) {{
          var dk = localStorage.key(d);
          var dv = localStorage.getItem(dk) || '';
          if (isJwt(dv)) found.push({{ source: 'detect:localStorage:' + dk, value: stripBearer(dv) }});
        }}
        var raw = document.cookie.split(';');
        for (var c = 0; c < raw.length; c++) {{
          var ceq = raw[c].indexOf('=');
          if (ceq < 0) continue;
          var ck2 = raw[c].slice(0, ceq).trim();
          var cv2 = '';
          try {{ cv2 = decodeURIComponent(raw[c].slice(ceq + 1)); }} catch (e2) {{ continue; }}
          if (isJwt(cv2)) found.push({{ source: 'detect:cookie:' + ck2, value: stripBearer(cv2) }});
        }}
      }}
    }} catch (e) {{ /* 存储被策略禁用等场景：下轮再试 */ }}
    if (found.length) {{
      send('token', found);
      return;
    }}
    // 25 轮（约 20 秒）仍未命中：上报一次存储清单，帮助定位该供应商把凭据放哪
    rounds++;
    if (rounds === 25 && !diagSent) {{
      diagSent = true;
      var diag = {{ url: location.href, storage: [], cookies: [] }};
      try {{
        for (var s = 0; s < localStorage.length; s++) {{
          var sk = localStorage.key(s);
          var sv = localStorage.getItem(sk) || '';
          // 只报键名与长度，**不报值片段**：
          // 值的头 8 个字符对 API Key 来说可能就是有效凭据的一部分
          // （如 `sk-proj-`、`AIzaSy`），而这份诊断会落进应用日志、
          // 用户还会把它贴到 Issue 里。定位「凭据放在哪个键」不需要值。
          diag.storage.push([sk, sv.length]);
        }}
        var craw = document.cookie.split(';');
        for (var q = 0; q < craw.length; q++) {{
          var qeq = craw[q].indexOf('=');
          if (qeq >= 0) diag.cookies.push(craw[q].slice(0, qeq).trim());
        }}
      }} catch (e3) {{ diag.error = String(e3); }}
      send('diag', diag);
    }}
    setTimeout(scan, 800);
  }};
  scan();
}})();"#,
        token_prefix = TITLE_PREFIX,
        diag_prefix = DIAG_PREFIX,
        marker = CAPTURE_MARKER,
        nonce = nonce,
        keys_json = keys_json,
        hosts_json = hosts_json,
        detect = profile.detect_jwt,
        min_length = min_length
    )
}

/// 派生一条同模板的捕获档案：只换供应商标识，登录页与取回字段沿用模板。
///
/// 用途：同一家的第二个供应商（典型是第二个 MiniMax 账号）要用**自己的账号**
/// 登录，但登录页地址与取回字段跟模板一模一样——复制一份即可，不必让用户
/// 再手填一遍 JSON。凭据因此落在独立的 provider 键下，两个账号互不串味。
///
/// 纯函数：派生规则要能离线验证，「派生出来的档案字段对不对」不该靠跑一次看看。
pub fn derive_profile(template: &LoginCaptureProfile, provider_id: &str) -> LoginCaptureProfile {
    let id = provider_id.trim().to_string();
    // 标题带上供应商标识：同一家第二个账号的档案若沿用模板标题，
    // 登录抓取配置列表里两行长得一模一样，用户分不清自己在登哪个号。
    let label = if template.label.trim().is_empty() {
        id.clone()
    } else {
        format!("{}（{id}）", template.label.trim())
    };
    let window_title = if template.window_title.trim().is_empty() {
        format!("登录 {id}")
    } else {
        format!("{} · {id}", template.window_title.trim())
    };
    LoginCaptureProfile {
        provider_id: id,
        label,
        login_url: template.login_url.clone(),
        token_keys: template.token_keys.clone(),
        detect_jwt: template.detect_jwt,
        min_length: template.min_length,
        window_title,
    }
}

/* ---------- 登录窗口的一次性数据目录 ---------- */

/// 登录窗口数据目录根：`app_cache_dir()/login-capture`。
///
/// 每个登录窗口用**一次性子目录**。WebView2 默认让所有窗口共享同一 user-data
/// 目录（Cookie / localStorage 全落在里面），上一次登录的会话会让下一次「登录」
/// 打开即命中上一个账号——窗口闪一下就算登录成功，同一家的第二个账号永远登不进去。
/// 目录名带时间戳与进程内序号，天然不复用；窗口销毁后尽力删除，进程被强杀留下的
/// 残留在下次启动时统一回收。
const CAPTURE_DATA_DIR: &str = "login-capture";

/// 进程内序号：同一毫秒内先后打开两个登录窗口（不同供应商）也不会撞目录。
static CAPTURE_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

fn capture_data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map(|dir| dir.join(CAPTURE_DATA_DIR))
        .map_err(|error| format!("取登录窗口缓存目录失败：{error}"))
}

fn capture_session_dir(root: &Path, provider_id: &str) -> PathBuf {
    let stamp_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    let seq = CAPTURE_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    root.join(format!("{}-{stamp_ms}-{seq}", sanitize_label(provider_id)))
}

/// 启动时清空登录抓取缓存：强杀进程时窗口销毁回调不会跑，残留目录只占磁盘
/// （新窗口永远用新目录，不复用旧会话）。启动阶段没有登录窗口，删除安全。
pub fn initialize(app: &tauri::AppHandle) {
    let Ok(root) = capture_data_root(app) else {
        return;
    };
    if let Err(error) = std::fs::remove_dir_all(&root) {
        if root.exists() {
            log::warn!("清理登录抓取缓存失败：{error}");
        }
    }
}

/// 打开登录窗口并开始轮询（按档案渲染扫描脚本）。抓到候选后：取第一个落盘、
/// 广播 `auth://token-captured`（只带元信息）、关窗。
///
/// `template_provider_id`：目标供应商还没有档案时，以它的档案为模板派生一条
/// （同一家第二个账号走这条路）。留空则只认已存在的档案。
#[tauri::command]
pub async fn open_login_capture(
    app: tauri::AppHandle,
    provider_id: String,
    template_provider_id: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        open_and_watch(app, provider_id, template_provider_id)
    })
    .await
    .map_err(|error| format!("登录窗口任务异常：{error}"))?
}

fn open_and_watch(
    app: tauri::AppHandle,
    provider_id: String,
    template_provider_id: Option<String>,
) -> Result<(), String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    let mut profiles = load_profiles(&app)?;
    let profile = match profiles
        .iter()
        .find(|item| item.provider_id.trim() == provider_id.trim())
        .cloned()
    {
        Some(profile) => profile,
        None => {
            // 没有档案：按模板派生一条并落盘（凭据要写进独立 provider 键）
            let template_id = template_provider_id.unwrap_or_default();
            let template = profiles
                .iter()
                .find(|item| item.provider_id.trim() == template_id.trim())
                .cloned()
                .ok_or_else(|| format!("没有该供应商的捕获档案：{provider_id}"))?;
            let derived = derive_profile(&template, &provider_id);
            profiles.push(derived.clone());
            save_profiles(&app, &profiles)?;
            log::info!(
                "已按模板 {template_id} 派生捕获档案：{}",
                derived.provider_id
            );
            derived
        }
    };
    let login_url: tauri::Url = profile
        .login_url
        .trim()
        .parse()
        .map_err(|error| format!("登录页地址无效：{error}"))?;

    // 已有该供应商的登录窗口：直接聚焦，不开第二个（一个供应商一窗）
    let window_label = format!("login-capture-{}", sanitize_label(&profile.provider_id));
    if let Some(existing) = app.get_webview_window(&window_label) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    // 一次性数据目录：不复用上一次登录留下的 Cookie / localStorage。
    // 「窗口已存在」走上面的聚焦分支，不建目录。
    let data_root = capture_data_root(&app)?;
    let data_dir = capture_session_dir(&data_root, &profile.provider_id);
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("创建登录窗口数据目录失败：{error}"))?;

    // 捕获标记必须带本窗口的一次性 nonce：登录窗口会导航到任意页面（含用户点开的
    // 第三方链接），没有 nonce 时该页可伪造 token 写入 account-tokens.json。
    let capture_nonce = format!(
        "{:016x}{:016x}",
        rand::random::<u64>(),
        rand::random::<u64>()
    );
    let allowed_hosts = capture_allowed_hosts(&login_url);
    let probe = probe_script(&profile, &capture_nonce, &allowed_hosts);
    // Cookie 罐按 URL 查询（WebView2 需要完整 URL），且**登录常被重定向到另一个
    // 站点**：档案写的是 platform.minimaxi.com，实测登录后停在 platform.minimax.cn。
    // 只查档案域名会漏掉后者，所以运行时还要查窗口当前页 URL。
    // 必须在 `WebviewWindowBuilder` 消费 login_url 之前取好。
    let cookie_url = format!(
        "{}://{}",
        login_url.scheme(),
        login_url.host_str().unwrap_or_default()
    )
    .parse::<tauri::Url>()
    .map_err(|error| format!("登录页地址无效：{error}"))?;
    // 主回传通道：脚本导航到标记 URL（query 带 kind/d），这里拦截并终止导航
    let nav_app = app.clone();
    let nav_provider_id = profile.provider_id.clone();
    let nav_nonce = capture_nonce.clone();
    let window = WebviewWindowBuilder::new(&app, &window_label, WebviewUrl::External(login_url))
        .title(&profile.window_title)
        .inner_size(WINDOW_SIZE.0, WINDOW_SIZE.1)
        // 与主窗口同一串（含 HideCursorWhileTyping 开关），见 WEBVIEW_BROWSER_ARGS
        .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
        // 每个登录窗口独立 user-data 目录：共享时会带着上一个账号的登录态打开
        .data_directory(data_dir.clone())
        .initialization_script(&probe)
        .on_navigation(move |url| {
            if !url.path().contains(CAPTURE_MARKER) {
                return true;
            }
            let nonce = url
                .query_pairs()
                .find(|(key, _)| key == "n")
                .map(|(_, value)| value.to_string())
                .unwrap_or_default();
            if nonce != nav_nonce {
                log::warn!("[登录抓取] 忽略缺少正确 nonce 的捕获标记：{url}");
                return false;
            }
            let kind = url
                .query_pairs()
                .find(|(key, _)| key == "kind")
                .map(|(_, value)| value.to_string())
                .unwrap_or_default();
            let encoded = url
                .query_pairs()
                .find(|(key, _)| key == "d")
                .map(|(_, value)| value.to_string())
                .unwrap_or_default();
            handle_capture_payload(&nav_app, &nav_provider_id, &kind, &encoded);
            false
        })
        .build();
    let window = match window {
        Ok(window) => window,
        Err(error) => {
            // 建窗失败时目录没人管，当场回收
            let _ = std::fs::remove_dir_all(&data_dir);
            return Err(format!("创建登录窗口失败：{error}"));
        }
    };
    log::info!(
        "登录抓取窗口已打开：{}（{}）",
        profile.label,
        profile.provider_id
    );

    // 窗口销毁后回收一次性目录：WebView2 子进程还会占用一会儿，延迟再删；
    // 删不掉也无害——下次启动的 initialize 会统一回收。
    // 用普通线程而不是 async 任务：删 profile 目录是同步文件操作，放在 tokio worker
    // 上会阻塞其他会话的帧处理。
    let cleanup_dir = data_dir.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let dir = cleanup_dir.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1500));
                if dir.exists() {
                    if let Err(error) = std::fs::remove_dir_all(&dir) {
                        log::warn!("登录窗口数据目录清理失败（下次启动回收）：{error}");
                    }
                }
            });
        }
    });

    // 兜底通道：标题轮询（title 通道可能被长度截断，解码失败必须留痕）
    let watcher = app.clone();
    let watcher_profile = profile.clone();
    let watcher_nonce = capture_nonce.clone();
    let watcher_allowed_hosts = allowed_hosts.clone();
    let probe_for_eval = probe.clone();
    tauri::async_runtime::spawn(async move {
        let mut jar_names_logged = false;
        let mut diag_logged = false;
        loop {
            tokio::time::sleep(Duration::from_millis(1000)).await;
            let title = match window.title() {
                Ok(title) => title,
                Err(_) => return, // 窗口已销毁
            };
            // 主动注入扫描脚本（幂等）：initialization_script 对远程 URL 在部分平台
            // 不生效，eval 是可靠兜底；页面导航后 guard 消失会自然重新启动扫描
            let _ = window.eval(&probe_for_eval);

            // Cookie 罐读取（**唯一的 HttpOnly 通道**）：控制台把会话放在 Cookie 里，
            // JS 的 document.cookie 看不见 HttpOnly；而 host-only Cookie（Set-Cookie
            // 不带 Domain 属性）只挂在签发它的主机上——MiniMax 的 `_token` 正是
            // 挂在网关 www.minimax.cn（2026-10-18 实测：platform 页可见
            // .minimax.cn 域属性的 minimax_group_id_v2，却看不到 _token），
            // 所以必须连**网关域**一起查，只查页面域名永远扑空。
            // 顺序即优先级：MiniMax 的请求全打网关域，网关那把会话才是有效的，
            // 放最前——免得档案域名（.com，登录前就被重定向走）里的旧 Cookie
            // 抢先命中，抓到一把对网关无效的会话。
            // 判据是**档案要抓的字段名**（含 `_token`）而不是供应商标识：
            // 同一家第二个账号的档案是派生出来的，provider id 与模板不同，
            // 按 id 判会漏掉网关域，抓不到 host-only 的会话 Cookie。
            let mut urls = Vec::new();
            if watcher_profile
                .token_keys
                .iter()
                .any(|key| key.trim() == KEY_MINIMAX_SESSION_COOKIE)
            {
                if let Ok(gateway) = tauri::Url::parse(crate::quota::minimax_reset::GATEWAY_ORIGIN)
                {
                    urls.push(gateway);
                }
            }
            if !urls.contains(&cookie_url) {
                urls.push(cookie_url.clone());
            }
            if let Ok(current) = window.url() {
                // 只读登录域/网关域的 Cookie：第三方页面的同名 Cookie 同样是伪造通道。
                let allowed = current
                    .host_str()
                    .is_some_and(|host| host_allowed(host, &watcher_allowed_hosts));
                if allowed && !urls.contains(&current) {
                    urls.push(current);
                }
            }
            let mut jar: Vec<(String, String)> = Vec::new();
            let mut jar_seen_names: Vec<String> = Vec::new();
            for url in &urls {
                let (hits, names) = read_cookie_jar(&window, &watcher_profile, url);
                for name in names {
                    if !jar_seen_names.contains(&name) {
                        jar_seen_names.push(name);
                    }
                }
                jar.extend(hits);
                if !jar.is_empty() {
                    break;
                }
            }
            // 未命中时把罐内 Cookie **名单**（不含值）记一次：会话 Cookie 改名时
            // 日志直接给出真名，不用再逆向一遍前端产物
            if jar.is_empty() && !jar_seen_names.is_empty() && !jar_names_logged {
                jar_names_logged = true;
                log::info!(
                    "[登录抓取·Cookie 罐] {} 未命中字段名 {:?}；罐内 Cookie 名单：{}",
                    watcher_profile.label,
                    watcher_profile.token_keys,
                    jar_seen_names.join("、")
                );
            }
            if !jar.is_empty() {
                let candidates: Vec<CapturedCredential> = jar
                    .into_iter()
                    .map(|(name, value)| CapturedCredential {
                        token: value,
                        source: format!("cookiejar:{name}"),
                        captured_at: chrono_like_now(),
                        extras: BTreeMap::new(),
                    })
                    .collect();
                log::info!(
                    "[登录抓取·Cookie 罐] {} 命中 {} 个凭据（{}）",
                    watcher_profile.label,
                    candidates.len(),
                    candidates
                        .iter()
                        .map(|item| item.source.as_str())
                        .collect::<Vec<_>>()
                        .join("、")
                );
                // 落盘失败（匿名设备令牌）时不关窗：用户还没登录完，
                // 下一轮再读一次罐，等真实会话落进 Cookie
                if finish_capture(&watcher, &watcher_profile.provider_id, &candidates) {
                    let _ = window.close();
                    return;
                }
            }

            if let Some(encoded) = title_payload(&title, DIAG_PREFIX, &watcher_nonce) {
                if !diag_logged {
                    diag_logged = true;
                    match urlencoding_decode(encoded) {
                        Some(decoded) => log::info!(
                            "[登录抓取诊断·标题通道] {} 页面存储清单：{decoded}",
                            watcher_profile.label
                        ),
                        None => log::warn!(
                            "[登录抓取诊断·标题通道] {} 解码失败（标题疑似被截断，长度 {}）",
                            watcher_profile.label,
                            encoded.len()
                        ),
                    }
                }
                continue;
            }
            if let Some(encoded) = title_payload(&title, TITLE_PREFIX, &watcher_nonce) {
                log::info!(
                    "[登录抓取·标题通道] {} 收到候选回传（编码长度 {}）",
                    watcher_profile.label,
                    encoded.len()
                );
                match decode_candidates(encoded) {
                    Ok(candidates) if !candidates.is_empty() => {
                        if finish_capture(&watcher, &watcher_profile.provider_id, &candidates) {
                            let _ = window.close();
                            return;
                        }
                    }
                    Ok(_) => continue,
                    Err(error) => {
                        log::warn!("[登录抓取·标题通道] 候选解析失败：{error}");
                        let _ = window.close();
                        return;
                    }
                }
            }
        }
    });
    Ok(())
}

/// 拦截通道的载荷处理：token → 落盘 + 广播 + 关窗；diag → 落日志继续等
fn handle_capture_payload(app: &tauri::AppHandle, provider_id: &str, kind: &str, encoded: &str) {
    match kind {
        "token" => {
            // URL query_pairs 已做过百分号解码，decode_candidates 里的再解码无害
            match decode_candidates(encoded) {
                Ok(candidates) if !candidates.is_empty() => {
                    // 匿名设备令牌时不关窗（finish_capture 返回 false），
                    // 轮询会继续读罐直到真实会话出现
                    if finish_capture(app, provider_id, &candidates) {
                        close_capture_window(app, provider_id);
                    }
                }
                Ok(_) => log::warn!("[登录抓取·导航通道] token 载荷为空"),
                Err(error) => log::warn!("[登录抓取·导航通道] token 载荷解析失败：{error}"),
            }
        }
        "diag" => {
            let text = urlencoding_decode(encoded).unwrap_or_else(|| encoded.to_string());
            log::info!("[登录抓取诊断·导航通道] {provider_id} 页面存储清单：{text}");
        }
        _ => log::warn!("[登录抓取·导航通道] 未知载荷类型：{kind}"),
    }
}

fn close_capture_window(app: &tauri::AppHandle, provider_id: &str) {
    let label = format!("login-capture-{}", sanitize_label(provider_id));
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.close();
    }
}

/* ---------- Cookie 罐（HttpOnly 会话的唯一可读通道） ---------- */

/// Cookie 名匹配：与注入脚本 `matchesKey` 同一套规则（精确 → `前缀*` → 包含）。
///
/// 两边共用一个概念却各写一遍时，改了脚本忘了改这里，症状就是「明明有 Cookie
/// 却报未登录」。包含匹配只在 key ≥ 8 字符时启用：`_token` 这种 6 字符短名
/// 用 `indexOf` 会把 `x_token_y` 之类无关 Cookie 也捞进来。
fn cookie_key_matches(name: &str, key: &str) -> bool {
    let key = key.trim();
    if key.is_empty() {
        return false;
    }
    if name == key {
        return true;
    }
    if let Some(prefix) = key.strip_suffix('*') {
        return name.starts_with(prefix);
    }
    key.len() >= 8 && name.contains(key)
}

/// 从 webview 的 Cookie 罐里取档案字段名对应的值（**含 HttpOnly**）。
///
/// 为什么必须有这条通道（2026-10-17 实测）：MiniMax 控制台把会话放在 HttpOnly
/// Cookie `_token` 里，`document.cookie` 永远看不见（诊断清单里同域的
/// `minimax_group_id_v2` 能看见、`_token` 看不见，就是 HttpOnly 的直接证据）；
/// 而它的前端 `removeTokenCookie` 也删不掉它，反证同样如此。控制台自己全程
/// `withCredentials`、产物里 `Bearer` 出现 0 次，凭据只在 Cookie 罐里。
///
/// 每个 `token_keys` 都当候选 Cookie 名试一遍（不是只查原样名：站点可能加前缀）。
/// 读不到返回空 vec 而不是 Err —— 没有 Cookie 只表示「还没登录」，不是错误。
fn read_cookie_jar(
    window: &tauri::WebviewWindow,
    profile: &LoginCaptureProfile,
    url: &tauri::Url,
) -> (Vec<(String, String)>, Vec<String>) {
    let cookies = match window.cookies_for_url(url.clone()) {
        Ok(cookies) => cookies,
        Err(error) => {
            log::warn!(
                "[登录抓取·Cookie 罐] {} 读取失败（{url}）：{error}",
                profile.label
            );
            return (Vec::new(), Vec::new());
        }
    };
    let mut hits: Vec<(String, String)> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    for cookie in cookies {
        let name = cookie.name().to_string();
        let value = cookie.value().trim().to_string();
        if !name.is_empty() && !names.contains(&name) {
            names.push(name.clone());
        }
        if value.is_empty() {
            continue;
        }
        let wanted = profile
            .token_keys
            .iter()
            .any(|key| cookie_key_matches(&name, key));
        if wanted && !hits.iter().any(|(existing, _)| existing == &name) {
            hits.push((name, value));
        }
    }
    (hits, names)
}

/// 落盘 + 广播捕获成功（候选来源与数量全部留痕）。
///
/// 返回**是否真的落盘**。两类凭据会被拒，那时返回 false，调用方必须继续轮询
/// 而不是关窗——用户还没登录完，或者罐里那份根本不是你刚完成的登录：
/// - 匿名设备令牌（见 `is_anonymous_device_token`）；
/// - 会话段已过期的旧登录态（见 `is_expired_session_token`）。
///
/// **过期闸门为什么必须有**（2026-11-03 实测）：WebView2 的 Cookie 罐跨窗口、
/// 跨重启保留。用户点「登录抓取」想重新登录，轮询第一发就命中上次那把已过期的
/// `Oasis-Token`（StepFun 会话段寿命 30 分钟），1 秒内落盘并自动关窗——
/// 用户连登录按钮都没点到，存进去的还是死会话，于是「登录成功却始终查不到额度」。
/// 窗口保持打开，等真实的新会话落进罐里。
///
/// 判据覆盖 extras：StepFun 的主 token 是 `Oasis-Webid`（40 位 hex，本身不是
/// JWT），真正参与鉴权的 `Oasis-Token` 挂在 extras 里，只查主 token 会漏放。
fn finish_capture(
    app: &tauri::AppHandle,
    provider_id: &str,
    candidates: &[CapturedCredential],
) -> bool {
    let mut chosen = candidates[0].clone();
    // 其余候选按来源字段名归档：首个候选之外的 token 在这里仍可取用，
    // 需要同时用多把凭据的下游（配额重置）不用再开一套捕获流程。
    for item in candidates.iter().skip(1) {
        let Some(key) = credential_key(&item.source) else {
            continue;
        };
        chosen
            .extras
            .entry(key)
            .or_insert_with(|| item.token.clone());
    }
    // 登录前 `RegisterDevice` 颁发的设备令牌：落盘只会让下游拿到一把
    // 服务端必然拒绝的会话（StepFun 实测恒定 401 not a logined oasis account）。
    let mut anonymous = is_anonymous_device_token(&chosen.token);
    if !anonymous {
        anonymous = chosen
            .extras
            .values()
            .any(|value| is_anonymous_device_token(value));
    }
    if anonymous {
        log::info!(
            "[登录抓取] {} 抓到的是匿名设备令牌（尚未登录），继续等待真实会话",
            provider_id
        );
        return false;
    }
    // 罐里那份是上次登录留下的旧会话（会话段已过期）。落盘会覆盖掉用户可能
    // 刚完成的登录，或者把一份死会话原样存回去——两种都让「重新登录」白做。
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|span| span.as_secs() as i64)
        .unwrap_or_default();
    let expired = is_expired_session_token(&chosen.token, now_unix)
        || chosen
            .extras
            .values()
            .any(|value| is_expired_session_token(value, now_unix));
    if expired {
        log::info!(
            "[登录抓取] {} 罐里是会话段已过期的旧登录态，不落盘也不关窗，继续等待有效会话",
            provider_id
        );
        return false;
    }
    if let Err(error) = save_credential(app, provider_id, &chosen) {
        log::warn!("登录凭据保存失败：{error}");
        return false;
    }
    log::info!(
        "已捕获登录 token（provider={}，source={}，共 {} 个候选，取第一个）",
        provider_id,
        chosen.source,
        candidates.len()
    );
    for (index, item) in candidates.iter().enumerate() {
        // 全部候选留痕：各家 token 存放位置无文档，第一手观察都在日志里
        log::info!(
            "候选[{index}] source={} length={}",
            item.source,
            item.token.len()
        );
    }
    let _ = app.emit(
        "auth://token-captured",
        serde_json::json!({
            "providerId": provider_id,
            "source": chosen.source,
            "candidates": candidates.len(),
        }),
    );
    true
}

/// `source` → 字段名的解析在读取层（account_tokens::credential_key）；
/// 写入侧（extras 归档）与读取侧共用同一套规则，防止两边判定漂移。
use crate::account_tokens::credential_key;

/// 按字段名取已捕获的凭据明文（转发到读取层，旧调用点不变）
pub use crate::account_tokens::read_captured_credential;

/// 读取整份凭据文件（分 provider）。文件缺失 = 空表。
///
/// 写路径共用一个入口：两处各自 `read_to_string` + `from_str` 时，错误处理
/// （缺文件算空还是算错）迟早各写一半，症状是「有时保存失败、有时正常」。
fn load_all_credentials(path: &std::path::Path) -> Result<BTreeMap<String, Value>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(BTreeMap::new()),
        Ok(text) => {
            serde_json::from_str(&text).map_err(|error| format!("解析凭据文件失败：{error}"))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(error) => Err(format!("读取凭据文件失败：{error}")),
    }
}

/// 只更新某供应商档案下的**一个字段**，其余字段原样保留。
///
/// 用途：StepFun 会话段 30 分钟到期后的续期（`quota/step.rs` 的 `refresh_session`）。
/// 整条重写会把 `Oasis-Webid` 之类同批抓到的字段抹掉，下次查询又缺一件凭据。
pub fn save_captured_field(
    app: &tauri::AppHandle,
    provider_id: &str,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let path = crate::account_tokens::tokens_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
    }
    write_credential_field(&path, provider_id, key, value)
}

/// `save_captured_field` 的纯实现（吃路径，不碰 `AppHandle`）。
///
/// 拆开是为了能离线单测：凭据文件的字段合并规则（改哪一把、保哪几把）
/// 是这次修复的核心逻辑，不该靠「跑一次看看」验证。
///
/// 字段定位：先在 `extras` 里按名改；若 entry 自身 `source` 的字段名正是该 key
/// （主 token 就是它，如 `cookiejar:Oasis-Token`），`token` 也要跟着改——
/// 读取层（`account_tokens::read_captured_credential`）是「先查 extras、再退回主
/// token」，只改一边会让新旧两份同时可读，读哪份取决于字段顺序。
///
/// **不动 `capturedAt`**：那是真实登录时刻，续期只是同一会话的延续。界面上
/// 看到的「登录于 …」应当继续指向用户真正登录的那一刻。
fn write_credential_field(
    path: &std::path::Path,
    provider_id: &str,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(format!("拒绝写入空的凭据字段 {key}"));
    }
    let mut all = load_all_credentials(path)?;
    let entry = all
        .entry(provider_id.to_string())
        .or_insert_with(|| serde_json::json!({}));
    let Some(entry) = entry.as_object_mut() else {
        return Err(format!(
            "凭据档案 {provider_id} 不是对象，无法更新字段 {key}"
        ));
    };
    let source_is_key = entry
        .get("source")
        .and_then(Value::as_str)
        .and_then(credential_key)
        .is_some_and(|field| field == key);
    let extras = entry
        .entry("extras".to_string())
        .or_insert_with(|| serde_json::json!({}));
    if let Some(extras) = extras.as_object_mut() {
        extras.insert(key.to_string(), Value::String(value.to_string()));
    }
    if source_is_key {
        entry.insert("token".to_string(), Value::String(value.to_string()));
    }
    let text =
        serde_json::to_string_pretty(&all).map_err(|error| format!("序列化凭据失败：{error}"))?;
    // 凭据文件：落盘后收紧权限（见 atomic_write_credential 的说明）
    crate::file_storage::atomic_write_credential(path, text.as_bytes())
}

/// 窗口标签净化：只保留字母数字与 - _，避免 provider id 里的非法字符
fn sanitize_label(provider_id: &str) -> String {
    let cleaned: String = provider_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "default".to_string()
    } else {
        cleaned
    }
}

fn title_payload<'a>(title: &'a str, prefix: &str, nonce: &str) -> Option<&'a str> {
    title
        .strip_prefix(prefix)
        .and_then(|payload| payload.strip_prefix(&format!("{nonce}::")))
}

/// 标题里的 urlencode JSON → 候选列表
fn decode_candidates(encoded: &str) -> Result<Vec<CapturedCredential>, String> {
    let decoded =
        urlencoding_decode(encoded).ok_or_else(|| "载荷不是合法的 urlencode".to_string())?;
    let items: Vec<Value> = serde_json::from_str(&decoded).map_err(|error| format!("{error}"))?;
    let now = chrono_like_now();
    Ok(items
        .into_iter()
        .filter_map(|item| {
            let token = item.get("value")?.as_str()?.trim().to_string();
            if token.is_empty() {
                return None;
            }
            Some(CapturedCredential {
                token,
                source: item
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                captured_at: now.clone(),
                extras: BTreeMap::new(),
            })
        })
        .collect())
}

/// 保存凭据到分供应商凭据文件（原子写：明文 token 写到一半中断会留半个文件）
fn save_credential(
    app: &tauri::AppHandle,
    provider_id: &str,
    credential: &CapturedCredential,
) -> Result<(), String> {
    let path = crate::account_tokens::tokens_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
    }
    let mut all = load_all_credentials(&path)?;
    all.insert(
        provider_id.to_string(),
        serde_json::to_value(credential).unwrap_or_default(),
    );
    let text =
        serde_json::to_string_pretty(&all).map_err(|error| format!("序列化凭据失败：{error}"))?;
    // 凭据文件：落盘后收紧权限（见 atomic_write_credential 的说明）
    crate::file_storage::atomic_write_credential(&path, text.as_bytes())
}

/// 简易百分号解码（urlencoding crate 不在依赖里，不值得为一处引入）
fn urlencoding_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 3 <= bytes.len() => {
                // 按字节取十六进制，不做 str 切片：`%` 后若紧跟多字节字符，
                // 切片会落在字符中间直接 panic（导航 URL 由登录页远端内容控制）
                let hi = (bytes[i + 1] as char).to_digit(16)?;
                let lo = (bytes[i + 2] as char).to_digit(16)?;
                out.push((hi * 16 + lo) as u8);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn chrono_like_now() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .map(|ms| {
            let secs = ms.div_euclid(1000);
            let millis = ms.rem_euclid(1000);
            let days = secs.div_euclid(86400);
            let rem = secs.rem_euclid(86400);
            let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);
            let (year, month, day) = civil_from_days(days);
            format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
        })
        .unwrap_or_default()
}

/// 天数 → 公历（Howard Hinnant 的 civil_from_days 算法）
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encoded(value: &str) -> String {
        let mut out = String::new();
        for byte in value.bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'~') {
                out.push(byte as char);
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
        out
    }

    #[test]
    fn title_fallback_binds_nonce_and_captures_intrinsics() {
        let profile = LoginCaptureProfile::default();
        let script = probe_script(&profile, "test-nonce", &[]);
        assert!(script.contains("var encode = encodeURIComponent;"));
        assert!(script.contains("var stringify = JSON.stringify;"));
        assert!(script.contains("+ NONCE + '::' + encode(stringify(data))"));
        assert!(!script.contains("TOKEN_PREFIX) + encode(stringify(data))"));
        // 第三方页面没有采集价值：脚本必须自带 host 守卫
        assert!(script.contains("var ALLOWED_HOSTS = [];"));
        assert!(script.contains("if (!hostOk())"));
    }

    /// 登录域与网关域放行；相似后缀的第三方域不能借父域匹配混进来。
    #[test]
    fn capture_hosts_cover_login_and_gateway_domains() {
        let login = tauri::Url::parse("https://platform.minimaxi.com/console/usage").unwrap();
        let hosts = capture_allowed_hosts(&login);
        assert!(host_allowed("platform.minimaxi.com", &hosts));
        assert!(host_allowed("www.minimaxi.com", &hosts));
        assert!(host_allowed("www.minimax.cn", &hosts), "网关域必须允许");
        assert!(!host_allowed("evil.com", &hosts));
        assert!(!host_allowed("minimaxi.com.evil.com", &hosts));
        assert!(!host_allowed("minimaxi.com.cn", &hosts));
        // 公共后缀下的站点只认完整 host，不能按最后两段放行
        assert_eq!(registrable_parent("foo.github.io"), None);
        let github =
            capture_allowed_hosts(&tauri::Url::parse("https://foo.github.io/login").unwrap());
        assert!(host_allowed("foo.github.io", &github));
        assert!(
            !host_allowed("bar.github.io", &github),
            "公共后缀不能按父域放行"
        );
    }

    #[test]
    fn title_payload_rejects_missing_or_wrong_nonce() {
        assert_eq!(
            title_payload("ZTOKEN::abc::payload", TITLE_PREFIX, "abc"),
            Some("payload")
        );
        assert_eq!(title_payload("ZTOKEN::payload", TITLE_PREFIX, "abc"), None);
        assert_eq!(
            title_payload("ZTOKEN::wrong::payload", TITLE_PREFIX, "abc"),
            None
        );
        assert_eq!(
            title_payload("ZDIAG::abc::keys", DIAG_PREFIX, "abc"),
            Some("keys")
        );
    }

    #[test]
    fn decodes_urlencoded_candidates() {
        let json = r#"[{"source":"cookie:bigmodel_token","value":"a.b.c"}]"#;
        let candidates = decode_candidates(&encoded(json)).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].source, "cookie:bigmodel_token");
        assert_eq!(candidates[0].token, "a.b.c");
        assert!(!candidates[0].captured_at.is_empty());
    }

    #[test]
    fn decode_ignores_empty_and_invalid_entries() {
        let json = r#"[{"source":"x","value":"  "},{},"not-an-object"]"#;
        assert!(decode_candidates(&encoded(json)).unwrap().is_empty());
    }

    #[test]
    fn civil_from_days_matches_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(19_723), (2024, 1, 1));
    }

    #[test]
    fn sanitize_label_strips_illegal_characters() {
        assert_eq!(sanitize_label("zhipu-coding"), "zhipu-coding");
        assert_eq!(sanitize_label("open router/x"), "open_router_x");
        assert_eq!(sanitize_label("***"), "___");
        assert_eq!(sanitize_label(""), "default");
    }

    /// 登录窗口必须每次拿到全新的 user-data 目录：复用目录会带上前一个账号的
    /// Cookie / localStorage，第二个账号点「登录」时页面已是登录态，直接抓到旧会话。
    #[test]
    fn capture_session_dirs_are_never_reused() {
        let root = Path::new("login-capture");
        let first = capture_session_dir(root, "minimax");
        let second = capture_session_dir(root, "minimax");
        assert_ne!(first, second);
        assert!(first.starts_with(root));
        let name = first
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default();
        assert!(
            name.starts_with("minimax-"),
            "目录名应带 provider 前缀：{name}"
        );
    }

    #[test]
    fn builtin_profile_is_valid_and_mentions_the_known_cookie() {
        let profiles = builtin_profiles();
        let zhipu = profiles
            .iter()
            .find(|profile| profile.provider_id == "zhipu")
            .expect("内置档案应含智谱");
        assert!(zhipu.login_url.starts_with("https://bigmodel.cn/"));
        assert!(zhipu
            .token_keys
            .iter()
            .any(|key| key == "bigmodel_token_production"));
        assert!(zhipu.detect_jwt, "通用探测兜底应默认开启");
    }

    /// 重置额度要两把凭据同时在场，所以 zcode 档案必须把三个字段名都配全，
    /// 且关掉通用探测——探测出来的 JWT 没有稳定字段名，取用时无从下手。
    #[test]
    fn zcode_profile_lists_both_reset_credentials_exactly() {
        let zcode = builtin_profiles()
            .into_iter()
            .find(|profile| profile.provider_id == "zcode")
            .expect("内置档案应含 zcode");
        assert!(zcode.login_url.starts_with("https://zcode.z.ai/"));
        for key in [
            "zcodejwttoken",
            "oauth:bigmodel:access_token",
            "oauth:zai:access_token",
        ] {
            assert!(
                zcode.token_keys.iter().any(|item| item == key),
                "缺字段 {key}"
            );
        }
        assert!(!zcode.detect_jwt);
    }

    /// MiniMax 额度重置券同样要两把控制台会话（access_token + _token Cookie），
    /// 字段名必须精确写全：这套业务线只认控制台会话，通用探测出来的 JWT
    /// 取用时对不上字段名，等于没抓到。
    #[test]
    fn minimax_profile_lists_both_reset_credentials_exactly() {
        let minimax = builtin_profiles()
            .into_iter()
            .find(|profile| profile.provider_id == MINIMAX_PROFILE_ID)
            .expect("内置档案应含 minimax");
        assert!(minimax
            .login_url
            .starts_with("https://platform.minimaxi.com/"));
        for key in [KEY_MINIMAX_ACCESS_TOKEN, KEY_MINIMAX_SESSION_COOKIE] {
            assert!(
                minimax.token_keys.iter().any(|item| item == key),
                "缺字段 {key}"
            );
        }
        assert!(!minimax.detect_jwt);
    }

    /// StepFun Step Plan 订阅额度只认控制台会话（Oasis-Token Cookie），
    /// Oasis-Webid 与 token 所属设备不一致时服务端直接 401，两个都要配。
    #[test]
    fn step_profile_lists_the_console_session_cookies() {
        let step = builtin_profiles()
            .into_iter()
            .find(|profile| profile.provider_id == STEP_PROFILE_ID)
            .expect("内置档案应含 stepfun");
        assert!(step.login_url.starts_with("https://platform.stepfun.com/"));
        for key in ["Oasis-Token", "Oasis-Webid"] {
            assert!(
                step.token_keys.iter().any(|item| item == key),
                "缺字段 {key}"
            );
        }
        assert!(
            !step.detect_jwt,
            "会话 Cookie 不是 JWT，通用探测只会捞出无关令牌"
        );
    }

    /// 老用户的档案文件是在后加 MiniMax 之前初始化的，里面没有这条；不补的话
    /// 用户点「去登录」永远抓不到凭据，而代码看着是齐的——这个分支必须验。
    #[test]
    fn merge_backfills_missing_builtin_without_touching_existing_entries() {
        // 复刻真实老用户档案：zhipu + zcode，且 zcode 是用户改过登录地址的版本
        let existing = vec![
            LoginCaptureProfile {
                provider_id: "zhipu".into(),
                ..LoginCaptureProfile::default()
            },
            LoginCaptureProfile {
                provider_id: "zcode".into(),
                login_url: "https://my.corp.example/zcode".into(),
                ..LoginCaptureProfile::default()
            },
        ];
        let (merged, changed) = merge_missing_builtin_profiles(existing);
        assert!(changed, "缺内置档案时必须要求回写");
        assert_eq!(merged.len(), 4);
        assert!(merged
            .iter()
            .any(|item| item.provider_id == MINIMAX_PROFILE_ID));
        assert!(merged
            .iter()
            .any(|item| item.provider_id == STEP_PROFILE_ID));
        // 用户改过的内容不能被内置档案覆盖
        assert_eq!(
            merged
                .iter()
                .find(|item| item.provider_id == "zcode")
                .map(|item| item.login_url.as_str()),
            Some("https://my.corp.example/zcode")
        );
    }

    #[test]
    fn merge_is_idempotent_once_all_builtins_present() {
        let (merged, _) = merge_missing_builtin_profiles(Vec::new());
        let (again, changed) = merge_missing_builtin_profiles(merged.clone());
        assert!(!changed, "补齐后不该反复要求回写");
        assert_eq!(merged.len(), again.len());
    }

    /// 同一家第二个账号：以内置档案为模板派生一条，只换 provider 标识。
    /// 字段（登录页、要抓的 Cookie 名、探测设置）必须原样继承——少一个就抓不到
    /// 那把会话 Cookie，界面表现为「登录成功了但一直说未登录」。
    #[test]
    fn derive_profile_keeps_template_fields_and_swaps_id() {
        let template = builtin_profiles()
            .into_iter()
            .find(|profile| profile.provider_id == MINIMAX_PROFILE_ID)
            .expect("内置档案应含 minimax");
        let derived = derive_profile(&template, " minimax-wu ");
        assert_eq!(derived.provider_id, "minimax-wu", "id 要去空白");
        assert_eq!(derived.login_url, template.login_url);
        assert_eq!(derived.token_keys, template.token_keys);
        assert_eq!(derived.detect_jwt, template.detect_jwt);
        assert_eq!(derived.min_length, template.min_length);
        // 派生档案仍要能命中网关域（判据是字段名含 _token，不是 provider id）
        assert!(derived
            .token_keys
            .iter()
            .any(|key| key == KEY_MINIMAX_SESSION_COOKIE));
        // 标题要能区分两个账号：同一家两个档案长得一样时用户不知道在登哪个
        assert!(
            derived.label.contains("minimax-wu"),
            "标签：{}",
            derived.label
        );
        assert!(
            derived.window_title.contains("minimax-wu"),
            "标题：{}",
            derived.window_title
        );
    }

    #[test]
    fn probe_script_embeds_configured_keys_and_limits() {
        let profile = LoginCaptureProfile {
            provider_id: "demo".into(),
            label: "示例".into(),
            login_url: "https://example.com/login".into(),
            token_keys: vec!["demo_token".into()],
            detect_jwt: false,
            min_length: 32,
            window_title: "登录示例".into(),
        };
        let script = probe_script(&profile, "test-nonce", &[]);
        assert!(script.contains("demo_token"));
        assert!(script.contains("var DETECT = false"));
        assert!(script.contains("var MIN_LEN = 32"));
        assert!(script.contains(CAPTURE_MARKER));
        // 捕获标记必须携带本窗口 nonce，否则任意页面都能伪造 token 载荷
        assert!(script.contains("var NONCE = 'test-nonce'"));
        assert!(script.contains("?n="));
    }

    /// Cookie 罐通道的匹配规则必须与注入脚本的 `matchesKey` 等价，
    /// 且短名（`_token`，6 字符）**不能**用包含匹配——否则
    /// `xxx_token_yyy` 之类无关 Cookie 会被当成会话凭据落盘。
    #[test]
    fn cookie_key_matching_exact_prefix_and_lenient_contain() {
        assert!(cookie_key_matches("_token", "_token"), "精确名");
        assert!(cookie_key_matches("bigmodel_token", "bigmodel_token"));
        // ≥8 字符才允许包含匹配
        assert!(cookie_key_matches("x_bigmodel_token_y", "bigmodel_token"));
        assert!(
            !cookie_key_matches("_token_extra", "_token"),
            "短名不做包含匹配"
        );
        assert!(!cookie_key_matches("_oauth_state", "_token"));
        // 前缀通配
        assert!(cookie_key_matches("dev_access_token", "dev_access_*"));
        assert!(!cookie_key_matches("prod_access_token", "dev_access_*"));
        // 空 key 不匹配任何东西（否则会把整个 Cookie 罐捞回来）
        assert!(!cookie_key_matches("_token", ""));
        assert!(!cookie_key_matches("_token", "   "));
    }

    /// 抓到的第一把 `Oasis-Token` 常常是登录前 `RegisterDevice` 颁发的**匿名设备
    /// 令牌**（控制台前端一初始化就写 Cookie）。它的 JWT payload 带
    /// `activated:false`，服务端对所有 Dashboard 方法一律回
    /// `not a logined oasis account`。不拦的话用户「登录成功」却永远查不到额度。
    #[test]
    fn anonymous_device_token_is_detected_from_either_jwt_half() {
        // 真实抓到的形态：access...refresh 复合，access 半段 activated:false
        let combined = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJhY3RpdmF0ZWQiOmZhbHNlLCJtb2RlIjoxLCJhZ2UiOjF9.sig.sig2.eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJkZXZpY2VfaWQiOiJhYmMifQ.sig3";
        assert!(is_anonymous_device_token(combined));

        // 单个 JWT 也是同一判据
        let single = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJhY3RpdmF0ZWQiOmZhbHNlfQ.sig";
        assert!(is_anonymous_device_token(single));

        // 已登录的会话：activated 为 true 或缺席（不同站点字段不一）都不拦
        let signed_in = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJhY3RpdmF0ZWQiOnRydWV9.sig";
        assert!(!is_anonymous_device_token(signed_in));
        let no_field = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIn0.sig";
        assert!(!is_anonymous_device_token(no_field));

        // 非 JWT（Oasis-Webid 是 40 位 hex）一律放行：判据必须松，
        // 不能把正常凭据拦在门外
        assert!(!is_anonymous_device_token(
            "790ca8c4028a26a0d39082e076ffc81c48f0bf07"
        ));
        assert!(!is_anonymous_device_token(""));
    }

    /// 已知死链要纠正（老用户文件里留着 `/plan-usage`，实测 404，登不进去），
    /// 但**用户自己填的地址不能动**——那是偏好，不是失效 URL。
    ///
    /// 后两个用例以「全部内置档案都在」为基线：否则 `merge` 会先去补缺失的
    /// 内置档案，`changed` 恒为 true，测不出「URL 纠正」这一条独立的判据。
    #[test]
    fn merge_corrects_the_stale_stepfun_login_url_only() {
        let stale = LoginCaptureProfile {
            provider_id: STEP_PROFILE_ID.into(),
            login_url: "https://platform.stepfun.com/plan-usage".into(),
            ..LoginCaptureProfile::default()
        };
        let (merged, changed) = merge_missing_builtin_profiles(vec![stale]);
        assert!(changed, "死链必须要求回写");
        let step = merged
            .iter()
            .find(|item| item.provider_id == STEP_PROFILE_ID)
            .expect("stepfun 档案应存在");
        assert_eq!(
            step.login_url,
            "https://platform.stepfun.com/account-overview"
        );

        // 基线：全部内置档案齐备，此时任何 changed 都只能来自 URL 纠正
        let (complete, _) = merge_missing_builtin_profiles(Vec::new());

        // 用户改过的同线地址不碰
        let custom = complete
            .iter()
            .map(|item| {
                if item.provider_id == STEP_PROFILE_ID {
                    LoginCaptureProfile {
                        login_url: "https://my.corp.example/step".into(),
                        ..item.clone()
                    }
                } else {
                    item.clone()
                }
            })
            .collect::<Vec<_>>();
        let (merged, changed) = merge_missing_builtin_profiles(custom);
        assert!(!changed, "用户自定义地址不该触发回写");
        assert_eq!(
            merged
                .iter()
                .find(|item| item.provider_id == STEP_PROFILE_ID)
                .map(|item| item.login_url.as_str()),
            Some("https://my.corp.example/step")
        );

        // 别家 provider 用同样的旧路径也不该被这条规则扫到
        let other = complete
            .iter()
            .cloned()
            .chain([LoginCaptureProfile {
                provider_id: "someone-else".into(),
                login_url: "https://platform.stepfun.com/plan-usage".into(),
                ..LoginCaptureProfile::default()
            }])
            .collect::<Vec<_>>();
        let (merged, changed) = merge_missing_builtin_profiles(other);
        assert!(!changed);
        assert_eq!(
            merged
                .iter()
                .find(|item| item.provider_id == "someone-else")
                .map(|item| item.login_url.as_str()),
            Some("https://platform.stepfun.com/plan-usage")
        );
    }

    /// StepFun `combinedToken` 的两个半段（真实形态，来自 2026-11-03 抓包）：
    /// 会话段 30 分钟、设备段 30 天。两个判定函数都要看**会话段**——
    /// 看设备段的话，「早该续期的会话」会被判成「还能用」。
    fn stepfun_combined_token(access_exp: i64, refresh_exp: i64) -> String {
        let access = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!(
            r#"{{"activated":true,"age":2,"exp":{access_exp},"oasis_id":414237658749448192}}"#
        ));
        let refresh = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            format!(
                r#"{{"app_id":10300,"device_id":"790ca8c4","exp":{refresh_exp},"oasis_id":414237658749448192,"platform":"web"}}"#
            ),
        );
        format!("h.{access}.s...h.{refresh}.s")
    }

    #[test]
    fn session_exp_and_oasis_id_read_the_access_half_only() {
        let token = stepfun_combined_token(1_793_680_191, 1_796_270_391);
        assert_eq!(session_exp_unix(&token), Some(1_793_680_191));
        assert_eq!(
            token_oasis_id(&token).as_deref(),
            Some("414237658749448192")
        );

        // 设备段换个 exp 不该影响会话段读数（两个半段都带 exp，容易读错）
        let other = stepfun_combined_token(1_793_680_191, 1);
        assert_eq!(session_exp_unix(&other), Some(1_793_680_191));
    }

    /// 判据要松：读不出 exp 的形态一律「未过期」，不猜。
    /// 单段 JWT 没有 `...` 复合形态，也不算（那是别的供应商的形状）。
    #[test]
    fn expired_judgement_only_trusts_the_compound_shape() {
        let now = 1_793_700_000;
        assert!(is_expired_session_token(
            &stepfun_combined_token(now - 1, now + 86_400),
            now
        ));
        assert!(!is_expired_session_token(
            &stepfun_combined_token(now + 60, now + 86_400),
            now
        ));
        // 设备段已过期但会话段有效：会话段说了算（设备段失效靠 oasis_id 换号那道闸）
        assert!(!is_expired_session_token(
            &stepfun_combined_token(now + 60, now - 1),
            now
        ));

        let single = "h.eyJleHAiOjE3OTM2ODAxOTF9.s";
        assert!(
            !is_expired_session_token(single, now),
            "单段 JWT 不按复合形态判"
        );
        assert!(!is_expired_session_token("not-a-jwt", now));
        assert!(!is_expired_session_token("", now));
        // 复合形态但第一段不是 JWT：解不出 exp，放行
        assert!(!is_expired_session_token("garbage...also-garbage", now));
    }

    /// 会话段 `exp` 解不出时不能当成「需要续期」：续期接口对非 StepFun 档案
    /// 没有意义，而查询侧拿它当闸门会把别家供应商也拖去刷新。
    #[test]
    fn oasis_id_accepts_string_and_number_forms() {
        let numeric = "h.eyJvYXNpc19pZCI6NDE0MjM3NjU4NzQ5NDQ4MTkyfQ.s";
        assert_eq!(
            token_oasis_id(numeric).as_deref(),
            Some("414237658749448192")
        );
        let stringy = "h.eyJvYXNpc19pZCI6ImFiYy0xMjMifQ.s";
        assert_eq!(token_oasis_id(stringy).as_deref(), Some("abc-123"));
        assert_eq!(token_oasis_id("h.eyJ9.s"), None);
        assert_eq!(token_oasis_id("not-a-jwt"), None);
    }

    /// `write_credential_field` 只改指定字段：StepFun 续期只换 `Oasis-Token`，
    /// 同批抓到的 `Oasis-Webid`、登录时刻、别家档案必须原样留下
    /// （整条重写会把它们抹掉，下次查询又缺一件凭据）。
    #[test]
    fn credential_field_update_keeps_everything_else() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-capture-test-{}", uuid_like()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("account-tokens.json");
        std::fs::write(
            &path,
            serde_json::to_vec_pretty(&serde_json::json!({
                "stepfun": {
                    "token": "old-webid",
                    "source": "cookiejar:Oasis-Webid",
                    "capturedAt": "2026-11-03T07:39:25.841Z",
                    "extras": { "Oasis-Token": "old-access...old-refresh", "Oasis-Webid": "old-webid" }
                },
                "minimax": { "token": "keep-me", "source": "cookiejar:_token", "extras": {} }
            }))
            .expect("序列化初始凭据"),
        )
        .expect("写初始凭据");

        write_credential_field(
            &path,
            "stepfun",
            "Oasis-Token",
            " new-access...new-refresh ",
        )
        .expect("更新 Oasis-Token 应成功");

        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("读回")).expect("解析凭据");
        let step = saved.get("stepfun").expect("stepfun 档案应在");
        // 目标字段更新（顺带去掉了首尾空白）
        assert_eq!(step["extras"]["Oasis-Token"], "new-access...new-refresh");
        // 其余字段原样
        assert_eq!(
            step["extras"]["Oasis-Webid"], "old-webid",
            "同批抓到的字段不被抹掉"
        );
        assert_eq!(step["token"], "old-webid", "主 token 不是目标字段时不改");
        assert_eq!(
            step["capturedAt"], "2026-11-03T07:39:25.841Z",
            "登录时刻不随续期改写"
        );
        assert_eq!(saved["minimax"]["token"], "keep-me", "别家档案不被碰");

        // 目标字段正是主 token 自身（source 的字段名命中）时，token 跟着改：
        // 读取层先查 extras 再退回主 token，只改一边会让新旧两份都可读
        write_credential_field(&path, "stepfun", "Oasis-Webid", "new-webid")
            .expect("更新主 token 字段应成功");
        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("读回")).expect("解析凭据");
        assert_eq!(saved["stepfun"]["token"], "new-webid");
        assert_eq!(saved["stepfun"]["extras"]["Oasis-Webid"], "new-webid");
        assert_eq!(
            saved["stepfun"]["extras"]["Oasis-Token"], "new-access...new-refresh",
            "改另一把时上一把的续期成果不能丢"
        );

        // 空值拒绝写入：续期失败时不能把字段清成空串，读取层会拿到空凭据
        assert!(write_credential_field(&path, "stepfun", "Oasis-Token", "   ").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 临时文件名唯一（同一进程内多次调用不互相覆盖）
    fn uuid_like() -> String {
        format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|span| span.as_nanos())
                .unwrap_or_default()
        )
    }
}
