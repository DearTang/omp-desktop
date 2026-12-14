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
/// 会话解析器版本号：当版本提取、噪声过滤、纠偏对采集或调用基数统计升级时递增，
/// 首次扫描会自动重扫旧缓存文件刷新字段，避免残留旧缓存。
const PARSER_VERSION: u8 = 6;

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
    /// 留存历史会话汇总的每日工具调用基数（键：`"YYYY-MM-DD|<omp主版本>"`），供发生率成效统计使用
    #[serde(default)]
    pub daily_tool_calls: BTreeMap<String, usize>,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FileStamp {
    pub size: u64,
    pub mtime_ms: i64,
    #[serde(default)]
    pub parser_version: u8,
    /// 上次解析产出的有效失败条数：0 表示“干净会话”，下次即使 raw.jsonl 中无行也可直接命中缓存
    #[serde(default)]
    pub record_count: usize,
    /// 该会话内按 `"YYYY-MM-DD|<omp主版本>"` 统计的 shell/MCP 工具总调用次数（缓存命中时直接复用）
    #[serde(default)]
    pub daily_calls: BTreeMap<String, usize>,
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
    /// 同会话紧随该失败后 1~2 次同类工具调用执行成功的替代命令（脱敏限长）
    #[serde(default)]
    pub recovery_cmd: String,
}

/// 聚合后的候选（前端蒸馏的输入）
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Candidate {
    pub fp: String,
    pub occurrences: usize,
    pub sessions: usize,
    pub days: usize,
    pub first_seen: i64,
    pub last_seen: i64,
    pub samples: Vec<CandidateSample>,
    /// 该指纹全部匹配记录的去重非空工作区列表（不限于前 3 条 samples），用于精确判定项目级共识目录
    #[serde(default)]
    pub cwds: Vec<String>,
    /// 问题分类：`app_env`（应用/环境/工具诊断）或 `session_habit`（会话行为习惯）
    #[serde(default)]
    pub issue_category: String,
    /// 当 `issue_category == "app_env"` 时的诊断目标（如 `mcp:<tool>`、`missing_exec`、`port_conflict`）
    #[serde(default)]
    pub diagnostic_target: String,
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
    /// 同会话紧随该失败之后改写并执行成功的替代命令
    #[serde(default)]
    pub recovery_cmd: String,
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
#[serde(rename_all = "camelCase", default)]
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
    /// 规则应用前 7 天内的同类工具总调用数（0 表示尚无调用基数，回落日均次数）
    pub before_calls: usize,
    /// 规则应用后观察期内的同类工具总调用数
    pub after_calls: usize,
    /// 应用前每千次工具调用失败率
    pub before_per_1k: f64,
    /// 应用后每千次工具调用失败率
    pub after_per_1k: f64,
    /// 按发生率计算的降幅百分比（正数表示下降；调用基数不足或观察期未满时为 null）
    pub rate_change_percent: Option<f64>,
    /// 健康度代谢建议：`insufficient` | `effective` | `stale_zero` | `ineffective`
    pub health: String,
}

/// 升级为 omp TTSR 流规则时的预览与历史命令回测结果
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TtsrPreview {
    pub suggestion_id: String,
    pub name: String,
    pub scope: String,
    pub condition: String,
    pub body: String,
    pub target_path: String,
    pub match_count: usize,
    pub scanned_commands: usize,
    pub matched_samples: Vec<String>,
}

/// 升级为 omp TTSR 流规则后的落盘结果
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TtsrPromoteResult {
    pub suggestion_id: String,
    pub target_path: String,
    pub removed_from_evolved: bool,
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
    /// 项目级建议对应的目标工作区目录（保存草案或超预算降级时留存，供人工接受时精准落盘）
    #[serde(default)]
    pub target_cwd: String,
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
    /// 若已升级为 omp TTSR 流规则，记录对应 `learned-*.md` 绝对路径
    #[serde(default)]
    pub ttsr_path: String,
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
        // 网络 / 远端连接中断
        "etimedout",
        "econnrefused",
        "eai_again",
        "socket hang up",
        "fetch failed",
        "econnreset",
        "connection_lost",
        "连接中断或进程被信号终止",
        // 限流 / 鉴权
        "rate limit",
        "quota",
        "too many requests",
        "invalid api key",
        "unauthorized",
        "forbidden",
        // 中断 / 超时（避免用宽泛的 "timeout " 误杀 `--timeout` 参数校验错或长驻服务禁 timeout 提示）
        "aborted",
        "interrupted",
        "canceled",
        "cancelled",
        "用户中止",
        "timed out",
        "timeouterror",
        "request timeout",
        "connection timeout",
        "read timeout",
        "gateway timeout",
        "timeout after",
        // 编译 / 类型 / 测试断言（正常研发过程，不是工具习惯）
        "error ts",
        "syntaxerror",
        "error[",
        "assertionerror",
        "assertion failed",
        "panicked at",
        "expected [",
    ];
    let text = error.to_ascii_lowercase();
    PATTERNS.iter().any(|pattern| text.contains(pattern))
        || (text.contains("timeout") && text.contains("exceeded"))
}

/// 只有这些工具的错误才可能沉淀成"环境/命令用法"规则
pub(crate) fn is_shell_tool(tool: &str) -> bool {
    matches!(
        tool.to_ascii_lowercase().as_str(),
        "bash" | "sh" | "shell" | "powershell" | "pwsh" | "cmd" | "terminal"
    )
}

/// MCP 工具名判定：仅收集明确的环境缺失或参数校验失败，排除网络/业务波动。
fn is_mcp_tool(tool: &str) -> bool {
    tool.to_ascii_lowercase().starts_with("mcp__")
}

fn is_mcp_actionable_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    let missing_exec = lower.contains("could not find")
        && (lower.contains("executable")
            || lower.contains("chrome")
            || lower.contains("browser"));
    let bad_args = lower.contains("validationerror")
        || lower.contains("validation failed")
        || lower.contains("missing required argument")
        || lower.contains("unknown option")
        || lower.contains("invalid argument")
        || lower.contains("unrecognized key");
    missing_exec || bad_args
}

/// 纯端口/进程状态探活命令返回 `(no output)` 时，退出码 1 代表“当前无监听/无匹配”，
/// 属于正常探测结果而非工具用法故障。注意保留 `ls | grep`、`find | grep`、`cd && grep` 等源码检索错误。
pub(crate) fn is_probe_no_output(command: &str, err: &str) -> bool {
    if classify_error(err) != "no_output" {
        return false;
    }
    let lower = command.to_ascii_lowercase();
    if lower.contains("get-nettcpconnection")
        || lower.contains("get-process")
        || lower.contains("test-netconnection")
    {
        return true;
    }
    if lower.contains('|') && (lower.contains("grep") || lower.contains("findstr")) {
        let head = lower.split('|').next().unwrap_or("").trim();
        return head.starts_with("netstat")
            || head.starts_with("ss ")
            || head == "ss"
            || head.starts_with("lsof")
            || head.starts_with("tasklist")
            || head.starts_with("pgrep")
            || head.starts_with("ps ");
    }
    false
}

/// 内部 QA 上报命令（`report_issue`）以及仅输出三位 HTTP 状态码或 `端口:状态码` 的 `curl` 探活失败，
/// 均不属于用户开发习惯，直接排除以免污染候选列表。
pub(crate) fn is_internal_or_status_probe(command: &str, err: &str) -> bool {
    let first_tok = command.split_whitespace().next().unwrap_or("");
    if first_tok.eq_ignore_ascii_case("report_issue") {
        return true;
    }
    let lower = command.to_ascii_lowercase();
    if lower.contains("curl") {
        let trimmed = err.trim();
        let is_three_digits =
            trimmed.len() == 3 && trimmed.bytes().all(|byte| byte.is_ascii_digit());
        let is_port_status = trimmed
            .split_once(':')
            .map(|(port, code)| {
                !port.is_empty()
                    && port.bytes().all(|byte| byte.is_ascii_digit())
                    && code.len() == 3
                    && code.bytes().all(|byte| byte.is_ascii_digit())
            })
            .unwrap_or(false);
        if is_three_digits || is_port_status {
            return true;
        }
    }
    false
}

/// 常规研发测试/构建命令（如 vitest、cargo test、tsc）：
/// 业务代码红灯不是“坏习惯”，除非错误本身属于明确的环境/工具用法问题（如命令不存在、管道无输出）。
pub(crate) fn is_dev_noise_command(command: &str, err: &str) -> bool {
    const DEV_CMDS: &[&str] = &[
        "vitest",
        "jest",
        "pytest",
        "cargo test",
        "cargo check",
        "cargo clippy",
        "pnpm test",
        "npm test",
        "vue-tsc",
        "pnpm build",
        "pnpm check",
        "pnpm typecheck",
        "eslint",
    ];
    let lower = command.to_ascii_lowercase();
    let has_tsc_token = lower
        .split(|ch: char| ch.is_whitespace() || matches!(ch, ';' | '&' | '|' | '\'' | '"'))
        .any(|tok| tok == "tsc");
    if !has_tsc_token && !DEV_CMDS.iter().any(|needle| lower.contains(needle)) {
        return false;
    }
    !matches!(
        classify_error(err),
        "not_found"
            | "module_missing"
            | "missing_exec"
            | "port_busy"
            | "service_mode"
            | "no_output"
            | "blocked"
    )
}

/// 错误首行的确定性类别签名：把同命令骨架下的“环境/模块/端口/无输出/参数”错误区分开，
/// 避免业务断言失败与真正工具陷阱撞进同一个指纹桶。
pub(crate) fn classify_error(err: &str) -> &'static str {
    let lower = err.to_ascii_lowercase();
    if lower.contains("could not find google chrome")
        || (lower.contains("could not find") && lower.contains("executable"))
    {
        return "missing_exec";
    }
    if lower.contains("already accepts connections")
        || lower.contains("eaddrinuse")
        || lower.contains("address already in use")
    {
        return "port_busy";
    }
    if lower.contains("require a service name") || lower.contains("service mode") {
        return "service_mode";
    }
    if lower.contains("cannot find module")
        || lower.contains("cjs/loader")
        || lower.contains("err_module_not_found")
        || lower.contains("enoent")
    {
        return "module_missing";
    }
    if lower.contains("不是内部或外部命令")
        || lower.contains("command not found")
        || lower.contains("no such file or directory")
        || lower.contains("系统找不到指定的路径")
        || lower.contains("系统找不到指定的文件")
    {
        return "not_found";
    }
    if lower.contains("unsupported option")
        || lower.contains("unknown option")
        || lower.contains("missing required argument")
        || lower.contains("validation failed")
        || lower.contains("validationerror")
        || lower.contains("无法识别")
        || lower.contains("缺少终止符")
        || lower.contains("缺少变量名称")
        || lower.contains("意外的标记")
        || lower.contains("missing the terminator")
        || lower.contains("unexpected token")
    {
        return "invalid_arg";
    }
    if lower.trim() == "(no output)" || lower.contains("(no output)") {
        return "no_output";
    }
    if lower.contains("blocked by") {
        return "blocked";
    }
    "other"
}

fn command_key(command: &str) -> String {
    let collapsed = collapse_whitespace(command);
    let normalized = normalize_tokens(&strip_quoted(&collapsed));
    let ops = shell_skeleton(&normalized);
    let tools = piped_tools(&normalized);
    if ops.is_empty() && tools.is_empty() {
        normalized
    } else {
        format!("{ops}|{tools}")
    }
}

/// 命令指纹：把「参数不同的同一种用法」归并成一类。
///
/// 例：`dir | head`、`ls | head`、`cat x | head` → 同一指纹
/// （规则是「管道接 head」，不是具体哪个命令）。
///
/// 生产路径一律用 `fingerprint_for`（带错误特征）；这个不带特征的版本
/// 只用来验证 `command_key` 的归并契约。
#[cfg(test)]
pub(crate) fn fingerprint(command: &str) -> String {
    let key = command_key(command);
    format!("{}::{}", key, fnv1a_base36(&key))
}

/// 命令 + 错误特征复合指纹：防止同一命令骨架把毫不相干的错误原因撞进同一个桶。
pub(crate) fn fingerprint_for(command: &str, err: &str) -> String {
    let key = format!("{}#{}", command_key(command), classify_error(err));
    format!("{}::{}", key, fnv1a_base36(&key))
}

