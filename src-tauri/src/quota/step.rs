//! StepFun（阶跃星辰）配额查询适配器。
//!
//! 四条查询通道，一条源配置即可覆盖：
//!
//! 1. **Step Plan 订阅额度**（官方公开端点，2026-11-18 上线：
//!    `GET /step_plan/v1/usage`，Bearer API Key）。返回 `credit_buckets`
//!    的总额度与剩余额度（Credit 为单位），不含调用明细。这是订阅额度
//!    第一条不需要登录态的通道——配置成本比控制台 Cookie 低一个量级。
//! 2. **Step Plan 订阅额度（控制台）**（`platform.stepfun.com` 的
//!    `QueryStepPlanRateLimit` / `GetStepPlanStatus`，登录态）。
//!    与第 1 条互补：Coding Plan 的 5 小时 + 每周两个窗口只有它有，
//!    公开端点只给 Credit 桶。接口形状与 `oasis-appid` / `oasis-webid`
//!    头的约定来自 CodexBar / Pulse 两个参考实现（均从控制台前端产物逆出并实测）。
//!    - Coding Plan（老套餐，`plan_family` 非 2）：5 小时 + 每周两个窗口，
//!      字段是**剩余比例**，要反转为已用占比；
//!    - Token Plan（`plan_family == 2`，Mini/Plus/Pro/Max）：没有速率窗口，
//!      用 `credit_buckets` 的 total/residual 算总占用；桶不完整时退回
//!      `subscription_credit_left_rate`。
//! 3. **账户余额**（`GET https://api.stepfun.com/v1/accounts`，Bearer API Key）。
//!    按量计费用户的可用余额、总充值、总赠送。
//! 4. **多通道**：按 `credential` 配置组合，谁有数据显示谁。
//!
//! 站点：国内 `stepfun.com`，国际 `stepfun.ai`（凭据与域名都不同，
//! `international = true` 时整套切换，与智谱 / MiniMax 的开关同语义）。

use std::time::Duration;

use serde_json::Value;

use super::extract::{as_number, timestamp_to_rfc3339};
use super::{QuotaMetric, QuotaSnapshot, QuotaSource};

/// 国内站（控制台 + API + 账号中心）
const CN_CONSOLE: &str = "https://platform.stepfun.com";
const CN_API: &str = "https://api.stepfun.com";
const CN_PASSPORT: &str = "https://account.stepfun.com";
/// 国际站（三处域名都换，控制台登录态与 API Key 在两个站不互通）
const INTL_CONSOLE: &str = "https://platform.stepfun.ai";
const INTL_API: &str = "https://api.stepfun.ai";
const INTL_PASSPORT: &str = "https://account.stepfun.ai";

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
    /// 账号中心（续期 `RefreshToken` 在这里，与控制台不同域）。
    passport: String,
    /// 控制台客户端身份头 `oasis-appid`：国内 10300 / 国际 20700。
    /// 跟着站点走而不是全局常量——拿错值服务端回的是
    /// `oasis-token is embezzled`（说成"令牌被盗用"，实为 app 不匹配）。
    appid: &'static str,
}

fn endpoints(source: &QuotaSource, international: bool) -> StepEndpoints {
    let (console, api, passport, appid) = if international {
        (INTL_CONSOLE, INTL_API, INTL_PASSPORT, INTL_APPID)
    } else {
        (CN_CONSOLE, CN_API, CN_PASSPORT, CN_APPID)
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
    let (console, appid, passport) = match console_from_api_host(&api) {
        Some((host_console, host_appid)) => (
            host_console,
            host_appid,
            // 账号中心与控制台同站：续期请求必须打在同一站的账号中心，
            // 否则续出来的 token 不属于这个站的会话（两站不互通）。
            if host_appid == INTL_APPID {
                INTL_PASSPORT
            } else {
                CN_PASSPORT
            }
            .to_string(),
        ),
        None => (console.to_string(), appid, passport.to_string()),
    };
    StepEndpoints {
        console,
        api,
        passport,
        appid,
    }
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

/* ---------- 会话续期 ---------- */

/// 提前多久（秒）就续期。120 秒：小于一次查询的超时（15s）加上一次续期，
/// 免得请求在途期间会话段正好到期；再大则每轮面板刷新都多打一次续期请求。
const REFRESH_MARGIN_SEC: i64 = 120;

/// 当前 unix 秒（服务端与 JWT `exp` 同一口径）。
fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|span| span.as_secs() as i64)
        .unwrap_or_default()
}

/// 这把会话要不要续期。
///
/// **判据是会话段的 `exp`，不是「上次查询失败过」**：服务端在会话段过期 21 秒
/// 时就已拒绝（实测），等它报错再刷等于每次刷新周期都要先失败一次。
/// 解不出 `exp`（非 JWT、字段缺失、形态变化）时返回 false——读不出来的东西不猜，
/// 让下游按现有 401 文案提示重新登录。
fn needs_refresh(token: &str, now_unix: i64) -> bool {
    match crate::auth_capture::session_exp_unix(token) {
        Some(exp) => exp <= now_unix + REFRESH_MARGIN_SEC,
        None => false,
    }
}

/// 续期响应 → 新的复合 token（`<access>...<refresh>`）。
///
/// 两半缺一即 None：只存一半的话，服务端会把整个串当单个 JWT 解析，
/// 报 `token is malformed`（StepFun 的 `combinedToken` 用三个点分隔两段）。
fn parse_refresh(body: &Value) -> Option<String> {
    let access = body.get("accessToken")?.get("raw")?.as_str()?.trim();
    let refresh = body.get("refreshToken")?.get("raw")?.as_str()?.trim();
    if access.is_empty() || refresh.is_empty() {
        return None;
    }
    Some(format!("{access}...{refresh}"))
}

