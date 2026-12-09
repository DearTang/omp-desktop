//! 声明式取值层：把任意供应商的响应 JSON 按「点路径 + 候选顺序」抽成统一 metric。
//!
//! 这一层刻意不执行用户脚本（cc-switch 用的是 JS extractor）：
//! 路径表是纯数据，能离线跑单测，也不会在 Rust 侧开出任意代码执行面。

use serde_json::Value;

use super::{PathSpec, QuotaSnapshot};

/// 点路径取值：`a.b.0.c`，段为纯数字时按下标进数组。
/// 找不到、类型对不上、中途遇到非容器都返回 None（不回溯，不 panic）。
pub fn value_at<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut node = root;
    for segment in path.split('.').filter(|part| !part.is_empty()) {
        node = match node {
            Value::Object(map) => map.get(segment)?,
            Value::Array(items) => {
                let index: usize = segment.parse().ok()?;
                items.get(index)?
            }
            _ => return None,
        };
    }
    Some(node)
}

/// 数值归一：JSON 数字与「可解析成数字的字符串」都收。
/// 布尔不当数字（`true` 转 1 在配额语义里只会掩盖上游改错字段类型）。
pub fn as_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64().filter(|n| n.is_finite()),
        Value::String(text) => text.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
        _ => None,
    }
}

