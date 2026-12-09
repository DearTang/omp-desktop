//! MiniMax 编程套餐「积分余额」与「积分自动消耗」开关。
//!
//! **与重置券是同一条业务线、同一套凭据**（控制台登录态：`access_token` +
//! `_token` Cookie），所以凭据加载、请求头构造、错误码翻译全部复用
//! `minimax_reset` 的实现，不另起一套——两处各写一份字面量必然漂移。
//!
//! **接口位置**（2026-10-16 从控制台 `console/usage` 页面前端产物逆出，
//! 并用真实登录态逐条实测通过）：
//! - `GET  {origin}/backend/account/token_plan_credit`
//!   → `{total_credits, used_credits, remaining_credits,
//!       token_plan_credit_fallback_enabled,
//!       balance_breakdown:{total_balance, buckets:[...]}, api_key, base_resp}`
//! - `PUT  {origin}/backend/account/token_plan_credit/fallback`  body `{enabled: bool}`
//!   → `{token_plan_credit_fallback_enabled, base_resp}`（回读式返回，直接以它为准）
//!
//! 三个积分来源在服务端已合并成一个余额，`buckets` 只是明细
//! （订阅积分 / 充值积分 / 赠送积分），面板只展示总额与消耗开关。

use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use super::minimax_reset::{
    gateway_headers, load_credentials, read_json, GATEWAY_ORIGIN, GATEWAY_TIMEOUT_SEC,
};

/// 与重置券同一网关、同一套抓取的登录态；两个常量都取自 minimax_reset 以免两处漂移。
const CREDIT_ORIGIN: &str = GATEWAY_ORIGIN;
const TIMEOUT_SEC: u64 = GATEWAY_TIMEOUT_SEC;
const CREDIT_PATH: &str = "/backend/account/token_plan_credit";
const FALLBACK_PATH: &str = "/backend/account/token_plan_credit/fallback";
/// MiniMax Code 的账户信息接口（会员 + 积分池）。与控制台不是同一套鉴权：
/// 实测控制台 `_token` Cookie 调它回 401，只有 MiniMax Code 的 OAuth access token 可用。
/// 取数来源：客户端产物 `matrix/api/v1/commerce/get_membership_info`（2026-11-26 实测）。
const MEMBERSHIP_PATH: &str = "/matrix/api/v1/commerce/get_membership_info";
/// MiniMax Code 网关：国内 / 国际各一套（与 OAuth 登录的区域一致）。
const CODE_ORIGIN_CN: &str = "https://agent.minimax.cn";
const CODE_ORIGIN_EN: &str = "https://agent.minimax.io";

/* ---------- 协议 ---------- */

/// 积分余额与自动消耗开关。
///
/// 全部数值服务端给的是整数积分，缺失时按 0 处理：面板上「0 积分」与「未知」
/// 对用户的动作完全一样（都不能用），把缺失渲染成 0 比留个空字段更省事。
///
/// **没有 ok 字段**：失败一律以 `Err(String)` 上抛、由命令拒绝承载，前端按
/// rejection 渲染错误态；再留一个恒为 true 的 ok 只会诱使前端去分支一个
/// 永不变化的值（此前正是如此，前端 TS 类型里根本没声明它）。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CreditStatus {
    /// 累计获得（订阅 + 充值 + 赠送）
    pub total_credits: i64,
    pub used_credits: i64,
    /// 剩余可用；面板主数字
    pub remaining_credits: i64,
    /// 「积分自动消耗」：订阅配额用完后是否自动花积分
    /// 服务端可能不给这个字段（老账号），按「未开启」展示
    pub fallback_enabled: bool,
    /// 脱敏账号标识，仅供确认读到哪个账号
    pub account_label: String,
    /// MiniMax Code 账户积分池（付费 + 免费/签到）。
    /// 需要该供应商自己的 OAuth 登录态；未登录 / 查询失败为 None，
    /// 前端按「只有订阅积分」降级展示。
    pub op_credits: Option<OpCredits>,
    /// 该供应商是否已登录 MiniMax Code（OAuth）。前端据此区分
    /// 「没登录所以没数据」与「登录了但账号没有免费积分池」。
    pub code_authed: bool,
    /// **控制台会话**是否可用：订阅积分、自动消耗开关、`account_label` 的数据源。
    ///
    /// 与 [`Self::code_authed`] 是两套完全独立的凭据（控制台 `_token` Cookie /
    /// MiniMax Code OAuth）。此处为 false 不代表整条命令失败——积分池仍可能可用。
    pub session_authed: bool,
    /// 控制台会话不可用的原因（未登录 / 登录态失效 / 请求失败）；可用时空串。
    pub session_error: String,
}