/// 用当前会话换一把新的（**不需要密码**）。
///
/// StepFun 的 `Oasis-Token` 是 `access...refresh` 复合 token：会话段 30 分钟一换，
/// 设备段 30 天。Web 端每 30 分钟主动续一次、收到 `TOKEN_EXPIRED` 再被动续一次，
/// 所以浏览器里永远看着是登录态；我们只抓不续，于是每次登录只能用半小时
/// （2026-11-03 实测：会话段已过期 3.5 小时的 token 调本接口仍返回 200 与新会话段）。
///
/// **设备段不续期**：刷新响应里的 refresh 段与请求时一致（`exp` 不滑动），
/// 所以本接口消除的是「每 30 分钟重登」，消不掉「30 天」这个上限。
async fn refresh_session(
    endpoints: &StepEndpoints,
    session: &ConsoleSession,
) -> Result<String, String> {
    let url = format!(
        "{}/passport/proto.api.passport.v1.PassportService/RefreshToken",
        endpoints.passport
    );
    let request = with_console_headers(
        crate::http::client()
            .post(&url)
            .timeout(Duration::from_secs(TIMEOUT_SEC)),
        endpoints,
        session,
    )?
    .body("{}");
    let response = request
        .send()
        .await
        .map_err(|error| format!("连接 StepFun 账号中心失败：{error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取 StepFun 账号中心响应失败：{error}"))?;
    if !status.is_success() {
        return Err(format!("StepFun 会话续期失败：HTTP {status} {text}"));
    }
    let body: Value = serde_json::from_str(&text)
        .map_err(|error| format!("StepFun 续期响应不是合法 JSON：{error}"))?;
    parse_refresh(&body)
        .ok_or_else(|| "StepFun 续期响应里没有 accessToken / refreshToken".to_string())
}

/// 取出可直接用于查询的会话：过期则先续期，续期成果落盘。
///
/// **任何一步失败都退回原会话**，由下游按现有的 401 文案报「已失效，请重新登录」。
/// 不静默吞掉失败：续期是让用户少登一次的手段，不是查询成功的前提；
/// 把续期失败升级成查询失败会让「网络抖一下」变成「查不到额度」。
///
/// 新 token 过三道闸才落盘：
/// 1. 非匿名（设备段满 30 天后服务端**不报错**，静默签发匿名 token）；
/// 2. `oasis_id` 与旧的一致（同一道闸的账号维度：静默换号时 id 也变）；
/// 3. 新会话段 `exp` 在未来（拿回来的就是过期会话，存了也白存）。
async fn usable_console_session(
    app: Option<&tauri::AppHandle>,
    profile: &str,
    endpoints: &StepEndpoints,
) -> Option<ConsoleSession> {
    let session = console_session(app, profile)?;
    if !needs_refresh(&session.token, now_unix()) {
        return Some(session);
    }
    let Some(app) = app else {
        // 没有 AppHandle 就读不到凭据文件，也就无从落盘；能查仍查，别在这里失败
        return Some(session);
    };
    let refreshed = match refresh_session(endpoints, &session).await {
        Ok(token) => token,
        Err(error) => {
            log::warn!("[StepFun 续期] {profile} 续期失败，沿用原会话：{error}");
            return Some(session);
        }
    };
    if crate::auth_capture::is_anonymous_device_token(&refreshed) {
        log::warn!("[StepFun 续期] {profile} 续期返回匿名令牌（设备段可能已过期），沿用原会话");
        return Some(session);
    }
    match (
        crate::auth_capture::token_oasis_id(&session.token),
        crate::auth_capture::token_oasis_id(&refreshed),
    ) {
        (Some(old), Some(new)) if old != new => {
            log::warn!("[StepFun 续期] {profile} 续期后账号发生变化（{old} → {new}），拒绝落盘");
            return Some(session);
        }
        _ => {}
    }
    // 第三道闸：新会话段的 `exp` 明确在过去才拒（拿回来的就是过期会话，存了也白存）。
    // 读不出 `exp` 时放行：此时账号与匿名两道闸已经过了（oasis_id 读得出说明
    // payload 解开了），为一个缺字段的响应把好令牌丢掉更糟——下次查询若还不认
    // 这把，`needs_refresh` 也只会当「读不出」而不刷，查询照旧能用。
    if crate::auth_capture::session_exp_unix(&refreshed).is_some_and(|exp| exp <= now_unix()) {
        log::warn!("[StepFun 续期] {profile} 续期返回的会话段已过期，沿用原会话");
        return Some(session);
    }
    if let Err(error) =
        crate::auth_capture::save_captured_field(app, profile, "Oasis-Token", &refreshed)
    {
        log::warn!("[StepFun 续期] {profile} 新会话落盘失败（本次查询仍用新会话）：{error}");
    }
    Some(ConsoleSession {
        token: refreshed,
        webid: session.webid,
    })
}

/* ---------- 主入口 ---------- */

