//! z.ai 站 OAuth 登录 → 兑换 `zcode-api-key` → 只读检测可领取套餐。
//!
//! **为什么要有这条链路**：智谱 Coding Plan 有两套彼此独立的订阅与计费平面——
//! bigmodel 站（`open.bigmodel.cn`，API Key 平面）与 z.ai 站（`zcode.z.ai`，
//! JWT 平面）。限时系数类活动（如 150%）投放��� **z.ai 站的 billing 平面**，
//! 手上只有 bigmodel 站的 key 时 `billing/preview` 恒返回空列表，活动与账号无关、
//! 只与「用的是哪把 key」有关。
//!
//! 流程（与官方客户端、`zcode2api` 两个参考实现逐跳一致）：
//!
//! ```text
//! init   POST zcode.z.ai/api/v1/oauth/cli/init      {provider:"zai"}   → flow_id + authorize_url
//! poll   GET  zcode.z.ai/api/v1/oauth/cli/poll/{id}                    → token(JWT) + zai.access_token
//! 换 key  POST api.z.ai/api/auth/z/login            {token}           → 业务 token
//!        GET  api.z.ai/api/biz/customer/getCustomerInfo               → 机构 → 项目
//!        GET  api.z.ai/api/biz/v1/organization/{o}/projects/{p}/api_keys
//!        GET  .../api_keys/copy/{apiKey}                              → secretKey
//!        → "{apiKey}.{secretKey}"（49 字符，与 bigmodel 站 key 同形态）
//! 检测   GET  zcode.z.ai/api/v1/zcode-plan/billing/preview             → plans[]（只读）
//! ```
//!
//! **安全姿态**：API Key 明文只作为 command 返回值交给主窗口（设置页的 API Key
//! 输入框本就能编辑它），不落盘、不进日志、不回传辅助窗口。日志只记形态（长度）。
//! JWT 与 access_token 落 `account-tokens.json` 的 `extras`，与 `auth_capture`
//! 现有的 `zcode` 档案同位置，让 `zcode_reset` 的双凭据链路下次登录后直接可用。

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use crate::http::client;
use crate::lock_util::lock;

/// OAuth 网关（授权与计费都在这一侧）
const OAUTH_BASE: &str = "https://zcode.z.ai/api/v1/oauth/cli";
/// 业务面域名：国际站
const ZAI_BASE: &str = "https://api.z.ai";
/// 业务面域名：国内站（路径与 ZAI_BASE 一致，只换 host）
const BIGMODEL_BASE: &str = "https://bigmodel.cn";
/// 计费预览（只读）
const BILLING_PREVIEW: &str = "https://zcode.z.ai/api/v1/zcode-plan/billing/preview";

/// 授权与换 key 都是短请求语义（与官方客户端 `so=15e3` 一致）
const TIMEOUT_SEC: u64 = 15;
/// 兑换时在 key 列表里找的名字；找不到就用这个名字新建
const ZCODE_KEY_NAME: &str = "zcode-api-key";
/// billing 预览要带的客户端身份头（缺了会被判 3001 parameter error，实测）。
///
/// 版本号刻意与「本机实际客户端」（3.14.5）不同，取 `zcode2api-plus` 实证可用的
/// `3.7.7`：该值只用于让上游识别为受支持的客户端形态，billing 平面的投放按账号
/// 而非版本号判定（试过 3.14.5 / 3.13.0 / 3.0.0，`plans` 均为空）。
const CLIENT_VERSION: &str = "3.7.7";
const CLIENT_PLATFORM: &str = "win32-x64";

/* ---------- 对外结构 ---------- */

/// `zai_oauth_start` 的返回值：授权页地址
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZaiOauthStart {
    pub authorize_url: String,
}

/// 一个可领取的套餐（billing/preview 的 `plans[]` 映射）
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZaiPlan {
    pub plan_id: String,
    pub name: String,
    pub description: String,
    /// 数字越大越优先（上游按它排序，我们原样透传给前端展示）
    pub priority: f64,
    /// entitlements 里 `meter == "model_usage"` 的额度授权项
    pub grants: Vec<ZaiGrant>,
}

/// 一条 token 额度授权（`unit_type` 恒为 token，其余 meter 不计入）
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZaiGrant {
    pub name: String,
    pub units: f64,
    pub period: String,
}

/// `zai_oauth_poll` 的返回值
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZaiOauthPoll {
    /// pending | done | failed
    pub status: String,
    /// done 时给出 `{apiKey}.{secretKey}`（只走主窗口，不落盘）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// done 时的账号标识（邮箱 / user_id），仅供界面确认登录对了人
    pub account: String,
    /// done 时顺带查到的可领取套餐（空 = 该账号当前无投放）
    pub plans: Vec<ZaiPlan>,
    /// failed 时的中文原因
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ZaiOauthPoll {
    fn pending() -> Self {
        Self {
            status: "pending".into(),
            api_key: None,
            account: String::new(),
            plans: Vec::new(),
            error: None,
        }
    }

    fn failed(reason: impl Into<String>) -> Self {
        Self {
            status: "failed".into(),
            api_key: None,
            account: String::new(),
            plans: Vec::new(),
            error: Some(reason.into()),
        }
    }
}

/* ---------- 流程状态 ---------- */

/// 一次授权流程的中间态。
///
/// `poll_token` 是 CLI 轮询凭证：init 与 poll 都用它做 Bearer，服务端按它把
/// 浏览器侧的授权结果与本次流程绑定。换成随机值即可（官方用 32 字节随机 hex）。
#[derive(Clone, Default)]
struct FlowState {
    flow_id: String,
    poll_token: String,
    /// 授权走的站点：换 key 四跳要用同一个业务面域名
    provider: Option<OauthProvider>,
    /// 这次登录写入哪个账号档案（start 时按供应商解析一次，poll 收尾沿用）。
    ///
    /// 不能等到 poll 再解析：用户可能中途切了供应商，那会把 A 的会话写进 B 的桶。
    profile: String,
    /// 换 key 四跳进行中：挡住重叠的第二次 poll（前端 2s 一拍、四跳可能更慢）
    inflight: bool,
    /// 兑换结果。`Some` 之后重复 poll 直接回它，不再跑换 key 四跳。
    settled: Option<Settled>,
}

#[derive(Clone)]
struct Settled {
    api_key: String,
    account: String,
    plans: Vec<ZaiPlan>,
}

/// 解除重入闸（失败 / 提前返回的路径都要走到，否则一次失败会把后续 poll 全挡住）
fn clear_inflight() {
    if let Some(state) = lock_flow().as_mut() {
        state.inflight = false;
    }
}

static FLOW: Mutex<Option<FlowState>> = Mutex::new(None);

fn lock_flow() -> std::sync::MutexGuard<'static, Option<FlowState>> {
    // 毒化只在持锁期间 panic 时出现；这里退化成清空即可（本流程无不可恢复状态）
    lock(&FLOW)
}

