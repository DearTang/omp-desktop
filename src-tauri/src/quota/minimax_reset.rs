//! MiniMax 编程套餐「额度重置券」：读取可用券 + 消耗一张。
//!
//! **与智谱的本质差异**：智谱按「时间窗」给次数（5 小时 / 每周各一栏），
//! MiniMax 按**券**给——一张券 = 一次「完全重置」（控制台「额度重置」弹窗里
//! 一张张列出来，每张带到期日，点了「使用」就消耗掉）。所以这里不复用
//! `zcode_reset::ResetWindow` 的按窗口结构，前端也是独立渲染分支。
//!
//! **接口位置**（从控制台 `console/usage` 页面的前端产物逆出，三条都挂在
//! 网关而不是推理域名）：
//! - `GET  {origin}/backend/account/reset_card/list?page=&size=` → `{cards, total}`
//! - `GET  {origin}/backend/account/reset_card/flows?...`        → `{flows, total}`（历史，本模块不用）
//! - `POST {origin}/backend/account/reset_card/use` body `{source_type, out_biz_no}`
//!   → `{outcome}`，其中 `out_biz_no` 就是被消耗的 `card_id`，天然幂等：
//!   重发同一张券服务端回 `REPLAYED` 而不会再扣一次（对齐智谱那边手搓 UUID
//!   幂等键的做法，这里不需要额外生成器）。
//!
//! **凭据**：控制台登录态，且**两把都要**（2026-10-15 实测）：
//! - `localStorage.access_token`（控制台自己的存取键，模块 44738 的 `JC`）
//! - `_token` Cookie（`removeTokenCookie` 删的就是它；axios 侧 `withCredentials:!0`）
//!
//! 只给 API Key（`sk-cp-…`）四个头形式全试过（`Authorization: Bearer`、裸 key、
//! `X-Api-Key`、`api-key`），四个网关（`www.minimax.cn` / `api.minimaxi.com` /
//! `api.minimax.cn` / `api.minimax.io`）一律回 `{"status_code":1004,"status_msg":
//! "not login"}`；同域的 `token_plan/remains_percent` 却回 1016 invalid api key
//! ——说明请求到了、key 也被看见了，**就是这条业务线只认控制台会话**。
//! 所以复用 `auth_capture` 的登录抓取链，不新开凭据通道。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 网关 origin。四个域名实测同路径同行为，取控制台用的那个。
///
/// `pub(crate)`：`minimax_credit`（积分余额与自动消耗）与重置券走同一个网关、
/// 同一套抓取的登录态。两处各写一份字面量必然漂移——换域名或要钉镜像时，
/// 只改一处会让另一个面板报出假的「登录态失效」。
pub(crate) const GATEWAY_ORIGIN: &str = "https://www.minimax.cn";
const LIST_PATH: &str = "/backend/account/reset_card/list";
const USE_PATH: &str = "/backend/account/reset_card/use";
/// 与控制台 axios 一致的超时量级（15s 足够，失败也不该把面板挂住）。
/// `pub(crate)`：积分面板复用同一量级，见 GATEWAY_ORIGIN 的说明。
pub(crate) const GATEWAY_TIMEOUT_SEC: u64 = 15;
/// 列表分页大小：面板一次最多展示这个数量的券，其余靠「最早到期」提示概括。
/// 服务端 size 上限未实测，取 20 留出余量又不至于一次拉太多。
const PAGE_SIZE: u32 = 20;

/// 控制台登录态的字段名与供应商标识统一由 `auth_capture` 提供单一真源：
/// 抓取时按它找、下游取用时也按它取，两边各写一份字面量必然漂移。
use crate::auth_capture::{
    KEY_MINIMAX_ACCESS_TOKEN as KEY_ACCESS_TOKEN, KEY_MINIMAX_SESSION_COOKIE as KEY_SESSION_COOKIE,
};

/* ---------- 协议 ---------- */

