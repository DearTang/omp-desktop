//! 超大 RPC 帧的磁盘暂存：超过阈值的逻辑帧不再整帧经 IPC 交给 WebView，
//! 只发一个小信封，前端按块取回。文件在最后一块读完后立即删除。

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime};

use base64::Engine as _;
use serde::Serialize;

use crate::lock_util::lock;

const MAX_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const MAX_STORE_BYTES: usize = 256 * 1024 * 1024;
const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFrameMeta {
    pub token: String,
    pub frame_type: String,
    pub byte_length: usize,
}

static TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);
static STORED_BYTES: AtomicUsize = AtomicUsize::new(0);
static FILES: LazyLock<Mutex<HashMap<String, (PathBuf, usize)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
pub(crate) static TEST_LOCK: Mutex<()> = Mutex::new(());

fn store_dir() -> PathBuf {
    std::env::temp_dir().join("ompdesktop-large-frames")
}

fn next_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", std::process::id(), nanos, seq)
}

fn frame_type_of(line: &str) -> String {
    const KEY: &str = "\"type\":\"";
    let Some(at) = line.find(KEY) else {
        return "unknown".into();
    };
    let rest = &line[at + KEY.len()..];
    match rest.find('"') {
        Some(end) if end <= 64 => rest[..end].to_string(),
        _ => "unknown".into(),
    }
}

fn release_bytes(len: usize) {
    STORED_BYTES.try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
        Some(current.saturating_sub(len))
    }).ok();
}

fn take_entry(token: &str) -> Option<(PathBuf, usize)> {
    lock(&FILES).remove(token)
}

fn remove_entry_file(entry: (PathBuf, usize)) {
    let (path, len) = entry;
    let _ = fs::remove_file(path);
    release_bytes(len);
}

/// 丢弃尚未读取完的大帧，归还配额并删除文件。
pub fn discard(token: &str) {
    if let Some(entry) = take_entry(token) {
        remove_entry_file(entry);
    }
}

fn prune_stale(dir: &std::path::Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let stale = meta
            .modified()
            .ok()
            .and_then(|at| now.duration_since(at).ok())
            .is_some_and(|age| age > STALE_AFTER);
        if stale {
            let _ = fs::remove_file(entry.path());
            let token = entry.file_name().to_string_lossy().trim_end_matches(".frame").to_string();
            if let Some((_, size)) = lock(&FILES).remove(&token) {
                release_bytes(size);
            }
        }
    }
}

/// 把超大逻辑帧写到临时文件；返回的信封只含 token/类型/长度。
pub fn spill(line: &str) -> Result<LargeFrameMeta, String> {
    let len = line.len();
    let reserved = STORED_BYTES.try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
        current.checked_add(len).filter(|next| *next <= MAX_STORE_BYTES)
    });
    if reserved.is_err() {
        return Err("大帧暂存总量超过 256MiB 上限".into());
    }
    let dir = store_dir();
    let cleanup = |path: &std::path::Path| {
        let _ = fs::remove_file(path);
        release_bytes(len);
    };
    if let Err(error) = fs::create_dir_all(&dir) {
        release_bytes(len);
        return Err(format!("创建大帧暂存目录失败：{error}"));
    }
    prune_stale(&dir);
    let token = next_token();
    let path = dir.join(format!("{token}.frame"));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = match options.open(&path) {
        Ok(file) => file,
        Err(error) => {
            release_bytes(len);
            return Err(format!("创建大帧暂存文件失败：{error}"));
        }
    };
    if let Err(error) = file.write_all(line.as_bytes()) {
        drop(file);
        cleanup(&path);
        return Err(format!("写入大帧暂存文件失败：{error}"));
    }
    drop(file);
    lock(&FILES).insert(token.clone(), (path, len));
    Ok(LargeFrameMeta {
        token,
        frame_type: frame_type_of(line),
        byte_length: len,
    })
}

