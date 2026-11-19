//! 四家内置适配器的**默认提取脚本**生成器。
//!
//! 适配器的 HTTP 层（URL、鉴权头、Cookie、超时）仍在 Rust 侧不变——
//! 这里只把「响应 → metrics」的提取逻辑翻译成 JS，让用户能打开看、能改、
//! 改坏了能一键恢复默认。凭据与网络因此始终不暴露给脚本。
//!
//! 翻译是**逐条等价**的：每条 `if` / 每个兜底分支都对照 Rust 原实现写，
//! 并用 `adapters.rs` 里同一批 fixture 做单测兜底（见本文件 tests）。

use super::QuotaSource;

/// 生成某 preset 在该源配置下的默认脚本。
///
/// `preset` 不认识时返回 `None`（调用方回落通用脚本或报错）。
///
/// `source` 现在**参与脚本生成**：StepFun 按 preset 区分国内 / 国际两站，
/// 两站脚本里的接口地址写死成各自站点的真实域名（用户看得见也能改，
/// 这正是「点国际站就显示国际站脚本」的来源）。其余 preset 的响应形状
/// 与站点无关（端点仍归 Rust 管），当前不读 `source`——保留参数是为了
/// 将来按站点出脚本时有地方取，不每加一个条件就改签名。
pub fn default_script(preset: &str, _source: &QuotaSource) -> Option<String> {
    match preset {
        super::adapters::PRESET_NEWAPI => Some(newapi_script()),
        // 账号密码版与 token 版共用同一份提取脚本：查询接口、字段口径、单位
        // 换算完全一致，差异只在凭据怎么来（登录器 vs 手填 token），
        // 而那不在脚本层——HTTP 层由 newapi_request 决定带不带 New-Api-User 头。
        super::adapters::PRESET_NEWAPI_ACCOUNT => Some(newapi_script()),
        super::adapters::PRESET_GENERIC => Some(generic_script()),
        super::adapters::PRESET_ZHIPU => Some(zhipu_script()),
        super::adapters::PRESET_MINIMAX => Some(minimax_script()),
        super::adapters::PRESET_STEP => Some(step_script(false)),
        super::adapters::PRESET_STEP_INTL => Some(step_script(true)),
        _ => None,
    }
}

/* ---------- 通用（空白模板） ---------- */

/// 通用 HTTP：一份带完整字段说明的空白模板。
/// 用户自己填路径，所以这里给出所有可选字段的写法示例。
fn generic_script() -> String {
    r#"// 提取脚本：把供应商响应转换成统一配额档位。
//
// ===== 多接口声明（本模板的核心）=====
// 顶部这个块声明要查几个接口：每行一个 JSON，字段与「通用配置」里的请求一致。
// Rust 会并发发完全部请求，再把响应按 name 合并成一个对象交给 extract：
//   response.<name>  该接口的响应 JSON
//   response.$errors 失败的接口 → 原因字符串（成功时没有这个键）
// 删除整个块 = 回到单接口模式（用「通用配置」里填的那一个地址）。
//
// 可用占位符（渲染发生在 Rust 侧，脚本里照抄即可）：
//   {{baseUrl}}    「通用配置」里填的 Base URL
//   {{apiKey}}     当前凭据（API Key / 自定义 / 登录 token，按「凭据」区选择）
//   {{token}}      与 {{apiKey}} 同值；登录态接口写 Bearer {{token}} 语义更清楚
//   {{providerId}} 供应商 id
// 凭据只能进请求头或请求体，放进 url 会被直接拒绝（会泄漏到错误信息与日志）。
//
// ===== 返回值协议 =====
//   planName      套餐名（可选，字符串）
//   accountLabel  账号标识（可选，字符串）
//   metrics       主配额档位数组（必填）
//   supplements   补充指标数组（可选，同形状）
// 每个档位的字段：
//   key           快照内唯一标识，如 'fiveHour' / 'balance'
//   kind          percent | credits | amount | count
//   window        fiveHour | week | month | none
//   label         档位名（可选，留空按 kind+window 自动推导）
//   unit          单位，如 '%' / 'CNY' / '积分' / '次'
//   usedPercent   已用占比 0-100（可选）
//   used/total/remaining  绝对量（可选，usedPercent 缺失时按 used/total 推算）
//   resetsAt      重置时刻（可选，秒/毫秒时间戳或 ISO 字符串）
//
// ===== 多接口的两类写法 =====
// 严格：某个接口失败就让整条查询报错（错误里带是哪个接口挂的）
//   if (response.$errors) throw new Error('接口失败：' + JSON.stringify(response.$errors))
// 宽松：失败的接口跳过，能展示多少展示多少（推荐——单个接口抖动不该让整栏变空）
//   const balance = response.$errors?.balance ? null : (response.balance ?? {})
//   if (balance) metrics.push({ ... })
//
// @quota-requests
// {"name":"balance","method":"GET","url":"{{baseUrl}}/api/user/self","headers":{"Authorization":"Bearer {{token}}"},"timeoutSec":10}
// {"name":"usage","method":"GET","url":"{{baseUrl}}/api/usage","timeoutSec":10}

function extract(response) {
  const metrics = []
  const supplements = []

  // ---- 接口 1：账户余额 ----
  // 写 `?? {}` 是因为接口可能失败（原因在 response.$errors.balance），
  // 也可能成功但没带这个字段；两种情况都当「没有余额」处理，不抛错。
  const account = response.balance ?? {}
  const quota = Number(account.quota ?? account.balance)
  if (Number.isFinite(quota)) {
    // New API 系站点 quota 以 500000 为 1 美元；按自己站点口径改这个系数
    metrics.push({
      key: 'balance', kind: 'amount', window: 'none', unit: 'USD',
      remaining: quota * 0.000002,
    })
  }

  // ---- 接口 2：用量占比 ----
  // 剩余比例 → 已用占比；重置时刻秒/毫秒时间戳或 ISO 串都能识别
  const usage = response.usage ?? {}
  const usedRate = Number(usage.used_rate ?? usage.used_percent)
  if (Number.isFinite(usedRate)) {
    metrics.push({
      key: 'fiveHour', kind: 'percent', window: 'fiveHour', unit: '%',
      usedPercent: usedRate, resetsAt: usage.reset_at,
    })
  }

  return {
    planName: response.balance?.plan_name ?? '',
    accountLabel: response.balance?.email ?? '',
    metrics,
    supplements,
  }
}
"#
    .to_string()
}

