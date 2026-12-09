//! 查询器实现。
//!
//! 真代码适配器只留给点路径候选表**表达不了**的响应形状：
//! - 智谱：`limits` 是靠 `type` 字段判别的数组；
//! - MiniMax：`model_remains[]` 要按 `model_name` 挑元素、剩余百分比要反转为已用、
//!   窗口还带 `current_*_status` 状态门控。
//! 其余供应商走声明式路径——`newapi-balance` 也只是「一份填好的声明式请求」，
//! 不是第二段解析代码。

use std::collections::BTreeMap;

use base64::Engine;
use serde_json::Value;

use super::extract::{as_number, timestamp_to_rfc3339};
use super::{HttpRequestSpec, MetricSpec, PathSpec, QuotaMetric, QuotaSnapshot, QuotaSource};

/// 智谱 GLM Coding Plan（limits 数组需按 `type` 判别，走代码适配器）
pub const PRESET_ZHIPU: &str = "zhipu-coding-plan";
/// MiniMax Coding Plan（model_remains 数组按 model_name 挑档 + 剩余百分比反转）
pub const PRESET_MINIMAX: &str = "minimax-coding-plan";
/// 阶跃星辰 StepFun（控制台登录态查 Step Plan 订阅额度 + API Key 查账户余额）
pub const PRESET_STEP: &str = "step-plan";
/// StepFun 国际站（api.stepfun.ai）：与 [`PRESET_STEP`] 是同一套适配器，
/// 只有站点域名与 appid 不同。
///
/// **为什么拆成两个 preset 而不是留一个 `international` 开关**：一个源只能有
/// 一条配置（`sources` 按 providerId 索引），而国内站与国际站要的域名、appid、
/// 控制台域名全都不同；更关键的是默认提取脚本要按站点写死真实接口地址
/// （用户看得见也能改），脚本是**单字段**，一个开关切不出两份脚本。
/// 两站仍共用同一把登录会话（见 `builtin_account_profile`）。
pub const PRESET_STEP_INTL: &str = "step-plan-intl";
/// New API / one-api 中转站：预填的声明式请求
pub const PRESET_NEWAPI: &str = "newapi-balance";
/// **已废弃**：New API 的「账号密码登录」曾拆成独立预设，后按「预设 ×
/// 凭据正交」原则合并回 [`PRESET_NEWAPI`]——凭据区选「账号密码登录」
/// （`authFlow` 字段）即等价形态。
///
/// 常量保留只为**读入存量配置**：`load_sources` 会把它迁移成
/// `newapi-balance` + `authFlow`（幂等，落盘一次），迁移后磁盘上不再出现。
/// 解析（`resolve_request`）与默认脚本仍认识它，防止用户在迁移落盘前重启。
pub const PRESET_NEWAPI_ACCOUNT: &str = "newapi-account";
/// 完全自定义的声明式请求
pub const PRESET_GENERIC: &str = "generic-http";

/// 是不是 StepFun 两个站点 preset 之一（国内 / 国际）。
///
/// 分发、档案映射、站点反推都要同时认这两个值，各写一遍 `==` 判断必然漏。
pub fn is_step_preset(preset: &str) -> bool {
    preset == PRESET_STEP || preset == PRESET_STEP_INTL
}

/// StepFun preset → 是否国际站。站点**只由 preset 决定**，不再读
/// `source.international`——那个字段现在是 preset 的派生缓存（见 `query`）。
pub fn step_international(preset: &str) -> bool {
    preset == PRESET_STEP_INTL
}

/// 解析查询请求：预置模板填好一份，自定义原样透传。
pub fn resolve_request(source: &QuotaSource) -> HttpRequestSpec {
    match source.preset.as_str() {
        // 账号密码版预设（PRESET_NEWAPI_ACCOUNT）已合并进 newapi-balance
        // （凭据区「账号密码登录」选项），迁移期两边必须同走 newapi_request——
        // 漏一边就是「未配置查询地址」
        PRESET_NEWAPI | PRESET_NEWAPI_ACCOUNT => newapi_request(source),
        _ => source.request.clone(),
    }
}

/// New API 的余额查询：quota 字段以 500000 为 1 美元为单位。
fn newapi_request(source: &QuotaSource) -> HttpRequestSpec {
    let scale = Some(0.000002);
    // New-Api-User 只在用户填了 userId 时才带上：填了空值会发出 `New-Api-User: `
    // 这种半截请求头，部分网关会直接判非法。
    //
    // **登录器（authFlow）启用时总是带上**：值由登录器从登录响应提取
    // （`data.id`），不依赖用户手填。手填 token 仍是「填了才带」——存量配置
    // 里 `userId` 是用户抓 token 时一并抄的，不能替他决定。
    // 判定看 authFlow 而不是 preset：预设只管查哪个接口，凭据形态归凭据区。
    let uses_auth_flow = !source.auth_flow.trim().is_empty();
    // 会话进 Cookie 头还是 Authorization，由登录器预设的**注入形态**决定——
    // 不能见 authFlow 非空就改 Cookie：`account-password-bearer` 产的是裸
    // token，塞进 `Cookie: <token>` 不是合法 cookie 对且 Authorization 被关，
    // 请求无凭据 401。只有 Cookie 型（newapi-encrypted / newapi-plain）才改。
    // （Header 型注入目前没有内置预设用到，遇到时再加第三分支。）
    let cookie_session = uses_auth_flow
        && super::auth_presets::flow(source.auth_flow.trim())
            .map(|flow| flow.session_inject == super::auth_flow::SessionInject::Cookie)
            .unwrap_or(false);
    let mut headers = BTreeMap::new();
    let wants_user_id = uses_auth_flow
        || source
            .extra_vars
            .get("userId")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
    if wants_user_id {
        headers.insert("New-Api-User".to_string(), "{{userId}}".to_string());
    }
    // Cookie 型会话以完整 Cookie 对形态注入（{{token}} 渲染成 `session=xxx`），
    // 必须走 Cookie 头且关掉 Authorization 注入——该站不认 Bearer，session
    // 塞进 Authorization 只会被当成无凭据 401。手填 token 与 Bearer 型登录器
    // 仍走 Authorization: Bearer。
    if cookie_session {
        headers.insert("Cookie".to_string(), "{{token}}".to_string());
    }
    let base_url = source.base_url.trim();
    HttpRequestSpec {
        method: "GET".into(),
        url: if base_url.is_empty() {
            "{{baseUrl}}/api/user/self".into()
        } else {
            format!("{}/api/user/self", base_url.trim_end_matches('/'))
        },
        headers,
        auth_header: if cookie_session {
            "none".into()
        } else {
            "bearer".into()
        },
        timeout_sec: 10,
        plan_name: vec!["data.group".into(), "data.plan_name".into()],
        account_label: vec!["data.username".into(), "data.email".into()],
        metrics: vec![MetricSpec {
            key: "balance".into(),
            kind: "amount".into(),
            window: "none".into(),
            unit: "USD".into(),
            remaining: PathSpec {
                paths: vec!["data.quota".into(), "data.balance".into()],
                scale,
            },
            used: PathSpec {
                paths: vec!["data.used_quota".into()],
                scale,
            },
            ..Default::default()
        }],
        // 中转站的周用量是**参考档**：它不是这个站的主配额（主配额是余额），
        // 打满也不构成「这家不能用了」。放补充指标，悬浮球与自动切换都不受影响。
        supplements: vec![MetricSpec {
            key: "week".into(),
            kind: "percent".into(),
            window: "week".into(),
            unit: "%".into(),
            used_percent: PathSpec {
                paths: vec![
                    "data.week_usage_percent".into(),
                    "data.week_percentage".into(),
                ],
                scale: None,
            },
            resets_at: PathSpec {
                paths: vec!["data.week_reset_at".into()],
                scale: None,
            },
            ..Default::default()
        }],
        ..Default::default()
    }
}

