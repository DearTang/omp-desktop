//! omp RPC 桥：每个会话标签对应一个 `omp --mode rpc` 子进程，
//! NDJSON 帧经 stdin/stdout 与前端双向流转。
//!
//! workflow actor 也复用这里的进程生命周期；普通标签仍只通过 `omp-frame` /
//! `omp-log` / `omp-exit` 与前端通信，带保留前缀的 actor 则额外交给 Rust observer。
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs::{File, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::approval_overlay::OverlayLockExt;
use crate::frame_store::LargeFrameMeta;
use crate::lock_util::lock;
use crate::remote_host::{self, RemoteHost};
use crate::session_process::{
    spawn_omp_session, spawn_remote_omp_session, SessionChildStdin, SessionExit, SessionJob,
    SessionProcess, SessionSpawn,
};

#[derive(Debug, Clone)]
pub(crate) struct RemoteSessionMeta {
    host: RemoteHost,
    workspace: String,
    owner_token: String,
    inject_path: Option<String>,
    cleaned: Arc<AtomicU64>,
}

impl RemoteSessionMeta {
    fn cleanup(&self) {
        if self.cleaned.swap(1, Ordering::SeqCst) != 0 {
            return;
        }
        let mut removed = true;
        if let Some(path) = &self.inject_path {
            match remote_host::remove_remote_text(&self.host, path) {
                Ok(()) => {}
                Err(error) => {
                    removed = false;
                    log::warn!("远端注入文件删除失败：{error}");
                }
            }
        }
        let mut cleaned = removed;
        if let Err(error) =
            remote_host::cleanup_lease(&self.host, &self.workspace, &self.owner_token)
        {
            cleaned = false;
            // 保留一次重试：远端临时不可达时，不让清理标记永久吞掉失败。
            log::warn!("远端会话清理失败，将重试一次：{error}");
            if let Err(retry) =
                remote_host::cleanup_lease(&self.host, &self.workspace, &self.owner_token)
            {
                log::error!(
                    "远端会话清理重试仍失败 workspace={}: {retry}",
                    self.workspace
                );
                crate::telemetry::record_internal_error_here!(
                    crate::telemetry::ErrorCode::Network,
                    crate::telemetry::ErrorScope::App,
                    crate::telemetry::ErrorStage::Runtime,
                    Some("remote_lease_cleanup"),
                    Some("network"),
                    Some(true)
                );
            } else {
                cleaned = removed;
            }
        }
        if !cleaned {
            self.cleaned.store(0, Ordering::SeqCst);
        }
    }
}

pub const WORKFLOW_ACTOR_PREFIX: &str = "workflow-actor:";

/// 记忆子系统的工具名（omp 侧 `MEMORY_BACKEND_TOOL_NAMES` 的子集）。
///
/// 桌面端的「禁用记忆工具」开关只认这几个名字：命中的即视为「用户要关记忆」，
/// 于是本会话的 overlay 写上 `memory.backend: off`。
///
/// 为什么不逐个排除而要换成后端开关：omp 对 RPC 宿主默认 `memory.backend: off`
/// （`protocolDefault: ["rpc","acp"]`），记忆工具因此**默认就不注册**；
/// 用 `--tools` 排除它们需要列出「全部工具减去记忆工具」，而那份全量名单里
/// 有 omp 已无的名字（python/notebook/browser/computer）→ 启动即退。
/// `learn` 不在此列：它由 `autolearn.enabled` 单独控制，与后端无关。
const MEMORY_TOOL_NAMES: &[&str] = &["memory_edit", "recall", "reflect", "retain"];

/// 秒退阈值（秒）：存活短于它的退出无论退出码都按「启动即败」记 warn + stderr。
///
/// 2026-10-29「命令行太长」事故的形态：有 pid、0.5s 退、code 1、stderr 只有
/// cmd 的一句中文。退出码非 0 的分支本来能抓住它，但「code 0 却秒退」这类
/// 静默失败（启动路径上的提前收尾）会漏掉——阈值把两种形态一并兜住。
/// 正常收尾（主动停止、会话跑完）远远活过这个阈值，不会被误升级。
const FAST_EXIT_SECS: f64 = 2.0;

/// 排除清单里点名了记忆工具 → 用户要关记忆子系统。
///
/// 大小写与首尾空白都不敏感（前端词条、配置手改都可能带来噪声）。
fn wants_memory_off(excluded_tools: Option<&[String]>) -> bool {
    excluded_tools.is_some_and(|tools| {
        tools
            .iter()
            .map(|tool| tool.trim().to_lowercase())
            .any(|tool| MEMORY_TOOL_NAMES.contains(&tool.as_str()))
    })
}

fn has_no_tools(flags: Option<&[String]>) -> bool {
    flags.is_some_and(|flags| flags.iter().any(|flag| flag.trim() == "--no-tools"))
}

/// 费用参数与 omp CLI 使用同一校验：有限正数，None 不传参数。
fn push_cost_flag(args: &mut Vec<String>, value: Option<f64>, flag: &str) -> Result<(), String> {
    let Some(value) = value else { return Ok(()) };
    if !value.is_finite() || value <= 0.0 {
        return Err(format!("{flag} 必须是大于 0 的有限金额（USD）"));
    }
    args.push(format!("{flag}={value}"));
    Ok(())
}

pub type AgentLineObserver = Arc<dyn Fn(String) + Send + Sync>;
pub type AgentExitObserver = Arc<dyn Fn(Option<i32>) + Send + Sync>;

#[derive(Clone, Default)]
pub struct AgentObservers {
    pub on_stdout: Option<AgentLineObserver>,
    pub on_exit: Option<AgentExitObserver>,
}

#[derive(Clone, Default)]
pub struct AgentStartOptions {
    pub tab_id: String,
    pub cwd: String,
    /// 本机项目配置发现路径；默认沿用 cwd，不改变实际工作区与权限边界。
    pub project_path: Option<String>,
    pub model: Option<String>,
    pub resume: Option<String>,
    pub thinking: Option<String>,
    /// 本次会话的费用上限（USD）；None 表示不限制。
    pub max_cost: Option<f64>,
    pub cli_flags: Option<Vec<String>>,
    /// 附加工作区目录（绝对路径）。逐条映射为 omp 的 `--add-dir`（可重复）。
    /// 目录不存在时整次启动失败——与 `cwd` 同一判据，早失败好过静默丢根。
    pub extra_dirs: Option<Vec<String>>,
    /// OMP --tools 白名单；None 时沿用默认工具集，再应用 excluded_tools。
    pub allowed_tools: Option<Vec<String>>,
    pub excluded_tools: Option<Vec<String>>,
    pub append_system_prompt: Option<String>,
    pub proxy: Option<String>,
    /// 路径护栏允许列表（JSON 字符串数组）。非空时挂载护栏扩展并注入对应 env。
    pub guard_paths: Option<String>,
    /// 护栏文案的界面语言（`zh-CN` / `en`）。随 guard_paths 注入扩展的
    /// `OMP_DESKTOP_GUARD_LOCALE`；None 时扩展按中文输出。
    pub guard_locale: Option<String>,
    /// 引擎级审批档位（always-ask | write | yolo）。非空时写成本会话的 --config
    /// overlay 文件并随该路径下发；None 时不挂 overlay，由 omp 自己的 config.yml
    /// `tools.approvalMode` 决定。
    pub approval_mode: Option<String>,
    /// 本会话允许使用的专家团成员（子智能体名白名单）。
    ///
    /// `None` = 该项目没绑定专家团，不做任何控制（存量项目行为不变）。
    /// `Some(名单)` 时 Rust 端反算成 `--config` overlay 的 `task.disabledAgents`：
    /// 写入「已装的全部 `team-` 团队型子智能体 − 这份名单」，其余团成员在本会话
    /// 不可见。只收窄 `team-` 前缀，用户手写与散装导入的角色不受影响。
    pub expert_agents: Option<Vec<String>>,
    /// 本会话的子代理模型覆写（键 `"*"` 展开为全部已发现子智能体，用于「同主模型」与「统一指定模型」）。
    pub agent_model_overrides: Option<BTreeMap<String, String>>,
    /// 本会话允许加载的 MCP 服务器名（白名单）。
    ///
    /// Rust 端反算成 `--config` overlay 的 `disabledExtensions`：写入
    /// `mcp:<全部已登记服务器 − 这份名单>`，omp 在发现阶段就把名单外的服务器剔掉
    /// ——进程不 spawn、工具不挂、token 不占。默认（空名单）一个 MCP 都不加载。
    ///
    /// `None` = 不做 MCP 白名单控制（工作流 actor 等内部进程，MCP 条目一条不写）。
    /// 名单只在当前进程的 overlay 里生效，全局 `mcp.json` 一个字节都不动，
    /// 重开会话即回到启动时算出的允许集。
    ///
    /// 与 `mcp.json` 的 `enabled: false` 的区别：那个是持久化的全局登记开关（发现
    /// 阶段直接 suppress，本会话无法开回来）；这里只在当前进程内生效。
    pub mcp_allowed: Option<Vec<String>>,
    /// 远程开发：主机 id 与远端绝对工作区。两者必须同时给出。
    pub remote_host_id: Option<String>,
    pub remote_workspace: Option<String>,
    /// 用户已确认接管残留锁时才为 true。
    pub remote_force: Option<bool>,
    /// 跨项目协作派生深度（普通桌面会话为 0；由 A 会话拉起的 B 会话为 1，不再挂载跨项目工具防循环）。
    pub cross_session_depth: u32,
    /// 远程控制（手机/浏览器 relay）发起的会话不挂应用控制工具。
    pub disable_app_control: bool,
    /// 仅用于低敏退出遥测，不进入日志或 RPC。
    pub telemetry_resumed: bool,
}

#[derive(Serialize, Clone)]
pub struct FrameEvent {
    #[serde(rename = "tabId")]
    pub tab_id: String,
    pub frame: String,
}

#[derive(Serialize, Clone)]
pub struct LogEvent {
    #[serde(rename = "tabId")]
    pub tab_id: String,
    pub line: String,
}


#[derive(Serialize, Clone)]
pub struct ExitEvent {
    #[serde(rename = "tabId")]
    pub tab_id: String,
    pub code: Option<i32>,
    pub detail: Option<String>,
}

pub struct AgentProcess {
    pub child: Arc<Mutex<SessionProcess>>,
    pub stdin: Arc<Mutex<Option<SessionChildStdin>>>,
    /// Job 由注册表独占；watcher 只共享 child 等待句柄，不延长 Job 生命周期。
    pub job: SessionJob,
    pub(crate) exit_notified: Arc<AtomicBool>,
    pub(crate) on_exit: Option<AgentExitObserver>,
    /// 会话根进程 pid：占用采样按它展开该会话的整棵进程子树。
    /// 单独存一份而不去锁 child 读——watcher 每 250ms 轮询那个互斥量。
    pub pid: u32,
    /// 本机会话启动时规范化后的 cwd；远端会话不属于本机 worktree 保护范围。
    pub cwd: Option<PathBuf>,
    pub(crate) remote: Option<RemoteSessionMeta>,
}

impl Drop for AgentProcess {
    fn drop(&mut self) {
        if let Some(remote) = &self.remote {
            let meta = remote.clone();
            thread::spawn(move || meta.cleanup());
        }
    }
}

impl AgentProcess {
    fn notify_exit(&self, code: Option<i32>) {
        if self.exit_notified.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(callback) = &self.on_exit {
            callback(code);
        }
    }
}

fn path_is_within(path: &std::path::Path, root: &std::path::Path) -> bool {
    path == root || path.strip_prefix(root).is_ok()
}

fn resolve_config_project<'a>(
    requested: Option<&'a str>,
    workspace: Option<&'a str>,
    local_cwd: Option<&'a str>,
) -> Result<Option<&'a str>, String> {
    let mut project = requested
        .filter(|path| !path.trim().is_empty())
        .or(workspace);
    if let Some(path) = project {
        if !std::path::Path::new(path).is_absolute() {
            return Err(format!("项目配置路径必须是绝对目录：{path}"));
        }
        if !std::path::Path::new(path).is_dir() {
            // 源项目可能已移动 / 删除；worktree 自身完好时仍允许用其本地配置启动。
            log::warn!("项目配置路径不可用，回退会话工作区：{path}");
            project = local_cwd;
        }
    }
    Ok(project)
}

#[derive(Default)]
pub struct AgentRegistry(pub Mutex<HashMap<String, AgentProcess>>);

impl AgentRegistry {
    fn remove_if_current(
        &self,
        tab_id: &str,
        child: &Arc<Mutex<SessionProcess>>,
    ) -> Option<AgentProcess> {
        let mut processes = lock(&self.0);
        let current = processes.get(tab_id)?;
        if !Arc::ptr_eq(&current.child, child) {
            return None;
        }
        processes.remove(tab_id)
    }

    pub fn running_session_in(&self, cwd: &std::path::Path) -> Option<String> {
        // 启动时已保存规范化 cwd；目标在锁外规范化一次，锁内只做内存比较。
        let target = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
        let processes = lock(&self.0);
        processes.iter().find_map(|(tab_id, process)| {
            process
                .cwd
                .as_deref()
                .filter(|process_cwd| path_is_within(process_cwd, &target))
                .map(|_| tab_id.clone())
        })
    }

    /// 在跑的会话：tabId → 根进程 pid。
    ///
    /// 占用采样（perf.rs）按 pid 展开子树求和，把「这条会话占了多少内存」算准。
    /// 在进阻塞线程**之前**取完：注册表锁不进采样临界区。
    pub fn session_pids(&self) -> Vec<(String, u32)> {
        let processes = lock(&self.0);
        processes
            .iter()
            .map(|(tab_id, process)| (tab_id.clone(), process.pid))
            .collect()
    }
}

pub fn is_workflow_actor_tab_id(tab_id: &str) -> bool {
    tab_id.starts_with(WORKFLOW_ACTOR_PREFIX)
}

fn emit_frame(app: &AppHandle, tab_id: &str, line: String) {
    // 只投递给主窗口：omp-frame 是每个流式分片一条的高频事件，
    // 用 emit 广播会让悬浮球/面板/桌宠三个小窗也各自反序列化一遍（它们并不监听）。
    let _ = app.emit_to(
        "main",
        "omp-frame",
        FrameEvent {
            tab_id: tab_id.to_string(),
            frame: line,
        },
    );
}

