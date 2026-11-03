//! StepFun（阶跃星辰）配额查询适配器。
//!
//! 三条查询通道，一条源配置即可覆盖：
//!
//! 1. **Step Plan 订阅额度**（控制台登录态，`platform.stepfun.com` 的
//!    `QueryStepPlanRateLimit` / `GetStepPlanStatus`）。这是 Step Plan 用户
//!    唯一能看到自己订阅余量的通道——官方文档只公开了 `GET /v1/accounts`
//!    （按量计费的账户余额），订阅额度没有公开端点，接口形状与
//!    `oasis-appid` / `oasis-webid` 头的约定来自 CodexBar / Pulse 两个
//!    参考实现（均从控制台前端产物逆出并实测）。
//!    - Coding Plan（老套餐，`plan_family` 非 2）：5 小时 + 每周两个窗口，
//!      字段是**剩余比例**，要反转为已用占比；
//!    - Token Plan（`plan_family == 2`，Mini/Plus/Pro/Max）：没有速率窗口，
//!      用 `credit_buckets` 的 total/residual 算总占用；桶不完整时退回
//!      `subscription_credit_left_rate`。
//! 2. **账户余额**（`GET https://api.stepfun.com/v1/accounts`，Bearer API Key）。
//!    按量计费用户的可用余额、总充值、总赠送。
//! 3. **双通道**：上面两条一起查，谁有数据显示谁。
//!
//! 站点：国内 `stepfun.com`，国际 `stepfun.ai`（凭据与域名都不同，
//! `international = true` 时整套切换，与智谱 / MiniMax 的开关同语义）。

use std::time::Duration;

use serde_json::Value;

use super::extract::{as_number, timestamp_to_rfc3339};
use super::{QuotaMetric, QuotaSnapshot, QuotaSource};

/// 国内站（控制台 + API）
const CN_CONSOLE: &str = "https://platform.stepfun.com";
const CN_API: &str = "https://api.stepfun.com";
/// 国际站（两处域名都换，控制台登录态与 API Key 在两个站不互通）
const INTL_CONSOLE: &str = "https://platform.stepfun.ai";
const INTL_API: &str = "https://api.stepfun.ai";

/// 控制台请求超时（15s 与 MiniMax 网关同量级：失败也不该把面板挂住）
const TIMEOUT_SEC: u64 = 15;

/// 控制台自己的客户端身份头 `oasis-appid`。缺了会被判未授权（参考实现实证）。
///
/// **国内 10300 / 国际 20700，两者不可互换**（2026-11-03 用有效登录态实测）：
/// - 国内站 `platform.stepfun.com` + `20700` → `401 oasis-token is embezzled`
///   （服务端把"令牌不是发给这个 app 的"说成"令牌被盗用"）
/// - 国内站 + `10300` → `200`，正常返回 Step Plan 额度
///
/// 两个值来自控制台前端产物（`appId: _.g ? 20700 : 10300`，`_.g` 是
/// `NEXT_PUBLIC_USE_OVERSEA`），不是猜的。
const CN_APPID: &str = "10300";
const INTL_APPID: &str = "20700";
const OASIS_PLATFORM: &str = "web";

/// 登录抓取档案 id（`auth_capture` 内置档案的键）。
///
/// **默认档案**是 `stepfun`：存量用户已登录的那把会话就挂在它下面。
/// 阶跃同一家第二个账号会有自己的档案（按配额源的「账号档案」字段取），
/// 两个账号的 Step Plan 订阅额度互不相通。

/* ---------- 配置解析 ---------- */

struct StepEndpoints {
    console: String,
    api: String,
    /// 控制台客户端身份头 `oasis-appid`：国内 10300 / 国际 20700。
    /// 跟着站点走而不是全局常量——拿错值服务端回的是
    /// `oasis-token is embezzled`（说成"令牌被盗用"，实为 app 不匹配）。
    appid: &'static str,
}

fn endpoints(source: &QuotaSource) -> StepEndpoints {
    let (console, api, appid) = if source.international {
        (INTL_CONSOLE, INTL_API, INTL_APPID)
    } else {
        (CN_CONSOLE, CN_API, CN_APPID)
    };
    // baseUrl 覆盖只对 API 域名生效（控制台域名不随供应商 baseUrl 漂移：
    // 登录抓取的 Cookie 只挂在控制站上，换了域名必然 401）
    let api = match source.base_url.trim() {
        "" => api.to_string(),
        value => value.trim().trim_end_matches('/').to_string(),
    };
    // 但**站点归属由 baseUrl 说话**：源里填了 `api.stepfun.com` 却开着「国际站」
    // 开关时（两处各改一半的半错状态），控制台域名与 appid 必须跟着 API 域名走——
    // 拿国内 API 域名配国际控制台域名，登录态与余额必然一个都查不到。
    // baseUrl 为空时沿用开关选择的站点（那是用户唯一的站点表态）。
    let (console, appid) = match console_from_api_host(&api) {
        Some((host_console, host_appid)) => (host_console, host_appid),
        None => (console.to_string(), appid),
    };
    StepEndpoints { console, api, appid }
}

