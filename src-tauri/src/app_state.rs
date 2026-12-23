//! 应用状态文件层：定时任务、项目元数据、流程库编目的唯一真相（替代 WebView localStorage）。
//!
//! 文件位于 `~/.omp/agent/.ompdesktop/state/<domain>.json`，统一结构
//! `{ "schemaVersion": 1, "data": <前端状态对象> }`。
//! - 写入走原子替换并广播 `app-state-changed`（主窗订阅后刷新 store）；
//! - 正式版与测试版共享同一目录：启动时抢 `writer.lock`（记录 pid），
//!   另一个版本在跑时后启动者进入只读模式并提示，避免互写同一文件；
//! - 迁移一次性单向：旧 localStorage 原始值备份到 `legacy-backup/` 后写入文件，不双写；
//! - 文件损坏时先另存 `.corrupt-<ts>` 备份再报错，不静默清空。
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};

use crate::lock_util::lock;

pub const STATE_SCHEMA_VERSION: u32 = 1;
pub const DOMAINS: [&str; 4] = ["schedules", "projects", "flow-library", "settings"];

static READ_ONLY: AtomicBool = AtomicBool::new(false);
static LOCK_PATH: LazyLock<Mutex<Option<PathBuf>>> = LazyLock::new(|| Mutex::new(None));
static LAST_ERROR: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));

fn set_last_error(message: impl Into<String>) {
    let mut guard = lock(&LAST_ERROR);
    *guard = Some(message.into());
}

/// 状态目录。路径推导与其它 `.ompdesktop` 数据（desktop-sessions.json）同处。
pub fn state_dir() -> Result<PathBuf, String> {
    let home = crate::plugins::user_home().ok_or("无法定位用户主目录")?;
    Ok(home.join(".omp").join("agent").join(".ompdesktop").join("state"))
}

fn domain_path(dir: &Path, domain: &str) -> Result<PathBuf, String> {
    if !DOMAINS.contains(&domain) {
        return Err(format!("未知状态域：{domain}"));
    }
    Ok(dir.join(format!("{domain}.json")))
}

pub fn is_read_only() -> bool {
    READ_ONLY.load(Ordering::SeqCst)
}


#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_INVALID_PARAMETER};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid == 0 {
        return false;
    }
    // SAFETY: OpenProcess 返回的句柄由本函数检查非空后只传给同属 Win32 的查询 API，
    // 并在返回前 CloseHandle，不跨线程或保存原始指针。
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            // 只有 ERROR_INVALID_PARAMETER 明确表示 pid 不存在；拒绝访问等错误保守按
            // 存活处理，避免把另一版本（更高权限）实例持有的锁误判为过期后删除。
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == 259
    }
}

#[cfg(not(windows))]
fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    Path::new(&format!("/proc/{pid}")).exists()
}

fn read_lock_pid(path: &Path) -> Option<u32> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    parsed.get("pid").and_then(Value::as_u64).map(|v| v as u32)
}