/// 判定指纹是否落在未识别的 `#other` 大杂烩桶中：
/// 无人审核的自动路径仅放行明确归类的错误模式，`#other` 保留给人工扫描审阅。
///
/// 按结构解析 `<命令骨架>#<错误特征>::<hash>`，不能对整串做 `contains`：
/// 命令正文本身含 `#other::` 时会被当成未知桶误过滤。
pub(crate) fn is_unknown_error_fp(fp: &str) -> bool {
    fp.rsplit_once("::")
        .and_then(|(key, _)| key.rsplit_once('#'))
        .is_some_and(|(_, class)| class == "other")
}

/// 自动路径只放行「已归入明确错误类别（排除 `#other`）」且属于「会话行为习惯（`session_habit`）」的候选；
/// 应用/环境诊断（`app_env`，如缺 Chrome、故障 MCP、端口冲突）留在面板诊断区提示修环境或手动兜底。
fn filter_auto_candidates(candidates: Vec<Candidate>) -> Vec<Candidate> {
    candidates
        .into_iter()
        .filter(|candidate| {
            !is_unknown_error_fp(&candidate.fp) && candidate.issue_category != "app_env"
        })
        .collect()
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

/// 取错误文本的第一条非空行并截断：跳过前导空行（如 vitest 输出），避免空签名绕过噪声过滤。
pub(crate) fn first_line_limited(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    truncate_error_line(line)
}

fn truncate_error_line(line: &str) -> String {
    let line = line.trim_start_matches("Error: ").trim();
    if line.chars().count() <= MAX_TEXT_CHARS {
        return line.to_string();
    }
    let cut: String = line.chars().take(MAX_TEXT_CHARS).collect();
    format!("{cut}…")
}

/// 取脱敏后错误正文的前 12 行（上限 1200 字符）供噪声检测使用：
/// Node 24 等运行时会在真正的 `Timeout`/`fetch failed`/`ECONNREFUSED` 之前固定打印 3 行定位头，
/// 只扫第 1 行会让瞬态网络和超时噪声集体漏网。
fn noise_sample(text: &str) -> String {
    const MAX_LINES: usize = 12;
    const MAX_CHARS: usize = 1200;
    let mut out = String::new();
    let mut chars = 0usize;
    let mut lines = 0usize;
    for raw in text.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if lines >= MAX_LINES || chars >= MAX_CHARS {
            break;
        }
        if !out.is_empty() {
            out.push('\n');
            chars += 1;
        }
        let remain = MAX_CHARS.saturating_sub(chars);
        let piece: String = trimmed.chars().take(remain).collect();
        chars += piece.chars().count();
        out.push_str(&piece);
        lines += 1;
    }
    out
}

fn is_caret_line(line: &str) -> bool {
    !line.is_empty() && line.chars().all(|ch| matches!(ch, '^' | '~' | '-' | ' '))
}

/// 识别脚本文件定位行（如 `file:///F:/tmp/a.mjs:117`、`F:\tmp\a.js:12`、`node:internal/...:107`）。
fn is_source_location_header(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    if lower.starts_with("node:internal/") {
        return true;
    }
    let has_script_ext = [".mjs:", ".js:", ".cjs:", ".ts:", ".mts:", ".cts:", ".ps1:"]
        .iter()
        .any(|ext| lower.contains(ext));
    if !has_script_ext && !lower.starts_with("file:///") {
        return false;
    }
    // 末尾应为 `:行号`（可带 `:列号`），避免误判包含脚本路径的普通错误句
    lower
        .rsplit_once(':')
        .map(|(_, tail)| !tail.is_empty() && tail.bytes().all(|byte| byte.is_ascii_digit()))
        .unwrap_or(false)
}

fn is_stack_boilerplate_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    is_source_location_header(line)
        || lower.starts_with("triggeruncaughtexception")
        || lower == "throw err;"
        || lower == "throw er;"
        || lower.starts_with("traceback (most recent call last):")
        || lower.starts_with("at ")
        || lower.starts_with("at line:")
        || line.starts_with("所在位置 ")
        || line.starts_with("+ ")
        || line == "+"
        || lower.starts_with("file \"")
        || lower.starts_with("node.js v")
        || lower.starts_with("[took ")
        || lower.starts_with("[exit code ")
        || is_caret_line(line)
}

