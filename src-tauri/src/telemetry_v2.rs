//! 遥测 v2 封闭事件契约；与服务端 docs/telemetry-v2-contract.md 对齐。

use serde_json::{json, Value};

pub const EVENT_SESSION_EXIT: &str = "omp_session_exit";
pub const EVENT_APP_ERROR: &str = "app_error";
pub const EVENT_RPC_TRANSPORT: &str = "rpc_transport";
pub const EVENT_UPDATE_RESULT: &str = "update_result";
pub const EVENT_TELEMETRY_HEALTH: &str = "telemetry_health";

pub fn duration_bucket(seconds: f64) -> &'static str {
    if seconds < 1.0 { "lt_1s" } else if seconds < 10.0 { "1_10s" } else if seconds < 60.0 { "10_60s" } else if seconds < 300.0 { "1_5m" } else { "gt_5m" }
}

pub fn frame_bucket(bytes: usize) -> &'static str {
    if bytes < 256 * 1024 { "lt_256k" } else if bytes < 1024 * 1024 { "256k_1m" } else if bytes < 8 * 1024 * 1024 { "1m_8m" } else if bytes < 32 * 1024 * 1024 { "8m_32m" } else { "gt_32m" }
}

pub fn depth_bucket(depth: usize) -> &'static str {
    if depth <= 25 { "0_25" } else if depth <= 128 { "26_128" } else if depth <= 384 { "129_384" } else if depth <= 512 { "385_512" } else { "gt_512" }
}

pub fn bytes_bucket(bytes: u64) -> &'static str {
    if bytes < 1024 * 1024 { "lt_1m" } else if bytes < 16 * 1024 * 1024 { "1m_16m" } else if bytes < 64 * 1024 * 1024 { "16m_64m" } else if bytes < 128 * 1024 * 1024 { "64m_128m" } else { "gt_128m" }
}

pub fn delay_bucket(millis: i64) -> &'static str {
    if millis < 1_000 { "lt_1s" } else if millis < 10_000 { "1_10s" } else if millis < 60_000 { "10_60s" } else if millis < 600_000 { "1_10m" } else { "gt_10m" }
}

pub fn fingerprint(event: &str, component: &str, operation: &str, reason: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(format!("v2|{event}|{component}|{operation}|{reason}").as_bytes());
    hasher.finalize().iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

fn required_string<'a>(properties: &'a Value, key: &str) -> Option<&'a str> {
    properties.get(key).and_then(Value::as_str).filter(|value| !value.is_empty())
}

