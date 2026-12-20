//! Dynamic Workflow MVP：版本化定义、持久化 DAG 运行和独立 OMP actor。
//!
//! 这一层刻意不依赖前端：定义可以来自项目 `.omp/workflows` 或用户
//! `~/.omp/agent/workflows`，运行状态和事件则落在应用数据目录，便于崩溃后恢复。
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::agent::{
    self, send_agent_line, start_agent_process, stop_agent_process, AgentObservers, AgentRegistry,
    AgentStartOptions, WORKFLOW_ACTOR_PREFIX,
};
use crate::capabilities::resolve_subagent;
use crate::file_storage::atomic_write;
use crate::lock_util::lock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, Manager};

pub const WORKFLOW_SCHEMA_VERSION: u64 = 1;
const MAX_CONCURRENT_ACTORS: usize = 4;
const ACTOR_POLL: Duration = Duration::from_millis(200);
const ACTOR_READY_TIMEOUT: Duration = Duration::from_secs(90);
const ACTOR_TURN_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const DEFAULT_MAX_REPAIRS: u32 = 1;
/// 单份 journal 上限；超过后只保留一份轮转文件。
const MAX_JOURNAL_BYTES: u64 = 4 * 1024 * 1024;

static RUN_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static ACTIVE_ACTOR_COUNT: AtomicUsize = AtomicUsize::new(0);

struct ActorSlot;

impl Drop for ActorSlot {
    fn drop(&mut self) {
        ACTIVE_ACTOR_COUNT.fetch_sub(1, Ordering::SeqCst);
    }
}

fn try_acquire_actor_slot() -> Option<ActorSlot> {
    let mut current = ACTIVE_ACTOR_COUNT.load(Ordering::SeqCst);
    loop {
        if current >= MAX_CONCURRENT_ACTORS {
            return None;
        }
        match ACTIVE_ACTOR_COUNT.compare_exchange(
            current,
            current + 1,
            Ordering::SeqCst,
            Ordering::SeqCst,
        ) {
            Ok(_) => return Some(ActorSlot),
            Err(next) => current = next,
        }
    }
}

/// workflow actor 的默认工具白名单。
///
/// **每个名字都必须能在该会话里注册上**：`--tools` 里出现一个没注册的名字，
/// omp 启动即退（exit 2，`validateToolNames`）。可用性既取决于名字存不存在
/// （内置目录），也取决于本会话挂没挂上（`memory.backend` / `hasUI` 等门控）。
///
/// 实测（omp 18.12.3，`--mode rpc-ui` 逐个试）：可用 read/bash/edit/write/grep/glob/
/// lsp/task/todo/web_search/ask/eval/wait；不可用 python/notebook/browser/computer
/// （名字已从内置目录移除）、memory_edit/recall/reflect/retain（RPC 宿主默认
/// `memory.backend: off`，压根没注册）、checkpoint/rewind/ast_grep/find（本会话未挂）。
///
/// 记忆工具**故意不在**默认名单里：它们由 `memory.backend` 控制，actor 走
/// overlay（见 agent.rs），不在这里硬列——列了就是启动即退。
const WORKFLOW_DEFAULT_TOOLS: &[&str] = &[
    "read",
    "bash",
    "edit",
    "write",
    "grep",
    "glob",
    "lsp",
    "todo",
    "web_search",
    "eval",
    "wait",
];

fn workflow_tool_allowed(tool: &str) -> bool {
    !matches!(
        tool,
        "task"
            | "agent"
            | "subagent"
            | "ask"
            | "createworkflow"
            | "amendworkflow"
            | "saveworkflow"
            | "resumeworkflowrun"
            | "resolveworkflowquestion"
            | "croncreate"
            | "cronupdate"
            | "crondelete"
    )
}

fn sanitize_workflow_tools(
    profile_tools: &[String],
    excluded_tools: &[String],
) -> Result<Vec<String>, String> {
    let source: Vec<String> =
        if profile_tools.is_empty() || profile_tools.iter().any(|tool| tool.trim() == "*") {
            WORKFLOW_DEFAULT_TOOLS
                .iter()
                .map(|tool| (*tool).to_string())
                .collect()
        } else {
            profile_tools.to_vec()
        };
    let excluded: Vec<String> = excluded_tools
        .iter()
        .map(|tool| tool.trim().to_lowercase())
        .filter(|tool| !tool.is_empty())
        .collect();
    let mut allowed = Vec::new();
    for tool in source {
        let normalized = tool.trim().to_lowercase();
        if normalized.is_empty() || excluded.iter().any(|item| item == &normalized) {
            continue;
        }
        if !normalized
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | ':'))
        {
            return Err(format!("workflow agent 工具名无效：{tool}"));
        }
        if workflow_tool_allowed(&normalized) && !allowed.contains(&normalized) {
            allowed.push(normalized);
        }
    }
    if allowed.is_empty() {
        return Err("workflow agent 工具白名单为空".into());
    }
    allowed.sort();
    Ok(allowed)
}

fn resolve_workflow_agent_policy(
    workspace: &Path,
    step: &WorkflowStep,
    runtime: &WorkflowRuntimeOptions,
) -> Result<WorkflowAgentPolicy, String> {
    let profile = match step
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        Some(name) => Some(resolve_subagent(workspace, name)?),
        None => None,
    };
    let allowed_tools = sanitize_workflow_tools(
        profile
            .as_ref()
            .map(|entry| entry.tools.as_slice())
            .unwrap_or(&[]),
        &runtime.excluded_tools,
    )?;
    let mut prompts = Vec::new();
    if let Some(profile) = &profile {
        if !profile.system_prompt.trim().is_empty() {
            prompts.push(profile.system_prompt.trim().to_string());
        }
    }
    if let Some(prompt) = runtime
        .append_system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
    {
        prompts.push(prompt.to_string());
    }
    Ok(WorkflowAgentPolicy {
        allowed_tools,
        system_prompt: prompts.join("\n\n"),
        model: step
            .model
            .clone()
            .or_else(|| profile.as_ref().and_then(|entry| entry.model.clone())),
        thinking: step.thinking.clone().or_else(|| {
            profile
                .as_ref()
                .and_then(|entry| entry.thinking_level.clone())
        }),
    })
}

fn initial_generation() -> u64 {
    1
}

fn default_parameters() -> Value {
    json!({})
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinition {
    #[serde(default)]
    pub id: Option<String>,
    pub schema_version: u64,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_parameters")]
    pub parameters: Value,
    pub steps: Vec<WorkflowStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStep {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, rename = "dependsOn")]
    pub depends_on: Vec<String>,
    pub kind: String,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default, rename = "outputSchema")]
    pub output_schema: Option<Value>,
    #[serde(default, rename = "maxRepairs")]
    pub max_repairs: Option<u32>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default, rename = "artifactName")]
    pub artifact_name: Option<String>,
    #[serde(default, rename = "artifactType")]
    pub artifact_type: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRuntimeOptions {
    #[serde(default, skip_serializing)]
    pub proxy: Option<String>,
    #[serde(default)]
    pub excluded_tools: Vec<String>,
    #[serde(default)]
    pub append_system_prompt: Option<String>,
}

#[derive(Debug, Clone)]
struct WorkflowAgentPolicy {
    allowed_tools: Vec<String>,
    system_prompt: String,
    model: Option<String>,
    thinking: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWorkflow {
    pub id: String,
    pub scope: String,
    pub source: String,
    pub name: String,
    pub description: String,
    pub path: String,
    pub readable: bool,
    pub definition: WorkflowDefinition,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepSnapshot {
    pub id: String,
    pub kind: String,
    pub status: String,
    #[serde(default, rename = "dependsOn")]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub actor_id: Option<String>,
    #[serde(default)]
    pub output: Option<Value>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default)]
    pub artifact_path: Option<String>,
    #[serde(default)]
    pub report: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactSnapshot {
    pub step_id: String,
    pub name: String,
    pub artifact_type: String,
    pub path: String,
    #[serde(rename = "contentHash")]
    pub content_hash: String,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunSnapshot {
    pub schema_version: u64,
    pub run_id: String,
    pub definition_id: String,
    pub cwd: String,
    pub status: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub sequence: u64,
    #[serde(default = "initial_generation")]
    pub generation: u64,
    #[serde(default)]
    pub resumed_from: Option<String>,
    pub definition: WorkflowDefinition,
    pub args: Value,
    #[serde(default)]
    pub runtime_options: WorkflowRuntimeOptions,
    pub steps: Vec<StepSnapshot>,
    pub artifacts: Vec<ArtifactSnapshot>,
    pub reports: Vec<Value>,
    pub questions: Vec<Value>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowEvent {
    pub run_id: String,
    pub step_id: Option<String>,
    pub actor_id: Option<String>,
    #[serde(rename = "type")]
    pub event_type: String,
    pub sequence: u64,
    pub time: u64,
    pub data: Value,
}

#[derive(Clone, Default)]
pub struct WorkflowRuntime {
    active: Arc<Mutex<HashMap<String, Arc<RunControl>>>>,
}

#[derive(Default)]
pub struct RunControl {
    cancelled: AtomicBool,
    actors: Mutex<HashSet<String>>,
}

impl WorkflowRuntime {
    fn insert_if_absent(&self, run_id: &str) -> Option<Arc<RunControl>> {
        let mut active = lock(&self.active);
        if active.contains_key(run_id) {
            return None;
        }
        let control = Arc::new(RunControl::default());
        active.insert(run_id.to_string(), Arc::clone(&control));
        Some(control)
    }

    fn get(&self, run_id: &str) -> Option<Arc<RunControl>> {
        lock(&self.active).get(run_id).cloned()
    }

    fn active_ids(&self) -> Vec<String> {
        lock(&self.active).keys().cloned().collect()
    }

    fn remove(&self, run_id: &str) {
        lock(&self.active).remove(run_id);
    }
}

impl RunControl {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn add_actor(&self, actor_id: &str) {
        lock(&self.actors).insert(actor_id.to_string());
    }

    fn remove_actor(&self, actor_id: &str) {
        lock(&self.actors).remove(actor_id);
    }

    fn actor_ids(&self) -> Vec<String> {
        lock(&self.actors).iter().cloned().collect()
    }
}

#[derive(Debug, Clone)]
enum ActorEvent {
    Frame(String),
    Exit(Option<i32>),
}

#[derive(Debug)]
struct ActorResult {
    step_id: String,
    actor_id: String,
    output: Result<Value, String>,
    text: Option<String>,
    attempts: u32,
}

struct ActorProcessGuard<'a> {
    registry: &'a AgentRegistry,
    actor_id: String,
    armed: bool,
}

impl<'a> ActorProcessGuard<'a> {
    fn new(registry: &'a AgentRegistry, actor_id: &str) -> Self {
        Self {
            registry,
            actor_id: actor_id.to_string(),
            armed: true,
        }
    }

    fn stop(&mut self) {
        if self.armed {
            stop_agent_process(self.registry, &self.actor_id);
            self.armed = false;
        }
    }
}

impl Drop for ActorProcessGuard<'_> {
    fn drop(&mut self) {
        self.stop();
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn workflow_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("workflows"))
        .map_err(|error| format!("获取应用数据目录失败：{error}"))
}

pub fn initialize(app: &AppHandle) -> Result<(), String> {
    let root = workflow_root(app)?;
    let runs = root.join("runs");
    fs::create_dir_all(&runs).map_err(|error| format!("创建工作流运行目录失败：{error}"))?;
    let Ok(entries) = fs::read_dir(runs) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let run_id = entry.file_name().to_string_lossy().to_string();
        let Ok(mut snapshot) = read_snapshot(app, &run_id) else {
            continue;
        };
        if !matches!(snapshot.status.as_str(), "pending" | "running") {
            continue;
        }
        for step in &mut snapshot.steps {
            if matches!(step.status.as_str(), "pending" | "running") {
                step.status = "interrupted".into();
                step.error = Some("应用上次退出时中断".into());
            }
        }
        snapshot.status = "interrupted".into();
        snapshot.error = Some("应用上次退出时中断".into());
        if let Err(error) = append_event(
            app,
            &mut snapshot,
            "run_interrupted",
            None,
            None,
            json!({"reason": "app_restart"}),
        ) {
            log::error!("恢复中断工作流 {run_id} 失败：{error}");
            crate::telemetry::record_internal_error_here!(
                crate::telemetry::ErrorCode::Unclassified,
                crate::telemetry::ErrorScope::App,
                crate::telemetry::ErrorStage::Startup,
                Some("workflow_recover"),
                Some("io"),
                Some(false)
            );
        }
    }
    Ok(())
}

fn wait_for_runtime_shutdown(runtime: &WorkflowRuntime, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if runtime.active_ids().is_empty() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

pub fn interrupt_all(app: &AppHandle, runtime: &WorkflowRuntime) {
    let run_ids = runtime.active_ids();
    for run_id in &run_ids {
        if let Some(control) = runtime.get(run_id) {
            control.cancel();
        }
        let registry = app.state::<AgentRegistry>();
        agent::stop_workflow_actors_for_run(registry.inner(), run_id);
    }
    if !wait_for_runtime_shutdown(runtime, Duration::from_secs(2)) {
        log::warn!("退出时有 Workflow 未在 2 秒内落终态，将由下次启动统一标记 interrupted");
    }
}

fn user_home() -> Result<PathBuf, String> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| "无法定位用户主目录".to_string())
}

fn validate_workspace(cwd: &str) -> Result<PathBuf, String> {
    let path = Path::new(cwd.trim());
    if !path.is_absolute() {
        return Err("工作区必须是绝对路径".to_string());
    }
    if !path.is_dir() {
        return Err(format!("工作区目录不存在或不可访问：{cwd}"));
    }
    path.canonicalize()
        .map_err(|error| format!("解析工作区失败：{error}"))
}

fn safe_id(value: &str, label: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.len() > 128 {
        return Err(format!("{label} 长度必须为 1-128 个字符"));
    }
    if !value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err(format!("{label} 只能包含 ASCII 字母、数字、-、_、."));
    }
    if value == "." || value == ".." {
        return Err(format!("{label} 不能是 . 或 .."));
    }
    Ok(value.to_string())
}

