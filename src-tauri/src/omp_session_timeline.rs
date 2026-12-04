//! 会话恢复诊断：只读 omp CLI 日志中少量生命周期事件。

use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

use chrono::{DateTime, FixedOffset};
use serde::Deserialize;
use serde::Serialize;

const MAX_ENTRIES: usize = 200;
const MESSAGES: [&str; 7] = [
    "Input reached its model request",
    "Yield queue entry became stale",
    "Async job completion delivery superseded",
    "Background delivery folded into context without a turn",
    "Agent start prepared",
    "agent_end maintenance routing",
    "Session exit recorded",
];

#[derive(Serialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct OmpSessionTimelineEntry {
    pub at: String,
    pub level: String,
    pub message: String,
    pub pid: u32,
}

#[derive(Deserialize)]
struct LogLine {
    timestamp: String,
    level: String,
    pid: u32,
    message: String,
    #[serde(rename = "sessionId")]
    session_id: String,
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn read_timeline(dir: &Path, session_id: &str) -> Vec<OmpSessionTimelineEntry> {
    let session_id = session_id.to_ascii_lowercase();
    let mut newest: BinaryHeap<
        Reverse<(
            DateTime<FixedOffset>,
            (usize, usize),
            OmpSessionTimelineEntry,
        )>,
    > = BinaryHeap::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    // 文件名日期有序；读取时保留文件次序，避免目录枚举顺序影响同一时间的稳定排序。
    let mut files = entries
        .flatten()
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    files.sort();
    for (file_index, path) in files.into_iter().enumerate() {
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !name.starts_with("omp.") || path.extension().and_then(|ext| ext.to_str()) != Some("log")
        {
            continue;
        }
        if !std::fs::metadata(&path).is_ok_and(|meta| meta.is_file()) {
            continue;
        }
        let Ok(file) = File::open(path) else { continue };
        for (sequence, line) in BufReader::new(file).lines().enumerate() {
            let Ok(line) = line else { continue };
            let Ok(record) = serde_json::from_str::<LogLine>(&line) else {
                continue;
            };
            if !record.session_id.eq_ignore_ascii_case(&session_id)
                || !MESSAGES.contains(&record.message.as_str())
            {
                continue;
            }
            let Ok(at) = DateTime::parse_from_rfc3339(&record.timestamp) else {
                continue;
            };
            let item = (
                at,
                (file_index, sequence),
                OmpSessionTimelineEntry {
                    at: record.timestamp,
                    level: record.level,
                    message: record.message,
                    pid: record.pid,
                },
            );
            if newest.len() < MAX_ENTRIES {
                newest.push(Reverse(item));
            } else if let Some(&Reverse((oldest, _, _))) = newest.peek() {
                if item.0 > oldest {
                    newest.pop();
                    newest.push(Reverse(item));
                }
            }
        }
    }
    let mut timeline: Vec<_> = newest.into_iter().map(|Reverse(item)| item).collect();
    timeline.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    timeline.into_iter().map(|(_, _, entry)| entry).collect()
}

/// 只扫描 `~/.omp/logs/omp.*.log`；sessionId 只参与 JSON 字段比较，绝不拼进路径。
#[tauri::command]
pub async fn read_omp_session_timeline(
    session_id: String,
) -> Result<Vec<OmpSessionTimelineEntry>, String> {
    if !is_uuid(&session_id) {
        return Err("sessionId must be a UUID".into());
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    let Some(home) = home else {
        return Ok(Vec::new());
    };
    let dir = Path::new(&home).join(".omp").join("logs");
    Ok(
        tauri::async_runtime::spawn_blocking(move || read_timeline(&dir, &session_id))
            .await
            .map_err(|error| format!("读取会话时间线失败：{error}"))?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SESSION: &str = "01a22691-185b-757a-9f28-b5684ff24e0c";

    fn line(at: &str, message: &str, session: &str) -> String {
        format!(
            r#"{{"timestamp":"{at}","level":"debug","pid":42,"message":"{message}","sessionId":"{session}"}}"#
        )
    }

    #[test]
    fn uuid_validation_rejects_paths_and_malformed_ids() {
        assert!(is_uuid(SESSION));
        assert!(is_uuid(&SESSION.to_ascii_uppercase()));
        for invalid in [
            "",
            "../omp.log",
            "01a22691-185b-757a-9f28-b5684ff24e0",
            "01a22691_185b-757a-9f28-b5684ff24e0c",
            "g1a22691-185b-757a-9f28-b5684ff24e0c",
        ] {
            assert!(!is_uuid(invalid), "{invalid}");
        }
    }

    #[test]
    fn filters_messages_sessions_and_bad_lines() {
        let dir = temp_dir();
        std::fs::write(
            dir.join("omp.test.log"),
            [
                "not json".to_string(),
                line("2026-12-03T10:00:00+08:00", "Agent start prepared", SESSION),
                line("2026-12-03T10:00:01+08:00", "Input reached its model request", SESSION),
                line("2026-12-03T10:00:02+08:00", "unrelated", SESSION),
                line("2026-12-03T10:00:03+08:00", "Session exit recorded", "01a22691-185b-757a-9f28-b5684ff24e0d"),
                r#"{"timestamp":"bad","level":"debug","pid":42,"message":"Session exit recorded","sessionId":"01a22691-185b-757a-9f28-b5684ff24e0c"}"#.to_string(),
            ].join("\n"),
        ).unwrap();
        let timeline = read_timeline(&dir, &SESSION.to_ascii_uppercase());
        assert_eq!(timeline.len(), 2);
        assert_eq!(timeline[0].message, "Agent start prepared");
        assert_eq!(timeline[1].pid, 42);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn keeps_latest_two_hundred_across_files_in_time_order() {
        let dir = temp_dir();
        let mut lines = Vec::new();
        for index in (0..205).rev() {
            let second = index % 60;
            let minute = index / 60;
            lines.push(line(
                &format!("2026-12-03T10:{minute:02}:{second:02}+08:00"),
                "Agent start prepared",
                SESSION,
            ));
        }
        std::fs::write(dir.join("omp.test.log"), lines.join("\n")).unwrap();
        std::fs::write(
            dir.join("other.log"),
            line(
                "2026-12-03T10:00:00+08:00",
                "Session exit recorded",
                SESSION,
            ),
        )
        .unwrap();
        let timeline = read_timeline(&dir, SESSION);
        assert_eq!(timeline.len(), MAX_ENTRIES);
        assert_eq!(timeline.last().unwrap().at, "2026-12-03T10:03:24+08:00");
        assert!(timeline.windows(2).all(|pair| pair[0].at <= pair[1].at));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_directory_is_empty() {
        let dir = temp_dir();
        assert!(read_timeline(&dir.join("missing"), SESSION).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omp-timeline-test-{}-{}",
            std::process::id(),
            sequence()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sequence() -> u128 {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) as u128
    }
}