/// 按配置分派查询通道。
///
/// - `credential = accountToken`：控制台登录态 → 订阅额度（Coding/Token Plan）；
/// - `credential = providerKey | custom`：API Key → 账户余额；
/// - `credential = both`：两条都查，合并进同一快照（余额附在订阅额度后面）。
/// 返回 `(快照, 原始响应)`：第二项是 `{ rate, balance, planName }` 合成对象
/// （控制台与 API 两侧的原始响应都在里面），供自定义提取脚本重解析用
/// （见 [`super::super::query`]）。
pub async fn query_step(
    source: &QuotaSource,
    credential: &str,
    profile: &str,
    app: Option<&tauri::AppHandle>,
    international: bool,
) -> Result<(QuotaSnapshot, Value), String> {
    let mut snapshot = QuotaSnapshot::new(&source.provider_id, &source.provider_name);
    let endpoints = endpoints(source, international);
    snapshot.base_url = endpoints.api.clone();

    let want_console = matches!(source.credential.as_str(), "accountToken" | "both");
    let want_balance = matches!(
        source.credential.as_str(),
        "providerKey" | "custom" | "both"
    );

    // 双通道时两条各自失败的原因都先攒着：只有**两边都没数据**才报错。
    // 反过来（一边失败就把 error 写进快照）会让「只想要余额」的用户在
    // 正常余额旁边看到一条「尚未获取控制台登录态」——纯误导。
    let mut console_error = String::new();
    // 给脚本的原始响应：控制台侧塞 `rate`，API 侧塞 `balance`
    let mut raw = serde_json::Map::new();

    if want_console {
        match usable_console_session(app, profile, &endpoints).await {
            Some(session) => match query_plan(&endpoints, &session).await {
                Ok((metrics, supplements, plan_name, rate_body)) => {
                    snapshot.metrics.extend(metrics);
                    snapshot.supplements.extend(supplements);
                    if !plan_name.is_empty() {
                        snapshot.plan_name = plan_name;
                    }
                    raw.insert("rate".into(), rate_body);
                }
                // 登录态拿不到订阅数据时报明确原因：只说「查询失败」会让
                // 用户以为配置错了，实际是没登录控制台
                Err(error) => console_error = error,
            },
            None => {
                console_error =
                    "尚未获取 StepFun 控制台登录态，请先在「凭据 → 登录抓取」里登录阶跃星辰账号"
                        .into()
            }
        }
    }

    let mut balance_error = String::new();
    if want_balance {
        let key = credential.trim();
        if key.is_empty() {
            balance_error = "请先填写 API Key".into();
        } else {
            // Step Plan 用量（官方公开端点，2026-11-18 上线）优先于账户余额：
            // 同一个 Bearer Key 就能查，而订阅余量才是套餐用户真正关心的数。
            // 余额作为它的兜底——按量计费用户没有订阅池，本端点会报错。
            match query_plan_usage(&endpoints, key).await {
                Ok((metrics, supplements, usage_body)) => {
                    snapshot.metrics.extend(metrics);
                    snapshot.supplements.extend(supplements);
                    raw.insert("planUsage".into(), usage_body);
                }
                Err(usage_error) => match query_account_balance(&endpoints, key).await {
                    Ok((metrics, balance_body)) => {
                        snapshot.metrics.extend(metrics);
                        raw.insert("balance".into(), balance_body);
                    }
                    // 两条都失败时报余额的错：usage 端点对未订阅用户必然失败
                    // （没有订阅池），此时「账户接口也失败了」才是用户要修的事。
                    Err(balance_error_inner) => {
                        balance_error = if balance_error_inner.is_empty() {
                            usage_error
                        } else {
                            balance_error_inner
                        }
                    }
                },
            }
        }
    }

    if snapshot.metrics.is_empty() {
        return Err(failure_reason(&console_error, &balance_error));
    }
    // 有数据但另一条通道失败了：把失败原因带上，用户能看到「为什么只有一栏」
    snapshot.error = side_error(want_console, want_balance, &console_error, &balance_error);
    if !snapshot.plan_name.is_empty() {
        raw.insert("planName".into(), Value::String(snapshot.plan_name.clone()));
    }
    Ok((snapshot, Value::Object(raw)))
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
fn side_error(
    want_console: bool,
    want_balance: bool,
    console_error: &str,
    balance_error: &str,
) -> String {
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
/// 返回 `(metrics, 套餐名, 原始响应)`：第三项供自定义提取脚本重解析用
/// （见 [`super::super::query`]）。
async fn query_plan(
    endpoints: &StepEndpoints,
    session: &ConsoleSession,
) -> Result<(Vec<QuotaMetric>, Vec<QuotaMetric>, String, Value), String> {
    let payload = post_console(endpoints, session, "QueryStepPlanRateLimit").await?;
    let (metrics, supplements) = parse_plan_metrics(&payload)?;
    let plan_name = post_console(endpoints, session, "GetStepPlanStatus")
        .await
        .ok()
        .and_then(|status| parse_plan_name(&status))
        .unwrap_or_default();
    Ok((metrics, supplements, plan_name, payload))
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
        format!(
            "Oasis-Token={}; Oasis-Webid={}",
            session.token,
            session.webid.trim()
        )
    })
}