fn safe_filename(value: &str, label: &str) -> Result<String, String> {
    let value = safe_id(value, label)?;
    Ok(format!("{value}.json"))
}

/// symlink 与目录联接（mount point）在 Windows 上都判成 symlink；云同步盘的占位目录
/// 虽然也带 reparse 属性，但不是链接，不在此列。
fn path_is_link_like(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false)
}

fn ensure_no_follow_root(base: &Path, components: &[&str]) -> Result<PathBuf, String> {
    let base = base
        .canonicalize()
        .map_err(|error| format!("无法解析根目录 {}：{error}", base.display()))?;
    let mut current = base.clone();
    for component in components {
        current.push(component);
        if path_is_link_like(&current) {
            return Err(format!(
                "工作流目录不允许 symlink/junction：{}",
                current.display()
            ));
        }
        if !current.exists() {
            fs::create_dir(&current)
                .map_err(|error| format!("创建工作流目录失败 {}：{error}", current.display()))?;
        }
        if path_is_link_like(&current) {
            return Err(format!(
                "工作流目录不允许 symlink/junction：{}",
                current.display()
            ));
        }
    }
    let canonical_root = current
        .canonicalize()
        .map_err(|error| format!("无法解析工作流目录：{error}"))?;
    if !canonical_root.starts_with(&base) {
        return Err("工作流目录越过根目录边界".into());
    }
    Ok(canonical_root)
}

fn ensure_project_workflow_root(workspace: &Path) -> Result<PathBuf, String> {
    ensure_no_follow_root(workspace, &[".omp", "workflows"])
}

/// `~/.omp` 本身允许是目录联接：设置页「迁移配置目录」就是用 junction 把它挂到
/// 别的盘（见 `omp_config_dir.rs`）。联接之后的真实目录仍逐层拒绝 symlink/junction。
fn ensure_user_workflow_root() -> Result<PathBuf, String> {
    user_workflow_root_in(&user_home()?)
}

/// 纯函数形态：便于单测直接喂临时目录，不用改进程级环境变量（影响并行测试的其他线程）。
fn user_workflow_root_in(home: &Path) -> Result<PathBuf, String> {
    let omp = home.join(".omp");
    // 目录已存在时 AlreadyExists 无害；其余创建失败交给随后的解析报错
    fs::create_dir(&omp).ok();
    ensure_no_follow_root(&omp, &["agent", "workflows"])
}

fn ensure_contained(root: &Path, candidate: &Path) -> Result<(), String> {
    let root = root
        .canonicalize()
        .map_err(|error| format!("无法解析目录 {}：{error}", root.display()))?;
    let parent = candidate
        .parent()
        .ok_or_else(|| "目标路径缺少父目录".to_string())?
        .canonicalize()
        .map_err(|error| format!("无法解析目标父目录：{error}"))?;
    if !parent.starts_with(&root) {
        return Err("目标路径越过工作流目录边界".to_string());
    }
    if candidate.exists() {
        let real = candidate
            .canonicalize()
            .map_err(|error| format!("无法解析目标文件：{error}"))?;
        if !real.starts_with(&root) {
            return Err("目标文件越过工作流目录边界".to_string());
        }
    }
    Ok(())
}

fn slug_id(value: &str) -> String {
    let mut slug = String::new();
    let mut pending_separator = false;
    for ch in value.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            if pending_separator && !slug.is_empty() {
                slug.push('-');
            }
            pending_separator = false;
            slug.push(ch.to_ascii_lowercase());
        } else {
            pending_separator = true;
        }
    }
    if slug.is_empty() {
        format!("workflow-{}", fnv1a_hex(value.as_bytes()))
    } else {
        slug
    }
}

fn effective_definition_id(definition: &WorkflowDefinition) -> Result<String, String> {
    let generated = slug_id(&definition.name);
    safe_id(
        definition
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(generated.as_str()),
        "id",
    )
}

fn parse_definition(value: Value) -> Result<WorkflowDefinition, String> {
    let definition: WorkflowDefinition =
        serde_json::from_value(value).map_err(|error| format!("工作流定义格式错误：{error}"))?;
    validate_definition(&definition)?;
    Ok(definition)
}

fn validate_definition(definition: &WorkflowDefinition) -> Result<(), String> {
    if definition.schema_version != WORKFLOW_SCHEMA_VERSION {
        return Err(format!(
            "不支持的工作流 schemaVersion：{}（当前支持 {WORKFLOW_SCHEMA_VERSION}）",
            definition.schema_version
        ));
    }
    if definition.name.trim().is_empty() || definition.name.len() > 256 {
        return Err("工作流 name 不能为空且不能超过 256 个字符".to_string());
    }
    let id = effective_definition_id(definition)?;
    if id.is_empty() {
        return Err("工作流 id 不能为空".to_string());
    }
    if !definition.parameters.is_object() {
        return Err("工作流 parameters 必须是对象".to_string());
    }
    if let Some(params) = definition.parameters.as_object() {
        for (name, schema) in params {
            safe_id(name, "参数名")?;
            let schema = schema
                .as_object()
                .ok_or_else(|| format!("参数 {name} 的定义必须是对象"))?;
            let kind = schema
                .get("type")
                .and_then(Value::as_str)
                .ok_or_else(|| format!("参数 {name} 缺少 type"))?;
            if !matches!(
                kind,
                "string" | "number" | "integer" | "boolean" | "object" | "array" | "json"
            ) {
                return Err(format!("参数 {name} 的 type={kind} 不受支持"));
            }
            if let Some(default) = schema.get("default") {
                if !value_matches_type(default, kind) {
                    return Err(format!("参数 {name} 的 default 类型错误"));
                }
            }
        }
    }
    if definition.steps.is_empty() {
        return Err("工作流至少需要一个 step".to_string());
    }
    let mut ids = HashSet::new();
    for step in &definition.steps {
        safe_id(&step.id, "step id")?;
        if !ids.insert(step.id.clone()) {
            return Err(format!("重复的 step id：{}", step.id));
        }
        match step.kind.as_str() {
            "agent" | "report" | "artifact" | "join" => {}
            other => return Err(format!("step {} 的 kind={other} 不受支持", step.id)),
        }
        if step.kind == "agent"
            && step
                .prompt
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
        {
            return Err(format!("agent step {} 缺少 prompt", step.id));
        }
        if step.kind == "artifact" && step.content.is_none() && step.depends_on.is_empty() {
            return Err(format!("artifact step {} 缺少 content 或依赖", step.id));
        }
        if let Some(name) = &step.artifact_name {
            safe_filename(name.trim().trim_end_matches(".json"), "artifactName")?;
        }
        if step.max_repairs.unwrap_or(DEFAULT_MAX_REPAIRS) > 8 {
            return Err(format!("step {} 的 maxRepairs 不能超过 8", step.id));
        }
        if let Some(schema) = &step.output_schema {
            validate_schema_shape(schema)?;
        }
    }
    for step in &definition.steps {
        for dependency in &step.depends_on {
            safe_id(dependency, "dependsOn")?;
            if !ids.contains(dependency) {
                return Err(format!("step {} 依赖不存在的 step：{dependency}", step.id));
            }
            if dependency == &step.id {
                return Err(format!("step {} 不能依赖自身", step.id));
            }
        }
    }
    topological_order(definition)?;
    Ok(())
}

fn topological_order(definition: &WorkflowDefinition) -> Result<Vec<String>, String> {
    let mut indegree: HashMap<&str, usize> = definition
        .steps
        .iter()
        .map(|step| (step.id.as_str(), step.depends_on.len()))
        .collect();
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for step in &definition.steps {
        for dependency in &step.depends_on {
            children
                .entry(dependency.as_str())
                .or_default()
                .push(step.id.as_str());
        }
    }
    let mut queue: VecDeque<&str> = definition
        .steps
        .iter()
        .filter(|step| indegree[step.id.as_str()] == 0)
        .map(|step| step.id.as_str())
        .collect();
    let mut order = Vec::with_capacity(definition.steps.len());
    while let Some(id) = queue.pop_front() {
        order.push(id.to_string());
        if let Some(next) = children.get(id) {
            for child in next {
                let value = indegree.get_mut(child).expect("拓扑节点存在");
                *value -= 1;
                if *value == 0 {
                    queue.push_back(child);
                }
            }
        }
    }
    if order.len() != definition.steps.len() {
        return Err("工作流 step 依赖存在环".to_string());
    }
    Ok(order)
}

fn validate_schema_shape(schema: &Value) -> Result<(), String> {
    let object = schema
        .as_object()
        .ok_or_else(|| "outputSchema 必须是对象".to_string())?;
    if let Some(kind) = object.get("type") {
        let valid = match kind {
            Value::String(value) => matches!(
                value.as_str(),
                "object" | "array" | "string" | "number" | "integer" | "boolean" | "null"
            ),
            Value::Array(values) => values.iter().all(|value| {
                value.as_str().is_some_and(|kind| {
                    matches!(
                        kind,
                        "object" | "array" | "string" | "number" | "integer" | "boolean" | "null"
                    )
                })
            }),
            _ => false,
        };
        if !valid {
            return Err("outputSchema.type 不受支持".to_string());
        }
        let includes_object = match kind {
            Value::String(value) => value.as_str() == "object",
            Value::Array(values) => values
                .iter()
                .any(|value| value.as_str().is_some_and(|kind| kind == "object")),
            _ => false,
        };
        if includes_object && object.get("additionalProperties") != Some(&Value::Bool(false)) {
            return Err("object outputSchema 必须显式设置 additionalProperties=false".to_string());
        }
    }
    if let Some(properties) = object.get("properties") {
        let properties = properties
            .as_object()
            .ok_or_else(|| "outputSchema.properties 必须是对象".to_string())?;
        for schema in properties.values() {
            validate_schema_shape(schema)?;
        }
    }
    if let Some(required_value) = object.get("required") {
        let required = required_value
            .as_array()
            .ok_or_else(|| "outputSchema.required 必须是数组".to_string())?;
        let properties = object.get("properties").and_then(Value::as_object);
        for key in required {
            let Some(key) = key.as_str() else {
                return Err("outputSchema.required 只能包含字符串".to_string());
            };
            if !properties.is_some_and(|items| items.contains_key(key)) {
                return Err(format!(
                    "outputSchema.required 字段 {key} 未在 properties 中定义"
                ));
            }
        }
    }
    if let Some(items) = object.get("items") {
        validate_schema_shape(items)?;
    }
    if let Some(additional) = object.get("additionalProperties") {
        if !additional.is_boolean() {
            return Err("outputSchema.additionalProperties 必须是布尔值".to_string());
        }
    }
    Ok(())
}

fn validate_value_against_schema(value: &Value, schema: &Value, path: &str) -> Result<(), String> {
    let object = schema
        .as_object()
        .ok_or_else(|| format!("{path} 的 schema 不是对象"))?;
    if let Some(expected) = object.get("const") {
        if value != expected {
            return Err(format!("{path} 不符合 const"));
        }
    }
    if let Some(enum_values) = object.get("enum").and_then(Value::as_array) {
        if !enum_values.iter().any(|candidate| candidate == value) {
            return Err(format!("{path} 不在 enum 中"));
        }
    }
    if let Some(kind) = object.get("type") {
        let matches = match kind {
            Value::String(name) => value_matches_type(value, name),
            Value::Array(names) => names.iter().any(|name| {
                name.as_str()
                    .is_some_and(|name| value_matches_type(value, name))
            }),
            _ => false,
        };
        if !matches {
            return Err(format!("{path} 类型不符合 outputSchema"));
        }
    }
    match value {
        Value::Object(map) => {
            let properties = object.get("properties").and_then(Value::as_object);
            if let Some(required) = object.get("required").and_then(Value::as_array) {
                for key in required {
                    let key = key.as_str().unwrap_or_default();
                    if !map.contains_key(key) {
                        return Err(format!("{path}.{key} 缺少必填字段"));
                    }
                }
            }
            for (key, child) in map {
                if let Some(child_schema) = properties.and_then(|items| items.get(key)) {
                    validate_value_against_schema(child, child_schema, &format!("{path}.{key}"))?;
                } else if object.get("additionalProperties") == Some(&Value::Bool(false)) {
                    return Err(format!("{path}.{key} 不允许的额外字段"));
                }
            }
        }
        Value::Array(items) => {
            if let Some(items_schema) = object.get("items") {
                for (index, item) in items.iter().enumerate() {
                    validate_value_against_schema(item, items_schema, &format!("{path}[{index}]"))?;
                }
            }
        }
        Value::String(text) => {
            let length = text.chars().count() as i64;
            if let Some(minimum) = object.get("minLength").and_then(Value::as_i64) {
                if length < minimum {
                    return Err(format!("{path} 小于 minLength"));
                }
            }
            if let Some(maximum) = object.get("maxLength").and_then(Value::as_i64) {
                if length > maximum {
                    return Err(format!("{path} 大于 maxLength"));
                }
            }
        }
        Value::Number(number) => {
            let number_value = number.as_f64().unwrap_or(f64::NAN);
            if let Some(minimum) = object.get("minimum").and_then(Value::as_f64) {
                if number_value < minimum {
                    return Err(format!("{path} 小于 minimum"));
                }
            }
            if let Some(maximum) = object.get("maximum").and_then(Value::as_f64) {
                if number_value > maximum {
                    return Err(format!("{path} 大于 maximum"));
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn value_matches_type(value: &Value, kind: &str) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number() && value.as_f64().is_some_and(|number| number.is_finite()),
        "integer" => value.as_number().is_some_and(|number| {
            number.is_i64() || number.is_u64() || number.as_f64().is_some_and(|n| n.fract() == 0.0)
        }),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "json" => true,
        _ => false,
    }
}

fn extract_json(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return Some(value);
    }
    let mut cursor = 0usize;
    while let Some(start) = trimmed[cursor..].find("```") {
        let start = cursor + start + 3;
        let after_fence = &trimmed[start..];
        let body_start = after_fence
            .find('\n')
            .map(|index| start + index + 1)
            .unwrap_or(start);
        let end = trimmed[body_start..]
            .find("```")
            .map(|index| body_start + index);
        if let Some(end) = end {
            if let Ok(value) = serde_json::from_str::<Value>(trimmed[body_start..end].trim()) {
                return Some(value);
            }
        }
        cursor = start;
    }
    None
}

fn interpolate_prompt(prompt: &str, args: &Value, outputs: &HashMap<String, Value>) -> String {
    let mut result = prompt.to_string();
    if let Some(map) = args.as_object() {
        for (key, value) in map {
            let token = format!("{{{{param.{key}}}}}");
            let replacement = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            result = result.replace(&token, &replacement);
            result = result.replace(&format!("{{{{{key}}}}}"), &replacement);
        }
    }
    for (step_id, value) in outputs {
        let token = format!("{{{{steps.{step_id}}}}}");
        let replacement = match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        result = result.replace(&token, &replacement);
    }
    result
}

fn dependency_outputs(
    definition: &WorkflowDefinition,
    snapshot: &WorkflowRunSnapshot,
    step: &WorkflowStep,
) -> HashMap<String, Value> {
    let mut outputs = HashMap::new();
    for dependency in &step.depends_on {
        if let Some(state) = snapshot
            .steps
            .iter()
            .find(|candidate| &candidate.id == dependency)
        {
            if let Some(output) = &state.output {
                outputs.insert(dependency.clone(), output.clone());
            }
        }
    }
    let _ = definition;
    outputs
}

/// 按 `depends_on` 的声明顺序取第一个可用输出。
///
/// `outputs` 是 HashMap，直接 `values().next()` 拿到的依赖是不确定的
/// （同样定义的两次运行可能产出不同文件内容），必须回到声明顺序。
fn first_declared_dependency_output<'a>(
    _definition: &WorkflowDefinition,
    outputs: &'a HashMap<String, Value>,
    step: &WorkflowStep,
) -> Option<&'a Value> {
    step.depends_on
        .iter()
        .find_map(|dependency| outputs.get(dependency))
}

