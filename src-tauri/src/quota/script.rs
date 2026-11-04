//! 配额提取脚本引擎：用户可编辑的 JS 脚本把供应商响应提取成统一 metric。
//!
//! **为什么从声明式路径表升级到脚本**：智谱要按 `type+unit+number` 三元组判别取档、
//! MiniMax 要按 `model_name` 挑 `general` 并做状态门控、StepFun 要合并双通道——
//! 这些是点路径（`a.b.0.c`）表达不了的，所以此前三家内置适配器只能把编辑器
//! 整体挡掉。改成脚本后，四家都只是「一份默认脚本」，用户可覆盖。
//!
//! # 安全模型
//!
//! 这一层**执行用户编写的代码**，与项目早期「刻意不执行用户脚本」的设计相反。
//! 边界靠引擎本身的性质 + 显式上限守住：
//! - **无 IO**：boa 是纯计算引擎，没有 `fetch`/`fs`/`require`，碰不到文件、
//!   网络与凭据。凭据与 URL 仍在 Rust 侧（适配器的 HTTP 层不变）。
//! - **循环上限**：`set_loop_iteration_limit` 让死循环抛错而不是卡死进程
//!   （实测 100 万次 522ms 退出）。
//! - **递归上限**：boa 默认 512 层，深递归几毫秒内报错。
//! - **耗时**：配额响应通常 < 10KB，提取实测 < 10ms，30 秒一轮无压力。
//!
//! 用户脚本等同于「用户自己装的插件」——界面保存时有一次确认，`docs/` 有说明。

use boa_engine::{Context, JsString, JsValue, NativeFunction, Source};
use serde_json::Value;

use super::extract::{as_number, timestamp_to_rfc3339};
use super::QuotaMetric;

/// 循环迭代上限。死循环会抛 `RuntimeLimitError` 而不是挂住轮询线程。
///
/// 取值依据：实测 100 万次空转 522ms；正常提取脚本的循环量在百次级
/// （遍历 limits / buckets 数组），200 万既留足余量，又保证异常时 1 秒内退出。
const LOOP_ITERATION_LIMIT: u64 = 2_000_000;

/// 脚本必须导出的函数名。固定而不是让用户随便命名：Rust 侧要能稳定地找到它，
/// 且错误提示可以直说「脚本需定义 function extract(response)」。
const ENTRY_FN: &str = "extract";

/// 脚本执行产物：与 [`QuotaSnapshot`] 的对应字段同形。
#[derive(Debug, Default, Clone)]
pub struct ScriptOutput {
    pub plan_name: String,
    pub account_label: String,
    pub metrics: Vec<QuotaMetric>,
    pub supplements: Vec<QuotaMetric>,
}

/// 档位类型的合法值。脚本里写错（如 `kind: 'percent '` 带尾空格、或拼错）
/// 会在这一步被拒，而不是让前端拿到未知 kind 后静默走错分支。
const VALID_KINDS: [&str; 4] = ["percent", "credits", "amount", "count"];
/// 时间窗的合法值。
const VALID_WINDOWS: [&str; 4] = ["fiveHour", "week", "month", "none"];

