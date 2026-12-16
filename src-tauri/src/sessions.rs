//! 会话扫描：读取 `~/.omp/agent/sessions` 下的 JSONL 会话文件元信息。
//!
//! 全量扫描要逐个打开最多 300 个文件读 64KiB 头部，冷启动会有可感知的等待。
//! 参考 ZCode Desktop 的做法（把派生数据落到本地库，UI 读本地库而非每次重算），
//! 这里加一层**会话索引缓存**：
//!   - `refresh = false`：直接返回缓存（毫秒级，首屏直出）；
//!   - `refresh = true`：目录扫描后按 `mtime + size` 命中缓存跳过文件读取，
//!     只解析新增/变更的文件。
//!
//! 缓存落在 `~/.omp/agent/.ompdesktop/sessions-index.json`（与会话数据同盘），
//! 删除会话时同步清理。
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, ReadDir};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use crate::lock_util::lock;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone)]
pub struct SessionMeta {
    pub id: String,
    pub title: String,
    pub cwd: String,
    /// 会话文件绝对路径
    pub file: String,
    /// ISO 时间戳（文件名或头部）
    pub timestamp: String,
    /// mtime（秒，用于排序）
    pub modified: f64,
    pub size: u64,
    /// 该会话最后一次 `model_change` 记录的模型选择器（`provider/id`）。
    /// 形态与模型选择器（`provider/id`）一致，可直接喂给选择器匹配。
    /// 空串 = 文件里没有任何 model_change（新会话或从未显式切过模型），
    /// 此时只能回退到全局默认，不能据此判定"不匹配"。
    #[serde(default)]
    pub model: String,
    /// 会话头的 `parentSession` 原值（子代理转录是绝对路径，用户 fork 是父会话 id）。
    /// 只用于扫描阶段的识别，不下发前端、也不进索引缓存（缓存里只剩可见会话）。
    #[serde(default, skip_serializing)]
    pub parent_session: String,
    /// 桌面端白名单标记（见 `desktop_sessions.rs`）：true = 桌面端启动/打开过。
    /// 不进索引缓存：白名单运行期会变，缓存里恒 false，读回后统一重算。
    #[serde(default)]
    pub owned: bool,
    /// 桌面端会话级精简标记（见 `session-lean.json`）：true = 该会话以精简参数启动。
    /// 不进索引缓存：标记运行期会变，缓存里恒 false，读回后统一重算（同 `owned`）。
    #[serde(default)]
    pub lean: bool,
}

impl SessionMeta {
    /// 子智能体会话判定（两条独立证据，任一命中即可）：
    /// - 标题带桌面端约定前缀（工作流 actor 这类平铺的代理会话）；
    /// - `parentSession` 是路径（omp 原生子代理转录的落盘形态）。
    ///
    /// 用户 fork 的会话 `parentSession` 是 id，不含路径分隔符，必须保持可见。
    pub fn is_subagent(&self) -> bool {
        self.title.trim_start().starts_with(SUBAGENT_SESSION_PREFIX)
            || self.parent_session.contains('/')
            || self.parent_session.contains('\\')
    }
}

/// 被侧栏折叠掉的会话副本 + 家族里保留的那条（回收站「重复副本」分区用）。
///
/// 侧栏按家族去重后只显示一条，其余副本文件仍在磁盘上但不可见；这里把它们
/// 连同「与哪条重复」一起列出，用户可确认后批量删除。
#[derive(Serialize, Deserialize, Clone)]
pub struct SessionDuplicate {
    /// 被折叠的副本本体
    pub session: SessionMeta,
    /// 家族里保留的那条的文件路径（UI 用来标注「与哪个会话重复」）
    pub kept_file: String,
    /// 家族里保留的那条的会话 id
    pub kept_id: String,
}

/* ---------- 子智能体会话：识别口径 ---------- */

/// 子智能体会话的标题前缀（桌面端约定）。
///
/// omp 的 `task` 子智能体转录本身是**嵌套文件**
/// （`<bucket>/<父会话名>/<代理名>.jsonl`），而扫描器只看桶根一层，天然不可见。
/// 但桌面端自己派生的「代理型会话」（工作流 actor）是普通平铺会话，
/// 只能靠命名约定识别：凡是标题以此开头的会话
/// - 不进项目会话列表；
/// - 由后台巡检在闲置超过 [`SUBAGENT_SESSION_TTL_SECS`] 后删除。
pub const SUBAGENT_SESSION_PREFIX: &str = "omp-subagent:";

/// 子智能体会话闲置保留期（需求口径：超过 1 天没有更新即删）
pub const SUBAGENT_SESSION_TTL_SECS: f64 = 24.0 * 60.0 * 60.0;

/// 巡检间隔：与日志清理同档（6 小时）。TTL 以天计，没必要更密
const SUBAGENT_PRUNE_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(serde::Deserialize)]
struct TitleSlot {
    /// 严格匹配 `type == "title"`：后续事件行也可能带 title 字段，不能放宽
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    title: String,
}

#[derive(serde::Deserialize)]
struct SessionHeader {
    /// 严格匹配 `type == "session"`：JSONL 里 model_change 等事件行也带 id
    /// （8 位运行 id），放宽会把事件行误当会话头，resume 时直接 Session not found
    #[serde(rename = "type", default)]
    kind: String,
    id: String,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    timestamp: String,
    /// 子智能体转录会写成**绝对路径**；fork 出来的会话写的是父会话 **id**。
    /// 两者必须区分：路径型 = 子代理转录（隐藏 + 定期清理），id 型 = 用户 fork（保留可见）。
    #[serde(default, rename = "parentSession")]
    parent_session: String,
}

/// 会话里的模型切换事件。`model` 形态为 `provider/id`，与前端选择器同命名空间。
#[derive(serde::Deserialize)]
struct ModelChangeEvent {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    model: String,
}

pub(crate) fn agent_sessions_dir() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(home.join(".omp").join("agent").join("sessions"))
}

/// 单次向前扫描的字节数（分段扫描的步长）。
///
/// 从尾部往头部逐段扫，命中即停。
const MODEL_BAND: u64 = 256 * 1024;

/// 从尾部向前扫描的上限（累计字节）。
///
/// 会话文件实测最大 22MB、全部 429 个合计 979MB，全文逐行解析会让冷启动不可接受
/// （而 `read_session_meta` 已经在按「读 64KiB 头」控成本）。
///
/// 本机 283 个会话实测：最后一条 `model_change` 距文件尾的中位数约 833KiB、p99 约 6MiB、
/// 最大 7.5MiB。8MiB 上限覆盖全部样本（283/283）。
///
/// 代价：一次全量重建缓存要读约 410MB（280 个文件），之后每次刷新只重扫**变了**的
/// 文件（`merge_with_cache` 按 mtime+size 复用其余条目），活跃会话每次刷新约读
/// 几十万字节。
const MODEL_TAIL_LIMIT: u64 = 8 * 1024 * 1024;

/// 头部窗口：与 `read_session_meta` 读标题槽同一档 IO，不引入新成本。
const MODEL_HEAD_WINDOW: u64 = 64 * 1024;

/// 从文件里读一段文本。
fn read_text_at(file: &mut File, start: u64, len: u64) -> Option<String> {
    use std::io::{Read as _, Seek as _, SeekFrom};

    if len == 0 {
        return None;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = vec![0u8; len as usize];
    let read = file.read(&mut buf).ok()?;
    buf.truncate(read);
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// 逐行解析一行，把模型证据记进累加器。
///
/// - `change`：位置最后一条 `model_change` 的模型（事件，权威）
/// - `message`：位置最后一条 assistant 消息的 `provider/model`（兜底）
fn collect_model_evidence(line: &str, change: &mut Option<String>, message: &mut Option<String>) {
    if line.contains("model_change") {
        if let Ok(event) = serde_json::from_str::<ModelChangeEvent>(line) {
            if event.kind == "model_change" && !event.model.is_empty() {
                *change = Some(event.model);
            }
        }
        return;
    }
    if let Some(model) = assistant_message_model(line) {
        *message = Some(model);
    }
}

/// 从一行 JSONL 里取 assistant 消息的 `provider/model`；不是该类行时返回 None。
///
/// 只认带 `provider` 的消息行：`model` 单独出现时无法确定归属（omp 目录里
/// provider 与 id 同名时会拼出 `wu-gateway/wu-gateway` 这种错值）。
fn assistant_message_model(line: &str) -> Option<String> {
    if !line.contains("\"role\":\"assistant\"") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let message = value.get("message")?;
    let provider = message
        .get("provider")
        .and_then(serde_json::Value::as_str)?;
    let model = message.get("model").and_then(serde_json::Value::as_str)?;
    if provider.is_empty() || model.is_empty() {
        return None;
    }
    Some(format!("{provider}/{model}"))
}

/// 取会话最后使用的模型（`provider/id`）。
///
/// **从尾部按 {@link MODEL_BAND} 分段向前扫，见到 `model_change` 才停**：
///
/// 旧实现头部优先后，本机 84/283（29.7%）个会话的 `model` 是启动时那条旧值——
/// 用户中途切了模型，`model_change` 落在文件中段（实测中位数距尾 833KiB），
/// 两端固定窗口都扫不到，头部那条就被当成「最后使用」。前端据此显式下发
/// `--model`，把 omp 自己会从会话文件还原的真值覆盖掉，表现为「上次用 step，
/// 重开却变成 wu-gateway」。
///
/// 停止条件**只认事件、不认消息行**：消息行是历史回放，一段尾部正文里往往还留着
/// 更早那次误开时用错误模型跑出来的对话（本机 01a18c4b 正是如此）。若见到消息行
/// 就停，取到的会是那个把 bug 喂大的旧值。事件才是用户意图的直接记录，与 omp
/// 自己的 restore 语义一致（取最后一条 model_change）。
///
/// **跨段边界的行必须拼回来**：JSONL 的一行可能横跨两段（本机实测最长的一行
/// 500KB），单独解析必然失败——按固定字节切段时跨界行在两段里各有一半，两边都
/// 丢，整条 `model_change` 就消失了（本机 01a16cb7 的事件正好跨在边界上）。
/// 这里把「更靠后一段的首行」留着，与「更靠前一段的末行」拼成完整行再解析。
///
/// 触顶仍扫不到事件时（`--model` 启动、从不切模型的会话）才用消息行兜底；
/// 连消息行也没有的小会话回落头部窗口——启动时引擎会写一条 model_change，
/// 与 `read_session_meta` 同一档 IO。
fn read_last_model_change(path: &PathBuf, size: u64) -> String {
    if size == 0 {
        return String::new();
    }
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };

    let mut remaining = MODEL_TAIL_LIMIT.min(size);
    let mut end = size;
    // 更靠后一段的首行：可能是跨段边界那行的后半截，留着与更靠前一段的末行拼接
    let mut pending: Option<String> = None;
    // 位置最后一条 assistant 消息的模型（全文没有 model_change 时的兜底）
    let mut message: Option<String> = None;

    while remaining > 0 {
        let len = MODEL_BAND.min(remaining).min(end);
        let start = end - len;
        remaining -= len;
        end = start;

        let Some(text) = read_text_at(&mut file, start, len) else {
            break;
        };
        if text.is_empty() {
            continue;
        }
        let segments: Vec<&str> = text.split('\n').collect();
        let count = segments.len();
        let first = segments[0];
        let last = segments[count - 1];

        // 段内完整行（首行与末行另算：它们可能横跨段边界）
        let mut change: Option<String> = None;
        let mut segment_message: Option<String> = None;
        if count > 2 {
            for line in &segments[1..count - 1] {
                collect_model_evidence(line, &mut change, &mut segment_message);
            }
        }

        // 边界行：本段末行 + 更靠后一段的首行。
        // 本段以 '\n' 结尾时末行为空，此时更靠后一段的首行自成一行（不跨界）。
        let boundary = if last.is_empty() {
            pending.clone().unwrap_or_default()
        } else {
            match &pending {
                Some(tail) => format!("{last}{tail}"),
                None => last.to_string(),
            }
        };
        let mut boundary_change: Option<String> = None;
        let mut boundary_message: Option<String> = None;
        if !boundary.is_empty() {
            collect_model_evidence(&boundary, &mut boundary_change, &mut boundary_message);
        }

        // 位置顺序：边界行比段内完整行更靠后 → 事件优先取边界行的
        if let Some(model) = boundary_change.or(change) {
            return model;
        }
        if message.is_none() {
            message = boundary_message.or(segment_message);
        }

        // 段首行：文件开头时是完整行（最早，最后看）；否则留给更靠前的一段补齐
        if start == 0 {
            let mut head_change: Option<String> = None;
            let mut head_message: Option<String> = None;
            collect_model_evidence(first, &mut head_change, &mut head_message);
            if let Some(model) = head_change {
                return model;
            }
            if message.is_none() {
                message = head_message;
            }
            pending = None;
        } else {
            pending = Some(first.to_string());
        }
    }

    // 尾部扫描范围内没有 model_change：回落头部窗口。会话启动时引擎会写一条
    // model_change，本机 283 个会话里 184 个的最后一条事件就在头部 64KiB 内。
    // 事件优先于消息行：与 omp 的 restore 语义一致（先找 model_change，再兜底）。
    let mut head_change: Option<String> = None;
    let mut head_message: Option<String> = None;
    if let Some(text) = read_text_at(&mut file, 0, MODEL_HEAD_WINDOW.min(size)) {
        for line in text.lines() {
            collect_model_evidence(line, &mut head_change, &mut head_message);
        }
    }
    head_change.or(message).or(head_message).unwrap_or_default()
}

/// 标题槽为空时的兜底标题：取会话正文前 [`FALLBACK_TITLE_CHARS`] 个字。
///
/// omp 在 rpc 模式下不生成标题（`--mode rpc` 一律置 `PI_NO_TITLE`），桌面端的
/// 自动命名又只在「用户从输入栏发消息」时触发——CLI 直接 prompt、自动化测试、
/// 计划任务、探针脚本建的会话标题槽永远是空的，前端只能显示「未命名会话 + 日期」，
/// 一屏里分不出谁是谁（实测单项目 43 条未命名，其中 8 条集中在同一天）。
///
/// 正文里两类前缀必须剥掉，否则标题就是一段注入文本：
/// - 【模式名】… 的对话模式指令（`buildMessage` 拼在用户正文前）；
/// - `<file name="…">` 附件标签（拖入文件时 omp 自己加的行）。
///
/// 只读文件头 64KiB（与标题槽同一窗口）：首条 user 消息与首条 skill-prompt
/// 条目都在头部（skill-prompt 是引擎展开技能时写下的第一条记录），不值得为
/// 兜底标题多开一次全文件读。
///
/// 两条来源按文件顺序取先者：`/skill:` 会话里首条 user 消息是整段模式指令
/// （`buildMessage` 拼在正文前，剥完常为空串），首条 skill-prompt 才带真实提问；
/// 普通会话相反。谁先出现就用谁。
fn fallback_title_from_head(text: &str) -> String {
    for line in text.lines() {
        let Ok(entry) = serde_json::from_str::<FirstUserLine>(line) else {
            continue;
        };
        if entry.kind == "message" {
            let Some(message) = entry.message else {
                continue;
            };
            if message.role != "user" {
                continue;
            }
            let title = first_user_title(&message_text(&message.content));
            if !title.is_empty() {
                return title;
            }
            continue;
        }
        // `/skill:<名> <参数>`：omp 记成 custom_message 条目（不是 role:"user"
        // 消息），正文是整段 SKILL.md，真正的提问在 details 里。不认它的会话
        // （CLI / 自动化测试发的 slash 请求）标题槽永远空着。
        if let Some(title) = skill_prompt_title(&entry) {
            return first_user_title(&title);
        }
    }
    String::new()
}

/// skill-prompt 条目 → 标题输入文本；不是用户发起的技能请求时返回 None。
///
/// 判据与前端 `skillPromptText`（`src/services/omp/transcript.ts`）同口径，
/// 标题文案也与之一致（`/skill:<名> <参数>`，即 omp TUI 的
/// `titleTextFromSkillPrompt`）——三处（侧栏、回收站、会话树）同源才不会漂移。
/// 改这里时同步前端。
///
/// 自动加载的技能（autoloadSkills）同为 skill-prompt，但 display:false 且
/// attribution 缺省，属于上下文注入，不当标题。
fn skill_prompt_title(entry: &FirstUserLine) -> Option<String> {
    if entry.custom_type.as_deref() != Some("skill-prompt") {
        return None;
    }
    let details = entry.details.as_ref()?;
    let prompt = details.prompt.trim();
    if entry.attribution.as_deref() != Some("user") {
        // 兜底：omp 未写 attribution 时，只有「可见 + 带用户参数/prompt」才认定
        if entry.attribution.is_some() || entry.display == Some(false) || prompt.is_empty() {
            return None;
        }
    }
    Some(prompt.to_string()).filter(|text| !text.is_empty())
}

/// 一条 jsonl 行里我们只关心「是不是首条 user 消息 / skill-prompt」。
#[derive(Deserialize)]
struct FirstUserLine {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    message: Option<FirstUserMessage>,
    /// skill-prompt 条目的类型标记（其余 custom 条目不认）。
    #[serde(default, rename = "customType")]
    custom_type: Option<String>,
    /// omp 写的归属：`user` = 用户发起的 `/skill:` 请求；缺省 = 上下文注入。
    #[serde(default)]
    attribution: Option<String>,
    /// 注入类（autoloadSkills）为 false；缺失不当 false 处理。
    #[serde(default)]
    display: Option<bool>,
    #[serde(default)]
    details: Option<SkillPromptDetails>,
}

#[derive(Deserialize)]
struct SkillPromptDetails {
    /// omp 已拼好的标题输入：`/skill:<名> <参数>`（无参数时只有 `/skill:<名>`）。
    #[serde(default)]
    prompt: String,
}

#[derive(Deserialize)]
struct FirstUserMessage {
    #[serde(default)]
    role: String,
    /// omp 的 content 形态：`"纯文本"` 或 `[{"type":"text","text":"…"}]`
    #[serde(default)]
    content: Option<serde_json::Value>,
}

/// 从 content 里抽出纯文本（图片等非 text 部件不参与）。
pub(crate) fn message_text(content: &Option<serde_json::Value>) -> String {
    let Some(value) = content else {
        return String::new();
    };
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    let Some(parts) = value.as_array() else {
        return String::new();
    };
    parts
        .iter()
        .filter_map(|part| part.get("text").and_then(|text| text.as_str()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 兜底标题字数上限。
///
/// 与自动命名的 `AUTO_TITLE_LENGTH`（20）同值：两侧是同一个「标题该多长」的
/// 判断，只在前端常量里留一份会漂移。改这里时同步 `session-namer.ts`。
const FALLBACK_TITLE_CHARS: usize = 20;

/// 常规扫描的头窗口：标题槽 + 会话头 + 首条 user 消息都在前 64KiB。
const META_HEAD_BYTES: u64 = 64 * 1024;

/// 兜底重试的放大窗口：skill-prompt 行把整段 SKILL.md 写进 `content`，
/// `details.prompt`（标题来源）排在其后，实测最长一行 81KB（用户把整张建表
/// SQL 贴进参数）。取 256KiB 与 [`MODEL_BAND`] 同量级，不引入新 IO 档位。
const FALLBACK_HEAD_BYTES: u64 = 256 * 1024;

/// 正文 → 单行短标题：剥掉注入前缀、折叠空白、按字符截断。
fn first_user_title(raw: &str) -> String {
    let text = strip_mode_directives(raw.trim());
    // 附件标签在用户正文最前面（omp 拖文件时自己加的行），剥掉才轮到问题本身
    let text = strip_file_tags(text).unwrap_or(text);
    // 折叠所有连续空白（含换行）成单空格，再按字符截断
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(FALLBACK_TITLE_CHARS).collect()
}

/// 剥掉开头的对话模式指令段。
///
/// 指令由 `buildMessage` 以 `\n\n` 拼在用户正文前，可连续多段：档位指令
/// （`【完全访问】以下为对话模式设定，静默生效：…`）、智能计划附录
/// （`【智能计划】以下对话设定静默生效，…`）、模式恢复（`【模式恢复】此前的
/// 特殊模式设定已解除，静默生效、无需回应：…`）。
///
/// 注意**不能只剥 `【…】` 括号块**：指令正文跟在右括号后面继续写
/// （`【完全访问】以下为对话模式设定，静默生效：无需逐步征求确认…`），
/// 只剥括号会剩下一整段系统提示词当标题。
///
/// 判据是**形态**而非措辞：整段以 `【` 或 `[` 开头（指令词条的标记形），且
/// 该段以「指令标记 + 冒号」收尾（词条本体把说明写在冒号后，正文里极少出现）。
/// 走形态是因为指令词条有 zh / en 两套文案——只认 `静默生效` 会让英文会话
/// 的标题变成 `[Full access] The following conversation-mode…`（实测本机
/// 21 个英文会话）。用户正文极少以方括号开头；引用了指令措辞的正文更不会，
/// 判据不匹配 `「静默生效」` 这种夹在句中的引号形态。
pub(crate) fn strip_mode_directives(text: &str) -> &str {
    let mut rest = text.trim_start();
    while let Some(end) = rest.find("\n\n") {
        let (paragraph, tail) = rest.split_at(end);
        if is_directive_paragraph(paragraph) {
            rest = tail["\n\n".len()..].trim_start();
        } else {
            break;
        }
    }
    // 只剩一段且它自己就是指令（用户消息只有指令、没有正文）时上面循环不触发
    if !rest.contains("\n\n") && is_directive_paragraph(rest) {
        return "";
    }
    rest
}

/// 指令段的形态判定：方括号标记开头 + 段内冒号（全/半角）。
///
/// 与 `stripModeDirective`（前端）同一职责，但前端从 i18n 词条派生标记，
/// Rust 读不到 TS 模块——只能取形态交集。形态上宁紧勿松：正文里的方括号
/// 常见（`[TODO]`、`[1]`），多要求一个冒号才剥，宁可漏剥也不吃掉用户正文。
fn is_directive_paragraph(paragraph: &str) -> bool {
    if !(paragraph.starts_with('【') || paragraph.starts_with('[')) {
        return false;
    }
    paragraph.contains('：') || paragraph.contains(':')
}

/// 剥掉行首的 `<file name="…"></file>` 标签（可连续多个）。
pub(crate) fn strip_file_tags(text: &str) -> Option<&str> {
    let mut rest = text.trim_start();
    let mut stripped = false;
    while let Some(body) = rest.strip_prefix("<file") {
        let Some(end) = body.find("</file>") else {
            break;
        };
        rest = body[end + "</file>".len()..].trim_start();
        stripped = true;
    }
    stripped.then_some(rest)
}

/// 读文件头 [`META_HEAD_BYTES`]，解析标题槽 + 会话头两行。
///
/// 标题槽为空且 64KiB 内兜底失败时，按需再放大到 [`FALLBACK_HEAD_BYTES`]
/// 重试一次：skill-prompt 行把整段 SKILL.md 写进 `content`，用户再把长参数
/// （实测整张建表 SQL）贴进取证，该行可达 81KB——标题信息 `details.prompt`
/// 排在 `content` 之后，64KiB 窗口里根本不出现。只有兜底失败的会话才付这个
/// IO（320 文件中实测仅 1 条），不拖慢常规扫描。
fn read_session_meta(path: &PathBuf, modified: f64, size: u64) -> Option<SessionMeta> {
    let mut file = File::open(path).ok()?;
    let mut head = Vec::new();
    // take+read_to_end：只取前 64KiB（不能预填充零 buffer，否则 read_to_end 追加到尾部后截断会丢掉真实内容）
    (&file).take(META_HEAD_BYTES).read_to_end(&mut head).ok()?;
    let text = String::from_utf8_lossy(&head);

    let mut title = String::new();
    let mut header: Option<SessionHeader> = None;
    for line in text.lines() {
        if let Ok(slot) = serde_json::from_str::<TitleSlot>(line) {
            if slot.kind == "title" && !slot.title.is_empty() {
                title = slot.title;
                continue;
            }
        }
        if let Ok(parsed) = serde_json::from_str::<SessionHeader>(line) {
            if parsed.kind == "session" {
                header = Some(parsed);
                break;
            }
        }
    }
    let header = header?;
    // 标题槽为空：用正文前 20 字兜底（omp 在 rpc 模式下不生成标题，
    // 且只有从输入栏发消息的会话才会被自动命名）
    if title.is_empty() {
        title = fallback_title_from_head(&text);
    }
    // 64KiB 内没兜到（超长 skill-prompt 行）：放大窗口再试一次
    if title.is_empty() && size > META_HEAD_BYTES {
        use std::io::Seek as _;
        let mut wide = Vec::new();
        // 从头读：第一次 take 已把光标推到 64KiB 处，不 seek 的话这次读的是
        // [64KiB, 320KiB)，超长 skill-prompt 行的开头正好被跳过
        file.seek(std::io::SeekFrom::Start(0)).ok()?;
        (&file)
            .take(FALLBACK_HEAD_BYTES)
            .read_to_end(&mut wide)
            .ok()?;
        title = fallback_title_from_head(&String::from_utf8_lossy(&wide));
    }
    let file_name = path.file_name()?.to_string_lossy().to_string();
    let timestamp = if header.timestamp.is_empty() {
        file_name.split('_').next().unwrap_or_default().to_string()
    } else {
        header.timestamp
    };

    Some(SessionMeta {
        id: header.id,
        title,
        cwd: header.cwd,
        file: path.to_string_lossy().to_string(),
        timestamp,
        modified,
        size,
        model: read_last_model_change(path, size),
        parent_session: header.parent_session,
        owned: false,
        lean: false,
    })
}

/* ---------- 会话索引缓存 ---------- */

/// v2：会话头解析改为严格匹配 type 字段（v1 缓存可能把 model_change 事件行
/// 的 8 位 id 存成会话 id，resume 必然 Session not found），整代丢弃重建。
// v3：SessionMeta 增加 model 字段。老缓存没有它，只能靠重新扫目录补齐。
// v4：标题槽为空的会话改为用正文前 20 字兜底（见 read_session_meta）。
//     老缓存里那些条目的 title 是空串，必须整代丢弃重新扫，否则侧栏
//     在缓存刷新前一直显示「未命名会话 + 日期」。
// v5：兜底新增 skill-prompt 来源（`/skill:<名> <参数>` 触发的会话，见
//     fallback_title_from_head）。v4 缓存里这些条目的 title 仍是空串，
//     同样必须整代丢弃重建。
// v6：`read_last_model_change` 改为「头部 64KiB 优先 + 尾部 256KiB 兜底」。
//     v5 只读尾部窗口，本机 302/429 个文件的 `model` 是空串（模型记录全在
//     头部、文件远超 256KiB），前端拿不到记录模型 → `--resume` 走引擎 restore
//     路径抛 `Could not restore model`，打开历史会话启动即退。v5 缓存里这些
//     条目的 model 同样是空串，必须整代丢弃重建。
// v7：`read_last_model_change` 改为「尾部 256KiB 分段向前扫、命中即停，触顶才
//     回落头部」。v6 的头部优先把启动时那条旧值当成最后使用（本机 84/283 不符，
//     29.7%），前端据此显式下发 `--model`，覆盖 omp 自己还原的真值——表现为
//     「上次用 step，重开却变成 wu-gateway」。v6 缓存里这些条目的 model 同样
//     是旧值，必须整代丢弃重建，否则修复对已装机用户不生效。
const CACHE_VERSION: u32 = 7;

#[derive(Serialize, Deserialize, Default)]
struct SessionCache {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    updated_at: f64,
    #[serde(default)]
    sessions: Vec<SessionMeta>,
}

fn now_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

/// 缓存落点：与会话数据同盘的 `~/.omp/agent/.ompdesktop/sessions-index.json`
/// （不依赖应用配置目录解析，跨平台一致且可预期）
fn cache_path() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(
        home.join(".omp")
            .join("agent")
            .join(".ompdesktop")
            .join("sessions-index.json"),
    )
}

fn read_cache() -> Option<SessionCache> {
    let path = cache_path()?;
    let text = fs::read_to_string(&path).ok()?;
    let cache: SessionCache = serde_json::from_str(&text).ok()?;
    if cache.version != CACHE_VERSION {
        return None;
    }
    Some(cache)
}

fn write_cache(sessions: &[SessionMeta]) {
    let Some(path) = cache_path() else {
        return;
    };
    // 缓存写失败不影响本次结果：下次冷启动退化为全量扫描
    // `owned` 是运行期标记：写进缓存会把某一刻的白名单固定下来，读回后由
    // desktop_sessions::annotate 重算，所以落盘前统一清零。
    let sanitized: Vec<SessionMeta> = sessions
        .iter()
        .cloned()
        .map(|mut session| {
            session.owned = false;
            session.lean = false;
            session
        })
        .collect();
    let cache = SessionCache {
        version: CACHE_VERSION,
        updated_at: now_secs(),
        sessions: sanitized,
    };
    let Ok(text) = serde_json::to_string(&cache) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    // 缓存写失败不影响本次结果：下次冷启动退化为全量扫描
    let _ = fs::write(&path, text);
}

/* ---------- 精简会话标记 ---------- */

const LEAN_STORE_VERSION: u32 = 1;
static LEAN_STORE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Serialize, Deserialize, Default)]
struct LeanStore {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    ids: Vec<String>,
}

/// 复制会话时继承精简标记：读表与写表在同一把锁内，避免与删/改标记的写交错。
/// 源未标记返回 `Ok(false)`，不触碰磁盘。
fn copy_lean_mark(source: &str, target: &str) -> Result<bool, String> {
    if source.is_empty() || target.is_empty() {
        return Ok(false);
    }
    let path = lean_store_path().ok_or("无法定位用户主目录")?;
    let _guard = lock(&LEAN_STORE_LOCK);
    let mut set = read_lean_ids_at(&path);
    if !set.contains(source) {
        return Ok(false);
    }
    if set.insert(target.to_string()) {
        write_lean_ids_at(&path, &set)?;
    }
    Ok(true)
}

/// 标记表落点：`~/.omp/agent/.ompdesktop/session-lean.json`（与会话数据同盘）。
fn lean_store_path() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(
        home.join(".omp")
            .join("agent")
            .join(".ompdesktop")
            .join("session-lean.json"),
    )
}

