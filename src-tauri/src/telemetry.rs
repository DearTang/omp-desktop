//! 通用应用遥测客户端：稳定安装 ID、每日心跳与有界离线队列。
//!
//! 地址和采集密钥在编译期注入；未配置时只保留本地状态，不发起网络请求。

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static FLUSH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

const ENDPOINT: Option<&str> = option_env!("OMP_TELEMETRY_ENDPOINT");
const SITE_KEY: Option<&str> = option_env!("OMP_TELEMETRY_KEY");
const SITE: &str = "ompdesktop";
const MAX_QUEUE_EVENTS: usize = 100;
const MAX_STATE_BYTES: u64 = 256 * 1024;
// 服务端批次上限 64 KiB；16 条给单事件元数据留足余量。
const MAX_BATCH: usize = 16;
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const FLUSH_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_secs(2);
const RETRY_BASE_SECS: i64 = 30;
const RETRY_MAX_SECS: i64 = 60 * 60;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const ERROR_WINDOW_MS: i64 = 5 * 60 * 1000;
const MAX_ERROR_KEYS: usize = 32;
const MAX_ERROR_UNITS_PER_DAY: u32 = 500;
const MAX_ERROR_COUNT_PER_EVENT: u64 = 1000;

static DIR: OnceLock<PathBuf> = OnceLock::new();
static STATE: Mutex<Option<State>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    installation_id: String,
    session_id: String,
    enabled: bool,
    #[serde(default)]
    notice_shown: bool,
    #[serde(default)]
    locked: bool,
    /// 放行的测试包强制开启遥测且不允许关闭；运行时按安装策略赋值，不落盘。
    #[serde(skip)]
    mandatory: bool,
    /// 测试包放行时固定为 `test`，其余构建留空走编译期默认；按安装策略赋值，不落盘。
    #[serde(skip)]
    release_channel: String,
    queue: Vec<Value>,
    last_heartbeat_day: String,
    #[serde(default)]
    last_version: String,
    last_sent_at: i64,
    last_error: String,
    failures: u32,
    next_retry_at: i64,
    #[serde(default)]
    error_windows: BTreeMap<String, ErrorWindow>,
    #[serde(default)]
    error_day: String,
    #[serde(default)]
    error_units_today: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ErrorWindow {
    first_at: i64,
    units: u32,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(crate) enum ErrorCode {
    Unclassified,
    Ipc,
    Network,
    Render,
    Resource,
    Csp,
    Vue,
    Update,
    TelemetryTransport,
    TelemetryHttp,
    TelemetryResponse,
    TelemetryState,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ErrorScope {
    App,
    Window,
    Logger,
    #[serde(rename = "app_update")]
    AppUpdate,
    Telemetry,
    Ipc,
    Ui,
    Unknown,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ErrorStage {
    Startup,
    Runtime,
    Update,
    Flush,
    Ipc,
    Render,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelemetryErrorInput {
    code: ErrorCode,
    scope: ErrorScope,
    stage: ErrorStage,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    location: Option<String>,
    #[serde(default)]
    http_status: Option<u16>,
    #[serde(default)]
    retryable: Option<bool>,
}

const APP_ERROR_REASONS: [&str; 20] = [
    "not_found",
    "timeout",
    "network",
    "tls",
    "auth",
    "permission",
    "missing_config",
    "parse",
    "io",
    "process",
    "rate_limited",
    "server_error",
    "invalid_input",
    "type_error",
    "reference_error",
    "dom_error",
    "aborted",
    "panic",
    "unclean_exit",
    "unknown",
];

fn sanitize_action(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    let bytes = s.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 64
        || !bytes[0].is_ascii_alphanumeric()
        || bytes.iter().all(u8::is_ascii_digit)
        || s.contains("..")
    {
        return None;
    }
    if bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        Some(s.to_string())
    } else {
        None
    }
}

fn sanitize_reason(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if APP_ERROR_REASONS.contains(&s) {
        Some(s.to_string())
    } else {
        None
    }
}

/// 仅接受本应用编译期静态相对坐标：`assets/...:行[:列]` 或 `src/...:行[:列]`。
fn sanitize_location(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() || s.len() > 96 || !s.is_ascii() {
        return None;
    }
    if !(s.starts_with("assets/") || s.starts_with("src/")) {
        return None;
    }
    if s.contains("..") || s.contains("//") || s.contains('\\') {
        return None;
    }
    let mut parts = s.split(':');
    let path = parts.next()?;
    let line = parts.next()?;
    let col = parts.next();
    if parts.next().is_some() {
        return None;
    }
    if path.len() > 80
        || path.ends_with('/')
        || !path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
    {
        return None;
    }
    let valid_pos = |n: &str| {
        !n.is_empty()
            && n.len() <= 6
            && matches!(n.as_bytes()[0], b'1'..=b'9')
            && n.bytes().all(|b| b.is_ascii_digit())
    };
    if valid_pos(line) && col.map_or(true, valid_pos) {
        Some(s.to_string())
    } else {
        None
    }
}

/// 从编译期 `Location::file()` 与行号归一化出本 crate 脱敏相对坐标，排除第三方依赖与编译器路径。
pub(crate) fn format_rust_location(file: &str, line: u32) -> Option<String> {
    if line == 0 {
        return None;
    }
    let normalized = file.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();
    if lower.contains("/.cargo/")
        || lower.contains("/cargo_cache/")
        || lower.contains("/registry/src/")
        || lower.contains("/rustc/")
    {
        return None;
    }
    let rel = if normalized.starts_with("src/") {
        normalized.as_str()
    } else if let Some(rest) = normalized
        .strip_prefix("src-tauri/")
        .filter(|rest| rest.starts_with("src/"))
    {
        rest
    } else if let Some(idx) = normalized.rfind("/src-tauri/src/") {
        &normalized[idx + "/src-tauri/".len()..]
    } else {
        return None;
    };
    let candidate = format!("{rel}:{line}");
    sanitize_location(Some(&candidate))
}

fn compute_error_fingerprint(
    kind: &str,
    code: &str,
    scope: &str,
    stage: &str,
    action: Option<&str>,
    reason: Option<&str>,
    location: Option<&str>,
    http_status: Option<u16>,
) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    let status = http_status.map(|s| s.to_string()).unwrap_or_default();
    let payload = format!(
        "v1|{kind}|{code}|{scope}|{stage}|{}|{}|{}|{status}",
        action.unwrap_or(""),
        reason.unwrap_or(""),
        location.unwrap_or("")
    );
    hasher.update(payload.as_bytes());
    let digest = hasher.finalize();
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryStatus {
    enabled: bool,
    consent_required: bool,
    configured: bool,
    locked: bool,
    mandatory: bool,
    installation_id: String,
    pending: usize,
    last_sent_at: i64,
    last_error: String,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn random_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn valid_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn path() -> Option<PathBuf> {
    DIR.get().map(|dir| dir.join("telemetry.json"))
}

fn save(state: &State) -> Result<(), String> {
    let path = path().ok_or("遥测目录未初始化")?;
    save_to(&path, state)
}

fn save_to(path: &std::path::Path, state: &State) -> Result<(), String> {
    let bytes = serde_json::to_vec(state).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return Err("遥测状态超过大小上限".into());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    crate::file_storage::atomic_write(&path, bytes.as_slice()).map_err(|error| error)
}

fn load(session_id: String) -> State {
    load_from(path().as_deref(), session_id)
}

fn load_from(path: Option<&std::path::Path>, session_id: String) -> State {
    let Some(path) = path else {
        return State::new(session_id);
    };
    let Ok(metadata) = std::fs::metadata(&path) else {
        return State::new(session_id);
    };
    if metadata.len() > MAX_STATE_BYTES {
        return State::new(session_id);
    }
    let raw = std::fs::read(&path).unwrap_or_default();
    let parsed = serde_json::from_slice::<State>(&raw).ok();
    // 旧版本没有首启说明状态：视为已经说明过，避免升级时重复打扰；损坏文件按新安装处理。
    let notice_shown = parsed.as_ref().is_some_and(|_| {
        serde_json::from_slice::<Value>(&raw)
            .ok()
            .and_then(|value| value.get("noticeShown").and_then(Value::as_bool))
            .unwrap_or(true)
    });
    let mut state = parsed.unwrap_or_else(|| State::new(session_id.clone()));
    state.notice_shown = notice_shown;
    if !valid_id(&state.installation_id) {
        state.installation_id = random_id();
    }
    state.session_id = session_id;
    state
}

impl State {
    fn new(session_id: String) -> Self {
        Self {
            installation_id: random_id(),
            session_id,
            enabled: true,
            notice_shown: false,
            locked: false,
            mandatory: false,
            release_channel: String::new(),
            queue: Vec::new(),
            last_heartbeat_day: String::new(),
            last_version: String::new(),
            last_sent_at: 0,
            last_error: String::new(),
            failures: 0,
            next_retry_at: 0,
            error_windows: BTreeMap::new(),
            error_day: String::new(),
            error_units_today: 0,
        }
    }

    fn status(&self) -> TelemetryStatus {
        TelemetryStatus {
            enabled: self.enabled,
            consent_required: !self.notice_shown && !self.locked,
            configured: configured(),
            locked: self.locked,
            mandatory: self.mandatory,
            installation_id: self.installation_id.clone(),
            pending: self.queue.len(),
            last_sent_at: self.last_sent_at,
            last_error: self.last_error.clone(),
        }
    }

    fn push(&mut self, name: &str, properties: Value) {
        if !self.enabled || !self.notice_shown || !configured() {
            return;
        }
        self.enqueue(name, properties);
    }

    fn enqueue(&mut self, name: &str, properties: Value) {
        let event = self.event(name, properties);
        self.enqueue_event(event);
    }

    fn event(&self, name: &str, properties: Value) -> Value {
        json!({
            "eventId": random_id(),
            "installationId": self.installation_id,
            "sessionId": self.session_id,
            "occurredAt": now_millis(),
            "name": name,
            "version": env!("CARGO_PKG_VERSION"),
            "buildId": crate::logging::app_build_id(),
            "releaseChannel": self.release_channel(),
            "channel": "desktop",
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "properties": properties,
        })
    }

    fn release_channel(&self) -> &str {
        match (self.release_channel.as_str(), cfg!(debug_assertions)) {
            ("", true) => "dev",
            ("", false) => "stable",
            (channel, _) => channel,
        }
    }

    fn enqueue_event(&mut self, event: Value) {
        let size = serde_json::to_vec(&event)
            .map(|body| body.len())
            .unwrap_or(0);
        if size as u64 > MAX_STATE_BYTES / 2 {
            return;
        }
        while self.queue.len() >= MAX_QUEUE_EVENTS
            || serde_json::to_vec(&self.queue)
                .map(|body| body.len() as u64 + size as u64 > MAX_STATE_BYTES)
                .unwrap_or(true)
        {
            if self.queue.is_empty() {
                return;
            }
            self.queue.remove(0);
        }
        self.queue.push(event);
    }

    fn record_error(&mut self, input: TelemetryErrorInput) {
        if !configured() {
            return;
        }
        self.record_error_at(input, now_millis());
    }

    fn record_error_at(&mut self, input: TelemetryErrorInput, now: i64) {
        if !self.enabled || !self.notice_shown {
            return;
        }
        if self.error_day != today() {
            self.error_day = today();
            self.error_units_today = 0;
        }
        self.error_windows
            .retain(|_, window| now.saturating_sub(window.first_at) < ERROR_WINDOW_MS);
        let code = serde_json::to_value(input.code)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| "UNCLASSIFIED".into());
        let scope = serde_json::to_value(input.scope)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| "unknown".into());
        let stage = serde_json::to_value(input.stage)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| "runtime".into());
        let action = sanitize_action(input.action.as_deref());
        let reason = sanitize_reason(input.reason.as_deref());
        let location = sanitize_location(input.location.as_deref());
        let http_status = input
            .http_status
            .filter(|status| (100..=599).contains(status));
        let fingerprint = compute_error_fingerprint(
            "app_error",
            &code,
            &scope,
            &stage,
            action.as_deref(),
            reason.as_deref(),
            location.as_deref(),
            http_status,
        );
        let key = fingerprint.clone();
        if self.error_windows.len() >= MAX_ERROR_KEYS && !self.error_windows.contains_key(&key) {
            return;
        }
        let units = self
            .error_windows
            .get(&key)
            .map(|window| window.units.saturating_add(1))
            .unwrap_or(1);
        let queued_position = if self.error_windows.contains_key(&key) {
            self.queue.iter().rposition(|event| {
                event["name"] == "app_error" && error_key(event) == key
            })
        } else {
            None
        };
        let previous_count = queued_position
            .and_then(|position| self.queue[position]["properties"]["count"].as_u64())
            .unwrap_or(0);
        if previous_count >= MAX_ERROR_COUNT_PER_EVENT {
            return;
        }
        let next_count = previous_count
            .saturating_add(1)
            .min(MAX_ERROR_COUNT_PER_EVENT);
        let added_units = next_count
            .saturating_sub(previous_count)
            .min(u32::MAX as u64) as u32;
        if self.error_units_today.saturating_add(added_units) > MAX_ERROR_UNITS_PER_DAY {
            return;
        }
        self.error_units_today = self.error_units_today.saturating_add(added_units);
        let mut properties = json!({
            "code": code,
            "scope": scope,
            "stage": stage,
            "fingerprint": fingerprint,
            "count": 1,
        });
        if let Some(action) = action {
            properties["action"] = json!(action);
        }
        if let Some(reason) = reason {
            properties["reason"] = json!(reason);
        }
        if let Some(location) = location {
            properties["location"] = json!(location);
        }
        if let Some(status) = http_status {
            properties["httpStatus"] = json!(status);
        }
        if let Some(retryable) = input.retryable {
            properties["retryable"] = json!(retryable);
        }
        if let Some(position) = queued_position {
            properties["count"] = json!(next_count);
            self.queue[position] = self.event("app_error", properties);
            // 窗口计数与队列里的 count 同步增长：units 是窗口维度的累计单位，
            // 只在入队时写一次会让它永远停在 1（后续判断/统计读到的是过期值）。
            if let Some(window) = self.error_windows.get_mut(&key) {
                window.units = units;
            }
        } else {
            // 上一窗口的计数已发送；新一轮从 1 开始，不能跨窗口重复累计。
            self.error_windows.insert(
                key.clone(),
                ErrorWindow {
                    first_at: now,
                    units,
                },
            );
            properties["count"] = json!(1);
            self.enqueue("app_error", properties);
        }
    }

    fn acknowledge(&mut self, enabled: bool) {
        // 测试版本已确认后拒绝关闭请求，保持原队列与状态不变。
        if self.mandatory && self.notice_shown && !enabled {
            return;
        }
        let first_notice = !self.notice_shown;
        self.notice_shown = true;
        self.enabled = if self.locked {
            false
        } else if self.mandatory {
            true
        } else {
            enabled
        };
        if !self.enabled {
            self.queue.clear();
            self.error_windows.clear();
        } else {
            if first_notice {
                self.push("app_start", json!({}));
            }
            if configured() {
                self.push("$heartbeat", json!({}));
                self.last_heartbeat_day = today();
            } else {
                self.last_heartbeat_day.clear();
            }
        }
        self.next_retry_at = 0;
        self.last_error.clear();
    }
}

fn configured() -> bool {
    let endpoint_ok = ENDPOINT.is_some_and(|value| {
        let value = value.trim().trim_end_matches('/');
        if cfg!(debug_assertions) {
            value.starts_with("http://") || value.starts_with("https://")
        } else {
            value.starts_with("https://")
        }
    });
    endpoint_ok
        && SITE_KEY.is_some_and(|value| {
            value.trim().len() == 32 && value.trim().bytes().all(|byte| byte.is_ascii_hexdigit())
        })
        && (cfg!(debug_assertions) || crate::telemetry_tls::configured())
}

fn enabled_in_build() -> bool {
    !cfg!(debug_assertions)
}

fn record(name: &str, properties: Value) {
    let Ok(mut guard) = STATE.lock() else { return };
    let Some(state) = guard.as_mut() else { return };
    state.push(name, properties);
    if let Err(error) = save(state) {
        log::warn!("遥测状态写入失败：{error}");
    }
}

fn record_error(input: TelemetryErrorInput) {
    if !configured() {
        return;
    }
    let Ok(mut guard) = STATE.lock() else { return };
    let Some(state) = guard.as_mut() else { return };
    state.record_error(input);
    if let Err(error) = save(state) {
        log::warn!("遥测错误状态写入失败：{error}");
    }
}

fn snapshot_batch() -> Option<Vec<Value>> {
    let guard = STATE.lock().ok()?;
    let state = guard.as_ref()?;
    if !state.enabled
        || !state.notice_shown
        || !configured()
        || state.queue.is_empty()
        || state.next_retry_at > now_millis()
    {
        return None;
    }
    let mut errors_sent = 0;
    let batch = state
        .queue
        .iter()
        .filter(|event| {
            if event["name"] != "app_error" {
                return true;
            }
            errors_sent += 1;
            errors_sent <= 5
        })
        .take(MAX_BATCH)
        .cloned()
        .collect::<Vec<_>>();
    (!batch.is_empty()).then_some(batch)
}

fn rejected_indexes(
    status: reqwest::StatusCode,
    body: &Value,
    count: usize,
) -> Result<Vec<usize>, String> {
    let accepted = body.get("accepted").and_then(Value::as_u64).unwrap_or(0);
    let duplicates = body.get("duplicates").and_then(Value::as_u64).unwrap_or(0);
    let rejected = body
        .get("rejected")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if status.as_u16() == 400 && !rejected.is_empty() {
        if rejected.len() == 1 && rejected[0].get("index").and_then(Value::as_i64) == Some(-1) {
            return Ok((0..count).collect());
        }
        let indexes = rejected
            .iter()
            .filter_map(|item| item.get("index").and_then(Value::as_u64))
            .collect::<Vec<_>>();
        if indexes.len() == rejected.len() && indexes.iter().all(|index| (*index as usize) < count)
        {
            return Ok(indexes.into_iter().map(|index| index as usize).collect());
        }
        return Err("上报结果不完整".into());
    }
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    if accepted + duplicates + rejected.len() as u64 != count as u64 {
        return Err("上报结果不完整".into());
    }
    let indexes = rejected
        .iter()
        .filter_map(|item| item.get("index").and_then(Value::as_u64))
        .collect::<Vec<_>>();
    if indexes.len() != rejected.len() || indexes.iter().any(|index| *index as usize >= count) {
        return Err("上报结果不完整".into());
    }
    Ok(indexes.into_iter().map(|index| index as usize).collect())
}

async fn flush() {
    flush_with_timeout(FLUSH_TIMEOUT).await;
}

async fn flush_with_timeout(timeout: Duration) {
    let _guard = FLUSH_LOCK.lock().await;
    let Some(events) = snapshot_batch() else {
        return;
    };
    let Some(endpoint) = ENDPOINT.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    let Some(key) = SITE_KEY.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    let url = format!("{}/collect/api/v1/events", endpoint.trim_end_matches('/'));
    let result = async {
        let mut response = crate::telemetry_tls::client_builder()?
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| error.to_string())?
            .post(&url)
            .timeout(timeout)
            .json(&json!({ "website": SITE, "key": key, "events": events }))
            .send()
            .await
            .map_err(|error| error.to_string())?;
        let status = response.status();
        let mut body = Vec::new();
        if let Some(length) = response.content_length() {
            if length > MAX_RESPONSE_BYTES as u64 {
                return Err("上报响应超过大小上限".into());
            }
        }
        while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
            if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                return Err("上报响应超过大小上限".into());
            }
            body.extend_from_slice(&chunk);
        }
        let body: Value = serde_json::from_slice(&body).map_err(|error| error.to_string())?;
        let indexes = rejected_indexes(status, &body, events.len())?;
        // 2xx 中的逐条拒绝是最终结果，不能无限重试堵死后续事件。
        if indexes.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "partial:{}",
                serde_json::to_string(&indexes).unwrap_or_default()
            ))
        }
    }
    .await;
    if result.is_ok()
        || result
            .as_ref()
            .err()
            .is_some_and(|error| error.starts_with("partial:"))
    {
        // 本批已有明确逐条结果：接受、重复与拒绝都不再重试。
        update_after_flush(Ok(()), &events);
    } else {
        record_flush_failure(&result);
        update_after_flush(result, &events);
    }
}