/* ---------- New API / one-api 中转站 ---------- */

fn newapi_script() -> String {
    r#"// New API / one-api 中转站：/api/user/self
// - 余额 quota 以 500000 为 1 美元，要乘 0.000002
// - 周用量是参考档，进 supplements（不占悬浮球、不触发自动切换）
function extract(response) {
  const data = response.data ?? {}
  const scale = 0.000002
  const num = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  const metrics = []
  const remaining = num(data.quota ?? data.balance)
  if (remaining !== undefined) {
    metrics.push({
      key: 'balance', kind: 'amount', window: 'none', unit: 'USD',
      remaining: remaining * scale,
      used: num(data.used_quota) === undefined ? undefined : num(data.used_quota) * scale,
    })
  }
  const supplements = []
  const weekPercent = num(data.week_usage_percent ?? data.week_percentage)
  if (weekPercent !== undefined) {
    supplements.push({
      key: 'week', kind: 'percent', window: 'week', unit: '%',
      usedPercent: weekPercent,
      resetsAt: num(data.week_reset_at),
    })
  }
  return {
    planName: data.group ?? data.plan_name ?? '',
    accountLabel: data.username ?? data.email ?? '',
    metrics,
    supplements,
  }
}
"#
    .to_string()
}

/* ---------- 智谱 GLM Coding Plan ---------- */

fn zhipu_script() -> String {
    r#"// 智谱 GLM Coding Plan：/api/monitor/usage/quota/limit
// limits[] 按 type+unit+number 三元组判别取档：
//   TIME_LIMIT                      → 月度工具调用（参考档，进 supplements）
//   TOKENS_LIMIT + unit 3 + number 5 → 5 小时 token 窗
//   TOKENS_LIMIT + unit 6            → 每周 token 窗
//   其余未知组合                     → 兜底落周档（宁可标签含糊也不丢数据）
function extract(response) {
  const data = response.data ?? {}
  const limits = data.limits ?? []
  const metrics = []
  const supplements = []
  const num = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  for (const item of limits) {
    const reset = num(item.nextResetTime)
    if (item.type === 'TIME_LIMIT') {
      const total = num(item.usage)
      if (total !== undefined && total > 0) {
        supplements.push({
          key: 'month', kind: 'count', window: 'month',
          label: '工具调用', unit: '次',
          used: num(item.currentValue), total, resetsAt: reset,
        })
      }
      continue
    }
    if (item.type !== 'TOKENS_LIMIT') continue
    const isFiveHour = item.unit === 3 && (item.number === 5 || item.number === undefined)
    const key = isFiveHour ? 'fiveHour' : 'week'
    metrics.push({
      key, kind: 'percent', window: key, unit: '%',
      usedPercent: num(item.percentage), resetsAt: reset,
    })
  }
  return {
    planName: data.level ?? '',
    accountLabel: '',
    metrics,
    supplements,
  }
}
"#
    .to_string()
}