/// MiniMax Code 账户积分池：`op_credit_summary` 的三个余额。
///
/// 服务端给的是带小数的字符串（`"8531.533"` / `"12371.864"`），客户端界面
/// （MiniMax Code）显示整数部分并用 `付费 + 免费` 拼接；这里同样取整数部分，
/// 面板与官方客户端读数一致。
#[derive(Serialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpCredits {
    /// 合计（付费 + 免费）
    pub total: i64,
    /// 付费积分剩余（订阅 / 充值获得）
    pub purchased: i64,
    /// 免费积分剩余（签到奖励等；不可用于图片/视频生成）
    pub free: i64,
}

/// 开关写入的结果。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CreditFallbackResult {
    /// 写入后的真实开关值（服务端回读值，不是请求值）
    pub fallback_enabled: bool,
}

/* ---------- 解析 ---------- */

/// 积分字段可能是数字、数字字符串，或**浮点**（`1200.0`）。
///
/// 三种都吃：只认 `as_i64` 的话，服务端把整数序列化成 `1200.0` 时
/// serde_json 解析成 f64、`as_i64()` 返回 None，余额会被静默归零——
/// 正是这个 helper 存在的意义。浮点按四舍五入取整（积分本就是整数量）。
fn int_field_loose(body: &Value, key: &str) -> i64 {
    match body.get(key) {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f.round() as i64))
            .unwrap_or(0),
        Some(Value::String(s)) => s
            .trim()
            .parse::<i64>()
            .or_else(|_| s.trim().parse::<f64>().map(|f| f.round() as i64))
            .unwrap_or(0),
        _ => 0,
    }
}

/// 从 access token 取账号标识。与重置券同源（都走 `zcode_reset::jwt_account_label`），
/// 字段优先级必须一致，否则同一账号在两个面板显示成不同标识。
///
/// access token 缺失时退到会话 Cookie（它也是 JWT，payload 带 user.id）——
/// 控制台登录常常只有 Cookie，没有它 MiniMax 侧恒为空串。
fn account_label(creds: &super::minimax_reset::MinimaxCredentials) -> String {
    let from_access = super::zcode_reset::jwt_account_label(&creds.access_token);
    if !from_access.is_empty() {
        return from_access;
    }
    super::zcode_reset::jwt_account_label(&creds.session_cookie)
}

/// 解析 `token_plan_credit` 响应。纯函数，便于离线跑单测。
fn read_credit(body: &Value, creds: &super::minimax_reset::MinimaxCredentials) -> CreditStatus {
    CreditStatus {
        total_credits: int_field_loose(body, "total_credits"),
        used_credits: int_field_loose(body, "used_credits"),
        remaining_credits: int_field_loose(body, "remaining_credits"),
        fallback_enabled: body
            .get("token_plan_credit_fallback_enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        account_label: account_label(creds),
        op_credits: None,
        code_authed: false,
        session_authed: false,
        session_error: String::new(),
    }
}

/* ---------- MiniMax Code 账户积分池（付费 + 免费/签到） ---------- */

/// 积分数值的整数部分。
///
/// `op_credit_summary` 给的是**字符串小数**（`"8531.533"`），也可能漂移成数字；
/// 两种都吃，小数直接截断——MiniMax Code 的显示同样是整数部分（`split('.')`）。
fn credit_integer(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|float| float.trunc() as i64)),
        Value::String(text) => {
            let trimmed = text.trim();
            // 先按整数解析（服务端绝大多数是整数字符串）；小数与指数形态交给 f64，
            // 避免 "1e3" 被按 '.'/'e' 切段后误读成 1。
            if let Ok(integer) = trimmed.parse::<i64>() {
                return Some(integer);
            }
            trimmed
                .parse::<f64>()
                .ok()
                .filter(|value| value.is_finite())
                .map(|value| value.trunc() as i64)
        }
        _ => None,
    }
}

