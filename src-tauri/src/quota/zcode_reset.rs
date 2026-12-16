//! 智谱 Coding Plan「可重置额度」：读取剩余重置次数 + 执行一次重置。
//!
//! **凭据**：复用 `auth_capture` 抓到的登录态（`account-tokens.json`），不另开通道。
//! 重置接口要**两把凭据同时在场**，缺一不可（实测）：
//! - `Authorization: Bearer <zcodejwttoken>`：ZCode 账号 JWT
//! - `X-Bigmodel-Authorization: <oauth:bigmodel|zai:access_token>`：业务侧 access token
//!
//! 只给其中一把时的实测结果：仅 JWT → `400 parameter error`；仅 access token → `401`。
//! 所以取数失败必须说清「缺哪一把」，而不是笼统报「查询失败」。
//!
//! **接口位置**：挂在 **zcode.z.ai**，不是 bigmodel.cn——后者同路径恒返回
//! `{"code":500,"msg":"404 NOT_FOUND"}`（已实测，别再试）。
//!
//! 明文只在 Rust 内存里流转，不回传 webview、不额外落盘。

use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use serde_json::Value;

/// ZCode 网关：重置接口的真实 origin
const RESET_ORIGIN: &str = "https://zcode.z.ai";
const STATUS_PATH: &str = "/api/v1/coding-plan/reset/status";
const USE_PATH: &str = "/api/v1/coding-plan/reset/use";
/// 与 ZCode 一致的请求超时（asar: `so=15e3`）
const TIMEOUT_SEC: u64 = 15;
/// ZCode 对幂等键的长度上限（asar: `t.length>64` 即拒绝）
const MAX_IDEMPOTENCY_KEY: usize = 64;

/// 捕获档案里的供应商标识：登录页是 zcode.z.ai，凭据字段与 ZCode 桌面端同名。
///
/// **默认档案**是 `zcode`：存量用户已登录的那把会话就挂在它下面，
/// 第一个智谱配额源继承它（现状无损）。同一家第二个账号用自己的档案
/// （按配额源的「账号档案」字段取），两个账号的重置次数互不相通。
const CAPTURE_PROVIDER: &str = "zcode";
/// 账号 JWT 的字段名（与 ZCode 凭据库同名，抓取脚本按它精确匹配）
const KEY_ZCODE_JWT: &str = "zcodejwttoken";

/* ---------- 协议 ---------- */

/// 一个可重置窗口（5 小时 / 每周）的额度档。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResetWindow {
    /// fiveHour | week
    pub reset_type: String,
    /// 当前可重置次数（`available_*_resets` 数组长度）
    pub available: usize,
    /// 最早一个额度的过期时刻（RFC3339 UTC）；无额度时空串
    pub expires_at: String,
    /// 该窗口上次重置时刻（RFC3339 UTC）；没用过时空串
    pub last_used_at: String,
}

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResetStatus {
    /// 可重置额度来自哪个账号（脱敏标识，仅用于让用户确认读到了哪个账号）
    pub account_label: String,
    pub five_hour: ResetWindow,
    pub week: ResetWindow,
    /// 服务端标记有未读重置历史（ZCode 用它提示「你用掉过重置」）
    pub has_unread_history: bool,
    pub fetched_at: String,
}

/// 执行重置的结果。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResetResult {
    pub used: bool,
    /// 重置后剩余可重置次数（-1 = 未取到，调用方按「未知」处理）
    pub remaining: i64,
}

/* ---------- 凭据 ---------- */

/// 明文 API key（只在 Rust 侧流转）
#[derive(Clone, Default)]
pub struct ZcodeCredentials {
    pub jwt: String,
    pub access_token: String,
}

/// 业务 token 在捕获档案里的候选字段名：两个 provider 各签发一把
const ACCESS_TOKEN_KEYS: [&str; 2] = ["oauth:bigmodel:access_token", "oauth:zai:access_token"];

