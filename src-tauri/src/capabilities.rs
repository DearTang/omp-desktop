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
use serde::Serialize;
use serde_json::{json, Map, Value as JsonValue};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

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
    pub spawns: Option<String>,
    pub thinking_level: Option<String>,
    pub system_prompt: String,
    pub source: String,
    pub file_path: Option<String>,
    pub disabled: bool,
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
    pub agent_dir: String,
    pub user_mcp_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeResult {
    pub ok: bool,
    pub detail: String,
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
    serde_yaml::from_str(&text).map_err(|e| format!("解析 {label} 失败：{e}"))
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

/// 写回 config.yml 中 `a.b: [..]`（空列表则移除该键；父映射随之清空时一并移除，避免残留 `task: {}`）
pub(crate) fn set_config_string_list(config: &mut serde_yaml::Value, keys: &[&str], list: Vec<String>) -> Result<(), String> {
    let list = sorted_unique(list);
    let (last, parents) = keys.split_last().ok_or("配置键为空")?;
    let mut node = &mut *config;
    for key in parents {
        if node.get(*key).map(|child| child.is_mapping()) != Some(true) {
            node.as_mapping_mut()
                .ok_or("config.yml 结构异常")?
                .insert(serde_yaml::Value::String((*key).to_string()), serde_yaml::Value::Mapping(serde_yaml::Mapping::new()));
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
            let sequence = serde_yaml::Value::Sequence(list.into_iter().map(serde_yaml::Value::String).collect());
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
    let mut out: Vec<String> = list.into_iter().filter(|item| seen.insert(item.clone())).collect();
    out.sort();
    out
}

// ============ frontmatter 解析 ============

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
    let body = text[body_start..].trim_start_matches('\n').trim().to_string();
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

/** 内置子智能体（omp v18 内嵌定义，agents-hub 同源） */
fn bundled_subagents() -> Vec<SubagentEntry> {
    let entry = |name: &str, description: &str, tools: &[&str], model: Option<&str>, spawns: Option<&str>| SubagentEntry {
        name: name.to_string(),
        description: description.to_string(),
        tools: tools.iter().map(|tool| tool.to_string()).collect(),
        model: model.map(str::to_string),
        spawns: spawns.map(str::to_string),
        thinking_level: None,
        system_prompt: String::new(),
        source: "bundled".to_string(),
        file_path: None,
        disabled: false,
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

fn load_agents_from_dir(dir: &Path, source: &str) -> Vec<SubagentEntry> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && path.extension().and_then(|ext| ext.to_str()) == Some("md"))
        .collect();
    files.sort();
    files
        .into_iter()
        .filter_map(|path| {
            let Ok(content) = fs::read_to_string(&path) else {
                return None;
            };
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
                spawns: yaml_string(&front, &["spawns"]),
                thinking_level: yaml_string(&front, &["thinkingLevel"])
                    .or_else(|| yaml_string(&front, &["thinking-level"])),
                system_prompt: body,
                source: source.to_string(),
                file_path: Some(path.to_string_lossy().to_string()),
                disabled: false,
            })
        })
        .collect()
}

pub(crate) fn resolve_subagent(cwd: &Path, name: &str) -> Result<SubagentEntry, String> {
    validate_entry_name("子智能体名", name)?;
    let sources = [
        (cwd.join(".omp").join("agents"), "project"),
        (agent_dir().ok_or_else(|| "无法定位用户级 Agent 目录".to_string())?.join("agents"), "user"),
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
    if let Some(mut entry) = bundled_subagents().into_iter().find(|entry| entry.name == name) {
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
    entries
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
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
            let command = config.get("command").and_then(|value| value.as_str()).map(str::to_string);
            let url = config.get("url").and_then(|value| value.as_str()).map(str::to_string);
            let transport = config
                .get("type")
                .and_then(|value| value.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| if url.is_some() { "http".to_string() } else { "stdio".to_string() });
            let enabled = config.get("enabled").and_then(|value| value.as_bool()).unwrap_or(true);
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
            if let Some(servers) = root.get_mut("mcpServers").and_then(|value| value.as_object_mut()) {
                if let Some(node) = servers.get_mut(name) {
                    return Some((path, node.take()));
                }
            }
        }
    }
    None
}

fn write_mcp_file(path: &Path, root: &JsonValue) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 MCP 配置目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(root).map_err(|e| format!("序列化 mcp.json 失败：{e}"))?;
    // 原子写：mcp.json 里存着各家的 API Key，截断一次就等于把整份配置丢掉。
    // 同 crate 的 file_storage::atomic_write 已在别处（save_skill）使用。
    crate::file_storage::atomic_write(path, (text + "\n").as_bytes())
        .map_err(|e| format!("写入 mcp.json 失败：{e}"))
}