/// message_update 帧前缀：omp 的 NDJSON 固定把 type 放首位（实测 10k+ 帧全部命中）。
/// 前缀不命中时合流自动失效、退化为逐帧直传——失败模式是「没优化」而不是「丢内容」。
const MESSAGE_UPDATE_PREFIX: &str = "{\"type\":\"message_update\"";
const TOOL_UPDATE_PREFIX: &str = "{\"type\":\"tool_execution_update\"";
const RPC_CHUNK_PREFIX: &str = "{\"type\":\"rpc_chunk\"";
const RPC_CHUNK_BYTES: usize = 256 * 1024;
const RPC_MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
/// 分片间空闲超时：omp 饱和时大帧 30 秒读不完是常态，只要还在进片就不能丢。
const RPC_CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// 协议 v2 的大帧在 Rust 合流前重组；否则分片绕过合流，GUI 卡顿时读线程被逐片堵住。
/// 按声明长度一次分配、分片直接写入目标缓冲区，避免 Vec<Vec<u8>> 再拼一份的 2× 峰值。
struct RpcChunkReassembler {
    chunk_id: String,
    count: usize,
    byte_length: usize,
    next_index: usize,
    bytes: Vec<u8>,
    received: usize,
    last_chunk_at: Option<Instant>,
}

impl Default for RpcChunkReassembler {
    fn default() -> Self {
        Self {
            chunk_id: String::new(),
            count: 0,
            byte_length: 0,
            next_index: 0,
            bytes: Vec::new(),
            received: 0,
            last_chunk_at: None,
        }
    }
}

impl RpcChunkReassembler {
    fn clear(&mut self) {
        self.chunk_id.clear();
        self.count = 0;
        self.byte_length = 0;
        self.next_index = 0;
        self.bytes.clear();
        self.bytes.shrink_to_fit();
        self.received = 0;
        self.last_chunk_at = None;
    }

    fn expire_if_stale(&mut self, now: Instant) -> bool {
        let stale = self
            .last_chunk_at
            .is_some_and(|at| now.saturating_duration_since(at) > RPC_CHUNK_IDLE_TIMEOUT);
        if stale {
            log::warn!(
                "omp rpc_chunk 分片空闲超时，丢弃残片 chunk={} received={}/{}",
                self.chunk_id,
                self.received,
                self.byte_length
            );
            self.clear();
        }
        stale
    }

    fn push(&mut self, line: &str) -> Option<String> {
        let now = Instant::now();
        self.expire_if_stale(now);
        if !line.starts_with(RPC_CHUNK_PREFIX) {
            self.clear();
            return Some(line.to_string());
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            log::warn!(
                "omp rpc_chunk 非法 JSON，丢弃残片 len={} pending={}",
                line.len(),
                !self.chunk_id.is_empty()
            );
            self.clear();
            return None;
        };
        let number = |key: &str| value.get(key).and_then(Value::as_u64).map(|n| n as usize);
        let (Some(chunk_id), Some(index), Some(count), Some(byte_length), Some(data)) = (
            value.get("chunkId").and_then(Value::as_str),
            number("index"),
            number("count"),
            number("byteLength"),
            value.get("data").and_then(Value::as_str),
        ) else {
            log::warn!("omp rpc_chunk 缺字段，丢弃残片 len={}", line.len());
            self.clear();
            return None;
        };
        if chunk_id.is_empty()
            || chunk_id.len() > 128
            || count < 2
            || count > RPC_MAX_FRAME_BYTES.div_ceil(RPC_CHUNK_BYTES)
            || index >= count
            || byte_length < 1024 * 1024
            || byte_length > RPC_MAX_FRAME_BYTES
        {
            log::warn!(
                "omp rpc_chunk 声明非法，丢弃残片 chunk={} index={} count={} byteLength={}",
                chunk_id,
                index,
                count,
                byte_length
            );
            self.clear();
            return None;
        }
        use base64::Engine as _;
        let Ok(chunk) = base64::engine::general_purpose::STANDARD.decode(data) else {
            log::warn!("omp rpc_chunk base64 非法，丢弃残片 chunk={chunk_id}");
            self.clear();
            return None;
        };
        if chunk.is_empty() || chunk.len() > RPC_CHUNK_BYTES {
            self.clear();
            return None;
        }
        if index == 0 {
            if self.next_index == 0 && self.chunk_id == chunk_id && self.last_chunk_at.is_some() {
                return None;
            }
            self.clear();
            self.chunk_id = chunk_id.to_string();
            self.count = count;
            self.byte_length = byte_length;
            self.bytes = Vec::with_capacity(byte_length);
        } else if self.next_index == 0
            || self.chunk_id != chunk_id
            || self.count != count
            || self.byte_length != byte_length
            || self.next_index != index
        {
            log::warn!("omp rpc_chunk 序列不连续，丢弃残片 chunk={chunk_id} index={index}");
            self.clear();
            return None;
        }
        if chunk.len() > byte_length.saturating_sub(self.received) {
            self.clear();
            return None;
        }
        self.bytes.extend_from_slice(&chunk);
        self.received += chunk.len();
        self.next_index += 1;
        self.last_chunk_at = Some(now);
        if self.next_index < self.count {
            return None;
        }
        let bytes = std::mem::take(&mut self.bytes);
        let received = self.received;
        let expected = self.byte_length;
        self.clear();
        if received != expected {
            log::warn!("omp rpc_chunk 重组长度不符，丢弃残片");
            return None;
        }
        match String::from_utf8(bytes) {
            Ok(line) => Some(line),
            Err(_) => {
                log::warn!("omp rpc_chunk 不是合法 UTF-8，丢弃残片");
                None
            }
        }
    }
}

/// 冲刷间隔随帧大小自适应：interval ≈ 最新帧字节数 / 1000（约 1MB/s 的编译垃圾预算）。
/// 下限 120ms（与前端流式 markdown 的防抖同频，再密没有观感收益），
/// 上限 2s（再大的帧也得让 UI 两秒内动一次）。
const COALESCE_MIN_INTERVAL_MS: u64 = 120;
const COALESCE_MAX_INTERVAL_MS: u64 = 2_000;
/// 被合并丢弃的字节累计到这个量就强制冲刷：限制「UI 看到的内容落后真相」的最大字节差。
const COALESCE_DROP_CAP_BYTES: usize = 8 * 1024 * 1024;

/// 高频全量帧合流器（stdout 帧路径专用）。
///
/// omp 对每个 assistant 增量事件都**重发整条消息**：实测一场 75 秒的思考流出
/// 10655 条 message_update、392.5MB 帧字节（约 142 帧/秒、单帧中位 39KB——34KB
/// 的思考内容被放大 1.1 万倍）。Tauri 的 emit 把每帧整体序列化成一段 eval 脚本
/// 交给 WebView2 **当 JS 源码编译**（emit_js → eval），渲染进程因此以每秒几十
/// MB 的速率制造解析/编译垃圾，V8 来不及回收就一路涨到 ~4GB 堆上限被杀——
/// 界面表现为「此页存在问题 Out of Memory」（2026-10-05 取证定案的 v1.28.0
/// 夜间崩溃；WebView2 浏览器主进程同帧积压 eval 串滞留 2.7GB 也是同一根源）。
///
/// tool_execution_update 同理：omp 的 bash/streaming-output 每次发当前**全量**
/// preview + trace（每 50ms 一帧，Maven 编译输出下帧可达数百 KB）。逐帧直传会
/// 填满 GUI 队列，读线程被 `tx.send` 阻塞后不再消费 stdout，omp 写流积压超过
/// 128MiB spool 上限就 `process.exit(1)`（2026-12-23 实测：恢复会话跑
/// `mvn compile` 后 7 秒内必退）。按 toolCallId 只保留最新一帧是安全的：
/// 丢的只是中间渲染态，终态由 tool_execution_end 兜底。
///
/// 其余帧类型到达时先冲刷再直传，帧序不乱。
#[derive(Default)]
struct MessageUpdateCoalescer {
    /// 扣住中的最新 message_update 原始行（后到覆盖先到）
    pending: Option<String>,
    /// 本轮扣住的起始时刻：冲刷时限从第一帧算起，长流不得无限拖延
    pending_since: Option<Instant>,
    /// 自上次冲刷起被合并丢弃的字节
    dropped_bytes: usize,
    /// 每个 toolCallId 的最新 tool_execution_update（并行工具互不覆盖）
    tool_pending: std::collections::HashMap<String, ToolUpdateSlot>,
}

/// 单个工具的最新 update 帧与其冲刷计时
struct ToolUpdateSlot {
    line: String,
    since: Instant,
    dropped_bytes: usize,
}

/// 从 tool_execution_update 帧取 toolCallId。帧是可能上 MB 的大 JSON，整帧反序列化
/// 得不偿失；字段由 omp 的 JSON.stringify 生成，取不到时归到同一槽位（最坏只是
/// 并行工具互相覆盖，终态仍由 tool_execution_end 兜底）。
fn frame_tool_call_id(line: &str) -> &str {
    const KEY: &str = "\"toolCallId\":";
    let Some(at) = line.find(KEY) else {
        return "";
    };
    let rest = line[at + KEY.len()..].trim_start();
    let Some(rest) = rest.strip_prefix('"') else {
        return "";
    };
    let Some(end) = rest.find('"') else {
        return "";
    };
    &rest[..end]
}

fn coalesce_interval_ms(held_len: usize) -> u64 {
    (held_len as u64 / 1000).clamp(COALESCE_MIN_INTERVAL_MS, COALESCE_MAX_INTERVAL_MS)
}

impl MessageUpdateCoalescer {
    fn push(&mut self, line: &str, now: Instant, emit: &mut impl FnMut(&str)) {
        if line.starts_with(TOOL_UPDATE_PREFIX) {
            self.push_tool_update(line, now, emit);
            return;
        }
        if !line.starts_with(MESSAGE_UPDATE_PREFIX) {
            self.flush(emit);
            emit(line);
            return;
        }
        match &mut self.pending {
            Some(held) => {
                self.dropped_bytes += held.len();
                *held = line.to_string();
            }
            None => {
                self.pending = Some(line.to_string());
                self.pending_since = Some(now);
            }
        }
        let held_len = self.pending.as_ref().map_or(0, String::len);
        let held_ms = self
            .pending_since
            .map_or(0, |at| now.saturating_duration_since(at).as_millis() as u64);
        if held_ms >= coalesce_interval_ms(held_len)
            || self.dropped_bytes >= COALESCE_DROP_CAP_BYTES
        {
            self.flush(emit);
        }
    }

    fn push_tool_update(&mut self, line: &str, now: Instant, emit: &mut impl FnMut(&str)) {
        let key = frame_tool_call_id(line).to_string();
        match self.tool_pending.get_mut(&key) {
            Some(slot) => {
                slot.dropped_bytes += slot.line.len();
                slot.line = line.to_string();
            }
            None => {
                self.tool_pending.insert(
                    key,
                    ToolUpdateSlot {
                        line: line.to_string(),
                        since: now,
                        dropped_bytes: 0,
                    },
                );
            }
        }
        // 到点的槽位立即冲刷；其余继续扣住等下一帧或终态帧触发
        let mut ready: Vec<String> = self
            .tool_pending
            .iter()
            .filter_map(|(name, slot)| {
                let held_ms = now.saturating_duration_since(slot.since).as_millis() as u64;
                (held_ms >= coalesce_interval_ms(slot.line.len())
                    || slot.dropped_bytes >= COALESCE_DROP_CAP_BYTES)
                    .then(|| name.clone())
            })
            .collect();
        ready.sort();
        for name in ready {
            if let Some(slot) = self.tool_pending.remove(&name) {
                emit(&slot.line);
            }
        }
    }

    fn flush(&mut self, emit: &mut impl FnMut(&str)) {
        if let Some(line) = self.pending.take() {
            emit(&line);
        }
        self.pending_since = None;
        self.dropped_bytes = 0;
        let mut names: Vec<String> = self.tool_pending.keys().cloned().collect();
        names.sort();
        for name in names {
            if let Some(slot) = self.tool_pending.remove(&name) {
                emit(&slot.line);
            }
        }
    }
}

/// 读线程 → GUI 投递线程的队列项。
enum Outgoing {
    Frame(String),
    Log(String),
    LargeFrame(LargeFrameMeta),
    Resync(String),
}

impl Outgoing {
    fn bytes(&self) -> usize {
        match self {
            Outgoing::Frame(line) | Outgoing::Log(line) | Outgoing::Resync(line) => line.len(),
            Outgoing::LargeFrame(meta) => meta.token.len() + meta.frame_type.len() + 64,
        }
    }
}

/// 投递队列的帧数与字节双上限。合流后正常流式帧约 8 帧/秒；512 帧约一分钟卡顿。
/// 字节上限防止少量超大的终态/工具帧把内存抬高到数百 MB。
const OUTGOING_QUEUE_CAPACITY: usize = 512;
const OUTGOING_QUEUE_BYTES: usize = 64 * 1024 * 1024;
const LARGE_FRAME_BYTES: usize = 8 * 1024 * 1024;
const SPOOL_SESSION_BYTES: usize = 64 * 1024 * 1024;
const SPOOL_GLOBAL_BYTES: usize = 256 * 1024 * 1024;

static SPOOL_TOTAL: LazyLock<Mutex<usize>> = LazyLock::new(|| Mutex::new(0));

struct SpoolFile {
    file: File,
    path: PathBuf,
}

struct OutgoingQueueState {
    items: VecDeque<Outgoing>,
    bytes: usize,
    closed: bool,
    spool: Option<SpoolFile>,
    spool_written: u64,
    spool_read: u64,
    spool_reserved: usize,
    pending_resync: bool,
}

struct OutgoingQueue {
    tab_id: String,
    state: Mutex<OutgoingQueueState>,
    ready: Condvar,
}

impl OutgoingQueue {
    fn new(tab_id: &str) -> Self {
        Self {
            tab_id: tab_id.to_string(),
            state: Mutex::new(OutgoingQueueState {
                items: VecDeque::new(),
                bytes: 0,
                closed: false,
                spool: None,
                spool_written: 0,
                spool_read: 0,
                spool_reserved: 0,
                pending_resync: false,
            }),
            ready: Condvar::new(),
        }
    }

    fn close(&self) {
        lock(&self.state).closed = true;
        self.ready.notify_all();
    }
}

impl Drop for OutgoingQueue {
    fn drop(&mut self) {
        let state = lock(&self.state);
        if state.spool_reserved > 0 {
            *lock(&SPOOL_TOTAL) -= state.spool_reserved;
        }
        if let Some(spool) = &state.spool {
            let _ = std::fs::remove_file(&spool.path);
        }
    }
}

struct OutgoingSender {
    queue: Arc<OutgoingQueue>,
    producers: Arc<AtomicUsize>,
}

impl OutgoingSender {
    fn new(queue: Arc<OutgoingQueue>) -> Self {
        Self {
            queue,
            producers: Arc::new(AtomicUsize::new(1)),
        }
    }
}

impl Clone for OutgoingSender {
    fn clone(&self) -> Self {
        self.producers.fetch_add(1, Ordering::Relaxed);
        Self {
            queue: Arc::clone(&self.queue),
            producers: Arc::clone(&self.producers),
        }
    }
}

impl Drop for OutgoingSender {
    fn drop(&mut self) {
        if self.producers.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.queue.close();
        }
    }
}

