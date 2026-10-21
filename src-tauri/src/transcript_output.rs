//! 长工具输出落盘：只写应用缓存目录下的自动生成文件，不接受前端传入任意目标路径。

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use tauri::Manager;

const MAX_OUTPUT_BYTES: usize = 64 * 1024 * 1024;
const MAX_OUTPUT_FILES: usize = 200;
const OUTPUT_RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedTranscriptOutput {
    pub path: String,
    pub folder: String,
    pub bytes: u64,
    pub lines: usize,
    pub format: String,
}

fn safe_stem(value: &str) -> String {
    let stem: String = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    let stem = stem.trim_matches(['.', '-', '_']);
    if stem.is_empty() {
        "tool-output".to_string()
    } else {
        stem.to_string()
    }
}

fn output_format(text: &str) -> (&'static str, &'static str) {
    let trimmed = text.trim_start();
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && serde_json::from_str::<serde_json::Value>(text).is_ok()
    {
        ("json", "json")
    } else {
        ("text", "txt")
    }
}

fn line_count(text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        text.split('\n').count()
    }
}

fn content_hash(text: &str) -> u64 {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn output_path(root: &Path, stem: &str, extension: &str, text: &str) -> PathBuf {
    root.join(format!(
        "{}-{}.{}",
        safe_stem(stem),
        content_hash(text),
        extension
    ))
}

fn prune_old_outputs(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let metadata = entry.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            Some((metadata.modified().ok()?, path))
        })
        .collect();

    let now = SystemTime::now();
    files.retain(|(modified, path)| {
        let expired = now
            .duration_since(*modified)
            .map(|age| age > OUTPUT_RETENTION)
            .unwrap_or(false);
        if expired {
            let _ = fs::remove_file(path);
        }
        !expired
    });
    files.sort_by_key(|(modified, _)| *modified);
    let overflow = files.len().saturating_sub(MAX_OUTPUT_FILES);
    for (_, path) in files.into_iter().take(overflow) {
        let _ = fs::remove_file(path);
    }
}

fn save_impl(root: &Path, tool_name: &str, text: &str) -> Result<SavedTranscriptOutput, String> {
    if text.is_empty() {
        return Err("工具输出为空，无需保存".to_string());
    }
    if text.len() > MAX_OUTPUT_BYTES {
        return Err(format!(
            "工具输出超过 {} MiB，未保存到文件",
            MAX_OUTPUT_BYTES / 1024 / 1024
        ));
    }

    fs::create_dir_all(root).map_err(|error| format!("创建工具输出缓存目录失败：{error}"))?;
    let (format, extension) = output_format(text);
    let path = output_path(root, tool_name, extension, text);
    match OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(mut file) => {
            if let Err(error) = file.write_all(text.as_bytes()) {
                let _ = fs::remove_file(&path);
                return Err(format!("写入工具输出文件失败：{error}"));
            }
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            // 文件名含内容哈希：反复展开同一工具卡会复用同一文件，不重复占磁盘。
        }
        Err(error) => return Err(format!("创建工具输出文件失败：{error}")),
    }
    prune_old_outputs(root);

    Ok(SavedTranscriptOutput {
        path: path.to_string_lossy().into_owned(),
        folder: root.to_string_lossy().into_owned(),
        bytes: text.len() as u64,
        lines: line_count(text),
        format: format.to_string(),
    })
}

#[tauri::command]
pub async fn save_transcript_output(
    app: tauri::AppHandle,
    tool_name: String,
    text: String,
) -> Result<SavedTranscriptOutput, String> {
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("无法定位应用缓存目录：{error}"))?
        .join("transcript-outputs");
    tauri::async_runtime::spawn_blocking(move || save_impl(&root, &tool_name, &text))
        .await
        .map_err(|error| format!("保存工具输出任务异常：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "ompdesktop-transcript-output-{}",
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn sanitizes_tool_name_and_detects_json() {
        assert_eq!(safe_stem("../../read"), "read");
        assert_eq!(safe_stem("..."), "tool-output");
        assert_eq!(output_format("{\"ok\":true}"), ("json", "json"));
        assert_eq!(output_format("plain text"), ("text", "txt"));
    }

    #[test]
    fn writes_full_output_to_cache_and_returns_metadata() {
        let root = temp_dir();
        let text = "{\n  \"plugins\": []\n}";
        let saved = save_impl(&root, "web_read", text).unwrap();

        assert!(saved.path.contains("web_read-") && saved.path.ends_with(".json"));
        assert_eq!(saved.folder, root.to_string_lossy());
        assert_eq!(saved.bytes, text.len() as u64);
        assert_eq!(saved.lines, 3);
        assert_eq!(fs::read_to_string(&saved.path).unwrap(), text);
        let saved_again = save_impl(&root, "web_read", text).unwrap();
        assert_eq!(saved_again.path, saved.path, "相同内容应复用文件");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).ok();
    }
}