/// 控制台 / 账号中心共用的那套身份头（Cookie + 三个 oasis 头）。
///
/// 抽出来是因为**续期与查询必须发同一套头**：两处各写一遍时，改了查询忘了改
/// 续期，症状是「查询好好的、续期恒定 401」，而这种不一致在代码里看不出来。
/// `connect-protocol-version` 参考实现带着，服务端不强制，但带着与 Web 端一致。
fn with_console_headers(
    builder: reqwest::RequestBuilder,
    endpoints: &StepEndpoints,
    session: &ConsoleSession,
) -> Result<reqwest::RequestBuilder, String> {
    let cookie = console_cookie(session)?;
    let mut builder = builder
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("oasis-appid", endpoints.appid)
        .header("oasis-platform", OASIS_PLATFORM)
        .header("connect-protocol-version", "1")
        .header("Cookie", cookie);
    if !session.webid.trim().is_empty() {
        builder = builder.header("oasis-webid", session.webid.trim());
    }
    Ok(builder)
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
    let url = format!(
        "{}/api/step.openapi.devcenter.Dashboard/{method}",
        endpoints.console
    );
    let request = with_console_headers(
        crate::http::client()
            .post(&url)
            .timeout(Duration::from_secs(TIMEOUT_SEC)),
        endpoints,
        session,
    )?
    .body("{}");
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
    let body: Value = serde_json::from_str(&text)
        .map_err(|error| format!("StepFun 控制台响应不是合法 JSON：{error}"))?;
    // 服务端在 HTTP 200 里也会用 status/desc 表达拒绝（auth failed 即此形态）
    if body.get("status").and_then(Value::as_i64).unwrap_or(1) != 1 {
        let desc = body
            .get("desc")
            .or_else(|| body.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if desc.to_ascii_lowercase().contains("auth") || desc.to_ascii_lowercase().contains("token")
        {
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
///
/// 返回 `(主配额档, 补充指标)`：Token Plan 的已用/可用积分是参考性绝对量，
/// 与主档分开才不会影响悬浮球、自动切换与托盘 tooltip 的口径。
fn parse_plan_metrics(body: &Value) -> Result<(Vec<QuotaMetric>, Vec<QuotaMetric>), String> {
    let mut metrics = Vec::new();
    let mut supplements = Vec::new();
    if let Some(metric) = coding_window(
        body,
        "fiveHour",
        "fiveHour",
        "five_hour_usage_left_rate",
        "five_hour_usage_reset_time",
    ) {
        metrics.push(metric);
    }
    if let Some(metric) = coding_window(
        body,
        "week",
        "week",
        "weekly_usage_left_rate",
        "weekly_usage_reset_time",
    ) {
        metrics.push(metric);
    }
    if metrics.is_empty() {
        let (plan_metrics, plan_supplements) = token_plan_metrics(body);
        metrics = plan_metrics;
        supplements = plan_supplements;
    }
    if metrics.is_empty() {
        return Err(
            "StepFun 账号下没有可显示的订阅额度（未订阅 Step Plan，或响应里没有额度字段）".into(),
        );
    }
    Ok((metrics, supplements))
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
fn coding_window(
    body: &Value,
    key: &str,
    window: &str,
    left_field: &str,
    reset_field: &str,
) -> Option<QuotaMetric> {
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
fn token_plan_metrics(body: &Value) -> (Vec<QuotaMetric>, Vec<QuotaMetric>) {
    let Some(limit) = body.get("plan_credit_rate_limit") else {
        return (Vec::new(), Vec::new());
    };
    let mut used_percent: Option<f64> = None;
    let mut total: Option<f64> = None;
    let mut residual: Option<f64> = None;
    let buckets = limit.get("credit_buckets").and_then(Value::as_array);
    if let Some(buckets) = buckets {
        let mut sum_total = 0.0;
        let mut sum_residual = 0.0;
        let mut valid = true;
        for bucket in buckets {
            let bucket_total = bucket.get("credit_total").and_then(as_number);
            let bucket_residual = bucket.get("credit_residual").and_then(as_number);
            match (bucket_total, bucket_residual) {
                (Some(value), Some(left)) if value > 0.0 && left >= 0.0 && left <= value => {
                    sum_total += value;
                    sum_residual += left;
                }
                // 任一笔不完整就整体退回比例口径：半套桶算出来的总数比没有更糟
                _ => {
                    valid = false;
                    break;
                }
            }
        }
        if valid && sum_total > 0.0 {
            used_percent = Some(((sum_total - sum_residual) / sum_total * 100.0).clamp(0.0, 100.0));
            total = Some(sum_total);
            residual = Some(sum_residual);
        }
    }
    // 桶不可用：退回复苏/加油包剩余比例（取第一个在 (0,1] 内的）。
    // **0 不算有效比例**：Token Plan 对没有的字段一律填 0，按 0 解析会得到
    // 「已用 100%」的假档位（与速率窗口同一口径）。
    if used_percent.is_none() {
        for field in ["subscription_credit_left_rate", "topup_credit_left_rate"] {
            if let Some(rate) = limit.get(field).and_then(as_number) {
                if rate > 0.0 && rate <= 1.0 {
                    used_percent = Some(((1.0 - rate) * 100.0).clamp(0.0, 100.0));
                    break;
                }
            }
        }
    }
    // 数值全空 = 这个账号没有 Credit 数据（比例字段缺失且无桶），不造一档空数据
    let Some(percent) = used_percent else {
        return (Vec::new(), Vec::new());
    };
    let metric = QuotaMetric {
        key: "credits".into(),
        kind: "percent".into(),
        window: "month".into(),
        label: String::new(),
        unit: "%".into(),
        used_percent: Some(percent),
        used: None,
        total: None,
        remaining: None,
        resets_at: credit_reset_at(limit),
    };
    // 绝对值进补充指标：标签说明口径，值只显示数字。
    // 桶不完整时只有比例，没有可信的绝对量，就不造这两档。
    let mut supplements = Vec::new();
    if let (Some(sum_total), Some(sum_residual)) = (total, residual) {
        let used = (sum_total - sum_residual).max(0.0);
        for (key, label, remaining) in [
            ("creditsUsed", "已用积分", used),
            ("creditsAvail", "可用积分", sum_residual),
        ] {
            supplements.push(QuotaMetric {
                key: key.into(),
                kind: "amount".into(),
                window: "month".into(),
                label: label.into(),
                unit: "Credit".into(),
                used_percent: None,
                used: None,
                total: None,
                remaining: Some(remaining),
                resets_at: String::new(),
            });
        }
    }
    (vec![metric], supplements)
}

/// credits 档的时间戳候选，优先级从「真重置」到「额度到期」。
///
/// - `subscription_credit_reset_time`：订阅额度周期重置时刻；Pro 档实测恒 0
/// - 桶级 `next_reset_at`：单桶下一次重置；当前实测恒 0，字段留着
/// - 桶级 `expire_at`：**当前唯一有值的时间**（Pro 档实测有值）——额度到期
///   时刻，不是重置时刻；面板/托盘按 `kind == "credits"` 显示「到期」
fn credit_reset_at(limit: &Value) -> String {
    let direct = limit
        .get("subscription_credit_reset_time")
        .and_then(as_number)
        .filter(|stamp| *stamp > 0.0);
    let stamp = direct
        .or_else(|| earliest_stamp(limit, "next_reset_at"))
        .or_else(|| earliest_stamp(limit, "expire_at"));
    stamp
        .and_then(|stamp| timestamp_to_rfc3339(&Value::from(stamp)))
        .unwrap_or_default()
}

/// `credit_buckets[].<field>` 里最小的正时间戳（桶可能多个，取最近的一个）。
fn earliest_stamp(limit: &Value, field: &str) -> Option<f64> {
    limit
        .get("credit_buckets")?
        .as_array()?
        .iter()
        .filter_map(|bucket| bucket.get(field).and_then(as_number))
        .filter(|stamp| *stamp > 0.0)
        .min_by(f64::total_cmp)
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
///
/// 返回 `(metrics, 原始响应)`：第二项供自定义提取脚本重解析用
/// （见 [`super::super::query`]）。
async fn query_account_balance(
    endpoints: &StepEndpoints,
    api_key: &str,
) -> Result<(Vec<QuotaMetric>, Value), String> {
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
    let body: Value = serde_json::from_str(&text)
        .map_err(|error| format!("StepFun 账户响应不是合法 JSON：{error}"))?;
    let metrics = parse_balance(&body)?;
    Ok((metrics, body))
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
        let Some(value) = account.get(field).and_then(as_number) else {
            continue;
        };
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

/* ---------- Step Plan 用量（官方公开端点） ---------- */

/// `GET {api}/step_plan/v1/usage` → 套餐 Credit 用量快照。
///
/// 2026-11-18 官方文档公开的端点（`platform.stepfun.com/docs/zh/step-plan/usage`）：
/// Bearer API Key 鉴权，返回总额度与剩余额度（Credit 为单位），**不含调用明细**。
/// 这是订阅额度第一次有公开端点——此前只有控制台私有接口
/// （`QueryStepPlanRateLimit`，要靠登录态 Cookie + `oasis-appid` 头，见本模块
/// 顶部说明）。两条通道互为补充：
/// - 本通道：只要 API Key，不需要登录抓取，配置成本低一个量级；
/// - 控制台通道：Coding Plan 的 5 小时 / 每周窗口只有它有，本端点只给 Credit 桶。
///
/// 返回 `(主配额档, 补充档, 原始响应)`：第三项供自定义提取脚本重解析用。
async fn query_plan_usage(
    endpoints: &StepEndpoints,
    api_key: &str,
) -> Result<(Vec<QuotaMetric>, Vec<QuotaMetric>, Value), String> {
    let response = crate::http::client()
        .get(format!("{}/step_plan/v1/usage", endpoints.api))
        .timeout(Duration::from_secs(TIMEOUT_SEC))
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|error| format!("连接 StepFun 套餐用量接口失败：{error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取 StepFun 套餐用量响应失败：{error}"))?;
    // 401 是文档明说的「Key 缺失或无效」：原文透出，别笼统说「查询失败」
    if status.as_u16() == 401 {
        return Err("StepFun 套餐用量接口鉴权失败：API Key 缺失或无效".into());
    }
    if !status.is_success() {
        return Err(format!("StepFun 套餐用量接口返回 HTTP {status}"));
    }
    let body: Value = serde_json::from_str(&text)
        .map_err(|error| format!("StepFun 套餐用量响应不是合法 JSON：{error}"))?;
    // 补充档（加油包等附加池）一并返回：`QuotaSnapshot` 的 `metrics` 与
    // `supplements` 是两个独立数组，前端据此区分主档与参考档——与
    // `query_plan`（控制台通道）同口径。
    let (metrics, supplements) = parse_plan_usage(&body)?;
    Ok((metrics, supplements, body))
}

/// `step_plan/v1/usage` 响应 → 主配额档 + 补充档。
///
/// **按 `credit_buckets` 逐桶出档，不做汇总**：官方字段表里
/// `credit_buckets[].type` 标明额度来源（套餐订阅 `subscription`、加油包等），
/// 各桶量级与到期时间都不同。汇总会让「订阅池还剩多少、加油包还剩多少」
/// 混成一个数，而这两个池的到期时刻通常不一样（订阅跟随套餐周期，加油包
/// 可能永久有效）——用户想看的是分开的两笔。
///
/// 数值是**整数字符串**（`"total": "1600000000"`），`as_number` 已兼容。
/// `used_percent` 服务端直接给（`38.5625`），不自己算——它算的是
/// `(total - remaining) / total`，自己算在浮点尾差上会与服务端显示不一致。
///
/// 没有桶（未订阅 / `quota.state` 非 known）时报错，与另外两条通道同口径：
/// 空快照会让面板显示「0% 已用」，把没订阅显示成「用量为零」。
fn parse_plan_usage(body: &Value) -> Result<(Vec<QuotaMetric>, Vec<QuotaMetric>), String> {
    let buckets = body
        .get("quota")
        .and_then(|quota| quota.get("credit_buckets"))
        .and_then(Value::as_array);
    let Some(buckets) = buckets else {
        return Err(
            "StepFun 账号下没有套餐额度（未订阅 Step Plan，或响应里没有 credit_buckets）".into(),
        );
    };
    let mut metrics = Vec::new();
    let mut supplements = Vec::new();
    for (index, bucket) in buckets.iter().enumerate() {
        let bucket_type = bucket
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("bucket");
        let total = bucket.get("total").and_then(as_number);
        let remaining = bucket.get("remaining").and_then(as_number);
        // 两数缺一就不是可用档：半截数据画出来的环比没有更误导
        let (Some(total), Some(remaining)) = (total, remaining) else {
            continue;
        };
        if total <= 0.0 {
            continue;
        }
        // 桶类型做键：同一响应里 subscription 与 topup 各一档，同名会撞键
        // （快照内 key 必须唯一，前端按它索引）
        let key = if metrics
            .iter()
            .any(|metric: &QuotaMetric| metric.key == bucket_type)
        {
            format!("{bucket_type}-{index}")
        } else {
            bucket_type.to_string()
        };
        let resets_at = bucket
            .get("resets_at_ms")
            .filter(|value| as_number(value).is_some_and(|stamp| stamp > 0.0))
            .and_then(timestamp_to_rfc3339)
            .unwrap_or_default();
        let metric = QuotaMetric {
            key,
            kind: "credits".into(),
            // Credit 池按套餐周期走，没有比月更细的窗口语义
            window: "month".into(),
            label: String::new(),
            unit: "Credit".into(),
            used_percent: bucket
                .get("used_percent")
                .and_then(as_number)
                .or_else(|| Some(((total - remaining) / total * 100.0).clamp(0.0, 100.0))),
            used: Some((total - remaining).max(0.0)),
            total: Some(total),
            remaining: Some(remaining.clamp(0.0, total)),
            resets_at,
        };
        // 订阅池是主档（悬浮球 / 自动切换 / 托盘 tooltip 都读它），
        // 加油包等附加池进补充档——与 Token Plan 的控制台解析同口径
        if bucket_type == "subscription" {
            metrics.push(metric);
        } else {
            supplements.push(metric);
        }
    }
    if metrics.is_empty() && supplements.is_empty() {
        // 空数组 = 账号没订阅池（文档示例里未订阅时 `credit_buckets` 为 `[]`）；
        // 非空但全不完整 = 服务端换了字段形状。两者该给的动作不同：
        // 前者去订阅，后者是我们该适配。
        if buckets.is_empty() {
            return Err("StepFun 账号下没有套餐额度（未订阅 Step Plan）".into());
        }
        return Err("StepFun 套餐用量响应里的额度桶缺少 total/remaining 字段".into());
    }
    // 只有附加池（没有订阅池）时把它提上来：不能因为缺主档就整份报错，
    // 那样用户连「我还有多少加油包」都看不到
    if metrics.is_empty() {
        metrics = supplements;
        supplements = Vec::new();
    }
    Ok((metrics, supplements))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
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
        let (metrics, supplements) =
            parse_plan_metrics(&coding_plan_body()).expect("Coding Plan 应解析出两档");
        assert_eq!(metrics.len(), 2);
        assert!(supplements.is_empty(), "Coding Plan 没有积分补充档");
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
        let (metrics, supplements) =
            parse_plan_metrics(&token_plan_body()).expect("Token Plan 应解析出一档");
        assert_eq!(metrics.len(), 1, "速率字段为 0 不构成窗口");
        let metric = &metrics[0];
        assert_eq!(metric.key, "credits");
        assert_eq!(metric.kind, "percent", "主档只讲月度占比");
        assert_eq!(metric.used_percent, Some(1.7950000000000002));
        assert_eq!(metric.resets_at, "2026-10-03T04:00:00.000Z");
        assert_eq!(supplements.len(), 2, "已用 / 可用积分进补充指标");
        assert_eq!(supplements[0].label, "已用积分");
        assert_eq!(supplements[0].remaining, Some(14_360_000.0));
        assert_eq!(supplements[1].label, "可用积分");
        assert_eq!(supplements[1].remaining, Some(785_640_000.0));
    }

    #[test]
    fn token_plan_takes_bucket_expiry_when_reset_time_is_zero() {
        // Pro 档实测：subscription_credit_reset_time 与 next_reset_at 都是 "0"，
        // 唯一有值的是桶的 expire_at——不能因此让 credits 档没有时间
        let body = json!({
            "status": 1,
            "plan_family": 2,
            "plan_credit_rate_limit": {
                "subscription_credit_reset_time": "0",
                "credit_buckets": [{
                    "type": 1,
                    "credit_total": "8000000000",
                    "credit_residual": "6844218567",
                    "expire_at": "1796459196",
                    "next_reset_at": "0",
                }]
            }
        });
        let (metrics, supplements) = parse_plan_metrics(&body).expect("Pro 档应解析出一档");
        assert_eq!(metrics.len(), 1);
        assert_eq!(metrics[0].kind, "percent");
        assert_eq!(supplements[1].remaining, Some(6_844_218_567.0), "可用积分");
        let expected =
            super::super::extract::timestamp_to_rfc3339(&json!(1796459196)).expect("应能归一");
        assert_eq!(metrics[0].resets_at, expected, "回退到桶的 expire_at");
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
        let (metrics, supplements) = parse_plan_metrics(&body).expect("比例口径应可用");
        assert_eq!(metrics[0].used_percent, Some(50.0));
        assert!(supplements.is_empty(), "桶不可信时不给绝对量");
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
        assert_eq!(
            parse_plan_name(&json!({ "status": 1, "subscription": { "name": "  " } })),
            None
        );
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
        assert_eq!(
            console_cookie(&both).unwrap(),
            "Oasis-Token=abc; Oasis-Webid=device-1"
        );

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
        assert_eq!(
            side_error(true, true, "登录态已失效", "HTTP 429"),
            "登录态已失效"
        );
    }

    /// 两边都没数据时：登录态问题优先报（订阅额度只在它下面可见），
    /// 都没有具体原因才落到通用文案。
    #[test]
    fn failure_reason_prefers_console_error() {
        assert_eq!(failure_reason("登录态已失效", "HTTP 401"), "登录态已失效");
        assert_eq!(failure_reason("", "请先填写 API Key"), "请先填写 API Key");
        assert_eq!(
            failure_reason("", ""),
            "未取到任何用量数据：请检查登录态或 API Key"
        );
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
        let never = console_auth_error(
            r#"{"code":"unauthenticated","message":"auth failed: not a logined oasis account"}"#,
        );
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

    /// 站点由 preset 决定，`base_url` 只覆盖 API 域名（控制台域名跟着它走）。
    ///
    /// 覆盖「半错状态」：源里 baseUrl 填了国内 API 域名却选国际 preset 时，
    /// 控制台域名必须跟着 API 域名走，否则登录态与余额一个都查不到。
    #[test]
    fn console_domain_follows_the_api_host_when_they_disagree() {
        // 国内 preset + 国际 baseUrl（用户实测配置）：控制台回落国内站
        let source = QuotaSource {
            base_url: "https://api.stepfun.com/".into(),
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&source, false).console, CN_CONSOLE);
        assert_eq!(endpoints(&source, false).api, "https://api.stepfun.com");

        // 国际 preset + 国内 baseUrl：同理反过来
        let source = QuotaSource {
            base_url: "https://api.stepfun.ai".into(),
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&source, true).console, INTL_CONSOLE);
        assert_eq!(endpoints(&source, true).api, "https://api.stepfun.ai");

        // baseUrl 为空：preset 是唯一的站点表态，原样沿用
        assert_eq!(
            endpoints(&QuotaSource::default(), true).console,
            INTL_CONSOLE
        );

        // 自建网关 / 中转：认不出域名，沿用 preset 选定站点（不猜）
        let source = QuotaSource {
            base_url: "https://relay.example.com/v1".into(),
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&source, false).console, CN_CONSOLE);
        assert_eq!(
            endpoints(&source, false).api,
            "https://relay.example.com/v1"
        );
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
        // 国内 preset（默认）走 10300
        assert_eq!(endpoints(&QuotaSource::default(), false).appid, "10300");
        // 国际 preset 走 20700
        assert_eq!(endpoints(&QuotaSource::default(), true).appid, "20700");
    }

    /// 续期请求打**同站**的账号中心：站点由 API 域名定夺（半错配置也要对齐），
    /// 否则拿国内会话打国际账号中心，续出来的 token 不属于这个站的会话。
    #[test]
    fn passport_domain_follows_the_site() {
        // 国内 preset：账号中心走国内站
        assert_eq!(
            endpoints(&QuotaSource::default(), false).passport,
            CN_PASSPORT
        );
        // 国际 preset：账号中心走国际站
        assert_eq!(
            endpoints(&QuotaSource::default(), true).passport,
            INTL_PASSPORT
        );

        // 半错状态：国际 preset + 国内 API 域名 → 控制台、账号中心都跟国内走
        let mixed = QuotaSource {
            base_url: "https://api.stepfun.com/".into(),
            ..QuotaSource::default()
        };
        assert_eq!(endpoints(&mixed, true).passport, CN_PASSPORT);
        assert_eq!(endpoints(&mixed, true).console, CN_CONSOLE);
    }

    /// 续期判据：会话段 `exp` 落在余量窗口内就该续。
    /// **解不出 exp 时不能续**（返回 false）：非 JWT / 字段缺失意味着这不是
    /// StepFun 会话，刷了也是白发一次请求，还会把别家供应商拖进这条链。
    #[test]
    fn needs_refresh_uses_the_access_exp_with_margin() {
        let now = 1_793_700_000;
        assert!(needs_refresh(&combined_token(now - 1), now), "已过期必须续");
        assert!(
            needs_refresh(&combined_token(now + 60), now),
            "60 秒内到期也要续"
        );
        assert!(
            !needs_refresh(&combined_token(now + REFRESH_MARGIN_SEC + 1), now),
            "刚过余量不刷"
        );
        // 余量边界：等于余量即刷（请求在途期间正好到期）
        assert!(needs_refresh(
            &combined_token(now + REFRESH_MARGIN_SEC),
            now
        ));
        // 读不出 exp 的形态一律不刷
        assert!(!needs_refresh("not-a-jwt", now));
        assert!(!needs_refresh("", now));
        assert!(!needs_refresh("garbage...also-garbage", now));
    }

    /// 续期响应两半缺一即拒：只存一半的话服务端会把整串当单个 JWT 解析，
    /// 报 `token is malformed`（StepFun 的复合 token 用三个点分隔两段）。
    #[test]
    fn parse_refresh_requires_both_halves() {
        let access = "access-raw";
        let refresh = "refresh-raw";
        let body = json!({ "accessToken": { "raw": access }, "refreshToken": { "raw": refresh } });
        assert_eq!(
            parse_refresh(&body).as_deref(),
            Some("access-raw...refresh-raw")
        );

        // 空白值视作缺失
        assert_eq!(
            parse_refresh(
                &json!({ "accessToken": { "raw": "  " }, "refreshToken": { "raw": refresh } })
            ),
            None
        );
        // 三种残缺
        assert_eq!(
            parse_refresh(&json!({ "accessToken": { "raw": access } })),
            None
        );
        assert_eq!(
            parse_refresh(&json!({ "refreshToken": { "raw": refresh } })),
            None
        );
        assert_eq!(parse_refresh(&json!({})), None);
        // 形状不对（raw 不是字符串）
        assert_eq!(
            parse_refresh(
                &json!({ "accessToken": { "raw": 1 }, "refreshToken": { "raw": refresh } })
            ),
            None
        );
    }

    /// 续期成果的换号闸门：设备段满 30 天后服务端**不报错**，静默签发匿名 token。
    /// 只看 `activated` 拦不住「续期成功但换了人」，所以还要比 `oasis_id`。
    #[test]
    fn refreshed_token_must_stay_the_same_account() {
        let same = combined_token_with_id(1_793_700_000, "414237658749448192");
        let refreshed_same = combined_token_with_id(1_793_700_000, "414237658749448192");
        assert_eq!(
            crate::auth_capture::token_oasis_id(&same),
            crate::auth_capture::token_oasis_id(&refreshed_same),
            "同一账号续期后 id 不变，应放行"
        );

        let other = combined_token_with_id(1_793_700_000, "428823126932275200");
        assert_ne!(
            crate::auth_capture::token_oasis_id(&same),
            crate::auth_capture::token_oasis_id(&other),
            "静默换号必须被拒"
        );
    }

    /// 第三道闸（新会话段必须活在未来）对「读不出 exp」放行：
    /// 账号闸与匿名闸已经过了，为一个缺字段的响应把好令牌丢掉更糟。
    /// 只有**明确在过去**才拒。
    #[test]
    fn refreshed_expiry_gate_rejects_only_what_it_can_read_as_expired() {
        let now = 1_793_700_000;
        // 明确在过去：拒
        assert!(
            crate::auth_capture::session_exp_unix(&combined_token(now - 1))
                .is_some_and(|exp| exp <= now)
        );
        // 读不出 exp：这道闸不表态（交给账号闸与匿名闸）
        assert!(
            crate::auth_capture::session_exp_unix("garbage...also-garbage").is_none(),
            "读不出 exp 时不得当成过期"
        );
    }

    /// 复合 token 测试夹具：会话段 `exp` 可指定，设备段给一个远期值
    /// （设备段不参与续期判据，见 `session_exp_unix` 的注释）。
    fn combined_token(access_exp: i64) -> String {
        combined_token_with_id(access_exp, "414237658749448192")
    }

    fn combined_token_with_id(access_exp: i64, oasis_id: &str) -> String {
        let access = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!(
            r#"{{"activated":true,"age":2,"exp":{access_exp},"oasis_id":{oasis_id}}}"#
        ));
        let refresh = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            r#"{"app_id":10300,"device_id":"790ca8c4","exp":1796270391,"oasis_id":414237658749448192,"platform":"web"}"#,
        );
        format!("h.{access}.s...h.{refresh}.s")
    }

    /// 官方 `step_plan/v1/usage` 文档示例（Token-Plus 月付）。
    fn plan_usage_body() -> Value {
        json!({
            "schema_version": 1,
            "observed_at_ms": "1767196800000",
            "scope": "personal_account",
            "account": { "id": "123456789012345678" },
            "plan": {
                "state": "known",
                "family": "token",
                "name": "Token-Plus-月付-官方原价",
                "subscription": { "id": "123456", "expires_at_ms": "1769875200000" }
            },
            "quota": {
                "state": "known",
                "allowed": true,
                "reason": null,
                "windows": [],
                "credit_buckets": [
                    {
                        "type": "subscription",
                        "total": "1600000000",
                        "remaining": "983000000",
                        "used_percent": 38.5625,
                        "resets_at_ms": null,
                        "expires_at_ms": "1769875200000"
                    }
                ]
            }
        })
    }

    /// 订阅池进主档，`used_percent` 用服务端给的值（不自己算，浮点尾差会与
    /// 平台显示不一致），Credit 单位与三个绝对量都如实带出。
    #[test]
    fn plan_usage_parses_subscription_bucket() {
        let (metrics, supplements) = parse_plan_usage(&plan_usage_body()).expect("应有订阅额度档");
        assert_eq!(metrics.len(), 1);
        assert!(supplements.is_empty(), "只有一个桶时没有补充档");
        let metric = &metrics[0];
        assert_eq!(metric.key, "subscription");
        assert_eq!(metric.kind, "credits");
        assert_eq!(metric.window, "month");
        assert_eq!(metric.unit, "Credit");
        assert_eq!(metric.used_percent, Some(38.5625));
        assert_eq!(metric.total, Some(1_600_000_000.0));
        assert_eq!(metric.remaining, Some(983_000_000.0));
        assert_eq!(metric.used, Some(617_000_000.0));
        assert!(
            metric.resets_at.is_empty(),
            "resets_at_ms 为 null 时不该有重置时刻"
        );
    }

    /// 服务端没给 `used_percent` 时自己算：老版本端点可能只给 total/remaining。
    #[test]
    fn plan_usage_computes_percent_when_server_omits_it() {
        let mut body = plan_usage_body();
        body["quota"]["credit_buckets"][0]["used_percent"] = Value::Null;
        let (metrics, _) = parse_plan_usage(&body).expect("缺 used_percent 也应能解析");
        assert_eq!(
            metrics[0].used_percent,
            Some(38.5625),
            "应算出 (1600M-983M)/1600M"
        );
    }

    /// 加油包等附加池进补充档：它与订阅池的到期时刻通常不同，混成一个数
    /// 用户就分不清「哪一笔快用完」。
    #[test]
    fn plan_usage_splits_extra_buckets_into_supplements() {
        let mut body = plan_usage_body();
        body["quota"]["credit_buckets"]
            .as_array_mut()
            .expect("credit_buckets 应是数组")
            .push(json!({
                "type": "topup",
                "total": "400000000",
                "remaining": "400000000",
                "used_percent": 0.0,
                "resets_at_ms": null,
                "expires_at_ms": null
            }));
        let (metrics, supplements) = parse_plan_usage(&body).expect("两桶都应解析");
        assert_eq!(metrics.len(), 1, "主档只放订阅池");
        assert_eq!(metrics[0].key, "subscription");
        assert_eq!(supplements.len(), 1);
        assert_eq!(supplements[0].key, "topup");
        assert_eq!(supplements[0].remaining, Some(400_000_000.0));
    }

    /// 只有附加池（没订阅池）时把它提上来：不能因为缺主档就整份报错，
    /// 那样用户连「我还有多少加油包」都看不到。
    #[test]
    fn plan_usage_promotes_extra_bucket_when_subscription_missing() {
        let mut body = plan_usage_body();
        body["quota"]["credit_buckets"][0]["type"] = json!("topup");
        let (metrics, supplements) = parse_plan_usage(&body).expect("只有附加池也应出档");
        assert_eq!(metrics.len(), 1);
        assert_eq!(metrics[0].key, "topup");
        assert!(supplements.is_empty());
    }

    /// 未订阅（`credit_buckets` 为空数组）报错而非给空快照：空快照会显示成
    /// 「0% 已用」，把没订阅显示成「用量为零」。
    #[test]
    fn plan_usage_without_buckets_is_an_error() {
        let mut body = plan_usage_body();
        body["quota"]["credit_buckets"] = json!([]);
        let error = parse_plan_usage(&body).expect_err("空桶列表应报错");
        assert!(error.contains("未订阅"), "错误应说明未订阅：{error}");
    }

    /// 桶里缺 total/remaining 的半截数据跳过：半截数据画出来的环比更误导。
    /// 与「未订阅」分开报——前者是我们该适配的字段变化，后者是用户该订阅。
    #[test]
    fn plan_usage_skips_incomplete_buckets() {
        let mut body = plan_usage_body();
        body["quota"]["credit_buckets"][0]["remaining"] = Value::Null;
        let error = parse_plan_usage(&body).expect_err("唯一的桶不完整应报错");
        assert!(
            error.contains("缺少 total/remaining"),
            "错误应指向字段缺失：{error}"
        );
    }
}