/* ---------- 智谱 GLM Coding Plan ---------- */

/// 从 JWT payload 取 email / user_id 作账号标识；解析失败回退空。
fn jwt_account_label(api_key: &str) -> String {
    let parts: Vec<&str> = api_key.trim().split('.').collect();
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
            if !value.is_empty() {
                return value.to_string();
            }
        }
    }
    String::new()
}

/// limits[] 的 (type, unit, number) → (metric key, kind, unit 文案, window, label)。
/// 映射对齐 ZCode 桌面版（其侧栏用 `type+unit+number` 三元组精确取档）：
/// - `TOKENS_LIMIT` + unit=3 + number=5 → 每 5 小时 token 窗；
/// - `TOKENS_LIMIT` + unit=6 → 每周 token 窗；
/// - `TIME_LIMIT` → 月度工具（MCP）调用次数。
fn limit_slot(
    ltype: &str,
    unit: Option<i64>,
    number: Option<i64>,
) -> (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
) {
    match (ltype, unit, number) {
        ("TIME_LIMIT", _, _) => ("month", "count", "次", "month", "工具调用"),
        ("TOKENS_LIMIT", Some(3), Some(5)) | ("TOKENS_LIMIT", Some(3), None) => {
            ("fiveHour", "percent", "%", "fiveHour", "")
        }
        ("TOKENS_LIMIT", Some(6), _) => ("week", "percent", "%", "week", ""),
        // 未知组合仍落到周档：宁可标签含糊也不要静默丢一档数据
        _ => ("week", "percent", "%", "week", ""),
    }
}

/// 查询智谱 Coding Plan 配额。
/// `international = false`：国内 bigmodel.cn（Bearer）；`true`：国际 api.z.ai（裸 Authorization）。
/// `baseUrl` 留空时按站点取默认值，填了就用它（自建网关 / 联调用）。
///
/// 返回 `(快照, 原始响应)`：第二项供自定义提取脚本重解析用（见 [`super::query`]）。
pub async fn query_zhipu(
    source: &QuotaSource,
    credential: &str,
) -> Result<(QuotaSnapshot, Value), String> {
    let api_key = credential.trim();
    if api_key.is_empty() {
        return Err("请先填写 API Key".into());
    }
    let default_root = if source.international {
        "https://api.z.ai"
    } else {
        "https://bigmodel.cn"
    };
    let root = match source.base_url.trim() {
        "" => default_root.to_string(),
        value => value.trim().trim_end_matches('/').to_string(),
    };
    let client = crate::http::client();
    let auth_value = if source.international {
        api_key.to_string()
    } else {
        format!("Bearer {api_key}")
    };

    let quota_resp: Value = client
        .get(format!("{root}/api/monitor/usage/quota/limit"))
        .header("Authorization", &auth_value)
        .header("Content-Type", "application/json")
        .header("Accept-Language", "en-US,en")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("配额请求失败：{error}"))?
        .error_for_status()
        .map_err(|error| {
            format!("配额接口返回错误：{error}（检查 API Key 是否为该站点的有效 Key）")
        })?
        .json()
        .await
        .map_err(|error| format!("配额响应解析失败：{error}"))?;

    let data = quota_resp.get("data").ok_or_else(|| {
        format!(
            "配额响应缺少 data（code={:?} msg={:?}）",
            quota_resp.get("code").and_then(Value::as_i64),
            quota_resp.get("msg").and_then(Value::as_str),
        )
    })?;
    let limits = data
        .get("limits")
        .and_then(Value::as_array)
        .ok_or("配额响应缺少 limits 数组")?;

    let mut snapshot = QuotaSnapshot::new(&source.provider_id, &source.provider_name);
    // 供前端按端点识别「Coding Plan 供应商」（决定是否展示可重置额度）
    snapshot.base_url = root.clone();
    for item in limits {
        let ltype = item.get("type").and_then(Value::as_str).unwrap_or("");
        let unit = item.get("unit").and_then(Value::as_i64);
        let number = item.get("number").and_then(Value::as_i64);
        let (key, kind, unit_text, window, label) = limit_slot(ltype, unit, number);
        let resets_at = item
            .get("nextResetTime")
            .and_then(timestamp_to_rfc3339)
            .unwrap_or_default();
        let metric = if kind == "count" {
            // TIME_LIMIT（月度工具调用）：usage 是总额，currentValue 是已用
            let Some(total) = item.get("usage").and_then(Value::as_f64) else {
                continue;
            };
            QuotaMetric {
                key: key.into(),
                kind: kind.into(),
                window: window.into(),
                label: label.into(),
                unit: unit_text.into(),
                used_percent: None,
                used: item.get("currentValue").and_then(Value::as_f64),
                total: Some(total),
                remaining: None,
                resets_at,
            }
        } else {
            QuotaMetric {
                key: key.into(),
                kind: kind.into(),
                window: window.into(),
                label: label.into(),
                unit: unit_text.into(),
                used_percent: item.get("percentage").and_then(Value::as_f64),
                used: None,
                total: Some(100.0),
                remaining: None,
                resets_at,
            }
        };
        // 工具调用次数是**参考档**：它是 MCP 调用的月度配额，用完不影响主对话能力，
        // 不该占悬浮球的环、也不该触发「这家打满了」的自动切换。
        if metric.kind == "count" {
            snapshot.supplements.push(metric);
        } else {
            snapshot.metrics.push(metric);
        }
    }

    // 套餐名：订阅接口优先，失败回退 quota level（不阻塞主结果）
    snapshot.plan_name = if source.international {
        data.get("level")
            .and_then(Value::as_str)
            .unwrap_or("Coding Plan")
            .to_string()
    } else {
        match client
            .get(format!("{root}/api/biz/subscription/list"))
            .header("authorization", &auth_value)
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
        {
            Ok(response) => response
                .json::<Value>()
                .await
                .ok()
                .and_then(|json| parse_plan_name(&json))
                .or_else(|| {
                    data.get("level")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| "Coding Plan".to_string()),
            Err(_) => "Coding Plan".to_string(),
        }
    };
    snapshot.account_label = jwt_account_label(api_key);
    // 原始响应整个带上：自定义脚本能看到 `data.limits` 也能看到订阅列表之外的一切
    Ok((snapshot, quota_resp))
}

