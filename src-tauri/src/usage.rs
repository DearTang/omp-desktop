//! 使用统计：扫描全部会话 JSONL，按「日期 × 模型 × 供应商 × 项目」聚合 Token 用量。
//!
//! 数据源：`~/.omp/agent/sessions/<bucket>/<时间戳>_<id>.jsonl`，每行一个事件。
//! - 会话头（`{"type":"session",...,"cwd":"..."}`）给出会话 id 与项目目录；
//! - 统计只取 `message.role == "assistant"` 且带 `usage` 的行，`provider` / `model`
//!   直接取 omp 写入的字段，因此模型与供应商维度无需桌面端维护映射表。
//!
//! 时区：omp 写的是 UTC 毫秒时间戳（`message.timestamp`，缺省回退 `timestamp` 的
//! ISO 串）。这里统一换算成**本地日历日**——旧实现按 UTC 日期分桶，东八区凌晨
//! 的对话会被算进前一天。
//!
//! 性能：按文件 `(mtime, size)` 缓存单会话解析结果，重复刷新只重读变化过的文件；
//! 命令本身走 `spawn_blocking`，不占主线程。
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Local, TimeZone};
use serde::Serialize;

/// 聚合桶：日期 × 模型 × 供应商 × 项目 的用量明细（前端按区间过滤后自行透视）。
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    /// 本地时区日期 YYYY-MM-DD
    pub date: String,
    pub model: String,
    pub provider: String,
    /// 项目目录（会话头的 cwd 全路径；缺失为空串）
    pub project: String,
    /// 未命中缓存的输入 token
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// 思维链 token（已含在 output 内，单独展示）
    pub reasoning: u64,
    /// 计费口径总 token = input + output + cacheRead + cacheWrite
    pub total: u64,
    pub cost: f64,
    /// 聚合到的 assistant 消息条数
    pub messages: u64,
}

/// 会话级汇总（最长聊天时长 / 会话数用）。
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageSession {
    pub id: String,
    pub project: String,
    /// 起始日（本地时区）
    pub date: String,
    /// 起止毫秒时间戳
    pub started_at: i64,
    pub ended_at: i64,
    /// 会话墙钟跨度（毫秒）
    pub duration_ms: i64,
    pub total: u64,
    pub messages: u64,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageStats {
    pub buckets: Vec<UsageBucket>,
    pub sessions: Vec<UsageSession>,
    /// 数据覆盖的日期边界（无数据时为空串）
    pub first_date: String,
    pub last_date: String,
}

/* ---------- JSONL 行结构（宽容解析：字段缺失即默认值） ---------- */

#[derive(serde::Deserialize, Default)]
struct CostNumbers {
    #[serde(default)]
    total: f64,
}

#[derive(serde::Deserialize, Default)]
struct UsageNumbers {
    #[serde(default)]
    input: u64,
    #[serde(default)]
    output: u64,
    #[serde(default, rename = "cacheRead")]
    cache_read: u64,
    #[serde(default, rename = "cacheWrite")]
    cache_write: u64,
    #[serde(default, rename = "reasoningTokens")]
    reasoning: u64,
    #[serde(default, rename = "totalTokens")]
    total_tokens: u64,
    #[serde(default)]
    cost: Option<CostNumbers>,
}

impl UsageNumbers {
    /// 计费口径总量：优先用 omp 给的 `totalTokens`，缺失时退回四项之和。
    fn total(&self) -> u64 {
        let summed = self
            .input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write);
        if self.total_tokens > 0 {
            self.total_tokens.max(summed)
        } else {
            summed
        }
    }
}

#[derive(serde::Deserialize, Default)]
struct MessageEnvelope {
    /// ISO-8601（UTC）时间戳，毫秒时间戳缺失时兜底
    #[serde(default)]
    timestamp: String,
    #[serde(default)]
    message: MessagePayload,
}

#[derive(serde::Deserialize, Default)]
struct MessagePayload {
    #[serde(default)]
    role: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    provider: String,
    #[serde(default)]
    usage: Option<UsageNumbers>,
    /// 毫秒时间戳
    #[serde(default)]
    timestamp: Option<i64>,
}

