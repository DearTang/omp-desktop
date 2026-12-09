//! 使用统计：扫描全部会话 JSONL，按「日期 × 模型 × 供应商 × 项目」聚合 Token 用量。
//!
//! 数据源：`~/.omp/agent/sessions/<bucket>/<时间戳>_<id>.jsonl`，每行一个事件。
//! - 会话头（`{"type":"session",...,"cwd":"..."}`）给出会话 id 与项目目录；
//! - 统计只取 `message.role == "assistant"` 且带 `usage` 的行，`provider` / `model`
//!   直接取 omp 写入的字段，因此模型与供应商维度无需桌面端维护映射表；
//! - 子智能体转录写在**父会话同名目录**里（`<bucket>/<stem>/<Agent>.jsonl`），
//!   同样计入日期 / 模型 / 项目用量，但只计 token、不计对话条数，也不单独成为一条会话。
//!
//! 时区：omp 写的是 UTC 毫秒时间戳（`message.timestamp`，缺省回退 `timestamp` 的
//! ISO 串）。这里统一换算成**本地日历日**——旧实现按 UTC 日期分桶，东八区凌晨
//! 的对话会被算进前一天。
//!
//! 账本口径：会话文件被删除（回收站彻底删除 / 到期清理）时，该文件当时聚合出的
//! 桶会搬进 `.ompdesktop/usage-archive.json`，之后继续计入总量。花掉的 token
//! 不该因为清了本地会话记录而消失——provider 那头照常计费，本地统计缩水会让
//! 「费用」这一列与实际账单对不上。omp 自己删文件桌面端管不到，那部分仍会消失。
//!
//! 性能：按文件 `(mtime, size)` 缓存单文件解析结果（原始用量行），重复刷新只重读
//! 变化过的文件；命令本身走 `spawn_blocking`，不占主线程。
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Local, TimeZone};
use serde::{Deserialize, Serialize};

use crate::lock_util::lock;

/// 聚合桶：日期 × 模型 × 供应商 × 项目 的用量明细（前端按区间过滤后自行透视）。
#[derive(Serialize, Deserialize, Clone, Default)]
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
    /// true = 来自已删除的会话文件（账本留存）。前端只用于标注。
    #[serde(default)]
    pub archived: bool,
}

/// 会话级汇总（最长聊天时长 / 会话数用）。
#[derive(Serialize, Clone, Default, Debug)]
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
    /// omp 为每条消息铸的 id。实测 assistant 行必带（92255 条 usage 行里 0 条缺失），
    /// 且跨会话副本逐字节相同 —— 这是「同一批调用是否已被计入」的唯一判据。
    #[serde(default)]
    id: String,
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

/// 路径是否真在会话目录里。
///
/// `archive_subagent_usage` 由巡检线程调用，必须挡住「临时目录里的测试文件」：
/// 测试删的是 `%TEMP%` 下的假会话，不设防就会把幽灵桶写进用户真账本
/// （历史事故：账本里留着一批 `ompdesktop-usage-dup-*` 的测试路径）。
fn under_agent_sessions(path: &Path) -> bool {
    #[cfg(test)]
    if let Some(root) = USAGE_ROOT_OVERRIDE.with(|root| root.borrow().clone()) {
        return path.starts_with(root);
    }
    let Some(root) = agent_sessions_dir() else {
        return false;
    };
    if path.starts_with(&root) {
        return true;
    }
    // 巡检的 root 可能是 canonicalize 过的（Windows 长路径带 `\\?\`）
    root.canonicalize()
        .map(|canonical| path.starts_with(canonical))
        .unwrap_or(false)
}

