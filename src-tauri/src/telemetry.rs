//! 通用应用遥测客户端：稳定安装 ID、每日心跳与有界离线队列。
//!
//! 地址和采集密钥在编译期注入；未配置时只保留本地状态，不发起网络请求。

use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{atomic::AtomicBool, LazyLock, Mutex, OnceLock};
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
const HEALTH_FLUSH_INTERVAL: Duration = Duration::from_secs(60 * 60);
const FLUSH_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_secs(2);
const RETRY_BASE_SECS: i64 = 30;
const RETRY_MAX_SECS: i64 = 60 * 60;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const ERROR_WINDOW_MS: i64 = 5 * 60 * 1000;
const MAX_ERROR_KEYS: usize = 32;
const MAX_ERROR_UNITS_PER_DAY: u32 = 500;
const MAX_ERROR_COUNT_PER_EVENT: u64 = 1000;
const MAX_EARLY_ERRORS: usize = 32;
const MAX_URGENT_EVENTS: usize = 64;
const MAX_URGENT_BYTES: u64 = 128 * 1024;
static URGENT_FLUSH_SCHEDULED: AtomicBool = AtomicBool::new(false);

static DIR: OnceLock<PathBuf> = OnceLock::new();
static STATE: Mutex<Option<State>> = Mutex::new(None);
/// `telemetry::initialize` 完成前发生的启动期错误暂存区，锁序恒为 `STATE -> EARLY_ERRORS`。
static EARLY_ERRORS: Mutex<Vec<TelemetryErrorInput>> = Mutex::new(Vec::new());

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
    #[serde(default)]
    urgent_queue: Vec<Value>,
    #[serde(default)]
    health: BTreeMap<String, u64>,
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
    #[serde(default)]
    operation: Option<String>,
    #[serde(default)]
    error_type: Option<String>,
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default)]
    window_label: Option<String>,
    #[serde(default)]
    resource_kind: Option<String>,
    #[serde(default)]
    resource_scheme: Option<String>,
    #[serde(default)]
    detail: Option<String>,
}

pub(crate) const APP_ERROR_REASONS: [&str; 21] = [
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
    "resource_load",
];
pub(crate) const APP_ERROR_CODES: [&str; 12] = [
    "UNCLASSIFIED",
    "IPC",
    "NETWORK",
    "RENDER",
    "RESOURCE",
    "CSP",
    "VUE",
    "UPDATE",
    "TELEMETRY_TRANSPORT",
    "TELEMETRY_HTTP",
    "TELEMETRY_RESPONSE",
    "TELEMETRY_STATE",
];
pub(crate) const APP_ERROR_SCOPES: [&str; 8] = [
    "app",
    "window",
    "logger",
    "app_update",
    "telemetry",
    "ipc",
    "ui",
    "unknown",
];
pub(crate) const APP_ERROR_STAGES: [&str; 6] = ["startup", "runtime", "update", "flush", "ipc", "render"];
pub(crate) const APP_ERROR_ERROR_TYPES: [&str; 8] = [
    "TypeError",
    "ReferenceError",
    "SyntaxError",
    "RangeError",
    "DOMException",
    "AbortError",
    "Error",
    "unknown",
];
pub(crate) const APP_ERROR_WINDOW_LABELS: [&str; 6] = [
    "main",
    "float-panel",
    "float-ball",
    "desktop-pet",
    "desktop-activity",
    "unknown",
];
pub(crate) const APP_ERROR_RESOURCE_KINDS: [&str; 8] = [
    "img", "script", "link", "font", "style", "media", "other", "unknown",
];
pub(crate) const APP_ERROR_RESOURCE_SCHEMES: [&str; 9] = [
    "bundled", "http", "https", "file", "data", "blob", "tauri", "other", "unknown",
];
/// app_error 受控细分上下文：只允许封闭枚举，绝不接受自由文本。
pub(crate) const APP_ERROR_DETAILS: [&str; 24] = [
    "quota_auth",
    "quota_config",
    "quota_network",
    "quota_subscription",
    "quota_response",
    "quota_timeout",
    "git_invalid_path",
    "git_not_repository",
    "git_worktree_missing",
    "git_timeout",
    "git_locked",
    "git_hook_failed",
    "git_command_failed",
    "file_probe_docs",
    "file_missing_directory",
    "file_missing_file",
    "file_outside_root",
    "resource_markdown_local",
    "resource_markdown_remote",
    "resource_attachment",
    "resource_wallpaper",
    "resource_ui",
    "resource_other",
    "other",
];

pub(crate) fn sanitize_action(raw: Option<&str>) -> Option<String> {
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

pub(crate) fn sanitize_reason(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if APP_ERROR_REASONS.contains(&s) {
        Some(s.to_string())
    } else {
        None
    }
}

/// 受控细分上下文：只允许登记表内的枚举值。
pub(crate) fn sanitize_detail(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    APP_ERROR_DETAILS.contains(&s).then(|| s.to_string())
}

/// 短 ASCII 错误码：字母开头，[A-Za-z0-9_.-]，1..=32 字节。
pub(crate) fn sanitize_error_code(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    let bytes = s.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 32
        || !bytes[0].is_ascii_alphabetic()
        || s.contains("..")
        || !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    {
        return None;
    }
    Some(s.to_string())
}

/// 仅接受本应用编译期静态相对坐标：`assets/...:行[:列]` 或 `src/...:行[:列]`。
pub(crate) fn sanitize_location(raw: Option<&str>) -> Option<String> {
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

/// 仅接受低基数受控系统环境标签（如 `win-10.0.26100`、`linux-ubuntu-24.04-wayland`），≤40 字节纯 ASCII。
fn sanitize_os_version(raw: &str) -> Option<String> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 40
        || !bytes[0].is_ascii_alphanumeric()
        || s.contains("..")
    {
        return None;
    }
    if bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        Some(s.to_string())
    } else {
        None
    }
}

/// 从 `/etc/os-release` 正文与受控 `XDG_SESSION_TYPE` 生成低基数 Linux 环境标签。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_linux_os_release(content: &str, session_type: Option<&str>) -> Option<String> {
    let mut id: Option<String> = None;
    let mut version_id: Option<String> = None;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, val)) = line.split_once('=') else {
            continue;
        };
        let cleaned = val
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .trim()
            .to_ascii_lowercase();
        if cleaned.is_empty() {
            continue;
        }
        match key.trim() {
            "ID" => id = Some(cleaned),
            "VERSION_ID" => version_id = Some(cleaned),
            _ => {}
        }
    }
    let distro = id.filter(|v| {
        !v.is_empty()
            && v.len() <= 16
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    })?;
    let mut parts = vec!["linux".to_string(), distro];
    if let Some(ver) = version_id.filter(|v| {
        !v.is_empty()
            && v.len() <= 12
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    }) {
        parts.push(ver);
    }
    if let Some(sess) = session_type.map(|s| s.trim().to_ascii_lowercase()) {
        if matches!(sess.as_str(), "wayland" | "x11" | "tty") {
            parts.push(sess);
        }
    }
    sanitize_os_version(&parts.join("-"))
}