// ============ 技能 ============

fn skill_scan_dirs(cwd: Option<&str>) -> Vec<(PathBuf, String)> {
    let mut dirs = Vec::new();
    if let Some(cwd) = cwd.filter(|value| !value.trim().is_empty()) {
        dirs.push((Path::new(cwd).join(".omp").join("skills"), "project".to_string()));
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

fn load_skills_from_dir(dir: &Path, source: &str) -> Vec<SkillEntry> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut skills: Vec<SkillEntry> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let skill_md = if path.is_dir() {
            path.join("SKILL.md")
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("md") {
            path.clone()
        } else {
            continue;
        };
        let Ok(content) = fs::read_to_string(&skill_md) else {
            continue;
        };
        let (front, _) = parse_frontmatter(&content);
        let name = yaml_string(&front, &["name"])
            .or_else(|| {
                path.file_stem().map(|stem| stem.to_string_lossy().to_string())
            })
            .unwrap_or_default();
        let Ok(name) = validate_skill_name(&name) else {
            continue;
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
        });
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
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
            let Some(stem) = path.file_stem().map(|stem| stem.to_string_lossy().to_string()) else {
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
                let Some(file_name) = path.file_name().map(|name| name.to_string_lossy().to_string()) else {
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
    let ext = path.extension().and_then(|item| item.to_str())?.to_ascii_lowercase();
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
            let Some(file_name) = path.file_name().map(|name| name.to_string_lossy().to_string()) else {
                continue;
            };
            if file_name.starts_with('.') {
                continue;
            }

            let resolved = if path.is_file() {
                read_tool_file(&path, &file_name)
                    .map(|(name, description, kind)| (name, description, kind.to_string(), path.clone()))
            } else if path.is_dir() {
                let index = path.join("index.ts");
                index
                    .is_file()
                    .then(|| (file_name.clone(), format!("{file_name} custom tool"), "dir".to_string(), index))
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
            });
        }
    }
    items.sort_by(|a, b| a.name.cmp(&b.name));
    items
}

// ============ 快照命令 ============

fn list_capabilities_impl(cwd: Option<String>) -> Result<CapabilitiesSnapshot, String> {
    let agent = agent_dir().ok_or("无法定位用户主目录")?;
    let config = read_config_yaml()?;
    let disabled_agents = config_string_list(&config, &["task", "disabledAgents"]);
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
    for mut bundled in bundled_subagents() {
        if seen.insert(bundled.name.clone()) {
            bundled.disabled = disabled_agents.iter().any(|name| name == &bundled.name);
            subagents.push(bundled);
        }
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

    // 技能：项目 > 用户 > managed > agents 兼容目录，同名不合并——
    // 与 omp 一致只有第一个出现的（最高优先级）生效；生效条目标记
    // shadowedBy 以提示「别处还有同名副本」，被遮蔽副本本身不进清单。
    let mut skills: Vec<SkillEntry> = Vec::new();
    let mut winners: HashMap<String, usize> = HashMap::new();
    for (dir, source) in skill_scan_dirs(cwd_ref) {
        for skill in load_skills_from_dir(&dir, &source) {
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
        agent_dir: agent.to_string_lossy().to_string(),
        user_mcp_path: agent.join("mcp.json").to_string_lossy().to_string(),
    })
}

/// 能力快照要遍历子智能体/MCP/技能多个目录并读文件：异步 + spawn_blocking，
/// 启动期（斜杠命令兜底会拉一次）不再占用主线程。
#[tauri::command]
pub async fn list_capabilities(cwd: Option<String>) -> Result<CapabilitiesSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || list_capabilities_impl(cwd))
        .await
        .map_err(|e| format!("能力扫描任务失败：{e}"))?
}