/// API 主机 → 同站（控制台域名, appid）。认不出（自建网关 / 中转）返回 None，
/// 让调用方沿用开关选定的站点。
///
/// 不引 `url` crate：这里只需要从 `scheme://host[:port]/...` 里切出 host，
/// 手写比为一个字段拖进整个 URL 解析器划算（reqwest 的依赖树里也没有它）。
/// **容忍缺 scheme 的裸主机名**：Base URL 输入框不校验格式，用户可能只填
/// `api.stepfun.com`，那时也该认出国内站。
fn console_from_api_host(api_url: &str) -> Option<(String, &'static str)> {
    let rest = api_url.trim();
    // 有 scheme 先剥掉；没有就当整个串就是 host 段
    let rest = match rest.split_once("://") {
        Some((_, after)) => after,
        None => rest,
    };
    let host = rest.split(['/', '?', '#']).next()?;
    // 去掉端口与用户信息段（`user@host:port`）
    let host = host.rsplit('@').next().unwrap_or(host);
    let host = host.split(':').next().unwrap_or(host).to_ascii_lowercase();
    if host == "api.stepfun.com" {
        return Some((CN_CONSOLE.to_string(), CN_APPID));
    }
    if host == "api.stepfun.ai" {
        return Some((INTL_CONSOLE.to_string(), INTL_APPID));
    }
    None
}

/// 控制台会话凭据：`Oasis-Token` Cookie（必需）+ `Oasis-Webid`（可选）。
///
/// **不强制 webid**：控制台自己的请求带它，但参考实现显示 token 自带的
/// JWT `device_id` 缺场时服务端仍接受（只有「webid 与 token 所属设备不一致」
/// 才被拒）。抓取链拿不到就只带 Cookie，让服务端自己判。
#[derive(Default)]
struct ConsoleSession {
    token: String,
    webid: String,
}

fn console_session(app: Option<&tauri::AppHandle>, profile: &str) -> Option<ConsoleSession> {
    let app = app?;
    let token = crate::auth_capture::read_captured_credential(app, profile, "Oasis-Token")?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return None;
    }
    let webid = crate::auth_capture::read_captured_credential(app, profile, "Oasis-Webid")
        .unwrap_or_default()
        .trim()
        .to_string();
    Some(ConsoleSession { token, webid })
}

/* ---------- 主入口 ---------- */

/// 按配置分派查询通道。
///
/// - `credential = accountToken`：控制台登录态 → 订阅额度（Coding/Token Plan）；
/// - `credential = providerKey | custom`：API Key → 账户余额；
/// - `credential = both`：两条都查，合并进同一快照（余额附在订阅额度后面）。
pub async fn query_step(
    source: &QuotaSource,
    credential: &str,
    profile: &str,
    app: Option<&tauri::AppHandle>,
) -> Result<QuotaSnapshot, String> {
    let mut snapshot = QuotaSnapshot::new(&source.provider_id, &source.provider_name);
    let endpoints = endpoints(source);
    snapshot.base_url = endpoints.api.clone();

    let want_console = matches!(source.credential.as_str(), "accountToken" | "both");
    let want_balance = matches!(source.credential.as_str(), "providerKey" | "custom" | "both");

    // 双通道时两条各自失败的原因都先攒着：只有**两边都没数据**才报错。
    // 反过来（一边失败就把 error 写进快照）会让「只想要余额」的用户在
    // 正常余额旁边看到一条「尚未获取控制台登录态」——纯误导。
    let mut console_error = String::new();

    if want_console {
        match console_session(app, profile) {
            Some(session) => match query_plan(&endpoints, &session).await {
                Ok((metrics, plan_name)) => {
                    snapshot.metrics.extend(metrics);
                    if !plan_name.is_empty() {
                        snapshot.plan_name = plan_name;
                    }
                }
                // 登录态拿不到订阅数据时报明确原因：只说「查询失败」会让
                // 用户以为配置错了，实际是没登录控制台
                Err(error) => console_error = error,
            },
            None => console_error = "尚未获取 StepFun 控制台登录态，请先在「凭据 → 登录抓取」里登录阶跃星辰账号".into(),
        }
    }

    let mut balance_error = String::new();
    if want_balance {
        let key = credential.trim();
        if key.is_empty() {
            balance_error = "请先填写 API Key".into();
        } else {
            match query_account_balance(&endpoints, key).await {
                Ok(metrics) => snapshot.metrics.extend(metrics),
                Err(error) => balance_error = error,
            }
        }
    }

    if snapshot.metrics.is_empty() {
        return Err(failure_reason(&console_error, &balance_error));
    }
    // 有数据但另一条通道失败了：把失败原因带上，用户能看到「为什么只有一栏」
    snapshot.error = side_error(want_console, want_balance, &console_error, &balance_error);
    Ok(snapshot)
}