fn spool_path_for(tab_id: &str) -> PathBuf {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    tab_id.hash(&mut hasher);
    std::env::temp_dir()
        .join("ompdesktop-rpc-spool")
        .join(format!("{:016x}.bin", hasher.finish()))
}

fn ensure_spool_file(state: &mut OutgoingQueueState, tab_id: &str) -> bool {
    if state.spool.is_some() {
        return true;
    }
    let path = spool_path_for(tab_id);
    let Some(dir) = path.parent() else {
        return false;
    };
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    match options.open(&path) {
        Ok(file) => {
            state.spool = Some(SpoolFile { file, path });
            state.spool_written = 0;
            state.spool_read = 0;
            true
        }
        Err(error) => {
            log::warn!("创建 RPC 投递暂存文件失败：{error}");
            false
        }
    }
}

fn reserve_spool(state: &mut OutgoingQueueState, bytes: usize) -> bool {
    if state.spool_reserved.saturating_add(bytes) > SPOOL_SESSION_BYTES {
        return false;
    }
    let mut total = lock(&SPOOL_TOTAL);
    if total.saturating_add(bytes) > SPOOL_GLOBAL_BYTES {
        return false;
    }
    *total += bytes;
    state.spool_reserved += bytes;
    true
}

fn release_spool(state: &mut OutgoingQueueState) {
    if state.spool_reserved > 0 {
        let mut total = lock(&SPOOL_TOTAL);
        *total = total.saturating_sub(state.spool_reserved);
        state.spool_reserved = 0;
    }
}

fn reset_spool(state: &mut OutgoingQueueState) {
    if let Some(spool) = state.spool.as_mut() {
        let _ = spool.file.set_len(0);
        let _ = spool.file.seek(SeekFrom::Start(0));
    }
    state.spool_written = 0;
    state.spool_read = 0;
    release_spool(state);
}

fn append_spool(state: &mut OutgoingQueueState, tab_id: &str, line: &str) -> bool {
    if !ensure_spool_file(state, tab_id) || !reserve_spool(state, line.len() + 4) {
        return false;
    }
    let Some(spool) = state.spool.as_mut() else {
        return false;
    };
    let write_result = (|| -> std::io::Result<()> {
        spool.file.seek(SeekFrom::End(0))?;
        spool
            .file
            .write_all(&(line.len() as u32).to_le_bytes())?;
        spool.file.write_all(line.as_bytes())?;
        Ok(())
    })();
    if write_result.is_err() {
        if let Some(spool) = state.spool.take() {
            let _ = std::fs::remove_file(&spool.path);
        }
        reset_spool(state);
        return false;
    }
    state.spool_written += line.len() as u64 + 4;
    true
}

fn read_spool_frame(state: &mut OutgoingQueueState) -> Option<String> {
    if state.spool_read + 4 > state.spool_written {
        return None;
    }
    let spool = state.spool.as_mut()?;
    let mut len_buf = [0u8; 4];
    spool
        .file
        .seek(SeekFrom::Start(state.spool_read))
        .ok()?;
    spool.file.read_exact(&mut len_buf).ok()?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len > RPC_MAX_FRAME_BYTES || state.spool_read + 4 + len as u64 > state.spool_written {
        return None;
    }
    let mut buf = vec![0u8; len];
    spool.file.read_exact(&mut buf).ok()?;
    state.spool_read += 4 + len as u64;
    String::from_utf8(buf).ok()
}

fn large_frame_envelope(meta: &LargeFrameMeta) -> String {
    serde_json::json!({
        "type": "__omp_large_frame",
        "token": meta.token,
        "frameType": meta.frame_type,
        "byteLength": meta.byte_length,
    })
    .to_string()
}

fn emit_large_frame(app: &AppHandle, tab_id: &str, meta: &LargeFrameMeta) {
    // 走 omp-frame 控制信封，远程转发只认既有通道，无需新增协议。
    emit_frame(app, tab_id, large_frame_envelope(meta));
}

fn emit_resync(app: &AppHandle, tab_id: &str, reason: &str) {
    log::warn!("RPC 投递暂存配额耗尽，标记需重同步 tab={tab_id} reason={reason}");
    let line = serde_json::json!({
        "type": "__omp_resync",
        "reason": reason,
    })
    .to_string();
    emit_frame(app, tab_id, line);
}

/// 起一个 GUI 投递线程并返回入队端。
///
/// 读线程只做内存/磁盘入队，永不等待 WebView。界面卡顿时：
/// - 可重建的 update/日志按预算丢弃；
/// - 关键帧超过内存预算写暂存文件（单会话 64MiB、全局 256MiB）；
/// - 单帧超过 8MiB 写大帧文件，只投小信封；
/// - 配额耗尽继续排空 stdout，并通知前端从会话文件重新同步。
fn spawn_frame_dispatcher(app: AppHandle, tab_id: String) -> OutgoingSender {
    let queue = Arc::new(OutgoingQueue::new(&tab_id));
    let sender = OutgoingSender::new(Arc::clone(&queue));
    thread::spawn(move || {
        loop {
            let item = {
                let mut state = lock(&queue.state);
                loop {
                    if let Some(item) = state.items.pop_front() {
                        state.bytes = state.bytes.saturating_sub(item.bytes());
                        break Some(item);
                    }
                    if state.pending_resync && state.spool_read >= state.spool_written {
                        state.pending_resync = false;
                        break Some(Outgoing::Resync("spool_quota_exhausted".into()));
                    }
                    if state.spool_read < state.spool_written {
                        match read_spool_frame(&mut state) {
                            Some(line) => break Some(Outgoing::Frame(line)),
                            None => {
                                reset_spool(&mut state);
                                state.pending_resync = true;
                            }
                        }
                    }
                    if state.spool_read >= state.spool_written && state.spool_reserved > 0 {
                        reset_spool(&mut state);
                    }
                    if state.closed {
                        break None;
                    }
                    state = queue.ready.wait(state).unwrap();
                }
            };
            match item {
                Some(Outgoing::Frame(line)) => emit_frame(&app, &tab_id, line),
                Some(Outgoing::Log(line)) => emit_log(&app, &tab_id, &line),
                Some(Outgoing::LargeFrame(meta)) => emit_large_frame(&app, &tab_id, &meta),
                Some(Outgoing::Resync(reason)) => emit_resync(&app, &tab_id, &reason),
                None => break,
            }
        }
        queue.close();
    });
    sender
}

fn spool_pending(state: &OutgoingQueueState) -> bool {
    state.spool_read < state.spool_written
}

fn push_control(state: &mut OutgoingQueueState, item: Outgoing) {
    state.bytes += item.bytes();
    state.items.push_back(item);
}

fn drop_telemetry(kind: &str, reason: &str, bytes: usize) {
    crate::telemetry_v2::record_transport(
        kind,
        reason,
        bytes,
        OUTGOING_QUEUE_CAPACITY,
        true,
        None,
        Some(1),
        Some(bytes as u64),
    );
}

/// 入队一条投递项；此函数不阻塞读线程。
fn enqueue_outgoing(sender: &OutgoingSender, item: Outgoing) {
    let queue = &sender.queue;
    match item {
        Outgoing::Log(line) => {
            let mut state = lock(&queue.state);
            if state.closed {
                return;
            }
            if spool_pending(&state)
                || state.items.len() >= OUTGOING_QUEUE_CAPACITY
                || state.bytes.saturating_add(line.len()) > OUTGOING_QUEUE_BYTES
            {
                drop_telemetry("queue_drop", "capacity", line.len());
                return;
            }
            state.bytes += line.len();
            state.items.push_back(Outgoing::Log(line));
            queue.ready.notify_one();
        }
        Outgoing::Frame(line) => {
            let is_update = line.starts_with(MESSAGE_UPDATE_PREFIX)
                || line.starts_with(TOOL_UPDATE_PREFIX);
            if is_update {
                let mut state = lock(&queue.state);
                if state.closed {
                    return;
                }
                if spool_pending(&state)
                    || state.items.len() >= OUTGOING_QUEUE_CAPACITY
                    || state.bytes.saturating_add(line.len()) > OUTGOING_QUEUE_BYTES
                    || line.len() > LARGE_FRAME_BYTES
                {
                    drop_telemetry("frame_drop", "backpressure", line.len());
                    return;
                }
                state.bytes += line.len();
                state.items.push_back(Outgoing::Frame(line));
                queue.ready.notify_one();
                return;
            }
            if line.len() > LARGE_FRAME_BYTES {
                match crate::frame_store::spill(&line) {
                    Ok(meta) => {
                        let mut state = lock(&queue.state);
                        if state.closed {
                            crate::frame_store::discard(&meta.token);
                            return;
                        }
                        if spool_pending(&state) {
                            let envelope = large_frame_envelope(&meta);
                            if append_spool(&mut state, &queue.tab_id, &envelope) {
                                queue.ready.notify_one();
                                return;
                            }
                            crate::frame_store::discard(&meta.token);
                            drop_telemetry("frame_drop", "spool_quota", line.len());
                            state.pending_resync = true;
                            queue.ready.notify_one();
                            return;
                        }
                        push_control(&mut state, Outgoing::LargeFrame(meta));
                        queue.ready.notify_one();
                    }
                    Err(error) => {
                        log::warn!("大帧落盘失败，改为标记重同步：{error}");
                        let mut state = lock(&queue.state);
                        state.pending_resync = true;
                        queue.ready.notify_one();
                    }
                }
                return;
            }
            let mut state = lock(&queue.state);
            if state.closed {
                return;
            }
            if spool_pending(&state) {
                if append_spool(&mut state, &queue.tab_id, &line) {
                    queue.ready.notify_one();
                    return;
                }
                drop_telemetry("frame_drop", "spool_quota", line.len());
                state.pending_resync = true;
                queue.ready.notify_one();
                return;
            }
            if state.items.len() < OUTGOING_QUEUE_CAPACITY
                && state.bytes.saturating_add(line.len()) <= OUTGOING_QUEUE_BYTES
            {
                state.bytes += line.len();
                state.items.push_back(Outgoing::Frame(line));
                queue.ready.notify_one();
                return;
            }
            if append_spool(&mut state, &queue.tab_id, &line) {
                queue.ready.notify_one();
                return;
            }
            drop_telemetry("frame_drop", "spool_quota", line.len());
            state.pending_resync = true;
            queue.ready.notify_one();
        }
        Outgoing::LargeFrame(meta) => {
            let mut state = lock(&queue.state);
            if state.closed {
                crate::frame_store::discard(&meta.token);
                return;
            }
            if spool_pending(&state) {
                let envelope = large_frame_envelope(&meta);
                if append_spool(&mut state, &queue.tab_id, &envelope) {
                    queue.ready.notify_one();
                    return;
                }
                crate::frame_store::discard(&meta.token);
                drop_telemetry("frame_drop", "spool_quota", meta.byte_length);
                state.pending_resync = true;
                queue.ready.notify_one();
                return;
            }
            push_control(&mut state, Outgoing::LargeFrame(meta));
            queue.ready.notify_one();
        }
        Outgoing::Resync(reason) => {
            let mut state = lock(&queue.state);
            if state.closed {
                return;
            }
            state.pending_resync = true;
            let _ = reason;
            queue.ready.notify_one();
        }
    }
}

/// stderr 尾部环形缓冲：omp 的 stderr 逐行进 Debug 档（不落盘），但会话异常退出时
/// 那几行恰恰是唯一线索。留最近若干字节随退出日志一起写进 app.log。
#[derive(Clone, Default)]
struct StderrTail {
    lines: Arc<Mutex<std::collections::VecDeque<String>>>,
}

/// 尾部缓冲的字节上限：超限丢最旧的一行（与前端 session.stderrText 的环形截断同思路）
const STDERR_TAIL_BYTES: usize = 8 * 1024;

impl StderrTail {
    fn push(&self, line: &str) {
        let line = line.trim_end();
        if line.is_empty() {
            return;
        }
        let mut guard = lock(&self.lines);
        guard.push_back(line.to_string());
        let mut total: usize = guard.iter().map(|item| item.len() + 1).sum();
        while total > STDERR_TAIL_BYTES {
            match guard.pop_front() {
                Some(dropped) => total = total.saturating_sub(dropped.len() + 1),
                None => break,
            }
        }
    }

    /// 拼成单行（换行替换为 `⏎`），空缓冲返回空串
    fn joined(&self) -> String {
        let guard = lock(&self.lines);
        guard.iter().cloned().collect::<Vec<_>>().join(" ⏎ ")
    }
}

fn emit_log(app: &AppHandle, tab_id: &str, line: &str) {
    // omp 的 stderr（运行日志/进度条）只进 Debug 档：排查时可用，平时不占落盘空间
    // （异常退出时的 stderr 尾部由退出日志单独落盘，见 StderrTail）
    let clipped: String = line.chars().take(400).collect();
    log::debug!("[omp:{tab_id}] {clipped}");
    // 落盘已截断到 400 字符，IPC 侧同样截断：stderr 里偶尔出现超长单行（进度条
    // 用 \r 不换行时尤其容易），原样投递会白占前端内存（session.stderrText 无上限累积）。
    let _ = app.emit_to(
        "main",
        "omp-log",
        LogEvent {
            tab_id: tab_id.to_string(),
            line: clipped,
        },
    );
}

/// 单行读取上限：omp 的 stderr 偶尔出现用 `\r` 刷新而不换行的进度输出，
/// 无上限的按行读取会把整段攒进缓冲区；超限后丢弃中段、保留行首，
/// 诊断信息仍可用，内存不再被单行拖垮。
const MAX_LINE: usize = 1 << 20; // 1 MiB

fn pipe_lines<R, F>(app: AppHandle, tab_id: String, reader: R, mut on_line: F)
where
    R: Read + Send + 'static,
    F: FnMut(&AppHandle, &str, &str) + Send + 'static,
{
    thread::spawn(move || {
        let mut buffered = BufReader::new(reader);
        let mut buf: Vec<u8> = Vec::with_capacity(8192);
        // 超限丢弃态：行首已留够，中间内容直接 consume 不入缓冲，直到行结束
        let mut discarding = false;
        loop {
            buf.clear();
            let mut line_complete = false;
            // 读出一行（或 EOF / 读错误）：手写按行循环，行内累计不超过 MAX_LINE
            loop {
                let available = match buffered.fill_buf() {
                    Ok(slice) => slice,
                    Err(_) => break,
                };
                if available.is_empty() {
                    break;
                }
                // 先把判据落到变量：match 判据的临时借用会活到 match 结束，
                // 直接在臂内 consume 会和 fill_buf 的借用打架
                let newline = available.iter().position(|&b| b == b'\n');
                match newline {
                    Some(pos) => {
                        if !discarding {
                            buf.extend_from_slice(&available[..pos]);
                        }
                        buffered.consume(pos + 1);
                        line_complete = true;
                        break;
                    }
                    None => {
                        // 先取长度再 consume：consume 参数里引用 available 会与其
                        // 对 buffered 的借用冲突
                        let chunk_len = available.len();
                        if discarding {
                            buffered.consume(chunk_len);
                        } else {
                            let room = MAX_LINE.saturating_sub(buf.len());
                            let take = chunk_len.min(room);
                            buf.extend_from_slice(&available[..take]);
                            buffered.consume(chunk_len);
                            if buf.len() >= MAX_LINE {
                                discarding = true;
                            }
                        }
                    }
                }
            }
            discarding = false;
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            if !buf.is_empty() {
                let line = crate::omp_bin::decode_child_output(&buf);
                on_line(&app, &tab_id, &line);
            }
            // EOF / 读错误（缓冲里剩的当最后一行发完）才收工；正常换行继续下一行
            if !line_complete {
                break;
            }
        }
    });
}

