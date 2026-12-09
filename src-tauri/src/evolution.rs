//! Agent 自进化链路：扫描 omp 会话文件 → 提取重复失败的命令 → 候选证据。
//!
//! 设计依据见 `docs/agent-evolution.md`。要点：
//! - **不实现 omp 扩展采集**：omp 已把 `tool_execution_start`（含命令参数）与
//!   `toolResult`（含 `isError`）写进 `~/.omp/agent/sessions/**/*.jsonl`，
//!   `toolCallId` 可精确配对，比事件订阅更稳、且冷启动即有历史数据。
//! - **只做确定性处理**：噪声过滤、指纹归一、阈值判定全部无模型调用。
//!   蒸馏在前端（一次性 omp 会话），产物经人工确认后才写上下文文件。
//! - **宽容解析**：会话文件跨多个 omp 版本，逐行解析、失败跳过，不中断整份文件。
//!
//! 存储落在 app_data 而非 `.omp/`：候选与计数是桌面应用的运行时状态，
//! 混进用户仓库会污染项目。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use chrono::Datelike;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::file_storage::{atomic_write, backup_before_write};
use crate::lock_util::lock;

/// 单条原始记录正文上限（字符）
const MAX_TEXT_CHARS: usize = 300;
/// 参与聚合的会话文件数量上限（按 mtime 倒序取最近的）
const MAX_SESSION_FILES: usize = 400;
/// 单个会话文件体积上限：超大文件多为长跑会话，读取成本不划算
const MAX_SESSION_BYTES: u64 = 64 * 1024 * 1024;
/// 只扫最近 N 天修改过的会话（手动路径）
const MAX_SESSION_AGE_DAYS: i64 = 90;
/// 自动路径只看最近一周：开机首跑要快，也更贴近「最近的习惯」
const AUTO_SESSION_AGE_DAYS: i64 = 7;

/// 晋级阈值（见文档 §4）：手动路径由人兜底，可以放宽
const MIN_OCCURRENCES: usize = 3;
const MIN_SESSIONS: usize = 2;
const MIN_DAYS: usize = 2;

/// 自动写入的阈值：没有人兜底，要求更强的重复证据
const AUTO_MIN_OCCURRENCES: usize = 5;
const AUTO_MIN_SESSIONS: usize = 3;
const AUTO_MIN_DAYS: usize = 3;
/// 单轮自动写入上限：一次刷满预算会让 AGENTS.evolved.md 变成噪声
const AUTO_MAX_WRITES: usize = 3;

/// 上下文文件预算：写入后超限即拒绝
const BUDGET_USER_LINES: usize = 150;
const BUDGET_USER_BYTES: usize = 6 * 1024;
const BUDGET_PROJECT_LINES: usize = 200;
const BUDGET_PROJECT_BYTES: usize = 8 * 1024;

/// 演化状态（state / raw / suggestions）全是「整份读改写」。扫描、保存草案、
/// 接受、拒绝都可能被并发触发（双击、两个窗口、接受与扫描交错），没有串行化时
/// 后写者会拿着旧快照整份覆盖，把前者的状态或黑名单整块丢掉。
static STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_store() -> std::sync::MutexGuard<'static, ()> {
    // 中毒的锁照样放行：前一个写者 panic 不该让演化功能永久不可用
    lock(&STORE_LOCK)
}

/* ------------------------------------------------------------------ *
 * 数据结构
 * ------------------------------------------------------------------ */

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct EvolutionState {
    pub enabled: bool,
    /// 已扫描文件的 `(size, mtime_ms)`：未变化则跳过
    pub files: BTreeMap<String, FileStamp>,
    pub last_scan_at: i64,
    /// 自动写入开关：关着时只允许手动路径
    #[serde(default)]
    pub auto_enabled: bool,
    /// 上次自动运行日期（本地 `YYYY-MM-DD`）：同一天只跑一次
    #[serde(default)]
    pub last_auto_run_date: String,
    /// 上次自动运行结果摘要（面板顶部展示，空了表示从未跑过）
    #[serde(default)]
    pub last_auto_summary: String,
    /// 上次自动运行的失败原因；成功的自动运行会把它清空
    #[serde(default)]
    pub last_auto_error: String,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ms: i64,
}

/// 一条失败记录（已脱敏、已归一）
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FailureRecord {
    /// 来源会话文件绝对路径：增量重扫时按它整组替换
    pub file: String,
    pub ts: i64,
    pub sid: String,
    pub cwd: String,
    pub tool: String,
    pub fp: String,
    pub cmd: String,
    pub err: String,
    /// 该行所属 omp 版本；旧记录/无版本行缺失
    #[serde(default)]
    pub omp_version: String,
    /// 扫描时的桌面应用构建 ID
    #[serde(default)]
    pub app_build: String,
}

/// 聚合后的候选（前端蒸馏的输入）
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub fp: String,
    pub occurrences: usize,
    pub sessions: usize,
    pub days: usize,
    pub first_seen: i64,
    pub last_seen: i64,
    pub samples: Vec<CandidateSample>,
    /// 候选包含版本未知的旧记录，不能断言已完成版本过滤
    #[serde(default)]
    pub unknown_version_included: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CandidateSample {
    pub cmd: String,
    pub err: String,
    pub ts: i64,
    pub cwd: String,
    /// 样本来源 omp 版本；旧记录/未知版本为空
    #[serde(default)]
    pub omp_version: String,
    /// 扫描时的桌面应用构建 ID
    #[serde(default)]
    pub app_build: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionStatus {
    pub enabled: bool,
    pub last_scan_at: i64,
    pub scanned_files: usize,
    pub total_records: usize,
    pub suggestion_count: usize,
    pub sessions_dir: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub candidates: Vec<Candidate>,
    pub scanned_files: usize,
    pub skipped_files: usize,
    pub total_records: usize,
    /// 探测到的当前 omp 版本；空串表示版本未知
    pub current_omp_version: String,
    /// 当前版本已知且没有版本未知记录参与候选
    pub version_filter_complete: bool,
}

/// 规则应用前后的失败统计。只描述相关性，不证明因果。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RuleImpact {
    pub before_count: usize,
    pub after_count: usize,
    pub before_per_day: f64,
    pub after_per_day: f64,
    /// 基线为 0 或观察期不足 7 天时为 null
    pub change_percent: Option<f64>,
    /// 窗口内经过的自然日数，含没有失败的日子（各最多 7）
    pub before_days: usize,
    pub after_days: usize,
}

/// 蒸馏产物：一条待确认的规则
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Suggestion {
    pub id: String,
    /// 来源指纹（防幻觉：必须出现在候选集里）
    pub fp: String,
    /// user | project
    pub scope: String,
    /// agents | rules
    pub kind: String,
    /// 目标小节标题，如 `## Shell 与命令执行`；空串表示追加到文件末尾
    #[serde(default)]
    pub anchor: String,
    pub text: String,
    #[serde(default)]
    pub rationale: String,
    /// proposed | applied | rejected | disabled
    pub status: String,
    pub created_at: i64,
    /// 写入时刻：空的 applied 条目是拆分前的历史数据（写在手写文件里）
    #[serde(default)]
    pub applied_at: i64,
    /// 实际写入的文件绝对路径
    #[serde(default)]
    pub target_path: String,
    /// 插入后的行号（1 起）；「停用」靠它回到原锚点附近
    #[serde(default)]
    pub line_no: usize,
    /// 证据快照：来源失败的命令与错误，用于事后追溯「为什么会有这条规则」
    #[serde(default)]
    pub evidence: Vec<CandidateSample>,
    /// 应用时的桌面应用构建；旧记录可能为空
    #[serde(default)]
    pub applied_app_build: String,
    /// 应用时的 omp 版本；旧记录可能为空
    #[serde(default)]
    pub applied_omp_version: String,
    /// 读取建议时按原始记录计算，不落盘
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub impact: Option<RuleImpact>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SuggestionsFile {
    pub items: Vec<Suggestion>,
    /// 已被拒绝的指纹：永久不再提议
    pub rejected_fps: Vec<String>,
}

/* ------------------------------------------------------------------ *
 * 纯逻辑（供单测直接调用）
 * ------------------------------------------------------------------ */

/// 噪声过滤：返回 true 表示「这类失败不是习惯问题，不参与学习」。
///
/// 全是确定性字符串匹配（与 `redact.rs` 同口径：不引 regex 依赖）。
pub(crate) fn is_noise(error: &str) -> bool {
    const PATTERNS: &[&str] = &[
        // 网络
        "etimedout",
        "econnrefused",
        "eai_again",
        "socket hang up",
        "fetch failed",
        "econnreset",
        // 限流 / 鉴权
        "rate limit",
        "quota",
        "too many requests",
        "invalid api key",
        "unauthorized",
        "forbidden",
        // 中断 / 超时
        "aborted",
        "interrupted",
        "canceled",
        "cancelled",
        "用户中止",
        "timed out",
        // 编译 / 类型（代码问题，不是工具习惯）
        "error ts",
        "syntaxerror",
        "error[",
    ];
    let text = error.to_ascii_lowercase();
    PATTERNS.iter().any(|pattern| text.contains(pattern))
}

/// 只有这些工具的错误才可能沉淀成"环境/命令用法"规则
pub(crate) fn is_shell_tool(tool: &str) -> bool {
    matches!(
        tool.to_ascii_lowercase().as_str(),
        "bash" | "sh" | "shell" | "powershell" | "pwsh" | "cmd" | "terminal"
    )
}

/// 命令指纹：把「参数不同的同一种用法」归并成一类。
///
/// 例：`dir | head`、`ls | head`、`cat x | head` → 同一指纹
/// （规则是「管道接 head」，不是具体哪个命令）。
pub(crate) fn fingerprint(command: &str) -> String {
    let collapsed = collapse_whitespace(command);
    let normalized = normalize_tokens(&strip_quoted(&collapsed));
    let ops = shell_skeleton(&normalized);
    let tools = piped_tools(&normalized);
    let key = if ops.is_empty() && tools.is_empty() {
        normalized.clone()
    } else {
        format!("{ops}|{tools}")
    };
    format!("{}::{}", key, fnv1a_base36(&key))
}

/// 管道 / 重定向后实际用到的工具名（去掉参数与数字）。
///
/// `dir | head`、`ls | head`、`cat x | head -5` 的规则都是「管道接 head」，
/// 所以只认 `|` `>` 之后工具名本身；参数（`-5`、`--port 3000`）与具体文件不构成差异。
fn piped_tools(text: &str) -> String {
    let mut names: Vec<&str> = Vec::new();
    let mut after_operator = false;
    for token in text.split(' ') {
        if matches!(token, "|" | ">" | ">>" | "&&" | "||" | ";") {
            after_operator = true;
            continue;
        }
        if !after_operator || token.is_empty() {
            continue;
        }
        if token.starts_with('-') || token == "NUM" || token == "PATH" {
            continue;
        }
        if !names.contains(&token) {
            names.push(token);
        }
    }
    names.join("+")
}

/// 引号内容 → `""`：`cat "a b"` 与 `cat "x y"` 归并（引号里的具体值不构成规则差异）。
fn strip_quoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut quote: Option<char> = None;
    for ch in text.chars() {
        match quote {
            Some(active) if ch == active => {
                quote = None;
                out.push_str("\"\"");
            }
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None => out.push(ch),
        }
    }
    // 未闭合的引号：内容已丢弃，补一个空串标记保持可比较
    if quote.is_some() {
        out.push_str("\"\"");
    }
    out
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 路径 / 数字归一：路径一律换成一个普通词。
///
/// 占位符刻意**不含 shell 元字符**（早期用 `<path>`，其中的 `>` 会被
/// `shell_skeleton` 当成重定向符，把指纹算错）。
fn normalize_tokens(text: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for token in text.split(' ') {
        if token.is_empty() {
            continue;
        }
        let has_sep = token.contains('/') || token.contains('\\');
        if has_sep {
            out.push("PATH".to_string());
        } else if token.chars().all(|ch| ch.is_ascii_digit()) && token.len() > 1 {
            out.push("NUM".to_string());
        } else {
            out.push(token.to_ascii_lowercase());
        }
    }
    out.join(" ")
}

/// 操作符骨架：`|`、`&&`、`||`、`>`、`>>`、`;` 按出现顺序串起来。
///
/// 按 `char_indices` 扫描而不是按字节：`text[index..]` 会在多字节字符
/// （中文路径、错误文案）中间切开，Rust 直接 panic。
fn shell_skeleton(text: &str) -> String {
    let mut ops: Vec<&'static str> = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((_, ch)) = chars.next() {
        let op = match ch {
            '>' if chars.peek().map(|(_, next)| *next) == Some('>') => {
                chars.next();
                ">>"
            }
            '|' if chars.peek().map(|(_, next)| *next) == Some('|') => {
                chars.next();
                "||"
            }
            '>' => ">",
            '|' => "|",
            ';' => ";",
            '&' if chars.peek().map(|(_, next)| *next) == Some('&') => {
                chars.next();
                "&&"
            }
            _ => continue,
        };
        ops.push(op);
    }
    ops.join("")
}

