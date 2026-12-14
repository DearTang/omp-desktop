//! 托盘「导出日志」：应用日志 + omp CLI 日志打成一个 zip，完成后在资源管理器中定位。
//!
//! 口径对齐 ZCode 的反馈导出（反编译其 app.asar 取证）：
//! - 时间窗 **最近 3 天**（其 `lookbackDays` 默认 3，只作用于日志类路径）；
//! - 产物 `ompdesktop-logs-YYYYMMDD-HHmmss.zip`，附 `about.txt` 构建信息；
//! - 完成后在文件管理器中选中该 zip；失败只报错，不留半成品。
//!
//! 与 ZCode 的一处差异：它还打包 CLI config（自带 contentPolicy 脱敏规则）。
//! 我们只导日志 —— 配置文件里可能带 API Key，收益远小于风险。
//!
//! 入包前统一过 `redact::scrub`：应用日志落盘时已脱敏，重复 scrub 幂等；
//! CLI 日志由 omp 自己写入，脱敏责任只能落在这里。
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use crate::redact::{scrub, MASK};

/// 导出时间窗（天），与 ZCode 反馈导出同口径
const LOOKBACK_DAYS: u64 = 3;
/// 应用日志纳入上限：应用日志单文件 512KB 轮转，3 天正常也就几 MB
const MAX_APP_BYTES: u64 = 14 * 1024 * 1024;
/// CLI 日志纳入上限：实测一天数百个小文件，3 天可上千个，不设上限包体会失控
const MAX_CLI_BYTES: u64 = 20 * 1024 * 1024;
/// 结果回传事件（主窗口监听后 toast）
const EVENT: &str = "log-export://result";

/// 用户主动导出的诊断包固定口径：最近 24 小时、最多 500 条 warn/error、zip ≤ 10MiB。
const DIAGNOSTICS_LOOKBACK_SECS: u64 = 86_400;
const DIAGNOSTICS_MAX_LOG_ENTRIES: usize = 500;
const DIAGNOSTICS_MAX_ZIP_BYTES: u64 = 10 * 1024 * 1024;

/// 导出是磁盘 + 压缩的重活：并发触发只会互相拖慢，第二个请求直接忽略
static EXPORTING: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    ok: bool,
    path: String,
    files: usize,
    error: String,
}

/// 导出前预览；`cancelled` 日志下标由用户在界面逐条选择。
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsPreview {
    pub version: String,
    pub build_id: String,
    pub platform: String,
    pub events_summary: Value,
    pub health: Value,
    pub logs: Vec<DiagnosticsLogEntry>,
    pub truncated: bool,
    pub since: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsLogEntry {
    pub id: usize,
    pub timestamp: String,
    pub level: String,
    pub source: String,
    pub text: String,
}

/// 托盘菜单点击入口：立即返回，打包在阻塞线程池里做
pub fn spawn<R: Runtime>(app: AppHandle<R>) {
    if EXPORTING.swap(true, Ordering::SeqCst) {
        log::info!("日志导出已在进行中，忽略重复触发");
        return;
    }
    tauri::async_runtime::spawn_blocking(move || {
        // 守卫而非裸 store：export_impl 里任何 panic 都会跳过收尾语句，
        // 标志一旦卡在 true，此后每次点「导出日志」都被当成重复触发静默忽略。
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                EXPORTING.store(false, Ordering::SeqCst);
            }
        }
        let _reset = Reset;

        let result = export_impl(&app);
        if let Ok(done) = &result {
            // 定位失败不影响「已导出」这个事实，只记日志
            if let Err(error) = crate::apps::open_in_file_manager(&done.path) {
                log::warn!("日志导出后定位文件失败：{error}");
            }
        }
        let payload = result.unwrap_or_else(|error| ExportResult {
            ok: false,
            path: String::new(),
            files: 0,
            error,
        });
        let _ = app.emit_to("main", EVENT, payload);
    });
}

/// 生成本地诊断预览；只读日志与内存中的遥测队列，不落盘、不上传。
#[tauri::command]
pub async fn diagnostics_preview<R: Runtime>(app: AppHandle<R>) -> Result<DiagnosticsPreview, String> {
    tauri::async_runtime::spawn_blocking(move || preview_diagnostics(&app)).await
        .map_err(|error| format!("诊断预览任务异常：{error}"))?
}

fn preview_diagnostics<R: Runtime>(app: &AppHandle<R>) -> Result<DiagnosticsPreview, String> {
    let dir = app.path().app_log_dir().map_err(|error| format!("获取日志目录失败：{error}"))?;
    let collected = collect_diagnostics(&dir)?;
    Ok(collected.preview)
}

/// 仅桌面本地调用：写用户下载目录，由用户自行附到 Issue，不触发任何上传。
#[tauri::command]
pub async fn export_diagnostics<R: Runtime>(
    app: AppHandle<R>,
    preview: DiagnosticsPreview,
    cancelled: Option<Vec<usize>>,
) -> Result<ExportResult, String> {
    let excluded = cancelled_log_identities(&preview, &cancelled.unwrap_or_default());
    tauri::async_runtime::spawn_blocking(move || {
        let collected = collect_diagnostics(&app.path().app_log_dir()
            .map_err(|error| format!("获取日志目录失败：{error}"))?)?;
        let selected = selected_log_ids(&collected.preview.logs, &excluded);
        export_diagnostics_to(&collected, selected, &export_dir(&app)?)
    }).await.map_err(|error| format!("诊断导出任务异常：{error}"))?
}

/// 取消标记不能照搬预览下标：导出会重新采集，id 按时间升序重排，窗口满或日志
/// 轮转后同一条日志的下标会变——照搬会把用户取消的敏感条目又导出去。
fn log_identity(entry: &DiagnosticsLogEntry) -> (String, String, String) {
    let body = entry.text.split_once(": ").map_or(entry.text.as_str(), |(_, body)| body);
    (entry.timestamp.clone(), entry.level.clone(), body.to_string())
}