/// 启动互斥：检查与插入之间隔着完整 spawn（秒级窗口），并发同 tab_id 的 agent_start
/// 会互相覆盖注册表造成不受管理的孤儿会话；串行化整个启动段消除该窗口
static START_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 启动一个受管 OMP RPC actor。普通 agent 和 workflow actor 共享此实现；
/// `tab_id` 以 `workflow-actor:` 开头时只额外调用 observer，不把高频帧投给 UI。
pub(crate) fn start_agent_process(
    app: &AppHandle,
    registry: &AgentRegistry,
    options: AgentStartOptions,
    observers: AgentObservers,
) -> Result<u32, String> {
    let tab_id = options.tab_id.trim().to_string();
    if tab_id.is_empty() {
        return Err("会话 tabId 不能为空".to_string());
    }
    push_cost_flag(&mut Vec::new(), options.max_cost, "--max-cost")?;
    // 锁到注册表写入为止：查重与插入之间必须串行（否则并发同 tab_id 会互相覆盖），
    // 但没必要把 PATH 扫描与 CreateProcess 也圈进来——那些是纯 CPU/IO，不碰注册表。
    // 锁中毒时取回内层错误继续用：一次 spawn panic 不该让之后所有会话都启动失败
    let startup_guard = lock(&START_LOCK);
    {
        let processes = lock(&registry.0);
        if processes.contains_key(&tab_id) {
            return Err(format!("标签 {tab_id} 已有运行中的会话"));
        }
    }
    // 远程探活/取工作区路径最多要串行多次 SSH；先放掉全局启动锁，
    // 在真正取租约前再重新校验并持有到注册表插入。
    drop(startup_guard);
    log::info!(
        "会话启动 tab={tab_id} cwd={} config_project={} model={} resume={}",
        if options.cwd.trim().is_empty() {
            "-"
        } else {
            options.cwd.trim()
        },
        options
            .project_path
            .as_deref()
            .unwrap_or(if options.cwd.trim().is_empty() {
                "-"
            } else {
                options.cwd.trim()
            }),
        options
            .model
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or("-"),
        options
            .resume
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or("-")
    );

    let remote = match (
        options.remote_host_id.as_deref(),
        options.remote_workspace.as_deref(),
    ) {
        (Some(host_id), Some(workspace)) => Some((host_id, workspace)),
        (None, None) => None,
        _ => return Err("远程会话必须同时提供主机与远端工作区".into()),
    };

    // 工作区目录：空值时由 omp 按自己的规则定位；非空目录不存在直接报错。
    // 远端目录在 SSH 上验证，不能用本机 Path::is_dir。
    let workspace = options.cwd.trim();
    let workspace = (!workspace.is_empty()).then_some(workspace);
    let remote_host = if let Some((host_id, remote_workspace)) = remote {
        let host = remote_host::host_by_id(app, host_id)?;
        let workspace = remote_host::canonical_workspace(&host, remote_workspace)?;
        let probe = remote_host::probe_remote(&host)?;
        if !probe.ok {
            return Err(format!(
                "远程连接失败（{}）：{}",
                probe.stage, probe.message
            ));
        }
        if !remote_host::workspace_exists(&host, &workspace)? {
            return Err(format!("远端工作区不存在或不可访问：{workspace}"));
        }
        Some((host, workspace))
    } else {
        None
    };
    let workspace = if let Some((_, remote_workspace)) = &remote_host {
        Some(remote_workspace.as_str())
    } else {
        workspace
    };
    let local_cwd = if remote_host.is_none() {
        workspace
    } else {
        None
    };
    if let Some(dir) = local_cwd {
        if !std::path::Path::new(dir).is_dir() {
            return Err(format!("工作区目录不存在或不可访问：{dir}"));
        }
    }
    let process_cwd = local_cwd
        .map(std::path::Path::new)
        .map(|dir| {
            dir.canonicalize()
                .map_err(|e| format!("工作区路径规范化失败（{dir:?}）：{e}"))
        })
        .transpose()?;
    let config_project = if remote_host.is_none() {
        resolve_config_project(options.project_path.as_deref(), workspace, local_cwd)?
    } else {
        None
    };
    log::info!("会话配置发现路径 config_project={:?}", config_project);

    // 附加工作区目录（omp `--add-dir`，18.x 之后的 launch flag，可重复）。
    //
    // 老 omp 收 `--add-dir` 会启动即退，所以先探测再拼：不支持时这些目录被
    // 整体丢掉（退化成单工作区，功能缺失但不炸会话）。探测放在校验之前，
    // 免得为了一个注定被丢掉的目录让整次启动失败。
    let mut extra_dirs: Vec<&str> = Vec::new();
    if remote_host.is_none() && crate::engine_caps::supports_add_dir() {
        for dir in options.extra_dirs.iter().flatten() {
            let dir = dir.trim();
            if dir.is_empty() || dir == workspace.unwrap_or("") {
                continue;
            }
            if !std::path::Path::new(dir).is_dir() {
                return Err(format!("附加工作区目录不存在或不可访问：{dir}"));
            }
            extra_dirs.push(dir);
        }
    }

    // 启动模式：**优先 `rpc-ui`**，它比 `rpc` 多注册一个 `ask` 工具
    // （模型向用户提问）。实测同一 omp 18.12.3：rpc 的 dumpTools 11 个没有 ask，
    // rpc-ui 12 个有 ask ——`--mode rpc` 下 hasUI=false，`AskTool.createIf` 的门槛
    // `canPromptUser ?? hasUI` 不成立，模型压根调不到提问。
    //
    // `rpc-ui` 是 18.4.x 才有的模式，老 omp 收到这个值会启动即退。桌面端不钉
    // 最低 omp 版本，所以先探测再决定（探测失败一律当不支持，退回 rpc 仍能起会话）。
    let mode = if remote_host.is_some() || crate::engine_caps::supports_rpc_ui() {
        "rpc-ui"
    } else {
        "rpc"
    };
    let mut args: Vec<String> = vec!["--mode".into(), mode.into()];
    if let Some(dir) = workspace {
        args.push("--cwd".into());
        args.push(dir.to_string());
    }
    for dir in &extra_dirs {
        args.push("--add-dir".into());
        args.push((*dir).to_string());
    }
    if let Some(m) = options
        .model
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        args.push("--model".into());
        args.push(m.into());
    }
    if let Some(r) = options
        .resume
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        args.push("--resume".into());
        args.push(r.into());
    }
    if let Some(t) = options
        .thinking
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        args.push("--thinking".into());
        args.push(t.into());
    }
    push_cost_flag(&mut args, options.max_cost, "--max-cost")?;
    // 注入文本先只算值、不拼命令行：落盘要等拿到按 tab 的写入锁之后做
    // （与 overlay 同一临界区，见下方），那时才会 push 路径参数。
    let append_prompt = options
        .append_system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    for flag in options.cli_flags.as_deref().unwrap_or_default() {
        let flag = flag.trim();
        if flag.starts_with("--") {
            args.push(flag.into());
        }
    }
    // 引擎级审批档位：走 `--config` overlay 而不是 `--approval-mode`。
    //
    // `--approval-mode` 只被 yargs 在启动时解析一次，且走 `override()` 进 runtime
    // 层（优先级最高），既切不了档又会遮蔽用户 config.yml 里的值。`--config`
    // 指向的文件落在 overlay 层，omp 在 RPC 模式下对它挂了 watcher：改文件即改档，
    // 工具执行时每次重新解析（详见 approval_overlay 模块头）。
    //
    // 必须放在 cli_flags **之后**：overlay 按顺序合并、后者覆盖前者，用户透传的
    // --config 不该顶掉用户在当前会话明确选的档位。
    // 审批档位 overlay 的写入**延后到 spawn 前最后一步**（见下方），
    // 这样中间任何一处校验失败都不会留下垃圾文件——不需要给每条早退路径
    // 各挂一次清理，也就不会漏。
    let approval_mode = options
        .approval_mode
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    if let Some(mode) = approval_mode.as_deref() {
        // 只认 omp 认识的三档：拼错的值会让 omp 启动即退出，早失败好过静默不生效
        if !crate::approval_overlay::is_valid_mode(mode) {
            return Err(format!("未知的审批模式：{mode}"));
        }
    }
    // 路径护栏与跨项目协作扩展：把内嵌扩展脚本挂进本机 omp 进程，配置走 env。
    // 远端会话无法挂载本机绝对路径扩展；workflow actor 属内部步骤执行器，不挂跨项目工具。
    let mut extra_env_owned: Vec<(String, String)> = Vec::new();
    let no_tools = has_no_tools(options.cli_flags.as_deref());
    if remote_host.is_none() {
        if let Ok(path) = crate::manual_qa_runtime::file_path(&app) {
            extra_env_owned.push((
                crate::manual_qa_runtime::RUNTIME_ENV_KEY.to_string(),
                path.to_string_lossy().to_string(),
            ));
        }
    }
    // omp 19 拒绝 --no-tools 与显式扩展同时出现；受限一次性会话不挂桌面扩展。
    if remote_host.is_none() && !no_tools {
        if let Some(json) = crate::path_guard::normalize_guard_paths(options.guard_paths.as_deref())
        {
            let extension = crate::path_guard::ensure_extension(&app)?;
            args.push(crate::path_guard::extension_flag(&extension));
            let count = serde_json::from_str::<Vec<String>>(json)
                .map(|list| list.len())
                .unwrap_or(0);
            let locale = options
                .guard_locale
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty());
            log::info!(
                "路径护栏已挂载 tab={tab_id} 扩展={} 允许路径 {count} 条 语言={}",
                extension.display(),
                locale.unwrap_or("(默认中文)")
            );
            extra_env_owned.push((
                crate::path_guard::GUARD_ENV_KEY.to_string(),
                json.to_string(),
            ));
            if let Some(locale) = locale {
                extra_env_owned.push((
                    crate::path_guard::GUARD_LOCALE_ENV_KEY.to_string(),
                    locale.to_string(),
                ));
            }
        }
        if !is_workflow_actor_tab_id(&tab_id) {
            if let Some((ext_path, env_pairs)) =
                crate::cross_session::spawn_attachment(app, &tab_id, options.cross_session_depth)
            {
                args.push(crate::path_guard::extension_flag(&ext_path));
                extra_env_owned.extend(env_pairs);
            }
            if options.cross_session_depth == 0
                && !options.disable_app_control
                && !tab_id.starts_with("sched-")
            {
                if let Some((ext_path, env_pairs)) =
                    crate::app_bridge::spawn_attachment(app, &tab_id)
                {
                    args.push(crate::path_guard::extension_flag(&ext_path));
                    extra_env_owned.extend(env_pairs);
                }
            }
        }
    }
    // 本机路径护栏未挂载；远端沿用服务器自己的规则，静默降级会误导用户。
    if remote_host.is_some() {
        log::info!("远程会话未挂载本机路径护栏，审批与项目规则以远端为准 tab={tab_id}");
    }
    // 记忆工具禁用：走 overlay 的 `memory.backend: off`，**不再**用 `--tools` 白名单。
    //
    // `--tools` 排除法在这个引擎上行不通（实测 omp 18.12.3）：
    // 白名单里只要有一个**该会话没注册**的名字，omp 就启动即退（exit 2）——
    //   - 名字不存在 → `Unknown tools in --tools: python, notebook, browser, computer`
    //   - 名字存在但本会话没挂上 → `Built-in tools unavailable in this session: …`
    // 记忆工具属后者：`memory.backend` 对 RPC 宿主默认 `off`（omp 的
    // `protocolDefault: ["rpc","acp"]`），于是 memory_edit/recall/reflect/retain
    // 永远不注册——「排除记忆工具」= 白名单写全 = 每次开会话都启动失败。
    //
    // `memory.backend` 是**设置项**（值域 off/local/hindsight/mnemopi/sharpshooter），
    // overlay 层优先级高于项目层与全局层，写 `off` 一定盖住用户的全局配置。
    // 它是启动期设置（会话建好后换后端要重开会话），与界面上的开关语义一致。
    let memory_off = wants_memory_off(options.excluded_tools.as_deref());
    // 会话级 MCP 白名单：`disabledExtensions` 里的 `mcp:<name>` 让 omp 在**发现阶段**
    // 就跳过该服务器（`loadImpl` 的 disabled 分支，capability/index.ts:196）——
    // 进程不 spawn、工具不挂、token 不占。写入的名单是「全部已登记 − 本会话允许集」，
    // 因此默认（允许集为空）一个 MCP 都不加载；与 `mcp.json` 的 `enabled: false`
    // 不同，它只活在当前进程的 settings 里，不落全局配置。
    //
    // 并集（全局 ∪ 项目 ∪ 反算出的 mcp 条目）在 overlay 里一次算清：omp 对数组是
    // 整体替换，只写本会话那几条会把用户关掉的 skill 在这个会话里放出来。
    let disabled_extensions = if remote_host.is_some() {
        Vec::new()
    } else {
        crate::approval_overlay::disabled_extensions_for_session(
            options.mcp_allowed.as_deref(),
            config_project,
        )
    };
    // 项目绑定的专家团：反算成 `task.disabledAgents`（白名单 → 禁用名单）。
    // 只列 `team-` 团成员，用户手写与散装导入的角色不受影响；`None` = 不控制。
    let disabled_agents = if remote_host.is_some() {
        Vec::new()
    } else {
        crate::approval_overlay::disabled_agents_for_session(
            options.expert_agents.as_deref(),
            config_project,
        )
    };
    // 子智能体并发上限：用户全局/项目 config.yml 都没设置过时注入桌面端默认 5，
    // 压住引擎原生默认 32——一次批量派发不再能同时铺开几十个子代理。
    let task_max_concurrency = if remote_host.is_some() {
        None
    } else {
        crate::approval_overlay::task_max_concurrency_for_session(config_project)
    };
    // 子智能体模型覆写：支持「同主模型」动态跟随与「统一指定模型」，不污染用户 config.yml。
    let agent_model_overrides = if remote_host.is_some() {
        BTreeMap::new()
    } else {
        crate::approval_overlay::agent_model_overrides_for_session(
            options.agent_model_overrides.as_ref(),
            config_project,
        )
    };
    if let Some(allowed) = options.allowed_tools {
        if allowed.is_empty() {
            return Err("OMP 工具白名单不能为空".into());
        }
        args.push("--tools".into());
        args.push(allowed.join(","));
    }
    // 远端租约：**在全局启动锁之外**取。
    //
    // 取租约要走 SSH（远端慢或不可达时单次 20 秒超时）。持着全局锁做这件事
    // 会把同进程里**所有**会话的启动一起堵住——一个远端网络抖动，本机新会话
    // 也起不来。远端锁本身由远端 lease guard 串行化，不依赖这里的全局锁。
    //
    // 代价：取完租约到注册表插入之间存在窗口。窗口内同 tab_id 的并发启动会
    // 各取一次租约（第二个拿到 busy，天然失败），并在拿到全局锁后被注册表
    // 查重拦下——那时要把租约还回去，不能让它悬在远端。
    let remote_meta = if let Some((host, workspace)) = &remote_host {
        let device_id = remote_host::device_id(app)?;
        let mut token_bytes = [0u8; 16];
        rand::Rng::fill_bytes(&mut rand::rng(), &mut token_bytes);
        let owner_token = remote_host::hex_bytes(&token_bytes);
        let owner_json = serde_json::json!({
            "deviceId": device_id,
            "tabId": tab_id,
            "workspace": workspace,
            "startedAt": chrono::Utc::now().to_rfc3339(),
        })
        .to_string();
        match remote_host::acquire_lease(host, workspace, &owner_json, &owner_token) {
            Ok(()) => {}
            // 残留锁：持锁进程已死。只有用户确认接管才强制释放——否则会把
            // 另一台机器上「正在跑但 pid 记录不全」的会话踢掉。
            Err(remote_host::LeaseError::Stale) => {
                if options.remote_force != Some(true) {
                    return Err("[remote-lease-stale] 检测到残留工作区锁。请确认原会话已结束后重试并选择接管".to_string());
                }
                remote_host::force_release_lease(host, workspace)?;
                remote_host::acquire_lease(host, workspace, &owner_json, &owner_token).map_err(
                    |error| match error {
                        remote_host::LeaseError::Busy(detail) => {
                            format!("接管工作区失败：原会话仍可能处于活跃状态{detail}")
                        }
                        remote_host::LeaseError::Stale => {
                            "接管工作区失败：残留锁未能释放".to_string()
                        }
                        remote_host::LeaseError::Failed(error) => error,
                    },
                )?;
            }
            Err(remote_host::LeaseError::Busy(detail)) => {
                return Err(format!(
                    "工作区 {workspace} 正在另一台 ompDesktop 中使用，请先结束或接管原会话{detail}"
                ));
            }
            Err(remote_host::LeaseError::Failed(error)) => {
                return Err(error);
            }
        }
        Some(RemoteSessionMeta {
            host: host.clone(),
            workspace: workspace.clone(),
            owner_token,
            inject_path: None,
            cleaned: Arc::new(AtomicU64::new(0)),
        })
    } else {
        None
    };
    // 审批档位 overlay：**放在所有可失败校验之后、spawn 之前**。
    // 文件写入是这条链上最后一件可能留下副作用的事，写成功就意味着紧接着要 spawn；
    // 放在前面则每条早退路径（护栏扩展落盘、工具白名单校验）都得各挂一次清理。
    //
    // 锁从 write 一直持到注册表 insert 之后（见下方）：否则「停止会话」的 remove
    // 能插进写与 spawn 之间把 omp 正要加载的文件删掉（启动失败报
    // `Config overlay not found`，与真实操作不符），或插进 spawn 与 insert 之间
    // 留下一个 omp 早已不在的孤儿文件。spawn 是同步 CreateProcess、不跨 await。
    // 两步取锁（先句柄后 guard）：链式会让临时 Arc 在语句末尾 drop。
    let _startup_guard = lock(&START_LOCK);
    {
        let processes = lock(&registry.0);
        if processes.contains_key(&tab_id) {
            // 查重失败：把刚取到的远端租约还回去（否则它悬在远端到超时）。
            if let Some(remote) = &remote_meta {
                remote.cleanup();
            }
            return Err(format!("标签 {tab_id} 已有运行中的会话"));
        }
    }
    let overlay_lock = crate::approval_overlay::lock_handle(&tab_id);
    let _overlay_guard = overlay_lock.lock_ignore_poison();
    let mut has_overlay = false;
    let mut has_inject = false;
    let mut remote_inject_path: Option<String> = None;
    if remote_meta.is_none()
        && (approval_mode.is_some()
            || memory_off
            || !disabled_extensions.is_empty()
            || !disabled_agents.is_empty()
            || task_max_concurrency.is_some()
            || !agent_model_overrides.is_empty())
    {
        // overlay 必须先落盘：omp 对 --config 是严格加载，文件缺失直接拒绝启动。
        // 写失败就得让会话启动失败——静默回落会让界面宣称的档位与引擎实际不符。
        // 用 write：本函数已持该 tab 的锁，write 按前置条件不再取锁
        // （它若内部取同一把锁就是自死锁，见函数文档）。
        let path = crate::approval_overlay::write(
            app,
            &tab_id,
            approval_mode.as_deref(),
            memory_off,
            false,
            &disabled_agents,
            &disabled_extensions,
            task_max_concurrency,
            &agent_model_overrides,
        )?;
        args.push("--config".into());
        args.push(path.to_string_lossy().to_string());
        has_overlay = true;
    }
    // 系统提示词注入落盘：命令行只传文件路径（omp 对 --append-system-prompt 是
    // 「文本或文件」解析，路径不含换行时先读文件内容）。注入原文（人格、会话
    // 记忆、护栏说明、固定文案）无长度限制，走命令行会被 Windows 的 8191 上限
    // 拦死（2026-10-29 事故：cmd 回落路径报「命令行太长。」秒退）；落盘后上限
    // 消失。写失败同样让启动失败——静默跳过等于界面挂着人格、引擎什么都没收到。
    if let Some(text) = &append_prompt {
        let path = if let Some(remote) = &remote_meta {
            use sha2::{Digest, Sha256};
            let digest = Sha256::digest(tab_id.as_bytes());
            let key: String = digest[..16]
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            let path = format!("~/.omp/agent/session-injects/{key}.ompdesktop.txt");
            if let Err(error) = remote_host::write_remote_text(&remote.host, &path, text) {
                if let Err(cleanup) = remote_host::remove_remote_text(&remote.host, &path) {
                    log::warn!("远端启动失败后清理注入文件失败：{cleanup}");
                }
                remote.cleanup();
                return Err(error);
            }
            remote_inject_path = Some(path.clone());
            path
        } else {
            crate::session_inject::write(app, &tab_id, text)?
                .to_string_lossy()
                .to_string()
        };
        args.push("--append-system-prompt".into());
        args.push(path);
        has_inject = true;
    }
    // 代理解析收口到 proxy 模块：HTTP/HTTPS 直接透传（Bun 原生支持、按 userinfo 自动带
    // Proxy-Authorization），SOCKS 换成本地桥地址（Bun 的 fetch 不支持 socks5://）。
    // options.proxy 非空时优先——workflow 运行时快照带的显式代理，绕过全局设置。
    let proxy_url = crate::proxy::effective_url(options.proxy.as_deref());
    let proxy_url = proxy_url.as_deref();
    // omp 只在本进程启动时读一次 models.yml：套餐通道的转发器地址若与本次实例的
    // 端口/令牌不一致（另一构建写过、旧备份导入过、用户手改过），这一整个回合就是
    // connection refused。起会话前对齐一次，代价是一次小文件读。
    if remote_meta.is_none() {
        crate::zcode_proxy::sync_models_yml_before_session(app);
    }
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let spawned = match if let Some(remote) = &remote_meta {
        spawn_remote_omp_session(
            &remote.host,
            &arg_refs,
            &remote.workspace,
            remote.host.profile.as_deref(),
            Some(remote_host::lock_dir(&remote.workspace).as_str()),
        )
    } else {
        let extra_env_refs: Vec<(&str, &str)> = extra_env_owned
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        spawn_omp_session(&arg_refs, workspace, proxy_url, &extra_env_refs)
    } {
        Ok(spawned) => spawned,
        Err(error) => {
            // 先放锁再清理：remove 内部会取同一把按 tab 的锁，持锁重入 std Mutex
            // 是自死锁（还会连坐 START_LOCK，堵死之后所有会话启动）。
            drop(_overlay_guard);
            crate::app_bridge::detach_tab(&tab_id);
            // 进程没起来，写下去的 overlay 就是垃圾：不清会在数据目录里越积越多
            if has_overlay {
                crate::approval_overlay::remove(app, &tab_id);
            }
            // 注入文件同理：omp 没起到读它，留着就是孤儿
            if has_inject {
                if let Some(path) = &remote_inject_path {
                    if let Some(remote) = &remote_meta {
                        if let Err(cleanup) = remote_host::remove_remote_text(&remote.host, path) {
                            log::warn!("远端启动失败后清理注入文件失败：{cleanup}");
                        }
                    }
                } else {
                    crate::session_inject::remove(app, &tab_id);
                }
            }
            if let Some(remote) = &remote_meta {
                remote.cleanup();
            }
            log::error!("omp 启动失败 tab={tab_id}: {error}");
            crate::telemetry::record_internal_error_here!(
                crate::telemetry::ErrorCode::Unclassified,
                crate::telemetry::ErrorScope::App,
                crate::telemetry::ErrorStage::Runtime,
                Some("omp_spawn"),
                Some("process"),
                Some(true)
            );
            return Err(format!("启动 omp 失败：{error}"));
        }
    };
    let SessionSpawn {
        process,
        job,
        stdin,
        stdout,
        stderr,
    } = spawned;

    let pid = process.id();
    let child = Arc::new(Mutex::new(process));
    let stdin = Arc::new(Mutex::new(Some(stdin)));
    let exit_notified = Arc::new(AtomicBool::new(false));
    let workflow_actor = is_workflow_actor_tab_id(&tab_id);
    let stdout_observer = observers.on_stdout.clone();
    let exit_observer = observers.on_exit.clone();
    let telemetry_resumed = options.telemetry_resumed;
    let telemetry_source = if remote_meta.is_some() {
        "remote_ssh"
    } else {
        "local"
    };
    // 退出诊断用：pid 之外的存活时长 + stderr 尾部，进退出日志
    let stderr_tail = StderrTail::default();
    let started_at = std::time::Instant::now();

    // 先登记再启动监视线程：即使根进程极快退出，watcher 也能找到并清理这一代会话。
    let remote_meta = remote_meta.map(|mut remote| {
        remote.inject_path = remote_inject_path.clone();
        remote
    });
    lock(&registry.0).insert(
        tab_id.clone(),
        AgentProcess {
            child: Arc::clone(&child),
            stdin: Arc::clone(&stdin),
            job,
            exit_notified: Arc::clone(&exit_notified),
            on_exit: exit_observer.clone(),
            pid,
            cwd: process_cwd,
            remote: remote_meta,
        },
    );
    // 至此「写 overlay → spawn → 注册」整段完成，可以放锁：此后的 set/remove 都
    // 以注册表为准（会话在册才改档，摘走才删文件），不会再出现文件与进程对不上。
    drop(_overlay_guard);

    // message_update 合流：omp 每个 token 事件都重发全量消息（实测 142 帧/秒、
    // 一场思考 392MB 帧字节），emit 又是「每帧一段 eval 整包编译」的投递方式，
    // 不合流的话流式期间渲染进程以几十 MB/s 制造编译垃圾直到 V8 堆打满崩溃。
    // 合流只影响 emit 给 UI 的帧；observer 仍拿完整逻辑流（用量/转录归并要全量）。
    // GUI 投递线程：读流线程只入队（见 spawn_frame_dispatcher 的注释）。workflow
    // actor 的帧不投 UI，不需要线程与队列。
    let outgoing = (!workflow_actor).then(|| spawn_frame_dispatcher(app.clone(), tab_id.clone()));

    let frame_tx = outgoing.clone();
    let ready_for_telemetry = Arc::new(AtomicBool::new(false));
    let ready_observer = ready_for_telemetry.clone();
    let mut reassembler = RpcChunkReassembler::default();
    let mut coalescer = MessageUpdateCoalescer::default();
    pipe_lines(
        app.clone(),
        tab_id.clone(),
        stdout,
        move |_app, _tab, line| {
            let Some(line) = reassembler.push(line) else {
                return;
            };
            if line.contains("\"type\":\"ready\"") {
                ready_observer.store(true, Ordering::Relaxed);
            }
            // 合流后的帧同时喂 GUI 与远程转发：逐帧转发高频全量 update 会让
            // 远程端每帧加密一遍大 JSON，拖慢读线程（本地无远程连接时是空操作）。
            let mut emit = |l: &str| {
                if let Some(tx) = &frame_tx {
                    enqueue_outgoing(tx, Outgoing::Frame(l.to_string()));
                }
                if let Some(observer) = &stdout_observer {
                    observer(l.to_string());
                }
            };
            coalescer.push(&line, Instant::now(), &mut emit);
        },
    );
    pipe_lines(app.clone(), tab_id.clone(), stderr, {
        let tail = stderr_tail.clone();
        let log_tx = outgoing.clone();
        move |_app, _tab, line| {
            tail.push(line);
            if let Some(tx) = &log_tx {
                // 截断留在读线程：Log 项进队列后可能滞留，1MiB 的单行不该整条进内存
                let clipped: String = line.chars().take(400).collect();
                enqueue_outgoing(tx, Outgoing::Log(clipped));
            }
        }
    });

    // 退出监视：短持有锁轮询，避免阻塞 kill 命令；watcher 不持有 Job。
    let watch_child = Arc::clone(&child);
    let watch_app = app.clone();
    let watch_tab = tab_id.clone();
    let watch_notified = exit_notified.clone();
    let watch_exit_observer = exit_observer.clone();
    let watch_pid = pid;
    let watch_started = started_at;
    let watch_tail = stderr_tail.clone();
    thread::spawn(move || loop {
        let status = match lock(&watch_child).try_wait() {
            Ok(status) => status,
            Err(error) => {
                log::error!("omp 退出状态读取失败 tab={watch_tab}: {error}");
                crate::telemetry::record_internal_error_here!(
                    crate::telemetry::ErrorCode::Unclassified,
                    crate::telemetry::ErrorScope::App,
                    crate::telemetry::ErrorStage::Runtime,
                    Some("omp_wait"),
                    Some("process"),
                    Some(false)
                );
                Some(SessionExit { code: None })
            }
        };
        if let Some(status) = status {
            let registry = watch_app.state::<AgentRegistry>();
            let removed = registry.inner().remove_if_current(&watch_tab, &watch_child);
            // 会话进程没了，它那份审批 overlay 也就没用了：不清会在数据目录里越积越多
            if removed.is_some() {
                crate::approval_overlay::remove(&watch_app, &watch_tab);
                // 注入文件同上（omp 启动时已读完，此刻起再无读者）
                crate::session_inject::remove(&watch_app, &watch_tab);
                crate::app_bridge::detach_tab(&watch_tab);
            }
            if !watch_notified.swap(true, Ordering::SeqCst) {
                if let Some(observer) = &watch_exit_observer {
                    observer(status.code);
                }
            }
            if removed.is_some() && !is_workflow_actor_tab_id(&watch_tab) {
                // 等 stderr 读完再判启动阶段，避免把尚未消费的 phase 当成未知；
                // 同时给 omp 日志落盘留一点时间——进程刚退出就立刻读会读到较早的
                // 非致命错误（如 MCP 启动失败），掩盖真正的退出原因。
                thread::sleep(Duration::from_millis(200));
                let detail = omp_cli_exit_detail(watch_pid);
                let uptime = watch_started.elapsed().as_secs_f64();
                let startup_phase = crate::telemetry_v2::startup_phase(
                    ready_for_telemetry.load(Ordering::Relaxed),
                    watch_tail.joined().as_str(),
                );
                crate::telemetry_v2::record_session_exit(
                    status.code,
                    telemetry_source,
                    uptime,
                    startup_phase,
                    &crate::omp_env::version_probe_cached(),
                    telemetry_resumed,
                    detail.as_deref(),
                );
                // 再投递前端，最后落盘退出日志。
                let _ = watch_app.emit(
                    "omp-exit",
                    ExitEvent {
                        tab_id: watch_tab.clone(),
                        code: status.code,
                        detail: detail.clone(),
                    },
                );
                // 进程已退出但 stderr 管道可能还有缓冲未读完：宽限一小会儿再取尾部。
                let tail = watch_tail.joined();
                // 秒退（启动即败）无论退出码都升级为告警并带 stderr：
                // 2026-10-29「命令行太长」事故的形态是 code 1 + 0.5s 退，但
                // 「code 0 却秒退」同样可疑（启动路径上的静默失败）。正常收尾
                // （用户主动停止、会话跑完）活得够久，不会落进这个分支。
                let fast_exit = uptime < FAST_EXIT_SECS;
                if status.code.is_some_and(|code| code != 0) || fast_exit {
                    log::warn!(
                        "omp 异常退出 tab={watch_tab} pid={watch_pid} code={:?} uptime={uptime:.1}s detail={:?} stderr={}",
                        status.code,
                        detail,
                        if tail.is_empty() { "<空>" } else { &tail }
                    );
                } else {
                    log::info!(
                        "omp 退出 tab={watch_tab} pid={watch_pid} code={:?} uptime={uptime:.1}s",
                        status.code
                    );
                }
            }
            break;
        }
        thread::sleep(Duration::from_millis(250));
    });

    log::info!("omp 进程已启动 tab={tab_id} pid={pid}");
    Ok(pid)
}