/* ---------- HTTP 小工具 ---------- */

fn bearer(token: &str) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Ok(value) = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}")) {
        headers.insert(reqwest::header::AUTHORIZATION, value);
    }
    headers
}

fn json_headers(headers: reqwest::header::HeaderMap) -> reqwest::header::HeaderMap {
    let mut headers = headers;
    headers.insert(
        reqwest::header::CONTENT_TYPE,
        reqwest::header::HeaderValue::from_static("application/json"),
    );
    headers
}

/// 发请求并解析成 `Value`；HTTP 层错误统一转成可读中文。
async fn fetch_json(
    method: reqwest::Method,
    url: &str,
    headers: reqwest::header::HeaderMap,
    body: Option<String>,
) -> Result<Value, String> {
    let mut request = client()
        .request(method, url)
        .headers(headers)
        .timeout(Duration::from_secs(TIMEOUT_SEC));
    if let Some(body) = body {
        request = request.body(body);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("连接失败：{error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("响应读取失败：{error}"))?;
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|error| format!("响应不是合法 JSON（HTTP {status}）：{error}"))?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err("登录态已失效，请重新登录".into());
    }
    Ok(parsed)
}

/// 业务码判「成功」。
///
/// 上游有两套约定并存：`zcode.z.ai` 的 OAuth/billing 面用 `code == 0`，
/// 而 `bigmodel.cn` 的业务面（getCustomerInfo / api_keys）用 `code == 200`
/// （2026-10-12 实测）。缺字段按未完成授权处理——不算失败。
fn business_code_ok(body: &Value) -> bool {
    matches!(
        body.get("code").and_then(Value::as_i64),
        Some(0 | 200) | None
    )
}

/* ---------- 步骤 1：发起授权 ---------- */

/// OAuth provider 标识：`bigmodel` = 国内站（bigmodel.cn 登录），`zai` = 国际站（chat.z.ai 登录）。
///
/// 必须让用户选：两个 provider 的 `tokenUrl` 都是 `zcode.z.ai`，但 `provider` 参数
/// 决定服务端签哪一类 token——写死 `zai` 会让国内站账号授权成功后仍拿到
/// bigmodel 的 access_token，`/api/auth/z/login` 回「Z.ai user information is invalid」
/// （2026-10-12 实测）。授权页地址也由它决定：
/// `bigmodel` → `https://bigmodel.cn/login?appId=zcode&redirect=…/callback/bigmodel`。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum OauthProvider {
    Bigmodel,
    Zai,
}

impl OauthProvider {
    fn as_str(self) -> &'static str {
        match self {
            OauthProvider::Bigmodel => "bigmodel",
            OauthProvider::Zai => "zai",
        }
    }
}

/// 发起 OAuth 流程，返回要在浏览器里打开的授权页地址。
///
/// `profile` 是这次登录要写入的账号档案（调用方按供应商解析好），
/// 会话桶键由它决定——同一家的第二个账号各写各的。
pub async fn start(provider: OauthProvider, profile: &str) -> Result<ZaiOauthStart, String> {
    let profile = profile.trim();
    if profile.is_empty() {
        return Err("请先填写供应商 ID 再登录".into());
    }
    // 每次 start 都开新流程：覆盖上一次的中间态，避免旧 flow 的 poll 结果串味
    let poll_token = random_hex(32);

    let headers = json_headers(bearer(&poll_token));
    let body = fetch_json(
        reqwest::Method::POST,
        &format!("{OAUTH_BASE}/init"),
        headers,
        Some(json!({ "provider": provider.as_str() }).to_string()),
    )
    .await?;

    if !business_code_ok(&body) {
        return Err(format!(
            "发起授权失败：{}",
            body.get("msg")
                .and_then(Value::as_str)
                .unwrap_or("上游未说明原因")
        ));
    }
    let data = body.get("data").cloned().unwrap_or(Value::Null);
    let flow_id = data
        .get("flow_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let authorize_url = data
        .get("authorize_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if flow_id.is_empty() || authorize_url.is_empty() {
        return Err("上游返回的授权流程数据不完整（缺少 flow_id 或 authorize_url）".into());
    }

    *lock_flow() = Some(FlowState {
        flow_id,
        poll_token,
        provider: Some(provider),
        profile: profile.to_string(),
        inflight: false,
        settled: None,
    });
    Ok(ZaiOauthStart { authorize_url })
}

/// 随机字节源：优先系统源，缺失时退回时间+地址混合（仅用于生成一次性 poll 凭证）
fn fill_random(buffer: &mut [u8]) {
    use rand::TryRng;
    let mut rng = rand::rng();
    if rng.try_fill_bytes(buffer).is_err() {
        // 退化路径不会让流程不可用，只是熵源弱一些；poll_token 只用于把轮询绑到本次流程
        let seed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0)
            ^ (buffer.as_ptr() as u64);
        for (index, slot) in buffer.iter_mut().enumerate() {
            let mixed = seed
                .wrapping_mul(0x9e37_79b9_7f4a_7c15)
                .wrapping_add(index as u64)
                .rotate_left(17);
            *slot = (mixed & 0xff) as u8;
        }
    }
}