fn cancelled_log_identities(preview: &DiagnosticsPreview, cancelled: &[usize]) -> BTreeSet<(String, String, String)> {
    preview.logs.iter()
        .filter(|entry| cancelled.contains(&entry.id))
        .map(log_identity)
        .collect()
}

fn selected_log_ids(logs: &[DiagnosticsLogEntry], excluded: &BTreeSet<(String, String, String)>) -> BTreeSet<usize> {
    logs.iter().filter(|entry| !excluded.contains(&log_identity(entry))).map(|entry| entry.id).collect()
}

fn collect_diagnostics(app_dir: &Path) -> Result<CollectedDiagnostics, String> {
    let snapshot = crate::telemetry::diagnostics_snapshot();
    let (events, health) = diagnostics_parts(&snapshot);
    let (logs, truncated) = diagnostic_log_entries(app_dir, DIAGNOSTICS_LOOKBACK_SECS, DIAGNOSTICS_MAX_LOG_ENTRIES)?;
    let since = chrono::DateTime::from_timestamp(
        (SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
            .saturating_sub(DIAGNOSTICS_LOOKBACK_SECS)) as i64, 0,
    ).map(|time| time.to_rfc3339()).unwrap_or_default();
    Ok(CollectedDiagnostics {
        snapshot,
        preview: DiagnosticsPreview {
            version: crate::logging::app_version().to_string(),
            build_id: crate::logging::app_build_id().to_string(),
            platform: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
            events_summary: events,
            health,
            logs,
            truncated,
            since,
        },
    })
}

struct CollectedDiagnostics {
    snapshot: Value,
    preview: DiagnosticsPreview,
}

/// 安装标识与会话标识不随包外发；只留封闭事件分类、时间与属性，并整体再 scrub 一次。
fn diagnostics_parts(snapshot: &Value) -> (Value, Value) {
    let events = snapshot.get("events").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut counts = BTreeMap::<String, usize>::new();
    let mut first = String::new();
    let mut last = String::new();
    for event in &events {
        let name = event.get("name").and_then(Value::as_str).unwrap_or("unknown");
        *counts.entry(name.to_string()).or_default() += 1;
        if let Some(at) = event.get("occurredAt").and_then(Value::as_i64) {
            if first.is_empty() { first = at.to_string(); }
            last = at.to_string();
        }
    }
    let summary = json!({ "pending": snapshot.get("pending").cloned().unwrap_or(Value::Null),
        "urgentPending": snapshot.get("urgentPending").cloned().unwrap_or(Value::Null),
        "configured": snapshot.get("configured").cloned().unwrap_or(Value::Null),
        "enabled": snapshot.get("enabled").cloned().unwrap_or(Value::Null),
        "lastSentAt": snapshot.get("lastSentAt").cloned().unwrap_or(Value::Null),
        "failures": snapshot.get("failures").cloned().unwrap_or(Value::Null),
        "lastError": snapshot.get("lastError").cloned().unwrap_or(Value::Null),
        "total": events.len(), "events": counts, "firstAt": first, "lastAt": last });
    let health = snapshot.get("health").cloned().unwrap_or_else(|| json!({}));
    (scrub_value(summary), scrub_value(health))
}

fn scrub_value(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(scrub(&text)),
        Value::Array(values) => Value::Array(values.into_iter().map(scrub_value).collect()),
        Value::Object(values) => Value::Object(values.into_iter().map(|(key, value)| (scrub(&key), scrub_value(value))).collect()),
        other => other,
    }
}

/// 只认应用日志目录中的 app*.log（含轮转），逐行取时间窗内的 WARN/ERROR，最新 500 条。
fn diagnostic_log_entries(app_dir: &Path, lookback_secs: u64, limit: usize) -> Result<(Vec<DiagnosticsLogEntry>, bool), String> {
    let now = SystemTime::now();
    let now_local = chrono::Local::now().naive_local();
    let since = now.checked_sub(Duration::from_secs(lookback_secs)).unwrap_or(UNIX_EPOCH);

    let mut files = recent_files(app_dir, since);
    files.retain(|(path, _)| path.file_stem().and_then(|stem| stem.to_str())
        .is_some_and(|stem| stem == "app" || stem.starts_with("app-") || stem.starts_with("app.") || stem.starts_with("app-error")));
    files.reverse();
    let mut entries = Vec::new();
    let mut truncated = false;
    for (path, _) in files {
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let text = String::from_utf8_lossy(&bytes);
        let mut lines: Vec<(usize, String)> = text.lines().enumerate()
            .filter(|(_, line)| diagnostic_warn_or_error(line))
            .map(|(index, line)| (index + 1, line.to_string())).collect();
        lines.reverse();
        for (line_number, line) in lines {
            if entries.len() >= limit { truncated = true; break; }
            let parsed = parse_diagnostic_line(&line);
            if !parsed.timestamp.is_empty() {
                let Ok(timestamp) = chrono::NaiveDateTime::parse_from_str(&parsed.timestamp, "%Y-%m-%d %H:%M:%S%.f") else { continue };
                let age = now_local.signed_duration_since(timestamp);
                // 日志与采集使用不同时钟读取，允许少量未来时间，避免边界毫秒被误丢。
                if age < chrono::Duration::minutes(-5) || age > chrono::Duration::seconds(lookback_secs as i64) { continue; }
            }
            let in_window = if parsed.timestamp.is_empty() {
                path.metadata().and_then(|meta| meta.modified()).is_ok_and(|mtime| mtime >= since)
            } else { true };
            if !in_window { continue; }
            entries.push(DiagnosticsLogEntry {
                id: entries.len(), timestamp: parsed.timestamp, level: parsed.level,
                source: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                text: format!("{line_number}: {}", scrub(&line)),
            });
        }
        if entries.len() >= limit { truncated = true; break; }
    }
    entries.reverse();
    Ok((entries, truncated))
}