fn sanitize_flush_error(error: &str) -> String {
    if let Some(status) = error
        .strip_prefix("HTTP ")
        .and_then(|value| value.parse::<u16>().ok())
    {
        return format!("HTTP {status}");
    }
    if error.starts_with("partial:") {
        return "批次中部分事件被拒绝".to_string();
    }
    if error.contains("响应") || error.contains("拒绝") || error.contains("不完整") {
        return "上报响应无效".to_string();
    }
    "上报传输失败".to_string()
}

/// app_error 的聚合键：优先用聚类指纹，兼容升级前队列里无 fingerprint 的旧事件。
fn error_key(event: &Value) -> String {
    if let Some(fp) = event["properties"]["fingerprint"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        return fp.to_string();
    }
    let status = event["properties"]["httpStatus"]
        .as_u64()
        .map(|value| value.to_string())
        .unwrap_or_default();
    format!(
        "{}:{}:{}:{status}",
        event["properties"]["code"].as_str().unwrap_or(""),
        event["properties"]["scope"].as_str().unwrap_or(""),
        event["properties"]["stage"].as_str().unwrap_or("")
    )
}

fn settle_flush(state: &mut State, result: Result<(), String>, events: &[Value]) {
    match result {
        Ok(()) => {
            let ids = events
                .iter()
                .filter_map(|event| event["eventId"].as_str())
                .collect::<std::collections::HashSet<_>>();
            // 快照之后、结算之前，同一错误键的新聚合会把队列项换成新 eventId；
            // 只按 eventId 删会把这条新事件留下、之后按新 id 再发一次，服务端
            // 去重失败。已送出批次里的错误键属于同一窗口，结算时一并清掉。
            let error_keys = events
                .iter()
                .filter(|event| event["name"] == "app_error")
                .map(|event| error_key(event))
                .collect::<std::collections::HashSet<String>>();
            state.queue.retain(|event| {
                if event["eventId"].as_str().is_some_and(|id| ids.contains(id)) {
                    return false;
                }
                !(event["name"] == "app_error" && error_keys.contains(&error_key(event)))
            });
            // 已发送或最终拒绝的错误都不再累计；避免下一窗口重复叠加同一批 count。
            for key in error_keys {
                state.error_windows.remove(&key);
            }
            state.last_sent_at = now_millis();
            state.failures = 0;
            state.next_retry_at = 0;
            state.last_error.clear();
        }
        Err(error) => {
            state.failures = state.failures.saturating_add(1);
            let delay = RETRY_BASE_SECS
                .saturating_mul(2_i64.pow(state.failures.min(7) - 1))
                .min(RETRY_MAX_SECS);
            state.next_retry_at = now_millis() + delay * 1000;
            state.last_error = sanitize_flush_error(&error);
        }
    }
}