/* ---------- MiniMax Coding Plan ---------- */

fn minimax_script() -> String {
    r#"// MiniMax 编程套餐：/v1/api/openplatform/coding_plan/remains
// model_remains[] 只取 model_name == 'general'（video 等非编程额度跳过）
// 窗口按 current_*_status 门控：1 正常 / 2 已耗尽 / 3 不限量
//   3 = 不限量 → 不展示（无周限额的套餐 remaining 恒 100，是假数据）
//   2 = 已耗尽 → 保留并按 100% 展示（打满的瞬间不能让整档消失）
// 百分比是 current_*_remaining_percent（剩余），要反转为已用。
function extract(response) {
  const items = response.model_remains ?? []
  const item = items.find((entry) => entry.model_name === 'general')
  if (!item) return { planName: '', accountLabel: '', metrics: [], supplements: [] }
  const num = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  const metrics = []
  const windows = [
    { key: 'fiveHour', remaining: 'current_interval_remaining_percent', status: 'current_interval_status', reset: 'end_time' },
    { key: 'week', remaining: 'current_weekly_remaining_percent', status: 'current_weekly_status', reset: 'weekly_end_time' },
  ]
  for (const win of windows) {
    const status = num(item[win.status])
    // 只有 3（不限量）表示套餐没有这个窗口
    if (status === 3) continue
    let usedPercent
    if (status === 2) {
      // 已耗尽：服务端可能省略或滞后百分比，按 100% 展示
      usedPercent = 100
    } else {
      const remaining = num(item[win.remaining])
      if (remaining === undefined) continue
      usedPercent = 100 - remaining
    }
    metrics.push({
      key: win.key, kind: 'percent', window: win.key, unit: '%',
      usedPercent, resetsAt: num(item[win.reset]),
    })
  }
  return {
    planName: 'MiniMax Coding Plan',
    accountLabel: '',
    metrics,
    supplements: [],
  }
}
"#
    .to_string()
}

/* ---------- StepFun Step Plan ---------- */