/// 发送前再次收口：调用方只能提供契约字段，任何未知键或非法值都被拒绝。
pub fn validate(event: &str, properties: &Value) -> Result<Value, String> {
    let object = properties.as_object().ok_or("v2 properties 必须是对象")?;
    let component = required_string(properties, "component").ok_or("缺少 component")?;
    let operation = required_string(properties, "operation").ok_or("缺少 operation")?;
    let reason = required_string(properties, "reason").ok_or("缺少 reason")?;
    if operation.len() > 64 || !operation.as_bytes()[0].is_ascii_alphanumeric()
        || operation.bytes().all(|byte| byte.is_ascii_digit()) || operation.contains("..")
        || !operation.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')) {
        return Err("operation 非法".into());
    }
    // app_error 的 component 是错误来源 scope（多值），其余事件各有一个固定 component。
    if event == EVENT_APP_ERROR {
        if !crate::telemetry::APP_ERROR_SCOPES.contains(&component) {
            return Err("component 非法".into());
        }
    } else {
        let expected_component = match event {
            EVENT_SESSION_EXIT => "session",
            EVENT_RPC_TRANSPORT => "rpc",
            EVENT_UPDATE_RESULT => "update",
            EVENT_TELEMETRY_HEALTH => "telemetry",
            "pageview" => "browser",
            _ => return Err("未知 v2 事件".into()),
        };
        if component != expected_component {
            return Err("component 与事件不匹配".into());
        }
    }
    let expected_fp = fingerprint(event, component, operation, reason);
    if required_string(properties, "fingerprint") != Some(expected_fp.as_str()) {
        return Err("fingerprint 不匹配".into());
    }
    let allowed: &[&str] = match event {
        EVENT_APP_ERROR => &["component", "operation", "reason", "fingerprint", "enqueuedAt", "count", "osVersion", "location", "code", "scope", "stage", "action", "httpStatus", "retryable", "errorType", "errorCode", "windowLabel", "resourceKind", "resourceScheme", "detail"],
        EVENT_SESSION_EXIT => &["component", "operation", "reason", "fingerprint", "enqueuedAt", "count", "osVersion", "location", "exitCode", "exitSource", "durationBucket", "startupPhase", "ompVersion", "resumed", "exitCodeHex", "exitStatus"],
        EVENT_RPC_TRANSPORT => &["component", "operation", "reason", "fingerprint", "enqueuedAt", "count", "osVersion", "location", "kind", "frameBucket", "depthBucket", "backpressured", "chunks", "dropped", "bytesBucket"],
        EVENT_UPDATE_RESULT => &["component", "operation", "reason", "fingerprint", "enqueuedAt", "count", "osVersion", "location", "stage", "result", "currentVersion", "retryable", "httpStatus"],
        EVENT_TELEMETRY_HEALTH => &["component", "operation", "reason", "fingerprint", "enqueuedAt", "count", "osVersion", "location", "window", "metric", "value", "delayBucket"],
        "pageview" => &["component", "operation", "reason", "fingerprint", "enqueuedAt", "count", "osVersion", "location", "path", "referrerKind"],
        _ => &[],
    };
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err("v2 properties 含未知字段".into());
    }
    let number = |key: &str| properties.get(key).and_then(Value::as_u64);
    let boolean = |key: &str| properties.get(key).and_then(Value::as_bool);
    let valid = match event {
        EVENT_APP_ERROR => {
            matches!(required_string(properties, "reason"), Some(reason) if crate::telemetry::APP_ERROR_REASONS.contains(&reason))
                && required_string(properties, "code").is_some_and(|value| crate::telemetry::APP_ERROR_CODES.contains(&value))
                && required_string(properties, "scope").is_some_and(|value| crate::telemetry::APP_ERROR_SCOPES.contains(&value))
                && required_string(properties, "stage").is_some_and(|value| crate::telemetry::APP_ERROR_STAGES.contains(&value))
                && properties.get("action").is_none_or(|value| value.as_str().is_some_and(|value| crate::telemetry::sanitize_action(Some(value)).is_some()))
                && properties.get("errorType").is_none_or(|value| value.as_str().is_some_and(|value| crate::telemetry::APP_ERROR_ERROR_TYPES.contains(&value)))
                && properties.get("errorCode").is_none_or(|value| value.as_str().is_some_and(|value| crate::telemetry::sanitize_error_code(Some(value)).is_some()))
                && properties.get("windowLabel").is_none_or(|value| value.as_str().is_some_and(|value| crate::telemetry::APP_ERROR_WINDOW_LABELS.contains(&value)))
                && properties.get("resourceKind").is_none_or(|value| value.as_str().is_some_and(|value| crate::telemetry::APP_ERROR_RESOURCE_KINDS.contains(&value)))
                && properties.get("resourceScheme").is_none_or(|value| value.as_str().is_some_and(|value| crate::telemetry::APP_ERROR_RESOURCE_SCHEMES.contains(&value)))
                && properties.get("detail").is_none_or(|value| value.as_str().is_some_and(|value| crate::telemetry::APP_ERROR_DETAILS.contains(&value)))
                && number("count").is_some_and(|value| (1..=1000).contains(&value))
                && number("httpStatus").is_none_or(|value| (100..=599).contains(&value))
                && properties.get("retryable").is_none_or(Value::is_boolean)
        }
        EVENT_SESSION_EXIT => {
            matches!(required_string(properties, "reason"), Some("normal" | "startup_failed" | "stdin_disconnected" | "model_missing" | "session_missing" | "runtime_outdated" | "output_spool_limit" | "unclean_exit" | "unknown"))
                && matches!(required_string(properties, "exitSource"), Some("local" | "remote_ssh" | "remote_ui"))
                && matches!(required_string(properties, "durationBucket"), Some("lt_1s" | "1_10s" | "10_60s" | "1_5m" | "gt_5m"))
                && matches!(required_string(properties, "startupPhase"), Some("unknown" | "module_load" | "extensions" | "session_create" | "ready"))
                && required_string(properties, "ompVersion").is_some()
                && properties.get("ompVersion").and_then(Value::as_str).is_some_and(|version| version == "unknown" || (version.split('.').count() >= 2 && version.len() <= 32 && version.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')))
                && boolean("resumed").is_some()
                && properties.get("exitCode").is_some_and(|value| value.is_null() || value.as_i64().is_some_and(|code| (0..=255).contains(&code)))
                && properties.get("exitCodeHex").is_none_or(|value| value.as_str().is_some_and(|s| (1..=8).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())))
                && properties.get("exitStatus").is_none_or(|value| matches!(value.as_str(), Some("normal" | "nonzero" | "out_of_range" | "unknown")))
        }
        EVENT_RPC_TRANSPORT => {
            matches!(required_string(properties, "reason"), Some("sequence" | "length" | "decode" | "capacity" | "backpressure" | "unknown"))
                && matches!(required_string(properties, "kind"), Some("chunk_sequence" | "chunk_length" | "chunk_decode" | "queue_overflow" | "queue_drop" | "frame_drop"))
                && matches!(required_string(properties, "frameBucket"), Some("lt_256k" | "256k_1m" | "1m_8m" | "8m_32m" | "gt_32m"))
                && matches!(required_string(properties, "depthBucket"), Some("0_25" | "26_128" | "129_384" | "385_512" | "gt_512"))
                && boolean("backpressured").is_some()
                && number("chunks").is_none_or(|value| (1..=256).contains(&value))
                && number("dropped").is_none_or(|value| (1..=1000).contains(&value))
        }
        EVENT_UPDATE_RESULT => {
            matches!(required_string(properties, "reason"), Some("network" | "http" | "tls" | "auth" | "not_found" | "permission" | "io" | "parse" | "signature" | "spawn" | "unsupported" | "unknown"))
                && matches!(required_string(properties, "stage"), Some("check" | "download" | "verify" | "install" | "unknown"))
                && matches!(required_string(properties, "result"), Some("ok" | "downloaded" | "failed" | "scheduled"))
                && boolean("retryable").is_some()
                && required_string(properties, "currentVersion").is_some()
                && number("httpStatus").is_none_or(|value| (100..=599).contains(&value))
        }
        EVENT_TELEMETRY_HEALTH => {
            matches!(required_string(properties, "reason"), Some("queued_dropped" | "rejected" | "quota_exhausted" | "send_failed" | "send_delayed"))
                && matches!(required_string(properties, "window"), Some("hour" | "day"))
                && matches!(required_string(properties, "metric"), Some("queued_dropped" | "rejected" | "quota_exhausted" | "send_failed" | "send_delayed"))
                && number("value").is_some_and(|value| (1..=1000).contains(&value))
        }
        "pageview" => required_string(properties, "reason") == Some("ok")
            && required_string(properties, "path").is_some_and(|path| path.len() <= 128 && !path.contains('?') && !path.contains('#') && !path.contains(".."))
            && matches!(required_string(properties, "referrerKind"), Some("none" | "same_site" | "external" | "unknown")),
        _ => false,
    };
    if !valid { return Err("v2 属性值非法".into()); }
    if properties.get("enqueuedAt").and_then(Value::as_i64).is_none() {
        return Err("缺少 enqueuedAt".into());
    }
    if let Some(delay) = properties.get("delayBucket").and_then(Value::as_str) {
        if !matches!(delay, "lt_1s" | "1_10s" | "10_60s" | "1_10m" | "gt_10m") {
            return Err("delayBucket 非法".into());
        }
    }
    if let Some(location) = properties.get("location").and_then(Value::as_str) {
        crate::telemetry::sanitize_location(Some(location)).ok_or("location 非法")?;
    }
    Ok(properties.clone())
}