fn read_lean_ids_at(path: &Path) -> HashSet<String> {
    let Ok(text) = fs::read_to_string(path) else {
        return HashSet::new();
    };
    match serde_json::from_str::<LeanStore>(&text) {
        Ok(store) => store
            .ids
            .into_iter()
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .collect(),
        Err(error) => {
            log::warn!(
                "精简会话标记解析失败，按无标记处理：{}：{error}",
                path.display()
            );
            HashSet::new()
        }
    }
}

fn read_lean_ids() -> HashSet<String> {
    lean_store_path()
        .map(|path| read_lean_ids_at(&path))
        .unwrap_or_default()
}

fn write_lean_ids_at(path: &Path, ids: &HashSet<String>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建精简会话标记目录失败：{e}"))?;
    }
    let mut sorted: Vec<String> = ids.iter().cloned().collect();
    sorted.sort();
    let store = LeanStore {
        version: LEAN_STORE_VERSION,
        ids: sorted,
    };
    let text = serde_json::to_string_pretty(&store)
        .map_err(|e| format!("序列化精简会话标记失败：{e}"))?;
    crate::file_storage::atomic_write(path, text.as_bytes())
}

fn set_lean_ids_at(path: &Path, ids: Vec<String>, lean: bool) -> Result<(), String> {
    let mut set = read_lean_ids_at(path);
    for raw in ids {
        let id = raw.trim();
        if id.is_empty() {
            continue;
        }
        if lean {
            set.insert(id.to_string());
        } else {
            set.remove(id);
        }
    }
    write_lean_ids_at(path, &set)
}

fn set_lean_ids(ids: Vec<String>, lean: bool) -> Result<(), String> {
    let path = lean_store_path().ok_or("无法定位用户主目录")?;
    let _guard = lock(&LEAN_STORE_LOCK);
    set_lean_ids_at(&path, ids, lean)
}

fn annotate_lean_with(sessions: &mut [SessionMeta], ids: &HashSet<String>) {
    for session in sessions {
        session.lean = ids.contains(&session.id);
    }
}

fn annotate_lean(sessions: &mut [SessionMeta]) {
    let ids = read_lean_ids();
    annotate_lean_with(sessions, &ids);
}

/// 运行期读总表：前端会话创建/恢复前按 resumeId 查精简标记。
#[tauri::command]
pub async fn session_lean_list() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut ids: Vec<String> = read_lean_ids().into_iter().collect();
        ids.sort();
        Ok(ids)
    })
    .await
    .map_err(|e| format!("精简会话标记读取任务失败：{e}"))?
}

/// 增删会话级精简标记（桌面侧独立文件，不写 omp 会话 JSONL）。
#[tauri::command]
pub async fn session_lean_set(ids: Vec<String>, lean: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_lean_ids(ids, lean))
        .await
        .map_err(|e| format!("精简会话标记写入任务失败：{e}"))?
}

/// 增量合并：mtime 与 size 都未变的文件直接复用缓存条目，其余重新解析。
/// 返回合并后的列表，并保持 `files` 的既有顺序（已按 mtime 倒序）。
fn merge_with_cache(
    files: &[(f64, u64, PathBuf)],
    cached: &mut HashMap<String, SessionMeta>,
) -> Vec<SessionMeta> {
    let mut sessions = Vec::with_capacity(files.len());
    for (modified, size, path) in files {
        let key = path.to_string_lossy().to_string();
        if let Some(hit) = cached.remove(&key) {
            if (hit.modified - modified).abs() < 0.001 && hit.size == *size {
                sessions.push(hit);
                continue;
            }
        }
        if let Some(meta) = read_session_meta(path, *modified, *size) {
            sessions.push(meta);
        }
    }
    sessions
}

/// 列表唯一过滤入口：剔除子智能体会话。
///
/// 读缓存与全量扫描两条路径都走它，避免将来某条路径漏过滤又冒出「列表里
/// 混进子代理会话」的老问题（这类回归最难被肉眼发现）。
fn retain_visible(sessions: &mut Vec<SessionMeta>) {
    sessions.retain(|session| !session.is_subagent());
}

/// 会话家族根：沿 `parentSession` 一路回溯到没有父亲的会话 id。
///
/// omp 的 `--resume` 会 fork 出一个新文件（新 id、`parentSession` 指向被恢复的
/// 会话），所以「打开一次历史会话」就在盘上多一个同内容副本；桌面端重启 /
/// 切会话反复触发同一会话时，副本数量随打开次数线性增长——侧栏表现为
/// 「同一个会话出现好几次」。
///
/// 只解析 id 型 parentSession：路径型（omp 原生子代理转录）已被
/// [`retain_visible`] 剔除，不会走到这里。
///
/// **确定性要求**：同一家族的任意成员必须得到同一个根，否则折叠与副本清单
/// （都按根分组）会把同一家族拆成两组，折叠漏项、回收站也就漏报。
/// 因此走查上限只用于防御异常数据（成环 / 超长链），截断点必须与入口无关：
/// 命中已访问节点（成环）时取该环上**字典序最小**的 id 作为根，任何入口都收敛到同一值。
fn family_root_of(
    id: &str,
    parents: &HashMap<String, String>,
    memo: &mut HashMap<String, String>,
) -> String {
    if let Some(hit) = memo.get(id) {
        return hit.clone();
    }
    let mut chain: Vec<String> = vec![id.to_string()];
    let mut cursor = id.to_string();
    let root;
    loop {
        let Some(parent) = parents.get(&cursor) else {
            // 到头了：最后一个就是根（普通链的必然出口）
            root = chain.pop().unwrap_or_else(|| id.to_string());
            break;
        };
        if chain.iter().any(|seen| seen == parent) {
            // 成环（异常数据）：环上没有唯一「根」，取字典序最小者，
            // 保证从环上任何节点进入都得到同一个值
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

/// 同一会话家族只保留最新的一条。
///
/// 家族 = 通过 `parentSession` 串起来的全部副本（根 + 各级 fork）。判据是
/// **内容同源**而不是标题相同：fork 出来的副本把父会话整段历史复制过去，
/// 标题槽原样继承，两个真正不同的会话也可能标题撞车。
///
/// 保留 `modified` 最大的那条（用户最近动过的那条）；并列时取列表里靠前的
/// （调用方已按 mtime 倒序，稳定）。被折叠的条目只是不在列表里显示，文件本身
/// 不动——用户仍可在回收站 / 目录里找到它们。
fn collapse_family_duplicates(sessions: &mut Vec<SessionMeta>) {
    if sessions.len() < 2 {
        return;
    }
    let parents: HashMap<String, String> = sessions
        .iter()
        .filter(|session| !session.parent_session.is_empty())
        .map(|session| (session.id.clone(), session.parent_session.clone()))
        .collect();
    if parents.is_empty() {
        return;
    }

    let mut memo: HashMap<String, String> = HashMap::new();
    // 按 mtime 倒序扫（调用方保证）：每个家族第一条即为该家族最新条目。
    // winners 只用来判「这个家族的保留位是否已被占」，值没有意义——用 HashSet
    // 比 HashMap<_, usize> 更贴近语义（占位即可，不需要记录下标）
    let mut winners: HashSet<String> = HashSet::new();
    let mut keep = vec![true; sessions.len()];
    for (index, session) in sessions.iter().enumerate() {
        let root = family_root_of(&session.id, &parents, &mut memo);
        if !winners.insert(root) {
            keep[index] = false;
        }
    }
    // retain 按顺序访问，与 keep 的下标一一对应
    let mut index = 0;
    sessions.retain(|_| {
        let keep_it = keep[index];
        index += 1;
        keep_it
    });
}

fn list_jsonl_files(dir: ReadDir, out: &mut Vec<(f64, u64, PathBuf)>) {
    for entry in dir.flatten() {
        let path = entry.path();
        if path.is_dir() {
            continue;
        }
        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            continue;
        }
        let mut modified = 0.0f64;
        let mut size = 0u64;
        if let Ok(meta) = entry.metadata() {
            // 一次 stat 同时拿 mtime 与大小：此前调两次 metadata()，每个会话文件多一次系统调用
            size = meta.len();
            modified = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs_f64())
                .unwrap_or(0.0);
        }
        out.push((modified, size, path));
    }
}

/// 列出会话（实现体，同步阻塞 IO）。
/// `refresh = false` 时只读缓存（首屏直出），
/// `refresh = true` 时做一次增量扫描并回写缓存。
fn list_sessions_impl(cap: usize, refresh: bool) -> Result<Vec<SessionMeta>, String> {
    // 命中缓存即返回：冷启动不再等待全量扫描
    if !refresh {
        if let Some(cache) = read_cache() {
            let mut sessions = cache.sessions;
            // 旧缓存可能残留子智能体会话条目：读缓存路径同样要过滤
            retain_visible(&mut sessions);
            // 缓存由旧版本写入时可能带 fork 副本，两条路径口径必须一致
            collapse_family_duplicates(&mut sessions);
            sessions.truncate(cap);
            // 白名单运行期会变（新会话记账），缓存里不带该标记，每次返回前重算
            crate::desktop_sessions::annotate(&mut sessions);
            annotate_lean(&mut sessions);
            return Ok(sessions);
        }
    }

    let root = agent_sessions_dir().ok_or("无法定位用户主目录")?;
    if !root.is_dir() {
        return Ok(Vec::new());
    }

    let mut files: Vec<(f64, u64, PathBuf)> = Vec::new();
    let entries = fs::read_dir(&root).map_err(|e| format!("读取会话目录失败：{e}"))?;
    for bucket in entries.flatten() {
        if bucket.path().is_dir() {
            if let Ok(bucket_entries) = fs::read_dir(bucket.path()) {
                list_jsonl_files(bucket_entries, &mut files);
            }
        }
    }
    files.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    // 排序后先截断：超出上限的旧文件连头部都不读（原实现读完 800 个再丢 500 个）
    files.truncate(cap);

    let mut cached_map: HashMap<String, SessionMeta> = read_cache()
        .map(|cache| {
            cache
                .sessions
                .into_iter()
                .map(|session| (session.file.clone(), session))
                .collect()
        })
        .unwrap_or_default();

    let mut sessions = merge_with_cache(&files, &mut cached_map);
    // 子智能体会话不进项目会话列表（缓存只存可见条目，下次冷启动不必重复过滤）
    retain_visible(&mut sessions);
    // resume 产生的 fork 副本折叠成一条：否则每打开一次历史会话，侧栏就多一行同内容会话
    collapse_family_duplicates(&mut sessions);
    sessions.truncate(cap);
    // 缓存写入前不带 owned（见 write_cache），返回给前端的这一份才标注
    write_cache(&sessions);
    crate::desktop_sessions::annotate(&mut sessions);
    annotate_lean(&mut sessions);
    Ok(sessions)
}

/// 首次建立「只显示桌面端会话」基线时的全量扫描（不过滤 owned）。
pub(crate) fn list_for_bootstrap(cap: usize) -> Result<Vec<SessionMeta>, String> {
    list_sessions_impl(cap, true)
}

/// 从已过滤的会话清单算出被折叠的副本（[`collapse_family_duplicates`] 的补集）。
///
/// 与折叠共用同一套判据（家族根 + 列表顺序），因此「留下的 + 被报告的 = 输入集合」恒成立。
/// 调用方需保证 `sessions` 已按 mtime 倒序、且已过 [`retain_visible`]。
fn report_session_duplicates(sessions: &[SessionMeta]) -> Vec<SessionDuplicate> {
    let parents: HashMap<String, String> = sessions
        .iter()
        .filter(|session| !session.parent_session.is_empty())
        .map(|session| (session.id.clone(), session.parent_session.clone()))
        .collect();
    if parents.is_empty() {
        return Vec::new();
    }

    let mut duplicates = Vec::new();
    let mut memo: HashMap<String, String> = HashMap::new();
    // 每个家族的保留条目 = 列表里该族第一条（与折叠同口径）
    let mut winners: HashMap<String, SessionMeta> = HashMap::new();
    for session in sessions {
        let root = family_root_of(&session.id, &parents, &mut memo);
        match winners.get(&root) {
            Some(winner) => duplicates.push(SessionDuplicate {
                session: session.clone(),
                kept_file: winner.file.clone(),
                kept_id: winner.id.clone(),
            }),
            None => {
                winners.insert(root, session.clone());
            }
        }
    }
    duplicates
}

/// 被 [`collapse_family_duplicates`] 折叠掉的会话副本（回收站「重复副本」分区用）。
///
/// 侧栏折叠只是**不展示**这些文件，它们仍各占几 MB 磁盘、且用户看不到它们存在。
/// 这个函数把「同一会话的第 2..n 个副本」显式算出来，让用户确认后批量删除。
///
/// 与列表同口径：只扫桶根一层、同样过子代理过滤；不做缓存合并——副本清单的价值就在
/// 「此刻的真实情况」，复用缓存条目反而可能漏掉新产生的副本关系。
fn list_session_duplicates_impl(cap: usize) -> Result<Vec<SessionDuplicate>, String> {
    let root = agent_sessions_dir().ok_or("无法定位用户主目录")?;
    if !root.is_dir() {
        return Ok(Vec::new());
    }

    let mut files: Vec<(f64, u64, PathBuf)> = Vec::new();
    let entries = fs::read_dir(&root).map_err(|e| format!("读取会话目录失败：{e}"))?;
    for bucket in entries.flatten() {
        if bucket.path().is_dir() {
            if let Ok(bucket_entries) = fs::read_dir(bucket.path()) {
                list_jsonl_files(bucket_entries, &mut files);
            }
        }
    }
    files.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    files.truncate(cap);

    let mut sessions: Vec<SessionMeta> = files
        .iter()
        .filter_map(|(modified, size, path)| read_session_meta(path, *modified, *size))
        .collect();
    retain_visible(&mut sessions);
    Ok(report_session_duplicates(&sessions))
}

/// 会话目录名形态：`<ISO时间戳>_<uuid>`（时间戳里的冒号换成 `-`，末段再补 `Z`）。
///
/// 与 `<bucket>/` 根下的会话文件名同构：递归清空目录时先过这道校验，
/// 避免「空目录即删」误伤同级的其他子目录。
fn is_session_dir_name(dir: &Path) -> bool {
    let Some(name) = dir.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some((stamp, id)) = name.split_once('_') else {
        return false;
    };
    // 时间戳：`2026-10-18T07-30-41-966Z`（19 个 ASCII 字符）
    stamp.len() >= 19
        && stamp.is_ascii()
        && stamp.starts_with("20")
        && stamp.as_bytes()[4] == b'-'
        && stamp.as_bytes()[7] == b'-'
        && stamp.as_bytes()[10] == b'T'
        && stamp.ends_with('Z')
        // 会话 id：UUID v4（36 个字符）
        && id.len() >= 32
        && id.is_ascii()
        && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

/// 会话扫描是重 IO（目录遍历 + 每文件读 64KiB 头）：同步命令跑在主线程会冻结 UI，
/// 异步命令 + spawn_blocking 挪到线程池，启动时窗口立即可交互。
#[tauri::command]
pub async fn list_sessions(
    limit: Option<usize>,
    refresh: Option<bool>,
) -> Result<Vec<SessionMeta>, String> {
    let cap = limit.unwrap_or(300).min(1000);
    tauri::async_runtime::spawn_blocking(move || list_sessions_impl(cap, refresh.unwrap_or(false)))
        .await
        .map_err(|e| format!("会话扫描任务失败：{e}"))?
}

/// 列出被折叠的会话副本（回收站「重复副本」分区）。
/// 同样走 spawn_blocking，理由同 [`list_sessions`]。
#[tauri::command]
pub async fn list_session_duplicates(
    limit: Option<usize>,
) -> Result<Vec<SessionDuplicate>, String> {
    let cap = limit.unwrap_or(500).min(2000);
    tauri::async_runtime::spawn_blocking(move || list_session_duplicates_impl(cap))
        .await
        .map_err(|e| format!("会话副本扫描任务失败：{e}"))?
}

/// 运行期记账：把桌面端此刻持有（RPC 报出的 sessionFile）的会话写入白名单。
#[tauri::command]
pub async fn mark_desktop_session(
    files: Vec<String>,
) -> Result<crate::desktop_sessions::DesktopSessionsState, String> {
    tauri::async_runtime::spawn_blocking(move || crate::desktop_sessions::mark(&files))
        .await
        .map_err(|e| format!("会话白名单写入任务失败：{e}"))?
}

/// 白名单状态（设置页展示基线时间与纳管条数）。
#[tauri::command]
pub async fn desktop_sessions_state(
) -> Result<crate::desktop_sessions::DesktopSessionsState, String> {
    tauri::async_runtime::spawn_blocking(crate::desktop_sessions::state)
        .await
        .map_err(|e| format!("会话白名单读取任务失败：{e}"))
}

/// 建立「只显示桌面端会话」的基线；已建立且版本一致时幂等返回。
///
/// 首次启用（或白名单版本升级）时把当前可见会话全部纳管为历史；之后只靠
/// 运行期 [`mark_desktop_session`] 追加，见 `desktop_sessions` 模块头注释。
#[tauri::command]
pub async fn enable_desktop_only(
    running: Option<Vec<String>>,
) -> Result<crate::desktop_sessions::DesktopSessionsState, String> {
    // 基线扫描要遍历全部会话文件：放阻塞线程里，不在 async 运行时上同步读盘。
    let running = running.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        // 幂等路径只读一次白名单；只有真正重建时才扫会话目录。
        let sessions = if crate::desktop_sessions::needs_rebuild() {
            list_for_bootstrap(1000)?
        } else {
            Vec::new()
        };
        crate::desktop_sessions::enable(&sessions, &running)
    })
    .await
    .map_err(|e| format!("会话基线任务失败：{e}"))?
}