/// 订阅列表 → 套餐名（首个有效订阅的 packageName/planName/name）
fn parse_plan_name(json: &Value) -> Option<String> {
    let list = json.get("data")?.as_array()?;
    for entry in list {
        for field in ["packageName", "planName", "name", "level"] {
            if let Some(name) = entry.get(field).and_then(Value::as_str) {
                if !name.trim().is_empty() {
                    return Some(name.to_string());
                }
            }
        }
    }
    None
}

/* ---------- MiniMax Coding Plan ---------- */

/// `current_*_status` 枚举（对线上响应实测得出）：1 正常、2 已耗尽、3 不限量。
const MINIMAX_STATUS_EXHAUSTED: i64 = 2;
const MINIMAX_STATUS_UNLIMITED: i64 = 3;

/// 状态字段：数字或数字串都认（与百分比同一套宽松口径）。
fn minimax_status(item: &Value, field: &str) -> Option<i64> {
    as_number(item.get(field)?).map(|value| value as i64)
}

/// 该窗口是不是真实限额：**只有 3（不限量）**表示套餐没有这个窗口，
/// 展示出来只会是一条恒为「已用 0%」的假数据。
///
/// 1 和 2 都是真实限额；把 2 也一起当门控会让窗口在**打满 100% 的瞬间**整档消失
/// （周额度耗尽时服务端正是把 `current_weekly_status` 置为 2）。
fn minimax_window_enabled(status: Option<i64>) -> bool {
    status != Some(MINIMAX_STATUS_UNLIMITED)
}

/// 已用占比：状态优先于字段——2（已耗尽）时服务端可能省略或滞后百分比，
/// 此时按 100% 展示；否则用字段值，两者都没有才返回 None（整档跳过）。
fn minimax_used_percent(status: Option<i64>, from_field: Option<f64>) -> Option<f64> {
    if status == Some(MINIMAX_STATUS_EXHAUSTED) {
        return Some(100.0);
    }
    from_field
}

/// 单个窗口档：`current_*_remaining_percent` 是**剩余**百分比，反转为已用。
/// 重置时刻（end_time / weekly_end_time）是毫秒时间戳，解析失败按「未给」处理。
fn minimax_window(
    item: &Value,
    key: &str,
    remaining_field: &str,
    status_field: &str,
    reset_field: &str,
) -> Option<QuotaMetric> {
    let status = minimax_status(item, status_field);
    if !minimax_window_enabled(status) {
        return None;
    }
    let remaining = item.get(remaining_field).and_then(Value::as_f64);
    let used_percent = minimax_used_percent(status, remaining.map(|value| 100.0 - value))?;
    Some(QuotaMetric {
        key: key.into(),
        kind: "percent".into(),
        window: key.into(),
        label: String::new(),
        unit: "%".into(),
        used_percent: Some(used_percent),
        used: None,
        total: Some(100.0),
        remaining: None,
        resets_at: item
            .get(reset_field)
            .and_then(timestamp_to_rfc3339)
            .unwrap_or_default(),
    })
}

/// 从 `/v1/api/openplatform/coding_plan/remains` 响应提取编程套餐窗口。
/// `model_remains[]` 里只取 `model_name == "general"`（video 等非编程额度跳过）；
/// 两个窗口各自按状态门控：只有 3（不限量）不展示，2（已耗尽）必须保留——
/// 无周限额的套餐该字段为 3 且 remaining 恒 100，展示出来就是一条假数据。
fn minimax_metrics(body: &Value) -> Vec<QuotaMetric> {
    let Some(item) = body
        .get("model_remains")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("model_name").and_then(Value::as_str) == Some("general"))
        })
    else {
        return Vec::new();
    };
    let mut metrics = Vec::new();
    if let Some(metric) = minimax_window(
        item,
        "fiveHour",
        "current_interval_remaining_percent",
        "current_interval_status",
        "end_time",
    ) {
        metrics.push(metric);
    }
    if let Some(metric) = minimax_window(
        item,
        "week",
        "current_weekly_remaining_percent",
        "current_weekly_status",
        "weekly_end_time",
    ) {
        metrics.push(metric);
    }
    metrics
}

/// 从**控制台**额度端点（`token_plan/remains_percent`）提取编程套餐窗口。
///
/// 2026-10-18 用真实登录态实测的响应形态（此前按控制台前端渲染代码反推出
/// `quotas[]`，那是它 reducer 的字段名，不是 API 响应——差一点就用错了）：
/// - 容器与旧端点同名：`model_remains[]`，仍取 `general` 档
/// - 百分比是 `current_*_used_percent`：**字符串带 % 号**（"10%"），且语义是
///   **已用**——与旧端点的 `current_*_remaining_percent`（数字、剩余）相反
/// - 重置时刻是 `end_time` / `weekly_end_time` 绝对毫秒时间戳
///   （`remains_time` 是「还剩多少毫秒」，不是时刻，别用）
///
/// 门控与百分比兜底同 Key 通道：只有 3（不限量）不展示，2（已耗尽）保留并落到 100%。
fn minimax_console_metrics(body: &Value) -> Vec<QuotaMetric> {
    let Some(item) = body
        .get("model_remains")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("model_name").and_then(Value::as_str) == Some("general"))
        })
    else {
        return Vec::new();
    };
    let mut metrics = Vec::new();
    let interval_status = minimax_status(item, "current_interval_status");
    if minimax_window_enabled(interval_status) {
        let used = minimax_used_percent(
            interval_status,
            loose_percent(item, "current_interval_used_percent"),
        );
        if let Some(used) = used {
            metrics.push(used_metric("fiveHour", used, item, "end_time"));
        }
    }
    let weekly_status = minimax_status(item, "current_weekly_status");
    if minimax_window_enabled(weekly_status) {
        let used = minimax_used_percent(
            weekly_status,
            loose_percent(item, "current_weekly_used_percent"),
        );
        if let Some(used) = used {
            metrics.push(used_metric("week", used, item, "weekly_end_time"));
        }
    }
    metrics
}