fn aggregate_report(outputs: &HashMap<String, Value>, step: &WorkflowStep) -> Value {
    let mut dependencies = Map::new();
    for (id, output) in outputs {
        dependencies.insert(id.clone(), output.clone());
    }
    let mut report = Map::new();
    report.insert("stepId".into(), Value::String(step.id.clone()));
    report.insert("dependencies".into(), Value::Object(dependencies));
    if let Some(content) = &step.content {
        report.insert("content".into(), Value::String(content.clone()));
    }
    Value::Object(report)
}

fn run_dir(app: &AppHandle, run_id: &str) -> Result<PathBuf, String> {
    safe_id(run_id, "runId")?;
    Ok(workflow_root(app)?.join("runs").join(run_id))
}

fn snapshot_path(app: &AppHandle, run_id: &str) -> Result<PathBuf, String> {
    Ok(run_dir(app, run_id)?.join("snapshot.json"))
}

fn journal_path(app: &AppHandle, run_id: &str) -> Result<PathBuf, String> {
    Ok(run_dir(app, run_id)?.join("journal.jsonl"))
}

fn make_run_id() -> String {
    let sequence = RUN_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("run-{}-{}-{}", now_ms(), std::process::id(), sequence)
}

fn persist_snapshot(app: &AppHandle, snapshot: &WorkflowRunSnapshot) -> Result<(), String> {
    let path = snapshot_path(app, &snapshot.run_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建运行目录失败：{error}"))?;
    }
    let bytes = serde_json::to_vec_pretty(snapshot)
        .map_err(|error| format!("序列化运行快照失败：{error}"))?;
    atomic_write(&path, &bytes)
}

/// journal 超限时把旧内容移为唯一一份轮转文件，新事件写入空 journal。
fn rotate_journal(path: &Path, length: u64) -> Result<(), String> {
    if length <= MAX_JOURNAL_BYTES {
        return Ok(());
    }
    let rotated = path.with_extension("1.jsonl");
    let backup = path.with_extension("1.jsonl.bak");
    // Windows rename 不覆盖目标：先移走旧轮转，再移动当前 journal。
    // 中途失败时恢复旧轮转，避免删除旧文件后留下无法回退的数据丢失窗口。
    if rotated.exists() {
        if backup.exists() {
            fs::remove_file(&backup).map_err(|error| format!("清理旧日志备份失败：{error}"))?;
        }
        fs::rename(&rotated, &backup).map_err(|error| format!("暂存旧轮转日志失败：{error}"))?;
    } else if backup.exists() && !path.exists() {
        fs::rename(&backup, &rotated).map_err(|error| format!("恢复旧轮转日志失败：{error}"))?;
    }
    if let Err(error) = fs::rename(path, &rotated) {
        if backup.exists() && !rotated.exists() {
            let _ = fs::rename(&backup, &rotated);
        }
        return Err(format!("轮转运行日志失败：{error}"));
    }
    if backup.exists() {
        fs::remove_file(&backup).map_err(|error| format!("清理旧日志备份失败：{error}"))?;
    }
    log::warn!(
        "运行日志超过 {MAX_JOURNAL_BYTES} 字节，已轮转为 {}",
        rotated.display()
    );
    Ok(())
}

fn append_event(
    app: &AppHandle,
    snapshot: &mut WorkflowRunSnapshot,
    event_type: &str,
    step_id: Option<&str>,
    actor_id: Option<&str>,
    data: Value,
) -> Result<WorkflowEvent, String> {
    snapshot.sequence = snapshot.sequence.saturating_add(1);
    snapshot.updated_at = now_ms();
    let event = WorkflowEvent {
        run_id: snapshot.run_id.clone(),
        step_id: step_id.map(str::to_string),
        actor_id: actor_id.map(str::to_string),
        event_type: event_type.to_string(),
        sequence: snapshot.sequence,
        time: snapshot.updated_at,
        data,
    };
    let path = journal_path(app, &snapshot.run_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建运行日志目录失败：{error}"))?;
    }
    let length = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
    rotate_journal(&path, length)?;
    let remaining_length = if length > MAX_JOURNAL_BYTES {
        0
    } else {
        length
    };
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(&path)
        .map_err(|error| format!("打开运行日志失败：{error}"))?;
    if remaining_length > 0 {
        file.seek(SeekFrom::End(-1))
            .map_err(|error| format!("定位运行日志尾失败：{error}"))?;
        let mut last = [0u8; 1];
        file.read_exact(&mut last)
            .map_err(|error| format!("读取运行日志尾失败：{error}"))?;
        if last[0] != b'\n' {
            file.set_len(remaining_length - 1)
                .map_err(|error| format!("截断不完整运行日志失败：{error}"))?;
        }
    }
    let line =
        serde_json::to_string(&event).map_err(|error| format!("序列化运行事件失败：{error}"))?;
    file.write_all(line.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("写入运行日志失败：{error}"))?;
    // journal 是 durable truth：先落盘再替换快照。快照失败时事件仍在日志中，
    // 不会把 sequence 推进成只在内存存在的假状态。
    persist_snapshot(app, snapshot)?;
    let _ = app.emit_to("main", "workflow-event", &event);
    Ok(event)
}

fn read_snapshot(app: &AppHandle, run_id: &str) -> Result<WorkflowRunSnapshot, String> {
    let path = snapshot_path(app, run_id)?;
    let bytes = fs::read(&path).map_err(|error| format!("读取运行快照失败：{error}"))?;
    let snapshot: WorkflowRunSnapshot =
        serde_json::from_slice(&bytes).map_err(|error| format!("解析运行快照失败：{error}"))?;
    if snapshot.run_id != run_id {
        return Err("运行快照 runId 与目录不一致".into());
    }
    if snapshot.schema_version != WORKFLOW_SCHEMA_VERSION {
        return Err(format!(
            "运行快照 schemaVersion 不受支持：{}",
            snapshot.schema_version
        ));
    }
    validate_workspace(&snapshot.cwd)?;
    validate_definition(&snapshot.definition)?;
    Ok(snapshot)
}

fn read_owned_snapshot(
    app: &AppHandle,
    cwd: &str,
    run_id: &str,
) -> Result<WorkflowRunSnapshot, String> {
    let workspace = validate_workspace(cwd)?;
    let snapshot = read_snapshot(app, run_id)?;
    let run_workspace = validate_workspace(&snapshot.cwd)?;
    if run_workspace != workspace {
        return Err("运行不属于当前工作区".into());
    }
    Ok(snapshot)
}

fn definition_from_path(path: &Path) -> Result<SavedWorkflow, String> {
    let id = path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "工作流文件名不是 UTF-8".to_string())?;
    let id = safe_id(id, "工作流文件 ID")?;
    let bytes = fs::read(path).map_err(|error| format!("读取工作流定义失败：{error}"))?;
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|error| format!("解析工作流定义失败：{error}"))?;
    let mut definition = parse_definition(value)?;
    if let Some(embedded_id) = definition.id.as_deref() {
        if embedded_id != id {
            return Err(format!(
                "工作流文件 {id}.json 的内容 id={embedded_id} 与文件名不一致"
            ));
        }
    }
    definition.id = Some(id.clone());
    let scope = if path.to_string_lossy().contains(".omp")
        && path.to_string_lossy().contains("workflows")
    {
        "project"
    } else {
        "user"
    };
    Ok(SavedWorkflow {
        name: definition.name.clone(),
        description: definition.description.clone(),
        source: scope.to_string(),
        id,
        scope: scope.to_string(),
        path: crate::omp_config_dir::display_path(path),
        readable: true,
        definition,
        error: None,
    })
}

/// 不可读条目的外壳：`definition` 只是占位（越界的内容按规则不能读），列表靠它的 name 排序。
fn unreadable_saved(path: &Path, scope: &str, error: String) -> Option<SavedWorkflow> {
    let id = path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| safe_id(value, "工作流文件 ID").is_ok())?
        .to_string();
    Some(SavedWorkflow {
        id: id.clone(),
        scope: scope.to_string(),
        source: scope.to_string(),
        name: id.clone(),
        description: String::new(),
        path: crate::omp_config_dir::display_path(path),
        readable: false,
        definition: WorkflowDefinition {
            id: None,
            schema_version: 1,
            name: id,
            description: String::new(),
            parameters: default_parameters(),
            steps: Vec::new(),
        },
        error: Some(error),
    })
}

fn list_definitions_in(root: &Path, scope: &str) -> Vec<SavedWorkflow> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.path().extension().and_then(|ext| ext.to_str()) == Some("json"))
        .filter_map(|entry| {
            let path = entry.path();
            // 越界的定义（如 `.json` 是指向目录外的链接）不能悄悄消失：列出来并标明原因
            let mut saved = match ensure_contained(root, &path) {
                Ok(()) => definition_from_path(&path).ok()?,
                Err(error) => unreadable_saved(&path, scope, error)?,
            };
            saved.scope = scope.to_string();
            saved.source = scope.to_string();
            Some(saved)
        })
        .collect()
}

fn validate_args(definition: &WorkflowDefinition, args: &Value) -> Result<(), String> {
    if !args.is_object() {
        return Err("工作流参数必须是对象".to_string());
    }
    let supplied = args.as_object().expect("已检查对象");
    let definitions = definition.parameters.as_object().expect("已检查对象");
    for (name, schema) in definitions {
        let required = schema
            .get("required")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !supplied.contains_key(name) && required && schema.get("default").is_none() {
            return Err(format!("缺少工作流参数：{name}"));
        }
    }
    for name in supplied.keys() {
        if !definitions.contains_key(name) {
            return Err(format!("未知工作流参数：{name}"));
        }
    }
    for (name, value) in supplied {
        if let Some(schema) = definitions.get(name) {
            if let Some(kind) = schema.get("type").and_then(Value::as_str) {
                if !value_matches_type(value, kind) {
                    return Err(format!("参数 {name} 类型错误"));
                }
            }
            if let Some(enum_values) = schema.get("enum").and_then(Value::as_array) {
                if !enum_values.iter().any(|candidate| candidate == value) {
                    return Err(format!("参数 {name} 不在 enum 中"));
                }
            }
        }
    }
    Ok(())
}

fn normalize_args(definition: &WorkflowDefinition, args: Value) -> Value {
    let mut value = if args.is_object() { args } else { json!({}) };
    if let (Some(target), Some(parameters)) =
        (value.as_object_mut(), definition.parameters.as_object())
    {
        for (name, schema) in parameters {
            if !target.contains_key(name) {
                if let Some(default) = schema.get("default") {
                    target.insert(name.clone(), default.clone());
                }
            }
        }
    }
    value
}

fn make_initial_snapshot(
    workspace: &Path,
    definition: WorkflowDefinition,
    args: Value,
    runtime_options: WorkflowRuntimeOptions,
) -> Result<WorkflowRunSnapshot, String> {
    let run_id = make_run_id();
    let now = now_ms();
    let steps = definition
        .steps
        .iter()
        .map(|step| StepSnapshot {
            id: step.id.clone(),
            kind: step.kind.clone(),
            status: "pending".into(),
            depends_on: step.depends_on.clone(),
            actor_id: None,
            output: None,
            text: None,
            error: None,
            attempts: 0,
            artifact_path: None,
            report: None,
        })
        .collect();
    Ok(WorkflowRunSnapshot {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        run_id,
        definition_id: effective_definition_id(&definition)?,
        cwd: workspace.to_string_lossy().to_string(),
        status: "pending".into(),
        created_at: now,
        updated_at: now,
        sequence: 0,
        generation: 1,
        resumed_from: None,
        definition,
        args,
        runtime_options,
        steps,
        artifacts: Vec::new(),
        reports: Vec::new(),
        questions: Vec::new(),
        error: None,
    })
}

fn step_by_id<'a>(snapshot: &'a WorkflowRunSnapshot, id: &str) -> Option<&'a StepSnapshot> {
    snapshot.steps.iter().find(|step| step.id == id)
}