/// 一张可用的重置券。
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct ResetCard {
    /// 券标识（列表展示与前端 key 用；`use` 真正回传的是 out_biz_no）
    pub card_id: String,
    /// 流水来源标签（2026-10-18 实测：签到券是 `mcode_signin`）。`use` 原样回传——
    /// 控制台传的是**卡自带**的值，猜枚举会吃 NOT_FOUND。
    #[serde(default)]
    pub source_type: String,
    /// 幂等键，实测形如 `2108720480931324444:2`，**不是 card_id**：服务端按它
    /// 定位这张券，传 card_id 会回 NOT_FOUND（界面就报「该重置券已失效」）。
    #[serde(default)]
    pub out_biz_no: String,
    /// 到期时刻（RFC3339 UTC）；解析不了就是空串（前端按「无到期信息」展示）
    pub expires_at: String,
    /// 服务端原始到期毫秒（-1 = 无效/已过期，已被过滤掉所以不出现在列表里）
    pub expire_time_ms: i64,
}

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResetStatus {
    pub account_label: String,
    /// 未过期、可直接使用的券（按到期升序，先花掉快过期的）
    pub cards: Vec<ResetCard>,
    /// 服务端报的总数；可能包含已过期项，所以与 `cards.len()` 不一定相等
    pub total: i64,
    pub fetched_at: String,
}

/// 消耗一张券的结果。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResetResult {
    /// 服务端原始判定：SUCCESS / REPLAYED / EXPIRED / NOT_FOUND / LOCK_BUSY /
    /// RETRYABLE_FAIL / 空串（服务端没给）
    pub outcome: String,
    /// 重置是否真的生效：SUCCESS 与 REPLAYED 都算（后者是同一张券的幂等重放，
    /// 效果已经发生过，对用户来说就是成功）
    pub used: bool,
    /// 消耗后剩余可用券数（-1 = 未取到，调用方按「未知」处理）
    pub remaining: i64,
}

/* ---------- 凭据 ---------- */

/// 控制台登录态（明文只在 Rust 内存里流转，不回传 webview、不额外落盘）
#[derive(Clone, Default)]
pub struct MinimaxCredentials {
    pub access_token: String,
    pub session_cookie: String,
}

/// 控制台会话（Cookie 必有；access_token 能取到就一起带上）。
///
/// **不再强制两把**（2026-10-17 改）：`access_token` 只在登录 thunk 的
/// `queryTokenThenSave` 落盘后才出现，刷新页面/换入口登录常常没有它，
/// 而实际鉴权完全靠 HttpOnly 会话 Cookie —— 控制台自己的 axios 全程
/// `withCredentials`、产物里 `Bearer` 出现 0 次。原先「缺 access_token 就报错」
/// 等于把「Cookie 已就位」误判成「未登录」，于是永远提示用户重新登录，
/// 而重登后仍可能还是没有它。
///
/// **按供应商取**（2026-10-26 改）：控制台会话天然是账号级的，同一家第二个
/// 账号要能各自登录、各自看券，就必须按 provider id 取凭据——写死单一档案
/// 会让两个供应商共用同一把会话，券与积分互相串味。
pub fn load_credentials(
    app: &tauri::AppHandle,
    provider_id: &str,
) -> Result<MinimaxCredentials, String> {
    let id = provider_id.trim();
    let access = crate::auth_capture::read_captured_credential(app, id, KEY_ACCESS_TOKEN);
    let cookie = crate::auth_capture::read_captured_credential(app, id, KEY_SESSION_COOKIE);
    match (access, cookie) {
        (access_token, Some(session_cookie)) => Ok(MinimaxCredentials {
            access_token: access_token.unwrap_or_default(),
            session_cookie,
        }),
        (Some(_), None) => Err(format!(
            "登录信息不完整：缺少会话凭据（_token Cookie）。请重新登录 {id} 的 MiniMax 账号。"
        )),
        (None, None) => Err(format!(
            "尚未获取 {id} 的 MiniMax 登录信息，请先登录该账号（积分与重置券只在控制台登录态下可见）"
        )),
    }
}

/* ---------- 接口调用 ---------- */