/// 宽松百分比：控制台端点给的是 `"10%"` 字符串，旧端点是数字——两种都吃。
/// 剥掉 `%` 后按 f64 解析，非法值按「没有」处理（档位整条跳过，不展示假数据）。
fn loose_percent(item: &Value, field: &str) -> Option<f64> {
    match item.get(field) {
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) => text.trim().trim_end_matches('%').trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// 会话端点的档位：百分比已经是「已用」语义，直接用；重置时刻取绝对时间戳。
fn used_metric(key: &str, used_percent: f64, item: &Value, reset_field: &str) -> QuotaMetric {
    QuotaMetric {
        key: key.into(),
        kind: "percent".into(),
        window: key.into(),
        label: String::new(),
        unit: "%".into(),
        used_percent: Some(used_percent),
        used: None,
        total: Some(100.0),
        remaining: None,
        resets_at: item
            .get(reset_field)
            .and_then(timestamp_to_rfc3339)
            .unwrap_or_default(),
    }
}

/// MiniMax 的网关 origin：控制台会话端点只在网关域上（推理域没有这条业务线）。
///
/// 国内站 `www.minimax.cn`，国际站 `www.minimax.io`（两个域名的同一路径都存在）。
fn minimax_gateway_origin(international: bool) -> &'static str {
    if international {
        "https://www.minimax.io"
    } else {
        "https://www.minimax.cn"
    }
}

/// MiniMax 配额查询走哪条通道。
///
/// **由「凭据模式」决定**（2026-10-26 改）：此前是「有控制台登录态就走会话通道」，
/// 而会话凭据按固定档案 `minimax` 取——于是同一家第二个供应商（另一个账号）
/// 也查到第一个账号的套餐数字，界面上两个胶囊内容一模一样。
/// 现在：`providerKey` / `custom` 走该供应商自己的 Key，`accountToken` 走该
/// 供应商自己的控制台会话，两条通道都按 provider 隔离。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MinimaxChannel {
    /// 用该供应商自己的 API Key（models.yml 里那把，或单独填的）
    Key,
    /// 用该供应商自己的控制台会话（登录抓取的 Cookie）
    Session,
}

/// 通道选择：纯函数，便于离线验证「这个源该走哪条通道」。
pub fn minimax_channel(source: &QuotaSource) -> MinimaxChannel {
    if source.credential == "accountToken" {
        MinimaxChannel::Session
    } else {
        MinimaxChannel::Key
    }
}

/// Key 通道的推理域根：去掉结尾的 `/v1`。
///
/// 配额源里填的地址常直接抄 models.yml 的 `baseUrl`（`https://api.minimaxi.com/v1`），
/// 而 Key 端点自带 `/v1/api/...` 前缀——不去掉就拼出 `/v1/v1/api/...`（实测 404）。
fn minimax_api_root(base_url: &str, international: bool) -> String {
    let default_root = if international {
        "https://api.minimax.io"
    } else {
        "https://api.minimaxi.com"
    };
    let raw = match base_url.trim() {
        "" => default_root.to_string(),
        value => value.trim().trim_end_matches('/').to_string(),
    };
    match raw.strip_suffix("/v1") {
        Some(stripped) => stripped.to_string(),
        None => raw,
    }
}

/// 查询 MiniMax Coding Plan 配额。
///
/// 通道由 [`minimax_channel`] 决定（凭据模式即通道选择器）：
/// - `providerKey` / `custom` → Key 通道，用**该供应商自己的** Key。
///   实测（2026-10-26）`sk-cp-` 系列 Key 在 `coding_plan/remains` 上可用，
///   且天然按 Key 区分账号：两个 MiniMax 账号的 5 小时/每周占比完全不同。
/// - `accountToken` → 控制台会话通道，与重置券、积分同一套登录态，
///   凭据按**账号档案**取（**不再写死单一档案**），三处数字同源。
///
/// 两条通道都不借用别家凭据：取不到就说取不到，不拿别人的数字顶上。
/// 返回 `(快照, 原始响应)`：第二项供自定义提取脚本重解析用（见 [`super::query`]）。
pub async fn query_minimax(
    source: &QuotaSource,
    credential: &str,
    profile: &str,
    app: Option<&tauri::AppHandle>,
) -> Result<(QuotaSnapshot, Value), String> {
    let root = minimax_api_root(source.base_url.trim(), source.international);

    match minimax_channel(source) {
        MinimaxChannel::Session => {
            let handle = app.ok_or_else(|| {
                "该供应商尚未登录 MiniMax 控制台（配额查询需要控制台会话）".to_string()
            })?;
            query_minimax_by_session(source, profile, handle).await
        }
        MinimaxChannel::Key => query_minimax_by_key(source, &root, credential).await,
    }
}