pub fn record(event: &str, mut properties: Value) -> Result<(), String> {
    properties["enqueuedAt"] = json!(crate::telemetry::now_millis_public());
    properties["fingerprint"] = json!(fingerprint(event, required_string(&properties, "component").unwrap_or(""), required_string(&properties, "operation").unwrap_or(""), required_string(&properties, "reason").unwrap_or("")));
    let properties = validate(event, &properties)?;
    crate::telemetry::record_v2_event(event.to_string(), properties)
}

/// Windows 的异常退出码常越过契约的 0..=255（0xC0000135 读成负 i32）：
/// 原样提交会被 validate 拒绝、整条退出事件丢掉；落成 null 保住其余字段。
fn session_exit_code(code: Option<i32>) -> Option<i32> {
    code.filter(|value| (0..=255).contains(value))
}

fn session_exit_properties(
    reason: &str,
    code: Option<i32>,
    source: &str,
    duration_seconds: f64,
    startup_phase: &str,
    omp_version: &str,
    resumed: bool,
) -> Value {
    let exit_status = match code {
        None => "unknown",
        Some(0) => "normal",
        Some(1..=255) => "nonzero",
        Some(_) => "out_of_range",
    };
    let mut properties = json!({
        "component": "session",
        "operation": "omp_exit",
        "reason": reason,
        "exitCode": session_exit_code(code),
        "exitStatus": exit_status,
        "exitSource": source,
        "durationBucket": duration_bucket(duration_seconds),
        "startupPhase": startup_phase,
        "ompVersion": sanitize_version(omp_version),
        "resumed": resumed,
        "osVersion": crate::telemetry::os_version_tag(),
    });
    if let Some(code) = code {
        properties["exitCodeHex"] = json!(format!("{:x}", code as u32));
    }
    properties
}