/// FNV-1a 32bit → base36（6 位以内，足够做规则身份）
fn fnv1a_base36(text: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in text.as_bytes() {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    to_base36(hash)
}

fn to_base36(mut value: u32) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_string();
    }
    let mut buf = Vec::new();
    while value > 0 {
        buf.push(DIGITS[(value % 36) as usize]);
        value /= 36;
    }
    buf.reverse();
    String::from_utf8(buf).unwrap_or_default()
}

/// 只取错误首行并截断：错误正文可能上万字符，且多行里只有首行是签名。
pub(crate) fn first_line_limited(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    let line = line.trim_start_matches("Error: ").trim();
    if line.chars().count() <= MAX_TEXT_CHARS {
        return line.to_string();
    }
    let cut: String = line.chars().take(MAX_TEXT_CHARS).collect();
    format!("{cut}…")
}

/// 凭据遮罩：写盘前执行，磁盘上永不出现明文凭据。
///
/// 只遮**值**、保留键名（`Authorization: <redacted>`）：键名本身是排查线索，
/// 而且形态稳定，便于事后 grep 核对。
///
/// **保留换行**：调用方先 `redact` 再 `first_line_limited`，逐行处理才能保证
/// 「只留错误首行」的语义成立——整段压成一行会让后续行混进签名，
/// 而且截断发生在遮罩之后，不会把凭据切成逃过前缀判定的残片。
pub(crate) fn redact(text: &str) -> String {
    text.lines().map(redact_line).collect::<Vec<_>>().join("\n")
}

fn redact_line(text: &str) -> String {
    // 按空白切分后单空格重组：跨 token 的遮罩态（`Authorization: Bearer <token>`）
    // 在「整 token 处理」的结构里才成立，逐字符扫描做不到。
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let mut out: Vec<String> = Vec::with_capacity(tokens.len());
    let mut masking = false;
    for token in tokens {
        if masking {
            if is_shell_separator(token) {
                masking = false;
                out.push(token.to_string());
            }
            // 仍在遮罩态的 token 一律丢弃：占位符只出现一次
            continue;
        }
        match redact_token(token) {
            TokenCheck::Masked {
                text: masked,
                continues,
            } => {
                masking = continues;
                out.push(masked);
            }
            TokenCheck::Kept(value) => out.push(value),
        }
    }
    out.join(" ")
}

/// 单 token 判定结果
enum TokenCheck {
    /// 不是凭据，原样保留
    Kept(String),
    /// 是凭据：`text` 是遮罩后的片段，`continues` 表示后续 token 一并丢弃
    Masked { text: String, continues: bool },
}

/// shell 分隔符：出现即结束当前的遮罩态（`token=x; echo hi` 不该糊掉后半句）
fn is_shell_separator(token: &str) -> bool {
    matches!(
        token.trim(),
        ";" | "&&" | "||" | "&" | "|" | "\n" | "(" | ")" | "{"
    ) || token.starts_with(';')
}

/// 遮罩后的统一占位符（与 `redact::MASK` 同形，便于统一 grep）
const MASK: &str = "<redacted>";
/// 判定为凭据所需的最小长度：短于此（如 `sk-sh`）视为普通前缀标记
const MIN_SECRET_CHARS: usize = 8;
/// 键值形态的值长度下限：`token=a` 这种示例不该被糊掉
const MIN_ASSIGNMENT_VALUE: usize = 4;

/// 单个 token 的判定：非凭据原样返回，凭据返回遮罩片段
fn redact_token(token: &str) -> TokenCheck {
    // 引号包裹的形态（`curl -H "Authorization: Bearer <token>"`）必须先剥引号再判断：
    // 否则键名带着 `"` 前缀匹配不上 `authorization`，整条凭据原样落盘。
    // 引号内的内容不是凭据时保留原始 token（引号本身是命令语义的一部分）。
    let bare = token.trim_matches(['"', '\'', '`']);
    if bare.len() != token.len() {
        if let TokenCheck::Masked { text, continues } = redact_token(bare) {
            return TokenCheck::masked(text, continues);
        }
    }
    if let Some((key, value)) = token.split_once(['=', ':']) {
        let separator = token[key.len()..].chars().next().unwrap_or('=');
        if looks_secret(value) {
            return TokenCheck::masked(
                format!("{key}{separator}{MASK}"),
                !is_shell_separator(token),
            );
        }
        if looks_assignment(key) && value.chars().count() >= MIN_ASSIGNMENT_VALUE {
            return TokenCheck::masked(
                format!("{key}{separator}{MASK}"),
                !is_shell_separator(token),
            );
        }
        // `Authorization: Bearer <token>` 的分隔符在下一个 token（中间是空格）：
        // 值此刻为空，先写下占位符再进入遮罩态，让后续 token 全部丢弃
        if looks_assignment(key) && value.is_empty() && separator == ':' {
            return TokenCheck::masked(format!("{key}: {MASK}"), true);
        }
    }
    if looks_secret(token) {
        return TokenCheck::masked(MASK.to_string(), true);
    }
    TokenCheck::Kept(token.to_string())
}

impl TokenCheck {
    fn masked(text: String, continues: bool) -> TokenCheck {
        TokenCheck::Masked { text, continues }
    }
}

fn looks_secret(token: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "sk-",
        "sk_",
        "ghp_",
        "gho_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "akia",
    ];
    if token.is_empty() {
        return false;
    }
    let lower = token.to_ascii_lowercase();
    if !PREFIXES.iter().any(|prefix| lower.starts_with(prefix)) {
        return false;
    }
    // 短 token（`sk-sh`、`--` 后的误伤）不判为凭据：遮罩只应降低可读性，
    // 不该把 `sk-` 这种普通前缀标记糊掉
    token.chars().count() >= MIN_SECRET_CHARS
}

/// 键值形态：`token=…` / `authorization: …`。这里只判断**键名**，
/// 值是否遮罩由调用方按长度判断。
fn looks_assignment(key: &str) -> bool {
    const KEYS: &[&str] = &[
        "password",
        "passwd",
        "token",
        "secret",
        "api_key",
        "apikey",
        "authorization",
    ];
    let lower = key.to_ascii_lowercase();
    KEYS.iter().any(|name| lower == *name)
}

/// 从会话文件中提取 `(callId → (tool, command))` 与失败结果。
///
/// 宽容解析：任何一行解析失败都跳过；缺 `isError` 时不判定为失败（保守）。
pub(crate) fn parse_session_text(
    text: &str,
    file: &str,
    fallback_ts: i64,
    fallback_cwd: &str,
) -> Vec<FailureRecord> {
    let mut starts: HashMap<String, (String, String)> = HashMap::new();
    let mut records = Vec::new();
    // 会话头可能没有 runtime；先取文件里第一次出现的版本作为缺省值，
    // 后续无版本的行仍沿用真实来源，而不是猜成当前安装版本。
    let mut header_version = String::new();
    for line in text.lines().take(8) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(version) = runtime_version(&value) {
            header_version = version;
            break;
        }
    }

    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();

        if kind == "custom" {
            if value.get("customType").and_then(Value::as_str) != Some("tool_execution_start") {
                continue;
            }
            let Some(data) = value.get("data") else {
                continue;
            };
            let call_id = data
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let tool = data
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let command = data
                .get("args")
                .and_then(|args| args.get("command"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !call_id.is_empty() && !command.trim().is_empty() {
                starts.insert(call_id.to_string(), (tool.to_string(), command.to_string()));
            }
            continue;
        }

        if kind != "message" {
            continue;
        }
        let Some(message) = value.get("message") else {
            continue;
        };
        if message.get("role").and_then(Value::as_str) != Some("toolResult") {
            continue;
        }
        // isError 缺键 != 成功，但也无法判定失败：按"非失败"处理
        if message.get("isError").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let call_id = message
            .get("toolCallId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let Some((tool, command)) = starts.get(call_id) else {
            // 压缩/分支后起点可能已不在文件里：没有命令就无从归一，跳过
            continue;
        };
        if !is_shell_tool(tool) {
            continue;
        }
        let err_text = content_text(message.get("content"));
        if err_text.trim().is_empty() {
            continue;
        }
        let err = first_line_limited(&redact(&err_text));
        if is_noise(&err) {
            continue;
        }
        let ts = value
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_rfc3339_ms)
            .unwrap_or(fallback_ts);
        let cwd = fallback_cwd.to_string();
        records.push(FailureRecord {
            file: file.to_string(),
            ts,
            sid: session_id_of(file),
            cwd,
            tool: tool.clone(),
            fp: fingerprint(command),
            cmd: first_line_limited(&redact(command)),
            err,
            omp_version: runtime_version(&value).unwrap_or_else(|| header_version.clone()),
            app_build: crate::logging::app_build_id().to_string(),
        });
    }

    records
}

fn runtime_version(value: &Value) -> Option<String> {
    value
        .get("runtime")
        .and_then(|runtime| runtime.get("version"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|version| !version.is_empty())
        .map(str::to_string)
}

/// `version_probe_sync` 可能带可读后缀；会话里只有裸版本号，比较时统一提取。
fn current_omp_version() -> String {
    current_omp_version_from(&crate::omp_env::version_probe_sync())
}

fn current_omp_version_from(text: &str) -> String {
    if text.starts_with("探测失败") {
        return String::new();
    }
    let token = text
        .split(|ch: char| !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_')))
        .find(|token| {
            token.contains('.')
                && token
                    .split(['.', '-', '_'])
                    .take(3)
                    .filter(|part| !part.is_empty())
                    .count()
                    == 3
                && token
                    .split(['.', '-', '_'])
                    .take(3)
                    .all(|part| part.bytes().all(|byte| byte.is_ascii_digit()))
        });
    token.unwrap_or_default().to_string()
}

/// toolResult 的 content 是 `[{type:"text", text:"..."}]`；也容忍纯字符串。
fn content_text(content: Option<&Value>) -> String {
    let Some(content) = content else {
        return String::new();
    };
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(parts) = content.as_array() else {
        return String::new();
    };
    let mut out = String::new();
    for part in parts {
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(text);
        }
    }
    out
}

/// 会话 id：文件名 `<timestamp>_<uuid>.jsonl` 的 uuid 段；退化时用文件 stem。
fn session_id_of(file: &str) -> String {
    Path::new(file)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| stem.split_once('_').map(|(_, id)| id.to_string()))
        .unwrap_or_else(|| file.to_string())
}

fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|value| value.timestamp_millis())
}

/// 按指纹聚合；阈值三条全满足才算候选。
/// 晋级阈值三件套：手动路径用宽松值，自动写入用更严的值
pub(crate) struct Thresholds {
    pub occurrences: usize,
    pub sessions: usize,
    pub days: usize,
}

pub(crate) const MANUAL_THRESHOLDS: Thresholds = Thresholds {
    occurrences: MIN_OCCURRENCES,
    sessions: MIN_SESSIONS,
    days: MIN_DAYS,
};

pub(crate) const AUTO_THRESHOLDS: Thresholds = Thresholds {
    occurrences: AUTO_MIN_OCCURRENCES,
    sessions: AUTO_MIN_SESSIONS,
    days: AUTO_MIN_DAYS,
};

#[cfg(test)]
pub(crate) fn aggregate_with(
    records: &[FailureRecord],
    rejected: &[String],
    thresholds: &Thresholds,
) -> Vec<Candidate> {
    aggregate_filtered(records, rejected, thresholds, "", &[]).0
}

/// 当前 omp 版本已知时排除异版本记录；未知版本保留并标记，不能宣称过滤完成。
/// 已应用（含停用）的指纹不再进入候选，但原始记录仍供成效统计使用。
fn aggregate_filtered(
    records: &[FailureRecord],
    rejected: &[String],
    thresholds: &Thresholds,
    current_version: &str,
    applied_fps: &[String],
) -> (Vec<Candidate>, bool) {
    struct Bucket {
        occurrences: usize,
        sessions: BTreeSet<String>,
        days: BTreeSet<String>,
        first_seen: i64,
        last_seen: i64,
        samples: Vec<CandidateSample>,
        unknown_version: bool,
    }
    let mut buckets: BTreeMap<String, Bucket> = BTreeMap::new();
    let mut unknown_version = false;
    for record in records {
        if rejected.iter().any(|fp| fp == &record.fp)
            || applied_fps.iter().any(|fp| fp == &record.fp)
        {
            continue;
        }
        // 只有明确的异版本才排除；版本未知的记录保留并标记，避免静默漏掉旧客户端数据。
        if !current_version.is_empty()
            && !record.omp_version.is_empty()
            && record.omp_version != current_version
        {
            continue;
        }
        unknown_version |= record.omp_version.is_empty();
        let bucket = buckets.entry(record.fp.clone()).or_insert_with(|| Bucket {
            occurrences: 0,
            sessions: BTreeSet::new(),
            days: BTreeSet::new(),
            first_seen: record.ts,
            last_seen: record.ts,
            samples: Vec::new(),
            unknown_version: record.omp_version.is_empty(),
        });
        bucket.unknown_version |= record.omp_version.is_empty();
        bucket.occurrences += 1;
        bucket.sessions.insert(record.sid.clone());
        bucket.days.insert(day_of(record.ts));
        bucket.first_seen = bucket.first_seen.min(record.ts);
        bucket.last_seen = bucket.last_seen.max(record.ts);
        if bucket.samples.len() < 3 {
            bucket.samples.push(CandidateSample {
                cmd: record.cmd.clone(),
                err: record.err.clone(),
                ts: record.ts,
                cwd: record.cwd.clone(),
                omp_version: record.omp_version.clone(),
                app_build: record.app_build.clone(),
            });
        }
    }

    let mut out: Vec<Candidate> = buckets
        .into_iter()
        .filter(|(_, bucket)| {
            bucket.occurrences >= thresholds.occurrences
                && bucket.sessions.len() >= thresholds.sessions
                && bucket.days.len() >= thresholds.days
        })
        .map(|(fp, bucket)| Candidate {
            fp,
            occurrences: bucket.occurrences,
            sessions: bucket.sessions.len(),
            days: bucket.days.len(),
            first_seen: bucket.first_seen,
            last_seen: bucket.last_seen,
            samples: bucket.samples,
            unknown_version_included: bucket.unknown_version,
        })
        .collect();
    out.sort_by(|a, b| b.occurrences.cmp(&a.occurrences).then(a.fp.cmp(&b.fp)));
    (out, unknown_version)
}

fn applied_fps(items: &[Suggestion]) -> Vec<String> {
    items
        .iter()
        .filter(|item| matches!(item.status.as_str(), "applied" | "disabled"))
        .map(|item| item.fp.clone())
        .collect()
}

/// 同指纹、同应用 omp 版本的原始记录；基线固定 7 天，观察期最多 7 天且只计已过去部分。
fn rule_impact(item: &Suggestion, records: &[FailureRecord], last_scan_at: i64) -> RuleImpact {
    rule_impact_at(
        item,
        records,
        chrono::Utc::now().timestamp_millis(),
        last_scan_at,
    )
}

fn rule_impact_at(
    item: &Suggestion,
    records: &[FailureRecord],
    now: i64,
    last_scan_at: i64,
) -> RuleImpact {
    const WINDOW_MS: i64 = 7 * 86_400_000;
    let matched = |record: &FailureRecord| {
        record.fp == item.fp
            && record.ts < item.applied_at
            && (item.applied_omp_version.is_empty()
                || record.omp_version == item.applied_omp_version)
    };
    let before_days = if item.applied_at <= 0 { 0 } else { 7 };
    let observed_through = now.min(last_scan_at);
    let after_days = if item.applied_at <= 0
        || item.applied_omp_version.is_empty()
        || last_scan_at < item.applied_at
    {
        0
    } else {
        let applied_day = chrono::DateTime::from_timestamp_millis(item.applied_at)
            .map(|value| value.date_naive().num_days_from_ce())
            .unwrap_or(0);
        let observed_day = chrono::DateTime::from_timestamp_millis(observed_through)
            .map(|value| value.date_naive().num_days_from_ce())
            .unwrap_or(0);
        (observed_day.saturating_sub(applied_day) + 1).min(7) as usize
    };
    let before_count = records
        .iter()
        .filter(|record| matched(record) && record.ts >= item.applied_at.saturating_sub(WINDOW_MS))
        .count();
    let after_count = records
        .iter()
        .filter(|record| {
            record.fp == item.fp
                && record.ts >= item.applied_at
                && record.ts < item.applied_at.saturating_add(WINDOW_MS)
                && record.ts <= now
                && (item.applied_omp_version.is_empty()
                    || record.omp_version == item.applied_omp_version)
        })
        .count();
    let before_per_day = if before_days == 0 {
        0.0
    } else {
        before_count as f64 / before_days as f64
    };
    let after_per_day = if after_days == 0 || item.applied_omp_version.is_empty() {
        0.0
    } else {
        after_count as f64 / after_days as f64
    };
    let change_percent = if before_count == 0
        || after_days < 7
        || observed_through - item.applied_at < WINDOW_MS
        || before_days == 0
    {
        None
    } else {
        Some((1.0 - after_per_day / before_per_day) * 100.0)
    };
    RuleImpact {
        before_count,
        after_count,
        before_per_day,
        after_per_day,
        change_percent,
        before_days,
        after_days,
    }
}

fn day_of(ts: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ts)
        .map(|value| value.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

/// 把一条规则插入到 `anchor` 小节之后；找不到锚点就追加到末尾。
///
/// 只做「新增一行」，不做整份重写——`docs/agent-evolution.md` §6.2。
pub(crate) fn insert_rule(content: &str, anchor: &str, text: &str) -> String {
    let rule = normalize_rule_line(text);
    if rule.is_empty() {
        return content.to_string();
    }
    // 去重：同一条规则已在文件里就原样返回。
    // 缺了这一步，重复点「接受」或先手工加过同一行都会写出重复条目——
    // 保存时的去重只覆盖「建议落库」那一刻，管不到写入这一刻。
    let needle = rule.to_ascii_lowercase();
    if content
        .lines()
        .any(|line| normalize_rule_line(line).to_ascii_lowercase() == needle)
    {
        return content.to_string();
    }
    let anchor = anchor.trim();
    if !anchor.is_empty() {
        let mut lines: Vec<String> = content.lines().map(str::to_string).collect();
        if let Some(index) = lines.iter().position(|line| line.trim() == anchor) {
            // 插到该小节最后一个非空行之后，保持组内相邻
            let mut insert_at = lines.len();
            for (offset, line) in lines.iter().enumerate().skip(index + 1) {
                if line.trim_start().starts_with('#') {
                    insert_at = offset;
                    break;
                }
            }
            while insert_at > index + 1 && lines[insert_at - 1].trim().is_empty() {
                insert_at -= 1;
            }
            lines.insert(insert_at, rule);
            let mut joined = lines.join("\n");
            if content.ends_with('\n') {
                joined.push('\n');
            }
            return joined;
        }
    }
    // 锚点缺失：追加到末尾（不丢条目，用户仍可在 UI 里看到落点）
    let mut out = content.trim_end().to_string();
    if !out.is_empty() {
        out.push_str("\n\n");
    }
    out.push_str(&rule);
    out.push('\n');
    out
}

/// 从文件中移除归一化后与该规则完全一致的那一行（停用 / 删除 / 拉黑共用）。
/// 只删精确匹配行：用户改过措辞的规则不动，避免「清理」误伤手写内容。
pub(crate) fn remove_rule(content: &str, text: &str) -> String {
    let needle = normalize_rule_line(text).to_ascii_lowercase();
    if needle.is_empty() {
        return content.to_string();
    }
    let kept: Vec<&str> = content
        .lines()
        .filter(|line| normalize_rule_line(line).to_ascii_lowercase() != needle)
        .collect();
    let mut out = kept.join("\n");
    if content.ends_with('\n') && !out.is_empty() {
        out.push('\n');
    }
    out
}

/// 归一化后的规则行在文件中的行号（1 起）；找不到返回 0。
/// 用于把「已应用」条目指回具体落点——没有行号，用户只能翻整份文件找人。
fn find_rule_line(content: &str, text: &str) -> usize {
    let needle = normalize_rule_line(text).to_ascii_lowercase();
    if needle.is_empty() {
        return 0;
    }
    content
        .lines()
        .position(|line| normalize_rule_line(line).to_ascii_lowercase() == needle)
        .map(|index| index + 1)
        .unwrap_or(0)
}

/// 统一成 `- 正文` 一行；模型偶尔自带列表符号或换行
fn normalize_rule_line(text: &str) -> String {
    let mut line = text.trim().replace("\r\n", "\n");
    line = line.split('\n').next().unwrap_or("").trim().to_string();
    while line.starts_with("- ") || line.starts_with("* ") {
        line = line[2..].trim().to_string();
    }
    if line.is_empty() {
        return String::new();
    }
    format!("- {line}")
}

/// 写入后是否超出该文件预算（行数 / 字节）
pub(crate) fn over_budget(scope: &str, content: &str) -> Option<String> {
    let (max_lines, max_bytes) = if scope == "project" {
        (BUDGET_PROJECT_LINES, BUDGET_PROJECT_BYTES)
    } else {
        (BUDGET_USER_LINES, BUDGET_USER_BYTES)
    };
    let lines = content.lines().count();
    let bytes = content.len();
    if lines > max_lines {
        return Some(format!(
            "{lines} 行，超过上限 {max_lines} 行，请先清理旧规则"
        ));
    }
    if bytes > max_bytes {
        return Some(format!(
            "{bytes} 字节，超过上限 {max_bytes} 字节，请先清理旧规则"
        ));
    }
    None
}

/// 蒸馏产物的字段校验：任何一项不合格就丢弃该条（读侧把关，不信任模型）。
pub(crate) fn validate_suggestion(
    suggestion: &Suggestion,
    candidates: &[Candidate],
    existing: &str,
) -> Result<(), String> {
    if suggestion.text.trim().is_empty() {
        return Err("规则正文为空".to_string());
    }
    let chars = suggestion.text.chars().count();
    if chars > 200 {
        return Err(format!("规则正文 {chars} 字符，超过 200"));
    }
    if suggestion.text.lines().count() > 2 {
        return Err("规则正文超过 2 行".to_string());
    }
    const BANNED: &[&str] = &["注意", "尽量", "建议", "考虑", "最好", "try to"];
    if BANNED.iter().any(|word| suggestion.text.contains(word)) {
        return Err("规则含空话措辞".to_string());
    }
    if suggestion.scope != "user" && suggestion.scope != "project" {
        return Err(format!("未知作用域：{}", suggestion.scope));
    }
    // 自进化只允许写专属文件：写进手写 AGENTS.md 会与用户编辑互相覆盖
    if suggestion.kind != crate::context_files::EVOLVED_KIND {
        return Err(format!("未知文件类型：{}", suggestion.kind));
    }
    if !candidates.iter().any(|item| item.fp == suggestion.fp) {
        return Err("来源指纹不在候选集内（疑似编造）".to_string());
    }
    // 与现有条目去重：规范化后整行相同即视为重复
    let needle = normalize_rule_line(&suggestion.text).to_ascii_lowercase();
    if existing
        .lines()
        .any(|line| normalize_rule_line(line).to_ascii_lowercase() == needle)
    {
        return Err("与现有规则重复".to_string());
    }
    Ok(())
}

/* ------------------------------------------------------------------ *
 * 存储
 * ------------------------------------------------------------------ */

fn evolution_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?
        .join("omp")
        .join("evolution");
    std::fs::create_dir_all(&dir).map_err(|err| format!("创建演化目录失败：{err}"))?;
    Ok(dir)
}

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(evolution_dir(app)?.join("state.json"))
}