/// 解析 `get_membership_info` 里的 `op_credit_summary`。
///
/// 三项缺一即视为「没有这份数据」：MiniMax Code 自己的判据也是如此
/// （任一字段缺失时整行不显示），半份数据拼出来的「付费 + 免费」会误导用户。
fn read_op_credits(body: &Value) -> Option<OpCredits> {
    let summary = body.get("op_credit_summary")?;
    let total = credit_integer(summary.get("total_remaining_amount"))?;
    let purchased = credit_integer(
        summary
            .get("purchased_remaining_amount")
            .or_else(|| summary.get("purchased_credit")),
    )?;
    let free = credit_integer(
        summary
            .get("free_remaining_amount")
            .or_else(|| summary.get("free_credit")),
    )?;
    Some(OpCredits {
        total,
        purchased,
        free,
    })
}

/// 拉 MiniMax Code 账户积分池。
///
/// **只认 OAuth**：这套接口挂 `agent.minimax.cn`，控制台 `_token` Cookie 实测 401；
/// 凭据按供应商档案取，两个账号各看各的。积分池本身取不到一律 None——
/// 免费积分是附加信息，不能把主余额（订阅额度）一起拖垮。
/// 返回 `(是否已登录 MiniMax Code, 积分池)`：两个信息前端都要用。
async fn fetch_op_credits(provider_id: &str) -> (bool, Option<OpCredits>) {
    let auth = match crate::minimax_code_auth::resolve(provider_id).await {
        Ok(auth) => auth,
        // 只有「凭据失效」才算未登录。账号服务连不上时凭据可能仍然有效，
        // 标成未登录会把用户引向「重新登录」这条同样必然失败的路径。
        Err(error) if error.needs_login() => return (false, None),
        Err(_) => return (true, None),
    };
    let origin = if auth.region.as_str() == "cn" {
        CODE_ORIGIN_CN
    } else {
        CODE_ORIGIN_EN
    };
    let response = crate::http::client()
        .post(format!("{origin}{MEMBERSHIP_PATH}"))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {}", auth.token),
        )
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .body("{}")
        .send()
        .await;
    let Ok(response) = response else {
        return (true, None);
    };
    let body = match read_json(response, "MiniMax Code 账户信息").await {
        Ok(body) => body,
        Err(_) => return (true, None),
    };
    (true, read_op_credits(&body))
}

/* ---------- 接口调用 ---------- */

/// 拉取积分余额与开关状态。
///
/// 按供应商取该供应商自己的登录态：积分是账号级资源，两个账号互不相通。
///
/// **两路凭据独立降级**（2026-11-28）：控制台会话与 MiniMax Code OAuth 是两套
/// 完全不同的凭据，任一缺失都很常见（只登录 Code、只登录控制台）。此前会话缺失
/// 直接 `Err`，导致只登录 Code 的用户连积分池都看不到——面板只剩一句「去登录」，
/// 用户以为积分没了。现在一路失败只填自己的 `session_error`，另一路照常展示。
pub async fn fetch_status(
    app: &tauri::AppHandle,
    provider_id: &str,
) -> Result<CreditStatus, String> {
    let session = fetch_session_credit(app, provider_id).await;
    let (code_authed, op_credits) = fetch_op_credits(provider_id).await;
    Ok(compose_status(session, code_authed, op_credits))
}

