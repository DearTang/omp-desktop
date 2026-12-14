//! 应用日志：tauri-plugin-log 落盘 + 可配置保留期的自动清理。
//!
//! - 文件目标：`%LOCALAPPDATA%/<identifier>/logs/app.log`（Windows）；
//!   ERROR 另分一份 `app-error.log`（规范 §2.3，排障先看这个）；
//! - **落盘前强制脱敏**：两个文件目标都在 format 里过 `redact::scrub`
//!   （规范 §3.3）。stdout 目标**不脱敏** —— 开发期要看到真值，
//!   stdout 不落盘、不进导出包；
//! - 空间控制：单文件 512KB 超限轮转（KeepAll 轮转时带日期后缀，
//!   即 `app_2026-10-17_17-28-20.log`，满足规范 §2.1「按天滚动」；
//!   插件无「按天自动切文件」模式，故不采用 `app-YYYY-MM-DD.log` 命名）；
//!   文件级过滤从 Info 起 —— Debug/Trace 只走 stdout 开发期可见，不落盘；
//! - 保留策略：保留期由用户在「设置 → 常规」调整（默认 7 天，可在 1~365 天间选），
//!   落盘在 `app_data/logging.json`；启动时清理 + 每 6 小时巡检，
//!   mtime 超过保留期的 *.log 直接删除；目录总量超过 32MB 时从最旧文件开始丢弃；
//! - 改保留期后立即巡检一次（调小不必等到下一个 6 小时周期）。
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use log::LevelFilter;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};

use crate::file_storage::atomic_write;
use crate::redact::scrub;

/// 当前应用版本，与 Cargo 包版本保持一致。
pub fn app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// 本次编译的构建标识：优先 BUILD_ID / GITHUB_SHA，否则版本号 + Unix 秒。
pub fn app_build_id() -> &'static str {
    include_str!(concat!(env!("OUT_DIR"), "/omp_build_id"))
}

/// 默认日志保留天数（未配置 / 配置损坏时回落到此）
pub const DEFAULT_RETENTION_DAYS: u64 = 7;
/// 保留天数可调区间：1~365 天
pub const MIN_RETENTION_DAYS: u64 = 1;
pub const MAX_RETENTION_DAYS: u64 = 365;

/// 单个日志文件上限（字节）：超过轮转出新文件
const MAX_FILE_BYTES: u128 = 512 * 1024;
/// 日志目录总容量上限（字节）：超过从最旧文件开始删
const MAX_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
/// 清理巡检周期（长会话跨天也能及时回收）
const PRUNE_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// 反馈弹窗一次最多取多少字节的日志尾部
const MAX_TAIL_BYTES: u64 = 256 * 1024;

/// 进程内当前生效的保留天数。设置命令改它，巡检循环每次读它 —— 单写多读，
/// 只有一个整数值，用原子量就够，不必上 Tauri State。
static RETENTION_DAYS: AtomicU64 = AtomicU64::new(DEFAULT_RETENTION_DAYS);

/// panic 钩子的重入保护：panic 发生在日志写入路径里时，钩子再走一次日志就是死锁。
/// 这里用标志位挡住重入，第二次 panic 退回 stderr。
static PANIC_HOOK_ACTIVE: AtomicU64 = AtomicU64::new(0);

/// 由 setup 写入的真实日志目录（跟随正式包 / `.test` 标识与跨平台目录）。
static PANIC_LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_panic_log_dir(dir: PathBuf) {
    let _ = PANIC_LOG_DIR.set(dir);
}

fn non_empty_path(path: Option<PathBuf>) -> Option<PathBuf> {
    path.filter(|p| !p.as_os_str().is_empty())
}

fn fallback_panic_log_dir_from(
    local_app_data: Option<PathBuf>,
    xdg_data_home: Option<PathBuf>,
    home: Option<PathBuf>,
    is_windows: bool,
    is_macos: bool,
) -> Option<PathBuf> {
    if is_windows {
        return non_empty_path(local_app_data)
            .map(|d| d.join("com.argustang.ompdesktop").join("logs"));
    }
    let home = non_empty_path(home);
    if is_macos {
        return home.map(|h| {
            h.join("Library")
                .join("Logs")
                .join("com.argustang.ompdesktop")
        });
    }
    // 按 XDG Base Directory 规范，仅接受绝对路径的 XDG_DATA_HOME，相对路径忽略并回落到 $HOME/.local/share。
    non_empty_path(xdg_data_home)
        .filter(|p| p.as_os_str().as_encoded_bytes().starts_with(b"/"))
        .or_else(|| home.map(|h| h.join(".local").join("share")))
        .map(|base| base.join("com.argustang.ompdesktop").join("logs"))
}

/// 远程日志去重窗口：相同级别、上下文与消息前缀十秒内只记一次。
static REMOTE_LOG_SEEN: Mutex<Option<HashMap<(String, String, String), Instant>>> =
    Mutex::new(None);

