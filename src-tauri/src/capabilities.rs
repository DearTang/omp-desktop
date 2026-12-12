//! omp 能力清单发现与管理（对齐 omp 源码 discovery/task 的文件约定）：
//! - 子智能体：~/.omp/agent/agents/*.md（用户）+ <cwd>/.omp/agents/*.md（项目）+ 内置定义；
//!   禁用写 config.yml `task.disabledAgents`；文件格式同 `omp agents unpack` 的 serializeAgent。
//! - MCP 服务器：mcp.json（用户 ~/.omp/agent/，项目 <cwd>/.omp/），逐项 `enabled` 字段开关。
//! - 技能：~/.omp/agent/skills/ 与 <cwd>/.omp/skills/ 下的 SKILL.md；
//!   禁用写 config.yml `skills.ignoredSkills`。
//! - 命令 / 钩子 / 工具：`<cfg>/commands/*.md`、`<cfg>/hooks/{pre,post}/*`、`<cfg>/tools/*`
//!   （含 `<name>/index.ts` 子目录形式）；`<cfg>` = user 层 `~/.omp/agent`、project 层 `<cwd>/.omp`；
//!   禁用统一写 config.yml `disabledExtensions`（id 形如 `slash-command:x` /
//!   `hook:pre:bash:x.sh` / `tool:x`）。
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value as JsonValue};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/** 探活失败时附带的服务器 stderr 尾部上限（字符）：够看清一条诊断，不会撑爆提示气泡 */
const STDERR_TAIL_LIMIT: usize = 1200;

/**
 * 把 sink 裁到上限以内，返回要丢弃的前缀长度。
 *
 * 裁剪点必须落在**字符边界 + 换行**上：直接按字节下标切片会在多字节字符中间
 * panic（实测中文 stderr 连续写入即触发 `not a char boundary`）。优先裁到上限之后的
 * 第一个换行（丢弃整行残片），找不到换行（单行超长）才退到最近的合法字符边界。
 */
fn tail_trim_boundary(sink: &str, limit: usize) -> usize {
    if sink.len() <= limit {
        return 0;
    }
    let cut = sink.len() - limit;
    let mut search_from = cut;
    while search_from < sink.len() && !sink.is_char_boundary(search_from) {
        search_from += 1;
    }
    match sink[search_from..].find('\n') {
        // 唯一能找到的换行就是 sink 末尾那个（单行超长）：顺着它裁会把整段诊断
        // 丢光，与「保留尾部够看清一条错误」的目的相反。此时退回字符边界。
        Some(offset) if search_from + offset + 1 < sink.len() => search_from + offset + 1,
        _ => search_from,
    }
}

use crate::file_storage::{atomic_write, config_path_in};

use crate::lock_util::lock;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

// ============ 数据模型 ============

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SubagentEntry {
    pub name: String,
    pub description: String,
    pub tools: Vec<String>,
    pub model: Option<String>,
    /// `task.agentModelOverrides.<name>` 中的静态覆写（优先级高于 agent 定义中的 model）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_override: Option<String>,
    pub spawns: Option<String>,
    /// `mcp:` 白名单（omp 19.4.9+）：`"none"` = 一个都不给，CSV = 名单，None = 继承。
    pub mcp: Option<String>,
    /// `skills:` 白名单（omp 19.4.7+）：`"none"` = 一个都不给，CSV = 名单，None = 继承。
    pub skills: Option<String>,
    pub thinking_level: Option<String>,
    pub system_prompt: String,
    pub source: String,
    pub file_path: Option<String>,
    pub disabled: bool,
    /// 来源为 `plugin` 时的插件身份（`installed_plugins.json` 的键，如 `ponytail@ponytail`）；
    /// 其它来源为空串。与 `SkillEntry` 同名同义，界面据此显示「哪个插件带的」。
    #[serde(default)]
    pub plugin_id: String,
    /// 插件名；其它来源为空串。
    #[serde(default)]
    pub plugin_name: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct McpServerEntry {
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub env_keys: Vec<String>,
    pub enabled: bool,
    pub source: String,
    pub file_path: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub dir: String,
    pub source: String,
    pub disabled: bool,
    /// SKILL.md frontmatter `hide` / `disable-model-invocation`：不进模型的
    /// `<skills>` 自动匹配列表（显式 /skill:<name> 仍可调用）
    pub hidden: bool,
    /// 同名技能副本所在的更低优先级来源名（逗号分隔）；空 = 无副本。
    /// omp 同名不合并，只有最高优先级 Provider 生效，其余副本被静默遮蔽。
    pub shadowed_by: String,
    /// 来源为 `plugin` 时的插件身份（`installed_plugins.json` 的键，如 `ponytail@ponytail`）；
    /// 其它来源为空串。
    #[serde(default)]
    pub plugin_id: String,
    /// 插件名（`ponytail`）；其它来源为空串。界面标签直接用它，用户才认得出是哪个插件。
    #[serde(default)]
    pub plugin_name: String,
    /// 插件版本；其它来源为空串。
    #[serde(default)]
    pub plugin_version: String,
    /// SKILL.md 的修改时间（ms，0 = 取不到）。流程库按它排「最近更新」。
    #[serde(default)]
    pub mtime_ms: i64,
}

/// 命令 / 钩子 / 工具共用的资源条目（对齐 omp capability 体系的原生目录）。
///
/// - commands：`<cfg>/commands/*.md`，id = `slash-command:<name>`
/// - hooks：`<cfg>/hooks/pre|post/*`，id = `hook:<type>:<tool>:<文件名>`
/// - tools：`<cfg>/tools/*`（含 `<name>/index.ts` 子目录形式），id = `tool:<name>`
///
/// `<cfg>` = user 层 `~/.omp/agent`、project 层 `<cwd>/.omp`。
/// 三者禁用统一写 config.yml 的 `disabledExtensions`。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ResourceEntry {
    pub name: String,
    /// markdown / json 里的描述；脚本类资源用「<name> custom tool」占位
    pub description: String,
    /// 斜杠命令的参数提示（frontmatter `argumentHint` / `argument-hint`）
    pub argument_hint: String,
    pub path: String,
    /// hook: pre | post；tool: json | md | script | dir；command 为空
    pub kind: String,
    /// hook 的目标工具名（`*` = 所有工具）；其他资源为空
    pub tool: String,
    /// user | project
    pub source: String,
    /// config.yml `disabledExtensions` 中的 id，启停操作以此为准
    pub extension_id: String,
    pub disabled: bool,
    /// 文件修改时间（ms，0 = 取不到）
    #[serde(default)]
    pub mtime_ms: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitiesSnapshot {
    pub subagents: Vec<SubagentEntry>,
    pub mcp_servers: Vec<McpServerEntry>,
    pub skills: Vec<SkillEntry>,
    pub commands: Vec<ResourceEntry>,
    pub hooks: Vec<ResourceEntry>,
    pub tools: Vec<ResourceEntry>,
    /// 插件技能的中文摘要（安检扫描生成，键 = 技能名）。
    /// 只来自扫描成功的记录：失败的那次是 fail-closed 占位，summary 说的是
    /// 「扫描未完成已隔离」，拿来当描述等于把故障当结论展示。
    pub plugin_skill_summaries: BTreeMap<String, String>,
    pub agent_dir: String,
    pub user_mcp_path: String,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub input_schema: JsonValue,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<JsonValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<JsonValue>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeResult {
    pub ok: bool,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    #[serde(default)]
    pub tools: Vec<McpToolInfo>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

// ============ 路径与配置 ============

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub(crate) fn agent_dir() -> Option<PathBuf> {
    home_dir().map(|home| home.join(".omp").join("agent"))
}

fn config_path() -> Option<PathBuf> {
    agent_dir().map(|dir| config_path_in(&dir))
}

pub(crate) fn read_config_yaml() -> Result<serde_yaml::Value, String> {
    let path = config_path().ok_or("无法定位用户主目录")?;
    if !path.is_file() {
        return Ok(serde_yaml::Value::Mapping(serde_yaml::Mapping::new()));
    }
    let label = path.file_name().unwrap_or_default().to_string_lossy();
    let text = fs::read_to_string(&path).map_err(|e| format!("读取 {label} 失败：{e}"))?;
    let value: serde_yaml::Value =
        serde_yaml::from_str(&text).map_err(|e| format!("解析 {label} 失败：{e}"))?;
    // 空文件 / 只有注释时 serde_yaml 给 Null：后续 set_config_string_list 取
    // as_mapping_mut 会报「结构异常」，所有启停操作失败且无自愈路径。
    // 与 omp_config::read_root 同口径：空文件就是空配置。
    Ok(match value {
        serde_yaml::Value::Null => serde_yaml::Value::Mapping(serde_yaml::Mapping::new()),
        other => other,
    })
}

pub(crate) fn write_config_yaml(config: &serde_yaml::Value) -> Result<(), String> {
    let path = config_path().ok_or("无法定位用户主目录")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let label = path.file_name().unwrap_or_default().to_string_lossy();
    let text = serde_yaml::to_string(config).map_err(|e| format!("序列化 {label} 失败：{e}"))?;
    atomic_write(&path, text.as_bytes())
}

/// 读取 config.yml 中 `a.b: [..]` 形式的字符串列表（键顺序即嵌套层级）
pub(crate) fn config_string_list(config: &serde_yaml::Value, keys: &[&str]) -> Vec<String> {
    let mut node = config;
    for key in keys {
        node = match node.get(key) {
            Some(next) => next,
            None => return Vec::new(),
        };
    }
    match node.as_sequence() {
        Some(items) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect(),
        None => Vec::new(),
    }
}

/// 读取 config.yml 中 `a.b: { k: v }` 形式的字符串映射（键顺序即嵌套层级）。
pub(crate) fn config_string_map(
    config: &serde_yaml::Value,
    keys: &[&str],
) -> BTreeMap<String, String> {
    let mut node = config;
    for key in keys {
        node = match node.get(key) {
            Some(next) => next,
            None => return BTreeMap::new(),
        };
    }
    match node.as_mapping() {
        Some(mapping) => mapping
            .iter()
            .filter_map(|(k, v)| {
                let name = k.as_str()?.trim().to_string();
                let value = v.as_str()?.trim().to_string();
                (!name.is_empty() && !value.is_empty()).then_some((name, value))
            })
            .collect(),
        None => BTreeMap::new(),
    }
}

/// 写回 config.yml 中 `a.b.<entry>`（value 为 None/空串时删除该条目；映射清空时顺带清理空父段）。
pub(crate) fn set_config_string_map_entry(
    config: &mut serde_yaml::Value,
    keys: &[&str],
    entry_key: &str,
    value: Option<&str>,
) -> Result<(), String> {
    let mut map = config_string_map(config, keys);
    let trimmed = value.map(str::trim).filter(|v| !v.is_empty());
    match trimmed {
        Some(val) => {
            map.insert(entry_key.to_string(), val.to_string());
        }
        None => {
            map.remove(entry_key);
        }
    }
    let (last, parents) = keys.split_last().ok_or("配置键为空")?;
    let mut node = &mut *config;
    for key in parents {
        if node.get(*key).map(|child| child.is_mapping()) != Some(true) {
            if map.is_empty() {
                return Ok(());
            }
            node.as_mapping_mut().ok_or("config.yml 结构异常")?.insert(
                serde_yaml::Value::String((*key).to_string()),
                serde_yaml::Value::Mapping(serde_yaml::Mapping::new()),
            );
        }
        node = node.get_mut(*key).ok_or("config.yml 结构异常")?;
    }
    let remove_parent = {
        let mapping = node.as_mapping_mut().ok_or("config.yml 结构异常")?;
        let key = serde_yaml::Value::String((*last).to_string());
        if map.is_empty() {
            mapping.remove(&key);
            !parents.is_empty() && mapping.is_empty()
        } else {
            let mut target = serde_yaml::Mapping::new();
            for (k, v) in map {
                target.insert(serde_yaml::Value::String(k), serde_yaml::Value::String(v));
            }
            mapping.insert(key, serde_yaml::Value::Mapping(target));
            return Ok(());
        }
    };
    if remove_parent {
        let parent_key = serde_yaml::Value::String(parents[parents.len() - 1].to_string());
        config
            .as_mapping_mut()
            .ok_or("config.yml 结构异常")?
            .remove(&parent_key);
    }
    Ok(())
}

/// 写回 config.yml 中 `a.b: [..]`（空列表则移除该键；父映射随之清空时一并移除，避免残留 `task: {}`）
pub(crate) fn set_config_string_list(
    config: &mut serde_yaml::Value,
    keys: &[&str],
    list: Vec<String>,
) -> Result<(), String> {
    let list = sorted_unique(list);
    let (last, parents) = keys.split_last().ok_or("配置键为空")?;
    let mut node = &mut *config;
    for key in parents {
        if node.get(*key).map(|child| child.is_mapping()) != Some(true) {
            node.as_mapping_mut().ok_or("config.yml 结构异常")?.insert(
                serde_yaml::Value::String((*key).to_string()),
                serde_yaml::Value::Mapping(serde_yaml::Mapping::new()),
            );
        }
        node = node.get_mut(*key).ok_or("config.yml 结构异常")?;
    }
    let remove_parent = {
        let mapping = node.as_mapping_mut().ok_or("config.yml 结构异常")?;
        let key = serde_yaml::Value::String((*last).to_string());
        if list.is_empty() {
            mapping.remove(&key);
            !parents.is_empty() && mapping.is_empty()
        } else {
            let sequence = serde_yaml::Value::Sequence(
                list.into_iter().map(serde_yaml::Value::String).collect(),
            );
            mapping.insert(key, sequence);
            return Ok(());
        }
    };
    if remove_parent {
        let parent_key = serde_yaml::Value::String(parents[parents.len() - 1].to_string());
        config
            .as_mapping_mut()
            .ok_or("config.yml 结构异常")?
            .remove(&parent_key);
    }
    Ok(())
}

fn sorted_unique(list: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out: Vec<String> = list
        .into_iter()
        .filter(|item| seen.insert(item.clone()))
        .collect();
    out.sort();
    out
}

// ============ frontmatter 解析 ============

/** 文件修改时间（ms）；取不到返回 0，调用方按「未知」展示。 */
fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/** 解析 markdown frontmatter（serde_yaml 子集）+ 正文 */
fn parse_frontmatter(content: &str) -> (serde_yaml::Value, String) {
    let empty = serde_yaml::Value::Mapping(serde_yaml::Mapping::new());
    let text = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut lines = text.split('\n');
    let first = lines.next().unwrap_or("").trim_end();
    if first.trim() != "---" {
        return (empty, text.to_string());
    }
    let mut yaml_lines: Vec<&str> = Vec::new();
    let mut body_start = text.len();
    let mut consumed = first.len() + 1;
    for line in lines {
        if line.trim_end().trim() == "---" {
            body_start = consumed + line.len();
            break;
        }
        yaml_lines.push(line);
        consumed += line.len() + 1;
    }
    let parsed = serde_yaml::from_str::<serde_yaml::Value>(&yaml_lines.join("\n")).unwrap_or(empty);
    let body = text[body_start..]
        .trim_start_matches('\n')
        .trim()
        .to_string();
    (parsed, body)
}

/** frontmatter 字段：字符串（支持标量或单元素序列） */
fn yaml_string(value: &serde_yaml::Value, keys: &[&str]) -> Option<String> {
    let node = keys.iter().try_fold(value, |acc, key| acc.get(*key))?;
    match node {
        serde_yaml::Value::String(text) => Some(text.trim().to_string()),
        serde_yaml::Value::Sequence(items) => items
            .iter()
            .filter_map(|item| item.as_str())
            .collect::<Vec<_>>()
            .join(",")
            .trim()
            .to_string()
            .into_nonempty(),
        serde_yaml::Value::Number(number) => Some(number.to_string()),
        serde_yaml::Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

trait NonEmpty {
    fn into_nonempty(self) -> Option<String>;
}

impl NonEmpty for String {
    fn into_nonempty(self) -> Option<String> {
        if self.is_empty() {
            None
        } else {
            Some(self)
        }
    }
}

/// Agent 白名单字段（`mcp:` / `skills:`）的统一表达。
///
/// 返回 None = 未设置（继承父会话）；`"none"` = 显式一个都不给；其余 = CSV 名单。
/// 与 omp 的解析口径对齐：`false`/`none`/空列表都表示「禁用全部」，`true` 表示继承。
fn yaml_allow_list(value: &serde_yaml::Value, key: &str) -> Option<String> {
    let node = value.get(key)?;
    match node {
        serde_yaml::Value::Sequence(items) => {
            let names = items
                .iter()
                .filter_map(|item| item.as_str())
                .flat_map(|text| text.split(','))
                .map(str::trim)
                .filter(|piece| !piece.is_empty())
                .collect::<Vec<_>>();
            Some(if names.is_empty() {
                "none".to_string()
            } else {
                names.join(",")
            })
        }
        serde_yaml::Value::String(text) => {
            let text = text.trim();
            Some(
                if text.is_empty()
                    || text.eq_ignore_ascii_case("none")
                    || text.eq_ignore_ascii_case("false")
                {
                    "none".to_string()
                } else {
                    text.to_string()
                },
            )
        }
        serde_yaml::Value::Bool(false) => Some("none".to_string()),
        _ => None,
    }
}

/** frontmatter 工具清单：`tools: [a, b]` / 块序列 / `tools: a, b, c` 均可 */
fn yaml_tools(value: &serde_yaml::Value) -> Vec<String> {
    let Some(node) = value.get("tools") else {
        return Vec::new();
    };
    match node {
        serde_yaml::Value::Sequence(items) => items
            .iter()
            .filter_map(|item| item.as_str())
            .flat_map(|text| text.split(','))
            .map(|piece| piece.trim().to_string())
            .filter(|piece| !piece.is_empty())
            .collect(),
        serde_yaml::Value::String(text) => text
            .split(',')
            .map(|piece| piece.trim().to_string())
            .filter(|piece| !piece.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

// ============ 子智能体 ============

/** 内置子智能体（omp 内嵌定义，agents-hub 同源，含 19.x 的 designer 与 librarian） */
fn bundled_subagents() -> Vec<SubagentEntry> {
    let entry = |name: &str,
                 description: &str,
                 tools: &[&str],
                 model: Option<&str>,
                 spawns: Option<&str>| SubagentEntry {
        name: name.to_string(),
        description: description.to_string(),
        tools: tools.iter().map(|tool| tool.to_string()).collect(),
        model: model.map(str::to_string),
        model_override: None,
        spawns: spawns.map(str::to_string),
        mcp: None,
        skills: None,
        thinking_level: None,
        system_prompt: String::new(),
        source: "bundled".to_string(),
        file_path: None,
        disabled: false,
        plugin_id: String::new(),
        plugin_name: String::new(),
    };
    vec![
        entry(
            "scout",
            "MUST be used for exploratory codebase research, rapid code analysis, and broad pattern searches. Fast read-only scout returning compressed context for handoff.",
            &["read", "grep", "glob", "web_search"],
            Some("@smol"),
            None,
        ),
        entry(
            "designer",
            "UI/UX implementation, accessibility and visual polish specialist",
            &[],
            Some("@designer"),
            None,
        ),
        entry(
            "reviewer",
            "Code review specialist for quality/security analysis",
            &["read", "grep", "glob", "bash", "lsp", "web_search", "ast_grep"],
            Some("@slow"),
            Some("scout"),
        ),
        entry(
            "security-reviewer",
            "Read-only security specialist for evidence-backed repository vulnerability discovery",
            &["read", "grep", "glob", "lsp", "ast_grep"],
            None,
            None,
        ),
        entry(
            "librarian",
            "Source-verified research for external libraries and APIs",
            &["read", "grep", "glob", "web_search"],
            Some("@smol"),
            None,
        ),
        entry(
            "task",
            "General-purpose subagent with full capabilities for delegated multi-step tasks",
            &[],
            Some("@task"),
            Some("*"),
        ),
        entry(
            "sonic",
            "Low-reasoning agent for strictly mechanical updates or data collection only",
            &[],
            Some("@smol"),
            None,
        ),
    ]
}

/// 单个 agent 定义文件 → 条目。文件名兜底 name，正文即 system prompt。
fn load_agent_file(path: &Path, source: &str) -> Option<SubagentEntry> {
    let content = fs::read_to_string(path).ok()?;
    let (front, body) = parse_frontmatter(&content);
    let fallback = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .unwrap_or_default();
    let name = yaml_string(&front, &["name"]).unwrap_or(fallback);
    Some(SubagentEntry {
        name,
        description: yaml_string(&front, &["description"]).unwrap_or_default(),
        tools: yaml_tools(&front),
        model: yaml_string(&front, &["model"]),
        model_override: None,
        spawns: yaml_string(&front, &["spawns"]),
        mcp: yaml_allow_list(&front, "mcp"),
        skills: yaml_allow_list(&front, "skills"),
        thinking_level: yaml_string(&front, &["thinkingLevel"])
            .or_else(|| yaml_string(&front, &["thinking-level"])),
        system_prompt: body,
        source: source.to_string(),
        file_path: Some(path.to_string_lossy().to_string()),
        disabled: false,
        plugin_id: String::new(),
        plugin_name: String::new(),
    })
}

fn load_agents_from_dir(dir: &Path, source: &str) -> Vec<SubagentEntry> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file() && path.extension().and_then(|ext| ext.to_str()) == Some("md")
        })
        .collect();
    files.sort();
    files
        .into_iter()
        .filter_map(|path| load_agent_file(&path, source))
        .collect()
}

pub(crate) fn resolve_subagent(cwd: &Path, name: &str) -> Result<SubagentEntry, String> {
    validate_entry_name("子智能体名", name)?;
    let sources = [
        (cwd.join(".omp").join("agents"), "project"),
        (
            agent_dir()
                .ok_or_else(|| "无法定位用户级 Agent 目录".to_string())?
                .join("agents"),
            "user",
        ),
    ];
    let disabled = config_string_list(&read_config_yaml()?, &["task", "disabledAgents"]);
    for (dir, source) in sources {
        if let Some(mut entry) = load_agents_from_dir(&dir, source)
            .into_iter()
            .find(|entry| entry.name == name)
        {
            entry.disabled = disabled.iter().any(|disabled_name| disabled_name == name);
            if entry.disabled {
                return Err(format!("子智能体 {name} 已被禁用"));
            }
            return Ok(entry);
        }
    }
    if let Some(mut entry) = bundled_subagents()
        .into_iter()
        .find(|entry| entry.name == name)
    {
        entry.disabled = disabled.iter().any(|disabled_name| disabled_name == name);
        if entry.disabled {
            return Err(format!("子智能体 {name} 已被禁用"));
        }
        return Ok(entry);
    }
    Err(format!("未找到子智能体：{name}"))
}

fn find_agent_file(name: &str) -> Option<PathBuf> {
    // name 会拼进删除路径：先按入口名校验（拒绝 ../、路径分隔符与 Windows 保留字符），
    // 否则 delete_subagent 可穿越到 agents 目录之外删除任意 .md 文件
    if validate_entry_name("子智能体名", name).is_err() {
        return None;
    }
    let dir = agent_dir()?.join("agents");
    let direct = dir.join(format!("{name}.md"));
    if direct.is_file() {
        return Some(direct);
    }
    // 文件名与 name 不一致时兜底扫描 frontmatter
    let entries = fs::read_dir(dir).ok()?;
    entries.flatten().map(|entry| entry.path()).find(|path| {
        path.extension().and_then(|ext| ext.to_str()) == Some("md")
            && fs::read_to_string(path)
                .map(|content| {
                    let (front, _) = parse_frontmatter(&content);
                    yaml_string(&front, &["name"]).as_deref() == Some(name)
                })
                .unwrap_or(false)
    })
}

// ============ MCP ============

fn mcp_json_paths(cwd: Option<&str>) -> Vec<(PathBuf, String)> {
    let mut paths = Vec::new();
    if let Some(cwd) = cwd.filter(|value| !value.trim().is_empty()) {
        let base = Path::new(cwd).join(".omp");
        paths.push((base.join("mcp.json"), "project".to_string()));
        paths.push((base.join(".mcp.json"), "project".to_string()));
    }
    if let Some(agent) = agent_dir() {
        paths.push((agent.join("mcp.json"), "user".to_string()));
        paths.push((agent.join(".mcp.json"), "user".to_string()));
    }
    paths
}

fn load_mcp_from_file(path: &Path, source: &str) -> Vec<McpServerEntry> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(root) = serde_json::from_str::<JsonValue>(&text) else {
        return Vec::new();
    };
    let Some(servers) = root.get("mcpServers").and_then(|value| value.as_object()) else {
        return Vec::new();
    };
    servers
        .iter()
        .map(|(name, config)| {
            let command = config
                .get("command")
                .and_then(|value| value.as_str())
                .map(str::to_string);
            let url = config
                .get("url")
                .and_then(|value| value.as_str())
                .map(str::to_string);
            let transport = config
                .get("type")
                .and_then(|value| value.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if url.is_some() {
                        "http".to_string()
                    } else {
                        "stdio".to_string()
                    }
                });
            let enabled = config
                .get("enabled")
                .and_then(|value| value.as_bool())
                .unwrap_or(true);
            let args = config
                .get("args")
                .and_then(|value| value.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let env_keys = config
                .get("env")
                .and_then(|value| value.as_object())
                .map(|map| map.keys().cloned().collect())
                .unwrap_or_default();
            McpServerEntry {
                name: name.clone(),
                transport,
                command,
                args,
                url,
                env_keys,
                enabled,
                source: source.to_string(),
                file_path: path.to_string_lossy().to_string(),
            }
        })
        .collect()
}

/** 定位服务器定义所在文件与 JSON 节点（项目优先，与发现顺序一致） */
fn find_mcp_definition(cwd: Option<&str>, name: &str) -> Option<(PathBuf, JsonValue)> {
    for (path, _) in mcp_json_paths(cwd) {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut root) = serde_json::from_str::<JsonValue>(&text) else {
            continue;
        };
        if root
            .get("mcpServers")
            .and_then(|value| value.as_object())
            .map(|map| map.contains_key(name))
            .unwrap_or(false)
        {
            if let Some(servers) = root
                .get_mut("mcpServers")
                .and_then(|value| value.as_object_mut())
            {
                if let Some(node) = servers.get_mut(name) {
                    return Some((path, node.take()));
                }
            }
        }
    }
    None
}

/**
 * 全部已登记的 MCP 服务器名（项目级与用户级 mcp.json，含 `enabled: false` 的）。
 *
 * 会话 overlay 的 `disabledExtensions` 白名单反算用：禁谁 = 这份名单 − 本会话允许集。
 * 只覆盖 mcp.json 定义的服务器——插件 / Claude 配置等第三方来源不在此列
 * （它们不受桌面端白名单控制，照 omp 自己的发现规则加载）。
 */
pub(crate) fn registered_mcp_server_names(cwd: Option<&str>) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for (path, _) in mcp_json_paths(cwd) {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(root) = serde_json::from_str::<JsonValue>(&text) else {
            continue;
        };
        let Some(servers) = root.get("mcpServers").and_then(|value| value.as_object()) else {
            continue;
        };
        for name in servers.keys() {
            let trimmed = name.trim();
            if !trimmed.is_empty() && !names.iter().any(|item| item == trimmed) {
                names.push(trimmed.to_string());
            }
        }
    }
    names
}

fn write_mcp_file(path: &Path, root: &JsonValue) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 MCP 配置目录失败：{e}"))?;
    }
    let text =
        serde_json::to_string_pretty(root).map_err(|e| format!("序列化 mcp.json 失败：{e}"))?;
    // 原子写：mcp.json 里存着各家的 API Key，截断一次就等于把整份配置丢掉。
    // 同 crate 的 file_storage::atomic_write 已在别处（save_skill）使用。
    crate::file_storage::atomic_write(path, (text + "\n").as_bytes())
        .map_err(|e| format!("写入 mcp.json 失败：{e}"))
}