pub fn record_session_exit(
    code: Option<i32>,
    source: &str,
    duration_seconds: f64,
    startup_phase: &str,
    omp_version: &str,
    resumed: bool,
    detail: Option<&str>,
) {
    let reason = classify_session_exit(code, detail, startup_phase);
    let properties = session_exit_properties(reason, code, source, duration_seconds, startup_phase, omp_version, resumed);
    if let Err(error) = record(EVENT_SESSION_EXIT, properties) {
        log::debug!("omp 退出遥测未记录：{error}");
    }
}

fn sanitize_version(raw: &str) -> String {
    // 探测输出形如「omp 19.6.1（退出码 Some(0)）」，需从文本中提取点分版本号，
    // 不能按空白切 token（版本号会粘上中文后缀）。
    let valid = |token: &str| token.split('.').count() >= 2 && token.split('.').all(|part| !part.is_empty());
    let mut current = String::new();
    let mut found: Option<String> = None;
    for ch in raw.chars() {
        if ch.is_ascii_digit() || ch == '.' {
            current.push(ch);
            continue;
        }
        if valid(&current) {
            found = Some(std::mem::take(&mut current));
            break;
        }
        current.clear();
    }
    if found.is_none() && valid(&current) {
        found = Some(current);
    }
    match found {
        Some(version) => version.chars().take(32).collect(),
        None => "unknown".into(),
    }
}

pub fn startup_phase(ready: bool, stderr: &str) -> &'static str {
    if ready { return "ready"; }
    let text = stderr.to_ascii_lowercase();
    if text.contains("loadextensions") || text.contains("preparemodule") { "extensions" }
    else if text.contains("createagentsession") || text.contains("discoverttsrules") { "session_create" }
    else if text.contains("module load") || text.contains("pre-phase") { "module_load" }
    else { "unknown" }
}