/// 两条通道都没数据时报哪条错。登录态优先——订阅额度只在它下面可见，
/// 而「没有 Key」从配置上就能看出来，不需要借服务端的口。
fn failure_reason(console_error: &str, balance_error: &str) -> String {
    if !console_error.is_empty() {
        return console_error.to_string();
    }
    if !balance_error.is_empty() {
        return balance_error.to_string();
    }
    "未取到任何用量数据：请检查登录态或 API Key".to_string()
}

/// 有数据时，另一条通道的失败原因要不要展示、展示哪条。
///
/// 只配了一条通道（`want_console`/`want_balance` 只有一个为真）时，
/// 那条通道的错误已经在上面升级成 `Err` 了，这里不该再复述；
/// 只有双通道才会出现「一栏有数据、另一栏失败」。
fn side_error(want_console: bool, want_balance: bool, console_error: &str, balance_error: &str) -> String {
    if want_console && want_balance {
        if !console_error.is_empty() {
            return console_error.to_string();
        }
        return balance_error.to_string();
    }
    String::new()
}

/* ---------- Step Plan 订阅额度 ---------- */

/// 查订阅额度 + 套餐名。套餐名失败不阻塞用量（与智谱同策略）。
async fn query_plan(
    endpoints: &StepEndpoints,
    session: &ConsoleSession,
) -> Result<(Vec<QuotaMetric>, String), String> {
    let payload = post_console(endpoints, session, "QueryStepPlanRateLimit").await?;
    let metrics = parse_plan_metrics(&payload)?;
    let plan_name = post_console(endpoints, session, "GetStepPlanStatus")
        .await
        .ok()
        .and_then(|status| parse_plan_name(&status))
        .unwrap_or_default();
    Ok((metrics, plan_name))
}

/// 控制台 Cookie 头：只带抓到的两把，token 先过非法字符校验。
///
/// **webid 缺失时不能发 `Oasis-Webid=` 空值**：控制台会拿空串与 token 的
/// `device_id` 比对，反而判成「令牌被盗用」（401）。
/// **分号/逗号/控制字符一律拒**：分号会截断整条 Cookie 头，控制字符更会造成
/// 头注入；静默发出去只会得到服务端的含糊报错，这里拦下并说清要重新登录。
fn console_cookie(session: &ConsoleSession) -> Result<String, String> {
    if session.token.contains(';')
        || session.token.contains(',')
        || session.token.chars().any(char::is_control)
    {
        return Err("StepFun 登录凭据包含非法字符，请重新登录阶跃星辰账号".into());
    }
    Ok(if session.webid.trim().is_empty() {
        format!("Oasis-Token={}", session.token)
    } else {
        format!("Oasis-Token={}; Oasis-Webid={}", session.token, session.webid.trim())
    })
}