/// 从多行错误文本中提取最有信息量的摘要行：
/// 跳过 Node 脚本文件行号头及其紧跟的源码摘录与 `^` 指示行、PowerShell 定位与 `+ ` 回显行、Python Traceback 等外壳行，
/// 直达真正包含错误原因的行；若全为外壳行则回落 `first_line_limited`。
pub(crate) fn extract_error_summary(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let mut index = 0usize;
    while index < lines.len() {
        let line = lines[index];
        // Node/ESM 报错常见固定结构：`<file:line>` → `<1~2 行脚本源码>` → `^` → `<真正 Error 行>`
        if is_source_location_header(line) {
            if let Some(offset) = lines[index + 1..]
                .iter()
                .take(4)
                .position(|candidate| is_caret_line(candidate))
            {
                index += offset + 2;
                continue;
            }
            index += 1;
            continue;
        }
        if is_stack_boilerplate_line(line) {
            index += 1;
            continue;
        }
        return truncate_error_line(line);
    }
    first_line_limited(text)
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

fn daily_call_key(ts: i64, omp_version: &str) -> String {
    let day = day_of(ts);
    if day.is_empty() {
        return String::new();
    }
    format!("{day}|{}", major_version(omp_version))
}

/// 从会话文件中提取失败记录与按「自然日|主版本」累计的工具调用总数，
/// 同时捕捉紧随失败后 1~2 次同类调用内改写并执行成功的 `recovery_cmd` 纠偏对。
pub(crate) fn parse_session_with_stats(
    text: &str,
    file: &str,
    fallback_ts: i64,
    fallback_cwd: &str,
) -> (Vec<FailureRecord>, BTreeMap<String, usize>) {
    struct PendingRecovery {
        record_idx: usize,
        is_mcp: bool,
        tool_name: String,
        failed_cmd: String,
        failed_at_line: usize,
        remaining_steps: u8,
    }

    let mut starts: HashMap<String, (String, String, usize)> = HashMap::new();
    let mut records: Vec<FailureRecord> = Vec::new();
    let mut daily_calls: BTreeMap<String, usize> = BTreeMap::new();
    let mut pending: Vec<PendingRecovery> = Vec::new();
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

    for (line_idx, line) in text.lines().enumerate() {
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
            if call_id.is_empty() {
                continue;
            }
            if is_shell_tool(tool) {
                let command = data
                    .get("args")
                    .and_then(|args| args.get("command"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if !command.trim().is_empty() {
                    starts.insert(
                        call_id.to_string(),
                        (tool.to_string(), command.to_string(), line_idx),
                    );
                }
            } else if is_mcp_tool(tool) {
                // MCP 工具只记工具名 + 排序后的参数键，避免把长 SQL 或凭据值带入命令串
                let mut keys: Vec<String> = data
                    .get("args")
                    .and_then(Value::as_object)
                    .map(|map| map.keys().cloned().collect())
                    .unwrap_or_default();
                keys.sort();
                let summary = if keys.is_empty() {
                    tool.to_string()
                } else {
                    format!("{tool} {}", keys.join(" "))
                };
                starts.insert(call_id.to_string(), (tool.to_string(), summary, line_idx));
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
        let call_id = message
            .get("toolCallId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let Some((tool, command, start_line)) = starts.get(call_id) else {
            // 压缩/分支后起点可能已不在文件里：没有命令就无从归一，跳过
            continue;
        };
        let start_line = *start_line;
        let is_shell = is_shell_tool(tool);
        let is_mcp = is_mcp_tool(tool);
        if !is_shell && !is_mcp {
            continue;
        }
        let ts = value
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_rfc3339_ms)
            .unwrap_or(fallback_ts);
        let omp_version = runtime_version(&value).unwrap_or_else(|| header_version.clone());
        let call_key = daily_call_key(ts, &omp_version);
        if !call_key.is_empty() {
            *daily_calls.entry(call_key).or_insert(0) += 1;
        }

        let is_err = message.get("isError").and_then(Value::as_bool) == Some(true);
        let redacted_cmd = first_line_limited(&redact(command));
        if !is_err {
            // 仅把「在失败结果出现之后新发起」的 1~2 次同类成功调用记为实证恢复命令，
            // 排除同一轮并行发出的兄弟工具调用误配；MCP 要求同名工具才算参数改写。
            pending.retain_mut(|item| {
                if item.is_mcp != is_mcp || start_line <= item.failed_at_line {
                    return true;
                }
                if is_mcp && item.tool_name != *tool {
                    return true;
                }
                if !redacted_cmd.is_empty() && redacted_cmd != item.failed_cmd {
                    if let Some(rec) = records.get_mut(item.record_idx) {
                        if rec.recovery_cmd.is_empty() {
                            rec.recovery_cmd = redacted_cmd.clone();
                        }
                    }
                    return false;
                }
                item.remaining_steps = item.remaining_steps.saturating_sub(1);
                item.remaining_steps > 0
            });
            continue;
        }

        // 同类工具再次失败也消耗追踪步数，避免把很晚之后的无关成功误当成恢复命令
        pending.retain_mut(|item| {
            if item.is_mcp == is_mcp {
                item.remaining_steps = item.remaining_steps.saturating_sub(1);
            }
            item.remaining_steps > 0
        });

        let err_text = content_text(message.get("content"));
        if err_text.trim().is_empty() {
            continue;
        }
        let redacted_err = redact(&err_text);
        if is_noise(&noise_sample(&redacted_err)) {
            continue;
        }
        let err = extract_error_summary(&redacted_err);
        if err.is_empty() || is_noise(&err) {
            continue;
        }
        if is_shell
            && (is_internal_or_status_probe(command, &err)
                || is_dev_noise_command(command, &err)
                || is_probe_no_output(command, &err))
        {
            continue;
        }
        if is_mcp && !is_mcp_actionable_error(&err) {
            continue;
        }
        let cwd = fallback_cwd.to_string();
        let err_class = classify_error(&err);
        // MCP 工具的环境缺失错误（如缺少 Chrome 可执行文件）与入参键名无关，只按工具名算指纹防止分裂；
        // 通过 bash CLI 直接调用 `mcp__*` 且命中 `missing_exec` 时同样归并到工具首词，与直接 MCP 调用合流。
        let shell_mcp_head = if is_shell && err_class == "missing_exec" {
            command
                .split_whitespace()
                .next()
                .filter(|head| is_mcp_tool(head))
        } else {
            None
        };
        let fp_command = if is_mcp && err_class != "invalid_arg" {
            tool.as_str()
        } else if let Some(head) = shell_mcp_head {
            head
        } else {
            command.as_str()
        };
        let record_idx = records.len();
        records.push(FailureRecord {
            file: file.to_string(),
            ts,
            sid: session_id_of(file),
            cwd,
            tool: tool.clone(),
            fp: fingerprint_for(fp_command, &err),
            cmd: redacted_cmd.clone(),
            err,
            omp_version,
            app_build: crate::logging::app_build_id().to_string(),
            recovery_cmd: String::new(),
        });
        pending.push(PendingRecovery {
            record_idx,
            is_mcp,
            tool_name: tool.clone(),
            failed_cmd: redacted_cmd,
            failed_at_line: line_idx,
            remaining_steps: 2,
        });
    }

    (records, daily_calls)
}

/// 从会话文件中提取失败记录（保留既有签名供单测复用）。
pub(crate) fn parse_session_text(
    text: &str,
    file: &str,
    fallback_ts: i64,
    fallback_cwd: &str,
) -> Vec<FailureRecord> {
    parse_session_with_stats(text, file, fallback_ts, fallback_cwd).0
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

/// 提取语义化版本号的主版本段（如 `19.5.1` -> `19`），无效格式返回空串。
pub(crate) fn major_version(version: &str) -> &str {
    let head = version.trim().split('.').next().unwrap_or("");
    if !head.is_empty() && head.bytes().all(|byte| byte.is_ascii_digit()) {
        head
    } else {
        ""
    }
}

/// 按主版本比对（例如 `19.4.9` 与 `19.5.1` 视为兼容同一代 omp），
/// 避免高频补丁升级导致 3 天阈值永远无法凑齐或中断 7 天观察期。
fn same_major_version(left: &str, right: &str) -> bool {
    let left_major = major_version(left);
    let right_major = major_version(right);
    if !left_major.is_empty() && !right_major.is_empty() {
        left_major == right_major
    } else {
        left.trim() == right.trim()
    }
}

/// 当前 omp 版本已知时按主版本过滤（排除跨主版本记录）；未知版本保留并标记，不能宣称过滤完成。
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
        cwds: BTreeMap<String, String>,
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
        // 只排除明确的跨主版本记录；同主版本的小/补丁升级合并聚合，版本未知记录保留并标记。
        if !current_version.is_empty()
            && !record.omp_version.is_empty()
            && !same_major_version(&record.omp_version, current_version)
        {
            continue;
        }
        unknown_version |= record.omp_version.is_empty();
        let bucket = buckets.entry(record.fp.clone()).or_insert_with(|| Bucket {
            occurrences: 0,
            sessions: BTreeSet::new(),
            days: BTreeSet::new(),
            cwds: BTreeMap::new(),
            first_seen: record.ts,
            last_seen: record.ts,
            samples: Vec::new(),
            unknown_version: record.omp_version.is_empty(),
        });
        bucket.unknown_version |= record.omp_version.is_empty();
        bucket.occurrences += 1;
        bucket.sessions.insert(record.sid.clone());
        bucket.days.insert(day_of(record.ts));
        let trimmed_cwd = record.cwd.trim();
        if !trimmed_cwd.is_empty() {
            bucket
                .cwds
                .entry(normalize_cwd_key(trimmed_cwd))
                .or_insert_with(|| trimmed_cwd.to_string());
        }
        bucket.first_seen = bucket.first_seen.min(record.ts);
        bucket.last_seen = bucket.last_seen.max(record.ts);
        let sample = CandidateSample {
            cmd: record.cmd.clone(),
            err: record.err.clone(),
            ts: record.ts,
            cwd: record.cwd.clone(),
            omp_version: record.omp_version.clone(),
            app_build: record.app_build.clone(),
            recovery_cmd: record.recovery_cmd.clone(),
        };
        if bucket.samples.len() < 3 {
            bucket.samples.push(sample);
        } else if !sample.recovery_cmd.is_empty()
            && bucket.samples.iter().all(|s| s.recovery_cmd.is_empty())
        {
            // 保证至少一条包含实证恢复命令的样本进入前 3 展示与蒸馏输入
            bucket.samples[2] = sample;
        }
    }

    let mut out: Vec<Candidate> = buckets
        .into_iter()
        .filter(|(_, bucket)| {
            bucket.occurrences >= thresholds.occurrences
                && bucket.sessions.len() >= thresholds.sessions
                && bucket.days.len() >= thresholds.days
        })
        .map(|(fp, bucket)| {
            let (issue_category, diagnostic_target) =
                classify_issue_category(&fp, &bucket.samples);
            Candidate {
                fp,
                occurrences: bucket.occurrences,
                sessions: bucket.sessions.len(),
                days: bucket.days.len(),
                first_seen: bucket.first_seen,
                last_seen: bucket.last_seen,
                samples: bucket.samples,
                cwds: bucket.cwds.into_values().collect(),
                issue_category,
                diagnostic_target,
                unknown_version_included: bucket.unknown_version,
            }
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

/// 区分候选属于「应用/环境与工具诊断（`app_env`）」还是「会话行为习惯（`session_habit`）」。
///
/// 确定性口径：
/// - `missing_exec`、MCP 工具重复报错（`mcp__*`）以及常驻开发端口冲突（`port_busy`）属于环境/工具底座问题；
/// - 其余跨会话复现的命令用法、模块缺失、管道无输出与语法习惯属于会话行为问题。
pub(crate) fn classify_issue_category(fp: &str, samples: &[CandidateSample]) -> (String, String) {
    let err_class = fp
        .rsplit_once("::")
        .map(|(head, _)| head)
        .unwrap_or(fp)
        .rsplit_once('#')
        .map(|(_, class)| class)
        .unwrap_or("");
    let mcp_head = samples
        .iter()
        .find_map(|sample| {
            sample
                .cmd
                .split_whitespace()
                .next()
                .filter(|token| is_mcp_tool(token))
        })
        .or_else(|| {
            fp.split(['#', ':', ' '])
                .next()
                .filter(|token| is_mcp_tool(token))
        });

    if let Some(mcp_tool) = mcp_head {
        return ("app_env".to_string(), format!("mcp:{mcp_tool}"));
    }
    if err_class == "missing_exec" {
        return ("app_env".to_string(), "missing_exec".to_string());
    }
    if err_class == "port_busy" {
        return ("app_env".to_string(), "port_conflict".to_string());
    }
    ("session_habit".to_string(), String::new())
}

/// 统计给定时间窗口 `[start_ms, end_ms)` 内的自然日工具调用总次数，按应用 omp 主版本过滤。
fn sum_window_calls(
    daily_tool_calls: &BTreeMap<String, usize>,
    start_ms: i64,
    end_ms: i64,
    applied_omp_version: &str,
) -> usize {
    if daily_tool_calls.is_empty() || end_ms <= start_ms {
        return 0;
    }
    let Some(start_date) = chrono::DateTime::from_timestamp_millis(start_ms).map(|v| v.date_naive())
    else {
        return 0;
    };
    let Some(end_date) =
        chrono::DateTime::from_timestamp_millis(end_ms.saturating_sub(1)).map(|v| v.date_naive())
    else {
        return 0;
    };
    let target_major = major_version(applied_omp_version);
    let mut total = 0usize;
    for (key, count) in daily_tool_calls {
        let Some((day_str, major)) = key.split_once('|') else {
            continue;
        };
        if !target_major.is_empty() && !major.is_empty() && major != target_major {
            continue;
        }
        let Ok(date) = chrono::NaiveDate::parse_from_str(day_str, "%Y-%m-%d") else {
            continue;
        };
        if date >= start_date && date <= end_date {
            total = total.saturating_add(*count);
        }
    }
    total
}

/// 同指纹、同应用 omp 主版本的原始记录与每千次调用发生率统计；基线固定 7 天，观察期最多 7 天。
fn rule_impact(
    item: &Suggestion,
    records: &[FailureRecord],
    daily_tool_calls: &BTreeMap<String, usize>,
    last_scan_at: i64,
) -> RuleImpact {
    rule_impact_at_with_calls(
        item,
        records,
        daily_tool_calls,
        chrono::Utc::now().timestamp_millis(),
        last_scan_at,
    )
}

#[cfg(test)]
fn rule_impact_at(
    item: &Suggestion,
    records: &[FailureRecord],
    now: i64,
    last_scan_at: i64,
) -> RuleImpact {
    rule_impact_at_with_calls(item, records, &BTreeMap::new(), now, last_scan_at)
}

fn rule_impact_at_with_calls(
    item: &Suggestion,
    records: &[FailureRecord],
    daily_tool_calls: &BTreeMap<String, usize>,
    now: i64,
    last_scan_at: i64,
) -> RuleImpact {
    const WINDOW_MS: i64 = 7 * 86_400_000;
    const STALE_AGE_MS: i64 = 30 * 86_400_000;
    const MIN_RATE_CALLS: usize = 20;

    let version_matches = |record: &FailureRecord| {
        item.applied_omp_version.is_empty()
            || same_major_version(&record.omp_version, &item.applied_omp_version)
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
    let before_start = item.applied_at.saturating_sub(WINDOW_MS);
    let after_end = item.applied_at.saturating_add(WINDOW_MS).min(now);
    let before_count = records
        .iter()
        .filter(|record| {
            record.fp == item.fp
                && record.ts < item.applied_at
                && record.ts >= before_start
                && version_matches(record)
        })
        .count();
    let after_count = records
        .iter()
        .filter(|record| {
            record.fp == item.fp
                && record.ts >= item.applied_at
                && record.ts < item.applied_at.saturating_add(WINDOW_MS)
                && record.ts <= now
                && version_matches(record)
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
    let window_complete = before_count > 0
        && before_days > 0
        && after_days >= 7
        && observed_through.saturating_sub(item.applied_at) >= WINDOW_MS;
    let change_percent = if !window_complete {
        None
    } else {
        Some((1.0 - after_per_day / before_per_day) * 100.0)
    };

    let before_calls = if item.applied_at > 0 {
        sum_window_calls(
            daily_tool_calls,
            before_start,
            item.applied_at,
            &item.applied_omp_version,
        )
    } else {
        0
    };
    let after_calls = if item.applied_at > 0 && after_days > 0 && !item.applied_omp_version.is_empty()
    {
        sum_window_calls(
            daily_tool_calls,
            item.applied_at,
            after_end.max(item.applied_at.saturating_add(1)),
            &item.applied_omp_version,
        )
    } else {
        0
    };
    let before_per_1k = if before_calls > 0 {
        before_count as f64 * 1000.0 / before_calls as f64
    } else {
        0.0
    };
    let after_per_1k = if after_calls > 0 && !item.applied_omp_version.is_empty() {
        after_count as f64 * 1000.0 / after_calls as f64
    } else {
        0.0
    };
    let rate_change_percent = if window_complete
        && before_calls >= MIN_RATE_CALLS
        && after_calls >= MIN_RATE_CALLS
        && before_per_1k > 0.0
    {
        Some((1.0 - after_per_1k / before_per_1k) * 100.0)
    } else {
        None
    };

    // 健康度代谢：
    // 1. 生效满 30 天且最近 7 天零复发 -> stale_zero（可考虑停用瘦身释放预算）
    // 2. 观察期满且有效降幅 >= 30%（或复发 < 2 且未恶化）-> effective
    // 3. 观察期满仍高频复发且降幅不足 30% -> ineffective（建议升级为 TTSR 流规则硬拦截）
    // 4. 其余 -> insufficient
    let recent_7d_failures = records
        .iter()
        .filter(|record| {
            record.fp == item.fp
                && record.ts >= observed_through.saturating_sub(WINDOW_MS)
                && record.ts <= observed_through
                && version_matches(record)
        })
        .count();
    let health = if item.applied_at > 0
        && observed_through.saturating_sub(item.applied_at) >= STALE_AGE_MS
        && recent_7d_failures == 0
    {
        "stale_zero"
    } else {
        match rate_change_percent.or(change_percent) {
            None => "insufficient",
            Some(pct) if pct >= 30.0 || (pct >= 0.0 && after_count < 2) => "effective",
            Some(_) => "ineffective",
        }
    }
    .to_string();

    RuleImpact {
        before_count,
        after_count,
        before_per_day,
        after_per_day,
        change_percent,
        before_days,
        after_days,
        before_calls,
        after_calls,
        before_per_1k,
        after_per_1k,
        rate_change_percent,
        health,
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
        parser_version: PARSER_VERSION,
        record_count: 0,
        daily_calls: BTreeMap::new(),
    })
}

/// 从当前留存的全部文件戳汇总每日工具调用基数（保证与留存 90 天历史完全一致、不重复累加）。
fn rebuild_daily_tool_calls(files: &BTreeMap<String, FileStamp>) -> BTreeMap<String, usize> {
    let mut totals: BTreeMap<String, usize> = BTreeMap::new();
    for stamp in files.values() {
        for (key, count) in &stamp.daily_calls {
            *totals.entry(key.clone()).or_insert(0) += *count;
        }
    }
    totals
}

/// 缓存命中判定：文件大小/mtime 与解析器版本均未变化，且：
/// - 若上次解析为 0 条有效记录（干净会话），即使 `raw.jsonl` 中无行也可直接复用，避免永久缓存穿透；
/// - 若上次解析有记录，则要求 `grouped` 中实际留存条数一致（防止 `raw.jsonl` 被删空后漏扫）。
fn can_reuse_cached_file(
    cached_stamp: Option<&FileStamp>,
    current_stamp: &FileStamp,
    cached_record_count: Option<usize>,
) -> bool {
    let Some(cached) = cached_stamp else {
        return false;
    };
    if cached.size != current_stamp.size
        || cached.mtime_ms != current_stamp.mtime_ms
        || cached.parser_version != PARSER_VERSION
    {
        return false;
    }
    if cached.record_count == 0 {
        true
    } else {
        cached_record_count == Some(cached.record_count)
    }
}

/// 历史库保留策略：7 天自动扫描不裁剪 90 天内仍存在于磁盘的历史文件，
/// 只淘汰超过 90 天窗口、已从磁盘删除、或超出 `max_files` 封顶（优先保留本次 `seen` 与最新 mtime）的记录，
/// 既保住成效统计基线又防止高频使用下 `raw.jsonl` 无限膨胀。
fn retain_history_files(
    grouped: &mut BTreeMap<String, Vec<FailureRecord>>,
    stamps: &mut BTreeMap<String, FileStamp>,
    seen: &BTreeSet<String>,
    retain_cutoff_ms: i64,
    max_files: usize,
    exists_fn: impl Fn(&str) -> bool,
) {
    let all_files: BTreeSet<String> = grouped.keys().chain(stamps.keys()).cloned().collect();
    let mut ranked: Vec<(bool, i64, String)> = Vec::new();
    for file in all_files {
        let in_seen = seen.contains(&file);
        let latest_ts = stamps
            .get(&file)
            .map(|value| value.mtime_ms)
            .or_else(|| {
                grouped
                    .get(&file)
                    .and_then(|list| list.iter().map(|record| record.ts).max())
            })
            .unwrap_or(0);
        if !in_seen && (!exists_fn(&file) || latest_ts < retain_cutoff_ms) {
            continue;
        }
        ranked.push((in_seen, latest_ts, file));
    }
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2)));
    let limit = max_files.max(seen.len());
    ranked.truncate(limit);
    let kept_files: BTreeSet<String> = ranked.into_iter().map(|(_, _, file)| file).collect();
    grouped.retain(|file, _| kept_files.contains(file));
    stamps.retain(|file, _| kept_files.contains(file));
}

/// 按时间窗口截取参与本次聚合的记录（全量历史仍留在 raw.jsonl 供成效统计）。
fn filter_records_since(records: &[FailureRecord], cutoff_ms: i64) -> Vec<FailureRecord> {
    records
        .iter()
        .filter(|record| record.ts >= cutoff_ms)
        .cloned()
        .collect()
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
    scan_impl_with(app, age_days, &MANUAL_THRESHOLDS, false)
}

fn scan_impl_with(
    app: &tauri::AppHandle,
    age_days: i64,
    thresholds: &Thresholds,
    exclude_other: bool,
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
        let Some(mut stamp) = stamp_of(&path) else {
            skipped += 1;
            continue;
        };
        seen.insert(key.clone());
        // 未变化、记录计数一致且解析器版本对齐：沿用（0 记录干净会话同样命中，不再重复读盘）。
        if can_reuse_cached_file(
            state.files.get(&key),
            &stamp,
            grouped.get(&key).map(Vec::len),
        ) {
            scanned += 1;
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            skipped += 1;
            continue;
        };
        let fallback_cwd = session_cwd(&text, "");
        let (records, daily_calls) =
            parse_session_with_stats(&text, &key, stamp.mtime_ms, &fallback_cwd);
        stamp.record_count = records.len();
        stamp.daily_calls = daily_calls;
        // 空结果也要覆盖：文件可能被压缩重写，旧记录已失效
        grouped.insert(key.clone(), records);
        state.files.insert(key, stamp);
        scanned += 1;
    }

    let now_ms = chrono::Utc::now().timestamp_millis();
    let retain_cutoff = now_ms - MAX_SESSION_AGE_DAYS * 86_400_000;
    retain_history_files(
        &mut grouped,
        &mut state.files,
        &seen,
        retain_cutoff,
        MAX_SESSION_FILES,
        |file| Path::new(file).is_file(),
    );
    state.daily_tool_calls = rebuild_daily_tool_calls(&state.files);
    state.last_scan_at = now_ms;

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
    latest.daily_tool_calls = state.daily_tool_calls;
    latest.last_scan_at = state.last_scan_at;
    write_records(app, &records)?;
    write_state(app, &latest)?;

    // 聚合仅取本次扫描窗口内的记录（例如自动扫描只看近 7 天），全量 90 天记录留在磁盘供成效统计
    let window_records = filter_records_since(&records, now_ms - age_days * 86_400_000);
    let current_version = current_omp_version();
    let (raw_candidates, _) = aggregate_filtered(
        &window_records,
        &suggestions.rejected_fps,
        thresholds,
        &current_version,
        &applied_fps(&suggestions.items),
    );
    let candidates = if exclude_other {
        filter_auto_candidates(raw_candidates)
    } else {
        raw_candidates
    };
    // 仅看当前版本已知且真正晋级的候选不含未知版本样本，避免单条未达阈值的孤立旧记录连坐熔断
    let version_filter_complete = !current_version.is_empty()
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
        due: state.enabled && state.auto_enabled && state.last_auto_run_date != today(),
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
                    recovery_cmd: record.recovery_cmd.clone(),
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
                item.ttsr_path.clear();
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

/// 解析一条项目级建议真实归属的工作区目录（停用 / 重新启用 / 删除 / 拉黑 / 应用共用）：
/// 1. 优先使用留存的 `item.target_cwd`；
/// 2. 对升级前未记 `target_cwd` 的老条目，从 `item.target_path`（`<repo>/.omp/AGENTS.evolved.md`）反推项目根目录；
/// 3. 仍取不到时回落前端传入的当前活跃工作区 `fallback`。
fn suggestion_cwd(item: &Suggestion, fallback: Option<&str>) -> Option<String> {
    let fallback_clean = fallback
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if item.scope != "project" {
        return fallback_clean;
    }
    let stored = item.target_cwd.trim();
    if !stored.is_empty() {
        return Some(stored.to_string());
    }
    let target_path = item.target_path.trim();
    if !target_path.is_empty() {
        let path = Path::new(target_path);
        if let Some(parent) = path.parent() {
            if parent.file_name().and_then(|name| name.to_str()) == Some(".omp") {
                if let Some(repo_root) = parent.parent() {
                    let root = repo_root.to_string_lossy().trim().to_string();
                    if !root.is_empty() {
                        return Some(root);
                    }
                }
            } else {
                let dir = parent.to_string_lossy().trim().to_string();
                if !dir.is_empty() {
                    return Some(dir);
                }
            }
        }
    }
    fallback_clean
}

/// 仅允许清理本模块落盘的 `learned-*.md` 流规则文件，严防路径越界误删任意文件。
pub(crate) fn is_owned_ttsr_path(path: &Path) -> bool {
    let Some(file_name) = path.file_name().and_then(|v| v.to_str()) else {
        return false;
    };
    if !file_name.starts_with("learned-") || !file_name.ends_with(".md") {
        return false;
    }
    let Some(rules_dir) = path.parent() else {
        return false;
    };
    if rules_dir.file_name().and_then(|v| v.to_str()) != Some("rules") {
        return false;
    }
    let Some(holder) = rules_dir.parent().and_then(|v| v.file_name()).and_then(|v| v.to_str())
    else {
        return false;
    };
    holder == ".omp" || holder == "agent"
}

fn remove_ttsr_file_if_owned(path_str: &str) -> Result<bool, String> {
    let trimmed = path_str.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let path = Path::new(trimmed);
    if !is_owned_ttsr_path(path) {
        return Err(format!("拒绝删除非自学习流规则路径：{}", path.display()));
    }
    if !path.exists() {
        return Ok(false);
    }
    std::fs::remove_file(path).map_err(|err| format!("移除流规则文件失败：{err}"))?;
    Ok(true)
}

/// 把一条已应用规则从专属文件（及关联的流规则文件）里移除（停用 / 删除 / 拉黑共用）。
///
/// 只在专属文件与 `learned-*.md` 上操作：手写 AGENTS.md 一行都不碰。
fn remove_applied_rule(item: &Suggestion, cwd: Option<&str>) -> Result<(), String> {
    let has_ttsr = !item.ttsr_path.trim().is_empty();
    if has_ttsr {
        remove_ttsr_file_if_owned(&item.ttsr_path)?;
        // 升级为流规则时已同步移除文本行（line_no == 0）：流规则删完即清理完毕
        if item.line_no == 0 {
            return Ok(());
        }
    }
    if item.kind != crate::context_files::EVOLVED_KIND {
        // 拆分前的历史条目写在手写文件里，自动动它就是改用户正文——拒绝并说明
        return Err("这条规则是文件拆分前写入手写 AGENTS.md 的，请手动清理".to_string());
    }
    let effective_cwd = suggestion_cwd(item, cwd);
    let entry = crate::context_files::load_entry(
        crate::context_files::EVOLVED_KIND,
        &item.scope,
        effective_cwd.as_deref(),
    )?;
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
        effective_cwd.as_deref(),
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
        file.items[index].ttsr_path.clear();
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
        let effective_cwd = suggestion_cwd(&item, cwd.as_deref());
        crate::context_files::ensure_import(&item.scope, effective_cwd.as_deref())?;
        let entry = crate::context_files::load_entry(
            crate::context_files::EVOLVED_KIND,
            &item.scope,
            effective_cwd.as_deref(),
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
                effective_cwd.as_deref(),
                Some(entry.revision.clone()),
            )?
        };
        file.items[index].status = "applied".to_string();
        file.items[index].kind = crate::context_files::EVOLVED_KIND.to_string();
        file.items[index].applied_at = chrono::Utc::now().timestamp_millis();
        file.items[index].applied_app_build = crate::logging::app_build_id().to_string();
        file.items[index].applied_omp_version = current_version;
        file.items[index].target_path = saved.path.clone();
        if item.scope == "project" && file.items[index].target_cwd.trim().is_empty() {
            file.items[index].target_cwd = effective_cwd.unwrap_or_default();
        }
        file.items[index].line_no = line_no;
        write_suggestions(&app, &file)?;
        Ok(saved)
    })
    .await
    .map_err(|err| format!("启用规则任务异常：{err}"))?
}

/// 自动路径的扫描：只看最近 7 天，且用更严的阈值（无人审核兜底）。
/// 若今日无达标候选或版本过滤不完整，顺手落账当日运行日期与摘要，避免同日重启反复空扫。
#[tauri::command]
pub async fn evolution_auto_scan(app: tauri::AppHandle) -> Result<ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let result = scan_impl_with(&app, AUTO_SESSION_AGE_DAYS, &AUTO_THRESHOLDS, true)?;
        if result.candidates.is_empty() || !result.version_filter_complete {
            let _guard = lock_store();
            let mut state = read_state(&app);
            if state.enabled && state.auto_enabled {
                state.last_auto_run_date = today();
                // 与前端 runAutoNow 同序：先判无候选，有候选时再判版本过滤不完整
                state.last_auto_summary = if result.candidates.is_empty() {
                    "今日无新增达标候选".to_string()
                } else {
                    "版本过滤不完整，本次已跳过".to_string()
                };
                state.last_auto_error.clear();
                let _ = write_state(&app, &state);
            }
        }
        Ok(result)
    })
    .await
    .map_err(|err| format!("自动扫描任务异常：{err}"))?
}

