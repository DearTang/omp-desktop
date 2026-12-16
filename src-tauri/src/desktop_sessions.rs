//! 桌面端会话白名单：侧栏只显示**桌面端自己启动/打开过**的会话。
//!
//! omp 会话文件里没有任何「客户端来源」字段（会话头只有 id/cwd/timestamp/
//! parentSession），裸 `omp` CLI、其他直接调 `cli.js` 的工具与桌面端写盘形态
//! 完全一致。来源只能由桌面端自己记账，落盘到
//! `~/.omp/agent/.ompdesktop/desktop-sessions.json`：
//! `{ version, baselineAt, files: [归一化绝对路径] }`。
//!
//! 记账有两条路径：
//! - 一次性基线（[`enable`]）：首次启用或版本升级重建时，把当时可见的**全部**
//!   会话纳管为历史。不按创建时间、不读启动日志判定来源：日志只保留最近几天，
//!   用时间推断会把日志覆盖期内由 CLI 创建的会话误判成外部会话，用户侧栏整段消失。
//! - 运行期：[`mark`] 由前端拿到 RPC 状态里的 `sessionFile` 时调用，桌面端每新开
//!   或打开一个会话就追加一条（未落盘的运行中会话由 `enable` 的 `running` 兜底）。
//!
//! 版本号变更表示基线口径变了：旧白名单在下次 [`enable`] 时全量重建，
//! 用户的历史会话因此自动回来，不需要手工删文件。
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use chrono::Local;
use serde::{Deserialize, Serialize};

use crate::file_storage::atomic_write;
use crate::lock_util::lock;
use crate::sessions::SessionMeta;

const VERSION: u32 = 2;

/// 设置页展示用：基线时间（毫秒，0 = 尚未建立）与已纳管条数。
#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Debug)]
pub struct DesktopSessionsState {
    #[serde(rename = "baselineAt", default)]
    pub baseline_at: f64,
    #[serde(default)]
    pub count: usize,
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct DesktopSessionsFile {
    #[serde(default)]
    version: u32,
    #[serde(rename = "baselineAt", default)]
    baseline_at: f64,
    #[serde(default)]
    files: Vec<String>,
}

/// 运行期记账可能与会话启动并发，基线回填也与记账撞车：
/// 读-改-写必须串行，否则后写的一方会吞掉另一方的条目。
static WRITE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

fn whitelist_path() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(
        home.join(".omp")
            .join("agent")
            .join(".ompdesktop")
            .join("desktop-sessions.json"),
    )
}

fn read_at(path: &Path) -> DesktopSessionsFile {
    let Ok(text) = fs::read_to_string(path) else {
        return DesktopSessionsFile::default();
    };
    serde_json::from_str::<DesktopSessionsFile>(&text).unwrap_or_default()
}

fn write_at(path: &Path, file: &DesktopSessionsFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建会话白名单目录失败：{e}"))?;
    }
    let text = serde_json::to_string(file).map_err(|e| format!("序列化会话白名单失败：{e}"))?;
    // 原子替换：读侧（annotate）无锁，非原子写会让它偶发读到半截 JSON 而丢掉整份标记
    atomic_write(path, text.as_bytes()).map_err(|e| format!("写入会话白名单失败：{e}"))
}

fn read() -> DesktopSessionsFile {
    whitelist_path()
        .map(|path| read_at(&path))
        .unwrap_or_default()
}

/// 基线是否需要重建（首次启用 / 白名单版本升级）。
///
/// 调用方据此决定要不要扫描会话目录：幂等路径只读一次 JSON，不读上千个会话头。
pub fn needs_rebuild() -> bool {
    let file = read();
    !(file.baseline_at > 0.0 && file.version == VERSION)
}

/// 路径归一化：去掉 Windows verbatim 前缀、统一正斜杠、去尾斜杠、Windows 下忽略大小写。
///
/// 会话清单里的 `file` 可能带 `\\?\`（Rust 侧 `fs::canonicalize` 风格），
/// 白名单里不带；不归一化的话两边永远匹配不上。
pub fn normalize_path(value: &str) -> String {
    let trimmed = value.trim();
    let stripped = trimmed
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!("//{rest}"))
        .unwrap_or_else(|| trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed).to_string());
    let mut out = stripped.replace('\\', "/");
    while out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    if cfg!(target_os = "windows") {
        out.make_ascii_lowercase();
    }
    out
}

/// 给会话清单打 `owned` 标记（与 `sessions.rs` 的扫描出口同批调用）。
pub fn annotate(sessions: &mut [SessionMeta]) {
    let file = read();
    let owned: HashSet<String> = file
        .files
        .into_iter()
        .map(|path| normalize_path(&path))
        .collect();
    for session in sessions {
        session.owned = owned.contains(&normalize_path(&session.file));
    }
}

pub fn state() -> DesktopSessionsState {
    let file = read();
    DesktopSessionsState {
        baseline_at: file.baseline_at,
        count: file.files.len(),
    }
}

/// 运行期记账：幂等追加。只写归一化路径，标注时直接查表。
pub fn mark(files: &[String]) -> Result<DesktopSessionsState, String> {
    let path = whitelist_path().ok_or("无法定位用户主目录")?;
    mark_at(&path, files)
}