/// 读取一块 base64；最后一块读完后删除临时文件，避免磁盘残留。
pub fn read_chunk(token: &str, offset: usize, max_bytes: Option<usize>) -> Result<String, String> {
    if token.is_empty()
        || token.len() > 128
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("大帧标识非法".into());
    }
    let (path, _) = lock(&FILES)
        .get(token)
        .cloned()
        .ok_or_else(|| "大帧不存在或已过期".to_string())?;
    let result = (|| -> Result<(String, bool), String> {
        let mut file = File::open(&path).map_err(|error| format!("打开大帧失败：{error}"))?;
        let len = file
            .metadata()
            .map_err(|error| format!("读取大帧大小失败：{error}"))?
            .len() as usize;
        if offset > len {
            return Err("大帧读取偏移越界".into());
        }
        let want = max_bytes
            .unwrap_or(MAX_CHUNK_BYTES)
            .clamp(1, MAX_CHUNK_BYTES);
        let take = want.min(len - offset);
        let mut buf = vec![0u8; take];
        file.seek(SeekFrom::Start(offset as u64))
            .map_err(|error| format!("定位大帧失败：{error}"))?;
        file.read_exact(&mut buf)
            .map_err(|error| format!("读取大帧失败：{error}"))?;
        Ok((
            base64::engine::general_purpose::STANDARD.encode(buf),
            offset + take >= len,
        ))
    })();
    match result {
        Ok((encoded, last)) => {
            if last {
                if let Some(entry) = take_entry(token) {
                    remove_entry_file(entry);
                }
            }
            Ok(encoded)
        }
        Err(error) => {
            // 读取失败同样清理条目：否则配额与临时文件会一直占到大过期扫描。
            if let Some(entry) = take_entry(token) {
                remove_entry_file(entry);
            }
            Err(error)
        }
    }
}

#[tauri::command]
pub fn get_large_frame_chunk(
    token: String,
    offset: usize,
    max_bytes: Option<usize>,
) -> Result<String, String> {
    read_chunk(&token, offset, max_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};


    #[test]
    fn spill_reads_all_chunks_and_removes_file() {
        let _guard = lock(&TEST_LOCK);
        let line = "{\"type\":\"message_end\",\"payload\":\"".to_string() + &"x".repeat(4096) + "\"}";
        let meta = spill(&line).expect("spill");
        assert_eq!(meta.frame_type, "message_end");
        assert_eq!(meta.byte_length, line.len());
        let path = lock(&FILES).get(&meta.token).map(|(path, _)| path.clone()).expect("stored");
        let mut decoded = Vec::new();
        let mut offset = 0;
        while offset < meta.byte_length {
            let chunk = read_chunk(&meta.token, offset, Some(1024)).expect("chunk");
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(chunk)
                .expect("base64");
            offset += bytes.len();
            decoded.extend_from_slice(&bytes);
        }
        assert_eq!(String::from_utf8(decoded).unwrap(), line);
        assert!(!path.exists(), "读完最后一块应删除临时文件");
        assert!(read_chunk(&meta.token, 0, None).is_err());
    }

    #[test]
    fn rejects_untrusted_tokens() {
        let _guard = lock(&TEST_LOCK);
        assert!(read_chunk("../x", 0, None).is_err());
        assert!(read_chunk("", 0, None).is_err());
    }

    #[test]
    fn discard_releases_quota_and_removes_file() {
        let _guard = lock(&TEST_LOCK);
        let line = "{\"type\":\"message_end\",\"payload\":\"".to_string() + &"x".repeat(4096) + "\"}";
        let meta = spill(&line).expect("spill");
        let before = STORED_BYTES.load(Ordering::Acquire);
        assert!(before >= meta.byte_length);
        let path = lock(&FILES).get(&meta.token).map(|(path, _)| path.clone()).expect("stored");
        discard(&meta.token);
        assert_eq!(STORED_BYTES.load(Ordering::Acquire), before - meta.byte_length);
        assert!(!path.exists(), "discard 应删除临时文件");
        assert!(read_chunk(&meta.token, 0, None).is_err());
    }

    #[test]
    fn concurrent_last_chunk_reads_release_quota_once() {
        let _guard = lock(&TEST_LOCK);
        let line = "{\"type\":\"message_end\",\"payload\":\"".to_string() + &"x".repeat(4096) + "\"}";
        let meta = spill(&line).expect("spill");
        let before = STORED_BYTES.load(Ordering::Acquire);
        let first = read_chunk(&meta.token, 0, Some(1024)).expect("first chunk");
        assert!(!first.is_empty());
        let offset = 1024;
        let barrier = Arc::new(Barrier::new(2));
        let mut handles = Vec::new();
        for _ in 0..2 {
            let token = meta.token.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                read_chunk(&token, offset, Some(1024 * 1024))
            }));
        }
        let mut successes = 0;
        for handle in handles {
            if handle.join().expect("thread").is_ok() {
                successes += 1;
            }
        }
        assert!(successes >= 1, "至少一个并发读取应成功");
        assert_eq!(
            STORED_BYTES.load(Ordering::Acquire),
            before - meta.byte_length,
            "并发读完最后一块只能归还一次配额"
        );
    }
}