fn timestamp_ms_to_rfc3339(value: i64) -> String {
    super::extract::timestamp_to_rfc3339(&Value::from(value)).unwrap_or_default()
}

/// MiniMax 网关请求头：access token 走 `Authorization`，会话走 Cookie。
///
/// 共享给「重置」与「积分查询」两条链路（都在同一个网关上），所以名字取
/// gateway_ 而非 reset_——`zcode_reset` 里还有一个同签名的私有 builder，
/// 名字各说各事时两边迟早漂移。
///
/// 凭据含非法头字符时在这里直接报错：静默丢掉鉴权头会把「凭据损坏」
/// 伪装成「登录态过期」（1004），把用户引向完全错误的排查方向。
pub fn gateway_headers(
    creds: &MinimaxCredentials,
    json_body: bool,
) -> Result<reqwest::header::HeaderMap, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    // access_token 缺失时**不发** Authorization（而不是塞空串）：空头会被
    // 服务端当成一次无凭据的请求，错误码从「登录态失效」退化成更含糊的一档。
    if !creds.access_token.trim().is_empty() {
        let token = reqwest::header::HeaderValue::from_str(creds.access_token.trim())
            .map_err(|_| "登录凭据包含非法字符，请重新登录 MiniMax 账号".to_string())?;
        headers.insert(reqwest::header::AUTHORIZATION, token);
    }
    // Cookie 值里若含分号/逗号会截断整条 Cookie 头，同样在这里拦下
    if creds.session_cookie.contains(';') || creds.session_cookie.contains(',') {
        return Err("会话凭据包含非法字符，请重新登录 MiniMax 账号".into());
    }
    headers.insert(
        reqwest::header::COOKIE,
        reqwest::header::HeaderValue::from_str(&format!("_token={}", creds.session_cookie))
            .map_err(|_| "会话凭据包含非法字符，请重新登录 MiniMax 账号".to_string())?,
    );
    if json_body {
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_static("application/json"),
        );
    }
    Ok(headers)
}

/// 业务错误码 → 人话。`base_resp.status_code != 0` 一律是失败。
///
/// 1004 是「这条业务线只认控制台会话」（实测），跟密钥对不对无关——
/// 报成「登录态过期」会让用户以为是 Key 过期，白跑一圈。
pub fn business_error(code: i64, msg: &str) -> String {
    match code {
        1004 => "MiniMax 控制台登录态已失效，请重新登录 MiniMax 账号".into(),
        1016 => "MiniMax 密钥无效或无权限，请检查模型的 API Key".into(),
        _ if msg.trim().is_empty() => format!("服务返回业务错误码 {code}"),
        _ => format!("服务返回错误（{code}）：{msg}"),
    }
}