fn load_credentials(app: &tauri::AppHandle, profile: &str) -> Result<ZcodeCredentials, String> {
    let profile = profile.trim();
    let jwt = crate::auth_capture::read_captured_credential(app, profile, KEY_ZCODE_JWT);
    let access = ACCESS_TOKEN_KEYS
        .iter()
        .find_map(|key| crate::auth_capture::read_captured_credential(app, profile, key));

    match (jwt, access) {
        (Some(jwt), Some(access_token)) => Ok(ZcodeCredentials { jwt, access_token }),
        (None, None) => Err(format!(
            "尚未获取 ZCode 登录信息，请先登录该账号（{profile}）"
        )),
        (None, Some(_)) => {
            Err("登录信息不完整：缺少账号凭据（zcodejwttoken）。请重新登录 ZCode 账号。".into())
        }
        (Some(_), None) => Err(
            "登录信息不完整：缺少业务访问凭据（OAuth access token）。请重新登录 ZCode 账号。"
                .into(),
        ),
    }
}

/* ---------- 接口调用 ---------- */

fn timestamp_ms_to_rfc3339(value: i64) -> String {
    super::extract::timestamp_to_rfc3339(&Value::from(value)).unwrap_or_default()
}

/// ZCode 的请求头（asar `createCodingPlanResetHeaders`）。
/// 凭据含非法头字符时在这里直接报错：静默丢掉鉴权头会把「凭据损坏」
/// 伪装成「登录态过期」（401），把用户引向完全错误的排查方向。
fn reset_headers(
    creds: &ZcodeCredentials,
    json_body: bool,
) -> Result<reqwest::header::HeaderMap, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    let auth = reqwest::header::HeaderValue::from_str(&format!("Bearer {}", creds.jwt))
        .map_err(|_| "登录凭据包含非法字符，请重新登录抓取 ZCode 账号".to_string())?;
    headers.insert(reqwest::header::AUTHORIZATION, auth);
    let access = reqwest::header::HeaderValue::from_str(&creds.access_token)
        .map_err(|_| "业务访问凭据包含非法字符，请重新登录抓取 ZCode 账号".to_string())?;
    headers.insert("X-Bigmodel-Authorization", access);
    headers.insert(
        "Bigmodel-Target-Type",
        reqwest::header::HeaderValue::from_static("PERSONAL"),
    );
    if json_body {
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_static("application/json"),
        );
    }
    Ok(headers)
}

/// 业务错误码 → 人话。`code != 0` 一律是失败。
fn business_error(code: i64, msg: &str) -> String {
    match code {
        // 3001 实测有三个来源：幂等键不是 UUID 形态（生成器已对齐官方 randomUUID）、
        // 服务端不认这次的窗口/额度、以及服务端当前不授予重置机会（`/opportunity` 会先回
        // `3301 grant not allowed`，官方客户端拿到这个码就不给点）。后两者都得去官方客户端
        // 里点一次重置确认资格，光刷新面板没用。
        3001 => format!(
            "请求参数不被接受：{msg}（该窗口已无可用次数、额度已过期，或服务端当前未授予重置机会；\
             后者请到 ZCode 客户端里点一次重置确认资格后回来再试）"
        ),
        3101 => format!("该账号没有智谱 Coding Plan 权益：{msg}"),
        401 | 4010 => "登录态已失效，请重新登录 ZCode 账号".into(),
        403 => "该账号无权执行此操作".into(),
        _ if msg.trim().is_empty() => format!("服务返回业务错误码 {code}"),
        _ => format!("服务返回错误（{code}）：{msg}"),
    }
}