fn allow_remote_log(level: &str, message: &str, context: &str) -> bool {
    let prefix: String = message.chars().take(160).collect();
    let now = Instant::now();
    let mut seen = REMOTE_LOG_SEEN
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let entries = seen.get_or_insert_with(HashMap::new);
    entries.retain(|_, at| now.duration_since(*at) < Duration::from_secs(10));
    let key = (level.to_string(), context.to_string(), prefix);
    if entries.contains_key(&key) {
        return false;
    }
    entries.insert(key, now);
    true
}

/// 单个客户端每分钟最多 120 条；全部客户端合计每分钟最多 600 条。
static REMOTE_LOG_RATE: LazyLock<Mutex<HashMap<String, (Instant, u32)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static REMOTE_LOG_TOTAL: LazyLock<Mutex<(Instant, u32)>> =
    LazyLock::new(|| Mutex::new((Instant::now(), 0)));

fn allow_remote_rate(instance: &str) -> bool {
    let now = Instant::now();
    let mut rate = REMOTE_LOG_RATE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    rate.retain(|_, (at, _)| now.duration_since(*at) < Duration::from_secs(60));
    let entry = rate.entry(instance.to_string()).or_insert_with(|| (now, 0));
    if entry.1 >= 120 {
        return false;
    }
    let mut total = REMOTE_LOG_TOTAL
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if total.0.elapsed() >= Duration::from_secs(60) {
        *total = (now, 1);
        entry.1 += 1;
        return true;
    }
    if total.1 >= 600 {
        return false;
    }
    total.1 += 1;
    entry.1 += 1;
    true
}

/// 安装 panic 钩子：把 panic 位置与原因写进 app.log，再交回原钩子（保留默认回显）。
/// 没有它时 Rust 侧崩溃在日志里只表现为「某行之后什么都没有」。
///
/// 已知约束：钩子内部走的是 tauri-plugin-log 的写入路径，若 panic 恰好发生在该路径
/// 持锁期间，重入会死锁 —— `PANIC_HOOK_ACTIVE` 只能挡住递归 panic，挡不住锁等待。
/// 这是取舍：崩溃可诊断性优先于极端场景下的挂起（挂起时进程可由用户强杀）。
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if PANIC_HOOK_ACTIVE.swap(1, Ordering::SeqCst) != 0 {
            eprintln!("[panic 重入] {info}");
            return;
        }
        let location = info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "<未知位置>".to_string());
        let telemetry_location = info
            .location()
            .and_then(|loc| crate::telemetry::format_rust_location(loc.file(), loc.line()));
        let message = format!("Rust panic @ {location}：{info}");
        log::error!("{message}");
        // 兜底：直接追加到日志目录下的 panic.log。
        //
        // 为什么需要这一层：panic 常发生在 tao 的 event loop 线程（主线程），
        // 而 `log::error!` 走的是 tauri-plugin-log 的写入路径 —— event loop
        // 一崩，Rust runtime 立刻 abort()，插件的缓冲区还没刷盘，这条唯一的
        // 线索就丢了（实测 Windows 事件日志里只有 0xc0000409，没有 panic 文本）。
        // 直接用 std::fs 写：不依赖任何插件，且不持锁，abort 前一定落盘。
        write_panic_fallback(&message);
        crate::telemetry::record_panic_nonblocking(telemetry_location);
        PANIC_HOOK_ACTIVE.store(0, Ordering::SeqCst);
        previous(info);
    }));
}

/// panic 兜底落盘：优先使用 setup 缓存的 `app_log_dir()`，初始化前按平台回落。
fn write_panic_fallback(message: &str) {
    use std::io::Write;
    let dir = match PANIC_LOG_DIR.get().cloned() {
        Some(dir) => dir,
        None => {
            let Some(fallback) = fallback_panic_log_dir_from(
                std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
                std::env::var_os("XDG_DATA_HOME").map(PathBuf::from),
                std::env::var_os("HOME").map(PathBuf::from),
                cfg!(windows),
                cfg!(target_os = "macos"),
            ) else {
                return;
            };
            fallback
        }
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("panic.log"))
    else {
        return;
    };
    // 与主日志同口径脱敏：panic 文本会带上断言两侧的值（可能含凭据）与路径
    let _ = writeln!(
        file,
        "[{}][v:{}][b:{}] {}",
        now_stamp_public(),
        app_version(),
        app_build_id(),
        scrub(message)
    );
}

/// 本地时区时间戳（毫秒精度），供 panic 兜底落盘复用。
///
/// 与日志插件用的 `now_stamp` 同一实现，避免两处时间格式不一致。
pub fn now_stamp_public() -> String {
    now_stamp()
}

/// 当前生效的日志保留天数（总是落在合法区间内）
pub fn retention_days() -> u64 {
    RETENTION_DAYS
        .load(Ordering::Relaxed)
        .clamp(MIN_RETENTION_DAYS, MAX_RETENTION_DAYS)
}

/// 落盘的日志设置。字段全部可选，缺省即用默认 —— 将来加字段不用改老配置文件。
#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedSettings {
    #[serde(default)]
    retention_days: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSettings {
    pub retention_days: u64,
    pub min_retention_days: u64,
    pub max_retention_days: u64,
}

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("logging.json"))
        .map_err(|error| format!("获取配置目录失败：{error}"))
}