fn diagnostic_warn_or_error(line: &str) -> bool {
    line.split(']')
        .filter_map(|part| part.rsplit('[').next())
        .any(|part| matches!(part.trim(), "WARN" | "ERROR"))
}

struct ParsedDiagnosticLine {
    timestamp: String,
    level: String,
}

fn parse_diagnostic_line(line: &str) -> ParsedDiagnosticLine {
    let mut parts = line.split(']');
    let timestamp = parts.next().and_then(|part| part.strip_prefix('[')).unwrap_or("").to_string();
    let level = parts.find(|part| matches!(part.trim_start_matches('['), "WARN" | "ERROR"))
        .map(|part| part.trim_start_matches('[').to_string()).unwrap_or_default();
    ParsedDiagnosticLine { timestamp, level }
}

fn export_diagnostics_to(collected: &CollectedDiagnostics, selected: BTreeSet<usize>, target_dir: &Path) -> Result<ExportResult, String> {
    std::fs::create_dir_all(target_dir).map_err(|error| format!("创建导出目录失败：{error}"))?;
    let path = target_dir.join(format!("ompdesktop-diagnostics-{}.zip", chrono::Local::now().format("%Y%m%d-%H%M%S")));
    let metadata = diagnostics_metadata(collected);
    let files = write_diagnostics_bundle(&path, &collected.preview, selected, &metadata)?;
    // 成功后再定位，避免覆盖失败或权限问题被文件管理器弹窗盖住。
    if let Err(error) = crate::apps::open_in_file_manager(&path.to_string_lossy()) {
        log::warn!("诊断包导出后定位文件失败：{error}");
    }
    log::info!("诊断包已本地导出：{}（{files} 个文件）", path.display());
    Ok(ExportResult { ok: true, path: path.to_string_lossy().into_owned(), files, error: String::new() })
}

fn diagnostics_metadata(collected: &CollectedDiagnostics) -> Value {
    scrub_value(json!({ "exportedAt": chrono::Local::now().to_rfc3339(),
        "version": collected.preview.version, "buildId": collected.preview.build_id,
        "platform": collected.preview.platform, "windowHours": 24, "maxLogEntries": DIAGNOSTICS_MAX_LOG_ENTRIES,
        "maxZipBytes": DIAGNOSTICS_MAX_ZIP_BYTES,
        "telemetry": { "configured": collected.snapshot.get("configured"), "enabled": collected.snapshot.get("enabled"),
            "pending": collected.snapshot.get("pending"), "urgentPending": collected.snapshot.get("urgentPending"),
            "lastSentAt": collected.snapshot.get("lastSentAt"), "failures": collected.snapshot.get("failures"),
            "lastError": collected.snapshot.get("lastError") }, "localOnly": true }))
}

fn write_diagnostics_bundle(path: &Path, preview: &DiagnosticsPreview, selected: BTreeSet<usize>, metadata: &Value) -> Result<usize, String> {
    let logs: Vec<&DiagnosticsLogEntry> = preview.logs.iter().filter(|entry| selected.contains(&entry.id)).collect();
    let log_text = logs.iter().map(|entry| format!("[{}] [{}] [{}] {}", entry.timestamp, entry.level, entry.source, entry.text)).collect::<Vec<_>>().join("\n");
    let about = scrub(&format!("OMP Desktop 本地脱敏诊断包\n导出时间：{}\n版本：{} ({})\n平台：{}\n时间窗：最近 24 小时\n日志：{} 条 warn/error（上限 {}）\n遥测事件摘要与健康状态见 JSON。\n仅本地导出，无自动上传。\n所有文本已脱敏。\n",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S %:z"), preview.version, preview.build_id, preview.platform, logs.len(), DIAGNOSTICS_MAX_LOG_ENTRIES));
    write_diagnostics_zip(path, &[("diagnostics.json", scrub_value(json!({ "metadata": metadata, "eventsSummary": preview.events_summary, "health": preview.health })).to_string()),
        ("logs.txt", log_text), ("about.txt", about)])
}

/// 共享 zip 写入与硬上限：写满后停止压缩并删除半成品，不靠前端大小判断。
fn write_diagnostics_zip(path: &Path, files: &[(&str, String)]) -> Result<usize, String> {
    let file = File::create(path).map_err(|error| format!("创建诊断包失败：{error}"))?;
    let mut limited = LimitedWriter::new(file, DIAGNOSTICS_MAX_ZIP_BYTES);
    let mut zip = ZipWriter::new(&mut limited);
    let options = SimpleFileOptions::default();
    for (name, text) in files {
        zip.start_file(name, options).map_err(|error| format!("写入诊断包失败：{error}"))?;
        if let Err(error) = zip.write_all(text.as_bytes()) {
            drop(zip);
            drop(limited);
            let _ = std::fs::remove_file(path);
            return Err(format!("诊断包超过 {DIAGNOSTICS_MAX_ZIP_BYTES} 字节上限：{error}"));
        }
    }
    if let Err(error) = zip.finish() {
        let _ = std::fs::remove_file(path);
        return Err(format!("完成诊断包失败：{error}"));
    }
    limited.file.flush().map_err(|error| format!("完成诊断包失败：{error}"))?;
    let size = limited.file.metadata().map(|meta| meta.len()).unwrap_or(0);
    if size > DIAGNOSTICS_MAX_ZIP_BYTES {
        let _ = std::fs::remove_file(path);
        return Err(format!("诊断包超过 {DIAGNOSTICS_MAX_ZIP_BYTES} 字节上限"));
    }
    Ok(files.len())
}

struct LimitedWriter<W: Write> {
    file: W,
    written: u64,
    limit: u64,
}

impl<W: Write> LimitedWriter<W> {
    fn new(file: W, limit: u64) -> Self { Self { file, written: 0, limit } }
}

impl<W: Write + Seek> Seek for LimitedWriter<W> {
    fn seek(&mut self, position: SeekFrom) -> std::io::Result<u64> {
        let next = self.file.seek(position)?;
        self.written = next;
        Ok(next)
    }
}

impl<W: Write> Write for LimitedWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.written.saturating_add(bytes.len() as u64) > self.limit {
            return Err(std::io::Error::new(std::io::ErrorKind::WriteZero, "诊断包超过 10MiB 上限"));
        }
        let count = self.file.write(bytes)?;
        self.written += count as u64;
        Ok(count)
    }
    fn flush(&mut self) -> std::io::Result<()> { self.file.flush() }
}