fn set_step_status(
    snapshot: &mut WorkflowRunSnapshot,
    id: &str,
    status: &str,
    error: Option<String>,
) {
    if let Some(step) = snapshot.steps.iter_mut().find(|step| step.id == id) {
        step.status = status.to_string();
        step.error = error;
    }
}

fn ready_steps(snapshot: &WorkflowRunSnapshot) -> Vec<String> {
    snapshot
        .steps
        .iter()
        .filter(|step| step.status == "pending")
        .filter(|step| {
            step.depends_on.iter().all(|dependency| {
                step_by_id(snapshot, dependency).is_some_and(|state| state.status == "completed")
            })
        })
        .map(|step| step.id.clone())
        .collect()
}

fn mark_blocked_skipped(snapshot: &mut WorkflowRunSnapshot) {
    let failed: HashSet<String> = snapshot
        .steps
        .iter()
        .filter(|step| step.status == "failed")
        .map(|step| step.id.clone())
        .collect();
    let mut changed = true;
    while changed {
        changed = false;
        let ids: Vec<String> = snapshot
            .steps
            .iter()
            .filter(|step| step.status == "pending")
            .filter(|step| {
                step.depends_on
                    .iter()
                    .any(|dependency| failed.contains(dependency))
            })
            .map(|step| step.id.clone())
            .collect();
        for id in ids {
            set_step_status(&mut *snapshot, &id, "skipped", Some("依赖步骤失败".into()));
            changed = true;
        }
    }
}

fn actor_tab_id(run_id: &str, step_id: &str) -> String {
    format!("{WORKFLOW_ACTOR_PREFIX}{run_id}:{step_id}")
}

fn actor_prompt(step: &WorkflowStep, snapshot: &WorkflowRunSnapshot) -> String {
    let outputs = dependency_outputs(&snapshot.definition, snapshot, step);
    let base = step.prompt.clone().unwrap_or_default();
    let mut prompt = interpolate_prompt(&base, &snapshot.args, &outputs);
    if let Some(agent) = &step.agent {
        prompt = format!("[workflow agent: {agent}]\n{prompt}");
    }
    if let Some(schema) = &step.output_schema {
        prompt.push_str("\n请只返回满足以下 JSON Schema 的 JSON，不要附加解释：\n");
        prompt.push_str(&serde_json::to_string(schema).unwrap_or_else(|_| "{}".into()));
    }
    prompt.push_str(&format!(
        "\n[workflow execution key: {}/g{}/{}]\n",
        snapshot.run_id, snapshot.generation, step.id
    ));
    if snapshot.generation > 1 {
        prompt.push_str(
            "这是用户显式恢复后的新执行代次；上一代次可能已产生副作用，请先检查现有状态，避免重复执行已完成的外部操作。\n",
        );
    }
    prompt
}

fn spawn_actor(
    app: AppHandle,
    control: Arc<RunControl>,
    snapshot: WorkflowRunSnapshot,
    step: WorkflowStep,
) -> Option<mpsc::Receiver<Result<ActorResult, String>>> {
    let slot = try_acquire_actor_slot()?;
    let (sender, receiver) = mpsc::channel();
    let run_id = snapshot.run_id.clone();
    let step_id = step.id.clone();
    let actor_id = actor_tab_id(&run_id, &step_id);
    control.add_actor(&actor_id);
    thread::spawn(move || {
        let _slot = slot;
        let result = run_actor(app, control.clone(), snapshot, step, &actor_id, &sender);
        if let Err(error) = result {
            let _ = sender.send(Err(error));
        }
        control.remove_actor(&actor_id);
    });
    Some(receiver)
}