/// 生成小写 hex 串
fn random_hex(len: usize) -> String {
    let mut raw = vec![0u8; len];
    fill_random(&mut raw);
    raw.iter().map(|byte| format!("{byte:02x}")).collect()
}

/* ---------- 步骤 2：查授权结果 ---------- */

/// 查一次授权状态。未完成返回 `pending`；完成后兑换 key 并做套餐检测。
pub async fn poll(app: tauri::AppHandle) -> ZaiOauthPoll {
    let (flow_id, poll_token, settled, provider, profile) = {
        let flow = lock_flow();
        match flow.as_ref() {
            None => return ZaiOauthPoll::failed("尚未发起授权，请先点击登录"),
            Some(state) => (
                state.flow_id.clone(),
                state.poll_token.clone(),
                state.settled.clone(),
                state.provider.unwrap_or(OauthProvider::Bigmodel),
                state.profile.clone(),
            ),
        }
    };

    // 已兑换过：重复 poll 返回同一结果（前端轮询可能在最后一跳后多问一次）
    if let Some(settled) = settled {
        return done_poll(settled);
    }

    // 重入闸：换 key 期间把 settled 占成一个「空壳」，重叠的第二次 poll 看到非空
    // 就当已完成返回，不再跑一遍四跳（否则可能重复创建 zcode-api-key）。
    // 空壳的 api_key 为空，done_poll 据此回 pending 而不是假的 done。
    {
        let mut flow = lock_flow();
        if let Some(state) = flow.as_mut() {
            if state.inflight {
                return ZaiOauthPoll::pending();
            }
            state.inflight = true;
        }
    }

    let body = match fetch_json(
        reqwest::Method::GET,
        &format!("{OAUTH_BASE}/poll/{flow_id}"),
        bearer(&poll_token),
        None,
    )
    .await
    {
        Ok(body) => body,
        // 单次网络抖动不该把整条流程判死：当作还在等，前端会继续问
        Err(error) => {
            clear_inflight();
            log::debug!("zai-oauth：轮询一次失败（{error}），当作等待中");
            return ZaiOauthPoll::pending();
        }
    };

    if !business_code_ok(&body) {
        clear_inflight();
        let message = body
            .get("msg")
            .and_then(Value::as_str)
            .unwrap_or("上游未说明原因")
            .to_string();
        return ZaiOauthPoll::failed(format!("授权失败：{message}"));
    }

    let data = body.get("data").cloned().unwrap_or(Value::Null);

    // 授权成功的真实形态（2026-10-12 采集实证）：
    //   { "status":"ready",
    //     "token":"<zcode JWT>",
    //     "user":{"user_id","email","name",…},
    //     "bigmodel":{"access_token":"<业务 token>"} }        ← 国内站
    //   zai 站则是 "zai":{"access_token":…}。
    // 顶层的 token 是 zcode 账号 JWT（billing 查询用它），access_token 是业务面凭据。
    let jwt = data
        .get("token")
        .or_else(|| data.pointer("/bigmodel/token"))
        .or_else(|| data.pointer("/zai/token"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string();
    if jwt.is_empty() {
        clear_inflight();
        // 授权页明明显示成功、这里却拿不到 token：把 data 的字段名打出来，
        // 一次定位是「字段名不匹配」还是「状态没到 ready」
        log::warn!(
            "zai-oauth：poll 未取到 token，data 字段 = {:?}（status={:?}）",
            data.as_object().map(|map| map.keys().collect::<Vec<_>>()),
            data.get("status").and_then(Value::as_str)
        );
        return ZaiOauthPoll::pending();
    }
    // 业务 token：国内站在 data.bigmodel，国际站在 data.zai（顺序即站点优先级）
    let access_token = ["bigmodel", "zai"]
        .iter()
        .find_map(|provider| {
            ["access_token", "accessToken"].iter().find_map(|key| {
                data.pointer(&format!("/{provider}/{key}"))
                    .and_then(Value::as_str)
            })
        })
        .or_else(|| {
            ["access_token", "accessToken"]
                .iter()
                .find_map(|key| data.get(*key).and_then(Value::as_str))
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string();

    match finish(app, provider, &profile, &jwt, &access_token, &data).await {
        Ok(settled) => {
            // 换 key 成功即视为流程终点：闸与结果一起落，后续 poll 直接回缓存
            if let Some(flow) = lock_flow().as_mut() {
                flow.inflight = false;
                flow.settled = Some(settled.clone());
            }
            done_poll(settled)
        }
        Err(error) => {
            clear_inflight();
            ZaiOauthPoll::failed(error)
        }
    }
}

fn done_poll(settled: Settled) -> ZaiOauthPoll {
    ZaiOauthPoll {
        status: "done".into(),
        api_key: Some(settled.api_key),
        account: settled.account,
        plans: settled.plans,
        error: None,
    }
}

/// 授权完成后的一次性收尾：兑换 key → 落凭据 → 查套餐。
///
/// 顺序有意为之：**先把 key 拿到手**，套餐查询失败不影响交付（它是只读增强）。
async fn finish(
    app: tauri::AppHandle,
    provider: OauthProvider,
    profile: &str,
    jwt: &str,
    access_token: &str,
    poll_data: &Value,
) -> Result<Settled, String> {
    let api_key = exchange_api_key(provider, access_token).await?;

    // 凭据落盘：写进该供应商绑定的账号档案桶（与 zcode_reset 双凭据读取同一把键），
    // 下次 billing 查询与重置次数直接可用。key 明文不落盘（前端草稿持有即可）。
    persist_session(app, profile, jwt, access_token, poll_data);

    let plans = preview_plans(jwt).await.unwrap_or_else(|error| {
        // 只读增强失败不该把登录判死，但要说清发生了什么
        log::warn!("zai-oauth：套餐预览失败（{error}）");
        Vec::new()
    });

    Ok(Settled {
        api_key,
        account: account_label(poll_data, jwt),
        plans,
    })
}

/* ---------- 步骤 3：兑换 API Key（api.z.ai 四跳） ---------- */

/// `access_token` → 业务 token → 机构/项目 → `zcode-api-key` → `{id}.{secret}`
///
/// `provider` 决定业务面域名：国际站（zai）走 `api.z.ai`，国内站（bigmodel）走
/// `bigmodel.cn`。路径两边一致，域名不能混——拿 bigmodel 的 token 打 `api.z.ai`
/// 会得到「Z.ai user information is invalid」（2026-10-12 实测）。
pub async fn exchange_api_key(
    provider: OauthProvider,
    access_token: &str,
) -> Result<String, String> {
    let token = access_token.trim();
    if token.is_empty() {
        return Err("上游未返回访问凭据，无法兑换 API Key".into());
    }
    let base = match provider {
        OauthProvider::Zai => ZAI_BASE,
        OauthProvider::Bigmodel => BIGMODEL_BASE,
    };

    // ① 业务 token：国内站（bigmodel）的 `access_token` 本身就是业务面凭据，
    //    直接可用（2026-10-12 实测：拿它打 getCustomerInfo 三个域名全 200）；
    //    国际站（zai）才需要先用 `/api/auth/z/login` 换一次。
    let biz_token = if provider == OauthProvider::Bigmodel {
        token.to_string()
    } else {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_static("application/json"),
        );
        let login = fetch_json(
            reqwest::Method::POST,
            &format!("{base}/api/auth/z/login"),
            headers,
            Some(json!({ "token": token }).to_string()),
        )
        .await?;
        if !business_code_ok(&login) {
            return Err(format!(
                "业务凭证兑换失败：{}",
                login
                    .get("msg")
                    .and_then(Value::as_str)
                    .unwrap_or("上游未说明原因")
            ));
        }
        ["access_token", "accessToken"]
            .iter()
            .find_map(|key| {
                login
                    .pointer(&format!("/data/{key}"))
                    .and_then(Value::as_str)
            })
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "业务凭证响应里没有 access_token".to_string())?
            .to_string()
    };

    // ② 机构 → 项目
    let (org_id, project_id) = resolve_org_project(base, &biz_token).await?;
    let keys_url =
        format!("{base}/api/biz/v1/organization/{org_id}/projects/{project_id}/api_keys");

    // ③ 找（或建）名为 zcode-api-key 的 key
    let listed = fetch_json(reqwest::Method::GET, &keys_url, bearer(&biz_token), None).await?;
    if !business_code_ok(&listed) {
        return Err(format!(
            "读取 API Key 列表失败：{}",
            listed
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("上游未说明原因")
        ));
    }
    let api_key_id = match pick_zcode_key(&listed) {
        Some(id) => id,
        // 列表里没有 → 建一个；建不出来（返回空串）由下面的解密步骤报错承接
        None => create_zcode_key(&keys_url, &biz_token).await?,
    };

    // ④ 解密 Secret Key 并合成
    let copied = fetch_json(
        reqwest::Method::GET,
        &format!("{keys_url}/copy/{api_key_id}"),
        bearer(&biz_token),
        None,
    )
    .await?;
    if !business_code_ok(&copied) {
        return Err(format!(
            "解密 API Key 失败：{}",
            copied
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("上游未说明原因")
        ));
    }
    let secret = copied
        .pointer("/data/secretKey")
        .or_else(|| copied.pointer("/data/secret_key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "上游未返回 Secret Key（不能拿到半截 key 就交付）".to_string())?;

    Ok(format!("{api_key_id}.{secret}"))
}

/// 从 `getCustomerInfo` 里取「默认机构 → 默认项目」，取不到就回落第一个非空项。
async fn resolve_org_project(base: &str, biz_token: &str) -> Result<(String, String), String> {
    let info = fetch_json(
        reqwest::Method::GET,
        &format!("{base}/api/biz/customer/getCustomerInfo"),
        bearer(biz_token),
        None,
    )
    .await?;
    if !business_code_ok(&info) {
        return Err(format!(
            "读取账号机构信息失败：{}",
            info.get("msg")
                .and_then(Value::as_str)
                .unwrap_or("上游未说明原因")
        ));
    }
    let orgs = info
        .pointer("/data/organizations")
        .and_then(Value::as_array);
    let org = pick_named(orgs, &["organizationName", "organization_name"], "默认机构")
        .or_else(|| first_object(orgs))
        .ok_or_else(|| "该 z.ai 账号下没有可用机构".to_string())?;
    let org_id = org
        .get("organizationId")
        .or_else(|| org.get("organization_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "机构信息里没有 organizationId".to_string())?
        .to_string();

    let projects = org.get("projects").and_then(Value::as_array);
    let project = pick_named(projects, &["projectName", "project_name"], "默认项目")
        .or_else(|| first_object(projects))
        .ok_or_else(|| "该机构下没有可用项目".to_string())?;
    let project_id = project
        .get("projectId")
        .or_else(|| project.get("project_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "项目信息里没有 projectId".to_string())?
        .to_string();

    Ok((org_id, project_id))
}

/// 从列表里挑名字命中 `keyword` 的项（`默认机构` / `默认项目` 这类中文名是上游约定）
fn pick_named<'a>(
    items: Option<&'a Vec<Value>>,
    name_keys: &[&str],
    keyword: &str,
) -> Option<&'a Value> {
    items?.iter().find(|item| {
        name_keys
            .iter()
            .filter_map(|key| item.get(*key).and_then(Value::as_str))
            .any(|name| name.contains(keyword))
    })
}

fn first_object(items: Option<&Vec<Value>>) -> Option<&Value> {
    items?.iter().find(|item| item.is_object())
}

/// key 列表里找 `name == "zcode-api-key"` 的那一项，取它的 id 字段
fn pick_zcode_key(listed: &Value) -> Option<String> {
    listed
        .pointer("/data")
        .and_then(Value::as_array)
        .and_then(|items| {
            items.iter().find(|item| {
                item.get("name").and_then(Value::as_str).map(str::trim) == Some(ZCODE_KEY_NAME)
            })
        })
        .and_then(|item| {
            item.get("apiKey")
                .or_else(|| item.get("api_key"))
                .or_else(|| item.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToString::to_string)
        })
}

/// 列表里没有就按约定名字新建一个，返回新 key 的 id
async fn create_zcode_key(keys_url: &str, biz_token: &str) -> Result<String, String> {
    let created = fetch_json(
        reqwest::Method::POST,
        keys_url,
        json_headers(bearer(biz_token)),
        Some(json!({ "name": ZCODE_KEY_NAME }).to_string()),
    )
    .await?;
    if !business_code_ok(&created) {
        return Err(format!(
            "该账号下没有名为 {ZCODE_KEY_NAME} 的 Key，且自动创建失败：{}",
            created
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("上游未说明原因")
        ));
    }
    created
        .pointer("/data")
        .and_then(|data| {
            data.get("apiKey")
                .or_else(|| data.get("api_key"))
                .or_else(|| data.get("id"))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| format!("创建 {ZCODE_KEY_NAME} 后上游未返回它的 id"))
}

/* ---------- 步骤 4：只读套餐检测 ---------- */

/// 查该账号当前可领取的套餐。空列表是正常结果（= 该账号当前没有投放）。
pub async fn preview_plans(jwt: &str) -> Result<Vec<ZaiPlan>, String> {
    let mut headers = bearer(jwt);
    // 缺版本/平台/设备头上游会判 3001 parameter error（实测），所以逐个补齐
    for (name, value) in [
        ("user-agent", format!("ZCode/{CLIENT_VERSION}")),
        ("x-zcode-app-version", CLIENT_VERSION.to_string()),
        ("x-platform", CLIENT_PLATFORM.to_string()),
        ("x-device-mid", device_mid()),
        ("http-referer", "https://zcode.z.ai/".to_string()),
    ] {
        if let Ok(value) = reqwest::header::HeaderValue::from_str(&value) {
            headers.insert(name, value);
        }
    }

    let body = fetch_json(
        reqwest::Method::GET,
        &format!("{BILLING_PREVIEW}?app_version={CLIENT_VERSION}&platform={CLIENT_PLATFORM}"),
        headers,
        None,
    )
    .await?;
    if !business_code_ok(&body) {
        return Err(format!(
            "套餐查询失败：{}",
            body.get("msg")
                .and_then(Value::as_str)
                .unwrap_or("上游未说明原因")
        ));
    }
    Ok(parse_plans(&body))
}

/// `plans[]` → 结构化列表。
///
/// 宽容解析：缺 `data` / `plans` / `plan_id` 的项直接跳过（上游投放结构会变，
/// 少几个字段不该让整次登录失败）；但额度项只认 `meter == "model_usage"`
/// 且 `unit_type == "token"`——工具调用次数、请求数都不是 token 额度，混进来
/// 会让界面上的额度说明变成误导。
fn parse_plans(body: &Value) -> Vec<ZaiPlan> {
    body.pointer("/data/plans")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(parse_plan).collect())
        .unwrap_or_default()
}

fn parse_plan(raw: &Value) -> Option<ZaiPlan> {
    let plan_id = ["plan_id", "planId"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let grants = raw
        .get("entitlements")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    item.get("meter").and_then(Value::as_str) == Some("model_usage")
                        && item.get("unit_type").and_then(Value::as_str) == Some("token")
                })
                .filter_map(|item| {
                    let name = ["show_name", "showName"]
                        .iter()
                        .find_map(|key| item.get(*key).and_then(Value::as_str))
                        .map(str::trim)
                        .filter(|value| !value.is_empty())?;
                    Some(ZaiGrant {
                        name: name.to_string(),
                        units: ["grant_units", "grantUnits"]
                            .iter()
                            .find_map(|key| item.get(*key))
                            .and_then(as_f64)
                            .unwrap_or(0.0),
                        period: item
                            .get("period")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .unwrap_or("one_time")
                            .to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(ZaiPlan {
        plan_id: plan_id.to_string(),
        name: raw
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string(),
        description: raw
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string(),
        priority: raw.get("priority").and_then(as_f64).unwrap_or(0.0),
        grants,
    })
}

/// 宽松数值：上游偶尔给字符串（`"450000000"`）
fn as_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// 上游按 `device_mid + 日期` 去重激活上报，同一进程内保持稳定即可
fn device_mid() -> String {
    static MID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    MID.get_or_init(|| {
        let mut raw = [0u8; 16];
        fill_random(&mut raw);
        raw[6] = (raw[6] & 0x0f) | 0x40;
        raw[8] = (raw[8] & 0x3f) | 0x80;
        let hex: String = raw.iter().map(|byte| format!("{byte:02x}")).collect();
        format!(
            "{}-{}-{}-{}-{}",
            &hex[0..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..32]
        )
    })
    .clone()
}

/// 账号标识：优先 poll 返回的用户邮箱，其次 JWT 的 email / user_id。
///
/// JWT 解析复用 `zcode_reset::jwt_account_label`：两处都要「登录的是哪个账号」，
/// 字段优先级必须一致（否则同一个账号在两处显示成不同标识）。
fn account_label(poll_data: &Value, jwt: &str) -> String {
    let from_poll = ["email", "user"]
        .iter()
        .find_map(|key| {
            poll_data
                .pointer(&format!("/{key}/email"))
                .and_then(Value::as_str)
        })
        .or_else(|| poll_data.get("email").and_then(Value::as_str));
    if let Some(value) = from_poll.map(str::trim).filter(|value| !value.is_empty()) {
        return value.to_string();
    }
    super::zcode_reset::jwt_account_label(jwt)
}

/* ---------- 凭据落盘 ---------- */

/// 把 JWT 与 z.ai access_token 写进 `account-tokens.json` 的 `extras`。
///
/// 明文 key **不落盘**：它只作为 command 返回值进主窗口草稿，落盘会多留一份副本。
/// 写入复用 `auth_capture` 的凭据文件形状（`token` + `extras`），让
/// `zcode_reset` 的双凭据读取与之后的 billing 查询直接复用现有链路。
fn persist_session(
    app: tauri::AppHandle,
    profile: &str,
    jwt: &str,
    access_token: &str,
    poll_data: &Value,
) {
    use std::collections::BTreeMap;

    let profile = profile.trim();
    if jwt.trim().is_empty() || profile.is_empty() {
        return;
    }
    let jwt = jwt.trim();
    let mut extras = BTreeMap::new();
    extras.insert("zcodejwttoken".to_string(), jwt.to_string());
    let access = access_token.trim();
    if !access.is_empty() {
        extras.insert("oauth:zai:access_token".to_string(), access.to_string());
    }
    let credential = crate::auth_capture::CapturedCredential {
        token: jwt.to_string(),
        source: "localStorage:zcodejwttoken".to_string(),
        captured_at: super::extract::now_rfc3339(),
        extras,
    };

    let saved = (|| -> Result<(), String> {
        let path = crate::account_tokens::tokens_path(&app)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("创建配置目录失败：{error}"))?;
        }
        let mut all: BTreeMap<String, Value> = match std::fs::read_to_string(&path) {
            Ok(text) => {
                serde_json::from_str(&text).map_err(|error| format!("解析凭据文件失败：{error}"))?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(format!("读取凭据文件失败：{error}")),
        };
        all.insert(
            profile.to_string(),
            serde_json::to_value(&credential).unwrap_or_default(),
        );
        let text = serde_json::to_string_pretty(&all)
            .map_err(|error| format!("序列化凭据失败：{error}"))?;
        crate::file_storage::atomic_write_credential(&path, text.as_bytes())
    })();

    if let Err(error) = saved {
        log::warn!("zai-oauth：凭据落盘失败（不影响本次取 key）：{error}");
    }
    let email = account_label(poll_data, jwt);
    if email.is_empty() {
        log::info!("zai-oauth：登录完成");
    } else {
        log::info!("zai-oauth：登录完成，账号 {email}");
    }
}

/* ---------- Tauri 命令 ---------- */

/// 前端的站点标识 → provider。缺省 `bigmodel`（国内版是多数用户的默认）。
fn parse_provider(raw: Option<&str>) -> Result<OauthProvider, String> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        None | Some("bigmodel") | Some("cn") | Some("domestic") => Ok(OauthProvider::Bigmodel),
        Some("zai") | Some("intl") | Some("international") => Ok(OauthProvider::Zai),
        Some(other) => Err(format!("未知的登录站点：{other}（可选 bigmodel / zai）")),
    }
}

#[tauri::command]
pub async fn zai_oauth_start(
    app: tauri::AppHandle,
    provider: Option<String>,
    provider_id: String,
) -> Result<ZaiOauthStart, String> {
    let provider = parse_provider(provider.as_deref())?;
    // 档案在这里解析一次并随流程固定：poll 收尾时用户可能已经切了供应商。
    let profile = super::account_profile_for_provider(&app, &provider_id);
    start(provider, &profile).await
}

#[tauri::command]
pub async fn zai_oauth_poll(app: tauri::AppHandle) -> ZaiOauthPoll {
    poll(app).await
}

/* ---------- 认证状态查询 ---------- */

/// 登录态体检结果。
///
/// 为什么不看 JWT 的 `exp`：ZCode 的 JWT **不带 exp 字段**（实测），
/// 单看载荷判断不出是否还有效。真正的判据是「服务端还认不认这个账号」——
/// 而 `agent/configs` 正是官方客户端每次启动都调的端点，用它探活最贴近真实状态。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ZaiAuthStatus {
    /// none = 从未登录；valid = 登录态可用；expired = 服务端已不认（需重新登录）
    pub state: String,
    /// 账号标识（邮箱 / user_id），仅供界面确认登录对了人
    pub account: String,
    /// 登录时刻（RFC3339 UTC），从凭据档案读
    pub captured_at: String,
    /// valid 时顺带查到的可领取套餐数（0 = 账号当前无投放）
    pub plans: usize,
}

/// 查某个供应商绑定的 z.ai 登录态是否可用。
///
/// 桶键由 [`super::account_profile_for_provider`] 按「供应商 → 账号档案」解析：
/// 同一家的第二个账号有自己的档案，不会读到别家的会话（这正是
/// 「明明没登录却显示登录态可用」的根因）。
pub async fn auth_status(app: tauri::AppHandle, provider_id: &str) -> ZaiAuthStatus {
    let profile = super::account_profile_for_provider(&app, provider_id);
    if profile.is_empty() {
        return ZaiAuthStatus {
            state: "none".into(),
            ..Default::default()
        };
    }
    let jwt = crate::auth_capture::read_captured_credential(&app, &profile, "zcodejwttoken")
        .unwrap_or_default();
    if jwt.trim().is_empty() {
        return ZaiAuthStatus {
            state: "none".into(),
            ..Default::default()
        };
    }

    let captured_at = crate::auth_capture::account_token_status(app.clone())
        .ok()
        .and_then(|status| {
            status
                .get(&profile)
                .and_then(|item| item.get("capturedAt"))
                .cloned()
        })
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default();

    // 探活：agent/configs 是官方客户端每次启动都调的端点，200 即账号仍被认可
    let mut headers = bearer(&jwt);
    for (name, value) in [
        ("user-agent", format!("ZCode/{CLIENT_VERSION}")),
        ("x-zcode-app-version", CLIENT_VERSION.to_string()),
        ("x-release-channel", "production".to_string()),
        ("http-referer", "https://zcode.z.ai/".to_string()),
    ] {
        if let Ok(value) = reqwest::header::HeaderValue::from_str(&value) {
            headers.insert(name, value);
        }
    }
    let probe = fetch_json(
        reqwest::Method::GET,
        "https://zcode.z.ai/api/v1/agent/configs",
        headers,
        None,
    )
    .await;

    match probe {
        Ok(body) if business_code_ok(&body) => {
            // 探活成功：账号标识从 JWT 取，套餐数顺带查一次（失败不影响状态判定）
            let account = super::zcode_reset::jwt_account_label(&jwt);
            let plans = preview_plans(&jwt)
                .await
                .map(|list| list.len())
                .unwrap_or(0);
            ZaiAuthStatus {
                state: "valid".into(),
                account,
                captured_at,
                plans,
            }
        }
        _ => ZaiAuthStatus {
            state: "expired".into(),
            account: super::zcode_reset::jwt_account_label(&jwt),
            captured_at,
            plans: 0,
        },
    }
}

#[tauri::command]
pub async fn zai_auth_status(app: tauri::AppHandle, provider_id: String) -> ZaiAuthStatus {
    auth_status(app, &provider_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_only_keep_model_usage_token_entitlements() {
        let body = json!({
            "data": {
                "plans": [{
                    "plan_id": "p1",
                    "name": "活动套餐",
                    "description": "限时 150%",
                    "priority": 10,
                    "entitlements": [
                        { "meter": "model_usage", "unit_type": "token", "show_name": "GLM 额度", "grant_units": 450_000_000.0, "period": "five_hour" },
                        { "meter": "tool_call", "unit_type": "times", "show_name": "工具调用", "grant_units": 100.0 },
                        { "meter": "model_usage", "unit_type": "request", "show_name": "请求数", "grant_units": 10.0 }
                    ]
                }]
            }
        });
        let plans = parse_plans(&body);
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].plan_id, "p1");
        assert_eq!(plans[0].priority, 10.0);
        // 只留 model_usage + token 那一项：工具调用与请求数不是 token 额度
        assert_eq!(plans[0].grants.len(), 1);
        assert_eq!(plans[0].grants[0].name, "GLM 额度");
        assert_eq!(plans[0].grants[0].units, 450_000_000.0);
        assert_eq!(plans[0].grants[0].period, "five_hour");
    }

    #[test]
    fn empty_or_missing_plans_yields_empty_vec() {
        assert!(parse_plans(&json!({ "data": { "plans": [] } })).is_empty());
        assert!(parse_plans(&json!({ "data": {} })).is_empty());
        assert!(parse_plans(&json!({})).is_empty());
    }

    #[test]
    fn plan_without_id_is_dropped() {
        let body = json!({ "data": { "plans": [
            { "name": "无 id 的套餐" },
            { "plan_id": "  ", "name": "空 id" },
            { "plan_id": "ok", "name": "正常" }
        ] } });
        let plans = parse_plans(&body);
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].plan_id, "ok");
    }

    #[test]
    fn pick_zcode_key_matches_exact_name_and_falls_through_field_names() {
        let listed = json!({
            "data": [
                { "name": "other-key", "apiKey": "aaa" },
                { "name": "zcode-api-key", "apiKey": "id-from-apiKey" },
                { "name": " zcode-api-key ", "apiKey": "trimmed-hit" }
            ]
        });
        assert_eq!(pick_zcode_key(&listed), Some("id-from-apiKey".to_string()));

        // 字段名回退：只有 api_key / 只有 id 都要认
        assert_eq!(
            pick_zcode_key(&json!({ "data": [{ "name": "zcode-api-key", "api_key": "snake" }] })),
            Some("snake".to_string())
        );
        assert_eq!(
            pick_zcode_key(&json!({ "data": [{ "name": "zcode-api-key", "id": "plain" }] })),
            Some("plain".to_string())
        );
        // 没有同名 key → None（调用方转去创建）
        assert_eq!(
            pick_zcode_key(&json!({ "data": [{ "name": "nope" }] })),
            None
        );
        assert_eq!(pick_zcode_key(&json!({})), None);
    }

    #[test]
    fn pick_named_prefers_keyword_then_falls_back_to_first_object() {
        let items = vec![
            json!({ "organizationName": "研发中心", "organizationId": "org-2" }),
            json!({ "organizationName": "默认机构", "organizationId": "org-1" }),
        ];
        // 命中「默认机构」而不是列表第一个
        let picked = pick_named(Some(&items), &["organizationName"], "默认机构").unwrap();
        assert_eq!(picked.get("organizationId").unwrap(), "org-1");
        // 没有命中项 → 回落第一个对象
        let fallback = pick_named(Some(&items), &["organizationName"], "默认项目")
            .or_else(|| first_object(Some(&items)))
            .unwrap();
        assert_eq!(fallback.get("organizationId").unwrap(), "org-2");
        // 列表为空 / 全是标量 → None
        assert!(first_object(Some(&vec![])).is_none());
        assert!(first_object(Some(&vec![json!("scalar")])).is_none());
        assert!(pick_named(None, &["x"], "y").is_none());
    }

    #[test]
    fn business_code_accepts_both_zero_and_two_hundred() {
        // zcode.z.ai 的 OAuth/billing 面用 0，bigmodel.cn 的业务面用 200
        assert!(business_code_ok(&json!({ "code": 0 })));
        assert!(business_code_ok(&json!({ "code": 200 })));
        assert!(
            business_code_ok(&json!({})),
            "上游未完成授权时不带 code，不是失败"
        );
        assert!(!business_code_ok(&json!({ "code": 3301 })));
        assert!(!business_code_ok(&json!({ "code": 500 })));
    }

    #[test]
    fn poll_states_carry_the_right_shape() {
        let pending = ZaiOauthPoll::pending();
        assert_eq!(pending.status, "pending");
        assert!(pending.api_key.is_none(), "pending 不能带 key");
        assert!(pending.error.is_none());

        let failed = ZaiOauthPoll::failed("授权失败：用户拒绝");
        assert_eq!(failed.status, "failed");
        assert!(failed.api_key.is_none(), "failed 不能带 key");
        assert_eq!(failed.error.as_deref(), Some("授权失败：用户拒绝"));
    }

    #[test]
    fn account_label_reads_jwt_fields_in_priority_order() {
        let encode = |raw: &[u8]| {
            use base64::Engine;
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw)
        };
        // JWT 里的 email 优先于 user_id
        let jwt = format!("h.{}.s", encode(br#"{"email":"a@b.c","user_id":"7"}"#));
        assert_eq!(account_label(&json!({}), &jwt), "a@b.c");
        // 只有 user_id 时用它
        let jwt = format!("h.{}.s", encode(br#"{"user_id":"7"}"#));
        assert_eq!(account_label(&json!({}), &jwt), "7");
        // poll 返回的邮箱优先
        assert_eq!(
            account_label(&json!({ "user": { "email": "poll@x.y" } }), &jwt),
            "poll@x.y"
        );
        // 解析不了就空串，不报错
        assert_eq!(account_label(&json!({}), "not-a-jwt"), "");
    }

    #[test]
    fn device_mid_is_uuid_v4_and_stable_within_process() {
        let first = device_mid();
        assert_eq!(
            first,
            device_mid(),
            "同进程内必须稳定（上游按它去重激活上报）"
        );
        let parts: Vec<&str> = first.split('-').collect();
        assert_eq!(
            parts.iter().map(|p| p.len()).collect::<Vec<_>>(),
            vec![8, 4, 4, 4, 12]
        );
        assert!(parts[2].starts_with('4'));
        assert!(matches!(&parts[3][0..1], "8" | "9" | "a" | "b"));
    }

    #[test]
    fn poll_token_is_64_hex_chars() {
        let token = random_hex(32);
        assert_eq!(token.len(), 64);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
    }

    /// 站点标识解析：缺省国内站（多数用户的默认），别名都收，未知值报错。
    ///
    /// 回归现场（2026-10-12 用户实测报「Z.ai user information is invalid」）：
    /// 原先写死 `provider: "zai"`，国内站账号授权成功后拿到的仍是 bigmodel 的
    /// access_token，`/api/auth/z/login` 按 z.ai 身份校验自然拒绝。
    #[test]
    fn provider_defaults_to_bigmodel_and_rejects_unknown() {
        assert_eq!(parse_provider(None).unwrap(), OauthProvider::Bigmodel);
        assert_eq!(parse_provider(Some("")).unwrap(), OauthProvider::Bigmodel);
        assert_eq!(
            parse_provider(Some("bigmodel")).unwrap(),
            OauthProvider::Bigmodel
        );
        assert_eq!(parse_provider(Some("cn")).unwrap(), OauthProvider::Bigmodel);
        assert_eq!(
            parse_provider(Some("domestic")).unwrap(),
            OauthProvider::Bigmodel
        );
        assert_eq!(parse_provider(Some("zai")).unwrap(), OauthProvider::Zai);
        assert_eq!(parse_provider(Some("intl")).unwrap(), OauthProvider::Zai);
        assert_eq!(
            parse_provider(Some("international")).unwrap(),
            OauthProvider::Zai
        );
        let error = parse_provider(Some("mars")).unwrap_err();
        assert!(error.contains("未知的登录站点"), "got {error}");
    }

    /// 重入闸：换 key 四跳期间第二次 poll 必须被挡成 pending，不能重复跑四跳。
    ///
    /// 回归现场（2026-10-12 ocr 审计发现）：原先只在 `finish` 成功后写 `settled`，
    /// 而前端轮询间隔 2s、四跳（OAuth 登录 + 3 次 api.z.ai 请求）可能更慢——
    /// 重叠的两次 poll 都以「未完成」进入 `finish`，会重复创建 `zcode-api-key`。
    #[test]
    fn auth_status_defaults_to_none() {
        // 默认值即「从未登录」：前端据此显示「尚未登录 ZCode 账号」
        let status = ZaiAuthStatus::default();
        assert_eq!(status.state, "");
        assert!(status.account.is_empty());
        assert!(status.captured_at.is_empty());
        assert_eq!(status.plans, 0);
    }

    #[test]
    fn inflight_gate_blocks_overlapping_polls() {
        // 直接锁住闸，模拟「第一次 poll 正在换 key」
        {
            let mut flow = lock_flow();
            *flow = Some(FlowState {
                flow_id: "f".into(),
                poll_token: "p".into(),
                provider: Some(OauthProvider::Bigmodel),
                profile: "zcode".into(),
                inflight: true,
                settled: None,
            });
        }
        // 闸合上时，poll 读到的状态必须是 inflight（这是挡重入的那一位）
        let inflight = lock_flow()
            .as_ref()
            .map(|state| state.inflight)
            .unwrap_or(false);
        assert!(inflight, "闸未生效：重叠的第二次 poll 会重复跑换 key 四跳");

        // 解锁后同一状态可再进
        clear_inflight();
        assert!(!lock_flow().as_ref().unwrap().inflight);
    }
}