/// StepFun 默认脚本：国内站（`international = false`）与国际站各一份。
///
/// 两份的**提取逻辑完全相同**，差别只在头部注释里写死的接口地址——用户
/// 看得见自己这一份打的是哪个站，也能照着改（改坏了点「恢复默认」）。
/// 真正发请求的地址仍由 Rust 的 `endpoints()` 决定（控制台域名、appid、
/// Cookie 头都归它管），这里的地址块是**说明性**的：让脚本自解释。
fn step_script(international: bool) -> String {
    let (site, api, console) = if international {
        ("国际站", "https://api.stepfun.ai", "https://platform.stepfun.ai")
    } else {
        ("国内站", "https://api.stepfun.com", "https://platform.stepfun.com")
    };
    format!(
        r#"// StepFun（阶跃星辰）Step Plan · {site}
// 接口地址（本脚本对应的站点；实际请求由应用按此站点发出）：
//   控制台（订阅额度，登录态）  {console}/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit
//   账户中心（按量余额，Key）   {api}/v1/accounts
// 两套套餐形状，按响应里哪个字段有效就走哪套（不猜 plan_family）：
//   Coding Plan：five_hour_usage_left_rate / weekly_usage_left_rate 是剩余比例
//   Token Plan：速率字段全 0（= 没有窗口），改看 plan_credit_rate_limit
// credit_buckets 按 total/residual 汇总——各桶量级不同，不能把剩余比例相加。
// Token Plan 主档只给月度占比（面板「每月 · 已用 x%」，悬浮球画环）；
// 已用 / 可用积分作为补充指标跟在后面，标签说明口径，值只显示数字。
function extract(response) {{
  const num = (value) => {{
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }}
  // 0 / 负数 = 上游「没有重置时刻」的占位值，不能当时间戳传给应用
  const ts = (value) => {{
    const n = num(value)
    return n !== undefined && n > 0 ? n : undefined
  }}
  const body = response.rate ?? {{}}
  const metrics = []
  const supplements = []

  // ---- Step Plan 订阅额度 ----
  const fiveHourReset = num(body.five_hour_usage_reset_time)
  const weeklyReset = num(body.weekly_usage_reset_time)
  const fiveHourLeft = num(body.five_hour_usage_left_rate)
  const weeklyLeft = num(body.weekly_usage_left_rate)
  // 有重置时刻才算真有这个窗口（Token Plan 把两个字段与时刻全置 0）
  if (fiveHourReset !== undefined && fiveHourReset > 0 && fiveHourLeft !== undefined) {{
    metrics.push({{
      key: 'fiveHour', kind: 'percent', window: 'fiveHour', unit: '%',
      usedPercent: (1 - fiveHourLeft) * 100, resetsAt: fiveHourReset,
    }})
  }}
  if (weeklyReset !== undefined && weeklyReset > 0 && weeklyLeft !== undefined) {{
    metrics.push({{
      key: 'week', kind: 'percent', window: 'week', unit: '%',
      usedPercent: (1 - weeklyLeft) * 100, resetsAt: weeklyReset,
    }})
  }}
  if (metrics.length === 0) {{
    const limit = body.plan_credit_rate_limit ?? {{}}
    const buckets = limit.credit_buckets ?? []
    // 桶里最小的正时间戳：Pro 档 subscription_credit_reset_time 恒 0，
    // 真正有值的是 expire_at（额度到期时刻），主档按时间窗显示「重置」
    const earliest = (field) => {{
      let best
      for (const bucket of buckets) {{
        const at = ts(bucket[field])
        if (at !== undefined && (best === undefined || at < best)) best = at
      }}
      return best
    }}
    const creditReset = ts(limit.subscription_credit_reset_time) ?? earliest('next_reset_at') ?? earliest('expire_at')
    let total = 0, residual = 0, valid = buckets.length > 0
    for (const bucket of buckets) {{
      const t = num(bucket.credit_total), r = num(bucket.credit_residual)
      // 任一笔不完整就整体退回比例口径：半套桶算出来的总数比没有更糟
      if (t === undefined || r === undefined || t <= 0 || r < 0 || r > t) {{ valid = false; break }}
      total += t
      residual += r
    }}
    if (valid) {{
      const used = total - residual
      // 主档只讲占比：面板「每月 · 已用 14%」，悬浮球直接画环。
      // 绝对值进补充指标，标签已说明口径（已用/可用），值只显示数字。
      metrics.push({{
        key: 'credits', kind: 'percent', window: 'month', unit: '%',
        usedPercent: total > 0 ? (used / total) * 100 : 0,
        resetsAt: creditReset,
      }})
      supplements.push(
        {{ key: 'creditsUsed', kind: 'amount', window: 'month', label: '已用积分', unit: 'Credit', remaining: used }},
        {{ key: 'creditsAvail', kind: 'amount', window: 'month', label: '可用积分', unit: 'Credit', remaining: residual }},
      )
    }} else {{
      // 桶不可用：退回复苏/加油包剩余比例（取第一个在 (0,1] 内的）
      const rate = num(limit.subscription_credit_left_rate) ?? num(limit.topup_credit_left_rate)
      if (rate !== undefined && rate > 0 && rate <= 1) {{
        metrics.push({{
          key: 'credits', kind: 'percent', window: 'month', unit: '%',
          usedPercent: (1 - rate) * 100,
          resetsAt: creditReset,
        }})
      }}
    }}
  }}

  // ---- 账户余额（按量计费，双通道的第二半） ----
  const balance = response.balance ?? {{}}
  for (const [key, field] of [['balance', 'balance'], ['cash', 'total_cash_balance'], ['voucher', 'total_voucher_balance']]) {{
    const value = num(balance[field])
    if (value !== undefined) {{
      metrics.push({{ key, kind: 'amount', window: 'none', unit: 'CNY', remaining: value }})
    }}
  }}
  return {{
    planName: response.planName ?? '',
    accountLabel: '',
    metrics,
    supplements,
  }}
}}
"#
    )
}

/* ---------- 老声明式配置 → 等价脚本 ---------- */