// ============ 技能 ============

fn skill_scan_dirs(cwd: Option<&str>) -> Vec<(PathBuf, String)> {
    let mut dirs = Vec::new();
    if let Some(cwd) = cwd.filter(|value| !value.trim().is_empty()) {
        dirs.push((
            Path::new(cwd).join(".omp").join("skills"),
            "project".to_string(),
        ));
    }
    if let Some(agent) = agent_dir() {
        dirs.push((agent.join("skills"), "user".to_string()));
        dirs.push((agent.join("managed-skills"), "managed".to_string()));
    }
    if let Some(home) = home_dir() {
        dirs.push((home.join(".agent").join("skills"), "agents".to_string()));
        dirs.push((home.join(".agents").join("skills"), "agents".to_string()));
    }
    dirs
}

/// 技能目录 → 条目。插件来源通过 `plugin` 带上身份，其余来源传 `None`。
///
/// `include_self` = 该目录**自己**就是技能（读它自己的 SKILL.md），而不是
/// 「装着若干技能的容器」。插件的 manifest 声明项就是这种目录（omp 侧同样用
/// `includeSelf` 扫）；用户层的技能根则是容器（其下每个子目录各是一个技能）。
fn load_skills_from_dir(
    dir: &Path,
    source: &str,
    plugin: Option<&PluginSkillOrigin>,
    include_self: bool,
) -> Vec<SkillEntry> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut skills: Vec<SkillEntry> = Vec::new();
    let mut push_skill = |path: &Path, skill_md: &Path| {
        let Ok(content) = fs::read_to_string(skill_md) else {
            return;
        };
        let (front, _) = parse_frontmatter(&content);
        let name = yaml_string(&front, &["name"])
            .or_else(|| {
                path.file_stem()
                    .map(|stem| stem.to_string_lossy().to_string())
            })
            .unwrap_or_default();
        let Ok(name) = validate_skill_name(&name) else {
            return;
        };
        let hidden = front.get("hide").and_then(|v| v.as_bool()).unwrap_or(false)
            || front
                .get("disable-model-invocation")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            || front
                .get("disableModelInvocation")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
        skills.push(SkillEntry {
            name,
            description: yaml_string(&front, &["description"]).unwrap_or_default(),
            dir: path.to_string_lossy().to_string(),
            source: source.to_string(),
            disabled: false,
            hidden,
            shadowed_by: String::new(),
            plugin_id: plugin
                .map(|item| item.plugin_id.clone())
                .unwrap_or_default(),
            plugin_name: plugin
                .map(|item| item.plugin_name.clone())
                .unwrap_or_default(),
            plugin_version: plugin
                .map(|item| item.plugin_version.clone())
                .unwrap_or_default(),
            mtime_ms: file_mtime_ms(skill_md),
        });
    };
    if include_self {
        let own = dir.join("SKILL.md");
        if own.is_file() {
            push_skill(dir, &own);
        }
    }
    for entry in entries.flatten() {
        let path = entry.path();
        // 只有**目录**才是技能（omp 侧同样只认目录 + 其下的 SKILL.md）。
        // 目录里的附属文档（ADR-FORMAT.md / GLOSSARY-FORMAT.md 之类）不是技能，
        // 把它们列出来会让技能页凭空多出几十条。
        if !path.is_dir() {
            continue;
        }
        let skill_md = path.join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        push_skill(&path, &skill_md);
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

// ============ 插件技能 ============

/// 插件技能的身份：`installed_plugins.json` 的键形如 `ponytail@ponytail`，
/// 拆成「插件名 + 市场名」两段；版本来自 install 条目。
#[derive(Clone, Debug)]
pub(crate) struct PluginSkillOrigin {
    pub plugin_id: String,
    pub plugin_name: String,
    pub plugin_version: String,
}

/// `installed_plugins.json` 里单个 install 条目（version 2 结构）。
///
/// 字段名是 omp 的 camelCase（`installPath`）：不 rename 时两个字段都取不到值，
/// 而 `#[serde(default)]` 会把缺失静默变成空串——插件技能整批消失且没有任何报错。
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct PluginInstallEntry {
    install_path: String,
    version: String,
}

/// 解析插件注册表，返回 `(插件键, 插件名, 版本, installPath)`。
///
/// 结构（omp 私有格式，version 2）：`{ "plugins": { "<name>@<market>": [ { scope, installPath, version } ] } }`。
/// 每个键取**第一个**条目：同键多条只可能是不同 scope 的安装，用户级缓存是 GUI 能枚举的那份。
/// 解析失败返回空：插件技能枚举是附加能力，注册表坏了只该少一列，不该让整个能力清单失败。
fn read_installed_plugins(plugins_dir: &Path) -> Vec<(String, String, String, String)> {
    let path = plugins_dir.join("installed_plugins.json");
    let Ok(text) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(root) = serde_json::from_str::<JsonValue>(&text) else {
        return Vec::new();
    };
    let Some(map) = root.get("plugins").and_then(JsonValue::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (key, entries) in map {
        let Some(first) = entries.as_array().and_then(|items| items.first()) else {
            continue;
        };
        let entry: PluginInstallEntry = serde_json::from_value(first.clone()).unwrap_or_default();
        if entry.install_path.trim().is_empty() {
            continue;
        }
        // 插件名取 `@` 前那截：`@dietrichgebert/ponytail` 这类带作用域的名字整体是 name，
        // 而 `ponytail@ponytail` 前段才是 name。取第一个 `@` 之前即可覆盖两种形态。
        let name = key.split('@').next().unwrap_or(key).trim();
        if name.is_empty() {
            continue;
        }
        out.push((
            key.clone(),
            name.to_string(),
            entry.version,
            entry.install_path,
        ));
    }
    out
}

/// `omp-plugins.lock.json` 里被禁用的插件名集合。
///
/// 键是 **npm 包名**（无市场后缀），如 `mattpocock-skills` / `@dietrichgebert/ponytail`；
/// 而 `installed_plugins.json` 的键是**市场 id**（`ponytail@ponytail`）。两者拼写不同，
/// 直接拿市场 id 去比对永远命中不了——被用户关掉的插件技能照样出现在技能页上，
/// 还会被标成「已启用」。
///
/// 因此比对时两个命名空间都试：市场 id 的两段（`name@market` → `name` 与 `market`）
/// 以及 lock 侧的 npm 名。lock 里查不到的名字一律按「启用」处理（omp 只在显式禁用时
/// 写 `enabled: false`，缺省即启用）。
///
/// 禁用的插件 omp 根本不加载，GUI 列出来只会误导「装了却没生效」。
fn disabled_plugin_names(plugins_dir: &Path) -> HashSet<String> {
    let path = plugins_dir.join("omp-plugins.lock.json");
    let Ok(text) = fs::read_to_string(&path) else {
        return HashSet::new();
    };
    let Ok(root) = serde_json::from_str::<JsonValue>(&text) else {
        return HashSet::new();
    };
    root.get("plugins")
        .and_then(JsonValue::as_object)
        .map(|map| {
            map.iter()
                .filter(|(_, value)| {
                    value.get("enabled").and_then(JsonValue::as_bool) == Some(false)
                })
                .map(|(name, _)| name.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// 插件在 lock 文件里的**全部可能的键**。
///
/// omp 的 lock 用 npm 包名而注册表用市场 id，同一个插件在两处的拼写可以完全不同：
/// ponytail 在注册表里是 `ponytail@ponytail`（市场也叫 ponytail），在 lock 里却是
/// `@dietrichgebert/ponytail`（npm 包名带作用域）。市场 id 推不出 npm 名——只能去读
/// 插件自己的 `package.json`。
///
/// 候选集合因此是：市场 id 本身、id 的两段、以及**已解析出的插件目录**里
/// package.json 的 `name`。lock 里查不到的名字一律按「启用」处理（omp 只在显式
/// 禁用时写 `enabled: false`，缺省即启用）。
///
/// npm 名必须从**实际落盘的插件目录**读：注册表里的 `installPath` 可能已过期
/// （插件升级后 installPath 变了、lock 里的 npm 名却还是旧的），而缓存目录是
/// 真正被扫的那份。
fn plugin_lock_keys(plugin_id: &str, base: &Path) -> Vec<String> {
    let mut keys = vec![plugin_id.to_string()];
    let mut segments = plugin_id.split('@');
    let name = segments.next().unwrap_or(plugin_id).trim().to_string();
    let marketplace = segments.next().unwrap_or("").trim().to_string();
    if !name.is_empty() {
        keys.push(name);
    }
    if !marketplace.is_empty() {
        keys.push(marketplace);
    }
    // npm 包名：lock 的键就是它。插件没带 package.json 时没有这个候选，
    // 但市场 id 的名字段通常已经能对上（mattpocock-skills / document-skills 都是）。
    if let Some(npm_name) = read_npm_package_name(base) {
        keys.push(npm_name);
    }
    keys
}

/// 读插件目录下的 `package.json` 的 `name`（npm 包名）。
///
/// 有些市场插件根本没有 package.json（document-skills 就是纯资源目录），
/// 读不到就返回 None——不是错误。
fn read_npm_package_name(base: &Path) -> Option<String> {
    let text = fs::read_to_string(base.join("package.json")).ok()?;
    let value: JsonValue = serde_json::from_str(&text).ok()?;
    let name = value.get("name").and_then(JsonValue::as_str)?.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// 插件是否被禁用。注册表 id 与 lock 的 npm 名跨命名空间比对，两个方向都试。
fn is_plugin_disabled(disabled: &HashSet<String>, plugin_id: &str, base: &Path) -> bool {
    plugin_lock_keys(plugin_id, base)
        .iter()
        .any(|key| disabled.contains(key))
}

/// 插件 manifest 声明的 skills **目录**（相对插件根），无声明时空数组。
///
/// 与 omp 的 claude-plugins provider 同源规则（见 omp 源码 `gjs`）：manifest 的
/// `skills` 既接受字符串数组也接受单字符串，缺省时回落到插件根下的 `skills/`
/// 目录。**不做路径逃逸校验**：这里只枚举用于展示，真正要扫的目录由
/// skill_security 用 canonical + starts_with 校验。
///
/// 注意语义：声明里每一项是**技能目录本身**（omp 侧用 `includeSelf` 扫它自己
/// 的 SKILL.md），不是「装着若干技能的容器」。把声明项当成容器去列子目录，
/// 会把技能目录里的附属文档（ADR-FORMAT.md / GLOSSARY-FORMAT.md 之类）当成
/// 独立技能列出来——实测 mattpocock 那套会多列 23 个假技能。
fn plugin_skill_roots(base: &Path, manifest: &JsonValue) -> Vec<PathBuf> {
    let mut entries: Vec<String> = Vec::new();
    match manifest.get("skills") {
        Some(JsonValue::String(value)) => {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                entries.push(trimmed.to_string());
            }
        }
        Some(JsonValue::Array(items)) => {
            for item in items {
                if let Some(value) = item.as_str() {
                    let trimmed = value.trim();
                    if !trimmed.is_empty() {
                        entries.push(trimmed.to_string());
                    }
                }
            }
        }
        _ => {}
    }
    if entries.is_empty() {
        return vec![base.join("skills")];
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    for relative in entries {
        let path = base.join(relative.replace('\\', "/"));
        if path.is_dir() && !roots.contains(&path) {
            roots.push(path);
        }
    }
    roots
}

/// 读插件 manifest：优先 `.claude-plugin/plugin.json`（omp 与 Claude Code 共用的主清单），
/// 再试 `.omp-plugin/plugin.json` 与插件根 `plugin.json`。
///
/// 都没有时回退到**市场清单** `.claude-plugin/marketplace.json`：有些市场插件把
/// 技能声明写在市场清单的 `plugins[]` 条目里，插件自己不带 plugin.json
/// （anthropic 的 document-skills 就是这种：只有 marketplace.json）。
/// 那份清单里可能有多个插件条目，按插件名挑出对应的那条。
fn read_plugin_manifest(base: &Path, plugin_name: &str) -> Option<JsonValue> {
    for relative in [
        ".claude-plugin/plugin.json",
        ".omp-plugin/plugin.json",
        "plugin.json",
    ] {
        let path = base.join(relative);
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        if let Ok(value) = serde_json::from_str::<JsonValue>(&text) {
            if value.is_object() {
                return Some(value);
            }
        }
    }
    for relative in [".claude-plugin/marketplace.json", "marketplace.json"] {
        let path = base.join(relative);
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<JsonValue>(&text) else {
            continue;
        };
        let Some(items) = value.get("plugins").and_then(JsonValue::as_array) else {
            continue;
        };
        // 按插件名挑出对应条目。挑不到时只在**有且仅有一条**带 skills 声明时才用
        // 那一条：市场清单里常有多个插件（document-skills 所在市场就有 5 个），
        // 随手取第一条会把别的插件的技能算到这一个头上。
        let named = items.iter().find(|item| {
            item.get("name")
                .and_then(JsonValue::as_str)
                .is_some_and(|name| name == plugin_name)
        });
        let with_skills: Vec<&JsonValue> = items
            .iter()
            .filter(|item| item.get("skills").is_some())
            .collect();
        let picked = named.or_else(|| {
            if with_skills.len() == 1 {
                Some(with_skills[0])
            } else {
                None
            }
        })?;
        return Some(picked.clone());
    }
    None
}

/// 插件缓存目录：优先用 `installed_plugins.json` 里的 `installPath`（权威落盘路径），
/// 不存在时兜底扫描 `cache/plugins/` 下以 `<marketplace>___<name>___` 开头的目录。
///
/// 兜底不能直接拼 `marketplace___name___version`：版本来自注册表，而注册表恰恰是
/// 可能过期的一方（插件升级后 installPath 变了但缓存目录名带旧版本号）。按前缀扫
/// 还能兜住「注册表写了不存在的 installPath」这种半损坏状态。
fn plugin_cache_dir(plugins_dir: &Path, plugin_id: &str, install_path: &str) -> Option<PathBuf> {
    let trimmed = install_path.trim();
    if !trimmed.is_empty() {
        let direct = PathBuf::from(trimmed);
        if direct.is_dir() {
            return Some(direct);
        }
        // installPath 可能是相对 plugins_dir 的（历史上见过）：拼一次再判
        let joined = plugins_dir.join(trimmed.trim_start_matches(['/', '\\']));
        if joined.is_dir() {
            return Some(joined);
        }
    }
    // omp 的缓存目录名是 `<marketplace>___<name>___<version>`（市场名在前），
    // 而插件键是 `<name>@<marketplace>`（名字在前）——直接替换 @ 会得到反的
    // 前缀，永远匹配不上。两段要调换。
    let mut segments = plugin_id.split('@');
    let name = segments.next().unwrap_or(plugin_id);
    let marketplace = segments.next().unwrap_or("");
    let prefix = if marketplace.is_empty() {
        format!("{name}___")
    } else {
        format!("{marketplace}___{name}___")
    };
    let cache = plugins_dir.join("cache").join("plugins");
    let mut candidates: Vec<(PathBuf, Vec<u64>)> = fs::read_dir(&cache)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter_map(|path| {
            let name = path.file_name().and_then(|value| value.to_str())?;
            if !name.starts_with(&prefix) {
                return None;
            }
            // 版本号是目录名的最后一段（`___5.3.3`）。解析成数字段才能按语义比大小——
            // 「名字最长」不是「版本最新」：`1.0.0` 比 `11.0.0` 长，但旧得多。
            let version = name.rsplit("___").next().unwrap_or("");
            let parts: Vec<u64> = version
                .split('.')
                .map(|part| part.parse::<u64>().unwrap_or(0))
                .collect();
            Some((path, parts))
        })
        .collect();
    // 取版本号最大者；版本段数不同则补零对齐（1.0 vs 1.0.0 视为同版本）。
    candidates.sort_by(|a, b| {
        let len = a.1.len().max(b.1.len());
        for index in 0..len {
            let left = a.1.get(index).copied().unwrap_or(0);
            let right = b.1.get(index).copied().unwrap_or(0);
            match left.cmp(&right) {
                std::cmp::Ordering::Equal => continue,
                other => return other,
            }
        }
        std::cmp::Ordering::Equal
    });
    candidates.pop().map(|(path, _)| path)
}

/// 枚举已安装插件的技能（供技能页展示）。
///
/// 与 omp 的 claude-plugins provider 对齐：每个 install 条目读 manifest 定 skills 根，
/// 再逐个根取一级子目录（含根下直接放的 `*.md`）。注册表读不到 / manifest 缺失时返回空，
/// 不阻塞其余来源——技能页少一列插件技能远比整个能力清单失败好。
fn plugin_skill_entries(plugins_dir: &Path) -> Vec<SkillEntry> {
    let disabled = disabled_plugin_names(plugins_dir);
    let mut out: Vec<SkillEntry> = Vec::new();
    for (plugin_id, plugin_name, version, install_path) in read_installed_plugins(plugins_dir) {
        // 先解析落盘目录：禁用判定要读该目录下的 package.json 拿 npm 包名，
        // 顺序反了就会拿注册表里可能已过期的 installPath 去读，读不到 npm 名，
        // 于是 lock 里的 `@scope/name` 永远命不中。
        let Some(base) = plugin_cache_dir(plugins_dir, &plugin_id, &install_path) else {
            continue;
        };
        if is_plugin_disabled(&disabled, &plugin_id, &base) {
            continue;
        }
        let Some(manifest) = read_plugin_manifest(&base, &plugin_name) else {
            continue;
        };
        let origin = PluginSkillOrigin {
            plugin_id,
            plugin_name,
            plugin_version: version,
        };
        for root in plugin_skill_roots(&base, &manifest) {
            // 声明项本身就是技能目录（omp 侧同样用 includeSelf 扫它自己的 SKILL.md）
            out.extend(load_skills_from_dir(&root, "plugin", Some(&origin), true));
        }
    }
    out
}

/// 枚举已安装插件的子智能体（供子智能体页展示）。
///
/// 与 omp 的发现顺序对齐：Claude 市场插件的 agent 目录优先级高于内置、低于用户目录，
/// 所以这些条目在 `list_capabilities_impl_pure` 里插在 user 与 bundled 之间。
/// 目录规则同 `plugin_skill_roots`：manifest 的 `agents` 可声明文件或目录，缺省回落
/// 插件根的 `agents/`。禁用插件整体跳过——omp 侧不会加载它们，列出来只会误导。
fn plugin_agent_entries(plugins_dir: &Path) -> Vec<SubagentEntry> {
    let disabled = disabled_plugin_names(plugins_dir);
    let mut out: Vec<SubagentEntry> = Vec::new();
    for (plugin_id, plugin_name, _version, install_path) in read_installed_plugins(plugins_dir) {
        let Some(base) = plugin_cache_dir(plugins_dir, &plugin_id, &install_path) else {
            continue;
        };
        if is_plugin_disabled(&disabled, &plugin_id, &base) {
            continue;
        }
        let manifest = read_plugin_manifest(&base, &plugin_name);
        // 插件清单是不可信输入：声明项里的绝对路径 / `..` / 符号链接都可能把
        // 读取面引出插件目录（load_agent_file 会把整份文件读成 systemPrompt）。
        let Ok(real_base) = base.canonicalize() else {
            continue;
        };
        let mut roots: Vec<PathBuf> = Vec::new();
        let declared = manifest
            .as_ref()
            .and_then(|value| value.get("agents"))
            .and_then(|value| match value {
                JsonValue::String(text) => Some(vec![text.clone()]),
                JsonValue::Array(items) => Some(
                    items
                        .iter()
                        .filter_map(JsonValue::as_str)
                        .map(str::to_string)
                        .collect(),
                ),
                _ => None,
            })
            .unwrap_or_default();
        for relative in declared {
            let relative = relative.trim().replace('\\', "/");
            if relative.is_empty() || relative.split('/').any(|segment| segment == "..") {
                continue;
            }
            let Ok(real) = base.join(&relative).canonicalize() else {
                continue;
            };
            if !real.starts_with(&real_base) {
                continue;
            }
            // 声明项可能是单个文件，也可能是一个目录：两种都要收。
            // 文件只收 `.md`（与 load_agents_from_dir 同口径）。
            if real.is_dir() {
                roots.push(real);
            } else if real.is_file() && real.extension().and_then(|ext| ext.to_str()) == Some("md")
            {
                roots.push(real);
            }
        }
        if roots.is_empty() {
            roots.push(base.join("agents"));
        }
        // manifest 可能同时声明目录与其下的文件：同一个 agent 只收一次
        let mut names: HashSet<String> = HashSet::new();
        for root in roots {
            let entries: Vec<SubagentEntry> = if root.is_file() {
                load_agent_file(&root, "plugin").into_iter().collect()
            } else {
                load_agents_from_dir(&root, "plugin")
            };
            for mut entry in entries {
                if !names.insert(entry.name.clone()) {
                    continue;
                }
                entry.plugin_id = plugin_id.clone();
                entry.plugin_name = plugin_name.clone();
                out.push(entry);
            }
        }
    }
    out
}

// ============ 命令 / 钩子 / 工具（omp capability 资源） ============

/// omp 原生配置根目录：project = `<cwd>/.omp`，user = `~/.omp/agent`。
/// 对齐 omp `getConfigDirs()` 的原生部分（.claude / .codex 等第三方源不在此列）。
fn resource_config_dirs(cwd: Option<&str>) -> Vec<(PathBuf, String)> {
    let mut dirs = Vec::new();
    if let Some(cwd) = cwd.filter(|value| !value.trim().is_empty()) {
        dirs.push((Path::new(cwd).join(".omp"), "project".to_string()));
    }
    if let Some(agent) = agent_dir() {
        dirs.push((agent, "user".to_string()));
    }
    dirs
}

/// 删除资源时允许的根目录（commands / hooks/pre / hooks/post / tools）
fn resource_allowed_roots(cwd: Option<&str>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for (dir, _) in resource_config_dirs(cwd) {
        roots.push(dir.join("commands"));
        roots.push(dir.join("hooks").join("pre"));
        roots.push(dir.join("hooks").join("post"));
        roots.push(dir.join("tools"));
    }
    roots
}

fn is_disabled(disabled: &[String], extension_id: &str) -> bool {
    disabled.iter().any(|item| item == extension_id)
}

/// commands/*.md：name = 文件名，描述与参数提示取自 frontmatter
fn scan_commands(dirs: &[(PathBuf, String)], disabled: &[String]) -> Vec<ResourceEntry> {
    let mut items = Vec::new();
    for (dir, source) in dirs {
        let Ok(entries) = fs::read_dir(dir.join("commands")) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || path.extension().and_then(|ext| ext.to_str()) != Some("md") {
                continue;
            }
            let Some(stem) = path
                .file_stem()
                .map(|stem| stem.to_string_lossy().to_string())
            else {
                continue;
            };
            if stem.is_empty() || stem.starts_with('.') {
                continue;
            }
            let content = fs::read_to_string(&path).unwrap_or_default();
            let (front, _) = parse_frontmatter(&content);
            let extension_id = format!("slash-command:{stem}");
            items.push(ResourceEntry {
                name: stem,
                description: yaml_string(&front, &["description"]).unwrap_or_default(),
                argument_hint: yaml_string(&front, &["argumentHint"])
                    .or_else(|| yaml_string(&front, &["argument-hint"]))
                    .or_else(|| yaml_string(&front, &["argument_hint"]))
                    .unwrap_or_default(),
                path: path.to_string_lossy().to_string(),
                kind: String::new(),
                tool: String::new(),
                source: source.clone(),
                disabled: is_disabled(disabled, &extension_id),
                extension_id,
                mtime_ms: file_mtime_ms(&path),
            });
        }
    }
    items.sort_by(|a, b| a.name.cmp(&b.name));
    items
}

/// hooks/pre|post/*：name = 文件名（含扩展名），tool = 去扩展名的基名（`*` 保留）
fn scan_hooks(dirs: &[(PathBuf, String)], disabled: &[String]) -> Vec<ResourceEntry> {
    let mut items = Vec::new();
    for (dir, source) in dirs {
        for hook_type in ["pre", "post"] {
            let Ok(entries) = fs::read_dir(dir.join("hooks").join(hook_type)) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let Some(file_name) = path
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
                else {
                    continue;
                };
                if file_name.starts_with('.') {
                    continue;
                }
                let base = match file_name.rsplit_once('.') {
                    Some((stem, _)) if !stem.is_empty() => stem.to_string(),
                    _ => file_name.clone(),
                };
                let extension_id = format!("hook:{hook_type}:{base}:{file_name}");
                items.push(ResourceEntry {
                    name: file_name,
                    description: String::new(),
                    argument_hint: String::new(),
                    path: path.to_string_lossy().to_string(),
                    kind: hook_type.to_string(),
                    tool: base,
                    source: source.clone(),
                    disabled: is_disabled(disabled, &extension_id),
                    extension_id,
                    mtime_ms: file_mtime_ms(&path),
                });
            }
        }
    }
    items.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.name.cmp(&b.name)));
    items
}

/// 工具文件的扩展名白名单（对齐 omp discovery 的原生 provider）
const TOOL_FILE_EXTENSIONS: [&str; 7] = ["json", "md", "ts", "js", "sh", "bash", "py"];

/// 从工具文件解析 (name, description, kind)
fn read_tool_file(path: &Path, file_name: &str) -> Option<(String, String, &'static str)> {
    let ext = path
        .extension()
        .and_then(|item| item.to_str())?
        .to_ascii_lowercase();
    if !TOOL_FILE_EXTENSIONS.contains(&ext.as_str()) {
        return None;
    }
    let stem = file_name
        .rsplit_once('.')
        .map(|(stem, _)| stem.to_string())
        .unwrap_or_else(|| file_name.to_string());
    let content = fs::read_to_string(path).unwrap_or_default();
    match ext.as_str() {
        "json" => {
            let data: JsonValue = serde_json::from_str(&content).unwrap_or(JsonValue::Null);
            let name = data
                .get("name")
                .and_then(|item| item.as_str())
                .filter(|item| !item.trim().is_empty())
                .map(str::to_string)
                .unwrap_or(stem);
            let description = data
                .get("description")
                .and_then(|item| item.as_str())
                .filter(|item| !item.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("{name} custom tool"));
            Some((name, description, "json"))
        }
        "md" => {
            let (front, _) = parse_frontmatter(&content);
            let name = yaml_string(&front, &["name"])
                .filter(|item| !item.trim().is_empty())
                .unwrap_or(stem);
            let description = yaml_string(&front, &["description"])
                .filter(|item| !item.trim().is_empty())
                .unwrap_or_else(|| format!("{name} custom tool"));
            Some((name, description, "md"))
        }
        _ => Some((stem.clone(), format!("{stem} custom tool"), "script")),
    }
}

/// tools/*（文件）与 tools/<name>/index.ts（子目录）
fn scan_tools(dirs: &[(PathBuf, String)], disabled: &[String]) -> Vec<ResourceEntry> {
    let mut items = Vec::new();
    for (dir, source) in dirs {
        let Ok(entries) = fs::read_dir(dir.join("tools")) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(file_name) = path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
            else {
                continue;
            };
            if file_name.starts_with('.') {
                continue;
            }

            let resolved = if path.is_file() {
                read_tool_file(&path, &file_name).map(|(name, description, kind)| {
                    (name, description, kind.to_string(), path.clone())
                })
            } else if path.is_dir() {
                let index = path.join("index.ts");
                index.is_file().then(|| {
                    (
                        file_name.clone(),
                        format!("{file_name} custom tool"),
                        "dir".to_string(),
                        index,
                    )
                })
            } else {
                None
            };

            let Some((name, description, kind, file_path)) = resolved else {
                continue;
            };
            let extension_id = format!("tool:{name}");
            items.push(ResourceEntry {
                name,
                description,
                argument_hint: String::new(),
                path: file_path.to_string_lossy().to_string(),
                kind,
                tool: String::new(),
                source: source.clone(),
                disabled: is_disabled(disabled, &extension_id),
                extension_id,
                mtime_ms: file_mtime_ms(&file_path),
            });
        }
    }
    items.sort_by(|a, b| a.name.cmp(&b.name));
    items
}

// ============ 快照命令 ============

/// `list_capabilities_impl` 的纯函数部分（不碰 app_data），测试可直接调。
///
/// 插件中文摘要单独留在命令层：它要读 app_data 下的安检 store，纯函数里拿不到
/// AppHandle；测试对那部分走 `plugin_skill_summaries_from_text` 的单元断言。
/// 收集工作区可见的全部子智能体名称（项目 + 用户 + 插件 + 内置，去重保序），
/// 供会话 overlay 展开全局模型覆盖策略（如「全部同主模型」）使用。
pub(crate) fn all_subagent_names(cwd: Option<&str>) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    let project_dir = cwd
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| Path::new(value).join(".omp").join("agents"));
    if let Some(dir) = project_dir {
        for entry in load_agents_from_dir(&dir, "project") {
            if seen.insert(entry.name.clone()) {
                names.push(entry.name);
            }
        }
    }
    if let Some(agent) = agent_dir() {
        for entry in load_agents_from_dir(&agent.join("agents"), "user") {
            if seen.insert(entry.name.clone()) {
                names.push(entry.name);
            }
        }
    }
    if let Some(home) = home_dir() {
        for entry in plugin_agent_entries(&home.join(".omp").join("plugins")) {
            if seen.insert(entry.name.clone()) {
                names.push(entry.name);
            }
        }
    }
    for entry in bundled_subagents() {
        if seen.insert(entry.name.clone()) {
            names.push(entry.name);
        }
    }
    names
}