fn records_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(evolution_dir(app)?.join("raw.jsonl"))
}

fn suggestions_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(evolution_dir(app)?.join("suggestions.json"))
}

fn read_state(app: &tauri::AppHandle) -> EvolutionState {
    let Ok(path) = state_path(app) else {
        return EvolutionState::default();
    };
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<EvolutionState>(&text).ok())
        .unwrap_or_default()
}

fn write_state(app: &tauri::AppHandle, state: &EvolutionState) -> Result<(), String> {
    let path = state_path(app)?;
    backup_before_write(&path, 5);
    let text =
        serde_json::to_string_pretty(state).map_err(|err| format!("序列化状态失败：{err}"))?;
    atomic_write(&path, text.as_bytes())
}

fn read_records(app: &tauri::AppHandle) -> Vec<FailureRecord> {
    let Ok(path) = records_path(app) else {
        return Vec::new();
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(|line| serde_json::from_str::<FailureRecord>(line).ok())
        .collect()
}

fn write_records(app: &tauri::AppHandle, records: &[FailureRecord]) -> Result<(), String> {
    let path = records_path(app)?;
    backup_before_write(&path, 3);
    let mut text = String::new();
    for record in records {
        let line = serde_json::to_string(record).map_err(|err| format!("序列化记录失败：{err}"))?;
        text.push_str(&line);
        text.push('\n');
    }
    atomic_write(&path, text.as_bytes())
}

/// 读建议库。文件不存在 = 正常空库；**解析失败必须让调用方看见**——
/// 静默返回空表会让「保存草稿」把「空表 + 新条目」整份写回，
/// 已生效规则与永久黑名单一起蒸发，而面板上只显示一条普通成功提示。
fn read_suggestions(app: &tauri::AppHandle) -> Result<SuggestionsFile, String> {
    let path = suggestions_path(app)?;
    if !path.exists() {
        return Ok(SuggestionsFile::default());
    }
    let text = std::fs::read_to_string(&path).map_err(|err| format!("读取演化建议失败：{err}"))?;
    if text.trim().is_empty() {
        return Ok(SuggestionsFile::default());
    }
    serde_json::from_str::<SuggestionsFile>(&text)
        .map_err(|err| format!("演化建议文件已损坏（{}）：{err}", path.display()))
}

fn write_suggestions(app: &tauri::AppHandle, file: &SuggestionsFile) -> Result<(), String> {
    let path = suggestions_path(app)?;
    backup_before_write(&path, 5);
    let text =
        serde_json::to_string_pretty(file).map_err(|err| format!("序列化建议失败：{err}"))?;
    atomic_write(&path, text.as_bytes())
}

/* ------------------------------------------------------------------ *
 * 会话文件扫描
 * ------------------------------------------------------------------ */

pub(crate) fn sessions_dir() -> Option<PathBuf> {
    // 与 context_files 共用同一个 agent 目录来源（含用户主目录回落），
    // 不再自己复制一份 home_dir
    crate::capabilities::agent_dir().map(|dir| dir.join("sessions"))
}

/// 枚举会话文件：按 mtime 倒序，限制数量与年龄。
fn session_files(age_days: i64) -> Vec<PathBuf> {
    let Some(root) = sessions_dir() else {
        return Vec::new();
    };
    let Ok(buckets) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut files: Vec<(i64, PathBuf)> = Vec::new();
    let cutoff = chrono::Utc::now().timestamp_millis() - age_days * 86_400_000;
    for bucket in buckets.flatten() {
        let path = bucket.path();
        if !path.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&path) else {
            continue;
        };
        for entry in entries.flatten() {
            let file = entry.path();
            if file.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() > MAX_SESSION_BYTES {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|value| value.as_millis() as i64)
                .unwrap_or(0);
            if mtime < cutoff {
                continue;
            }
            files.push((mtime, file));
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.truncate(MAX_SESSION_FILES);
    files.into_iter().map(|(_, path)| path).collect()
}

fn stamp_of(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0);
    Some(FileStamp {
        size: meta.len(),
        mtime_ms,
    })
}

/// 从会话头读 cwd（`{"type":"session","cwd":"..."}`）；取不到就回落工作区。
fn session_cwd(text: &str, fallback: &str) -> String {
    for line in text.lines().take(8) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) == Some("session") {
            if let Some(cwd) = value.get("cwd").and_then(Value::as_str) {
                return cwd.to_string();
            }
        }
    }
    fallback.to_string()
}

fn scan_impl(app: &tauri::AppHandle, age_days: i64) -> Result<ScanResult, String> {
    scan_impl_with(app, age_days, &MANUAL_THRESHOLDS)
}

fn scan_impl_with(
    app: &tauri::AppHandle,
    age_days: i64,
    thresholds: &Thresholds,
) -> Result<ScanResult, String> {
    let mut state = read_state(app);
    if !state.enabled {
        return Err("演化功能未启用".to_string());
    }
    let suggestions = read_suggestions(app)?;
    let existing = read_records(app);

    // 按来源文件分组：增量重扫时整组替换，避免同一条失败被记两次
    let mut grouped: BTreeMap<String, Vec<FailureRecord>> = BTreeMap::new();
    for record in existing {
        grouped.entry(record.file.clone()).or_default().push(record);
    }

    let files = session_files(age_days);
    let mut scanned = 0usize;
    let mut skipped = 0usize;
    let mut seen: BTreeSet<String> = BTreeSet::new();

    for path in files {
        let key = path.to_string_lossy().to_string();
        let Some(stamp) = stamp_of(&path) else {
            skipped += 1;
            continue;
        };
        seen.insert(key.clone());
        // 未变化且记录仍在：沿用。两个条件都要满足——只比时间戳的话，
        // raw.jsonl 被删过一次（或备份还原）就会永久漏掉这批文件。
        if state.files.get(&key) == Some(&stamp) && grouped.contains_key(&key) {
            scanned += 1;
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            skipped += 1;
            continue;
        };
        let fallback_cwd = session_cwd(&text, "");
        let records = parse_session_text(&text, &key, stamp.mtime_ms, &fallback_cwd);
        // 空结果也要覆盖：文件可能被压缩重写，旧记录已失效
        grouped.insert(key.clone(), records);
        state.files.insert(key, stamp);
        scanned += 1;
    }

    // 文件已被删除/回收：丢弃对应记录与时间戳
    grouped.retain(|file, _| seen.contains(file));
    state.files.retain(|file, _| seen.contains(file));
    state.last_scan_at = chrono::Utc::now().timestamp_millis();

    let records: Vec<FailureRecord> = grouped.into_values().flatten().collect();
    // 解析阶段可能跑几十秒，不能整段持锁挡住接受/拒绝；落盘前再取锁，
    // 并把期间被其它命令改过的字段（enabled）从最新状态里带回来——
    // 用开头那份快照整份覆盖会把用户在扫描中途关掉的开关又打开。
    let _guard = lock_store();
    let mut latest = read_state(app);
    // 扫描期间用户关掉了开关：不要再落盘，否则关掉之后还会多出一批记录
    if !latest.enabled {
        return Err("演化功能已关闭，本次扫描结果未保存".to_string());
    }
    latest.files = state.files;
    latest.last_scan_at = state.last_scan_at;
    write_records(app, &records)?;
    write_state(app, &latest)?;

    let current_version = current_omp_version();
    let (candidates, unknown_version) = aggregate_filtered(
        &records,
        &suggestions.rejected_fps,
        thresholds,
        &current_version,
        &applied_fps(&suggestions.items),
    );
    let version_filter_complete = !current_version.is_empty()
        && !unknown_version
        && !candidates.iter().any(|item| item.unknown_version_included);
    Ok(ScanResult {
        candidates,
        scanned_files: scanned,
        skipped_files: skipped,
        total_records: records.len(),
        current_omp_version: current_version,
        version_filter_complete,
    })
}

/* ------------------------------------------------------------------ *
 * Tauri 命令
 * ------------------------------------------------------------------ */

#[tauri::command]
pub async fn evolution_status(app: tauri::AppHandle) -> Result<EvolutionStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = read_state(&app);
        let suggestions = read_suggestions(&app)?;
        let records = read_records(&app);
        Ok(EvolutionStatus {
            enabled: state.enabled,
            last_scan_at: state.last_scan_at,
            scanned_files: state.files.len(),
            total_records: records.len(),
            suggestion_count: suggestions
                .items
                .iter()
                .filter(|item| item.status == "proposed")
                .count(),
            sessions_dir: sessions_dir()
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default(),
        })
    })
    .await
    .map_err(|err| format!("演化状态任务异常：{err}"))?
}

#[tauri::command]
pub async fn evolution_scan(app: tauri::AppHandle) -> Result<ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || scan_impl(&app, MAX_SESSION_AGE_DAYS))
        .await
        .map_err(|err| format!("演化扫描任务异常：{err}"))?
}

#[tauri::command]
pub async fn evolution_set_enabled(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut state = read_state(&app);
        state.enabled = enabled;
        write_state(&app, &state)
    })
    .await
    .map_err(|err| format!("演化开关任务异常：{err}"))?
}