fn wait_for_actor_ready(
    control: &RunControl,
    registry: &AgentRegistry,
    actor_id: &str,
    receiver: &mpsc::Receiver<ActorEvent>,
) -> Result<(), String> {
    let deadline = Instant::now() + ACTOR_READY_TIMEOUT;
    loop {
        if control.is_cancelled() {
            stop_agent_process(registry, actor_id);
            return Err("工作流已停止".into());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            stop_agent_process(registry, actor_id);
            return Err("actor 等待 OMP ready 超时".into());
        }
        match receiver.recv_timeout(remaining.min(ACTOR_POLL)) {
            Ok(ActorEvent::Frame(line)) => {
                if serde_json::from_str::<Value>(&line)
                    .ok()
                    .and_then(|frame| {
                        frame
                            .get("type")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .as_deref()
                    == Some("ready")
                {
                    return Ok(());
                }
            }
            Ok(ActorEvent::Exit(code)) => {
                stop_agent_process(registry, actor_id);
                return Err(format!("actor 在 ready 前退出：{code:?}"));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                stop_agent_process(registry, actor_id);
                return Err("actor stdout observer 已断开".into());
            }
        }
    }
}

/// 运行时给 actor 会话改名：加 `omp-subagent:` 前缀。
///
/// 改名失败（会话已退出 / 旧版 omp 不支持）不阻断工作流——标记只是「别出现在
/// 列表里」的约定，actor 的产出早已在 journal 里。
fn mark_actor_as_subagent(
    registry: &AgentRegistry,
    actor_id: &str,
    snapshot: &WorkflowRunSnapshot,
    step: &WorkflowStep,
) {
    let name = format!(
        "{}{}/{}-g{}",
        crate::sessions::SUBAGENT_SESSION_PREFIX,
        snapshot.run_id,
        step.id,
        snapshot.generation
    );
    let request = match serde_json::to_string(&json!({
        "id": format!("workflow-name-{actor_id}"),
        "type": "set_session_name",
        "name": name,
    })) {
        Ok(request) => request,
        Err(error) => {
            log::warn!("actor 会话改名请求序列化失败：{error}");
            return;
        }
    };
    if let Err(error) = send_agent_line(registry, actor_id, &request) {
        log::warn!("actor 会话改名失败 tab={actor_id}: {error}");
    }
}

fn run_actor(
    app: AppHandle,
    control: Arc<RunControl>,
    snapshot: WorkflowRunSnapshot,
    step: WorkflowStep,
    actor_id: &str,
    sender: &mpsc::Sender<Result<ActorResult, String>>,
) -> Result<(), String> {
    let (event_sender, event_receiver) = mpsc::channel::<ActorEvent>();
    let observer_sender = event_sender.clone();
    let stdout_observer: agent::AgentLineObserver = Arc::new(move |line| {
        let _ = observer_sender.send(ActorEvent::Frame(line));
    });
    let exit_observer: agent::AgentExitObserver = Arc::new(move |code| {
        let _ = event_sender.send(ActorEvent::Exit(code));
    });
    let registry = app.state::<AgentRegistry>();
    let policy =
        resolve_workflow_agent_policy(Path::new(&snapshot.cwd), &step, &snapshot.runtime_options)?;
    start_agent_process(
        &app,
        registry.inner(),
        AgentStartOptions {
            tab_id: actor_id.to_string(),
            cwd: snapshot.cwd.clone(),
            project_path: None,
            model: policy.model.clone(),
            resume: None,
            thinking: policy.thinking.clone(),
            max_cost: None,
            cli_flags: None,
            // 工作流 actor 不继承项目的附加工作区目录：它的权限模型是
            // 「cwd + 工具白名单」收紧过的，多根会让边界说不清
            extra_dirs: None,
            allowed_tools: Some(policy.allowed_tools.clone()),
            excluded_tools: None,
            append_system_prompt: (!policy.system_prompt.is_empty())
                .then_some(policy.system_prompt.clone()),
            proxy: snapshot.runtime_options.proxy.clone(),
            // 工作流 actor 走自己的策略，不挂会话护栏
            guard_paths: None,
            guard_locale: None,
            // workflow actor 用工具白名单收紧权限，审批档位交给 omp 自己（不下发 flag）
            approval_mode: None,
            agent_model_overrides: None,
            // 工作流 actor 不套用项目的专家团白名单：工作流定义里已写死要派发的
            // 成员名，收紧反而会让本团工作流在项目内跑不起来
            expert_agents: None,
            // 工作流 actor 不是用户会话：不套用桌面端的 MCP 白名单
            // （也不挂审批 overlay，见上一行）
            mcp_allowed: None,
            remote_host_id: None,
            remote_workspace: None,
            remote_force: None,
            cross_session_depth: 0,
            disable_app_control: true,
            telemetry_resumed: false,
        },
        AgentObservers {
            on_stdout: Some(stdout_observer),
            on_exit: Some(exit_observer),
        },
    )?;
    let mut process_guard = ActorProcessGuard::new(registry.inner(), actor_id);
    wait_for_actor_ready(&control, registry.inner(), actor_id, &event_receiver)?;
    // 给 actor 会话打上子智能体标记：会话文件标题以 `omp-subagent:` 开头后，
    // 侧栏 / 手机列表不再显示它（Rust sessions::is_subagent），巡检也会在闲置
    // 一天后回收。actor 本来就不该作为「项目会话」出现在用户面前。
    mark_actor_as_subagent(registry.inner(), actor_id, &snapshot, &step);

    let max_repairs = step.max_repairs.unwrap_or(DEFAULT_MAX_REPAIRS);
    let mut attempts = 0u32;
    let mut last_error = String::new();
    let mut final_value = None;
    let mut final_text = None;
    for attempt in 0..=max_repairs {
        if control.is_cancelled() {
            stop_agent_process(registry.inner(), actor_id);
            return Err("工作流已停止".into());
        }
        attempts = attempt + 1;
        if attempt > 0 {
            while let Ok(event) = event_receiver.try_recv() {
                if let ActorEvent::Exit(code) = event {
                    process_guard.stop();
                    return Err(format!("actor 在 repair 前退出：{code:?}"));
                }
            }
        }
        let prompt_id = format!(
            "workflow-{}-g{}-{}-{}",
            snapshot.run_id, snapshot.generation, step.id, attempt
        );
        let prompt = if attempt == 0 {
            actor_prompt(&step, &snapshot)
        } else {
            format!(
                "上一轮输出不符合要求：{last_error}\n请修复并只返回合法 JSON。\n原始任务：\n{}",
                actor_prompt(&step, &snapshot)
            )
        };
        let request = serde_json::to_string(&json!({
            "id": prompt_id,
            "type": "prompt",
            "message": prompt,
            "streamingBehavior": "followUp"
        }))
        .map_err(|error| format!("序列化 actor prompt 失败：{error}"))?;
        if let Err(error) = send_agent_line(registry.inner(), actor_id, &request) {
            stop_agent_process(registry.inner(), actor_id);
            return Err(error);
        }

        let mut text = String::new();
        let turn_deadline = Instant::now() + ACTOR_TURN_TIMEOUT;
        loop {
            if control.is_cancelled() {
                stop_agent_process(registry.inner(), actor_id);
                return Err("工作流已停止".into());
            }
            if Instant::now() >= turn_deadline {
                stop_agent_process(registry.inner(), actor_id);
                return Err("actor turn 超时".into());
            }
            match event_receiver.recv_timeout(ACTOR_POLL) {
                Ok(ActorEvent::Frame(line)) => {
                    if let Some(value) = serde_json::from_str::<Value>(&line).ok() {
                        if value.get("type").and_then(Value::as_str) == Some("extension_ui_request")
                        {
                            process_guard.stop();
                            return Err(
                                "workflow actor 请求了交互式 UI；请改用非交互参数或工具".into()
                            );
                        }
                        collect_actor_frame(&value, &mut text);
                        if value.get("type").and_then(Value::as_str) == Some("response")
                            && value.get("id").and_then(Value::as_str) == Some(prompt_id.as_str())
                            && value.get("ok").and_then(Value::as_bool) != Some(true)
                        {
                            let message = value
                                .get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("actor prompt 被 OMP 拒绝");
                            process_guard.stop();
                            return Err(message.to_string());
                        }
                        if value.get("type").and_then(Value::as_str) == Some("prompt_result")
                            && value.get("id").and_then(Value::as_str) == Some(prompt_id.as_str())
                        {
                            let status = value
                                .get("status")
                                .and_then(Value::as_str)
                                .unwrap_or("completed");
                            if status == "error" || status == "aborted" {
                                let message = value
                                    .get("error")
                                    .and_then(|error| {
                                        error
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .or_else(|| error.as_str())
                                    })
                                    .unwrap_or("actor prompt 未完成");
                                stop_agent_process(registry.inner(), actor_id);
                                return Err(message.to_string());
                            }
                            if let Some(result) = prompt_result_text(&value) {
                                if !result.is_empty() {
                                    text = result;
                                }
                            }
                            break;
                        }
                    }
                }
                Ok(ActorEvent::Exit(code)) => {
                    stop_agent_process(registry.inner(), actor_id);
                    return Err(format!("actor 进程提前退出：{:?}", code));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    stop_agent_process(registry.inner(), actor_id);
                    return Err("actor stdout observer 已断开".into());
                }
            }
        }
        let parsed = if let Some(schema) = &step.output_schema {
            match extract_json(&text) {
                Some(value) => match validate_value_against_schema(&value, schema, "$") {
                    Ok(()) => Ok(value),
                    Err(error) => Err(error),
                },
                None => Err("输出不是有效 JSON".into()),
            }
        } else if let Some(value) = extract_json(&text) {
            Ok(value)
        } else {
            Ok(Value::String(text.clone()))
        };
        match parsed {
            Ok(value) => {
                final_value = Some(value);
                final_text = Some(text);
                break;
            }
            Err(error) => {
                last_error = error;
                if attempt == max_repairs {
                    break;
                }
            }
        }
    }
    process_guard.stop();
    let output = final_value.ok_or_else(|| last_error);
    sender
        .send(Ok(ActorResult {
            step_id: step.id.clone(),
            actor_id: actor_id.to_string(),
            output,
            text: final_text,
            attempts,
        }))
        .map_err(|error| format!("发送 actor 结果失败：{error}"))?;
    Ok(())
}

fn prompt_result_text(frame: &Value) -> Option<String> {
    for key in ["result", "output", "text", "message", "content"] {
        if let Some(value) = frame.get(key) {
            if let Some(text) = value.as_str() {
                return Some(text.to_string());
            }
            if value.is_object() || value.is_array() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn collect_actor_frame(frame: &Value, text: &mut String) {
    let message = frame.get("message");
    if let Some(message) = message {
        if message.get("role").and_then(Value::as_str) == Some("assistant") {
            if let Some(content) = message.get("content") {
                if let Some(parts) = content.as_array() {
                    let mut complete = String::new();
                    for part in parts {
                        if part.get("type").and_then(Value::as_str) == Some("text") {
                            complete.push_str(
                                part.get("text").and_then(Value::as_str).unwrap_or_default(),
                            );
                        }
                    }
                    if !complete.is_empty() {
                        *text = complete;
                    }
                } else if let Some(value) = content.as_str() {
                    *text = value.to_string();
                }
            }
        }
    }
    for key in ["assistantMessageEvent", "data"] {
        if let Some(event) = frame.get(key) {
            if event.get("type").and_then(Value::as_str) == Some("text_delta") {
                text.push_str(
                    event
                        .get("delta")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                );
            }
        }
    }
    if frame.get("type").and_then(Value::as_str) == Some("extension_ui_request") {
        // question 由 scheduler 记录；这里不把 UI 请求文本混入结果。
    }
}

fn write_artifact(
    app: &AppHandle,
    snapshot: &mut WorkflowRunSnapshot,
    step: &WorkflowStep,
    content: &[u8],
) -> Result<ArtifactSnapshot, String> {
    if let Some(existing) = snapshot
        .artifacts
        .iter()
        .find(|artifact| artifact.step_id == step.id)
    {
        return Ok(existing.clone());
    }
    let root = run_dir(app, &snapshot.run_id)?;
    fs::create_dir_all(&root).map_err(|error| format!("创建运行目录失败：{error}"))?;
    let artifact_dir = root.join("artifacts");
    fs::create_dir_all(&artifact_dir)
        .map_err(|error| format!("创建 artifact 目录失败：{error}"))?;
    let name = step
        .artifact_name
        .clone()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| step.id.clone());
    let safe_name = safe_id(&name, "artifactName")?;
    let digest = fnv1a_hex(content);
    let path = artifact_dir.join(format!("{digest}-{safe_name}"));
    ensure_contained(&root, &path)?;
    atomic_write(&path, content)?;
    let artifact = ArtifactSnapshot {
        step_id: step.id.clone(),
        name: safe_name,
        artifact_type: step.artifact_type.clone().unwrap_or_else(|| "text".into()),
        path: path.to_string_lossy().to_string(),
        content_hash: digest,
        bytes: content.len(),
    };
    snapshot.artifacts.push(artifact.clone());
    Ok(artifact)
}

fn fnv1a_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}-{}", bytes.len())
}

fn execute_non_agent(
    app: &AppHandle,
    snapshot: &mut WorkflowRunSnapshot,
    step: &WorkflowStep,
) -> Result<Value, String> {
    let outputs = dependency_outputs(&snapshot.definition, snapshot, step);
    match step.kind.as_str() {
        "join" => Ok(Value::Object(outputs.into_iter().collect())),
        "report" => Ok(aggregate_report(&outputs, step)),
        "artifact" => {
            let content = if let Some(content) = &step.content {
                content.as_bytes().to_vec()
            } else if let Some(value) =
                first_declared_dependency_output(&snapshot.definition, &outputs, step)
            {
                match value {
                    Value::String(text) => text.as_bytes().to_vec(),
                    other => serde_json::to_vec_pretty(other).unwrap_or_default(),
                }
            } else {
                Vec::new()
            };
            let artifact = write_artifact(app, snapshot, step, &content)?;
            let mut result = Map::new();
            result.insert(
                "artifact".into(),
                serde_json::to_value(&artifact).map_err(|error| error.to_string())?,
            );
            result.insert(
                "content".into(),
                Value::String(String::from_utf8_lossy(&content).to_string()),
            );
            Ok(Value::Object(result))
        }
        other => Err(format!("不支持的非 agent step：{other}")),
    }
}

/// 停掉本次运行登记在册的全部 actor 进程。
///
/// 取消 / 判失败 / 调度器异常三条收尾路径都必须走这里：漏一条就意味着
/// UI 已经显示失败或取消，后台 LLM actor 还带着 bash / 改文件的权限继续跑。
fn stop_all_actors(app: &AppHandle, control: &Arc<RunControl>) {
    for actor_id in control.actor_ids() {
        let registry = app.state::<AgentRegistry>();
        stop_agent_process(registry.inner(), &actor_id);
    }
}

fn fail_scheduler(
    app: &AppHandle,
    runtime: &WorkflowRuntime,
    run_id: &str,
    mut snapshot: WorkflowRunSnapshot,
    control: &Arc<RunControl>,
    error: String,
) {
    stop_all_actors(app, control);
    for step in &mut snapshot.steps {
        if step.status == "running" {
            step.status = "failed".into();
            step.error = Some(error.clone());
        } else if step.status == "pending" {
            step.status = "skipped".into();
            step.error = Some("工作流已中断".into());
        }
    }
    snapshot.status = "failed".into();
    snapshot.error = Some(error.clone());
    snapshot.updated_at = now_ms();
    if let Err(event_error) = append_event(
        app,
        &mut snapshot,
        "run_failed",
        None,
        None,
        json!({"reason": error, "persistence": true}),
    ) {
        log::error!("持久化工作流失败终态失败：{event_error}");
        crate::telemetry::record_internal_error_here!(
            crate::telemetry::ErrorCode::Unclassified,
            crate::telemetry::ErrorScope::App,
            crate::telemetry::ErrorStage::Runtime,
            Some("workflow_persist_failed"),
            Some("io"),
            Some(false)
        );
        if let Err(snapshot_error) = persist_snapshot(app, &snapshot) {
            log::error!("保存工作流失败快照失败：{snapshot_error}");
        }
    }
    runtime.remove(run_id);
}

fn run_scheduler(
    app: AppHandle,
    runtime: WorkflowRuntime,
    mut snapshot: WorkflowRunSnapshot,
    control: Arc<RunControl>,
) {
    let run_id = snapshot.run_id.clone();
    let definition_id = snapshot.definition_id.clone();
    macro_rules! record {
        ($event_type:expr, $step_id:expr, $actor_id:expr, $data:expr) => {
            if let Err(error) =
                append_event(&app, &mut snapshot, $event_type, $step_id, $actor_id, $data)
            {
                fail_scheduler(
                    &app,
                    &runtime,
                    &run_id,
                    snapshot,
                    &control,
                    format!("写入工作流事件失败：{error}"),
                );
                return;
            }
        };
    }
    record!(
        "run_started",
        None,
        None,
        json!({"definitionId": definition_id})
    );
    snapshot.status = "running".into();
    let mut active: HashMap<String, mpsc::Receiver<Result<ActorResult, String>>> = HashMap::new();

    loop {
        if control.is_cancelled() {
            stop_all_actors(&app, &control);
            for step in &mut snapshot.steps {
                if matches!(step.status.as_str(), "pending" | "running") {
                    step.status = "cancelled".into();
                }
            }
            snapshot.status = "cancelled".into();
            snapshot.error = Some("用户停止工作流".into());
            record!("run_stopped", None, None, json!({"reason": "user"}));
            runtime.remove(&run_id);
            return;
        }

        mark_blocked_skipped(&mut snapshot);
        if snapshot.steps.iter().any(|step| step.status == "failed") {
            // 与取消分支同样要停机：判失败时仍有兄弟 actor 在跑，
            // UI 已经显示失败而后台还能继续执行工具。
            // 先把状态与事件落定再停机——停机会等子进程退出（最长 5s×N），
            // 顺序反了的话 UI 在这段时间里还显示「运行中」，与本次修复的
            // 目标（消除状态不一致）自相矛盾。
            for step in &mut snapshot.steps {
                if step.status == "pending" {
                    step.status = "skipped".into();
                    step.error = Some("工作流已失败".into());
                }
            }
            snapshot.status = "failed".into();
            let reason = snapshot.error.clone();
            record!("run_failed", None, None, json!({"reason": reason}));
            runtime.remove(&run_id);
            stop_all_actors(&app, &control);
            return;
        }

        let ready = ready_steps(&snapshot);
        for step_id in ready.clone() {
            if active.len() >= MAX_CONCURRENT_ACTORS {
                break;
            }
            let Some(step) = snapshot
                .definition
                .steps
                .iter()
                .find(|step| step.id == step_id)
                .cloned()
            else {
                continue;
            };
            if step.kind == "agent" {
                let Some(receiver) =
                    spawn_actor(app.clone(), Arc::clone(&control), snapshot.clone(), step)
                else {
                    break;
                };
                if let Some(state) = snapshot.steps.iter_mut().find(|state| state.id == step_id) {
                    state.status = "running".into();
                    state.actor_id = Some(actor_tab_id(&run_id, &step_id));
                }
                let actor_id = actor_tab_id(&run_id, &step_id);
                record!(
                    "step_started",
                    Some(&step_id),
                    Some(&actor_id),
                    json!({"kind": "agent"})
                );
                active.insert(step_id, receiver);
            } else {
                set_step_status(&mut snapshot, &step_id, "running", None);
                record!(
                    "step_started",
                    Some(&step_id),
                    None,
                    json!({"kind": step.kind})
                );
                match execute_non_agent(&app, &mut snapshot, &step) {
                    Ok(output) => {
                        if let Some(state) =
                            snapshot.steps.iter_mut().find(|state| state.id == step_id)
                        {
                            state.status = "completed".into();
                            state.output = Some(output.clone());
                            if step.kind == "report" {
                                state.report = Some(output.clone());
                            }
                            if let Some(artifact) = snapshot
                                .artifacts
                                .iter()
                                .find(|artifact| artifact.step_id == step_id)
                            {
                                state.artifact_path = Some(artifact.path.clone());
                            }
                        }
                        if step.kind == "report" {
                            let output = snapshot
                                .steps
                                .iter()
                                .find(|state| state.id == step_id)
                                .and_then(|state| state.output.clone())
                                .unwrap_or(Value::Null);
                            snapshot.reports.push(output);
                        }
                        record!(
                            "step_completed",
                            Some(&step_id),
                            None,
                            json!({"kind": step.kind})
                        );
                    }
                    Err(error) => {
                        set_step_status(&mut snapshot, &step_id, "failed", Some(error.clone()));
                        snapshot.error = Some(error.clone());
                        record!("step_failed", Some(&step_id), None, json!({"error": error}));
                    }
                }
            }
        }

        if active.is_empty() {
            if snapshot
                .steps
                .iter()
                .all(|step| matches!(step.status.as_str(), "completed" | "skipped" | "cancelled"))
            {
                snapshot.status = if snapshot.error.is_some() {
                    "failed".into()
                } else {
                    "completed".into()
                };
                let status = snapshot.status.clone();
                record!("run_completed", None, None, json!({"status": status}));
                runtime.remove(&run_id);
                return;
            }
            if ready.is_empty() {
                snapshot.status = "failed".into();
                snapshot.error = Some("调度器无法继续：存在未满足依赖或无就绪步骤".into());
                let reason = snapshot.error.clone();
                record!("run_failed", None, None, json!({"reason": reason}));
                runtime.remove(&run_id);
                return;
            }
            thread::sleep(ACTOR_POLL);
            continue;
        }

        // 逐个探测所有活跃 actor 的通道，而不是只等 HashMap 迭代序的第一个：
        // 迭代序在首个 actor 被 remove 前保持不变，recv_timeout 会一直只等它，
        // 其它 actor 已 send 的完成结果被无限期搁置——并行 DAG 退化成串行，
        // 首个 actor 长跑时其余步骤全部停在 running（最长 ACTOR_TURN_TIMEOUT）。
        let mut events: Vec<(String, Result<ActorResult, String>)> = Vec::new();
        let mut disconnected: Vec<String> = Vec::new();
        for (step_id, receiver) in active.iter_mut() {
            match receiver.try_recv() {
                Ok(payload) => events.push((step_id.clone(), payload)),
                Err(mpsc::TryRecvError::Disconnected) => disconnected.push(step_id.clone()),
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        if events.is_empty() && disconnected.is_empty() {
            thread::sleep(Duration::from_millis(50));
            continue;
        }
        for (step_id, payload) in events {
            active.remove(&step_id);
            match payload {
                Ok(result) => {
                    if result.step_id != step_id {
                        let error =
                            format!("actor 结果串线：期望 {step_id}，收到 {}", result.step_id);
                        set_step_status(&mut snapshot, &step_id, "failed", Some(error.clone()));
                        snapshot.error = Some(error.clone());
                        record!(
                            "step_failed",
                            Some(&step_id),
                            Some(&result.actor_id),
                            json!({"error": error})
                        );
                        continue;
                    }
                    match result.output {
                        Ok(output) => {
                            let actor_id = result.actor_id.clone();
                            let attempts = result.attempts;
                            if let Some(state) =
                                snapshot.steps.iter_mut().find(|state| state.id == step_id)
                            {
                                state.status = "completed".into();
                                state.output = Some(output);
                                state.text = result.text;
                                state.actor_id = Some(actor_id.clone());
                                state.attempts = attempts;
                            }
                            record!(
                                "step_completed",
                                Some(&step_id),
                                Some(&actor_id),
                                json!({"attempts": attempts})
                            );
                        }
                        Err(error) => {
                            let actor_id = result.actor_id.clone();
                            let attempts = result.attempts;
                            if let Some(state) =
                                snapshot.steps.iter_mut().find(|state| state.id == step_id)
                            {
                                state.status = "failed".into();
                                state.error = Some(error.clone());
                                state.actor_id = Some(actor_id.clone());
                                state.attempts = attempts;
                            }
                            snapshot.error = Some(error.clone());
                            record!(
                                "step_failed",
                                Some(&step_id),
                                Some(&actor_id),
                                json!({"error": error, "attempts": attempts})
                            );
                        }
                    }
                }
                Err(error) => {
                    set_step_status(&mut snapshot, &step_id, "failed", Some(error.clone()));
                    snapshot.error = Some(error.clone());
                    record!("step_failed", Some(&step_id), None, json!({"error": error}));
                }
            }
        }
        for step_id in disconnected {
            active.remove(&step_id);
            set_step_status(
                &mut snapshot,
                &step_id,
                "failed",
                Some("actor 通道断开".into()),
            );
            snapshot.error = Some("actor 通道断开".into());
            record!(
                "step_failed",
                Some(&step_id),
                None,
                json!({"error": "actor 通道断开"})
            );
        }
    }
}

fn spawn_scheduler_thread(
    app: AppHandle,
    runtime: WorkflowRuntime,
    snapshot: WorkflowRunSnapshot,
    control: Arc<RunControl>,
) {
    let run_id = snapshot.run_id.clone();
    let recovery_app = app.clone();
    let recovery_runtime = runtime.clone();
    let recovery_control = Arc::clone(&control);
    // 兜底快照：只有在磁盘上的最新快照读不出来时才用（它是运行前的状态）
    let stale_snapshot = snapshot.clone();
    thread::spawn(move || {
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            run_scheduler(app, runtime, snapshot, control);
        }));
        if outcome.is_err() {
            // 必须读回磁盘上最新的快照：调度线程跑到一半才 panic，
            // 用运行前的克隆会把已完成的步骤全部回滚成 pending
            let latest = read_snapshot(&recovery_app, &run_id).unwrap_or(stale_snapshot);
            fail_scheduler(
                &recovery_app,
                &recovery_runtime,
                &run_id,
                latest,
                &recovery_control,
                "工作流调度线程异常退出".into(),
            );
        }
    });
}

fn spawn_run(
    app: AppHandle,
    runtime: WorkflowRuntime,
    snapshot: WorkflowRunSnapshot,
) -> Result<String, String> {
    let run_id = snapshot.run_id.clone();
    let control = runtime
        .insert_if_absent(&run_id)
        .ok_or_else(|| "工作流已经在运行".to_string())?;
    if let Err(error) = persist_snapshot(&app, &snapshot) {
        runtime.remove(&run_id);
        return Err(error);
    }
    spawn_scheduler_thread(app, runtime, snapshot, control);
    Ok(run_id)
}

/// 磁盘 I/O 一律走 async + spawn_blocking：这里有 read_dir / atomic_write（含 fsync），
/// 压在 Tauri 主线程上会让整个窗口在打开工作流面板、保存定义时卡住。
/// 同步实现保留为 `*_impl`，供同模块内部调用与 spawn_blocking 闭包复用。
#[tauri::command]
pub async fn workflow_list_saved(
    app: AppHandle,
    cwd: Option<String>,
) -> Result<Vec<SavedWorkflow>, String> {
    tauri::async_runtime::spawn_blocking(move || list_saved_impl(app, cwd))
        .await
        .map_err(|error| format!("工作流列举任务异常：{error}"))?
}

/// 把项目级定义并入列表（同 id 覆盖用户级）。项目级目录不可用时按「没有项目级定义」
/// 处理：工作区的 `.omp` 是链接等情况下项目级会被拒绝，不该连带用户级定义一起消失。
/// 保存与删除不在此列——那是用户明确选了项目级，失败就该报错。
fn merge_project_definitions(result: &mut Vec<SavedWorkflow>, workspace: &Path) {
    let project_root = match ensure_project_workflow_root(workspace) {
        Ok(root) => root,
        Err(error) => {
            log::warn!("跳过项目级工作流目录：{error}");
            return;
        }
    };
    for definition in list_definitions_in(&project_root, "project") {
        if let Some(index) = result.iter().position(|item| item.id == definition.id) {
            result[index] = definition;
        } else {
            result.push(definition);
        }
    }
}

fn list_saved_impl(_app: AppHandle, cwd: Option<String>) -> Result<Vec<SavedWorkflow>, String> {
    let workspace = cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_workspace)
        .transpose()?;
    let user_root = ensure_user_workflow_root()?;
    let mut result = list_definitions_in(&user_root, "user");
    if let Some(workspace) = workspace {
        merge_project_definitions(&mut result, &workspace);
    }
    result.sort_by(|left, right| left.definition.name.cmp(&right.definition.name));
    Ok(result)
}