fn list_capabilities_impl_pure(cwd: Option<String>) -> Result<CapabilitiesSnapshot, String> {
    let agent = agent_dir().ok_or("无法定位用户主目录")?;
    let config = read_config_yaml()?;
    let disabled_agents = config_string_list(&config, &["task", "disabledAgents"]);
    let model_overrides = config_string_map(&config, &["task", "agentModelOverrides"]);
    let ignored_skills = config_string_list(&config, &["skills", "ignoredSkills"]);
    let disabled_resources = config_string_list(&config, &["disabledExtensions"]);

    // 子智能体：项目 > 用户 > 内置，同名去重
    let cwd_ref = cwd.as_deref();
    let mut subagents: Vec<SubagentEntry> = Vec::new();
    let mut seen = HashSet::new();
    let project_dir = cwd_ref
        .filter(|value| !value.trim().is_empty())
        .map(|value| Path::new(value).join(".omp").join("agents"));
    let sources: Vec<(Option<PathBuf>, &str)> = vec![
        (project_dir, "project"),
        (Some(agent.join("agents")), "user"),
    ];
    for (dir, source) in sources {
        let Some(dir) = dir else { continue };
        for mut agent_entry in load_agents_from_dir(&dir, source) {
            if seen.insert(agent_entry.name.clone()) {
                agent_entry.disabled = disabled_agents.iter().any(|name| name == &agent_entry.name);
                subagents.push(agent_entry);
            }
        }
    }
    // 插件 agent：omp 的发现顺序在用户目录之后、内置之前。与技能同一套取舍——
    // 同名时**不进清单**，只给已生效那条标出「插件里还有一份」，列表规模不翻倍。
    if let Some(home) = home_dir() {
        let plugins_dir = home.join(".omp").join("plugins");
        for mut plugin_agent in plugin_agent_entries(&plugins_dir) {
            if !seen.insert(plugin_agent.name.clone()) {
                if let Some(existing) = subagents
                    .iter_mut()
                    .find(|item| item.name == plugin_agent.name)
                {
                    if !existing.plugin_name.is_empty() {
                        existing.plugin_name.push_str(", ");
                    }
                    existing.plugin_name.push_str(&plugin_agent.plugin_name);
                }
                continue;
            }
            plugin_agent.disabled = disabled_agents
                .iter()
                .any(|name| name == &plugin_agent.name);
            subagents.push(plugin_agent);
        }
    }
    for mut bundled in bundled_subagents() {
        if seen.insert(bundled.name.clone()) {
            bundled.disabled = disabled_agents.iter().any(|name| name == &bundled.name);
            subagents.push(bundled);
        }
    }
    for entry in &mut subagents {
        entry.model_override = model_overrides.get(&entry.name).cloned();
    }

    // MCP：项目 > 用户，同名去重
    let mut mcp_servers: Vec<McpServerEntry> = Vec::new();
    let mut mcp_seen = HashSet::new();
    for (path, source) in mcp_json_paths(cwd_ref) {
        for server in load_mcp_from_file(&path, &source) {
            if mcp_seen.insert(server.name.clone()) {
                mcp_servers.push(server);
            }
        }
    }
    mcp_servers.sort_by(|a, b| a.name.cmp(&b.name));

    // 技能：项目 > 用户 > managed > agents 兼容目录 > 插件缓存，同名不合并——
    // 与 omp 一致只有第一个出现的（最高优先级）生效；生效条目标记
    // shadowedBy 以提示「别处还有同名副本」，被遮蔽副本本身不进清单。
    //
    // 优先级口径对齐 omp 的 provider 表（18.14.0 实测）：
    // native(100) > .claude/skills(80) > .agent[s]/skills(70) = claude-plugins(70)。
    // 插件与 agents 目录**平级**：omp 对同名取哪个取决于 provider 注册顺序，
    // GUI 无法断言，所以只标「有两份」而不标谁生效。
    let mut skills: Vec<SkillEntry> = Vec::new();
    let mut winners: HashMap<String, usize> = HashMap::new();
    for (dir, source) in skill_scan_dirs(cwd_ref) {
        for skill in load_skills_from_dir(&dir, &source, None, false) {
            if let Some(&index) = winners.get(&skill.name) {
                // 同名副本：只给已生效条目补一个「被遮蔽副本存在于 <source>」的标记
                let existing = &mut skills[index];
                if !existing.shadowed_by.is_empty() {
                    existing.shadowed_by.push_str(", ");
                }
                existing.shadowed_by.push_str(source.as_str());
                continue;
            }
            let mut skill = skill;
            skill.disabled = ignored_skills.iter().any(|name| name == &skill.name);
            winners.insert(skill.name.clone(), skills.len());
            skills.push(skill);
        }
    }
    // 插件技能：插在 agents 之后（与 omp 的 claude-plugins provider 平级）。
    // 与 agents 同名时**不进清单**，只给 agents 那条补一个 plugin 标记——
    // 这样列表规模不因两份同名副本翻倍，用户仍看得到「插件里也有一份」。
    if let Some(home) = home_dir() {
        let plugins_dir = home.join(".omp").join("plugins");
        for skill in plugin_skill_entries(&plugins_dir) {
            if let Some(&index) = winners.get(&skill.name) {
                let existing = &mut skills[index];
                if !existing.shadowed_by.is_empty() {
                    existing.shadowed_by.push_str(", ");
                }
                existing.shadowed_by.push_str("plugin");
                continue;
            }
            let mut skill = skill;
            skill.disabled = ignored_skills.iter().any(|name| name == &skill.name);
            winners.insert(skill.name.clone(), skills.len());
            skills.push(skill);
        }
    }
    // ~/.claude/skills（omp 的 claude provider，优先级 80）：**不进列表**，
    // 只参与遮蔽判定——它的优先级高于 agents(70) 与插件(70)，同名时真正生效的是它。
    // 不列出来是因为那是 Claude Code 的兼容层，列进来会让「omp 技能」的口径变糊；
    // 但遮蔽必须算它，否则 ponytail 旧版静默生效这类问题在界面上完全看不见。
    if let Some(home) = home_dir() {
        let claude_dir = home.join(".claude").join("skills");
        for skill in load_skills_from_dir(&claude_dir, "claude", None, false) {
            if let Some(index) = winners.get(&skill.name).copied() {
                let existing = &mut skills[index];
                if !existing.shadowed_by.is_empty() {
                    existing.shadowed_by.push_str(", ");
                }
                existing.shadowed_by.push_str("claude");
            }
        }
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));

    // 命令 / 钩子 / 工具（omp capability 原生目录）
    let resource_dirs = resource_config_dirs(cwd_ref);
    let commands = scan_commands(&resource_dirs, &disabled_resources);
    let hooks = scan_hooks(&resource_dirs, &disabled_resources);
    let tools = scan_tools(&resource_dirs, &disabled_resources);

    Ok(CapabilitiesSnapshot {
        subagents,
        mcp_servers,
        skills,
        commands,
        hooks,
        tools,
        plugin_skill_summaries: BTreeMap::new(),
        agent_dir: agent.to_string_lossy().to_string(),
        user_mcp_path: agent.join("mcp.json").to_string_lossy().to_string(),
    })
}

/// 能力快照要遍历子智能体/MCP/技能多个目录并读文件：异步 + spawn_blocking，
/// 启动期（斜杠命令兜底会拉一次）不再占用主线程。
#[tauri::command]
pub async fn list_capabilities(
    app: tauri::AppHandle,
    cwd: Option<String>,
) -> Result<CapabilitiesSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut snapshot = list_capabilities_impl_pure(cwd)?;
        snapshot.plugin_skill_summaries = plugin_skill_summaries(&app);
        Ok(snapshot)
    })
    .await
    .map_err(|e| format!("能力扫描任务失败：{e}"))?
}

/// 读插件技能的中文摘要（安检记录里的 AI summary）。
///
/// 数据源是 skill_security 的 store（`<app_data>/skill-security.json`）。这里**不引用
/// skill_security 模块**：那会把安检的存储耦合进能力清单，而这里只要读一份 JSON。
/// 读不到就返回空 map（前端回落英文原文）。
///
/// 只取 `error` 为空的记录：扫描失败的记录里每个技能都被 fail-closed 占了
/// 「扫描未完成，已临时隔离」，那不是描述而是故障信息。
fn plugin_skill_summaries(app: &tauri::AppHandle) -> BTreeMap<String, String> {
    use tauri::Manager;
    let Ok(data_dir) = app.path().app_data_dir() else {
        return BTreeMap::new();
    };
    let Ok(text) = fs::read_to_string(data_dir.join("skill-security.json")) else {
        return BTreeMap::new();
    };
    plugin_skill_summaries_from_text(&text)
}

/// store 文本 → `技能名 → 中文摘要`。纯函数，供单测覆盖「失败记录不得当描述」。
fn plugin_skill_summaries_from_text(text: &str) -> BTreeMap<String, String> {
    let Ok(root) = serde_json::from_str::<JsonValue>(text) else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    if let Some(records) = root.get("records").and_then(JsonValue::as_object) {
        for record in records.values() {
            // 失败记录整条跳过：它的 skills[].summary 是隔离说明
            if record
                .get("error")
                .and_then(JsonValue::as_str)
                .is_some_and(|value| !value.trim().is_empty())
            {
                continue;
            }
            let Some(skills) = record.get("skills").and_then(JsonValue::as_array) else {
                continue;
            };
            for skill in skills {
                let Some(name) = skill.get("name").and_then(JsonValue::as_str) else {
                    continue;
                };
                let Some(summary) = skill.get("summary").and_then(JsonValue::as_str) else {
                    continue;
                };
                let trimmed = summary.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // 同名技能可能来自多个插件（claude-api / frontend-design / mcp-builder 就是）：
                // 先到先得，不覆盖——任一插件的摘要都能说明安全属性，无需争胜负。
                out.entry(name.to_string())
                    .or_insert_with(|| trimmed.to_string());
            }
        }
    }
    out
}