/// 回收站「彻底删除」：只允许删除 agent sessions 目录内的 .jsonl 文件。
/// 返回「已确保不存在」的条数；路径非法（目录外 / 非 jsonl）跳过。
/// 逐文件 canonicalize/remove_file 加索引缓存全量读写都是磁盘 IO：
/// 与 list_sessions 同口径走 spawn_blocking。
///
/// 语义是**幂等**：目标文件本就不在（omp 自己 gc 过 / 用户手动删过 / 索引重建后
/// 条目被淘汰）同样计入返回数。调用方（回收站到期清理、彻底删除）拿它与「请求数」
/// 比对来判断有没有真失败——把「已经没了」算成失败会让每次启动都重放同一批
/// 失效路径、归档记录永不收敛（实测连续 5 天 0/14 → 0/18）。
fn delete_sessions_at(root: &Path, files: &[String]) -> usize {
    let mut deleted = 0usize;
    for file in files {
        let path = PathBuf::from(file);
        if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(canonical) = path.canonicalize() else {
            // 文件已不存在：目标状态已达成，不是失败
            deleted += 1;
            continue;
        };
        if !canonical.starts_with(root) {
            continue;
        }
        if fs::remove_file(&canonical).is_ok() {
            deleted += 1;
        } else {
            log::warn!("会话文件删除失败：{}", canonical.display());
        }
    }

    // 同步清理索引缓存，避免下一屏又扫到已删除的会话
    if deleted > 0 {
        log::info!("彻底删除会话文件 {deleted} 个（请求 {} 个）", files.len());
        if let Some(cache) = read_cache() {
            let removed: Vec<String> = files.iter().map(|file| file.replace('\\', "/")).collect();
            let kept: Vec<SessionMeta> = cache
                .sessions
                .into_iter()
                .filter(|session| !removed.contains(&session.file.replace('\\', "/")))
                .collect();
            write_cache(&kept);
        }
    }

    deleted
}

fn delete_sessions_impl(files: Vec<String>) -> Result<usize, String> {
    let root = agent_sessions_dir()
        .ok_or("无法定位用户主目录")?
        .canonicalize()
        .map_err(|e| format!("定位会话目录失败：{e}"))?;
    // 删除前解析会话 id（缓存优先，缺失时读文件头）；删除成功后同步清掉精简标记。
    // 必须在目录边界校验之后：请求来自前端，先按任意路径 open 就成了越界读侧信道。
    let in_root = |file: &str| -> bool {
        PathBuf::from(file)
            .canonicalize()
            .map(|path| path.starts_with(&root))
            .unwrap_or(false)
    };
    let mut tagged: Vec<(String, String)> = Vec::new();
    if let Some(cache) = read_cache() {
        for session in &cache.sessions {
            let normalized = session.file.replace('\\', "/");
            if files
                .iter()
                .any(|file| file.replace('\\', "/") == normalized)
                && !tagged.iter().any(|(id, _)| id == &session.id)
            {
                tagged.push((session.id.clone(), session.file.clone()));
            }
        }
    }
    for file in files.iter().filter(|file| in_root(file)) {
        if let Some(meta) = read_session_meta(&PathBuf::from(file), 0.0, 0) {
            if !meta.id.is_empty() && !tagged.iter().any(|(id, _)| id == &meta.id) {
                tagged.push((meta.id, file.clone()));
            }
        }
    }
    let deleted = delete_sessions_at(&root, &files);
    // 只清真正消失的会话：删除失败的文件仍在盘上，恢复时仍应保持精简标记
    let removed: Vec<String> = tagged
        .into_iter()
        .filter(|(_, file)| !Path::new(file).exists())
        .map(|(id, _)| id)
        .collect();
    if !removed.is_empty() {
        if let Err(error) = set_lean_ids(removed, false) {
            log::warn!("清理被删会话的精简标记失败：{error}");
        }
    }
    Ok(deleted)
}

#[tauri::command]
pub async fn delete_sessions(files: Vec<String>) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || delete_sessions_impl(files))
        .await
        .map_err(|e| format!("会话删除任务失败：{e}"))?
}

/* ---------- 会话复制 ---------- */

/// 会话 id：UUID v7（48 位毫秒时间戳 + 随机），与 omp 的 `mintSessionId()`
/// （`Bun.randomUUIDv7()`）同形。id 会被 omp 当作**租约文件名**与前缀匹配键，
/// 形态不同就会落到另一套租约上，所以这里照抄它的位布局。
fn new_session_id() -> String {
    use rand::Rng;
    let millis = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0);
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes[..6].copy_from_slice(&millis.to_be_bytes()[2..]);
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// 会话头时间戳：与 omp 的 `new Date().toISOString()` 同形（毫秒 + `Z`）。
/// 文件名前缀由它派生（`:` 与 `.` 换成 `-`），两边必须是同一条时间。
fn now_iso_millis() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// 会话文件对应的产物目录：文件名去掉 `.jsonl` 的兄弟目录（omp `artifactsDirectoryFor`）。
fn artifacts_dir_for(path: &Path) -> PathBuf {
    path.with_extension("")
}

/// 递归复制目录。产物目录里可能有子目录（工具输出按类型分目录）。
fn copy_dir_all(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_all(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// 复制会话文件（实现体，同步阻塞 IO）。`root` 是会话根目录，由调用方校验来源合法。
///
/// 复制出来的是**独立副本**而不是 fork：
/// - 不写 `parentSession`：写了就会被侧栏的家族折叠收成一条，两条会话只剩一条可见；
/// - 不写 `providerPromptCacheKey` / `taskPromptCacheKey`：两条会话随后各自分叉，
///   共用同一份 provider 缓存身份有串味风险（omp 自己的 fork 才做这种继承）；
/// - 标题槽（第 1 行，定宽 256 字节）逐字节保留：omp 就地改标题依赖这个定宽，
///   重排标题槽长度会让它后续改写时切坏正文；
/// - 产物目录一并复制：副本里的 `artifact://` 引用按自己的兄弟目录解析。
fn copy_session_at(root: &Path, file: &str) -> Result<SessionMeta, String> {
    let path = PathBuf::from(file);
    if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
        return Err("只能复制 .jsonl 会话文件".into());
    }
    let source = path
        .canonicalize()
        .map_err(|e| format!("会话文件不可读：{e}"))?;
    if !source.starts_with(root) {
        return Err("会话文件不在会话目录内".into());
    }

    let bytes = fs::read(&source).map_err(|e| format!("读取会话文件失败：{e}"))?;
    // 正在跑的会话末尾可能是半行（omp 正在 append）：只复制到最后一个完整行
    let end = bytes
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .ok_or("会话文件为空")?;
    let text = std::str::from_utf8(&bytes[..end]).map_err(|_| "会话文件不是 UTF-8 文本")?;
    let lines: Vec<&str> = text.split_inclusive('\n').collect();

    let header_index = lines
        .iter()
        .position(|line| {
            serde_json::from_str::<serde_json::Value>(line.trim_end_matches(['\r', '\n']))
                .ok()
                .is_some_and(|value| {
                    value.get("type").and_then(|kind| kind.as_str()) == Some("session")
                })
        })
        .ok_or("会话文件缺少会话头")?;

    let mut header: serde_json::Value =
        serde_json::from_str(lines[header_index].trim_end_matches(['\r', '\n']))
            .map_err(|e| format!("会话头解析失败：{e}"))?;
    let new_id = new_session_id();
    let timestamp = now_iso_millis();
    let object = header.as_object_mut().ok_or("会话头不是 JSON 对象")?;
    object.insert("id".into(), serde_json::Value::String(new_id.clone()));
    object.insert(
        "timestamp".into(),
        serde_json::Value::String(timestamp.clone()),
    );
    for key in [
        "parentSession",
        "previousSessionFiles",
        "providerPromptCacheKey",
        "taskPromptCacheKey",
    ] {
        object.remove(key);
    }
    let header_line =
        serde_json::to_string(&header).map_err(|e| format!("会话头序列化失败：{e}"))?;

    let mut body = String::with_capacity(text.len() + header_line.len());
    for (index, line) in lines.iter().enumerate() {
        if index == header_index {
            body.push_str(&header_line);
            body.push('\n');
        } else {
            body.push_str(line);
        }
    }

    let dir = source.parent().ok_or("会话文件缺少上级目录")?;
    let target = dir.join(format!(
        "{}_{}.jsonl",
        timestamp.replace([':', '.'], "-"),
        new_id
    ));
    if target.exists() {
        return Err("目标会话文件已存在".into());
    }
    fs::write(&target, body).map_err(|e| format!("写入副本失败：{e}"))?;

    // 产物目录复制失败只降级：副本本身可用，只是 artifact:// 引用会失效
    let (from_artifacts, to_artifacts) = (artifacts_dir_for(&source), artifacts_dir_for(&target));
    if from_artifacts.is_dir() {
        if let Err(error) = copy_dir_all(&from_artifacts, &to_artifacts) {
            log::warn!(
                "会话产物目录复制失败：{} -> {}：{error}",
                from_artifacts.display(),
                to_artifacts.display()
            );
        }
    }

    let modified = file_mtime_secs(&target).unwrap_or_else(now_secs);
    let size = file_size(&target);
    read_session_meta(&target, modified, size).ok_or_else(|| "复制后的会话无法解析".to_string())
}

/// 复制会话文件：把会话历史落成一份独立的新会话（新 id、无父会话、无缓存身份）。
#[tauri::command]
pub async fn copy_session(file: String) -> Result<SessionMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = agent_sessions_dir()
            .ok_or("无法定位用户主目录")?
            .canonicalize()
            .map_err(|e| format!("定位会话目录失败：{e}"))?;
        // 目录边界校验由 copy_session_at 负责，但它会先写副本：源会话 id 要在边界内
        // 自行确认后再读，否则先 open 任意路径就成了越界读侧信道。
        let source_id = PathBuf::from(&file)
            .canonicalize()
            .ok()
            .filter(|path| path.starts_with(&root))
            .and_then(|path| read_session_meta(&path, 0.0, 0))
            .map(|meta| meta.id)
            .unwrap_or_default();
        let mut meta = copy_session_at(&root, &file)?;
        match copy_lean_mark(&source_id, &meta.id) {
            Ok(true) => meta.lean = true,
            Ok(false) => {}
            Err(error) => log::warn!("复制精简会话标记失败：{error}"),
        }
        Ok(meta)
    })
    .await
    .map_err(|e| format!("会话复制任务失败：{e}"))?
}

/* ---------- 子智能体会话巡检 ---------- */

/// 单轮巡检结果（日志与测试共用）
#[derive(Debug, Default, PartialEq)]
pub struct PruneOutcome {
    /// 删除的会话文件数
    pub removed_files: usize,
    /// 因此变空并删除的目录数
    pub removed_dirs: usize,
}

/// 删除子智能体会话（只动会话文件，不碰同目录的产物）。
///
/// 两条独立路径：
/// - 平铺会话里标题带前缀的（工作流 actor 等桌面端派生的代理会话）；
/// - 桶内的嵌套转录 `<bucket>/<父会话目录>/*.jsonl`（omp 原生 task 子代理）。
///
/// 判定一律看 **mtime 超过 TTL**：正在写的转录 mtime 是当下，永远命中不了。
/// 只删 `.jsonl`；同目录的 `.md` / `.json` / `.log` 是子代理产物，保留给用户查证。
pub fn prune_subagent_sessions(root: &Path, now_secs: f64, ttl_secs: f64) -> PruneOutcome {
    let mut outcome = PruneOutcome::default();
    let cutoff = now_secs - ttl_secs;
    let Ok(buckets) = fs::read_dir(root) else {
        return outcome;
    };

    for bucket in buckets.flatten() {
        let bucket_path = bucket.path();
        if !bucket_path.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&bucket_path) else {
            continue;
        };
        let mut nested_dirs: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                nested_dirs.push(path);
                continue;
            }
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(modified) = file_mtime_secs(&path) else {
                continue;
            };
            if modified > cutoff {
                continue;
            }
            let Some(meta) = read_session_meta(&path, modified, file_size(&path)) else {
                continue;
            };
            if !meta.is_subagent() {
                continue;
            }
            // 删除前先把用量搬进统计账本：巡检在应用启动时就跑，可能早于首次
            // 统计扫描；直接删会让这批 token 永久消失（顶层旧布局的子代理转录）。
            crate::usage::archive_subagent_usage(&path, false);
            if fs::remove_file(&path).is_ok() {
                outcome.removed_files += 1;
            } else {
                log::warn!("子智能体会话删除失败：{}", path.display());
            }
        }

        // 嵌套目录：只清子代理转录，删空后连目录一起收掉。
        // 目录名必须是 omp 的会话目录形态（`<ISO时间戳>_<uuid>`）：目录扫描遇到
        // 别的东西（未来的 `.tmp` / 缓存目录）时不得凭「空了就删」把它清掉。
        for dir in nested_dirs {
            if !is_session_dir_name(&dir) {
                continue;
            }
            let Ok(children) = fs::read_dir(&dir) else {
                continue;
            };
            for child in children.flatten() {
                let path = child.path();
                if !path.is_file() || path.extension().and_then(|ext| ext.to_str()) != Some("jsonl")
                {
                    continue;
                }
                let Some(modified) = file_mtime_secs(&path) else {
                    continue;
                };
                if modified > cutoff {
                    continue;
                }
                // 同顶层：删除前入账，避免「巡检先于统计扫描」时丢量
                crate::usage::archive_subagent_usage(&path, true);
                if fs::remove_file(&path).is_ok() {
                    outcome.removed_files += 1;
                }
            }
            // 目录里还有产物文件（.md/.json/.log）就保留，用户可能还要看
            let empty = fs::read_dir(&dir)
                .map(|mut items| items.next().is_none())
                .unwrap_or(false);
            if empty && fs::remove_dir(&dir).is_ok() {
                outcome.removed_dirs += 1;
            }
        }
    }

    if outcome.removed_files > 0 {
        // 索引缓存不必在这里改：读缓存路径与写缓存路径都按 `is_subagent()` 过滤，
        // 已删文件的残留条目会在下次 refresh 扫描时自然消失。
        log::debug!("子智能体会话巡检删除 {} 个文件", outcome.removed_files);
    }

    outcome
}

fn file_mtime_secs(path: &Path) -> Option<f64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs_f64())
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

/// 启动子智能体会话巡检：先清一次，之后每 6 小时一轮。
///
/// 与日志清理（`logging::start_prune_loop`）同构：独立线程 + 固定间隔，
/// 不占 Tauri 主线程，也不随会话开关启停。
pub fn start_subagent_prune_loop() {
    std::thread::spawn(move || {
        loop {
            let Some(root) = agent_sessions_dir() else {
                // 主目录暂不可解析（如环境变量异常）：跳过本轮下一轮再试——
                // 直接 return 会让巡检线程永久退出（logging 巡检同样永不退出）
                std::thread::sleep(SUBAGENT_PRUNE_INTERVAL);
                continue;
            };
            let outcome = prune_subagent_sessions(&root, now_secs(), SUBAGENT_SESSION_TTL_SECS);
            if outcome.removed_files > 0 || outcome.removed_dirs > 0 {
                log::info!(
                    "子智能体会话清理：删除 {} 个会话文件、{} 个空目录",
                    outcome.removed_files,
                    outcome.removed_dirs
                );
            }
            std::thread::sleep(SUBAGENT_PRUNE_INTERVAL);
        }
    });
}

// ---------- 会话用量账本（累计 token / 耗时的唯一真值） ----------
//
// ## 为什么不用引擎的 get_session_stats
//
// 引擎那份是对它**当前消息数组**的累加，而压缩（snapcompact / auto-compact）会把
// 压缩点之前的消息整体移出数组，只留一条 compaction 摘要。于是同一场会话，
// 压缩前显示 4.6 亿、重开后只剩 7000 万 —— 累计值凭空缩水，且重开多少次都是缩水后的值。
// 实测某会话 jsonl 里 1433 个 assistant 回合合计 459.7M，界面当时显示 70M。
//
// jsonl 是唯一完整、持久、与压缩无关的记录：每条 assistant 消息都自带 usage。
//
// ## 为什么要账本而不是每次全量重扫
//
// 长会话的 jsonl 有十几 MB，每次打开会话都全量扫一遍既慢又没必要。
// 账本按会话记一份**运行总量 + 已扫描到的字节偏移**，下次只读新增的那截。
//
// ## 为什么账本能活过会话删除
//
// 账本落在 `.ompdesktop/session-usage.json`，**不在会话桶里**，且删除会话时不清理它
// （`delete_sessions_impl` 只清 sessions-index）。用户删掉的是会话记录，
// 用量统计不该跟着蒸发。

/// v2：新增 `by_model`（会话级按模型分布）。
/// 破坏性变更——旧账本没有该字段时按空表读，会话级分布从零开始重新累积（总量不受影响，
/// 账本里的 `bytes_scanned` 仍在，但分布只统计升级后新增的回合），所以抬版本让整本重扫。
///
/// v3：`open_turn` 让「当前这一轮」跨增量扫描延续（见 [`OpenTurn`]）。
/// 旧账本的 `elapsed_ms` 是错的（跨扫描的轮整段丢失：30 分钟会话只记 6 秒，平均速度
/// 因此虚高几百倍），增量修不了历史值，同样抬版本强制重扫一遍。
///
/// v4：新增 `children`（子智能体转录的独立累计）。旧账本没有该字段，会话读数会
/// 少掉子代理那一大块（实测占总量三到五成）；子文件没有历史游标，必须整本重扫。
const USAGE_LEDGER_VERSION: u32 = 4;

/// 单个模型在某会话里的累计用量（会话级「按模型分布」的数据源）。
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct ModelUsage {
    /// omp 上报的模型标识（`provider/id`，缺 provider 时是裸 id）
    pub model: String,
    pub turns: u64,
    pub input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
}

/// 单个会话的累计用量。字段都是「运行总量」，增量扫描时只增不改。
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct SessionUsage {
    /// 已扫描到的字节偏移（总是行首，下次从这里续读）
    #[serde(default)]
    pub bytes_scanned: u64,
    /// 上次扫描时的文件大小：文件变小说明被重写过，必须从头重扫
    #[serde(default)]
    pub file_size: u64,
    /// 上次扫描时的 mtime（秒）：配合 size 一起判断「文件是否被重写过」——
    /// 只看 size 漏掉等长重写（rewrite 后字节数不变），这是 sessions-index 同款口径
    #[serde(default)]
    pub modified: f64,
    /// assistant 回合数
    #[serde(default)]
    pub turns: u64,
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    #[serde(default)]
    pub reasoning: u64,
    /// 累计 token（input + output + cacheRead + cacheWrite，与引擎口径一致）
    #[serde(default)]
    pub total_tokens: u64,
    /// 各轮「末次回答时刻 − 提问时刻」之和（ms），不含提问间空闲。
    /// 只含**已结算**的轮（后面又出现了 user 消息）；当前轮在 `open_turn` 里。
    #[serde(default)]
    pub elapsed_ms: u64,
    /// 尚未结算的当前轮。**必须随账本持久化**：扫描是增量的，用户在窗口 A
    /// 提问、回答落在窗口 B 时，B 的前几条 assistant 行看不到 user 行——
    /// 游标若每次从头建，整轮计时就丢了（实测 30 分钟会话只记 6 秒，
    /// 平均 tok/s 因此虚高几百倍）。
    #[serde(default)]
    pub open_turn: Option<OpenTurn>,
    #[serde(default)]
    pub updated_at: f64,
    /// 会话级按模型分布：与上面的总量同源同口径，只是再按模型分一份。
    /// 总量字段是「所有模型加起来的数」，看不出换模型后各自吃了多少 —— 这里补那个维度。
    #[serde(default)]
    pub by_model: Vec<ModelUsage>,
    /// 子智能体转录的独立累计（键 = 子文件绝对路径）。
    ///
    /// 与顶层字段分开存：子文件被压缩 / resume 重写时只重置自己那一项，
    /// 父会话已经累计的数值不会被一起抹掉。对外读数由 [`with_children`] 合并。
    #[serde(default)]
    pub children: HashMap<String, ChildUsage>,
}