/// 读取持久化设置并写入进程内原子量。启动时调用一次。
/// 读不到 / 解析失败都回落到默认值：日志清理不该因为一个坏 JSON 就整个失效。
pub fn load_settings<R: Runtime>(app: &AppHandle<R>) {
    let path = match settings_path(app) {
        Ok(path) => path,
        Err(error) => {
            log::warn!("日志设置读取失败，沿用默认保留 {DEFAULT_RETENTION_DAYS} 天：{error}");
            return;
        }
    };
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => return, // 首次启动没有该文件：保持默认
    };
    let parsed: PersistedSettings = match serde_json::from_str(&raw) {
        Ok(parsed) => parsed,
        Err(error) => {
            log::warn!("日志设置解析失败，沿用默认保留 {DEFAULT_RETENTION_DAYS} 天：{error}");
            return;
        }
    };
    if let Some(days) = parsed.retention_days {
        let clamped = days.clamp(MIN_RETENTION_DAYS, MAX_RETENTION_DAYS);
        if clamped != days {
            log::warn!("日志保留天数 {days} 超出 1~365，已收敛为 {clamped}");
        }
        RETENTION_DAYS.store(clamped, Ordering::Relaxed);
    }
}

pub fn build_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri_plugin_log::Builder::new()
        .targets([
            // stdout 只给开发期终端看，不脱敏（见文件头约定）；顶层 format
            // 已 clear，这里必须自带时间戳，否则只剩裸消息无法排障。
            Target::new(TargetKind::Stdout).format(|callback, message, record| {
                callback.finish(format_args!(
                    "[{}][v:{}][b:{}][{}] [{}] {}",
                    now_stamp(),
                    app_version(),
                    app_build_id(),
                    record.level(),
                    record.target(),
                    message
                ))
            }),
            // 主日志：落盘前强制过 scrub（规范 §3.3 落点三），行首补 pid 段（§1.3）。
            // scrub 挂在 format 而不是各调用点 —— 这是**唯一**的落盘出口，
            // 业务代码无从绕过；挂在调用点的话每加一个 log::info! 就是一个新泄漏面。
            Target::new(TargetKind::LogDir {
                file_name: Some("app".into()),
            })
            .format(|callback, message, record| {
                callback.finish(format_args!(
                    "[{}][pid:{}][v:{}][b:{}][{}] {}",
                    now_stamp(),
                    std::process::id(),
                    app_version(),
                    app_build_id(),
                    record.level(),
                    scrub(&format!("[{}] {}", record.target(), message)),
                ))
            }),
            // error 分流（规范 §2.3）：量小信噪比高，排障先看这个文件。
            // 独立 Target 而非事后从 app.log grep —— 后者每次都要扫全量。
            Target::new(TargetKind::LogDir {
                file_name: Some("app-error".into()),
            })
            .filter(|metadata| metadata.level() == log::Level::Error)
            .format(|callback, message, record| {
                callback.finish(format_args!(
                    "[{}][pid:{}][v:{}][b:{}][{}] {}",
                    now_stamp(),
                    std::process::id(),
                    app_version(),
                    app_build_id(),
                    record.level(),
                    scrub(&format!("[{}] {}", record.target(), message)),
                ))
            }),
        ])
        .level(LevelFilter::Info)
        // 默认 UTC 会让日志时间与本地排查时钟差 8 小时：改用本地时区。
        // 注意副作用：timezone_strategy 会把 fern **顶层** format 设成
        // 「[时间][级别][target] 前缀」包装，而 fern 顶层 format 的输出会作为
        // 新 message 下发给各 target（fern 0.7.1 log_impl.rs），叠加进下面的
        // 自定义 format —— 曾让每行落盘日志带双重时间戳/级别/target。
        // 所以紧跟 clear_format 把顶层透传；timezone_strategy 调用保留，
        // 它还单独控制轮转文件名的时间戳时区。
        .timezone_strategy(TimezoneStrategy::UseLocal)
        .clear_format()
        .max_file_size(MAX_FILE_BYTES)
        .rotation_strategy(RotationStrategy::KeepAll)
        .build()
}

/// 本地时区时间戳（毫秒精度），供 format 闭包使用。
///
/// 自己算而不用插件的 `TimezoneStrategy`：那个只影响插件**内置**的默认
/// 格式函数，我们覆盖了 format 之后它管不到这里。取不到本地时区时回落 UTC。
fn now_stamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let seconds = now.as_secs() as i64;
    let millis = now.subsec_millis();
    let local = seconds + local_utc_offset_seconds();
    let (year, month, day) = civil_from_days(local.div_euclid(86_400));
    let rest = local.rem_euclid(86_400);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}.{millis:03}",
        rest / 3600,
        (rest % 3600) / 60,
        rest % 60
    )
}