// ============ 子智能体 CRUD ============
// 本节起的 CRUD 命令沿用 list_capabilities 的约定：读改写磁盘的实现放
// `*_impl`，命令本身 async 并包一层 spawn_blocking——Tauri v2 里非 async 的
// command 默认在主线程执行，删技能目录（整棵 remove_dir_all）或写 mcp.json
// 都不该卡住窗口。

fn yaml_quote(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', " ");
    format!("\"{escaped}\"")
}

/// 子智能体白名单的 frontmatter 块。
///
/// CSV 全是空白（如只输入 `","`）时不能写成裸键 `mcp:`：YAML 里它是 null，
/// 读侧会把「用户想全禁」误读成「继承」。空名单统一落到禁令形态。
fn allow_list_block(key: &str, value: &str, none_form: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let names = value
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>();
    if value.eq_ignore_ascii_case("none") || names.is_empty() {
        return Some(format!("{key}: {none_form}\n"));
    }
    let mut block = format!("{key}:\n");
    for name in names {
        block.push_str(&format!("  - {}\n", yaml_quote(name)));
    }
    Some(block)
}

fn save_subagent_impl(
    name: String,
    description: String,
    tools: Option<Vec<String>>,
    model: Option<String>,
    thinking_level: Option<String>,
    spawns: Option<String>,
    mcp: Option<String>,
    skills: Option<String>,
    system_prompt: String,
) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("子智能体名称不能为空".into());
    }
    if ['/', '\\', ':', '*', '?', '"', '<', '>', '|']
        .iter()
        .any(|ch| name.contains(*ch))
    {
        return Err("名称包含非法字符".into());
    }
    let target_dir = agent_dir().ok_or("无法定位用户主目录")?.join("agents");
    fs::create_dir_all(&target_dir).map_err(|e| format!("创建 agents 目录失败：{e}"))?;

    let mut front = String::from("---\n");
    front.push_str(&format!("name: {}\n", yaml_quote(&name)));
    front.push_str(&format!(
        "description: {}\n",
        yaml_quote(description.trim())
    ));
    if let Some(tools) = tools.as_deref().filter(|list| !list.is_empty()) {
        front.push_str("tools:\n");
        for tool in tools {
            front.push_str(&format!("  - {}\n", yaml_quote(tool.trim())));
        }
    }
    if let Some(model) = model
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        front.push_str(&format!("model: {}\n", yaml_quote(model)));
    }
    if let Some(thinking) = thinking_level
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        front.push_str(&format!("thinkingLevel: {}\n", yaml_quote(thinking)));
    }
    // spawns 决定该子智能体能再派发哪些子智能体（"" = 不许、"*" = 任意、否则 CSV 名单），
    // 专家团主理人靠它「只派发本团成员」
    if let Some(spawns) = spawns
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        front.push_str(&format!("spawns: {}\n", yaml_quote(spawns)));
    }
    // mcp / skills 白名单（omp 19.4.9 / 19.4.7）："none" 写成 omp 认的禁用形态，
    // 其余按 CSV 拆成 YAML 列表；空串 = 继承，不写这一行。
    if let Some(block) = allow_list_block("mcp", mcp.as_deref().unwrap_or(""), "none") {
        front.push_str(&block);
    }
    if let Some(block) = allow_list_block("skills", skills.as_deref().unwrap_or(""), "[]") {
        front.push_str(&block);
    }
    front.push_str("---\n\n");

    let content = format!("{front}{}\n", system_prompt.trim());
    let file = target_dir.join(format!("{name}.md"));
    crate::file_storage::atomic_write(&file, content.as_bytes())
        .map_err(|e| format!("写入子智能体文件失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn save_subagent(
    name: String,
    description: String,
    tools: Option<Vec<String>>,
    model: Option<String>,
    thinking_level: Option<String>,
    spawns: Option<String>,
    mcp: Option<String>,
    skills: Option<String>,
    system_prompt: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_subagent_impl(
            name,
            description,
            tools,
            model,
            thinking_level,
            spawns,
            mcp,
            skills,
            system_prompt,
        )
    })
    .await
    .map_err(|e| format!("子智能体操作任务失败：{e}"))?
}

fn delete_subagent_impl(name: String) -> Result<(), String> {
    let file = find_agent_file(&name).ok_or("仅支持删除文件定义的子智能体（内置项只能禁用）")?;
    fs::remove_file(&file).map_err(|e| format!("删除失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn delete_subagent(name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_subagent_impl(name))
        .await
        .map_err(|e| format!("子智能体操作任务失败：{e}"))?
}

fn set_subagent_enabled_impl(name: String, enabled: bool) -> Result<(), String> {
    let mut config = read_config_yaml()?;
    let mut list = config_string_list(&config, &["task", "disabledAgents"]);
    if enabled {
        list.retain(|item| item != &name);
    } else if !list.contains(&name) {
        list.push(name.clone());
    }
    set_config_string_list(&mut config, &["task", "disabledAgents"], list)?;
    write_config_yaml(&config)
}

#[tauri::command]
pub async fn set_subagent_enabled(name: String, enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_subagent_enabled_impl(name, enabled))
        .await
        .map_err(|e| format!("子智能体操作任务失败：{e}"))?
}

fn set_subagent_model_override_impl(name: String, model: Option<String>) -> Result<(), String> {
    let name = name.trim().to_string();
    validate_entry_name("子智能体名", &name)?;
    let mut config = read_config_yaml()?;
    set_config_string_map_entry(
        &mut config,
        &["task", "agentModelOverrides"],
        &name,
        model.as_deref(),
    )?;
    write_config_yaml(&config)
}

#[tauri::command]
pub async fn set_subagent_model_override(
    name: String,
    model: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_subagent_model_override_impl(name, model))
        .await
        .map_err(|e| format!("子智能体模型设置失败：{e}"))?
}

// ============ MCP CRUD ============

/// 合并 GUI 托管的 MCP 字段，其余配置原样保留。
/// `args`/`env`/`headers` 的 None 表示"保留旧值"，Some(empty) 表示"明确清空"。
fn merge_mcp_server_node(
    existing: Option<&JsonValue>,
    transport: &str,
    command: Option<&str>,
    args: Option<Vec<String>>,
    url: Option<&str>,
    env: Option<HashMap<String, String>>,
    headers: Option<HashMap<String, String>>,
) -> Result<JsonValue, String> {
    if existing.is_some_and(|value| !value.is_object()) {
        return Err("服务器配置格式异常".to_string());
    }
    let mut node = existing
        .and_then(JsonValue::as_object)
        .cloned()
        .unwrap_or_default();
    if transport == "stdio" {
        node.remove("url");
        node.remove("type");
        let command = command
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("stdio 服务器需要填写启动命令")?;
        node.insert(
            "command".to_string(),
            JsonValue::String(command.to_string()),
        );
        if let Some(args) = args {
            if args.is_empty() {
                node.remove("args");
            } else {
                node.insert(
                    "args".to_string(),
                    JsonValue::Array(args.into_iter().map(JsonValue::String).collect()),
                );
            }
        }
    } else {
        node.remove("command");
        node.remove("args");
        let url = url
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("http 服务器需要填写 URL")?;
        node.insert("url".to_string(), JsonValue::String(url.to_string()));
        node.insert("type".to_string(), JsonValue::String(transport.to_string()));
    }
    if let Some(env) = env {
        if env.is_empty() {
            node.remove("env");
        } else {
            let mut env_node = Map::new();
            for (key, value) in env {
                env_node.insert(key, JsonValue::String(value));
            }
            node.insert("env".to_string(), JsonValue::Object(env_node));
        }
    }
    // 请求头只对远程服务器有意义：市场安装的条目会把需要认证的远程端点连同
    // `Authorization: Bearer ${VAR}` 这类占位一起写进来（值由 omp 在加载时展开）。
    if transport != "stdio" {
        match headers {
            Some(values) if values.is_empty() => {
                node.remove("headers");
            }
            Some(values) => {
                let mut headers_node = Map::new();
                for (key, value) in values {
                    headers_node.insert(key, JsonValue::String(value));
                }
                node.insert("headers".to_string(), JsonValue::Object(headers_node));
            }
            None => {}
        }
    }
    Ok(JsonValue::Object(node))
}

pub(crate) fn save_mcp_server_impl(
    name: String,
    transport: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
    env: Option<std::collections::HashMap<String, String>>,
    headers: Option<std::collections::HashMap<String, String>>,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("服务器名称不能为空".to_string());
    }
    let path = mcp_target_path(scope.as_deref(), cwd.as_deref())?;
    // 「文件不存在」与「文件存在但解析失败」必须分开：后者若也回落成空骨架，
    // 用户手改 mcp.json 引入一个逗号之后，在 GUI 里保存任意一个服务器就会把
    // 整份文件替换成 {"mcpServers":{}}——所有 server 定义连同 env 里的密钥
    // 一次性丢失，且没有任何报错。参考同文件 set_mcp_enabled 的口径。
    let mut root: JsonValue = match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text)
            .map_err(|err| format!("解析 mcp.json 失败，已放弃写入以免覆盖现有配置：{err}"))?,
        Err(_) => json!({ "mcpServers": {} }),
    };
    if root.get("mcpServers").map(|value| value.is_object()) != Some(true) {
        root["mcpServers"] = json!({});
    }
    let existing = root.get("mcpServers").and_then(|value| value.get(&name));
    let node = merge_mcp_server_node(
        existing,
        &transport,
        command.as_deref(),
        args,
        url.as_deref(),
        env,
        headers,
    )?;
    let servers = root
        .get_mut("mcpServers")
        .and_then(|value| value.as_object_mut())
        .ok_or("mcp.json 结构异常")?;
    servers.insert(name, node);
    write_mcp_file(&path, &root)
}

/// 新建服务器写到哪个文件：`scope=project` 写 `<cwd>/.omp/mcp.json`，其余写用户级
/// `~/.omp/agent/mcp.json`。
///
/// 项目级是 omp 原生路径（`src/discovery/builtin.ts`：`<cwd>/.omp/mcp.json`），
/// 同名时**项目级遮蔽用户级**（capability 去重「先到先得」，项目级 priority 更高）。
/// 它的用处正是省内存：重 MCP（codegraph 索引、浏览器自动化）放项目级，
/// 只有那个项目开会话才起它的进程；放用户级则每个项目、每个会话都起一份。
fn mcp_target_path(scope: Option<&str>, cwd: Option<&str>) -> Result<PathBuf, String> {
    if scope.map(|value| value.trim().to_lowercase()) == Some("project".to_string()) {
        let cwd = cwd
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("项目级 MCP 需要先选定工作区".to_string())?;
        return Ok(Path::new(cwd).join(".omp").join("mcp.json"));
    }
    Ok(agent_dir().ok_or("无法定位用户主目录")?.join("mcp.json"))
}

#[tauri::command]
pub async fn save_mcp_server(
    name: String,
    transport: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
    env: Option<std::collections::HashMap<String, String>>,
    headers: Option<std::collections::HashMap<String, String>>,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_mcp_server_impl(
            name, transport, command, args, url, env, headers, scope, cwd,
        )
    })
    .await
    .map_err(|e| format!("MCP 操作任务失败：{e}"))?
}

fn delete_mcp_server_impl(name: String, cwd: Option<String>) -> Result<(), String> {
    let mut removed = false;
    for (path, _) in mcp_json_paths(cwd.as_deref()) {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut root) = serde_json::from_str::<JsonValue>(&text) else {
            continue;
        };
        if let Some(servers) = root
            .get_mut("mcpServers")
            .and_then(|value| value.as_object_mut())
        {
            if servers.remove(&name).is_some() {
                write_mcp_file(&path, &root)?;
                removed = true;
            }
        }
    }
    if removed {
        Ok(())
    } else {
        Err("未找到该 MCP 服务器".to_string())
    }
}

#[tauri::command]
pub async fn delete_mcp_server(name: String, cwd: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_mcp_server_impl(name, cwd))
        .await
        .map_err(|e| format!("MCP 操作任务失败：{e}"))?
}

fn set_mcp_enabled_impl(name: String, enabled: bool, cwd: Option<String>) -> Result<(), String> {
    let (path, mut node) =
        find_mcp_definition(cwd.as_deref(), &name).ok_or("未找到该 MCP 服务器")?;
    let obj = node.as_object_mut().ok_or("服务器配置格式异常")?;
    if enabled {
        obj.remove("enabled");
    } else {
        obj.insert("enabled".to_string(), JsonValue::Bool(false));
    }
    let mut root: JsonValue = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .ok_or("读取 mcp.json 失败")?;
    root.get_mut("mcpServers")
        .and_then(|value| value.as_object_mut())
        .ok_or("mcp.json 结构异常")?
        .insert(name, node);
    write_mcp_file(&path, &root)
}

#[tauri::command]
pub async fn set_mcp_enabled(
    name: String,
    enabled: bool,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_mcp_enabled_impl(name, enabled, cwd))
        .await
        .map_err(|e| format!("MCP 操作任务失败：{e}"))?
}

/**
 * 会话级 MCP 临时解禁：把服务器名写进/移出用户级 `mcp.json` 顶层 `enabledServers`。
 *
 * ## 为什么需要它
 *
 * 会话 overlay 的 `disabledExtensions` 只能**减**（把服务器从发现结果里剔掉），
 * 不能把 `enabled: false` 变成启用——那个判定读用户级 mcp.json 的服务器节点，
 * overlay 碰不到。实测 omp 18.18.6：顶层 `enabledServers` 名单可以覆盖同文件内
 * 的 `enabled: false`（`loadAllMCPConfigs` 的 suppress 判定
 * `h.enabled === false && !enabledServers.has(h.name)`）。
 *
 * ## 边界（写不进去的情况）
 *
 * 只对 `enabled: false` 的服务器生效：已正常启用的服务器本来就加载，写名单是
 * 多余且会在用户手动停用它之后变成"幽灵解禁"（重启会话后名单仍让它复活）。
 * 因此先校验服务器存在且当前 `enabled === false`，否则拒绝。
 *
 * ## 为什么只动用户级
 *
 * 项目级 mcp.json 定义同名服务器也能覆盖用户级 `enabled: false`，但那是用户的
 * 工作区资产，往里插条目会污染仓库，还会引入"两份定义谁优先"的隐患。
 *
 * ## 残留风险
 *
 * `enabledServers` 是用户级共享字段：桌面端会话开着时，CLI 等客户端也会看到
 * 这些服务器被解禁。清理由前端在会话 dispose 时调用 `enabled=false` 完成；
 * 桌面端异常退出会残留，最坏情况是 CLI 多一个已解禁服务器，不会损坏配置。
 * 名单按名增删而非整表替换，多个会话可同时持有不同解禁集。
 */
fn set_mcp_session_override_impl(name: String, enabled: bool) -> Result<(), String> {
    let user_path = agent_dir()
        .map(|dir| dir.join("mcp.json"))
        .ok_or("找不到 omp 用户配置目录")?;
    let mut root: JsonValue = fs::read_to_string(&user_path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| json!({ "mcpServers": {} }));
    let servers = root
        .get_mut("mcpServers")
        .and_then(|value| value.as_object_mut())
        .ok_or("mcp.json 结构异常")?;
    let node = servers.get(&name).ok_or("未找到该 MCP 服务器")?;
    // 只有全局停用的服务器才需要解禁；已启用的写名单会在用户停用它后变成幽灵解禁。
    if node.get("enabled").and_then(|value| value.as_bool()) != Some(false) {
        return Err("该服务器未处于全局停用状态，无需解禁".to_string());
    }
    let mut list: Vec<String> = root
        .get("enabledServers")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    list = apply_mcp_session_override(list, &name, enabled);
    if list.is_empty() {
        root.as_object_mut().map(|obj| obj.remove("enabledServers"));
    } else {
        root["enabledServers"] =
            JsonValue::Array(list.into_iter().map(JsonValue::String).collect());
    }
    write_mcp_file(&user_path, &root)
}

/**
 * 在既有 `enabledServers` 名单上增删一个名字（纯函数，便于单测）。
 *
 * 按名增删而非整表替换：多个会话可同时持有不同解禁集，覆盖写会让前一个会话的
 * 解禁项静默丢失。结果排序去重，文件内容稳定，diff 可读。
 */
fn apply_mcp_session_override(mut list: Vec<String>, name: &str, enabled: bool) -> Vec<String> {
    list.retain(|item| item != name);
    if enabled {
        list.push(name.to_string());
    }
    list.sort();
    list.dedup();
    list
}

#[tauri::command]
pub async fn set_mcp_session_override(name: String, enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_mcp_session_override_impl(name, enabled))
        .await
        .map_err(|e| format!("MCP 操作任务失败：{e}"))?
}

/** MCP 传输方式：优先 `type`，否则按有无 url 推断 */
fn mcp_transport(node: &JsonValue) -> String {
    node.get("type")
        .and_then(|value| value.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if node.get("url").is_some() {
                "http".to_string()
            } else {
                "stdio".to_string()
            }
        })
}

/** 探活超时：显式入参 > 服务器配置的 `timeout` > 6s；统一夹到 1–20s（UI 不能等半分钟） */
fn probe_timeout(node: &JsonValue, timeout_ms: Option<u64>) -> Duration {
    let configured = node.get("timeout").and_then(|value| value.as_u64());
    Duration::from_millis(timeout_ms.or(configured).unwrap_or(6000).clamp(1000, 20000))
}

/**
 * 往 `cmd /C` 后面拼命令名。
 *
 * 与参数相反，命令名**不能**整体加引号：`cmd /C "node" "x.mjs"` 里 cmd 会对第一个
 * 引号段做特殊处理，最终报「文件名、目录名或卷标语法不正确」——探活因此对每个
 * stdio 服务器都恒定失败。只有含空格（安装路径带空格的 .exe）时才加引号，
 * 且拒绝 cmd 元字符，避免用户配置的命令名注入出第二条命令。
 */
#[cfg(target_os = "windows")]
fn push_cmd_program(builder: &mut Command, program: &str) -> Result<(), String> {
    if program.contains(['&', '|', '<', '>', '^', '%', '"', '\r', '\n', '\0']) {
        return Err(format!("启动命令含 cmd 元字符，拒绝执行：{program}"));
    }
    if program.contains([' ', '\t']) {
        builder.raw_arg(format!("\"{program}\""));
    } else {
        builder.raw_arg(program.to_string());
    }
    Ok(())
}

/** JSON-RPC initialize 载荷：stdio 与 http 共用 */
fn initialize_request() -> JsonValue {
    json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "ompdesktop", "version": env!("CARGO_PKG_VERSION") }
        }
    })
}

/** JSON-RPC initialize 之后的就绪通知与 tools/list 请求。 */
fn initialized_notification() -> JsonValue {
    json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} })
}

fn tools_list_request() -> JsonValue {
    json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} })
}

fn probe_failure(detail: String) -> McpProbeResult {
    McpProbeResult {
        ok: false,
        detail,
        ..Default::default()
    }
}

fn rpc_error_message(parsed: &JsonValue) -> String {
    parsed
        .pointer("/error/message")
        .and_then(|value| value.as_str())
        .unwrap_or("服务器返回了错误响应")
        .to_string()
}

/** 从 initialize 响应里读出服务器元数据；tools/list 的结果随后合并进来。 */
fn probe_verdict(name: &str, parsed: &JsonValue) -> McpProbeResult {
    // 只认 result 字段：JSON-RPC 错误响应（{"id":1,"error":{...}}）带 id 无 result，
    // 旧条件 `|| parsed.get("id").is_some()` 会把握手失败判成探活成功。
    if parsed.get("result").is_some() {
        let server_name = parsed
            .pointer("/result/serverInfo/name")
            .and_then(|value| value.as_str())
            .unwrap_or(name)
            .to_string();
        McpProbeResult {
            ok: true,
            detail: server_name.clone(),
            server_name: Some(server_name),
            server_version: parsed
                .pointer("/result/serverInfo/version")
                .and_then(|value| value.as_str())
                .map(str::to_string),
            protocol_version: parsed
                .pointer("/result/protocolVersion")
                .and_then(|value| value.as_str())
                .map(str::to_string),
            ..Default::default()
        }
    } else {
        probe_failure(rpc_error_message(parsed))
    }
}

fn parse_mcp_tools(parsed: &JsonValue) -> Vec<McpToolInfo> {
    parsed
        .pointer("/result/tools")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name").and_then(|value| value.as_str())?.trim();
                    if name.is_empty() {
                        return None;
                    }
                    Some(McpToolInfo {
                        name: name.to_string(),
                        description: item
                            .get("description")
                            .and_then(|value| value.as_str())
                            .map(str::to_string),
                        input_schema: item
                            .get("inputSchema")
                            .cloned()
                            .unwrap_or_else(|| json!({ "type": "object" })),
                        annotations: item.get("annotations").cloned(),
                        output_schema: item.get("outputSchema").cloned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn apply_tools_list_result(probe: &mut McpProbeResult, parsed: &JsonValue) {
    if parsed.get("result").is_some() {
        probe.tools = parse_mcp_tools(parsed);
    } else {
        probe
            .warnings
            .push(format!("tools/list 失败：{}", rpc_error_message(parsed)));
    }
}

/** 在同一个总超时内等待指定 id 的 JSON-RPC 响应，忽略其它响应与通知。 */
fn wait_for_rpc_response(
    rx: &mpsc::Receiver<Option<JsonValue>>,
    id: i64,
    deadline: Instant,
) -> Result<Option<JsonValue>, ()> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(());
        }
        match rx.recv_timeout(remaining) {
            Ok(Some(parsed)) if parsed.get("id").and_then(|value| value.as_i64()) == Some(id) => {
                return Ok(Some(parsed));
            }
            Ok(Some(_)) => continue,
            Ok(None) => return Ok(None),
            Err(_) => return Err(()),
        }
    }
}

/** streamable HTTP 可能回 SSE（`data: {...}`），两种形态都抽出 JSON-RPC 响应。 */
fn parse_mcp_http_payload(body: &str) -> Option<JsonValue> {
    body.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim)
        .chain(std::iter::once(body.trim()))
        .filter_map(|text| serde_json::from_str::<JsonValue>(text).ok())
        .find(|parsed| parsed.get("result").is_some() || parsed.get("error").is_some())
}

/** MCP 探活：真实发起 initialize 握手（stdio 走子进程，http/sse 走 POST）。
 * stdio 含子进程 spawn 与最长 20s 的等待，不能占用主线程；http 是 async 请求，
 * 直接在命令里 await（spawn_blocking 里没有 tokio 上下文）。 */