/// 会话头（`{"type":"session",...,"cwd":"..."}`）。
///
/// 不假定它在首行：omp 会在前面写入 `title` 行，且 title 行可能被就地重写，
/// 因此按 `type` 字段识别（`kind` 用于校验，避免把别的行误当表头）。
#[derive(serde::Deserialize, Default)]
struct SessionHeader {
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    timestamp: String,
}

/// 该行是否可能是会话头（廉价预筛，随后用 serde 校验 `type`）
fn maybe_session_header(line: &str) -> bool {
    line.contains("\"type\"") && line.contains("\"session\"")
}

fn agent_sessions_dir() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(home.join(".omp").join("agent").join("sessions"))
}

/* ---------- 时间换算 ---------- */

/// 毫秒时间戳 → 本地日历日（YYYY-MM-DD）
fn local_date(epoch_ms: i64) -> String {
    match Local.timestamp_millis_opt(epoch_ms) {
        chrono::LocalResult::Single(dt) | chrono::LocalResult::Ambiguous(dt, _) => {
            dt.format("%Y-%m-%d").to_string()
        }
        chrono::LocalResult::None => String::new(),
    }
}

/// ISO-8601 串 → 毫秒时间戳
fn parse_iso_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value).ok().map(|dt| dt.timestamp_millis())
}

/* ---------- 会话解析 ---------- */

/// 单会话解析结果（含缓存判据）
#[derive(Clone)]
struct SessionAgg {
    buckets: Vec<UsageBucket>,
    session: Option<UsageSession>,
    mtime_ms: u64,
    size: u64,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, SessionAgg>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, SessionAgg>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_stamp(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    Some((mtime_ms, meta.len()))
}

/// 解析单个会话文件。任何一行坏数据只跳过该行，不影响整文件。
fn parse_session(path: &Path) -> SessionAgg {
    let (mtime_ms, size) = file_stamp(path).unwrap_or((0, 0));
    let mut agg = SessionAgg { buckets: Vec::new(), session: None, mtime_ms, size };
    let Ok(file) = File::open(path) else { return agg };

    let mut header = SessionHeader::default();
    // (日期, 模型, 供应商, 项目) → 桶
    let mut detail: BTreeMap<(String, String, String, String), UsageBucket> = BTreeMap::new();
    let mut started: Option<i64> = None;
    let mut ended: Option<i64> = None;
    let mut total: u64 = 0;
    let mut messages: u64 = 0;

    // 逐行按字节读，坏行只丢这一行：`lines()` 遇到非法 UTF-8 会 Err，
    // 而 map_while 会就此结束整个迭代，把这个会话的用量历史从第一个坏字节处整个截断。
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        if reader.read_until(b'\n', &mut buf).unwrap_or(0) == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&buf).into_owned();
        let line = line.trim_end_matches(['\n', '\r']);
        // 会话头不一定在首行（前面可能是 title 行），按 type 识别
        if header.kind.is_empty() && maybe_session_header(&line) {
            if let Ok(parsed) = serde_json::from_str::<SessionHeader>(&line) {
                if parsed.kind == "session" {
                    if let Some(ms) = parse_iso_ms(&parsed.timestamp) {
                        started = Some(started.map_or(ms, |current| current.min(ms)));
                        ended = Some(ended.map_or(ms, |current| current.max(ms)));
                    }
                    header = parsed;
                }
            }
        }
        // 只处理带 usage 的行：绝大多数内容行没有该字段，先做廉价子串过滤
        if !line.contains("\"usage\"") {
            continue;
        }
        let Ok(envelope) = serde_json::from_str::<MessageEnvelope>(&line) else { continue };
        if envelope.message.role != "assistant" {
            continue;
        }
        let Some(usage) = envelope.message.usage else { continue };
        let tokens = usage.total();
        if tokens == 0 {
            continue;
        }
        let epoch_ms = envelope
            .message
            .timestamp
            .or_else(|| parse_iso_ms(&envelope.timestamp));
        if let Some(ms) = epoch_ms {
            started = Some(started.map_or(ms, |current| current.min(ms)));
            ended = Some(ended.map_or(ms, |current| current.max(ms)));
        }
        let date = epoch_ms.map(local_date).unwrap_or_default();
        let model = if envelope.message.model.is_empty() { "unknown".to_string() } else { envelope.message.model };
        let provider = if envelope.message.provider.is_empty() {
            "unknown".to_string()
        } else {
            envelope.message.provider
        };
        let key = (date.clone(), model.clone(), provider.clone(), header.cwd.clone());
        let entry = detail.entry(key).or_insert_with(|| UsageBucket {
            date,
            model,
            provider,
            project: header.cwd.clone(),
            ..Default::default()
        });
        entry.input = entry.input.saturating_add(usage.input);
        entry.output = entry.output.saturating_add(usage.output);
        entry.cache_read = entry.cache_read.saturating_add(usage.cache_read);
        entry.cache_write = entry.cache_write.saturating_add(usage.cache_write);
        entry.reasoning = entry.reasoning.saturating_add(usage.reasoning);
        entry.total = entry.total.saturating_add(tokens);
        entry.cost += usage.cost.as_ref().map_or(0.0, |cost| cost.total);
        entry.messages += 1;
        total = total.saturating_add(tokens);
        messages += 1;
    }
    let session_id = if header.id.is_empty() {
        path.file_stem().and_then(|stem| stem.to_str()).unwrap_or_default().to_string()
    } else {
        header.id
    };

    agg.buckets = detail.into_values().collect();
    if messages > 0 {
        let started_at = started.unwrap_or(0);
        let ended_at = ended.unwrap_or(started_at);
        agg.session = Some(UsageSession {
            id: session_id,
            project: header.cwd,
            date: local_date(started_at),
            started_at,
            ended_at,
            duration_ms: ended_at.saturating_sub(started_at),
            total,
            messages,
        });
    }
    agg
}