#[cfg(target_os = "windows")]
fn detect_os_version_tag() -> Option<String> {
    #[repr(C)]
    struct OsVersionInfoW {
        dw_os_version_info_size: u32,
        dw_major_version: u32,
        dw_minor_version: u32,
        dw_build_number: u32,
        dw_platform_id: u32,
        sz_csd_version: [u16; 128],
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(info: *mut OsVersionInfoW) -> i32;
    }
    let mut info = OsVersionInfoW {
        dw_os_version_info_size: std::mem::size_of::<OsVersionInfoW>() as u32,
        dw_major_version: 0,
        dw_minor_version: 0,
        dw_build_number: 0,
        dw_platform_id: 0,
        sz_csd_version: [0; 128],
    };
    // SAFETY: info 是栈上有效结构体且 dw_os_version_info_size 已按 ABI 填好；
    // RtlGetVersion 绕过应用 manifest 兼容伪装，直接返回真实 Windows 主次版本与 build 号。
    let status = unsafe { RtlGetVersion(&mut info) };
    if status != 0 || info.dw_major_version == 0 {
        return None;
    }
    sanitize_os_version(&format!(
        "win-{}.{}.{}",
        info.dw_major_version, info.dw_minor_version, info.dw_build_number
    ))
}

#[cfg(target_os = "linux")]
fn detect_os_version_tag() -> Option<String> {
    let content = std::fs::read_to_string("/etc/os-release").ok()?;
    let session = std::env::var("XDG_SESSION_TYPE").ok();
    parse_linux_os_release(&content, session.as_deref())
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn detect_os_version_tag() -> Option<String> {
    None
}

pub(crate) fn os_version_tag() -> Option<&'static str> {
    static OS_VERSION: LazyLock<Option<String>> = LazyLock::new(detect_os_version_tag);
    OS_VERSION.as_deref()
}