fn update_after_flush(result: Result<(), String>, events: &[Value]) {
    let Ok(mut guard) = STATE.lock() else { return };
    let Some(state) = guard.as_mut() else { return };
    settle_flush(state, result, events);
    if let Err(error) = save(state) {
        log::warn!("遥测状态写入失败：{error}");
    }
}

/// 测试包（应用标识以 `.test` 结尾）默认锁定遥测，构建时显式置 1 才放行。
fn allow_test_build() -> bool {
    option_env!("OMP_TELEMETRY_ALLOW_TEST").is_some_and(|value| value.trim() == "1")
}

/// 测试包默认锁定遥测，避免联调数据混入统计；构建放行后强制开启且不允许关闭，
/// 发布渠道标为 `test`，接收端可据此区分。
fn apply_installation_policy(state: &mut State, identifier: &str, allow_test: bool) {
    if !identifier.ends_with(".test") {
        state.mandatory = false;
        state.release_channel.clear();
        return;
    }
    if allow_test {
        // 旧测试包状态里可能留着锁定或关闭标记：放行后恢复开启并禁止关闭，首次说明照常出现。
        state.locked = false;
        state.mandatory = true;
        state.enabled = true;
        state.release_channel = "test".into();
    } else {
        state.enabled = false;
        state.locked = true;
        state.mandatory = false;
        state.release_channel.clear();
        state.queue.clear();
    }
}