/// 自动写入开关：默认关闭，首次开启由前端 confirmDialog 明示风险。
#[tauri::command]
pub async fn evolution_set_auto_enabled(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut state = read_state(&app);
        state.auto_enabled = enabled;
        write_state(&app, &state)
    })
    .await
    .map_err(|err| format!("自动写入开关任务异常：{err}"))?
}

/// 自动运行的当前状态（前端引擎据此判断今天要不要跑）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoRunState {
    pub enabled: bool,
    /// 上次运行日期 `YYYY-MM-DD`（本地）
    pub last_run_date: String,
    pub last_summary: String,
    pub last_error: String,
    /// 是否还没有到「今天」的机会
    pub due: bool,
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn auto_state(state: &EvolutionState) -> AutoRunState {
    AutoRunState {
        enabled: state.auto_enabled,
        last_run_date: state.last_auto_run_date.clone(),
        last_summary: state.last_auto_summary.clone(),
        last_error: state.last_auto_error.clone(),
        due: state.auto_enabled && state.last_auto_run_date != today(),
    }
}

#[tauri::command]
pub async fn evolution_auto_state(app: tauri::AppHandle) -> Result<AutoRunState, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(auto_state(&read_state(&app))))
        .await
        .map_err(|err| format!("读取自动运行状态任务异常：{err}"))?
}

/// 黑名单条目：指纹 + 最近一次的失败证据（展示用，取不到就为空）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockEntry {
    pub fp: String,
    pub samples: Vec<CandidateSample>,
}

#[tauri::command]
pub async fn evolution_blocklist(app: tauri::AppHandle) -> Result<Vec<BlockEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = read_suggestions(&app)?;
        let records = read_records(&app);
        let mut out = Vec::new();
        for fp in &file.rejected_fps {
            let samples: Vec<CandidateSample> = records
                .iter()
                .filter(|record| &record.fp == fp)
                .take(3)
                .map(|record| CandidateSample {
                    cmd: record.cmd.clone(),
                    err: record.err.clone(),
                    ts: record.ts,
                    cwd: record.cwd.clone(),
                    omp_version: record.omp_version.clone(),
                    app_build: record.app_build.clone(),
                })
                .collect();
            out.push(BlockEntry {
                fp: fp.clone(),
                samples,
            });
        }
        Ok(out)
    })
    .await
    .map_err(|err| format!("读取黑名单任务异常：{err}"))?
}

/// 把指纹加入永久黑名单；已应用的条目顺手从专属文件里移除。
///
/// 移除失败**不阻断拉黑**：fp 必须进黑名单，否则这条失败模式改天又被提议一遍。
/// 移除失败只以错误信息回传，用户可重试停用/删除来单独清理文件。
#[tauri::command]
pub async fn evolution_block(
    app: tauri::AppHandle,
    fp: String,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        let targets: Vec<Suggestion> = file
            .items
            .iter()
            .filter(|item| item.fp == fp && item.status == "applied")
            .cloned()
            .collect();
        let mut removal_error = String::new();
        for item in targets {
            if let Err(reason) = remove_applied_rule(&item, cwd.as_deref()) {
                if removal_error.is_empty() {
                    removal_error = reason;
                }
            }
        }
        for item in file.items.iter_mut().filter(|item| item.fp == fp) {
            if item.status != "rejected" {
                item.status = "rejected".to_string();
            }
        }
        if !file.rejected_fps.iter().any(|value| value == &fp) {
            file.rejected_fps.push(fp.clone());
        }
        write_suggestions(&app, &file)?;
        if removal_error.is_empty() {
            Ok(())
        } else {
            Err(removal_error)
        }
    })
    .await
    .map_err(|err| format!("加入黑名单任务异常：{err}"))?
}

#[tauri::command]
pub async fn evolution_unblock(app: tauri::AppHandle, fp: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        file.rejected_fps.retain(|value| value != &fp);
        // 条目回到可重新提议的状态：被拒绝的那几条留在列表里等用户处置
        for item in file.items.iter_mut().filter(|item| item.fp == fp) {
            if item.status == "rejected" {
                item.status = "proposed".to_string();
            }
        }
        write_suggestions(&app, &file)
    })
    .await
    .map_err(|err| format!("解除黑名单任务异常：{err}"))?
}

/// 物理删除一条建议记录（不拉黑：模型可以再次提出同一条）。
#[tauri::command]
pub async fn evolution_delete_suggestion(
    app: tauri::AppHandle,
    id: String,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        let Some(index) = file.items.iter().position(|item| item.id == id) else {
            return Err(format!("建议不存在：{id}"));
        };
        // 已写入的规则要一并从文件里撤掉，否则删掉记录留下孤儿行
        if file.items[index].status == "applied" {
            let item = file.items[index].clone();
            remove_applied_rule(&item, cwd.as_deref())?;
        }
        file.items.remove(index);
        write_suggestions(&app, &file)
    })
    .await
    .map_err(|err| format!("删除演化建议任务异常：{err}"))?
}

/// 把一条已应用规则从专属文件里移除（停用 / 删除 / 拉黑共用）。
///
/// 只在专属文件上操作：手写 AGENTS.md 一行都不碰。
///
/// 找不到原文时返回 `Err` 而不是 `Ok(())`：静默成功会让用户改过措辞的那行
/// 永久留在文件里，且再也不会有任何 applied 记录指向它（重新启用时还会按
/// 存储的原文再插一份，文件里同时存在改写版与原始版）。
fn remove_applied_rule(item: &Suggestion, cwd: Option<&str>) -> Result<(), String> {
    if item.kind != crate::context_files::EVOLVED_KIND {
        // 拆分前的历史条目写在手写文件里，自动动它就是改用户正文——拒绝并说明
        return Err("这条规则是文件拆分前写入手写 AGENTS.md 的，请手动清理".to_string());
    }
    let entry =
        crate::context_files::load_entry(crate::context_files::EVOLVED_KIND, &item.scope, cwd)?;
    // 文件不存在或已空：规则本来就不在生效，无需清理
    if !entry.exists || entry.content.trim().is_empty() {
        return Ok(());
    }
    let next = remove_rule(&entry.content, &item.text);
    if next == entry.content {
        return Err(format!(
            "{} 里找不到这条规则的原文，可能被手工改过；文件里残留的那一行请手动清理",
            entry.path
        ));
    }
    crate::context_files::save_entry(
        crate::context_files::EVOLVED_KIND,
        &item.scope,
        next,
        cwd,
        Some(entry.revision.clone()),
    )?;
    Ok(())
}

/// 停用一条已应用规则：从文件移除，记录保留（可再启用）。
#[tauri::command]
pub async fn evolution_disable(
    app: tauri::AppHandle,
    id: String,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        let Some(index) = file.items.iter().position(|item| item.id == id) else {
            return Err(format!("建议不存在：{id}"));
        };
        if file.items[index].status != "applied" {
            return Err("只有已写入的规则可以停用".to_string());
        }
        let item = file.items[index].clone();
        remove_applied_rule(&item, cwd.as_deref())?;
        file.items[index].status = "disabled".to_string();
        write_suggestions(&app, &file)
    })
    .await
    .map_err(|err| format!("停用规则任务异常：{err}"))?
}

/// 重新启用一条停用的规则：按原锚点插回专属文件。
#[tauri::command]
pub async fn evolution_enable(
    app: tauri::AppHandle,
    id: String,
    cwd: Option<String>,
) -> Result<crate::context_files::ContextFileEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        let Some(index) = file.items.iter().position(|item| item.id == id) else {
            return Err(format!("建议不存在：{id}"));
        };
        if file.items[index].status == "applied" {
            return Err("该规则已在生效中".to_string());
        }
        let item = file.items[index].clone();
        let current_version = current_omp_version();
        crate::context_files::ensure_import(&item.scope, cwd.as_deref())?;
        let entry = crate::context_files::load_entry(
            crate::context_files::EVOLVED_KIND,
            &item.scope,
            cwd.as_deref(),
        )?;
        let next = insert_rule(&entry.content, &item.anchor, &item.text);
        if let Some(reason) = over_budget(&item.scope, &next) {
            return Err(reason);
        }
        let line_no = find_rule_line(&next, &item.text);
        let saved = if next == entry.content {
            entry
        } else {
            crate::context_files::save_entry(
                crate::context_files::EVOLVED_KIND,
                &item.scope,
                next,
                cwd.as_deref(),
                Some(entry.revision.clone()),
            )?
        };
        file.items[index].status = "applied".to_string();
        file.items[index].kind = crate::context_files::EVOLVED_KIND.to_string();
        file.items[index].applied_at = chrono::Utc::now().timestamp_millis();
        file.items[index].applied_app_build = crate::logging::app_build_id().to_string();
        file.items[index].applied_omp_version = current_version;
        file.items[index].target_path = saved.path.clone();
        file.items[index].line_no = line_no;
        write_suggestions(&app, &file)?;
        Ok(saved)
    })
    .await
    .map_err(|err| format!("启用规则任务异常：{err}"))?
}

/// 自动路径的扫描：只看最近 7 天，且用更严的阈值（无人审核兜底）。
#[tauri::command]
pub async fn evolution_auto_scan(app: tauri::AppHandle) -> Result<ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        scan_impl_with(&app, AUTO_SESSION_AGE_DAYS, &AUTO_THRESHOLDS)
    })
    .await
    .map_err(|err| format!("自动扫描任务异常：{err}"))?
}

/// 自动应用的结果：写了几条、被拒几条（带原因）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoApplyResult {
    pub applied: usize,
    pub rejected: Vec<String>,
}