/// 路径归一化键：用于判断多个样本 cwd 是否指向同一个仓库目录（Windows 盘符与斜杠不敏感）。
fn normalize_cwd_key(cwd: &str) -> String {
    let trimmed = cwd.trim().trim_end_matches(['/', '\\']);
    let unified = trimmed.replace('\\', "/");
    if cfg!(windows) {
        unified.to_ascii_lowercase()
    } else {
        unified
    }
}

/// 判定目录是否属于临时目录或 omp 临时 worktree，禁止把项目级规则落进此类目录。
fn is_ephemeral_project_dir(dir: &str) -> bool {
    let norm = normalize_cwd_key(dir);
    if norm.is_empty() {
        return true;
    }
    if norm.contains("/.omp/wt/") || norm.ends_with("/.omp/wt") {
        return true;
    }
    let sys_temp = normalize_cwd_key(&std::env::temp_dir().to_string_lossy());
    if !sys_temp.is_empty() && (norm == sys_temp || norm.starts_with(&format!("{sys_temp}/"))) {
        return true;
    }
    if norm == "/tmp" || norm.starts_with("/tmp/") {
        return true;
    }
    // 盘符根下的裸 tmp/temp 目录（如 f:/tmp、c:/temp）
    let bytes = norm.as_bytes();
    if bytes.len() >= 6 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        let rest = &norm[3..];
        if rest == "tmp"
            || rest.starts_with("tmp/")
            || rest == "temp"
            || rest.starts_with("temp/")
        {
            return true;
        }
    }
    false
}