/// 本机当前 UTC 偏移（秒）。
///
/// 用 `chrono::Local` 而不是 CRT 的 `localtime_s`：后者的符号名是
/// `__localtime64_s` 且在 `msvcrt` 里，Rust 侧 extern 声明要手工补平台差异
/// （链接时直接 LNK2019 失败）。chrono 已是本项目直接依赖（tray.rs 在用）。
///
/// **不要**拿 `Local::now().timestamp()` 当「本地墙钟秒」去减 Unix 秒：
/// `timestamp()` 返回的仍是 Unix 绝对秒，与时区无关，相减恒 ≈0 ——
/// 旧实现因此把每条日志都打成 UTC（比本地早 8 小时）。
/// `offset().local_minus_utc()` 才是偏移本身。取不到本地时区（容器 / 未设
/// TZ）时 chrono 回落 UTC，偏移为 0：偏差一小时不影响排障，而这条路径
/// panic 的话，等于把日志出口自己搞崩。
fn local_utc_offset_seconds() -> i64 {
    chrono::Local::now().offset().local_minus_utc() as i64
}

/// 民用日历日（Howard Hinnant 算法）：天数 → (年, 月, 日)。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

/// mtime 距 now 超过保留期视为过期；时钟回拨（mtime 在未来）时宁可不删
fn is_expired(mtime: SystemTime, now: SystemTime, retention: Duration) -> bool {
    now.duration_since(mtime)
        .map(|age| age >= retention)
        .unwrap_or(false)
}

/// 日志目录内所有 `*.log` 文件，按 mtime 升序（最旧在前）。
/// `launch.log`（自启动排查用，非应用日志）一并返回 —— 保留期同样适用于它。
fn list_log_files(dir: &Path) -> Vec<(PathBuf, SystemTime, u64)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<(PathBuf, SystemTime, u64)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("log") {
                return None;
            }
            let meta = entry.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((path, meta.modified().ok()?, meta.len()))
        })
        .collect();
    files.sort_by_key(|(_, mtime, _)| *mtime);
    files
}

/// 日志插件当前持有句柄的文件（见 build_plugin 的 file_name）：清理器不能删它们。
/// 插件以 FILE_SHARE_DELETE 打开文件，删除永远「成功」，之后的写入全部落进
/// 已脱离目录的文件——排障时 app.log / app-error.log 静默缺内容。
/// 这两个文件由 512KB 轮转约束体量，不参与保留期清理没有失控风险。
const ACTIVE_LOG_FILES: [&str; 2] = ["app.log", "app-error.log"];

fn is_active_log(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| ACTIVE_LOG_FILES.contains(&name))
}

/// 清理日志目录：返回（过期删除数, 容量裁剪数, 剩余总字节）
fn prune_log_dir(
    dir: &Path,
    now: SystemTime,
    max_total: u64,
    retention: Duration,
) -> (usize, usize, u64) {
    let files = list_log_files(dir);
    let mut expired = 0usize;
    let mut survivors: Vec<(PathBuf, SystemTime, u64)> = Vec::new();
    for (path, mtime, size) in files {
        // 活动文件不能删：插件句柄带 FILE_SHARE_DELETE，删了之后写入全进脱离目录的
        // 文件（日志静默丢失，见 ACTIVE_LOG_FILES）
        if is_active_log(&path) {
            survivors.push((path, mtime, size));
            continue;
        }
        if is_expired(mtime, now, retention) && std::fs::remove_file(&path).is_ok() {
            expired += 1;
        } else {
            // 未过期，或删除失败（如 Windows 下活动文件被占用）：按保留处理
            survivors.push((path, mtime, size));
        }
    }

    // 容量裁剪：按 mtime 升序（最旧先删）
    let mut overflow = 0usize;
    let mut total: u64 = survivors.iter().map(|(_, _, size)| size).sum();
    let mut index = 0;
    while total > max_total && index < survivors.len() {
        let (path, _, size) = &survivors[index];
        if !is_active_log(path) && std::fs::remove_file(path).is_ok() {
            total -= size;
            overflow += 1;
        }
        index += 1;
    }

    (expired, overflow, total)
}

/// 立即执行一次清理并记录结果
fn prune_and_log<R: Runtime>(app: &AppHandle<R>) {
    let Some(dir) = app.path().app_log_dir().ok() else {
        return;
    };
    let retention = Duration::from_secs(retention_days() * 24 * 60 * 60);
    let (expired, overflow, total) =
        prune_log_dir(&dir, SystemTime::now(), MAX_TOTAL_BYTES, retention);
    if expired + overflow > 0 {
        log::info!("日志清理：过期删除 {expired} 个，容量裁剪 {overflow} 个，剩余 {total} 字节");
    } else {
        log::debug!("日志巡检：无过期文件，当前占用 {total} 字节");
    }
}

/// 启动清理线程：先清一次，之后每 6 小时巡检
pub fn start_prune_loop<R: Runtime>(app: AppHandle<R>) {
    thread::spawn(move || {
        prune_and_log(&app);
        loop {
            thread::sleep(PRUNE_INTERVAL);
            prune_and_log(&app);
        }
    });
}

