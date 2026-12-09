//! 跨会话历史提问索引：Ctrl+K 里「问题 → 会话」的数据源。
//!
//! 全量会话实测 406 个文件 / 1.25 GB / 3131 条用户提问（本机 2026-11 取数），
//! 每次搜索都重扫要十几秒，所以索引落盘：
//!   - 首次构建扫全部会话文件的 `role:"user"` 行，剥掉模式指令与附件标签；
//!   - 之后每次刷新只 stat 全部文件，`(mtime, size)` 未变的直接复用索引条目，
//!     只重扫真正变过的那几个（通常 0~2 个）。
//!
//! 索引落 `~/.omp/agent/.ompdesktop/prompts-index.json`，与 `sessions-index.json`
//! 同目录但独立成文件：会话列表首屏只读后者，不该被 1MB 的提问正文拖慢。
//!
//! 为什么不做「发送后主动写索引」：前端记的时间戳与 omp 落盘的真实 `timestamp`
//! 对不上，跳转会失效；而会话文件 mtime 在消息落盘后立刻变，重扫那一个文件
//! 就能拿到权威时间戳，成本几十毫秒。
//!
//! 过滤交给调用方（命令面板自己就是子串过滤）：这里只负责「把全量提问一次性
//! 交出去」，所以单条正文截到 [`MAX_PROMPT_CHARS`]——展示只用前 120 字。
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::file_storage::atomic_write;
use crate::lock_util::lock;
use crate::sessions::{
    agent_sessions_dir, message_text, strip_file_tags, strip_mode_directives,
    SUBAGENT_SESSION_PREFIX,
};

/// 索引结构版本：字段语义变化时整代重建（同 `sessions.rs` 的 `CACHE_VERSION` 做法）
const PROMPT_INDEX_VERSION: u32 = 1;
/// 单文件体积上限：超大文件多为长跑会话，读它的收益不划算（与 `evolution.rs` 同口径）
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// 单条提问入库字符上限：超长粘贴（整张建表 SQL）只留前段，够过滤与展示
const MAX_PROMPT_CHARS: usize = 240;
/// 刷新节流：命令面板每次打开都会要一次列表，2s 内复用内存副本
const REFRESH_THROTTLE: std::time::Duration = std::time::Duration::from_millis(2000);