#[tauri::command]
pub async fn workflow_get_saved(
    app: AppHandle,
    cwd: String,
    id: String,
) -> Result<SavedWorkflow, String> {
    tauri::async_runtime::spawn_blocking(move || get_saved_impl(app, cwd, id))
        .await
        .map_err(|error| format!("工作流读取任务异常：{error}"))?
}

fn get_saved_impl(app: AppHandle, cwd: String, id: String) -> Result<SavedWorkflow, String> {
    let workspace = validate_workspace(&cwd)?;
    let id = safe_id(&id, "id")?;
    // 项目级目录不可用时退回用户级，不连带读不了
    if let Ok(project_root) = ensure_project_workflow_root(&workspace) {
        let project = project_root.join(format!("{id}.json"));
        if project.is_file() {
            ensure_contained(&project_root, &project)?;
            let mut result = definition_from_path(&project)?;
            result.scope = "project".into();
            result.source = "project".into();
            return Ok(result);
        }
    }
    let user_root = ensure_user_workflow_root()?;
    let user = user_root.join(format!("{id}.json"));
    if user.is_file() {
        ensure_contained(&user_root, &user)?;
        let mut result = definition_from_path(&user)?;
        result.scope = "user".into();
        result.source = "user".into();
        return Ok(result);
    }
    let _ = app;
    Err(format!("未找到工作流定义：{id}"))
}

#[tauri::command]
pub async fn workflow_save_saved(
    cwd: String,
    definition: Value,
    scope: Option<String>,
) -> Result<SavedWorkflow, String> {
    tauri::async_runtime::spawn_blocking(move || save_saved_impl(cwd, definition, scope))
        .await
        .map_err(|error| format!("工作流保存任务异常：{error}"))?
}

fn save_saved_impl(
    cwd: String,
    definition: Value,
    scope: Option<String>,
) -> Result<SavedWorkflow, String> {
    let workspace = validate_workspace(&cwd)?;
    let mut definition = parse_definition(definition)?;
    let id = effective_definition_id(&definition)?;
    definition.id = Some(id.clone());
    let scope = scope.unwrap_or_else(|| "project".into());
    let root = if scope == "user" {
        ensure_user_workflow_root()?
    } else if scope == "project" {
        ensure_project_workflow_root(&workspace)?
    } else {
        return Err("scope 只能是 project 或 user".into());
    };
    let path = root.join(safe_filename(&id, "id")?);
    ensure_contained(&root, &path)?;
    let bytes = serde_json::to_vec_pretty(&definition)
        .map_err(|error| format!("序列化工作流定义失败：{error}"))?;
    atomic_write(&path, &bytes)?;
    Ok(SavedWorkflow {
        name: definition.name.clone(),
        description: definition.description.clone(),
        source: scope.clone(),
        readable: true,
        error: None,
        id,
        scope,
        path: path.to_string_lossy().to_string(),
        definition,
    })
}

#[tauri::command]
pub async fn workflow_delete_saved(
    cwd: String,
    id: String,
    scope: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_saved_impl(cwd, id, scope))
        .await
        .map_err(|error| format!("工作流删除任务异常：{error}"))?
}

fn delete_saved_impl(cwd: String, id: String, scope: Option<String>) -> Result<(), String> {
    let workspace = validate_workspace(&cwd)?;
    let id = safe_id(&id, "id")?;
    let filename = format!("{id}.json");
    let roots = if scope.as_deref() == Some("user") {
        vec![ensure_user_workflow_root()?]
    } else if scope.as_deref() == Some("project") {
        vec![ensure_project_workflow_root(&workspace)?]
    } else {
        vec![
            ensure_project_workflow_root(&workspace)?,
            ensure_user_workflow_root()?,
        ]
    };
    for root in roots {
        let path = root.join(&filename);
        if path.is_file() {
            ensure_contained(&root, &path)?;
            fs::remove_file(&path).map_err(|error| format!("删除工作流定义失败：{error}"))?;
            return Ok(());
        }
    }
    Err(format!("未找到工作流定义：{id}"))
}

#[tauri::command]
pub fn workflow_capabilities(app: AppHandle) -> Result<Value, String> {
    let root = workflow_root(&app)?;
    Ok(json!({
        "schemaVersion": WORKFLOW_SCHEMA_VERSION,
        "version": WORKFLOW_SCHEMA_VERSION,
        "features": ["dag", "typed-actor", "journal", "artifact", "resume"],
        "maxConcurrentActors": MAX_CONCURRENT_ACTORS,
        "maxConcurrency": MAX_CONCURRENT_ACTORS,
        "formats": ["json"],
        "actorPrefix": WORKFLOW_ACTOR_PREFIX,
        "stepKinds": ["agent", "report", "artifact", "join"],
        "outputTypes": ["object", "array", "string", "number", "integer", "boolean", "null"],
        "storage": root.to_string_lossy(),
        "projectStorage": "<cwd>/.omp/workflows",
        "userStorage": "~/.omp/agent/workflows"
    }))
}

/// 把编译好的脚本写入 `<cwd>/.pi/workflows/pending/`。
///
/// 插件的 `/workflows exec` 只执行这个目录下的脚本（防任意路径执行），所以
/// 写入与执行是同一套约定。返回相对 cwd 的路径，宿主直接拼进 slash 命令。
#[tauri::command]
pub async fn workflow_write_pending_script(
    cwd: String,
    name: String,
    script: String,
) -> Result<String, String> {
    crate::managed_workflow_plugin::wait_startup_ready(std::time::Duration::from_secs(5)).await;
    tauri::async_runtime::spawn_blocking(move || write_pending_script_impl(&cwd, &name, &script))
        .await
        .map_err(|error| format!("写入工作流脚本任务异常：{error}"))?
}

fn write_pending_script_impl(cwd: &str, name: &str, script: &str) -> Result<String, String> {
    let workspace = validate_workspace(cwd)?;
    let file = format!("{}.js", safe_id(name, "name")?);
    let root = workspace.join(".pi").join("workflows").join("pending");
    fs::create_dir_all(&root).map_err(|error| format!("创建工作流脚本目录失败：{error}"))?;
    let path = root.join(&file);
    ensure_contained(&root, &path)?;
    atomic_write(&path, script.as_bytes())?;
    prune_pending_scripts(&root, &file);
    Ok(format!(".pi/workflows/pending/{file}"))
}

/// 工作区 `.pi/workflows/pending` 保留的待执行脚本份数（每次运行写一份）。
const PENDING_SCRIPT_KEEP: usize = 50;

/// 只保留最近 50 份待执行脚本（刚写入的那份必定保留）。
///
/// 更早的脚本已随运行记录持久化（插件把 script 写进 run 记录），resume 不读
/// pending；不清理会让工作区 `.pi` 随运行次数无限增长，并一直出现在 git status。
fn prune_pending_scripts(root: &Path, keep: &str) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|entry| entry.path().extension().and_then(|ext| ext.to_str()) == Some("js"))
        .filter_map(|entry| {
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .collect();
    if files.len() <= PENDING_SCRIPT_KEEP {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0)); // 新 → 旧
    for (_, path) in files.iter().skip(PENDING_SCRIPT_KEEP) {
        if path.file_name().and_then(|name| name.to_str()) == Some(keep) {
            continue;
        }
        let _ = fs::remove_file(path);
    }
}

/// 脚本工作流运行摘要。只读插件持久化文件的 `index` 段：完整快照是 delta
/// 日志（`*.events.jsonl`），重放它需要插件内部实现，桌面端用摘要列表即可。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptRunSummary {
    pub run_id: String,
    pub workflow_name: String,
    pub status: String,
    pub current_phase: Option<String>,
    pub duration_ms: Option<u64>,
    pub token_total: Option<u64>,
    pub cost: Option<f64>,
    pub updated_at: Option<String>,
    pub session_file: Option<String>,
}

#[tauri::command]
pub async fn workflow_list_script_runs() -> Result<Vec<ScriptRunSummary>, String> {
    tauri::async_runtime::spawn_blocking(list_script_runs_impl)
        .await
        .map_err(|error| format!("读取脚本工作流运行失败：{error}"))?
}

fn list_script_runs_impl() -> Result<Vec<ScriptRunSummary>, String> {
    let home = user_home()?;
    let projects = home.join(".pi").join("workflows").join("projects");
    let mut runs = Vec::new();
    let Ok(projects) = fs::read_dir(&projects) else {
        return Ok(runs);
    };
    for project in projects.flatten() {
        let runs_dir = project.path().join("runs");
        let Ok(files) = fs::read_dir(&runs_dir) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(record) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            // 非 pi-workflow-run-v2 的记录（例如别的格式）直接跳过，不猜字段
            if record.get("format").and_then(Value::as_str) != Some("pi-workflow-run-v2") {
                continue;
            }
            let Some(index) = record.get("index") else {
                continue;
            };
            let Some(run_id) = index.get("runId").and_then(Value::as_str) else {
                continue;
            };
            let Some(workflow_name) = index.get("workflowName").and_then(Value::as_str) else {
                continue;
            };
            let token_usage = index.get("tokenUsage");
            runs.push(ScriptRunSummary {
                run_id: run_id.to_string(),
                workflow_name: workflow_name.to_string(),
                status: index
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string(),
                current_phase: index
                    .get("currentPhase")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                duration_ms: index.get("durationMs").and_then(Value::as_u64),
                token_total: token_usage
                    .and_then(|usage| usage.get("total"))
                    .and_then(Value::as_u64),
                cost: token_usage
                    .and_then(|usage| usage.get("cost"))
                    .and_then(Value::as_f64),
                updated_at: index
                    .get("updatedAt")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                session_file: index
                    .get("parentSessionFile")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
        }
    }
    runs.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    runs.truncate(50);
    Ok(runs)
}

/// 把脚本运行返回的 `artifacts` 落盘到运行所属项目的归档目录
/// （`~/.pi/workflows/projects/<key>/artifacts/<runId>/`）。
///
/// 脚本沙箱没有文件系统，artifact 步骤只能把内容放进返回值；DAG 的产物语义
/// 因此由宿主补最后一跳。目标跟着运行记录走而不看当前工作区：运行列表是跨项目
/// 的，按当前工作区导出会把别的项目的产物写进来。幂等：同一 run 重复导出覆盖同名文件。
#[tauri::command]
pub async fn workflow_export_script_artifacts(run_id: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || export_artifacts_impl(&run_id))
        .await
        .map_err(|error| format!("导出工作流产物任务异常：{error}"))?
}