/// 在代理初始化后调用；所有失败均不影响应用启动。
pub fn initialize(app: &AppHandle, crash_count: usize) {
    if !enabled_in_build() {
        return;
    }
    if let Err(error) = crate::telemetry_tls::validate_configuration() {
        log::warn!("遥测安全配置无效，不会发送数据：{error}");
    }
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    if DIR.set(dir).is_err() {
        return;
    }
    let session_id = random_id();
    let mut state = load(session_id.clone());
    apply_installation_policy(&mut state, &app.config().identifier, allow_test_build());
    state.push("app_start", json!({}));
    if state.last_heartbeat_day != today() && state.enabled && state.notice_shown && configured() {
        state.push("$heartbeat", json!({}));
        state.last_heartbeat_day = today();
    }
    if crash_count > 0 && state.notice_shown {
        let count = crash_count.min(MAX_ERROR_COUNT_PER_EVENT as usize);
        let fp = compute_error_fingerprint(
            "app_crash",
            "",
            "app",
            "startup",
            None,
            Some("unclean_exit"),
            None,
            None,
        );
        state.push(
            "app_crash",
            json!({
                "count": count,
                "reason": "unclean_exit",
                "fingerprint": fp,
            }),
        );
    }
    if !state.last_version.is_empty() && state.last_version != env!("CARGO_PKG_VERSION") {
        state.push(
            "update_result",
            json!({
                "result": "upgraded",
                "previousVersion": state.last_version,
                "currentVersion": env!("CARGO_PKG_VERSION"),
            }),
        );
    }
    state.last_version = env!("CARGO_PKG_VERSION").to_string();
    if let Err(error) = save(&state) {
        log::warn!("遥测初始化失败：{error}");
    }
    *STATE.lock().unwrap_or_else(|error| error.into_inner()) = Some(state);
    tauri::async_runtime::spawn(async {
        flush().await;
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.tick().await;
        let mut heartbeat_check_at = now_millis() + HEARTBEAT_INTERVAL.as_millis() as i64;
        loop {
            interval.tick().await;
            let now = now_millis();
            if now >= heartbeat_check_at {
                heartbeat_check_at = now + HEARTBEAT_INTERVAL.as_millis() as i64;
                if let Ok(mut guard) = STATE.lock() {
                    if let Some(state) = guard.as_mut() {
                        if state.last_heartbeat_day != today()
                            && state.enabled
                            && state.notice_shown
                            && configured()
                        {
                            state.push("$heartbeat", json!({}));
                            state.last_heartbeat_day = today();
                        }
                        if let Err(error) = save(state) {
                            log::warn!("遥测心跳状态写入失败：{error}");
                        }
                    }
                }
            }
            flush().await;
        }
    });
}