/// 自动写入：直接落盘，不等人工确认。
///
/// 安全边界全在这里：目标固定为专属文件（`EVOLVED_KIND`）、必须先有导入行、
/// 每条都过 `validate_suggestion`、单轮条数上限、预算超限转补审阅而不是丢弃。
#[tauri::command]
pub async fn evolution_auto_apply(
    app: tauri::AppHandle,
    items: Vec<Suggestion>,
    cwd: Option<String>,
) -> Result<AutoApplyResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut state = read_state(&app);
        if !state.auto_enabled {
            return Err("自动写入未开启".to_string());
        }
        let records = read_records(&app);
        let mut file = read_suggestions(&app)?;
        let current_version = current_omp_version();
        let (candidates, unknown_version) = aggregate_filtered(
            &records,
            &file.rejected_fps,
            &AUTO_THRESHOLDS,
            &current_version,
            &applied_fps(&file.items),
        );
        if current_version.is_empty()
            || unknown_version
            || candidates.iter().any(|item| item.unknown_version_included)
        {
            return Err("当前 omp 版本或候选版本未知，自动写入已跳过".into());
        }

        let mut applied = 0usize;
        let mut rejected: Vec<String> = Vec::new();
        // 同一次运行里按作用域分别累计，避免两个 scope 互相吃预算
        for mut item in items.into_iter().take(AUTO_MAX_WRITES) {
            item.kind = crate::context_files::EVOLVED_KIND.to_string();
            item.status = "proposed".to_string();
            item.created_at = chrono::Utc::now().timestamp_millis();
            item.scope = if item.scope == "project" {
                "project".into()
            } else {
                "user".into()
            };
            item.id = format!(
                "evo-{}-{}-{}",
                item.scope,
                item.kind,
                item.fp.replace(['|', ':', '.'], "-")
            );
            if file.items.iter().any(|existing| {
                existing.fp == item.fp
                    && existing.scope == item.scope
                    && existing.kind == item.kind
                    && existing.status != "rejected"
            }) {
                rejected.push(format!("{}：已存在同一来源的建议", item.fp));
                continue;
            }
            // 证据快照：没有它，事后无法回答「这条规则是从哪几次失败来的」
            item.evidence = candidates
                .iter()
                .find(|candidate| candidate.fp == item.fp)
                .map(|candidate| candidate.samples.clone())
                .unwrap_or_default();
            let entry = match crate::context_files::load_entry(
                crate::context_files::EVOLVED_KIND,
                &item.scope,
                cwd.as_deref(),
            ) {
                Ok(entry) => entry,
                Err(reason) => {
                    rejected.push(format!("{}：{reason}", item.fp));
                    continue;
                }
            };
            if let Err(reason) = validate_suggestion(&item, &candidates, &entry.content) {
                rejected.push(format!("{}：{reason}", item.fp));
                continue;
            }
            let next = insert_rule(&entry.content, &item.anchor, &item.text);
            if let Some(reason) = over_budget(&item.scope, &next) {
                // 预算超限不写盘，但条目留下等人工处理——静默丢弃等于白跑一次
                rejected.push(format!("{}：{reason}", item.fp));
                item.status = "proposed".to_string();
                file.items.push(item);
                continue;
            }
            if let Err(reason) = crate::context_files::ensure_import(&item.scope, cwd.as_deref()) {
                rejected.push(format!("{}：{reason}", item.fp));
                continue;
            }
            let line_no = find_rule_line(&next, &item.text);
            let saved = match crate::context_files::save_entry(
                crate::context_files::EVOLVED_KIND,
                &item.scope,
                next,
                cwd.as_deref(),
                Some(entry.revision.clone()),
            ) {
                Ok(saved) => saved,
                Err(reason) => {
                    rejected.push(format!("{}：{reason}", item.fp));
                    continue;
                }
            };
            item.status = "applied".to_string();
            item.applied_at = chrono::Utc::now().timestamp_millis();
            item.applied_app_build = crate::logging::app_build_id().to_string();
            item.applied_omp_version = current_version.clone();
            item.target_path = saved.path.clone();
            item.line_no = line_no;
            file.items.push(item);
            applied += 1;
        }

        write_suggestions(&app, &file)?;
        state.last_auto_run_date = today();
        state.last_auto_summary = format!("自动写入 {applied} 条，{} 条未通过校验", rejected.len());
        state.last_auto_error = if applied == 0 && !rejected.is_empty() {
            rejected.join("；")
        } else {
            String::new()
        };
        write_state(&app, &state)?;
        log::info!(
            "演化自动运行（{}）：写入 {applied} 条，拒绝 {} 条",
            state.last_auto_run_date,
            rejected.len()
        );
        Ok(AutoApplyResult { applied, rejected })
    })
    .await
    .map_err(|err| format!("自动写入任务异常：{err}"))?
}

#[tauri::command]
pub async fn evolution_list_suggestions(app: tauri::AppHandle) -> Result<SuggestionsFile, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = read_state(&app);
        let records = read_records(&app);
        let mut file = read_suggestions(&app)?;
        for item in &mut file.items {
            if item.status == "applied" && item.applied_at > 0 {
                item.impact = Some(rule_impact(item, &records, state.last_scan_at));
            }
        }
        Ok(file)
    })
    .await
    .map_err(|err| format!("读取演化建议任务异常：{err}"))?
}

/// 保存蒸馏产物：逐条校验（字段、长度、禁用词、指纹存在、去重），不合格的丢弃。
///
/// 返回 `(保存数, 丢弃原因列表)`，让 UI 能解释「为什么只出来 1 条」。
#[tauri::command]
pub async fn evolution_save_suggestions(
    app: tauri::AppHandle,
    items: Vec<Suggestion>,
    cwd: Option<String>,
) -> Result<(usize, Vec<String>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let state = read_state(&app);
        if !state.enabled {
            return Err("演化功能未启用".to_string());
        }
        let records = read_records(&app);
        let mut file = read_suggestions(&app)?;
        let current_version = current_omp_version();
        let (candidates, _) = aggregate_filtered(
            &records,
            &file.rejected_fps,
            &MANUAL_THRESHOLDS,
            &current_version,
            &applied_fps(&file.items),
        );

        let mut saved = 0usize;
        let mut rejected: Vec<String> = Vec::new();
        for mut item in items {
            item.status = "proposed".to_string();
            item.created_at = chrono::Utc::now().timestamp_millis();
            item.scope = if item.scope == "project" {
                "project".into()
            } else {
                "user".into()
            };
            // 目标类型由后端定死：模型的输出不可信，写错类型就会覆盖用户手写正文
            item.kind = crate::context_files::EVOLVED_KIND.to_string();
            // id 由「来源指纹 + 作用域 + 类型」唯一决定：同一条证据可能同时产出
            // 用户级与项目级两条规则，只用指纹会把后者挡掉；而只用前端传来的 id
            // 又挡不住模型换措辞重复提同一条
            item.id = format!(
                "evo-{}-{}-{}",
                item.scope,
                item.kind,
                item.fp.replace(['|', ':', '.'], "-")
            );
            if file.items.iter().any(|existing| {
                existing.fp == item.fp
                    && existing.scope == item.scope
                    && existing.kind == item.kind
                    && existing.status != "rejected"
            }) {
                rejected.push(format!("{}：已存在同一来源的建议", item.fp));
                continue;
            }
            // 模型输出的 evidence 不可信；原始记录按候选指纹补齐，最多 3 条。
            item.evidence = candidates
                .iter()
                .find(|candidate| candidate.fp == item.fp)
                .map(|candidate| candidate.samples.clone())
                .unwrap_or_default();
            // 项目级去重必须读**该项目**的文件：不传 cwd 时 load_entry 必然失败，
            // 去重会静默失效、同一规则被反复提议
            let entry = crate::context_files::load_entry(&item.kind, &item.scope, cwd.as_deref());
            let existing_text = match entry {
                Ok(entry) => entry.content,
                Err(reason) if item.scope == "project" => {
                    rejected.push(format!("{}：{reason}", item.fp));
                    continue;
                }
                Err(_) => String::new(),
            };
            match validate_suggestion(&item, &candidates, &existing_text) {
                Ok(()) => {
                    file.items.push(item);
                    saved += 1;
                }
                Err(reason) => rejected.push(format!("{}：{reason}", item.fp)),
            }
        }
        write_suggestions(&app, &file)?;
        Ok((saved, rejected))
    })
    .await
    .map_err(|err| format!("保存演化建议任务异常：{err}"))?
}

/// 应用一条建议：读现状 → 插入一行 → 预算检查 → revision 校验 → 原子写。
#[tauri::command]
pub async fn evolution_apply(
    app: tauri::AppHandle,
    id: String,
    cwd: Option<String>,
    text_override: Option<String>,
) -> Result<crate::context_files::ContextFileEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 必须与 reject / save_suggestions 串行：状态检查（applied）与写盘之间
        // 有上下文文件 IO，两个请求交错会双双通过检查、写两遍
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        let index = file
            .items
            .iter()
            .position(|item| item.id == id)
            .ok_or_else(|| format!("建议不存在：{id}"))?;
        // 已处理过的不再接受第二次：并发点击 / 双击都会走到这里，
        // 幂等要靠状态 + 规则去重两道，缺一个就会写出重复行
        if file.items[index].status == "applied" {
            return Err("该建议已写入，无需重复操作".to_string());
        }
        let item = file.items[index].clone();
        let text = text_override.unwrap_or_else(|| item.text.clone());
        let current_version = current_omp_version();

        // 先确保导入行存在：没有 `@AGENTS.evolved.md` 时，专属文件写得再对也不生效
        let imported = crate::context_files::ensure_import(&item.scope, cwd.as_deref())?;
        let entry = crate::context_files::load_entry(
            crate::context_files::EVOLVED_KIND,
            &item.scope,
            cwd.as_deref(),
        )?;
        let next = insert_rule(&entry.content, &item.anchor, &text);
        // 内容没变 = 这条规则已经在文件里（手工加过，或上次写入后状态没来得及更新）：
        // 只纠正状态，不重复写盘
        if next == entry.content {
            file.items[index].status = "applied".to_string();
            file.items[index].kind = crate::context_files::EVOLVED_KIND.to_string();
            file.items[index].applied_at = chrono::Utc::now().timestamp_millis();
            file.items[index].applied_app_build = crate::logging::app_build_id().to_string();
            file.items[index].applied_omp_version = current_version.clone();
            file.items[index].target_path = entry.path.clone();
            file.items[index].line_no = find_rule_line(&entry.content, &text);
            write_suggestions(&app, &file)?;
            return Ok(entry);
        }
        if let Some(reason) = over_budget(&item.scope, &next) {
            return Err(reason);
        }
        let line_no = find_rule_line(&next, &text);
        let saved = crate::context_files::save_entry(
            crate::context_files::EVOLVED_KIND,
            &item.scope,
            next,
            cwd.as_deref(),
            Some(entry.revision.clone()),
        )?;

        file.items[index].status = "applied".to_string();
        file.items[index].kind = crate::context_files::EVOLVED_KIND.to_string();
        file.items[index].text = text;
        file.items[index].applied_at = chrono::Utc::now().timestamp_millis();
        file.items[index].applied_app_build = crate::logging::app_build_id().to_string();
        file.items[index].applied_omp_version = current_version.clone();
        file.items[index].target_path = saved.path.clone();
        file.items[index].line_no = line_no;
        write_suggestions(&app, &file)?;
        log::info!(
            "演化规则已写入 {}（{} / {}），导入行{}：{}",
            saved.path,
            item.scope,
            item.kind,
            if imported { "已补" } else { "已存在" },
            item.fp
        );
        Ok(saved)
    })
    .await
    .map_err(|err| format!("应用演化建议任务异常：{err}"))?
}

/// 拒绝一条建议：状态置 rejected，并把指纹加入永久黑名单。
#[tauri::command]
pub async fn evolution_reject(app: tauri::AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        let Some(item) = file.items.iter_mut().find(|item| item.id == id) else {
            return Err(format!("建议不存在：{id}"));
        };
        item.status = "rejected".to_string();
        let fp = item.fp.clone();
        if !file.rejected_fps.iter().any(|value| value == &fp) {
            file.rejected_fps.push(fp);
        }
        write_suggestions(&app, &file)
    })
    .await
    .map_err(|err| format!("拒绝演化建议任务异常：{err}"))?
}