/// 控制台 POST：统一头 + 空 JSON body。`status != 1` 一律按失败读。
///
/// **两种失败必须分开说**（2026-11-02 实测）：
/// - `not a logined oasis account` / `token is missing`：从来没拿到有效登录态
///   （典型是抓取落盘了匿名设备令牌）。说「已失效」会把用户推向「重新登录」，
///   而在坏登录页上重新登录一百次也不会好。
/// - `embezzled` / `illegal` / `expired`：会话真的过期或被别的设备顶了，
///   重新登录才是正确动作。
async fn post_console(
    endpoints: &StepEndpoints,
    session: &ConsoleSession,
    method: &str,
) -> Result<Value, String> {
    let url = format!("{}/api/step.openapi.devcenter.Dashboard/{method}", endpoints.console);
    let cookie = console_cookie(session)?;
    let mut request = crate::http::client()
        .post(&url)
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("oasis-appid", endpoints.appid)
        .header("oasis-platform", OASIS_PLATFORM)
        .header("Cookie", cookie)
        .body("{}");
    if !session.webid.trim().is_empty() {
        request = request.header("oasis-webid", session.webid.trim());
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("连接 StepFun 控制台失败：{error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取 StepFun 控制台响应失败：{error}"))?;
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(console_auth_error(&text));
    }
    let body: Value = serde_json::from_str(&text).map_err(|error| format!("StepFun 控制台响应不是合法 JSON：{error}"))?;
    // 服务端在 HTTP 200 里也会用 status/desc 表达拒绝（auth failed 即此形态）
    if body.get("status").and_then(Value::as_i64).unwrap_or(1) != 1 {
        let desc = body
            .get("desc")
            .or_else(|| body.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if desc.to_ascii_lowercase().contains("auth") || desc.to_ascii_lowercase().contains("token") {
            return Err(console_auth_error(desc));
        }
        return Err(format!("StepFun 控制台返回错误：{desc}"));
    }
    Ok(body)
}

/// 服务端的鉴权拒绝措辞 → 用户该做的动作。
///
/// 整段原文一起匹配（不只是关键词）：`auth failed:` 后面跟的原因才决定动作，
/// 只认 `auth` 会把「从未登录」「会话过期」「某种新拒绝」混成一句话。
fn console_auth_error(server_message: &str) -> String {
    let lower = server_message.to_ascii_lowercase();
    // 没拿到有效会话：抓到的可能是登录前的设备令牌，重新登录才对
    if lower.contains("not a logined oasis account") || lower.contains("token is missing") {
        return "尚未获取有效的 StepFun 控制台登录态（抓到的是登录前的设备令牌），请在「凭据 → 登录抓取」里完成阶跃星辰账号登录".into();
    }
    // 会话过期 / 被别的设备顶掉 / 签名不对：重新登录是唯一出路。
    // **不能只认 `auth`**：服务端所有鉴权拒绝都带 `auth failed:` 前缀，
    // 认它等于把没见过的新措辞也翻译成「已失效」，用户被引向无效操作。
    if lower.contains("embezzled")
        || lower.contains("illegal")
        || lower.contains("expired")
        || lower.contains("signature")
        || lower.contains("revoked")
        || lower.contains("not a logined")
        || lower.contains("not login")
    {
        return "StepFun 控制台登录态已失效，请重新登录阶跃星辰账号".into();
    }
    // 措辞认不出来时保留原文：服务端换了说法也好排查
    format!("StepFun 控制台拒绝访问：{server_message}")
}

/// `QueryStepPlanRateLimit` → metrics。
///
/// 两套套餐形状（响应里哪个字段有效就是哪套，不猜 plan_family）：
/// - Coding Plan：`five_hour_usage_left_rate` / `weekly_usage_left_rate`
///   是**剩余**比例 + reset 时间戳，反转为已用占比；
/// - Token Plan：速率字段全 0（= 没有窗口），改看
///   `plan_credit_rate_limit.credit_buckets` 的 total/residual。
fn parse_plan_metrics(body: &Value) -> Result<Vec<QuotaMetric>, String> {
    let mut metrics = Vec::new();
    if let Some(metric) = coding_window(body, "fiveHour", "fiveHour", "five_hour_usage_left_rate", "five_hour_usage_reset_time") {
        metrics.push(metric);
    }
    if let Some(metric) = coding_window(body, "week", "week", "weekly_usage_left_rate", "weekly_usage_reset_time") {
        metrics.push(metric);
    }
    if metrics.is_empty() {
        metrics.extend(token_plan_metrics(body));
    }
    if metrics.is_empty() {
        return Err("StepFun 账号下没有可显示的订阅额度（未订阅 Step Plan，或响应里没有额度字段）".into());
    }
    Ok(metrics)
}