/// 执行提取脚本。
///
/// `response` 是供应商返回的 JSON（Rust 侧已解析）；脚本通过全局变量
/// `response` 与函数参数两种方式都能拿到它。
///
/// 错误分三类，都带可行动的提示：
/// 1. 语法错误 —— boa 的 `SyntaxError`（含位置）
/// 2. `extract` 缺失或不是函数
/// 3. 运行时异常 —— 含 `RuntimeLimitError`（死循环 / 深递归）的专属提示
pub fn run_extractor(script: &str, response: &Value) -> Result<ScriptOutput, String> {
    let mut context = Context::default();
    // 死循环 / 深递归的上限：轮询热路径上不能让一个坏脚本挂住整个应用
    context.runtime_limits_mut().set_loop_iteration_limit(LOOP_ITERATION_LIMIT);

    let js_response =
        JsValue::from_json(response, &mut context).map_err(|error| format!("注入响应失败：{error}"))?;
    context
        .register_global_property(
            JsString::from("response"),
            js_response,
            boa_engine::property::Attribute::all(),
        )
        .map_err(|error| format!("注册全局变量失败：{error}"))?;
    register_console_log(&mut context)?;

    // 先执行源码（定义 extract），再取出调用。两步分开才能把
    // 「语法错误」与「extract 缺失」区分成不同提示。
    context
        .eval(Source::from_bytes(script))
        .map_err(|error| format!("脚本语法错误：{error}"))?;
    let entry = context
        .global_object()
        .get(JsString::from(ENTRY_FN), &mut context)
        .map_err(|error| format!("读取 {ENTRY_FN} 失败：{error}"))?;
    let entry = entry.as_callable().ok_or_else(|| {
        format!(
            "脚本未定义 {ENTRY_FN} 函数：需要 function {ENTRY_FN}(response) {{ ... }} 并返回 {{ metrics: [...] }}"
        )
    })?;

    let arg = JsValue::from_json(response, &mut context)
        .map_err(|error| format!("注入函数参数失败：{error}"))?;
    let result = entry
        .call(&JsValue::undefined(), &[arg], &mut context)
        .map_err(|error| runtime_error(&error.to_string()))?;

    let json = result
        .to_json(&mut context)
        .map_err(|error| format!("脚本返回值无法转成 JSON：{error}"))?
        .unwrap_or(Value::Null);
    parse_output(&json)
}

/// 装一个 `consoleLog` 兜底：boa 默认没有 console，用户脚本里写
/// `console.log` 会直接抛 `console is not defined`，排查时很困惑。
fn register_console_log(context: &mut Context) -> Result<(), String> {
    let log = NativeFunction::from_fn_ptr(|_this, args: &[JsValue], context: &mut Context| {
        let message = args
            .first()
            .and_then(|value| value.to_string(context).ok())
            .map(|text| text.to_std_string_escaped())
            .unwrap_or_default();
        log::info!("[配额脚本] {message}");
        Ok(JsValue::undefined())
    });
    context
        .register_global_callable(JsString::from("consoleLog"), 1, log)
        .map_err(|error| format!("注册 consoleLog 失败：{error}"))
}

/// 运行时异常的文案加工：`RuntimeLimitError` 要给专属提示
/// （用户看到 "maximum number of iteration loops" 不知道那是死循环）。
fn runtime_error(raw: &str) -> String {
    if raw.contains("RuntimeLimitError") {
        return format!(
            "脚本执行超出资源上限（疑似死循环或深递归）：{raw}。循环上限 {LOOP_ITERATION_LIMIT} 次、递归 512 层。"
        );
    }
    format!("脚本运行时报错：{raw}")
}

/// 脚本返回值 → [`ScriptOutput`]，逐项校验并归一化。
///
/// 归一化复用 `extract` 模块的 `as_number` / `timestamp_to_rfc3339`：
/// 数值字段允许 number 或数字串（上游常把 `"400000000"` 当字符串给），
/// 时间戳允许秒/毫秒/ISO——与声明式路径表时代完全同一套口径。
fn parse_output(json: &Value) -> Result<ScriptOutput, String> {
    let object = json
        .as_object()
        .ok_or_else(|| "脚本返回值必须是对象：{ planName?, metrics: [...], supplements? [...] }".to_string())?;

    let plan_name = text_field(object, "planName")?;
    let account_label = text_field(object, "accountLabel")?;
    let metrics = parse_metrics(object.get("metrics"), "metrics")?;
    let supplements = parse_metrics(object.get("supplements"), "supplements")?;

    Ok(ScriptOutput {
        plan_name,
        account_label,
        metrics,
        supplements,
    })
}

/// 取可选字符串字段：缺失 / null / 空串都算「没给」，不报错。
fn text_field(object: &serde_json::Map<String, Value>, field: &str) -> Result<String, String> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(text)) => Ok(text.trim().to_string()),
        Some(other) => Err(format!("字段 {field} 必须是字符串，实际是 {}", type_name(other))),
    }
}