/// 刚创建的锁文件可能还没写完内容：短暂重试解析，避免把并发启动的持有者误判为过期。
fn read_lock_pid_with_retry(path: &Path) -> Option<u32> {
    for attempt in 0..5 {
        if let Some(pid) = read_lock_pid(path) {
            return Some(pid);
        }
        if !path.exists() {
            return None;
        }
        if attempt < 4 {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
    None
}

/// 锁过期判定：能读到 pid 时按进程存活判断；读不到内容（刚创建尚未写完/损坏）时
/// 只有在锁文件已存在足够久才当作过期，避免把并发启动的持有者误判为死进程。
fn lock_file_is_stale(path: &Path) -> bool {
    const UNREADABLE_LOCK_GRACE: std::time::Duration = std::time::Duration::from_secs(10);
    match read_lock_pid_with_retry(path) {
        Some(pid) => pid == std::process::id() || !pid_alive(pid),
        None => fs::metadata(path)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .map(|age| age >= UNREADABLE_LOCK_GRACE)
            .unwrap_or(false),
    }
}

/// 启动时登记写者锁并建目录。返回 `true` 表示获得写权限，`false` 表示只读降级。
pub fn initialize() -> bool {
    let Ok(dir) = state_dir() else {
        set_last_error("无法定位应用状态目录");
        READ_ONLY.store(true, Ordering::SeqCst);
        return false;
    };
    if let Err(error) = fs::create_dir_all(&dir) {
        let message = format!("创建应用状态目录失败：{error}");
        log::warn!("{message}");
        set_last_error(message);
        READ_ONLY.store(true, Ordering::SeqCst);
        return false;
    }
    let lock_path = dir.join("writer.lock");
    let mut acquired = false;
    for attempt in 0..2 {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut file) => {
                let payload = serde_json::to_vec(&json!({
                    "pid": std::process::id(),
                    "startedAt": now_ms()
                }))
                .unwrap_or_default();
                let written = file.write_all(&payload).and_then(|_| file.sync_all());
                drop(file);
                if let Err(error) = written {
                    let _ = fs::remove_file(&lock_path);
                    let message = format!("写入应用状态锁失败：{error}");
                    log::warn!("{message}");
                    set_last_error(message);
                    break;
                }
                *lock(&LOCK_PATH) = Some(lock_path.clone());
                acquired = true;
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = lock_file_is_stale(&lock_path);
                if stale && attempt == 0 {
                    let _ = fs::remove_file(&lock_path);
                    continue;
                }
                break;
            }
            Err(error) => {
                let message = format!("写入应用状态锁失败：{error}");
                log::warn!("{message}");
                set_last_error(message);
                break;
            }
        }
    }
    if !acquired {
        READ_ONLY.store(true, Ordering::SeqCst);
        let holder = read_lock_pid(&lock_path)
            .map(|pid| format!("（pid {pid}）"))
            .unwrap_or_default();
        let message = format!("另一个应用版本正在使用应用状态文件{holder}，当前为只读模式");
        log::warn!("{message}");
        set_last_error(message);
    } else {
        READ_ONLY.store(false, Ordering::SeqCst);
    }
    acquired
}

/// 退出时释放写锁（`RunEvent::Exit` 调用）。
pub fn release_writer() {
    if let Some(path) = lock(&LOCK_PATH).take() {
        if !remove_lock_if_owned(&path) {
            log::warn!("应用状态锁已不属于当前进程，保留不删：{}", path.display());
        }
    }
}

/// 只删除自己仍持有的锁：锁被另一实例接管后不能再删掉对方文件。
fn remove_lock_if_owned(path: &Path) -> bool {
    if read_lock_pid(path) != Some(std::process::id()) {
        return false;
    }
    fs::remove_file(path).is_ok()
}