/// 服务端是否要求控制台会话（供会话通道判断：登录态失效要重登）。
fn response_needs_session(body: &Value) -> bool {
    let msg = body
        .get("base_resp")
        .and_then(|base| base.get("status_msg"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let lower = msg.to_lowercase();
    lower.contains("cookie is missing") || lower.contains("not login")
}

/// Key 通道的业务错误码 → 人话。
///
/// **1004 在这里是「这把 Key 不行」**：服务端那句 "cookie is missing, log in again"
/// 是通用话术（会话通道与 Key 通道共用），照抄会把用户引去查一个根本没问题的
/// 登录态——用户会反复重登一个已经登好的账号；面板还会因此弹出「去登录」按钮。
/// 所以这条**不拼服务端文案**。
fn minimax_key_error(code: i64, msg: &str) -> String {
    if code == 1004 {
        return "MiniMax 接口拒绝了这把 Key（code 1004）：该 Key 无效或未订阅 Coding Plan".into();
    }
    format!("MiniMax 接口错误（code {code}）：{msg}")
}

/// Key 通道：按该供应商自己的 API Key 查编程套餐额度。
///
/// 错误分类：**Key 通道的 1004 是「这把 Key 不行」**（实测无效 Key 回
/// `1004 cookie is missing, log in again` —— 文案是服务端误导性的通用话术），
/// 不能照抄会话通道的判据说「请去登录控制台」：用户会去查一个根本没问题的
/// 登录态。
async fn query_minimax_by_key(
    source: &QuotaSource,
    root: &str,
    api_key: &str,
) -> Result<(QuotaSnapshot, Value), String> {
    if api_key.is_empty() {
        return Err("请先填写 API Key".into());
    }
    let response: Value = crate::http::client()
        .get(format!("{root}/v1/api/openplatform/coding_plan/remains"))
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Content-Type", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("配额请求失败：{error}"))?
        .error_for_status()
        .map_err(|error| format!("配额接口返回错误：{error}（检查 API Key 是否有效）"))?
        .json()
        .await
        .map_err(|error| format!("配额响应解析失败：{error}"))?;

    // 业务级错误：base_resp.status_code != 0（Key 无效 / 未订阅 Coding Plan 等）
    if let Some(code) = response
        .get("base_resp")
        .and_then(|base| base.get("status_code"))
        .and_then(Value::as_i64)
    {
        if code != 0 {
            let msg = response
                .get("base_resp")
                .and_then(|base| base.get("status_msg"))
                .and_then(Value::as_str)
                .unwrap_or("未知错误");
            // 1004 在 Key 通道上是「这把 Key 不行」：服务端文案是通用话术
            // （"cookie is missing, log in again"），照抄会把用户引去查登录态。
            return Err(minimax_key_error(code, msg));
        }
    }

    let mut snapshot = QuotaSnapshot::new(&source.provider_id, &source.provider_name);
    snapshot.base_url = root.to_string();
    // Key 通道不回套餐名：给一个稳定展示名，面板「套餐」行不再显示「—」
    snapshot.plan_name = "MiniMax Coding Plan".into();
    snapshot.account_label = jwt_account_label(api_key);
    snapshot.metrics = minimax_metrics(&response);
    if snapshot.metrics.is_empty() {
        return Err("响应里没有编程套餐（general）额度：该 Key 可能未订阅 Coding Plan".into());
    }
    Ok((snapshot, response))
}

/// 会话通道：控制台端点 + **该账号自己**的控制台 Cookie（与重置券、积分同一套登录态）。
///
/// 走网关域（`_token` Cookie 正是挂在网关域上）：`source.base_url` 是**推理域**
/// （api.minimaxi.com），拿它当网关根会拼出不存在的路径，所以这里不读它。
async fn query_minimax_by_session(
    source: &QuotaSource,
    profile: &str,
    app: &tauri::AppHandle,
) -> Result<(QuotaSnapshot, Value), String> {
    let creds = super::minimax_reset::load_credentials(app, profile)?;
    let root = minimax_gateway_origin(source.international).to_string();
    let headers = super::minimax_reset::gateway_headers(&creds, false)?;
    let response: Value = crate::http::client()
        .get(format!("{root}/backend/account/token_plan/remains_percent"))
        .headers(headers)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|error| format!("配额请求失败：{error}"))?
        .error_for_status()
        .map_err(|error| format!("配额接口返回错误：{error}"))?
        .json()
        .await
        .map_err(|error| format!("配额响应解析失败：{error}"))?;

    if response_needs_session(&response) {
        return Err("控制台登录态已失效，请重新登录 MiniMax 账号".into());
    }
    if let Some(code) = response
        .get("base_resp")
        .and_then(|base| base.get("status_code"))
        .and_then(Value::as_i64)
    {
        if code != 0 {
            let msg = response
                .get("base_resp")
                .and_then(|base| base.get("status_msg"))
                .and_then(Value::as_str)
                .unwrap_or("未知错误");
            return Err(super::minimax_reset::business_error(code, msg));
        }
    }

    let mut snapshot = QuotaSnapshot::new(&source.provider_id, &source.provider_name);
    snapshot.base_url = root;
    // 会话端点不回套餐名：给一个稳定展示名，面板「套餐」行不再显示「—」
    snapshot.plan_name = "MiniMax Coding Plan".into();
    // 账号标识：access token 优先，退到会话 Cookie（它也是 JWT，带 user.id）
    snapshot.account_label = {
        let from_access = super::zcode_reset::jwt_account_label(&creds.access_token);
        if from_access.is_empty() {
            super::zcode_reset::jwt_account_label(&creds.session_cookie)
        } else {
            from_access
        }
    };
    snapshot.metrics = minimax_console_metrics(&response);
    if snapshot.metrics.is_empty() {
        return Err("响应里没有编程套餐（general）额度：该账号可能未订阅 Coding Plan".into());
    }
    // 积分余额并进统一 metric（与 5 小时 / 周 同列表）：排序权重让 amount/credits
    // 自然落到占比档之后，面板、托盘、球三处于是同源。取不到不阻塞主额度——
    // 积分是账号级附加资源，查失败只当少一档。
    //
    // 同时把积分响应并进 `raw`：自定义脚本要能自己决定怎么呈现它
    // （比如拆成「订阅 / 充值 / 赠送」三档），所以给的是原始字段而不是
    // 我们合成好的那个数。
    let mut raw = response.clone();
    if let Ok(credit) = super::minimax_credit::fetch_status(app, profile).await {
        // 会话不可用时**不合成 credits 档**：全 0 的假档会让面板与托盘显示
        // 「剩余 0 积分」，比少一档更容易被当成真账（积分池照旧走面板独立区块）。
        if credit.session_authed {
            snapshot.metrics.push(credit_metric(&credit));
        }
        if let Some(object) = raw.as_object_mut() {
            object.insert(
                "credit".into(),
                serde_json::to_value(&credit).unwrap_or(Value::Null),
            );
        }
    }
    Ok((snapshot, raw))
}

/// `CreditStatus` → 一条 `credits` metric。
///
/// **三个绝对量全带上**：`usedPercent` 由 normalize 按 used/total 推出，
/// 环与百分比文案直接可用；`remaining` 是面板主数字。
/// `window = "none"`：积分没有重置周期（账户状态量，不是窗口用量），
/// 让它排在任何时间窗之后。
fn credit_metric(credit: &super::minimax_credit::CreditStatus) -> QuotaMetric {
    QuotaMetric {
        key: "credits".into(),
        kind: "credits".into(),
        window: "none".into(),
        // 空 label = 前端按 kind 推导（"积分"），不把中文写死在 Rust
        label: String::new(),
        unit: "积分".into(),
        used_percent: None,
        used: Some(credit.used_credits as f64),
        total: Some(credit.total_credits as f64),
        remaining: Some(credit.remaining_credits as f64),
        resets_at: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 补充指标与主配额共用同一个解析函数（`run_declarative` 就是这么调的），
    /// 测试直接引真身而不是在测试里复述一遍逻辑。
    use crate::quota::extract_metric;

    #[test]
    fn limit_slot_maps_zhipu_windows_like_zcode() {
        // 对齐 ZCode 桌面版：TOKENS_LIMIT+unit3+number5 是 5 小时窗，TIME_LIMIT 是月度工具调用
        assert_eq!(limit_slot("TIME_LIMIT", Some(5), Some(1)).0, "month");
        assert_eq!(limit_slot("TIME_LIMIT", Some(5), Some(1)).3, "month");
        assert_eq!(limit_slot("TOKENS_LIMIT", Some(3), Some(5)).0, "fiveHour");
        assert_eq!(limit_slot("TOKENS_LIMIT", Some(3), None).0, "fiveHour");
        assert_eq!(limit_slot("TOKENS_LIMIT", Some(6), Some(1)).0, "week");
        // 未知组合也落到周档：宁可多一档也不要静默丢数据
        assert_eq!(limit_slot("SOMETHING_NEW", None, None).0, "week");
        assert_eq!(limit_slot("TOKENS_LIMIT", Some(3), Some(30)).0, "week");
    }

    #[test]
    fn jwt_label_reads_email_then_user_id() {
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

    #[test]
    fn plan_name_prefers_package_name() {
        let json = json!({ "data": [ { "packageName": "GLM Coding Plan" } ] });
        assert_eq!(parse_plan_name(&json).as_deref(), Some("GLM Coding Plan"));
        assert!(parse_plan_name(&json!({ "data": [] })).is_none());
        assert!(parse_plan_name(&json!({})).is_none());
    }

    #[test]
    fn newapi_request_uses_base_url_override() {
        let mut source = QuotaSource::default();
        assert_eq!(newapi_request(&source).url, "{{baseUrl}}/api/user/self");
        source.base_url = "https://relay.example.com/".into();
        assert_eq!(
            newapi_request(&source).url,
            "https://relay.example.com/api/user/self"
        );
    }

    #[test]
    fn newapi_user_header_only_appears_when_user_id_is_filled() {
        let mut source = QuotaSource::default();
        assert!(!newapi_request(&source).headers.contains_key("New-Api-User"));
        source.extra_vars.insert("userId".into(), "   ".into());
        assert!(
            !newapi_request(&source).headers.contains_key("New-Api-User"),
            "空 userId 不该发出半截请求头"
        );
        source.extra_vars.insert("userId".into(), "42".into());
        assert_eq!(
            newapi_request(&source)
                .headers
                .get("New-Api-User")
                .map(String::as_str),
            Some("{{userId}}")
        );
    }

    /// Cookie 型登录器启用时的请求形态：会话进 Cookie 头、关掉 Authorization 注入。
    /// 该站不认 Bearer——session 塞进 Authorization 会被当成无凭据 401
    /// （这就是用户实测遇到的查询失败根因之一）。判定看预设的注入形态。
    #[test]
    fn auth_flow_session_carries_in_a_cookie_header() {
        let source = QuotaSource {
            preset: PRESET_NEWAPI.into(),
            auth_flow: "newapi-encrypted".into(),
            ..Default::default()
        };
        let spec = newapi_request(&source);
        assert_eq!(
            spec.headers.get("Cookie").map(String::as_str),
            Some("{{token}}")
        );
        assert_eq!(
            spec.auth_header, "none",
            "登录器会话不许再注入 Authorization"
        );
        assert_eq!(
            spec.headers.get("New-Api-User").map(String::as_str),
            Some("{{userId}}"),
            "登录器必带（从登录响应自动提取）"
        );

        // token 版不受影响：仍是 Bearer、没有 Cookie 头
        let token_source = QuotaSource {
            preset: PRESET_NEWAPI.into(),
            extra_vars: [("userId".to_string(), "42".to_string())]
                .into_iter()
                .collect(),
            ..Default::default()
        };
        let token_spec = newapi_request(&token_source);
        assert_eq!(token_spec.auth_header, "bearer");
        assert!(!token_spec.headers.contains_key("Cookie"));
    }

    /// Bearer 型登录器（account-password-bearer）产的是裸 token：判定必须看
    /// 预设的注入形态而不是「authFlow 非空」——塞进 `Cookie: <token>` 不是
    /// 合法 cookie 对且 Authorization 被关，请求等于无凭据 401。
    #[test]
    fn bearer_auth_flow_keeps_authorization_and_never_gains_a_cookie() {
        let source = QuotaSource {
            preset: PRESET_NEWAPI.into(),
            auth_flow: "account-password-bearer".into(),
            ..Default::default()
        };
        let spec = newapi_request(&source);
        assert_eq!(
            spec.auth_header, "bearer",
            "Bearer 型登录器仍走 Authorization"
        );
        assert!(
            !spec.headers.contains_key("Cookie"),
            "裸 token 不进 Cookie 头"
        );
        assert_eq!(
            spec.headers.get("New-Api-User").map(String::as_str),
            Some("{{userId}}"),
            "登录器启用即带（与注入形态无关）"
        );
    }

    /// 路由必须两边都认：漏掉废弃预设就是「未配置查询地址」——
    /// 用户已配的 newapi-account 源在读入迁移落盘前重启，走的还是这条路由。
    #[test]
    fn resolve_request_routes_the_deprecated_account_preset_too() {
        let source = QuotaSource {
            preset: PRESET_NEWAPI_ACCOUNT.into(),
            base_url: "https://relay.example.com".into(),
            ..Default::default()
        };
        assert_eq!(
            resolve_request(&source).url,
            "https://relay.example.com/api/user/self"
        );
    }

    #[test]
    fn resolve_request_routes_by_preset() {
        let mut source = QuotaSource {
            preset: PRESET_NEWAPI.into(),
            ..Default::default()
        };
        assert_eq!(resolve_request(&source).url, "{{baseUrl}}/api/user/self");
        source.preset = PRESET_GENERIC.into();
        source.request.url = "https://custom/api".into();
        assert_eq!(resolve_request(&source).url, "https://custom/api");
    }

    /* ---------- MiniMax 解析 ---------- */

    fn minimax_general(overrides: Value) -> Value {
        let mut item = json!({
            "model_name": "general",
            "current_interval_remaining_percent": 40.0,
            "end_time": 1759000000000i64,
            "current_weekly_status": 1,
            "current_weekly_remaining_percent": 75.5,
            "weekly_end_time": 1759600000000i64,
        });
        if let Some(map) = item.as_object_mut() {
            if let Some(overrides) = overrides.as_object() {
                for (key, value) in overrides {
                    map.insert(key.clone(), value.clone());
                }
            }
        }
        item
    }

    /// 控制台端点的 general 档样本：2026-10-18 真实登录态实测的响应形态——
    /// 容器仍是 `model_remains[]`，但百分比是 `current_*_used_percent` **字符串带 %**
    /// （语义为已用），重置时刻是 `end_time` / `weekly_end_time` 绝对毫秒时间戳。
    fn minimax_console_general(overrides: Value) -> Value {
        let mut item = json!({
            "model_name": "general",
            "current_interval_used_percent": "10%",
            "current_interval_status": 1,
            "end_time": 1792270800000i64,
            "remains_time": 16628359i64,
            "current_weekly_status": 1,
            "current_weekly_used_percent": "92%",
            "weekly_end_time": 1792339200000i64,
            "weekly_remains_time": 85028359i64,
        });
        if let Some(map) = item.as_object_mut() {
            if let Some(overrides) = overrides.as_object() {
                for (key, value) in overrides {
                    map.insert(key.clone(), value.clone());
                }
            }
        }
        item
    }

    /// 会话端点解析：百分比字符串直接按「已用」取（不反转），重置时刻取绝对时间戳。
    /// `remains_time`（剩余毫秒数）不能当时刻用——样本里故意带上，断言它不干扰。
    #[test]
    fn minimax_console_parses_used_percent_strings() {
        let body = json!({ "model_remains": [minimax_console_general(json!({}))] });
        let metrics = minimax_console_metrics(&body);
        assert_eq!(metrics.len(), 2, "5 小时 + 周");
        assert_eq!(metrics[0].key, "fiveHour");
        assert_eq!(
            metrics[0].used_percent,
            Some(10.0),
            "会话端点已是已用语义，直接取"
        );
        assert!(
            !metrics[0].resets_at.is_empty(),
            "end_time 要能解析成重置时刻"
        );
        assert_eq!(metrics[1].key, "week");
        assert_eq!(metrics[1].used_percent, Some(92.0));
        assert!(!metrics[1].resets_at.is_empty());
    }

    #[test]
    fn minimax_console_gates_week_and_tolerates_shapes() {
        // 无周限额（status=3 不限量）只剩 5 小时档
        let gated = json!({ "model_remains": [minimax_console_general(json!({ "current_weekly_status": 3 }))] });
        assert_eq!(minimax_console_metrics(&gated).len(), 1);

        // 百分比给数字也吃（服务端换形态不至于整档消失）
        let numeric = json!({ "model_remains": [minimax_console_general(json!({
            "current_interval_used_percent": 12.5,
            "current_weekly_used_percent": 88
        }))] });
        let metrics = minimax_console_metrics(&numeric);
        assert_eq!(metrics[0].used_percent, Some(12.5));
        assert_eq!(metrics[1].used_percent, Some(88.0));

        // 坏值（非数字串）按没有处理：整档跳过，不展示假数据
        let bad = json!({ "model_remains": [minimax_console_general(json!({ "current_interval_used_percent": "n/a" }))] });
        let metrics = minimax_console_metrics(&bad);
        assert_eq!(metrics.len(), 1, "5 小时档取不到数字就整档跳过");
        assert_eq!(metrics[0].key, "week");

        // 旧端点的字段名在这里是普通缺失，不解析出任何档
        assert!(
            minimax_console_metrics(&json!({ "model_remains": [minimax_general(json!({}))] }))
                .is_empty()
        );
        assert!(minimax_console_metrics(&json!({ "quotas": [] })).is_empty());
        assert!(minimax_console_metrics(&json!({})).is_empty());
    }

    /// 通道由**凭据模式**决定，且与供应商标识无关：
    /// 同一个 provider 的两种模式走两条不同的取数通道（Key 通道按 Key 区分账号，
    /// 会话通道按该 provider 自己的登录态），两个供应商之间不共享任何凭据。
    #[test]
    fn minimax_channel_follows_credential_mode() {
        let mut source = QuotaSource {
            provider_id: "minimax-wu".into(),
            ..Default::default()
        };
        // 默认（沿用供应商 Key）走 Key 通道
        assert_eq!(minimax_channel(&source), MinimaxChannel::Key);
        source.credential = "custom".into();
        assert_eq!(minimax_channel(&source), MinimaxChannel::Key);
        // 登录 token 模式走控制台会话
        source.credential = "accountToken".into();
        assert_eq!(minimax_channel(&source), MinimaxChannel::Session);
        // 通道选择与 provider id 无关：两个供应商各自按自己的模式走
        source.provider_id = "minimax".into();
        assert_eq!(minimax_channel(&source), MinimaxChannel::Session);
    }

    /// Key 通道的 1004 是「这把 Key 不行」，不是「请去登录控制台」——
    /// 服务端那句 "cookie is missing, log in again" 是通用话术，照抄会把用户
    /// 引去查一个根本没问题的登录态。
    #[test]
    fn key_channel_1004_is_reported_as_key_problem() {
        let msg = minimax_key_error(1004, "cookie is missing, log in again");
        assert!(msg.contains("该 Key 无效"), "Key 通道文案：{msg}");
        assert!(
            !msg.contains("登录"),
            "Key 通道不该把用户引去登录控制台：{msg}"
        );
        // 其它码照旧
        assert!(minimax_key_error(1016, "invalid api key").contains("1016"));
    }

    /// 配额源里填的地址常直接抄 models.yml 的 `baseUrl`（带 `/v1`），
    /// 而 Key 端点自带 `/v1/api/...` 前缀——不去掉就拼出 `/v1/v1/api/...`（实测 404）。
    #[test]
    fn minimax_api_root_strips_trailing_v1() {
        assert_eq!(minimax_api_root("", false), "https://api.minimaxi.com");
        assert_eq!(minimax_api_root("", true), "https://api.minimax.io");
        assert_eq!(
            minimax_api_root("https://api.minimaxi.com/v1", false),
            "https://api.minimaxi.com"
        );
        // 带尾斜杠也要归一
        assert_eq!(
            minimax_api_root("https://api.minimaxi.com/v1/", false),
            "https://api.minimaxi.com"
        );
        // 自建网关：原样保留（它的端点形状由自己定）
        assert_eq!(
            minimax_api_root("https://relay.example.com", false),
            "https://relay.example.com"
        );
    }

    #[test]
    fn minimax_two_windows_invert_remaining_percent() {
        let body = json!({ "model_remains": [minimax_general(json!({}))] });
        let metrics = minimax_metrics(&body);
        assert_eq!(metrics.len(), 2);
        assert_eq!(metrics[0].key, "fiveHour");
        assert_eq!(metrics[0].used_percent, Some(60.0));
        assert_eq!(metrics[0].kind, "percent");
        assert_eq!(metrics[0].total, Some(100.0));
        assert!(
            metrics[0].resets_at.starts_with("2025-09-27T"),
            "end_time 毫秒时间戳 {}",
            metrics[0].resets_at
        );
        assert_eq!(metrics[1].key, "week");
        assert_eq!(metrics[1].used_percent, Some(24.5));
        assert!(
            metrics[1].resets_at.starts_with("2025-10-04T"),
            "weekly_end_time 毫秒时间戳 {}",
            metrics[1].resets_at
        );
    }

    #[test]
    fn minimax_finds_general_in_any_position_and_skips_video() {
        let body = json!({
            "model_remains": [
                { "model_name": "video", "current_interval_remaining_percent": 50.0 },
                minimax_general(json!({ "current_interval_remaining_percent": 30.0 })),
            ]
        });
        let metrics = minimax_metrics(&body);
        assert_eq!(metrics.len(), 2);
        assert_eq!(
            metrics[0].used_percent,
            Some(70.0),
            "取的是 general 档而非 video"
        );
    }

    #[test]
    fn minimax_missing_general_yields_empty() {
        let video_only = json!({ "model_remains": [ { "model_name": "video" } ] });
        assert!(minimax_metrics(&video_only).is_empty());
        assert!(minimax_metrics(&json!({ "model_remains": [] })).is_empty());
        assert!(minimax_metrics(&json!({})).is_empty());
    }

    #[test]
    fn minimax_missing_percent_skips_that_window() {
        let body = json!({
            "model_remains": [minimax_general(json!({ "current_interval_remaining_percent": null }))],
        });
        let metrics = minimax_metrics(&body);
        assert_eq!(metrics.len(), 1, "5 小时档取不到数字就整档跳过");
        assert_eq!(metrics[0].key, "week");
    }

    /// 状态枚举：1 正常、2 已耗尽、3 不限量。
    /// 只有 3 才表示「该套餐没有这个窗口」；2 是**真实限额且已打满**，必须保留，
    /// 否则周额度用来刚好 100% 时整档消失（用户实测反馈的正是这一幕）。
    #[test]
    fn minimax_weekly_status_gate() {
        // 3 = 不限量 → 不展示（假数据）
        let unlimited = json!({
            "model_remains": [minimax_general(json!({ "current_weekly_status": 3 }))],
        });
        let metrics = minimax_metrics(&unlimited);
        assert_eq!(metrics.len(), 1);
        assert_eq!(metrics[0].key, "fiveHour");

        // 2 = 已耗尽 → 周档保留，且按 100% 展示
        let exhausted = json!({
            "model_remains": [minimax_general(json!({ "current_weekly_status": 2 }))],
        });
        let metrics = minimax_metrics(&exhausted);
        assert_eq!(metrics.len(), 2, "打满时周档不能消失");
        assert_eq!(metrics[1].key, "week");
        assert_eq!(metrics[1].used_percent, Some(100.0));

        // 状态缺失：有百分比就照常展示，没百分比才跳过
        let missing = json!({
            "model_remains": [minimax_general(json!({ "current_weekly_status": null }))],
        });
        assert_eq!(minimax_metrics(&missing).len(), 2);
    }

    /// 回归：周额度打满时服务端可能省略百分比字段——状态 2 必须兜底成 100%，
    /// 否则整档被跳过，用户看到的就是「周用量查不到」。
    #[test]
    fn minimax_exhausted_window_survives_missing_percent() {
        let body = json!({
            "model_remains": [minimax_general(json!({
                "current_weekly_status": 2,
                "current_weekly_remaining_percent": null,
            }))],
        });
        let metrics = minimax_metrics(&body);
        assert_eq!(metrics.len(), 2);
        assert_eq!(metrics[1].key, "week");
        assert_eq!(metrics[1].used_percent, Some(100.0));

        // 控制台通道同一规则
        let console = json!({
            "model_remains": [minimax_console_general(json!({
                "current_interval_status": 2,
                "current_interval_used_percent": null,
                "current_weekly_status": 2,
                "current_weekly_used_percent": null,
            }))],
        });
        let metrics = minimax_console_metrics(&console);
        assert_eq!(metrics.len(), 2);
        assert_eq!(metrics[0].used_percent, Some(100.0));
        assert_eq!(metrics[1].used_percent, Some(100.0));
    }

    /// 控制台通道：status=3（不限量）的窗口不展示，status=2（耗尽）保留。
    #[test]
    fn minimax_console_status_gate() {
        let unlimited_week = json!({
            "model_remains": [minimax_console_general(json!({ "current_weekly_status": 3 }))],
        });
        assert_eq!(minimax_console_metrics(&unlimited_week).len(), 1);

        let exhausted_week = json!({
            "model_remains": [minimax_console_general(json!({
                "current_weekly_status": 2,
                "current_weekly_used_percent": "100%",
            }))],
        });
        let metrics = minimax_console_metrics(&exhausted_week);
        assert_eq!(metrics.len(), 2);
        assert_eq!(metrics[1].used_percent, Some(100.0));

        // 数字串状态也认（上游把 1 写成 "1" 时不至于整档消失）
        let string_status = json!({
            "model_remains": [minimax_console_general(json!({ "current_weekly_status": "2" }))],
        });
        assert_eq!(minimax_console_metrics(&string_status).len(), 2);
    }

    #[test]
    fn minimax_negative_remaining_passes_through() {
        let body = json!({
            "model_remains": [minimax_general(json!({ "current_interval_remaining_percent": -5.0 }))],
        });
        let metrics = minimax_metrics(&body);
        assert_eq!(
            metrics[0].used_percent,
            Some(105.0),
            "超额用量透传，与智谱口径一致不做裁剪"
        );
    }

    /// 积分余额合成 metric：三个绝对量都要带上，usedPercent 留给 normalize 推。
    /// `window = "none"` 让积分排在任何时间窗之后；label 留空让前端按 kind 推导。
    #[test]
    fn credit_metric_carries_absolute_values_and_no_window() {
        let credit = super::super::minimax_credit::CreditStatus {
            total_credits: 1000,
            used_credits: 250,
            remaining_credits: 750,
            fallback_enabled: true,
            account_label: "a@b.c".into(),
            ..Default::default()
        };
        let metric = credit_metric(&credit);
        assert_eq!(metric.kind, "credits");
        assert_eq!(metric.window, "none", "积分是账户状态量，没有重置周期");
        assert_eq!(metric.used, Some(250.0));
        assert_eq!(metric.total, Some(1000.0));
        assert_eq!(metric.remaining, Some(750.0));
        assert!(
            metric.used_percent.is_none(),
            "占比由 normalize 统一推，不在这里算"
        );
        assert!(
            metric.label.is_empty(),
            "label 留空 = 前端按 kind 推导，中文不写死在 Rust"
        );
        assert_eq!(metric.unit, "积分");
    }

    /// 补充指标与主配额共用 `extract_metric`：同一份点路径映射，两处取值不漂移。
    #[test]
    fn supplements_reuse_the_same_extractor_as_metrics() {
        let root = json!({
            "balance": 12.5,
            "tool_calls_used": 1,
            "tool_calls_total": 100,
        });
        let metric = extract_metric(
            &root,
            &MetricSpec {
                key: "toolCalls".into(),
                kind: "count".into(),
                window: "month".into(),
                label: "工具调用".into(),
                unit: "次".into(),
                used: super::PathSpec {
                    paths: vec!["tool_calls_used".into()],
                    scale: None,
                },
                total: super::PathSpec {
                    paths: vec!["tool_calls_total".into()],
                    scale: None,
                },
                ..Default::default()
            },
            0,
        );
        assert_eq!(metric.used, Some(1.0));
        assert_eq!(metric.total, Some(100.0));
        assert_eq!(metric.label, "工具调用");
        assert_eq!(metric.kind, "count");
    }
}