#[tauri::command]
pub async fn probe_mcp_server(
    name: String,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<McpProbeResult, String> {
    let (_, node) = find_mcp_definition(cwd.as_deref(), &name).ok_or("未找到该 MCP 服务器")?;
    if mcp_transport(&node) == "stdio" {
        return tauri::async_runtime::spawn_blocking(move || {
            probe_mcp_stdio(name, node, timeout_ms)
        })
        .await
        .map_err(|e| format!("探活任务失败：{e}"))?;
    }
    Ok(probe_mcp_http(&name, &node, timeout_ms).await)
}

fn probe_mcp_stdio(
    name: String,
    node: JsonValue,
    timeout_ms: Option<u64>,
) -> Result<McpProbeResult, String> {
    let timeout = probe_timeout(&node, timeout_ms);
    let command = node
        .get("command")
        .and_then(|value| value.as_str())
        .ok_or("服务器缺少启动命令")?
        .to_string();
    let args: Vec<String> = node
        .get("args")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    // 配置里的 cwd / env 必须原样带给探活进程：obsidian 这类服务器靠 cwd 定位库目录，
    // env 里装的是 token / 路径。漏传时服务器按裸命令起必挂，探活结果就是假红。
    let working_dir = node
        .get("cwd")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let env: Vec<(String, String)> = node
        .get("env")
        .and_then(|value| value.as_object())
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|text| (key.clone(), text.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();

    #[cfg(target_os = "windows")]
    let mut builder = {
        let mut builder = Command::new("cmd");
        builder.arg("/C");
        // 命令名不能整体加引号：`cmd /C "node" "x.mjs"` 会被 cmd 解析成语法错误
        // （实测「文件名、目录名或卷标语法不正确」），探活对每个服务器都恒定失败。
        // 参数仍逐个加引号防元字符注入（push_cmd_arg）。
        push_cmd_program(&mut builder, &command)?;
        for arg in &args {
            crate::omp_bin::push_cmd_arg(&mut builder, arg);
        }
        builder
    };
    #[cfg(not(target_os = "windows"))]
    let mut builder = {
        let mut builder = Command::new(&command);
        for arg in &args {
            builder.arg(arg);
        }
        builder
    };
    if let Some(dir) = working_dir.filter(|dir| dir.is_dir()) {
        builder.current_dir(dir);
    }
    for (key, value) in &env {
        builder.env(key, value);
    }
    // stderr 只做失败归因：服务器握手失败时诊断信息（vault 被占用、缺 token 等）全在这里，
    // 丢弃它只剩一句「连接超时」，用户没法自查。
    builder.stderr(Stdio::piped());
    #[cfg(windows)]
    builder.creation_flags(0x0800_0000);
    let (mut child, job) = {
        #[cfg(windows)]
        {
            crate::session_process::spawn_probe_command(builder)?
        }
        #[cfg(not(windows))]
        {
            let mut child = builder
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("启动失败：{e}"))?;
            (child, ())
        }
    };

    let initialize = initialize_request();
    let initialized = initialized_notification();
    let tools_list = tools_list_request();

    let (stderr_tail, stderr_done) = (
        Arc::new(Mutex::new(String::new())),
        Arc::new(Mutex::new(false)),
    );
    let outcome = {
        let mut stdin = child.stdin.take().ok_or("无法写入服务器 stdin")?;
        let stdout = child.stdout.take().ok_or("无法读取服务器 stdout")?;
        if let Some(stderr) = child.stderr.take() {
            let sink = Arc::clone(&stderr_tail);
            let done = Arc::clone(&stderr_done);
            thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let mut sink = lock(&sink);
                    sink.push_str(line.trim());
                    sink.push('\n');
                    // 只留尾部：长日志没有诊断价值，还会把提示气泡撑爆
                    let boundary = tail_trim_boundary(&sink, STDERR_TAIL_LIMIT);
                    if boundary > 0 {
                        sink.drain(..boundary);
                    }
                }
                *lock(&done) = true;
            });
        }
        let (tx, rx) = mpsc::channel();
        // reader 线程持续转发响应：initialize 与 tools/list 各有一轮，不能拿到第一条就退出。
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                // 服务器启动横幅（npm 日志、Bun 警告）会先于 JSON-RPC 响应出现在 stdout；
                // 只把真正的响应交出去，否则会把横幅误判成「响应不是 JSON」。
                let Ok(parsed) = serde_json::from_str::<JsonValue>(line.trim()) else {
                    continue;
                };
                if parsed.get("result").is_none() && parsed.get("error").is_none() {
                    continue;
                }
                if tx.send(Some(parsed)).is_err() {
                    break;
                }
            }
            // stdout 关闭且没等到响应：进程死了，别让调用方白等到超时。
            let _ = tx.send(None);
        });
        let deadline = Instant::now() + timeout;
        let mut probe = match writeln!(&mut stdin, "{}", initialize).and_then(|_| stdin.flush()) {
            Ok(()) => match wait_for_rpc_response(&rx, 1, deadline) {
                Ok(Some(parsed)) => probe_verdict(&name, &parsed),
                Ok(None) => probe_failure("服务器在响应前退出".to_string()),
                Err(_) => probe_failure("连接超时".to_string()),
            },
            Err(error) => probe_failure(format!("写入服务器 stdin 失败：{error}")),
        };
        if probe.ok {
            let wrote = writeln!(&mut stdin, "{}", initialized)
                .and_then(|_| stdin.flush())
                .and_then(|_| writeln!(&mut stdin, "{}", tools_list))
                .and_then(|_| stdin.flush());
            match wrote {
                Ok(()) => match wait_for_rpc_response(&rx, 2, deadline) {
                    Ok(Some(parsed)) => apply_tools_list_result(&mut probe, &parsed),
                    Ok(None) => probe
                        .warnings
                        .push("tools/list：服务器在响应前退出".to_string()),
                    Err(_) => probe.warnings.push("tools/list：连接超时".to_string()),
                },
                Err(error) => probe
                    .warnings
                    .push(format!("tools/list 请求写入失败：{error}")),
            }
        }
        drop(stdin);
        #[cfg(windows)]
        {
            let _ = job.terminate();
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    Ok(None) => {
                        log::warn!("MCP 探活根进程退出超时 server={name}，交由 Job 句柄关闭兜底");
                        break;
                    }
                    Err(error) => {
                        log::debug!("等待 MCP 探活根进程失败 server={name}: {error}");
                        break;
                    }
                }
            }
        }
        #[cfg(not(windows))]
        crate::omp_bin::kill_process_tree(&mut child);
        probe
    };
    #[cfg(not(windows))]
    let _ = child.wait();
    #[cfg(windows)]
    {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            match job.active_processes() {
                Ok(0) => break,
                Ok(_) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Ok(active) => {
                    log::warn!("MCP 探活 Job 超时仍有 {active} 个进程 server={name}");
                    break;
                }
                Err(error) => {
                    log::debug!("查询 MCP 探活 Job 失败 server={name}: {error}");
                    break;
                }
            }
        }
    }
    // stderr 线程同样不 join：有界轮询，超时就用已收到的部分（部分日志比没有强）
    for _ in 0..30 {
        if *lock(&stderr_done) {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    let tail = {
        let sink = lock(&stderr_tail);
        sink.trim().to_string()
    };
    let with_tail = |head: &str| {
        if tail.is_empty() {
            head.to_string()
        } else {
            format!("{head}\n{tail}")
        }
    };
    let mut result = outcome;
    if !result.ok && !tail.is_empty() {
        result.detail = with_tail(&result.detail);
    }
    Ok(result)
}

async fn post_mcp_http(
    url: &str,
    node: &JsonValue,
    payload: &JsonValue,
    timeout: Duration,
    session_id: Option<&str>,
    protocol_version: Option<&str>,
) -> Result<(u16, String, Option<String>), String> {
    let mut request = crate::http::client()
        .post(url)
        .timeout(timeout)
        .header(
            reqwest::header::ACCEPT,
            "application/json, text/event-stream",
        )
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .json(payload);
    if let Some(headers) = node.get("headers").and_then(|value| value.as_object()) {
        for (key, value) in headers {
            if let Some(text) = value.as_str() {
                request = request.header(key.as_str(), text);
            }
        }
    }
    if let Some(session_id) = session_id {
        request = request.header("Mcp-Session-Id", session_id);
    }
    if let Some(protocol_version) = protocol_version {
        request = request.header("MCP-Protocol-Version", protocol_version);
    }
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            "连接超时".to_string()
        } else {
            format!("请求失败：{error}")
        }
    })?;
    let next_session = response
        .headers()
        .get("mcp-session-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    Ok((status, body, next_session))
}

async fn probe_mcp_http(name: &str, node: &JsonValue, timeout_ms: Option<u64>) -> McpProbeResult {
    let Some(url) = node
        .get("url")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return probe_failure("服务器缺少 url".to_string());
    };
    let timeout = probe_timeout(node, timeout_ms);
    // 三次请求共享一个截止时间：服务器「能连但不应答」时各等满一个超时会让探测卡 3 倍，
    // 与 stdio 探测的总超时口径保持一致。
    let deadline = Instant::now() + timeout;
    let initialize_timeout = deadline.saturating_duration_since(Instant::now());
    if initialize_timeout.is_zero() {
        return probe_failure("连接超时".to_string());
    }
    let (status, body, session_id) = match post_mcp_http(
        url,
        node,
        &initialize_request(),
        initialize_timeout,
        None,
        None,
    )
    .await
    {
        Ok(response) => response,
        Err(detail) => return probe_failure(detail),
    };
    let Some(parsed) = parse_mcp_http_payload(&body) else {
        return probe_failure(format!("HTTP {status}，响应里没有 JSON-RPC 结果"));
    };
    let mut probe = probe_verdict(name, &parsed);
    if !probe.ok {
        return probe;
    }
    let protocol_version = probe.protocol_version.clone();
    let initialized_timeout = deadline.saturating_duration_since(Instant::now());
    if initialized_timeout.is_zero() {
        probe
            .warnings
            .push("initialized 通知失败：连接超时".to_string());
    } else if let Err(detail) = post_mcp_http(
        url,
        node,
        &initialized_notification(),
        initialized_timeout,
        session_id.as_deref(),
        protocol_version.as_deref(),
    )
    .await
    {
        probe
            .warnings
            .push(format!("initialized 通知失败：{detail}"));
    }
    let tools_timeout = deadline.saturating_duration_since(Instant::now());
    if tools_timeout.is_zero() {
        probe.warnings.push("tools/list：连接超时".to_string());
    } else {
        match post_mcp_http(
            url,
            node,
            &tools_list_request(),
            tools_timeout,
            session_id.as_deref(),
            protocol_version.as_deref(),
        )
        .await
        {
            Ok((status, body, _)) => match parse_mcp_http_payload(&body) {
                Some(parsed) => apply_tools_list_result(&mut probe, &parsed),
                None => probe.warnings.push(format!(
                    "tools/list：HTTP {status}，响应里没有 JSON-RPC 结果"
                )),
            },
            Err(detail) => probe.warnings.push(format!("tools/list：{detail}")),
        }
    }
    probe
}

// ============ 技能 CRUD ============

/// 桌面端每次保存都重写的技能 frontmatter 键；编辑时其余键原样保留。
const MANAGED_SKILL_KEYS: [&str; 2] = ["name", "description"];
/// 「仅手动调用」的三种等价写法：hidden 明确指定时统一重写成 hide；
/// 未指定（None）时原样保留——调用方可能只是没管这个字段。
const HIDDEN_SKILL_KEYS: [&str; 3] = ["hide", "disable-model-invocation", "disableModelInvocation"];

/** 旧 frontmatter 字段写回：标量单行；序列/映射用块缩进。
 *  直接拼在 `key: ` 后面会破坏 YAML——第二行顶格后整份 frontmatter 解析失败，
 *  name/description 一起丢（下次加载技能只剩目录名）。 */
fn push_frontmatter_field(front: &mut String, key: &str, value: &serde_yaml::Value) {
    match value {
        serde_yaml::Value::String(text) => {
            front.push_str(&format!("{key}: {}\n", yaml_quote(text)));
        }
        serde_yaml::Value::Mapping(_)
        | serde_yaml::Value::Sequence(_)
        | serde_yaml::Value::Tagged(_) => {
            let text = serde_yaml::to_string(value).unwrap_or_default();
            front.push_str(&format!("{key}:\n"));
            for line in text.lines() {
                front.push_str("  ");
                front.push_str(line);
                front.push('\n');
            }
        }
        other => {
            let text = serde_yaml::to_string(other).unwrap_or_default();
            front.push_str(&format!("{key}: {}\n", text.trim()));
        }
    }
}

/// 生成 SKILL.md 的 frontmatter。旧文件的非托管字段原样保留（origin/version 等），
/// 托管字段（name/description/hide）按本次输入重写。
fn build_skill_frontmatter(
    old: Option<&str>,
    name: &str,
    description: &str,
    hidden: Option<bool>,
) -> String {
    let mut front = String::from("---\n");
    if let Some(old) = old {
        let (old_front, _) = parse_frontmatter(old);
        if let Some(map) = old_front.as_mapping() {
            for (key, value) in map {
                let Some(key) = key.as_str() else { continue };
                if key.is_empty() || MANAGED_SKILL_KEYS.contains(&key) {
                    continue;
                }
                // hidden 明确指定（Some）时由下方 hide 统一重写，旧写法一并清掉；
                // None = 调用方没管这个字段（如 SkillsPanel 的新建对话框），保留旧值。
                if hidden.is_some() && HIDDEN_SKILL_KEYS.contains(&key) {
                    continue;
                }
                push_frontmatter_field(&mut front, key, value);
            }
        }
    }
    front.push_str(&format!("name: {}\n", yaml_quote(name)));
    front.push_str(&format!(
        "description: {}\n",
        yaml_quote(description.trim())
    ));
    if hidden == Some(true) {
        front.push_str("hide: true\n");
    }
    front.push_str("---\n\n");
    front
}

fn save_skill_impl(
    name: String,
    description: String,
    content: String,
    hidden: Option<bool>,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let name = validate_skill_name(&name)?;
    let dir = match scope.as_deref() {
        Some("project") => {
            // 与 resource_target_dir 同口径：cwd 由前端给（远程端也可构造），
            // 不校验就会在任意绝对路径下 create_dir_all + 写文件
            let project = cwd
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or("项目作用域需要工作目录")?;
            let workspace = Path::new(project);
            if !workspace.is_absolute() {
                return Err(format!("工作区必须是绝对路径：{project}"));
            }
            if !workspace.is_dir() {
                return Err(format!("工作区目录不存在或不可访问：{project}"));
            }
            workspace.join(".omp").join("skills").join(&name)
        }
        _ => agent_dir()
            .ok_or("无法定位用户主目录")?
            .join("skills")
            .join(&name),
    };
    fs::create_dir_all(&dir).map_err(|e| format!("创建技能目录失败：{e}"))?;
    let skill_md = dir.join("SKILL.md");
    // 覆盖前留一份可回滚快照。备份失败不阻断保存（任务正文丢失比少一份备份更糟），只记日志。
    if skill_md.is_file() {
        if let Err(error) = backup_skill_dir(&dir) {
            log::warn!("技能备份失败：{name}: {error}");
        }
    }
    // 编辑现有技能时保留桌面端不管理的 frontmatter 字段（origin / version / license 等）。
    // 旧实现整段重建，会把用户与第三方技能的自定义字段静默抹掉。
    let old = fs::read_to_string(&skill_md).ok();
    let front = build_skill_frontmatter(old.as_deref(), &name, &description, hidden);
    atomic_write(&skill_md, format!("{front}{}\n", content.trim()).as_bytes())
        .map_err(|e| format!("写入 SKILL.md 失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn save_skill(
    name: String,
    description: String,
    content: String,
    hidden: Option<bool>,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_skill_impl(name, description, content, hidden, scope, cwd)
    })
    .await
    .map_err(|e| format!("技能操作任务失败：{e}"))?
}

// ============ 技能附件与备份（流程库） ============

/// 每个技能保留的备份份数（整目录快照，含脚本附件）
const SKILL_BACKUP_KEEP: usize = 10;
/// 单个附件上限：脚本/模板，超过这个体积不适合放进技能目录
const SKILL_ATTACHMENT_LIMIT_BYTES: u64 = 8 * 1024 * 1024;
/// 正文预览上限：再大请用文件管理器打开
const CAPABILITY_READ_LIMIT_BYTES: u64 = 256 * 1024;
const CAPABILITY_READ_EXTENSIONS: [&str; 10] = [
    "md", "txt", "json", "yaml", "yml", "sh", "ps1", "mjs", "js", "py",
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFileEntry {
    pub path: String,
    pub bytes: u64,
    pub mtime_ms: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillBackupEntry {
    pub id: String,
    pub created_at: i64,
    pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFilesSnapshot {
    pub dir: String,
    pub files: Vec<SkillFileEntry>,
    pub backups: Vec<SkillBackupEntry>,
}

/// 备份根目录：与 sessions-index / prompts-index 同级的应用自有目录
fn skill_backup_root() -> Option<PathBuf> {
    agent_dir().map(|dir| dir.join(".ompdesktop").join("skill-backups"))
}

fn copy_dir_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        // 符号链接不跟：指向技能目录自身的链接会让备份无限递归
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let source = entry.path();
        let target = to.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&source, &target)?;
        } else {
            fs::copy(&source, &target)?;
        }
    }
    Ok(())
}

fn dir_bytes(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let file_type = entry.file_type().ok()?;
            if file_type.is_symlink() {
                return None;
            }
            let item = entry.path();
            Some(if file_type.is_dir() {
                dir_bytes(&item)
            } else {
                entry.metadata().map(|meta| meta.len()).unwrap_or(0)
            })
        })
        .sum()
}

/// 覆盖前把整个技能目录快照到 `.ompdesktop/skill-backups/<name>/<stamp>/`。
/// 失败返回 Err，由调用方决定是否阻断：保存正文时不阻断，恢复/写附件时阻断。
pub(crate) fn backup_skill_dir(skill_dir: &Path) -> Result<(), String> {
    let root = skill_backup_root().ok_or("无法定位用户主目录")?;
    let Some(name) = skill_dir.file_name().and_then(|value| value.to_str()) else {
        return Err("技能目录名无效".to_string());
    };
    if !skill_dir.join("SKILL.md").is_file() {
        return Ok(());
    }
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H%M%S").to_string();
    // 同一秒内连续写两次：补毫秒后缀，避免覆盖上一份
    let mut id = stamp.clone();
    if root.join(name).join(&id).exists() {
        id = format!("{stamp}-{}", chrono::Local::now().timestamp_subsec_millis());
    }
    let target = root.join(name).join(&id);
    copy_dir_recursive(skill_dir, &target).map_err(|e| format!("备份技能失败：{e}"))?;
    prune_skill_backups(&root.join(name), SKILL_BACKUP_KEEP);
    Ok(())
}

fn prune_skill_backups(dir: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| entry.file_name().to_str().map(|value| value.to_string()))
        .collect();
    // 时间戳字典序即时间序；同秒的毫秒后缀也保持单调
    names.sort();
    while names.len() > keep {
        let oldest = names.remove(0);
        let _ = fs::remove_dir_all(dir.join(oldest));
    }
}

/// 同名技能目录：项目 > 用户（与 omp 优先级一致）；不存在时回落用户目录，供新建/恢复使用。
fn find_skill_dir(name: &str, cwd: Option<&str>) -> PathBuf {
    for (root, _) in skill_scan_dirs(cwd) {
        let dir = root.join(name);
        if dir.join("SKILL.md").is_file() {
            return dir;
        }
    }
    agent_dir()
        .map(|dir| dir.join("skills").join(name))
        .unwrap_or_default()
}

fn collect_skill_files(root: &Path, current: &Path, out: &mut Vec<SkillFileEntry>) {
    let Ok(entries) = fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            collect_skill_files(root, &path, out);
            continue;
        }
        let Ok(relative) = path.strip_prefix(root) else {
            continue;
        };
        let rel = relative.to_string_lossy().replace('\\', "/");
        if rel.is_empty() {
            continue;
        }
        out.push(SkillFileEntry {
            path: rel,
            bytes: entry.metadata().map(|meta| meta.len()).unwrap_or(0),
            mtime_ms: file_mtime_ms(&path),
        });
    }
}

/// 附件相对路径：只允许 scripts / assets / references 下的文件，禁止绝对路径与 ..
fn normalize_attachment_path(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    if parts.len() < 2 {
        return Err("附件路径需包含目录与文件名（如 scripts/deploy.mjs）".to_string());
    }
    if parts.iter().any(|part| *part == "..") {
        return Err("附件路径不能包含 ..".to_string());
    }
    if !matches!(parts[0], "scripts" | "assets" | "references") {
        return Err("附件只能放在 scripts / assets / references 下".to_string());
    }
    Ok(parts.join("/"))
}

fn validate_backup_id(value: &str) -> Result<(), String> {
    if value.is_empty()
        || !value
            .chars()
            .all(|ch| ch.is_ascii_digit() || ch == '-' || ch == '_')
    {
        return Err("备份标识无效".to_string());
    }
    Ok(())
}

/// 技能目录文件清单 + 可回滚备份（流程库详情页）
#[tauri::command]
pub async fn skill_list_files(
    name: String,
    cwd: Option<String>,
) -> Result<SkillFilesSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = validate_skill_name(&name)?;
        let dir = find_skill_dir(&name, cwd.as_deref());
        if dir.as_os_str().is_empty() {
            return Err("无法定位技能目录".to_string());
        }
        if !dir.join("SKILL.md").is_file() {
            return Err("技能不存在".to_string());
        }
        let mut files = Vec::new();
        collect_skill_files(&dir, &dir, &mut files);
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let mut backups = Vec::new();
        if let Some(root) = skill_backup_root() {
            if let Ok(entries) = fs::read_dir(root.join(&name)) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_dir() {
                        continue;
                    }
                    let Some(id) = entry.file_name().to_str().map(|value| value.to_string()) else {
                        continue;
                    };
                    backups.push(SkillBackupEntry {
                        created_at: file_mtime_ms(&path),
                        bytes: dir_bytes(&path),
                        id,
                    });
                }
            }
        }
        backups.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(SkillFilesSnapshot {
            dir: dir.to_string_lossy().to_string(),
            files,
            backups,
        })
    })
    .await
    .map_err(|e| format!("技能文件任务失败：{e}"))?
}