/// 把早期声明式请求（点路径映射）迁移成等价的提取脚本。
///
/// 只在读入老配置时跑一次；产物写入 `source.extractor`，之后 `request`
/// 就是遗留字段。`pathSpec.scale`（New API 的 500000 折算）翻译成脚本里的乘法。
///
/// 迁移是**尽力而为**：智谱 / MiniMax / StepFun 的 `request` 从来是空的
/// （它们的逻辑在 Rust 适配器里，不进声明式），所以这三家实际走
/// [`default_script`]；只有 generic-http / newapi-balance 的老配置真有内容。
///
/// `preset` 不收：迁移产物与 preset 无关（路径表怎么写的就怎么译），
/// 调用方自己知道该给哪个源迁。
pub fn migrate_request_to_script(request: &super::HttpRequestSpec) -> Option<String> {
    if request.metrics.is_empty() && request.supplements.is_empty() {
        return None;
    }
    let mut out = String::from(
        r#"// 由早期「字段映射」配置迁移生成（保留原路径与单位换算）
// firstNumber：按候选路径顺序取第一个能解析成数字的值，与旧版字段映射同语义
function firstNumber(root, paths) {
  for (const path of paths) {
    const segments = path.split('.')
    let node = root
    let ok = true
    for (const segment of segments) {
      if (node === null || node === undefined) { ok = false; break }
      if (Array.isArray(node)) { node = node[Number(segment)] }
      else if (typeof node === 'object') { node = node[segment] }
      else { ok = false; break }
    }
    if (!ok || node === null || node === undefined) continue
    const n = Number(node)
    if (Number.isFinite(n)) return n
  }
  return undefined
}
function extract(response) {
  const metrics = []
  const supplements = []
"#,
    );
    for spec in &request.metrics {
        out.push_str(&metric_block(spec, "metrics"));
    }
    for spec in &request.supplements {
        out.push_str(&metric_block(spec, "supplements"));
    }
    out.push_str("  return { planName: '', accountLabel: '', metrics, supplements }\n}\n");
    Some(out)
}

/// 一个 `MetricSpec` → JS 里往目标数组 push 一项的代码。
///
/// 每个路径候选译成一个 IIFE 块：`firstNumber` 按顺序取第一个能解析的数字，
/// 与 Rust 侧 `number_at` 的语义一致（候选顺序即优先级）。
fn metric_block(spec: &super::MetricSpec, target: &str) -> String {
    let key = js_string(&spec.key);
    let kind = js_string(&spec.kind);
    let window = js_string(&spec.window);
    let label = js_string(&spec.label);
    let unit = js_string(&spec.unit);
    // scale 取三个数值字段里第一个非空的：同一档的单位换算只有一个
    let scale = spec
        .used_percent
        .scale
        .or(spec.used.scale)
        .or(spec.remaining.scale)
        .unwrap_or(1.0);
    let scale_expr = if scale == 1.0 {
        String::new()
    } else {
        format!(" * {scale}")
    };

    let mut block = format!(
        "  {{\n    const item = {{ key: '{key}', kind: '{kind}', window: '{window}', label: '{label}', unit: '{unit}' }}\n"
    );
    // (字段名, 路径候选, 是否乘 scale)
    for (field, paths) in [
        ("usedPercent", &spec.used_percent.paths),
        ("used", &spec.used.paths),
        ("total", &spec.total.paths),
        ("remaining", &spec.remaining.paths),
    ] {
        if paths.is_empty() {
            continue;
        }
        let candidates = paths
            .iter()
            .map(|path| format!("'{}'", js_string(path)))
            .collect::<Vec<_>>()
            .join(", ");
        block.push_str(&format!(
            "    item.{field} = firstNumber(response, [{candidates}]){scale_expr}\n"
        ));
    }
    if !spec.resets_at.paths.is_empty() {
        let candidates = spec
            .resets_at
            .paths
            .iter()
            .map(|path| format!("'{}'", js_string(path)))
            .collect::<Vec<_>>()
            .join(", ");
        block.push_str(&format!(
            "    item.resetsAt = firstNumber(response, [{candidates}])\n"
        ));
    }
    block.push_str(&format!("    {target}.push(item)\n  }}\n"));
    block
}

/// JS 字符串字面量转义：路径里可能有单引号或反斜杠。
fn js_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::script::run_extractor;
    use serde_json::json;

    fn source() -> QuotaSource {
        QuotaSource::default()
    }

    /// 四家 preset 都要能生成脚本，且生成的脚本必须真能跑通、产出预期的档位。
    /// 这一步是「Rust 逻辑 → JS 等价翻译」的兜底：翻译错了这里就红。
    #[test]
    fn every_builtin_preset_generates_a_runnable_script() {
        for preset in [
            super::super::adapters::PRESET_NEWAPI,
            super::super::adapters::PRESET_GENERIC,
            super::super::adapters::PRESET_ZHIPU,
            super::super::adapters::PRESET_MINIMAX,
            super::super::adapters::PRESET_STEP,
        ] {
            let script = default_script(preset, &source())
                .unwrap_or_else(|| panic!("preset {preset} 应能生成脚本"));
            assert!(
                script.contains("function extract(response)"),
                "{preset} 的脚本缺 extract 入口"
            );
            // 空响应也要能跑（不抛）——用户保存前的试查询可能拿不到数据
            run_extractor(&script, &json!({})).unwrap_or_else(|error| {
                panic!("{preset} 的默认脚本在空响应下应能跑通：{error}")
            });
        }
    }

    /// 智谱默认脚本：三元组判别 + count 落 supplements + 未知组合兜底。
    #[test]
    fn zhipu_default_script_matches_the_rust_adapter() {
        let script = default_script(super::super::adapters::PRESET_ZHIPU, &source()).unwrap();
        // 与 adapters.rs 的 fixture 同源
        let response = json!({
            "data": {
                "level": "pro",
                "limits": [
                    { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 1.0, "nextResetTime": 1777528800 },
                    { "type": "TOKENS_LIMIT", "unit": 6, "percentage": 48.0, "nextResetTime": 1778133600 },
                    { "type": "TIME_LIMIT", "usage": 100.0, "currentValue": 1.0, "nextResetTime": 1780000000 },
                    { "type": "SOMETHING_NEW", "percentage": 10.0, "nextResetTime": 1780000000 },
                ],
            },
        });
        let out = run_extractor(&script, &response).expect("智谱默认脚本应提取成功");
        assert_eq!(out.plan_name, "pro");
        assert_eq!(out.metrics.len(), 2, "5 小时 + 周（未知组合落周档）");
        assert_eq!(out.metrics[0].key, "fiveHour");
        assert_eq!(out.metrics[0].used_percent, Some(1.0));
        assert_eq!(out.metrics[1].key, "week");
        assert_eq!(out.supplements.len(), 1);
        assert_eq!(out.supplements[0].kind, "count");
        assert_eq!(out.supplements[0].label, "工具调用");
    }

    /// MiniMax 默认脚本：状态门控（3 不展示 / 2 按 100%）+ 剩余百分比反转。
    #[test]
    fn minimax_default_script_matches_the_rust_adapter() {
        let script = default_script(super::super::adapters::PRESET_MINIMAX, &source()).unwrap();

        // 正常两窗
        let response = json!({
            "model_remains": [
                { "model_name": "video", "current_interval_remaining_percent": 50.0 },
                { "model_name": "general",
                  "current_interval_remaining_percent": 60.0, "current_interval_status": 1, "end_time": 1777528800000i64,
                  "current_weekly_remaining_percent": 40.0, "current_weekly_status": 1, "weekly_end_time": 1778133600000i64 },
            ],
        });
        let out = run_extractor(&script, &response).expect("MiniMax 默认脚本应提取成功");
        assert_eq!(out.metrics.len(), 2, "只取 general，video 跳过");
        assert_eq!(out.metrics[0].key, "fiveHour");
        assert_eq!(out.metrics[0].used_percent, Some(40.0), "剩余 60 → 已用 40");
        assert_eq!(out.metrics[1].key, "week");
        assert_eq!(out.metrics[1].used_percent, Some(60.0), "剩余 40 → 已用 60");

        // 周窗不限量（status 3）→ 只剩 5 小时档
        let gated = json!({
            "model_remains": [{
                "model_name": "general",
                "current_interval_remaining_percent": 60.0, "current_interval_status": 1, "end_time": 1777528800000i64,
                "current_weekly_remaining_percent": 100.0, "current_weekly_status": 3,
            }],
        });
        let out = run_extractor(&script, &gated).expect("门控响应应能提取");
        assert_eq!(out.metrics.len(), 1, "不限量的周窗不展示");

        // 周窗耗尽（status 2）+ 百分比缺失 → 按 100% 展示，不丢档
        let exhausted = json!({
            "model_remains": [{
                "model_name": "general",
                "current_interval_remaining_percent": 60.0, "current_interval_status": 1, "end_time": 1777528800000i64,
                "current_weekly_status": 2,
            }],
        });
        let out = run_extractor(&script, &exhausted).expect("耗尽响应应能提取");
        assert_eq!(out.metrics.len(), 2, "耗尽的窗口必须保留");
        assert_eq!(out.metrics[1].used_percent, Some(100.0));
    }

    /// StepFun 默认脚本：两套套餐形状 + credit 桶汇总 + 比例回落 + 余额三档。
    #[test]
    fn step_default_script_matches_the_rust_adapter() {
        let script = default_script(super::super::adapters::PRESET_STEP, &source()).unwrap();

        // Token Plan：桶完整 → 绝对量
        let token_plan = json!({
            "rate": {
                "status": 1, "plan_family": 2,
                "five_hour_usage_left_rate": 0, "weekly_usage_left_rate": 0,
                "five_hour_usage_reset_time": 0, "weekly_usage_reset_time": 0,
                "plan_credit_rate_limit": {
                    "subscription_credit_left_rate": 0.9641,
                    "subscription_credit_reset_time": 1791000000,
                    "credit_buckets": [
                        { "credit_total": "400000000", "credit_residual": "385640000" },
                        { "credit_total": 400000000, "credit_residual": 400000000 },
                    ],
                },
            },
            "balance": { "balance": 16.00, "total_cash_balance": 50.00, "total_voucher_balance": 15.00 },
            "planName": "Plus",
        });
        let out = run_extractor(&script, &token_plan).expect("Token Plan 应提取成功");
        assert_eq!(out.plan_name, "Plus");
        // 速率字段全 0 → 不产出 fiveHour / week 两档；订阅侧只剩 credits 一档
        assert_eq!(
            out.metrics.iter().filter(|m| m.window == "month" || m.window == "fiveHour" || m.window == "week").count(),
            1,
            "速率字段全 0 不构成窗口"
        );
        assert_eq!(out.metrics[0].key, "credits");
        assert_eq!(out.metrics[0].kind, "percent", "主档只讲占比");
        assert_eq!(out.metrics[0].used_percent, Some(1.7950000000000002), "两桶汇总后的已用占比");
        // 绝对量进补充指标：已用 / 可用两档，标签说明口径
        assert_eq!(out.supplements.len(), 2, "已用积分 + 可用积分");
        assert_eq!(out.supplements[0].key, "creditsUsed");
        assert_eq!(out.supplements[0].label, "已用积分");
        assert_eq!(out.supplements[0].remaining, Some(14_360_000.0));
        assert_eq!(out.supplements[1].key, "creditsAvail");
        assert_eq!(out.supplements[1].label, "可用积分");
        assert_eq!(out.supplements[1].remaining, Some(785_640_000.0));
        // 余额三档（仍留在主配额里）
        assert_eq!(out.metrics.iter().filter(|m| m.kind == "amount").count(), 3);

        // Coding Plan：有重置时刻 → 窗口档，剩余比例反转
        let coding = json!({
            "rate": {
                "status": 1, "plan_family": 1,
                "five_hour_usage_left_rate": 0.75, "five_hour_usage_reset_time": "1777528800",
                "weekly_usage_left_rate": 0.5, "weekly_usage_reset_time": 1778133600,
            },
        });
        let out = run_extractor(&script, &coding).expect("Coding Plan 应提取成功");
        assert_eq!(out.metrics.len(), 2);
        assert_eq!(out.metrics[0].key, "fiveHour");
        assert_eq!(out.metrics[0].used_percent, Some(25.0), "剩余 0.75 → 已用 25%");
        assert_eq!(out.metrics[1].key, "week");
        assert_eq!(out.metrics[1].used_percent, Some(50.0));

        // 桶不完整 → 回落比例口径
        let partial = json!({
            "rate": {
                "status": 1, "plan_family": 2,
                "plan_credit_rate_limit": {
                    "subscription_credit_left_rate": 0.5,
                    "credit_buckets": [{ "credit_total": "400000000", "credit_residual": "999999999" }],
                },
            },
        });
        let out = run_extractor(&script, &partial).expect("桶不完整应回落比例");
        assert_eq!(out.metrics.len(), 1);
        assert_eq!(out.metrics[0].key, "credits");
        assert_eq!(out.metrics[0].kind, "percent");
        assert_eq!(out.metrics[0].used_percent, Some(50.0), "剩余 0.5 → 已用 50%");
        assert!(out.supplements.is_empty(), "桶不可信时不给绝对量");

        // Pro 档实测形状：订阅重置时刻给 0，真正有值的是桶上的 expire_at。
        // 0 不能当时间戳传下去（曾让整条源报「不是有效时间戳：0.0」），
        // 时间要回退到额度到期时刻。
        let no_reset = json!({
            "rate": {
                "status": 1, "plan_family": 2,
                "plan_credit_rate_limit": {
                    "subscription_credit_reset_time": "0",
                    "credit_buckets": [{
                        "type": 1,
                        "credit_total": "8000000000",
                        "credit_residual": "6844218567",
                        "expire_at": "1796459196",
                        "next_reset_at": "0",
                    }],
                },
            },
        });
        let out = run_extractor(&script, &no_reset).expect("resetsAt=0 不该让整条查询失败");
        assert_eq!(out.metrics[0].key, "credits");
        assert_eq!(out.metrics[0].kind, "percent");
        assert_eq!(out.metrics[0].used_percent, Some(14.447267912500001));
        let expected = super::super::extract::timestamp_to_rfc3339(&json!(1796459196));
        assert_eq!(out.metrics[0].resets_at, expected.unwrap(), "回退到桶的 expire_at");
        assert_eq!(out.supplements[0].remaining, Some(1_155_781_433.0), "已用积分");
        assert_eq!(out.supplements[1].remaining, Some(6_844_218_567.0), "可用积分");
    }

    /// 国际站脚本：头部写**自己站点的**真实地址（此前地址全在 Rust 里，
    /// 脚本里看不到，用户没法确认自己查的是哪一站），解析口径与国内站一致。
    #[test]
    fn intl_step_script_carries_its_own_site_and_parses_the_same() {
        let cn = default_script(super::super::adapters::PRESET_STEP, &source()).unwrap();
        let intl = default_script(super::super::adapters::PRESET_STEP_INTL, &source()).unwrap();

        assert!(cn.contains("api.stepfun.com"), "国内站脚本写国内站地址");
        assert!(!cn.contains("api.stepfun.ai"), "国内站脚本不带国际站地址");
        assert!(intl.contains("api.stepfun.ai"), "国际站脚本写国际站地址");
        assert!(!intl.contains("api.stepfun.com"), "国际站脚本不带国内站地址");

        // 同一份响应，两份脚本解出同样的档位（站点只影响地址，不影响口径）
        let coding = json!({
            "rate": {
                "status": 1, "plan_family": 1,
                "five_hour_usage_left_rate": 0.75, "five_hour_usage_reset_time": "1777528800",
                "weekly_usage_left_rate": 0.5, "weekly_usage_reset_time": 1778133600,
            },
        });
        let from_cn = run_extractor(&cn, &coding).expect("国内站应提取成功");
        let from_intl = run_extractor(&intl, &coding).expect("国际站应提取成功");
        assert_eq!(from_cn.metrics.len(), from_intl.metrics.len());
        assert_eq!(from_cn.metrics[0].key, from_intl.metrics[0].key);
        assert_eq!(from_cn.metrics[0].used_percent, from_intl.metrics[0].used_percent);
        assert_eq!(from_cn.metrics[1].used_percent, from_intl.metrics[1].used_percent);
    }

    /// New API 默认脚本：500000 折算 + 周用量进 supplements。
    #[test]
    fn newapi_default_script_scales_quota_and_routes_week() {
        let script = default_script(super::super::adapters::PRESET_NEWAPI, &source()).unwrap();
        let response = json!({
            "data": {
                "group": "vip",
                "username": "alice",
                "quota": 6250000,
                "used_quota": 1250000,
                "week_usage_percent": 30,
                "week_reset_at": 1777528800,
            },
        });
        let out = run_extractor(&script, &response).expect("New API 应提取成功");
        assert_eq!(out.plan_name, "vip");
        assert_eq!(out.account_label, "alice");
        assert_eq!(out.metrics.len(), 1);
        assert_eq!(out.metrics[0].kind, "amount");
        assert_eq!(out.metrics[0].remaining, Some(12.5), "6250000 × 0.000002 = 12.5");
        assert_eq!(out.metrics[0].used, Some(2.5));
        assert_eq!(out.supplements.len(), 1, "周用量是参考档");
        assert_eq!(out.supplements[0].used_percent, Some(30.0));
    }

    /// 老声明式配置迁移：路径与 scale 都要译进脚本。
    #[test]
    fn migrates_legacy_request_into_an_equivalent_script() {
        use super::super::{MetricSpec, PathSpec};
        let request = super::super::HttpRequestSpec {
            metrics: vec![MetricSpec {
                key: "balance".into(),
                kind: "amount".into(),
                window: "none".into(),
                unit: "USD".into(),
                remaining: PathSpec {
                    paths: vec!["data.quota".into()],
                    scale: Some(0.000002),
                },
                ..Default::default()
            }],
            ..Default::default()
        };
        let script = migrate_request_to_script(&request)
            .expect("有 metrics 就应迁移");
        assert!(script.contains("function extract(response)"));
        assert!(script.contains("data.quota"), "原路径要保留：{script}");
        assert!(script.contains("0.000002"), "scale 要译成乘法：{script}");

        let out = run_extractor(&script, &json!({ "data": { "quota": 6250000 } }))
            .expect("迁移出的脚本要能跑");
        assert_eq!(out.metrics.len(), 1);
        assert_eq!(out.metrics[0].remaining, Some(12.5), "折算要生效");
    }

    /// 空声明式配置不迁移（回落 preset 默认脚本）。
    #[test]
    fn empty_legacy_request_is_not_migrated() {
        let request = super::super::HttpRequestSpec::default();
        assert!(migrate_request_to_script(&request).is_none());
    }

    /// 路径里带单引号时要正确转义，否则生成的脚本是语法错的。
    #[test]
    fn migration_escapes_quotes_in_paths() {
        use super::super::{MetricSpec, PathSpec};
        let request = super::super::HttpRequestSpec {
            metrics: vec![MetricSpec {
                key: "a".into(),
                kind: "percent".into(),
                window: "none".into(),
                used_percent: PathSpec {
                    paths: vec!["data['x'].pct".into()],
                    scale: None,
                },
                ..Default::default()
            }],
            ..Default::default()
        };
        let script = migrate_request_to_script(&request).unwrap();
        run_extractor(&script, &json!({})).expect("转义后的脚本必须能编译");
    }
}