fn export_impl<R: Runtime>(app: &AppHandle<R>) -> Result<ExportResult, String> {
    let since = SystemTime::now()
        .checked_sub(Duration::from_secs(LOOKBACK_DAYS * 86_400))
        .unwrap_or(UNIX_EPOCH);
    let app_dir = app
        .path()
        .app_log_dir()
        .map_err(|error| format!("获取日志目录失败：{error}"))?;
    // omp 环境事实（版本 + 直启判定）：2026-10-29 事故复盘补的采集。放在
    // about.txt 里，接收方第一眼就能看到「走了哪条启动路径、为什么」，
    // 不用等读日志反推。探测在阻塞线程里同步跑（导出本就是后台低频操作）。
    #[cfg(windows)]
    let omp_environment = format!(
        "omp 版本：{}\n启动路径：{}",
        crate::omp_env::version_probe_sync(),
        crate::omp_bin::direct_launch_diagnosis()
    );
    #[cfg(not(windows))]
    let omp_environment = format!("omp 版本：{}", crate::omp_env::version_probe_sync());
    export_to(
        &app_dir,
        cli_log_dir().as_deref(),
        &export_dir(app)?,
        since,
        &omp_environment,
    )
}

/// 导出的可测核心：目录与时间窗都由调用方给，便于用临时目录跑完整链路。
/// `omp_environment` 由调用方探测后传入（探测要起 omp 子进程，不进纯函数）。
fn export_to(
    app_dir: &Path,
    cli_dir: Option<&Path>,
    target_dir: &Path,
    since: SystemTime,
    omp_environment: &str,
) -> Result<ExportResult, String> {
    let (app_files, app_dropped) = within_budget(recent_files(app_dir, since), MAX_APP_BYTES);
    let (cli_files, cli_dropped) = within_budget(
        cli_dir
            .map(|dir| recent_files(dir, since))
            .unwrap_or_default(),
        MAX_CLI_BYTES,
    );
    if app_files.is_empty() && cli_files.is_empty() {
        return Err(format!("近 {LOOKBACK_DAYS} 天没有可导出的日志"));
    }

    std::fs::create_dir_all(target_dir).map_err(|error| format!("创建导出目录失败：{error}"))?;
    let zip_path = target_dir.join(format!(
        "ompdesktop-logs-{}.zip",
        chrono::Local::now().format("%Y%m%d-%H%M%S")
    ));
    let detected_builds = detected_app_builds(&app_files);
    let about = about_text(
        app_dir,
        cli_dir,
        app_files.len() + cli_files.len(),
        app_dropped + cli_dropped,
        omp_environment,
        &detected_builds,
    );
    let (files, bytes) = write_bundle(&zip_path, &app_files, &cli_files, &about)?;
    log::info!(
        "日志导出完成：{}（{files} 个文件，{bytes} 字节）",
        zip_path.display()
    );
    Ok(ExportResult {
        ok: true,
        path: zip_path.to_string_lossy().into_owned(),
        files,
        error: String::new(),
    })
}

/// 导出目录：优先系统「下载」目录（用户找得到），拿不到再退回应用数据目录。
fn export_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    if let Ok(dir) = app.path().download_dir() {
        return Ok(dir);
    }
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("log-exports"))
        .map_err(|error| format!("无法定位导出目录：{error}"))
}

/// omp CLI 日志目录（`~/.omp/logs`），与 skill_security 的探测口径一致。
fn cli_log_dir() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    Some(Path::new(&home).join(".omp").join("logs"))
}

/// 目录内 `since` 之后修改过的 `*.log`，按 mtime 升序（最旧在前）。
///
/// 时钟回拨（mtime 在未来）同样算「最近」，与 `logging::is_expired` 同口径：
/// 宁多收一份，也不要因为系统时间异常把日志整体漏掉。
fn recent_files(dir: &Path, since: SystemTime) -> Vec<(PathBuf, u64)> {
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
            let mtime = meta.modified().ok()?;
            if mtime < since {
                return None;
            }
            Some((path, mtime, meta.len()))
        })
        .collect();
    files.sort_by_key(|(_, mtime, _)| *mtime);
    files
        .into_iter()
        .map(|(path, _, size)| (path, size))
        .collect()
}

/// 容量预算：从最新往前收，收不下的跳过并继续收更旧的；
/// 单个文件本身就超预算时也丢弃 —— 让一个巨无霸挤掉其余全部日志没有意义。
/// 返回（保留清单，丢弃数）。
fn within_budget(files: Vec<(PathBuf, u64)>, budget: u64) -> (Vec<(PathBuf, u64)>, usize) {
    let mut kept: Vec<(PathBuf, u64)> = Vec::new();
    let mut total = 0u64;
    let mut dropped = 0usize;
    for (path, size) in files.into_iter().rev() {
        if total.saturating_add(size) > budget {
            dropped += 1;
            continue;
        }
        total += size;
        kept.push((path, size));
    }
    kept.reverse();
    (kept, dropped)
}