fn safe_artifact_filename(name: &str) -> String {
    let mut out = String::new();
    for ch in name.trim().chars() {
        if ch.is_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            out.push(ch);
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('.').to_string();
    if trimmed.is_empty() {
        "artifact".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// 产物目录：与运行记录的 `runs/` 同级，按 runId 分目录。
fn artifacts_dir_for(project_dir: &Path, run_id: &str) -> PathBuf {
    project_dir.join("artifacts").join(run_id)
}

fn export_artifacts_impl(run_id: &str) -> Result<Vec<String>, String> {
    safe_id(run_id, "runId")?;
    let home = user_home()?;
    let projects = home.join(".pi").join("workflows").join("projects");
    let prefix = format!("{run_id}.json.result-");
    let Ok(projects) = fs::read_dir(&projects) else {
        return Ok(Vec::new());
    };
    for project in projects.flatten() {
        let runs = project.path().join("runs");
        let Ok(files) = fs::read_dir(&runs) else {
            continue;
        };
        for file in files.flatten() {
            if !file.file_name().to_string_lossy().starts_with(&prefix) {
                continue;
            }
            let text = fs::read_to_string(file.path())
                .map_err(|error| format!("读取工作流结果失败：{error}"))?;
            let record: Value = serde_json::from_str(&text)
                .map_err(|error| format!("解析工作流结果失败：{error}"))?;
            let Some(artifacts) = record
                .get("result")
                .and_then(|result| result.get("artifacts"))
                .and_then(Value::as_array)
            else {
                return Ok(Vec::new());
            };
            let out_root = artifacts_dir_for(&project.path(), run_id);
            fs::create_dir_all(&out_root).map_err(|error| format!("创建产物目录失败：{error}"))?;
            return write_script_artifacts(&out_root, artifacts);
        }
    }
    Ok(Vec::new())
}

/// 按 artifact 的 `type` 补扩展名并写入目录。内容不是字符串时按 JSON 序列化。
fn write_script_artifacts(out_root: &Path, artifacts: &[Value]) -> Result<Vec<String>, String> {
    let mut written = Vec::new();
    for artifact in artifacts {
        let Some(name) = artifact.get("name").and_then(Value::as_str) else {
            continue;
        };
        let kind = artifact
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("markdown");
        let content = artifact
            .get("content")
            .map(|value| match value {
                Value::String(text) => text.clone(),
                other => serde_json::to_string_pretty(other).unwrap_or_default(),
            })
            .unwrap_or_default();
        let stem = safe_artifact_filename(name);
        let extension = match kind {
            "json" => Some("json"),
            "text" => Some("txt"),
            "file" => None,
            _ => Some("md"),
        };
        let file = match extension {
            Some(ext) => format!("{stem}.{ext}"),
            None => stem,
        };
        let path = out_root.join(&file);
        ensure_contained(out_root, &path)?;
        atomic_write(&path, content.as_bytes())?;
        written.push(path.to_string_lossy().to_string());
    }
    Ok(written)
}

#[tauri::command]
pub async fn workflow_start(
    app: AppHandle,
    cwd: String,
    definition_id: String,
    args: Value,
    runtime_options: Option<WorkflowRuntimeOptions>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        start_impl(app, cwd, definition_id, args, runtime_options)
    })
    .await
    .map_err(|error| format!("工作流启动任务异常：{error}"))?
}

fn start_impl(
    app: AppHandle,
    cwd: String,
    definition_id: String,
    args: Value,
    runtime_options: Option<WorkflowRuntimeOptions>,
) -> Result<String, String> {
    let workspace = validate_workspace(&cwd)?;
    let id = safe_id(&definition_id, "definitionId")?;
    let saved = get_saved_impl(app.clone(), workspace.to_string_lossy().to_string(), id)?;
    let args = normalize_args(&saved.definition, args);
    validate_args(&saved.definition, &args)?;
    let snapshot = make_initial_snapshot(
        &workspace,
        saved.definition,
        args,
        runtime_options.unwrap_or_default(),
    )?;
    let runtime = app.state::<WorkflowRuntime>().inner().clone();
    spawn_run(app, runtime, snapshot)
}

#[tauri::command]
pub async fn workflow_list_runs(
    app: AppHandle,
    cwd: Option<String>,
) -> Result<Vec<WorkflowRunSnapshot>, String> {
    tauri::async_runtime::spawn_blocking(move || list_runs_impl(app, cwd))
        .await
        .map_err(|error| format!("工作流运行记录列举任务异常：{error}"))?
}

fn list_runs_impl(app: AppHandle, cwd: Option<String>) -> Result<Vec<WorkflowRunSnapshot>, String> {
    let Some(cwd) = cwd else {
        return Ok(Vec::new());
    };
    let workspace = validate_workspace(&cwd)?;
    let root = workflow_root(&app)?.join("runs");
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(Vec::new());
    };
    let mut result = Vec::new();
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let run_id = entry.file_name().to_string_lossy().to_string();
        if let Ok(snapshot) = read_snapshot(&app, &run_id) {
            if Path::new(&snapshot.cwd) == workspace {
                result.push(snapshot);
            }
        }
    }
    result.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    Ok(result)
}

#[tauri::command]
pub async fn workflow_get_run(
    app: AppHandle,
    cwd: String,
    run_id: String,
) -> Result<WorkflowRunSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || read_owned_snapshot(&app, &cwd, &run_id))
        .await
        .map_err(|error| format!("工作流运行记录读取任务异常：{error}"))?
}

#[tauri::command]
pub async fn workflow_stop(app: AppHandle, cwd: String, run_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_owned_snapshot(&app, &cwd, &run_id)?;
        let control = app
            .state::<WorkflowRuntime>()
            .get(&run_id)
            .ok_or_else(|| "工作流未在运行".to_string())?;
        control.cancel();
        for actor_id in control.actor_ids() {
            let registry = app.state::<AgentRegistry>();
            stop_agent_process(registry.inner(), &actor_id);
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("工作流停止任务异常：{error}"))?
}

#[tauri::command]
pub async fn workflow_resume(
    app: AppHandle,
    cwd: String,
    run_id: String,
    runtime_options: Option<WorkflowRuntimeOptions>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || resume_impl(app, cwd, run_id, runtime_options))
        .await
        .map_err(|error| format!("工作流恢复任务异常：{error}"))?
}