/// 解析响应：先判 HTTP，再判业务码。两层错误都要可读。
///
/// 实测 use 端点的业务错误**用 HTTP 4xx 状态码 + JSON body 表达**
/// （`{"code":3001,"msg":"parameter error"}`），所以 HTTP 非 2xx 时也必须读 body
/// 翻译业务码，裸报「HTTP 400 Bad Request」会把真实原因藏起来。
///
/// 3001 「parameter error」的已知来源（2026-10-11 实测）：幂等键不是 UUID 形态；
/// 服务端也不接受无可用次数 / 已过期额度的窗口。
async fn read_json(response: reqwest::Response, what: &str) -> Result<Value, String> {
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err("登录态已失效，请重新登录 ZCode 账号".into());
    }
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("{what}响应读取失败：{error}"))?;
    if !status.is_success() {
        if let Ok(body) = serde_json::from_str::<Value>(&text) {
            let code = body.get("code").and_then(Value::as_i64).unwrap_or(0);
            if code != 0 {
                return Err(business_error(
                    code,
                    body.get("msg").and_then(Value::as_str).unwrap_or(""),
                ));
            }
        }
        return Err(format!("{what}请求返回 HTTP {status}"));
    }
    let body: Value =
        serde_json::from_str(&text).map_err(|error| format!("{what}响应不是合法 JSON：{error}"))?;
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(0);
    if code != 0 {
        return Err(business_error(
            code,
            body.get("msg").and_then(Value::as_str).unwrap_or(""),
        ));
    }
    Ok(body.get("data").cloned().unwrap_or(Value::Null))
}

/// `now_ms` 之后才过期的额度才算「可用」：官方客户端同样过滤已过期档
/// （asar：`filter(e=>Number.isFinite(e.expireAt)&&e.expireAt>now)`）。
/// 服务端会拒绝对已过期额度的重置（HTTP 400 parameter error，实测），
/// 不过滤的话面板显示「还有 N 次」、点了却被拒。
fn read_window(data: &Value, slot: &str, now_ms: i64) -> ResetWindow {
    let resets = data
        .get(format!("available_{slot}_resets"))
        .and_then(Value::as_array);
    let active: Vec<i64> = resets
        .map(|list| {
            list.iter()
                .filter_map(|item| item.get("expire_at").and_then(Value::as_i64))
                .filter(|expire_at| *expire_at > now_ms)
                .collect()
        })
        .unwrap_or_default();
    let available = active.len();
    // 过期时间取最早的那个：过期顺序决定「先花掉哪个」
    let expires_at = active
        .iter()
        .min()
        .copied()
        .map(timestamp_ms_to_rfc3339)
        .unwrap_or_default();
    let last_used_at = data
        .get(format!("latest_{slot}_reset_history"))
        .and_then(|item| item.get("used_at"))
        .and_then(Value::as_i64)
        .map(timestamp_ms_to_rfc3339)
        .unwrap_or_default();
    ResetWindow {
        reset_type: if slot == "five_hour" {
            "fiveHour"
        } else {
            "week"
        }
        .into(),
        available,
        expires_at,
        last_used_at,
    }
}

/// 读一次可重置额度。
///
/// 按**账号档案**取登录态：重置次数是账号级资源，同一家第二个账号
/// 必须读自己的档案，否则两个供应商显示的是同一份次数。
pub async fn fetch_status(app: &tauri::AppHandle, profile: &str) -> Result<ResetStatus, String> {
    let creds = load_credentials(app, profile)?;
    let response = crate::http::client()
        .get(format!("{RESET_ORIGIN}{STATUS_PATH}"))
        .headers(reset_headers(&creds, false)?)
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .send()
        .await
        .map_err(|error| format!("连接 ZCode 网关失败：{error}"))?;
    let data = read_json(response, "重置额度查询").await?;

    // 账号标识：JWT payload 里的 email / user_id，取不到就空（不影响主流程）
    let account_label = jwt_account_label(&creds.jwt);
    // 过滤已过期额度以「现在」为准；与官方客户端一致用本地时钟
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(i64::MAX);
    Ok(ResetStatus {
        account_label,
        five_hour: read_window(&data, "five_hour", now_ms),
        week: read_window(&data, "week", now_ms),
        has_unread_history: data
            .get("has_unread_history")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        fetched_at: super::extract::now_rfc3339(),
    })
}