/// 打包：`logs/` 应用日志、`omp-logs/` CLI 日志、`about.txt`。
///
/// 单个日志读失败（Windows 下文件可能被占用）只跳过并记日志，
/// 不因为一份日志读不到就让整次导出失败。
fn write_bundle(
    zip_path: &Path,
    app_files: &[(PathBuf, u64)],
    cli_files: &[(PathBuf, u64)],
    about: &str,
) -> Result<(usize, u64), String> {
    let file = File::create(zip_path).map_err(|error| format!("创建压缩包失败：{error}"))?;
    let mut zip = ZipWriter::new(file);
    // zip 的默认时间戳是 1980（未开 time 特性）：解压出来满屏 1980 年反而干扰排障，
    // 统一写成导出时刻。用 chrono 构造，不为此多开一个依赖特性。
    let now = chrono::Local::now();
    use chrono::{Datelike, Timelike};
    let stamp = zip::DateTime::from_date_and_time(
        now.year().clamp(1980, 2107) as u16,
        now.month() as u8,
        now.day() as u8,
        now.hour() as u8,
        now.minute() as u8,
        now.second() as u8,
    )
    .unwrap_or_default();
    let options = SimpleFileOptions::default().last_modified_time(stamp);
    let mut count = 0usize;
    for (prefix, files) in [("logs", app_files), ("omp-logs", cli_files)] {
        for (path, _) in files {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let mut bytes = Vec::new();
            match File::open(path).and_then(|mut file| file.read_to_end(&mut bytes)) {
                Ok(_) => {}
                Err(error) => {
                    log::warn!("导出日志时跳过 {}：{error}", path.display());
                    continue;
                }
            }
            let text = scrub(&String::from_utf8_lossy(&bytes));
            zip.start_file(format!("{prefix}/{name}"), options)
                .map_err(|error| format!("写入压缩包失败：{error}"))?;
            zip.write_all(text.as_bytes())
                .map_err(|error| format!("写入压缩包失败：{error}"))?;
            count += 1;
        }
    }
    zip.start_file("about.txt", options)
        .map_err(|error| format!("写入压缩包失败：{error}"))?;
    zip.write_all(about.as_bytes())
        .map_err(|error| format!("写入压缩包失败：{error}"))?;
    let file = zip
        .finish()
        .map_err(|error| format!("完成压缩包失败：{error}"))?;
    let bytes = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    Ok((count, bytes))
}

/// 从纳入包内的应用日志逐行提取版本与构建标识，按文件汇总。
fn detected_app_builds(
    app_files: &[(PathBuf, u64)],
) -> BTreeMap<String, BTreeSet<(String, String)>> {
    let mut builds = BTreeMap::new();
    for (path, _) in app_files {
        let Ok(bytes) = std::fs::read(path) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        for line in text.lines() {
            if let Some((version, build)) = log_version_builds(line) {
                builds
                    .entry(
                        path.file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                    )
                    .or_insert_with(BTreeSet::new)
                    .insert((version, build));
            }
        }
    }
    builds
}

/// 每行只接受行首元数据区中的版本/构建；正文里的同形标记不算。
fn log_version_builds(line: &str) -> Option<(String, String)> {
    let mut rest = line.strip_prefix('[')?;
    rest = rest.split_once("][")?.1;
    if let Some(after_pid) = rest.strip_prefix("pid:") {
        rest = after_pid.split_once(']')?.1.strip_prefix('[')?;
    }
    let version = rest.strip_prefix("v:")?;
    let (version, rest) = version.split_once("][b:")?;
    let (build, _) = rest.split_once(']')?;
    if version.is_empty()
        || build.is_empty()
        || [version, build]
            .iter()
            .any(|value| value.chars().any(char::is_control))
    {
        return None;
    }
    Some((version.to_string(), build.to_string()))
}