/// 作用域与目标工作区共识收口（自动写入与手动保存共用）：
/// 当模型标为 `project` 时，优先依据该候选全部匹配记录的 `cwds`（缺省时回落 `samples`）判断：
/// - 仅当全部来源指向同一个**真实存在且非临时/非 worktree** 的仓库目录时，以该共识目录作为项目级写入目标；
/// - 若共识目录已删除或属于临时/worktree 目录，绝不调用 `create_dir_all` 复活僵尸目录，直接收敛为 `user`；
/// - 若样本分散在多个仓库目录，同样自动收敛为 `user`。
fn resolve_auto_target(
    scope: &str,
    cwds: &[String],
    samples: &[CandidateSample],
    fallback_cwd: Option<&str>,
) -> (String, Option<String>) {
    resolve_auto_target_with(scope, cwds, samples, fallback_cwd, |dir| {
        Path::new(dir).is_dir()
    })
}

fn resolve_auto_target_with(
    scope: &str,
    cwds: &[String],
    samples: &[CandidateSample],
    fallback_cwd: Option<&str>,
    exists_fn: impl Fn(&str) -> bool,
) -> (String, Option<String>) {
    let fallback = fallback_cwd
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if scope != "project" {
        return ("user".to_string(), fallback);
    }
    let mut unique: BTreeMap<String, String> = BTreeMap::new();
    if !cwds.is_empty() {
        for raw in cwds {
            let dir = raw.trim();
            if dir.is_empty() {
                continue;
            }
            unique
                .entry(normalize_cwd_key(dir))
                .or_insert_with(|| dir.to_string());
        }
    } else {
        for sample in samples {
            let dir = sample.cwd.trim();
            if dir.is_empty() {
                continue;
            }
            unique
                .entry(normalize_cwd_key(dir))
                .or_insert_with(|| dir.to_string());
        }
    }
    let valid_project_dir = |dir: &str| !is_ephemeral_project_dir(dir) && exists_fn(dir);
    match unique.len() {
        1 => {
            let consensus = unique.into_values().next().unwrap_or_default();
            if valid_project_dir(&consensus) {
                ("project".to_string(), Some(consensus))
            } else {
                ("user".to_string(), fallback)
            }
        }
        0 => match fallback {
            Some(dir) if valid_project_dir(&dir) => ("project".to_string(), Some(dir)),
            _ => ("user".to_string(), None),
        },
        _ => ("user".to_string(), fallback),
    }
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
/// 自动写入前置门禁：总开关与自动开关必须同时开启，防止蒸馏期间关掉总开关后仍落盘。
fn ensure_auto_apply_enabled(state: &EvolutionState) -> Result<(), String> {
    if !state.enabled {
        return Err("演化功能未启用".to_string());
    }
    if !state.auto_enabled {
        return Err("自动写入未开启".to_string());
    }
    Ok(())
}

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
        ensure_auto_apply_enabled(&state)?;
        let records = read_records(&app);
        let window_records = filter_records_since(
            &records,
            chrono::Utc::now().timestamp_millis() - AUTO_SESSION_AGE_DAYS * 86_400_000,
        );
        let mut file = read_suggestions(&app)?;
        let current_version = current_omp_version();
        let (raw_candidates, _) = aggregate_filtered(
            &window_records,
            &file.rejected_fps,
            &AUTO_THRESHOLDS,
            &current_version,
            &applied_fps(&file.items),
        );
        let candidates = filter_auto_candidates(raw_candidates);
        if current_version.is_empty()
            || candidates.iter().any(|item| item.unknown_version_included)
        {
            return Err("当前 omp 版本或候选版本未知，自动写入已跳过".into());
        }

        let input_empty = items.is_empty();
        let mut applied = 0usize;
        let mut suggestions_dirty = false;
        let mut rejected: Vec<String> = Vec::new();
        // 同一次运行里按作用域分别累计，避免两个 scope 互相吃预算
        for mut item in items.into_iter().take(AUTO_MAX_WRITES) {
            item.kind = crate::context_files::EVOLVED_KIND.to_string();
            item.status = "proposed".to_string();
            item.created_at = chrono::Utc::now().timestamp_millis();
            let matched_candidate = candidates.iter().find(|candidate| candidate.fp == item.fp);
            // 证据快照：没有它，事后无法回答「这条规则是从哪几次失败来的」
            item.evidence = matched_candidate
                .map(|candidate| candidate.samples.clone())
                .unwrap_or_default();
            let candidate_cwds = matched_candidate
                .map(|candidate| candidate.cwds.as_slice())
                .unwrap_or(&[]);
            let (resolved_scope, target_cwd) =
                resolve_auto_target(&item.scope, candidate_cwds, &item.evidence, cwd.as_deref());
            item.scope = resolved_scope;
            item.target_cwd = if item.scope == "project" {
                target_cwd.clone().unwrap_or_default()
            } else {
                String::new()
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
            let entry = match crate::context_files::load_entry(
                crate::context_files::EVOLVED_KIND,
                &item.scope,
                target_cwd.as_deref(),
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
                // 预算超限不写盘，但条目连同 target_cwd 留下等人工处理——静默丢弃等于白跑一次
                rejected.push(format!("{}：{reason}", item.fp));
                item.status = "proposed".to_string();
                file.items.push(item);
                suggestions_dirty = true;
                continue;
            }
            if let Err(reason) =
                crate::context_files::ensure_import(&item.scope, target_cwd.as_deref())
            {
                rejected.push(format!("{}：{reason}", item.fp));
                continue;
            }
            let line_no = find_rule_line(&next, &item.text);
            let saved = match crate::context_files::save_entry(
                crate::context_files::EVOLVED_KIND,
                &item.scope,
                next,
                target_cwd.as_deref(),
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
            suggestions_dirty = true;
        }

        if suggestions_dirty {
            write_suggestions(&app, &file)?;
        }
        state.last_auto_run_date = today();
        state.last_auto_summary = if input_empty {
            "今日蒸馏无新增规则".to_string()
        } else {
            format!("自动写入 {applied} 条，{} 条未通过校验", rejected.len())
        };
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
                item.impact = Some(rule_impact(
                    item,
                    &records,
                    &state.daily_tool_calls,
                    state.last_scan_at,
                ));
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
            // 目标类型由后端定死：模型的输出不可信，写错类型就会覆盖用户手写正文
            item.kind = crate::context_files::EVOLVED_KIND.to_string();
            // 模型输出的 evidence 不可信；原始记录按候选指纹补齐，并据此收口项目级目标目录
            let matched_candidate = candidates.iter().find(|candidate| candidate.fp == item.fp);
            item.evidence = matched_candidate
                .map(|candidate| candidate.samples.clone())
                .unwrap_or_default();
            let candidate_cwds = matched_candidate
                .map(|candidate| candidate.cwds.as_slice())
                .unwrap_or(&[]);
            let (resolved_scope, target_cwd) =
                resolve_auto_target(&item.scope, candidate_cwds, &item.evidence, cwd.as_deref());
            item.scope = resolved_scope;
            item.target_cwd = if item.scope == "project" {
                target_cwd.clone().unwrap_or_default()
            } else {
                String::new()
            };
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
            // 项目级去重必须读**共识目标项目**的文件：不传 cwd 时 load_entry 必然失败，
            // 去重会静默失效、同一规则被反复提议
            let entry =
                crate::context_files::load_entry(&item.kind, &item.scope, target_cwd.as_deref());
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
        if saved > 0 {
            write_suggestions(&app, &file)?;
        }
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
        // 项目级建议优先写回保存/超预算降级时留存的共识目标仓库，避免用户切换工作区后写错项目
        let effective_cwd = suggestion_cwd(&item, cwd.as_deref());

        // 先确保导入行存在：没有 `@AGENTS.evolved.md` 时，专属文件写得再对也不生效
        let imported = crate::context_files::ensure_import(&item.scope, effective_cwd.as_deref())?;
        let entry = crate::context_files::load_entry(
            crate::context_files::EVOLVED_KIND,
            &item.scope,
            effective_cwd.as_deref(),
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
            effective_cwd.as_deref(),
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
 * TTSR 流规则升级（平时 0 token，命中即拦截重发）
 * ------------------------------------------------------------------ */

fn sanitize_ttsr_slug(raw: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 36 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    let body = if trimmed.is_empty() { "rule" } else { trimmed };
    format!("learned-{body}")
}

fn ttsr_rule_path(scope: &str, name: &str, cwd: Option<&str>) -> Result<PathBuf, String> {
    let safe_name = sanitize_ttsr_slug(name.trim_start_matches("learned-"));
    if scope == "project" {
        let dir = cwd
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "项目级流规则需要有效的工作区路径".to_string())?;
        if is_ephemeral_project_dir(dir) || !Path::new(dir).is_dir() {
            return Err(format!("项目目录无效或为临时目录：{dir}"));
        }
        return Ok(Path::new(dir)
            .join(".omp")
            .join("rules")
            .join(format!("{safe_name}.md")));
    }
    let root = crate::capabilities::agent_dir()
        .ok_or_else(|| "无法定位 ~/.omp/agent 目录".to_string())?;
    Ok(root.join("rules").join(format!("{safe_name}.md")))
}

/// 根据规则指纹与来源证据推导保守、可读的 TTSR 草案 `(name, scope, condition)`。
pub(crate) fn suggest_ttsr_draft(item: &Suggestion) -> (String, String, String) {
    let sample_cmd = item
        .evidence
        .first()
        .map(|s| s.cmd.as_str())
        .unwrap_or("");
    let lower_cmd = sample_cmd.to_ascii_lowercase();
    let head = sample_cmd.split_whitespace().next().unwrap_or("");
    let name = sanitize_ttsr_slug(&item.fp);

    if is_mcp_tool(head) {
        return (name, format!("tool:{head}"), regex::escape(head));
    }
    if lower_cmd.contains("powershell")
        && (lower_cmd.contains("-command") || lower_cmd.contains(" -c "))
    {
        return (
            name,
            "tool:bash".to_string(),
            r"powershell(?:\.exe)?\b[^\n]*-(?:Command|c)\b".to_string(),
        );
    }
    if lower_cmd.contains("node -e") || lower_cmd.contains("node.exe -e") {
        return (
            name,
            "tool:bash".to_string(),
            r"\bnode(?:\.exe)?\s+-e\b".to_string(),
        );
    }
    if lower_cmd.contains("findstr") {
        return (
            name,
            "tool:bash".to_string(),
            r"\bfindstr\b".to_string(),
        );
    }
    if lower_cmd.contains("| grep") || lower_cmd.contains("|grep") {
        return (
            name,
            "tool:bash".to_string(),
            r"\b(?:ls|find|dir)\b[^\n]*\|\s*grep\b".to_string(),
        );
    }
    if lower_cmd.contains("cd ") && lower_cmd.contains("&&") && lower_cmd.contains("grep") {
        return (
            name,
            "tool:bash".to_string(),
            r"\bcd\b[^\n]*&&\s*grep\b".to_string(),
        );
    }
    if sample_cmd.contains(';') {
        return (
            name,
            "tool:bash".to_string(),
            r";\s*(?:curl|echo|grep|sleep)\b".to_string(),
        );
    }
    let tokens: Vec<&str> = sample_cmd
        .split_whitespace()
        .filter(|t| !t.is_empty() && !t.starts_with('-') && !t.contains('/') && !t.contains('\\'))
        .take(2)
        .collect();
    let condition = if tokens.len() == 2 {
        format!(
            r"\b{}\s+{}\b",
            regex::escape(tokens[0]),
            regex::escape(tokens[1])
        )
    } else if tokens.len() == 1 {
        format!(r"\b{}\b", regex::escape(tokens[0]))
    } else {
        regex::escape(item.fp.split(['#', ':']).next().unwrap_or(&item.fp))
    };
    (name, "tool:bash".to_string(), condition)
}

fn yaml_single_quote(value: &str) -> String {
    let single_line = value.replace(['\r', '\n'], " ");
    format!("'{}'", single_line.trim().replace('\'', "''"))
}

/// 渲染符合 omp 官方规范的 TTSR 流规则 Markdown 文件。
pub(crate) fn render_ttsr_markdown(
    description: &str,
    condition: &str,
    scope: &str,
    body: &str,
) -> String {
    let desc = if description.trim().is_empty() {
        "Auto-learned guardrail rule"
    } else {
        description.trim()
    };
    let scopes: Vec<&str> = scope
        .split([',', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let mut out = String::from("---\n");
    out.push_str(&format!("description: {}\n", yaml_single_quote(desc)));
    out.push_str(&format!("condition: {}\n", yaml_single_quote(condition)));
    if !scopes.is_empty() {
        out.push_str("scope:\n");
        for item in scopes {
            out.push_str(&format!("  - {}\n", yaml_single_quote(item)));
        }
    }
    out.push_str("---\n\n");
    out.push_str(body.trim());
    out.push('\n');
    out
}

/// 用近 90 天已记录的历史命令对 TTSR 正则做一次匹配回测，提前暴露过宽正则的误报风险。
pub(crate) fn backtest_ttsr_condition(
    condition: &str,
    records: &[FailureRecord],
) -> Result<(usize, usize, Vec<String>), String> {
    let trimmed = condition.trim();
    if trimmed.is_empty() {
        return Err("触发正则不能为空".to_string());
    }
    let re = regex::RegexBuilder::new(trimmed)
        .size_limit(1 << 20)
        .build()
        .map_err(|err| format!("正则表达式不合法：{err}"))?;
    let mut unique_cmds: BTreeSet<&str> = BTreeSet::new();
    for record in records {
        let cmd = record.cmd.trim();
        if !cmd.is_empty() {
            unique_cmds.insert(cmd);
        }
    }
    let mut match_count = 0usize;
    let mut samples = Vec::new();
    for cmd in &unique_cmds {
        if re.is_match(cmd) {
            match_count += 1;
            if samples.len() < 5 {
                samples.push((*cmd).to_string());
            }
        }
    }
    Ok((unique_cmds.len(), match_count, samples))
}

/// 预览某条已学习规则升级为 omp TTSR 流规则的草案，并对历史命令做命中回测。
#[tauri::command]
pub async fn evolution_preview_ttsr(
    app: tauri::AppHandle,
    id: String,
    cwd: Option<String>,
    condition_override: Option<String>,
) -> Result<TtsrPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let file = read_suggestions(&app)?;
        let Some(item) = file.items.iter().find(|entry| entry.id == id) else {
            return Err(format!("建议不存在：{id}"));
        };
        let (name, scope, default_condition) = suggest_ttsr_draft(item);
        let condition = condition_override
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
            .unwrap_or(default_condition);
        let effective_cwd = suggestion_cwd(item, cwd.as_deref());
        let target_scope = if item.scope == "project"
            && effective_cwd
                .as_deref()
                .map(|d| !is_ephemeral_project_dir(d) && Path::new(d).is_dir())
                .unwrap_or(false)
        {
            "project"
        } else {
            "user"
        };
        let target_path = ttsr_rule_path(target_scope, &name, effective_cwd.as_deref())?;
        let records = read_records(&app);
        let (scanned_commands, match_count, matched_samples) =
            backtest_ttsr_condition(&condition, &records)?;
        Ok(TtsrPreview {
            suggestion_id: item.id.clone(),
            name,
            scope,
            condition,
            body: normalize_rule_line(&item.text)
                .trim_start_matches("- ")
                .to_string(),
            target_path: target_path.to_string_lossy().into_owned(),
            match_count,
            scanned_commands,
            matched_samples,
        })
    })
    .await
    .map_err(|err| format!("预览流规则任务异常：{err}"))?
}

/// 将一条已学习规则正式写入 `~/.omp/agent/rules/learned-*.md` 或 `<repo>/.omp/rules/learned-*.md`，
/// 可选同步从 `AGENTS.evolved.md` 移除原常驻文本以释放上下文预算。
#[tauri::command]
pub async fn evolution_promote_ttsr(
    app: tauri::AppHandle,
    id: String,
    condition: String,
    scope: String,
    body: String,
    remove_from_evolved: bool,
    cwd: Option<String>,
) -> Result<TtsrPromoteResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock_store();
        let mut file = read_suggestions(&app)?;
        let Some(index) = file.items.iter().position(|entry| entry.id == id) else {
            return Err(format!("建议不存在：{id}"));
        };
        let item = file.items[index].clone();
        if item.status != "applied" {
            return Err("只有已生效规则可以升级为流规则".to_string());
        }
        let trimmed_cond = condition.trim();
        let trimmed_body = body.trim();
        if trimmed_cond.is_empty() {
            return Err("触发正则不能为空".to_string());
        }
        if trimmed_body.is_empty() {
            return Err("规则说明不能为空".to_string());
        }
        regex::RegexBuilder::new(trimmed_cond)
            .size_limit(1 << 20)
            .build()
            .map_err(|err| format!("正则表达式不合法：{err}"))?;

        let (name, default_scope, _) = suggest_ttsr_draft(&item);
        let effective_scope = if scope.trim().is_empty() {
            default_scope
        } else {
            scope.trim().to_string()
        };
        let effective_cwd = suggestion_cwd(&item, cwd.as_deref());
        let target_scope = if item.scope == "project"
            && effective_cwd
                .as_deref()
                .map(|d| !is_ephemeral_project_dir(d) && Path::new(d).is_dir())
                .unwrap_or(false)
        {
            "project"
        } else {
            "user"
        };
        let target_path = ttsr_rule_path(target_scope, &name, effective_cwd.as_deref())?;
        if let Some(parent) = target_path.parent() {
            std::fs::create_dir_all(parent).map_err(|err| format!("创建流规则目录失败：{err}"))?;
        }
        let description = first_line_limited(trimmed_body);
        let markdown =
            render_ttsr_markdown(&description, trimmed_cond, &effective_scope, trimmed_body);
        atomic_write(&target_path, markdown.as_bytes())?;

        // 可选同步移除 AGENTS.evolved.md 原文本行以节省常驻上下文 token
        let mut removed_from_evolved = false;
        if remove_from_evolved
            && item.kind == crate::context_files::EVOLVED_KIND
            && item.line_no > 0
        {
            let entry = crate::context_files::load_entry(
                crate::context_files::EVOLVED_KIND,
                &item.scope,
                effective_cwd.as_deref(),
            )?;
            if entry.exists && !entry.content.trim().is_empty() {
                let next = remove_rule(&entry.content, &item.text);
                if next != entry.content {
                    crate::context_files::save_entry(
                        crate::context_files::EVOLVED_KIND,
                        &item.scope,
                        next,
                        effective_cwd.as_deref(),
                        Some(entry.revision.clone()),
                    )?;
                    removed_from_evolved = true;
                    file.items[index].line_no = 0;
                }
            }
        }

        let target_str = target_path.to_string_lossy().into_owned();
        file.items[index].ttsr_path = target_str.clone();
        write_suggestions(&app, &file)?;

        Ok(TtsrPromoteResult {
            suggestion_id: item.id,
            target_path: target_str,
            removed_from_evolved,
        })
    })
    .await
    .map_err(|err| format!("升级为流规则任务异常：{err}"))?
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
            recovery_cmd: String::new(),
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
            ..Candidate::default()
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
        assert!(is_noise("连接中断或进程被信号终止（error_kind=connection_lost）"));
        assert!(is_noise("AssertionError: expected 1 to equal 2"));
        assert!(is_noise("expected [\"a\"] actual [\"b\"]"));
        assert!(!is_noise("'head' 不是内部或外部命令"));
        assert!(!is_noise("系统找不到指定的路径"));
    }

    #[test]
    fn dev_noise_command_drops_test_red_but_keeps_env_errors() {
        assert!(is_dev_noise_command(
            "pnpm exec vitest run tests/a.test.ts",
            "FAIL tests/a.test.ts > should work"
        ));
        assert!(is_dev_noise_command(
            "cd F:/proj && cargo check --lib",
            "error: expected one of `)`"
        ));
        assert!(!is_dev_noise_command(
            "pnpm exec vitest run tests/a.test.ts -t '中文'",
            "'中文' 不是内部或外部命令"
        ));
        assert!(!is_dev_noise_command(
            "pnpm build 2>&1 | findstr error",
            "(no output)"
        ));
    }

    #[test]
    fn fingerprint_for_separates_distinct_error_classes() {
        let missing = fingerprint_for("node scripts/a.mjs", "Cannot find module 'x'");
        let other = fingerprint_for("node scripts/b.mjs", "exit code 1");
        assert_ne!(missing, other, "模块缺失与常规业务失败不能撞进同一个桶");

        let no_out = fingerprint_for("pnpm build 2>&1 | findstr x", "(no output)");
        let svc = fingerprint_for("VAR= cargo run 2>&1", "ready and env require a service name");
        assert_ne!(no_out, svc, "无输出与服务模式报错不能撞进同一个桶");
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
        assert_eq!(
            first_line_limited("\n   \n  Error: vitest failed\nstack"),
            "vitest failed",
            "前导空行应跳过，避免空摘要绕过噪声过滤"
        );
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
    fn aggregate_filters_by_major_version() {
        let day = 86_400_000i64;
        let records = vec![
            // 同主版本不同补丁号（19.4.8 / 19.4.9 / 19.5.1）应合并聚合，不再因频繁升小版本死锁
            record_version(0, "a", "f1", "19.4.8"),
            record_version(day, "a", "f1", "19.4.9"),
            record_version(2 * day, "b", "f1", "19.5.1"),
            // 跨主版本（18.12.2）应被排除
            record_version(0, "a", "f3", "18.12.2"),
            record_version(day, "a", "f3", "18.12.2"),
            record_version(2 * day, "b", "f3", "18.12.2"),
        ];
        let (candidates, unknown) =
            aggregate_filtered(&records, &[], &MANUAL_THRESHOLDS, "19.5.1", &[]);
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
        records.push(record_version(0, "a", "f4", "19.5.1"));
        records.push(record_version(day, "a", "f4", "19.5.1"));
        records.push(record_version(2 * day, "b", "f4", "19.5.1"));
        let (candidates, _) = aggregate_filtered(
            &records,
            &[],
            &MANUAL_THRESHOLDS,
            "19.5.1",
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
            aggregate_filtered(&records, &[], &MANUAL_THRESHOLDS, "19.5.1", &[]);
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
    fn impact_uses_seven_day_windows_and_same_major_version() {
        let day = 86_400_000i64;
        let applied_at = 30 * day + 43_200_000;
        let now = applied_at + 7 * day;
        let mut item = Suggestion {
            fp: "f1".to_string(),
            status: "applied".to_string(),
            applied_at,
            applied_omp_version: "19.4.8".to_string(),
            ..Suggestion::default()
        };
        let mut records = vec![
            record_version(applied_at - day, "a", "f1", "19.4.6"),
            record_version(applied_at - 2 * day, "a", "f1", "19.4.8"),
            record_version(applied_at - 3 * day, "a", "f1", "19.4.8"),
            record_version(applied_at - 4 * day, "a", "f1", "19.4.9"),
            record_version(applied_at + day, "a", "f1", "19.4.9"),
            record_version(applied_at + 2 * day, "a", "f1", "19.5.1"),
        ];
        // 边界外、跨主版本（18.x）、异指纹都不计入。
        records.push(record_version(applied_at - 8 * day, "a", "f1", "19.4.8"));
        records.push(record_version(applied_at + day, "a", "f1", "18.12.2"));
        records.push(record_version(applied_at + day, "a", "f2", "19.5.1"));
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
        item.applied_omp_version = "19.4.8".to_string();
        let stale = rule_impact_at(&item, &records, now, applied_at + 2 * day);
        assert_eq!(stale.after_days, 3);
        assert_eq!(stale.change_percent, None);
    }

    #[test]
    fn auto_scan_history_retention_preserves_90d_records_while_window_filters_7d() {
        let day = 86_400_000i64;
        let now = 100 * day;
        let retain_cutoff = now - 90 * day;
        let mut grouped = BTreeMap::new();
        grouped.insert("recent.jsonl".to_string(), vec![record(now - 2 * day, "r", "f1")]);
        grouped.insert("mid30d.jsonl".to_string(), vec![record(now - 30 * day, "m", "f1")]);
        grouped.insert("expired.jsonl".to_string(), vec![record(now - 95 * day, "e", "f1")]);
        grouped.insert("deleted.jsonl".to_string(), vec![record(now - 10 * day, "d", "f1")]);

        let mut stamps = BTreeMap::new();
        stamps.insert("recent.jsonl".to_string(), FileStamp { size: 1, mtime_ms: now - 2 * day, parser_version: PARSER_VERSION, record_count: 1, ..FileStamp::default() });
        stamps.insert("mid30d.jsonl".to_string(), FileStamp { size: 1, mtime_ms: now - 30 * day, parser_version: PARSER_VERSION, record_count: 1, ..FileStamp::default() });
        stamps.insert("expired.jsonl".to_string(), FileStamp { size: 1, mtime_ms: now - 95 * day, parser_version: PARSER_VERSION, record_count: 1, ..FileStamp::default() });
        stamps.insert("deleted.jsonl".to_string(), FileStamp { size: 1, mtime_ms: now - 10 * day, parser_version: PARSER_VERSION, record_count: 1, ..FileStamp::default() });

        // 7 天自动扫描的 seen 里只有 recent.jsonl
        let seen = BTreeSet::from(["recent.jsonl".to_string()]);
        retain_history_files(
            &mut grouped,
            &mut stamps,
            &seen,
            retain_cutoff,
            MAX_SESSION_FILES,
            |file| file != "deleted.jsonl",
        );

        assert!(grouped.contains_key("recent.jsonl"));
        assert!(grouped.contains_key("mid30d.jsonl"), "30 天内仍在磁盘的历史记录不能被 7 天自动扫描洗掉");
        assert!(!grouped.contains_key("expired.jsonl"), "超 90 天应淘汰");
        assert!(!grouped.contains_key("deleted.jsonl"), "已删除文件应淘汰");

        // 历史库文件数封顶：优先保留 seen 与最新 mtime 文件
        grouped.insert("older50d.jsonl".to_string(), vec![record(now - 50 * day, "o", "f1")]);
        stamps.insert(
            "older50d.jsonl".to_string(),
            FileStamp { size: 1, mtime_ms: now - 50 * day, parser_version: PARSER_VERSION, record_count: 1, ..FileStamp::default() },
        );
        retain_history_files(&mut grouped, &mut stamps, &seen, retain_cutoff, 2, |_| true);
        assert_eq!(grouped.len(), 2);
        assert!(grouped.contains_key("recent.jsonl"));
        assert!(grouped.contains_key("mid30d.jsonl"));
        assert!(!grouped.contains_key("older50d.jsonl"), "超出文件数封顶时应先淘汰最老历史文件");

        // 聚合阶段按 7 天窗口截取：只有 recent.jsonl 的记录进入自动候选
        let all: Vec<FailureRecord> = grouped.into_values().flatten().collect();
        let win7 = filter_records_since(&all, now - 7 * day);
        assert_eq!(win7.len(), 1);
        assert_eq!(win7[0].sid, "r");
    }

    #[test]
    fn cache_reuse_requires_current_parser_version_and_handles_zero_error_files() {
        let current = FileStamp { size: 100, mtime_ms: 1000, parser_version: PARSER_VERSION, record_count: 0, ..FileStamp::default() };
        let cached_zero = FileStamp { size: 100, mtime_ms: 1000, parser_version: PARSER_VERSION, record_count: 0, ..FileStamp::default() };
        let cached_two = FileStamp { size: 100, mtime_ms: 1000, parser_version: PARSER_VERSION, record_count: 2, ..FileStamp::default() };
        let legacy = FileStamp { size: 100, mtime_ms: 1000, parser_version: 0, record_count: 0, ..FileStamp::default() };
        assert!(!can_reuse_cached_file(Some(&legacy), &current, Some(0)), "旧解析器缓存必须强制重扫");
        assert!(can_reuse_cached_file(Some(&cached_zero), &current, None), "零错误干净会话即使不在 raw.jsonl 也必须命中缓存");
        assert!(can_reuse_cached_file(Some(&cached_two), &current, Some(2)), "有记录文件条数对齐时应命中缓存");
        assert!(!can_reuse_cached_file(Some(&cached_two), &current, None), "raw.jsonl 被删空时有记录文件必须强制重扫");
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
    fn parse_ignores_non_shell_tools_except_actionable_mcp_errors() {
        let text = [
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"read","args":{"path":"a.ts"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","isError":true,"content":[{"type":"text","text":"ENOENT"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"mcp__chrome_devtools_new_page","args":{"url":"http://127.0.0.1:5199"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"mcp__chrome_devtools_new_page","isError":true,"content":[{"type":"text","text":"Could not find Google Chrome executable for channel 'stable'"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c3","toolName":"mcp__myshell_ssh_exec","args":{"connection":"srv","command":"ls"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c3","toolName":"mcp__myshell_ssh_exec","isError":true,"content":[{"type":"text","text":"连接中断或进程被信号终止（error_kind=connection_lost）"}]}}"#,
        ]
        .join("\n");
        let records = parse_session_text(&text, "/x/s.jsonl", 0, "");
        assert_eq!(records.len(), 1, "应仅收录 MCP 环境缺失错，忽略 read 与 SSH 断连");
        assert_eq!(records[0].tool, "mcp__chrome_devtools_new_page");
        assert_eq!(records[0].cmd, "mcp__chrome_devtools_new_page url");
        assert!(records[0].fp.starts_with("mcp__chrome_devtools_new_page#missing_exec::"));
    }

    #[test]
    fn parse_filters_node24_multiline_noise_and_extracts_real_error_line() {
        let text = [
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"bash","args":{"command":"node F:/tmp/probe.mjs"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":[{"type":"text","text":"node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\n\npage.goto: Timeout 30000ms exceeded.\n    at F:\\tmp\\probe.mjs:10:12"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"bash","args":{"command":"node F:/tmp/probe.mjs"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","isError":true,"content":[{"type":"text","text":"node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\n\n[TypeError: fetch failed] {\n  [cause]: Error: connect ECONNREFUSED 127.0.0.1:9011\n}"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c3","toolName":"bash","args":{"command":"node F:/tmp/missing.mjs"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c3","toolName":"bash","isError":true,"content":[{"type":"text","text":"node:internal/modules/cjs/loader:1476\n  throw err;\n  ^\n\nError: Cannot find module 'F:\\tmp\\missing.mjs'"}]}}"#,
        ]
        .join("\n");
        let records = parse_session_text(&text, "/x/s.jsonl", 0, "F:/proj");
        assert_eq!(records.len(), 1, "Node 24 的 Timeout 和 fetch failed 必须被拦截，只保留模块缺失");
        assert!(records[0].err.contains("Cannot find module"), "摘要应跳过堆栈定位头：{}", records[0].err);
        assert!(records[0].fp.contains("#module_missing::"));
    }

    #[test]
    fn parse_filters_port_probe_no_output_but_keeps_code_grep_no_output() {
        let text = [
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"bash","args":{"command":"netstat -ano | grep -E ':5199'"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":[{"type":"text","text":"(no output)"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"bash","args":{"command":"powershell -NoProfile -Command \"Get-NetTCPConnection -LocalPort 1420\""}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","isError":true,"content":[{"type":"text","text":"(no output)"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c3","toolName":"bash","args":{"command":"ls src | grep foo"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c3","toolName":"bash","isError":true,"content":[{"type":"text","text":"(no output)"}]}}"#,
        ]
        .join("\n");
        let records = parse_session_text(&text, "/x/s.jsonl", 0, "F:/proj");
        assert_eq!(records.len(), 1, "端口探活 (no output) 应过滤，ls|grep 仍保留");
        assert_eq!(records[0].cmd, "ls src | grep foo");
    }

    #[test]
    fn mcp_missing_exec_fingerprint_does_not_split_by_arg_keys() {
        let text = [
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"mcp__chrome_devtools_new_page","args":{"url":"http://a"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"mcp__chrome_devtools_new_page","isError":true,"content":[{"type":"text","text":"Could not find Google Chrome executable for channel 'stable'"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"mcp__chrome_devtools_new_page","args":{"url":"http://b","timeout":5000}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"mcp__chrome_devtools_new_page","isError":true,"content":[{"type":"text","text":"Could not find Google Chrome executable for channel 'stable'"}]}}"#,
        ]
        .join("\n");
        let records = parse_session_text(&text, "/x/s.jsonl", 0, "");
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].fp, records[1].fp, "同类 missing_exec 不应按参数键分裂指纹");
    }

    #[test]
    fn auto_state_due_requires_master_enabled_and_auto_filters_other_bucket() {
        let disabled_master = EvolutionState {
            enabled: false,
            auto_enabled: true,
            last_auto_run_date: "2026-12-01".to_string(),
            ..EvolutionState::default()
        };
        assert!(!auto_state(&disabled_master).due, "总开关关闭时不应判定为到期");
        assert!(
            ensure_auto_apply_enabled(&disabled_master)
                .expect_err("总开关关闭时自动写入必须被拒绝")
                .contains("未启用")
        );
        let disabled_auto = EvolutionState {
            enabled: true,
            auto_enabled: false,
            ..EvolutionState::default()
        };
        assert!(
            ensure_auto_apply_enabled(&disabled_auto)
                .expect_err("自动开关关闭时自动写入必须被拒绝")
                .contains("自动写入未开启")
        );
        let both_enabled = EvolutionState {
            enabled: true,
            auto_enabled: true,
            ..EvolutionState::default()
        };
        assert!(ensure_auto_apply_enabled(&both_enabled).is_ok());

        let known = Candidate {
            fp: "node PATH#module_missing::abc".to_string(),
            occurrences: 6,
            sessions: 3,
            days: 3,
            first_seen: 1,
            last_seen: 2,
            issue_category: "session_habit".to_string(),
            ..Candidate::default()
        };
        let app_env = Candidate {
            fp: "mcp__chrome_devtools_new_page#missing_exec::gvkyuw".to_string(),
            issue_category: "app_env".to_string(),
            diagnostic_target: "mcp:mcp__chrome_devtools_new_page".to_string(),
            ..known.clone()
        };
        let other = Candidate {
            fp: "node PATH#other::xyz".to_string(),
            ..known.clone()
        };
        let kept = filter_auto_candidates(vec![known.clone(), app_env, other]);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].fp, known.fp);
    }

    #[test]
    fn parse_session_captures_recovery_cmd_and_daily_tool_calls() {
        let text = [
            r#"{"type":"session","id":"s1","cwd":"F:/repo"}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"bash","args":{"command":"ls src | grep foo"}}}"#,
            r#"{"type":"message","timestamp":"2026-12-10T10:00:00Z","runtime":{"version":"19.5.1"},"message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":[{"type":"text","text":"(no output)"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"bash","args":{"command":"rg foo src"}}}"#,
            r#"{"type":"message","timestamp":"2026-12-10T10:00:05Z","runtime":{"version":"19.5.1"},"message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","isError":false,"content":[{"type":"text","text":"src/a.ts:1:foo"}]}}"#,
        ]
        .join("\n");
        let (records, calls) = parse_session_with_stats(&text, "s1.jsonl", 0, "F:/repo");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].recovery_cmd, "rg foo src");
        assert_eq!(calls.get("2026-12-10|19").copied(), Some(2));
    }

    #[test]
    fn parse_session_ignores_parallel_sibling_call_as_recovery() {
        let log = [
            r#"{"type":"session","timestamp":"2026-12-12T08:00:00Z","runtime":{"version":"19.5.1"}}"#,
            // c1 与 c2 在同一轮并行启动（都在 c1 报错之前发起），c2 成功不能误记为 c1 的纠偏命令
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"bash","args":{"command":"ls src | grep foo"}}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"bash","args":{"command":"rg foo src"}}}"#,
            r#"{"type":"message","timestamp":"2026-12-12T08:00:01Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":[{"type":"text","text":"(no output)"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-12T08:00:02Z","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","isError":false,"content":[{"type":"text","text":"src/a.ts:1:foo"}]}}"#,
        ]
        .join("\n");
        let (records, _) = parse_session_with_stats(&log, "s-parallel.jsonl", 0, "F:/repo");
        assert_eq!(records.len(), 1);
        assert!(
            records[0].recovery_cmd.is_empty(),
            "并行兄弟调用不应误配为 recovery_cmd，实际={}",
            records[0].recovery_cmd
        );
    }

    #[test]
    fn classify_issue_category_splits_app_env_and_session_habit() {
        let mcp_sample = CandidateSample {
            cmd: "mcp__chrome_devtools_new_page url".to_string(),
            ..CandidateSample::default()
        };
        assert_eq!(
            classify_issue_category(
                "mcp__chrome_devtools_new_page#missing_exec::gvkyuw",
                &[mcp_sample],
            ),
            (
                "app_env".to_string(),
                "mcp:mcp__chrome_devtools_new_page".to_string(),
            )
        );
        assert_eq!(
            classify_issue_category("&&|pnpm+dev#port_busy::xyz", &[]),
            ("app_env".to_string(), "port_conflict".to_string())
        );
        assert_eq!(
            classify_issue_category("&&|grep#no_output::xyz", &[]),
            ("session_habit".to_string(), String::new())
        );
    }

    #[test]
    fn rule_impact_computes_per_1k_rate_and_health_states() {
        let day = 86_400_000i64;
        let applied_at = 1_796_000_000_000i64;
        let item = Suggestion {
            id: "s1".into(),
            fp: "f1".into(),
            status: "applied".into(),
            applied_at,
            applied_omp_version: "19.5.1".into(),
            ..Suggestion::default()
        };
        let make_rec = |offset_days: i64| FailureRecord {
            fp: "f1".into(),
            ts: applied_at + offset_days * day,
            omp_version: "19.5.1".into(),
            ..FailureRecord::default()
        };
        let records = vec![
            make_rec(-5),
            make_rec(-4),
            make_rec(-3),
            make_rec(-2),
            make_rec(2),
        ];
        let mut calls = BTreeMap::new();
        calls.insert(format!("{}|19", day_of(applied_at - 3 * day)), 200);
        calls.insert(format!("{}|19", day_of(applied_at + 2 * day)), 200);
        let impact = rule_impact_at_with_calls(
            &item,
            &records,
            &calls,
            applied_at + 8 * day,
            applied_at + 8 * day,
        );
        assert_eq!(impact.before_calls, 200);
        assert_eq!(impact.after_calls, 200);
        assert!((impact.before_per_1k - 20.0).abs() < 0.01);
        assert!((impact.after_per_1k - 5.0).abs() < 0.01);
        assert!((impact.rate_change_percent.unwrap() - 75.0).abs() < 0.01);
        assert_eq!(impact.health, "effective");

        let stale = rule_impact_at_with_calls(
            &item,
            &records,
            &calls,
            applied_at + 35 * day,
            applied_at + 35 * day,
        );
        assert_eq!(stale.health, "stale_zero");

        let bad_records = vec![
            make_rec(-3),
            make_rec(-2),
            make_rec(1),
            make_rec(2),
            make_rec(3),
            make_rec(4),
        ];
        let bad = rule_impact_at_with_calls(
            &item,
            &bad_records,
            &calls,
            applied_at + 8 * day,
            applied_at + 8 * day,
        );
        assert_eq!(bad.health, "ineffective");
    }

    #[test]
    fn ttsr_render_backtest_and_owned_path_guard() {
        let md = render_ttsr_markdown(
            "禁止 node -e 内联",
            r"\bnode\s+-e\b",
            "tool:bash",
            "请先写 .mjs 文件再 node 执行",
        );
        assert!(md.contains("condition: '\\bnode\\s+-e\\b'"));
        assert!(md.contains("  - 'tool:bash'"));
        assert!(md.ends_with("请先写 .mjs 文件再 node 执行\n"));

        let records = vec![
            FailureRecord {
                cmd: "node -e \"console.log(1)\"".into(),
                ..FailureRecord::default()
            },
            FailureRecord {
                cmd: "node scripts/check.mjs".into(),
                ..FailureRecord::default()
            },
        ];
        let (scanned, matched, samples) =
            backtest_ttsr_condition(r"\bnode\s+-e\b", &records).unwrap();
        assert_eq!(scanned, 2);
        assert_eq!(matched, 1);
        assert_eq!(samples.len(), 1);
        assert!(backtest_ttsr_condition("[invalid(", &records).is_err());

        assert!(is_owned_ttsr_path(Path::new(
            "/home/u/.omp/agent/rules/learned-foo.md"
        )));
        assert!(is_owned_ttsr_path(Path::new(
            "F:/repo/.omp/rules/learned-bar.md"
        )));
        assert!(!is_owned_ttsr_path(Path::new(
            "/home/u/.omp/agent/rules/handwritten.md"
        )));
        assert!(!is_owned_ttsr_path(Path::new(
            "F:/repo/src/learned-foo.md"
        )));
    }

    #[test]
    fn unknown_error_fp_matches_error_class_not_command_text() {
        // 命令正文里恰好含 `#other::` 时，仍按错误特征判定，不能被误当成未知桶过滤
        let explicit = fingerprint_for("echo #other::x", "'echo' 不是内部或外部命令");
        assert!(explicit.contains("#other::"));
        assert!(!is_unknown_error_fp(&explicit));
        assert_eq!(classify_error("'echo' 不是内部或外部命令"), "not_found");

        // 真正未归类（#other）的指纹仍必须被自动路径排除
        let unknown = fingerprint_for("echo hi", "boom");
        assert_eq!(classify_error("boom"), "other");
        assert!(is_unknown_error_fp(&unknown));
    }

    #[test]
    fn resolve_auto_target_uses_full_cwds_even_when_first_three_samples_share_one_repo() {
        let sample = |cwd: &str| CandidateSample {
            cmd: "cmd".into(),
            err: "err".into(),
            ts: 1,
            cwd: cwd.into(),
            omp_version: "19.5.1".into(),
            app_build: "dev".into(),
            recovery_cmd: String::new(),
        };
        // 单一共识目录且真实存在：忽略开机停留的无关项目 B，直接落到项目 A
        let (scope_a, dir_a) = resolve_auto_target_with(
            "project",
            &["F:/ProjectA".into(), "F:\\ProjectA\\".into()],
            &[sample("F:/ProjectA")],
            Some("F:/ProjectB"),
            |_| true,
        );
        assert_eq!(scope_a, "project");
        assert_eq!(dir_a.as_deref(), Some("F:/ProjectA"));

        // 共识目录已不存在（如已删 worktree）或属于临时目录：禁止复活僵尸目录，直接收敛为 user
        let (scope_gone, _) = resolve_auto_target_with(
            "project",
            &["C:/Users/example/.omp/wt/main-dead".into()],
            &[],
            Some("F:/ProjectB"),
            |dir| !dir.contains("dead"),
        );
        assert_eq!(scope_gone, "user");

        let (scope_tmp, _) = resolve_auto_target_with(
            "project",
            &["F:/tmp".into()],
            &[],
            Some("F:/ProjectB"),
            |_| true,
        );
        assert_eq!(scope_tmp, "user");

        // 前 3 条样本恰好都在 ProjectA，但全量 cwds 跨多个仓库：必须收敛为 user
        let (scope_multi, _) = resolve_auto_target_with(
            "project",
            &["F:/ProjectA".into(), "F:/ProjectC".into()],
            &[sample("F:/ProjectA"), sample("F:/ProjectA"), sample("F:/ProjectA")],
            Some("F:/ProjectB"),
            |_| true,
        );
        assert_eq!(scope_multi, "user");

        // 样本无 cwd 且无 fallback：安全收敛为 user
        let (scope_none, dir_none) =
            resolve_auto_target_with("project", &[], &[sample("")], None, |_| true);
        assert_eq!(scope_none, "user");
        assert_eq!(dir_none, None);
    }

    #[test]
    fn suggestion_cwd_prefers_stored_then_infers_from_target_path() {
        let with_stored = Suggestion {
            scope: "project".into(),
            target_cwd: "F:/ProjectA".into(),
            target_path: "F:/ProjectA/.omp/AGENTS.evolved.md".into(),
            ..Suggestion::default()
        };
        assert_eq!(
            suggestion_cwd(&with_stored, Some("F:/ProjectB")).as_deref(),
            Some("F:/ProjectA")
        );

        // 历史老条目没有 target_cwd 时，从 .omp/AGENTS.evolved.md 反推原仓库目录，不误用当前工作区 B
        let legacy = Suggestion {
            scope: "project".into(),
            target_cwd: String::new(),
            target_path: "F:/ProjectA/.omp/AGENTS.evolved.md".into(),
            ..Suggestion::default()
        };
        let inferred = suggestion_cwd(&legacy, Some("F:/ProjectB")).unwrap();
        assert_eq!(normalize_cwd_key(&inferred), normalize_cwd_key("F:/ProjectA"));
    }

    #[test]
    fn timeout_filter_does_not_drop_tool_usage_or_mcp_arg_errors() {
        assert!(is_noise("page.goto: Timeout 30000ms exceeded."));
        assert!(is_noise("TimeoutError: waiting for selector"));
        assert!(!is_noise(
            "`name` starts a long-lived service, which takes no command timeout. Omit `name` for a finite command."
        ));
        assert!(!is_noise(
            "Invalid arguments for mcp__myshell_ssh_wait: Validation failed for tool: timeout must be <= 600"
        ));
    }

    #[test]
    fn summary_penetrates_script_location_and_powershell_headers() {
        let node_err = "file:///F:/tmp/probe.mjs:117\n  check(x.y)\n  ^\n\nTypeError: Cannot read properties of undefined\n    at file:///F:/tmp/probe.mjs:117:9";
        assert_eq!(
            extract_error_summary(node_err),
            "TypeError: Cannot read properties of undefined"
        );

        let ps_err = "所在位置 行:1 字符: 30\n+ ='SilentlyContinue'; foreach( in @('a')) {\n+                              ~\nforeach 后面缺少变量名称。\n    + CategoryInfo          : ParserError";
        let ps_summary = extract_error_summary(ps_err);
        assert_eq!(ps_summary, "foreach 后面缺少变量名称。");
        assert_eq!(classify_error(&ps_summary), "invalid_arg");
    }

    #[test]
    fn dev_cmd_tsc_cli_mcp_merge_and_internal_probe_filters() {
        assert!(is_dev_noise_command("npx tsc", "error TS2322: bad type"));
        assert!(is_dev_noise_command("pnpm exec tsc", "some type failure"));
        assert!(!is_dev_noise_command("npx etcd", "some failure"));

        let text = [
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c1","toolName":"bash","args":{"command":"report_issue edit: bad arg"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","isError":true,"content":[{"type":"text","text":"unexpected argument"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c2","toolName":"bash","args":{"command":"curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5197/"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c2","toolName":"bash","isError":true,"content":[{"type":"text","text":"200"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c3","toolName":"bash","args":{"command":"mcp__chrome_devtools_new_page --url \"http://127.0.0.1:5199\""}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c3","toolName":"bash","isError":true,"content":[{"type":"text","text":"Could not find Google Chrome executable for channel 'stable'"}]}}"#,
            r#"{"type":"custom","customType":"tool_execution_start","data":{"toolCallId":"c4","toolName":"mcp__chrome_devtools_new_page","args":{"url":"http://127.0.0.1:5199"}}}"#,
            r#"{"type":"message","message":{"role":"toolResult","toolCallId":"c4","toolName":"mcp__chrome_devtools_new_page","isError":true,"content":[{"type":"text","text":"Could not find Google Chrome executable for channel 'stable'"}]}}"#,
        ]
        .join("\n");
        let records = parse_session_text(&text, "/x/s.jsonl", 0, "F:/proj");
        assert_eq!(records.len(), 2, "report_issue 与纯状态码 curl 应被过滤，仅留两条 Chrome 缺失");
        assert_eq!(
            records[0].fp, records[1].fp,
            "bash CLI 调 mcp__* 与直接 MCP 调用的 missing_exec 应合并为同一指纹"
        );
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
            ..Candidate::default()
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