fn classify_session_exit(code: Option<i32>, detail: Option<&str>, startup_phase: &str) -> &'static str {
    if code == Some(0) { return "normal"; }
    let text = detail.unwrap_or("").to_ascii_lowercase();
    if text.contains("rpc output spool limit") || text.contains("undelivered bytes exceeded") { "output_spool_limit" }
    else if text.contains("enotconn") || text.contains("stdin") && text.contains("disconnect") { "stdin_disconnected" }
    else if text.contains("could not restore model") || text.contains("model") && text.contains("not found") { "model_missing" }
    else if text.contains("session") && text.contains("not found") { "session_missing" }
    else if text.contains("bun runtime must") { "runtime_outdated" }
    else if code.is_some() && startup_phase == "ready" { "unclean_exit" }
    else if code.is_some() { "startup_failed" }
    else { "unknown" }
}

pub fn record_update(stage: &str, result: &str, reason: &str, retryable: bool, http_status: Option<u16>) {
    let mut properties = json!({
        "component": "update",
        "operation": "app_update",
        "reason": reason,
        "stage": stage,
        "result": result,
        "retryable": retryable,
        "currentVersion": env!("CARGO_PKG_VERSION"),
        "osVersion": crate::telemetry::os_version_tag(),
    });
    if let Some(status) = http_status { properties["httpStatus"] = json!(status); }
    if let Err(error) = record(EVENT_UPDATE_RESULT, properties) {
        log::debug!("更新遥测未记录：{error}");
    }
}