/// 一个子智能体转录文件的累计（与父会话同结构的小号账本项）。
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct ChildUsage {
    #[serde(default)]
    pub bytes_scanned: u64,
    #[serde(default)]
    pub file_size: u64,
    #[serde(default)]
    pub modified: f64,
    #[serde(default)]
    pub turns: u64,
    #[serde(default)]
    pub input: u64,
    #[serde(default)]
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    #[serde(default)]
    pub reasoning: u64,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default)]
    pub by_model: Vec<ModelUsage>,
}

impl SessionUsage {
    /// 累计用时（含当前未结算的轮）。
    ///
    /// 账本里 `elapsed_ms` 只记已结算的轮，当前轮单独放在 `open_turn`：两者相加
    /// 才是界面要展示的「本会话用时」。用同一个方法合成，避免调用点各拼一遍。
    pub fn total_elapsed_ms(&self) -> u64 {
        let open = self
            .open_turn
            .as_ref()
            .map(OpenTurn::partial_ms)
            .unwrap_or(0);
        self.elapsed_ms.saturating_add(open)
    }
}

/// 把一轮 assistant 的用量并进「按模型」列表。
///
/// 模型标识按 omp 上报的 `message.model` 原样用（通常是 `provider/id`）。
/// 同一会话里模型换过多次，所以这是个列表而不是单值。父会话与子智能体转录共用。
fn fold_model_into(list: &mut Vec<ModelUsage>, model: &str, tokens: &UsageTokens, total: u64) {
    if model.is_empty() {
        return;
    }
    let index = match list.iter().position(|entry| entry.model == model) {
        Some(index) => index,
        None => {
            list.push(ModelUsage {
                model: model.to_string(),
                ..Default::default()
            });
            list.len() - 1
        }
    };
    let entry = &mut list[index];
    entry.turns = entry.turns.saturating_add(1);
    entry.input = entry.input.saturating_add(tokens.input);
    entry.output = entry.output.saturating_add(tokens.output);
    entry.reasoning = entry.reasoning.saturating_add(tokens.reasoning);
    entry.cache_read = entry.cache_read.saturating_add(tokens.cache_read);
    entry.cache_write = entry.cache_write.saturating_add(tokens.cache_write);
    entry.total_tokens = entry.total_tokens.saturating_add(total);
}

/// 把一份已有的模型分项合并进列表（子智能体转录 → 父会话读数）。
fn merge_model_into(list: &mut Vec<ModelUsage>, source: &ModelUsage) {
    if source.model.is_empty() {
        return;
    }
    let index = match list.iter().position(|entry| entry.model == source.model) {
        Some(index) => index,
        None => {
            list.push(ModelUsage {
                model: source.model.clone(),
                ..Default::default()
            });
            list.len() - 1
        }
    };
    let entry = &mut list[index];
    entry.turns = entry.turns.saturating_add(source.turns);
    entry.input = entry.input.saturating_add(source.input);
    entry.output = entry.output.saturating_add(source.output);
    entry.reasoning = entry.reasoning.saturating_add(source.reasoning);
    entry.cache_read = entry.cache_read.saturating_add(source.cache_read);
    entry.cache_write = entry.cache_write.saturating_add(source.cache_write);
    entry.total_tokens = entry.total_tokens.saturating_add(source.total_tokens);
}

/// 对外读数：父会话累计 + 全部子智能体转录。
///
/// 账本里父子分开存（见 `SessionUsage::children`），这里只在返回副本上合并；
/// 写入账本的仍是原始结构——子文件重写时重置自己那一项即可，不会污染父会话。
fn with_children(usage: &SessionUsage) -> SessionUsage {
    let mut merged = usage.clone();
    for child in usage.children.values() {
        merged.turns = merged.turns.saturating_add(child.turns);
        merged.input = merged.input.saturating_add(child.input);
        merged.output = merged.output.saturating_add(child.output);
        merged.cache_read = merged.cache_read.saturating_add(child.cache_read);
        merged.cache_write = merged.cache_write.saturating_add(child.cache_write);
        merged.reasoning = merged.reasoning.saturating_add(child.reasoning);
        merged.total_tokens = merged.total_tokens.saturating_add(child.total_tokens);
        for entry in &child.by_model {
            merge_model_into(&mut merged.by_model, entry);
        }
    }
    merged
}

#[derive(Serialize, Deserialize, Default)]
struct UsageLedger {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    by_session: HashMap<String, SessionUsage>,
}

fn usage_ledger_path() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(
        home.join(".omp")
            .join("agent")
            .join(".ompdesktop")
            .join("session-usage.json"),
    )
}

/// 解析账本文本。任何坏数据都退化成空账本 —— 账本是**可重算的缓存**，
/// 空账本只意味着下次从头全量扫一遍（结果一样，只是慢），
/// 比让一个半截 JSON 一直错下去安全得多。
fn parse_ledger(text: &str) -> UsageLedger {
    let Ok(ledger) = serde_json::from_str::<UsageLedger>(text) else {
        log::warn!("会话用量账本解析失败，退化为空账本（下次将全量重扫）");
        return UsageLedger::default();
    };
    if ledger.version != USAGE_LEDGER_VERSION {
        return UsageLedger::default();
    }
    ledger
}

fn read_ledger() -> UsageLedger {
    let Some(path) = usage_ledger_path() else {
        return UsageLedger::default();
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return UsageLedger::default();
    };
    parse_ledger(&text)
}

/// 账本文件的读-改-写锁。
///
/// 账本是**一整份 JSON**：`read_ledger` → 改本会话条目 → `write_ledger` 会把
/// 全部会话一起写回。两个会话并发轮询（各自 `spawn_blocking` 线程）若不加锁，
/// 后写的那个用自己那份陈旧快照覆盖整本，另一个会话刚算出的条目凭空消失
/// （`bytes_scanned` 归零 → 下次全量重扫，`open_turn` 一并丢失）。
///
/// 前端改完三个会话的轮询就够触发：回合进行中 3s 一次，多开会话必然重叠。
/// 锁只覆盖「读文件 + 扫描 + 写文件」这一段，扫描本身是纯内存计算，持锁时间
/// 与账本 JSON 大小成正比（实测 24 条会话约 16KB，可忽略）。
///
/// **不防跨进程**：同一份账本被两个应用实例同时打开仍会互相覆盖。桌面端由
/// `tauri-plugin-single-instance` 保证单实例；若将来放开，需要文件锁而非进程内锁。
static LEDGER_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// 账本序列化。收 `&mut` 并**在这里盖章版本号**：版本号是账本的入库契约，
/// 由调用方各自赋值必然会漏——写出去的 version=0 会被下次 `parse_ledger`
/// 按「版本不符」整个丢弃，`bytes_scanned` 归零，于是每 30 秒把整个会话
/// jsonl 从头重扫一遍（实测长会话 22MB），账本「活过会话删除」的设计一并失效。
/// 盖章放在序列化这一步而不是调用点：调用点可以增删，序列化不会。
fn ledger_text(ledger: &mut UsageLedger) -> Option<String> {
    ledger.version = USAGE_LEDGER_VERSION;
    serde_json::to_string(ledger).ok()
}

fn write_ledger(ledger: &mut UsageLedger) {
    let Some(path) = usage_ledger_path() else {
        return;
    };
    let Some(text) = ledger_text(ledger) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    // 临时文件 + rename：应用在写账本途中被强杀时，不会留下半截 JSON。
    // 写到一半就崩的 fs::write 会把文件截断，下次读失败只能全量重扫（虽然也能自愈，
    // 但窗口期内所有会话的账本都没了，代价是一次全量扫）。rename 在同一文件系统内是原子的。
    let temp = path.with_extension("json.tmp");
    if fs::write(&temp, text).is_err() {
        let _ = fs::remove_file(&temp);
        return;
    }
    if fs::rename(&temp, &path).is_err() {
        let _ = fs::remove_file(&temp);
    }
}

/// 一行 jsonl 里我们要的字段。用 serde_json 的 Value 走，避免为每行定义结构体。
#[derive(Deserialize)]
struct UsageLine {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    message: Option<UsageMessage>,
}

#[derive(Deserialize, Default)]
struct UsageMessage {
    #[serde(default)]
    role: String,
    /// 该条回复所用的模型（实测形如 `provider/id`；老行可能只有裸 id 或干脆没有）
    #[serde(default)]
    model: String,
    #[serde(default)]
    timestamp: Option<u64>,
    /// omp 在 message_end 打点的完成时刻（**camelCase**：实测 228 个会话文件里
    /// `completedAt` 出现 3 万次、`completed_at` 0 次）。漏 rename 时会静默退回到
    /// `timestamp`（请求开始时刻），轮时长被压到真实值的十分之一以下。
    #[serde(rename = "completedAt", alias = "completed_at", default)]
    completed_at: Option<u64>,
    #[serde(default)]
    usage: Option<UsageTokens>,
}

#[derive(Deserialize, Default)]
struct UsageTokens {
    #[serde(default)]
    input: u64,
    #[serde(default)]
    output: u64,
    /// 思维链 token（已含在 output 内）。**camelCase**：实测 3 万条 usage 中
    /// `reasoningTokens` 出现 9846 次、`reasoning` 0 次；漏 rename 时恒为 0，
    /// 面板的推理占比永远空白。
    #[serde(rename = "reasoningTokens", alias = "reasoning", default)]
    reasoning: u64,
    #[serde(rename = "cacheRead", default)]
    cache_read: u64,
    #[serde(rename = "cacheWrite", default)]
    cache_write: u64,
    #[serde(rename = "totalTokens", default)]
    total_tokens: u64,
}

/// 当前正在累计的一轮（遇到下一条 user 消息才结算）。
/// 与前端 `computeTurnSummaries` 同口径：轮 = 一条 user 到下一条 user 之前；
/// 只有 assistant 才产出轮；时长取轮内最晚的「回答完成时刻 − 提问时刻」。
///
/// 跨扫描持久化（见 [`SessionUsage::open_turn`]）：增量扫描每次只看到文件尾部，
/// 轮的开头在上一批字节里。
#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct OpenTurn {
    /// 本轮是否已见到 user 消息（未见则整轮不计，比如开头的 system 输出）
    #[serde(default)]
    pub open: bool,
    #[serde(default)]
    pub start: u64,
    #[serde(default)]
    pub end: u64,
    /// 本轮是否已有 assistant 回应
    #[serde(default)]
    pub replied: bool,
}

impl OpenTurn {
    /// 结算：把本轮耗时并进累计值并清空游标。
    fn flush_into(&mut self, usage: &mut SessionUsage) {
        if self.open && self.replied && self.end > self.start {
            usage.elapsed_ms = usage.elapsed_ms.saturating_add(self.end - self.start);
        }
        *self = OpenTurn::default();
    }

    /// 当前轮的耗时：进行中的轮按「最后一次证据 − 提问」现算，与前端 live 累计同口径。
    /// 已结算的轮已在 `elapsed_ms` 里，这里只补当前轮，不重复计。
    fn partial_ms(&self) -> u64 {
        if self.open && self.replied && self.end > self.start {
            self.end - self.start
        } else {
            0
        }
    }
}

/// 把一行 jsonl 累加进账本。
fn fold_usage_line(text: &str, usage: &mut SessionUsage) {
    let Ok(line) = serde_json::from_str::<UsageLine>(text) else {
        return;
    };
    if line.kind != "message" {
        return;
    }
    let Some(message) = line.message else {
        return;
    };
    if message.role == "user" {
        // 先结算上一轮（若存在），再开新轮。`take` 是为了避开对 usage 的两处可变借用。
        if let Some(mut open) = usage.open_turn.take() {
            open.flush_into(usage);
        }
        // timestamp 缺失/为 0 的 user 行不能开轮：`end` 是真实 epoch 毫秒，
        // 拿 0 当起点会让这一轮贡献 τ（约 1.79e12 ms），且账本只增量累加、
        // 不会再重算，等于永久污染累计用时。宁可这一轮不计时。
        usage.open_turn = message
            .timestamp
            .filter(|value| *value > 0)
            .map(|start| OpenTurn {
                open: true,
                start,
                ..OpenTurn::default()
            });
        return;
    }
    if message.role != "assistant" {
        // system / toolResult 等不参与计时，但会更新工具结束时刻——
        // 这里不做：轮内最晚时刻以 assistant 的 completedAt 为准，够用且与前端一致
        return;
    }
    let end = message.completed_at.or(message.timestamp).unwrap_or(0);
    if let Some(turn) = usage.open_turn.as_mut() {
        if end > turn.end {
            turn.end = end;
        }
        turn.replied = true;
    }
    // 没有开着的轮（增量扫描的头几行，或该轮已被后续 user 结算过）：
    // 计时无从归属，但 token 用量仍然要累计——账本的总量口径不依赖游标。
    usage.turns = usage.turns.saturating_add(1);
    if let Some(tokens) = message.usage {
        usage.input = usage.input.saturating_add(tokens.input);
        usage.output = usage.output.saturating_add(tokens.output);
        usage.cache_read = usage.cache_read.saturating_add(tokens.cache_read);
        usage.cache_write = usage.cache_write.saturating_add(tokens.cache_write);
        usage.reasoning = usage.reasoning.saturating_add(tokens.reasoning);
        let total = if tokens.total_tokens > 0 {
            tokens.total_tokens
        } else {
            tokens.input.saturating_add(tokens.output)
        };
        usage.total_tokens = usage.total_tokens.saturating_add(total);
        // 同一份 tokens 再按模型分一份：口径与上面的总量完全一致，
        // 否则「按模型分布」加起来会和总计对不上。
        fold_model_into(&mut usage.by_model, &message.model, &tokens, total);
    }
}

/// 偏移是否落在行首（前一个字节是换行）。
///
/// 压缩重写后文件可能更大，旧的字节偏移会落在新内容中间；不校验就会把残行
/// 静默跳过而游标照常推进，那批用量永久丢失。父会话与子智能体转录共用。
fn at_line_boundary(file: &mut File, from: u64) -> bool {
    use std::io::{Read as _, Seek, SeekFrom};
    let mut previous = [0u8; 1];
    from > 0
        && file.seek(SeekFrom::Start(from - 1)).is_ok()
        && file.read_exact(&mut previous).is_ok()
        && previous[0] == b'\n'
}

/// 从 `from_offset` 起扫到文件末尾，把新增部分累加进 `usage`，并把
/// `usage.bytes_scanned` 推到最后一个**完整行**的行尾（半行留到下次）。
fn scan_usage_from(path: &PathBuf, usage: &mut SessionUsage) -> Result<(), String> {
    use std::io::{BufRead, BufReader, Seek, SeekFrom};

    let mut file = File::open(path).map_err(|e| format!("打开会话文件失败：{e}"))?;
    let size = file
        .metadata()
        .map(|meta| meta.len())
        .map_err(|e| format!("读取会话文件属性失败：{e}"))?;
    let modified = file
        .metadata()
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0);
    // 文件被重写过（resume / 压缩重写）就从头扫。会话文件平时只追加，size 只增：
    //   - size 变小      → 明确被截断重写
    //   - size 没变但 mtime 变了 → 等长重写（字节数恰好相同，只看 size 漏掉）
    // size 增长是正常的追加，走增量分支。
    let mut from = usage.bytes_scanned;
    let mtime_changed = (modified - usage.modified).abs() >= 0.001;
    let mut rewritten =
        size < from || (size <= usage.file_size && mtime_changed && usage.file_size > 0);
    // **变大也可能是重写**（压缩重写后又追加、换了会话头）：只看 size 增长的判定会
    // 把 `from` 留在新内容的中间。此时 read_line 读到的首行是残行，解析失败被静默
    // 跳过，而 bytes_scanned 仍推进到 EOF——那批用量被永久吞掉。用「前一个字节是不是
    // 换行」验证起点确实落在行首，不满足就按重写处理。代价是一次单字节读。
    if !rewritten && from > 0 && from < size && !at_line_boundary(&mut file, from) {
        log::info!("会话文件增量起点不在行首，按重写从头扫：{}", path.display());
        rewritten = true;
    }
    if rewritten {
        log::info!("会话文件被重写，从头重扫用量：{}", path.display());
        // 子智能体转录的累计必须保留：它们与父文件是两份独立的账，
        // 父文件重写只该清零父文件自己的游标与累计。
        let children = std::mem::take(&mut usage.children);
        *usage = SessionUsage::default();
        usage.children = children;
        from = 0;
    }
    usage.file_size = size;
    usage.modified = modified;

    let mut reader = BufReader::new(file);
    reader
        .seek(SeekFrom::Start(from))
        .map_err(|e| format!("定位会话文件偏移失败：{e}"))?;

    let mut consumed = from;
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| format!("读取会话文件失败：{e}"))?;
        if read == 0 {
            break;
        }
        // 没有换行结尾 = 最后一行还没写完，等下次（增量扫描的边界必须是行首）
        if !line.ends_with('\n') {
            break;
        }
        consumed += read as u64;
        fold_usage_line(line.trim_end_matches(['\r', '\n']), usage);
    }
    // **不在扫描结束时结算当前轮**：增量扫描每次只看到文件尾部，当前轮可能跨扫描
    // 继续增长（工具往返会持续追加 assistant 行）。结算只发生在「下一条 user 到来」，
    // 否则每一批增量都在这里把同一轮反复结算、下一批又从零开始——计时就会碎成
    // 一堆几秒的片段（原实现正是如此：30 分钟会话只记 6 秒）。
    usage.bytes_scanned = consumed;
    usage.updated_at = now_secs();
    Ok(())
}

/// 把一行子智能体转录累加进该项（不做开轮计时：用时只按父会话算）。
fn fold_child_line(text: &str, child: &mut ChildUsage) {
    let Ok(line) = serde_json::from_str::<UsageLine>(text) else {
        return;
    };
    if line.kind != "message" {
        return;
    }
    let Some(message) = line.message else {
        return;
    };
    if message.role != "assistant" {
        return;
    }
    child.turns = child.turns.saturating_add(1);
    let Some(tokens) = message.usage else {
        return;
    };
    child.input = child.input.saturating_add(tokens.input);
    child.output = child.output.saturating_add(tokens.output);
    child.cache_read = child.cache_read.saturating_add(tokens.cache_read);
    child.cache_write = child.cache_write.saturating_add(tokens.cache_write);
    child.reasoning = child.reasoning.saturating_add(tokens.reasoning);
    let total = if tokens.total_tokens > 0 {
        tokens.total_tokens
    } else {
        tokens.input.saturating_add(tokens.output)
    };
    child.total_tokens = child.total_tokens.saturating_add(total);
    fold_model_into(&mut child.by_model, &message.model, &tokens, total);
}

/// 增量扫描一个子智能体转录文件。
///
/// 重写（压缩 / resume）时只重置该子文件的累计：父会话的数值不受影响，
/// 也不会像「直接往父会话累加」那样无法回退。
fn scan_child_from(path: &Path, child: &mut ChildUsage) -> Result<(), String> {
    use std::io::{BufRead, BufReader, Seek, SeekFrom};

    let mut file = File::open(path).map_err(|e| format!("打开子智能体转录失败：{e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("读取子智能体转录属性失败：{e}"))?;
    let size = meta.len();
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0);
    let mut from = child.bytes_scanned;
    let mtime_changed = (modified - child.modified).abs() >= 0.001;
    let mut rewritten =
        size < from || (size <= child.file_size && mtime_changed && child.file_size > 0);
    if !rewritten && from > 0 && from < size && !at_line_boundary(&mut file, from) {
        rewritten = true;
    }
    if rewritten {
        *child = ChildUsage::default();
        from = 0;
    }
    child.file_size = size;
    child.modified = modified;

    let mut reader = BufReader::new(file);
    reader
        .seek(SeekFrom::Start(from))
        .map_err(|e| format!("定位子智能体转录失败：{e}"))?;
    let mut consumed = from;
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|e| format!("读取子智能体转录失败：{e}"))?;
        if read == 0 {
            break;
        }
        if !line.ends_with('\n') {
            break;
        }
        consumed += read as u64;
        fold_child_line(line.trim_end_matches(['\r', '\n']), child);
    }
    child.bytes_scanned = consumed;
    Ok(())
}

/// 扫描父会话同名目录里的全部子智能体转录，并进 `usage.children`。
///
/// 不清理已删除子文件的条目：它们已经计入父会话读数（与账本口径一致），
/// 删掉会让总量回缩。目录不存在（普通会话）直接跳过。
fn scan_child_sessions(parent: &Path, usage: &mut SessionUsage) {
    let dir = parent.with_extension("");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("jsonl"))
        .collect();
    paths.sort();
    for path in paths {
        let key = ledger_key(&path);
        let mut child = usage.children.get(&key).cloned().unwrap_or_default();
        if let Err(error) = scan_child_from(&path, &mut child) {
            // 单个子文件读失败（巡检同时删文件）不该让整场会话的读数失败
            log::warn!("子智能体转录扫描失败：{}：{error}", path.display());
            continue;
        }
        usage.children.insert(key, child);
    }
}

/// 账本键：规范化路径的字符串形态。
///
/// **必须剥掉 Windows verbatim 前缀（`\\?\`）**：引擎上报的 `sessionFile`
/// 本身可能就是长路径形态，`canonicalize()` 又只在路径超过 MAX_PATH 时才
/// 加上这个前缀。两种形态若都当键，同一个会话会分裂成两条账本条目，
/// 每条都从头全量重扫，等于把账本废掉。
fn ledger_key(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    cfg!(target_os = "windows")
        .then(|| raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string())
        .unwrap_or(raw)
}