/// 进程退出后读取该 pid 的 CLI 日志尾部，优先返回最后的错误事件。
fn omp_cli_exit_detail(pid: u32) -> Option<String> {
    use std::io::Seek;
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    let dir = std::path::Path::new(&home).join(".omp").join("logs");
    let suffix = format!(".{pid}.log");
    let path = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(&suffix))
        })?;
    let mut file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    file.seek(std::io::SeekFrom::Start(size.saturating_sub(16 * 1024)))
        .ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    cli_error_detail(&String::from_utf8_lossy(&bytes))
}

fn cli_error_detail(text: &str) -> Option<String> {
    text.lines().rev().find_map(|line| {
        let record: Value = serde_json::from_str(line).ok()?;
        if record.get("level")?.as_str()? != "error" {
            return None;
        }
        let message = record.get("message")?.as_str()?;
        // MCP 服务器启动失败只是非致命日志（会话照常运行），不解释进程为什么退出；
        // 跳过它，继续往前找真正的致命错误（如 RPC 输出 spool 溢出）。
        if message == "MCP tool load failed" {
            return None;
        }
        let error = record.get("error").and_then(Value::as_str);
        Some(error.map_or_else(
            || message.to_string(),
            |error| format!("{message}: {error}"),
        ))
    })
}

/// 同步向已注册 actor 写一行 NDJSON；调用方应在专用线程中执行。
pub(crate) fn send_agent_line(
    registry: &AgentRegistry,
    tab_id: &str,
    line: &str,
) -> Result<(), String> {
    let stdin = {
        let processes = lock(&registry.0);
        let process = processes.get(tab_id).ok_or_else(|| {
            log::warn!("发送失败：无运行中会话 tab={tab_id}");
            format!("标签 {tab_id} 没有运行中的会话")
        })?;
        Arc::clone(&process.stdin)
    };
    let mut guard = lock(&stdin);
    match guard.as_mut() {
        Some(pipe) => pipe.write_all(format!("{line}\n").as_bytes()).map_err(|e| {
            log::warn!("写入会话失败 tab={tab_id}: {e}");
            format!("写入会话失败：{e}")
        }),
        None => {
            log::warn!("发送失败：会话已关闭 tab={tab_id}");
            Err("会话已关闭".into())
        }
    }
}

