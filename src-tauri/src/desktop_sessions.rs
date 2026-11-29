//! 桌面端会话白名单：侧栏只显示**桌面端自己启动/打开过**的会话。
//!
//! omp 会话文件里没有任何「客户端来源」字段（会话头只有 id/cwd/timestamp/
//! parentSession），裸 `omp` CLI、其他直接调 `cli.js` 的工具与桌面端写盘形态
//! 完全一致。来源只能由桌面端自己记账，落盘到
//! `~/.omp/agent/.ompdesktop/desktop-sessions.json`：
//! `{ version, baselineAt, files: [归一化绝对路径] }`。
//!
//! 记账有两条路径：
//! - 运行期：前端拿到 RPC 状态里的 `sessionFile` 就调 `mark`（精确，进程自己报的）；
//! - 一次性基线（[`enable`]）：首次开启时回填历史，避免侧栏整片清空：
//!   1. 会话创建时间早于 app.log 首条「会话启动」时间 → 纳管（日志不覆盖，无法证伪）；
//!   2. 与同 cwd 的「会话启动 tab=」日志行时间差 ≤ [`SPAWN_MATCH_SECS`]，且一条
//!      日志只消费一次 → 纳管（`--resume` 会 fork 新文件，创建时间等于 spawn 时刻）；
//!   3. 当前运行中的会话 → 纳管；
//!   4. 其余（日志覆盖期内、无 spawn 记录、也没在跑）= 外部客户端产生，不纳管。
//!
//! 基线写空日志时退化为「全部纳管」——宁可多显示，也不丢用户历史。
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use chrono::{Local, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};

use crate::file_storage::atomic_write;
use crate::lock_util::lock;
use crate::sessions::SessionMeta;

const VERSION: u32 = 1;
/// spawn 日志与会话文件创建时间的允许偏差。同一进程先写日志再起 omp 子进程，
/// 会话头落盘通常在 1 秒内；5 秒足够，又不会把相邻的外部会话误配进来。
const SPAWN_MATCH_SECS: f64 = 5.0;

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

fn read() -> DesktopSessionsFile {
    let Some(path) = whitelist_path() else {
        return DesktopSessionsFile::default();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return DesktopSessionsFile::default();
    };
    serde_json::from_str::<DesktopSessionsFile>(&text).unwrap_or_default()
}

fn write(file: &DesktopSessionsFile) -> Result<(), String> {
    let path = whitelist_path().ok_or("无法定位用户主目录")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建会话白名单目录失败：{e}"))?;
    }
    let text = serde_json::to_string(file).map_err(|e| format!("序列化会话白名单失败：{e}"))?;
    // 原子替换：读侧（annotate）无锁，非原子写会让它偶发读到半截 JSON 而丢掉整份标记
    atomic_write(&path, text.as_bytes()).map_err(|e| format!("写入会话白名单失败：{e}"))
}

/// 路径归一化：去掉 Windows verbatim 前缀、统一正斜杠、去尾斜杠、Windows 下忽略大小写。
///
/// 会话清单里的 `file` 可能带 `\\?\`（Rust 侧 `fs::canonicalize` 风格），
/// 日志与白名单里不带；不归一化的话两边永远匹配不上。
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
    let owned: HashSet<String> = file.files.into_iter().map(|path| normalize_path(&path)).collect();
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
    let _guard = lock(&WRITE_LOCK);
    let mut file = read();
    if file.version != VERSION {
        file = DesktopSessionsFile {
            version: VERSION,
            ..DesktopSessionsFile::default()
        };
    }
    let mut seen: HashSet<String> = file.files.iter().map(|path| normalize_path(path)).collect();
    let mut changed = false;
    for path in files {
        let normalized = normalize_path(path);
        if normalized.is_empty() || !seen.insert(normalized.clone()) {
            continue;
        }
        file.files.push(normalized);
        changed = true;
    }
    if changed {
        write(&file)?;
    }
    Ok(DesktopSessionsState {
        baseline_at: file.baseline_at,
        count: file.files.len(),
    })
}