/// 读取日志尾部（字节）。前端「复制日志」用，用户提 Issue 时能直接贴。
///
/// 从最新文件往前取，凑满 `bytes` 为止；文件可能正被写入且 Windows 下不允许
/// 删除/独占，逐个 `read_to_end` 失败就跳过，不让单文件失败拖垮整次读取。
fn read_log_tail(dir: &Path, bytes: u64) -> String {
    let wanted = bytes.clamp(1024, MAX_TAIL_BYTES);
    let mut collected: Vec<String> = Vec::new();
    let mut remaining = wanted;
    // list_log_files 是 mtime 升序（最旧在前），反着取才是「最新优先」
    for (path, _, _) in list_log_files(dir).into_iter().rev() {
        if remaining == 0 {
            break;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let take = remaining.min(meta.len());
        if take == 0 {
            continue;
        }
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        // 大文件不整体读入：seek 到尾部再读 take 字节
        let mut reader = std::io::BufReader::new(file);
        let Ok(offset) = std::io::Seek::seek(
            &mut reader,
            std::io::SeekFrom::Start(meta.len().saturating_sub(take)),
        ) else {
            continue;
        };
        let mut buf = vec![0u8; (meta.len() - offset) as usize];
        if std::io::Read::read_exact(&mut reader, &mut buf).is_err() {
            continue;
        }
        remaining -= take;
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        let mut text = String::from_utf8_lossy(&buf).to_string();
        // 截断可能切在多字节字符中间 / 行中间：补个换行并标注，保证贴出去可读
        if offset > 0 {
            text.insert_str(0, "…（以上内容已截断）\n");
        }
        collected.push(format!("── {name} ──\n{text}"));
    }
    collected.reverse();
    collected.concat()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogTail {
    pub text: String,
    /// 是否触达上限（true = 还有更早的内容没取回来）
    pub truncated: bool,
    pub retention_days: u64,
}

fn scrub_context(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(fields) => serde_json::Value::Object(
            fields
                .iter()
                .map(|(key, value)| {
                    let normalized = key.to_ascii_lowercase().replace(['-', '_'], "");
                    let sensitive = [
                        "password",
                        "passwd",
                        "token",
                        "secret",
                        "apikey",
                        "authorization",
                        "credential",
                    ]
                    .iter()
                    .any(|needle| normalized.contains(needle));
                    (
                        key.clone(),
                        if sensitive {
                            serde_json::Value::String(crate::redact::MASK.into())
                        } else {
                            scrub_context(value)
                        },
                    )
                })
                .collect(),
        ),
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(scrub_context).collect())
        }
        serde_json::Value::String(text) => serde_json::Value::String(scrub(text)),
        _ => value.clone(),
    }
}

fn remote_log_text(
    level: &str,
    message: String,
    context: Option<serde_json::Value>,
) -> Result<Option<String>, String> {
    if !matches!(level, "warn" | "error") {
        return Err("远程日志级别仅支持 warn/error".into());
    }
    let message = message.trim();
    if message.is_empty() {
        return Err("远程日志消息不能为空".into());
    }
    if message.chars().count() > 2000 {
        return Err("远程日志消息不能超过 2000 个字符".into());
    }
    let message = scrub(message).replace(['\r', '\n'], "\\n");
    if message.chars().count() > 2000 {
        return Err("远程日志消息不能超过 2000 个字符".into());
    }
    if message.chars().any(|ch| ch.is_control() && ch != '\t') {
        return Err("远程日志消息不能包含控制字符".into());
    }
    let context = context.unwrap_or_else(|| serde_json::json!({}));
    if !context.is_object() {
        return Err("远程日志 context 必须是 JSON 对象".into());
    }
    let context = serde_json::to_string(&scrub_context(&context))
        .map_err(|error| format!("远程日志 context 序列化失败：{error}"))?;
    if context.chars().count() > 2000 {
        return Err("远程日志 context 不能超过 2000 个字符".into());
    }
    let instance = context
        .split("\"instance\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .unwrap_or("unknown")
        .chars()
        .take(128)
        .collect::<String>();
    if !allow_remote_rate(&instance) {
        return Ok(None);
    }
    if !allow_remote_log(level, &message, &context) {
        return Ok(None);
    }
    Ok(Some(format!(
        "远程客户端日志 level={level} context={context} message={message}"
    )))
}

/// 远程客户端日志：校验、限流后复用应用的统一脱敏与分级落盘出口。
#[tauri::command]
pub async fn remote_client_log(
    level: String,
    message: String,
    context: Option<serde_json::Value>,
) -> Result<(), String> {
    if let Some(text) = remote_log_text(&level, message, context)? {
        // 目标格式会统一 scrub，stdout 沿用开发期不脱敏的既有约定。
        if level == "error" {
            log::error!("{text}");
        } else {
            log::warn!("{text}");
        }
    }
    Ok(())
}

/// 当前日志设置（设置页回填用）
#[tauri::command]
pub fn app_log_settings() -> LogSettings {
    LogSettings {
        retention_days: retention_days(),
        min_retention_days: MIN_RETENTION_DAYS,
        max_retention_days: MAX_RETENTION_DAYS,
    }
}

/// 修改日志保留天数：校验 → 落盘 → 生效 → 立即巡检一次。
/// 立即巡检是为了让「调小到 1 天」当场生效，而不是等下一个 6 小时周期。
///
/// `async` + `spawn_blocking` 不是为了「能 await」，而是为了**别在主线程上做磁盘 IO**：
/// Tauri v2 里非 async 的 `#[tauri::command]` 默认就在主线程执行，一次
/// `prune_and_log` 是 read_dir 全目录扫描 + 批量 remove_file，调小保留期时会把
/// 整个窗口卡住。git.rs 早就统一走 spawn_blocking，这里是同一套约定。
#[tauri::command]
pub async fn set_log_retention<R: Runtime>(
    app: AppHandle<R>,
    days: u64,
) -> Result<LogSettings, String> {
    if !(MIN_RETENTION_DAYS..=MAX_RETENTION_DAYS).contains(&days) {
        return Err(format!(
            "日志保留天数需在 {MIN_RETENTION_DAYS}~{MAX_RETENTION_DAYS} 之间，收到 {days}"
        ));
    }
    RETENTION_DAYS.store(days, Ordering::Relaxed);
    let payload = serde_json::to_string_pretty(&PersistedSettings {
        retention_days: Some(days),
    })
    .map_err(|error| format!("序列化日志设置失败：{error}"))?;
    tauri::async_runtime::spawn_blocking(move || -> Result<LogSettings, String> {
        let path = settings_path(&app)?;
        atomic_write(&path, payload.as_bytes())?;
        log::info!("日志保留天数已改为 {days} 天");
        prune_and_log(&app);
        Ok(app_log_settings())
    })
    .await
    .map_err(|error| format!("日志设置任务异常：{error}"))?
}

/// 日志目录绝对路径：反馈弹窗要展示它并提供「打开日志目录」
/// （`%LOCALAPPDATA%\<identifier>\logs`，与日志插件落盘位置一致）。
#[tauri::command]
pub async fn app_log_dir<R: Runtime>(app: AppHandle<R>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = app
            .path()
            .app_log_dir()
            .map_err(|e| format!("获取日志目录失败：{e}"))?;
        // 目录可能尚未创建（首次启动、还没写过日志）：先建出来，免得「打开目录」落空
        if let Err(error) = std::fs::create_dir_all(&dir) {
            return Err(format!("创建日志目录失败：{error}"));
        }
        dir.to_str()
            .map(|value| value.to_string())
            .ok_or_else(|| "日志路径含非法字符".to_string())
    })
    .await
    .map_err(|error| format!("日志目录任务异常：{error}"))?
}