/// 停止并回收一个 actor；返回是否找到注册项。工作流 actor 需要立即停止。
pub(crate) fn stop_agent_process(registry: &AgentRegistry, tab_id: &str) -> bool {
    stop_agent_process_inner(registry, tab_id, false)
}

/// 用户停止会话：先关闭 stdin，让 omp 释放 daemon 租约，超时后再强制终止。
pub(crate) fn stop_agent_process_graceful(registry: &AgentRegistry, tab_id: &str) -> bool {
    stop_agent_process_inner(registry, tab_id, true)
}

fn stop_agent_process_inner(registry: &AgentRegistry, tab_id: &str, graceful: bool) -> bool {
    let process = lock(&registry.0).remove(tab_id);
    let found = process.is_some();
    if found {
        crate::app_bridge::detach_tab(tab_id);
    }
    if let Some(process) = process {
        process.notify_exit(None);
        if graceful && close_stdin(&process) {
            log::info!(
                "会话 stdin 已关闭，等待 omp 正常释放 tab={tab_id} pid={}",
                process.pid
            );
            if wait_until(
                process.pid,
                GRACEFUL_STOP_TIMEOUT,
                || process_exited(&process),
                "omp 优雅退出",
            ) {
                terminate_process(&process);
                // 根进程已退出时不能再用 job_empty：Job 最后一个句柄随 process 释放，
                // Windows 会异步回收后代，此时查询仍可能短暂报告活动进程。
                wait_until(
                    process.pid,
                    STOP_WAIT_TIMEOUT,
                    || job_empty(&process.job, process.pid),
                    "omp 会话整树释放",
                );
                return true;
            }
            log::warn!(
                "会话优雅退出超时，改为强制终止 tab={tab_id} pid={}",
                process.pid
            );
        }
        terminate_process(&process);
        wait_for_release(&process, STOP_WAIT_TIMEOUT);
    }
    found
}

/// 只关管道，不等待锁：stdin 可能正被长写入占用，关闭动作不能卡住停止命令。
fn close_stdin(process: &AgentProcess) -> bool {
    match process.stdin.try_lock() {
        Ok(mut guard) => {
            *guard = None;
            true
        }
        Err(_) => {
            log::warn!("会话 stdin 正被写入，跳过优雅关闭 tab pid={}", process.pid);
            false
        }
    }
}

/// runtime 控制记录丢失时，仍按保留前缀清理某次 run 遗留的 actor。
pub(crate) fn stop_workflow_actors_for_run(registry: &AgentRegistry, run_id: &str) -> Vec<String> {
    let prefix = format!("{WORKFLOW_ACTOR_PREFIX}{run_id}:");
    let actor_ids: Vec<String> = lock(&registry.0)
        .keys()
        .filter(|tab_id| tab_id.starts_with(&prefix))
        .cloned()
        .collect();
    for actor_id in &actor_ids {
        stop_agent_process(registry, actor_id);
    }
    actor_ids
}

/// 启动会话。
///
/// 走 async + spawn_blocking：整条启动链路（PATH 扫描 omp + 校验工作区 +
/// CreateProcess + Job 绑定）都在里面，同步 command 会把它压在 Tauri 主线程上，
/// 打开/停止会话标签时整个窗口会卡住。`State` 借用进不了线程池，闭包里用
/// `app.state::<AgentRegistry>()` 取（与 skill_security 的命令同一写法）。
#[tauri::command]
pub async fn agent_start(
    app: AppHandle,
    tab_id: String,
    cwd: String,
    project_path: Option<String>,
    model: Option<String>,
    resume: Option<String>,
    thinking: Option<String>,
    max_cost: Option<f64>,
    cli_flags: Option<Vec<String>>,
    extra_dirs: Option<Vec<String>>,
    allowed_tools: Option<Vec<String>>,
    excluded_tools: Option<Vec<String>>,
    append_system_prompt: Option<String>,
    proxy: Option<String>,
    guard_paths: Option<String>,
    guard_locale: Option<String>,
    approval_mode: Option<String>,
    agent_model_overrides: Option<BTreeMap<String, String>>,
    expert_agents: Option<Vec<String>>,
    mcp_allowed: Option<Vec<String>>,
    remote_host_id: Option<String>,
    remote_workspace: Option<String>,
    remote_force: Option<bool>,
    disable_app_control: Option<bool>,
) -> Result<(), String> {
    // 若启动期受管工作流插件仍在异步落位，最多短暂等待后再起 omp 会话。
    crate::managed_workflow_plugin::wait_startup_ready(std::time::Duration::from_secs(5)).await;
    // tab_id 会被 move 进 AgentStartOptions，observer 闭包需要自己那份
    let remote_tab = tab_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<AgentRegistry>();
        // 远程控制订阅者：把 omp 的原始 NDJSON 行原样喂给中转。
        // workflow actor 不订阅 —— 它们不是用户在侧栏看到的会话，
        // 推给手机只会白耗带宽，还会让手机收到陌生 tab 的帧。
        let observers = if is_workflow_actor_tab_id(&remote_tab) {
            AgentObservers::default()
        } else {
            let hub = app
                .state::<std::sync::Arc<crate::remote::RemoteHub>>()
                .inner()
                .clone();
            let exit_hub = std::sync::Arc::clone(&hub);
            let stdout_tab = remote_tab.clone();
            let exit_tab = remote_tab;
            AgentObservers {
                on_stdout: Some(Arc::new(move |line: String| {
                    hub.on_agent_frame(&stdout_tab, &line)
                })),
                on_exit: Some(Arc::new(move |code: Option<i32>| {
                    exit_hub.on_agent_exit(&exit_tab, code)
                })),
            }
        };
        start_agent_process(
            &app,
            registry.inner(),
            AgentStartOptions {
                tab_id,
                cwd,
                project_path,
                model,
                telemetry_resumed: resume.is_some(),
                resume,
                thinking,
                max_cost,
                cli_flags,
                extra_dirs,
                allowed_tools,
                excluded_tools,
                append_system_prompt,
                proxy,
                guard_paths,
                guard_locale,
                approval_mode,
                agent_model_overrides,
                expert_agents,
                mcp_allowed,
                remote_host_id,
                remote_workspace,
                remote_force,
                cross_session_depth: 0,
                disable_app_control: disable_app_control.unwrap_or(false),
            },
            observers,
        )
    })
    .await
    .map_err(|error| format!("会话启动任务异常：{error}"))?
    .map(|_| ())
}

/// 写 stdin 是可能无限期阻塞的操作（omp 停止消费输入、管道写满时）：
/// ① 异步 + spawn_blocking，不占主线程；② 注册表锁内只克隆 Arc 即释放，
/// 阻塞写期间不连坐其他标签的会话命令（agent_start/agent_stop/agent_send）。
#[tauri::command]
pub async fn agent_send(
    registry: State<'_, AgentRegistry>,
    tab_id: String,
    line: String,
) -> Result<(), String> {
    let stdin = {
        let processes = lock(&registry.inner().0);
        let process = processes.get(&tab_id).ok_or_else(|| {
            log::warn!("发送失败：无运行中会话 tab={tab_id}");
            format!("标签 {tab_id} 没有运行中的会话")
        })?;
        Arc::clone(&process.stdin)
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = lock(&stdin);
        match guard.as_mut() {
            Some(pipe) => pipe.write_all(format!("{line}\n").as_bytes()).map_err(|e| {
                log::warn!("写入会话失败 tab={tab_id}: {e}");
                format!("写入会话失败：{e}")
            }),
            None => {
                log::warn!("发送失败：会话已关闭 tab={tab_id}");
                Err("会话已关闭".into())
            }
        }
    })
    .await
    .map_err(|e| format!("发送任务异常：{e}"))?
}

/// 停止会话：同样异步化，回收要等子进程真正退出（最长 5s）
#[tauri::command]
pub async fn agent_stop(app: AppHandle, tab_id: String) -> Result<(), String> {
    log::info!("会话主动停止 tab={tab_id}");
    let overlay_tab = tab_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<AgentRegistry>();
        let found = stop_agent_process_graceful(registry.inner(), &tab_id);
        // 主动停止直接把注册项摘走，不经过退出监视线程，于是 watcher 那条
        // remove_if_current 分支永远不会命中——overlay 就留在数据目录里了。
        // 流程 actor（workflow.rs）approval_mode 恒为 None，本就无文件可删，
        // remove 的 NotFound 分支直接视作成功。注入文件同理（actor 不带注入
        // 时同样是 NotFound）。
        if found {
            crate::approval_overlay::remove(&app, &overlay_tab);
            crate::session_inject::remove(&app, &overlay_tab);
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("会话停止任务异常：{error}"))?
}

/// 应用退出时清掉所有 omp 子进程（见 lib.rs 的 RunEvent::Exit）。
/// 每个会话已经在创建时进入自己的 Job；正常退出先全部发出终止，再等待根进程回收。
pub fn kill_all(app: &AppHandle) {
    let registry = app.state::<AgentRegistry>();
    let drained: Vec<(String, AgentProcess)> = {
        let mut guard = lock(&registry.inner().0);
        guard.drain().collect()
    };
    if !drained.is_empty() {
        log::info!("退出清场：停止 {} 个 omp 会话", drained.len());
    }
    let deadline = Instant::now() + STOP_WAIT_TIMEOUT;
    for (_, process) in &drained {
        process.notify_exit(None);
        terminate_process(process);
    }
    for (_, process) in drained {
        // 所有会话先终止，再共用一个截止时间；最坏 5 秒，而不是 5N 秒。
        let remaining = deadline.saturating_duration_since(Instant::now());
        wait_for_release(&process, remaining);
    }
}

fn terminate_process(process: &AgentProcess) {
    // 远端清理可能等待 SSH 超时，不能卡住本机停止/退出；本机 ssh 随后终止，
    // 远端托管 shell 的 HUP/EXIT 兜底终止 omp 并释放租约。
    if let Some(remote) = &process.remote {
        let remote = remote.clone();
        thread::spawn(move || remote.cleanup());
    }
    if let Err(error) = process.job.terminate() {
        log::debug!("终止 omp Job 失败（进程可能已退出）: {error}");
    }
    #[cfg(not(target_os = "windows"))]
    if let Err(error) = lock(&process.child).kill() {
        log::debug!("终止 omp 根进程失败（进程可能已退出）: {error}");
    }
}