/// 控制台会话那一路：凭据 + `token_plan_credit`。
async fn fetch_session_credit(
    app: &tauri::AppHandle,
    provider_id: &str,
) -> Result<CreditStatus, String> {
    let creds = load_credentials(app, provider_id)?;
    let response = crate::http::client()
        .get(format!("{CREDIT_ORIGIN}{CREDIT_PATH}"))
        .headers(gateway_headers(&creds, false)?)
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .send()
        .await
        .map_err(|error| format!("连接 MiniMax 网关失败：{error}"))?;
    let body = read_json(response, "积分余额查询").await?;
    Ok(read_credit(&body, &creds))
}

/// 合并两路结果。纯函数：网络不可用的分支也能用单测钉住。
fn compose_status(
    session: Result<CreditStatus, String>,
    code_authed: bool,
    op_credits: Option<OpCredits>,
) -> CreditStatus {
    let (mut status, session_error) = match session {
        Ok(status) => (status, String::new()),
        Err(error) => (CreditStatus::default(), error),
    };
    status.session_authed = session_error.is_empty();
    status.session_error = session_error;
    status.op_credits = op_credits;
    status.code_authed = code_authed;
    status
}

/// 写入「积分自动消耗」开关。
///
/// 服务端回读 `token_plan_credit_fallback_enabled`，直接以它为准：
/// 写失败时这个字段会是旧值，前端据此回滚 UI，不必再补一次读。
pub async fn set_fallback(
    app: &tauri::AppHandle,
    provider_id: &str,
    enabled: bool,
) -> Result<CreditFallbackResult, String> {
    let creds = load_credentials(app, provider_id)?;
    let payload = serde_json::json!({ "enabled": enabled });
    let response = crate::http::client()
        .put(format!("{CREDIT_ORIGIN}{FALLBACK_PATH}"))
        .headers(gateway_headers(&creds, true)?)
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .body(payload.to_string())
        .send()
        .await
        .map_err(|error| format!("连接 MiniMax 网关失败：{error}"))?;
    let body = read_json(response, "积分开关写入").await?;
    Ok(CreditFallbackResult {
        // 回读字段缺失或不是 bool 时**回落到请求值**而不是 false：
        // 走到这里 read_json 已保证 status_code == 0（写入确实成功了），
        // 此时报 false 会让前端把开关收敛到「关」、同时弹一句「已开启」的成功提示，
        // 与文档里「回读式返回，直接以它为准」的契约正好相反。
        fallback_enabled: read_fallback_echo(&body, enabled),
    })
}