/// 遍历会话目录 + 缓存复用，合并出全局桶与会话清单。
fn scan(root: &Path) -> (Vec<UsageBucket>, Vec<UsageSession>) {
    let mut files: Vec<PathBuf> = Vec::new();
    if root.is_dir() {
        if let Ok(entries) = fs::read_dir(root) {
            for bucket in entries.flatten() {
                let bucket_path = bucket.path();
                if !bucket_path.is_dir() {
                    continue;
                }
                let Ok(children) = fs::read_dir(&bucket_path) else { continue };
                for child in children.flatten() {
                    let path = child.path();
                    if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
                        files.push(path);
                    }
                }
            }
        }
    }

    let mut merged: BTreeMap<(String, String, String, String), UsageBucket> = BTreeMap::new();
    let mut sessions: Vec<UsageSession> = Vec::new();

    let guard = cache().lock();
    let mut cache_guard = match guard {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    for path in &files {
        let stamp = file_stamp(path).unwrap_or((0, 0));
        let cached = cache_guard
            .get(path)
            .filter(|entry| (entry.mtime_ms, entry.size) == stamp)
            .cloned();
        let agg = cached.unwrap_or_else(|| {
            let parsed = parse_session(path);
            cache_guard.insert(path.clone(), parsed.clone());
            parsed
        });
        if let Some(session) = agg.session {
            sessions.push(session);
        }
        for bucket in agg.buckets {
            let key = (
                bucket.date.clone(),
                bucket.model.clone(),
                bucket.provider.clone(),
                bucket.project.clone(),
            );
            let entry = merged.entry(key).or_insert_with(|| UsageBucket {
                date: bucket.date.clone(),
                model: bucket.model.clone(),
                provider: bucket.provider.clone(),
                project: bucket.project.clone(),
                ..Default::default()
            });
            entry.input = entry.input.saturating_add(bucket.input);
            entry.output = entry.output.saturating_add(bucket.output);
            entry.cache_read = entry.cache_read.saturating_add(bucket.cache_read);
            entry.cache_write = entry.cache_write.saturating_add(bucket.cache_write);
            entry.reasoning = entry.reasoning.saturating_add(bucket.reasoning);
            entry.total = entry.total.saturating_add(bucket.total);
            entry.cost += bucket.cost;
            entry.messages += bucket.messages;
        }
    }
    // 文件已删除：清掉对应缓存，避免无限增长
    cache_guard.retain(|path, _| path.exists());
    drop(cache_guard);

    (merged.into_values().collect(), sessions)
}