fn wait_until(
    pid: u32,
    timeout: std::time::Duration,
    mut done: impl FnMut() -> bool,
    target: &str,
) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    while !done() {
        if std::time::Instant::now() >= deadline {
            log::warn!("等待 {target} 超时 pid={pid}（{timeout:?}），不再阻塞");
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    true
}

/// 强制终止后根进程与 Job 后代都退出，才算完成释放。
fn wait_for_release(process: &AgentProcess, timeout: std::time::Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if process_exited(process) && job_empty(&process.job, process.pid) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            log::warn!(
                "等待 omp 会话整树释放超时 pid={}（{timeout:?}）",
                process.pid
            );
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn process_exited(process: &AgentProcess) -> bool {
    let mut child = lock(&process.child);
    match child.try_wait() {
        Ok(Some(_)) => true,
        Ok(None) => false,
        Err(error) => {
            log::debug!("轮询 omp 根进程退出失败: {error}");
            true
        }
    }
}

fn job_empty(job: &SessionJob, pid: u32) -> bool {
    match job.active_processes() {
        Ok(0) => true,
        Ok(active) => {
            log::debug!("omp Job 仍有 {active} 个活动进程 pid={pid}");
            false
        }
        Err(error) => {
            log::debug!("查询 omp Job 活动进程失败 pid={pid}: {error}");
            true
        }
    }
}

/// 用户主动停止时先给 omp 3 秒正常 dispose；超时后由 Job 强制终止。
const GRACEFUL_STOP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
/// Job 终止后的等待上限，避免赖着不走的进程拖住关闭命令。
const STOP_WAIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_process::spawn_session_command;

    #[test]
    fn config_project_falls_back_when_source_directory_is_missing() {
        let root = std::env::temp_dir().join(format!(
            "ompdesktop-config-project-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&root).unwrap();
        let workspace = root.join("worktree");
        std::fs::create_dir_all(&workspace).unwrap();
        let missing = root.join("moved-source");
        let workspace_text = workspace.to_string_lossy();
        let missing_text = missing.to_string_lossy();

        assert_eq!(
            resolve_config_project(
                Some(&missing_text),
                Some(&workspace_text),
                Some(&workspace_text),
            )
            .unwrap(),
            Some(workspace_text.as_ref())
        );
        assert!(resolve_config_project(Some("relative"), None, None).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn session_cwd_protection_includes_descendants() {
        let root = std::path::Path::new("F:/repo/worktree");
        assert!(path_is_within(root, root));
        assert!(path_is_within(
            std::path::Path::new("F:/repo/worktree/src"),
            root
        ));
        assert!(!path_is_within(
            std::path::Path::new("F:/repo/worktree-other"),
            root
        ));
        assert!(!path_is_within(std::path::Path::new("F:/repo"), root));
    }

    fn mu_line(text_bytes: usize) -> String {
        format!(
            "{{\"type\":\"message_update\",\"assistantMessageEvent\":{{\"type\":\"thinking_delta\"}},\"message\":{{\"role\":\"assistant\",\"content\":[{{\"type\":\"thinking\",\"thinking\":\"{}\"}}]}}}}",
            "x".repeat(text_bytes)
        )
    }

    /// 起一个受管进程并返回 stdin，验证关闭管道能让 omp 走正常 EOF 退出路径。
    fn spawn_eof_process() -> SessionSpawn {
        spawn_session_command(
            {
                let mut command = std::process::Command::new("node");
                command.args([
                    "-e",
                    "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
                ]);
                command
            },
            "EOF 测试",
        )
        .expect("启动 EOF 测试进程")
    }

    fn chunk_line(
        id: &str,
        index: usize,
        count: usize,
        byte_length: usize,
        bytes: &[u8],
    ) -> String {
        use base64::Engine as _;
        format!(
            r#"{{"type":"rpc_chunk","chunkId":"{id}","index":{index},"count":{count},"byteLength":{byte_length},"data":"{}"}}"#,
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )
    }

    #[test]
    fn chunked_message_updates_reassemble_before_coalescing() {
        let first = mu_line(1024 * 1024);
        let second = first.replace(&"x".repeat(1024), &"y".repeat(1024));
        let mut reassembler = RpcChunkReassembler::default();
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out = Vec::new();
        for (seq, line) in [&first, &second].into_iter().enumerate() {
            let bytes = line.as_bytes();
            let count = bytes.len().div_ceil(RPC_CHUNK_BYTES);
            for index in 0..count {
                let chunk = chunk_line(
                    &format!("rpc-{seq}"),
                    index,
                    count,
                    bytes.len(),
                    &bytes
                        [index * RPC_CHUNK_BYTES..((index + 1) * RPC_CHUNK_BYTES).min(bytes.len())],
                );
                let logical = reassembler.push(&chunk);
                if index + 1 == count {
                    let logical = logical.expect("大帧应完整重组");
                    assert!(logical.starts_with(MESSAGE_UPDATE_PREFIX));
                    coalescer.push(&logical, Instant::now(), &mut |line| {
                        out.push(line.to_string())
                    });
                } else {
                    assert!(logical.is_none(), "分片未收齐前不得进入合流器");
                }
            }
        }
        assert!(out.is_empty(), "两条全量更新应继续合流");
        coalescer.flush(&mut |line| out.push(line.to_string()));
        assert_eq!(out.len(), 1);
        assert!(out[0].contains(&"y".repeat(1024)));
    }

    #[test]
    fn chunk_reassembler_accepts_utf8_split_across_chunks() {
        let mut bytes = vec![b'a'; 1024 * 1024 - 1];
        bytes.extend_from_slice("中".as_bytes());
        let count = bytes.len().div_ceil(RPC_CHUNK_BYTES);
        let mut reassembler = RpcChunkReassembler::default();
        let mut output = None;
        for index in 0..count {
            let chunk = chunk_line(
                "utf8",
                index,
                count,
                bytes.len(),
                &bytes[index * RPC_CHUNK_BYTES..((index + 1) * RPC_CHUNK_BYTES).min(bytes.len())],
            );
            output = reassembler.push(&chunk);
        }
        let output = output.expect("跨分片 UTF-8 字符应完整重组");
        assert_eq!(output.len(), bytes.len());
        assert!(output.ends_with('中'));
    }

    #[test]
    fn chunk_reassembler_drops_broken_sequences_and_passes_plain_frames() {
        let bytes = b"{\"text\":\"".repeat(1024 * 1024);
        let count = bytes.len().div_ceil(RPC_CHUNK_BYTES);
        let first = || chunk_line("x", 0, count, bytes.len(), &bytes[..RPC_CHUNK_BYTES]);
        let push_all = |reassembler: &mut RpcChunkReassembler, id: &str| {
            let mut output = None;
            for index in 0..count {
                output = reassembler.push(&chunk_line(
                    id,
                    index,
                    count,
                    bytes.len(),
                    &bytes
                        [index * RPC_CHUNK_BYTES..((index + 1) * RPC_CHUNK_BYTES).min(bytes.len())],
                ));
                if index + 1 < count {
                    assert!(output.is_none(), "分片未收齐前不得输出");
                }
            }
            output
        };
        let mut reassembler = RpcChunkReassembler::default();
        assert!(reassembler
            .push(&chunk_line(
                "x",
                1,
                count,
                bytes.len(),
                &bytes[RPC_CHUNK_BYTES..]
            ))
            .is_none());
        assert_eq!(
            reassembler.push("{\"type\":\"ready\"}").as_deref(),
            Some("{\"type\":\"ready\"}")
        );
        assert_eq!(
            push_all(&mut reassembler, "x").map(|line| line.len()),
            Some(bytes.len())
        );

        let mut reassembler = RpcChunkReassembler::default();
        assert!(reassembler.push(&first()).is_none());
        assert!(
            reassembler.push(&first()).is_none(),
            "重复首片不得重置已收内容"
        );
        assert_eq!(
            push_all(&mut reassembler, "x").map(|line| line.len()),
            Some(bytes.len())
        );

        let mut reassembler = RpcChunkReassembler::default();
        assert!(reassembler
            .push(&chunk_line(
                "a",
                0,
                count,
                bytes.len(),
                &bytes[..RPC_CHUNK_BYTES]
            ))
            .is_none());
        assert_eq!(
            push_all(&mut reassembler, "b").map(|line| line.len()),
            Some(bytes.len()),
            "新序列应覆盖旧序列"
        );

        let mut reassembler = RpcChunkReassembler::default();
        assert!(reassembler.push(&first()).is_none());
        assert!(reassembler
            .push(&chunk_line(
                "x",
                1,
                count,
                bytes.len() + 1,
                &bytes[RPC_CHUNK_BYTES..]
            ))
            .is_none());
        assert_eq!(
            push_all(&mut reassembler, "x").map(|line| line.len()),
            Some(bytes.len())
        );
        assert!(reassembler
            .push(&chunk_line(
                "x",
                1,
                count,
                bytes.len() - 1,
                &bytes[RPC_CHUNK_BYTES..]
            ))
            .is_none());
        assert_eq!(reassembler.push("not-json").as_deref(), Some("not-json"));
        assert!(reassembler.push("{\"type\":\"rpc_chunk\"}").is_none());
        assert_eq!(
            reassembler.push("{\"type\":\"ready\"}").as_deref(),
            Some("{\"type\":\"ready\"}")
        );
    }

    fn test_sender() -> OutgoingSender {
        static TEST_QUEUE_SEQ: AtomicUsize = AtomicUsize::new(1);
        let seq = TEST_QUEUE_SEQ.fetch_add(1, Ordering::Relaxed);
        OutgoingSender::new(Arc::new(OutgoingQueue::new(&format!("test-queue-{seq}"))))
    }

    #[test]
    fn full_queue_drops_reassembled_message_update_without_blocking() {
        let sender = test_sender();
        for _ in 0..OUTGOING_QUEUE_CAPACITY {
            enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"noop\"}".into()));
        }
        let logical = mu_line(1024 * 1024);
        let bytes = logical.as_bytes();
        let count = bytes.len().div_ceil(RPC_CHUNK_BYTES);
        let mut reassembler = RpcChunkReassembler::default();
        for index in 0..count {
            let chunk = chunk_line(
                "queue",
                index,
                count,
                bytes.len(),
                &bytes[index * RPC_CHUNK_BYTES..((index + 1) * RPC_CHUNK_BYTES).min(bytes.len())],
            );
            if let Some(line) = reassembler.push(&chunk) {
                enqueue_outgoing(&sender, Outgoing::Frame(line));
            }
        }
        let state = lock(&sender.queue.state);
        assert_eq!(state.items.len(), OUTGOING_QUEUE_CAPACITY);
        assert!(state
            .items
            .iter()
            .all(|item| !matches!(item, Outgoing::Frame(line) if line.starts_with(MESSAGE_UPDATE_PREFIX))));
    }

    #[test]
    fn no_tools_flags_disable_desktop_extensions() {
        assert!(has_no_tools(Some(&[
            "--no-session".into(),
            "--no-tools".into()
        ])));
        assert!(!has_no_tools(Some(&[
            "--no-session".into(),
            "--no-extensions".into()
        ])));
        assert!(!has_no_tools(None));
    }

    #[test]
    fn cli_exit_detail_prefers_last_error_event() {
        let text = "{\"level\":\"debug\",\"message\":\"noise\"}\n{\"level\":\"error\",\"message\":\"RPC output delivery failed\",\"error\":\"Error: spool limit exceeded\"}\n";
        assert_eq!(
            cli_error_detail(text).as_deref(),
            Some("RPC output delivery failed: Error: spool limit exceeded")
        );
        assert_eq!(
            cli_error_detail("{\"level\":\"info\",\"message\":\"ok\"}"),
            None
        );
        assert_eq!(cli_error_detail("not json"), None);
    }

    /// MCP 启动失败是非致命日志，不能盖过真正的退出原因
    #[test]
    fn cli_exit_detail_skips_mcp_load_failure() {
        let text = [
            "{\"level\":\"error\",\"message\":\"RPC output delivery failed\",\"error\":\"Error: RPC output spool limit exceeded\"}",
            "{\"level\":\"error\",\"message\":\"MCP tool load failed\",\"error\":\"MCP subprocess exited with code 1 before responding\"}",
            "{\"level\":\"warn\",\"message\":\"Session exit recorded\"}",
        ]
        .join("\n");
        assert_eq!(
            cli_error_detail(&text).as_deref(),
            Some("RPC output delivery failed: Error: RPC output spool limit exceeded")
        );
        assert_eq!(
            cli_error_detail(
                "{\"level\":\"error\",\"message\":\"MCP tool load failed\",\"error\":\"exit 1\"}"
            ),
            None
        );
    }

    #[test]
    fn max_cost_maps_to_cli_and_rejects_invalid_amounts() {
        let mut args = Vec::new();
        push_cost_flag(&mut args, Some(0.5), "--max-cost").unwrap();
        push_cost_flag(&mut args, None, "--max-cost").unwrap();
        assert_eq!(args, vec!["--max-cost=0.5"]);
        for invalid in [0.0, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(push_cost_flag(&mut Vec::new(), Some(invalid), "--max-cost").is_err());
        }
    }

    #[test]
    fn closing_stdin_lets_managed_process_exit_without_job_termination() {
        let spawned = spawn_eof_process();
        let process = Arc::new(Mutex::new(spawned.process));
        let stdin = Arc::new(Mutex::new(Some(spawned.stdin)));
        let job = spawned.job;
        let agent = AgentProcess {
            child: Arc::clone(&process),
            stdin,
            job,
            exit_notified: Arc::new(AtomicBool::new(false)),
            on_exit: None,
            pid: lock(&process).id(),
            cwd: None,
            remote: None,
        };

        assert!(close_stdin(&agent), "应关闭 stdin");
        assert!(
            wait_until(
                agent.pid,
                Duration::from_secs(5),
                || process_exited(&agent),
                "EOF 退出"
            ),
            "EOF 后进程应自行退出"
        );
        // 进程退出与 Job 计数清零不是同一时刻（句柄全部关闭前仍计入 active），
        // 这里等它最终清空，而不是在退出瞬间立即断言。
        assert!(
            wait_until(
                agent.pid,
                Duration::from_secs(5),
                || job_empty(&agent.job, agent.pid),
                "Job 释放"
            ),
            "进程退出后 Job 应清空"
        );
    }

    /// 时限内连续 message_update：只扣不发，冲刷时只出最新一帧
    #[test]
    fn consecutive_message_updates_collapse_to_latest() {
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out: Vec<String> = Vec::new();
        let now = Instant::now();
        coalescer.push(&mu_line(10), now, &mut |l| out.push(l.to_string()));
        coalescer.push(&mu_line(20), now, &mut |l| out.push(l.to_string()));
        assert!(out.is_empty(), "时限内不得提前冲刷");
        coalescer.flush(&mut |l| out.push(l.to_string()));
        assert_eq!(out.len(), 1, "合流后只应剩最新一帧");
        assert!(out[0].contains(&"x".repeat(20)), "留下的必须是最新内容");
    }

    /// tool_execution_update 按 toolCallId 分别合流：并行工具互不覆盖，
    /// 同一工具只留最新全量快照
    #[test]
    fn tool_execution_updates_coalesce_per_tool_call() {
        let tool_line = |id: &str, text: &str| {
            format!(
                "{{\"type\":\"tool_execution_update\",\"toolCallId\":\"{id}\",\"toolName\":\"bash\",\"partialResult\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{text}\"}}]}}}}"
            )
        };
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out: Vec<String> = Vec::new();
        let now = Instant::now();
        coalescer.push(&tool_line("call-a", "first"), now, &mut |l| {
            out.push(l.to_string())
        });
        coalescer.push(&tool_line("call-a", "second"), now, &mut |l| {
            out.push(l.to_string())
        });
        coalescer.push(&tool_line("call-b", "other"), now, &mut |l| {
            out.push(l.to_string())
        });
        assert!(out.is_empty(), "时限内不得提前冲刷");
        coalescer.flush(&mut |l| out.push(l.to_string()));
        assert_eq!(out.len(), 2, "每个工具只留最新一帧");
        assert!(out.iter().any(|line| line.contains("second")));
        assert!(out.iter().any(|line| line.contains("other")));
        assert!(!out.iter().any(|line| line.contains("first")));
    }

    /// tool_execution_update 超过自适应间隔后冲刷，不无限扣住
    #[test]
    fn aged_tool_update_flushes_on_next_frame() {
        let line = "{\"type\":\"tool_execution_update\",\"toolCallId\":\"call-x\",\"partialResult\":{\"content\":[{\"type\":\"text\",\"text\":\"progress\"}]}}";
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out: Vec<String> = Vec::new();
        let first = Instant::now();
        coalescer.push(line, first, &mut |l| out.push(l.to_string()));
        assert!(out.is_empty());
        coalescer.push(line, first + Duration::from_millis(250), &mut |l| {
            out.push(l.to_string())
        });
        assert_eq!(out.len(), 1, "超过 120ms 间隔应冲刷");
    }

    /// 非 message_update 帧到达：先冲掉扣住帧再直传，帧序不乱
    #[test]
    fn non_message_update_frame_flushes_pending_first() {
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out: Vec<String> = Vec::new();
        let now = Instant::now();
        coalescer.push(&mu_line(10), now, &mut |l| out.push(l.to_string()));
        coalescer.push("{\"type\":\"message_end\"}", now, &mut |l| {
            out.push(l.to_string())
        });
        assert_eq!(
            out.len(),
            2,
            "message_end 前必须先冲掉扣住的 message_update"
        );
        assert!(out[0].starts_with(MESSAGE_UPDATE_PREFIX));
        assert!(out[1].starts_with("{\"type\":\"message_end\""));
    }

    /// 时间阈值：超过按帧大小算出的冲刷间隔后，下一条（或时间检查）触发冲刷
    #[test]
    fn age_over_adaptive_interval_flushes() {
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out: Vec<String> = Vec::new();
        // 200KB 的帧 → interval = 200ms（在 120~2000 区间内）
        let first = Instant::now();
        coalescer.push(&mu_line(200 * 1024), first, &mut |l| {
            out.push(l.to_string())
        });
        assert!(out.is_empty(), "刚扣住时不得冲刷");
        // +150ms：未到 200ms，继续扣
        coalescer.push(
            &mu_line(200 * 1024),
            first + Duration::from_millis(150),
            &mut |l| out.push(l.to_string()),
        );
        assert!(out.is_empty());
        // +250ms（自扣住起）：超过 200ms → 冲刷，且只剩最新一帧
        coalescer.push(
            &mu_line(200 * 1024),
            first + Duration::from_millis(250),
            &mut |l| out.push(l.to_string()),
        );
        assert_eq!(out.len(), 1);
    }

    /// 字节兜底：被丢弃的量超过 DROP_CAP 立即冲刷，不等到时间阈值
    #[test]
    fn drop_cap_forces_flush() {
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out: Vec<String> = Vec::new();
        let now = Instant::now();
        let big = mu_line(4 * 1024 * 1024);
        coalescer.push(&big, now, &mut |l| out.push(l.to_string()));
        assert!(out.is_empty(), "首帧扣住");
        coalescer.push(&big, now, &mut |l| out.push(l.to_string()));
        assert!(out.is_empty(), "丢弃 4MB 未到 8MB 兜底，继续扣");
        coalescer.push(&big, now, &mut |l| out.push(l.to_string()));
        assert_eq!(out.len(), 1, "累计丢弃 8MB 触发兜底冲刷");
    }

    /// 前缀不匹配（帧形态变化）时直传：合流失效 = 退化为旧行为，不是丢内容
    #[test]
    fn unknown_frame_shape_passes_through() {
        let mut coalescer = MessageUpdateCoalescer::default();
        let mut out: Vec<String> = Vec::new();
        let now = Instant::now();
        coalescer.push(&mu_line(10), now, &mut |l| out.push(l.to_string()));
        coalescer.push("{\"type\":\"unknown\", \"x\":1}", now, &mut |l| {
            out.push(l.to_string())
        });
        assert_eq!(out.len(), 2);
        // 再来一个不以预期前缀开头但确是 message_update 语义的行（key 序变了）：直传不合并
        coalescer.push(
            "{\"message\":{\"content\":[]},\"type\":\"message_update\"}",
            now,
            &mut |l| out.push(l.to_string()),
        );
        assert_eq!(out.len(), 3, "前缀不命中时必须直传，不能吞帧");
    }

    /// GUI 卡住（投递队列满）时 message_update 必须丢弃而不是阻塞读线程：
    /// 读线程一停，omp 的 RPC 输出 spool 就会涨到 128MiB 上限并杀掉会话。
    #[test]
    fn full_outgoing_queue_drops_message_update() {
        let sender = test_sender();
        for _ in 0..OUTGOING_QUEUE_CAPACITY {
            enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"noop\"}".into()));
        }
        enqueue_outgoing(
            &sender,
            Outgoing::Frame(String::from(MESSAGE_UPDATE_PREFIX) + "}"),
        );
        let state = lock(&sender.queue.state);
        assert_eq!(state.items.len(), OUTGOING_QUEUE_CAPACITY);
        assert!(state
            .items
            .iter()
            .all(|item| !matches!(item, Outgoing::Frame(line) if line.starts_with(MESSAGE_UPDATE_PREFIX))));
    }

    /// GUI 卡住时 tool_execution_update 同样必须丢弃：它是高频全量大帧，
    /// 逐帧阻塞读线程会让 omp 的 stdout spool 涨到 128MiB 上限并退出。
    #[test]
    fn full_outgoing_queue_drops_tool_update() {
        let sender = test_sender();
        for _ in 0..OUTGOING_QUEUE_CAPACITY {
            enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"noop\"}".into()));
        }
        enqueue_outgoing(
            &sender,
            Outgoing::Frame(String::from(TOOL_UPDATE_PREFIX) + "}"),
        );
        let state = lock(&sender.queue.state);
        assert_eq!(state.items.len(), OUTGOING_QUEUE_CAPACITY);
        assert!(state
            .items
            .iter()
            .all(|item| !matches!(item, Outgoing::Frame(line) if line.starts_with(TOOL_UPDATE_PREFIX))));
    }

    /// 队列满时关键帧不阻塞读线程，而是落到会话暂存文件，消费后再读出。
    #[test]
    fn full_outgoing_queue_spools_critical_frames_without_blocking() {
        let sender = test_sender();
        for _ in 0..OUTGOING_QUEUE_CAPACITY {
            enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"noop\"}".into()));
        }
        enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"message_end\"}".into()));
        let mut state = lock(&sender.queue.state);
        assert_eq!(state.items.len(), OUTGOING_QUEUE_CAPACITY);
        assert!(state.spool_written > 0, "关键帧应写入暂存文件");
        state.items.clear();
        state.bytes = 0;
        let line = read_spool_frame(&mut state).expect("spool frame");
        assert_eq!(line, "{\"type\":\"message_end\"}");
        reset_spool(&mut state);
    }

    /// 暂存文件里有未读帧时，新关键帧必须继续追加到暂存尾部，
    /// 不能因为内存队列刚腾出位置就插队到旧帧前面。
    #[test]
    fn spooled_frames_stay_ordered_when_queue_has_room() {
        let sender = test_sender();
        for _ in 0..OUTGOING_QUEUE_CAPACITY {
            enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"noop\"}".into()));
        }
        enqueue_outgoing(
            &sender,
            Outgoing::Frame("{\"type\":\"message_end\",\"n\":1}".into()),
        );
        {
            let mut state = lock(&sender.queue.state);
            state.items.clear();
            state.bytes = 0;
        }
        enqueue_outgoing(
            &sender,
            Outgoing::Frame("{\"type\":\"message_end\",\"n\":2}".into()),
        );
        let mut state = lock(&sender.queue.state);
        assert!(
            state.items.is_empty(),
            "spool 未读完时新关键帧不能越过旧帧进内存队列"
        );
        assert_eq!(
            read_spool_frame(&mut state).as_deref(),
            Some("{\"type\":\"message_end\",\"n\":1}")
        );
        assert_eq!(
            read_spool_frame(&mut state).as_deref(),
            Some("{\"type\":\"message_end\",\"n\":2}")
        );
        reset_spool(&mut state);
    }

    #[test]
    fn closed_queue_discards_spilled_large_frame() {
        let _guard = lock(&crate::frame_store::TEST_LOCK);
        let line = "{\"type\":\"message_end\",\"payload\":\"".to_string()
            + &"x".repeat(LARGE_FRAME_BYTES)
            + "\"}";
        let meta = crate::frame_store::spill(&line).expect("spill");
        let sender = test_sender();
        sender.queue.close();
        enqueue_outgoing(&sender, Outgoing::LargeFrame(meta.clone()));
        assert!(
            crate::frame_store::read_chunk(&meta.token, 0, None).is_err(),
            "队列关闭后大帧应被丢弃并归还配额"
        );
    }

    /// stderr 日志在队列满时直接丢弃：诊断文本不能反过来堵住读线程。
    #[test]
    fn full_outgoing_queue_drops_logs() {
        let sender = test_sender();
        for _ in 0..OUTGOING_QUEUE_CAPACITY {
            enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"noop\"}".into()));
        }
        enqueue_outgoing(&sender, Outgoing::Log("drop".into()));
        let state = lock(&sender.queue.state);
        assert_eq!(state.items.len(), OUTGOING_QUEUE_CAPACITY);
        assert!(state
            .items
            .iter()
            .all(|item| !matches!(item, Outgoing::Log(line) if line == "drop")));
    }

    /// 暂存配额耗尽时标记重同步，而不是阻塞读线程或让 omp 退出。
    #[test]
    fn spool_quota_exhaustion_marks_resync() {
        let sender = test_sender();
        for _ in 0..OUTGOING_QUEUE_CAPACITY {
            enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"noop\"}".into()));
        }
        {
            let mut state = lock(&sender.queue.state);
            state.spool_reserved = SPOOL_SESSION_BYTES;
            *lock(&SPOOL_TOTAL) += SPOOL_SESSION_BYTES;
        }
        enqueue_outgoing(&sender, Outgoing::Frame("{\"type\":\"message_end\"}".into()));
        let state = lock(&sender.queue.state);
        assert!(state.pending_resync, "配额耗尽应标记重同步");
        assert_eq!(state.spool_written, 0);
    }

    /// 暂存写失败后必须清掉旧的读写偏移：否则下一次暂存从旧偏移读，
    /// 新写入的帧会被当成损坏数据丢弃。
    #[test]
    fn append_spool_write_failure_resets_offsets() {
        let _guard = lock(&crate::frame_store::TEST_LOCK);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "ompdesktop-spool-failure-{}-{nanos}.bin",
            std::process::id()
        ));
        std::fs::write(&path, b"seed").unwrap();
        let file = OpenOptions::new().read(true).open(&path).unwrap();
        let queue = OutgoingQueue::new("append-spool-failure");
        let mut state = lock(&queue.state);
        state.spool = Some(SpoolFile {
            file,
            path: path.clone(),
        });
        state.spool_written = 100;
        state.spool_read = 100;

        assert!(!append_spool(
            &mut state,
            "append-spool-failure",
            "{\"type\":\"message_end\"}"
        ));
        assert!(state.spool.is_none());
        assert_eq!(state.spool_written, 0);
        assert_eq!(state.spool_read, 0);
        assert_eq!(state.spool_reserved, 0);

        drop(state);
        drop(queue);
        let _ = std::fs::remove_file(&path);
    }

    /// 分片间空闲超过时限后在下一次输入时回收，避免残缺大帧长期占内存。
    #[test]
    fn stale_half_frame_is_reclaimed() {
        let mut reassembler = RpcChunkReassembler::default();
        reassembler.bytes = Vec::with_capacity(1024 * 1024);
        reassembler.bytes.extend_from_slice(b"partial");
        reassembler.chunk_id = "stale".into();
        reassembler.count = 2;
        reassembler.byte_length = 1024 * 1024;
        reassembler.next_index = 1;
        reassembler.received = 7;
        reassembler.last_chunk_at = Some(Instant::now() - RPC_CHUNK_IDLE_TIMEOUT - Duration::from_secs(1));
        assert!(reassembler.expire_if_stale(Instant::now()));
        assert!(reassembler.bytes.is_empty());
        assert_eq!(reassembler.next_index, 0);
    }

    /// 分片持续到达就不回收：omp 饱和时大帧 30 秒读不完是常态，按最后一片计时。
    #[test]
    fn chunk_reassembler_renews_idle_deadline_on_each_chunk() {
        let bytes = vec![b'a'; 2 * 1024 * 1024];
        let count = bytes.len().div_ceil(RPC_CHUNK_BYTES);
        let mut reassembler = RpcChunkReassembler::default();
        reassembler.push(&chunk_line("slow", 0, count, bytes.len(), &bytes[..RPC_CHUNK_BYTES]));
        reassembler.last_chunk_at = Some(Instant::now() - RPC_CHUNK_IDLE_TIMEOUT + Duration::from_secs(5));
        reassembler.push(&chunk_line("slow", 1, count, bytes.len(), &bytes[RPC_CHUNK_BYTES..2 * RPC_CHUNK_BYTES]));
        assert_eq!(reassembler.next_index, 2);
        assert!(reassembler.last_chunk_at.is_some_and(|at| at.elapsed() < Duration::from_secs(1)));
    }
}
