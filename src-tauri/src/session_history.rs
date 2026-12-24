//! 会话 JSONL 的只读历史索引与分页。
//!
//! 不把整个会话装进内存：第一遍只记录每个条目的偏移与父子关系，沿最后一条
//! 带 id 的记录回溯出活动分支；之后按游标只读取目标页的原始行。搜索同样沿
//! 活动分支流式扫描，不构造完整历史数组。

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const DEFAULT_TAIL_LIMIT: usize = 400;
const MAX_TAIL_LIMIT: usize = 400;
const OLDER_PAGE_LIMIT: usize = 200;
const TAIL_BYTE_BUDGET: usize = 2 * 1024 * 1024;
const OLDER_BYTE_BUDGET: usize = 1024 * 1024;
const MAX_PAGE_BYTE_BUDGET: usize = 8 * 1024 * 1024;
const MAX_SEARCH_HITS: usize = 50;
const SNIPPET_CHARS: usize = 160;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistoryPage {
    pub messages: Vec<Value>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub total_messages: usize,
    pub leaf_id: Option<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistorySearchHit {
    pub history_index: usize,
    pub role: String,
    pub snippet: String,
    pub cursor: String,
    pub timestamp: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHistorySearch {
    pub hits: Vec<SessionHistorySearchHit>,
    pub total_matches: usize,
    pub truncated: bool,
    pub leaf_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    Message,
    CustomMessage,
    Other,
}

impl EntryKind {
    fn parse(value: &Value) -> Self {
        match value.get("type").and_then(Value::as_str) {
            Some("message") => Self::Message,
            Some("custom_message") => Self::CustomMessage,
            _ => Self::Other,
        }
    }

    fn is_history(self) -> bool {
        matches!(self, Self::Message | Self::CustomMessage)
    }
}

struct EntryMeta {
    offset: u64,
    len: usize,
    parent: Option<String>,
    kind: EntryKind,
}

struct SessionIndex {
    path: PathBuf,
    entries: Vec<EntryMeta>,
    leaf_id: Option<String>,
    chain: Vec<usize>,
    signature: String,
    warnings: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct CursorPayload {
    v: u8,
    sig: String,
    leaf: String,
    before: usize,
}

fn file_signature(path: &Path, size: u64) -> String {
    let modified = std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    use std::hash::{Hash as _, Hasher as _};
    path.to_string_lossy().hash(&mut hash);
    format!("{:016x}:{}:{}", hash.finish(), size, modified)
}

impl SessionIndex {
    fn scan(path: &Path) -> Result<Self, String> {
        let metadata = std::fs::metadata(path).map_err(|error| format!("读取会话文件失败：{error}"))?;
        let size = metadata.len();
        let file = File::open(path).map_err(|error| format!("打开会话文件失败：{error}"))?;
        let mut reader = BufReader::new(file);
        let mut entries: Vec<EntryMeta> = Vec::new();
        let mut by_id: HashMap<String, usize> = HashMap::new();
        let mut last_id: Option<String> = None;
        let mut warnings = Vec::new();
        let mut parse_errors = 0usize;
        let mut offset = 0u64;
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let n = reader
                .read_until(b'\n', &mut buf)
                .map_err(|error| format!("读取会话文件失败：{error}"))?;
            if n == 0 {
                break;
            }
            let start = offset;
            offset += n as u64;
            let line = trim_line(&buf);
            if line.is_empty() {
                continue;
            }
            let value: Value = match serde_json::from_slice(line) {
                Ok(value) => value,
                Err(_) => {
                    parse_errors += 1;
                    continue;
                }
            };
            let Some(id) = value.get("id").and_then(Value::as_str) else {
                continue;
            };
            let parent = value
                .get("parentId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let kind = EntryKind::parse(&value);
            let idx = entries.len();
            entries.push(EntryMeta {
                offset: start,
                len: n,
                parent,
                kind,
            });
            by_id.insert(id.to_string(), idx);
            last_id = Some(id.to_string());
        }
        if parse_errors > 0 {
            warnings.push(format!("跳过 {parse_errors} 条无法解析的记录"));
        }
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut current = last_id.clone();
        while let Some(id) = current {
            let Some(&idx) = by_id.get(&id) else {
                warnings.push("活动分支引用了不存在的父记录，已保留可解析部分".into());
                break;
            };
            if !seen.insert(idx) {
                warnings.push("活动分支出现循环引用，已停止回溯".into());
                break;
            }
            chain.push(idx);
            current = entries[idx].parent.clone();
        }
        chain.reverse();
        let signature = file_signature(path, size);
        Ok(Self {
            path: path.to_path_buf(),
            entries,
            leaf_id: last_id,
            chain,
            signature,
            warnings,
        })
    }

    fn history_positions(&self) -> Vec<usize> {
        self.chain
            .iter()
            .copied()
            .filter(|&idx| self.entries[idx].kind.is_history())
            .collect()
    }

    fn read_value(&self, idx: usize) -> Result<Value, String> {
        let entry = &self.entries[idx];
        let mut file = File::open(&self.path).map_err(|error| format!("打开会话文件失败：{error}"))?;
        file.seek(SeekFrom::Start(entry.offset))
            .map_err(|error| format!("定位会话记录失败：{error}"))?;
        let mut buf = vec![0u8; entry.len];
        file.read_exact(&mut buf)
            .map_err(|error| format!("读取会话记录失败：{error}"))?;
        serde_json::from_slice(trim_line(&buf))
            .map_err(|error| format!("解析会话记录失败：{error}"))
    }

    fn page_from(
        &self,
        positions: &[usize],
        end_exclusive: usize,
        limit: usize,
        byte_budget: usize,
    ) -> Result<(SessionHistoryPage, Option<CursorPayload>), String> {
        let mut selected: Vec<usize> = Vec::new();
        let mut bytes = 0usize;
        let mut cursor = end_exclusive.min(positions.len());
        while cursor > 0 {
            let pos = cursor - 1;
            let idx = positions[pos];
            let entry = &self.entries[idx];
            if !selected.is_empty() && (selected.len() >= limit || bytes + entry.len > byte_budget) {
                break;
            }
            selected.push(idx);
            bytes += entry.len;
            cursor = pos;
        }
        selected.reverse();
        let has_more = cursor > 0;
        let next = has_more.then(|| CursorPayload {
            v: 1,
            sig: self.signature.clone(),
            leaf: self.leaf_id.clone().unwrap_or_default(),
            before: cursor,
        });
        let mut messages = Vec::with_capacity(selected.len());
        let mut warnings = self.warnings.clone();
        for idx in selected {
            let value = match self.read_value(idx) {
                Ok(value) => value,
                Err(error) => {
                    warnings.push(error);
                    continue;
                }
            };
            match self.entries[idx].kind {
                EntryKind::Message => {
                    let mut message = value.get("message").cloned().unwrap_or(Value::Null);
                    if let Some(obj) = message.as_object_mut() {
                        if !obj.contains_key("id") {
                            if let Some(id) = value.get("id").and_then(Value::as_str) {
                                obj.insert("id".into(), Value::String(id.to_string()));
                            }
                        }
                    }
                    if !message.is_null() {
                        messages.push(message);
                    }
                }
                EntryKind::CustomMessage => messages.push(value),
                EntryKind::Other => {}
            }
        }
        let page = SessionHistoryPage {
            messages,
            next_cursor: next.as_ref().map(|c| encode_cursor(c)),
            has_more,
            total_messages: positions.len(),
            leaf_id: self.leaf_id.clone(),
            warnings,
        };
        Ok((page, next))
    }
}

fn trim_line(buf: &[u8]) -> &[u8] {
    let mut end = buf.len();
    while end > 0 && matches!(buf[end - 1], b'\n' | b'\r') {
        end -= 1;
    }
    &buf[..end]
}

fn encode_cursor(cursor: &CursorPayload) -> String {
    let bytes = serde_json::to_vec(cursor).unwrap_or_default();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn decode_cursor(cursor: &str) -> Result<CursorPayload, String> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| "stale_cursor: 游标格式非法".to_string())?;
    let payload: CursorPayload =
        serde_json::from_slice(&bytes).map_err(|_| "stale_cursor: 游标内容非法".to_string())?;
    if payload.v != 1 {
        return Err("stale_cursor: 游标版本不支持".into());
    }
    Ok(payload)
}

fn page_impl(
    path: &Path,
    cursor: Option<&str>,
    limit: Option<usize>,
    byte_budget: Option<usize>,
) -> Result<SessionHistoryPage, String> {
    let index = SessionIndex::scan(path)?;
    let positions = index.history_positions();
    let (end_exclusive, limit, budget) = if let Some(cursor) = cursor {
        let payload = decode_cursor(cursor)?;
        if payload.sig != index.signature
            || payload.leaf != index.leaf_id.clone().unwrap_or_default()
        {
            return Err("stale_cursor: 会话已追加或活动分支已变化".into());
        }
        (
            payload.before.min(positions.len()),
            limit.unwrap_or(OLDER_PAGE_LIMIT).clamp(1, OLDER_PAGE_LIMIT),
            byte_budget
                .unwrap_or(OLDER_BYTE_BUDGET)
                .clamp(1, MAX_PAGE_BYTE_BUDGET),
        )
    } else {
        (
            positions.len(),
            limit.unwrap_or(DEFAULT_TAIL_LIMIT).clamp(1, MAX_TAIL_LIMIT),
            byte_budget
                .unwrap_or(TAIL_BYTE_BUDGET)
                .clamp(1, MAX_PAGE_BYTE_BUDGET),
        )
    };
    let (page, _) = index.page_from(&positions, end_exclusive, limit, budget)?;
    Ok(page)
}

fn validate_session_path(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = root
        .canonicalize()
        .map_err(|error| format!("无法定位会话目录：{error}"))?;
    let target = path
        .canonicalize()
        .map_err(|error| format!("无法读取会话文件：{error}"))?;
    if !target.starts_with(&root) || target == root {
        return Err("会话文件不在允许的目录内".into());
    }
    Ok(target)
}

fn message_text(value: &Value) -> String {
    let mut out = String::new();
    collect_text(value, &mut out, 0);
    out
}

fn collect_text(value: &Value, out: &mut String, depth: usize) {
    if depth > 8 {
        return;
    }
    match value {
        Value::String(text) => {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(text);
        }
        Value::Array(items) => {
            for item in items {
                collect_text(item, out, depth + 1);
            }
        }
        Value::Object(map) => {
            for key in ["text", "thinking", "content", "output", "message", "name", "command"] {
                if let Some(child) = map.get(key) {
                    collect_text(child, out, depth + 1);
                }
            }
        }
        _ => {}
    }
}

fn timestamp_ms(value: &Value) -> Option<i64> {
    let raw = value.as_i64()?;
    if raw <= 0 {
        return None;
    }
    Some(if raw >= 1_000_000_000_000 {
        raw
    } else {
        raw.saturating_mul(1000)
    })
}

fn message_timestamp(payload: &Value) -> Option<i64> {
    payload.get("timestamp").and_then(timestamp_ms)
}

fn snippet_around(text: &str, lower: &str, needle: &str) -> String {
    let byte_pos = lower.find(needle).unwrap_or(0);
    // 小写化可能把一个字符展开成多个（例如 İ → i + 组合点），不能直接拿
    // 小写串里的字符数当原文字符索引；按每个原字符的小写产出长度换算。
    let target_lower_chars = lower[..byte_pos].chars().count();
    let mut original_char_pos = 0usize;
    let mut lower_chars = 0usize;
    for (index, ch) in text.chars().enumerate() {
        if lower_chars >= target_lower_chars {
            original_char_pos = index;
            break;
        }
        lower_chars += ch.to_lowercase().count();
        original_char_pos = index + 1;
    }
    let chars: Vec<char> = text.chars().collect();
    let start = original_char_pos.saturating_sub(SNIPPET_CHARS / 2);
    let end = (original_char_pos + needle.chars().count() + SNIPPET_CHARS / 2).min(chars.len());
    let mut snippet: String = chars[start..end].iter().collect();
    if start > 0 {
        snippet.insert_str(0, "…");
    }
    if end < chars.len() {
        snippet.push('…');
    }
    snippet
}

fn search_impl(path: &Path, query: &str, limit: Option<usize>) -> Result<SessionHistorySearch, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("搜索关键词不能为空".into());
    }
    let index = SessionIndex::scan(path)?;
    let positions = index.history_positions();
    let cap = limit.unwrap_or(MAX_SEARCH_HITS).clamp(1, MAX_SEARCH_HITS);
    let query_lower = query.to_lowercase();
    let mut hits = Vec::new();
    let mut total_matches = 0usize;
    for (pos, &idx) in positions.iter().enumerate() {
        let value = match index.read_value(idx) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let (role, payload) = match index.entries[idx].kind {
            EntryKind::Message => {
                let role = value
                    .get("message")
                    .and_then(|m| m.get("role"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                (role, value.get("message").cloned().unwrap_or(Value::Null))
            }
            EntryKind::CustomMessage => (
                "custom".to_string(),
                value.get("content").cloned().unwrap_or(Value::Null),
            ),
            EntryKind::Other => continue,
        };
        let timestamp = message_timestamp(&payload)
            .or_else(|| value.get("timestamp").and_then(timestamp_ms));
        let text = message_text(&payload);
        let lower = text.to_lowercase();
        if lower.contains(&query_lower) {
            total_matches += 1;
            if hits.len() < cap {
                let cursor = CursorPayload {
                    v: 1,
                    sig: index.signature.clone(),
                    leaf: index.leaf_id.clone().unwrap_or_default(),
                    before: pos + 1,
                };
                hits.push(SessionHistorySearchHit {
                    history_index: pos,
                    role,
                    snippet: snippet_around(&text, &lower, &query_lower),
                    cursor: encode_cursor(&cursor),
                    timestamp,
                });
            }
        }
    }
    Ok(SessionHistorySearch {
        truncated: total_matches > hits.len(),
        hits,
        total_matches,
        leaf_id: index.leaf_id.clone(),
    })
}

fn sessions_root() -> Result<PathBuf, String> {
    crate::sessions::agent_sessions_dir().ok_or_else(|| "无法定位用户主目录".to_string())
}

#[tauri::command]
pub async fn get_session_history_page(
    file: String,
    cursor: Option<String>,
    limit: Option<usize>,
    max_bytes: Option<usize>,
) -> Result<SessionHistoryPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = validate_session_path(&sessions_root()?, Path::new(&file))?;
        page_impl(&path, cursor.as_deref(), limit, max_bytes)
    })
    .await
    .map_err(|error| format!("会话历史分页失败：{error}"))?
}