/// 非空字符串：trim 后不空才算命中（供应商爱给 `""` 占位）。
pub fn as_text(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

/// 按候选路径顺序取第一个能解析成数字的值，再乘 scale。
/// `scale` 是单位换算（New API 的 quota 是 500000 一单位，得乘 0.000002 才是金额）。
pub fn number_at(root: &Value, spec: &PathSpec) -> Option<f64> {
    for path in &spec.paths {
        let Some(node) = value_at(root, path) else {
            continue;
        };
        let Some(number) = as_number(node) else {
            continue;
        };
        let scaled = number * spec.scale.unwrap_or(1.0);
        if scaled.is_finite() {
            return Some(scaled);
        }
    }
    None
}

pub fn text_at(root: &Value, paths: &[String]) -> Option<String> {
    for path in paths {
        let Some(node) = value_at(root, path) else {
            continue;
        };
        if let Some(text) = as_text(node) {
            return Some(text);
        }
    }
    None
}

/// 时间戳归一：ms / s epoch（数字或数字串）或 ISO 串 → RFC3339(UTC)。
/// 纯展示用途，解析不出来就当「供应商没给重置时间」，不报错。
pub fn timestamp_to_rfc3339(value: &Value) -> Option<String> {
    if let Some(millis) = as_number(value) {
        if millis <= 0.0 {
            return None;
        }
        // 秒级（10 位）与毫秒级（13 位）差 1000 倍，按**量级**判别而不是按来源判别：
        // 上游各家写法不一，让用户再选一次「这次的时间戳是秒还是毫秒」只会更糟。
        return Some(if millis < 1.0e11 {
            // 秒 → 毫秒：millis_to_rfc3339 的入参就是毫秒
            millis_to_rfc3339((millis * 1000.0) as i64)
        } else {
            // 已经是毫秒，小数部分补成毫秒余数（不要再乘 1000）
            let frac = ((millis.fract().abs() * 1000.0).round()) as i64;
            millis_to_rfc3339(millis as i64 + frac)
        });
    }
    let text = as_text(value)?;
    // 上游已给标准 ISO：原样透传（避免时区二次搬运）
    if text.contains('T') || text.contains('-') {
        return Some(text);
    }
    None
}

/// 毫秒时间戳 → RFC3339(UTC)。不引入 chrono：手拼 ISO 字符串。
pub fn millis_to_rfc3339(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// 现在时刻（RFC3339 UTC），作 fetchedAt。
pub fn now_rfc3339() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    millis_to_rfc3339(ms)
}

/// 归一化：把适配器抽出来的原始 metric 收敛成**唯一自洽**的形状。
///
/// 三件事，顺序不能换：
/// 1. `usedPercent` 是唯一真源 —— 绝对量（次数/金额/积分）按 used/total 推出来。
///    环、百分比文案、颜色阈值全都只读它，used/total 与百分比两处各算一遍必然漂移。
/// 2. `remaining` 缺失时用 total-used 补（余额类供应商常常只给 used+total）。
/// 3. 四个数值全空的 metric 直接丢掉：上游字段改名时宁可少一行，
///    也不要给托盘/面板塞一行全是「—」的空档位。
pub fn normalize(snapshot: &mut QuotaSnapshot) {
    let mut kept = Vec::with_capacity(snapshot.metrics.len());
    for mut metric in std::mem::take(&mut snapshot.metrics) {
        // total<=0 的「已用/总量」除法没意义（余额类供应商给 total=0 占位很常见）
        let total = metric.total.filter(|value| *value > 0.0);
        if metric.used_percent.is_none() {
            if let Some(used) = metric.used {
                metric.used_percent = total.map(|total| (used / total * 100.0).clamp(0.0, 100.0));
            }
        }
        if metric.remaining.is_none() {
            if let (Some(used), Some(total)) = (metric.used, total) {
                metric.remaining = Some((total - used).max(0.0));
            }
        }
        if metric.kind == "percent" && metric.unit.is_empty() {
            metric.unit = "%".to_string();
        }
        if metric.used_percent.is_none()
            && metric.used.is_none()
            && metric.total.is_none()
            && metric.remaining.is_none()
        {
            continue;
        }
        kept.push(metric);
    }
    snapshot.metrics = kept;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::QuotaMetric;
    use serde_json::json;

    fn spec(paths: &[&str], scale: Option<f64>) -> PathSpec {
        PathSpec {
            paths: paths.iter().map(|p| p.to_string()).collect(),
            scale,
        }
    }

    fn metric(kind: &str, window: &str, used: Option<f64>, total: Option<f64>) -> QuotaMetric {
        QuotaMetric {
            key: "k".into(),
            kind: kind.into(),
            window: window.into(),
            label: String::new(),
            unit: String::new(),
            used_percent: None,
            used,
            total,
            remaining: None,
            resets_at: String::new(),
        }
    }

    fn snapshot_of(metrics: Vec<QuotaMetric>) -> QuotaSnapshot {
        QuotaSnapshot {
            provider_id: "p".into(),
            provider_name: "p".into(),
            plan_name: String::new(),
            base_url: String::new(),
            account_label: String::new(),
            metrics,
            supplements: Vec::new(),
            fetched_at: String::new(),
            error: String::new(),
            account_profile: String::new(),
            capture_template: String::new(),
        }
    }

    #[test]
    fn dot_path_walks_objects_and_array_indexes() {
        let root = json!({ "data": { "limits": [ { "type": "TIME_LIMIT", "usage": 100 } ] } });
        assert_eq!(
            value_at(&root, "data.limits.0.type").and_then(Value::as_str),
            Some("TIME_LIMIT")
        );
        assert_eq!(
            number_at(&root, &spec(&["data.limits.0.usage"], None)),
            Some(100.0)
        );
    }

    #[test]
    fn missing_path_and_wrong_shape_return_none() {
        let root = json!({ "data": { "n": 1 }, "list": [1, 2] });
        assert!(value_at(&root, "data.missing").is_none());
        assert!(
            value_at(&root, "data.0").is_none(),
            "对象上的纯数字段不是下标"
        );
        assert!(value_at(&root, "list.9").is_none());
        assert!(value_at(&root, "data.n.deeper").is_none(), "标量后不再下钻");
        assert!(value_at(&root, "").is_some(), "空路径指根节点，不 panic");
    }

    #[test]
    fn candidate_paths_fall_through_to_the_first_numeric_hit() {
        let root = json!({ "a": { "b": "not-a-number" }, "c": { "d": "12.5" } });
        assert_eq!(
            number_at(&root, &spec(&["a.b", "c.d", "a.b.c"], None)),
            Some(12.5),
            "前一候选取不到数就顺延，且数字字符串也算命中"
        );
    }

    #[test]
    fn scale_converts_raw_units() {
        // New API：quota 500000 = 1 美元
        let root = json!({ "data": { "quota": 2_500_000 } });
        assert_eq!(
            number_at(&root, &spec(&["data.quota"], Some(0.000002))),
            Some(5.0)
        );
    }

    #[test]
    fn booleans_are_not_numbers() {
        let root = json!({ "ok": true, "n": 7 });
        assert_eq!(
            number_at(&root, &spec(&["ok", "n"], None)),
            Some(7.0),
            "true 不能当 1 参与配额计算"
        );
    }

    #[test]
    fn timestamps_accept_ms_seconds_and_iso() {
        assert_eq!(
            timestamp_to_rfc3339(&json!(1_757_000_000_000i64)),
            Some("2025-09-04T15:33:20.000Z".to_string())
        );
        assert_eq!(
            timestamp_to_rfc3339(&json!(1_757_000_000i64)),
            Some("2025-09-04T15:33:20.000Z".to_string()),
            "10 位按秒处理，不按毫秒处理"
        );
        assert_eq!(
            timestamp_to_rfc3339(&json!("1757000000000")),
            Some("2025-09-04T15:33:20.000Z".to_string()),
            "数字字符串也走同一条判定"
        );
        assert_eq!(
            timestamp_to_rfc3339(&json!("2026-01-02T03:04:05Z")),
            Some("2026-01-02T03:04:05Z".to_string())
        );
        assert!(timestamp_to_rfc3339(&json!(0)).is_none());
        assert!(timestamp_to_rfc3339(&json!("soon")).is_none());
    }

    #[test]
    fn normalize_derives_percent_and_remaining_from_absolute_pair() {
        let mut snapshot = snapshot_of(vec![metric("count", "fiveHour", Some(37.0), Some(100.0))]);
        normalize(&mut snapshot);
        let m = &snapshot.metrics[0];
        assert_eq!(m.used_percent, Some(37.0));
        assert_eq!(m.remaining, Some(63.0));
    }

    #[test]
    fn normalize_keeps_direct_percent_untouched() {
        let mut snapshot = snapshot_of(vec![metric("percent", "week", Some(88.0), Some(100.0))]);
        snapshot.metrics[0].used_percent = Some(88.0);
        normalize(&mut snapshot);
        assert_eq!(snapshot.metrics[0].used_percent, Some(88.0));
    }

    #[test]
    fn normalize_keeps_absolute_row_but_drops_fully_empty_one() {
        let mut snapshot = snapshot_of(vec![
            metric("count", "fiveHour", None, None), // 上游字段改名 → 整行空
            metric("count", "week", Some(3.0), Some(0.0)), // total=0 占位：推不出占比，但绝对量还能显示
        ]);
        normalize(&mut snapshot);
        assert_eq!(snapshot.metrics.len(), 1);
        assert_eq!(snapshot.metrics[0].used, Some(3.0));
        assert_eq!(snapshot.metrics[0].used_percent, None);
        assert_eq!(
            snapshot.metrics[0].remaining, None,
            "total=0 不做 total-used"
        );
    }

    #[test]
    fn percent_kind_gets_unit_and_ratio_cannot_exceed_100() {
        let mut snapshot = snapshot_of(vec![metric("percent", "month", Some(150.0), Some(100.0))]);
        normalize(&mut snapshot);
        assert_eq!(snapshot.metrics[0].unit, "%");
        assert_eq!(
            snapshot.metrics[0].used_percent,
            Some(100.0),
            "占比夹到 100"
        );
    }
}
