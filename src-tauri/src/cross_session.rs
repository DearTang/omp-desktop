//! 跨项目会话协作桥接：允许项目 A 的会话主动发起或复用项目 B 的桌面端可见会话、
//! 下发任务、等待回合结果返回并在本地验证后继续多轮修复。
//!
//! 架构复用现有基础设施：
//! - 扩展分发复用 `path_guard.rs` 模式（`include_str!` 内嵌 + 写入 `app_data/omp/cross-session.js`
//!   + `--extension=<路径>` 挂载），不污染用户的 `~/.omp` 目录；
//! - 本地通信复用 `zcode_proxy.rs` 的进程内 axum 服务，仅绑定 `127.0.0.1:0` + 每进程随机 Bearer Token；
//! - B 会话进程直接走 `agent::start_agent_process`，挂 observer 收集本轮回复与改动文件，
//!   同时发出 `cross-session://started` 事件让前端通过 `OmpSession.attach` 挂入侧栏与运行中会话列表。
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::agent::{
    send_agent_line, start_agent_process, stop_agent_process_graceful, AgentObservers,
    AgentRegistry, AgentStartOptions,
};
use crate::approval_overlay;
use crate::desktop_sessions;
use crate::file_storage::atomic_write;
use crate::lock_util::lock;

const EXTENSION_SOURCE: &str = include_str!("ompdesktop_cross_session.js");
static EXTENSION_SOURCE_LF: LazyLock<String> =
    LazyLock::new(|| EXTENSION_SOURCE.replace("\r\n", "\n"));

pub const URL_ENV_KEY: &str = "OMP_DESKTOP_CROSS_SESSION_URL";
pub const TOKEN_ENV_KEY: &str = "OMP_DESKTOP_CROSS_SESSION_TOKEN";
pub const SOURCE_TAB_ENV_KEY: &str = "OMP_DESKTOP_CROSS_SESSION_TAB";
pub const DEPTH_ENV_KEY: &str = "OMP_DESKTOP_CROSS_SESSION_DEPTH";
pub const MAX_DEPTH_ENV_KEY: &str = "OMP_DESKTOP_CROSS_SESSION_MAX_DEPTH";

/// 默认允许的最大嵌套深度：1 表示 A 可发起 B，B 不得继续发起 C 或回调 A。
pub const DEFAULT_MAX_DEPTH: u32 = 1;
/// 单轮默认等待上限（秒）与硬上限（秒）。
const DEFAULT_TURN_TIMEOUT_SECS: u64 = 600;
const MAX_TURN_TIMEOUT_SECS: u64 = 1800;
const MIN_TURN_TIMEOUT_SECS: u64 = 10;
const INIT_READY_TIMEOUT: Duration = Duration::from_secs(45);
const FRAME_POLL_INTERVAL: Duration = Duration::from_millis(200);
const CROSS_SESSION_EVENT_STARTED: &str = "cross-session://started";
const CROSS_SESSION_EVENT_AWAITING_UI: &str = "cross-session://awaiting-ui";

static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);
static TURN_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredProject {
    pub path: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossSessionConfig {
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// `inherit`（默认继承发起方会话当前档位）| `edit` | `confirm` | `plan` | `full`
    #[serde(default = "default_mode")]
    pub default_mode: String,
    #[serde(default = "default_output_language")]
    pub output_language: String,
    #[serde(default)]
    pub projects: Vec<RegisteredProject>,
}

fn default_enabled() -> bool {
    true
}

fn default_mode() -> String {
    "inherit".to_string()
}

fn default_output_language() -> String {
    "zh".to_string()
}

impl Default for CrossSessionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            default_mode: default_mode(),
            output_language: default_output_language(),
            projects: Vec::new(),
        }
    }
}

enum CrossFrameEvent {
    Frame(String),
    Exit(Option<i32>),
}

struct ManagedCrossSession {
    tab_id: String,
    cwd: String,
    title: String,
    source_tab_id: String,
    session_file: Mutex<String>,
    exited: AtomicBool,
    /// 同一协作会话串行跑回合；Some 时表示正在执行回合或初始化握手。
    active_waiter: Mutex<Option<mpsc::SyncSender<CrossFrameEvent>>>,
}

impl ManagedCrossSession {
    fn is_busy(&self) -> bool {
        lock(&self.active_waiter).is_some()
    }

    fn is_exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    fn session_file_snapshot(&self) -> String {
        lock(&self.session_file).clone()
    }
}

struct BridgeRuntime {
    app: AppHandle,
    token: String,
    port: u16,
    sessions: Mutex<HashMap<String, Arc<ManagedCrossSession>>>,
}

/// 跨项目配置独立于异步监听句柄：前端在启动瞬间同步项目列表时不会因端口尚未 bind 而丢数据。
static CONFIG: LazyLock<Mutex<CrossSessionConfig>> =
    LazyLock::new(|| Mutex::new(CrossSessionConfig::default()));
static BRIDGE: OnceLock<Arc<BridgeRuntime>> = OnceLock::new();

fn extension_file() -> &'static str {
    "omp/cross-session.js"
}

pub fn extension_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?;
    Ok(dir.join(extension_file()))
}