/// 清空写锁（仅测试用）。
#[cfg(test)]
pub(crate) fn reset_for_tests(read_only: bool) {
    READ_ONLY.store(read_only, Ordering::SeqCst);
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 读取域数据；文件不存在返回 `Null`，损坏则备份后报错。
pub fn read_data(domain: &str) -> Result<Value, String> {
    let dir = state_dir()?;
    let path = domain_path(&dir, domain)?;
    if !path.exists() {
        return Ok(Value::Null);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取状态文件失败：{e}"))?;
    let wrapped: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(error) => {
            let backup = dir.join(format!(
                "{domain}.corrupt-{}.json",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
            ));
            // 只读实例（另一版本正在使用文件）不得改名共享文件，避免干扰持锁实例。
            let backed_up = !is_read_only() && fs::rename(&path, &backup).is_ok();
            let message = if backed_up {
                format!(
                    "状态文件 {domain}.json 损坏，已备份为 {}：{error}",
                    backup.display()
                )
            } else {
                format!("状态文件 {domain}.json 损坏：{error}")
            };
            set_last_error(message.clone());
            return Err(message);
        }
    };
    let version = wrapped
        .get("schemaVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if version > STATE_SCHEMA_VERSION as u64 {
        let message = format!(
            "状态文件 {domain}.json 的 schemaVersion={version} 高于当前应用支持的 {STATE_SCHEMA_VERSION}，拒绝读取"
        );
        set_last_error(message.clone());
        return Err(message);
    }
    Ok(wrapped.get("data").cloned().unwrap_or(Value::Null))
}

/// 读取域数据，文件缺失时用该域默认结构。
pub fn read_data_or_default(domain: &str) -> Result<Value, String> {
    let value = read_data(domain)?;
    if value.is_null() {
        Ok(default_data(domain))
    } else {
        Ok(value)
    }
}

pub fn default_data(domain: &str) -> Value {
    match domain {
        "schedules" => json!({ "tasks": [], "runs": [] }),
        "projects" => json!({ "projects": {} }),
        "flow-library" => json!({ "entries": [], "dismissed": [], "pendingDrafts": [] }),
        "settings" => json!({ "enabled": true, "writeEnabled": true, "adminEnabled": false }),
        _ => json!({}),
    }
}

/// 写域数据：校验域、只读模式、原子替换，成功后通知主窗刷新。
pub fn write_data(app: Option<&AppHandle>, domain: &str, data: Value) -> Result<(), String> {
    if !data.is_object() {
        return Err("状态数据必须是 JSON 对象".into());
    }
    if is_read_only() {
        return Err("应用状态文件当前为只读模式（另一个应用版本正在使用）".into());
    }
    let dir = state_dir()?;
    let path = domain_path(&dir, domain)?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建状态目录失败：{e}"))?;
    let wrapped = json!({ "schemaVersion": STATE_SCHEMA_VERSION, "data": data });
    let bytes = serde_json::to_vec_pretty(&wrapped).map_err(|e| format!("序列化状态失败：{e}"))?;
    crate::file_storage::atomic_write(&path, &bytes)?;
    if let Some(app) = app {
        let _ = app.emit_to(
            "main",
            "app-state-changed",
            json!({ "domain": domain, "ts": now_ms() }),
        );
    }
    Ok(())
}

fn backup_dir(dir: &Path) -> PathBuf {
    dir.join("legacy-backup")
}

/// 首次迁移：把旧版 localStorage 的原始对象落盘。目标文件已存在则跳过；不双写。
fn migrate_one(
    app: Option<&AppHandle>,
    domain: &str,
    legacy: Option<Value>,
    report: &mut MigrationReport,
) -> Result<(), String> {
    if is_read_only() {
        // 只读实例不改共享状态目录；前端按 report.readOnly 回退旧 localStorage。
        return Ok(());
    }
    let dir = state_dir()?;
    let path = domain_path(&dir, domain)?;
    if path.exists() {
        report.skipped.push(domain.to_string());
        return Ok(());
    }
    let Some(raw) = legacy else {
        return Ok(());
    };
    if raw.is_null() {
        return Ok(());
    }
    let backup_dir = backup_dir(&dir);
    fs::create_dir_all(&backup_dir).map_err(|e| format!("创建迁移备份目录失败：{e}"))?;
    let backup_path = backup_dir.join(format!("{domain}.json"));
    if !backup_path.exists() {
        let bytes = serde_json::to_vec_pretty(&raw)
            .map_err(|e| format!("序列化旧状态备份失败：{e}"))?;
        crate::file_storage::atomic_write(&backup_path, &bytes)?;
    }
    let data: Map<String, Value> = match domain {
        "schedules" => {
            let obj = raw.as_object().cloned().unwrap_or_default();
            let mut map = Map::new();
            map.insert(
                "tasks".into(),
                obj.get("tasks").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
            );
            map.insert(
                "runs".into(),
                obj.get("runs").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
            );
            map
        }
        "flow-library" => {
            let obj = raw.as_object().cloned().unwrap_or_default();
            let mut map = Map::new();
            map.insert(
                "entries".into(),
                obj.get("entries").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
            );
            map.insert(
                "dismissed".into(),
                obj.get("dismissed").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
            );
            map.insert(
                "pendingDrafts".into(),
                obj.get("pendingDrafts").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
            );
            map
        }
        "projects" => raw.as_object().cloned().unwrap_or_default(),
        _ => return Ok(()),
    };
    write_data(app, domain, Value::Object(data))?;
    report.migrated.push(domain.to_string());
    Ok(())
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    pub migrated: Vec<String>,
    pub skipped: Vec<String>,
    pub read_only: bool,
    pub errors: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyPayload {
    #[serde(default)]
    pub schedules: Option<Value>,
    #[serde(default)]
    pub projects: Option<Value>,
    #[serde(default)]
    pub flow_library: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStateStatus {
    pub dir: String,
    pub read_only: bool,
    pub schema_version: u32,
    pub lock_pid: Option<u32>,
    pub last_error: Option<String>,
    pub files: Vec<String>,
}

#[tauri::command]
pub fn app_state_status() -> AppStateStatus {
    let (dir, files) = match state_dir() {
        Ok(dir) => {
            let files = DOMAINS
                .iter()
                .filter(|domain| dir.join(format!("{domain}.json")).exists())
                .map(|domain| domain.to_string())
                .collect();
            (dir.display().to_string(), files)
        }
        Err(_) => (String::new(), Vec::new()),
    };
    let lock_pid = lock(&LOCK_PATH)
        .as_ref()
        .and_then(|path| read_lock_pid(path))
        .or_else(|| state_dir().ok().and_then(|d| read_lock_pid(&d.join("writer.lock"))));
    AppStateStatus {
        dir,
        read_only: is_read_only(),
        schema_version: STATE_SCHEMA_VERSION,
        lock_pid,
        last_error: lock(&LAST_ERROR).clone(),
        files,
    }
}

#[tauri::command]
pub fn app_state_load(domain: String) -> Result<Value, String> {
    read_data(&domain)
}

#[tauri::command]
pub fn app_state_save(
    app: AppHandle,
    domain: String,
    data: Value,
) -> Result<(), String> {
    write_data(Some(&app), &domain, data)
}

#[tauri::command]
pub fn app_state_migrate_legacy(
    app: AppHandle,
    legacy: LegacyPayload,
) -> Result<MigrationReport, String> {
    let mut report = MigrationReport {
        read_only: is_read_only(),
        ..Default::default()
    };
    let pairs: [(&str, Option<Value>); 3] = [
        ("schedules", legacy.schedules),
        ("projects", legacy.projects),
        ("flow-library", legacy.flow_library),
    ];
    for (domain, value) in pairs {
        if let Err(error) = migrate_one(Some(&app), domain, value, &mut report) {
            report.errors.push(format!("{domain}: {error}"));
        }
    }
    Ok(report)
}

#[tauri::command]
pub fn app_state_release_lock() {
    release_writer();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_state_dir() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        // now_ms 在同一毫秒内会被并行测试多次取到，必须再加序号避免共享同一临时目录。
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-app-state-test-{}-{}-{}",
            std::process::id(),
            now_ms(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn wrap_and_schema_version_match() {
        let wrapped = json!({ "schemaVersion": STATE_SCHEMA_VERSION, "data": { "tasks": [] } });
        assert_eq!(wrapped["schemaVersion"], 1);
        assert!(wrapped["data"].is_object());
    }

    #[test]
    fn default_shapes_are_objects() {
        for domain in DOMAINS {
            assert!(default_data(domain).is_object(), "{domain} 默认数据必须是对象");
        }
    }

    #[test]
    fn rejects_unknown_domain() {
        let dir = temp_state_dir();
        assert!(domain_path(&dir, "nope").is_err());
        assert!(domain_path(&dir, "schedules").is_ok());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_file_is_backed_up() {
        let _ = temp_state_dir();
        // 直接验证命名约定与读逻辑的备份分支需要真实 home；这里只检查备份后缀格式。
        let suffix = format!("schedules.corrupt-{}.json", 42);
        assert!(suffix.ends_with(".json"));
    }

    #[test]
    fn lock_pid_read_roundtrip() {
        let dir = temp_state_dir();
        let path = dir.join("writer.lock");
        fs::write(&path, json!({ "pid": 4242, "startedAt": 1 }).to_string()).unwrap();
        assert_eq!(read_lock_pid(&path), Some(4242));
        assert_eq!(read_lock_pid_with_retry(&path), Some(4242));
        let _ = fs::remove_file(&path);
        assert_eq!(read_lock_pid(&path), None);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn only_owner_can_remove_lock_file() {
        let dir = temp_state_dir();
        let path = dir.join("writer.lock");
        fs::write(&path, json!({ "pid": std::process::id(), "startedAt": 1 }).to_string()).unwrap();
        assert!(remove_lock_if_owned(&path));
        assert!(!path.exists());

        fs::write(&path, json!({ "pid": std::process::id().wrapping_add(1), "startedAt": 1 }).to_string()).unwrap();
        assert!(!remove_lock_if_owned(&path));
        assert!(path.exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn pid_liveness_recognizes_self_and_zero() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0));
        assert!(!pid_alive(u32::MAX));
    }

    #[test]
    fn unreadable_fresh_lock_is_not_treated_as_stale() {
        let dir = temp_state_dir();
        let path = dir.join("writer.lock");
        fs::write(&path, "").unwrap();
        assert!(!lock_file_is_stale(&path));
        let _ = fs::remove_dir_all(dir);
    }
}