/// 解析回读的开关值：字段缺失或非 bool（序列化漂移）时回落到**请求值**。
///
/// 抽成纯函数是为了让测试真的跑生产逻辑——原先测试把同一个表达式抄了一遍，
/// 生产侧把 `unwrap_or(enabled)` 改成 `unwrap_or(false)` 测试照样绿。
fn read_fallback_echo(body: &Value, requested: bool) -> bool {
    body.get("token_plan_credit_fallback_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(requested)
}

/* ---------- Tauri 命令 ---------- */

/// 读积分余额。`account_profile` 决定读哪个账号的登录态——积分是账号级资源。
#[tauri::command]
pub async fn minimax_credit_status(
    app: tauri::AppHandle,
    account_profile: String,
) -> Result<CreditStatus, String> {
    fetch_status(&app, &account_profile).await
}

#[tauri::command]
pub async fn minimax_credit_set_fallback(
    app: tauri::AppHandle,
    account_profile: String,
    enabled: bool,
) -> Result<CreditFallbackResult, String> {
    set_fallback(&app, &account_profile, enabled).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// read_credit 只解析响应体，账号标识单独从凭据取，测试用空凭据即可。
    fn parse(body: Value) -> CreditStatus {
        read_credit(
            &body,
            &super::super::minimax_reset::MinimaxCredentials::default(),
        )
    }

    #[test]
    fn reads_credit_fields_and_fallback_flag() {
        let status = parse(json!({
            "total_credits": 1200,
            "used_credits": 300,
            "remaining_credits": 900,
            "token_plan_credit_fallback_enabled": true,
            "base_resp": {"status_code": 0, "status_msg": "success"}
        }));
        assert_eq!(status.total_credits, 1200);
        assert_eq!(status.used_credits, 300);
        assert_eq!(status.remaining_credits, 900);
        assert!(status.fallback_enabled);
    }

    /// 无积分账号：全 0，开关关闭。这是最常见的形态，不能因为缺字段就报错。
    #[test]
    fn zero_credit_account_renders_as_zero_not_error() {
        let status = parse(json!({
            "total_credits": 0,
            "used_credits": 0,
            "remaining_credits": 0,
            "balance_breakdown": {"total_balance": 0, "buckets": []},
            "token_plan_credit_fallback_enabled": true,
            "base_resp": {"status_code": 0, "status_msg": "success"}
        }));
        assert_eq!(status.remaining_credits, 0);
        assert!(status.fallback_enabled);
    }

    /// 老账号可能不带开关字段：按「未开启」展示，而不是崩掉。
    #[test]
    fn missing_fallback_field_defaults_to_off() {
        let status = parse(json!({
            "total_credits": 10,
            "used_credits": 0,
            "remaining_credits": 10,
            "base_resp": {"status_code": 0, "status_msg": "success"}
        }));
        assert!(!status.fallback_enabled);
        assert_eq!(status.remaining_credits, 10);
    }

    /// 数字字符串也要吃：服务端换序列化方式不该让余额变 0。
    #[test]
    fn numeric_strings_are_accepted() {
        let status = parse(json!({
            "total_credits": "1200",
            "used_credits": "300",
            "remaining_credits": "900",
            "base_resp": {"status_code": 0, "status_msg": "success"}
        }));
        assert_eq!(status.total_credits, 1200);
        assert_eq!(status.remaining_credits, 900);
    }

    /// 业务错误码翻译与重置券同源，1004 必须翻成登录态失效。
    #[test]
    fn shared_business_error_translates_login_expiry() {
        let msg = super::super::minimax_reset::business_error(1004, "not login");
        assert!(msg.contains("登录态已失效"));
    }

    /// 浮点也要吃：服务端把整数序列化成 `1200.0` 时 serde_json 给的是 f64，
    /// `as_i64()` 返回 None——只认整数就会把余额静默归零（本 helper 存在的意义）。
    #[test]
    fn fractional_numbers_are_rounded_not_zeroed() {
        let status = parse(json!({
            "total_credits": 1200.0,
            "used_credits": 300.4,
            "remaining_credits": "899.6",
            "base_resp": {"status_code": 0, "status_msg": "success"}
        }));
        assert_eq!(status.total_credits, 1200);
        assert_eq!(status.used_credits, 300);
        assert_eq!(status.remaining_credits, 900);
    }

    /// 回读字段缺失时回落**请求值**而不是 false：走到那里写入已经成功
    /// （read_json 保证 status_code == 0），报 false 会让前端把开关收敛到「关」
    /// 却同时弹「已开启」，与「回读式返回」的契约相反。
    ///
    /// 直接调用生产侧的 `read_fallback_echo`：抄一遍表达式的话，生产逻辑改了
    /// 测试也不会红（这正是它要防的漂移）。
    #[test]
    fn fallback_echo_falls_back_to_requested_value() {
        let body = json!({"base_resp": {"status_code": 0, "status_msg": "success"}});
        assert!(
            read_fallback_echo(&body, true),
            "缺字段时应回落到请求值 true"
        );
        assert!(
            !read_fallback_echo(&body, false),
            "缺字段时应回落到请求值 false"
        );
        // 字段存在但不是 bool（序列化漂移）同样回落
        let drifted = json!({"token_plan_credit_fallback_enabled": "true"});
        assert!(
            read_fallback_echo(&drifted, true),
            "非 bool 时应回落到请求值 true"
        );
        // 回读值本身有效时必须以它为准（请求 true、服务端回 false → false）
        let echoed = json!({"token_plan_credit_fallback_enabled": false});
        assert!(
            !read_fallback_echo(&echoed, true),
            "有效回读值应优先于请求值"
        );
    }

    /// 账户积分池：服务端给字符串小数，取整数部分（与 MiniMax Code 的显示一致）。
    #[test]
    fn op_credits_reads_string_decimals_as_integers() {
        let body = json!({
            "op_credit_summary": {
                "total_remaining_amount": "20903.396999999997",
                "purchased_remaining_amount": "8531.533",
                "free_remaining_amount": "12371.864"
            },
            "base_resp": {"status_code": 0, "status_msg": "success"}
        });
        assert_eq!(
            read_op_credits(&body),
            Some(OpCredits {
                total: 20903,
                purchased: 8531,
                free: 12371
            })
        );
    }

    /// 字段漂移：旧名（`purchased_credit` / `free_credit`）与数字形式都要认。
    #[test]
    fn op_credits_accepts_legacy_names_and_numbers() {
        let body = json!({
            "op_credit_summary": {
                "total_remaining_amount": 1200,
                "purchased_credit": 800,
                "free_credit": 400
            }
        });
        assert_eq!(
            read_op_credits(&body),
            Some(OpCredits {
                total: 1200,
                purchased: 800,
                free: 400
            })
        );
    }

    /// 任一字段缺失 → 整份丢弃：半份数据拼出的「付费 + 免费」会误导用户。
    #[test]
    fn op_credits_requires_all_three_fields() {
        let missing_free = json!({
            "op_credit_summary": {
                "total_remaining_amount": "100",
                "purchased_remaining_amount": "100"
            }
        });
        assert_eq!(read_op_credits(&missing_free), None);
        assert_eq!(read_op_credits(&json!({})), None, "没有摘要就该整行不显示");
    }

    /// 0 是合法余额（免费积分用完了），不能被当成缺失。
    #[test]
    fn op_credits_zero_free_is_valid() {
        let body = json!({
            "op_credit_summary": {
                "total_remaining_amount": "8531.533",
                "purchased_remaining_amount": "8531.533",
                "free_remaining_amount": "0"
            }
        });
        assert_eq!(
            read_op_credits(&body),
            Some(OpCredits {
                total: 8531,
                purchased: 8531,
                free: 0
            })
        );
    }

    /// 指数形式（`1e3`）不能被按 '.'/'e' 切段读成 1。
    #[test]
    fn op_credits_accepts_exponent_notation() {
        let body = json!({
            "op_credit_summary": {
                "total_remaining_amount": "1e3",
                "purchased_remaining_amount": "1.2e3",
                "free_remaining_amount": "0e0"
            }
        });
        assert_eq!(
            read_op_credits(&body),
            Some(OpCredits {
                total: 1000,
                purchased: 1200,
                free: 0
            })
        );
    }

    /// 控制台会话缺失（只登录了 MiniMax Code）不能让积分池一起消失：
    /// 两路凭据独立，这是「积分只显示一部分」的主因。
    #[test]
    fn session_failure_keeps_code_credit_pool() {
        let pool = OpCredits {
            total: 20903,
            purchased: 8531,
            free: 12371,
        };
        let status = compose_status(
            Err("尚未获取 minimax 的 MiniMax 登录信息".into()),
            true,
            Some(pool.clone()),
        );
        assert!(!status.session_authed, "会话缺失必须如实标记");
        assert!(status.session_error.contains("MiniMax 登录信息"));
        assert_eq!(
            status.op_credits,
            Some(pool),
            "积分池不得被会话失败连带清掉"
        );
        assert!(status.code_authed);
        assert_eq!(status.remaining_credits, 0);
    }

    /// 会话正常时错误为空、订阅余额原样保留；积分池缺失不反过来影响会话。
    #[test]
    fn session_success_is_independent_of_missing_pool() {
        let mut session = CreditStatus::default();
        session.remaining_credits = 900;
        session.account_label = "a***@example.com".into();
        let status = compose_status(Ok(session), false, None);
        assert!(status.session_authed);
        assert!(status.session_error.is_empty());
        assert_eq!(status.remaining_credits, 900);
        assert_eq!(status.account_label, "a***@example.com");
        assert_eq!(status.op_credits, None);
        assert!(!status.code_authed);
    }
}