/// 包内说明：用户把 zip 发出去时，接收方不用再问「什么版本、哪个目录」。
fn about_text(
    app_dir: &Path,
    cli_dir: Option<&Path>,
    included: usize,
    dropped: usize,
    omp_environment: &str,
    detected_builds: &BTreeMap<String, BTreeSet<(String, String)>>,
) -> String {
    let mut text = String::from("OMP Desktop 日志导出\n");
    text.push_str(&format!(
        "导出时间：{}\n",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S %:z")
    ));
    text.push_str(&format!(
        "导出时应用版本：{}（构建 {}）\n",
        crate::logging::app_version(),
        crate::logging::app_build_id()
    ));
    text.push_str("日志文件检测版本/构建：\n");
    if detected_builds.is_empty() {
        text.push_str("  未检测到带版本/构建标记的应用日志\n");
    } else {
        for (file, builds) in detected_builds {
            let builds: Vec<String> = builds
                .iter()
                .map(|(version, build)| format!("[v:{version}][b:{build}]"))
                .collect();
            text.push_str(&format!("  {}：{}\n", file, builds.join(", ")));
        }
    }
    text.push_str(&format!(
        "运行环境：{} {}\n",
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
    text.push_str(&format!("时间窗：最近 {LOOKBACK_DAYS} 天\n"));
    text.push_str(&format!("应用日志目录：{}\n", app_dir.display()));
    if let Some(dir) = cli_dir {
        text.push_str(&format!("omp CLI 日志目录：{}\n", dir.display()));
    }
    // omp 环境事实（版本 + 启动路径判定）：2026-10-29「命令行太长」事故定位时
    // 最需要又最缺的一块——用户机器为什么走 cmd /C 回落、omp 什么版本，
    // 当时都要来回问。现在导出即带。
    if !omp_environment.is_empty() {
        text.push_str(&format!("{omp_environment}\n"));
    }
    text.push_str(&format!("纳入文件：{included} 个\n"));
    if dropped > 0 {
        text.push_str(&format!("因容量上限未纳入：{dropped} 个（更旧的日志）\n"));
    }
    text.push_str(
        "\n目录结构：\n  logs/      应用日志（OMP Desktop）\n  omp-logs/  omp CLI 日志\n  about.txt  本文件\n",
    );
    text.push_str(&format!(
        "\n所有文本已脱敏：凭据、URL userinfo、邮箱、IP 与主机名以 {MASK} 代替。\n"
    ));
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("ompdesktop-exporttest-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path, age_secs: u64, payload: &[u8]) {
        fs::write(path, payload).unwrap();
        let mtime = SystemTime::now() - Duration::from_secs(age_secs);
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(mtime))
            .unwrap();
    }

    #[test]
    fn 只收时间窗内的日志文件() {
        let dir = temp_dir("window");
        touch(&dir.join("recent.log"), 60, b"new");
        touch(&dir.join("old.log"), LOOKBACK_DAYS * 86_400 + 60, b"old");
        // 非 .log 文件不碰
        touch(&dir.join("notes.txt"), 60, b"x");

        let since = SystemTime::now() - Duration::from_secs(LOOKBACK_DAYS * 86_400);
        let files = recent_files(&dir, since);
        let names: Vec<String> = files
            .iter()
            .map(|(path, _)| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["recent.log".to_string()]);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn diagnostics_lines_cover_window_cap_and_scrubbing() {
        let dir = temp_dir("diagnostics-lines");
        let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let old = (chrono::Local::now() - chrono::Duration::hours(25)).format("%Y-%m-%d %H:%M:%S%.3f");
        let mut text = format!("[{old}][pid:1][v:1][b:x][ERROR] old\n");
        for index in 0..510 {
            text.push_str(&format!("[{now}][pid:1][v:1][b:x][WARN] line {index} Bearer sk-abcdefghijklmnop\n"));
        }
        text.push_str(&format!("[{now}][pid:1][v:1][b:x][INFO] ignored\n"));
        fs::write(dir.join("app-error.log"), text).unwrap();
        touch(&dir.join("other.log"), 0, b"[2026-12-14 00:00:00.000][ERROR] other\n");
        let (entries, truncated) = diagnostic_log_entries(&dir, DIAGNOSTICS_LOOKBACK_SECS, DIAGNOSTICS_MAX_LOG_ENTRIES).unwrap();
        assert_eq!(entries.len(), DIAGNOSTICS_MAX_LOG_ENTRIES);
        assert!(truncated);
        assert_eq!(entries.last().unwrap().text, "511: [".to_string() + &format!("{now}][pid:1][v:1][b:x][WARN] line 509 {MASK}"));
        assert!(!entries.iter().any(|entry| entry.text.contains("sk-abcdefghijklmnop")));
        assert!(!entries.iter().any(|entry| entry.text.contains(" old")));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn diagnostics_zip_respects_hard_limit_and_removes_partial_file() {
        let dir = temp_dir("diagnostics-limit");
        let path = dir.join("too-big.zip");
        let mut payload = Vec::with_capacity(DIAGNOSTICS_MAX_ZIP_BYTES as usize * 2);
        let mut state = 0x9e3779b97f4a7c15u64;
        for _ in 0..payload.capacity() {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            payload.push(state as u8);
        }
        let payload: String = payload.into_iter().map(|byte| char::from(33 + byte % 90)).collect();
        let error = write_diagnostics_zip(&path, &[("large.txt", payload)]).unwrap_err();
        assert!(error.contains("10MiB"), "{error}");
        assert!(!path.exists(), "失败不得留下半成品");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cancelled_logs_stay_excluded_after_recollection_renumbers_ids() {
        let entry = |id: usize, source: &str, timestamp: &str, level: &str, text: &str| DiagnosticsLogEntry {
            id,
            timestamp: timestamp.into(),
            level: level.into(),
            source: source.into(),
            text: text.into(),
        };
        let preview = DiagnosticsPreview {
            version: "1".into(), build_id: "b".into(), platform: "test".into(),
            events_summary: json!({}), health: json!({}), since: "recent".into(), truncated: false,
            logs: vec![
                entry(0, "app.log", "2026-12-14 08:00:00.000", "ERROR", "12: Bearer sk-abcdefghijklmnop"),
                entry(1, "app.log", "2026-12-14 08:00:01.000", "WARN", "13: keep me"),
            ],
        };
        // 重新采集：窗口内多了更早的日志，下标整体后移，文件也已轮转（source 变了）
        let recollected = vec![
            entry(0, "app-1.log", "2026-12-14 07:59:00.000", "WARN", "9: earlier"),
            entry(1, "app-1.log", "2026-12-14 08:00:00.000", "ERROR", "12: Bearer sk-abcdefghijklmnop"),
            entry(2, "app-1.log", "2026-12-14 08:00:01.000", "WARN", "13: keep me"),
        ];
        let excluded = cancelled_log_identities(&preview, &[0]);
        assert_eq!(selected_log_ids(&recollected, &excluded), BTreeSet::from([0, 2]));
        // 按下标过滤的旧实现会得到 [1, 2]：被取消的敏感日志照样进包
        let by_preview_index: BTreeSet<usize> = (0..3).filter(|id| *id != 0).collect();
        assert_ne!(by_preview_index, selected_log_ids(&recollected, &excluded));
    }

    #[test]
    fn diagnostics_bundle_contains_summary_health_and_only_selected_logs() {
        let dir = temp_dir("diagnostics-bundle");
        let snapshot = json!({ "configured": true, "enabled": true, "pending": 1, "urgentPending": 0,
            "installationId": "do-not-export", "lastError": "Authorization: Bearer sk-abcdefghijklmnop",
            "events": [{ "name": "app_error", "installationId": "secret", "occurredAt": 1, "properties": { "host": "example.com" } }],
            "health": { "send_failed": 1 } });
        let (summary, health) = diagnostics_parts(&snapshot);
        assert_eq!(summary["events"]["app_error"], 1);
        assert!(summary.to_string().find("secret").is_none());
        assert!(health["send_failed"] == 1);
        let preview = DiagnosticsPreview { version: "1".into(), build_id: "b".into(), platform: "test".into(),
            events_summary: summary, health, since: "recent".into(), truncated: false,
            logs: vec![DiagnosticsLogEntry { id: 0, timestamp: "now".into(), level: "ERROR".into(), source: "app.log".into(), text: "Bearer sk-abcdefghijklmnop".into() },
                DiagnosticsLogEntry { id: 1, timestamp: "now".into(), level: "WARN".into(), source: "app.log".into(), text: "keep".into() }] };
        let path = dir.join("bundle.zip");
        assert_eq!(write_diagnostics_bundle(&path, &preview, BTreeSet::from([1]), &json!({})).unwrap(), 3);
        assert!(fs::metadata(&path).unwrap().len() <= DIAGNOSTICS_MAX_ZIP_BYTES);
        let mut archive = zip::ZipArchive::new(File::open(&path).unwrap()).unwrap();
        let mut logs = String::new();
        archive.by_name("logs.txt").unwrap().read_to_string(&mut logs).unwrap();
        assert!(logs.contains("keep"));
        assert!(!logs.contains("Bearer"));
        let mut diagnostics = String::new();
        archive.by_name("diagnostics.json").unwrap().read_to_string(&mut diagnostics).unwrap();
        assert!(!diagnostics.contains("secret"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 超预算从最旧开始丢弃() {
        let files = vec![
            (PathBuf::from("old.log"), 600u64),
            (PathBuf::from("mid.log"), 300),
            (PathBuf::from("new.log"), 100),
        ];
        let (kept, dropped) = within_budget(files, 400);
        assert_eq!(dropped, 1);
        let names: Vec<String> = kept
            .iter()
            .map(|(path, _)| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        // 保留顺序仍是「旧 → 新」，只是最旧那份让位
        assert_eq!(names, vec!["mid.log".to_string(), "new.log".to_string()]);
    }

    #[test]
    fn 单个文件超预算也丢弃() {
        let files = vec![(PathBuf::from("huge.log"), 10_000u64)];
        let (kept, dropped) = within_budget(files, 1024);
        assert!(kept.is_empty());
        assert_eq!(dropped, 1);
    }

    /// 真实数据冒烟：拿本机 `~/.omp/logs` 实跑一遍收集 + 打包。
    /// 假数据证明不了真实目录里的文件名、编码与并发写入这条路走得通，
    /// 而 CLI 日志一天数百个小文件正是最容易出岔子的形态。CI 无数据，默认忽略。
    #[test]
    #[ignore = "读真实 ~/.omp/logs，CI 上无数据"]
    fn real_cli_logs_bundle() {
        let dir = cli_log_dir().expect("本机应有 ~/.omp/logs");
        let since = SystemTime::now() - Duration::from_secs(LOOKBACK_DAYS * 86_400);
        let (files, _dropped) = within_budget(recent_files(&dir, since), MAX_CLI_BYTES);
        assert!(
            !files.is_empty(),
            "近 {LOOKBACK_DAYS} 天应有 CLI 日志：{}",
            dir.display()
        );
        println!("真实 CLI 日志 {} 个文件", files.len());
        let out = temp_dir("real");
        let zip_path = out.join("real.zip");
        let (count, bytes) =
            write_bundle(&zip_path, &[], &files, "about").expect("真实日志应能打包");
        println!("入包 {count} 个，zip {bytes} 字节");
        assert_eq!(count, files.len(), "预算内的文件应全部入包");
        assert!(bytes > 0);
        let archive = zip::ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        assert_eq!(archive.len(), files.len() + 1, "应含 about.txt");
        fs::remove_dir_all(&out).ok();
    }

    /// 真实数据端到端：应用日志目录（实测 10MB+）与 CLI 日志目录一起走完整导出。
    /// 与 real_cli_logs_bundle 的区别是它也覆盖应用日志侧 —— 那才是
    /// `export_impl` 实际取的两个目录，且能验证 scrub 在真实日志上不炸。
    #[test]
    #[ignore = "读真实日志目录，CI 上无数据"]
    fn real_app_and_cli_logs_export() {
        let local = std::env::var_os("LOCALAPPDATA").expect("Windows 应有 LOCALAPPDATA");
        let app_dir = Path::new(&local)
            .join("com.argustang.ompdesktop")
            .join("logs");
        assert!(
            app_dir.is_dir(),
            "应用日志目录不存在：{}",
            app_dir.display()
        );
        let cli_dir = cli_log_dir().expect("本机应有 ~/.omp/logs");
        let out = temp_dir("real-e2e");
        let since = SystemTime::now() - Duration::from_secs(LOOKBACK_DAYS * 86_400);
        let result =
            export_to(&app_dir, Some(&cli_dir), &out, since, "omp 版本：test").expect("导出应成功");
        println!("导出 {} 个文件 → {}", result.files, result.path);
        assert!(result.files > 0);
        let mut archive = zip::ZipArchive::new(File::open(&result.path).unwrap()).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|index| archive.by_index(index).unwrap().name().unwrap().to_string())
            .collect();
        assert!(
            names.iter().any(|name| name.starts_with("logs/")),
            "应含应用日志"
        );
        assert!(
            names.iter().any(|name| name.starts_with("omp-logs/")),
            "应含 CLI 日志"
        );
        assert!(names.iter().any(|name| name == "about.txt"));
        fs::remove_dir_all(&out).ok();
    }

    /// 端到端：应用日志目录 + CLI 日志目录 → zip 落盘并可解压。
    /// 这条覆盖 export_to 的分组装配（前缀、about、时间窗过滤），
    /// 上面几个用例只覆盖各自的纯函数。
    #[test]
    fn 完整导出链路产出可解压的压缩包() {
        let root = temp_dir("e2e");
        let app_dir = root.join("app-logs");
        let cli_dir = root.join("cli-logs");
        let out_dir = root.join("out");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&cli_dir).unwrap();
        touch(
            &app_dir.join("app.log"),
            60,
            b"[2026-12-03 10:00:00.000][v:1.0.0][b:build-old] app body\n",
        );
        touch(&cli_dir.join("omp.log"), 60, b"cli body\n");
        // 时间窗外的文件不该进来
        touch(
            &app_dir.join("ancient.log"),
            LOOKBACK_DAYS * 86_400 + 600,
            b"old\n",
        );

        let since = SystemTime::now() - Duration::from_secs(LOOKBACK_DAYS * 86_400);
        let result = export_to(&app_dir, Some(&cli_dir), &out_dir, since, "omp 版本：test")
            .expect("导出应成功");
        assert!(result.ok);
        assert_eq!(result.files, 2, "只应有 app.log 与 omp.log");
        assert!(result.path.ends_with(".zip"));
        assert!(Path::new(&result.path).is_file());

        let mut archive = zip::ZipArchive::new(File::open(&result.path).unwrap()).unwrap();
        assert!(archive.by_name("logs/app.log").is_ok());
        assert!(archive.by_name("omp-logs/omp.log").is_ok());
        assert!(
            archive.by_name("logs/ancient.log").is_err(),
            "时间窗外不应入包"
        );
        let mut about = String::new();
        archive
            .by_name("about.txt")
            .unwrap()
            .read_to_string(&mut about)
            .unwrap();
        assert!(about.contains("纳入文件：2 个"), "{about}");
        assert!(
            about.contains("app.log：[v:1.0.0][b:build-old]"),
            "about.txt 应逐文件列出检测到的版本与构建：{about}"
        );
        assert!(
            about.contains("omp 版本：test"),
            "about.txt 应含 omp 环境段（2026-10-29 事故复盘补的采集）：{about}"
        );

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 导出版本索引逐文件聚合且忽略非法标记() {
        let dir = temp_dir("versions");
        let app = dir.join("app.log");
        let rotated = dir.join("app-rotated.log");
        let plain = dir.join("plain.log");
        fs::write(
            &app,
            "[2026-12-03 10:00:00.000][pid:1][v:1.0.0][b:aaa] first\n[v:2.0.0][b:bbb] second\n[2026-12-03 10:00:00.000][v:2.0.0][b:bbb] duplicate\n[v:3.0.0] missing build\n[v:][b:bad] empty version\n[v:4.0.0] [b:split] split markers\n[frontend] message [v:3.0.0][b:ccc]\n",
        )
        .unwrap();
        fs::write(&rotated, "[2026-12-03 10:00:00.000][v:2.0.0][b:bbb] old\n").unwrap();
        fs::write(&plain, "legacy log\n").unwrap();

        let builds =
            detected_app_builds(&[(app.clone(), 1), (rotated.clone(), 1), (plain.clone(), 1)]);
        assert_eq!(builds.len(), 2, "{builds:?}");
        assert_eq!(
            builds["app.log"],
            BTreeSet::from([
                ("1.0.0".to_string(), "aaa".to_string()),
                ("2.0.0".to_string(), "bbb".to_string()),
            ])
        );
        assert_eq!(builds["app-rotated.log"].len(), 1);

        let about = about_text(&dir, None, 3, 0, "", &builds);
        assert!(
            about.contains("app-rotated.log：[v:2.0.0][b:bbb]"),
            "{about}"
        );
        assert!(
            about.contains("[v:1.0.0][b:aaa], [v:2.0.0][b:bbb]"),
            "{about}"
        );
        assert!(!about.contains("plain.log"), "无标记文件不应伪造版本");
        fs::remove_dir_all(&dir).ok();
    }

    /// 两个目录都空（或都超时间窗）时必须明确报错，不能产出一个只有 about.txt 的空包。
    #[test]
    fn 无日志时明确报错且不落盘() {
        let root = temp_dir("empty");
        let out_dir = root.join("out");
        let since = SystemTime::now() - Duration::from_secs(LOOKBACK_DAYS * 86_400);
        let error =
            export_to(&root.join("missing"), None, &out_dir, since, "").expect_err("应报错");
        assert!(error.contains("没有可导出的日志"), "{error}");
        assert!(!out_dir.exists(), "失败时不应留下目录或半成品");
        fs::remove_dir_all(&root).ok();
    }

    /// 打包往返：目录结构、脱敏、about.txt 三项都要成立。
    #[test]
    fn 打包结构正确且内容已脱敏() {
        let dir = temp_dir("bundle");
        let app_file = dir.join("app.log");
        let cli_file = dir.join("omp.2026-10-21.1.log");
        fs::write(&app_file, "INFO 启动\n").unwrap();
        fs::write(&cli_file, "Authorization: Bearer sk-abcdefghijklmnop\n").unwrap();
        let zip_path = dir.join("out.zip");

        let app_files = vec![(app_file, 18u64)];
        let cli_files = vec![(cli_file, 42u64)];
        let (count, bytes) =
            write_bundle(&zip_path, &app_files, &cli_files, "about-body").expect("打包应成功");
        assert_eq!(count, 2);
        assert!(bytes > 0);

        let mut archive = zip::ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|index| archive.by_index(index).unwrap().name().unwrap().to_string())
            .collect();
        assert_eq!(
            names,
            vec![
                "logs/app.log".to_string(),
                "omp-logs/omp.2026-10-21.1.log".to_string(),
                "about.txt".to_string(),
            ]
        );

        let mut cli_text = String::new();
        archive
            .by_name("omp-logs/omp.2026-10-21.1.log")
            .unwrap()
            .read_to_string(&mut cli_text)
            .unwrap();
        assert!(!cli_text.contains("sk-abcdefghijklmnop"), "{cli_text}");
        assert!(cli_text.contains(MASK), "{cli_text}");

        let mut about = String::new();
        archive
            .by_name("about.txt")
            .unwrap()
            .read_to_string(&mut about)
            .unwrap();
        assert!(about.contains("about-body"));

        fs::remove_dir_all(&dir).ok();
    }
}