// ============ 子智能体 CRUD ============
// 本节起的 CRUD 命令沿用 list_capabilities 的约定：读改写磁盘的实现放
// `*_impl`，命令本身 async 并包一层 spawn_blocking——Tauri v2 里非 async 的
// command 默认在主线程执行，删技能目录（整棵 remove_dir_all）或写 mcp.json
// 都不该卡住窗口。

fn yaml_quote(value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ");
    format!("\"{escaped}\"")
}

fn save_subagent_impl(
    name: String,
    description: String,
    tools: Option<Vec<String>>,
    model: Option<String>,
    thinking_level: Option<String>,
    system_prompt: String,
) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("子智能体名称不能为空".to_string());
    }
    if ['/', '\\', ':', '*', '?', '"', '<', '>', '|'].iter().any(|ch| name.contains(*ch)) {
        return Err("名称包含非法字符".to_string());
    }
    let target_dir = agent_dir().ok_or("无法定位用户主目录")?.join("agents");
    fs::create_dir_all(&target_dir).map_err(|e| format!("创建 agents 目录失败：{e}"))?;

    let mut front = String::from("---\n");
    front.push_str(&format!("name: {}\n", yaml_quote(&name)));
    front.push_str(&format!("description: {}\n", yaml_quote(description.trim())));
    if let Some(tools) = tools.as_deref().filter(|list| !list.is_empty()) {
        front.push_str("tools:\n");
        for tool in tools {
            front.push_str(&format!("  - {}\n", yaml_quote(tool.trim())));
        }
    }
    if let Some(model) = model.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        front.push_str(&format!("model: {}\n", yaml_quote(model)));
    }
    if let Some(thinking) = thinking_level.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        front.push_str(&format!("thinkingLevel: {}\n", yaml_quote(thinking)));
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
    system_prompt: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_subagent_impl(name, description, tools, model, thinking_level, system_prompt)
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

// ============ MCP CRUD ============