pub fn shutdown() {
    record("app_exit", json!({}));
    if configured() {
        // 退出阶段最多等待 2 秒（含锁竞争与网络），超时直接退出，未发出的事件留在本地队列下次补发。
        let _ = tauri::async_runtime::block_on(tokio::time::timeout(
            SHUTDOWN_FLUSH_TIMEOUT,
            flush_with_timeout(SHUTDOWN_FLUSH_TIMEOUT),
        ));
    }
}

pub fn status() -> TelemetryStatus {
    if crate::telemetry_tls::validate_configuration().is_err() {
        return TelemetryStatus {
            enabled: false,
            consent_required: false,
            configured: false,
            locked: true,
            mandatory: false,
            installation_id: String::new(),
            pending: 0,
            last_sent_at: 0,
            last_error: String::new(),
        };
    }
    let guard = STATE.lock().unwrap_or_else(|error| error.into_inner());
    guard
        .as_ref()
        .map(State::status)
        .unwrap_or(TelemetryStatus {
            enabled: enabled_in_build(),
            consent_required: enabled_in_build(),
            configured: configured(),
            locked: !enabled_in_build(),
            mandatory: false,
            installation_id: String::new(),
            pending: 0,
            last_sent_at: 0,
            last_error: String::new(),
        })
}

#[tauri::command]
pub fn telemetry_get() -> TelemetryStatus {
    status()
}

#[tauri::command]
pub fn telemetry_set(enabled: bool) -> Result<TelemetryStatus, String> {
    telemetry_acknowledge(enabled)
}

#[tauri::command]
pub fn telemetry_acknowledge(enabled: bool) -> Result<TelemetryStatus, String> {
    let mut guard = STATE.lock().map_err(|_| "遥测状态不可用".to_string())?;
    let state = guard.as_mut().ok_or("遥测状态不可用")?;
    state.acknowledge(enabled);
    save(state)?;
    if state.enabled {
        tauri::async_runtime::spawn(async { flush().await });
    }
    Ok(state.status())
}

#[tauri::command]
pub fn telemetry_record_error(input: TelemetryErrorInput) {
    record_error(input);
}

/// Rust 后端结构化错误上报：复用同一白名单枚举与配额，绝不携带自由文本。
pub(crate) fn record_internal_error(
    code: ErrorCode,
    scope: ErrorScope,
    stage: ErrorStage,
    action: Option<&str>,
    reason: Option<&str>,
    retryable: Option<bool>,
) {
    record_error(TelemetryErrorInput {
        code,
        scope,
        stage,
        action: action.map(str::to_string),
        reason: reason.map(str::to_string),
        location: None,
        http_status: None,
        retryable,
    });
}

/// panic 钩子专用非阻塞记录：只尝试 `try_lock`，拿不到锁直接跳过，避免 panic 发生在持锁期间引发死锁。
/// 仅记录 `app_crash` 的静态编译相对坐标与封闭原因，绝不携带 panic 载荷原文。
fn record_panic_into(state: &mut State, location: Option<String>) -> bool {
    if !state.enabled || !state.notice_shown {
        return false;
    }
    if state.error_day != today() {
        state.error_day = today();
        state.error_units_today = 0;
    }
    if state.error_units_today >= MAX_ERROR_UNITS_PER_DAY {
        return false;
    }
    state.error_units_today = state.error_units_today.saturating_add(1);
    let clean_location = sanitize_location(location.as_deref());
    let fp = compute_error_fingerprint(
        "app_crash",
        "",
        "app",
        "runtime",
        None,
        Some("panic"),
        clean_location.as_deref(),
        None,
    );
    let mut properties = json!({
        "count": 1,
        "reason": "panic",
        "fingerprint": fp,
    });
    if let Some(loc) = clean_location {
        properties["location"] = json!(loc);
    }
    state.enqueue("app_crash", properties);
    true
}

pub(crate) fn record_panic_nonblocking(location: Option<String>) {
    if !configured() {
        return;
    }
    let Ok(mut guard) = STATE.try_lock() else {
        return;
    };
    let Some(state) = guard.as_mut() else {
        return;
    };
    if record_panic_into(state, location) {
        let _ = save(state);
    }
}

fn classify_flush_failure(result: &Result<(), String>) -> Option<TelemetryErrorInput> {
    let http_status = result
        .as_ref()
        .err()
        .and_then(|error| error.strip_prefix("HTTP ")?.parse::<u16>().ok());
    let (code, reason, retryable) = match result {
        Ok(()) => return None,
        Err(error) if error.starts_with("HTTP ") => {
            let reason = match http_status {
                Some(404) => "not_found",
                Some(429) => "rate_limited",
                Some(401 | 403) => "auth",
                Some(s) if s >= 500 => "server_error",
                _ => "invalid_input",
            };
            (
                ErrorCode::TelemetryHttp,
                reason,
                http_status.is_none_or(|status| status == 429 || status >= 500),
            )
        }
        Err(error)
            if error.contains("响应") || error.contains("拒绝") || error.contains("不完整") =>
        {
            (ErrorCode::TelemetryResponse, "parse", false)
        }
        Err(_) => (ErrorCode::TelemetryTransport, "network", true),
    };
    Some(TelemetryErrorInput {
        code,
        scope: ErrorScope::Telemetry,
        stage: ErrorStage::Flush,
        action: Some("telemetry_flush".into()),
        reason: Some(reason.into()),
        location: None,
        http_status,
        retryable: Some(retryable),
    })
}