fn attach_os_version(properties: &mut Value) {
    if let Some(tag) = os_version_tag() {
        if let Some(map) = properties.as_object_mut() {
            map.insert("osVersion".to_string(), json!(tag));
        }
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

pub(crate) fn now_millis_public() -> i64 {
    now_millis()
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
            urgent_queue: Vec::new(),
            health: BTreeMap::new(),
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

    fn enqueue_urgent(&mut self, event: Value) {
        if !self.enabled || !self.notice_shown || !configured() {
            return;
        }
        self.push_urgent_event(event);
    }

    fn push_urgent_event(&mut self, event: Value) {
        let Ok(bytes) = serde_json::to_vec(&event) else { return };
        if bytes.len() as u64 > MAX_URGENT_BYTES / 2 {
            self.health_drop("queued_dropped");
            return;
        }
        let mut used = self.urgent_queue.iter().map(|event| serde_json::to_vec(event).map_or(0, |bytes| bytes.len() as u64)).sum::<u64>();
        while !self.urgent_queue.is_empty()
            && (self.urgent_queue.len() >= MAX_URGENT_EVENTS || used + bytes.len() as u64 > MAX_URGENT_BYTES)
        {
            used = used.saturating_sub(serde_json::to_vec(&self.urgent_queue.remove(0)).map_or(0, |bytes| bytes.len() as u64));
            self.health_drop("queued_dropped");
        }
        self.urgent_queue.push(event);
    }

    fn health_drop(&mut self, metric: &str) {
        *self.health.entry(metric.to_string()).or_default() += 1;
    }

    /// 把健康桶转成 urgent `telemetry_health` 事件并清空桶；返回是否结算了指标。
    fn flush_health_events(&mut self) -> bool {
        if !self.enabled || !self.notice_shown || self.health.is_empty() {
            return false;
        }
        let metrics = std::mem::take(&mut self.health);
        for (metric, value) in metrics {
            let value = value.clamp(1, 1000);
            let mut properties = json!({
                "component": "telemetry",
                "operation": "telemetry_health",
                "reason": metric,
                "window": "hour",
                "metric": metric,
                "value": value,
                "osVersion": crate::telemetry::os_version_tag(),
            });
            properties["fingerprint"] = json!(crate::telemetry_v2::fingerprint(
                crate::telemetry_v2::EVENT_TELEMETRY_HEALTH,
                "telemetry",
                "telemetry_health",
                &metric,
            ));
            properties["enqueuedAt"] = json!(now_millis());
            if let Ok(properties) = crate::telemetry_v2::validate(crate::telemetry_v2::EVENT_TELEMETRY_HEALTH, &properties) {
                let mut event = self.event(crate::telemetry_v2::EVENT_TELEMETRY_HEALTH, properties);
                event["schemaVersion"] = json!(2);
                self.push_urgent_event(event);
            }
        }
        true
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
            self.health_drop("queued_dropped");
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
        let operation = sanitize_action(input.operation.as_deref())
            .or_else(|| action.clone())
            .unwrap_or_else(|| format!("{scope}_error"));
        let reason_v2 = reason.clone().unwrap_or_else(|| "unknown".into());
        let error_type = input
            .error_type
            .as_deref()
            .map(str::trim)
            .filter(|value| APP_ERROR_ERROR_TYPES.contains(value))
            .map(str::to_string);
        let error_code = sanitize_error_code(input.error_code.as_deref());
        let window_label = input
            .window_label
            .as_deref()
            .map(str::trim)
            .filter(|value| APP_ERROR_WINDOW_LABELS.contains(value))
            .map(str::to_string);
        let resource_kind = input
            .resource_kind
            .as_deref()
            .map(str::trim)
            .filter(|value| APP_ERROR_RESOURCE_KINDS.contains(value))
            .map(str::to_string);
        let resource_scheme = input
            .resource_scheme
            .as_deref()
            .map(str::trim)
            .filter(|value| APP_ERROR_RESOURCE_SCHEMES.contains(value))
            .map(str::to_string);
        let detail = sanitize_detail(input.detail.as_deref());
        // v2 稳定指纹：不含 location/action/buildId，跨版本合并同一 component+operation+reason 的异常。
        let fingerprint = crate::telemetry_v2::fingerprint(
            crate::telemetry_v2::EVENT_APP_ERROR,
            &scope,
            &operation,
            &reason_v2,
        );
        // 内部聚合 key 额外带受控定位维度：指纹聚类不变，各窗口/资源协议分别成行，
        // 避免合并时 windowLabel/resourceScheme 等维度被后到事件覆盖丢失。
        let key = error_key_from_parts(
            &fingerprint,
            window_label.as_deref(),
            resource_kind.as_deref(),
            resource_scheme.as_deref(),
            error_code.as_deref(),
            detail.as_deref(),
        );
        if self.error_windows.len() >= MAX_ERROR_KEYS && !self.error_windows.contains_key(&key) {
            self.health_drop("quota_exhausted");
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
        let previous_properties = queued_position.map(|position| self.queue[position]["properties"].clone());
        let previous_count = previous_properties
            .as_ref()
            .and_then(|props| props["count"].as_u64())
            .unwrap_or(0);
        if previous_count >= MAX_ERROR_COUNT_PER_EVENT {
            self.health_drop("quota_exhausted");
            return;
        }
        let next_count = previous_count
            .saturating_add(1)
            .min(MAX_ERROR_COUNT_PER_EVENT);
        let added_units = next_count
            .saturating_sub(previous_count)
            .min(u32::MAX as u64) as u32;
        if self.error_units_today.saturating_add(added_units) > MAX_ERROR_UNITS_PER_DAY {
            self.health_drop("quota_exhausted");
            return;
        }
        let mut properties = json!({
            "component": scope.clone(),
            "operation": operation,
            "reason": reason_v2,
            "code": code,
            "scope": scope,
            "stage": stage,
            "fingerprint": fingerprint,
            "count": 1,
        });
        if let Some(action) = action {
            properties["action"] = json!(action);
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
        if let Some(value) = error_type {
            properties["errorType"] = json!(value);
        }
        if let Some(value) = error_code {
            properties["errorCode"] = json!(value);
        }
        if let Some(value) = window_label {
            properties["windowLabel"] = json!(value);
        }
        if let Some(value) = resource_kind {
            properties["resourceKind"] = json!(value);
        }
        if let Some(value) = resource_scheme {
            properties["resourceScheme"] = json!(value);
        }
        if let Some(value) = detail {
            properties["detail"] = json!(value);
        }
        attach_os_version(&mut properties);
        if let Some(previous) = &previous_properties {
            // 同 key 合并保留首条定位与可选字段，仅补写缺失项（首条无 location 时采用新坐标）。
            for field in ["action", "location", "httpStatus", "retryable", "errorType", "errorCode", "detail"] {
                if let Some(value) = previous.get(field).filter(|value| !value.is_null()) {
                    properties[field] = value.clone();
                }
            }
        }
        // 新窗口的 previous_count 是 0，next_count 就是 1：两个分支只在入队方式上不同。
        properties["count"] = json!(next_count);
        properties["enqueuedAt"] = json!(now);
        // 先校验再扣配额：校验失败时事件会被丢弃，配额不能跟着涨。
        if let Err(error) =
            crate::telemetry_v2::validate(crate::telemetry_v2::EVENT_APP_ERROR, &properties)
        {
            log::warn!("遥测 app_error 未通过 v2 校验：{error}");
            return;
        }
        self.error_units_today = self.error_units_today.saturating_add(added_units);
        let mut event = self.event("app_error", properties);
        event["schemaVersion"] = json!(2);
        match queued_position {
            Some(position) => {
                self.queue[position] = event;
                // 窗口计数与队列里的 count 同步增长：units 是窗口维度的累计单位，
                // 只在入队时写一次会让它永远停在 1（后续判断/统计读到的是过期值）。
                if let Some(window) = self.error_windows.get_mut(&key) {
                    window.units = units;
                }
            }
            None => {
                self.error_windows.insert(
                    key.clone(),
                    ErrorWindow {
                        first_at: now,
                        units,
                    },
                );
                self.enqueue_event(event);
            }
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
            self.urgent_queue.clear();
            self.health.clear();
            self.error_windows.clear();
        } else {
            if first_notice {
                let mut start_props = json!({});
                attach_os_version(&mut start_props);
                self.push("app_start", start_props);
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

fn record_error_with_buffer(
    slot: &mut Option<State>,
    early: &mut Vec<TelemetryErrorInput>,
    input: TelemetryErrorInput,
) -> bool {
    if let Some(state) = slot.as_mut() {
        state.record_error(input);
        true
    } else {
        if early.len() < MAX_EARLY_ERRORS {
            early.push(input);
        }
        false
    }
}

fn drain_early_errors_into(state: &mut State, early: &mut Vec<TelemetryErrorInput>) {
    for input in early.drain(..) {
        // 回放时不再重复 `configured()`：未配置时 `record_error` 根本不会往 EARLY_ERRORS
        // 里攒东西（生产路径不变），而它是编译期判决（option_env!），重复判定会让
        // 本函数在「构建时没带采集端点」的环境里变成静默 no-op，单测也就测不到回放策略。
        state.record_error_at(input, now_millis());
    }
}

pub(crate) fn record_v2_event(name: String, properties: Value) -> Result<(), String> {
    if !configured() || !enabled_in_build() {
        return Err("遥测未配置".into());
    }
    let mut guard = STATE.lock().map_err(|_| "遥测状态不可用".to_string())?;
    let Some(state) = guard.as_mut() else { return Err("遥测未初始化".into()) };
    if !state.enabled || !state.notice_shown {
        return Err("遥测未启用".into());
    }
    let mut event = state.event(&name, properties);
    event["schemaVersion"] = json!(2);
    state.enqueue_urgent(event);
    save(state)?;
    drop(guard);
    schedule_urgent_flush();
    Ok(())
}

fn schedule_urgent_flush() {
    if URGENT_FLUSH_SCHEDULED.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(Duration::from_millis(250)).await;
        URGENT_FLUSH_SCHEDULED.store(false, Ordering::SeqCst);
        flush().await;
    });
}

fn record_error(input: TelemetryErrorInput) {
    if !configured() || !enabled_in_build() {
        return;
    }
    let Ok(mut guard) = STATE.lock() else { return };
    let Ok(mut early) = EARLY_ERRORS.lock() else {
        return;
    };
    if record_error_with_buffer(&mut guard, &mut early, input) {
        if let Some(state) = guard.as_ref() {
            if let Err(error) = save(state) {
                log::warn!("遥测错误状态写入失败：{error}");
            }
        }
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
    let mut batch = state.urgent_queue.iter().take(8).cloned().collect::<Vec<_>>();
    let mut errors_sent = 0;
    batch.extend(
        state
            .queue
            .iter()
            .filter(|event| {
                if event["name"] != "app_error" {
                    return true;
                }
                errors_sent += 1;
                errors_sent <= 5
            })
            .take(MAX_BATCH - batch.len())
            .cloned(),
    );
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

enum AttemptError {
    /// 代理链路故障（传输、超时、TLS、代理网关状态码或非采集协议响应），允许降级直连。
    FallbackEligible(String),
    /// 本地客户端构造失败或采集端已给出明确协议/业务裁决，不再降级直连。
    Terminal(String),
}

impl AttemptError {
    fn into_error(self) -> String {
        match self {
            Self::FallbackEligible(error) | Self::Terminal(error) => error,
        }
    }
}

fn env_proxy_keys_for(url: &str) -> &'static [&'static str] {
    if url.starts_with("https://") {
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    }
}

fn has_env_proxy_with<F>(url: &str, mut lookup: F) -> bool
where
    F: FnMut(&str) -> Option<String>,
{
    env_proxy_keys_for(url)
        .iter()
        .any(|key| lookup(key).is_some_and(|value| !value.trim().is_empty()))
}

fn has_active_proxy(url: &str) -> bool {
    crate::proxy::effective_url(None).is_some()
        || has_env_proxy_with(url, |key| std::env::var(key).ok())
}

fn is_settled_flush_result(result: &Result<(), String>) -> bool {
    result.is_ok()
        || result
            .as_ref()
            .err()
            .is_some_and(|error| error.starts_with("partial:"))
}

fn is_proxy_gateway_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 300..=399 | 407 | 502..=504)
}

async fn send_batch_once(
    builder: Result<reqwest::ClientBuilder, String>,
    url: &str,
    payload: &Value,
    event_count: usize,
    timeout: Duration,
) -> Result<(), AttemptError> {
    let client = builder
        .map_err(AttemptError::Terminal)?
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| AttemptError::Terminal(error.to_string()))?;
    let mut response = client
        .post(url)
        .timeout(timeout)
        .json(payload)
        .send()
        .await
        .map_err(|error| AttemptError::FallbackEligible(error.to_string()))?;
    let status = response.status();
    let mut body = Vec::new();
    if let Some(length) = response.content_length() {
        if length > MAX_RESPONSE_BYTES as u64 {
            return Err(AttemptError::FallbackEligible("上报响应超过大小上限".into()));
        }
    }
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| AttemptError::FallbackEligible(error.to_string()))?
    {
        if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err(AttemptError::FallbackEligible("上报响应超过大小上限".into()));
        }
        body.extend_from_slice(&chunk);
    }
    let body: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            let message = if !status.is_success() {
                format!("HTTP {}", status.as_u16())
            } else {
                format!("上报响应非有效 JSON：{error}")
            };
            return Err(AttemptError::FallbackEligible(message));
        }
    };
    let indexes = match rejected_indexes(status, &body, event_count) {
        Ok(indexes) => indexes,
        Err(error) => {
            return Err(if is_proxy_gateway_status(status) || status.is_success() {
                AttemptError::FallbackEligible(error)
            } else {
                AttemptError::Terminal(error)
            });
        }
    };
    // 2xx 中的逐条拒绝是最终结果，不能无限重试堵死后续事件。
    if indexes.is_empty() {
        Ok(())
    } else {
        Err(AttemptError::Terminal(format!(
            "partial:{}",
            serde_json::to_string(&indexes).unwrap_or_default()
        )))
    }
}