fn get_usage_stats_impl() -> Result<UsageStats, String> {
    let root = agent_sessions_dir().ok_or("无法定位用户主目录")?;
    let (buckets, mut sessions) = scan(&root);
    sessions.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    let first_date = buckets.iter().map(|bucket| bucket.date.clone()).min().unwrap_or_default();
    let last_date = buckets.iter().map(|bucket| bucket.date.clone()).max().unwrap_or_default();
    Ok(UsageStats { buckets, sessions, first_date, last_date })
}

/// 会扫描全部会话文件：异步 + spawn_blocking，避免首次统计冻结 UI 线程。
#[tauri::command]
pub async fn get_usage_stats() -> Result<UsageStats, String> {
    tauri::async_runtime::spawn_blocking(get_usage_stats_impl)
        .await
        .map_err(|e| format!("用量统计任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 总量优先取_totaltokens_缺失时求和() {
        let summed = UsageNumbers { input: 10, output: 20, cache_read: 30, ..Default::default() };
        assert_eq!(summed.total(), 60);

        let explicit =
            UsageNumbers { input: 10, output: 20, cache_read: 30, total_tokens: 999, ..Default::default() };
        assert_eq!(explicit.total(), 999);
    }

    #[test]
    fn 本地日期换算与_iso_解析() {
        let ms = parse_iso_ms("2026-09-17T02:03:59.084Z").expect("可解析 ISO");
        let date = local_date(ms);
        // 具体日期随运行机器时区变化，这里只校验形状
        assert_eq!(date.len(), 10);
        assert_eq!(&date[4..5], "-");
        assert!(parse_iso_ms("not-a-date").is_none());
    }

    #[test]
    fn 解析会话文件聚合到日期模型供应商项目() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-usage-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("sample.jsonl");
        // 首行是与真实会话一致的 title 行：会话头在第 2 行，用于守护「按 type 识别表头」
        let lines = [
            r#"{"type":"title","v":1,"title":"打招呼","source":"user","pad":"   "}"#,
            r#"{"type":"session","version":1,"id":"sess-1","timestamp":"2026-09-17T02:00:00.000Z","cwd":"F:\\proj"}"#,
            r#"{"type":"message","timestamp":"2026-09-17T02:00:01.000Z","message":{"role":"user","content":"hi"}}"#,
            r#"{"type":"message","timestamp":"2026-09-17T02:00:02.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu-coding-plan","usage":{"input":10,"output":5,"cacheRead":90,"cacheWrite":0,"totalTokens":105,"reasoningTokens":2,"cost":{"total":0.5}}}}"#,
            r#"{"type":"message","timestamp":"2026-09-17T02:00:09.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu-coding-plan","usage":{"input":4,"output":6,"cacheRead":0,"cacheWrite":8,"totalTokens":18,"reasoningTokens":1,"cost":{"total":0.25}}}}"#,
        ];
        fs::write(&file, lines.join("\n")).expect("写测试会话");

        let agg = parse_session(&file);
        assert_eq!(agg.buckets.len(), 1, "同日期同模型同供应商同项目应合并为一个桶");
        let bucket = &agg.buckets[0];
        assert_eq!(bucket.model, "glm-5.1");
        assert_eq!(bucket.provider, "zhipu-coding-plan");
        assert_eq!(bucket.project, "F:\\proj");
        assert_eq!(bucket.input, 14);
        assert_eq!(bucket.output, 11);
        assert_eq!(bucket.cache_read, 90);
        assert_eq!(bucket.cache_write, 8);
        assert_eq!(bucket.reasoning, 3);
        assert_eq!(bucket.total, 123);
        assert_eq!(bucket.messages, 2);
        assert!((bucket.cost - 0.75).abs() < f64::EPSILON);

        let session = agg.session.expect("有用量记录则有会话汇总");
        assert_eq!(session.id, "sess-1", "会话头不在首行时也要能取到 id");
        assert_eq!(session.project, "F:\\proj");
        assert_eq!(session.total, 123);
        assert_eq!(session.messages, 2);
        assert_eq!(session.date, local_date(parse_iso_ms("2026-09-17T02:00:00.000Z").unwrap()));
        // 起点取会话头时间（02:00:00），终点取最后一条用量消息（02:00:09）
        assert_eq!(session.duration_ms, 9_000);

        let _ = fs::remove_dir_all(&dir);
    }
}