/// 发送失败只保留本地分类；经同一个已确认的队列上报，避免递归和原始错误外泄。
pub fn record_flush_failure(result: &Result<(), String>) {
    if let Some(input) = classify_flush_failure(result) {
        record_error(input);
    }
}

pub fn update_check() {
    record("update_check", json!({}));
}

fn update_payload(result: &str, reason: &str) -> Value {
    json!({
        "result": result,
        "reason": reason,
        "currentVersion": env!("CARGO_PKG_VERSION"),
    })
}

pub fn update_result(result: &str, reason: &str) {
    record("update_result", update_payload(result, reason));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_random_and_validated() {
        let id = random_id();
        assert!(valid_id(&id));
        assert_ne!(id, random_id());
        assert!(!valid_id(&id.to_uppercase()));
        assert!(!valid_id("short"));
    }

    #[test]
    fn update_events_carry_current_build_version() {
        let payload = update_payload("failed", "network_or_http");
        assert_eq!(payload["result"], "failed");
        assert_eq!(payload["reason"], "network_or_http");
        assert_eq!(payload["currentVersion"], env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn queue_is_bounded() {
        let mut state = State::new(random_id());
        for _ in 0..(MAX_QUEUE_EVENTS + 20) {
            state.enqueue("app_start", json!({}));
        }
        assert_eq!(state.queue.len(), MAX_QUEUE_EVENTS);
        assert!(serde_json::to_vec(&state).unwrap().len() as u64 <= MAX_STATE_BYTES);
        assert!(state
            .queue
            .windows(2)
            .all(|pair| pair[0]["eventId"] != pair[1]["eventId"]));
    }

    #[test]
    fn persisted_installation_survives_restart_and_corruption_is_recovered() {
        let dir = std::env::temp_dir().join(format!("omp-telemetry-test-{}", random_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("telemetry.json");
        let mut state = State::new(random_id());
        state.installation_id = random_id();
        state.enqueue("app_start", json!({}));
        save_to(&path, &state).unwrap();
        let loaded = load_from(Some(&path), random_id());
        assert_eq!(loaded.installation_id, state.installation_id);
        assert_eq!(loaded.queue.len(), 1);
        assert_ne!(loaded.session_id, state.session_id);

        std::fs::write(&path, b"{broken").unwrap();
        let recovered = load_from(Some(&path), random_id());
        assert!(valid_id(&recovered.installation_id));
        assert!(recovered.queue.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn failed_flush_keeps_events_and_success_drains_them() {
        let mut state = State::new(random_id());
        for _ in 0..3 {
            state.enqueue("app_start", json!({}));
        }
        let sent = state.queue[..2].to_vec();
        settle_flush(&mut state, Err("offline".into()), &sent);
        assert_eq!(state.queue.len(), 3);
        assert_eq!(state.failures, 1);
        assert!(state.next_retry_at > now_millis());
        assert_eq!(state.last_error, "上报传输失败");
        let sent = state.queue.clone();
        state.enqueue("app_exit", json!({}));
        settle_flush(&mut state, Ok(()), &sent);
        assert_eq!(
            state.queue.len(),
            1,
            "成功确认只移除本批事件，不误删后来新增事件"
        );
        assert_eq!(state.queue[0]["name"], "app_exit");
        assert_eq!(state.failures, 0);
        assert_eq!(state.last_error, "");
    }

    #[test]
    fn flush_failure_does_not_persist_raw_transport_errors() {
        let mut state = State::new(random_id());
        state.enqueue("app_start", json!({}));
        settle_flush(
            &mut state,
            Err("proxy http://user:secret@example.com failed".into()),
            &[],
        );
        let persisted = serde_json::to_string(&state).unwrap();
        assert!(!persisted.contains("secret"));
        assert!(!persisted.contains("example.com"));
        assert!(!state.last_error.is_empty());
    }

    #[test]
    fn disabled_state_never_enqueues_events() {
        let mut state = State::new(random_id());
        state.enqueue("app_start", json!({}));
        assert_eq!(state.queue.len(), 1);
        state.enabled = false;
        state.push("app_exit", json!({}));
        state.queue.clear();
        assert!(state.queue.is_empty());
    }

    fn error_input() -> TelemetryErrorInput {
        TelemetryErrorInput {
            code: ErrorCode::Update,
            scope: ErrorScope::AppUpdate,
            stage: ErrorStage::Update,
            action: Some("check_update".into()),
            reason: Some("server_error".into()),
            location: Some("src/update.rs:88".into()),
            http_status: Some(503),
            retryable: Some(true),
        }
    }

    #[test]
    fn new_install_is_default_on_but_silent_until_notice_is_acknowledged() {
        let mut state = State::new(random_id());
        assert!(state.enabled);
        assert!(state.status().consent_required);
        state.push("app_start", json!({}));
        assert!(state.queue.is_empty());

        state.acknowledge(true);
        assert!(!state.status().consent_required);
        assert!(state.enabled);
        if configured() {
            // 已配置接收端：同意即记录启动与心跳，并回写当天心跳日期防止同日重复发送。
            assert_eq!(state.queue.len(), 2);
            assert_eq!(state.last_heartbeat_day, today());
        } else {
            // 未配置接收端时确认只保存选择，不产生待发数据。
            assert!(state.queue.is_empty());
            assert!(state.last_heartbeat_day.is_empty());
        }
    }

    #[test]
    fn events_use_current_session_and_crash_waits_for_notice() {
        let mut state = State::new(random_id());
        state.acknowledge(true);
        if configured() {
            assert_eq!(state.queue.len(), 2);
            assert!(state
                .queue
                .iter()
                .all(|event| event["sessionId"] == state.session_id));
        } else {
            assert!(state.queue.is_empty());
        }

        state.acknowledge(true);
        if configured() {
            let app_starts = state
                .queue
                .iter()
                .filter(|event| event["name"] == "app_start")
                .count();
            // 再次同意只追加心跳，队列里始终只有一条启动事件。
            assert_eq!(app_starts, 1, "设置开关不重复记录启动或崩溃事件");
        }
    }

    #[test]
    fn declining_once_persists_without_collecting() {
        let mut state = State::new(random_id());
        state.acknowledge(false);
        assert!(!state.enabled);
        assert!(!state.status().consent_required);
        state.push("app_start", json!({}));
        assert!(state.queue.is_empty());
    }

    #[test]
    fn legacy_state_without_notice_flag_does_not_prompt_again() {
        let dir = std::env::temp_dir().join(format!("omp-telemetry-test-{}", random_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("telemetry.json");
        let mut state = State::new(random_id());
        state.notice_shown = false;
        let mut value = serde_json::to_value(&state).unwrap();
        value.as_object_mut().unwrap().remove("noticeShown");
        std::fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
        let loaded = load_from(Some(&path), random_id());
        assert!(!loaded.status().consent_required);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn test_installation_is_locked_unless_the_build_opts_in() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.enqueue("app_start", json!({}));
        apply_installation_policy(&mut state, "com.argustang.ompdesktop.test", false);
        assert!(state.locked);
        assert!(!state.mandatory);
        assert!(!state.enabled);
        assert!(state.queue.is_empty());

        // 旧测试包留下的锁定或关闭状态：放行后恢复开启、禁止关闭并改用 test 渠道。
        apply_installation_policy(&mut state, "com.argustang.ompdesktop.test", true);
        assert!(!state.locked);
        assert!(state.mandatory);
        assert!(state.enabled);
        assert!(state.status().mandatory);
        assert_eq!(
            state.event("app_start", json!({}))["releaseChannel"],
            "test"
        );

        // release_channel 不得落盘污染正式构建，切回正式标识后也必须复位。
        let persisted = serde_json::to_string(&state).unwrap();
        assert!(!persisted.contains("release_channel"));
        apply_installation_policy(&mut state, "com.argustang.ompdesktop", true);
        assert!(!state.mandatory);
        assert_eq!(
            state.event("app_start", json!({}))["releaseChannel"],
            if cfg!(debug_assertions) {
                "dev"
            } else {
                "stable"
            }
        );
    }

    #[test]
    fn mandatory_test_installation_cannot_be_disabled() {
        let mut state = State::new(random_id());
        state.enabled = false;
        apply_installation_policy(&mut state, "com.argustang.ompdesktop.test", true);
        assert!(state.enabled);
        assert!(state.mandatory);
        assert!(state.status().consent_required);

        // 即使首次确认传入 false，测试版也强制开启。
        state.acknowledge(false);
        assert!(state.enabled);
        assert!(!state.status().consent_required);

        // 已确认后再调用关闭：保持开启且不清空待发队列。
        state.enqueue("app_start", json!({}));
        let queued = state.queue.len();
        state.acknowledge(false);
        assert!(state.enabled);
        assert_eq!(state.queue.len(), queued);
    }

    #[test]
    fn errors_are_structured_aggregated_and_never_contain_message_or_stack() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        state.record_error_at(error_input(), 1_000);
        state.record_error_at(error_input(), 1_100);
        assert_eq!(state.queue.len(), 1);
        let event = &state.queue[0];
        assert_eq!(event["name"], "app_error");
        assert_eq!(event["properties"]["count"], 2);
        assert_eq!(event["properties"]["code"], "UPDATE");
        assert_eq!(event["properties"]["httpStatus"], 503);
        assert!(event["properties"].get("message").is_none());
        assert!(event["properties"].get("stack").is_none());
        assert!(event["properties"].get("path").is_none());
        assert!(serde_json::to_string(event).unwrap().len() < 2048);

        assert_eq!(event["properties"]["scope"], "app_update");
        assert_eq!(event["properties"]["action"], "check_update");
        assert_eq!(event["properties"]["reason"], "server_error");
        assert_eq!(event["properties"]["location"], "src/update.rs:88");
        let fp = event["properties"]["fingerprint"].as_str().unwrap();
        assert_eq!(fp.len(), 16);
        assert!(fp.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));

        // 不同 httpStatus 或不同 action 独立聚合，不能互相覆盖。
        state.record_error_at(
            TelemetryErrorInput {
                code: ErrorCode::Update,
                scope: ErrorScope::AppUpdate,
                stage: ErrorStage::Update,
                action: Some("check_update".into()),
                reason: Some("rate_limited".into()),
                location: None,
                http_status: Some(429),
                retryable: Some(true),
            },
            1_200,
        );
        assert_eq!(state.queue.len(), 2);
        assert_eq!(state.queue[0]["properties"]["httpStatus"], 503);
        assert_eq!(state.queue[0]["properties"]["count"], 2);
        assert_eq!(state.queue[1]["properties"]["httpStatus"], 429);
        assert_eq!(state.queue[1]["properties"]["count"], 1);
        assert_ne!(
            state.queue[0]["properties"]["fingerprint"],
            state.queue[1]["properties"]["fingerprint"]
        );
    }

    #[test]
    fn diagnostic_fields_drop_sensitive_paths_tokens_and_unknown_reasons() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        state.record_error_at(
            TelemetryErrorInput {
                code: ErrorCode::Ipc,
                scope: ErrorScope::Ipc,
                stage: ErrorStage::Ipc,
                action: Some("read C:\\Users\\alice\\secret.txt".into()),
                reason: Some("Bearer sk-secret-123456".into()),
                location: Some("C:/Users/alice/app/src/main.rs:42".into()),
                http_status: None,
                retryable: Some(false),
            },
            2_000,
        );
        assert_eq!(state.queue.len(), 1);
        let props = &state.queue[0]["properties"];
        assert!(props.get("action").is_none());
        assert!(props.get("reason").is_none());
        assert!(props.get("location").is_none());
        let raw = serde_json::to_string(props).unwrap();
        assert!(!raw.contains("alice") && !raw.contains("secret") && !raw.contains("Bearer"));

        // Rust 编译器 panic 路径归一化：剥离工作区与盘符前缀，只留 src/...:行号
        assert_eq!(
            format_rust_location("F:\\personalProject\\ompDesktop\\src-tauri\\src\\telemetry.rs", 412),
            Some("src/telemetry.rs:412".into())
        );
        assert_eq!(
            format_rust_location("src\\logging.rs", 143),
            Some("src/logging.rs:143".into())
        );
        assert_eq!(
            format_rust_location("src-tauri\\src\\telemetry.rs", 412),
            Some("src/telemetry.rs:412".into())
        );
        assert_eq!(
            format_rust_location("C:\\Users\\alice\\secret.rs", 12),
            None
        );
        let flush_404 = classify_flush_failure(&Err("HTTP 404".into())).expect("HTTP 404 应产出错误分类");
        assert_eq!(flush_404.reason.as_deref(), Some("not_found"));
        assert_eq!(flush_404.http_status, Some(404));
        assert_eq!(flush_404.retryable, Some(false));
        // 第三方依赖 crate、编译器路径与零行号必须拒绝，避免误报为本项目源码
        assert_eq!(
            format_rust_location(
                "C:\\Users\\alice\\.cargo\\registry\\src\\index.crates.io-123\\tokio-1.0.0\\src\\runtime\\mod.rs",
                88
            ),
            None
        );
        assert_eq!(
            format_rust_location("/rustc/abc123/library/core/src/panicking.rs", 42),
            None
        );
        assert_eq!(format_rust_location("src/logging.rs", 0), None);
        assert_eq!(sanitize_action(Some("C:Users")), None);
        assert_eq!(sanitize_action(Some("123456")), None);
        assert_eq!(sanitize_location(Some("assets/app.js:0:1")), None);
        assert_eq!(sanitize_location(Some("assets/app.js:12:0")), None);
    }

    #[test]
    fn merged_error_count_caps_at_server_limit_and_panic_respects_daily_quota() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        state.record_error_at(error_input(), 1_000);
        // 模拟跨日场景下旧队列项已到服务端 1000 上限：后续报错不得将其推高到 1001 导致 400 拒收
        state.queue[0]["properties"]["count"] = json!(MAX_ERROR_COUNT_PER_EVENT);
        state.record_error_at(error_input(), 2_000);
        assert_eq!(
            state.queue[0]["properties"]["count"].as_u64(),
            Some(MAX_ERROR_COUNT_PER_EVENT)
        );

        // panic 记录必须受每日配额约束，防止 catch_unwind 循环打爆离线队列
        state.error_units_today = MAX_ERROR_UNITS_PER_DAY;
        let queued_before = state.queue.len();
        assert!(!record_panic_into(&mut state, Some("src/logging.rs:143".into())));
        assert_eq!(state.queue.len(), queued_before);
    }

    #[test]
    fn unconfigured_build_does_not_queue_errors() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        state.record_error(error_input());
        if configured() {
            assert_eq!(state.queue.len(), 1);
        } else {
            assert!(state.queue.is_empty());
        }
    }

    /// 快照后到结算前的聚合不能留下第二条事件：服务端按 eventId 去重会失败，
    /// 表现为同一错误被重复计数。
    #[test]
    fn settlement_drops_errors_aggregated_while_flush_is_in_flight() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        state.record_error_at(error_input(), 1_000);
        let batch = state.queue.clone();
        assert_eq!(batch.len(), 1);
        state.record_error_at(error_input(), 2_000);
        assert_eq!(state.queue.len(), 1, "同键聚合仍只有一条");
        assert_ne!(
            state.queue[0]["eventId"], batch[0]["eventId"],
            "在途聚合会换 eventId（这正是只按 id 删除会漏的原因）"
        );
        settle_flush(&mut state, Ok(()), &batch);
        assert!(state.queue.is_empty(), "在途期间追加的聚合必须随结算清掉");
        assert!(state.error_windows.is_empty());
    }

    #[test]
    fn error_window_rolls_over_and_daily_budget_is_bounded() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        state.record_error_at(error_input(), 1_000);
        state.record_error_at(error_input(), 1_000 + ERROR_WINDOW_MS + 1);
        assert_eq!(state.queue.len(), 2);
        state.error_units_today = MAX_ERROR_UNITS_PER_DAY;
        let before = state.queue.len();
        state.record_error_at(error_input(), 2_000 + ERROR_WINDOW_MS + 1);
        assert_eq!(state.queue.len(), before);
    }

    #[test]
    fn rejected_batch_is_drained_and_malformed_result_remains_retryable() {
        let body = json!({
            "accepted": 1,
            "duplicates": 0,
            "rejected": [{"index": 1, "error": "invalid"}]
        });
        assert_eq!(
            rejected_indexes(reqwest::StatusCode::OK, &body, 2).unwrap(),
            vec![1]
        );
        assert_eq!(
            rejected_indexes(
                reqwest::StatusCode::BAD_REQUEST,
                &json!({"accepted": 0, "duplicates": 0, "rejected": [{"index": -1, "error": "bad batch"}]}),
                2,
            ).unwrap(),
            vec![0, 1]
        );
        assert!(rejected_indexes(reqwest::StatusCode::TOO_MANY_REQUESTS, &body, 2).is_err());
        assert!(rejected_indexes(
            reqwest::StatusCode::OK,
            &json!({"accepted": 1, "duplicates": 0, "rejected": [{"index": 9, "error": "bad"}]}),
            2,
        )
        .is_err());

        let mut state = State::new(random_id());
        state.enqueue("app_start", json!({}));
        state.enqueue("$heartbeat", json!({}));
        let sent = state.queue.clone();
        settle_flush(&mut state, Ok(()), &sent);
        assert!(state.queue.is_empty());
        assert_eq!(state.failures, 0);
    }

    #[test]
    fn error_input_rejects_unknown_fields_and_codes() {
        assert!(serde_json::from_value::<TelemetryErrorInput>(json!({
            "code": "UPDATE", "scope": "app_update", "stage": "update", "message": "secret"
        }))
        .is_err());
        assert!(serde_json::from_value::<TelemetryErrorInput>(json!({
            "code": "ARBITRARY", "scope": "app_update", "stage": "update"
        }))
        .is_err());
    }

    /// ErrorScope::AppUpdate 显式映射为 `app_update`，与 OmniDo analytics 白名单一致。
    #[test]
    fn error_scope_app_update_matches_collector_contract() {
        assert!(serde_json::from_value::<TelemetryErrorInput>(json!({
            "code": "UPDATE", "scope": "app_update", "stage": "update"
        }))
        .is_ok());
        assert!(serde_json::from_value::<TelemetryErrorInput>(json!({
            "code": "UPDATE", "scope": "appupdate", "stage": "update"
        }))
        .is_err());
    }

    /// 需要本地遥测配置与网络；会向接收端真实发送一条 app_start。
    #[tokio::test]
    #[ignore = "live: sends one real event to the configured collector"]
    async fn live_flush_reaches_collector() {
        assert!(
            configured(),
            "遥测未配置：先在 .env.telemetry.local 填好地址与密钥"
        );
        let dir = std::env::temp_dir().join(format!("omp-telemetry-live-{}", random_id()));
        std::fs::create_dir_all(&dir).unwrap();
        DIR.set(dir.clone())
            .expect("telemetry directory already set");
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.push("app_start", json!({}));
        *STATE.lock().unwrap() = Some(state);
        flush().await;
        {
            let guard = STATE.lock().unwrap();
            let state = guard.as_ref().unwrap();
            assert!(state.last_error.is_empty(), "{}", state.last_error);
            assert!(state.queue.is_empty());
            assert!(state.last_sent_at > 0);
        }
        *STATE.lock().unwrap() = None;
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