/// 取日志尾部供「复制日志」：默认 64KB，上限 256KB
#[tauri::command]
pub async fn app_log_tail<R: Runtime>(
    app: AppHandle<R>,
    bytes: Option<u64>,
) -> Result<LogTail, String> {
    let wanted = bytes.unwrap_or(64 * 1024).clamp(1024, MAX_TAIL_BYTES);
    tauri::async_runtime::spawn_blocking(move || {
        let dir = app
            .path()
            .app_log_dir()
            .map_err(|error| format!("获取日志目录失败：{error}"))?;
        let files = list_log_files(&dir);
        let total: u64 = files.iter().map(|(_, _, size)| *size).sum();
        Ok(LogTail {
            text: read_log_tail(&dir, wanted),
            truncated: total > wanted,
            retention_days: retention_days(),
        })
    })
    .await
    .map_err(|error| format!("日志读取任务异常：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("ompdesktop-logtest-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 写文件并把 mtime 拨回 age_secs 秒前
    fn touch(path: &Path, age_secs: u64, payload: &[u8]) {
        fs::write(path, payload).unwrap();
        let mtime = SystemTime::now() - Duration::from_secs(age_secs);
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(mtime))
            .unwrap();
    }

    fn days(n: u64) -> Duration {
        Duration::from_secs(n * 86_400)
    }

    #[test]
    fn 版本与构建标识格式有效() {
        assert_eq!(app_version(), env!("CARGO_PKG_VERSION"));
        let build_id = app_build_id();
        assert!(!build_id.is_empty());
        assert!(!build_id.contains(['\n', '\r']), "{build_id:?}");
        // 显式 BUILD_ID 或共享网页构建标识可以是 commit SHA，不强制版本前缀。
        if let Some(seconds) = build_id.strip_prefix(&format!("{}-", app_version())) {
            assert!(seconds.parse::<u64>().is_ok(), "{build_id}");
        }
    }

    #[test]
    fn 远程日志拒绝非法输入() {
        assert!(remote_log_text("info", "ok".into(), None).is_err());
        assert!(remote_log_text("error", "  ".into(), None).is_err());
        assert!(remote_log_text("warn", "x".repeat(2001), None).is_err());
        assert!(remote_log_text("warn", "ok".into(), Some(json!(["bad"]))).is_err());
        assert!(remote_log_text("warn", "ok\u{0007}forged".into(), None).is_err());
        let multiline = remote_log_text("warn", "first\nsecond".into(), None)
            .unwrap()
            .unwrap();
        assert!(multiline.contains("first\\nsecond"));
        assert_eq!(multiline.lines().count(), 1);
        let redacted = remote_log_text(
            "warn",
            "ok".into(),
            Some(json!({"password": "plain", "nested": {"apiKey": "secret-value"}})),
        )
        .unwrap()
        .unwrap();
        assert!(redacted.contains("<已遮罩>"));
        assert!(!redacted.contains("plain"));
        assert!(!redacted.contains("secret-value"));
        assert!(
            remote_log_text("warn", "ok".into(), Some(json!({"big": "x".repeat(2001)}))).is_err()
        );
    }

    #[test]
    fn 远程日志校验文本并对重复前缀限流() {
        let unique = format!(
            "限流测试-{}",
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let first = remote_log_text("warn", format!(" {unique} "), None)
            .unwrap()
            .unwrap();
        assert_eq!(
            first,
            format!("远程客户端日志 level=warn context={{}} message={unique}")
        );
        assert!(
            remote_log_text("warn", unique.clone(), Some(json!({"instance": "b"})))
                .unwrap()
                .is_some(),
            "不同客户端上下文不应被去重吞掉"
        );
        let rate_instance = format!("rate-{unique}");
        for index in 0..120 {
            assert!(
                remote_log_text(
                    "warn",
                    format!("{unique}-{index}"),
                    Some(json!({"instance": rate_instance}))
                )
                .unwrap()
                .is_some(),
                "前 120 条应允许"
            );
        }
        assert!(
            remote_log_text(
                "warn",
                format!("{unique}-overflow"),
                Some(json!({"instance": rate_instance}))
            )
            .unwrap()
            .is_none(),
            "单客户端每分钟第 121 条必须被限流"
        );
        assert!(
            remote_log_text("warn", unique.clone(), Some(json!({"instance": "b"})))
                .unwrap()
                .is_none()
        );
        let other_level = remote_log_text("error", unique, None).unwrap();
        assert!(other_level.is_some(), "不同级别不应互相限流");
    }

    #[test]
    fn 过期判定按保留期边界() {
        let now = SystemTime::now();
        let retention = days(7);
        assert!(is_expired(now - retention, now, retention));
        assert!(is_expired(
            now - retention - Duration::from_secs(1),
            now,
            retention
        ));
        assert!(!is_expired(
            now - retention + Duration::from_secs(1),
            now,
            retention
        ));
        // 未来时间（时钟回拨）不判过期
        assert!(!is_expired(now + Duration::from_secs(60), now, retention));
    }

    /// 行首时间戳必须是规范 §1.3 的形态 `[YYYY-MM-DD HH:mm:ss.mmm]`。
    /// 少了毫秒或日界算错，跨文件按时间排序就会把日志排错序。
    #[test]
    fn 时间戳符合规范行格式() {
        let stamp = now_stamp();
        assert_eq!(stamp.len(), 23, "{stamp}");
        assert_eq!(&stamp[4..5], "-", "{stamp}");
        assert_eq!(&stamp[7..8], "-", "{stamp}");
        assert_eq!(&stamp[10..11], " ", "{stamp}");
        assert_eq!(&stamp[13..14], ":", "{stamp}");
        assert_eq!(&stamp[16..17], ":", "{stamp}");
        assert_eq!(&stamp[19..20], ".", "{stamp}");
        assert!(
            stamp[0..4]
                .parse::<i32>()
                .is_ok_and(|y| (2020..2100).contains(&y)),
            "年份不合理：{stamp}"
        );
        assert_eq!(
            &stamp[20..23],
            format!("{:03}", stamp[20..23].parse::<u32>().unwrap_or(999)),
            "{stamp}"
        );
    }

    /// 钉住时区回归：now_stamp 曾因偏移恒算 0 而输出 UTC（比本地早 8 小时）。
    /// 与 chrono::Local 的当前小时对比（独立复算源）；差值只允许取值瞬间的
    /// 跨整点进位（0=同刻，1/23=恰逢整点边界）。
    #[test]
    fn 时间戳使用本地时区() {
        let stamp = now_stamp();
        let hour: i64 = stamp[11..13].parse().unwrap();
        let local: i64 = chrono::Local::now()
            .format("%H")
            .to_string()
            .parse()
            .unwrap();
        let diff = (hour - local).rem_euclid(24);
        assert!(
            matches!(diff, 0 | 1 | 23),
            "now_stamp 小时 {hour} 与本地 {local} 差 {diff}：{stamp}"
        );
    }

    /// 民用日换算的已知锚点。跨月、跨年、闰年三类边界都覆盖 —— 这段算错
    /// 会让日志时间整体偏移，且只在特定日期暴露，平时看不出来。
    /// 锚点取自 Unix 纪元起的整数天，可独立复算。
    #[test]
    fn 民用日换算覆盖年月日边界() {
        // 锚点由 Python datetime 独立复算得出，不依赖被测实现。
        // 闰日与其次日是必测项：这段算错会让日志时间在 2 月底整整差一天。
        assert_eq!(civil_from_days(0), (1970, 1, 1), "Unix 纪元");
        assert_eq!(civil_from_days(19_723), (2024, 1, 1), "2024-01-01");
        assert_eq!(civil_from_days(19_782), (2024, 2, 29), "2024 闰日");
        assert_eq!(civil_from_days(19_783), (2024, 3, 1), "闰日次日");
        assert_eq!(civil_from_days(20_722), (2026, 9, 26), "2026-09-26");
        assert_eq!(civil_from_days(20_759), (2026, 11, 2), "2026-11-02");
        assert_eq!(civil_from_days(20_818), (2026, 12, 31), "年末最后一天");
    }

    #[test]
    fn 保留期决定删除边界() {
        let dir = temp_dir("retention");
        let now = SystemTime::now();
        // 5 天前的文件：保留期 7 天时留、保留期 3 天时删
        touch(&dir.join("five_days.log"), 5 * 86_400, b"log");
        touch(&dir.join("today.log"), 60, b"ok");
        // 非日志文件不碰
        fs::write(dir.join("keep.txt"), b"x").unwrap();

        let (expired, overflow, _) = prune_log_dir(&dir, now, u64::MAX, days(7));
        assert_eq!((expired, overflow), (0, 0));
        assert!(dir.join("five_days.log").exists());

        let (expired, overflow, total) = prune_log_dir(&dir, now, u64::MAX, days(3));
        assert_eq!((expired, overflow), (1, 0));
        assert!(!dir.join("five_days.log").exists());
        assert!(dir.join("today.log").exists());
        assert_eq!(total, 2);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 清理只删除过期文件() {
        let dir = temp_dir("expired");
        touch(&dir.join("old.log"), 8 * 86_400, b"log");
        touch(&dir.join("new.log"), 60, b"ok");
        // 非日志文件不碰
        fs::write(dir.join("keep.txt"), b"x").unwrap();

        let (expired, overflow, total) = prune_log_dir(&dir, SystemTime::now(), u64::MAX, days(7));
        assert_eq!((expired, overflow), (1, 0));
        assert!(!dir.join("old.log").exists());
        assert!(dir.join("new.log").exists());
        assert_eq!(total, 2);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 超容量从最旧开始裁剪() {
        let dir = temp_dir("capacity");
        touch(&dir.join("old.log"), 100, &[b'x'; 600]);
        touch(&dir.join("new.log"), 50, &[b'x'; 100]);

        // 上限 500 字节：旧文件（600B）被裁，新文件（100B）保留
        let (expired, overflow, total) = prune_log_dir(&dir, SystemTime::now(), 500, days(7));
        assert_eq!((expired, overflow), (0, 1));
        assert!(!dir.join("old.log").exists());
        assert!(dir.join("new.log").exists());
        assert_eq!(total, 100);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 尾部读取按最新优先且能跨文件() {
        let dir = temp_dir("tail");
        // 两个轮转文件：旧的在前、新的在后
        touch(&dir.join("app_2026-09-01_10-00-00.log"), 200, b"AAAA");
        touch(&dir.join("app.log"), 100, b"BBBB");
        touch(&dir.join("launch.log"), 150, b"CCCC");

        // 只要 1KB：三个文件都够，整体应包含全部标记
        let text = read_log_tail(&dir, 1024);
        assert!(text.contains("app_2026-09-01_10-00-00.log"), "{text}");
        assert!(text.contains("app.log"), "{text}");
        assert!(text.contains("launch.log"), "{text}");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 尾部读取只取尾部且不早于截断点() {
        let dir = temp_dir("tail-single");
        let body = vec![b'x'; 8192];
        touch(&dir.join("app.log"), 10, &body);

        // 请求 2000 字节（下限 1024 → 实际 2000），只应拿到尾部一小段
        let text = read_log_tail(&dir, 2000);
        assert!(text.contains("app.log"), "{text}");
        assert!(text.contains("以上内容已截断"), "{text}");
        // 原始内容全是 x，取回的必然是它的一段且长度远小于全文
        let payload = text.lines().last().unwrap_or_default();
        assert!(
            payload.len() < 8192,
            "取回长度 {} 应远小于全文",
            payload.len()
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 目录不存在时尾部读取不炸() {
        let missing = std::env::temp_dir().join("ompdesktop-logtest-不存在-zzz");
        assert_eq!(read_log_tail(&missing, 4096), "");
    }

    #[test]
    fn panic兜底日志目录跨平台回落正确() {
        assert_eq!(
            fallback_panic_log_dir_from(
                Some(PathBuf::from("C:/Users/a/AppData/Local")),
                None,
                None,
                true,
                false,
            ),
            Some(PathBuf::from(
                "C:/Users/a/AppData/Local/com.argustang.ompdesktop/logs"
            ))
        );
        assert_eq!(
            fallback_panic_log_dir_from(Some(PathBuf::from("")), None, None, true, false),
            None
        );
        assert_eq!(
            fallback_panic_log_dir_from(
                None,
                Some(PathBuf::from("/tmp/xdg-data")),
                Some(PathBuf::from("/home/u")),
                false,
                false,
            ),
            Some(PathBuf::from("/tmp/xdg-data/com.argustang.ompdesktop/logs"))
        );
        assert_eq!(
            fallback_panic_log_dir_from(
                None,
                Some(PathBuf::from("relative/xdg")),
                Some(PathBuf::from("/home/u")),
                false,
                false,
            ),
            Some(PathBuf::from(
                "/home/u/.local/share/com.argustang.ompdesktop/logs"
            ))
        );
        assert_eq!(
            fallback_panic_log_dir_from(None, None, Some(PathBuf::from("")), false, false),
            None
        );
        assert_eq!(
            fallback_panic_log_dir_from(None, None, Some(PathBuf::from("/Users/u")), false, true),
            Some(PathBuf::from(
                "/Users/u/Library/Logs/com.argustang.ompdesktop"
            ))
        );
    }
}