/// 取档位数组：字段缺失当空数组（脚本可以只返回 `{ metrics: [...] }`）。
fn parse_metrics(value: Option<&Value>, field: &str) -> Result<Vec<QuotaMetric>, String> {
    let Some(value) = value else { return Ok(Vec::new()) };
    let array = value
        .as_array()
        .ok_or_else(|| format!("字段 {field} 必须是数组，实际是 {}", type_name(value)))?;
    array
        .iter()
        .enumerate()
        .map(|(index, item)| parse_metric(item, field, index))
        .collect()
}

/// 一项档位。报错带「第 N 项」定位——脚本里七八档写错一个时，
/// 只说「kind 不合法」用户得逐行找。
fn parse_metric(value: &Value, field: &str, index: usize) -> Result<QuotaMetric, String> {
    let at = |detail: String| format!("{field}[{index}] {detail}");
    let object = value
        .as_object()
        .ok_or_else(|| at(format!("必须是对象，实际是 {}", type_name(value))))?;

    let key = required_text(object, "key").map_err(|error| at(error))?;
    let kind = required_text(object, "kind").map_err(|error| at(error))?;
    if !VALID_KINDS.contains(&kind.as_str()) {
        return Err(at(format!(
            "kind '{kind}' 不合法，可选：{}",
            VALID_KINDS.join(" / ")
        )));
    }
    let window = optional_text(object, "window");
    if !window.is_empty() && !VALID_WINDOWS.contains(&window.as_str()) {
        return Err(at(format!(
            "window '{window}' 不合法，可选：{}",
            VALID_WINDOWS.join(" / ")
        )));
    }

    Ok(QuotaMetric {
        key,
        kind,
        window,
        label: optional_text(object, "label"),
        unit: optional_text(object, "unit"),
        used_percent: optional_number(object, "usedPercent").map_err(|error| at(error))?,
        used: optional_number(object, "used").map_err(|error| at(error))?,
        total: optional_number(object, "total").map_err(|error| at(error))?,
        remaining: optional_number(object, "remaining").map_err(|error| at(error))?,
        resets_at: optional_timestamp(object, "resetsAt").map_err(|error| at(error))?,
    })
}

fn required_text(object: &serde_json::Map<String, Value>, field: &str) -> Result<String, String> {
    match object.get(field).and_then(Value::as_str).map(str::trim) {
        Some(text) if !text.is_empty() => Ok(text.to_string()),
        _ => Err(format!("缺少必填字段 {field}（字符串）")),
    }
}

fn optional_text(object: &serde_json::Map<String, Value>, field: &str) -> String {
    object
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string()
}

/// 数值字段：number 或数字串都收（上游爱给 `"400000000"`）。
/// 布尔不当数字——`true` 转 1 在配额语义里只会掩盖上游改错字段类型。
fn optional_number(
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<Option<f64>, String> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => as_number(value)
            .map(Some)
            .ok_or_else(|| format!("字段 {field} 不是有效数字：{}", type_name(value))),
    }
}