/// 一次性基线。已有 baseline 时原样返回（幂等）。
///
/// `log_text` 是桌面端 app.log 全文（读不到就传空串 → 全部纳管）；
/// `sessions` 是当前可见会话全量；`running` 是此刻打开着的会话文件。
pub fn enable(
    log_text: &str,
    sessions: &[SessionMeta],
    running: &[String],
) -> Result<DesktopSessionsState, String> {
    let _guard = lock(&WRITE_LOCK);
    let mut file = read();
    if file.baseline_at > 0.0 {
        return Ok(DesktopSessionsState {
            baseline_at: file.baseline_at,
            count: file.files.len(),
        });
    }

    let spawns = parse_spawn_lines(log_text);
    let first_spawn = spawns.iter().map(|spawn| spawn.at).fold(f64::INFINITY, f64::min);
    let mut used = vec![false; spawns.len()];
    let running: HashSet<String> = running.iter().map(|path| normalize_path(path)).collect();

    let mut files: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for session in sessions {
        let normalized = normalize_path(&session.file);
        let mut keep = running.contains(&normalized) || seen.contains(&normalized);
        if !keep {
            match parse_session_epoch(&session.timestamp) {
                // 老于日志覆盖期：无法证明是外部会话，保留历史
                Some(created) if created < first_spawn - 1.0 => keep = true,
                Some(created) => {
                    keep = take_matching_spawn(&spawns, &mut used, created, &session.cwd).is_some();
                }
                // 创建时间解析不出来：宁可保留
                None => keep = true,
            }
        }
        if keep && seen.insert(normalized.clone()) {
            files.push(normalized);
        }
    }

    file.version = VERSION;
    file.baseline_at = chrono::Local::now().timestamp_millis() as f64;
    file.files = files;
    write(&file)?;
    Ok(DesktopSessionsState {
        baseline_at: file.baseline_at,
        count: file.files.len(),
    })
}

struct SpawnLine {
    at: f64,
    cwd: String,
}

/// 从桌面端日志里抽 `会话启动 tab=… cwd=… model=…` 行（本地时间）。
fn parse_spawn_lines(text: &str) -> Vec<SpawnLine> {
    let mut spawns = Vec::new();
    for line in text.lines() {
        if !line.contains("会话启动 tab=") {
            continue;
        }
        let Some(stamp) = line.strip_prefix('[').and_then(|rest| rest.split(']').next()) else {
            continue;
        };
        let Ok(naive) = NaiveDateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M:%S%.3f") else {
            continue;
        };
        let Some(at) = Local.from_local_datetime(&naive).single() else {
            continue;
        };
        let Some(rest) = line.split(" cwd=").nth(1) else {
            continue;
        };
        let cwd = rest.split(" model=").next().unwrap_or("").trim();
        if cwd.is_empty() {
            continue;
        }
        spawns.push(SpawnLine {
            at: at.timestamp_millis() as f64 / 1000.0,
            cwd: normalize_path(cwd),
        });
    }
    spawns
}

/// 会话创建时刻（epoch 秒）。
///
/// `SessionMeta.timestamp` 有两种形态：会话头里的 RFC3339（`…T02:33:32.686Z`），
/// 以及文件名的破折号形态（`…T02-33-32-686Z`）。后者必须手工拼回 RFC3339。
fn parse_session_epoch(value: &str) -> Option<f64> {
    let text = value.trim();
    if text.len() < 19 || !text.is_ascii() || text.as_bytes()[10] != b'T' {
        return None;
    }
    if text.contains(':') {
        return chrono::DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|dt| dt.timestamp_millis() as f64 / 1000.0);
    }
    let millis = if text.len() >= 23 && text.as_bytes()[19] == b'-' {
        &text[20..23]
    } else {
        "000"
    };
    let iso = format!(
        "{}-{}-{}T{}:{}:{}.{}Z",
        &text[0..4],
        &text[5..7],
        &text[8..10],
        &text[11..13],
        &text[14..16],
        &text[17..19],
        millis
    );
    chrono::DateTime::parse_from_rfc3339(&iso)
        .ok()
        .map(|dt| dt.timestamp_millis() as f64 / 1000.0)
}