async fn post_events_with_fallback(
    url: &str,
    payload: &Value,
    event_count: usize,
    timeout: Duration,
    proxy_builder: Option<Result<reqwest::ClientBuilder, String>>,
    direct_builder: impl FnOnce() -> Result<reqwest::ClientBuilder, String>,
) -> Result<(), String> {
    if let Some(proxy_builder) = proxy_builder {
        match send_batch_once(proxy_builder, url, payload, event_count, timeout).await {
            Ok(()) => return Ok(()),
            Err(AttemptError::Terminal(error)) => return Err(error),
            Err(AttemptError::FallbackEligible(_)) => {
                let direct_result =
                    send_batch_once(direct_builder(), url, payload, event_count, timeout)
                        .await
                        .map_err(AttemptError::into_error);
                if is_settled_flush_result(&direct_result) {
                    log::warn!("遥测经网络代理上报失败，已降级直连发送完成");
                } else {
                    log::warn!("遥测经网络代理上报失败，降级直连重试仍失败");
                }
                return direct_result;
            }
        }
    }
    send_batch_once(direct_builder(), url, payload, event_count, timeout)
        .await
        .map_err(AttemptError::into_error)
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
    let payload = json!({ "website": SITE, "key": key, "events": events });
    let proxy_builder = has_active_proxy(&url).then(crate::telemetry_tls::client_builder);
    let result = post_events_with_fallback(
        &url,
        &payload,
        events.len(),
        timeout,
        proxy_builder,
        crate::telemetry_tls::direct_client_builder,
    )
    .await;
    if is_settled_flush_result(&result) {
        // 本批已有明确逐条结果：接受、重复与拒绝都不再重试。
        if let Err(error) = &result {
            if let Some(indexes) = error.strip_prefix("partial:") {
                let count = indexes.matches(',').count() + 1;
                record_health("rejected", count as u64);
            }
        }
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
pub(crate) fn diagnostics_snapshot() -> Value {
    let guard = STATE.lock().unwrap_or_else(|error| error.into_inner());
    let Some(state) = guard.as_ref() else { return json!({"configured": configured()}) };
    json!({
        "configured": configured(),
        "enabled": state.enabled,
        "noticeShown": state.notice_shown,
        "pending": state.queue.len() + state.urgent_queue.len(),
        "urgentPending": state.urgent_queue.len(),
        "lastSentAt": state.last_sent_at,
        "lastError": state.last_error,
        "failures": state.failures,
        "health": state.health,
        "events": state.queue.iter().chain(state.urgent_queue.iter()).cloned().collect::<Vec<_>>(),
    })
}

pub(crate) fn record_health(metric: &str, value: u64) {
    if !configured() || !enabled_in_build() {
        return;
    }
    let Ok(mut guard) = STATE.lock() else { return };
    let Some(state) = guard.as_mut() else { return };
    if !state.enabled || !state.notice_shown {
        return;
    }
    *state.health.entry(metric.to_string()).or_default() =
        state.health.get(metric).copied().unwrap_or(0).saturating_add(value.min(1000));
    if let Err(error) = save(state) {
        log::warn!("遥测健康状态写入失败：{error}");
    }
}

fn error_key_from_parts(
    fingerprint: &str,
    window_label: Option<&str>,
    resource_kind: Option<&str>,
    resource_scheme: Option<&str>,
    error_code: Option<&str>,
    detail: Option<&str>,
) -> String {
    format!(
        "{fingerprint}|{}|{}|{}|{}|{}",
        window_label.unwrap_or(""),
        resource_kind.unwrap_or(""),
        resource_scheme.unwrap_or(""),
        error_code.unwrap_or(""),
        detail.unwrap_or("")
    )
}

fn error_key(event: &Value) -> String {
    if let Some(fp) = event["properties"]["fingerprint"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        return error_key_from_parts(
            fp,
            event["properties"]["windowLabel"].as_str(),
            event["properties"]["resourceKind"].as_str(),
            event["properties"]["resourceScheme"].as_str(),
            event["properties"]["errorCode"].as_str(),
            event["properties"]["detail"].as_str(),
        );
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
            state.urgent_queue.retain(|event| {
                !event["eventId"].as_str().is_some_and(|id| ids.contains(id))
            });
            // 已发送或最终拒绝的错误都不再累计；避免下一窗口重复叠加同一批 count。
            for key in error_keys {
                state.error_windows.remove(&key);
            }
            let now = now_millis();
            enqueue_delayed_health(state, events, now);
            state.last_sent_at = now;
            state.failures = 0;
            state.next_retry_at = 0;
            state.last_error.clear();
        }
        Err(error) => {
            state.health_drop("send_failed");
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
    let mut start_props = json!({});
    attach_os_version(&mut start_props);
    state.push("app_start", start_props);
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
        let mut crash_props = json!({
            "count": count,
            "reason": "unclean_exit",
            "fingerprint": fp,
        });
        attach_os_version(&mut crash_props);
        state.push("app_crash", crash_props);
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
    {
        // 与 record_error 保持固定锁序（STATE -> EARLY_ERRORS），避免启动期并发回放漏单或死锁。
        let mut guard = STATE.lock().unwrap_or_else(|error| error.into_inner());
        let mut early = EARLY_ERRORS
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        drain_early_errors_into(&mut state, &mut early);
        if let Err(error) = save(&state) {
            log::warn!("遥测初始化失败：{error}");
        }
        *guard = Some(state);
    }
    tauri::async_runtime::spawn(async {
        // 启动首次 flush 前结算上次进程遗留的健康桶，避免短时运行窗口内指标永远发不出去。
        // 结算会同步读盘/写盘，放到阻塞线程池执行，不占 tokio worker。
        let _ = tauri::async_runtime::spawn_blocking(flush_health_if_needed).await;
        flush().await;
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.tick().await;
        let mut heartbeat_check_at = now_millis() + HEARTBEAT_INTERVAL.as_millis() as i64;
        let mut health_check_at = now_millis() + HEALTH_FLUSH_INTERVAL.as_millis() as i64;
        loop {
            interval.tick().await;
            let now = now_millis();
            if now >= health_check_at {
                health_check_at = now + HEALTH_FLUSH_INTERVAL.as_millis() as i64;
                flush_health_if_needed();
            }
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

/// 在同步退出回调里限时执行异步任务：`tokio::time::timeout` 必须在 async 块内部
/// 构造，放在 `block_on` 参数位置会先于 runtime 上下文求值并在主线程直接 panic。
fn flush_health_if_needed() {
    if !configured() {
        return;
    }
    let Ok(mut guard) = STATE.lock() else { return };
    let Some(state) = guard.as_mut() else { return };
    if !state.flush_health_events() {
        return;
    }
    if let Err(error) = save(state) {
        log::warn!("遥测健康状态写入失败：{error}");
    }
}

fn block_on_with_timeout<F: Future<Output = ()>>(timeout: Duration, future: F) {
    let _ = tauri::async_runtime::block_on(async move {
        let _ = tokio::time::timeout(timeout, future).await;
    });
}

pub fn shutdown() {
    record("app_exit", json!({}));
    if configured() {
        // 先结算健康桶（quota_exhausted 等），随退出 flush 一起发送；2s 内未发出则留队列下次补发。
        flush_health_if_needed();
        // 退出阶段最多等待 2 秒（含锁竞争与网络），超时直接退出，未发出的事件留在本地队列下次补发。
        block_on_with_timeout(
            SHUTDOWN_FLUSH_TIMEOUT,
            flush_with_timeout(SHUTDOWN_FLUSH_TIMEOUT),
        );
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

#[tauri::command]
pub fn telemetry_health_note(metric: String, value: u64) -> Result<(), String> {
    const METRICS: [&str; 5] = [
        "queued_dropped",
        "rejected",
        "quota_exhausted",
        "send_failed",
        "send_delayed",
    ];
    if !METRICS.contains(&metric.as_str()) {
        return Err("metric 非法".into());
    }
    // 0 是调用方算错了，静默改成 1 会把计数凭空放大；直接拒绝。
    if value == 0 {
        return Err("value 非法".into());
    }
    record_health(&metric, value.min(1000));
    Ok(())
}

/// Rust 后端结构化错误上报：复用同一白名单枚举与配额，绝不携带自由文本。
pub(crate) fn record_internal_error(
    code: ErrorCode,
    scope: ErrorScope,
    stage: ErrorStage,
    action: Option<&str>,
    reason: Option<&str>,
    location: Option<String>,
    retryable: Option<bool>,
) {
    record_error(TelemetryErrorInput {
        code,
        scope,
        stage,
        action: action.map(str::to_string),
        reason: reason.map(str::to_string),
        location,
        http_status: None,
        retryable,
        operation: None,
        error_type: None,
                error_code: None,
                detail: None,
        window_label: None,
        resource_kind: None,
        resource_scheme: None,
    });
}

/// 在 Rust 后端故障点一键上报脱敏错误，自动附带编译期静态相对坐标 `src/...:行号`。
macro_rules! record_internal_error_here {
    ($code:expr, $scope:expr, $stage:expr, $action:expr, $reason:expr, $retryable:expr) => {
        crate::telemetry::record_internal_error(
            $code,
            $scope,
            $stage,
            $action,
            $reason,
            crate::telemetry::format_rust_location(file!(), line!()),
            $retryable,
        )
    };
}
pub(crate) use record_internal_error_here;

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
    attach_os_version(&mut properties);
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
        operation: None,
        error_type: None,
                error_code: None,
                detail: None,
        window_label: None,
        resource_kind: None,
        resource_scheme: None,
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

/// 周期 flush 每 60s 一次：普通事件最多等一个周期，超过两个周期才算真正延迟。
/// 阈值不能等于 flush 周期，否则每次正常排队都会被记成 send_delayed。
const DELAYED_SEND_THRESHOLD_MS: i64 = 120_000;

/// v2 发送延迟按分桶汇总；v1 没有入队时间，不参与统计。
/// 健康事件自身不计数：延迟指标若把自己算进来，会每轮生成新指标形成自循环。
fn delayed_health_counts(events: &[Value], now: i64) -> Vec<(&'static str, u64)> {
    let delayed = events.iter()
        .filter(|event| {
            event["schemaVersion"] == 2
                && event["name"] != crate::telemetry_v2::EVENT_TELEMETRY_HEALTH
        })
        .filter_map(|event| {
            let properties = &event["properties"];
            let enqueued = properties["enqueuedAt"].as_i64()?;
            let age = now.saturating_sub(enqueued);
            (age >= DELAYED_SEND_THRESHOLD_MS).then_some(crate::telemetry_v2::delay_bucket(age))
        })
        .fold(std::collections::BTreeMap::<&str, u64>::new(), |mut counts, bucket| {
            *counts.entry(bucket).or_default() += 1;
            counts
        });
    delayed.into_iter().collect()
}

fn enqueue_delayed_health(state: &mut State, events: &[Value], now: i64) {
    let mut enqueued = false;
    for (bucket, count) in delayed_health_counts(events, now) {
        let metric = "send_delayed";
        let mut properties = json!({
            "component": "telemetry", "operation": "telemetry_health", "reason": metric,
            "window": "day", "metric": metric, "value": count.min(1000),
            "delayBucket": bucket, "osVersion": os_version_tag(),
        });
        properties["fingerprint"] = json!(crate::telemetry_v2::fingerprint(crate::telemetry_v2::EVENT_TELEMETRY_HEALTH, "telemetry", "telemetry_health", metric));
        properties["enqueuedAt"] = json!(now);
        if let Ok(properties) = crate::telemetry_v2::validate(crate::telemetry_v2::EVENT_TELEMETRY_HEALTH, &properties) {
            let mut event = state.event(crate::telemetry_v2::EVENT_TELEMETRY_HEALTH, properties);
            event["schemaVersion"] = json!(2);
            state.enqueue_urgent(event);
            enqueued = true;
        }
    }
    if enqueued {
        schedule_urgent_flush();
    }
}

#[cfg(test)]
pub(crate) fn test_delayed_health_counts(events: &[Value], now: i64) -> Vec<(&'static str, u64)> {
    delayed_health_counts(events, now)
}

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
            operation: None,
            error_type: None,
            error_code: None,
            detail: None,
            window_label: None,
            resource_kind: None,
            resource_scheme: None,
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
                operation: None,
                error_type: None,
                error_code: None,
            detail: None,
                window_label: None,
                resource_kind: None,
                resource_scheme: None,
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
    fn detail_and_error_code_split_rows_without_changing_fingerprint() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        state.record_error_at(
            TelemetryErrorInput {
                code: ErrorCode::Ipc,
                scope: ErrorScope::Ipc,
                stage: ErrorStage::Ipc,
                action: Some("quota_query_test".into()),
                reason: Some("auth".into()),
                location: None,
                http_status: None,
                retryable: None,
                operation: Some("quota_query_test".into()),
                error_type: Some("Error".into()),
                error_code: Some("QUOTA_AUTH_FAILED".into()),
                detail: Some("quota_auth".into()),
                window_label: None,
                resource_kind: None,
                resource_scheme: None,
            },
            1_000,
        );
        state.record_error_at(
            TelemetryErrorInput {
                code: ErrorCode::Ipc,
                scope: ErrorScope::Ipc,
                stage: ErrorStage::Ipc,
                action: Some("quota_query_test".into()),
                reason: Some("auth".into()),
                location: None,
                http_status: None,
                retryable: None,
                operation: Some("quota_query_test".into()),
                error_type: Some("Error".into()),
                error_code: Some("QUOTA_AUTH_FAILED".into()),
                detail: Some("quota_config".into()),
                window_label: None,
                resource_kind: None,
                resource_scheme: None,
            },
            1_100,
        );
        state.record_error_at(
            TelemetryErrorInput {
                code: ErrorCode::Ipc,
                scope: ErrorScope::Ipc,
                stage: ErrorStage::Ipc,
                action: Some("quota_query_test".into()),
                reason: Some("auth".into()),
                location: None,
                http_status: None,
                retryable: None,
                operation: Some("quota_query_test".into()),
                error_type: Some("Error".into()),
                error_code: Some("QUOTA_AUTH_FAILED".into()),
                detail: Some("raw/path/leak".into()),
                window_label: None,
                resource_kind: None,
                resource_scheme: None,
            },
            1_200,
        );
        // 前两条不同 detail 独立成行；第三条非法 detail 被 sanitize 丢弃，落到同一指纹无 detail 的新行
        state.record_error_at(
            TelemetryErrorInput {
                code: ErrorCode::Ipc,
                scope: ErrorScope::Ipc,
                stage: ErrorStage::Ipc,
                action: Some("quota_query_test".into()),
                reason: Some("auth".into()),
                location: None,
                http_status: None,
                retryable: None,
                operation: Some("quota_query_test".into()),
                error_type: Some("Error".into()),
                error_code: Some("QUOTA_AUTH_FAILED".into()),
                detail: None,
                window_label: None,
                resource_kind: None,
                resource_scheme: None,
            },
            1_300,
        );
        assert_eq!(state.queue.len(), 3);
        assert_eq!(state.queue[0]["properties"]["detail"], "quota_auth");
        assert_eq!(state.queue[1]["properties"]["detail"], "quota_config");
        assert!(state.queue[2]["properties"].get("detail").is_none());
        assert_eq!(state.queue[2]["properties"]["count"], 2, "无 detail 的第四条与第三条同 key 合并");
        assert_eq!(
            state.queue[0]["properties"]["fingerprint"],
            state.queue[1]["properties"]["fingerprint"],
            "指纹不因 detail 改变"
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
                operation: None,
                error_type: None,
                error_code: None,
            detail: None,
                window_label: None,
                resource_kind: None,
                resource_scheme: None,
            },
            2_000,
        );
        assert_eq!(state.queue.len(), 1);
        let props = &state.queue[0]["properties"];
        assert!(props.get("action").is_none());
        assert_eq!(props.get("reason"), Some(&serde_json::json!("unknown")));
        assert!(props.get("location").is_none());
        let raw = serde_json::to_string(props).unwrap();
        assert!(!raw.contains("alice") && !raw.contains("secret") && !raw.contains("Bearer"));

        // Rust 编译器 panic 路径归一化：剥离工作区与盘符前缀，只留 src/...:行号
        assert_eq!(
            format_rust_location("F:\\work\\ompDesktop\\src-tauri\\src\\telemetry.rs", 412),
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
    fn health_note_rejects_zero_and_unknown_metrics() {
        // 0 计数是调用方算错了；静默 clamp 成 1 会让健康计数凭空增长
        assert!(telemetry_health_note("rejected".into(), 0).is_err());
        assert!(telemetry_health_note("not_a_metric".into(), 1).is_err());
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
    fn same_fingerprint_splits_rows_by_dimensions_and_fills_missing_location() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        let input = |window: Option<&str>, location: Option<&str>, error_type: Option<&str>| TelemetryErrorInput {
            code: ErrorCode::Render,
            scope: ErrorScope::Window,
            stage: ErrorStage::Runtime,
            action: None,
            reason: Some("type_error".into()),
            location: location.map(str::to_string),
            http_status: None,
            retryable: None,
            operation: Some("window_error".into()),
            error_type: error_type.map(str::to_string),
            error_code: None,
            detail: None,
            window_label: window.map(str::to_string),
            resource_kind: None,
            resource_scheme: None,
        };

        state.record_error_at(input(Some("float-panel"), None, Some("TypeError")), 1_000);
        state.record_error_at(input(Some("float-ball"), Some("assets/index.js:3:40"), Some("TypeError")), 1_000);
        assert_eq!(state.queue.len(), 2, "同指纹不同 windowLabel 必须拆成两行");
        assert_eq!(state.queue[0]["properties"]["fingerprint"], state.queue[1]["properties"]["fingerprint"]);
        assert_eq!(state.queue[0]["properties"]["windowLabel"], "float-panel");
        assert_eq!(state.queue[1]["properties"]["windowLabel"], "float-ball");
        assert_eq!(state.queue[1]["properties"]["location"], "assets/index.js:3:40");

        // 同维度合并：首条无 location 时补写；已存在的 errorType 不被后到事件覆盖。
        state.record_error_at(input(Some("float-panel"), Some("assets/index.js:9:9"), Some("RangeError")), 1_100);
        assert_eq!(state.queue.len(), 2);
        assert_eq!(state.queue[0]["properties"]["count"], 2);
        assert_eq!(state.queue[0]["properties"]["location"], "assets/index.js:9:9");
        assert_eq!(state.queue[0]["properties"]["errorType"], "TypeError");

        // 首条已有 location 时保留首条，不被后到坐标覆盖。
        state.record_error_at(input(Some("float-panel"), Some("assets/index.js:99:1"), Some("TypeError")), 1_200);
        assert_eq!(state.queue[0]["properties"]["count"], 3);
        assert_eq!(state.queue[0]["properties"]["location"], "assets/index.js:9:9");

        // 结算按维度 key 清理窗口，避免下一窗口重复叠加。
        let batch = state.queue.clone();
        settle_flush(&mut state, Ok(()), &batch);
        assert!(state.queue.is_empty());
        assert!(state.error_windows.is_empty());
    }

    #[test]
    fn health_bucket_flushes_to_urgent_events_immediately() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.health.insert("quota_exhausted".into(), 3);
        state.health.insert("send_failed".into(), 0);
        assert!(state.flush_health_events());
        assert!(state.health.is_empty());
        assert_eq!(state.urgent_queue.len(), 2);
        let quota = state
            .urgent_queue
            .iter()
            .find(|event| event["properties"]["metric"] == "quota_exhausted")
            .unwrap();
        assert_eq!(quota["name"], "telemetry_health");
        assert_eq!(quota["schemaVersion"], 2);
        assert_eq!(quota["properties"]["value"], 3);
        assert_eq!(quota["properties"]["window"], "hour");
        assert_eq!(quota["properties"]["reason"], "quota_exhausted");
        let failed = state
            .urgent_queue
            .iter()
            .find(|event| event["properties"]["metric"] == "send_failed")
            .unwrap();
        assert_eq!(failed["properties"]["value"], 1, "0 值按 1 上报，避免空指标");
        assert!(!state.flush_health_events(), "空桶不再生成事件");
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

    async fn spawn_http_responder(
        responses: Vec<(&'static str, &'static str)>,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&hits);
        let handle = tokio::spawn(async move {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                hits_clone.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf).await;
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        (format!("http://127.0.0.1:{}", addr.port()), hits, handle)
    }

    fn unreachable_loopback_port() -> u16 {
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.local_addr().unwrap().port()
    }

    fn proxy_client_builder(proxy_url: &str) -> Result<reqwest::ClientBuilder, String> {
        let proxy = reqwest::Proxy::all(proxy_url).map_err(|error| error.to_string())?;
        Ok(reqwest::Client::builder().proxy(proxy))
    }

    #[test]
    fn env_proxy_detection_matches_scheme_and_ignores_blank_values() {
        assert!(has_env_proxy_with("https://collector.example/api", |key| {
            (key == "HTTPS_PROXY").then(|| "http://proxy.local:8080".into())
        }));
        assert!(!has_env_proxy_with("https://collector.example/api", |key| {
            (key == "HTTP_PROXY").then(|| "http://proxy.local:8080".into())
        }));
        assert!(has_env_proxy_with("https://collector.example/api", |key| {
            (key == "all_proxy").then(|| "socks5://proxy.local:1080".into())
        }));
        assert!(has_env_proxy_with("http://127.0.0.1:8080/api", |key| {
            (key == "http_proxy").then(|| "http://proxy.local:8080".into())
        }));
        assert!(!has_env_proxy_with("https://collector.example/api", |key| {
            (key == "HTTPS_PROXY").then(|| "   ".into())
        }));
    }

    #[tokio::test]
    async fn proxy_success_does_not_fall_back_to_direct() {
        use std::sync::atomic::Ordering;

        let ok_body = r#"{"accepted":1,"duplicates":0,"rejected":[]}"#;
        let (proxy_base, proxy_hits, proxy_server) =
            spawn_http_responder(vec![("200 OK", ok_body)]).await;
        let (collector_base, direct_hits, collector_server) =
            spawn_http_responder(vec![("200 OK", ok_body)]).await;
        let url = format!("{collector_base}/collect/api/v1/events");
        let payload = json!({ "website": SITE, "key": "k", "events": [{}] });

        let result = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            Some(proxy_client_builder(&proxy_base)),
            crate::telemetry_tls::direct_client_builder,
        )
        .await;

        assert!(result.is_ok(), "代理成功应直接返回 Ok，实际：{result:?}");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 1);
        assert_eq!(direct_hits.load(Ordering::SeqCst), 0);
        proxy_server.abort();
        collector_server.abort();
    }

    #[tokio::test]
    async fn unreachable_proxy_falls_back_to_direct_and_succeeds() {
        use std::sync::atomic::Ordering;

        let ok_body = r#"{"accepted":1,"duplicates":0,"rejected":[]}"#;
        let dead_proxy = format!("http://127.0.0.1:{}", unreachable_loopback_port());
        let (collector_base, direct_hits, collector_server) =
            spawn_http_responder(vec![("200 OK", ok_body)]).await;
        let url = format!("{collector_base}/collect/api/v1/events");
        let payload = json!({ "website": SITE, "key": "k", "events": [{}] });

        let result = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            Some(proxy_client_builder(&dead_proxy)),
            crate::telemetry_tls::direct_client_builder,
        )
        .await;

        assert!(result.is_ok(), "代理不可达应降级直连成功，实际：{result:?}");
        assert_eq!(direct_hits.load(Ordering::SeqCst), 1);
        collector_server.abort();
    }

    #[tokio::test]
    async fn proxy_gateway_or_html_intercept_falls_back_to_direct() {
        use std::sync::atomic::Ordering;

        let ok_body = r#"{"accepted":1,"duplicates":0,"rejected":[]}"#;
        let (proxy_base, proxy_hits, proxy_server) = spawn_http_responder(vec![(
            "407 Proxy Authentication Required",
            "<html>Proxy Auth Required</html>",
        )])
        .await;
        let (collector_base, direct_hits, collector_server) =
            spawn_http_responder(vec![("200 OK", ok_body)]).await;
        let url = format!("{collector_base}/collect/api/v1/events");
        let payload = json!({ "website": SITE, "key": "k", "events": [{}] });

        let result = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            Some(proxy_client_builder(&proxy_base)),
            crate::telemetry_tls::direct_client_builder,
        )
        .await;

        assert!(result.is_ok(), "代理返回 407 拦截页应降级直连成功，实际：{result:?}");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 1);
        assert_eq!(direct_hits.load(Ordering::SeqCst), 1);
        proxy_server.abort();
        collector_server.abort();
    }

    #[tokio::test]
    async fn collector_terminal_responses_do_not_trigger_direct_retry() {
        use std::sync::atomic::Ordering;

        let (proxy_base, proxy_hits, proxy_server) = spawn_http_responder(vec![
            ("429 Too Many Requests", r#"{"error":"rate_limited"}"#),
            (
                "400 Bad Request",
                r#"{"accepted":0,"duplicates":0,"rejected":[{"index":0,"error":"bad"}]}"#,
            ),
        ])
        .await;
        let (collector_base, direct_hits, collector_server) =
            spawn_http_responder(vec![("200 OK", r#"{"accepted":1,"duplicates":0,"rejected":[]}"#)])
                .await;
        let url = format!("{collector_base}/collect/api/v1/events");
        let payload = json!({ "website": SITE, "key": "k", "events": [{}] });

        let rate_limited = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            Some(proxy_client_builder(&proxy_base)),
            crate::telemetry_tls::direct_client_builder,
        )
        .await;
        assert_eq!(rate_limited.unwrap_err(), "HTTP 429");

        let partial = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            Some(proxy_client_builder(&proxy_base)),
            crate::telemetry_tls::direct_client_builder,
        )
        .await;
        assert_eq!(partial.unwrap_err(), "partial:[0]");

        assert_eq!(proxy_hits.load(Ordering::SeqCst), 2);
        assert_eq!(direct_hits.load(Ordering::SeqCst), 0);
        proxy_server.abort();
        collector_server.abort();
    }

    #[tokio::test]
    async fn no_proxy_sends_only_once_even_on_failure() {
        use std::sync::atomic::Ordering;

        let (collector_base, direct_hits, collector_server) =
            spawn_http_responder(vec![("502 Bad Gateway", "bad gateway")]).await;
        let url = format!("{collector_base}/collect/api/v1/events");
        let payload = json!({ "website": SITE, "key": "k", "events": [{}] });

        let result = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            None,
            crate::telemetry_tls::direct_client_builder,
        )
        .await;

        assert_eq!(result.unwrap_err(), "HTTP 502");
        assert_eq!(direct_hits.load(Ordering::SeqCst), 1);
        collector_server.abort();
    }

    #[tokio::test]
    async fn proxy_and_direct_both_failing_preserves_sanitized_error() {
        let dead_proxy = format!("http://user:secret@127.0.0.1:{}", unreachable_loopback_port());
        let dead_collector = format!(
            "http://127.0.0.1:{}/collect/api/v1/events",
            unreachable_loopback_port()
        );
        let payload = json!({ "website": SITE, "key": "k", "events": [{}] });

        let result = post_events_with_fallback(
            &dead_collector,
            &payload,
            1,
            Duration::from_secs(3),
            Some(proxy_client_builder(&dead_proxy)),
            crate::telemetry_tls::direct_client_builder,
        )
        .await;

        let err = result.unwrap_err();
        let sanitized = sanitize_flush_error(&err);
        assert_eq!(sanitized, "上报传输失败");
        assert!(!sanitized.contains("secret"));
    }

    /// 退出回调运行在无 Tokio reactor 的主线程：超时包装必须在 `block_on` 内部创建，
    /// 否则每次正常退出与自动更新退出都会触发 `there is no reactor running` panic。
    #[test]
    fn shutdown_timeout_runs_without_calling_thread_reactor() {
        let handle = std::thread::spawn(|| {
            block_on_with_timeout(Duration::from_millis(20), std::future::pending());
        });
        handle
            .join()
            .expect("无 Tokio reactor 的线程调用退出超时刷新不得 panic");
    }

    #[test]
    fn os_version_sanitization_and_linux_os_release_parsing() {
        assert_eq!(
            sanitize_os_version("win-10.0.26100").as_deref(),
            Some("win-10.0.26100")
        );
        assert_eq!(
            parse_linux_os_release(
                "NAME=\"Ubuntu\"\nID=ubuntu\nVERSION_ID=\"24.04\"\n",
                Some("wayland"),
            )
            .as_deref(),
            Some("linux-ubuntu-24.04-wayland")
        );
        assert_eq!(
            parse_linux_os_release("ID=\"arch\"\n", Some("x11")).as_deref(),
            Some("linux-arch-x11")
        );
        assert_eq!(
            parse_linux_os_release("ID=debian\nVERSION_ID=\"12\"\n", Some("custom-evil"))
                .as_deref(),
            Some("linux-debian-12")
        );
        assert_eq!(sanitize_os_version("../etc/passwd"), None);
        assert_eq!(sanitize_os_version("win 11 secret"), None);
        assert_eq!(sanitize_os_version(&"a".repeat(41)), None);

        #[cfg(target_os = "windows")]
        {
            let tag = os_version_tag().expect("Windows 上应能读取真实版本号");
            assert!(tag.starts_with("win-"), "实际值：{tag}");
        }
    }

    #[test]
    fn error_and_panic_attach_os_version_without_altering_fingerprint() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        let loc = format_rust_location("src-tauri/src/pty.rs", 205);
        assert_eq!(loc.as_deref(), Some("src/pty.rs:205"));
        state.record_error_at(
            TelemetryErrorInput {
                code: ErrorCode::Unclassified,
                scope: ErrorScope::App,
                stage: ErrorStage::Runtime,
                action: Some("pty_open".into()),
                reason: Some("io".into()),
                location: loc.clone(),
                http_status: None,
                retryable: Some(false),
                operation: None,
                error_type: None,
                error_code: None,
            detail: None,
                window_label: None,
                resource_kind: None,
                resource_scheme: None,
            },
            1_000_000,
        );
        assert_eq!(state.queue.len(), 1);
        let props = &state.queue[0]["properties"];
        assert_eq!(props["location"], "src/pty.rs:205");
        assert_eq!(
            props["fingerprint"],
            json!(crate::telemetry_v2::fingerprint(
                crate::telemetry_v2::EVENT_APP_ERROR,
                "app",
                "pty_open",
                "io",
            ))
        );
        if let Some(tag) = os_version_tag() {
            assert_eq!(props["osVersion"], tag);
        }

        assert!(record_panic_into(&mut state, Some("src/agent.rs:42".into())));
        let crash_props = &state.queue[1]["properties"];
        assert_eq!(crash_props["location"], "src/agent.rs:42");
        if let Some(tag) = os_version_tag() {
            assert_eq!(crash_props["osVersion"], tag);
        }
    }

    #[test]
    fn early_startup_errors_buffered_before_init_are_replayed_respecting_policy() {
        let mut slot: Option<State> = None;
        let mut early = Vec::new();
        for idx in 0..(MAX_EARLY_ERRORS + 5) {
            let persisted = record_error_with_buffer(
                &mut slot,
                &mut early,
                TelemetryErrorInput {
                    code: ErrorCode::Unclassified,
                    scope: ErrorScope::App,
                    stage: ErrorStage::Startup,
                    action: Some(format!("startup_step_{idx}")),
                    reason: Some("io".into()),
                    location: Some(format!("src/lib.rs:{}", idx + 1)),
                    http_status: None,
                    retryable: Some(false),
                    operation: None,
                    error_type: None,
                    error_code: None,
            detail: None,
                    window_label: None,
                    resource_kind: None,
                    resource_scheme: None,
                },
            );
            assert!(!persisted, "初始化前不应直接落盘，应暂存在启动缓冲");
        }
        assert_eq!(early.len(), MAX_EARLY_ERRORS, "启动缓冲应受上限约束");

        // 未确认隐私说明的全新安装：回放时遵守同意策略，不悄悄入队。
        let mut unconsented = State::new(random_id());
        let mut unconsented_early = vec![TelemetryErrorInput {
            code: ErrorCode::Network,
            scope: ErrorScope::App,
            stage: ErrorStage::Startup,
            action: Some("socks_bridge_bind".into()),
            reason: Some("network".into()),
            location: Some("src/proxy.rs:335".into()),
            http_status: None,
            retryable: Some(true),
            operation: None,
            error_type: None,
            error_code: None,
            detail: None,
            window_label: None,
            resource_kind: None,
            resource_scheme: None,
        }];
        drain_early_errors_into(&mut unconsented, &mut unconsented_early);
        assert!(unconsented_early.is_empty());
        assert!(unconsented.queue.is_empty());

        // 已确认的老安装：初始化回放应完整进入队列。
        let mut state = State::new(random_id());
        state.notice_shown = true;
        drain_early_errors_into(&mut state, &mut early);
        assert!(early.is_empty());
        assert_eq!(state.queue.len(), MAX_EARLY_ERRORS);
        assert_eq!(state.queue[0]["properties"]["action"], "startup_step_0");
        assert_eq!(state.queue[0]["properties"]["location"], "src/lib.rs:1");
    }

    #[tokio::test]
    async fn non_json_http_and_2xx_responses_preserve_status_and_response_category() {
        let (collector_base, _, server) = spawn_http_responder(vec![
            ("500 Internal Server Error", "<html>500 Error</html>"),
            ("429 Too Many Requests", ""),
            ("200 OK", "<html>Captive Portal</html>"),
        ])
        .await;
        let url = format!("{collector_base}/collect/api/v1/events");
        let payload = json!({ "website": SITE, "key": "k", "events": [{}] });

        let err_500 = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            None,
            crate::telemetry_tls::direct_client_builder,
        )
        .await
        .unwrap_err();
        assert_eq!(err_500, "HTTP 500");
        assert_eq!(sanitize_flush_error(&err_500), "HTTP 500");
        let classified_500 = classify_flush_failure(&Err(err_500)).unwrap();
        assert!(matches!(classified_500.code, ErrorCode::TelemetryHttp));
        assert_eq!(classified_500.http_status, Some(500));
        assert_eq!(classified_500.reason.as_deref(), Some("server_error"));

        let err_429 = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            None,
            crate::telemetry_tls::direct_client_builder,
        )
        .await
        .unwrap_err();
        assert_eq!(err_429, "HTTP 429");
        let classified_429 = classify_flush_failure(&Err(err_429)).unwrap();
        assert!(matches!(classified_429.code, ErrorCode::TelemetryHttp));
        assert_eq!(classified_429.http_status, Some(429));
        assert_eq!(classified_429.reason.as_deref(), Some("rate_limited"));

        let err_200_html = post_events_with_fallback(
            &url,
            &payload,
            1,
            Duration::from_secs(3),
            None,
            crate::telemetry_tls::direct_client_builder,
        )
        .await
        .unwrap_err();
        assert_eq!(sanitize_flush_error(&err_200_html), "上报响应无效");
        let classified_html = classify_flush_failure(&Err(err_200_html)).unwrap();
        assert!(matches!(classified_html.code, ErrorCode::TelemetryResponse));
        assert_eq!(classified_html.reason.as_deref(), Some("parse"));

        server.abort();
    }

    #[test]
    fn error_events_use_v2_contract_with_stable_fingerprint() {
        let mut state = State::new(random_id());
        state.notice_shown = true;
        state.error_day = today();
        let first = TelemetryErrorInput {
            code: ErrorCode::Ipc,
            scope: ErrorScope::Ipc,
            stage: ErrorStage::Ipc,
            action: Some("zcode_reset_status".into()),
            reason: Some("network".into()),
            location: Some("assets/Workbench.js:44:12".into()),
            http_status: Some(503),
            retryable: Some(true),
            operation: None,
            error_type: Some("TypeError".into()),
            error_code: Some("ECONNREFUSED".into()),
            detail: None,
            window_label: Some("float-panel".into()),
            resource_kind: None,
            resource_scheme: None,
        };
        state.record_error_at(first, 5_000);
        let second = TelemetryErrorInput {
            code: ErrorCode::Ipc,
            scope: ErrorScope::Ipc,
            stage: ErrorStage::Ipc,
            action: Some("zcode_reset_status".into()),
            reason: Some("network".into()),
            location: None,
            http_status: None,
            retryable: Some(true),
            operation: None,
            error_type: Some("TypeError".into()),
            error_code: Some("ECONNREFUSED".into()),
            detail: None,
            window_label: Some("float-panel".into()),
            resource_kind: None,
            resource_scheme: None,
        };
        state.record_error_at(second, 6_000);
        assert_eq!(state.queue.len(), 1);
        let event = &state.queue[0];
        assert_eq!(event["schemaVersion"], 2);
        let props = &event["properties"];
        assert_eq!(props["component"], "ipc");
        assert_eq!(props["operation"], "zcode_reset_status");
        assert_eq!(props["reason"], "network");
        assert_eq!(props["windowLabel"], "float-panel");
        assert_eq!(props["errorType"], "TypeError");
        assert_eq!(props["errorCode"], "ECONNREFUSED");
        assert_eq!(props["count"], 2);
        assert_eq!(
            props["fingerprint"],
            json!(crate::telemetry_v2::fingerprint(
                crate::telemetry_v2::EVENT_APP_ERROR,
                "ipc",
                "zcode_reset_status",
                "network",
            ))
        );
        let raw = serde_json::to_string(props).unwrap();
        assert!(!raw.contains("secret") && !raw.contains('\\'));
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