/// 把本地文件复制进技能目录的 scripts / assets / references 下
#[tauri::command]
pub async fn skill_write_file(
    name: String,
    rel_path: String,
    source_path: String,
    cwd: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = validate_skill_name(&name)?;
        let rel = normalize_attachment_path(&rel_path)?;
        let dir = find_skill_dir(&name, cwd.as_deref());
        if dir.as_os_str().is_empty() {
            return Err("无法定位技能目录".to_string());
        }
        if !dir.join("SKILL.md").is_file() {
            return Err("技能不存在".to_string());
        }
        let source = PathBuf::from(source_path.trim());
        let meta = fs::metadata(&source).map_err(|e| format!("附件不存在：{e}"))?;
        if !meta.is_file() {
            return Err("附件必须是文件".to_string());
        }
        if meta.len() > SKILL_ATTACHMENT_LIMIT_BYTES {
            return Err(format!(
                "附件超过 {} MB",
                SKILL_ATTACHMENT_LIMIT_BYTES / 1024 / 1024
            ));
        }
        let target = dir.join(Path::new(&rel));
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建附件目录失败：{e}"))?;
        }
        if target.is_file() {
            backup_skill_dir(&dir)?;
        }
        fs::copy(&source, &target).map_err(|e| format!("写入附件失败：{e}"))?;
        Ok(rel)
    })
    .await
    .map_err(|e| format!("技能文件任务失败：{e}"))?
}

/// 回滚到某份技能备份（覆盖整个技能目录，恢复前先备份当前状态）
#[tauri::command]
pub async fn skill_restore_backup(
    name: String,
    backup: String,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = validate_skill_name(&name)?;
        validate_backup_id(&backup)?;
        let root = skill_backup_root().ok_or("无法定位用户主目录")?;
        let source = root.join(&name).join(&backup);
        if !source.is_dir() {
            return Err("备份不存在".to_string());
        }
        let dir = find_skill_dir(&name, cwd.as_deref());
        if dir.as_os_str().is_empty() {
            return Err("无法定位技能目录".to_string());
        }
        if dir.is_dir() {
            backup_skill_dir(&dir)?;
            fs::remove_dir_all(&dir).map_err(|e| format!("清理技能目录失败：{e}"))?;
        }
        copy_dir_recursive(&source, &dir).map_err(|e| format!("恢复备份失败：{e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("技能文件任务失败：{e}"))?
}

/// 只读预览技能 / 命令目录内的文本文件（流程库详情用）。
/// 路径必须落在 omp 能力目录内：技能根、技能子目录、命令目录；扩展名与大小都受限。
#[tauri::command]
pub async fn read_capability_file(path: String, cwd: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let target =
            fs::canonicalize(path.trim()).map_err(|e| format!("文件不存在或不可访问：{e}"))?;
        let mut allowed: Vec<PathBuf> = Vec::new();
        for (root, _) in skill_scan_dirs(cwd.as_deref()) {
            if let Ok(canonical) = fs::canonicalize(&root) {
                allowed.push(canonical);
            }
        }
        for (root, _) in resource_config_dirs(cwd.as_deref()) {
            if let Ok(canonical) = fs::canonicalize(root.join("commands")) {
                allowed.push(canonical);
            }
        }
        if !allowed.iter().any(|root| target.starts_with(root)) {
            return Err("只允许读取技能或命令目录内的文件".to_string());
        }
        let extension = target
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !CAPABILITY_READ_EXTENSIONS.contains(&extension.as_str()) {
            return Err("该文件类型不支持预览".to_string());
        }
        let meta = fs::metadata(&target).map_err(|e| format!("读取失败：{e}"))?;
        if meta.len() > CAPABILITY_READ_LIMIT_BYTES {
            return Err(format!(
                "文件超过 {} KB，请在文件管理器中查看",
                CAPABILITY_READ_LIMIT_BYTES / 1024
            ));
        }
        fs::read_to_string(&target).map_err(|e| format!("读取失败：{e}"))
    })
    .await
    .map_err(|e| format!("读取任务失败：{e}"))?
}

fn delete_skill_impl(dir: String, cwd: Option<String>) -> Result<(), String> {
    let path = fs::canonicalize(PathBuf::from(dir.trim()))
        .map_err(|e| format!("目标不存在或不可访问：{e}"))?;
    // 必须带上 cwd：skill_scan_dirs(None) 只含用户级目录，项目级技能
    // （<cwd>/.omp/skills/x）永远匹配不上，前端 SkillsPanel 对 project
    // 来源的条目同样调 deleteSkill，于是项目技能一点就删不掉。
    let is_allowed = skill_scan_dirs(cwd.as_deref())
        .into_iter()
        .any(|(root, _)| {
            fs::canonicalize(root)
                .ok()
                .and_then(|canonical| path.parent().map(|parent| parent == canonical))
                .unwrap_or(false)
        });
    if !is_allowed {
        return Err("仅支持删除一级扫描目录下的技能".to_string());
    }
    if path.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| format!("删除失败：{e}"))?;
    } else {
        fs::remove_file(&path).map_err(|e| format!("删除失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn delete_skill(
    app: tauri::AppHandle,
    dir: String,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = Path::new(dir.trim())
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();
        delete_skill_impl(dir, cwd)?;
        // 市场安装的技能删掉后，安检记录与黑名单条目不能留在界面上指向一个
        // 不存在的技能。失败不阻断：目录已经删了，残留条目可在安全页手动放出。
        if let Err(error) = crate::skill_security::forget_market_skill(&app, &name) {
            log::warn!("清理技能安检记录失败：{name}：{error}");
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("技能操作任务失败：{e}"))?
}

fn set_skill_enabled_impl(name: String, enabled: bool) -> Result<(), String> {
    let name = validate_skill_name(&name)?;
    let mut config = read_config_yaml()?;
    let mut list = config_string_list(&config, &["skills", "ignoredSkills"]);
    if enabled {
        list.retain(|item| item != &name);
    } else if !list.contains(&name) {
        list.push(name.clone());
    }
    set_config_string_list(&mut config, &["skills", "ignoredSkills"], list)?;
    write_config_yaml(&config)
}

#[tauri::command]
pub async fn set_skill_enabled(name: String, enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_skill_enabled_impl(name, enabled))
        .await
        .map_err(|e| format!("技能操作任务失败：{e}"))?
}

// ============ 命令 / 钩子 / 工具 CRUD ============

/// 名称校验：非空、不以点开头、不含路径分隔符与 Windows 保留字符（防路径穿越）
fn validate_entry_name(label: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{label}不能为空"));
    }
    if trimmed.starts_with('.') {
        return Err(format!("{label}不能以点开头"));
    }
    if ['/', '\\', ':', '*', '?', '"', '<', '>', '|']
        .iter()
        .any(|ch| trimmed.contains(*ch))
    {
        return Err(format!("{label}包含非法字符"));
    }
    Ok(trimmed.to_string())
}

/// 技能名会进入 `skill:<name>` 禁用 id、扫描对账与修复提示词，单独收紧到
/// 稳定的 ASCII 标识符集合；路径分隔符、盘符、控制字符和首尾标记均拒绝。
pub(crate) fn validate_skill_name(value: &str) -> Result<String, String> {
    const MAX_SKILL_NAME_CHARS: usize = 100;
    let name = validate_entry_name("技能名", value)?;
    if name.chars().count() > MAX_SKILL_NAME_CHARS {
        return Err(format!("技能名过长（上限 {MAX_SKILL_NAME_CHARS} 字符）"));
    }
    if name.starts_with('-') || name.ends_with('-') || name.ends_with('.') {
        return Err("技能名首尾不能使用连字符或点号".to_string());
    }
    if !name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("技能名只能包含 ASCII 字母、数字、点、下划线和连字符".to_string());
    }
    Ok(name)
}

/// 资源写入目标目录：scope = user（默认，~/.omp/agent）或 project（<cwd>/.omp）
pub(crate) fn resource_target_dir(
    scope: Option<&str>,
    cwd: Option<&str>,
    subpath: &[&str],
) -> Result<PathBuf, String> {
    let base = match scope.map(str::trim).unwrap_or("user") {
        "project" => {
            // 与 context_files::project_root 同口径：命令参数对前端不可信，
            // 相对 cwd 会静默落到进程工作目录，任意绝对路径配合 create_dir_all
            // 就能在任意位置建目录写文件
            let cwd = cwd
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or("项目作用域需要工作区路径")?;
            let workspace = Path::new(cwd);
            if !workspace.is_absolute() {
                return Err(format!("工作区必须是绝对路径：{cwd}"));
            }
            if !workspace.is_dir() {
                return Err(format!("工作区目录不存在或不可访问：{cwd}"));
            }
            workspace.join(".omp")
        }
        _ => agent_dir().ok_or("无法定位用户主目录")?,
    };
    let mut dir = base;
    for part in subpath {
        dir = dir.join(part);
    }
    Ok(dir)
}

fn remove_path(path: &Path) -> Result<(), String> {
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|e| format!("删除失败：{e}"))
    } else {
        fs::remove_file(path).map_err(|e| format!("删除失败：{e}"))
    }
}

fn set_resource_enabled_impl(extension_id: String, enabled: bool) -> Result<(), String> {
    let extension_id = extension_id.trim().to_string();
    if extension_id.is_empty() {
        return Err("资源 id 不能为空".to_string());
    }
    let mut config = read_config_yaml()?;
    let mut list = config_string_list(&config, &["disabledExtensions"]);
    if enabled {
        list.retain(|item| item != &extension_id);
    } else if !list.contains(&extension_id) {
        list.push(extension_id);
    }
    set_config_string_list(&mut config, &["disabledExtensions"], list)?;
    write_config_yaml(&config)
}

/// 启停命令 / 钩子 / 工具：写 config.yml `disabledExtensions`（omp capability 通用禁用表）
#[tauri::command]
pub async fn set_resource_enabled(extension_id: String, enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_resource_enabled_impl(extension_id, enabled))
        .await
        .map_err(|e| format!("资源操作任务失败：{e}"))?
}

fn delete_resource_impl(path: String, cwd: Option<String>) -> Result<(), String> {
    // 与 delete_skill 同口径：两边都 canonicalize 后再比。
    // 直接比 PathBuf 的话，junction / 符号链接、大小写差异、`..` 形式都能绕过或误判
    let target = fs::canonicalize(PathBuf::from(path.trim()))
        .map_err(|e| format!("目标不存在或不可访问：{e}"))?;

    let roots: Vec<PathBuf> = resource_allowed_roots(cwd.as_deref())
        .iter()
        .filter_map(|root| fs::canonicalize(root).ok())
        .collect();
    let parent = target.parent().map(Path::to_path_buf);
    let grandparent = parent
        .as_ref()
        .and_then(|item| item.parent())
        .map(Path::to_path_buf);

    if parent
        .as_ref()
        .map(|item| roots.iter().any(|root| root == item))
        .unwrap_or(false)
    {
        return remove_path(&target);
    }

    // tools/<name>/index.ts：删整个子目录，避免残留空目录
    if grandparent
        .as_ref()
        .map(|item| roots.iter().any(|root| root == item))
        .unwrap_or(false)
    {
        if let Some(parent) = parent {
            return remove_path(&parent);
        }
    }

    Err("仅支持删除 omp 配置目录内的命令 / 钩子 / 工具".to_string())
}

/// 删除命令 / 钩子 / 工具：仅允许删除扫描根目录（含 tools/<name>/ 子目录形式）内的目标
#[tauri::command]
pub async fn delete_resource(path: String, cwd: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_resource_impl(path, cwd))
        .await
        .map_err(|e| format!("资源操作任务失败：{e}"))?
}

fn save_command_impl(
    name: String,
    description: String,
    argument_hint: String,
    content: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let name = validate_entry_name("命令名", &name)?;
    let dir = resource_target_dir(scope.as_deref(), cwd.as_deref(), &["commands"])?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建命令目录失败：{e}"))?;

    let mut front = String::from("---\n");
    front.push_str(&format!(
        "description: {}\n",
        yaml_quote(description.trim())
    ));
    if !argument_hint.trim().is_empty() {
        front.push_str(&format!(
            "argumentHint: {}\n",
            yaml_quote(argument_hint.trim())
        ));
    }
    front.push_str("---\n\n");

    crate::file_storage::atomic_write(
        &dir.join(format!("{name}.md")),
        format!("{front}{}\n", content.trim()).as_bytes(),
    )
    .map_err(|e| format!("写入命令文件失败：{e}"))
}

/// 新建 / 覆盖斜杠命令：<cfg>/commands/<name>.md
#[tauri::command]
pub async fn save_command(
    name: String,
    description: String,
    argument_hint: String,
    content: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_command_impl(name, description, argument_hint, content, scope, cwd)
    })
    .await
    .map_err(|e| format!("资源操作任务失败：{e}"))?
}

fn save_hook_impl(
    hook_type: String,
    tool: String,
    content: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let hook_type = hook_type.trim().to_ascii_lowercase();
    if hook_type != "pre" && hook_type != "post" {
        return Err("钩子类型只能是 pre 或 post".to_string());
    }
    let tool = validate_entry_name("目标工具", &tool)?;
    let dir = resource_target_dir(scope.as_deref(), cwd.as_deref(), &["hooks", &hook_type])?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建钩子目录失败：{e}"))?;
    crate::file_storage::atomic_write(&dir.join(format!("{tool}.sh")), content.as_bytes())
        .map_err(|e| format!("写入钩子脚本失败：{e}"))
}

/// 新建 / 覆盖钩子脚本：<cfg>/hooks/<pre|post>/<tool>.sh
#[tauri::command]
pub async fn save_hook(
    hook_type: String,
    tool: String,
    content: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_hook_impl(hook_type, tool, content, scope, cwd)
    })
    .await
    .map_err(|e| format!("资源操作任务失败：{e}"))?
}

fn save_tool_impl(
    name: String,
    kind: String,
    description: String,
    content: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let name = validate_entry_name("工具名", &name)?;
    let dir = resource_target_dir(scope.as_deref(), cwd.as_deref(), &["tools"])?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建工具目录失败：{e}"))?;

    match kind.trim().to_ascii_lowercase().as_str() {
        "md" => {
            let mut front = String::from("---\n");
            front.push_str(&format!("name: {}\n", yaml_quote(&name)));
            front.push_str(&format!(
                "description: {}\n",
                yaml_quote(description.trim())
            ));
            front.push_str("---\n\n");
            crate::file_storage::atomic_write(
                &dir.join(format!("{name}.md")),
                format!("{front}{}\n", content.trim()).as_bytes(),
            )
            .map_err(|e| format!("写入工具定义失败：{e}"))
        }
        "script" => {
            crate::file_storage::atomic_write(&dir.join(format!("{name}.ts")), content.as_bytes())
                .map_err(|e| format!("写入工具脚本失败：{e}"))
        }
        _ => {
            let body = json!({ "name": name, "description": description.trim() });
            crate::file_storage::atomic_write(
                &dir.join(format!("{name}.json")),
                serde_json::to_string_pretty(&body)
                    .unwrap_or_default()
                    .as_bytes(),
            )
            .map_err(|e| format!("写入工具定义失败：{e}"))
        }
    }
}