#[cfg(test)]
thread_local! {
    static USAGE_ROOT_OVERRIDE: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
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
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/* ---------- 会话解析 ---------- */

/// 一条被计入的 assistant 消息（去重与聚合的最小单位）。
#[derive(Serialize, Deserialize, Clone)]
struct UsageRow {
    /// omp 消息 id（去重键）。空串 = 不去重。
    id: String,
    /// 消息时刻（毫秒）。会话起止、时长与日期分桶都按它算。
    at: Option<i64>,
    /// 该条消息的用量。`date` / `model` / `provider` / `project` 已填好，`messages` 恒为 1。
    bucket: UsageBucket,
}

/// 单会话解析结果（含缓存判据）。
///
/// **存原始行而不是聚合桶**：合并时要按「消息 id 是否已在更早的文件里计过」逐行决定
/// 去留，聚合后的桶没法再拆回单条。这也是缓存能继续生效的原因——本结构是**单文件**
/// 的纯函数结果，与去重顺序无关，`(mtime, size)` 未变就能直接复用。
#[derive(Clone)]
struct SessionAgg {
    rows: Vec<UsageRow>,
    /// 会话头的 id（缺失时退化成文件名 stem）
    session_id: String,
    /// 会话头的 cwd（项目维度）
    project: String,
    /// 会话头时间（毫秒）
    header_ms: Option<i64>,
    mtime_ms: u64,
    size: u64,
}

fn cache() -> &'static Mutex<HashMap<PathBuf, SessionAgg>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, SessionAgg>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 账本（`usage-archive.json`）的读-改-写锁。
///
/// 账本是整份 JSON，写入路径有三处：扫描发现文件消失、文件恢复时撤账、
/// 巡检删除子智能体转录前入账。后两者跑在独立线程（`start_subagent_prune_loop`），
/// 与 30 秒一次的统计扫描并发时不加锁会互相用陈旧快照覆盖（丢账）。
static ARCHIVE_LOCK: Mutex<()> = Mutex::new(());

/* ---------- 已删除会话的用量账本 ---------- */

/// 账本落点：与会话数据同盘，不在桶里（否则下次扫描会把它当成会话文件）。
///
/// 测试可注入（见 `usage_archive_root_override`）：真实落点由 HOME 推导，
/// 而测试跑在临时目录里，若不改这里就会把测试数据写进用户真账本。
fn usage_archive_path() -> Option<PathBuf> {
    if let Some(root) = usage_archive_root_override() {
        return Some(root);
    }
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(
        home.join(".omp")
            .join("agent")
            .join(".ompdesktop")
            .join("usage-archive.json"),
    )
}

/// 测试专用覆写（**线程级**，仅 `#[cfg(test)]` 编译）。
///
/// 线程级而非进程级：测试默认并行跑，进程级全局会被并行的用例互相覆盖，
/// 表现为「单跑通过、并行失败」的随机失败。
#[cfg(test)]
fn usage_archive_root_override() -> Option<PathBuf> {
    USAGE_ARCHIVE_ROOT.with(|root| root.borrow().clone())
}

#[cfg(not(test))]
fn usage_archive_root_override() -> Option<PathBuf> {
    None
}

#[cfg(test)]
thread_local! {
    static USAGE_ARCHIVE_ROOT: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// 账本的磁盘形态：文件路径 → 该文件最后一次解析出的用量行。
///
/// **存行而不是聚合桶**：去重是按 `message.id` 逐行判的，聚合后的桶丢掉了 id，
/// 就没法判断「这条用量是不是已被另一个会话文件计过」——那把复制会话删掉后再读，
/// 副本的用量会重新冒出来，正是本次修复要消灭的那类重复计。用路径做键而不是会话
/// id：删除时手里只有文件路径，且副本各有各的路径，按路径记才不会把两条会话混成一份。
#[derive(Serialize, Deserialize, Default)]
struct UsageArchive {
    #[serde(default)]
    by_file: HashMap<String, Vec<UsageRow>>,
}

/// 读账本。任何坏数据都退化成空账本——账本是可重算的缓存，空账本只意味着
/// 已删除那部分用量不计（与加这个功能之前一致），比让半截 JSON 一直错下去安全。
fn read_usage_archive() -> UsageArchive {
    let Some(path) = usage_archive_path() else {
        return UsageArchive::default();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return UsageArchive::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

/// 写账本：临时文件 + rename（同 `sessions.rs` 账本口径，强杀不留半截 JSON）。
fn write_usage_archive(archive: &UsageArchive) {
    let Some(path) = usage_archive_path() else {
        return;
    };
    let Ok(text) = serde_json::to_string(archive) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let temp = path.with_extension("json.tmp");
    if fs::write(&temp, text).is_err() {
        let _ = fs::remove_file(&temp);
        return;
    }
    if fs::rename(&temp, &path).is_err() {
        let _ = fs::remove_file(&temp);
    }
}

/// 把已消失的会话文件的用量搬进账本（`scan` 在遍历结束后调用）。
///
/// 只在文件**确实不见了**时入账：mtime/size 变了说明同一文件被追加或重写，
/// 走正常重解析即可，不该入账。没有用量行的文件（纯提问没回复）跳过——入一份空
/// 记录只会让账本无界增长，对统计没有任何贡献。
fn archive_missing_files(present: &[PathBuf], cache_guard: &mut HashMap<PathBuf, SessionAgg>) {
    let missing: Vec<PathBuf> = cache_guard
        .keys()
        .filter(|path| !present.contains(path))
        .cloned()
        .collect();
    if missing.is_empty() {
        return;
    }
    let _guard = lock(&ARCHIVE_LOCK);
    let mut archive = read_usage_archive();
    let mut archived = 0usize;
    for path in missing {
        let empty = cache_guard.get(&path).is_none_or(|agg| agg.rows.is_empty());
        // 入账后即可从解析缓存里去掉：文件已不在，留着只会让下次扫描反复判定「缺失」
        let Some(agg) = cache_guard.remove(&path) else {
            continue;
        };
        if empty {
            continue;
        }
        archive
            .by_file
            .insert(path.to_string_lossy().to_string(), agg.rows);
        archived += 1;
    }
    if archived > 0 {
        write_usage_archive(&archive);
        log::info!("已删除会话的用量入账：{archived} 个文件");
    }
}

/// 账本里的文件又回来了（回收站恢复、或同路径重新生成）：撤掉对应条目，
/// 否则同一条用量会被活文件与账本各计一次。
fn unarchive_revived_files(present: &[PathBuf]) {
    let _guard = lock(&ARCHIVE_LOCK);
    let mut archive = read_usage_archive();
    let before = archive.by_file.len();
    archive
        .by_file
        .retain(|path, _| !present.contains(&PathBuf::from(path)));
    if archive.by_file.len() != before {
        write_usage_archive(&archive);
    }
}

/// 子智能体转录被删除前，把它的用量搬进账本。
///
/// `scan` 只认盘上还存在的文件；巡检（`sessions::prune_subagent_sessions`）在
/// 应用启动时就先跑一轮，可能早于首次统计扫描 —— 不先入账，这批 token 会永久消失
/// （子代理转录闲置 24h 即删，且不参与任何别的累计）。
///
/// `nested` 与 `scan` 同口径：嵌套转录只计 token，不计对话条数。
pub(crate) fn archive_subagent_usage(path: &Path, nested: bool) {
    if !under_agent_sessions(path) {
        return;
    }
    let mut agg = parse_session(path);
    if agg.rows.is_empty() {
        return;
    }
    if nested {
        for row in &mut agg.rows {
            row.bucket.messages = 0;
        }
    }
    let _guard = lock(&ARCHIVE_LOCK);
    let mut archive = read_usage_archive();
    // 同一路径覆盖写：扫描侧若已把这份文件记为「消失」，内容相同，不会重复计。
    archive
        .by_file
        .insert(path.to_string_lossy().to_string(), agg.rows);
    write_usage_archive(&archive);
}

/// 把账本里的行并入结果，走与活文件**完全相同**的去重规则。
///
/// 顺序固定在活文件之后：同一条消息在某个活文件里出现过，就归那个文件计
/// （项目 / 日期 / 模型都以它为准），账本只补「任何活文件里都没有」的那部分。
///
/// 只累加一次：账本那部分并入 `merged` 后，给对应的桶打上 `archived` 标记。
/// 之前同一份数据被分别累加进「带标记的归档桶」和「全局桶」两处，两份数字
/// 各自维护——将来哪一侧改了累加逻辑就会漂移。现在全局桶是唯一的事实来源，
/// 「归档」只是它身上的一个布尔标记。
fn merge_archive_into(
    merged: &mut BTreeMap<(String, String, String, String), UsageBucket>,
    seen_ids: &mut HashSet<String>,
    archive: &UsageArchive,
) {
    // 账本条目按路径排序：否则同一份数据每次刷新的合并顺序可能不同，
    // 而 BTreeMap 的插入顺序不影响键序、只影响 `archived` 标记落在哪一桶上。
    let mut files: Vec<&String> = archive.by_file.keys().collect();
    files.sort();
    for file in files {
        for row in &archive.by_file[file] {
            if !row.id.is_empty() && !seen_ids.insert(row.id.clone()) {
                continue;
            }
            let bucket = &row.bucket;
            let key = (
                bucket.date.clone(),
                bucket.model.clone(),
                bucket.provider.clone(),
                bucket.project.clone(),
            );
            // 累加进全局桶：总量、区间统计、日期边界都该包含这部分
            let entry = merged.entry(key).or_insert_with(|| UsageBucket {
                date: bucket.date.clone(),
                model: bucket.model.clone(),
                provider: bucket.provider.clone(),
                project: bucket.project.clone(),
                ..Default::default()
            });
            add_bucket(entry, bucket);
            // 标记「这个桶含已删除会话的用量」：前端据此给项目加「含已删除会话」角标。
            // 桶里可能同时含存活会话与账本两部分的用量——那也该标（含 = 「有一部分来自」）。
            entry.archived = true;
        }
    }
}

/// 把一份用量累加进目标桶。合并的两个去处（全局 / 归档）共用这一份逻辑。
fn add_bucket(target: &mut UsageBucket, source: &UsageBucket) {
    target.input = target.input.saturating_add(source.input);
    target.output = target.output.saturating_add(source.output);
    target.cache_read = target.cache_read.saturating_add(source.cache_read);
    target.cache_write = target.cache_write.saturating_add(source.cache_write);
    target.reasoning = target.reasoning.saturating_add(source.reasoning);
    target.total = target.total.saturating_add(source.total);
    target.cost += source.cost;
    target.messages += source.messages;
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
///
/// 本函数是**单文件**的纯函数：结果与其它文件、与去重顺序无关，因此可以被
/// `(mtime, size)` 缓存安全复用。跨文件去重在 `scan` 合并时做。
fn parse_session(path: &Path) -> SessionAgg {
    let (mtime_ms, size) = file_stamp(path).unwrap_or((0, 0));
    let mut agg = SessionAgg {
        rows: Vec::new(),
        session_id: String::new(),
        project: String::new(),
        header_ms: None,
        mtime_ms,
        size,
    };
    let Ok(file) = File::open(path) else {
        return agg;
    };

    let mut header = SessionHeader::default();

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
        if header.kind.is_empty() && maybe_session_header(line) {
            if let Ok(parsed) = serde_json::from_str::<SessionHeader>(line) {
                if parsed.kind == "session" {
                    agg.header_ms = parse_iso_ms(&parsed.timestamp);
                    header = parsed;
                }
            }
        }
        // 只处理带 usage 的行：绝大多数内容行没有该字段，先做廉价子串过滤
        if !line.contains("\"usage\"") {
            continue;
        }
        let Ok(envelope) = serde_json::from_str::<MessageEnvelope>(line) else {
            continue;
        };
        if envelope.message.role != "assistant" {
            continue;
        }
        let Some(usage) = envelope.message.usage else {
            continue;
        };
        let tokens = usage.total();
        if tokens == 0 {
            continue;
        }
        let at = envelope
            .message
            .timestamp
            .or_else(|| parse_iso_ms(&envelope.timestamp));
        let date = at.map(local_date).unwrap_or_default();
        let model = if envelope.message.model.is_empty() {
            "unknown".to_string()
        } else {
            envelope.message.model
        };
        let provider = if envelope.message.provider.is_empty() {
            "unknown".to_string()
        } else {
            envelope.message.provider
        };
        // 只留原始行：聚合留给 `scan` 的合并阶段做（跨文件去重只能按行判定）。
        agg.rows.push(UsageRow {
            id: envelope.id,
            at,
            bucket: UsageBucket {
                date,
                model,
                provider,
                project: header.cwd.clone(),
                input: usage.input,
                output: usage.output,
                cache_read: usage.cache_read,
                cache_write: usage.cache_write,
                reasoning: usage.reasoning,
                total: tokens,
                cost: usage.cost.as_ref().map_or(0.0, |cost| cost.total),
                messages: 1,
                archived: false,
            },
        });
    }
    agg.session_id = if header.id.is_empty() {
        path.file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or_default()
            .to_string()
    } else {
        header.id
    };
    agg.project = header.cwd;
    agg
}

/// 待扫描的会话文件：顶层是父会话，父会话同名目录里的是子智能体转录。
struct ScanFile {
    path: PathBuf,
    nested: bool,
}

/// 收集会话文件（两层：`<bucket>/*.jsonl` 与 `<bucket>/<stem>/*.jsonl`）。
///
/// 排序必须是确定的：`read_dir` 不保证顺序，若按 inode / 哈希序走，哪个副本被当成
/// 「首次」会漂移，同一条用量今天算这个项目、明天算那个项目。父文件
/// `<stem>.jsonl` 的字典序在同名目录 `<stem>/...` 之前（`.` < `/`），
/// 所以嵌套转录按父会话先于子文件的顺序参与去重。
fn collect_files(root: &Path) -> Vec<ScanFile> {
    let mut files: Vec<ScanFile> = Vec::new();
    if !root.is_dir() {
        return files;
    }
    let Ok(buckets) = fs::read_dir(root) else {
        return files;
    };
    for bucket in buckets.flatten() {
        let bucket_path = bucket.path();
        if !bucket_path.is_dir() {
            continue;
        }
        let Ok(children) = fs::read_dir(&bucket_path) else {
            continue;
        };
        for child in children.flatten() {
            let path = child.path();
            if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
                files.push(ScanFile {
                    path,
                    nested: false,
                });
                continue;
            }
            if !path.is_dir() {
                continue;
            }
            let Ok(kids) = fs::read_dir(&path) else {
                continue;
            };
            for kid in kids.flatten() {
                let path = kid.path();
                if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
                    files.push(ScanFile { path, nested: true });
                }
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// 遍历会话目录，按「日期 × 模型 × 供应商 × 项目」合并出全局桶与会话清单。
///
/// 副本去重：复制会话（桌面端 `copy_session`）与 fork / `--resume`（omp）都会把同一批
/// assistant 消息写进新文件，`message.id` 与整行字节都相同。只按文件聚合等于把同一次
/// 真实调用记两遍（实测本机 91,087 行 usage 里 18,755 行是跨文件重复，总量虚高 35%）。
/// 这里按文件名序遍历（文件名前缀是创建时刻，字典序即时间序），同一 message id 只认
/// **第一个**文件里的那行，后续副本里重复出现的行整行跳过。
///
/// 子智能体转录（`<bucket>/<stem>/<Agent>.jsonl`）同样参与去重并计入 token 桶，
/// 但 `messages` 记 0（对话条数仍按父会话的 assistant 行算），也不单独产出会话条目；
/// 其 token 累加到父会话条目的 `total` 上，这样「会话数」不会被每个子代理撑爆。
///
/// 缓存仍然有效：`parse_session` 是单文件纯函数，去重在合并阶段按行做，所以
/// `(mtime, size)` 未变的文件直接复用缓存的行列表即可。
///
/// 账本里并入的用量（来自已删除的会话）并进全局桶，并在受影响的桶上打
/// `archived` 标记——前端据此标注「含已删除会话」，不再单独维护第二份数字。
fn scan(root: &Path) -> (Vec<UsageBucket>, Vec<UsageSession>) {
    let files = collect_files(root);
    let present: Vec<PathBuf> = files.iter().map(|file| file.path.clone()).collect();

    let mut merged: BTreeMap<(String, String, String, String), UsageBucket> = BTreeMap::new();
    let mut sessions: Vec<UsageSession> = Vec::new();
    // 已计入过的 assistant 消息 id（跨文件）。空 id 不去重：omp 若哪天不写 id，
    // 退化成旧行为（重复计数）也比漏计一整批真实用量安全。
    let mut seen_ids: HashSet<String> = HashSet::new();
    // 子智能体转录 token 按父会话目录暂存，父文件处理完后再折进它的会话条目
    let mut child_tokens: HashMap<PathBuf, u64> = HashMap::new();
    let mut session_of_dir: HashMap<PathBuf, usize> = HashMap::new();
    let mut cache_guard = lock(cache());
    // 账本里活过来的文件先撤账：恢复的会话由正常路径计，不能与账本各计一次
    unarchive_revived_files(&present);
    for ScanFile { path, nested } in &files {
        let stamp = file_stamp(path).unwrap_or((0, 0));
        let cached = cache_guard
            .get(path)
            .filter(|entry| (entry.mtime_ms, entry.size) == stamp)
            .cloned();
        let mut agg = cached.unwrap_or_else(|| {
            let parsed = parse_session(path);
            cache_guard.insert(path.clone(), parsed.clone());
            parsed
        });

        // 逐行决定去留，再合并进全局桶。drain 而不是 iter：缓存命中的那份
        // agg 也被移动，省掉每行的 id / 桶字段 clone（实测单文件最多 1800+ 行）。
        let mut started_at = agg.header_ms;
        let mut ended_at = agg.header_ms;
        let mut total: u64 = 0;
        let mut messages: u64 = 0;
        for row in agg.rows.drain(..) {
            if !row.id.is_empty() && !seen_ids.insert(row.id) {
                continue;
            }
            if let Some(at) = row.at {
                started_at = Some(started_at.map_or(at, |current| current.min(at)));
                ended_at = Some(ended_at.map_or(at, |current| current.max(at)));
            }
            let mut bucket = row.bucket;
            // 子智能体转录只贡献 token：`messages` 是「对话条数」，子代理回合
            // 会把次数撑到与用户实际提问无关的量级。
            if *nested {
                bucket.messages = 0;
            }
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
            add_bucket(entry, &bucket);
            total = total.saturating_add(bucket.total);
            messages = messages.saturating_add(bucket.messages);
        }
        if *nested {
            if total > 0 {
                if let Some(dir) = path.parent() {
                    *child_tokens.entry(dir.to_path_buf()).or_default() += total;
                }
            }
            continue;
        }
        // 整份文件都是别人历史的副本：不产出会话条目（侧栏把它折叠成一条，
        // 统计也不该把它算成一场独立的对话）
        if messages == 0 {
            continue;
        }
        let from = started_at.unwrap_or(0);
        let to = ended_at.unwrap_or(from);
        sessions.push(UsageSession {
            id: agg.session_id.clone(),
            project: agg.project.clone(),
            date: local_date(from),
            started_at: from,
            ended_at: to,
            duration_ms: to.saturating_sub(from),
            total,
            messages,
        });
        session_of_dir.insert(path.with_extension(""), sessions.len() - 1);
    }
    // 子智能体的 token 折进父会话（会话列表里只有父会话一条，总量含子代理）
    for (dir, extra) in child_tokens {
        if let Some(index) = session_of_dir.get(&dir) {
            sessions[*index].total = sessions[*index].total.saturating_add(extra);
        }
    }
    // 已消失的会话文件：把用量搬进账本后再清缓存（顺序不能反，反了就没有可入账的数据）
    archive_missing_files(&present, &mut cache_guard);
    // 账本（已删除会话留下的用量）按同一套去重规则并入全局桶，
    // 并给受影响的桶打上 `archived` 标记（前端据此标注「含已删除会话」）
    let archive = read_usage_archive();
    merge_archive_into(&mut merged, &mut seen_ids, &archive);
    cache_guard.retain(|path, _| path.exists());
    drop(cache_guard);

    (merged.into_values().collect(), sessions)
}

fn get_usage_stats_impl() -> Result<UsageStats, String> {
    let root = agent_sessions_dir().ok_or("无法定位用户主目录")?;
    let (buckets, mut sessions) = scan(&root);
    sessions.sort_by_key(|session| std::cmp::Reverse(session.started_at));
    // 日期边界取全局桶：账本那部分已并入其中
    let first_date = buckets
        .iter()
        .map(|bucket| bucket.date.clone())
        .min()
        .unwrap_or_default();
    let last_date = buckets
        .iter()
        .map(|bucket| bucket.date.clone())
        .max()
        .unwrap_or_default();
    Ok(UsageStats {
        buckets,
        sessions,
        first_date,
        last_date,
    })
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
    use std::sync::Mutex;

    /// 串行闸门：下面几个用例共用**进程级**解析缓存 `cache()`，
    /// 并行跑时互相把对方的临时目录判成「消失的文件」并入账
    /// （表现为单跑通过、并行失败的随机数）。
    ///
    /// 用一把测试专用锁把它们串起来：先拿到锁再进用例，全程持有到用例结束。
    static SERIAL: Mutex<()> = Mutex::new(());

    /// 账本隔离：把落点改到本次测试自己的临时目录，并清空进程级解析缓存。
    ///
    /// 两件事都必须做：
    /// 1. 不改落点，测试里「删除会话」会把临时目录的消失文件写进
    ///    `~/.omp/agent/.ompdesktop/usage-archive.json`——用户真账本被污染，
    ///    下次真实统计会把这些幽灵桶算进去（已经踩过一次）。
    /// 2. 不清缓存，前一个测试删掉的临时目录会留在 `cache()` 里，本测试的
    ///    `scan` 把它们判定成「消失的文件」并入账，于是别处的用例数据渗进来
    ///    （实测 `副本里的重复消息不重复计入` 因此多出 10 token）。
    fn isolate_usage_archive(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-usage-archive-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建账本隔离目录");
        let path = dir.join("usage-archive.json");
        USAGE_ARCHIVE_ROOT.with(|root| *root.borrow_mut() = Some(path.clone()));
        lock(cache()).clear();
        path
    }

    fn restore_usage_archive_root() {
        USAGE_ARCHIVE_ROOT.with(|root| *root.borrow_mut() = None);
    }

    #[test]
    fn 总量优先取_totaltokens_缺失时求和() {
        let summed = UsageNumbers {
            input: 10,
            output: 20,
            cache_read: 30,
            ..Default::default()
        };
        assert_eq!(summed.total(), 60);

        let explicit = UsageNumbers {
            input: 10,
            output: 20,
            cache_read: 30,
            total_tokens: 999,
            ..Default::default()
        };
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
        assert_eq!(agg.rows.len(), 2, "只收带 usage 的 assistant 行");
        assert_eq!(agg.session_id, "sess-1", "会话头不在首行时也要能取到 id");
        assert_eq!(agg.project, "F:\\proj");
        // 每条行都带全部分桶维度，合并阶段才按 (日期,模型,供应商,项目) 收敛
        let sum = |pick: fn(&UsageBucket) -> u64| {
            agg.rows.iter().map(|row| pick(&row.bucket)).sum::<u64>()
        };
        assert_eq!(sum(|b| b.input), 14);
        assert_eq!(sum(|b| b.output), 11);
        assert_eq!(sum(|b| b.cache_read), 90);
        assert_eq!(sum(|b| b.cache_write), 8);
        assert_eq!(sum(|b| b.reasoning), 3);
        assert_eq!(sum(|b| b.total), 123);
        assert!(
            (agg.rows.iter().map(|row| row.bucket.cost).sum::<f64>() - 0.75).abs() < f64::EPSILON
        );
        // 起点取会话头时间（02:00:00），终点取最后一条用量消息（02:00:09）
        let header = agg.header_ms.expect("会话头时间可解析");
        let last = agg.rows[1].at.expect("末行时间可解析");
        assert_eq!(
            local_date(header),
            local_date(parse_iso_ms("2026-09-17T02:00:00.000Z").unwrap())
        );
        assert_eq!(last - header, 9_000);

        let _ = fs::remove_dir_all(&dir);
    }

    /// 同一批 assistant 消息被复制 / fork 进第二个会话文件时只计一次。
    ///
    /// 真实触发路径两条，产物同形（同 id、整行字节相同）：
    /// - 桌面端「复制会话」（`copy_session_at`：新 id、无父链接）；
    /// - omp fork / `--resume`（新 id + `parentSession`）。
    /// 修复前按文件聚合，两条路径都把同一次调用记两遍。
    #[test]
    fn 副本里的重复消息不重复计入() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-usage-dup-{}", std::process::id()));
        // 与其它用例共用进程级解析缓存：串行跑，否则互相入账
        let _serial = SERIAL.lock().expect("串行闸门");
        let archive_path = isolate_usage_archive("dup");
        let bucket = dir.join("--demo--");
        let _ = fs::create_dir_all(&bucket);
        // 原会话：两条 assistant 消息（id 分别为 a1 / a2）
        let original = bucket.join("2026-09-17T02-00-00-000Z_src.jsonl");
        fs::write(
            &original,
            concat!(
                r#"{"type":"session","version":3,"id":"src","timestamp":"2026-09-17T02:00:00.000Z","cwd":"F:\\proj"}"#,
                "\n",
                r#"{"type":"message","id":"a1","timestamp":"2026-09-17T02:00:02.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":10,"output":5,"cacheRead":90,"totalTokens":105}}}"#,
                "\n",
                r#"{"type":"message","id":"a2","timestamp":"2026-09-17T02:00:09.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":4,"output":6,"cacheRead":0,"totalTokens":18}}}"#,
                "\n",
            ),
        )
        .expect("写原会话");
        // 副本：整段历史照抄（复制会话与 fork 都逐字节复制），只有会话头换了 id
        let copy = bucket.join("2026-09-17T03-00-00-000Z_dup.jsonl");
        fs::write(
            &copy,
            concat!(
                r#"{"type":"session","version":3,"id":"dup","timestamp":"2026-09-17T03:00:00.000Z","cwd":"F:\\proj"}"#,
                "\n",
                r#"{"type":"message","id":"a1","timestamp":"2026-09-17T02:00:02.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":10,"output":5,"cacheRead":90,"totalTokens":105}}}"#,
                "\n",
                r#"{"type":"message","id":"a2","timestamp":"2026-09-17T02:00:09.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":4,"output":6,"cacheRead":0,"totalTokens":18}}}"#,
                "\n",
            ),
        )
        .expect("写副本");

        let (buckets, sessions) = scan(&dir);
        assert_eq!(buckets.len(), 1, "同一批消息只应落一个桶");
        assert_eq!(buckets[0].total, 123, "副本里的 a1 / a2 不得再计一遍");
        assert_eq!(buckets[0].messages, 2);
        // 完全重复的副本不产出会话条目：侧栏把它折叠成一条，统计也不该算两场对话
        assert_eq!(
            sessions.len(),
            1,
            "完全重复的副本不应占用会话条目：{:?}",
            sessions
        );
        assert_eq!(sessions[0].id, "src", "保留首次出现的那个文件");

        restore_usage_archive_root();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&archive_path);
    }

    /// 副本先共享前缀、之后各自往下走：只去重重叠部分，新增的用量照常计入。
    #[test]
    fn 副本的新增部分照常计入() {
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-usage-dup2-{}", std::process::id()));
        // 与其它用例共用进程级解析缓存：串行跑，否则互相入账
        let _serial = SERIAL.lock().expect("串行闸门");
        let archive_path = isolate_usage_archive("dup2");
        let bucket = dir.join("--demo--");
        let _ = fs::create_dir_all(&bucket);
        let shared = r#"{"type":"message","id":"a1","timestamp":"2026-09-17T02:00:02.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":10,"output":5,"totalTokens":15}}}"#;
        let original = bucket.join("2026-09-17T02-00-00-000Z_src.jsonl");
        fs::write(
            &original,
            format!(
                "{}\n{}\n",
                r#"{"type":"session","version":3,"id":"src","timestamp":"2026-09-17T02:00:00.000Z","cwd":"F:\\proj"}"#,
                shared,
            ),
        )
        .expect("写原会话");
        // 副本在同一批历史之后又追加了自己的回合（fork 后继续对话的常态）
        let copy = bucket.join("2026-09-17T03-00-00-000Z_dup.jsonl");
        fs::write(
            &copy,
            format!(
                "{}\n{}\n{}\n",
                r#"{"type":"session","version":3,"id":"dup","timestamp":"2026-09-17T03:00:00.000Z","cwd":"F:\\proj"}"#,
                shared,
                r#"{"type":"message","id":"a9","timestamp":"2026-09-17T03:00:30.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":7,"output":3,"totalTokens":10}}}"#,
            ),
        )
        .expect("写副本");

        let (buckets, sessions) = scan(&dir);
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].total, 25, "15（共享）+ 10（副本新增）");
        assert_eq!(buckets[0].messages, 2);
        assert_eq!(sessions.len(), 2, "两条会话都有自有用量");
        assert_eq!(sessions.iter().map(|s| s.total).sum::<u64>(), 25);

        restore_usage_archive_root();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&archive_path);
    }

    /// 去重结果必须与文件顺序无关地稳定：同样的目录再扫一遍得到同样的数。
    /// （缓存命中会跳过解析，若把去重表状态漏掉就会得到不同的结果。）
    #[test]
    fn 重复扫描结果稳定() {
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-usage-stable-{}", std::process::id()));
        // 与其它用例共用进程级解析缓存：串行跑，否则互相入账
        let _serial = SERIAL.lock().expect("串行闸门");
        let archive_path = isolate_usage_archive("stable");
        let bucket = dir.join("--demo--");
        let _ = fs::create_dir_all(&bucket);
        let shared = r#"{"type":"message","id":"a1","timestamp":"2026-09-17T02:00:02.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":10,"output":5,"totalTokens":15}}}"#;
        for name in [
            "2026-09-17T02-00-00-000Z_src.jsonl",
            "2026-09-17T03-00-00-000Z_dup.jsonl",
        ] {
            fs::write(
                bucket.join(name),
                format!(
                    "{}\n{}\n",
                    format!(
                        r#"{{"type":"session","version":3,"id":"{}","timestamp":"2026-09-17T02:00:00.000Z","cwd":"F:\\proj"}}"#,
                        if name.contains("src") { "src" } else { "dup" }
                    ),
                    shared,
                ),
            )
            .expect("写会话");
        }

        let (first_buckets, _) = scan(&dir);
        let (second_buckets, second_sessions) = scan(&dir);
        assert_eq!(first_buckets.len(), 1);
        assert_eq!(first_buckets[0].total, 15, "共享消息只计一次");
        assert_eq!(second_buckets.len(), first_buckets.len());
        assert_eq!(second_buckets[0].total, first_buckets[0].total);
        assert_eq!(second_sessions.len(), 1, "第二次扫描仍是 1 条会话");
        assert_eq!(second_sessions[0].id, "src");

        restore_usage_archive_root();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&archive_path);
    }

    /// 会话文件被删掉后，它的用量必须留在统计里（账本口径）。
    ///
    /// 修复前 `scan` 只认盘上还在的文件，回收站一清「累计 Token」就少一块，
    /// 与 provider 实际计费对不上。现在删除时把该文件的行搬进账本，之后继续计入。
    #[test]
    fn 删除会话后用量仍计入总量() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-usage-del-{}", std::process::id()));
        // 与其它用例共用进程级解析缓存：串行跑，否则互相入账
        let _serial = SERIAL.lock().expect("串行闸门");
        let archive_path = isolate_usage_archive("del");
        let bucket = dir.join("--demo--");
        let _ = fs::create_dir_all(&bucket);
        let keep = bucket.join("2026-09-17T02-00-00-000Z_keep.jsonl");
        let doomed = bucket.join("2026-09-17T03-00-00-000Z_doomed.jsonl");
        let line = |id: &str, at: &str, total: u64| {
            format!(
                r#"{{"type":"message","id":"{id}","timestamp":"{at}","message":{{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{{"input":10,"output":5,"totalTokens":{total}}}}}}}"#
            )
        };
        fs::write(&keep, format!(
            "{}\n{}\n",
            r#"{"type":"session","version":3,"id":"keep","timestamp":"2026-09-17T02:00:00.000Z","cwd":"F:\\proj"}"#,
            line("k1", "2026-09-17T02:00:02.000Z", 100),
        ))
        .expect("写留存会话");
        fs::write(&doomed, format!(
            "{}\n{}\n",
            r#"{"type":"session","version":3,"id":"doomed","timestamp":"2026-09-17T03:00:00.000Z","cwd":"F:\\proj"}"#,
            line("d1", "2026-09-17T03:00:02.000Z", 50),
        ))
        .expect("写待删会话");

        // 删除前：两条会话各自计入，桶上还没有「含已删除会话」标记
        let (before, before_sessions) = scan(&dir);
        assert_eq!(before.iter().map(|b| b.total).sum::<u64>(), 150);
        assert_eq!(before_sessions.len(), 2);
        assert!(
            before.iter().all(|b| !b.archived),
            "还没有删除，不该有归档标记"
        );

        fs::remove_file(&doomed).expect("删掉一条会话");

        // 删除后：账本接住那 50 token，总量不变，会话条目只剩存活的那条
        let (after, after_sessions) = scan(&dir);
        assert_eq!(
            after.iter().map(|b| b.total).sum::<u64>(),
            150,
            "删除不能让总量缩水"
        );
        assert_eq!(after_sessions.len(), 1, "已删除的会话不再占会话条目");
        assert_eq!(after_sessions[0].id, "keep");
        // 全局桶是唯一的事实来源：「含已删除会话」只是它身上的一个标记，
        // 前端据此给项目加角标——不再单独下发第二份归档数字。
        assert_eq!(after.len(), 1, "存活与账本落在同一个 key 上");
        assert!(after[0].archived, "桶上要带归档标记，前端据此标注");
        // 逐项断言（不只 total）：两条记录落在同一个 key 上，
        // input 10 + 10、output 5 + 5、total 100 + 50、消息 1 + 1。
        assert_eq!(after[0].input, 20, "input 要含账本那份");
        assert_eq!(after[0].output, 10, "output 要含账本那份");
        assert_eq!(after[0].total, 150);
        assert_eq!(after[0].messages, 2, "消息条数要含账本那条");

        restore_usage_archive_root();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&archive_path);
    }

    /// 删掉的会话与存活会话共享历史时，账本不得把那部分重复吐出来。
    ///
    /// 真实路径：复制会话后删掉**原会话**（或反过来）——副本还在，共享的
    /// 那段历史已由存活文件计过，账本只该补「存活文件里再也没有」的行。
    #[test]
    fn 账本不重复吐出任存活文件已计过的用量() {
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-usage-del2-{}", std::process::id()));
        // 与其它用例共用进程级解析缓存：串行跑，否则互相入账
        let _serial = SERIAL.lock().expect("串行闸门");
        let archive_path = isolate_usage_archive("del2");
        let bucket = dir.join("--demo--");
        let _ = fs::create_dir_all(&bucket);
        let shared = r#"{"type":"message","id":"a1","timestamp":"2026-09-17T02:00:02.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":10,"output":5,"totalTokens":15}}}"#;
        let keep = bucket.join("2026-09-17T02-00-00-000Z_keep.jsonl");
        let doomed = bucket.join("2026-09-17T03-00-00-000Z_doomed.jsonl");
        fs::write(&keep, format!(
            "{}\n{}\n",
            r#"{"type":"session","version":3,"id":"keep","timestamp":"2026-09-17T02:00:00.000Z","cwd":"F:\\proj"}"#,
            shared,
        ))
        .expect("写留存会话");
        // 待删会话带着同一条 a1，外加自己的 a2
        fs::write(&doomed, format!(
            "{}\n{}\n{}\n",
            r#"{"type":"session","version":3,"id":"doomed","timestamp":"2026-09-17T03:00:00.000Z","cwd":"F:\\proj"}"#,
            shared,
            r#"{"type":"message","id":"a2","timestamp":"2026-09-17T03:00:30.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":7,"output":3,"totalTokens":10}}}"#,
        ))
        .expect("写待删会话");

        // 先扫一次：账本入账靠的是「缓存里有这个文件、下次扫描时它不见了」，
        // 从没被扫描过的文件删掉后无从入账（与真实时序一致：删之前它早被统计过）。
        let _ = scan(&dir);
        fs::remove_file(&doomed).expect("删掉副本的原会话");
        let (buckets, sessions) = scan(&dir);
        // 15（存活文件）+ 10（账本里独有）= 25，共享的 a1 不被吐第二遍
        assert_eq!(buckets.iter().map(|b| b.total).sum::<u64>(), 25);
        assert_eq!(sessions.len(), 1);
        // 账本只补独有部分：那 10 token 已并进全局桶，桶上带归档标记
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].total, 25);
        assert!(buckets[0].archived, "含账本那部分的桶要带归档标记");

        restore_usage_archive_root();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&archive_path);
    }

    /// 子智能体转录（父会话同名目录里的 jsonl）计入 token 桶与父会话总量，
    /// 但不新增会话条目、也不计入对话条数。
    #[test]
    fn 子智能体转录计入用量但不新增会话() {
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-usage-child-{}", std::process::id()));
        // 与其它用例共用进程级解析缓存：串行跑，否则互相入账
        let _serial = SERIAL.lock().expect("串行闸门");
        let archive_path = isolate_usage_archive("child");
        let bucket = dir.join("--demo--");
        let _ = fs::create_dir_all(&bucket);
        let parent = bucket.join("2026-09-17T02-00-00-000Z_src.jsonl");
        fs::write(
            &parent,
            format!(
                "{}\n{}\n",
                r#"{"type":"session","version":3,"id":"src","timestamp":"2026-09-17T02:00:00.000Z","cwd":"F:\\proj"}"#,
                r#"{"type":"message","id":"p1","timestamp":"2026-09-17T02:00:02.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":10,"output":5,"totalTokens":15}}}"#,
            ),
        )
        .expect("写父会话");
        // 同名目录就是子智能体转录的落点（omp 19.x 布局）
        let child_dir = bucket.join("2026-09-17T02-00-00-000Z_src");
        fs::create_dir_all(&child_dir).expect("建子代理目录");
        fs::write(
            child_dir.join("Architecture.jsonl"),
            format!(
                "{}\n{}\n",
                r#"{"type":"session","version":3,"id":"child","timestamp":"2026-09-17T02:00:05.000Z","cwd":"F:\\proj","parentSession":"C:\\sessions\\src.jsonl"}"#,
                r#"{"type":"message","id":"c1","timestamp":"2026-09-17T02:00:09.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":7,"output":3,"totalTokens":10}}}"#,
            ),
        )
        .expect("写子智能体转录");
        // 同一目录里的产物文件（没有 usage 行）不得影响结果
        fs::write(child_dir.join("changes.jsonl"), "{}\n").expect("写变更日志");

        let (buckets, sessions) = scan(&dir);
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].total, 25, "父 15 + 子代理 10");
        assert_eq!(buckets[0].messages, 1, "对话条数只数父会话");
        assert_eq!(sessions.len(), 1, "子代理不产出独立会话");
        assert_eq!(sessions[0].total, 25, "父会话总量要含子代理");
        assert_eq!(sessions[0].messages, 1);

        restore_usage_archive_root();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&archive_path);
    }

    /// 巡检删除子智能体转录前必须先入账：应用启动时巡检先于首次统计扫描，
    /// 直接删掉的那批 token 会永久消失（子代理转录闲置 24h 即删）。
    #[test]
    fn 子智能体转录清理前先入账() {
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-usage-prune-{}", std::process::id()));
        let _serial = SERIAL.lock().expect("串行闸门");
        let archive_path = isolate_usage_archive("prune");
        let bucket = dir.join("--demo--");
        let child_dir = bucket.join("2026-09-17T02-00-00-000Z_src");
        fs::create_dir_all(&child_dir).expect("建子代理目录");
        let child = child_dir.join("Architecture.jsonl");
        fs::write(
            &child,
            format!(
                "{}\n{}\n",
                r#"{"type":"session","version":3,"id":"child","timestamp":"2026-09-17T02:00:05.000Z","cwd":"F:\\proj"}"#,
                r#"{"type":"message","id":"c1","timestamp":"2026-09-17T02:00:09.000Z","message":{"role":"assistant","model":"glm-5.1","provider":"zhipu","usage":{"input":7,"output":3,"totalTokens":10}}}"#,
            ),
        )
        .expect("写子智能体转录");

        // 巡检顺序：先入账，再删文件；此后才轮到统计扫描
        USAGE_ROOT_OVERRIDE.with(|root| *root.borrow_mut() = Some(dir.clone()));
        archive_subagent_usage(&child, true);
        USAGE_ROOT_OVERRIDE.with(|root| *root.borrow_mut() = None);
        fs::remove_file(&child).expect("删除子智能体转录");

        let (buckets, sessions) = scan(&dir);
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].total, 10);
        assert_eq!(buckets[0].messages, 0, "子代理不算对话条数");
        assert!(buckets[0].archived, "入账的桶要带归档标记");
        assert!(sessions.is_empty(), "已删除的子代理不产出会话");

        restore_usage_archive_root();
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_file(&archive_path);
    }
}