/* ------------------------------------------------------------------ *
 * 单测
 * ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    fn record(ts: i64, sid: &str, fp: &str) -> FailureRecord {
        record_version(ts, sid, fp, "18.12.2")
    }

    fn record_version(ts: i64, sid: &str, fp: &str, version: &str) -> FailureRecord {
        FailureRecord {
            file: format!("/sessions/{sid}.jsonl"),
            ts,
            sid: sid.to_string(),
            cwd: "F:/p".to_string(),
            tool: "bash".to_string(),
            fp: fp.to_string(),
            cmd: "dir | head".to_string(),
            err: "'head' 不是内部或外部命令".to_string(),
            omp_version: version.to_string(),
            app_build: "build-1".to_string(),
        }
    }

    #[test]
    fn remove_rule_drops_only_exact_line() {
        let content = "## Shell\n\n- Windows 无 head\n- Windows 无 tail\n";
        let next = remove_rule(content, "Windows 无 head");
        assert!(!next.contains("Windows 无 head"), "目标行应被移除：{next}");
        assert!(next.contains("Windows 无 tail"), "其它行不能动：{next}");
        // 措辞不同不算同一条：清理不能误伤手写内容
        assert_eq!(remove_rule(content, "Windows 无 more"), content);
        assert_eq!(remove_rule(content, ""), content);
    }

    #[test]
    fn remove_rule_respects_trailing_newline() {
        assert_eq!(remove_rule("- a\n- b\n", "a"), "- b\n");
        assert_eq!(remove_rule("- a\n- b", "a"), "- b");
        // 删空了不该留下一个空行
        assert_eq!(remove_rule("- a\n", "a"), "");
    }

    #[test]
    fn find_rule_line_points_at_inserted_row() {
        let content = "## Shell\n\n- first\n- second\n";
        assert_eq!(find_rule_line(content, "second"), 4);
        assert_eq!(find_rule_line(content, "- second"), 4, "列表符号不影响定位");
        assert_eq!(find_rule_line(content, "missing"), 0);
    }

    #[test]
    fn evolved_only_kind_is_accepted() {
        let mut suggestion = Suggestion {
            id: "evo-user-evolved-x".to_string(),
            fp: "fp1".to_string(),
            scope: "user".to_string(),
            kind: "evolved".to_string(),
            anchor: String::new(),
            text: "Windows 无 head，用 PowerShell 等价命令".to_string(),
            rationale: String::new(),
            status: "proposed".to_string(),
            created_at: 0,
            applied_at: 0,
            target_path: String::new(),
            line_no: 0,
            evidence: Vec::new(),
            ..Suggestion::default()
        };
        let candidates = vec![Candidate {
            fp: "fp1".to_string(),
            occurrences: 3,
            sessions: 2,
            days: 2,
            first_seen: 0,
            last_seen: 0,
            samples: Vec::new(),
            unknown_version_included: false,
        }];
        assert!(validate_suggestion(&suggestion, &candidates, "").is_ok());
        // 写手写 AGENTS.md 的旧类型必须被挡掉：那会覆盖用户正文
        suggestion.kind = "agents".to_string();
        assert!(validate_suggestion(&suggestion, &candidates, "").is_err());
        suggestion.kind = "rules".to_string();
        assert!(validate_suggestion(&suggestion, &candidates, "").is_err());
    }

    #[test]
    fn fingerprint_merges_same_usage() {
        let a = fingerprint("dir | head");
        let b = fingerprint("ls | head");
        let c = fingerprint("cat src/x.ts | head -5");
        assert_eq!(a, b, "首 token 不同但骨架相同应归并");
        assert_eq!(a, c, "带路径与数字的同类用法应归并");
        assert_ne!(
            a,
            fingerprint("dir | findstr head"),
            "不同操作符骨架不能归并"
        );
    }

    #[test]
    fn fingerprint_normalizes_paths_and_numbers() {
        let one = fingerprint("node scripts/build.mjs --port 3000");
        let two = fingerprint("node scripts/test.mjs --port 8080");
        assert_eq!(one, two, "不同脚本与端口应归并（无操作符时按整条归一）");
        // 无操作符时不同命令本身就是不同用法，不能归并
        assert_ne!(
            fingerprint("node scripts/build.mjs"),
            fingerprint("pnpm install")
        );
    }

    #[test]
    fn noise_filter_drops_transient_failures() {
        assert!(is_noise("Error: connect ETIMEDOUT 1.2.3.4:443"));
        assert!(is_noise("429 Too Many Requests"));
        assert!(is_noise("request aborted by user"));
        assert!(!is_noise("'head' 不是内部或外部命令"));
        assert!(!is_noise("系统找不到指定的路径"));
    }

    #[test]
    fn redact_masks_credentials() {
        assert_eq!(
            redact("export KEY=sk-abcdefghijklmnop"),
            "export KEY=<redacted>",
            "带前缀的值遮罩，键名保留"
        );
        assert_eq!(
            redact("token=supersecretvalue"),
            "token=<redacted>",
            "键值形态只遮值"
        );
        assert_eq!(
            redact("Authorization: Bearer abcdefghijklmn"),
            "Authorization: <redacted>",
            "凭据值跨空白：遮罩态延续到下一个 token"
        );
        assert_eq!(
            redact("token=a; echo done"),
            "token=a; echo done",
            "示例值与 shell 分隔符都不该被糊"
        );
        assert_eq!(redact("normal text"), "normal text");
        assert_eq!(redact("sk-sh"), "sk-sh", "太短不判为凭据");
        assert_eq!(redact("token=a"), "token=a", "示例值不该被糊掉");
        assert_eq!(
            redact("sk-abcdefghijklmnop"),
            "<redacted>",
            "裸凭据整 token 遮罩"
        );
    }

    #[test]
    fn first_line_only() {
        assert_eq!(first_line_limited("boom\nstack line"), "boom");
        let long = "x".repeat(400);
        assert!(first_line_limited(&long).chars().count() <= 301);
    }

    /// 遮罩必须逐行处理：先 redact 再取首行时，整段被压成一行会让后续行
    /// 混进签名（`parse_session_text` 正是这个顺序）。
    #[test]
    fn redact_preserves_lines_so_first_line_still_holds() {
        let text = "error: command failed\nAuthorization: Bearer abcdefghijklmn\nmore";
        let sanitized = redact(text);
        assert_eq!(
            sanitized.lines().count(),
            3,
            "遮罩不能把多行压成一行：{sanitized:?}"
        );
        assert_eq!(first_line_limited(&sanitized), "error: command failed");
        assert!(
            !sanitized.contains("abcdefghijklmn"),
            "凭据仍要遮住：{sanitized}"
        );
    }

    /// 引号包裹的键值形态：`curl -H "Authorization: Bearer …"` 里的键名带引号，
    /// 不与键名表字面相等就整条漏出去。
    #[test]
    fn redact_masks_quoted_credentials() {
        let header = redact(r#"-H "Authorization: Bearer abcdefghijklmn""#);
        assert!(
            !header.contains("abcdefghijklmn"),
            "引号内的凭据必须遮住：{header}"
        );
        assert!(header.contains("<redacted>"), "{header}");
        assert_eq!(redact(r#"secret="abcdefgh""#), "secret=<redacted>");
    }

    #[test]
    fn aggregate_requires_three_signals() {
        let day = 86_400_000i64;
        // 同一会话 3 次：跨会话不满足
        let same_session = vec![
            record(0, "a", "f1"),
            record(0, "a", "f1"),
            record(0, "a", "f1"),
        ];
        assert!(aggregate_with(&same_session, &[], &MANUAL_THRESHOLDS).is_empty());

        // 两个会话但同一天：跨天不满足
        let same_day = vec![
            record(0, "a", "f2"),
            record(1, "a", "f2"),
            record(2, "b", "f2"),
        ];
        assert!(aggregate_with(&same_day, &[], &MANUAL_THRESHOLDS).is_empty());

        // 三条信号都满足
        let full = vec![
            record(0, "a", "f3"),
            record(day, "a", "f3"),
            record(2 * day, "b", "f3"),
        ];
        let candidates = aggregate_with(&full, &[], &MANUAL_THRESHOLDS);
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].sessions, 2);
        assert_eq!(candidates[0].days, 3);
    }

    #[test]
    fn aggregate_skips_rejected() {
        let day = 86_400_000i64;
        let records = vec![
            record(0, "a", "f4"),
            record(day, "a", "f4"),
            record(2 * day, "b", "f4"),
        ];
        assert!(aggregate_with(&records, &["f4".to_string()], &MANUAL_THRESHOLDS).is_empty());
    }

    #[test]
    fn aggregate_filters_known_mismatched_versions() {
        let day = 86_400_000i64;
        let records = vec![
            record_version(0, "a", "f1", "18.12.2"),
            record_version(day, "a", "f1", "18.12.2"),
            record_version(2 * day, "b", "f1", "18.12.2"),
            record_version(0, "a", "f2", "18.11.0"),
            record_version(day, "a", "f2", "18.12.2"),
            record_version(2 * day, "b", "f2", "18.12.2"),
            record_version(0, "a", "f3", "18.11.0"),
            record_version(day, "a", "f3", "18.11.0"),
            record_version(2 * day, "b", "f3", "18.11.0"),
        ];
        let (candidates, unknown) =
            aggregate_filtered(&records, &[], &MANUAL_THRESHOLDS, "18.12.2", &[]);
        assert!(!unknown);
        assert!(candidates.iter().all(|item| item.fp != "f3"));
        assert_eq!(
            candidates
                .iter()
                .find(|item| item.fp == "f1")
                .unwrap()
                .occurrences,
            3
        );

        // 已应用指纹不再进入候选，但记录本身没有被删除或改写。
        let mut records = records;
        records.push(record_version(0, "a", "f4", "18.12.2"));
        records.push(record_version(day, "a", "f4", "18.12.2"));
        records.push(record_version(2 * day, "b", "f4", "18.12.2"));
        let (candidates, _) = aggregate_filtered(
            &records,
            &[],
            &MANUAL_THRESHOLDS,
            "18.12.2",
            &["f4".to_string()],
        );
        assert!(candidates.iter().all(|item| item.fp != "f4"));
        assert_eq!(records.iter().filter(|record| record.fp == "f4").count(), 3);
    }

    #[test]
    fn aggregate_keeps_unknown_versions_and_marks_them() {
        let day = 86_400_000i64;
        let base = 1_700_000_000_000i64;
        let records = vec![
            record_version(base, "a", "f1", ""),
            record_version(base + day, "a", "f1", ""),
            record_version(base + 2 * day, "b", "f1", ""),
            record_version(base, "a", "f2", "18.11.0"),
            record_version(base + day, "a", "f2", "18.11.0"),
            record_version(base + 2 * day, "b", "f2", "18.11.0"),
        ];
        let (candidates, unknown) =
            aggregate_filtered(&records, &[], &MANUAL_THRESHOLDS, "18.12.2", &[]);
        assert!(unknown, "版本未知记录进入候选，不能宣称过滤完成");
        assert_eq!(candidates.len(), 1, "{candidates:?}");
        assert!(candidates[0].unknown_version_included);
        assert_eq!(candidates[0].occurrences, 3);
        assert_eq!(candidates[0].samples[0].omp_version, "");
        assert_eq!(candidates[0].samples[0].app_build, "build-1");

        // 当前版本也未知：所有记录保留，所有候选都要标记。
        let (candidates, unknown) = aggregate_filtered(&records, &[], &MANUAL_THRESHOLDS, "", &[]);
        assert!(unknown);
        assert_eq!(candidates.len(), 2);
        assert!(
            candidates
                .iter()
                .all(|item| item.unknown_version_included || item.fp == "f2"),
            "{candidates:?}"
        );
    }

    #[test]
    fn impact_uses_seven_day_windows_and_same_fingerprint_version() {
        let day = 86_400_000i64;
        let applied_at = 30 * day + 43_200_000;
        let now = applied_at + 7 * day;
        let mut item = Suggestion {
            fp: "f1".to_string(),
            status: "applied".to_string(),
            applied_at,
            applied_omp_version: "18.12.2".to_string(),
            ..Suggestion::default()
        };
        let mut records = vec![
            record_version(applied_at - day, "a", "f1", "18.12.2"),
            record_version(applied_at - 2 * day, "a", "f1", "18.12.2"),
            record_version(applied_at - 3 * day, "a", "f1", "18.12.2"),
            record_version(applied_at - 4 * day, "a", "f1", "18.12.2"),
            record_version(applied_at + day, "a", "f1", "18.12.2"),
            record_version(applied_at + 2 * day, "a", "f1", "18.12.2"),
        ];
        // 边界外、异版本、异指纹都不计入。
        records.push(record_version(applied_at - 8 * day, "a", "f1", "18.12.2"));
        records.push(record_version(applied_at + day, "a", "f1", "18.11.0"));
        records.push(record_version(applied_at + day, "a", "f2", "18.12.2"));
        let impact = rule_impact_at(&item, &records, now, applied_at + 7 * day);
        assert_eq!(impact.before_count, 4);
        assert_eq!(impact.after_count, 2);
        assert_eq!(impact.before_days, 7);
        assert_eq!(impact.after_days, 7);
        assert!((impact.before_per_day - 4.0 / 7.0).abs() < 1e-9);
        assert!((impact.after_per_day - 2.0 / 7.0).abs() < 1e-9);
        assert!(
            (impact.change_percent.unwrap() - 50.0).abs() < 1e-9,
            "{impact:?}"
        );

        // 未满 7 天：保留原始计数/日均，但不给出变化百分比。
        let partial = rule_impact_at(&item, &records, applied_at + 3 * day, applied_at + 3 * day);
        assert_eq!(partial.after_days, 4);
        assert_eq!(partial.after_count, 2);
        assert_eq!(partial.change_percent, None);
        assert!((partial.after_per_day - 0.5).abs() < 1e-9);

        // 基线为 0：无法计算下降比例。
        let zero = rule_impact_at(
            &item,
            &[record(applied_at + day, "a", "f1")],
            now,
            applied_at + 7 * day,
        );
        assert_eq!(zero.before_count, 0);
        assert_eq!(zero.change_percent, None);

        // 历史条目没有版本：只能退化为同指纹统计，不能冒充版本内统计。
        item.applied_omp_version.clear();
        let legacy = rule_impact_at(&item, &records, now, applied_at + 7 * day);
        assert_eq!(legacy.after_count, 3);
        assert_eq!(legacy.after_days, 0, "历史条目无法限定同版本观察期");
        assert_eq!(legacy.after_per_day, 0.0);
        assert_eq!(legacy.change_percent, None);

        // 长时间未扫描：旧记录不能充当观察期数据，否则零失败会伪造 100% 改善。
        item.applied_omp_version = "18.12.2".to_string();
        let stale = rule_impact_at(&item, &records, now, applied_at + 2 * day);
        assert_eq!(stale.after_days, 3);
        assert_eq!(stale.change_percent, None);
    }

    #[test]
    fn version_probe_accepts_only_semantic_version_tokens() {
        assert_eq!(
            current_omp_version_from("omp 18.12.2（退出码 0）"),
            "18.12.2"
        );
        assert_eq!(
            current_omp_version_from("omp/19.3.0-beta.1"),
            "19.3.0-beta.1"
        );
        assert_eq!(current_omp_version_from("探测失败：cli.js: 拒绝访问"), "");
        assert_eq!(current_omp_version_from(""), "");
    }

    #[test]
    fn parse_pairs_start_with_result() {
        let text = [
            r#"{"type":"session","cwd":"F:/proj"}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"bash","args":{"command":"dir | head"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":[{"type":"text","text":"'head' 不是内部或外部命令"}]},"timestamp":"2026-10-19T04:23:20.991Z"}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","isError":false,"content":[{"type":"text","text":"ok"}]}}"#,
            "not json at all",
        ]
        .join("\n");

        let records =
            parse_session_text(&text, "/x/2026-01-01T00-00-00-000Z_abc.jsonl", 0, "F:/proj");
        assert_eq!(records.len(), 1, "只收失败且能配到命令的条目");
        assert!(records[0].omp_version.is_empty());
        assert_eq!(records[0].app_build, crate::logging::app_build_id());
        assert_eq!(records[0].cmd, "dir | head");
        assert_eq!(records[0].sid, "abc");
        assert!(records[0].ts > 0);
    }

    #[test]
    fn parse_uses_each_runtime_version_with_header_fallback() {
        let text = [
            r#"{"type":"session","runtime":{"version":"18.11.0"}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"bash","args":{"command":"dir | head"}}}"#,
            r#"{"type":"message","runtime":{"version":"18.12.2"},"message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":"'head' 不是内部或外部命令"}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"bash","args":{"command":"dir | head"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","isError":true,"content":"'head' 不是内部或外部命令"}}"#,
        ]
        .join("\n");
        let records = parse_session_text(&text, "/x/s.jsonl", 0, "");
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].omp_version, "18.12.2", "当前行版本优先");
        assert_eq!(records[1].omp_version, "18.11.0", "缺行版本时回落会话头");
        assert!(records
            .iter()
            .all(|record| record.app_build == crate::logging::app_build_id()));
    }

    #[test]
    fn parse_ignores_non_shell_tools() {
        let text = [
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"read","args":{"path":"a.ts"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","isError":true,"content":[{"type":"text","text":"ENOENT"}]}}"#,
        ]
        .join("\n");
        assert!(parse_session_text(&text, "/x/s.jsonl", 0, "").is_empty());
    }

    #[test]
    fn insert_rule_after_anchor() {
        let content = "# T\n\n## Shell\n\n- a\n\n## Other\n\n- b\n";
        let next = insert_rule(content, "## Shell", "Windows 无 head");
        assert!(
            next.contains("- a\n- Windows 无 head\n\n## Other"),
            "插在该小节末尾：{next}"
        );
    }

    #[test]
    fn insert_rule_appends_when_anchor_missing() {
        let content = "# T\n\n- a\n";
        let next = insert_rule(content, "## Nope", "新规则");
        assert!(next.ends_with("- 新规则\n"), "{next}");
        assert!(next.contains("- a"));
    }

    #[test]
    fn insert_rule_skips_duplicates() {
        // 修复前：同一条规则会被写第二遍（重复点「接受」或手工加过同一行）
        let content = "# T\n\n## Shell\n\n- Windows 无 head\n";
        let once = insert_rule(content, "## Shell", "Windows 无 head");
        assert_eq!(once, content, "已存在的规则不该重复写入");

        let with_marker = insert_rule(content, "## Shell", "- Windows 无 head");
        assert_eq!(with_marker, content, "列表符号差异也算同一条");

        let different_case = insert_rule(content, "## Shell", "windows 无 head");
        assert_eq!(different_case, content, "大小写差异也算同一条");
    }

    #[test]
    fn insert_rule_allows_similar_but_distinct_rules() {
        let content = "## Shell\n\n- Windows 无 head\n";
        let next = insert_rule(content, "## Shell", "Windows 无 tail");
        assert!(
            next.contains("- Windows 无 tail"),
            "不同规则仍要写入：{next}"
        );
        assert!(next.contains("- Windows 无 head"));
    }

    #[test]
    fn insert_rule_strips_list_marker() {
        let next = insert_rule("", "", "- 已有符号");
        assert_eq!(next, "- 已有符号\n");
    }

    #[test]
    fn budget_rejects_oversized() {
        let small = "- a\n";
        assert!(over_budget("user", small).is_none());
        let huge = "x".repeat(BUDGET_USER_BYTES + 1);
        assert!(over_budget("user", &huge).is_some());
        let many = "- a\n".repeat(BUDGET_PROJECT_LINES + 1);
        assert!(over_budget("project", &many).is_some());
    }

    #[test]
    #[ignore = "读真实 ~/.omp/agent/sessions，CI 上无数据；本地 cargo test -- --ignored --nocapture evolution::tests::real_scan"]
    fn real_scan_reports_real_commands() {
        let files = super::session_files(MAX_SESSION_AGE_DAYS);
        assert!(!files.is_empty(), "本机应存在会话文件");
        let mut records = Vec::new();
        for path in &files {
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            let key = path.to_string_lossy().to_string();
            let stamp = super::stamp_of(&path).unwrap_or_default();
            let cwd = super::session_cwd(&text, "");
            records.extend(super::parse_session_text(&text, &key, stamp.mtime_ms, &cwd));
        }
        println!("files={} records={}", files.len(), records.len());
        let candidates = aggregate_with(&records, &[], &MANUAL_THRESHOLDS);
        for candidate in candidates.iter().take(5) {
            println!(
                "{} {}x/{}s/{}d",
                candidate.fp, candidate.occurrences, candidate.sessions, candidate.days
            );
            for sample in &candidate.samples {
                println!("   $ {}", sample.cmd);
                println!("   ! {}", sample.err);
            }
        }
        // 脱敏抽检：记录里不该出现前缀形态的明文凭据
        for record in &records {
            for token in record
                .cmd
                .split_whitespace()
                .chain(record.err.split_whitespace())
            {
                assert!(!looks_secret(token), "未脱敏的凭据形态：{token}");
            }
        }
        assert!(!records.is_empty(), "应能解析出历史失败记录");
    }

    #[test]
    fn fingerprint_handles_multibyte_text() {
        // 错误文案与路径里的中文会让按字节切分 panic（start byte index 不是 char boundary）
        let one = fingerprint("node 脚本.mjs | Select-String \"错误\"");
        let two = fingerprint("node 其他.mjs | Select-String \"别的\"");
        assert_eq!(one, two, "路径与引号内容的差异不该影响指纹");
        assert_eq!(fingerprint("dir | 列出"), fingerprint("dir | 列出"));
    }

    #[test]
    fn validate_rejects_hallucinated_fp_and_banned_words() {
        let candidates = vec![Candidate {
            fp: "f1".to_string(),
            occurrences: 3,
            sessions: 2,
            days: 2,
            first_seen: 0,
            last_seen: 0,
            samples: Vec::new(),
            unknown_version_included: false,
        }];
        let mut suggestion = Suggestion {
            id: "x".into(),
            fp: "f1".into(),
            scope: "user".into(),
            kind: "evolved".into(),
            anchor: String::new(),
            text: "Windows 无 head".into(),
            rationale: String::new(),
            status: "proposed".into(),
            created_at: 0,
            applied_at: 0,
            target_path: String::new(),
            line_no: 0,
            evidence: Vec::new(),
            ..Suggestion::default()
        };
        assert!(validate_suggestion(&suggestion, &candidates, "").is_ok());

        suggestion.fp = "nope".into();
        assert!(validate_suggestion(&suggestion, &candidates, "").is_err());

        suggestion.fp = "f1".into();
        suggestion.text = "注意不要用 head".into();
        assert!(validate_suggestion(&suggestion, &candidates, "").is_err());
    }

    /// 停用/删除时文件里找不到原文，必须报错而不是静默成功：
    /// 静默 Ok 会让用户改过措辞的那行永久残留，且不再有任何 applied 记录指向它。
    #[test]
    fn remove_missing_rule_line_is_reported_not_swallowed() {
        // 语义由 remove_applied_rule 实现，但它依赖 AppHandle；这里固化它依赖的
        // 判定：remove_rule 内容不变即「没找到」，调用方据此必须报错
        let content = "- 用户改写过的措辞\n";
        assert_eq!(remove_rule(content, "存储里的原文"), content);
    }

    /// 空文件 / 文件不存在时清理应是无操作：规则本来就不在生效。
    /// 与上一条合起来就是「有内容但找不到 → 报错；没内容 → 放行」。
    #[test]
    fn remove_rule_on_empty_content_is_noop() {
        assert_eq!(remove_rule("", "任何原文"), "");
        assert_eq!(remove_rule("\n\n", "任何原文"), "\n\n");
    }
}