fn resume_impl(
    app: AppHandle,
    cwd: String,
    run_id: String,
    runtime_options: Option<WorkflowRuntimeOptions>,
) -> Result<String, String> {
    let mut snapshot = read_owned_snapshot(&app, &cwd, &run_id)?;
    if let Some(runtime_options) = runtime_options {
        snapshot.runtime_options = runtime_options;
    }
    let control = app
        .state::<WorkflowRuntime>()
        .inner()
        .insert_if_absent(&run_id)
        .ok_or_else(|| "工作流已经在运行".to_string())?;
    let registry = app.state::<AgentRegistry>();
    agent::stop_workflow_actors_for_run(registry.inner(), &run_id);
    let completed: HashSet<String> = snapshot
        .steps
        .iter()
        .filter(|step| step.status == "completed")
        .map(|step| step.id.clone())
        .collect();
    snapshot.reports.retain(|report| {
        report
            .get("stepId")
            .and_then(Value::as_str)
            .is_some_and(|step_id| completed.contains(step_id))
    });
    for step in &mut snapshot.steps {
        if step.status != "completed" {
            step.status = "pending".into();
            step.error = None;
            step.actor_id = None;
            step.text = None;
            step.attempts = 0;
            step.artifact_path = None;
            step.report = None;
        }
    }
    snapshot.generation = snapshot.generation.saturating_add(1);
    snapshot.resumed_from = Some(format!("{}#{}", snapshot.run_id, snapshot.generation - 1));
    snapshot.status = "pending".into();
    snapshot.error = None;
    if let Err(error) = persist_snapshot(&app, &snapshot) {
        app.state::<WorkflowRuntime>().inner().remove(&run_id);
        return Err(error);
    }
    let runtime = app.state::<WorkflowRuntime>().inner().clone();
    spawn_scheduler_thread(app, runtime, snapshot, control);
    Ok(run_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "ompdesktop-workflow-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn definition_json(steps: Value) -> Value {
        json!({
            "schemaVersion": 1,
            "name": "demo",
            "description": "test",
            "parameters": {},
            "steps": steps
        })
    }

    #[test]
    fn validates_definition_and_rejects_cycles() {
        let valid = definition_json(json!([
            {"id":"a","kind":"report","dependsOn":[]},
            {"id":"b","kind":"join","dependsOn":["a"]}
        ]));
        assert!(parse_definition(valid).is_ok());
        let cycle = definition_json(json!([
            {"id":"a","kind":"join","dependsOn":["b"]},
            {"id":"b","kind":"join","dependsOn":["a"]}
        ]));
        assert!(parse_definition(cycle).is_err());
    }

    /// 仓库自带的演示定义必须能过 Rust 侧校验：前端的 analyzeWorkflowDefinition
    /// 比这里宽松（maxRepairs 0~2 vs 8），只有这里才是落盘前真正的关卡。
    #[test]
    fn shipped_example_definition_parses() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.omp/workflows/code-review-demo.json");
        let bytes = fs::read(&path).expect("演示工作流定义缺失");
        let value: Value = serde_json::from_slice(&bytes).expect("演示工作流定义不是合法 JSON");
        let definition = parse_definition(value).expect("演示工作流定义未通过校验");
        assert_eq!(definition.id.as_deref(), Some("code-review-demo"));
        assert_eq!(definition.steps.len(), 7);
        assert!(topological_order(&definition).is_ok());
    }

    #[test]
    fn validates_supported_output_schema() {
        let schema = json!({
            "type":"object",
            "properties":{"name":{"type":"string","minLength":2},"count":{"type":"integer","minimum":1}},
            "required":["name","count"],
            "additionalProperties":false
        });
        assert!(
            validate_value_against_schema(&json!({"name":"ok","count":2}), &schema, "$").is_ok()
        );
        assert!(
            validate_value_against_schema(&json!({"name":"x","count":2}), &schema, "$").is_err()
        );
        assert!(validate_value_against_schema(
            &json!({"name":"ok","count":2,"extra":true}),
            &schema,
            "$"
        )
        .is_err());
    }

    #[test]
    fn extracts_plain_and_fenced_json() {
        assert_eq!(extract_json("{\"ok\":true}"), Some(json!({"ok":true})));
        assert_eq!(
            extract_json("```json\n{\"ok\":false}\n```"),
            Some(json!({"ok":false}))
        );
    }

    #[test]
    fn fnv_content_address_is_stable() {
        assert_eq!(fnv1a_hex(b"abc"), fnv1a_hex(b"abc"));
        assert_ne!(fnv1a_hex(b"abc"), fnv1a_hex(b"abd"));
    }

    #[test]
    fn defaults_parameters_and_derives_stable_id() {
        let definition = parse_definition(json!({
            "schemaVersion": 1,
            "name": "Release Review",
            "steps": [{"id":"inspect","kind":"agent","prompt":"inspect"}]
        }))
        .expect("definition should parse");
        assert_eq!(definition.parameters, json!({}));
        assert_eq!(
            effective_definition_id(&definition).unwrap(),
            "release-review"
        );
    }

    #[test]
    fn object_schema_requires_declared_properties() {
        let definition = parse_definition(json!({
            "schemaVersion": 1,
            "name": "typed",
            "steps": [{
                "id":"typed",
                "kind":"agent",
                "prompt":"typed",
                "outputSchema": {
                    "type":"object",
                    "required":["summary"],
                    "additionalProperties":false
                }
            }]
        }));
        assert!(definition.is_err());
    }

    #[test]
    fn interpolates_both_parameter_syntaxes() {
        let outputs = HashMap::from([("source".to_string(), json!({"ok":true}))]);
        let prompt = interpolate_prompt(
            "{{focus}} / {{param.focus}} / {{steps.source}}",
            &json!({"focus":"src"}),
            &outputs,
        );
        assert_eq!(prompt, "src / src / {\"ok\":true}");
    }

    #[test]
    fn journal_rotates_over_four_mb_and_replaces_old_rotation() {
        let dir = temp_dir("journal-rotate");
        let journal = dir.join("journal.jsonl");
        let rotated = dir.join("journal.1.jsonl");
        let old = vec![b'o'; MAX_JOURNAL_BYTES as usize + 1];
        fs::write(&journal, &old).unwrap();
        fs::write(&rotated, b"previous rotation").unwrap();

        rotate_journal(&journal, MAX_JOURNAL_BYTES + 1).unwrap();
        assert_eq!(fs::read(&rotated).unwrap(), old);
        assert!(!journal.exists(), "轮转后新事件应写入新的 journal");

        fs::write(&journal, b"current\n").unwrap();
        rotate_journal(&journal, MAX_JOURNAL_BYTES + 1).unwrap();
        assert_eq!(fs::read(&rotated).unwrap(), b"current\n");
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            1,
            "轮转后只保留一份历史 journal"
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn journal_rotation_restores_previous_when_current_rename_fails() {
        let dir = temp_dir("journal-restore");
        let journal = dir.join("journal.jsonl");
        let rotated = dir.join("journal.1.jsonl");
        fs::write(&journal, b"current\n").unwrap();
        fs::write(&rotated, b"previous rotation\n").unwrap();
        fs::remove_file(&journal).unwrap();

        let error = rotate_journal(&journal, MAX_JOURNAL_BYTES + 1).unwrap_err();
        assert!(error.contains("轮转运行日志失败"), "{error}");
        assert_eq!(fs::read(&rotated).unwrap(), b"previous rotation\n");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn journal_at_limit_does_not_rotate() {
        let dir = temp_dir("journal-limit");
        let journal = dir.join("journal.jsonl");
        fs::write(&journal, vec![b'x'; MAX_JOURNAL_BYTES as usize]).unwrap();

        rotate_journal(&journal, MAX_JOURNAL_BYTES).unwrap();
        assert!(journal.exists());
        assert!(!dir.join("journal.1.jsonl").exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn runtime_admission_is_atomic() {
        let runtime = WorkflowRuntime::default();
        assert!(runtime.insert_if_absent("run").is_some());
        assert!(runtime.insert_if_absent("run").is_none());
        runtime.remove("run");
        assert!(runtime.insert_if_absent("run").is_some());
    }

    #[test]
    fn required_parameter_with_default_is_accepted_before_normalization() {
        let definition = parse_definition(json!({
            "schemaVersion": 1,
            "name": "defaults",
            "parameters": {
                "focus": {"type": "string", "required": true, "default": "src"}
            },
            "steps": [{"id":"inspect","kind":"agent","prompt":"inspect"}]
        }))
        .unwrap();
        assert!(validate_args(&definition, &json!({})).is_ok());
    }

    /// workflow actor 的默认白名单里**不能**出现 omp 认不出的工具名。
    ///
    /// 回归：`--tools` 里出现一个没注册的名字，omp 启动即退（exit 2，
    /// `Unknown tools in --tools: …`）。原默认名单含 python/notebook/browser/
    /// computer（omp 18.x 已从内置目录移除）与四个记忆工具（RPC 宿主默认
    /// `memory.backend: off`，压根没注册）——workflow actor 每次都起不来。
    #[test]
    fn default_workflow_tools_are_all_registrable() {
        // 名字必须都在 omp 的内置目录里（不在目录里的直接判 Unknown）
        const BUILTIN: &[&str] = &[
            "read",
            "bash",
            "edit",
            "ast_grep",
            "ast_edit",
            "ask",
            "debug",
            "ida",
            "eval",
            "github",
            "glob",
            "grep",
            "find",
            "lsp",
            "checkpoint",
            "rewind",
            "context_notes",
            "new_context",
            "security_scan",
            "task",
            "wait",
            "todo",
            "web_search",
            "write",
            "memory_edit",
            "retain",
            "recall",
            "reflect",
            "learn",
            "manage_skill",
        ];
        for tool in WORKFLOW_DEFAULT_TOOLS {
            assert!(
                BUILTIN.contains(tool),
                "{tool} 不在 omp 内置工具目录里，放进 --tools 会让 actor 启动即退"
            );
        }
        // 记忆工具在 RPC 宿主上不注册（memory.backend 默认 off），不能进白名单
        for tool in ["memory_edit", "recall", "reflect", "retain"] {
            assert!(
                !WORKFLOW_DEFAULT_TOOLS.contains(&tool),
                "{tool} 在 RPC 宿主上不注册，不能进 --tools 白名单"
            );
        }
        // ask 会向用户提问，workflow actor 无处可问（actor 收到交互 UI 帧即报错）
        assert!(
            !WORKFLOW_DEFAULT_TOOLS.contains(&"ask"),
            "ask 会请求交互 UI，workflow actor 不能带"
        );
    }

    #[test]
    fn workflow_agent_profile_enforces_tools_and_runtime_policy() {
        let workspace = temp_dir("agent-profile");
        let agents = workspace.join(".omp").join("agents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(
            agents.join("explore.md"),
            "---\nname: explore\ndescription: read only\ntools: [read, grep, glob, task, ask]\nmodel: '@smol'\nthinkingLevel: high\n---\nOnly inspect files.\n",
        )
        .unwrap();
        let step = WorkflowStep {
            id: "inspect".into(),
            name: String::new(),
            description: String::new(),
            depends_on: Vec::new(),
            kind: "agent".into(),
            prompt: Some("inspect".into()),
            agent: Some("explore".into()),
            model: None,
            thinking: None,
            output_schema: None,
            max_repairs: None,
            content: None,
            artifact_name: None,
            artifact_type: None,
        };
        let runtime = WorkflowRuntimeOptions {
            proxy: Some("http://127.0.0.1:7890".into()),
            excluded_tools: vec!["grep".into()],
            append_system_prompt: Some("输出中文".into()),
        };
        let policy = resolve_workflow_agent_policy(&workspace, &step, &runtime).unwrap();
        assert_eq!(policy.allowed_tools, vec!["glob", "read"]);
        assert!(policy.system_prompt.contains("Only inspect files."));
        assert!(policy.system_prompt.contains("输出中文"));
        assert_eq!(policy.model.as_deref(), Some("@smol"));
        assert_eq!(policy.thinking.as_deref(), Some("high"));
        fs::remove_dir_all(workspace).ok();
    }

    #[test]
    fn unknown_workflow_agent_profile_fails_closed() {
        let workspace = temp_dir("unknown-agent");
        let step = WorkflowStep {
            id: "inspect".into(),
            name: String::new(),
            description: String::new(),
            depends_on: Vec::new(),
            kind: "agent".into(),
            prompt: Some("inspect".into()),
            agent: Some("does-not-exist".into()),
            model: None,
            thinking: None,
            output_schema: None,
            max_repairs: None,
            content: None,
            artifact_name: None,
            artifact_type: None,
        };
        let runtime = WorkflowRuntimeOptions::default();
        assert!(resolve_workflow_agent_policy(&workspace, &step, &runtime).is_err());
        fs::remove_dir_all(workspace).ok();
    }

    /// `cmd /C mklink /J` 建目录联接，返回是否建成（建不成时调用方跳过联接相关断言）。
    #[cfg(windows)]
    fn make_junction(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .unwrap()
            .success()
    }

    /// `~/.omp` 是目录联接（设置页「迁移配置目录」的产物）时用户级工作流目录照常可用，
    /// 落在联接指向的真实目录；联接之后的层级仍是链接则继续拒绝。
    #[test]
    fn user_workflow_root_allows_junctioned_omp_dir() {
        let home = temp_dir("user-home");
        let omp = home.join(".omp");
        // `.omp` 不存在时照旧逐级创建
        let root = user_workflow_root_in(&home).unwrap();
        assert!(omp.is_dir());
        assert_eq!(
            root,
            omp.join("agent").join("workflows").canonicalize().unwrap()
        );

        #[cfg(windows)]
        {
            let real = temp_dir("user-omp-real");
            let outside = temp_dir("user-agent-outside");
            fs::remove_dir_all(&omp).unwrap();
            assert!(make_junction(&omp, &real));
            let root = user_workflow_root_in(&home).unwrap();
            let real = real.canonicalize().unwrap();
            assert!(
                root.starts_with(&real),
                "应落在联接指向的真实目录：{}",
                root.display()
            );

            // 联接之后的 `agent` 仍是链接：必须拒绝
            fs::remove_dir_all(&root).unwrap();
            fs::remove_dir(real.join("agent")).unwrap();
            assert!(make_junction(&real.join("agent"), &outside));
            assert!(user_workflow_root_in(&home).is_err());

            fs::remove_dir(real.join("agent")).ok();
            fs::remove_dir(&omp).ok();
            fs::remove_dir_all(real).ok();
            fs::remove_dir_all(outside).ok();
        }
        fs::remove_dir_all(home).ok();
    }

    #[test]
    fn project_workflow_root_rejects_junction_escape() {
        let workspace = temp_dir("workflow-root");
        let outside = temp_dir("workflow-outside");
        let omp = workspace.join(".omp");
        fs::create_dir_all(&omp).unwrap();
        let root = omp.join("workflows");
        ensure_project_workflow_root(&workspace).unwrap();

        #[cfg(windows)]
        {
            fs::remove_dir(&root).unwrap();
            if make_junction(&root, &outside) {
                assert!(ensure_project_workflow_root(&workspace).is_err());
                fs::remove_dir(&root).ok();
            }
        }
        fs::remove_dir_all(workspace).ok();
        fs::remove_dir_all(outside).ok();
    }

    /// 工作区的 `.omp/workflows` 是目录联接：项目级仍被拒绝，但已有的定义不受牵连。
    #[cfg(windows)]
    #[test]
    fn junctioned_project_root_keeps_existing_definitions() {
        let workspace = temp_dir("wf-junction");
        let outside = temp_dir("wf-outside");
        let omp = workspace.join(".omp");
        fs::create_dir_all(&omp).unwrap();
        let root = omp.join("workflows");
        ensure_project_workflow_root(&workspace).unwrap();
        let seed = outside.join("seed.json");
        fs::write(
            &seed,
            definition_json(json!([{"id":"a","kind":"report","dependsOn":[]}])).to_string(),
        )
        .unwrap();
        let mut result = vec![definition_from_path(&seed).unwrap()];
        fs::remove_dir(&root).unwrap();
        assert!(make_junction(&root, &outside));

        merge_project_definitions(&mut result, &workspace);

        assert!(
            ensure_project_workflow_root(&workspace).is_err(),
            "项目级目录仍应被拒绝"
        );
        assert_eq!(result.len(), 1, "项目级不可用不能清掉已有定义");

        fs::remove_dir(&root).ok();
        fs::remove_dir_all(workspace).ok();
        fs::remove_dir_all(outside).ok();
    }

    #[test]
    fn definition_path_is_returned_without_verbatim_prefix() {
        let workspace = temp_dir("wf-display");
        let root = ensure_project_workflow_root(&workspace).unwrap();
        fs::write(
            root.join("demo.json"),
            definition_json(json!([{"id":"demo","kind":"report","dependsOn":[]}])).to_string(),
        )
        .unwrap();

        let listed = list_definitions_in(&root, "project");

        assert_eq!(listed.len(), 1);
        assert!(!listed[0].path.starts_with(r"\\?\"), "{}", listed[0].path);
        assert!(
            Path::new(&listed[0].path).is_file(),
            "去掉前缀后仍指向同一个文件"
        );
        fs::remove_dir_all(workspace).ok();
    }

    /// `.json` 是指向目录外的目录联接：不能悄悄从列表里消失，要标明原因。
    #[cfg(windows)]
    #[test]
    fn escaping_definition_is_listed_as_unreadable() {
        let workspace = temp_dir("wf-escape");
        let outside = temp_dir("wf-escape-out");
        let root = ensure_project_workflow_root(&workspace).unwrap();
        assert!(make_junction(&root.join("evil.json"), &outside));

        let listed = list_definitions_in(&root, "project");

        assert_eq!(listed.len(), 1, "越界定义必须出现在列表里");
        assert!(!listed[0].readable);
        assert!(
            listed[0]
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("边界"),
            "{:?}",
            listed[0].error
        );

        fs::remove_dir(root.join("evil.json")).ok();
        fs::remove_dir_all(workspace).ok();
        fs::remove_dir_all(outside).ok();
    }

    #[test]
    fn pending_script_is_written_inside_its_staging_dir() {
        let dir = temp_dir("pending-script");
        let cwd = dir.to_string_lossy().to_string();
        let relative =
            write_pending_script_impl(&cwd, "wf-demo-1", "export const meta = {};").unwrap();
        assert_eq!(relative, ".pi/workflows/pending/wf-demo-1.js");
        let written = dir.join(&relative);
        assert!(written.is_file());
        assert_eq!(
            fs::read_to_string(&written).unwrap(),
            "export const meta = {};"
        );
        // 路径穿越与非法字符必须在写入前被拒绝
        assert!(write_pending_script_impl(&cwd, "../escape", "x").is_err());
        fs::remove_dir_all(&dir).ok();
    }

    /// 每次运行写一份待执行脚本：工作区里的 `.pi` 不能随运行次数无限增长，
    /// 只保留最近 50 份（更早的脚本已随运行记录持久化，resume 不读 pending）。
    #[test]
    fn pending_scripts_are_pruned_to_a_bounded_set() {
        let dir = temp_dir("pending-prune");
        let cwd = dir.to_string_lossy().to_string();
        let pending = dir.join(".pi").join("workflows").join("pending");
        fs::create_dir_all(&pending).unwrap();
        for index in 0..60 {
            fs::write(pending.join(format!("old-{index}.js")), "x").unwrap();
        }
        let relative =
            write_pending_script_impl(&cwd, "wf-fresh", "export const meta = {};").unwrap();
        let count = fs::read_dir(&pending).unwrap().count();
        assert!(count <= 51, "pending 目录应有上限，实际 {count} 个文件");
        assert!(dir.join(&relative).is_file(), "刚写入的脚本不能被清理");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn artifacts_dir_follows_the_run_project() {
        let project = PathBuf::from("home")
            .join(".pi")
            .join("workflows")
            .join("projects")
            .join("demo-abc");
        let out = artifacts_dir_for(&project, "wf-demo-1");
        assert!(out.ends_with(Path::new("demo-abc").join("artifacts").join("wf-demo-1")));
    }

    #[test]
    fn writes_script_artifacts_with_safe_names() {
        let dir = temp_dir("artifacts");
        let artifacts = vec![
            json!({"name": "review report", "type": "markdown", "content": "# hi"}),
            json!({"name": "data", "type": "json", "content": {"a": 1}}),
        ];
        let written = write_script_artifacts(&dir, &artifacts).unwrap();
        assert_eq!(written.len(), 2);
        assert!(dir.join("review_report.md").is_file());
        let data = fs::read_to_string(dir.join("data.json")).unwrap();
        assert!(data.contains("\"a\": 1"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn runtime_shutdown_waits_for_scheduler_release() {
        let runtime = WorkflowRuntime::default();
        runtime.insert_if_absent("run").unwrap();
        let worker_runtime = runtime.clone();
        let worker = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            worker_runtime.remove("run");
        });
        assert!(wait_for_runtime_shutdown(
            &runtime,
            Duration::from_millis(500)
        ));
        worker.join().unwrap();
    }
}