/// 从 JWT payload 取账号标识（email → user_id → sub → user.id）；
/// 非 JWT 或解析失败一律空串（只影响面板上的一句标识，不影响主流程）。
///
/// 复用智谱那边的实现：两处都是「登录的是哪个账号」，字段优先级必须一致，
/// 否则同一账号在两个面板显示成不同标识。
///
/// `user.id` 是 MiniMax 控制台会话 Cookie 的形状（payload 里是嵌套的
/// `user: { id }`），没有它 MiniMax 侧恒为空串——面板上就分不出是哪个账号的券。
pub(crate) fn jwt_account_label(jwt: &str) -> String {
    let parts: Vec<&str> = jwt.trim().split('.').collect();
    if parts.len() != 3 {
        return String::new();
    }
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[1])
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok());
    let Some(payload) = decoded else {
        return String::new();
    };
    let parsed: Option<Value> = serde_json::from_str(&payload).ok();
    let Some(node) = parsed else {
        return String::new();
    };
    for field in ["email", "user_id", "sub"] {
        if let Some(value) = node.get(field).and_then(Value::as_str) {
            if !value.trim().is_empty() {
                return value.to_string();
            }
        }
    }
    // 嵌套形状：MiniMax 会话 Cookie 的 payload 是 `user: { id }`
    if let Some(value) = node
        .get("user")
        .and_then(|user| user.get("id"))
        .and_then(Value::as_str)
    {
        if !value.trim().is_empty() {
            return value.to_string();
        }
    }
    String::new()
}

/// 前端的时间窗标识 → ZCode 线格式。前端只认 `fiveHour` / `week`，
/// 其余写法是历史别名与线上值，一并接受，避免调用方各自判断。
fn wire_reset_type(reset_type: &str) -> Result<&'static str, String> {
    match reset_type.trim() {
        "fiveHour" | "five_hour" | "FIVE_HOUR" => Ok("FIVE_HOUR"),
        "week" | "WEEK" => Ok("WEEK"),
        other => Err(format!("未知的重置类型：{other}")),
    }
}

/// 消耗一次重置额度。
///
/// `idempotency_key` 由调用方生成并在重试时复用：ZCode 侧按它去重，
/// 网络抖动重发不会二次扣额度。
pub async fn use_reset(
    app: &tauri::AppHandle,
    profile: &str,
    reset_type: &str,
    idempotency_key: &str,
) -> Result<ResetResult, String> {
    let wire_type = wire_reset_type(reset_type)?;
    let key = idempotency_key.trim();
    if key.is_empty() || key.len() > MAX_IDEMPOTENCY_KEY {
        return Err("幂等键为空或超过 64 字符".into());
    }
    let creds = load_credentials(app, profile)?;
    let body = serde_json::json!({ "idempotency_key": key, "reset_type": wire_type });

    let response = crate::http::client()
        .post(format!("{RESET_ORIGIN}{USE_PATH}"))
        .headers(reset_headers(&creds, true)?)
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .body(body.to_string())
        .send()
        .await
        .map_err(|error| format!("连接 ZCode 网关失败：{error}"))?;
    let data = read_json(response, "重置").await?;
    let used = data.get("used").and_then(Value::as_bool).unwrap_or(false);

    // 执行后立刻回读一次，让前端拿到扣减后的真实剩余数
    let remaining = match fetch_status(app, profile).await {
        Ok(status) => match wire_type {
            "FIVE_HOUR" => status.five_hour.available as i64,
            _ => status.week.available as i64,
        },
        Err(_) => -1,
    };
    Ok(ResetResult { used, remaining })
}

/* ---------- Tauri 命令 ---------- */

#[tauri::command]
pub async fn zcode_reset_status(
    app: tauri::AppHandle,
    account_profile: String,
) -> Result<ResetStatus, crate::command_error::CommandError> {
    fetch_status(&app, &account_profile)
        .await
        .map_err(crate::command_error::CommandError::quota)
}

#[tauri::command]
pub async fn zcode_reset_use(
    app: tauri::AppHandle,
    account_profile: String,
    reset_type: String,
    idempotency_key: String,
) -> Result<ResetResult, String> {
    use_reset(&app, &account_profile, &reset_type, &idempotency_key).await
}