fn save_mcp_server_impl(
    name: String,
    transport: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    url: Option<String>,
    env: Option<std::collections::HashMap<String, String>>,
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
        Ok(text) => serde_json::from_str(&text).map_err(|err| {
            format!("解析 mcp.json 失败，已放弃写入以免覆盖现有配置：{err}")
        })?,
        Err(_) => json!({ "mcpServers": {} }),
    };
    if root.get("mcpServers").map(|value| value.is_object()) != Some(true) {
        root["mcpServers"] = json!({});
    }
    let mut node = Map::new();
    if transport == "stdio" {
        let command = command.as_deref().map(str::trim).filter(|value| !value.is_empty());
        let Some(command) = command else {
            return Err("stdio 服务器需要填写启动命令".to_string());
        };
        node.insert("command".to_string(), JsonValue::String(command.to_string()));
        if let Some(args) = args.filter(|list| !list.is_empty()) {
            node.insert(
                "args".to_string(),
                JsonValue::Array(args.into_iter().map(JsonValue::String).collect()),
            );
        }
        if let Some(env) = env.filter(|map| !map.is_empty()) {
            let mut env_node = Map::new();
            for (key, value) in env {
                env_node.insert(key, JsonValue::String(value.to_string()));
            }
            node.insert("env".to_string(), JsonValue::Object(env_node));
        }
    } else {
        let url = url.as_deref().map(str::trim).filter(|value| !value.is_empty());
        let Some(url) = url else {
            return Err("http 服务器需要填写 URL".to_string());
        };
        node.insert("url".to_string(), JsonValue::String(url.to_string()));
        node.insert("type".to_string(), JsonValue::String(transport));
    }
    let servers = root
        .get_mut("mcpServers")
        .and_then(|value| value.as_object_mut())
        .ok_or("mcp.json 结构异常")?;
    servers.insert(name, JsonValue::Object(node));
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
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_mcp_server_impl(name, transport, command, args, url, env, scope, cwd)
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
        if let Some(servers) = root.get_mut("mcpServers").and_then(|value| value.as_object_mut()) {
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
    let (path, mut node) = find_mcp_definition(cwd.as_deref(), &name).ok_or("未找到该 MCP 服务器")?;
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
pub async fn set_mcp_enabled(name: String, enabled: bool, cwd: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || set_mcp_enabled_impl(name, enabled, cwd))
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

/** 从 JSON-RPC 响应里读出探活结论（stdio 单行响应与 http 响应体共用） */
fn probe_verdict(name: &str, parsed: &JsonValue) -> McpProbeResult {
    // 只认 result 字段：JSON-RPC 错误响应（{"id":1,"error":{...}}）带 id 无 result，
    // 旧条件 `|| parsed.get("id").is_some()` 会把握手失败判成探活成功
    if parsed.get("result").is_some() {
        let server_name = parsed
            .pointer("/result/serverInfo/name")
            .and_then(|value| value.as_str())
            .unwrap_or(name)
            .to_string();
        McpProbeResult {
            ok: true,
            detail: server_name,
        }
    } else {
        McpProbeResult {
            ok: false,
            detail: parsed
                .pointer("/error/message")
                .and_then(|value| value.as_str())
                .unwrap_or("服务器返回了错误响应")
                .to_string(),
        }
    }
}

/** MCP 探活：真实发起 initialize 握手（stdio 走子进程，http/sse 走 POST）。
 * stdio 含子进程 spawn 与最长 20s 的等待，不能占用主线程；http 是 async 请求，
 * 直接在命令里 await（spawn_blocking 里没有 tokio 上下文）。 */
#[tauri::command]
pub async fn probe_mcp_server(name: String, cwd: Option<String>, timeout_ms: Option<u64>) -> Result<McpProbeResult, String> {
    let (_, node) = find_mcp_definition(cwd.as_deref(), &name).ok_or("未找到该 MCP 服务器")?;
    if mcp_transport(&node) == "stdio" {
        return tauri::async_runtime::spawn_blocking(move || probe_mcp_stdio(name, node, timeout_ms))
            .await
            .map_err(|e| format!("探活任务失败：{e}"))?;
    }
    Ok(probe_mcp_http(&name, &node, timeout_ms).await)
}

fn probe_mcp_stdio(name: String, node: JsonValue, timeout_ms: Option<u64>) -> Result<McpProbeResult, String> {
    let timeout = probe_timeout(&node, timeout_ms);
    let command = node
        .get("command")
        .and_then(|value| value.as_str())
        .ok_or("服务器缺少启动命令")?
        .to_string();
    let args: Vec<String> = node
        .get("args")
        .and_then(|value| value.as_array())
        .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect())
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
                .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_string())))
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
    let mut child = builder
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动失败：{e}"))?;

    let initialize = initialize_request();

    let (stderr_tail, stderr_done) = (Arc::new(Mutex::new(String::new())), Arc::new(Mutex::new(false)));
    let result = {
        let mut stdin = child.stdin.take().ok_or("无法写入服务器 stdin")?;
        let stdout = child.stdout.take().ok_or("无法读取服务器 stdout")?;
        if let Some(stderr) = child.stderr.take() {
            let sink = Arc::clone(&stderr_tail);
            let done = Arc::clone(&stderr_done);
            thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let mut sink = sink.lock().unwrap_or_else(|poison| poison.into_inner());
                    sink.push_str(line.trim());
                    sink.push('\n');
                    // 只留尾部：长日志没有诊断价值，还会把提示气泡撑爆
                    let boundary = tail_trim_boundary(&sink, STDERR_TAIL_LIMIT);
                    if boundary > 0 {
                        sink.drain(..boundary);
                    }
                }
                *done.lock().unwrap_or_else(|poison| poison.into_inner()) = true;
            });
        }
        let (tx, rx) = mpsc::channel();
        let writer = thread::spawn(move || {
            let _ = writeln!(stdin, "{}", initialize);
            let _ = stdin.flush();
        });
        // reader 线程不 join（见下方说明），句柄直接丢弃
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                // 服务器启动横幅（npm 日志、Bun 警告）会先于 JSON-RPC 响应出现在 stdout；
                // 只把真正的响应交出去，否则会把横幅误判成「响应不是 JSON」。
                let Ok(parsed) = serde_json::from_str::<JsonValue>(line.trim()) else { continue };
                if parsed.get("result").is_none() && parsed.get("error").is_none() {
                    continue;
                }
                let _ = tx.send(Some(parsed));
                return;
            }
            // stdout 关闭且没等到响应：进程死了，别让调用方白等到超时
            let _ = tx.send(None);
        });
        let outcome = rx.recv_timeout(timeout);
        // 必须杀整棵进程树再收线程：探活经 `cmd /C` 启动，`child.kill()` 只杀到 cmd 本身，
        // 服务器派生的 node 孙进程会继续活着（实测 chrome-devtools / codegraph 一次探活
        // 泄漏 3–6 个常驻进程）。taskkill /F /T 才能连根终止。
        // reader 线程不 join——极端情况下（孙进程继承了 stdout 句柄）join 会
        // 永久阻塞调用方；不 join 最多泄漏一个线程，探活结果照常返回。
        crate::omp_bin::kill_process_tree(&mut child);
        let _ = writer.join();
        outcome
    };
    let _ = child.wait();
    // stderr 线程同样不 join：有界轮询，超时就用已收到的部分（部分日志比没有强）
    for _ in 0..30 {
        if *stderr_done.lock().unwrap_or_else(|poison| poison.into_inner()) {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    let tail = {
        let sink = stderr_tail.lock().unwrap_or_else(|poison| poison.into_inner());
        sink.trim().to_string()
    };
    let with_tail = |head: &str| {
        if tail.is_empty() {
            head.to_string()
        } else {
            format!("{head}\n{tail}")
        }
    };
    match result {
        Ok(Some(parsed)) => Ok(probe_verdict(&name, &parsed)),
        Ok(None) => Ok(McpProbeResult {
            ok: false,
            detail: with_tail("服务器在响应前退出"),
        }),
        Err(_) => Ok(McpProbeResult {
            ok: false,
            detail: with_tail("连接超时"),
        }),
    }
}

async fn probe_mcp_http(name: &str, node: &JsonValue, timeout_ms: Option<u64>) -> McpProbeResult {
    let Some(url) = node.get("url").and_then(|value| value.as_str()).map(str::trim).filter(|value| !value.is_empty()) else {
        return McpProbeResult {
            ok: false,
            detail: "服务器缺少 url".to_string(),
        };
    };
    let timeout = probe_timeout(node, timeout_ms);
    let mut request = crate::http::client()
        .post(url)
        .timeout(timeout)
        .header(reqwest::header::ACCEPT, "application/json, text/event-stream")
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .json(&initialize_request());
    if let Some(headers) = node.get("headers").and_then(|value| value.as_object()) {
        for (key, value) in headers {
            if let Some(text) = value.as_str() {
                request = request.header(key.as_str(), text);
            }
        }
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            return McpProbeResult {
                ok: false,
                detail: if error.is_timeout() {
                    "连接超时".to_string()
                } else {
                    format!("请求失败：{error}")
                },
            }
        }
    };
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    // streamable HTTP 可能回 SSE（`data: {...}`），两种形态都抽出 JSON 再看结果
    let payload = body
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim)
        .chain(std::iter::once(body.trim()))
        .filter_map(|text| serde_json::from_str::<JsonValue>(text).ok())
        .find(|parsed| parsed.get("result").is_some() || parsed.get("error").is_some());
    match payload {
        Some(parsed) => probe_verdict(name, &parsed),
        None => McpProbeResult {
            ok: false,
            detail: format!("HTTP {status}，响应里没有 JSON-RPC 结果"),
        },
    }
}