/// 一条历史提问（前端 `listSessionPrompts` 的返回元素）
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PromptEntry {
    /// 会话文件 id（`--resume` 的入参，也是路由 query.task 的值）
    pub session_id: String,
    /// 会话标题（与侧栏同源：title 槽，缺省用首条提问兜底）
    pub title: String,
    pub cwd: String,
    /// 提问时刻（ms）：前端按它对到消息流里的那条 user 消息
    pub timestamp: i64,
    pub text: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct StoredPrompt {
    timestamp: i64,
    text: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
struct FileEntry {
    mtime: f64,
    size: u64,
    session_id: String,
    title: String,
    cwd: String,
    /// 会话头的 `parentSession` 原值：路径型 = 子代理转录（不参与列表），
    /// id 型 = 用户 fork（参与家族去重）
    parent_id: String,
    prompts: Vec<StoredPrompt>,
}

impl FileEntry {
    fn is_subagent(&self) -> bool {
        self.title.trim_start().starts_with(SUBAGENT_SESSION_PREFIX)
            || self.parent_id.contains('/')
            || self.parent_id.contains('\\')
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
struct PromptIndex {
    version: u32,
    updated_at: f64,
    files: BTreeMap<String, FileEntry>,
}

/// 一行 jsonl 里我们关心的字段（session 头 / title 槽 / user 消息共用一套宽容解析）
#[derive(Deserialize)]
struct SessionLine {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    timestamp: String,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    title: String,
    #[serde(default, rename = "parentSession")]
    parent_session: String,
    #[serde(default)]
    message: Option<LineMessage>,
}

#[derive(Deserialize)]
struct LineMessage {
    #[serde(default)]
    role: String,
    #[serde(default)]
    content: Option<serde_json::Value>,
}

struct IndexState {
    index: Option<PromptIndex>,
    last_refresh: Option<Instant>,
}

static STATE: LazyLock<Mutex<IndexState>> = LazyLock::new(|| {
    Mutex::new(IndexState {
        index: None,
        last_refresh: None,
    })
});

fn home_dir() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }
}

fn index_path() -> Option<PathBuf> {
    Some(
        home_dir()?
            .join(".omp")
            .join("agent")
            .join(".ompdesktop")
            .join("prompts-index.json"),
    )
}

fn now_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

fn load_index() -> Option<PromptIndex> {
    let path = index_path()?;
    let text = fs::read_to_string(&path).ok()?;
    let index: PromptIndex = serde_json::from_str(&text).ok()?;
    (index.version == PROMPT_INDEX_VERSION).then_some(index)
}

fn write_index(index: &PromptIndex) {
    let Some(path) = index_path() else { return };
    let Ok(text) = serde_json::to_string(index) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    // 写失败不影响本次结果：下次刷新重算一遍
    if let Err(error) = atomic_write(&path, text.as_bytes()) {
        log::warn!("提问索引落盘失败：{error}");
    }
}

/// 桶根一层的全部会话文件 + `(mtime, size)`
fn collect_files(root: &Path) -> Vec<(PathBuf, f64, u64)> {
    let mut out = Vec::new();
    let Ok(buckets) = fs::read_dir(root) else {
        return out;
    };
    for bucket in buckets.flatten() {
        if !bucket.path().is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(bucket.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let mtime = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs_f64())
                .unwrap_or(0.0);
            out.push((path, mtime, meta.len()));
        }
    }
    out
}

fn parse_ts(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|value| value.timestamp_millis())
}