/// 取（并增量更新）某会话文件的累计用量。
fn session_usage_impl(file: String) -> Result<SessionUsage, String> {
    let path = PathBuf::from(&file);
    let root = agent_sessions_dir()
        .ok_or("无法定位用户主目录")?
        .canonicalize()
        .map_err(|e| format!("定位会话目录失败：{e}"))?;
    // 路径规范化与「文件还没落盘」的容错都在锁外：只读文件系统的元信息，
    // 与账本无关，早返回也不必持锁。
    let canonical = match path.canonicalize() {
        Ok(canonical) => canonical,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // 新会话刚启动时 jsonl 还没落盘（引擎要等第一条消息才写文件），
            // 此时报错纯属把正常状态当故障。把账本里的旧值原样交回，统计不归零。
            let ledger = read_ledger();
            let known = ledger
                .by_session
                .get(&ledger_key(&path))
                .cloned()
                .unwrap_or_default();
            let mut reported = with_children(&known);
            reported.elapsed_ms = reported.total_elapsed_ms();
            reported.open_turn = None;
            reported.children.clear();
            return Ok(reported);
        }
        Err(error) => return Err(format!("定位会话文件失败：{error}")),
    };
    if !canonical.starts_with(&root) {
        return Err("会话文件不在允许的目录内".to_string());
    }
    let key = ledger_key(&canonical);

    // 扫描在锁外做：它只写本地副本，各会话文件互不相干，却要读磁盘
    // （首次全量扫描最大实测 22.9 MB）。放进锁里会让所有会话的轮询串行排队。
    let stored = {
        let ledger = read_ledger();
        ledger.by_session.get(&key).cloned().unwrap_or_default()
    };
    let mut usage = stored.clone();
    scan_usage_from(&canonical, &mut usage)?;
    // 子智能体转录与父会话同一账本条目：token / 回合 / 模型分布并入，
    // 「本会话用时」仍只按父文件算（子代理并行跑，墙钟口径不叠加）。
    scan_child_sessions(&canonical, &mut usage);

    // 账本只存「已结算」的轮；返回给界面的副本把当前轮补上——否则只有一轮的
    // 新会话在下一问到来前一直显示 0，下一问一到又整段跳出来。
    // 子智能体累计同理只在返回副本上合并，账本里父子分开存。
    let mut reported = with_children(&usage);
    reported.elapsed_ms = usage.total_elapsed_ms();
    reported.open_turn = None;
    reported.children.clear();

    // 只有「读账本 → 合并本条 → 写回」这段需要串行：账本是整份 JSON，并发时
    // 后写的会用陈旧快照覆盖别会话的条目。中毒不能直接 unwrap（一次 panic 会让
    // 用量统计永久失效），恢复内层即可：被保护的是文件读写，无跨字段不变式。
    let _guard = lock(&LEDGER_LOCK);
    // 锁内**重读**：扫描期间别的会话可能已经写过账本，用扫描前那份快照合并
    // 会把它们的条目抹掉。这里以最新账本为准，只覆盖本会话这一条。
    let mut ledger = read_ledger();
    let previous = ledger.by_session.get(&key).cloned();
    // 重读到的版本若已被别人推进（bytes_scanned 更大），说明同一会话有并发扫描；
    // 本次结果基于旧起点，丢弃写入以免把对方推进的进度回退。返回本次读数即可。
    let stale = previous
        .as_ref()
        .map(|entry| entry.bytes_scanned)
        .unwrap_or(0)
        > stored.bytes_scanned;
    // 没变化就不重写账本：回合进行中前端 3s 轮询一次，空写会把 IO 放大十倍。
    // 比较时忽略 updated_at（它每次扫描都会变，否则等于没比较）。
    let changed = if stale {
        false
    } else {
        match previous.as_ref() {
            None => true,
            Some(previous) => {
                let mut current = usage.clone();
                let mut prior = previous.clone();
                current.updated_at = 0.0;
                prior.updated_at = 0.0;
                current != prior
            }
        }
    };
    if changed {
        ledger.by_session.insert(key, usage);
        write_ledger(&mut ledger);
    } else if stale {
        // 本次扫描基于旧起点、写入已丢弃：返回锁内刚重读到的那份（同口径归一），
        // 不能把旧快照算出的读数交给界面——那会让状态条在并发轮询时回跳。
        if let Some(fresh) = previous {
            let mut normalized = with_children(&fresh);
            normalized.elapsed_ms = normalized.total_elapsed_ms();
            normalized.open_turn = None;
            normalized.children.clear();
            return Ok(normalized);
        }
    }
    Ok(reported)
}

/// 会话累计 token / 耗时（jsonl 为唯一真值，增量扫，账本活过会话删除）
#[tauri::command]
pub async fn session_usage(file: String) -> Result<SessionUsage, String> {
    tauri::async_runtime::spawn_blocking(move || session_usage_impl(file))
        .await
        .map_err(|e| format!("会话用量统计失败：{e}"))?
}

/// 会话尾部窗口：从末尾向前读，找最后一条完整 message 行。
const TAIL_WINDOW_MIN: usize = 4 * 1024;
/// 单条 toolResult 可能很长；不足一条 message 时翻倍到此上限。
const TAIL_WINDOW_MAX: usize = 1024 * 1024;

/// 启动兜底：判断会话文件里上一次回合是否没跑完。
///
/// 运行记录（前端 localStorage）可能因应用被强杀 / 更新安装而丢失，这时以会话
/// 文件为第二判据：正常收尾的会话最后一条 message 是 assistant + 终态
/// `stopReason`（stop / aborted / error / length / …），被强杀的停在
/// toolResult / toolUse（或用户消息还没等到回复）。
///
/// 返回 `Some(true)` = 未完成，`Some(false)` = 已收尾，`None` = 窗口内没有
/// 可解析的 message（调用方按「无法判定」跳过，宁可漏报不误报）。
#[tauri::command]
pub async fn get_session_tail_state(file: String) -> Result<Option<bool>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        session_tail_incomplete(std::path::Path::new(&file))
    })
    .await
    .map_err(|e| format!("会话尾部探测失败：{e}"))
}