/// Coding Plan 的一个窗口：剩余比例 → 已用占比，reset 秒/毫秒戳归一。
///
/// **0 不是 0% 剩余**：Token Plan（`plan_family == 2`）把两个速率字段与
/// reset 时间戳全部置 0 表示「本套餐没有这个窗口」。若按 left=0 解析，
/// 就会造出一个「已用 100%、立刻重置」的假窗口（CodexBar 踩过并修掉）。
/// 判据取 reset 戳：为 0/缺失即该窗口不存在。
///
/// `key` 与 `window` 分开传：key 是快照内唯一标识，window 决定排序与口径，
/// 从 key 反推 window 会让「换个 key 名就悄悄改时间窗语义」。
fn coding_window(body: &Value, key: &str, window: &str, left_field: &str, reset_field: &str) -> Option<QuotaMetric> {
    let resets_at = body
        .get(reset_field)
        .filter(|value| as_number(value).is_some_and(|stamp| stamp > 0.0))
        .and_then(timestamp_to_rfc3339)
        .unwrap_or_default();
    if resets_at.is_empty() {
        return None;
    }
    let left = as_number(body.get(left_field)?)?;
    if left < 0.0 {
        return None;
    }
    Some(QuotaMetric {
        key: key.into(),
        kind: "percent".into(),
        window: window.into(),
        label: String::new(),
        unit: "%".into(),
        used_percent: Some(((1.0 - left.clamp(0.0, 1.0)) * 100.0).clamp(0.0, 100.0)),
        used: None,
        total: None,
        remaining: None,
        resets_at,
    })
}

/// Token Plan（Mini/Plus/Pro/Max 等）：月度 Credit 池 + 30 天加油包。
///
/// 桶全部完整时按 total/residual 汇总——各桶的量级不同（订阅 400M vs
/// 加油包 400M 都是绝对量），不能把各自的剩余比例相加（参考实现踩过：
/// 两个 50% 相加得 100%，把半耗的套餐显示成已用尽）。
/// 桶不完整（缺 total/residual、residual 越界）时退回
/// `subscription_credit_left_rate`，再退回 `topup_credit_left_rate`。
fn token_plan_metrics(body: &Value) -> Vec<QuotaMetric> {
    let Some(limit) = body.get("plan_credit_rate_limit") else {
        return Vec::new();
    };
    let mut metric = QuotaMetric {
        key: "credits".into(),
        kind: "credits".into(),
        window: "month".into(),
        label: String::new(),
        unit: "Credit".into(),
        used_percent: None,
        used: None,
        total: None,
        remaining: None,
        resets_at: String::new(),
    };
    let buckets = limit.get("credit_buckets").and_then(Value::as_array);
    if let Some(buckets) = buckets {
        let mut total = 0.0;
        let mut residual = 0.0;
        let mut valid = true;
        for bucket in buckets {
            let bucket_total = bucket.get("credit_total").and_then(as_number);
            let bucket_residual = bucket.get("credit_residual").and_then(as_number);
            match (bucket_total, bucket_residual) {
                (Some(value), Some(left)) if value > 0.0 && left >= 0.0 && left <= value => {
                    total += value;
                    residual += left;
                }
                // 任一笔不完整就整体退回比例口径：半套桶算出来的总数比没有更糟
                _ => {
                    valid = false;
                    break;
                }
            }
        }
        if valid && total > 0.0 {
            metric.total = Some(total);
            metric.remaining = Some(residual);
            metric.used = Some((total - residual).max(0.0));
            metric.used_percent = Some(((total - residual) / total * 100.0).clamp(0.0, 100.0));
        }
    }
    // 桶不可用：退回复苏/加油包剩余比例（取第一个在 (0,1] 内的）。
    // **0 不算有效比例**：Token Plan 对没有的字段一律填 0，按 0 解析会得到
    // 「已用 100%」的假档位（与速率窗口同一口径）。
    if metric.used_percent.is_none() {
        for field in ["subscription_credit_left_rate", "topup_credit_left_rate"] {
            if let Some(rate) = limit.get(field).and_then(as_number) {
                if rate > 0.0 && rate <= 1.0 {
                    metric.used_percent = Some(((1.0 - rate) * 100.0).clamp(0.0, 100.0));
                    break;
                }
            }
        }
    }
    let resets_at = limit
        .get("subscription_credit_reset_time")
        .filter(|value| as_number(value).is_some_and(|stamp| stamp > 0.0))
        .and_then(timestamp_to_rfc3339)
        .unwrap_or_default();
    metric.resets_at = resets_at;
    // 数值全空 = 这个账号没有 Credit 数据（比例字段缺失且无桶），不造一档空数据
    if metric.used_percent.is_none() && metric.remaining.is_none() {
        return Vec::new();
    }
    vec![metric]
}

/// `GetStepPlanStatus` → 套餐名（`subscription.name`）。
fn parse_plan_name(body: &Value) -> Option<String> {
    let name = body.get("subscription")?.get("name")?.as_str()?.trim();
    if name.is_empty() {
        return None;
    }
    Some(name.to_string())
}

/* ---------- 账户余额（按量计费） ---------- */