/// 提问正文 → 入库文本：剥掉模式指令段与附件标签，折叠所有空白成单行。
///
/// 剥注入与侧栏标题同一口径（`sessions.rs` 的两个 strip 函数），否则搜到的会是
/// 「【完全访问】以下为对话模式设定…」这种系统提示词，而不是用户真正问的话。
fn clean_prompt(raw: &str) -> String {
    let text = strip_mode_directives(raw.trim());
    let text = strip_file_tags(text).unwrap_or(text);
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

fn parse_file(path: &Path, mtime: f64, size: u64) -> Option<FileEntry> {
    if size > MAX_FILE_BYTES {
        log::warn!("跳过超大会话文件（{} 字节）：{}", size, path.display());
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);

    let mut entry = FileEntry {
        mtime,
        size,
        ..Default::default()
    };
    let mut first_prompt = String::new();
    for line in text.lines() {
        // 先按子串预筛：assistant / toolResult 行占八成，整行反序列化它们纯属浪费
        let looks_user = line.contains("\"user\"");
        let looks_header = line.contains("\"type\":\"session\"");
        let looks_title = line.contains("\"type\":\"title\"");
        if !(looks_user || looks_header || looks_title) {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<SessionLine>(line) else {
            continue;
        };
        match parsed.kind.as_str() {
            "session" => {
                if entry.session_id.is_empty() {
                    entry.session_id = parsed.id;
                    entry.cwd = parsed.cwd;
                    entry.parent_id = parsed.parent_session;
                }
            }
            "title" => {
                // omp 会追加改写标题行：后写的覆盖先写的
                if !parsed.title.is_empty() {
                    entry.title = parsed.title;
                }
            }
            "message" => {
                let Some(message) = parsed.message else {
                    continue;
                };
                if message.role != "user" {
                    continue;
                }
                let body = clean_prompt(&message_text(&message.content));
                if body.is_empty() {
                    continue;
                }
                if first_prompt.is_empty() {
                    first_prompt = truncate_chars(&body, 20);
                }
                entry.prompts.push(StoredPrompt {
                    timestamp: parse_ts(&parsed.timestamp).unwrap_or(0),
                    text: truncate_chars(&body, MAX_PROMPT_CHARS),
                });
            }
            _ => {}
        }
    }
    if entry.session_id.is_empty() {
        return None;
    }
    // 标题槽为空：与侧栏同口径，用首条用户提问前 20 字兜底（rpc 模式 omp 不生成标题）
    if entry.title.is_empty() {
        entry.title = first_prompt;
    }
    Some(entry)
}

/// 建/更新索引。旧索引版本不符或损坏时 `load_index` 返回 None，自然整代重建。
fn build_index() -> Result<PromptIndex, String> {
    let root = agent_sessions_dir().ok_or("无法定位用户主目录")?;
    let mut index = load_index().unwrap_or_default();
    if !root.is_dir() {
        return Ok(PromptIndex {
            version: PROMPT_INDEX_VERSION,
            updated_at: now_secs(),
            ..Default::default()
        });
    }

    // 冷扫是纯 IO + 逐行解析：407 个文件串行实测 11.5s（1.25GB）。
    // 按文件分给几个线程并行（不引 rayon：只需按块切一次）；未变文件直接复用索引条目。
    let files_list = collect_files(&root);
    let previous = &index.files;
    let workers = std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(4)
        .clamp(2, 8);
    let chunk = files_list.len().div_ceil(workers).max(1);
    let parsed: Vec<(String, FileEntry)> = std::thread::scope(|scope| {
        let handles: Vec<_> = files_list
            .chunks(chunk)
            .map(|slice| {
                scope.spawn(move || {
                    let mut out = Vec::new();
                    for (path, mtime, size) in slice {
                        let key = path.to_string_lossy().to_string();
                        if let Some(hit) = previous.get(&key).filter(|entry| {
                            (entry.mtime - *mtime).abs() < 0.001 && entry.size == *size
                        }) {
                            out.push((key, hit.clone()));
                            continue;
                        }
                        if let Some(entry) = parse_file(path, *mtime, *size) {
                            out.push((key, entry));
                        }
                    }
                    out
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|handle| handle.join().unwrap_or_default())
            .collect()
    });
    let files: BTreeMap<String, FileEntry> = parsed.into_iter().collect();
    // 内容变了才落盘：文件增删，或任一文件的 (mtime, size) 与索引不符
    let changed = files.len() != index.files.len()
        || files_list.iter().any(|(path, mtime, size)| {
            let key = path.to_string_lossy().to_string();
            match index.files.get(&key) {
                None => true,
                Some(old) => (old.mtime - *mtime).abs() >= 0.001 || old.size != *size,
            }
        });
    if changed {
        index = PromptIndex {
            version: PROMPT_INDEX_VERSION,
            updated_at: now_secs(),
            files,
        };
        write_index(&index);
    } else {
        index.files = files;
    }
    Ok(index)
}

/// 取索引；节流窗口内复用内存副本，否则做一次 stat 增量刷新。
fn ensure_index() -> Result<PromptIndex, String> {
    let mut state = lock(&STATE);
    if let (Some(index), Some(last)) = (state.index.as_ref(), state.last_refresh) {
        if last.elapsed() < REFRESH_THROTTLE {
            return Ok(index.clone());
        }
    }
    let fresh = build_index()?;
    state.index = Some(fresh.clone());
    state.last_refresh = Some(Instant::now());
    Ok(fresh)
}

/// 家族根：沿 `parentSession` 回溯到没有父亲的会话 id。
///
/// omp 的 `--resume` 每次都 fork 一份新文件，同一条提问会在父与副本里各出现一次。
/// 侧栏已按家族折叠，这里也必须同口径去重，否则同一个问题在面板里重复两三行。
fn family_root(
    id: &str,
    parents: &HashMap<String, String>,
    memo: &mut HashMap<String, String>,
) -> String {
    if let Some(hit) = memo.get(id) {
        return hit.clone();
    }
    let mut chain = vec![id.to_string()];
    let mut cursor = id.to_string();
    let root;
    loop {
        let Some(parent) = parents.get(&cursor) else {
            root = chain.pop().unwrap_or_else(|| id.to_string());
            break;
        };
        // 成环（异常数据）：取环上字典序最小者，保证任何入口收敛到同一根
        if chain.iter().any(|seen| seen == parent) || chain.len() > 64 {
            root = chain
                .iter()
                .min()
                .cloned()
                .unwrap_or_else(|| id.to_string());
            break;
        }
        chain.push(parent.clone());
        cursor = parent.clone();
    }
    for member in chain {
        memo.insert(member, root.clone());
    }
    root
}

/// 每个家族只保留 mtime 最新那条（与侧栏 `collapse_family_duplicates` 同口径）
fn kept_entries(index: &PromptIndex) -> Vec<&FileEntry> {
    let mut parents: HashMap<String, String> = HashMap::new();
    for entry in index.files.values() {
        if !entry.parent_id.is_empty() {
            parents.insert(entry.session_id.clone(), entry.parent_id.clone());
        }
    }
    let mut memo = HashMap::new();
    let mut winners: HashMap<String, &FileEntry> = HashMap::new();
    for entry in index.files.values() {
        if entry.is_subagent() {
            continue;
        }
        let root = family_root(&entry.session_id, &parents, &mut memo);
        match winners.get(&root) {
            Some(winner) if winner.mtime >= entry.mtime => {}
            _ => {
                winners.insert(root, entry);
            }
        }
    }
    winners.into_values().collect()
}

/// 全部历史提问（新→旧）。过滤交给命令面板，所以这里不做关键词筛选。
#[tauri::command]
pub async fn list_session_prompts() -> Result<Vec<PromptEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let index = ensure_index()?;
        let mut entries = Vec::new();
        for file in kept_entries(&index) {
            for prompt in &file.prompts {
                entries.push(PromptEntry {
                    session_id: file.session_id.clone(),
                    title: file.title.clone(),
                    cwd: file.cwd.clone(),
                    timestamp: prompt.timestamp,
                    text: prompt.text.clone(),
                });
            }
        }
        entries.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
        Ok(entries)
    })
    .await
    .map_err(|error| format!("提问索引任务失败：{error}"))?
}

/// 启动预热：后台把索引建好，首次打开搜索面板时不必等冷扫。
pub fn start_warmup() {
    tauri::async_runtime::spawn_blocking(move || match ensure_index() {
        Ok(index) => log::info!(
            "提问索引就绪：{} 个会话文件，{} 条提问",
            index.files.len(),
            index
                .files
                .values()
                .map(|entry| entry.prompts.len())
                .sum::<usize>()
        ),
        Err(error) => log::warn!("提问索引构建失败：{error}"),
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omp-prompt-index-{}-{tag}-{}",
            std::process::id(),
            now_secs()
        ));
        fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn write_session(dir: &Path, name: &str, lines: &[String]) -> PathBuf {
        let path = dir.join(name);
        let mut file = fs::File::create(&path).expect("建会话文件");
        for line in lines {
            file.write_all(line.as_bytes()).expect("写");
            file.write_all(b"\n").expect("写换行");
        }
        file.flush().expect("flush");
        path
    }

    fn header(id: &str, cwd: &str) -> String {
        format!("{{\"type\":\"session\",\"id\":\"{id}\",\"cwd\":\"{cwd}\",\"timestamp\":\"2026-11-01T00:00:00.000Z\"}}")
    }

    fn user_line(id: &str, ts: &str, text: &str) -> String {
        format!(
            "{{\"type\":\"message\",\"id\":\"{id}\",\"timestamp\":\"{ts}\",\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"text\",\"text\":{}}}]}}}}",
            serde_json::to_string(text).expect("转义")
        )
    }

    fn assistant_line(ts: &str, text: &str) -> String {
        format!(
            "{{\"type\":\"message\",\"id\":\"a1\",\"timestamp\":\"{ts}\",\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"text\",\"text\":{}}}]}}}}",
            serde_json::to_string(text).expect("转义")
        )
    }

    #[test]
    fn parse_file_keeps_user_prompts_and_strips_directives() {
        let dir = temp_dir("parse");
        let path = write_session(
            &dir,
            "2026-11-01T00-00-00-000Z_aaa.jsonl",
            &[
                "{\"type\":\"title\",\"v\":1,\"title\":\"提问索引\"}".to_string(),
                header("aaa", "F:/demo"),
                user_line(
                    "u1",
                    "2026-11-01T00:00:01.000Z",
                    "【完全访问】以下为对话模式设定，静默生效：无需确认。\n\n真正的问题",
                ),
                assistant_line("2026-11-01T00:00:02.000Z", "助手回复不该进索引"),
            ],
        );
        let entry = parse_file(&path, 1.0, 10).expect("解析会话");
        assert_eq!(entry.session_id, "aaa");
        assert_eq!(entry.title, "提问索引");
        assert_eq!(entry.cwd, "F:/demo");
        assert_eq!(entry.prompts.len(), 1, "助手消息不能进索引");
        assert_eq!(entry.prompts[0].text, "真正的问题");
        assert_eq!(entry.prompts[0].timestamp, 1_793_491_201_000);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn title_falls_back_to_first_prompt_when_slot_missing() {
        let dir = temp_dir("title");
        let path = write_session(
            &dir,
            "2026-11-01T00-00-00-000Z_bbb.jsonl",
            &[
                header("bbb", "F:/demo"),
                user_line("u1", "2026-11-01T00:00:01.000Z", "现在有哪些脚本可用"),
            ],
        );
        let entry = parse_file(&path, 1.0, 10).expect("解析会话");
        assert_eq!(entry.title, "现在有哪些脚本可用");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn long_prompts_are_truncated() {
        let dir = temp_dir("truncate");
        let long = "长".repeat(MAX_PROMPT_CHARS + 50);
        let path = write_session(
            &dir,
            "2026-11-01T00-00-00-000Z_ccc.jsonl",
            &[
                header("ccc", "F:/demo"),
                user_line("u1", "2026-11-01T00:00:01.000Z", &long),
            ],
        );
        let entry = parse_file(&path, 1.0, 10).expect("解析会话");
        assert_eq!(entry.prompts[0].text.chars().count(), MAX_PROMPT_CHARS);
        let _ = fs::remove_dir_all(&dir);
    }

    fn index_of(entries: Vec<FileEntry>) -> PromptIndex {
        let mut index = PromptIndex {
            version: PROMPT_INDEX_VERSION,
            ..Default::default()
        };
        for entry in entries {
            index.files.insert(entry.session_id.clone(), entry);
        }
        index
    }

    fn entry_of(id: &str, mtime: f64, parent: &str, prompts: &[(i64, &str)]) -> FileEntry {
        FileEntry {
            mtime,
            size: 1,
            session_id: id.to_string(),
            title: format!("会话-{id}"),
            cwd: "F:/demo".to_string(),
            parent_id: parent.to_string(),
            prompts: prompts
                .iter()
                .map(|(timestamp, text)| StoredPrompt {
                    timestamp: *timestamp,
                    text: text.to_string(),
                })
                .collect(),
        }
    }

    #[test]
    fn fork_family_keeps_only_newest_copy() {
        let index = index_of(vec![
            entry_of("root", 100.0, "", &[(10, "家族问题")]),
            entry_of("fork", 200.0, "root", &[(10, "家族问题")]),
        ]);
        let kept = kept_entries(&index);
        assert_eq!(kept.len(), 1, "fork 副本与父会话重复，只保留最新一条");
        assert_eq!(kept[0].session_id, "fork");
    }

    #[test]
    fn subagent_sessions_are_hidden() {
        let mut flat = entry_of("sub", 5.0, "", &[(10, "子代理问题")]);
        flat.title = format!("{SUBAGENT_SESSION_PREFIX}actor:run");
        let index = index_of(vec![flat]);
        assert!(kept_entries(&index).is_empty());
    }
}
