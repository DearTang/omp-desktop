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

use super::minimax_reset::{load_credentials, read_json, gateway_headers, GATEWAY_ORIGIN, GATEWAY_TIMEOUT_SEC};

/// 与重置券同一网关、同一套抓取的登录态；两个常量都取自 minimax_reset 以免两处漂移。
const CREDIT_ORIGIN: &str = GATEWAY_ORIGIN;
const TIMEOUT_SEC: u64 = GATEWAY_TIMEOUT_SEC;
const CREDIT_PATH: &str = "/backend/account/token_plan_credit";
const FALLBACK_PATH: &str = "/backend/account/token_plan_credit/fallback";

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
    }
}

/* ---------- 接口调用 ---------- */

/// 拉取积分余额与开关状态。
///
/// 按供应商取该供应商自己的登录态：积分是账号级资源，两个账号互不相通。
pub async fn fetch_status(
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
        read_credit(&body, &super::super::minimax_reset::MinimaxCredentials::default())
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
        assert!(read_fallback_echo(&body, true), "缺字段时应回落到请求值 true");
        assert!(!read_fallback_echo(&body, false), "缺字段时应回落到请求值 false");
        // 字段存在但不是 bool（序列化漂移）同样回落
        let drifted = json!({"token_plan_credit_fallback_enabled": "true"});
        assert!(read_fallback_echo(&drifted, true), "非 bool 时应回落到请求值 true");
        // 回读值本身有效时必须以它为准（请求 true、服务端回 false → false）
        let echoed = json!({"token_plan_credit_fallback_enabled": false});
        assert!(!read_fallback_echo(&echoed, true), "有效回读值应优先于请求值");
    }
}