/// 读会话文件尾部，取最后一条完整 `type=message` 行判定回合状态。
///
/// 起点不在 0 时首段可能截断半行：丢掉它再往前找，避免把残缺 JSON 当成
/// 损坏文件。窗口内读不到任何 message 就翻倍重试，直到 [`TAIL_WINDOW_MAX`]。
fn session_tail_incomplete(path: &std::path::Path) -> Option<bool> {
    use std::io::{Read as _, Seek as _, SeekFrom};

    let size = fs::metadata(path).ok()?.len() as usize;
    let mut window = TAIL_WINDOW_MIN;
    loop {
        let from = size.saturating_sub(window);
        let mut buf = vec![0u8; size - from];
        let mut file = File::open(path).ok()?;
        file.seek(SeekFrom::Start(from as u64)).ok()?;
        file.read_exact(&mut buf).ok()?;
        let text = String::from_utf8_lossy(&buf);
        let mut lines: Vec<&str> = text.split('\n').collect();
        if from > 0 {
            lines.remove(0);
        }
        for line in lines.into_iter().rev() {
            let line = line.trim();
            // 快速过滤：绝大多数行是 custom / tool 事件，不做 JSON 解析。
            // 只认带 message 对象的行（类型判定在下面按 type 字段做，兼容 JSON 空格差异）
            if line.is_empty() || !line.contains("\"message\":") {
                continue;
            }
            let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
                continue;
            };
            if value.get("type").and_then(|v| v.as_str()) != Some("message") {
                continue;
            }
            let role = value["message"]["role"].as_str().unwrap_or("");
            return Some(match role {
                // 工具结果写入了但模型没继续；用户消息还没等到回复
                "toolResult" | "user" => true,
                "assistant" => {
                    let stop = value["message"]["stopReason"].as_str().unwrap_or("");
                    // 终态列表外的（含 toolUse / 缺字段）都算中途停下
                    !matches!(
                        stop,
                        "stop" | "aborted" | "error" | "length" | "content_filter" | "max_tokens"
                    )
                }
                // 未知角色：这条不是回合边界，继续往前找
                _ => continue,
            });
        }
        if from == 0 || window >= TAIL_WINDOW_MAX {
            return None;
        }
        window = (window * 2).min(TAIL_WINDOW_MAX);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    /// 一行 model_change（model 为 `provider/id` 形态）
    fn model_change_line(model: &str) -> String {
        format!(
            "{{\"type\":\"model_change\",\"timestamp\":\"2026-10-03T05:00:00.000Z\",\"model\":\"{model}\",\"role\":\"default\",\"resolvedModelIsFallback\":false}}"
        )
    }

    /// 一行带 provider/model 的 assistant 消息（真实 jsonl 里的形态）
    fn assistant_msg_line(provider: &str, model: &str) -> String {
        format!(
            "{{\"type\":\"message\",\"id\":\"m1\",\"timestamp\":\"2026-10-03T05:00:01.000Z\",\"message\":{{\"role\":\"assistant\",\"content\":[],\"api\":\"openai-completions\",\"provider\":\"{provider}\",\"model\":\"{model}\",\"usage\":{{\"input\":1,\"output\":2,\"cacheRead\":0,\"cacheWrite\":0,\"totalTokens\":3,\"cost\":{{\"input\":0,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0,\"total\":0}}}}}}}}"
        )
    }

    fn write_text_file(path: &std::path::Path, text: &str) -> u64 {
        let mut file = File::create(path).expect("创建测试会话文件");
        file.write_all(text.as_bytes()).expect("写入");
        file.flush().expect("flush");
        path.metadata().expect("stat").len()
    }

    /// 把文本垫到至少 `target` 字节（用不可解析的填充行，模拟正文）
    fn pad_to(text: &mut String, target: usize, filler: &str) {
        while text.len() < target {
            text.push_str(filler);
            text.push('\n');
        }
    }

    #[test]
    fn last_model_change_wins_over_earlier_ones() {
        let dir = std::env::temp_dir().join("omp-model-last");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("last.jsonl");
        let text = format!(
            "{}\n{}\n{}\n{}\n",
            model_change_line("zhipu-coding-plan/glm-5.3"),
            msg_line_stub("user"),
            model_change_line("wu-gateway/hy4-preview-f"),
            model_change_line("wu-gateway/deepseek-v4.1-flash"),
        );
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "wu-gateway/deepseek-v4.1-flash",
            "应取文件里最后一条 model_change"
        );
        let _ = fs::remove_file(&path);
    }

    /// 回归「打开历史会话被换成启动时的旧模型」：模型记录在文件中段、文件又很大时，
    /// 旧实现读头部 64KiB 就返回启动那条，把用户后来的切换整个丢掉。
    ///
    /// 真实样本：本机 283 个会话里 84 个的 model 与全量扫描真值不符（29.7%），
    /// 距尾中位数 833KiB。前端把缓存值当 `--model` 显式下发，覆盖 omp 自己的还原。
    #[test]
    fn model_change_in_file_middle_is_found() {
        let dir = std::env::temp_dir().join("omp-model-mid");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("mid.jsonl");
        // 头部一条（启动时），中段一条（用户后来切的），尾部再垫满无事件的正文
        let mut text = format!("{}\n", model_change_line("wu-gateway/deepseek-v4.1-flash"));
        pad_to(
            &mut text,
            (MODEL_HEAD_WINDOW as usize) + 4096,
            "x".repeat(120).as_str(),
        );
        text.push_str(&model_change_line("stepFun/step-5-preview"));
        text.push('\n');
        pad_to(
            &mut text,
            (MODEL_TAIL_LIMIT as usize) - MODEL_BAND as usize,
            "y".repeat(200).as_str(),
        );
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "stepFun/step-5-preview",
            "中段的切换记录必须被取到，不能退回头部那条启动时的旧值"
        );
        let _ = fs::remove_file(&path);
    }

    /// 中段切换之后，尾部又出现过一批别的模型的消息（本机 01a18c4b 的真实形态：
    /// 上一次被误开时用错误模型跑出来的对话）。此时仍要信 model_change——
    /// 见到消息行就停会再次选中 wu-gateway，让这个 bug 自我延续下去。
    #[test]
    fn model_change_beats_later_message_rows() {
        let dir = std::env::temp_dir().join("omp-model-event-first");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("event-first.jsonl");
        let mut text = format!("{}\n", model_change_line("wu-gateway/deepseek-v4.1-flash"));
        pad_to(
            &mut text,
            (MODEL_HEAD_WINDOW as usize) + 4096,
            "x".repeat(120).as_str(),
        );
        text.push_str(&model_change_line("stepFun/step-5-preview"));
        text.push('\n');
        for _ in 0..3 {
            text.push_str(&assistant_msg_line("wu-gateway", "deepseek-v4.1-flash"));
            text.push('\n');
        }
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "stepFun/step-5-preview",
            "model_change 是用户意图的直接记录，消息行只是历史回放"
        );
        let _ = fs::remove_file(&path);
    }

    /// 跨段边界的 model_change 行不能被丢掉（本机 01a16cb7 的真实故障形态：
    /// 事件行起于 191285、止于 191503，正好跨在 256KiB 段边界 191457 上）。
    ///
    /// 坐标从**文件尾**量：第一段是 `[size-BAND, size)`，边界在 `size-BAND`。
    /// 事件必须骑在这个边界上，且落在 64KiB 头部窗口之外——否则头部兜底会掩盖
    /// 跨段丢行的问题。
    #[test]
    fn model_change_across_band_boundary_is_found() {
        let dir = std::env::temp_dir().join("omp-model-band-edge");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("edge.jsonl");

        let event = model_change_line("stepFun/step-5-preview");
        let event_start = 437_800usize;
        // 尾部长度取 262100：让边界 `size-BAND` 恰好落在事件行内部
        let tail_len = 262_100usize;

        let mut text = format!("{}\n", model_change_line("wu-gateway/deepseek-v4.1-flash"));
        // 用一条长填充行把位置推到 event_start（末尾补 '\n'，事件才独立成行）
        let pad = event_start - text.len();
        text.push_str(&"x".repeat(pad - 1));
        text.push('\n');
        assert_eq!(text.len(), event_start);
        text.push_str(&event);
        text.push('\n');
        text.push_str(&"y".repeat(tail_len));

        let size = write_text_file(&path, &text);
        let boundary = (size - MODEL_BAND) as usize;
        assert!(
            event_start < boundary && event_start + event.len() > boundary,
            "事件行必须横跨段边界（start={event_start}, end={}, boundary={boundary}）",
            event_start + event.len()
        );
        assert!(
            event_start as u64 > MODEL_HEAD_WINDOW,
            "事件必须落在头部窗口之外"
        );
        assert_eq!(
            read_last_model_change(&path, size),
            "stepFun/step-5-preview",
            "横跨段边界的事件行必须拼回来，不能两段各丢一半"
        );
        let _ = fs::remove_file(&path);
    }

    /// 超长行（比一整段还长）同样不能丢：段内找不到换行点时继续向前读。
    #[test]
    fn event_inside_line_longer_than_band_is_found() {
        let dir = std::env::temp_dir().join("omp-model-longline");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("longline.jsonl");
        let mut text = format!("{}\n", model_change_line("wu-gateway/deepseek-v4.1-flash"));
        // 一行 600KB 的正文（模拟大工具结果），事件落在它后面
        text.push_str(&format!("{}\n", "y".repeat(600 * 1024)));
        text.push_str(&model_change_line("stepFun/step-5-preview"));
        text.push('\n');
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "stepFun/step-5-preview",
            "比一段还长的行不得让扫描迷失"
        );
        let _ = fs::remove_file(&path);
    }

    /// 整个文件都没有 model_change 时用消息行兜底：`--model` 启动的会话
    /// 不写 model_change 事件，本机 283 个会话里 93 个属于这类。
    ///
    /// 头部也不能放事件——否则扫描触顶后回落头部会先取到它，测不到兜底分支。
    #[test]
    fn message_row_is_used_when_no_event_at_all() {
        let dir = std::env::temp_dir().join("omp-model-msg-fallback");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("msg.jsonl");
        // 头部只有会话头，全文无事件；文件超过一个 BAND，确认不是「小文件捷径」
        let mut text = String::from("{\"type\":\"session\",\"id\":\"a\"}\n");
        pad_to(
            &mut text,
            (MODEL_BAND as usize) + 4096,
            "x".repeat(120).as_str(),
        );
        text.push_str(&assistant_msg_line("wu-gateway", "deepseek-v4.1-flash"));
        text.push('\n');
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "wu-gateway/deepseek-v4.1-flash",
            "全文无事件时用消息行兜底"
        );
        let _ = fs::remove_file(&path);
    }

    /// 消息行没有 provider 时不能猜归属：拼出来的 `id/id` 会让前端 --model 落到
    /// 错误的 provider 上（omp 目录里 provider 与 id 同名时尤其如此）。
    /// 这种行不构成证据，扫描继续向前，最终取到头部的 model_change。
    #[test]
    fn message_row_without_provider_is_ignored() {
        let dir = std::env::temp_dir().join("omp-model-msg-noprov");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("noprov.jsonl");
        let mut text = format!("{}\n", model_change_line("zhipu-coding-plan/glm-5.3"));
        pad_to(
            &mut text,
            (MODEL_BAND as usize) + 4096,
            "x".repeat(120).as_str(),
        );
        text.push_str(
            "{\"type\":\"message\",\"id\":\"m1\",\"message\":{\"role\":\"assistant\",\"content\":[],\"model\":\"deepseek-v4.1-flash\"}}\n",
        );
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "zhipu-coding-plan/glm-5.3",
            "无 provider 的消息行不构成证据，应继续向前取到 model_change"
        );
        let _ = fs::remove_file(&path);
    }

    /// 头部窗口没有记录时才落到尾部窗口：中途切模型的记录要能被取到。
    #[test]
    fn model_change_only_in_tail_window_is_found() {
        let dir = std::env::temp_dir().join("omp-model-tail-only");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("tail.jsonl");
        // 头部只有会话头，之后垫满超过头部窗口的填充，尾部放 model_change
        let mut text = String::from("{\"type\":\"session\",\"id\":\"a\"}\n");
        pad_to(
            &mut text,
            (MODEL_HEAD_WINDOW as usize) + 4096,
            "x".repeat(120).as_str(),
        );
        text.push_str(&model_change_line("wu-gateway/deepseek-v4.1-flash"));
        text.push('\n');
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "wu-gateway/deepseek-v4.1-flash",
            "头部窗口空时必须落到尾部窗口"
        );
        let _ = fs::remove_file(&path);
    }

    /// 头部窗口兜底：model_change 只在文件前部、文件又远超扫描上限时，
    /// 旧实现（只读尾部 256KiB）返回空串，前端拿不到记录模型 → `--resume` 必抛
    /// `Could not restore model`，打开历史会话启动即退。
    ///
    /// 真实数据里这类会话占 302/429（本机实测）：模型记录全在头部 64KiB 内，
    /// 而文件动辄几 MB。
    #[test]
    fn model_change_only_in_head_window_is_found() {
        let dir = std::env::temp_dir().join("omp-model-head");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("head.jsonl");
        let mut text = format!("{}\n", model_change_line("stepFun/step-5-preview"));
        // 之后全是无事件的正文，且远超扫描上限：只有头部那条可用
        pad_to(
            &mut text,
            (MODEL_TAIL_LIMIT as usize) + 4096,
            "y".repeat(200).as_str(),
        );
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "stepFun/step-5-preview",
            "头部窗口必须兜住「只有启动时一条、文件很大」的会话"
        );
        let _ = fs::remove_file(&path);
    }

    /// 扫描上限内的最后一条事件赢：同一份文件里靠后的那条才是用户最后用的。
    /// 守护分段扫描「从尾向前、命中即停」的方向没有写反。
    #[test]
    fn scan_from_tail_backwards_finds_nearest_event() {
        let dir = std::env::temp_dir().join("omp-model-direction");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("dir.jsonl");
        // 头部一条、距尾一个 BAND 处一条：应取后者（更靠近用户最后的使用）
        let mut text = format!("{}\n", model_change_line("zhipu-coding-plan/glm-5.3"));
        pad_to(
            &mut text,
            (MODEL_BAND as usize) + 4096,
            "z".repeat(200).as_str(),
        );
        text.push_str(&model_change_line("wu-gateway/deepseek-v4.1-flash"));
        text.push('\n');
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "wu-gateway/deepseek-v4.1-flash",
            "靠近尾部的那条才是最后使用的"
        );
        let _ = fs::remove_file(&path);
    }

    /// 事件落在两个 BAND 交界处：分段扫描必须靠窗口内比较选中正确那条，
    /// 不能因为「第一段就命中」而漏掉同一段里更晚的事件。
    #[test]
    fn event_spanning_band_boundary_is_resolved() {
        let dir = std::env::temp_dir().join("omp-model-boundary");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("boundary.jsonl");
        // 一个 BAND 的整数倍附近放一条，之后再放一条更晚的
        let mut text = format!("{}\n", model_change_line("zhipu-coding-plan/glm-5.3"));
        pad_to(&mut text, MODEL_BAND as usize, "q".repeat(200).as_str());
        text.push_str(&model_change_line("wu-gateway/hy4-preview-f"));
        text.push('\n');
        pad_to(
            &mut text,
            (MODEL_BAND as usize) * 2,
            "w".repeat(200).as_str(),
        );
        text.push_str(&model_change_line("stepFun/step-5-preview"));
        text.push('\n');
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "stepFun/step-5-preview",
            "分段边界处仍要取到位置最晚的那条"
        );
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn truncated_first_line_of_window_does_not_break_parse() {
        let dir = std::env::temp_dir().join("omp-model-halfline");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("halfline.jsonl");
        // 让 seek 落在一行中间，窗口首行必然是半行 JSON
        let mut text = String::new();
        pad_to(&mut text, (MODEL_BAND as usize) + 1024, "0123456789abcdef");
        text.push_str(&model_change_line("zcode-plan/glm-5.3-flash"));
        text.push('\n');
        let size = write_text_file(&path, &text);
        assert_eq!(
            read_last_model_change(&path, size),
            "zcode-plan/glm-5.3-flash",
            "半行首部不得影响后面完整行的解析"
        );
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn no_model_change_yields_empty_string() {
        let dir = std::env::temp_dir().join("omp-model-none");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("none.jsonl");
        let size = write_text_file(&path, "{\"type\":\"session\",\"id\":\"x\"}\n");
        assert_eq!(read_last_model_change(&path, size), "");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn empty_file_yields_empty_string() {
        assert_eq!(
            read_last_model_change(&PathBuf::from("nonexistent.jsonl"), 0),
            ""
        );
    }

    /// 非 model_change 的事件行即使带 model 字段也不能被采纳
    #[test]
    fn other_event_types_are_ignored() {
        let dir = std::env::temp_dir().join("omp-model-other");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("other.jsonl");
        let text = "{\"type\":\"session\",\"id\":\"a\",\"model\":\"x/y\"}\n\
                    {\"type\":\"message\",\"model\":\"m/n\"}\n\
                    {\"type\":\"model_change\",\"model\":\"real/one\"}\n"
            .to_string();
        let size = write_text_file(&path, &text);
        assert_eq!(read_last_model_change(&path, size), "real/one");
        let _ = fs::remove_file(&path);
    }

    fn msg_line_stub(_role: &str) -> String {
        "{\"type\":\"message\"}".to_string()
    }

    /// 构造一行 jsonl：type=message，message.role=...，可选 usage / completedAt / model
    fn msg_line(role: &str, ts: u64, total_tokens: u64, completed: Option<u64>) -> String {
        msg_line_with_model(role, ts, total_tokens, completed, "")
    }

    /// 同上，但带 `message.model`（会话级按模型分布的来源）
    fn msg_line_with_model(
        role: &str,
        ts: u64,
        total_tokens: u64,
        completed: Option<u64>,
        model: &str,
    ) -> String {
        let completed = completed
            .map(|value| format!(",\"completedAt\":{value}"))
            .unwrap_or_default();
        let model = if model.is_empty() {
            String::new()
        } else {
            format!(",\"model\":\"{model}\"")
        };
        format!(
            "{{\"type\":\"message\",\"timestamp\":\"2026-09-28T10:00:00.000Z\",\"message\":{{\"role\":\"{role}\",\"timestamp\":{ts}{model},\"usage\":{{\"input\":100,\"output\":20,\"cacheRead\":5,\"cacheWrite\":1,\"totalTokens\":{total_tokens}}}{completed}}}}}"
        )
    }

    fn write_lines(path: &std::path::Path, lines: &[String]) {
        let mut text = String::new();
        for line in lines {
            text.push_str(line);
            text.push('\n');
        }
        std::fs::write(path, text).expect("写入测试会话文件");
    }

    fn temp_path(name: &str) -> std::path::PathBuf {
        let mut path = std::env::temp_dir();
        path.push(format!("ompdesktop-usage-test-{name}.jsonl"));
        path
    }

    /// 回归：`completedAt` 是 camelCase，漏 rename 时静默退回 `timestamp`（请求开始时刻）。
    ///
    /// 现场故障：228 个真实会话文件里 `completedAt` 出现 3 万次、`completed_at` 0 次，
    /// 于是每条 assistant 的结束证据都退回到开始时刻。实测 164 个单回答轮按
    /// `timestamp` 算中位数 161 ms、按 `completedAt` 中位数 6948 ms——轮时长被压到
    /// 真实值的十分之一以下，累计用时与平均 tok/s 双双失真。
    ///
    /// 夹具必须让 `completedAt` 与 `timestamp` **取不同值**，否则两种解析结果相同，
    /// 这条 bug 在任何断言下都能过（原夹具正是如此）。
    #[test]
    fn usage_scan_reads_camel_case_completed_at() {
        let path = temp_path("completed-at");
        write_lines(
            &path,
            &[
                msg_line("user", 1_000, 0, None),
                // 请求开始 4_000，回答完成 31_000：轮时长应是 30s，不是 3s
                msg_line("assistant", 4_000, 500, Some(31_000)),
            ],
        );

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("扫描应成功");

        assert_eq!(
            usage.total_elapsed_ms(),
            30_000,
            "结束证据必须取 completedAt；退回 timestamp 会算成 3s"
        );
    }

    /// 回归：`reasoningTokens` 同样是 camelCase（实测 3 万条 usage 中 9846 条带该键，
    /// `reasoning` 0 条）。漏 rename 时 reasoning 恒为 0，面板推理占比永远空白。
    #[test]
    fn usage_scan_reads_camel_case_reasoning_tokens() {
        let path = temp_path("reasoning");
        let line = "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"timestamp\":1000,\
                    \"completedAt\":2000,\"usage\":{\"input\":10,\"output\":100,\
                    \"reasoningTokens\":42,\"totalTokens\":110}}}"
            .to_string();
        write_lines(&path, &[msg_line("user", 500, 0, None), line]);

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("扫描应成功");

        assert_eq!(
            usage.reasoning, 42,
            "reasoningTokens 必须被读到，否则推理统计恒为 0"
        );
        // 分布口径同源
        let entry = usage.by_model.first();
        assert_eq!(
            entry.map(|item| item.reasoning),
            None,
            "该行没有 model，不进分布"
        );
    }

    /// 回归：user 行 timestamp 缺失/为 0 时不能开轮。
    ///
    /// `end` 是真实 epoch 毫秒（约 1.79e12），拿 0 当起点会让这一轮贡献 τ，
    /// 且账本只增量累加、不再重算——累计用时被永久污染。
    #[test]
    fn usage_scan_skips_turn_without_user_timestamp() {
        let path = temp_path("no-user-ts");
        let user_without_ts = "{\"type\":\"message\",\"message\":{\"role\":\"user\"}}".to_string();
        write_lines(
            &path,
            &[
                user_without_ts,
                msg_line("assistant", 5_000, 100, Some(9_000)),
            ],
        );

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("扫描应成功");

        assert_eq!(usage.elapsed_ms, 0, "没有起点就不该累计");
        assert_eq!(usage.total_elapsed_ms(), 0);
        assert_eq!(usage.total_tokens, 100, "token 照常累计，只是不计时");
    }

    #[test]
    fn usage_scan_sums_every_assistant_turn() {
        let path = temp_path("sum");
        write_lines(
            &path,
            &[
                msg_line("user", 1_000, 0, None),
                msg_line("assistant", 4_000, 700, Some(4_000)),
                // 同轮的第二个 assistant（工具往返）：单独计 token，轮时长取最晚时刻
                msg_line("assistant", 9_000, 300, Some(9_000)),
                msg_line("user", 20_000, 0, None),
                msg_line("assistant", 21_000, 500, Some(21_000)),
                // 压缩条目不参与统计
                "{\"type\":\"compaction\",\"timestamp\":\"2026-09-28T12:00:00.000Z\"}".to_string(),
            ],
        );

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("扫描应成功");

        assert_eq!(usage.turns, 3);
        assert_eq!(usage.total_tokens, 1500);
        assert_eq!(usage.input, 300);
        assert_eq!(usage.cache_read, 15);
        // 第一轮 1000→9000 = 8s 已结算；第二轮 20000→21000 = 1s 仍是当前轮。
        // 账本只落已结算部分，界面读的是两者之和。
        assert_eq!(usage.elapsed_ms, 8_000);
        assert_eq!(usage.total_elapsed_ms(), 9_000);
    }

    /// 回归：当前轮必须跨增量扫描延续。
    ///
    /// 现场故障：一条 user 提问落在扫描窗口 A，几百条 assistant 落在窗口 B。
    /// 旧实现每轮扫描都新建游标、末尾 flush，B 里那些行看不到 user 行 → 整轮
    /// 计时丢失，30 分钟会话的 `elapsed_ms` 只有 6 秒；平均速度 = 输出 token ÷ 6s
    /// 于是显示成 26175 tok/s，「本会话用时」也冻在 6 秒。
    #[test]
    fn open_turn_survives_incremental_scans() {
        let path = temp_path("open-turn");
        // 窗口 A：只有提问
        write_lines(&path, &[msg_line("user", 1_000, 0, None)]);
        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("首扫");
        assert_eq!(usage.elapsed_ms, 0);
        assert_eq!(usage.total_elapsed_ms(), 0, "尚无回答，不计时");

        // 窗口 B：同一轮的工具往返（分两次追加，模拟多个扫描周期）
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str(&format!(
            "{}\n",
            msg_line("assistant", 5_000, 100, Some(5_000))
        ));
        std::fs::write(&path, &text).unwrap();
        scan_usage_from(&path, &mut usage).expect("增量扫描 1");
        for _ in 0..5 {
            // 多个增量批次不应把同一轮反复结算
            scan_usage_from(&path, &mut usage).expect("空增量");
        }
        assert_eq!(usage.elapsed_ms, 0, "下一问到来前不结算");
        assert_eq!(usage.total_elapsed_ms(), 4_000, "当前轮按最新证据实时累计");

        text.push_str(&format!(
            "{}\n",
            msg_line("assistant", 31_000, 200, Some(31_000))
        ));
        std::fs::write(&path, &text).unwrap();
        scan_usage_from(&path, &mut usage).expect("增量扫描 2");

        // 扫描器实例化重建（等价于应用重启后读账本）也必须延续
        assert_eq!(usage.elapsed_ms, 0);
        assert_eq!(
            usage.total_elapsed_ms(),
            30_000,
            "整轮 1000→31000 一口算出，不碎成片段"
        );

        // 下一问到来才结算，且只结算一次
        text.push_str(&format!("{}\n", msg_line("user", 40_000, 0, None)));
        std::fs::write(&path, &text).unwrap();
        scan_usage_from(&path, &mut usage).expect("结算扫描");
        assert_eq!(usage.elapsed_ms, 30_000);
        assert_eq!(usage.total_elapsed_ms(), 30_000);
        scan_usage_from(&path, &mut usage).expect("重复扫描");
        assert_eq!(usage.elapsed_ms, 30_000, "重复扫描不得重复结算");
    }

    #[test]
    fn usage_scan_splits_totals_by_model() {
        let path = temp_path("by-model");
        write_lines(
            &path,
            &[
                msg_line("user", 1_000, 0, None),
                // 同一模型两轮（工具往返拆成两条 assistant）
                msg_line_with_model(
                    "assistant",
                    2_000,
                    700,
                    Some(2_000),
                    "zhipu-coding-plan/glm-5.3",
                ),
                msg_line_with_model(
                    "assistant",
                    3_000,
                    300,
                    Some(3_000),
                    "zhipu-coding-plan/glm-5.3",
                ),
                msg_line("user", 5_000, 0, None),
                // 中途换了模型
                msg_line_with_model(
                    "assistant",
                    6_000,
                    500,
                    Some(6_000),
                    "wu-gateway/deepseek-v4.1",
                ),
                // 老行没有 model 字段：进总量，但不进模型分布（避免出现一个假的 'unknown' 分项）
                msg_line("assistant", 8_000, 400, Some(8_000)),
            ],
        );

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("扫描应成功");

        assert_eq!(usage.turns, 4);
        assert_eq!(usage.total_tokens, 1900);
        assert_eq!(usage.by_model.len(), 2, "只有带 model 的行进分布");

        let glm = usage
            .by_model
            .iter()
            .find(|entry| entry.model == "zhipu-coding-plan/glm-5.3")
            .expect("应有 glm 分项");
        assert_eq!(glm.turns, 2);
        assert_eq!(glm.total_tokens, 1000);

        let deepseek = usage
            .by_model
            .iter()
            .find(|entry| entry.model == "wu-gateway/deepseek-v4.1")
            .expect("应有 deepseek 分项");
        assert_eq!(deepseek.turns, 1);
        assert_eq!(deepseek.total_tokens, 500);

        // 分布是总量的子集：加起来不能超过总量（缺 model 的那 400 不会被摊到任何人头上）
        let by_model_sum: u64 = usage.by_model.iter().map(|entry| entry.total_tokens).sum();
        assert_eq!(by_model_sum, 1500);
        assert!(by_model_sum <= usage.total_tokens);
    }

    #[test]
    fn usage_scan_is_incremental_and_never_double_counts() {
        let path = temp_path("incremental");
        write_lines(
            &path,
            &[
                msg_line("user", 1_000, 0, None),
                msg_line("assistant", 2_000, 400, Some(2_000)),
            ],
        );

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("首次扫描");
        assert_eq!(usage.total_tokens, 400);
        let first_offset = usage.bytes_scanned;
        assert!(first_offset > 0);

        // 没有新内容：重复扫不应翻倍
        scan_usage_from(&path, &mut usage).expect("重复扫描");
        assert_eq!(usage.total_tokens, 400);
        assert_eq!(usage.bytes_scanned, first_offset);

        // 追加一轮：只读新增的字节
        let mut text = std::fs::read_to_string(&path).expect("读取");
        text.push_str(&format!("{}\n", msg_line("user", 5_000, 0, None)));
        text.push_str(&format!(
            "{}\n",
            msg_line("assistant", 6_000, 250, Some(6_000))
        ));
        std::fs::write(&path, text).expect("追加");

        scan_usage_from(&path, &mut usage).expect("增量扫描");
        assert_eq!(usage.turns, 2);
        assert_eq!(usage.total_tokens, 650);
        assert!(usage.bytes_scanned > first_offset);
    }

    #[test]
    fn usage_scan_ignores_half_written_last_line() {
        let path = temp_path("partial");
        // 最后一行没有换行 = omp 还在写，等下次再算
        let mut text = format!("{}\n", msg_line("user", 1_000, 0, None));
        text.push_str(&msg_line("assistant", 2_000, 999, Some(2_000)));
        std::fs::write(&path, text).expect("写入");

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("扫描");

        assert_eq!(usage.turns, 0);
        assert_eq!(usage.total_tokens, 0);
        // 偏移停在最后一个完整行尾，半行留给下次
        assert_eq!(
            usage.bytes_scanned as usize,
            std::fs::read_to_string(&path).unwrap().len()
                - msg_line("assistant", 2_000, 999, Some(2_000)).len()
        );
    }

    #[test]
    fn corrupted_ledger_degrades_to_full_rescan() {
        // 应用在写账本途中被强杀 → 半截 JSON。解析失败必须退化成空账本，
        // 而不是带着残缺数据继续算（那会让统计悄悄错掉）。
        for broken in [
            "{\"version\":1,\"by_session\":{\"a\":{\"total_token", // 截断在字段中间
            "",                                                    // 空文件
            "not json at all",
            "{\"version\":999,\"by_session\":{}}", // 版本不符
        ] {
            let ledger = parse_ledger(broken);
            assert!(
                ledger.by_session.is_empty(),
                "坏数据 {broken:?} 应当退化成空账本，实际 {:?}",
                ledger.by_session
            );
        }

        // 空账本 + 全量扫 = 正确结果（账本是可重算的缓存，丢了只是慢）
        let path = temp_path("corrupt");
        write_lines(
            &path,
            &[
                msg_line("user", 1_000, 0, None),
                msg_line("assistant", 2_000, 400, Some(2_000)),
            ],
        );
        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("空账本下全量扫");
        assert_eq!(usage.total_tokens, 400);
    }

    #[test]
    fn usage_scan_survives_appended_data_after_a_crash() {
        // 模拟：会话跑了 100 轮 → 应用被杀 → 重开后增量续读
        let path = temp_path("resume");
        let mut text = String::new();
        for round in 0..100u64 {
            text.push_str(&format!("{}\n", msg_line("user", round * 1000, 0, None)));
            text.push_str(&format!(
                "{}\n",
                msg_line(
                    "assistant",
                    round * 1000 + 500,
                    300,
                    Some(round * 1000 + 500)
                )
            ));
        }
        std::fs::write(&path, text).expect("写入");

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("首扫");
        assert_eq!(usage.turns, 100);
        assert_eq!(usage.total_tokens, 30_000);
        let offset_after_crash = usage.bytes_scanned;

        // 重启后又跑了 5 轮
        let mut more = String::new();
        for round in 100..105u64 {
            more.push_str(&format!("{}\n", msg_line("user", round * 1000, 0, None)));
            more.push_str(&format!(
                "{}\n",
                msg_line(
                    "assistant",
                    round * 1000 + 500,
                    300,
                    Some(round * 1000 + 500)
                )
            ));
        }
        std::fs::write(
            &path,
            format!("{}{more}", std::fs::read_to_string(&path).unwrap()),
        )
        .expect("追加");

        // 续读只取新增那截：总量接着涨，不会重算前面 100 轮
        scan_usage_from(&path, &mut usage).expect("增量续读");
        assert_eq!(usage.turns, 105);
        assert_eq!(usage.total_tokens, 31_500);
        assert!(usage.bytes_scanned > offset_after_crash);
    }

    #[test]
    fn usage_scan_resets_when_file_shrinks() {
        let path = temp_path("shrink");
        write_lines(
            &path,
            &[
                msg_line("user", 1_000, 0, None),
                msg_line("assistant", 2_000, 400, Some(2_000)),
            ],
        );
        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("首次扫描");
        assert_eq!(usage.total_tokens, 400);

        // 文件被重写成更短的内容（旧偏移失效，必须从头来而不是错位解析）
        write_lines(
            &path,
            &[
                msg_line("user", 1_000, 0, None),
                msg_line("assistant", 1_500, 1, Some(1_500)),
            ],
        );
        scan_usage_from(&path, &mut usage).expect("重扫");

        assert_eq!(usage.total_tokens, 1);
    }

    #[test]
    fn usage_scan_resets_on_equal_length_rewrite() {
        let path = temp_path("rewrite");
        let first = vec![
            msg_line("user", 1_000, 0, None),
            msg_line("assistant", 2_000, 400, Some(2_000)),
        ];
        write_lines(&path, &first);
        let first_len = std::fs::metadata(&path).unwrap().len();

        let mut usage = SessionUsage::default();
        scan_usage_from(&path, &mut usage).expect("首次扫描");
        assert_eq!(usage.total_tokens, 400);

        // 等长重写：所有字段位数相同，文件长度一模一样，只靠 size 检测不出来。
        // 必须靠 mtime 兜住，否则增量偏移会指到重写后内容的错误位置。
        // 等长重写前让 mtime 真的往前走：Linux 内核时钟按 tick  granularity
        // （1~10ms 量级）落 mtime，紧接着的两次写可能拿到同一时间戳，
        // 1ms 阈值的重写检测就失效。Windows NTFS 是 100ns 量级，无此问题。
        std::thread::sleep(std::time::Duration::from_millis(20));
        let second = vec![
            msg_line("user", 1_000, 0, None),
            msg_line("assistant", 3_000, 100, Some(3_000)),
        ];
        write_lines(&path, &second);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), first_len);

        scan_usage_from(&path, &mut usage).expect("等长重写后重扫");

        assert_eq!(usage.total_tokens, 100);
    }

    fn meta(file: &str, modified: f64, size: u64) -> SessionMeta {
        SessionMeta {
            id: format!("id-{file}"),
            title: format!("标题-{file}"),
            cwd: "F:/demo".to_string(),
            file: file.to_string(),
            timestamp: "2026-09-17T10-00-00Z".to_string(),
            modified,
            size,
            model: String::new(),
            parent_session: String::new(),
            owned: false,
            lean: false,
        }
    }

    #[test]
    fn lean_store_roundtrip_and_removal() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-lean-store-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        let path = dir.join("session-lean.json");
        set_lean_ids_at(&path, vec!["s1".into(), "s2".into()], true).expect("写入标记");
        let ids = read_lean_ids_at(&path);
        assert!(ids.contains("s1") && ids.contains("s2"));
        set_lean_ids_at(&path, vec!["s1".into()], false).expect("移除标记");
        let ids = read_lean_ids_at(&path);
        assert!(!ids.contains("s1"));
        assert!(ids.contains("s2"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn lean_store_corrupt_file_falls_back_to_empty() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-lean-corrupt-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        let path = dir.join("session-lean.json");
        std::fs::write(&path, "{ broken json").expect("写坏文件");
        assert!(read_lean_ids_at(&path).is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn annotate_lean_marks_only_listed_ids() {
        let mut sessions = vec![meta("a.jsonl", 2.0, 10), meta("b.jsonl", 1.0, 10)];
        let mut ids = HashSet::new();
        ids.insert(sessions[0].id.clone());
        annotate_lean_with(&mut sessions, &ids);
        assert!(sessions[0].lean);
        assert!(!sessions[1].lean);
    }

    #[test]
    fn subagent_detection_uses_prefix_and_path_parent() {
        let mut entry = meta("flat.jsonl", 1.0, 1);
        assert!(!entry.is_subagent(), "普通会话必须可见");

        entry.title = format!("{SUBAGENT_SESSION_PREFIX}workflow-actor:run:step");
        assert!(entry.is_subagent(), "标题前缀是桌面端约定证据");

        let mut forked = meta("fork.jsonl", 1.0, 1);
        forked.parent_session = "01a14858-fbe4-7000-8e7f-1016f4b68065".to_string();
        assert!(
            !forked.is_subagent(),
            "fork 的 parentSession 是 id，必须保持可见"
        );

        let mut nested = meta("nested.jsonl", 1.0, 1);
        nested.parent_session =
            r"C:\Users\t\.omp\agent\sessions\--b--\2026-10-17T02-37-58-260Z_x.jsonl".to_string();
        assert!(
            nested.is_subagent(),
            "路径型 parentSession = omp 原生子代理转录"
        );
    }

    /// resume 一次就在盘上多一个同内容副本（omp 的 --resume 会 fork 新文件），
    /// 侧栏表现为「同一个会话出现好几次」。折叠后每个家族只留最新一条。
    #[test]
    fn family_duplicates_collapse_to_the_newest_member() {
        let root = meta("root.jsonl", 500.0, 10);
        let mut first = meta("first.jsonl", 400.0, 10);
        first.id = "01a16454-345a-7000-b7db-e7836cb2291b".to_string();
        first.parent_session = "id-root.jsonl".to_string();
        let mut second = meta("second.jsonl", 300.0, 10);
        second.id = "01a16461-998f-7000-a70e-2e2c80849257".to_string();
        second.parent_session = "id-root.jsonl".to_string();
        // 与家族无关的会话：即使标题相同也不得被折叠
        let unrelated = meta("other.jsonl", 200.0, 10);

        let mut sessions = vec![root, first, second, unrelated];
        collapse_family_duplicates(&mut sessions);
        assert_eq!(
            sessions.iter().map(|s| s.file.as_str()).collect::<Vec<_>>(),
            vec!["root.jsonl", "other.jsonl"],
            "家族内只留最新（mtime 最大）那条，无关会话必须保留"
        );
    }

    /// 多级 fork（父 → 子 → 孙）同属一个家族，也要收到一条。
    #[test]
    fn nested_family_chain_collapses_to_one_entry() {
        let root = meta("root.jsonl", 100.0, 10);
        let mut middle = meta("middle.jsonl", 300.0, 10);
        middle.id = "mid".to_string();
        middle.parent_session = "id-root.jsonl".to_string();
        let mut leaf = meta("leaf.jsonl", 200.0, 10);
        leaf.id = "leaf".to_string();
        leaf.parent_session = "mid".to_string();

        let mut sessions = vec![middle, root, leaf];
        collapse_family_duplicates(&mut sessions);
        assert_eq!(sessions.len(), 1, "三级链只留一条");
        assert_eq!(sessions[0].file, "middle.jsonl", "留 mtime 最大的那条");
    }

    /// 没有 parentSession 时不得做任何折叠（普通列表原样返回）。
    #[test]
    fn no_parent_links_means_no_collapse() {
        let mut sessions = vec![
            meta("a.jsonl", 300.0, 10),
            meta("b.jsonl", 200.0, 10),
            meta("c.jsonl", 100.0, 10),
        ];
        collapse_family_duplicates(&mut sessions);
        assert_eq!(sessions.len(), 3);
    }

    /// 用户主动 fork 出来的会话同样是 id 型 parentSession：同源内容折叠成一条，
    /// 根会话仍在（家族里最新的一条），不会把用户的分叉整个吞掉。
    #[test]
    fn user_fork_keeps_the_newest_branch_only() {
        let root = meta("root.jsonl", 100.0, 10);
        let mut branch = meta("branch.jsonl", 900.0, 10);
        branch.id = "branch".to_string();
        branch.parent_session = "id-root.jsonl".to_string();

        let mut sessions = vec![branch, root];
        collapse_family_duplicates(&mut sessions);
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].file, "branch.jsonl", "分支比根更新时留分支");
    }

    /// parentSession 成环（异常数据）必须收敛，不能死循环。
    #[test]
    fn cyclic_parent_links_terminate() {
        let mut a = meta("a.jsonl", 300.0, 10);
        a.id = "a".to_string();
        a.parent_session = "b".to_string();
        let mut b = meta("b.jsonl", 200.0, 10);
        b.id = "b".to_string();
        b.parent_session = "a".to_string();

        let mut sessions = vec![a, b];
        collapse_family_duplicates(&mut sessions);
        assert_eq!(sessions.len(), 1, "环状链按同一家族处理，只留一条");
    }

    /// 回归：成环时家族根必须与**入口无关**。
    ///
    /// 曾经按「走满上限时的最后一个节点」定根，同一环从不同节点进入会得到不同根，
    /// 折叠与副本清单都把家族拆成两组——折叠漏项、回收站漏报。现在取环上字典序
    /// 最小者，任何入口都收敛到同一值。
    #[test]
    fn family_root_is_entry_point_independent_on_cycles() {
        let parents: HashMap<String, String> = HashMap::from([
            ("a".to_string(), "b".to_string()),
            ("b".to_string(), "c".to_string()),
            ("c".to_string(), "a".to_string()),
        ]);

        let mut memo = HashMap::new();
        let from_a = family_root_of("a", &parents, &mut memo);
        let mut memo2 = HashMap::new();
        let from_b = family_root_of("b", &parents, &mut memo2);
        let mut memo3 = HashMap::new();
        let from_c = family_root_of("c", &parents, &mut memo3);

        assert_eq!(from_a, from_b, "同一环从 a 与 b 进入必须同根");
        assert_eq!(from_b, from_c, "同一环从 b 与 c 进入必须同根");
        assert_eq!(from_a, "a", "环上字典序最小的 id 作为根");
    }

    /// 回归：超长链（异常数据）也不得与入口相关地给出不同根。
    ///
    /// 曾经有 64 层走查上限，超过后截断点随入口漂移；现在改成环检测 + 无深度上限，
    /// 链上任意入口都走到同一个末端。
    #[test]
    fn family_root_is_entry_point_independent_on_long_chains() {
        let mut parents: HashMap<String, String> = HashMap::new();
        // 100 层链：n0 <- n1 <- ... <- n99（n99 是根）
        for index in 0..100 {
            parents.insert(format!("n{index:02}"), format!("n{:02}", index + 1));
        }

        let mut memo = HashMap::new();
        let from_head = family_root_of("n00", &parents, &mut memo);
        let mut memo2 = HashMap::new();
        let from_middle = family_root_of("n50", &parents, &mut memo2);
        let mut memo3 = HashMap::new();
        let from_tail = family_root_of("n99", &parents, &mut memo3);

        assert_eq!(from_head, "n100", "链头走到链尾根");
        assert_eq!(from_head, from_middle, "链中与链头必须同根");
        assert_eq!(from_head, from_tail, "链尾自身即根");
    }

    /// 副本清单（回收站「重复副本」分区）必须与折叠口径互为补集：
    /// 折叠留下的 + 被折叠掉的 = 全部可见会话，且副本条目带着「保留的是哪条」。
    #[test]
    fn duplicate_report_lists_exactly_the_folded_entries() {
        let root = meta("root.jsonl", 500.0, 10);
        let mut first = meta("first.jsonl", 400.0, 10);
        first.id = "kid1".to_string();
        first.parent_session = "id-root.jsonl".to_string();
        let mut second = meta("second.jsonl", 300.0, 10);
        second.id = "kid2".to_string();
        second.parent_session = "id-root.jsonl".to_string();
        let unrelated = meta("other.jsonl", 200.0, 10);

        let sessions = vec![root, first, second, unrelated];
        let duplicates = report_session_duplicates(&sessions);

        assert_eq!(duplicates.len(), 2, "两个 fork 副本都应被报告");
        assert_eq!(duplicates[0].session.file, "first.jsonl");
        assert_eq!(duplicates[1].session.file, "second.jsonl");
        for entry in &duplicates {
            assert_eq!(entry.kept_file, "root.jsonl", "保留条目必须是家族最新那条");
            assert_eq!(entry.kept_id, "id-root.jsonl");
        }

        // 折叠与报告互补：两边并起来就是原始可见集合
        let mut collapsed = sessions.clone();
        collapse_family_duplicates(&mut collapsed);
        assert_eq!(collapsed.len() + duplicates.len(), sessions.len());
    }

    /// 没有 parentSession 的普通列表：副本清单必须为空（不能把无关会话算成副本）。
    #[test]
    fn duplicate_report_empty_without_parent_links() {
        let sessions = vec![meta("a.jsonl", 300.0, 10), meta("b.jsonl", 200.0, 10)];
        assert!(report_session_duplicates(&sessions).is_empty());
    }

    /// 子智能体会话不得进副本清单（它们本就不在侧栏，谈不上「折叠」）。
    #[test]
    fn duplicate_report_skips_subagent_sessions() {
        let root = meta("root.jsonl", 500.0, 10);
        let mut nested = meta("nested.jsonl", 400.0, 10);
        nested.id = "kid".to_string();
        nested.parent_session = r"C:\Users\t\.omp\agent\sessions\--b--\x.jsonl".to_string();

        let mut sessions = vec![root, nested];
        retain_visible(&mut sessions);
        assert!(report_session_duplicates(&sessions).is_empty());
    }

    /// 临时根目录：`<root>/<bucket>/` + 可选嵌套转录目录
    fn prune_fixture(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "ompdesktop-prune-{name}-{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("--demo--")).expect("建桶目录");
        root
    }

    /// 把文件 mtime 推到 `secs_ago` 秒前（`File::set_times` 自 Rust 1.75 稳定）
    fn set_mtime_ago(path: &Path, secs_ago: u64) {
        let when = std::time::SystemTime::now() - Duration::from_secs(secs_ago);
        let file = fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("打开待改时间文件");
        file.set_times(fs::FileTimes::new().set_modified(when))
            .expect("设置 mtime");
    }

    fn session_line(title: &str, parent: Option<&str>) -> String {
        let parent_field = parent
            .map(|value| format!(",\"parentSession\":\"{}\"", value.replace('\\', "\\\\")))
            .unwrap_or_default();
        format!(
            "{{\"type\":\"title\",\"v\":1,\"title\":\"{title}\",\"source\":\"user\"}}\n\
             {{\"type\":\"session\",\"version\":3,\"id\":\"id-{title}\",\"timestamp\":\"2026-10-17T02-37-58-260Z\",\"cwd\":\"F:/demo\"{parent_field}}}\n"
        )
    }

    #[test]
    fn session_dir_name_guard_accepts_only_session_dirs() {
        assert!(is_session_dir_name(Path::new(
            "/root/--demo--/2026-10-18T07-30-41-966Z_01a14dad-07da-7000-b8a3-66320f93d856"
        )));
        for other in [
            "/root/--demo--/tmp",
            "/root/--demo--/.cache",
            "/root/--demo--/2026-10-18-07-30-41-966Z_01a14dad",
            "/root/--demo--/local",
        ] {
            assert!(
                !is_session_dir_name(Path::new(other)),
                "非会话目录不得被当成会话目录清理：{other}"
            );
        }
    }

    #[test]
    fn prune_removes_stale_subagent_sessions_only() {
        let root = prune_fixture("mixed");
        let bucket = root.join("--demo--");
        let ttl = SUBAGENT_SESSION_TTL_SECS;

        // 平铺的代理会话（标题带前缀）：旧 → 删，新 → 留
        let stale_flat = bucket.join("stale.jsonl");
        fs::write(
            &stale_flat,
            session_line(&format!("{SUBAGENT_SESSION_PREFIX}run"), None),
        )
        .unwrap();
        set_mtime_ago(&stale_flat, 2 * 86_400);
        let fresh_flat = bucket.join("fresh.jsonl");
        fs::write(
            &fresh_flat,
            session_line(&format!("{SUBAGENT_SESSION_PREFIX}run"), None),
        )
        .unwrap();

        // 普通会话即使很旧也必须保留
        let user_session = bucket.join("user.jsonl");
        fs::write(&user_session, session_line("用户会话", None)).unwrap();
        set_mtime_ago(&user_session, 30 * 86_400);

        // fork 出来的会话（id 型 parentSession）即使很旧也必须保留
        let fork = bucket.join("fork.jsonl");
        fs::write(
            &fork,
            session_line("分叉会话", Some("01a14858-fbe4-7000-8e7f-1016f4b68065")),
        )
        .unwrap();
        set_mtime_ago(&fork, 30 * 86_400);

        let outcome = prune_subagent_sessions(&root, now_secs(), ttl);
        assert_eq!(outcome.removed_files, 1, "只应删掉过期的代理会话");
        assert!(!stale_flat.exists(), "过期代理会话应被删除");
        assert!(fresh_flat.exists(), "24 小时内的代理会话必须保留");
        assert!(user_session.exists(), "普通会话不参与清理");
        assert!(fork.exists(), "fork 会话不参与清理");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn prune_clears_nested_transcripts_but_keeps_artifacts() {
        let root = prune_fixture("nested");
        let bucket = root.join("--demo--");
        // 真实落盘形态：转录直接位于 `<bucket>/<父会话目录>/*.jsonl`
        let with_artifact =
            bucket.join("2026-10-17T02-37-58-260Z_01a147b9-2472-7000-a3c0-d0c87910a66d");
        let only_transcript =
            bucket.join("2026-10-16T01-35-53-240Z_01a14259-f197-7000-8faa-02a4e93101c8f");
        fs::create_dir_all(&with_artifact).unwrap();
        fs::create_dir_all(&only_transcript).unwrap();
        let parent_header =
            bucket.join("2026-10-17T02-37-58-260Z_01a147b9-2472-7000-a3c0-d0c87910a66d.jsonl");

        let stale = with_artifact.join("Scout.jsonl");
        fs::write(
            &stale,
            session_line("", Some(parent_header.to_string_lossy().as_ref())),
        )
        .unwrap();
        set_mtime_ago(&stale, 2 * 86_400);
        let artifact = with_artifact.join("Scout.md");
        fs::write(&artifact, "# 报告").unwrap();

        let stale_only = only_transcript.join("Audit.jsonl");
        fs::write(
            &stale_only,
            session_line("", Some(parent_header.to_string_lossy().as_ref())),
        )
        .unwrap();
        set_mtime_ago(&stale_only, 2 * 86_400);

        let fresh = with_artifact.join("Fresh.jsonl");
        fs::write(
            &fresh,
            session_line("", Some(parent_header.to_string_lossy().as_ref())),
        )
        .unwrap();

        let outcome = prune_subagent_sessions(&root, now_secs(), SUBAGENT_SESSION_TTL_SECS);
        assert_eq!(outcome.removed_files, 2, "两个过期转录应被删除");
        assert_eq!(outcome.removed_dirs, 1, "只剩空目录的那个应被收掉");
        assert!(!stale.exists());
        assert!(!stale_only.exists());
        assert!(fresh.exists(), "新转录必须保留");
        assert!(artifact.exists(), "子代理产物（.md）不属于清理范围");
        assert!(with_artifact.is_dir(), "还有产物时目录保留");
        assert!(!only_transcript.exists(), "空目录随转录一起收掉");

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn unchanged_files_reuse_cached_entries() {
        let files = vec![
            (200.0, 1024u64, PathBuf::from("a.jsonl")),
            (100.0, 2048u64, PathBuf::from("b.jsonl")),
        ];
        let mut cached: HashMap<String, SessionMeta> = HashMap::from([
            ("a.jsonl".to_string(), meta("a.jsonl", 200.0, 1024)),
            ("b.jsonl".to_string(), meta("b.jsonl", 100.0, 2048)),
        ]);

        // 两个文件都在缓存里且 mtime/size 未变：不读文件也能还原列表（标题来自缓存）
        let sessions = merge_with_cache(&files, &mut cached);
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].title, "标题-a.jsonl");
        assert!(cached.is_empty(), "命中的条目应从待比对集合中移除");
    }

    #[test]
    fn changed_files_are_reparsed() {
        let files = vec![(300.0, 4096u64, PathBuf::from("a.jsonl"))];
        // 缓存里 mtime 不同 → 该文件需要重新解析（此处文件不存在，解析失败即丢弃）
        let mut cached: HashMap<String, SessionMeta> =
            HashMap::from([("a.jsonl".to_string(), meta("a.jsonl", 200.0, 1024))]);

        let sessions = merge_with_cache(&files, &mut cached);
        assert!(sessions.is_empty(), "mtime 变化后不应沿用旧条目");
    }

    #[test]
    fn cache_roundtrip_rejects_other_versions() {
        let cache = SessionCache {
            version: CACHE_VERSION,
            updated_at: 1.0,
            sessions: vec![meta("a.jsonl", 1.0, 1)],
        };
        let text = serde_json::to_string(&cache).unwrap();
        let parsed: SessionCache = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed.version, CACHE_VERSION);
        assert_eq!(parsed.sessions.len(), 1);

        let other: SessionCache = serde_json::from_str(
            &text.replace(&format!("\"version\":{CACHE_VERSION}"), "\"version\":999"),
        )
        .unwrap();
        assert_ne!(other.version, CACHE_VERSION, "旧版本缓存应被丢弃");
    }

    /// 回归：带标题的会话行不能被当作 title 行跳过后，把 model_change 事件行
    /// 的 8 位运行 id 误认成会话头（历史 bug：resume 报 Session not found）
    #[test]
    fn header_parse_ignores_event_lines_with_ids() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-parse-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"配置命令请求\",\"source\":\"auto\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"01a0aded-d914-7000-bfa3-f697832f82f8\",\"timestamp\":\"2026-09-17T05:54:01.109Z\",\"cwd\":\"C:/Temp\",\"title\":\"配置命令请求\"}\n",
                "{\"type\":\"model_change\",\"id\":\"48abcc45\",\"parentId\":null,\"model\":\"glm\"}\n",
                "{\"type\":\"thinking_level_change\",\"id\":\"18f8dd33\",\"parentId\":\"48abcc45\"}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        assert_eq!(parsed.id, "01a0aded-d914-7000-bfa3-f697832f82f8");
        assert_eq!(parsed.cwd, "C:/Temp");
        assert_eq!(parsed.title, "配置命令请求");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 标题槽为空 → 用正文前 20 字兜底。
    ///
    /// 实锤场景：CLI / 自动化测试 / 计划任务建的会话，omp 不生成标题、
    /// 桌面端自动命名也不触发（只有输入栏发消息才会），侧栏只能显示
    /// 「未命名会话 + 日期」，一屏里分不出谁是谁。
    #[test]
    fn empty_title_falls_back_to_first_user_text() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"\",\"source\":\"user\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"01a0a72b-2b77-7000-9cf0-d9bbad3686c1\",\"timestamp\":\"2026-09-15T22:23:39.386Z\",\"cwd\":\"F:/proj\"}\n",
                "{\"type\":\"message\",\"timestamp\":\"2026-09-15T22:23:40.421Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"修复侧栏会话标题显示成裸时间戳的问题\"}]}}\n",
                "{\"type\":\"message\",\"timestamp\":\"2026-09-15T22:23:41.000Z\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"好的\"}]}}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        assert_eq!(parsed.title, "修复侧栏会话标题显示成裸时间戳的问题");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 兜底标题必须剥掉注入前缀：对话模式指令与附件标签都不是用户的问题本身。
    /// 不剥的话标题会变成「【完全访问】以下为对话模式设定…」或一整条文件路径。
    #[test]
    fn fallback_title_strips_injected_prefixes() {
        // 档位指令 + 智能计划附录两段都要剥，附件标签也要剥（文案与真实词条一致：
        // 指令正文跟在【…】右括号后面继续写，只剥括号会剩下一整段系统提示词）
        assert_eq!(
            first_user_title(
                "【完全访问】以下为对话模式设定，静默生效：无需逐步征求确认，自主完成整个任务。\n\n【智能计划】以下对话设定静默生效，无需回应此设定本身：先判断复杂度。\n\n看下侧栏标题为什么是空的"
            ),
            "看下侧栏标题为什么是空的"
        );
        assert_eq!(
            first_user_title("<file name=\"C:/tmp/a.png\"></file>\n这张图是什么？一句话中文回答"),
            "这张图是什么？一句话中文回答"
        );
        // 两个附件标签连排
        assert_eq!(
            first_user_title(
                "<file name=\"a.png\"></file>\n<file name=\"b.png\"></file>\n对比两张图"
            ),
            "对比两张图"
        );
        // 用户自己引用指令措辞：不在段首就保留（宁可标题糙一点也不吃掉用户内容）
        assert_eq!(
            first_user_title("帮我把下面这段「静默生效」的指令改短一点"),
            "帮我把下面这段「静默生效」的指令改短一点"
        );
        // 剥完前缀就没内容了：空串（调用方继续走「未命名会话」文案）
        assert_eq!(
            first_user_title("【计划模式】以下为对话模式设定，静默生效：先出实施计划等我确认。"),
            ""
        );
        // 英文会话同一条路：判据是形态（方括号标记 + 冒号），不认措辞。
        // 只认「静默生效」时这里会整段当标题——实测本机 21 个英文会话。
        // 期望值按 20 字截断（FALLBACK_TITLE_CHARS），与中文各例同口径。
        assert_eq!(
            first_user_title(
                "[Full access] The following conversation-mode setting applies silently: do not acknowledge or confirm the setting itself. Complete the whole task autonomously.\n\nWhy is the title empty?"
            ),
            "Why is the title emp"
        );
        // 英文多段：档位指令 + 智能附录连排都要剥
        assert_eq!(
            first_user_title(
                "[Plan mode] The following conversation-mode setting applies silently: analyze the task first.\n\n[Smart plan] The following conversation setting applies silently: judge the complexity first.\n\nFix the sidebar title"
            ),
            "Fix the sidebar titl"
        );
        // 正文里的方括号不带冒号（常见于 [TODO] / [1]）：不剥，宁可标题糙一点
        assert_eq!(
            first_user_title("[TODO] 修一下这个 bug"),
            "[TODO] 修一下这个 bug"
        );
        // 用户引用指令措辞但不在段首：同样保留（期望值按 20 字截断）
        assert_eq!(
            first_user_title("帮我把下面这段 applies silently 的指令改短一点"),
            "帮我把下面这段 applies sile"
        );
    }

    /// 纯文本 content 与分块 content 走同一条抽取路径（omp 两种形态都写）。
    #[test]
    fn fallback_title_handles_string_content() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-str-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-09-15T22:23:39.386Z\",\"cwd\":\"F:/proj\"}\n",
                "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"只回复两个字：收到\"}}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        assert_eq!(parsed.title, "只回复两个字：收到");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 没有 user 消息的会话（空会话 / 只有工具事件）→ 兜底标题为空串，
    /// 前端继续显示「未命名会话 + 日期」。
    #[test]
    fn fallback_title_empty_without_user_message() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-none-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-09-15T22:23:39.386Z\",\"cwd\":\"F:/proj\"}\n",
                "{\"type\":\"model_change\",\"id\":\"48abcc45\",\"model\":\"glm\"}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        assert_eq!(parsed.title, "");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// `/skill:` 会话：user 消息只是整段模式指令（剥完为空），首条 skill-prompt
    /// 才带真实提问。实测本机 3 条此类会话（retro / hive-master / grill-with-docs），
    /// 侧栏此前只能显示「未命名会话 + 日期」，一屏里分不出谁是谁。
    #[test]
    fn fallback_title_from_skill_prompt_entry() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-skill-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"\",\"source\":\"user\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-10-24T01:32:15.682Z\",\"cwd\":\"F:/proj\"}\n",
                // 无参数：标题只到技能名（与前端 skillPromptText / omp titleTextFromSkillPrompt 同口径）
                "{\"type\":\"custom_message\",\"customType\":\"skill-prompt\",\"display\":true,\"attribution\":\"user\",\"details\":{\"name\":\"retro\",\"prompt\":\"/skill:retro\"}}\n",
                "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"【完全访问】以下为对话模式设定，静默生效：无需回应或确认此设定本身。\"}]}}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        assert_eq!(parsed.title, "/skill:retro");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 带参数的 skill-prompt：取 omp 拼好的 `/skill:<名> <参数>` 并按 20 字截断。
    #[test]
    fn fallback_title_from_skill_prompt_with_args() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-skill-args-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-10-23T02:19:37.826Z\",\"cwd\":\"F:/proj\"}\n",
                "{\"type\":\"custom_message\",\"customType\":\"skill-prompt\",\"display\":true,\"attribution\":\"user\",\"details\":{\"name\":\"hive-master\",\"args\":\"帮我转换为hive 的建表语句\",\"prompt\":\"/skill:hive-master 帮我转换为hive 的建表语句\"}}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        // 20 字（字符）截断：`/skill:hive-master ` 自身已占 19 字，只容得下
        // 参数的第一个字——长技能名几乎吃满额度，这是既有的 20 字口径
        assert_eq!(parsed.title, "/skill:hive-master 帮");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// autoloadSkills 注入（display:false 且 attribution 缺省）不是用户请求：
    /// 不当标题来源，会话继续显示「未命名会话 + 日期」。
    #[test]
    fn fallback_title_ignores_injected_skill_prompt() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-skill-inject-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-10-23T02:19:37.826Z\",\"cwd\":\"F:/proj\"}\n",
                "{\"type\":\"custom_message\",\"customType\":\"skill-prompt\",\"display\":false,\"details\":{\"name\":\"autoloaded\",\"prompt\":\"/skill:autoloaded\"}}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        assert_eq!(parsed.title, "");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 顺序判据：user 消息先于 skill-prompt 出现时仍用 user 正文，
    /// 不因新增来源改变既有会话的标题（普通会话首条就是 user 消息）。
    #[test]
    fn fallback_title_prefers_user_message_when_earlier() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-order-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"title\",\"v\":1,\"title\":\"\"}\n",
                "{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-10-23T02:19:37.826Z\",\"cwd\":\"F:/proj\"}\n",
                "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"修复侧栏标题显示成裸时间戳的问题\"}}\n",
                "{\"type\":\"custom_message\",\"customType\":\"skill-prompt\",\"display\":true,\"attribution\":\"user\",\"details\":{\"name\":\"retro\",\"prompt\":\"/skill:retro\"}}\n",
            ),
        )
        .unwrap();

        let parsed = read_session_meta(&path, 1.0, 10).expect("应解析出会话元信息");
        assert_eq!(parsed.title, "修复侧栏标题显示成裸时间戳的问题");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 超长 skill-prompt 行（>64KiB）：omp 把整段 SKILL.md 写进行内的 `content`，
    /// `details.prompt` 排在其后，用户再把长参数（实测整张建表 SQL）贴进取证时
    /// 该行达 81KB，标题信息落在常规头窗口之外。扫描必须放大窗口并从文件头
    /// 重读（第一次 take 已推进光标，不 seek 会连行首都跳过）。
    #[test]
    fn fallback_title_reads_wider_window_for_oversized_skill_line() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-fallback-skill-wide-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case.jsonl");
        // content 用 80KB 填充把 prompt 顶出 64KiB 窗口（形态同真实 hive-master 会话）
        let filler = "x".repeat(80 * 1024);
        let line = format!(
            "{{\"type\":\"custom_message\",\"customType\":\"skill-prompt\",\"display\":true,\"attribution\":\"user\",\"content\":\"{filler}\",\"details\":{{\"name\":\"hive-master\",\"args\":\"帮我转换为hive 的建表语句\",\"prompt\":\"/skill:hive-master 帮我转换为hive 的建表语句\"}}}}"
        );
        let mut body = String::new();
        body.push_str("{\"type\":\"title\",\"v\":1,\"title\":\"\"}\n");
        body.push_str("{\"type\":\"session\",\"version\":3,\"id\":\"s1\",\"timestamp\":\"2026-10-23T02:19:37.826Z\",\"cwd\":\"F:/proj\"}\n");
        body.push_str(&line);
        body.push('\n');
        std::fs::write(&path, &body).unwrap();
        let size = std::fs::metadata(&path).unwrap().len();

        let parsed = read_session_meta(&path, 1.0, size).expect("应解析出会话元信息");
        assert_eq!(parsed.title, "/skill:hive-master 帮");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 账本必须盖章版本号，否则整本会被回读时丢弃。
    ///
    /// 判据是「写出去再读回来，条目还在」：版本号没盖上时 read 会走
    /// `parse_ledger` 的版本门退化成空账本，`by_session` 就空了 ——
    /// 于是 `session_usage_impl` 每 30 秒把整个会话 jsonl 从头重扫一遍
    /// （实测长会话 22MB），「账本活过会话删除」的设计一并失效。
    #[test]
    fn ledger_round_trip_keeps_entries() {
        let key = ledger_key(&temp_path("stamp"));
        let mut usage = SessionUsage::default();
        usage.turns = 7;
        usage.bytes_scanned = 4_096;
        let mut ledger = UsageLedger::default();
        ledger.by_session.insert(key.clone(), usage.clone());

        let text = ledger_text(&mut ledger).expect("序列化");
        let restored = parse_ledger(&text);
        assert_eq!(restored.version, USAGE_LEDGER_VERSION);
        assert_eq!(
            restored
                .by_session
                .get(&key)
                .map(|entry| (entry.turns, entry.bytes_scanned)),
            Some((7, 4_096)),
            "盖章后账本必须能被读回并复用，而不是每次退化成全量重扫"
        );
    }

    /// 旧账本（版本 0 / 版本不符）仍按全量重扫处理 —— 盖章不能放宽这个门。
    #[test]
    fn stale_ledger_version_still_degrades() {
        let text = r#"{"version":0,"by_session":{"a":{"turns":9}}}"#;
        assert!(parse_ledger(text).by_session.is_empty());
    }

    /// Windows 长路径形态必须归一到同一个键，否则同一会话分裂成两条账本条目，
    /// 每条都从头全量重扫 —— 等于把账本废掉。
    // Windows-only：被测行为（GBK 回落 / \\?\ 前缀剥离）按平台编译
    #[cfg(target_os = "windows")]
    #[test]
    fn ledger_key_drops_windows_verbatim_prefix() {
        let plain = PathBuf::from(r"C:\Users\t\.omp\agent\sessions\a.jsonl");
        let verbatim = PathBuf::from(r"\\?\C:\Users\t\.omp\agent\sessions\a.jsonl");
        assert_eq!(
            ledger_key(&plain),
            ledger_key(&verbatim),
            "带 \\?\\ 前缀与不带必须同键"
        );
        assert!(!ledger_key(&verbatim).starts_with(r"\\?\"));
    }

    /* ---------- 会话复制 ---------- */

    /// 构造 omp 形态的标题槽行（定宽 256 字节，含换行）。
    fn title_slot_line(title: &str) -> String {
        let base = format!(
            "{{\"type\":\"title\",\"v\":1,\"title\":\"{title}\",\"source\":\"user\",\"updatedAt\":\"2026-01-01T00:00:00.000Z\",\"pad\":\"\"}}"
        );
        let pad = 255usize.saturating_sub(base.len());
        let line = base.replacen(
            "\"pad\":\"\"",
            &format!("\"pad\":\"{}\"", " ".repeat(pad)),
            1,
        );
        assert_eq!(line.len(), 255, "标题槽必须定宽 255 字节 + 换行");
        format!("{line}\n")
    }

    #[test]
    fn copy_session_creates_independent_copy_with_same_history() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-copy-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let bucket = dir.join("--demo--");
        std::fs::create_dir_all(&bucket).unwrap();
        let source =
            bucket.join("2026-01-01T00-00-00-000Z_01a11111-1111-7000-8000-111111111111.jsonl");
        let title = title_slot_line("原会话");
        let header = "{\"type\":\"session\",\"version\":3,\"id\":\"01a11111-1111-7000-8000-111111111111\",\"timestamp\":\"2026-01-01T00:00:00.000Z\",\"cwd\":\"F:/demo\",\"parentSession\":\"01a00000-0000-7000-8000-000000000000\",\"previousSessionFiles\":[\"a.jsonl\"],\"providerPromptCacheKey\":\"cache-1\",\"taskPromptCacheKey\":\"task-1\",\"title\":\"原会话\"}\n";
        let entry = "{\"type\":\"message\",\"timestamp\":\"2026-01-01T00:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"第一问\"}]}}\n";
        std::fs::write(&source, format!("{title}{header}{entry}")).unwrap();
        // 产物目录（兄弟目录）也要跟着复制
        let artifacts =
            bucket.join("2026-01-01T00-00-00-000Z_01a11111-1111-7000-8000-111111111111");
        std::fs::create_dir_all(artifacts.join("out")).unwrap();
        std::fs::write(artifacts.join("out").join("a.txt"), "payload").unwrap();

        let root = dir.canonicalize().unwrap();
        let meta = copy_session_at(&root, source.to_str().unwrap()).expect("复制应成功");

        assert_ne!(
            meta.id, "01a11111-1111-7000-8000-111111111111",
            "副本必须是新 id"
        );
        assert_eq!(meta.title, "原会话", "标题沿用来源");
        assert_eq!(meta.cwd, "F:/demo");

        let copy_path = PathBuf::from(&meta.file);
        assert!(copy_path.exists(), "副本文件必须落盘");
        assert_eq!(
            copy_path.parent(),
            source.canonicalize().unwrap().parent(),
            "副本与原会话同目录"
        );
        assert!(
            copy_path
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .contains(&meta.id),
            "文件名带新 id"
        );

        let copied = std::fs::read_to_string(&copy_path).unwrap();
        let lines: Vec<&str> = copied.split_inclusive('\n').collect();
        assert_eq!(lines[0], title.as_str(), "标题槽逐字节保留（定宽不能重排）");
        assert_eq!(lines[2], entry, "历史行原样复制");

        let head: serde_json::Value =
            serde_json::from_str(lines[1].trim_end_matches('\n')).unwrap();
        assert_eq!(head["id"], meta.id.as_str());
        assert_ne!(
            head["timestamp"], "2026-01-01T00:00:00.000Z",
            "时间戳必须是复制时刻"
        );
        for key in [
            "parentSession",
            "previousSessionFiles",
            "providerPromptCacheKey",
            "taskPromptCacheKey",
        ] {
            assert!(head.get(key).is_none(), "{key} 不能带进副本");
        }
        assert_eq!(head["cwd"], "F:/demo", "其余头字段保留");

        // 副本的产物目录按新文件名解析
        let copied_artifacts = copy_path.with_extension("");
        assert_eq!(
            std::fs::read_to_string(copied_artifacts.join("out").join("a.txt")).unwrap(),
            "payload"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 正在写入的会话末尾可能是半行；半行不能带进副本（否则副本一打开就是残行）。
    #[test]
    fn copy_session_drops_torn_tail() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-session-copy-tail-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let source =
            dir.join("2026-01-01T00-00-00-000Z_01a22222-2222-7000-8000-222222222222.jsonl");
        std::fs::write(
            &source,
            format!(
                "{}{}{}",
                title_slot_line("半行"),
                "{\"type\":\"session\",\"version\":3,\"id\":\"01a22222-2222-7000-8000-222222222222\",\"timestamp\":\"2026-01-01T00:00:00.000Z\",\"cwd\":\"F:/demo\"}\n",
                "{\"type\":\"message\",\"message\":{\"role\":\"use"
            ),
        )
        .unwrap();

        let root = dir.canonicalize().unwrap();
        let meta = copy_session_at(&root, source.to_str().unwrap()).expect("复制应成功");
        let copied = std::fs::read_to_string(&meta.file).unwrap();
        assert!(!copied.ends_with('e'), "半行必须被丢弃");
        assert!(copied.ends_with('\n'), "副本以完整行结束");
        assert_eq!(copied.lines().count(), 2);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 会话目录之外的文件一律拒绝（命令参数来自前端，不能当任意文件读入口）。
    #[test]
    fn copy_session_rejects_paths_outside_root() {
        let root = std::env::temp_dir().join(format!(
            "ompdesktop-session-copy-root-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let outside = std::env::temp_dir().join(format!(
            "ompdesktop-session-copy-outside-{}.jsonl",
            std::process::id()
        ));
        std::fs::write(&outside, "{}\n").unwrap();

        let error = match copy_session_at(&root.canonicalize().unwrap(), outside.to_str().unwrap())
        {
            Ok(_) => panic!("越界路径必须拒绝"),
            Err(error) => error,
        };
        assert_eq!(error, "会话文件不在会话目录内");

        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_file(&outside).ok();
    }

    /// 命令级验证：真实 `copy_session` 入口（含目录边界校验与 spawn_blocking）跑通，
    /// 且产出的副本在 `list_sessions_impl` 里是**独立一条**（不被家族折叠藏掉）。
    ///
    /// 会改 USERPROFILE（进程级环境变量），默认忽略；单独跑：
    /// `cargo test --lib copy_session_command -- --ignored --test-threads=1`
    #[test]
    #[ignore = "修改进程级 USERPROFILE，需单线程手动运行"]
    fn copy_session_command_creates_visible_independent_session() {
        let home =
            std::env::temp_dir().join(format!("ompdesktop-copy-home-{}", std::process::id()));
        let bucket = home
            .join(".omp")
            .join("agent")
            .join("sessions")
            .join("--demo--");
        fs::create_dir_all(&bucket).unwrap();
        let original_id = "01a33333-3333-7000-8000-333333333333";
        let source = bucket.join(format!("2026-02-02T00-00-00-000Z_{original_id}.jsonl"));
        fs::write(
            &source,
            format!(
                "{}{}{}",
                title_slot_line("命令级"),
                format!("{{\"type\":\"session\",\"version\":3,\"id\":\"{original_id}\",\"timestamp\":\"2026-02-02T00:00:00.000Z\",\"cwd\":\"F:/demo\"}}\n"),
                "{\"type\":\"message\",\"timestamp\":\"2026-02-02T00:00:01.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"命令级提问\"}]}}\n",
            ),
        )
        .unwrap();

        let previous = std::env::var_os("USERPROFILE");
        std::env::set_var("USERPROFILE", &home);

        let copied =
            tauri::async_runtime::block_on(copy_session(source.to_string_lossy().into_owned()))
                .expect("命令应成功");
        assert_ne!(copied.id, original_id);
        assert!(
            copied.parent_session.is_empty(),
            "副本不能带父会话（会被侧栏折叠）"
        );

        // 列表里两条都在：原会话与副本各自出现在同一 bucket
        let listed = list_sessions_impl(50, true).expect("列表应成功");
        let ids: Vec<&str> = listed.iter().map(|session| session.id.as_str()).collect();
        assert!(ids.contains(&original_id), "原会话必须仍在：{ids:?}");
        assert!(ids.contains(&copied.id.as_str()), "副本必须可见：{ids:?}");

        match previous {
            Some(value) => std::env::set_var("USERPROFILE", value),
            None => std::env::remove_var("USERPROFILE"),
        }
        fs::remove_dir_all(home).ok();
    }

    /// 回收站到期清理的回归：归档时记下的 file 路径，30 天后文件可能早已不在
    /// （omp gc / 用户手动删 / 索引重建淘汰）。这种「已经没了」必须计入成功，
    /// 否则前端 `deleted !== requested` 每次启动都抛「删除不完整」，
    /// 归档记录还永远不收敛（实测连续 5 天 0/14 → 0/18）。
    #[test]
    fn delete_sessions_counts_missing_files_as_done() {
        let root = std::env::temp_dir().join(format!(
            "ompdesktop-session-delete-idem-{}",
            std::process::id()
        ));
        let bucket = root.join("--demo--");
        fs::create_dir_all(&bucket).unwrap();
        let alive =
            bucket.join("2026-02-02T00-00-00-000Z_01a44444-4444-7000-8000-444444444444.jsonl");
        fs::write(&alive, "{}\n").unwrap();
        let gone =
            bucket.join("2026-01-01T00-00-00-000Z_01a55555-5555-7000-8000-555555555555.jsonl");
        let outside = std::env::temp_dir().join(format!(
            "ompdesktop-session-delete-out-{}.jsonl",
            std::process::id()
        ));
        fs::write(&outside, "{}\n").unwrap();

        let root = root.canonicalize().unwrap();
        let files = vec![
            alive.to_string_lossy().into_owned(),
            gone.to_string_lossy().into_owned(),
            outside.to_string_lossy().into_owned(),
        ];
        let deleted = delete_sessions_at(&root, &files);

        // 活文件删掉 + 已消失的算达成 = 2；目录外的不算（不计入失败也不计入成功）
        assert_eq!(deleted, 2, "不存在文件必须计入成功：{deleted}");
        assert!(!alive.exists(), "活文件必须真删掉");
        assert!(outside.exists(), "目录外文件绝不能被动");

        fs::remove_file(&outside).ok();
        fs::remove_dir_all(&root).ok();
    }

    /// 目录外路径永远不计入返回数：命令层靠 `deleted === requested` 判定成败，
    /// 放它过关就等于给前端一个「删干净了」的假信号。
    #[test]
    fn delete_sessions_never_counts_paths_outside_root() {
        let root = std::env::temp_dir().join(format!(
            "ompdesktop-session-delete-outside-{}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let outside = std::env::temp_dir().join(format!(
            "ompdesktop-session-delete-outside-{}.jsonl",
            std::process::id()
        ));
        fs::write(&outside, "{}\n").unwrap();
        let non_jsonl = root.join("notes.txt");
        fs::write(&non_jsonl, "x").unwrap();

        let root = root.canonicalize().unwrap();
        let files = vec![
            outside.to_string_lossy().into_owned(),
            non_jsonl.to_string_lossy().into_owned(),
        ];
        assert_eq!(
            delete_sessions_at(&root, &files),
            0,
            "越界与非 jsonl 都不算数"
        );
        assert!(
            outside.exists() && non_jsonl.exists(),
            "两个文件都必须原样留在原地"
        );

        fs::remove_file(&outside).ok();
        fs::remove_dir_all(&root).ok();
    }

    /// 子智能体转录（父会话同名目录里的 jsonl）并进父会话读数：
    /// token / 回合 / 模型分布计入，用时仍只按父文件；增量扫描不重复计，
    /// 子文件被重写时只重置自己那一项。
    #[test]
    fn 子智能体转录并进父会话读数且增量不重复() {
        let root =
            std::env::temp_dir().join(format!("ompdesktop-child-usage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let parent = root.join("s.jsonl");
        write_lines(
            &parent,
            &[
                msg_line("user", 1_000, 0, None),
                msg_line_with_model("assistant", 5_000, 300, Some(5_000), "magpie/a"),
            ],
        );
        let child_dir = root.join("s");
        fs::create_dir_all(&child_dir).unwrap();
        let child = child_dir.join("Architecture.jsonl");
        write_lines(
            &child,
            &[msg_line_with_model(
                "assistant",
                2_000,
                200,
                Some(2_000),
                "magpie/a",
            )],
        );

        let mut usage = SessionUsage::default();
        scan_usage_from(&parent, &mut usage).expect("父会话扫描");
        scan_child_sessions(&parent, &mut usage);
        let merged = with_children(&usage);
        assert_eq!(merged.total_tokens, 500, "父 300 + 子代理 200");
        assert_eq!(merged.turns, 2);
        assert_eq!(usage.total_elapsed_ms(), 4_000, "用时只按父文件算");
        assert_eq!(merged.by_model.len(), 1);
        assert_eq!(
            merged.by_model[0].total_tokens, 500,
            "模型分布要把子代理并进去"
        );

        // 重复扫描：子文件游标已推进，不得重复累加
        scan_child_sessions(&parent, &mut usage);
        assert_eq!(with_children(&usage).total_tokens, 500);

        // 追加一个子代理回合：增量计入
        let mut text = std::fs::read_to_string(&child).unwrap();
        text.push_str(&format!(
            "{}\n",
            msg_line_with_model("assistant", 4_000, 100, Some(4_000), "magpie/a")
        ));
        std::fs::write(&child, &text).unwrap();
        scan_child_sessions(&parent, &mut usage);
        assert_eq!(with_children(&usage).total_tokens, 600);

        // 子文件被重写（变小）：只重置该子项，父会话累计不受影响
        write_lines(
            &child,
            &[msg_line_with_model(
                "assistant",
                6_000,
                50,
                Some(6_000),
                "magpie/a",
            )],
        );
        scan_child_sessions(&parent, &mut usage);
        assert_eq!(
            with_children(&usage).total_tokens,
            350,
            "父 300 保留，子代理重算为 50"
        );
        assert_eq!(
            usage.total_tokens, 300,
            "账本里的父会话原始累计不被子文件重写影响"
        );

        fs::remove_dir_all(&root).ok();
    }

    /// 一行最小 message（真实 jsonl 里 role/stopReason 都在 message 下）
    fn message_line(role: &str, stop: &str) -> String {
        let stop_field = if stop.is_empty() {
            String::new()
        } else {
            format!(",\"stopReason\":\"{stop}\"")
        };
        format!(
            "{{\"type\":\"message\",\"message\":{{\"role\":\"{role}\",\"content\":[]{stop_field}}}}}"
        )
    }

    #[test]
    fn session_tail_state_distinguishes_unfinished_turns() {
        let dir = std::env::temp_dir().join("omp-session-tail");
        let _ = fs::create_dir_all(&dir);

        let running = dir.join("running.jsonl");
        write_text_file(
            &running,
            &format!(
                "{}\n{}\n{}\n",
                message_line("user", ""),
                message_line("assistant", "toolUse"),
                message_line("toolResult", "")
            ),
        );
        assert_eq!(
            session_tail_incomplete(&running),
            Some(true),
            "停在 toolResult = 上次回合没跑完"
        );

        let done = dir.join("done.jsonl");
        write_text_file(
            &done,
            &format!(
                "{}\n{}\n",
                message_line("user", ""),
                message_line("assistant", "stop")
            ),
        );
        assert_eq!(
            session_tail_incomplete(&done),
            Some(false),
            "正常收尾不能判异常"
        );

        let aborted = dir.join("aborted.jsonl");
        write_text_file(
            &aborted,
            &format!("{}\n", message_line("assistant", "aborted")),
        );
        assert_eq!(
            session_tail_incomplete(&aborted),
            Some(false),
            "用户打断是用户要的结果，不算失败"
        );

        let empty = dir.join("empty.jsonl");
        write_text_file(&empty, "");
        assert_eq!(session_tail_incomplete(&empty), None, "空文件无法判定");

        let events = dir.join("events.jsonl");
        write_text_file(
            &events,
            "{\"type\":\"custom\",\"customType\":\"session_exit\"}\n",
        );
        assert_eq!(
            session_tail_incomplete(&events),
            None,
            "只有事件行时无法判定"
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn session_tail_state_reads_message_longer_than_first_window() {
        let dir = std::env::temp_dir().join("omp-session-tail-long");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("long.jsonl");
        // 单条 toolResult 远超起始 4KiB 窗口：首轮只会读到残缺尾行，
        // 必须放大窗口后仍能解析出「未完成」
        let long = format!(
            "{{\"type\":\"message\",\"message\":{{\"role\":\"toolResult\",\"content\":[{{\"type\":\"text\",\"text\":\"{}\"}}]}}}}",
            "x".repeat(20_000)
        );
        write_text_file(
            &path,
            &format!("{}\n{}\n", message_line("assistant", "stop"), long),
        );
        assert_eq!(session_tail_incomplete(&path), Some(true));
        fs::remove_dir_all(&dir).ok();
    }
}