// ============ 技能 CRUD ============

fn save_skill_impl(name: String, description: String, content: String) -> Result<(), String> {
    let name = validate_skill_name(&name)?;
    let dir = agent_dir().ok_or("无法定位用户主目录")?.join("skills").join(&name);
    fs::create_dir_all(&dir).map_err(|e| format!("创建技能目录失败：{e}"))?;
    let mut front = String::from("---\n");
    front.push_str(&format!("name: {}\n", yaml_quote(&name)));
    front.push_str(&format!("description: {}\n", yaml_quote(description.trim())));
    front.push_str("---\n\n");
    atomic_write(
        &dir.join("SKILL.md"),
        format!("{front}{}\n", content.trim()).as_bytes(),
    )
    .map_err(|e| format!("写入 SKILL.md 失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn save_skill(name: String, description: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_skill_impl(name, description, content))
        .await
        .map_err(|e| format!("技能操作任务失败：{e}"))?
}

fn delete_skill_impl(dir: String, cwd: Option<String>) -> Result<(), String> {
    let path = fs::canonicalize(PathBuf::from(dir.trim())).map_err(|e| format!("目标不存在或不可访问：{e}"))?;
    // 必须带上 cwd：skill_scan_dirs(None) 只含用户级目录，项目级技能
    // （<cwd>/.omp/skills/x）永远匹配不上，前端 SkillsPanel 对 project
    // 来源的条目同样调 deleteSkill，于是项目技能一点就删不掉。
    let is_allowed = skill_scan_dirs(cwd.as_deref()).into_iter().any(|(root, _)| {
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
pub async fn delete_skill(dir: String, cwd: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_skill_impl(dir, cwd))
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
    if ['/', '\\', ':', '*', '?', '"', '<', '>', '|'].iter().any(|ch| trimmed.contains(*ch)) {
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
fn resource_target_dir(scope: Option<&str>, cwd: Option<&str>, subpath: &[&str]) -> Result<PathBuf, String> {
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
    let grandparent = parent.as_ref().and_then(|item| item.parent()).map(Path::to_path_buf);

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
    front.push_str(&format!("description: {}\n", yaml_quote(description.trim())));
    if !argument_hint.trim().is_empty() {
        front.push_str(&format!("argumentHint: {}\n", yaml_quote(argument_hint.trim())));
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
    tauri::async_runtime::spawn_blocking(move || save_hook_impl(hook_type, tool, content, scope, cwd))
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
            front.push_str(&format!("description: {}\n", yaml_quote(description.trim())));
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
                serde_json::to_string_pretty(&body).unwrap_or_default().as_bytes(),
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
        assert_eq!(entry.description, "Batch parallel code review of a change set.");
        // 块序列形式的 tools 必须完整读出，缺一项等于该工具在该子智能体里不存在
        assert_eq!(entry.tools, vec!["read", "grep", "bash"]);
        assert!(entry.tools.contains(&"bash".to_string()), "缺 bash 就跑不了外部 CLI");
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
        let snapshot = match list_capabilities_impl(cwd) {
            Ok(snapshot) => snapshot,
            // 拿不到用户主目录（非本机环境）时无事可验，跳过而不是假装通过
            Err(_) => return,
        };

        let Some(entry) = snapshot.subagents.iter().find(|item| item.name == "code-reviewer") else {
            // 文件不存在（本机未安装）不是失败；存在却没进快照才是
            let installed = agent_dir()
                .map(|dir| dir.join("agents").join("code-reviewer.md").is_file())
                .unwrap_or(false);
            assert!(!installed, "code-reviewer.md 已安装却没出现在子智能体清单里");
            return;
        };

        assert_eq!(entry.source, "user");
        assert!(entry.tools.contains(&"bash".to_string()), "缺 bash 就跑不了 ocr delegate");
        assert_eq!(entry.spawns.as_deref(), Some("*"), "缺 spawns 就无法批量派发审查子智能体");
        assert!(!entry.description.trim().is_empty(), "description 是模型选择派发的唯一依据");
        assert!(entry.system_prompt.contains("delegate preview"), "system prompt 应是审查工作流");
    }

    /// 探活的成功判定只认 `result`：错误响应同样带 id，按 id 判会把失败报成绿点。
    #[test]
    fn probe_verdict_only_accepts_jsonrpc_result() {
        let ok = probe_verdict("srv", &json!({ "id": 1, "result": { "serverInfo": { "name": "obsidian-mcp" } } }));
        assert!(ok.ok);
        assert_eq!(ok.detail, "obsidian-mcp");

        // 服务器没给 serverInfo 时回落到配置名，而不是空详情
        let bare = probe_verdict("srv", &json!({ "id": 1, "result": {} }));
        assert!(bare.ok);
        assert_eq!(bare.detail, "srv");

        let denied = probe_verdict("srv", &json!({ "id": 1, "error": { "code": -32603, "message": "vault locked" } }));
        assert!(!denied.ok);
        assert_eq!(denied.detail, "vault locked");

        let shapeless = probe_verdict("srv", &json!({ "id": 1 }));
        assert!(!shapeless.ok);
        assert_eq!(shapeless.detail, "服务器返回了错误响应");
    }

    /// 超时以配置为准：verbose 的服务器（obsidian 这类要扫库）给 120s，
    /// 曾被硬编码 6s 卡成假红；显式入参优先，且统一夹在 1–20s。
    #[test]
    fn probe_timeout_prefers_config_then_clamps() {
        let configured = json!({ "command": "x", "timeout": 120_000 });
        assert_eq!(probe_timeout(&configured, None), Duration::from_millis(20_000));
        assert_eq!(probe_timeout(&configured, Some(3_000)), Duration::from_millis(3_000));
        // 没有配置也没有入参时兜底 6s；配置成 0 会被夹到下限
        assert_eq!(probe_timeout(&json!({}), None), Duration::from_millis(6_000));
        assert_eq!(probe_timeout(&json!({ "timeout": 0 }), None), Duration::from_millis(1_000));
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
        assert!(!sink.is_char_boundary(cut), "夹具必须命中非字符边界，否则测不出问题");

        let boundary = tail_trim_boundary(&sink, STDERR_TAIL_LIMIT);
        assert!(sink.is_char_boundary(boundary), "裁剪点必须落在字符边界：{boundary}");
        assert!(sink.len() - boundary <= STDERR_TAIL_LIMIT, "裁剪后必须不超上限");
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
        assert!(long_line.len() - boundary <= STDERR_TAIL_LIMIT + 4, "尾部应控制在限额附近");

        // 未超上限时不动
        assert_eq!(tail_trim_boundary("短", STDERR_TAIL_LIMIT), 0);
    }

    /// 传输判定：`type` 优先，缺省时按有无 url 推断（http 服务器没有 command）。
    #[test]
    fn mcp_transport_follows_type_then_url() {
        assert_eq!(mcp_transport(&json!({ "command": "x" })), "stdio");
        assert_eq!(mcp_transport(&json!({ "url": "https://example.com/mcp" })), "http");
        // 显式 type 覆盖推断：带 url 但声明 sse 的服务器不该走 http 分支的默认假设
        assert_eq!(mcp_transport(&json!({ "type": "sse", "url": "https://example.com/sse" })), "sse");
    }

    /// 命令名被整体加引号会让 `cmd /C "node" "x.mjs"` 直接语法错误——这是探活
    /// 对所有 stdio 服务器恒定失败的真因；含空格的可执行路径仍要能带起来。
    #[cfg(target_os = "windows")]
    #[test]
    fn cmd_program_quoting_keeps_spaced_paths_working() {
        let mut plain = Command::new("cmd");
        push_cmd_program(&mut plain, "node").unwrap();
        let rendered = format!("{:?}", plain);
        assert!(rendered.contains("node"), "命令名应原样进入命令行：{rendered}");
        assert!(!rendered.contains("\"node\""), "命令名不得加引号：{rendered}");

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
            assert!(push_cmd_program(&mut cmd, hostile).is_err(), "应拒绝：{hostile}");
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
        let Some((dir, file)) = write_fake_mcp_server("ok", script) else { return };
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

    /// 服务器在响应前退出时，失败详情必须带上它自己的 stderr。
    ///
    /// 用户能自查的只有这条信息（obsidian 报「vault 被占用」就是这种形态）；
    /// 旧实现把 stderr 直接丢进 null，界面上只剩一句「连接超时」，与实际原因无关。
    #[test]
    fn stdio_probe_reports_server_stderr_on_early_exit() {
        let script = "process.stderr.write('vault is locked by another process\\n'); process.exit(1);\n";
        let Some((dir, file)) = write_fake_mcp_server("fail", script) else { return };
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
}