pub fn ensure_extension(app: &AppHandle) -> Result<PathBuf, String> {
    let path = extension_path(app)?;
    let dir = path.parent().ok_or("跨项目扩展路径缺少父目录")?;
    fs::create_dir_all(dir).map_err(|err| format!("创建跨项目扩展目录失败：{err}"))?;
    if fs::read_to_string(&path)
        .map(|old| old == EXTENSION_SOURCE_LF.as_str())
        .unwrap_or(false)
    {
        return Ok(path);
    }
    atomic_write(&path, EXTENSION_SOURCE_LF.as_bytes())
        .map_err(|err| format!("写入跨项目扩展失败：{err}"))?;
    Ok(path)
}

fn generate_token() -> String {
    let mut bytes = [0u8; 24];
    rand::Rng::fill_bytes(&mut rand::rng(), &mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 应用启动时落盘扩展并起本地 axum 桥接服务（仅绑 127.0.0.1 随机端口）。
pub fn initialize(app: AppHandle) {
    if let Err(error) = ensure_extension(&app) {
        log::warn!("跨项目协作扩展落盘失败（跨项目工具不可用）：{error}");
    }
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::bind("127.0.0.1:0").await {
            Ok(listener) => listener,
            Err(error) => {
                log::warn!("跨项目协作本地服务绑定失败：{error}");
                return;
            }
        };
        let port = match listener.local_addr() {
            Ok(addr) => addr.port(),
            Err(error) => {
                log::warn!("读取跨项目协作服务端口失败：{error}");
                return;
            }
        };
        let runtime = Arc::new(BridgeRuntime {
            app,
            token: generate_token(),
            port,
            sessions: Mutex::new(HashMap::new()),
        });
        if BRIDGE.set(Arc::clone(&runtime)).is_err() {
            return;
        }
        log::info!("跨项目协作桥接已就绪：http://127.0.0.1:{port}");
        let router = Router::new()
            .route("/projects", get(handle_list_projects))
            .route("/sessions/start", post(handle_start_session))
            .route("/sessions/send", post(handle_send_turn))
            .route("/sessions/close", post(handle_close_session))
            .with_state(runtime);
        if let Err(error) = axum::serve(listener, router).await {
            log::warn!("跨项目协作桥接服务退出：{error}");
        }
    });
}

/// 前端同步已登记项目与跨项目协作设置。
#[tauri::command]
pub fn cross_session_sync_config(config: CrossSessionConfig) -> Result<(), String> {
    let mut guard = lock(&CONFIG);
    *guard = config;
    Ok(())
}

/// 决定某次会话启动是否挂载跨项目扩展并返回需追加的 `(extension_path, env_pairs)`。
/// 仅在跨项目开关开启、桥接已就绪且调用深度 < DEFAULT_MAX_DEPTH 时挂载。
pub(crate) fn spawn_attachment(
    app: &AppHandle,
    tab_id: &str,
    depth: u32,
) -> Option<(PathBuf, Vec<(String, String)>)> {
    if depth >= DEFAULT_MAX_DEPTH {
        return None;
    }
    let runtime = BRIDGE.get()?;
    let enabled = lock(&CONFIG).enabled;
    if !enabled {
        return None;
    }
    let ext = ensure_extension(app).ok()?;
    let env = vec![
        (
            URL_ENV_KEY.to_string(),
            format!("http://127.0.0.1:{}", runtime.port),
        ),
        (TOKEN_ENV_KEY.to_string(), runtime.token.clone()),
        (SOURCE_TAB_ENV_KEY.to_string(), tab_id.to_string()),
        (DEPTH_ENV_KEY.to_string(), depth.to_string()),
        (
            MAX_DEPTH_ENV_KEY.to_string(),
            DEFAULT_MAX_DEPTH.to_string(),
        ),
    ];
    Some((ext, env))
}

/* ---------- 路径归一化与校验 ---------- */

pub(crate) fn normalize_project_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let candidate = Path::new(trimmed);
    let resolved = fs::canonicalize(candidate)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trimmed.to_string());
    desktop_sessions::normalize_path(&resolved)
}

fn find_registered_project(
    projects: &[RegisteredProject],
    requested: &str,
) -> Option<RegisteredProject> {
    let needle = normalize_project_path(requested);
    if needle.is_empty() {
        return None;
    }
    projects
        .iter()
        .find(|item| normalize_project_path(&item.path) == needle)
        .cloned()
}

/// 映射对话模式到 omp overlay 审批档位；`inherit` 时读发起方会话实时档位。
fn resolve_target_approval_mode(
    app: &AppHandle,
    default_mode: &str,
    source_tab_id: &str,
) -> String {
    match default_mode.trim() {
        "plan" | "confirm" => "always-ask".to_string(),
        "edit" => "write".to_string(),
        "full" => "yolo".to_string(),
        _ => {
            // inherit：读取发起方 A 会话当前的实时 overlay 档位；取不到时回落安全的 write（自动编辑）
            if !source_tab_id.trim().is_empty() {
                if let Some(mode) = approval_overlay::approval_mode_for_tab(app, source_tab_id) {
                    return mode;
                }
            }
            "write".to_string()
        }
    }
}

fn build_cross_session_prompt(language: &str, source_tab_id: &str) -> String {
    if language == "en" {
        format!(
            "Cross-project collaboration session (initiated by session {source_tab_id}): focus on the task requested for this repository, verify your changes with targeted checks, and conclude with a concise summary of findings, modified files, and verification results."
        )
    } else {
        format!(
            "跨项目协作会话（由会话 {source_tab_id} 发起）：请专注于当前项目内被委派的问题排查或代码修改任务，用最小针对性检查验证改动，并在最终回复中明确列出结论、修改的文件清单与验证结果。全部说明文字一律使用简体中文。"
        )
    }
}