fn mark_at(path: &Path, files: &[String]) -> Result<DesktopSessionsState, String> {
    let _guard = lock(&WRITE_LOCK);
    let mut file = read_at(path);
    // 版本升级由 enable 全量重建负责：这里既不改 version 也不清空 files。
    // 运行期记账可能先于基线任务被 RPC 状态触发，抢先升级会让旧白名单
    // 永远错过重建（enable 看到 version 已是新值就幂等返回）。
    let mut seen: HashSet<String> = file
        .files
        .iter()
        .map(|value| normalize_path(value))
        .collect();
    let mut changed = false;
    for raw in files {
        let normalized = normalize_path(raw);
        if normalized.is_empty() || !seen.insert(normalized.clone()) {
            continue;
        }
        file.files.push(normalized);
        changed = true;
    }
    if changed {
        write_at(path, &file)?;
    }
    Ok(DesktopSessionsState {
        baseline_at: file.baseline_at,
        count: file.files.len(),
    })
}

/// 一次性基线：首次启用或版本升级时把当前可见会话全部纳管。
///
/// 已是当前版本时幂等返回。`sessions` 是当前可见会话全量；`running` 是此刻
/// 打开着的会话文件（可能还没写进会话目录，重建时一并纳管）。
pub fn enable(
    sessions: &[SessionMeta],
    running: &[String],
) -> Result<DesktopSessionsState, String> {
    let path = whitelist_path().ok_or("无法定位用户主目录")?;
    enable_at(&path, sessions, running)
}

fn enable_at(
    path: &Path,
    sessions: &[SessionMeta],
    running: &[String],
) -> Result<DesktopSessionsState, String> {
    let _guard = lock(&WRITE_LOCK);
    let mut file = read_at(path);
    if file.baseline_at > 0.0 && file.version == VERSION {
        return Ok(DesktopSessionsState {
            baseline_at: file.baseline_at,
            count: file.files.len(),
        });
    }

    // 一律纳管：历史会话的来源无法可靠证明，宁可多显示，也不丢用户历史。
    let mut files: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for session in sessions {
        let normalized = normalize_path(&session.file);
        if !normalized.is_empty() && seen.insert(normalized.clone()) {
            files.push(normalized);
        }
    }
    for raw in running {
        let normalized = normalize_path(raw);
        if !normalized.is_empty() && seen.insert(normalized.clone()) {
            files.push(normalized);
        }
    }

    file.version = VERSION;
    file.baseline_at = Local::now().timestamp_millis() as f64;
    file.files = files;
    write_at(path, &file)?;
    Ok(DesktopSessionsState {
        baseline_at: file.baseline_at,
        count: file.files.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(file: &str) -> SessionMeta {
        SessionMeta {
            id: "id".into(),
            title: "t".into(),
            cwd: "f:/p".into(),
            file: file.into(),
            timestamp: "2026-11-28T02:33:32.686Z".into(),
            modified: 0.0,
            size: 0,
            model: String::new(),
            parent_session: String::new(),
            owned: false,
            lean: false,
        }
    }

    /// 临时白名单路径：每个测试独立目录，避免并行互相覆盖。
    fn fixture(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-desktop-sessions-{name}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建临时目录");
        dir.join("desktop-sessions.json")
    }

    #[test]
    fn normalize_strips_verbatim_and_separators() {
        assert_eq!(
            normalize_path(r"\\?\C:\Users\x\.omp\a.jsonl"),
            "c:/users/x/.omp/a.jsonl"
        );
        assert_eq!(
            normalize_path("C:\\Users\\X\\.omp\\a.jsonl"),
            "c:/users/x/.omp/a.jsonl"
        );
        assert_eq!(normalize_path("C:/Users/x/.omp/"), "c:/users/x/.omp");
    }

    #[test]
    fn enable_keeps_every_session() {
        let path = fixture("all");
        let sessions = vec![
            session("f:/p/a.jsonl"),
            session("F:/p/a.jsonl"),
            session("f:/p/b.jsonl"),
        ];
        let state = enable_at(&path, &sessions, &["f:/p/c.jsonl".to_string()]).unwrap();
        assert_eq!(state.count, 3);
        let file = read_at(&path);
        assert_eq!(file.version, VERSION);
        assert!(file.baseline_at > 0.0);
        assert!(file.files.contains(&"f:/p/a.jsonl".to_string()));
        assert!(file.files.contains(&"f:/p/b.jsonl".to_string()));
        assert!(file.files.contains(&"f:/p/c.jsonl".to_string()));
    }

    #[test]
    fn enable_rebuilds_legacy_whitelist() {
        let path = fixture("legacy");
        write_at(
            &path,
            &DesktopSessionsFile {
                version: 1,
                baseline_at: 1.0,
                files: vec!["f:/p/old.jsonl".into()],
            },
        )
        .unwrap();
        let sessions = vec![session("f:/p/a.jsonl"), session("f:/p/b.jsonl")];
        let state = enable_at(&path, &sessions, &[]).unwrap();
        let file = read_at(&path);
        assert_eq!(file.version, VERSION);
        assert!(file.baseline_at > 1.0);
        assert_eq!(state.count, 2);
        assert!(!file.files.contains(&"f:/p/old.jsonl".to_string()));
    }

    #[test]
    fn mark_does_not_drop_or_upgrade_legacy_whitelist() {
        let path = fixture("mark-legacy");
        write_at(
            &path,
            &DesktopSessionsFile {
                version: 1,
                baseline_at: 7.0,
                files: vec!["f:/p/old.jsonl".into()],
            },
        )
        .unwrap();
        let state = mark_at(&path, &["f:/p/new.jsonl".to_string()]).unwrap();
        let file = read_at(&path);
        assert_eq!(state.count, 2);
        assert_eq!(
            file.version, 1,
            "版本升级留给 enable，否则旧白名单不会被重建"
        );
        assert_eq!(file.baseline_at, 7.0);
        assert!(file.files.contains(&"f:/p/old.jsonl".to_string()));
        assert!(file.files.contains(&"f:/p/new.jsonl".to_string()));
    }
}