pub fn record_transport(kind: &str, reason: &str, frame_bytes: usize, depth: usize, backpressured: bool, chunks: Option<usize>, dropped: Option<usize>, bytes: Option<u64>) {
    let mut properties = json!({
        "component": "rpc",
        "operation": kind,
        "reason": reason,
        "kind": kind,
        "frameBucket": frame_bucket(frame_bytes),
        "depthBucket": depth_bucket(depth),
        "backpressured": backpressured,
        "osVersion": crate::telemetry::os_version_tag(),
    });
    if let Some(chunks) = chunks { properties["chunks"] = json!(chunks.clamp(1, 256)); }
    if let Some(dropped) = dropped { properties["dropped"] = json!(dropped.clamp(1, 1000)); }
    if let Some(bytes) = bytes { properties["bytesBucket"] = json!(bytes_bucket(bytes)); }
    if let Err(error) = record(EVENT_RPC_TRANSPORT, properties) {
        log::debug!("RPC 传输遥测未记录：{error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn properties() -> Value {
        json!({"component":"session","operation":"omp_exit","reason":"normal","fingerprint":"","enqueuedAt":1,"exitCode":0,"exitSource":"local","durationBucket":"lt_1s","startupPhase":"ready","ompVersion":"19.6.0","resumed":false})
    }

    #[test]
    fn session_exit_is_validated_and_fingerprinted() {
        let mut value = properties();
        value["fingerprint"] = json!(fingerprint(EVENT_SESSION_EXIT, "session", "omp_exit", "normal"));
        assert!(validate(EVENT_SESSION_EXIT, &value).is_ok());
        value["message"] = json!("must not upload");
        assert!(validate(EVENT_SESSION_EXIT, &value).is_err());
    }

    #[test]
    fn out_of_range_exit_codes_stay_uploadable() {
        assert_eq!(session_exit_code(Some(0)), Some(0));
        assert_eq!(session_exit_code(Some(255)), Some(255));
        assert_eq!(session_exit_code(Some(-1073741515)), None, "0xC0000135 越界应落成 null 而不是丢事件");
        let mut properties = session_exit_properties("startup_failed", Some(-1073741515), "local", 0.5, "unknown", "19.6.0", false);
        properties["enqueuedAt"] = json!(1);
        properties["fingerprint"] = json!(fingerprint(EVENT_SESSION_EXIT, "session", "omp_exit", "startup_failed"));
        assert!(validate(EVENT_SESSION_EXIT, &properties).is_ok(), "越界退出码不得让整条退出事件被拒：{properties}");
    }

    #[test]
    fn session_exit_reason_uses_ready_phase_and_version_probe_suffix() {
        assert_eq!(classify_session_exit(Some(1), None, "ready"), "unclean_exit");
        assert_eq!(classify_session_exit(Some(1), None, "unknown"), "startup_failed");
        assert_eq!(classify_session_exit(Some(0), None, "ready"), "normal");
        assert_eq!(classify_session_exit(Some(1), Some("could not restore model"), "ready"), "model_missing");
        assert_eq!(classify_session_exit(None, None, "ready"), "unknown");
        assert_eq!(sanitize_version("omp 19.6.1（退出码 Some(0)）"), "19.6.1");
        assert_eq!(sanitize_version("19.6.0"), "19.6.0");
        assert_eq!(sanitize_version("探测失败：not found"), "unknown");
    }

    #[test]
    fn fingerprint_is_stable_across_build_metadata() {
        assert_eq!(fingerprint(EVENT_RPC_TRANSPORT, "rpc", "chunk_sequence", "sequence"), fingerprint(EVENT_RPC_TRANSPORT, "rpc", "chunk_sequence", "sequence"));
        assert_ne!(fingerprint(EVENT_RPC_TRANSPORT, "rpc", "chunk_sequence", "sequence"), fingerprint(EVENT_RPC_TRANSPORT, "rpc", "queue_drop", "capacity"));
    }

    #[test]
    fn delayed_health_metrics_are_bucketed_without_queue_contents() {
        let now = crate::telemetry::now_millis_public();
        let mut sent = Vec::new();
        for (index, delay_ms) in [119_999i64, 120_000, 3_600_000].into_iter().enumerate() {
            let mut event = json!({
                "eventId": format!("{:032x}", index + 1), "schemaVersion": 2,
                "name": "app_start", "properties": { "feature": "start" },
            });
            event["properties"]["enqueuedAt"] = json!(now - delay_ms);
            sent.push(event);
        }
        // 健康事件自身不参与延迟统计，否则「延迟」指标会被自己再次触发形成自循环
        let health_id = format!("{:032x}", sent.len() + 1);
        sent.push(json!({
            "eventId": health_id, "schemaVersion": 2,
            "name": "telemetry_health",
            "properties": { "enqueuedAt": now - 3_600_000 },
        }));
        let health = crate::telemetry::test_delayed_health_counts(&sent, now);
        assert_eq!(health, vec![("1_10m", 1), ("gt_10m", 1)]);
    }

    #[test]
    fn app_error_v2_validation_accepts_contract_and_rejects_forged() {
        let mut props = json!({
            "component": "ipc",
            "operation": "session_failed",
            "reason": "resource_load",
            "code": "IPC",
            "scope": "ipc",
            "stage": "ipc",
            "count": 1,
            "enqueuedAt": 1_000i64,
            "errorType": "TypeError",
            "errorCode": "ENOENT",
            "windowLabel": "float-panel",
            "resourceKind": "img",
            "resourceScheme": "file",
        });
        props["fingerprint"] = json!(fingerprint(EVENT_APP_ERROR, "ipc", "session_failed", "resource_load"));
        assert!(validate(EVENT_APP_ERROR, &props).is_ok());
        let mut bad_type = props.clone();
        bad_type["errorType"] = json!("RangeError secret");
        assert!(validate(EVENT_APP_ERROR, &bad_type).is_err());
        let mut bad_message = props.clone();
        bad_message["message"] = json!("secret");
        assert!(validate(EVENT_APP_ERROR, &bad_message).is_err());
        let mut bad_component = props.clone();
        bad_component["component"] = json!("session");
        assert!(validate(EVENT_APP_ERROR, &bad_component).is_err());

        let mut exit = session_exit_properties("startup_failed", Some(-1073741515), "local", 0.5, "ready", "2.8.2", false);
        exit["enqueuedAt"] = json!(1_000i64);
        exit["fingerprint"] = json!(fingerprint(EVENT_SESSION_EXIT, "session", "omp_exit", "startup_failed"));
        assert!(exit["exitCode"].is_null());
        assert_eq!(exit["exitStatus"], "out_of_range");
        assert_eq!(exit["exitCodeHex"], "c0000135");
        assert!(validate(EVENT_SESSION_EXIT, &exit).is_ok());
        exit["exitCodeHex"] = json!("C0000135");
        assert!(validate(EVENT_SESSION_EXIT, &exit).is_err());
    }

    #[test]
    fn buckets_have_fixed_boundaries() {
        assert_eq!(duration_bucket(0.9), "lt_1s");
        assert_eq!(duration_bucket(1.0), "1_10s");
        assert_eq!(frame_bucket(256 * 1024), "256k_1m");
        assert_eq!(depth_bucket(513), "gt_512");
        assert_eq!(bytes_bucket(128 * 1024 * 1024), "gt_128m");
    }

    /// 契约文档是服务端对齐的唯一人读副本：文档漏写某项时，服务端会按自己的
    /// 白名单拒收，客户端只留下 lastError，事后极难定位。这里把文档里列出的每个
    /// 枚举值都喂给 validate，确认文档没有写出代码不接受的项。
    #[test]
    fn contract_doc_values_are_accepted_by_validate() {
        let doc = include_str!("../../docs/telemetry-v2-contract.md");
        // app_error：逐项替换单个枚举字段，其余保持合法基线
        let baseline = || {
            let mut props = json!({
                "component": "ipc", "operation": "session_failed", "reason": "resource_load",
                "code": "IPC", "scope": "ipc", "stage": "ipc", "count": 1, "enqueuedAt": 1_000i64,
            });
            props["fingerprint"] = json!(fingerprint(EVENT_APP_ERROR, "ipc", "session_failed", "resource_load"));
            props
        };
        for scope in crate::telemetry::APP_ERROR_SCOPES {
            let mut props = baseline();
            props["scope"] = json!(scope);
            assert!(validate(EVENT_APP_ERROR, &props).is_ok(), "scope {scope} 应被接受");
            assert!(doc.contains(scope), "契约文档缺少 scope {scope}");
        }
        for code in crate::telemetry::APP_ERROR_CODES {
            let mut props = baseline();
            props["code"] = json!(code);
            assert!(validate(EVENT_APP_ERROR, &props).is_ok(), "code {code} 应被接受");
            assert!(doc.contains(code), "契约文档缺少 code {code}");
        }
        for stage in crate::telemetry::APP_ERROR_STAGES {
            let mut props = baseline();
            props["stage"] = json!(stage);
            assert!(validate(EVENT_APP_ERROR, &props).is_ok(), "stage {stage} 应被接受");
            assert!(doc.contains(stage), "契约文档缺少 stage {stage}");
        }
        for window_label in crate::telemetry::APP_ERROR_WINDOW_LABELS {
            let mut props = baseline();
            props["windowLabel"] = json!(window_label);
            assert!(validate(EVENT_APP_ERROR, &props).is_ok(), "windowLabel {window_label} 应被接受");
            assert!(doc.contains(window_label), "契约文档缺少 windowLabel {window_label}");
        }
        for reason in crate::telemetry::APP_ERROR_REASONS {
            let mut props = baseline();
            props["reason"] = json!(reason);
            props["fingerprint"] = json!(fingerprint(EVENT_APP_ERROR, "ipc", "session_failed", reason));
            assert!(validate(EVENT_APP_ERROR, &props).is_ok(), "reason {reason} 应被接受");
            assert!(doc.contains(reason), "契约文档缺少 reason {reason}");
        }
        // update_result 的 stage/result 与 telemetry_health 的 window 曾经在文档里写错
        for stage in ["check", "download", "verify", "install", "unknown"] {
            assert!(doc.contains(&format!("`{stage}`")), "契约文档缺少 update stage {stage}");
        }
        for result in ["ok", "downloaded", "failed", "scheduled"] {
            assert!(doc.contains(&format!("`{result}`")), "契约文档缺少 update result {result}");
        }
        for window in ["hour", "day"] {
            assert!(doc.contains(&format!("`{window}`")), "契约文档缺少 health window {window}");
        }
    }
}