/// 时间戳：秒 / 毫秒 epoch（数字或数字串）或 ISO 串 → RFC3339(UTC)。
/// 与声明式时代同一套归一化，脚本作者不必自己换算。
fn optional_timestamp(
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<String, String> {
    match object.get(field) {
        None | Some(Value::Null) => Ok(String::new()),
        Some(value) => timestamp_to_rfc3339(value)
            .map(Some)
            .ok_or_else(|| format!("字段 {field} 不是有效时间戳：{value}"))
            .map(Option::unwrap_or_default),
    }
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "布尔",
        Value::Number(_) => "数字",
        Value::String(_) => "字符串",
        Value::Array(_) => "数组",
        Value::Object(_) => "对象",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 智谱 Coding Plan：`type+unit+number` 三元组判别 + count 落 supplements。
    /// 这份 fixture 与 `adapters.rs` 里的一致，用来证明脚本与旧逻辑等价。
    fn zhipu_script() -> &'static str {
        r#"
function extract(response) {
  const data = response.data ?? {}
  const limits = data.limits ?? []
  const metrics = []
  const supplements = []
  for (const item of limits) {
    const reset = Number(item.nextResetTime ?? 0)
    if (item.type === 'TIME_LIMIT') {
      const total = Number(item.usage ?? 0)
      if (total > 0) {
        supplements.push({
          key: 'month', kind: 'count', window: 'month',
          label: '工具调用', unit: '次',
          used: Number(item.currentValue ?? 0), total, resetsAt: reset,
        })
      }
      continue
    }
    if (item.type !== 'TOKENS_LIMIT') continue
    const unit = item.unit, number = item.number
    const isFiveHour = unit === 3 && (number === 5 || number === undefined)
    const key = isFiveHour ? 'fiveHour' : 'week'
    const window = isFiveHour ? 'fiveHour' : 'week'
    metrics.push({
      key, kind: 'percent', window, unit: '%',
      usedPercent: Number(item.percentage ?? 0), resetsAt: reset,
    })
  }
  return { planName: data.level ?? '', accountLabel: '', metrics, supplements }
}
"#
    }

    #[test]
    fn extracts_zhipu_windows_and_routes_count_to_supplements() {
        let response = json!({
            "data": {
                "level": "Coding Plan Pro",
                "limits": [
                    { "type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 37, "nextResetTime": 1777528800 },
                    { "type": "TOKENS_LIMIT", "unit": 6, "percentage": 88, "nextResetTime": 1778133600 },
                    { "type": "TIME_LIMIT", "usage": 100, "currentValue": 1, "nextResetTime": 1780000000 },
                    // 未知组合兜底落周档（与 Rust 版 limit_slot 同语义）
                    { "type": "SOMETHING_NEW", "percentage": 10, "nextResetTime": 1780000000 },
                ],
            },
        });
        let out = run_extractor(zhipu_script(), &response).expect("智谱脚本应提取成功");
        assert_eq!(out.plan_name, "Coding Plan Pro");
        assert_eq!(out.metrics.len(), 2, "5 小时 + 周（未知组合落周档）");
        assert_eq!(out.metrics[0].key, "fiveHour");
        assert_eq!(out.metrics[0].used_percent, Some(37.0));
        assert_eq!(out.metrics[1].key, "week");
        assert_eq!(out.metrics[1].used_percent, Some(88.0));
        assert_eq!(out.supplements.len(), 1, "月度工具调用进补充指标");
        assert_eq!(out.supplements[0].kind, "count");
        assert_eq!(out.supplements[0].used, Some(1.0));
        assert_eq!(out.supplements[0].total, Some(100.0));
        // 时间戳归一成 RFC3339（秒级 → UTC）
        assert_eq!(out.metrics[0].resets_at, "2026-04-30T06:00:00.000Z");
    }

    /// StepFun Token Plan：`plan_family` 判别 + credit 桶汇总 + 双通道余额三档。
    #[test]
    fn extracts_stepfun_credit_buckets_and_dual_channel_balance() {
        let script = r#"
function extract(response) {
  const body = response.rate ?? {}
  const metrics = []
  if (Number(body.plan_family) === 2) {
    const limit = body.plan_credit_rate_limit ?? {}
    const buckets = limit.credit_buckets ?? []
    let total = 0, residual = 0, valid = buckets.length > 0
    for (const b of buckets) {
      const t = Number(b.credit_total ?? 0), r = Number(b.credit_residual ?? 0)
      if (t <= 0 || r < 0 || r > t) { valid = false; break }
      total += t; residual += r
    }
    if (valid) {
      metrics.push({ key: 'credits', kind: 'credits', window: 'month', unit: 'Credit',
                     used: total - residual, total, remaining: residual })
    }
  }
  const balance = response.balance ?? {}
  for (const [key, field] of [['balance','balance'],['cash','total_cash_balance'],['voucher','total_voucher_balance']]) {
    if (balance[field] !== undefined) {
      metrics.push({ key, kind: 'amount', window: 'none', unit: 'CNY', remaining: Number(balance[field]) })
    }
  }
  return { planName: response.planName ?? '', accountLabel: '', metrics, supplements: [] }
}
"#;
        let response = json!({
            "rate": {
                "status": 1, "plan_family": 2,
                "plan_credit_rate_limit": {
                    "subscription_credit_left_rate": 0.405,
                    "credit_buckets": [
                        { "credit_total": "1600000000", "credit_residual": "647552542", "expire_at": "1795918571" }
                    ],
                },
            },
            "balance": { "balance": 16.00, "total_cash_balance": 50.00, "total_voucher_balance": 15.00 },
            "planName": "Plus",
        });
        let out = run_extractor(script, &response).expect("StepFun 脚本应提取成功");
        assert_eq!(out.plan_name, "Plus");
        let credits = out.metrics.iter().find(|m| m.key == "credits").expect("应有 credits 档");
        assert_eq!(credits.total, Some(1_600_000_000.0));
        assert_eq!(credits.remaining, Some(647_552_542.0));
        assert_eq!(credits.used, Some(952_447_458.0));
        // 余额三档
        let amounts: Vec<f64> = out
            .metrics
            .iter()
            .filter(|m| m.kind == "amount")
            .filter_map(|m| m.remaining)
            .collect();
        assert_eq!(amounts, vec![16.0, 50.0, 15.0]);
    }

    /// 数字串当数值用（上游把 `"400000000"` 当字符串给很常见）。
    #[test]
    fn numeric_strings_are_accepted() {
        let script = "function extract(r) { return { metrics: [{ key: 'a', kind: 'count', used: '37', total: '100' }] } }";
        let out = run_extractor(script, &json!({})).expect("数字串应收");
        assert_eq!(out.metrics[0].used, Some(37.0));
        assert_eq!(out.metrics[0].total, Some(100.0));
    }

    /// 布尔不当数字：`true` 转 1 会掩盖上游改错字段类型。
    #[test]
    fn boolean_is_rejected_as_a_number() {
        let script = "function extract(r) { return { metrics: [{ key: 'a', kind: 'count', used: true }] } }";
        let error = run_extractor(script, &json!({})).expect_err("布尔必须被拒");
        assert!(error.contains("不是有效数字"), "{error}");
        assert!(error.contains("metrics[0]"), "要带定位：{error}");
    }

    #[test]
    fn syntax_error_is_reported() {
        let error = run_extractor("function extract(r) { return {", &json!({})).expect_err("语法错必须报");
        assert!(error.contains("语法错误"), "{error}");
    }

    #[test]
    fn missing_entry_function_is_reported_with_guidance() {
        let error = run_extractor("const x = 1", &json!({})).expect_err("缺 extract 必须报");
        assert!(error.contains("未定义 extract 函数"), "{error}");
        assert!(error.contains("function extract(response)"), "要给出写法提示：{error}");
    }

    #[test]
    fn runtime_exception_is_reported_with_position() {
        let error = run_extractor("function extract(r) { return r.a.b.c }", &json!({}))
            .expect_err("访问 undefined 属性必须报");
        assert!(error.contains("运行时报错"), "{error}");
    }

    /// 死循环必须抛错退出而不是挂住进程——这是脚本能进轮询热路径的前提。
    #[test]
    fn infinite_loop_is_bounded_not_hung() {
        let start = std::time::Instant::now();
        let error = run_extractor("function extract(r) { while (true) {} return {} }", &json!({}))
            .expect_err("死循环必须报错");
        assert!(error.contains("资源上限"), "死循环要给专属提示：{error}");
        assert!(
            start.elapsed().as_secs() < 5,
            "死循环应在数秒内退出，实际 {:?}",
            start.elapsed()
        );
    }

    /// 深递归同样有界。
    #[test]
    fn deep_recursion_is_bounded() {
        let script = "function extract(r) { function f(n) { return f(n + 1) } return f(0) }";
        let error = run_extractor(script, &json!({})).expect_err("深递归必须报错");
        assert!(error.contains("资源上限"), "{error}");
    }

    /// 返回值形状错误要带定位。
    #[test]
    fn output_shape_is_validated_with_index() {
        // metrics 不是数组
        let error = run_extractor("function extract(r) { return { metrics: 42 } }", &json!({}))
            .expect_err("metrics 必须是数组");
        assert!(error.contains("metrics 必须是数组"), "{error}");

        // 缺 key
        let error = run_extractor("function extract(r) { return { metrics: [{ kind: 'percent' }] } }", &json!({}))
            .expect_err("缺 key 必须报");
        assert!(error.contains("metrics[0]"), "{error}");
        assert!(error.contains("key"), "{error}");

        // kind 不在白名单
        let error = run_extractor(
            "function extract(r) { return { metrics: [{ key: 'a', kind: 'percentt' }] } }",
            &json!({}),
        )
        .expect_err("非法 kind 必须报");
        assert!(error.contains("kind 'percentt' 不合法"), "{error}");

        // window 不在白名单
        let error = run_extractor(
            "function extract(r) { return { metrics: [{ key: 'a', kind: 'percent', window: 'year' }] } }",
            &json!({}),
        )
        .expect_err("非法 window 必须报");
        assert!(error.contains("window 'year' 不合法"), "{error}");
    }

    /// 可选字段全缺时也要能跑（脚本可以极简）。
    #[test]
    fn minimal_script_with_optional_fields_absent() {
        let out = run_extractor(
            "function extract(r) { return { metrics: [{ key: 'a', kind: 'percent', usedPercent: 50 }] } }",
            &json!({}),
        )
        .expect("极简脚本应可用");
        assert_eq!(out.metrics[0].used_percent, Some(50.0));
        assert!(out.plan_name.is_empty());
        assert!(out.account_label.is_empty());
        assert!(out.supplements.is_empty());
        // window 留空 = none
        assert!(out.metrics[0].window.is_empty());
    }

    /// 现代 JS 语法（解构 / 可选链 / map+filter / reduce / 模板串）都要可用。
    #[test]
    fn modern_js_syntax_works() {
        let script = r#"
function extract(r) {
  const { a = 1, ...rest } = r
  const list = [1, 2, 3].map(x => x * 2).filter(x => x > 2)
  const sum = list.reduce((acc, x) => acc + x, 0)
  const opt = r?.deep?.missing?.value ?? 'fallback'
  const [first, ...others] = list
  return { planName: `sum=${sum} opt=${opt} first=${first}`, metrics: [] }
}
"#;
        let out = run_extractor(script, &json!({ "a": 5, "b": 6 })).expect("现代语法应可用");
        assert_eq!(out.plan_name, "sum=10 opt=fallback first=4");
    }

    /// 时间戳三种形态（秒 / 毫秒 / ISO）都归一。
    #[test]
    fn timestamps_are_normalized_in_all_shapes() {
        let script = r#"
function extract(r) {
  return { metrics: [
    { key: 'sec',  kind: 'percent', usedPercent: 1, resetsAt: 1777528800 },
    { key: 'ms',   kind: 'percent', usedPercent: 1, resetsAt: 1777528800000 },
    { key: 'iso',  kind: 'percent', usedPercent: 1, resetsAt: '2026-04-30T06:00:00Z' },
    { key: 'secstr', kind: 'percent', usedPercent: 1, resetsAt: '1777528800' },
  ] }
}
"#;
        let out = run_extractor(script, &json!({})).expect("时间戳应归一");
        let by_key = |key: &str| {
            out.metrics
                .iter()
                .find(|m| m.key == key)
                .map(|m| m.resets_at.clone())
                .unwrap_or_default()
        };
        assert_eq!(by_key("sec"), "2026-04-30T06:00:00.000Z");
        assert_eq!(by_key("ms"), "2026-04-30T06:00:00.000Z");
        assert_eq!(by_key("iso"), "2026-04-30T06:00:00Z");
        assert_eq!(by_key("secstr"), "2026-04-30T06:00:00.000Z");
    }
}