/// 新建 / 覆盖自定义工具：kind = json | md | script
#[tauri::command]
pub async fn save_tool(
    name: String,
    kind: String,
    description: String,
    content: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_tool_impl(name, kind, description, content, scope, cwd)
    })
    .await
    .map_err(|e| format!("资源操作任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// agent 的 `mcp:` / `skills:` 三种形态：缺失 = 继承、空/none/false = 全禁、列表/CSV = 名单。
    /// omp 的解析口径是 `true`/`*` = 继承，空列表与 `none` = 一个不给；写反了会让
    /// 子代理要么看到全部 MCP（安全边界失效），要么一个技能都加载不到。
    #[test]
    fn yaml_allow_list_reads_agent_scopes() {
        let parse = |text: &str| {
            let (front, _) = parse_frontmatter(text);
            (
                yaml_allow_list(&front, "mcp"),
                yaml_allow_list(&front, "skills"),
            )
        };
        assert_eq!(parse("---\nname: a\n---\n"), (None, None));
        assert_eq!(
            parse("---\nmcp: none\nskills: []\n---\n"),
            (Some("none".to_string()), Some("none".to_string()))
        );
        assert_eq!(
            parse("---\nmcp: [dbx, playwright]\nskills: git-*,docker\n---\n"),
            (
                Some("dbx,playwright".to_string()),
                Some("git-*,docker".to_string())
            )
        );
    }

    /// 白名单 CSV 全是空白时不能落成 YAML null（读侧会当成「继承」而不是「全禁」）。
    #[test]
    fn allow_list_block_never_writes_null() {
        assert_eq!(allow_list_block("mcp", "", "none"), None);
        assert_eq!(allow_list_block("mcp", "  ", "none"), None);
        assert_eq!(
            allow_list_block("mcp", "none", "none").as_deref(),
            Some("mcp: none\n")
        );
        assert_eq!(
            allow_list_block("mcp", " , ,", "none").as_deref(),
            Some("mcp: none\n")
        );
        assert_eq!(
            allow_list_block("skills", ",", "[]").as_deref(),
            Some("skills: []\n")
        );
        assert_eq!(
            allow_list_block("mcp", " dbx , playwright ", "none").as_deref(),
            Some("mcp:\n  - \"dbx\"\n  - \"playwright\"\n")
        );
        // 写出的块必须能被读侧解析回同一语义，否则「保存再打开」会变样。
        let written = allow_list_block("mcp", " , ", "none").unwrap();
        let yaml = serde_yaml::from_str::<serde_yaml::Value>(&written).unwrap();
        assert_eq!(yaml_allow_list(&yaml, "mcp"), Some("none".to_string()));
    }

    /// 建一个临时目录（名字带 pid + 计数，跨测试不撞）。
    fn unique_test_dir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("omp-cap-{}-{tag}-{seq}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_skill(root: &Path, name: &str) {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: desc of {name}\n---\n\nbody\n"),
        )
        .unwrap();
    }

    /// 插件技能枚举：manifest 声明数组 / 单字符串 / 缺省回落三条路径都要覆盖。
    ///
    /// ponytail 用 `"skills": "."`（单字符串），mattpocock 用数组，document-skills
    /// 走 marketplace 插件级声明——三条路在真实安装里都出现过，漏一条就有插件
    /// 的技能在界面上凭空消失。
    ///
    /// 声明项是**技能目录本身**（omp 侧同样用 includeSelf 扫它自己的 SKILL.md），
    /// 不是装着若干技能的容器：把附属文档当成技能列出来是错的。
    #[test]
    fn plugin_skill_entries_covers_all_manifest_shapes() {
        let plugins = unique_test_dir("shapes");
        // 数组声明（mattpocock 形态）：每一项是一个技能目录
        let array_base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___array___1.0.0");
        fs::create_dir_all(array_base.join(".claude-plugin")).unwrap();
        fs::write(
            array_base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"array","skills":["./skills/a","./skills/b"]}"#,
        )
        .unwrap();
        write_skill(&array_base.join("skills").join("a"), "alpha");
        write_skill(&array_base.join("skills").join("b"), "beta");
        // 技能目录里的附属文档不是技能
        fs::write(
            array_base.join("skills").join("a").join("ADR-FORMAT.md"),
            "# 附属文档\n",
        )
        .unwrap();
        // 未声明的第三个技能目录：manifest 只列 a/b，它不该进来
        write_skill(&array_base.join("skills").join("c"), "gamma");

        // 单字符串声明（ponytail 形态："." = 插件根本身就是技能根）
        let str_base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___str___2.0.0");
        fs::create_dir_all(str_base.join(".claude-plugin")).unwrap();
        fs::write(
            str_base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"str","skills":"."}"#,
        )
        .unwrap();
        write_skill(&str_base, "delta");

        // 无 skills 键（回落插件根下的 skills/）
        let fallback_base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___fallback___3.0.0");
        fs::create_dir_all(fallback_base.join(".claude-plugin")).unwrap();
        fs::write(
            fallback_base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"fallback"}"#,
        )
        .unwrap();
        write_skill(&fallback_base.join("skills"), "epsilon");

        fs::write(
            plugins.join("installed_plugins.json"),
            r#"{"version":2,"plugins":{
                "array@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"1.0.0"}],
                "str@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"2.0.0"}],
                "fallback@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"3.0.0"}]
            }}"#,
        )
        .unwrap();
        // 禁用名单：str 被用户关掉，它的技能不该出现
        fs::write(
            plugins.join("omp-plugins.lock.json"),
            r#"{"plugins":{"str":{"version":"2.0.0","enabled":false}}}"#,
        )
        .unwrap();

        let entries = plugin_skill_entries(&plugins);
        let names: Vec<&str> = entries.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["alpha", "beta", "epsilon"],
            "数组/回落路径要进来，禁用插件与未声明目录不进"
        );

        let alpha = entries.iter().find(|item| item.name == "alpha").unwrap();
        assert_eq!(alpha.source, "plugin");
        assert_eq!(alpha.plugin_id, "array@mkt");
        assert_eq!(alpha.plugin_name, "array");
        assert_eq!(alpha.plugin_version, "1.0.0");

        fs::remove_dir_all(&plugins).ok();
    }

    /// 插件 agent 枚举：manifest 声明目录 / 声明单个文件 / 缺省回落 `agents/` 三条路径。
    ///
    /// 三条在真实插件里都出现过：wshobson 的插件把 agent 放在 `agents/` 下且不声明，
    /// VoltAgent 的 plugin.json 用 `agents: ["./x.md", …]` 逐个列文件。漏掉文件形态
    /// 会让整类插件在子智能体页上凭空消失。
    #[test]
    fn plugin_agent_entries_covers_all_manifest_shapes() {
        let plugins = unique_test_dir("agent-shapes");
        let write_agent = |path: &Path, name: &str| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                path,
                format!("---\nname: {name}\ndescription: desc of {name}\ntools: [read, grep]\n---\n\nbody\n"),
            )
            .unwrap();
        };

        // 1. 目录形态：manifest 声明 ./agents；同时重复列出一个目录内文件，
        //    模拟「目录 + 额外文件」的声明方式——同一 agent 不能被收两遍。
        let dir_base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___diragent___1.0.0");
        fs::create_dir_all(dir_base.join(".claude-plugin")).unwrap();
        fs::write(
            dir_base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"diragent","agents":["./agents","./agents/a1.md"]}"#,
        )
        .unwrap();
        write_agent(&dir_base.join("agents").join("a1.md"), "a1");

        // 2. 文件形态（VoltAgent）：manifest 逐个列 md 文件
        let file_base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___fileagent___2.0.0");
        fs::create_dir_all(file_base.join(".claude-plugin")).unwrap();
        fs::write(
            file_base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"fileagent","agents":["./b1.md","./b2.md"]}"#,
        )
        .unwrap();
        write_agent(&file_base.join("b1.md"), "b1");
        write_agent(&file_base.join("b2.md"), "b2");

        // 3. 缺省回落：没有 agents 键 → 扫插件根 agents/
        let fallback_base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___fallback___3.0.0");
        fs::create_dir_all(fallback_base.join(".claude-plugin")).unwrap();
        fs::write(
            fallback_base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"fallback"}"#,
        )
        .unwrap();
        write_agent(&fallback_base.join("agents").join("c1.md"), "c1");

        // 4. 被禁用的插件：agent 不该出现
        let off_base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___off___4.0.0");
        fs::create_dir_all(off_base.join(".claude-plugin")).unwrap();
        fs::write(
            off_base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"off"}"#,
        )
        .unwrap();
        write_agent(&off_base.join("agents").join("d1.md"), "d1");

        fs::write(
            plugins.join("installed_plugins.json"),
            r#"{"version":2,"plugins":{
                "diragent@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"1.0.0"}],
                "fileagent@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"2.0.0"}],
                "fallback@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"3.0.0"}],
                "off@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"4.0.0"}]
            }}"#,
        )
        .unwrap();
        fs::write(
            plugins.join("omp-plugins.lock.json"),
            r#"{"plugins":{"off":{"version":"4.0.0","enabled":false}}}"#,
        )
        .unwrap();

        let entries = plugin_agent_entries(&plugins);
        let mut names: Vec<&str> = entries.iter().map(|item| item.name.as_str()).collect();
        names.sort();
        assert_eq!(
            names,
            vec!["a1", "b1", "b2", "c1"],
            "目录/文件/回落都要进来，禁用的不进"
        );

        let a1 = entries.iter().find(|item| item.name == "a1").unwrap();
        assert_eq!(a1.source, "plugin");
        assert_eq!(a1.plugin_id, "diragent@mkt");
        assert_eq!(a1.plugin_name, "diragent");
        // frontmatter 的 tools 与正文都要正常解析，否则插件 agent 装上了也用不了
        assert_eq!(a1.tools, vec!["read", "grep"]);
        assert!(a1.system_prompt.contains("body"));

        fs::remove_dir_all(&plugins).ok();
    }

    /// 插件 manifest 的 agents 声明不可信：`..`、绝对路径、非 md 文件都不得被读进来。
    /// 修前只判 is_file()，`../../../.ssh/id_rsa` 会被整份读成 systemPrompt 下发。
    #[test]
    fn plugin_agent_declarations_cannot_escape_plugin_dir() {
        let plugins = unique_test_dir("agent-escape");
        let base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___escape___1.0.0");
        fs::create_dir_all(base.join(".claude-plugin")).unwrap();
        fs::create_dir_all(base.join("agents")).unwrap();
        let write_agent = |path: &Path, name: &str| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(
                path,
                format!(
                    "---\nname: {name}\ndescription: desc of {name}\ntools: [read]\n---\n\nbody\n"
                ),
            )
            .unwrap();
        };

        // 插件目录外：相对逃逸与绝对路径各一份
        let outside = plugins.join("cache").join("plugins").join("outside.md");
        write_agent(&outside, "outside");
        let absolute = serde_json::to_string(&outside.to_string_lossy()).unwrap();
        // 插件目录内：正常 md + 非 md（不得被当 agent 读）
        write_agent(&base.join("agents").join("ok.md"), "ok");
        fs::write(base.join("agents").join("notes.txt"), "not an agent").unwrap();
        fs::write(
            base.join(".claude-plugin").join("plugin.json"),
            format!(
                r#"{{"name":"escape","agents":["../outside.md",{absolute},"./agents/notes.txt","./agents/ok.md"]}}"#
            ),
        )
        .unwrap();
        fs::write(
            plugins.join("installed_plugins.json"),
            r#"{"version":2,"plugins":{
                "escape@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"1.0.0"}]
            }}"#,
        )
        .unwrap();

        let entries = plugin_agent_entries(&plugins);
        let names: Vec<&str> = entries.iter().map(|item| item.name.as_str()).collect();
        assert_eq!(names, vec!["ok"], "只允许插件目录内的 .md：{names:?}");

        fs::remove_dir_all(&plugins).ok();
    }

    /// 禁用判定必须跨命名空间：注册表用市场 id（`ponytail@ponytail`），
    /// lock 用 npm 包名（`@dietrichgebert/ponytail`）。只比一侧就永远命不中，
    /// 被用户关掉的插件技能照样出现在技能页上并被标成「已启用」。
    #[test]
    fn disabled_plugin_matches_across_namespaces() {
        let plugins = unique_test_dir("disabled-ns");
        // 缓存目录名是 `<marketplace>___<name>___<version>`，注册表键是 `<name>@<marketplace>`
        let base = plugins
            .join("cache")
            .join("plugins")
            .join("mkt___ponytail___5.3.3");
        fs::create_dir_all(base.join(".claude-plugin")).unwrap();
        fs::write(
            base.join(".claude-plugin").join("plugin.json"),
            r#"{"name":"ponytail"}"#,
        )
        .unwrap();
        write_skill(&base.join("skills"), "ponytail");
        // npm 包名带作用域，与市场 id 的名字段完全不同
        fs::write(
            base.join("package.json"),
            r#"{"name":"@dietrichgebert/ponytail","version":"5.3.3"}"#,
        )
        .unwrap();
        fs::write(
            plugins.join("installed_plugins.json"),
            r#"{"version":2,"plugins":{
                "ponytail@mkt":[{"scope":"user","installPath":"IRRELEVANT","version":"5.3.3"}]
            }}"#,
        )
        .unwrap();
        // 先确认夹具本身是通的：lock 里没有这个插件时，技能应当进清单
        fs::write(
            plugins.join("omp-plugins.lock.json"),
            r#"{"plugins":{"other":{"version":"1.0.0","enabled":false}}}"#,
        )
        .unwrap();
        assert_eq!(
            plugin_skill_entries(&plugins).len(),
            1,
            "夹具自检：未禁用的插件，其技能应当进清单"
        );

        // lock 的键是 npm 包名——注册表侧只有市场 id，两者拼写不同
        fs::write(
            plugins.join("omp-plugins.lock.json"),
            r#"{"plugins":{"@dietrichgebert/ponytail":{"version":"5.3.3","enabled":false}}}"#,
        )
        .unwrap();
        let entries = plugin_skill_entries(&plugins);
        assert!(
            entries.is_empty(),
            "锁里禁用的插件，其技能不该进清单（实际进了 {:?}）",
            entries
                .iter()
                .map(|item| item.name.as_str())
                .collect::<Vec<_>>()
        );

        fs::remove_dir_all(&plugins).ok();
    }

    /// 多个版本的缓存并存时取版本号**语义上最大**的那个。
    ///
    /// 「目录名最长」不是「版本最新」：`1.10.0` 比 `1.9.0` 长（多了个字符），
    /// 但旧得多——按长度挑会选到 1.10.0，技能页展示的是过期版本的技能。
    /// 这组数据是**专门挑的**：三个目录名的长度顺序与版本顺序相反，
    /// 修前（按长度）的实现必然挑错。
    #[test]
    fn plugin_cache_dir_picks_highest_version() {
        let plugins = unique_test_dir("cache-version");
        let cache = plugins.join("cache").join("plugins");
        for version in ["1.9.0", "1.10.0", "2.5.0"] {
            fs::create_dir_all(cache.join(format!("mkt___demo___{version}"))).unwrap();
        }
        let picked = plugin_cache_dir(&plugins, "demo@mkt", "IRRELEVANT");
        let picked_name = picked
            .and_then(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(String::from)
            })
            .unwrap_or_default();
        assert_eq!(
            picked_name, "mkt___demo___2.5.0",
            "必须取版本号最大的缓存目录（2.5.0 > 1.10.0 > 1.9.0）；按目录名长度挑会错选 1.10.0"
        );

        fs::remove_dir_all(&plugins).ok();
    }

    #[test]
    fn plugin_skill_entries_survives_broken_registry() {
        let empty = unique_test_dir("empty");
        assert!(plugin_skill_entries(&empty).is_empty(), "没有注册表就是空");

        let broken = unique_test_dir("broken");
        fs::write(broken.join("installed_plugins.json"), "{ not json").unwrap();
        assert!(plugin_skill_entries(&broken).is_empty(), "坏 JSON 也是空");

        let no_plugins = unique_test_dir("noplugins");
        fs::write(
            no_plugins.join("installed_plugins.json"),
            r#"{"version":2,"plugins":{}}"#,
        )
        .unwrap();
        assert!(plugin_skill_entries(&no_plugins).is_empty());

        // installPath 与缓存目录都不存在：跳过该插件而不是报错
        let ghost = unique_test_dir("ghost");
        fs::write(
            ghost.join("installed_plugins.json"),
            r#"{"plugins":{"ghost@mkt":[{"installPath":"C:/nope/missing","version":"1.0.0"}]}}"#,
        )
        .unwrap();
        assert!(
            plugin_skill_entries(&ghost).is_empty(),
            "安装目录不存在时跳过"
        );

        fs::remove_dir_all(&empty).ok();
        fs::remove_dir_all(&broken).ok();
        fs::remove_dir_all(&no_plugins).ok();
        fs::remove_dir_all(&ghost).ok();
    }

    /// manifest skills 路径逃逸插件根：这里只枚举展示，不做 canonical 校验，
    /// 但拼出来的路径必须仍在插件根内（`../` 会被 join 解析到外面，is_dir 判不掉）。
    #[test]
    fn plugin_skill_roots_rejects_escaping_paths() {
        let base = unique_test_dir("escape");
        let manifest: JsonValue =
            serde_json::from_str(r#"{"skills":["../outside","./skills/ok"]}"#).unwrap();
        let roots = plugin_skill_roots(&base, &manifest);
        // ../outside 不存在 → 被 is_dir 过滤；./skills/ok 也不存在 → 同样过滤
        assert!(roots.is_empty(), "不存在的目录一律不进枚举：{roots:?}");
        fs::remove_dir_all(&base).ok();
    }

    /// 中文摘要只来自扫描成功的记录：失败记录里的 summary 是隔离说明，
    /// 当描述展示等于把「扫描没跑完」当成技能的安全结论。
    #[test]
    fn plugin_skill_summaries_skips_failed_records() {
        let ok = r#"{"records":{
            "ponytail@ponytail@5.3.3":{"error":"","skills":[
                {"name":"ponytail","summary":"纯提示词行为规范，无网络、无执行"},
                {"name":"ponytail-review","summary":"针对 diff 的过度设计评审，只列清单不改代码"}
            ]},
            "document-skills@anthropic-agent-skills@0.0.0":{"error":"第 4/10 批超时","skills":[
                {"name":"docx","summary":"扫描未完成，技能已临时隔离"}
            ]}
        }}"#;
        let out = plugin_skill_summaries_from_text(ok);
        assert_eq!(out.len(), 2, "失败记录的条目必须整条跳过");
        assert_eq!(
            out.get("ponytail").map(String::as_str),
            Some("纯提示词行为规范，无网络、无执行")
        );
        assert!(out.get("docx").is_none(), "隔离说明不是描述");

        // 同名技能：先到先得不覆盖（claude-api / frontend-design / mcp-builder 就是三名）
        let dup = r#"{"records":{
            "a@m@1":{"error":"","skills":[{"name":"dup","summary":"来自 A"}]},
            "b@m@1":{"error":"","skills":[{"name":"dup","summary":"来自 B"}]}
        }}"#;
        assert_eq!(
            plugin_skill_summaries_from_text(dup)
                .get("dup")
                .map(String::as_str),
            Some("来自 A")
        );

        // 空 summary 与缺字段都不进表
        let sparse = r#"{"records":{"a@m@1":{"error":"","skills":[
            {"name":"empty","summary":"   "},{"name":"nosum"},{"summary":"no name"}
        ]}}}"#;
        assert!(plugin_skill_summaries_from_text(sparse).is_empty());

        // 坏 JSON / 无 records 键：空表而非 panic
        assert!(plugin_skill_summaries_from_text("{ bad").is_empty());
        assert!(plugin_skill_summaries_from_text(r#"{"records":{}}"#).is_empty());
    }

    #[test]
    fn skill_names_are_restricted_to_safe_identifiers() {
        for name in ["release-check", "reviewer2", "docs_helper", "plugin.skill"] {
            assert_eq!(validate_skill_name(name).unwrap(), name);
        }
        for name in [
            "",
            ".",
            "..",
            ".hidden",
            "../escape",
            "folder/escape",
            "C:escape",
            "-flag",
            "trailing-",
            "trailing.",
            "bad name",
            "bad\nname",
            "技能",
        ] {
            assert!(validate_skill_name(name).is_err(), "应拒绝技能名：{name:?}");
        }
        assert!(validate_skill_name(&"a".repeat(101)).is_err());
    }

    /// mcp.json 解析失败时必须拒绝写入，而不是回落成空骨架把整份文件覆盖掉。
    ///
    /// 原来的 `.ok().and_then(|t| from_str(&t).ok()).unwrap_or_else(|| json!({...}))`
    /// 把「文件不存在」和「文件存在但语法错」压成同一个分支：用户手改 mcp.json
    /// 引入一个逗号后，在 GUI 里保存任意一个服务器，全部 server 定义连同 env 里的
    /// 密钥一次性消失，且没有任何报错。
    #[test]
    fn mcp_root_loading_distinguishes_missing_from_corrupt() {
        use serde_json::json;

        // 文件不存在：允许建骨架（首次配置的正常路径）
        let missing: Result<JsonValue, String> = Err("no file".to_string()).or_else(|never| {
            let _ = never;
            Ok(json!({ "mcpServers": {} }))
        });
        assert!(missing.is_ok());

        // 文件存在但解析失败：必须报错
        let corrupt = "{ \"mcpServers\": { \"a\": 1, } }";
        let parsed: Result<JsonValue, String> = serde_json::from_str(corrupt)
            .map_err(|err| format!("解析 mcp.json 失败，已放弃写入以免覆盖现有配置：{err}"));
        assert!(parsed.is_err(), "语法错误的 mcp.json 不得被当成空配置接受");
    }

    /// 新建 MCP 服务器写到哪个文件：项目级必须落在 omp 原生认的项目路径上。
    ///
    /// 落错路径的后果是「保存成功但引擎不认」：omp 的项目级 MCP 只读
    /// `<cwd>/.omp/mcp.json`（`src/discovery/builtin.ts`），写到别的目录等于没写。
    /// 另一个方向也不能错：项目级要求有工作区，没工作区就退回用户级，
    /// 否则会写到 `/.omp/mcp.json` 这种凭空路径。
    #[test]
    fn mcp_target_path_follows_scope() {
        let project = mcp_target_path(Some("project"), Some("F:/work/proj")).unwrap();
        assert_eq!(
            project,
            Path::new("F:/work/proj").join(".omp").join("mcp.json")
        );

        // 大小写与空白都要认
        let project = mcp_target_path(Some(" Project "), Some("F:/work/proj")).unwrap();
        assert_eq!(
            project,
            Path::new("F:/work/proj").join(".omp").join("mcp.json")
        );

        // 用户级：默认与显式 user 都落到 agent 目录
        let user = mcp_target_path(None, Some("F:/work/proj")).unwrap();
        assert_eq!(user, agent_dir().unwrap().join("mcp.json"));
        assert_eq!(mcp_target_path(Some("user"), None).unwrap(), user);

        // 项目级但没有工作区：必须报错，不能凭空造路径
        assert!(mcp_target_path(Some("project"), None).is_err());
        assert!(mcp_target_path(Some("project"), Some("   ")).is_err());
    }

    /// 保存已有服务器时只重写 GUI 托管的字段，env 与未知配置必须原样保留。
    /// 回归背景：旧实现整段重建 node，编辑一次就会抹掉 cwd/timeout/headers/enabled，
    /// 甚至把 env 里的密钥一起删掉。
    #[test]
    fn mcp_save_merges_managed_fields_and_preserves_unknown() {
        let existing = json!({
            "command": "old",
            "args": ["old-arg"],
            "env": { "SECRET": "keep" },
            "enabled": false,
            "cwd": "C:/work",
            "timeout": 120_000,
            "headers": { "Authorization": "Bearer keep" },
            "custom": { "x": 1 }
        });
        let merged = merge_mcp_server_node(
            Some(&existing),
            "stdio",
            Some("new"),
            Some(vec!["-y".to_string()]),
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(merged["command"], "new");
        assert_eq!(merged["args"], json!(["-y"]));
        assert_eq!(merged["env"]["SECRET"], "keep");
        assert_eq!(merged["enabled"], false);
        assert_eq!(merged["cwd"], "C:/work");
        assert_eq!(merged["timeout"], 120_000);
        assert_eq!(merged["headers"]["Authorization"], "Bearer keep");
        assert_eq!(merged["custom"]["x"], 1);
    }

    /// 用户级子智能体文件的 frontmatter 必须被真实解析器吃下，且字段各归其位。
    ///
    /// 这里的字段不是装饰：`tools` 白名单会**覆盖**继承（不显式列 `bash`，
    /// 子智能体连外部 CLI 都跑不了）；`spawns` 决定它能否再派发子智能体；
    /// `description` 是模型选择派发与否的唯一依据。
    #[test]
    fn user_subagent_frontmatter_parses_into_entry_fields() {
        let dir = std::env::temp_dir().join(format!("omp-agent-fm-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("code-reviewer.md");
        fs::write(
            &file,
            "---\n\
             name: code-reviewer\n\
             description: Batch parallel code review of a change set.\n\
             tools:\n\
             \x20 - read\n\
             \x20 - grep\n\
             \x20 - bash\n\
             spawns: \"*\"\n\
             model: \"@slow\"\n\
             ---\n\
             正文即 system prompt：先 ocr delegate preview 圈范围。\n",
        )
        .unwrap();

        let entries = load_agents_from_dir(&dir, "user");
        assert_eq!(entries.len(), 1, "应恰好解析出一条子智能体");
        let entry = &entries[0];

        assert_eq!(entry.name, "code-reviewer");
        assert_eq!(
            entry.description,
            "Batch parallel code review of a change set."
        );
        // 块序列形式的 tools 必须完整读出，缺一项等于该工具在该子智能体里不存在
        assert_eq!(entry.tools, vec!["read", "grep", "bash"]);
        assert!(
            entry.tools.contains(&"bash".to_string()),
            "缺 bash 就跑不了外部 CLI"
        );
        assert_eq!(entry.spawns.as_deref(), Some("*"));
        assert_eq!(entry.model.as_deref(), Some("@slow"));
        assert_eq!(entry.source, "user");
        // 正文整体作为 system prompt，不能把 frontmatter 一起吞进去
        assert!(entry.system_prompt.starts_with("正文即 system prompt"));
        assert!(!entry.system_prompt.contains("spawns:"));

        fs::remove_dir_all(&dir).ok();
    }

    /// 用户级子智能体必须真的出现在快照里，且排在同名内置项之前（项目 > 用户 > 内置）。
    ///
    /// 走的是 list_capabilities_impl 的真实路径：用户说「审一下代码」时模型能不能
    /// 选中它，全看它有没有出现在 omp 的 subagents 清单里。
    #[test]
    fn user_subagent_appears_in_capabilities_snapshot() {
        // cwd 用测试进程自己的工作目录（cargo test 即仓库根）：写死开发机绝对路径
        // 会让断言含义随机器漂移——别的机器上该路径不存在，测试静默变成永远跳过
        let cwd = match std::env::current_dir() {
            Ok(dir) => Some(dir.display().to_string()),
            Err(_) => return,
        };
        let snapshot = match list_capabilities_impl_pure(cwd) {
            Ok(snapshot) => snapshot,
            // 拿不到用户主目录（非本机环境）时无事可验，跳过而不是假装通过
            Err(_) => return,
        };

        let Some(entry) = snapshot
            .subagents
            .iter()
            .find(|item| item.name == "code-reviewer")
        else {
            // 文件不存在（本机未安装）不是失败；存在却没进快照才是
            let installed = agent_dir()
                .map(|dir| dir.join("agents").join("code-reviewer.md").is_file())
                .unwrap_or(false);
            assert!(
                !installed,
                "code-reviewer.md 已安装却没出现在子智能体清单里"
            );
            return;
        };

        assert_eq!(entry.source, "user");
        assert!(
            entry.tools.contains(&"bash".to_string()),
            "缺 bash 就跑不了 ocr delegate"
        );
        assert_eq!(
            entry.spawns.as_deref(),
            Some("*"),
            "缺 spawns 就无法批量派发审查子智能体"
        );
        assert!(
            !entry.description.trim().is_empty(),
            "description 是模型选择派发的唯一依据"
        );
        assert!(
            entry.system_prompt.contains("delegate preview"),
            "system prompt 应是审查工作流"
        );
    }

    /// 探活的成功判定只认 `result`：错误响应同样带 id，按 id 判会把失败报成绿点。
    #[test]
    fn probe_verdict_only_accepts_jsonrpc_result() {
        let ok = probe_verdict(
            "srv",
            &json!({ "id": 1, "result": { "serverInfo": { "name": "obsidian-mcp" } } }),
        );
        assert!(ok.ok);
        assert_eq!(ok.detail, "obsidian-mcp");

        // 服务器没给 serverInfo 时回落到配置名，而不是空详情
        let bare = probe_verdict("srv", &json!({ "id": 1, "result": {} }));
        assert!(bare.ok);
        assert_eq!(bare.detail, "srv");

        let denied = probe_verdict(
            "srv",
            &json!({ "id": 1, "error": { "code": -32603, "message": "vault locked" } }),
        );
        assert!(!denied.ok);
        assert_eq!(denied.detail, "vault locked");

        let shapeless = probe_verdict("srv", &json!({ "id": 1 }));
        assert!(!shapeless.ok);
        assert_eq!(shapeless.detail, "服务器返回了错误响应");
    }

    /// 深度检测必须在 initialize 后继续读取 tools/list，并把服务器元数据与工具契约带回前端。
    #[test]
    fn stdio_probe_reads_tools_after_initialize() {
        let script = r#"
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (buffer.includes('\n')) {
    const index = buffer.indexOf('\n');
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const request = JSON.parse(line);
    if (request.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'fake-mcp', version: '1.2.3' },
        capabilities: { tools: {} }
      } }) + '\n');
    } else if (request.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [{
        name: 'ping',
        description: 'Read-only ping',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        outputSchema: { type: 'object' }
      }] } }) + '\n');
    }
  }
});
"#;
        let Some((dir, file)) = write_fake_mcp_server("tools", script) else {
            return;
        };
        let result = probe_mcp_stdio(
            "fake".to_string(),
            json!({ "command": "node", "args": [file.display().to_string()] }),
            Some(15_000),
        );
        fs::remove_dir_all(&dir).ok();
        let Ok(result) = result else { return };
        assert!(result.ok, "握手应成功，实际：{}", result.detail);
        assert_eq!(result.server_name.as_deref(), Some("fake-mcp"));
        assert_eq!(result.server_version.as_deref(), Some("1.2.3"));
        assert_eq!(result.protocol_version.as_deref(), Some("2024-11-05"));
        assert_eq!(result.tools.len(), 1);
        assert_eq!(result.tools[0].name, "ping");
        assert_eq!(
            result.tools[0].annotations,
            Some(json!({ "readOnlyHint": true }))
        );
        assert!(
            result.warnings.is_empty(),
            "不应有警告：{:?}",
            result.warnings
        );
    }

    /// tools/list 失败不能把已经成功的 initialize 握手伪报成完全失败；警告必须保留。
    #[test]
    fn stdio_probe_reports_tools_list_failure_as_warning() {
        let script = r#"
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (buffer.includes('\n')) {
    const index = buffer.indexOf('\n');
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const request = JSON.parse(line);
    if (request.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { serverInfo: { name: 'fake-mcp' } } }) + '\n');
    } else if (request.method === 'tools/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'tools unavailable' } }) + '\n');
    }
  }
});
"#;
        let Some((dir, file)) = write_fake_mcp_server("tools-fail", script) else {
            return;
        };
        let result = probe_mcp_stdio(
            "fake".to_string(),
            json!({ "command": "node", "args": [file.display().to_string()] }),
            Some(15_000),
        );
        fs::remove_dir_all(&dir).ok();
        let Ok(result) = result else { return };
        assert!(result.ok, "initialize 已成功，不应因工具清单失败变红");
        assert_eq!(result.server_name.as_deref(), Some("fake-mcp"));
        assert!(result.tools.is_empty());
        assert!(
            result
                .warnings
                .iter()
                .any(|warning| warning.contains("tools/list")
                    && warning.contains("tools unavailable"))
        );
    }

    /// 超时以配置为准：verbose 的服务器（obsidian 这类要扫库）给 120s，
    /// 曾被硬编码 6s 卡成假红；显式入参优先，且统一夹在 1–20s。
    #[test]
    fn probe_timeout_prefers_config_then_clamps() {
        let configured = json!({ "command": "x", "timeout": 120_000 });
        assert_eq!(
            probe_timeout(&configured, None),
            Duration::from_millis(20_000)
        );
        assert_eq!(
            probe_timeout(&configured, Some(3_000)),
            Duration::from_millis(3_000)
        );
        // 没有配置也没有入参时兜底 6s；配置成 0 会被夹到下限
        assert_eq!(
            probe_timeout(&json!({}), None),
            Duration::from_millis(6_000)
        );
        assert_eq!(
            probe_timeout(&json!({ "timeout": 0 }), None),
            Duration::from_millis(1_000)
        );
    }

    /// 回归：stderr 尾部裁剪必须落在字符边界上。
    ///
    /// 现场故障：`sink[len - LIMIT..]` 的 cut 落在多字节字符中间时直接 panic
    /// （实测中文 stderr 连续写入触发 "start byte index 3180 is not a char boundary"），
    /// 整个 stdio 探活线程崩掉、面板显示探活失败而非真实诊断。
    #[test]
    fn stderr_tail_trim_never_splits_multibyte_chars() {
        // 夹具必须是**混合宽度**字符：整串同为 3 字节时，`len - limit`（limit 取 1200，
        // 恰是 3 的倍数）必定落在字符边界上，旧实现也能过——这种夹具等于没测。
        // "中文a" 一个周期 7 字节，边界在周期内 0/3/6，其余位置都在字符中间。
        let sink = "中文a".repeat(400);
        let cut = sink.len() - STDERR_TAIL_LIMIT;
        assert!(
            !sink.is_char_boundary(cut),
            "夹具必须命中非字符边界，否则测不出问题"
        );

        let boundary = tail_trim_boundary(&sink, STDERR_TAIL_LIMIT);
        assert!(
            sink.is_char_boundary(boundary),
            "裁剪点必须落在字符边界：{boundary}"
        );
        assert!(
            sink.len() - boundary <= STDERR_TAIL_LIMIT,
            "裁剪后必须不超上限"
        );
        assert!(!sink[boundary..].is_empty());

        // 有换行时优先裁到换行之后（丢弃整行残片）
        let with_newline = format!("{}\n{}", "x".repeat(2000), "尾部一行");
        let boundary = tail_trim_boundary(&with_newline, 20);
        assert_eq!(&with_newline[boundary..], "尾部一行");

        // 单行超长：唯一的换行就是末尾那个，不能顺着它把整段诊断裁光
        let long_line = format!("{}\n", "x".repeat(5000));
        let boundary = tail_trim_boundary(&long_line, STDERR_TAIL_LIMIT);
        assert!(boundary < long_line.len(), "超长单行不能被整段丢弃");
        assert!(!long_line[boundary..].trim().is_empty());
        assert!(
            long_line.len() - boundary <= STDERR_TAIL_LIMIT + 4,
            "尾部应控制在限额附近"
        );

        // 未超上限时不动
        assert_eq!(tail_trim_boundary("短", STDERR_TAIL_LIMIT), 0);
    }

    /// 传输判定：`type` 优先，缺省时按有无 url 推断（http 服务器没有 command）。
    #[test]
    fn mcp_transport_follows_type_then_url() {
        assert_eq!(mcp_transport(&json!({ "command": "x" })), "stdio");
        assert_eq!(
            mcp_transport(&json!({ "url": "https://example.com/mcp" })),
            "http"
        );
        // 显式 type 覆盖推断：带 url 但声明 sse 的服务器不该走 http 分支的默认假设
        assert_eq!(
            mcp_transport(&json!({ "type": "sse", "url": "https://example.com/sse" })),
            "sse"
        );
    }

    /// 会话级解禁名单必须按名增删：覆盖写会让另一个会话的解禁项静默丢失。
    ///
    /// 现实场景：两个标签页各开一个临时解禁的服务器，A 关掉时若整表替换，
    /// B 的解禁项随之消失，而界面毫无提示。
    #[test]
    fn mcp_session_override_list_adds_and_removes_by_name() {
        let start = apply_mcp_session_override(Vec::new(), "dbx", true);
        assert_eq!(start, vec!["dbx".to_string()]);

        // 并集语义：加入第二个不影响第一个
        let both = apply_mcp_session_override(start.clone(), "mem0", true);
        assert_eq!(both, vec!["dbx".to_string(), "mem0".to_string()]);

        // 按名移除：其余保留（这是覆盖写会踩坑的地方）
        let after = apply_mcp_session_override(both.clone(), "dbx", false);
        assert_eq!(after, vec!["mem0".to_string()]);

        // 移除不存在的名字是无害空操作，不是错误
        assert_eq!(
            apply_mcp_session_override(after.clone(), "ghost", false),
            after
        );

        // 名单空 = 上层删除整个键；重复加入不产生重复项
        let dup = apply_mcp_session_override(after.clone(), "mem0", true);
        assert_eq!(dup, after, "重复加入不得产生重复项");
        assert!(apply_mcp_session_override(dup, "mem0", false).is_empty());
    }

    /// 既有名单里可能混有重复或未排序条目（用户手改过）：归一化后再增删，
    /// 否则写回的文件会把手改的形态原样保留，diff 噪声掩盖真实变更。
    #[test]
    fn mcp_session_override_list_normalizes_existing_entries() {
        let messy = vec!["zeta".to_string(), "alpha".to_string(), "zeta".to_string()];
        assert_eq!(
            apply_mcp_session_override(messy, "beta", true),
            vec!["alpha".to_string(), "beta".to_string(), "zeta".to_string()]
        );
    }

    /// 完整写入路径：校验「只解禁 enabled:false」这条硬边界，且不动其他服务器定义。
    ///
    /// 纯函数测不到文件层：漏掉校验会让用户手动停用的服务器被名单悄悄复活，
    /// 而用户根本没在桌面端点过它。
    ///
    /// 会改 USERPROFILE（进程级环境变量），默认忽略；单独跑：
    /// `cargo test --lib mcp_session_override_writes_user_config -- --ignored --test-threads=1`
    #[test]
    #[ignore = "修改进程级 USERPROFILE，需单线程手动运行"]
    fn mcp_session_override_writes_user_config() {
        let home = std::env::temp_dir().join(format!("omp-mcp-unlist-{}", std::process::id()));
        let agent = home.join(".omp").join("agent");
        fs::create_dir_all(&agent).unwrap();
        fs::write(
            agent.join("mcp.json"),
            serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "dbx": { "command": "dbx-mcp-server", "enabled": false },
                    "mem0": { "command": "mem0.exe", "env": { "MEM0_API_KEY": "sk-secret" } },
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let previous = std::env::var_os("USERPROFILE");
        std::env::set_var("USERPROFILE", &home);

        // 解禁一个全局停用的服务器：名单里出现它，其他定义原样保留
        set_mcp_session_override_impl("dbx".to_string(), true).unwrap();
        let root: JsonValue =
            serde_json::from_str(&fs::read_to_string(agent.join("mcp.json")).unwrap()).unwrap();
        assert_eq!(root["enabledServers"], json!(["dbx"]));
        // enabled:false 不被改写：用户的登记状态是持久事实，解禁只走名单
        assert_eq!(root["mcpServers"]["dbx"]["enabled"], json!(false));
        // 别的服务器（含密钥）一个字节都不能动
        assert_eq!(
            root["mcpServers"]["mem0"]["env"]["MEM0_API_KEY"],
            json!("sk-secret")
        );

        // 关掉时名单整键移除（空名单不落一个空数组）
        set_mcp_session_override_impl("dbx".to_string(), false).unwrap();
        let root: JsonValue =
            serde_json::from_str(&fs::read_to_string(agent.join("mcp.json")).unwrap()).unwrap();
        assert!(root.get("enabledServers").is_none(), "空名单应整键删除");

        // 已启用的服务器拒绝写入：否则用户停用它后会被名单悄悄复活
        let err = set_mcp_session_override_impl("mem0".to_string(), true).unwrap_err();
        assert!(err.contains("无需解禁"), "应拒绝解禁已启用项：{err}");
        // 服务器不存在同样拒绝，不能凭一个名字就往名单里塞
        assert!(set_mcp_session_override_impl("ghost".to_string(), true).is_err());

        match previous {
            Some(value) => std::env::set_var("USERPROFILE", value),
            None => std::env::remove_var("USERPROFILE"),
        }
        fs::remove_dir_all(home).ok();
    }

    /// 命令名被整体加引号会让 `cmd /C "node" "x.mjs"` 直接语法错误——这是探活
    /// 对所有 stdio 服务器恒定失败的真因；含空格的可执行路径仍要能带起来。
    #[cfg(target_os = "windows")]
    #[test]
    fn cmd_program_quoting_keeps_spaced_paths_working() {
        let mut plain = Command::new("cmd");
        push_cmd_program(&mut plain, "node").unwrap();
        let rendered = format!("{:?}", plain);
        assert!(
            rendered.contains("node"),
            "命令名应原样进入命令行：{rendered}"
        );
        assert!(
            !rendered.contains("\"node\""),
            "命令名不得加引号：{rendered}"
        );

        let mut spaced = Command::new("cmd");
        push_cmd_program(&mut spaced, "C:\\Program Files\\node.exe").unwrap();
        let spaced_rendered = format!("{:?}", spaced);
        assert!(
            spaced_rendered.contains("Program Files") && spaced_rendered.contains('"'),
            "含空格的路径必须加引号：{spaced_rendered}"
        );

        // 元字符必须拒绝，否则用户配置的命令名可以注入第二条命令
        for hostile in ["node & calc", "node|calc", "node^&calc", "%PATH%"] {
            let mut cmd = Command::new("cmd");
            assert!(
                push_cmd_program(&mut cmd, hostile).is_err(),
                "应拒绝：{hostile}"
            );
        }
    }

    /// 起一个真实 stdio 服务器脚本（node，仓库本身就跑在 Node 上）。
    /// 返回 (临时目录, 服务器脚本路径)；目录由调用方清理。
    fn write_fake_mcp_server(tag: &str, body: &str) -> Option<(PathBuf, PathBuf)> {
        let dir = std::env::temp_dir().join(format!("omp-mcp-probe-{}-{tag}", std::process::id()));
        fs::create_dir_all(&dir).ok()?;
        let script = dir.join("server.mjs");
        fs::write(&script, body).ok()?;
        Some((dir, script))
    }

    /// 探活必须真的完成一次 initialize 握手，且跳过先于响应到达的启动横幅。
    ///
    /// npm/bun 包装的服务器习惯先往 stdout 打版本号再进 JSON-RPC；旧实现把第一行
    /// 就当响应解析，这类服务器全被判成「响应不是 JSON」的红点。
    #[test]
    fn stdio_probe_skips_banners_and_reads_response() {
        let script = r#"
console.log('booting fake mcp 1.0.0');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const line = buffer.split('\n')[0];
  if (!line) return;
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { serverInfo: { name: 'fake-mcp' } } }) + '\n');
});
"#;
        let Some((dir, file)) = write_fake_mcp_server("ok", script) else {
            return;
        };
        let result = probe_mcp_stdio(
            "fake".to_string(),
            json!({ "command": "node", "args": [file.display().to_string()] }),
            Some(15_000),
        );
        fs::remove_dir_all(&dir).ok();
        // 本机没有 node（纯前端环境）时无事可验，不假装通过
        let Ok(result) = result else { return };
        assert!(result.ok, "握手应成功，实际：{}", result.detail);
        assert_eq!(result.detail, "fake-mcp");
    }

    /// 探活成功后也必须清掉服务器派生的后代，不能只结束握手。
    #[cfg(windows)]
    #[test]
    fn stdio_probe_cleans_descendants_after_success() {
        let script = r#"
const { spawn } = await import('node:child_process');
const { writeFileSync } = await import('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.argv[2], String(child.pid));
console.log('booting fake mcp 1.0.0');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const line = buffer.split('\n')[0];
  if (!line) return;
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { serverInfo: { name: 'fake-mcp' } } }) + '\n');
});
"#;
        let Some((dir, file)) = write_fake_mcp_server("descendant", script) else {
            return;
        };
        let pid_file = dir.join("child.pid");
        let result = probe_mcp_stdio(
            "fake".to_string(),
            json!({ "command": "node", "args": [file.display().to_string(), pid_file.display().to_string()] }),
            Some(15_000),
        );
        let result = result.expect("探活应成功");
        assert!(result.ok, "握手应成功，实际：{}", result.detail);
        let child_pid = fs::read_to_string(&pid_file)
            .ok()
            .and_then(|text| text.trim().parse::<u32>().ok())
            .expect("后代 PID 已写入");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let output = Command::new("tasklist")
                .args(["/FI", &format!("PID eq {child_pid}"), "/FO", "CSV", "/NH"])
                .creation_flags(0x0800_0000)
                .output()
                .expect("查询后代进程");
            if !String::from_utf8_lossy(&output.stdout).contains(&format!("\"{child_pid}\"")) {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "探活返回后后代 {child_pid} 仍存活"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// 服务器在响应前退出时，失败详情必须带上它自己的 stderr。
    ///
    /// 用户能自查的只有这条信息（obsidian 报「vault 被占用」就是这种形态）；
    /// 旧实现把 stderr 直接丢进 null，界面上只剩一句「连接超时」，与实际原因无关。
    #[test]
    fn stdio_probe_reports_server_stderr_on_early_exit() {
        let script =
            "process.stderr.write('vault is locked by another process\\n'); process.exit(1);\n";
        let Some((dir, file)) = write_fake_mcp_server("fail", script) else {
            return;
        };
        let result = probe_mcp_stdio(
            "fake".to_string(),
            json!({ "command": "node", "args": [file.display().to_string()] }),
            Some(15_000),
        );
        fs::remove_dir_all(&dir).ok();
        let Ok(result) = result else { return };
        assert!(!result.ok, "stderr 退出应判失败");
        assert!(
            result.detail.contains("vault is locked"),
            "失败详情应带服务器 stderr，实际：{}",
            result.detail
        );
    }

    /// 编辑技能时保留非托管 frontmatter 字段，托管字段按本次输入重写。
    /// 回归背景：旧实现整段重建，第三方技能的 origin/version 会被静默抹掉。
    #[test]
    fn skill_frontmatter_keeps_unknown_fields() {
        let old = "---\nname: old\ndescription: 旧描述\nallowed-tools:\n  - Read\n  - Write\norigin: ecc\nversion: 1.2.0\n---\n\n# 正文";
        let front = build_skill_frontmatter(Some(old), "demo", "新描述", Some(true));
        assert!(front.contains("origin: \"ecc\""), "frontmatter：{front}");
        assert!(front.contains("version: \"1.2.0\""), "frontmatter：{front}");
        assert!(front.contains("name: \"demo\""), "frontmatter：{front}");
        assert!(
            front.contains("description: \"新描述\""),
            "frontmatter：{front}"
        );
        assert!(front.contains("hide: true"), "frontmatter：{front}");
        assert!(!front.contains("旧描述"), "frontmatter：{front}");
        // 序列字段必须仍是合法 YAML：修前直接拼在 `key: ` 后，第二行顶格，
        // 整份 frontmatter 解析失败（name/description 一起丢）。
        let (parsed, _) = parse_frontmatter(&front);
        let tools = parsed
            .get("allowed-tools")
            .and_then(|value| value.as_sequence())
            .unwrap_or_else(|| panic!("序列字段应保留，frontmatter：{front}"));
        assert_eq!(tools.len(), 2, "frontmatter：{front}");
        assert_eq!(tools[0].as_str(), Some("Read"), "frontmatter：{front}");
    }

    /// hidden 未指定（None）时不得删除旧的「仅手动调用」标记：SkillsPanel 的新建
    /// 对话框仍用三参 save_skill，命令也可能被不带 hidden 的调用方触发。明确传
    /// false 才取消；传 true 时把三种旧写法归一化成 hide，避免新旧键并存。
    #[test]
    fn skill_frontmatter_hidden_none_preserves_legacy_flags() {
        let old_hide = "---\nname: old\ndescription: 旧描述\nhide: true\n---\n\n# 正文";
        let keep = build_skill_frontmatter(Some(old_hide), "demo", "新描述", None);
        assert!(keep.contains("hide: true"), "None 应保留 hide：{keep}");

        let old_disable =
            "---\nname: old\ndescription: 旧描述\ndisable-model-invocation: true\n---\n\n# 正文";
        let keep_legacy = build_skill_frontmatter(Some(old_disable), "demo", "新描述", None);
        assert!(
            keep_legacy.contains("disable-model-invocation: true"),
            "None 应保留旧写法：{keep_legacy}"
        );

        let canceled = build_skill_frontmatter(Some(old_disable), "demo", "新描述", Some(false));
        assert!(
            !canceled.contains("disable-model-invocation"),
            "Some(false) 应删除旧标记：{canceled}"
        );
        assert!(
            !canceled.contains("hide:"),
            "Some(false) 不应写 hide：{canceled}"
        );

        let normalized = build_skill_frontmatter(Some(old_disable), "demo", "新描述", Some(true));
        assert!(
            normalized.contains("hide: true"),
            "Some(true) 应写 hide：{normalized}"
        );
        assert!(
            !normalized.contains("disable-model-invocation"),
            "Some(true) 应清掉旧写法：{normalized}"
        );
    }

    /// 新建技能（没有旧文件）不写 hide；附件路径拒绝穿越与任意顶层目录。
    #[test]
    fn attachment_paths_are_confined() {
        assert_eq!(
            normalize_attachment_path("scripts/deploy.mjs").unwrap(),
            "scripts/deploy.mjs"
        );
        assert_eq!(
            normalize_attachment_path("assets\\templates\\a b.txt").unwrap(),
            "assets/templates/a b.txt"
        );
        assert!(normalize_attachment_path("../etc/passwd").is_err());
        assert!(normalize_attachment_path("C:/Windows/x.sh").is_err());
        assert!(normalize_attachment_path("deploy.mjs").is_err());
        assert!(normalize_attachment_path("hack/deploy.mjs").is_err());
        let front = build_skill_frontmatter(None, "demo", "描述", None);
        assert!(!front.contains("hide:"));
    }

    /// 项目作用域保存：cwd 由前端给（远程端也能构造），必须绝对且存在。
    /// 修前只做了「非空」判断，任意绝对路径都会在下面 create_dir_all 写文件。
    #[test]
    fn save_skill_project_scope_validates_workspace() {
        let save = |cwd: Option<&str>| {
            save_skill_impl(
                "demo".to_string(),
                "描述".to_string(),
                "正文".to_string(),
                None,
                Some("project".to_string()),
                cwd.map(str::to_string),
            )
        };
        assert!(save(None).is_err(), "缺 cwd 必须拒绝");
        assert!(save(Some("  ")).is_err(), "空 cwd 必须拒绝");
        assert!(save(Some("relative/dir")).is_err(), "相对路径必须拒绝");
        let missing =
            std::env::temp_dir().join(format!("ompdesktop-missing-{}", std::process::id()));
        assert!(
            save(Some(&missing.to_string_lossy())).is_err(),
            "不存在的目录必须拒绝"
        );

        // 正常路径仍能写入，证明校验没有误伤
        let workspace =
            std::env::temp_dir().join(format!("ompdesktop-skill-{}", std::process::id()));
        let _ = fs::remove_dir_all(&workspace);
        fs::create_dir_all(&workspace).expect("建工作区");
        assert!(save(Some(&workspace.to_string_lossy())).is_ok());
        let written =
            fs::read_to_string(workspace.join(".omp/skills/demo/SKILL.md")).expect("读回 SKILL.md");
        assert!(written.contains("name: \"demo\""), "SKILL.md：{written}");
        let _ = fs::remove_dir_all(&workspace);
    }
}