/// 找一条尚未消费、cwd 相同、时间最接近的 spawn 记录。
fn take_matching_spawn(
    spawns: &[SpawnLine],
    used: &mut [bool],
    created: f64,
    cwd: &str,
) -> Option<usize> {
    let cwd = normalize_path(cwd);
    let mut best: Option<(usize, f64)> = None;
    for (index, spawn) in spawns.iter().enumerate() {
        if used[index] || spawn.cwd != cwd {
            continue;
        }
        let delta = (spawn.at - created).abs();
        if delta > SPAWN_MATCH_SECS {
            continue;
        }
        if best.map(|(_, best_delta)| delta < best_delta).unwrap_or(true) {
            best = Some((index, delta));
        }
    }
    if let Some((index, _)) = best {
        used[index] = true;
    }
    best.map(|(index, _)| index)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(file: &str, timestamp: &str, cwd: &str) -> SessionMeta {
        SessionMeta {
            id: "id".into(),
            title: "t".into(),
            cwd: cwd.into(),
            file: file.into(),
            timestamp: timestamp.into(),
            modified: 0.0,
            size: 0,
            model: String::new(),
            parent_session: String::new(),
            owned: false,
        }
    }

    #[test]
    fn normalize_strips_verbatim_and_separators() {
        assert_eq!(normalize_path(r"\\?\C:\Users\x\.omp\a.jsonl"), "c:/users/x/.omp/a.jsonl");
        assert_eq!(normalize_path("C:\\Users\\X\\.omp\\a.jsonl"), "c:/users/x/.omp/a.jsonl");
        assert_eq!(normalize_path("C:/Users/x/.omp/"), "c:/users/x/.omp");
    }

    #[test]
    fn parses_both_timestamp_shapes() {
        let dotted = parse_session_epoch("2026-11-28T02:33:32.686Z").unwrap();
        let dashed = parse_session_epoch("2026-11-28T02-33-32-686Z").unwrap();
        assert!((dotted - dashed).abs() < 0.001);
        assert!(parse_session_epoch("").is_none());
        assert!(parse_session_epoch("garbage").is_none());
    }

    #[test]
    fn parses_spawn_lines_with_local_time() {
        let log = "[2026-11-28 10:42:45.751][pid:1][INFO] [ompdesktop_lib::agent] 会话启动 tab=wb-1 cwd=F:\\personalProject\\ompDesktop model=magpie/auto/x resume=-\n\
                   [2026-11-28 10:50:00.000][pid:1][INFO] unrelated\n";
        let spawns = parse_spawn_lines(log);
        assert_eq!(spawns.len(), 1);
        assert_eq!(spawns[0].cwd, "f:/personalproject/ompdesktop");
    }

    #[test]
    fn spawn_match_is_one_to_one_and_cwd_scoped() {
        let base = parse_session_epoch("2026-11-28T02:33:32.686Z").unwrap();
        let mut spawns = vec![
            SpawnLine { at: base + 1.0, cwd: "f:/p".into() },
            SpawnLine { at: base + 1.0, cwd: "f:/p".into() },
        ];
        let mut used = vec![false; 2];
        assert!(take_matching_spawn(&spawns, &mut used, base, "F:\\p").is_some());
        assert!(take_matching_spawn(&spawns, &mut used, base, "f:/p").is_some());
        // 两条都被消费后，第三条同时间会话不能再白白纳管
        assert!(take_matching_spawn(&spawns, &mut used, base, "f:/p").is_none());
        // cwd 不同不匹配
        let mut used2 = vec![false; 2];
        assert!(take_matching_spawn(&spawns, &mut used2, base, "f:/other").is_none());
        spawns.clear();
    }

    #[test]
    fn spawn_match_rejects_far_apart() {
        let base = parse_session_epoch("2026-11-28T02:33:32.686Z").unwrap();
        let spawns = vec![SpawnLine { at: base + 28.0, cwd: "f:/p".into() }];
        let mut used = vec![false; 1];
        assert!(take_matching_spawn(&spawns, &mut used, base, "f:/p").is_none());
    }

    #[test]
    fn empty_log_keeps_everything() {
        // 读不到日志时 first_spawn = +∞，所有会话都应纳管
        let sessions = vec![
            session("f:/p/a.jsonl", "2026-11-28T02-33-32-686Z", "f:/p"),
            session("f:/p/b.jsonl", "2026-11-28T02-35-04-391Z", "f:/p"),
        ];
        let spawns = parse_spawn_lines("");
        let first = spawns.iter().map(|s| s.at).fold(f64::INFINITY, f64::min);
        assert!(first.is_infinite());
        for item in &sessions {
            let created = parse_session_epoch(&item.timestamp).unwrap();
            assert!(created < first - 1.0);
        }
    }
}