#[tauri::command]
pub async fn search_session_history(
    file: String,
    query: String,
    limit: Option<usize>,
) -> Result<SessionHistorySearch, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = validate_session_path(&sessions_root()?, Path::new(&file))?;
        search_impl(&path, &query, limit)
    })
    .await
    .map_err(|error| format!("会话历史搜索失败：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn fixture() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "ompdesktop-session-history-{}-{}.jsonl",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let lines = [
            r#"{"type":"model_change","id":"m0","parentId":null}"#.to_string(),
            r#"{"type":"message","id":"u1","parentId":"m0","message":{"role":"user","content":[{"type":"text","text":"第一问"}]}}"#.to_string(),
            r#"{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"text","text":"第一答"}]}}"#.to_string(),
            r#"{"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":[{"type":"text","text":"第二问"}]}}"#.to_string(),
            r#"{"type":"message","id":"a2","parentId":"u2","message":{"role":"assistant","timestamp":1798083122372,"content":[{"type":"text","text":"第二答 needle"}]}}"#.to_string(),
            r#"{"type":"custom_message","id":"c1","parentId":"a2","customType":"skill-prompt","content":"技能提示"}"#.to_string(),
            r#"{"type":"message","id":"branch","parentId":"a1","message":{"role":"assistant","content":"被舍弃的分支"}}"#.to_string(),
            r#"{"type":"message","id":"a3","parentId":"c1","message":{"role":"assistant","content":[{"type":"text","text":"第三答"}]}}"#.to_string(),
        ];
        let mut file = File::create(&path).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
        path
    }

    #[test]
    fn tail_page_follows_active_branch_and_paginates_older() {
        let path = fixture();
        let tail = page_impl(&path, None, Some(2), None).unwrap();
        assert_eq!(tail.total_messages, 6);
        assert_eq!(tail.messages.len(), 2);
        assert_eq!(tail.messages[0]["customType"], "skill-prompt");
        assert_eq!(tail.messages[1]["content"][0]["text"], "第三答");
        assert!(tail.has_more);
        assert!(tail.messages.iter().all(|m| m["content"] != "被舍弃的分支"));

        let older = page_impl(&path, tail.next_cursor.as_deref(), Some(2), None).unwrap();
        assert_eq!(older.messages.len(), 2);
        assert_eq!(older.messages[0]["content"][0]["text"], "第二问");
        assert_eq!(older.messages[1]["content"][0]["text"], "第二答 needle");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn cursor_invalidates_after_append() {
        let path = fixture();
        let tail = page_impl(&path, None, Some(1), None).unwrap();
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, r#"{{"type":"message","id":"a4","parentId":"a3","message":{{"role":"assistant","content":"追加"}}}}"#).unwrap();
        let error = page_impl(&path, tail.next_cursor.as_deref(), None, None).unwrap_err();
        assert!(error.contains("stale_cursor"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn search_scans_active_branch_only() {
        let path = fixture();
        let result = search_impl(&path, "needle", None).unwrap();
        assert_eq!(result.total_matches, 1);
        assert_eq!(result.hits[0].role, "assistant");
        assert!(result.hits[0].snippet.contains("needle"));
        assert_eq!(result.hits[0].timestamp, Some(1798083122372));
        let discarded = search_impl(&path, "被舍弃", None).unwrap();
        assert_eq!(discarded.total_matches, 0);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn snippet_handles_unicode_case_expansion() {
        let text = format!("{}needle{}", "İ".repeat(100), "尾");
        let lower = text.to_lowercase();
        let snippet = snippet_around(&text, &lower, "needle");
        assert!(snippet.contains("needle"));
        assert!(snippet.chars().count() <= SNIPPET_CHARS + 4);
    }

    #[test]
    fn rejects_paths_outside_sessions_root() {
        let root = std::env::temp_dir().join(format!("ompdesktop-sessions-root-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let inside = root.join("a.jsonl");
        std::fs::write(&inside, "{}\n").unwrap();
        assert!(validate_session_path(&root, &inside).is_ok());
        let outside = std::env::temp_dir().join("ompdesktop-outside.jsonl");
        std::fs::write(&outside, "{}\n").unwrap();
        assert!(validate_session_path(&root, &outside).is_err());
        let _ = std::fs::remove_file(&inside);
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir(&root);
    }
}