/* ---------- HTTP 鉴权与请求/响应类型 ---------- */

fn check_auth(headers: &HeaderMap, expected: &str) -> bool {
    let Some(raw) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    raw.strip_prefix("Bearer ")
        .map(|token| token == expected)
        .unwrap_or(false)
}

fn json_response(status: StatusCode, value: Value) -> Response {
    let body = serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string());
    (
        status,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        body,
    )
        .into_response()
}

fn err_response(status: StatusCode, message: impl Into<String>) -> Response {
    json_response(status, json!({ "error": message.into() }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRequest {
    project_path: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    title: String,
    model: String,
    #[serde(default)]
    thinking_level: String,
    #[serde(default)]
    timeout_sec: Option<u64>,
    #[serde(default)]
    source_tab_id: String,
    #[serde(default)]
    depth: u32,
}

impl StartRequest {
    fn validate(&self) -> Result<(), String> {
        if self.model.trim().is_empty() {
            return Err("跨项目会话必须继承发起会话模型，model 不能为空".into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendRequest {
    session_id: String,
    message: String,
    #[serde(default)]
    timeout_sec: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloseRequest {
    session_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionSummary {
    session_id: String,
    project_path: String,
    title: String,
    source_tab_id: String,
    session_file: String,
    busy: bool,
    exited: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnOutcome {
    session_id: String,
    project_path: String,
    status: String,
    reply: String,
    changed_files: Vec<String>,
    session_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CrossSessionStartedPayload {
    tab_id: String,
    cwd: String,
    title: String,
    source_tab_id: String,
    approval_mode: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CrossSessionAwaitingUiPayload {
    tab_id: String,
    cwd: String,
    title: String,
    method: String,
}

/* ---------- HTTP 路由处理 ---------- */

async fn handle_list_projects(
    State(runtime): State<Arc<BridgeRuntime>>,
    headers: HeaderMap,
) -> Response {
    if !check_auth(&headers, &runtime.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let config = lock(&CONFIG).clone();
    if !config.enabled {
        return err_response(StatusCode::FORBIDDEN, "跨项目会话协作已在设置中关闭");
    }
    let sessions: Vec<SessionSummary> = {
        let map = lock(&runtime.sessions);
        map.values()
            .map(|item| SessionSummary {
                session_id: item.tab_id.clone(),
                project_path: item.cwd.clone(),
                title: item.title.clone(),
                source_tab_id: item.source_tab_id.clone(),
                session_file: item.session_file_snapshot(),
                busy: item.is_busy(),
                exited: item.is_exited(),
            })
            .collect()
    };
    json_response(
        StatusCode::OK,
        json!({
            "projects": config.projects,
            "sessions": sessions,
        }),
    )
}

async fn handle_start_session(
    State(runtime): State<Arc<BridgeRuntime>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !check_auth(&headers, &runtime.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let req: StartRequest = match serde_json::from_slice(&body) {
        Ok(req) => req,
        Err(error) => return err_response(StatusCode::BAD_REQUEST, format!("请求体 JSON 无效：{error}")),
    };
    if req.depth >= DEFAULT_MAX_DEPTH {
        return err_response(
            StatusCode::FORBIDDEN,
            format!("已达到跨项目协作最大嵌套深度上限（{DEFAULT_MAX_DEPTH}），禁止继续派生会话"),
        );
    }
    if let Err(error) = req.validate() {
        return err_response(StatusCode::BAD_REQUEST, error);
    }
    let config = lock(&CONFIG).clone();
    if !config.enabled {
        return err_response(StatusCode::FORBIDDEN, "跨项目会话协作已在设置中关闭");
    }
    let Some(project) = find_registered_project(&config.projects, &req.project_path) else {
        return err_response(
            StatusCode::FORBIDDEN,
            format!(
                "目标目录未在 ompDesktop 已登记项目列表中：{}。请先调用 cross_session_list_projects 获取已登记项目路径。",
                req.project_path.trim()
            ),
        );
    };
    if !Path::new(&project.path).is_dir() {
        return err_response(
            StatusCode::BAD_REQUEST,
            format!("目标项目目录不存在或不可访问：{}", project.path),
        );
    }

    let timeout_secs = req
        .timeout_sec
        .unwrap_or(DEFAULT_TURN_TIMEOUT_SECS)
        .clamp(MIN_TURN_TIMEOUT_SECS, MAX_TURN_TIMEOUT_SECS);
    let seq = SESSION_SEQ.fetch_add(1, Ordering::SeqCst);
    let tab_id = format!("cross-{seq}");
    let title = if req.title.trim().is_empty() {
        format!(
            "跨项目协作 · {}",
            if project.name.trim().is_empty() {
                Path::new(&project.path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("project")
            } else {
                project.name.trim()
            }
        )
    } else {
        req.title.trim().to_string()
    };
    let approval_mode =
        resolve_target_approval_mode(&runtime.app, &config.default_mode, &req.source_tab_id);

    let managed = Arc::new(ManagedCrossSession {
        tab_id: tab_id.clone(),
        cwd: project.path.clone(),
        title: title.clone(),
        source_tab_id: req.source_tab_id.clone(),
        session_file: Mutex::new(String::new()),
        exited: AtomicBool::new(false),
        active_waiter: Mutex::new(None),
    });

    let app_for_spawn = runtime.app.clone();
    let managed_for_obs = Arc::clone(&managed);
    let managed_for_exit = Arc::clone(&managed);
    let model = req.model.trim().to_string();
    let thinking_opt =
        (!req.thinking_level.trim().is_empty()).then(|| req.thinking_level.trim().to_string());
    let prompt_append = build_cross_session_prompt(&config.output_language, &req.source_tab_id);
    let target_depth = req.depth.saturating_add(1);
    let spawn_tab = tab_id.clone();
    let spawn_cwd = project.path.clone();
    let spawn_approval = approval_mode.clone();

    let spawn_result = tauri::async_runtime::spawn_blocking(move || {
        let registry = app_for_spawn.state::<AgentRegistry>();
        let hub = app_for_spawn
            .state::<Arc<crate::remote::RemoteHub>>()
            .inner()
            .clone();
        let exit_hub = Arc::clone(&hub);
        let stdout_tab = spawn_tab.clone();
        let exit_tab = spawn_tab.clone();
        let observers = AgentObservers {
            on_stdout: Some(Arc::new(move |line: String| {
                hub.on_agent_frame(&stdout_tab, &line);
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if let Some(file) = extract_session_file(&value) {
                        let mut sf = lock(&managed_for_obs.session_file);
                        if *sf != file {
                            *sf = file.clone();
                            let _ = desktop_sessions::mark(&[file]);
                        }
                    }
                }
                let tx = lock(&managed_for_obs.active_waiter).clone();
                if let Some(tx) = tx {
                    forward_waiter_frame(&tx, CrossFrameEvent::Frame(line));
                }
            })),
            on_exit: Some(Arc::new(move |code: Option<i32>| {
                exit_hub.on_agent_exit(&exit_tab, code);
                managed_for_exit.exited.store(true, Ordering::SeqCst);
                let tx = lock(&managed_for_exit.active_waiter).take();
                if let Some(tx) = tx {
                    forward_waiter_frame(&tx, CrossFrameEvent::Exit(code));
                }
            })),
        };
        start_agent_process(
            &app_for_spawn,
            registry.inner(),
            AgentStartOptions {
                tab_id: spawn_tab,
                cwd: spawn_cwd,
                model: Some(model),
                thinking: thinking_opt,
                append_system_prompt: Some(prompt_append),
                approval_mode: Some(spawn_approval),
                cross_session_depth: target_depth,
                telemetry_resumed: false,
                ..AgentStartOptions::default()
            },
            observers,
        )
    })
    .await
    .map_err(|err| format!("启动跨项目会话任务异常：{err}"))
    .and_then(|res| res);

    if let Err(error) = spawn_result {
        return err_response(StatusCode::INTERNAL_SERVER_ERROR, error);
    }

    lock(&runtime.sessions).insert(tab_id.clone(), Arc::clone(&managed));
    let _ = runtime.app.emit_to(
        "main",
        CROSS_SESSION_EVENT_STARTED,
        CrossSessionStartedPayload {
            tab_id: tab_id.clone(),
            cwd: project.path.clone(),
            title: title.clone(),
            source_tab_id: req.source_tab_id.clone(),
            approval_mode,
        },
    );

    // 探活并记录 sessionFile 到桌面端白名单
    let init_runtime = Arc::clone(&runtime);
    let init_managed = Arc::clone(&managed);
    let ready_result =
        tauri::async_runtime::spawn_blocking(move || wait_session_ready(&init_runtime, &init_managed))
            .await
            .map_err(|err| format!("跨项目会话初始化任务异常：{err}"))
            .and_then(|res| res);

    if let Err(error) = ready_result {
        let cleanup_app = runtime.app.clone();
        let cleanup_tab = tab_id.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let registry = cleanup_app.state::<AgentRegistry>();
            stop_agent_process_graceful(registry.inner(), &cleanup_tab);
        })
        .await;
        lock(&runtime.sessions).remove(&tab_id);
        return err_response(StatusCode::INTERNAL_SERVER_ERROR, error);
    }

    // 标题写入会话文件：否则侧栏按空标题槽显示「未命名会话」，通知里的 title 在侧栏找不到。
    // send_agent_line 持 stdin 锁并阻塞写管道，必须放到专用线程，不能占住 async worker。
    let title_runtime = Arc::clone(&runtime);
    let title_tab = tab_id.clone();
    let title_text = title.clone();
    let title_result = tauri::async_runtime::spawn_blocking(move || {
        send_set_session_name(&title_runtime, &title_tab, &title_text)
    })
    .await
    .unwrap_or_else(|error| Err(format!("标题写入任务异常：{error}")));
    if let Err(error) = title_result {
        log::warn!("跨项目会话写入标题失败（不影响会话运行）tab={tab_id}：{error}");
    }

    let first_message = req.message.trim().to_string();
    if first_message.is_empty() {
        return json_response(
            StatusCode::OK,
            serde_json::to_value(TurnOutcome {
                session_id: tab_id,
                project_path: project.path,
                status: "ready".to_string(),
                reply: String::new(),
                changed_files: Vec::new(),
                session_file: managed.session_file_snapshot(),
                error: None,
            })
            .unwrap_or_else(|_| json!({})),
        );
    }

    let turn_runtime = Arc::clone(&runtime);
    let turn_managed = Arc::clone(&managed);
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        execute_turn(
            &turn_runtime,
            &turn_managed,
            &first_message,
            Duration::from_secs(timeout_secs),
        )
    })
    .await
    .map_err(|err| format!("执行跨项目回合任务异常：{err}"))
    .and_then(|res| res);

    match outcome {
        Ok(result) => json_response(
            StatusCode::OK,
            serde_json::to_value(result).unwrap_or_else(|_| json!({})),
        ),
        Err(error) => err_response(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

async fn handle_send_turn(
    State(runtime): State<Arc<BridgeRuntime>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !check_auth(&headers, &runtime.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let req: SendRequest = match serde_json::from_slice(&body) {
        Ok(req) => req,
        Err(error) => return err_response(StatusCode::BAD_REQUEST, format!("请求体 JSON 无效：{error}")),
    };
    let enabled = lock(&CONFIG).enabled;
    if !enabled {
        return err_response(StatusCode::FORBIDDEN, "跨项目会话协作已在设置中关闭");
    }
    let session_id = req.session_id.trim().to_string();
    let message = req.message.trim().to_string();
    if session_id.is_empty() || message.is_empty() {
        return err_response(StatusCode::BAD_REQUEST, "sessionId 与 message 不能为空");
    }
    let managed = { lock(&runtime.sessions).get(&session_id).cloned() };
    let Some(managed) = managed else {
        return err_response(
            StatusCode::NOT_FOUND,
            format!("未找到活跃的跨项目会话：{session_id}"),
        );
    };
    if managed.is_exited() {
        return err_response(
            StatusCode::GONE,
            format!("跨项目会话 {session_id} 已退出，请重新发起会话"),
        );
    }
    let timeout_secs = req
        .timeout_sec
        .unwrap_or(DEFAULT_TURN_TIMEOUT_SECS)
        .clamp(MIN_TURN_TIMEOUT_SECS, MAX_TURN_TIMEOUT_SECS);
    let turn_runtime = Arc::clone(&runtime);
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        execute_turn(
            &turn_runtime,
            &managed,
            &message,
            Duration::from_secs(timeout_secs),
        )
    })
    .await
    .map_err(|err| format!("执行跨项目回合任务异常：{err}"))
    .and_then(|res| res);

    match outcome {
        Ok(result) => json_response(
            StatusCode::OK,
            serde_json::to_value(result).unwrap_or_else(|_| json!({})),
        ),
        Err(error) => err_response(StatusCode::CONFLICT, error),
    }
}

async fn handle_close_session(
    State(runtime): State<Arc<BridgeRuntime>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !check_auth(&headers, &runtime.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let req: CloseRequest = match serde_json::from_slice(&body) {
        Ok(req) => req,
        Err(error) => return err_response(StatusCode::BAD_REQUEST, format!("请求体 JSON 无效：{error}")),
    };
    let session_id = req.session_id.trim().to_string();
    if session_id.is_empty() {
        return err_response(StatusCode::BAD_REQUEST, "sessionId 不能为空");
    }
    let removed = lock(&runtime.sessions).remove(&session_id);
    if removed.is_none() {
        // 只允许关闭本桥登记过的会话。session_id 来自请求体，直接交给
        // stop_agent_process_graceful 会让任何持有桥 token 的本地会话按任意
        // tabId 杀掉别的桌面会话（越权）。未登记的一律不碰 AgentRegistry，
        // 回 closed=false 保持幂等（会话可能已自然退出）。
        return json_response(
            StatusCode::OK,
            json!({ "sessionId": session_id, "closed": false }),
        );
    }
    let app = runtime.app.clone();
    let tab_for_stop = session_id.clone();
    let stopped = tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<AgentRegistry>();
        stop_agent_process_graceful(registry.inner(), &tab_for_stop)
    })
    .await
    .unwrap_or(false);
    json_response(
        StatusCode::OK,
        json!({
            "sessionId": session_id,
            "closed": stopped || removed.is_some(),
        }),
    )
}

/* ---------- RPC 帧交互与结果提取 ---------- */

struct WaiterGuard<'a> {
    session: &'a ManagedCrossSession,
}

impl Drop for WaiterGuard<'_> {
    fn drop(&mut self) {
        *lock(&self.session.active_waiter) = None;
    }
}

fn acquire_waiter<'a>(
    session: &'a ManagedCrossSession,
) -> Result<(WaiterGuard<'a>, mpsc::Receiver<CrossFrameEvent>), String> {
    let mut slot = lock(&session.active_waiter);
    if slot.is_some() {
        return Err(format!(
            "跨项目会话 {} 正在执行上一轮任务，请等待其完成后再发送",
            session.tab_id
        ));
    }
    let (tx, rx) = mpsc::sync_channel(512);
    *slot = Some(tx);
    Ok((WaiterGuard { session }, rx))
}

/// 跨会话帧有界入队：进度帧队列满时丢弃，退出事件必须送达，否则等待方会挂到超时。
fn forward_waiter_frame(tx: &mpsc::SyncSender<CrossFrameEvent>, event: CrossFrameEvent) {
    if matches!(&event, CrossFrameEvent::Frame(_)) {
        let _ = tx.try_send(event);
    } else {
        let _ = tx.send(event);
    }
}

/// 真正需要用户在目标会话里应答的 UI 请求方法。
/// 与前端 `src/services/omp/transcript.ts` 的交互类型（`UI_KINDS`）保持一致；
/// `setStatus`/`setWidget`/`setTitle`/`setApproval`/`set_editor_text`/`cancel` 等
/// 静默帧与 `notify`/`open_url` 都会由宿主自动应答，不算等待确认。
fn is_interactive_ui_method(method: &str) -> bool {
    matches!(
        method,
        "ask" | "form" | "confirm" | "select" | "input" | "editor"
    )
}

fn send_set_session_name(
    runtime: &BridgeRuntime,
    tab_id: &str,
    name: &str,
) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let req_id = format!("cross-title-{}", TURN_SEQ.fetch_add(1, Ordering::SeqCst));
    let payload = serde_json::to_string(&json!({
        "id": req_id,
        "type": "set_session_name",
        "name": trimmed
    }))
    .map_err(|err| format!("序列化 set_session_name 失败：{err}"))?;
    let registry = runtime.app.state::<AgentRegistry>();
    send_agent_line(registry.inner(), tab_id, &payload)
}

fn wait_session_ready(
    runtime: &BridgeRuntime,
    session: &ManagedCrossSession,
) -> Result<(), String> {
    let (_guard, rx) = acquire_waiter(session)?;
    let req_id = format!("cross-init-{}", TURN_SEQ.fetch_add(1, Ordering::SeqCst));
    let payload = serde_json::to_string(&json!({
        "id": req_id,
        "type": "get_state"
    }))
    .map_err(|err| format!("序列化 get_state 失败：{err}"))?;
    let registry = runtime.app.state::<AgentRegistry>();
    send_agent_line(registry.inner(), &session.tab_id, &payload)?;

    let deadline = Instant::now() + INIT_READY_TIMEOUT;
    loop {
        if Instant::now() >= deadline {
            return Err(format!("跨项目会话 {} 启动就绪超时", session.tab_id));
        }
        match rx.recv_timeout(FRAME_POLL_INTERVAL) {
            Ok(CrossFrameEvent::Frame(line)) => {
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if value.get("type").and_then(Value::as_str) == Some("response")
                        && value.get("id").and_then(Value::as_str) == Some(req_id.as_str())
                    {
                        return Ok(());
                    }
                    if value.get("type").and_then(Value::as_str) == Some("ready") {
                        return Ok(());
                    }
                }
            }
            Ok(CrossFrameEvent::Exit(code)) => {
                return Err(format!(
                    "跨项目会话 {} 启动后提前退出（code={:?}）",
                    session.tab_id, code
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("跨项目会话通道已断开".to_string());
            }
        }
    }
}

fn execute_turn(
    runtime: &BridgeRuntime,
    session: &ManagedCrossSession,
    message: &str,
    timeout: Duration,
) -> Result<TurnOutcome, String> {
    let (_guard, rx) = acquire_waiter(session)?;
    let prompt_id = format!("cross-turn-{}", TURN_SEQ.fetch_add(1, Ordering::SeqCst));
    let payload = serde_json::to_string(&json!({
        "id": prompt_id,
        "type": "prompt",
        "message": message,
        "streamingBehavior": "followUp"
    }))
    .map_err(|err| format!("序列化跨项目 prompt 失败：{err}"))?;
    let registry = runtime.app.state::<AgentRegistry>();
    send_agent_line(registry.inner(), &session.tab_id, &payload)?;

    let mut reply = String::new();
    let mut changed_files: Vec<String> = Vec::new();
    let mut changed_set: HashSet<String> = HashSet::new();
    let mut awaiting_ui = false;
    let mut saw_agent_start = false;
    let deadline = Instant::now() + timeout;

    loop {
        if Instant::now() >= deadline {
            let status = if awaiting_ui {
                "awaiting_user_input"
            } else {
                "timeout"
            };
            let hint = if awaiting_ui {
                "目标会话正在等待用户审批或问答确认，请切到该会话完成确认后继续。"
            } else {
                "等待目标会话本轮回复超时，可稍后查看目标会话或再次发送追问。"
            };
            return Ok(TurnOutcome {
                session_id: session.tab_id.clone(),
                project_path: session.cwd.clone(),
                status: status.to_string(),
                reply,
                changed_files,
                session_file: session.session_file_snapshot(),
                error: Some(hint.to_string()),
            });
        }
        match rx.recv_timeout(FRAME_POLL_INTERVAL) {
            Ok(CrossFrameEvent::Frame(line)) => {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let frame_type = value.get("type").and_then(Value::as_str).unwrap_or("");
                match frame_type {
                    "agent_start" => {
                        saw_agent_start = true;
                        awaiting_ui = false;
                    }
                    "extension_ui_request" => {
                        let method = value
                            .get("method")
                            .or_else(|| value.get("kind"))
                            .and_then(Value::as_str)
                            .unwrap_or("request");
                        if is_interactive_ui_method(method) {
                            awaiting_ui = true;
                            let _ = runtime.app.emit_to(
                                "main",
                                CROSS_SESSION_EVENT_AWAITING_UI,
                                CrossSessionAwaitingUiPayload {
                                    tab_id: session.tab_id.clone(),
                                    cwd: session.cwd.clone(),
                                    title: session.title.clone(),
                                    method: method.to_string(),
                                },
                            );
                        }
                    }
                    "response"
                        if value.get("id").and_then(Value::as_str) == Some(prompt_id.as_str()) =>
                    {
                        if value.get("ok").and_then(Value::as_bool) != Some(true)
                            && value.get("success").and_then(Value::as_bool) != Some(true)
                        {
                            let msg = value
                                .get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("目标会话拒绝了本轮请求")
                                .to_string();
                            return Ok(TurnOutcome {
                                session_id: session.tab_id.clone(),
                                project_path: session.cwd.clone(),
                                status: "error".to_string(),
                                reply,
                                changed_files,
                                session_file: session.session_file_snapshot(),
                                error: Some(msg),
                            });
                        }
                    }
                    "prompt_result"
                        if value.get("id").and_then(Value::as_str) == Some(prompt_id.as_str()) =>
                    {
                        if let Some(result_text) = extract_prompt_result_text(&value) {
                            if !result_text.trim().is_empty() {
                                reply = result_text;
                            }
                        }
                        let status = value
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("completed");
                        let err = if status == "error" || status == "aborted" {
                            Some(
                                value
                                    .get("error")
                                    .and_then(|e| {
                                        e.get("message")
                                            .and_then(Value::as_str)
                                            .or_else(|| e.as_str())
                                    })
                                    .unwrap_or("目标会话回合未正常完成")
                                    .to_string(),
                            )
                        } else {
                            None
                        };
                        return Ok(TurnOutcome {
                            session_id: session.tab_id.clone(),
                            project_path: session.cwd.clone(),
                            status: status.to_string(),
                            reply,
                            changed_files,
                            session_file: session.session_file_snapshot(),
                            error: err,
                        });
                    }
                    "agent_end" if saw_agent_start && is_terminal_agent_end(&value) => {
                        collect_assistant_text(&value, &mut reply);
                        return Ok(TurnOutcome {
                            session_id: session.tab_id.clone(),
                            project_path: session.cwd.clone(),
                            status: "completed".to_string(),
                            reply,
                            changed_files,
                            session_file: session.session_file_snapshot(),
                            error: None,
                        });
                    }
                    _ => {
                        collect_assistant_text(&value, &mut reply);
                        collect_changed_files(&value, &mut changed_files, &mut changed_set);
                    }
                }
            }
            Ok(CrossFrameEvent::Exit(code)) => {
                return Ok(TurnOutcome {
                    session_id: session.tab_id.clone(),
                    project_path: session.cwd.clone(),
                    status: "exited".to_string(),
                    reply,
                    changed_files,
                    session_file: session.session_file_snapshot(),
                    error: Some(format!("目标会话进程已退出（code={:?}）", code)),
                });
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("目标会话输出通道已断开".to_string());
            }
        }
    }
}

/// 判定 `agent_end` 是否真正表示本轮终态：
/// omp 18.21+ 在子代理或后台命令仍在运行时会发 `isTerminal: false` 或 `awaitingAsyncWork: true` 的非终态 `agent_end`，
/// 此时必须继续等待后续唤醒与最终完成，不能提前把半截结果返回给发起方。
fn is_terminal_agent_end(frame: &Value) -> bool {
    if frame.get("isTerminal").and_then(Value::as_bool) == Some(false) {
        return false;
    }
    if frame.get("awaitingAsyncWork").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    true
}

fn extract_session_file(frame: &Value) -> Option<String> {
    let candidates = [
        frame.get("sessionFile"),
        frame.get("state").and_then(|s| s.get("sessionFile")),
        frame.get("data").and_then(|d| d.get("sessionFile")),
        frame
            .get("data")
            .and_then(|d| d.get("state"))
            .and_then(|s| s.get("sessionFile")),
    ];
    for candidate in candidates {
        if let Some(path) = candidate.and_then(Value::as_str) {
            let trimmed = path.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn extract_prompt_result_text(frame: &Value) -> Option<String> {
    for key in ["result", "output", "text", "message", "content"] {
        if let Some(value) = frame.get(key) {
            if let Some(text) = value.as_str() {
                return Some(text.to_string());
            }
        }
    }
    None
}

fn collect_assistant_text(frame: &Value, out: &mut String) {
    let message = frame.get("message");
    if let Some(message) = message {
        if message.get("role").and_then(Value::as_str) == Some("assistant") {
            if let Some(parts) = message.get("content").and_then(Value::as_array) {
                let mut joined = String::new();
                for part in parts {
                    if part.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(t) = part.get("text").and_then(Value::as_str) {
                            joined.push_str(t);
                        }
                    }
                }
                if !joined.trim().is_empty() {
                    *out = joined;
                }
            } else if let Some(text) = message.get("content").and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    *out = text.to_string();
                }
            }
        }
    }
}

fn collect_changed_files(frame: &Value, list: &mut Vec<String>, seen: &mut HashSet<String>) {
    let frame_type = frame.get("type").and_then(Value::as_str).unwrap_or("");
    if frame_type != "tool_execution_start" && frame_type != "tool_execution_end" {
        return;
    }
    let tool = frame
        .get("toolName")
        .or_else(|| frame.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches!(tool, "edit" | "write" | "ast_edit" | "apply_patch") {
        return;
    }
    let args = frame.get("args").or_else(|| frame.get("input"));
    let Some(args) = args else { return };
    if let Some(path) = args.get("path").and_then(Value::as_str) {
        let trimmed = path.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            list.push(trimmed.to_string());
        }
    }
    if let Some(paths) = args.get("paths").and_then(Value::as_array) {
        for item in paths {
            if let Some(path) = item.as_str() {
                let trimmed = path.trim();
                if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                    list.push(trimmed.to_string());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 跨会话帧队列满时丢进度帧但退出事件仍送达() {
        let (tx, rx) = mpsc::sync_channel(1);
        forward_waiter_frame(&tx, CrossFrameEvent::Frame("first".into()));
        forward_waiter_frame(&tx, CrossFrameEvent::Frame("second".into()));
        assert!(matches!(rx.try_recv(), Ok(CrossFrameEvent::Frame(line)) if line == "first"));
        forward_waiter_frame(&tx, CrossFrameEvent::Exit(Some(1)));
        assert!(matches!(rx.try_recv(), Ok(CrossFrameEvent::Exit(Some(1)))));
    }

    #[test]
    fn 内嵌跨项目扩展脚本合法且不含crlf() {
        let src = EXTENSION_SOURCE_LF.as_str();
        assert!(src.contains("export default function crossSessionExtension"));
        assert!(src.contains("cross_session_list_projects"));
        assert!(src.contains("cross_session_start"));
        assert!(src.contains("cross_session_send"));
        assert!(src.contains("cross_session_close"));
        assert!(!src.contains("\r\n"));
    }

    #[test]
    fn 跨项目启动要求模型并读取继承的思考等级() {
        let valid: StartRequest = serde_json::from_value(json!({
            "projectPath": "F:/workProject/projB",
            "model": " stepfun/step-5-preview ",
            "thinkingLevel": "high",
        }))
        .expect("完整请求应能解析");
        valid.validate().expect("非空模型应通过校验");
        assert_eq!(valid.model, " stepfun/step-5-preview ");
        assert_eq!(valid.thinking_level, "high");

        assert!(serde_json::from_value::<StartRequest>(json!({
            "projectPath": "F:/workProject/projB",
        }))
        .is_err());
        for model in ["", "   "] {
            let invalid: StartRequest = serde_json::from_value(json!({
                "projectPath": "F:/workProject/projB",
                "model": model,
            }))
            .expect("空模型请求应能解析后再校验");
            assert!(invalid.validate().is_err());
        }
    }

    #[test]
    fn 仅匹配已登记项目路径且兼容斜杠与大小写差异() {
        let projects = vec![RegisteredProject {
            path: r"F:\workProject\projB".to_string(),
            name: "projB".to_string(),
        }];
        assert!(find_registered_project(&projects, "F:/workProject/projB/").is_some());
        assert!(find_registered_project(&projects, "F:/other/unregistered").is_none());
    }

    #[test]
    fn 改动文件提取覆盖edit与ast_edit且自动去重() {
        let mut files = Vec::new();
        let mut seen = HashSet::new();
        collect_changed_files(
            &json!({"type": "tool_execution_start", "toolName": "edit", "args": {"path": "src/a.ts"}}),
            &mut files,
            &mut seen,
        );
        collect_changed_files(
            &json!({"type": "tool_execution_end", "toolName": "edit", "args": {"path": "src/a.ts"}}),
            &mut files,
            &mut seen,
        );
        collect_changed_files(
            &json!({"type": "tool_execution_start", "toolName": "ast_edit", "args": {"paths": ["src/b.ts", "src/c.ts"]}}),
            &mut files,
            &mut seen,
        );
        collect_changed_files(
            &json!({"type": "tool_execution_start", "toolName": "read", "args": {"path": "src/ignored.ts"}}),
            &mut files,
            &mut seen,
        );
        assert_eq!(files, vec!["src/a.ts", "src/b.ts", "src/c.ts"]);
    }

    #[test]
    fn bearer_鉴权拒绝缺失或错误令牌并放行匹配令牌() {
        let mut empty = HeaderMap::new();
        assert!(!check_auth(&empty, "tok-123"));
        empty.insert(
            header::AUTHORIZATION,
            axum::http::HeaderValue::from_static("Bearer wrong"),
        );
        assert!(!check_auth(&empty, "tok-123"));
        empty.insert(
            header::AUTHORIZATION,
            axum::http::HeaderValue::from_static("Bearer tok-123"),
        );
        assert!(check_auth(&empty, "tok-123"));
    }

    #[test]
    fn session_file_从多种rpc帧形态中准确提取() {
        assert_eq!(
            extract_session_file(&json!({"sessionFile": "C:/s/a.jsonl"})),
            Some("C:/s/a.jsonl".to_string())
        );
        assert_eq!(
            extract_session_file(&json!({"data": {"sessionFile": "C:/s/b.jsonl"}})),
            Some("C:/s/b.jsonl".to_string())
        );
        assert_eq!(
            extract_session_file(&json!({"data": {"state": {"sessionFile": "C:/s/c.jsonl"}}})),
            Some("C:/s/c.jsonl".to_string())
        );
        assert_eq!(extract_session_file(&json!({"data": {}})), None);
    }

    #[test]
    fn 非终态或等待后台任务的agent_end不会提前结束回合() {
        assert!(!is_terminal_agent_end(&json!({"type": "agent_end", "isTerminal": false})));
        assert!(!is_terminal_agent_end(&json!({"type": "agent_end", "awaitingAsyncWork": true})));
        assert!(is_terminal_agent_end(&json!({"type": "agent_end", "isTerminal": true})));
        assert!(is_terminal_agent_end(&json!({"type": "agent_end"})));
    }

    #[test]
    fn 仅交互类ui请求视为等待确认() {
        for method in ["ask", "form", "confirm", "select", "input", "editor"] {
            assert!(is_interactive_ui_method(method), "应视为交互请求：{method}");
        }
        for method in [
            "notify",
            "open_url",
            "setStatus",
            "setWidget",
            "setTitle",
            "setApproval",
            "set_editor_text",
            "cancel",
            "request",
            "",
        ] {
            assert!(!is_interactive_ui_method(method), "不应视为交互请求：{method}");
        }
    }
}