/// `GET {api}/v1/accounts` → 余额 + 充值 + 赠送三档金额。
async fn query_account_balance(endpoints: &StepEndpoints, api_key: &str) -> Result<Vec<QuotaMetric>, String> {
    let response = crate::http::client()
        .get(format!("{}/v1/accounts", endpoints.api))
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|error| format!("连接 StepFun API 失败：{error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取 StepFun 账户响应失败：{error}"))?;
    if !status.is_success() {
        return Err(format!("StepFun 账户接口返回 HTTP {status}"));
    }
    let body: Value =
        serde_json::from_str(&text).map_err(|error| format!("StepFun 账户响应不是合法 JSON：{error}"))?;
    parse_balance(&body)
}

/// 账户响应 → 金额档位。`data` 包裹与平铺两种形状都认（网关有时会包一层）。
fn parse_balance(body: &Value) -> Result<Vec<QuotaMetric>, String> {
    let account = body.get("data").unwrap_or(body);
    let mut metrics = Vec::new();
    for (key, field) in [
        ("balance", "balance"),
        ("cash", "total_cash_balance"),
        ("voucher", "total_voucher_balance"),
    ] {
        let Some(value) = account.get(field).and_then(as_number) else { continue };
        metrics.push(QuotaMetric {
            key: key.into(),
            kind: "amount".into(),
            window: "none".into(),
            label: String::new(),
            unit: "CNY".into(),
            used_percent: None,
            used: None,
            total: None,
            remaining: Some(value),
            resets_at: String::new(),
        });
    }
    if metrics.is_empty() {
        return Err("StepFun 账户响应里没有余额字段".into());
    }
    Ok(metrics)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn coding_plan_body() -> Value {
        json!({
            "status": 1,
            "five_hour_usage_left_rate": 0.75,
            "five_hour_usage_reset_time": "1777528800",
            "weekly_usage_left_rate": 0.5,
            "weekly_usage_reset_time": 1778133600,
            "plan_family": 1,
        })
    }

    fn token_plan_body() -> Value {
        json!({
            "status": 1,
            "five_hour_usage_left_rate": 0,
            "weekly_usage_left_rate": 0,
            "five_hour_usage_reset_time": 0,
            "weekly_usage_reset_time": 0,
            "plan_family": 2,
            "plan_credit_rate_limit": {
                "subscription_credit_left_rate": 0.9641,
                "subscription_credit_reset_time": 1791000000,
                "credit_buckets": [
                    { "credit_total": "400000000", "credit_residual": "385640000" },
                    { "credit_total": 400000000, "credit_residual": 400000000 }
                ]
            }
        })
    }

    #[test]
    fn coding_plan_inverts_left_rate_and_keeps_reset() {
        let metrics = parse_plan_metrics(&coding_plan_body()).expect("Coding Plan 应解析出两档");
        assert_eq!(metrics.len(), 2);
        assert_eq!(metrics[0].key, "fiveHour");
        assert_eq!(metrics[0].used_percent, Some(25.0));
        assert_eq!(metrics[0].window, "fiveHour");
        assert_eq!(metrics[0].resets_at, "2026-04-30T06:00:00.000Z");
        assert_eq!(metrics[1].key, "week");
        assert_eq!(metrics[1].used_percent, Some(50.0));
        // 毫秒戳同样归一（不与秒戳混算）
        assert_eq!(metrics[1].resets_at, "2026-05-07T06:00:00.000Z");
    }

    #[test]
    fn token_plan_sums_buckets_and_ignores_zero_rate_windows() {
        let metrics = parse_plan_metrics(&token_plan_body()).expect("Token Plan 应解析出一档");
        assert_eq!(metrics.len(), 1, "速率字段为 0 不构成窗口");
        let metric = &metrics[0];
        assert_eq!(metric.key, "credits");
        assert_eq!(metric.kind, "credits");
        assert_eq!(metric.total, Some(800_000_000.0));
        assert_eq!(metric.remaining, Some(785_640_000.0));
        assert_eq!(metric.used_percent, Some(1.7950000000000002));
        assert_eq!(metric.resets_at, "2026-10-03T04:00:00.000Z");
    }

    #[test]
    fn token_plan_falls_back_to_subscription_rate_when_buckets_incomplete() {
        let body = json!({
            "status": 1,
            "five_hour_usage_left_rate": 0,
            "plan_family": 2,
            "plan_credit_rate_limit": {
                "subscription_credit_left_rate": 0.5,
                "credit_buckets": [{ "credit_total": "400000000", "credit_residual": "999999999" }]
            }
        });
        let metrics = parse_plan_metrics(&body).expect("比例口径应可用");
        assert_eq!(metrics[0].used_percent, Some(50.0));
        assert_eq!(metrics[0].total, None, "桶不可信时不给绝对量");
    }

    #[test]
    fn plan_without_any_quota_field_is_an_error() {
        let body = json!({ "status": 1, "five_hour_usage_left_rate": 0, "plan_family": 2 });
        let error = parse_plan_metrics(&body).expect_err("没有任何额度字段必须报错");
        assert!(error.contains("没有可显示的订阅额度"), "{error}");
    }

    #[test]
    fn plan_name_reads_subscription_name() {
        let status = json!({ "status": 1, "subscription": { "name": " Plus " } });
        assert_eq!(parse_plan_name(&status).as_deref(), Some("Plus"));
        assert_eq!(parse_plan_name(&json!({ "status": 1 })), None);
        assert_eq!(parse_plan_name(&json!({ "status": 1, "subscription": { "name": "  " } })), None);
    }

    /// webid 缺失时不能发空值：控制台拿空串与 token 的 device_id 比对，
    /// 会把有效会话判成「令牌被盗用」。两把都在时才拼第二段。
    #[test]
    fn console_cookie_omits_empty_webid_and_rejects_illegal_token() {
        let token_only = ConsoleSession {
            token: "abc".into(),
            webid: "  ".into(),
        };
        assert_eq!(console_cookie(&token_only).unwrap(), "Oasis-Token=abc");

        let both = ConsoleSession {
            token: "abc".into(),
            webid: " device-1 ".into(),
        };
        assert_eq!(console_cookie(&both).unwrap(), "Oasis-Token=abc; Oasis-Webid=device-1");

        // 分号会截断整条 Cookie 头，控制字符是头注入面：都必须拒
        for bad in ["a;b", "a,b", "a\nb", "a\r\nX: y"] {
            let session = ConsoleSession {
                token: bad.into(),
                webid: String::new(),
            };
            assert!(console_cookie(&session).is_err(), "应拒绝 {bad:?}");
        }
    }

    /// 双通道下「余额成功、登录态缺席」不能把错误带进快照：
    /// 只想要余额的用户会在正常数字旁边看到「尚未获取控制台登录态」——
    /// 修复前的实现正是这么写的（先写 snapshot.error 再查余额）。
    #[test]
    fn side_error_stays_empty_when_only_one_channel_was_configured() {
        // 只配了余额通道：console_error 非空也不该复述（那条通道根本没启用）
        assert_eq!(side_error(false, true, "尚未获取登录态", "HTTP 401"), "");
        // 只配了登录态通道：同理
        assert_eq!(side_error(true, false, "尚未获取登录态", ""), "");
        // 都没配：空
        assert_eq!(side_error(false, false, "x", "y"), "");
    }

    /// 双通道下「一栏有数据、另一栏失败」要把失败原因带上：
    /// 否则用户看到只有一栏，不知道另一栏为什么是空的。
    #[test]
    fn side_error_reports_the_failed_channel_in_dual_mode() {
        assert_eq!(side_error(true, true, "登录态已失效", ""), "登录态已失效");
        assert_eq!(side_error(true, true, "", "HTTP 429"), "HTTP 429");
        // 登录态失败优先：它是订阅额度的唯一入口
        assert_eq!(side_error(true, true, "登录态已失效", "HTTP 429"), "登录态已失效");
    }

    /// 两边都没数据时：登录态问题优先报（订阅额度只在它下面可见），
    /// 都没有具体原因才落到通用文案。
    #[test]
    fn failure_reason_prefers_console_error() {
        assert_eq!(failure_reason("登录态已失效", "HTTP 401"), "登录态已失效");
        assert_eq!(failure_reason("", "请先填写 API Key"), "请先填写 API Key");
        assert_eq!(failure_reason("", ""), "未取到任何用量数据：请检查登录态或 API Key");
    }

    #[test]
    fn balance_reads_amounts_from_data_or_root() {
        // 响应可能是 { data: {...} } 也可能是平铺字段：两种都要认
        let nested = json!({ "data": { "balance": 12.5, "total_cash_balance": 100.0, "total_voucher_balance": 26.0 } });
        let metrics = parse_balance(&nested).expect("data 包裹形状应解析出三档");
        assert_eq!(metrics.len(), 3);
        assert_eq!(metrics[0].key, "balance");
        assert_eq!(metrics[0].remaining, Some(12.5));
        assert_eq!(metrics[0].unit, "CNY");

        let flat = json!({ "object": "account", "type": "prepaid", "balance": 0.0 });
        let metrics = parse_balance(&flat).expect("平铺形状应解析出一档");
        assert_eq!(metrics.len(), 1, "只给 balance 时只出一档");
        assert_eq!(metrics[0].remaining, Some(0.0));

        // 三个金额字段全缺才是错误（不能静默返回空档位）
        assert!(parse_balance(&json!({ "object": "account" })).is_err());
    }

    /// 「没拿到有效会话」与「会话过期」必须给不同文案：前者要做的是重新登录
    /// （抓到的可能是登录前的设备令牌），后者才是刷新会话。混成一句话会把
    /// 用户引向反复无效操作。
    #[test]
    fn console_auth_error_separates_never_logged_in_from_expired() {
        let never = console_auth_error(r#"{"code":"unauthenticated","message":"auth failed: not a logined oasis account"}"#);
        assert!(never.contains("尚未获取有效"), "{never}");
        assert!(never.contains("设备令牌"), "{never}");

        let missing = console_auth_error("auth failed: token is missing");
        assert!(missing.contains("尚未获取有效"), "{missing}");

        for expired in [
            "auth failed: oasis-token is embezzled",
            "auth failed: token is expired",
            "auth failed: access token is illegal",
        ] {
            let text = console_auth_error(expired);
            assert!(text.contains("已失效"), "{expired} → {text}");
        }

        // 认不出的措辞保留原文：服务端换了说法也好排查
        let unknown = console_auth_error("auth failed: something new");
        assert!(unknown.contains("something new"), "{unknown}");
    }

    /// 站点半错状态：源里 baseUrl 填了国内 API 域名却开着「国际站」开关时，
    /// 控制台域名必须跟着 API 域名走，否则登录态与余额一个都查不到。
    #[test]
    fn console_domain_follows_the_api_host_when_they_disagree() {
        // 国内 API + 国际开关（用户实测配置）：控制台回落国内站
        let source = QuotaSource {
            base_url: "https://api.stepfun.com/".into(),
            international: true,
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&source).console, CN_CONSOLE);
        assert_eq!(endpoints(&source).api, "https://api.stepfun.com");

        // 国际 API + 国内开关：同理反过来
        let source = QuotaSource {
            base_url: "https://api.stepfun.ai".into(),
            international: false,
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&source).console, INTL_CONSOLE);
        assert_eq!(endpoints(&source).api, "https://api.stepfun.ai");

        // baseUrl 为空：开关是唯一的站点表态，原样沿用
        let source = QuotaSource {
            international: true,
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&source).console, INTL_CONSOLE);

        // 自建网关 / 中转：认不出域名，沿用开关选定站点（不猜）
        let source = QuotaSource {
            base_url: "https://relay.example.com/v1".into(),
            international: false,
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&source).console, CN_CONSOLE);
        assert_eq!(endpoints(&source).api, "https://relay.example.com/v1");
    }

    /// 域名判定要认端口 / 路径 / 用户信息段，大小写不敏感：
    /// 配置里 `https://API.StepFun.com:8443/v1` 与规范域名是同一个站。
    #[test]
    fn console_from_api_host_tolerates_port_path_and_case() {
        assert_eq!(
            console_from_api_host("https://API.StepFun.com:8443/v1"),
            Some((CN_CONSOLE.to_string(), CN_APPID))
        );
        assert_eq!(
            console_from_api_host("https://api.stepfun.ai/v1"),
            Some((INTL_CONSOLE.to_string(), INTL_APPID))
        );
        assert_eq!(
            console_from_api_host("api.stepfun.com"),
            Some((CN_CONSOLE.to_string(), CN_APPID)),
            "缺 scheme 也要认"
        );
        assert_eq!(console_from_api_host("https://relay.example.com"), None);
        assert_eq!(console_from_api_host(""), None);
    }

    /// **appid 必须跟着站点走**：国内站发 20700，服务端回的是
    /// `oasis-token is embezzled`（说成"令牌被盗用"，实为 app 不匹配），
    /// 用户看到「登录态已失效」却怎么重新登录都好不了
    /// （2026-11-03 用有效登录态实测：国内站 10300 → 200，20700 → 401）。
    #[test]
    fn appid_is_bound_to_the_site_not_a_global_constant() {
        assert_ne!(CN_APPID, INTL_APPID, "两个站的 appid 必须不同");
        // 国内默认（开关关 + baseUrl 空）走 10300
        let cn = QuotaSource::default();
        assert_eq!(endpoints(&cn).appid, "10300");
        // 国际默认走 20700
        let intl = QuotaSource {
            international: true,
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&intl).appid, "20700");
    }
}