/// 供前端生成幂等键：每次点击一个，**必须是 UUID v4**。
///
/// 官方客户端走 `crypto.randomUUID()`（asar `Wpt`），实测服务端只收 UUID 形态：
/// `omp-{毫秒十六进制}-{随机十六进制}` 这种短键会被 `use` 端点拒为
/// `HTTP 400 / code 3001 "parameter error"`（2026-10-11 实测，换成 UUID 即 200）。
/// 上限仍是 64 字符（官方同款校验）。
#[tauri::command]
pub fn zcode_reset_idempotency_key() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_window_counts_slots_and_takes_earliest_expiry() {
        let data = json!({
            "available_five_hour_resets": [
                { "expire_at": 1793200000000i64 },
                { "expire_at": 1793100000000i64 }
            ],
            "available_week_resets": [],
            "latest_five_hour_reset_history": { "used_at": 1790900000000i64 },
            "latest_week_reset_history": null
        });
        // 2026-10-11：两档都还没过期
        let five = read_window(&data, "five_hour", 1760160000000i64);
        assert_eq!(five.reset_type, "fiveHour");
        assert_eq!(five.available, 2);
        // 最早过期的那次才决定「什么时候必须用掉」
        assert_eq!(five.expires_at, "2026-10-27T11:20:00.000Z");
        assert_eq!(five.last_used_at, "2026-10-02T00:13:20.000Z");

        let week = read_window(&data, "week", 1760160000000i64);
        assert_eq!(week.reset_type, "week");
        assert_eq!(week.available, 0);
        assert_eq!(week.expires_at, "", "没有额度时不能编一个过期时间出来");
        assert_eq!(week.last_used_at, "");
    }

    #[test]
    fn read_window_ignores_expired_slots() {
        // 服务端会拒绝对已过期额度的重置（400 parameter error，实测），
        // 已过期档不能计入可用次数，也不能当选「最早过期」
        let data = json!({
            "available_five_hour_resets": [
                { "expire_at": 1760150000000i64 },
                { "expire_at": 1793100000000i64 }
            ]
        });
        let window = read_window(&data, "five_hour", 1760160000000i64);
        assert_eq!(window.available, 1, "已过期的那档不算数");
        assert_eq!(window.expires_at, "2026-10-27T11:20:00.000Z");

        // 全部过期：可用 0、过期时间空串（与「没有额度」同形状）
        let all_expired = json!({ "available_five_hour_resets": [{ "expire_at": 1i64 }] });
        let none = read_window(&all_expired, "five_hour", 1760160000000i64);
        assert_eq!(none.available, 0);
        assert_eq!(none.expires_at, "");
    }

    #[test]
    fn read_window_tolerates_missing_fields() {
        // 字段缺失是常态（没用过就没有 history），不能 panic 也不能瞎编
        let empty = json!({});
        let window = read_window(&empty, "five_hour", 1760160000000i64);
        assert_eq!(window.available, 0);
        assert_eq!(window.expires_at, "");
        assert_eq!(window.last_used_at, "");
    }

    #[test]
    fn reset_type_aliases_all_map_to_wire_values() {
        // 分支映射靠 use_reset 的请求副作用验证不了（要网络），这里锁住拒绝路径：
        // 未知类型必须在发请求前就报错
        assert_eq!(wire_reset_type("fiveHour").unwrap(), "FIVE_HOUR");
        assert_eq!(wire_reset_type("five_hour").unwrap(), "FIVE_HOUR");
        assert_eq!(wire_reset_type("FIVE_HOUR").unwrap(), "FIVE_HOUR");
        assert_eq!(wire_reset_type("week").unwrap(), "WEEK");
        assert_eq!(wire_reset_type("WEEK").unwrap(), "WEEK");
        for bad in ["day", "", "FIVE"] {
            assert!(wire_reset_type(bad).is_err(), "got {bad}");
        }
    }

    #[test]
    fn business_codes_translate_into_actionable_chinese() {
        assert!(business_error(3101, "no plan").contains("没有智谱 Coding Plan 权益"));
        assert!(business_error(3001, "parameter error").contains("参数"));
        assert!(business_error(401, "").contains("登录态已失效"));
        assert!(business_error(9999, "").contains("9999"));
        assert!(
            business_error(9999, "  ").contains("9999"),
            "空 msg 不该拼出多余分隔"
        );
    }

    #[test]
    fn jwt_account_label_reads_email_then_user_id() {
        let encode = |raw: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        assert_eq!(
            jwt_account_label(&format!(
                "h.{}.s",
                encode(br#"{"email":"a@b.c","user_id":"7"}"#)
            )),
            "a@b.c"
        );
        assert_eq!(
            jwt_account_label(&format!("h.{}.s", encode(br#"{"user_id":"7"}"#))),
            "7"
        );
        assert_eq!(jwt_account_label("not-a-jwt"), "");
    }

    /// MiniMax 控制台会话 Cookie 的 payload 是嵌套的 `user: { id }`：
    /// 没有这层兜底，MiniMax 侧的账号标识恒为空串，面板分不出是哪家账号的券。
    #[test]
    fn jwt_account_label_falls_back_to_nested_user_id() {
        let encode = |raw: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        assert_eq!(
            jwt_account_label(&format!(
                "h.{}.s",
                encode(br#"{"user":{"id":"490925521416826881"}}"#)
            )),
            "490925521416826881"
        );
        // 顶层字段优先于嵌套
        assert_eq!(
            jwt_account_label(&format!(
                "h.{}.s",
                encode(br#"{"email":"a@b.c","user":{"id":"9"}}"#)
            )),
            "a@b.c"
        );
        // 嵌套里没有 id 时不返回空串以外的东西
        assert_eq!(
            jwt_account_label(&format!("h.{}.s", encode(br#"{"user":{"name":"x"}}"#))),
            ""
        );
    }

    #[test]
    fn idempotency_keys_are_unique_and_within_server_limit() {
        let a = zcode_reset_idempotency_key();
        let b = zcode_reset_idempotency_key();
        assert_ne!(
            a, b,
            "两次点击必须拿到不同的幂等键，否则第二次会被服务端当重放"
        );
        assert!(a.len() <= MAX_IDEMPOTENCY_KEY, "超长会被 ZCode 直接拒绝");
    }

    #[test]
    fn idempotency_keys_are_uuid_v4_like_the_official_client() {
        // 官方走 crypto.randomUUID()，服务端只收 UUID 形态：短键（omp-xxx-yyy）
        // 会被 use 端点拒为 HTTP 400 / code 3001「parameter error」（2026-10-11 实测）。
        // 这个断言就是那次踩坑的护栏，别再退回自定义短键。
        let shape = |key: &str| {
            let parts: Vec<&str> = key.split('-').collect();
            parts.len() == 5
                && parts[0].len() == 8
                && parts[1].len() == 4
                && parts[2].len() == 4
                && parts[3].len() == 4
                && parts[4].len() == 12
                && parts
                    .iter()
                    .all(|part| part.bytes().all(|byte| byte.is_ascii_hexdigit()))
        };
        for _ in 0..16 {
            let key = zcode_reset_idempotency_key();
            assert!(shape(&key), "不是 UUID 形态：{key}");
            // version 4 / variant 10xx 位不能变
            let parts: Vec<&str> = key.split('-').collect();
            assert!(parts[2].starts_with('4'), "version 位不是 4：{key}");
            assert!(
                matches!(&parts[3][0..1], "8" | "9" | "a" | "b"),
                "variant 位不对：{key}"
            );
        }
    }

    #[test]
    fn illegal_credential_chars_fail_loudly_instead_of_silent_401() {
        // 抓取可能存进坏凭据（标题通道截断/换行污染）：丢头发请求只会得到误导性的
        // 「登录态已失效」，必须在这里就说清是凭据本身坏了。注意 HeaderValue 允许
        // obs-text（非 ASCII 可见字节），真正被拒的是 \r \n 等控制字符
        let bad = ZcodeCredentials {
            jwt: "eyJ.payload\n.sig".into(),
            access_token: "ok-token".into(),
        };
        let error = reset_headers(&bad, false).unwrap_err();
        assert!(error.contains("非法字符"), "got {error}");

        let good = ZcodeCredentials {
            jwt: "eyJhbGci.payload.sig".into(),
            access_token: "access".into(),
        };
        let headers = reset_headers(&good, true).unwrap();
        assert_eq!(
            headers
                .get(reqwest::header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok()),
            Some("Bearer eyJhbGci.payload.sig")
        );
        assert!(headers.contains_key("X-Bigmodel-Authorization"));
    }
}