/// 解析响应：HTTP 层 + 业务层两层错误都要可读。
///
/// 实测业务错误用 **HTTP 401 + JSON body** 表达
/// （`{"base_resp":{"status_code":1004,...}}`），所以 HTTP 非 2xx 时也必须读
/// body 翻业务码，裸报「HTTP 401」会把「需要登录控制台」这个真实原因藏起来。
pub async fn read_json(response: reqwest::Response, what: &str) -> Result<Value, String> {
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("{what}响应读取失败：{error}"))?;
    let body: Value =
        serde_json::from_str(&text).map_err(|error| format!("{what}响应不是合法 JSON：{error}"))?;
    let code = body
        .get("base_resp")
        .and_then(|base| base.get("status_code"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if code != 0 {
        let msg = body
            .get("base_resp")
            .and_then(|base| base.get("status_msg"))
            .and_then(Value::as_str)
            .unwrap_or("");
        return Err(business_error(code, msg));
    }
    if !status.is_success() {
        return Err(format!("{what}请求返回 HTTP {status}"));
    }
    Ok(body)
}

/// 从 `reset_card/list` 响应里挑出**未过期**的券，按到期升序。
///
/// 过滤已过期券的理由与智谱那边一致（那里是踩过 400 的坑才补的）：服务端会
/// 拒绝对过期券的使用，不过滤的话面板显示「还有 N 张」、点了却被拒。
/// `expire_time` 是毫秒时间戳；非数字/负数按无效处理直接丢弃。
///
/// 纯函数：环境/时钟由参数注入，便于离线跑单测。
fn read_cards(body: &Value, now_ms: i64) -> (Vec<ResetCard>, i64) {
    let total = body.get("total").and_then(Value::as_i64).unwrap_or(0);
    let Some(cards) = body.get("cards").and_then(Value::as_array) else {
        return (Vec::new(), total);
    };
    let mut active: Vec<ResetCard> = cards
        .iter()
        .filter_map(|item| {
            let card_id = item
                .get("card_id")
                .and_then(Value::as_str)?
                .trim()
                .to_string();
            if card_id.is_empty() {
                return None;
            }
            let expire_time_ms = item.get("expire_time").and_then(Value::as_i64)?;
            if expire_time_ms <= now_ms {
                return None;
            }
            Some(ResetCard {
                card_id,
                // use 的两个必传字段从卡自带字段取（2026-10-18 实测），
                // 缺失时留空，use_reset 那里再兜底并留痕
                source_type: item
                    .get("source_type")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                out_biz_no: item
                    .get("out_biz_no")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                expires_at: timestamp_ms_to_rfc3339(expire_time_ms),
                expire_time_ms,
            })
        })
        .collect();
    // 先花掉快过期的：过期顺序决定用户该先点哪一张
    active.sort_by_key(|card| card.expire_time_ms);
    (active, total)
}

/// 读一次可用重置券。
///
/// 按供应商取该供应商自己的登录态：券是账号级资源，两个账号的券互不相通。
pub async fn fetch_status(
    app: &tauri::AppHandle,
    provider_id: &str,
) -> Result<ResetStatus, String> {
    let creds = load_credentials(app, provider_id)?;
    let response = crate::http::client()
        .get(format!(
            "{GATEWAY_ORIGIN}{LIST_PATH}?page=1&size={PAGE_SIZE}"
        ))
        .headers(gateway_headers(&creds, false)?)
        .timeout(Duration::from_secs(GATEWAY_TIMEOUT_SEC))
        .send()
        .await
        .map_err(|error| format!("连接 MiniMax 网关失败：{error}"))?;
    let body = read_json(response, "重置券查询").await?;

    // 过滤已过期券以「现在」为准；与控制台一致用本地时钟
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(i64::MAX);
    let (cards, total) = read_cards(&body, now_ms);
    Ok(ResetStatus {
        account_label: account_label(&creds),
        cards,
        total,
        fetched_at: super::extract::now_rfc3339(),
    })
}

/// 取账号标识：access token 优先（它是登录账号的那把），退到会话 Cookie
/// （Cookie 本身也是 JWT，payload 里带 user.id）。
///
/// 只看 access token 的话，MiniMax 侧恒为空串——控制台登录常常只有 Cookie。
fn account_label(creds: &MinimaxCredentials) -> String {
    let from_access = super::zcode_reset::jwt_account_label(&creds.access_token);
    if !from_access.is_empty() {
        return from_access;
    }
    super::zcode_reset::jwt_account_label(&creds.session_cookie)
}

/// `outcome` → 是否算「重置已生效」。
///
/// `REPLAYED` 计入成功：它表示同一张券被重复提交、服务端幂等去重，
/// 效果已经发生过，对用户就是成功（控制台同样提示「该重置券已使用过」并当成功）。
fn outcome_applied(outcome: &str) -> bool {
    matches!(outcome, "SUCCESS" | "REPLAYED")
}

/// 消耗一张券。
///
/// **`out_biz_no` 与 `source_type` 都取卡自带字段**（2026-10-18 实测：
/// `mcode_signin` / `2108720480931324444:2`）。此前猜 `CONSOLE` + 拿 card_id
/// 当幂等键，服务端一律回 NOT_FOUND——界面报「该重置券已失效」，券其实还在。
/// 控制台传的同样是从整张卡对象解出的这两个字段。
/// 重试**复用同一张卡**：服务端按 out_biz_no 幂等，网络抖动重发不会二次扣。
pub async fn use_reset(
    app: &tauri::AppHandle,
    provider_id: &str,
    card: &ResetCard,
) -> Result<ResetResult, String> {
    let out_biz_no = card.out_biz_no.trim();
    if out_biz_no.is_empty() {
        return Err("这张券缺少幂等键（out_biz_no），请刷新重置券列表后重试".into());
    }
    let source_type = if card.source_type.trim().is_empty() {
        "CONSOLE"
    } else {
        card.source_type.trim()
    };

    let creds = load_credentials(app, provider_id)?;
    let payload = serde_json::json!({ "source_type": source_type, "out_biz_no": out_biz_no });
    let response = crate::http::client()
        .post(format!("{GATEWAY_ORIGIN}{USE_PATH}"))
        .headers(gateway_headers(&creds, true)?)
        .timeout(Duration::from_secs(GATEWAY_TIMEOUT_SEC))
        .body(payload.to_string())
        .send()
        .await
        .map_err(|error| format!("连接 MiniMax 网关失败：{error}"))?;
    let body = read_json(response, "重置").await?;
    let outcome = body
        .get("outcome")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();

    // 执行后立刻回读一次，让前端拿到扣减后的真实剩余数
    let remaining = match fetch_status(app, provider_id).await {
        Ok(status) => status.cards.len() as i64,
        Err(_) => -1,
    };
    Ok(ResetResult {
        used: outcome_applied(&outcome),
        outcome,
        remaining,
    })
}

/* ---------- Tauri 命令 ---------- */

/// 读重置券。`account_profile` 决定读哪个账号的登录态——券是账号级资源。
#[tauri::command]
pub async fn minimax_reset_status(
    app: tauri::AppHandle,
    account_profile: String,
) -> Result<ResetStatus, crate::command_error::CommandError> {
    fetch_status(&app, &account_profile)
        .await
        .map_err(crate::command_error::CommandError::quota)
}

#[tauri::command]
pub async fn minimax_reset_use(
    app: tauri::AppHandle,
    account_profile: String,
    card: ResetCard,
) -> Result<ResetResult, String> {
    use_reset(&app, &account_profile, &card).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 2026-10-15T00:00:00Z
    const NOW: i64 = 1_764_470_400_000;

    #[test]
    fn read_cards_filters_expired_and_sorts_by_expiry() {
        let body = json!({
            "base_resp": { "status_code": 0, "status_msg": "success" },
            "total": 7,
            "cards": [
                { "card_id": "b", "expire_time": 1_794_000_000_000i64 },
                { "card_id": "expired", "expire_time": 1_764_000_000_000i64 },
                { "card_id": "a", "expire_time": 1_793_000_000_000i64 }
            ]
        });
        let (cards, total) = read_cards(&body, NOW);
        assert_eq!(total, 7, "total 是服务端原始计数，含已过期项");
        assert_eq!(cards.len(), 2, "已过期的券不能出现在可重置列表里");
        assert_eq!(cards[0].card_id, "a", "按到期升序，先花快过期的");
        assert_eq!(cards[1].card_id, "b");
    }

    /// use 的两个必传字段（source_type / out_biz_no）必须从卡自带字段原样透传。
    /// 2026-10-18 实测：此前猜 CONSOLE + 拿 card_id 当幂等键，服务端一律回
    /// NOT_FOUND，界面报「该重置券已失效」——券其实还在。
    #[test]
    fn read_cards_carries_use_fields_verbatim() {
        let body = json!({
            "total": 1,
            "cards": [{
                "card_id": "15682",
                "source_type": "mcode_signin",
                "out_biz_no": "2108720480931324444:2",
                "expire_time": 1_792_857_600_000i64
            }]
        });
        let (cards, _) = read_cards(&body, NOW);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].card_id, "15682");
        assert_eq!(cards[0].source_type, "mcode_signin", "来源标签要原样透传");
        assert_eq!(
            cards[0].out_biz_no, "2108720480931324444:2",
            "幂等键不是 card_id"
        );
    }

    #[test]
    fn read_cards_skips_malformed_entries_without_panicking() {
        let body = json!({
            "total": 4,
            "cards": [
                { "card_id": "", "expire_time": 1_900_000_000_000i64 },
                { "expire_time": 1_900_000_000_000i64 },
                { "card_id": "no-time" },
                { "card_id": "ok", "expire_time": 1_900_000_000_000i64 }
            ]
        });
        let (cards, _) = read_cards(&body, NOW);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].card_id, "ok");
    }

    #[test]
    fn read_cards_tolerates_missing_shape() {
        // 服务端换形态时不能崩：拿不到券就报「没有券」，不是崩溃
        let (cards, total) = read_cards(&json!({}), NOW);
        assert!(cards.is_empty());
        assert_eq!(total, 0);

        let (cards, _) = read_cards(&json!({ "cards": "not-array" }), NOW);
        assert!(cards.is_empty());
    }

    #[test]
    fn read_cards_keeps_card_expiring_exactly_now_out() {
        // 到期时刻 == now 已经不可用（服务端按 expire_time > now 判）
        let body = json!({
            "cards": [{ "card_id": "x", "expire_time": NOW }],
            "total": 1
        });
        assert!(read_cards(&body, NOW).0.is_empty());
    }

    #[test]
    fn business_error_maps_login_and_key_codes() {
        assert!(business_error(1004, "not login").contains("控制台登录态"));
        assert!(business_error(1016, "invalid api key").contains("密钥"));
        assert_eq!(business_error(999, ""), "服务返回业务错误码 999");
        assert!(business_error(999, "boom").contains("boom"));
    }

    #[test]
    fn outcome_applied_counts_replay_as_success() {
        assert!(outcome_applied("SUCCESS"));
        assert!(
            outcome_applied("REPLAYED"),
            "幂等重放代表效果已发生，算成功"
        );
        assert!(!outcome_applied("EXPIRED"));
        assert!(!outcome_applied("NOT_FOUND"));
        assert!(!outcome_applied("LOCK_BUSY"));
        assert!(!outcome_applied(""), "服务端没给 outcome 时不能当成成功");
    }

    #[test]
    fn headers_reject_credentials_with_cookie_injection() {
        let clean = MinimaxCredentials {
            access_token: "tok".into(),
            session_cookie: "abc".into(),
        };
        assert!(gateway_headers(&clean, true).is_ok());

        let evil = MinimaxCredentials {
            access_token: "tok".into(),
            session_cookie: "abc; injected=1".into(),
        };
        assert!(
            gateway_headers(&evil, true).is_err(),
            "含分号的 Cookie 会截断整条 Cookie 头，必须当场报错"
        );

        let bad_token = MinimaxCredentials {
            access_token: "bad\nheader".into(),
            session_cookie: "abc".into(),
        };
        assert!(gateway_headers(&bad_token, false).is_err());
    }

    /// 只拿到 HttpOnly 会话 Cookie 时也必须能发请求（控制台鉴权实际靠它），
    /// 且**不能**塞一个空的 Authorization 头出去。
    #[test]
    fn cookie_only_session_sends_cookie_and_no_authorization() {
        let creds = MinimaxCredentials {
            access_token: String::new(),
            session_cookie: "session-value".into(),
        };
        let headers = gateway_headers(&creds, false).expect("仅 Cookie 也应可用");
        assert_eq!(
            headers.get(reqwest::header::COOKIE).unwrap(),
            "_token=session-value"
        );
        assert!(
            !headers.contains_key(reqwest::header::AUTHORIZATION),
            "空 access_token 不该产生空 Authorization 头"
        );

        let padded = MinimaxCredentials {
            access_token: "  tok  ".into(),
            session_cookie: "abc".into(),
        };
        assert_eq!(
            gateway_headers(&padded, false)
                .unwrap()
                .get(reqwest::header::AUTHORIZATION)
                .unwrap(),
            "tok",
            "带空白的 token 应先 trim 再校验"
        );
    }
}
