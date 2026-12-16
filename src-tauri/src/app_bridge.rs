//! 应用控制本地桥：127.0.0.1 随机端口 + 进程随机 Bearer Token，供内置 omp 扩展调用。
//!
//! 与跨项目桥同形态（Rust 进程内 axum，仅回环）；所有请求都过 `app_actions` 的鉴权、
//! 参数校验、确认策略与审计——bash 从环境变量读到 Token 直调端点也无法绕过授权。
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::lock_util::lock;

const EXTENSION_SOURCE: &str = include_str!("ompdesktop_app_control.js");
static EXTENSION_SOURCE_LF: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| EXTENSION_SOURCE.replace("\r\n", "\n"));

const URL_ENV_KEY: &str = "OMP_DESKTOP_APP_URL";
const TOKEN_ENV_KEY: &str = "OMP_DESKTOP_APP_TOKEN";
const TAB_ENV_KEY: &str = "OMP_DESKTOP_APP_TAB";

struct BridgeRuntime {
    app: AppHandle,
    port: u16,
    /// 每个挂载扩展的会话独立 Token → 绑定的 tabId。
    /// 请求体自报的 tabId 可被模型伪造（bash 能读本会话环境变量），授权档位只能用
    /// 认证 Token 绑定的 tab，不能用 body 字段。
    tabs: Mutex<HashMap<String, String>>,
}

static BRIDGE: OnceLock<Arc<BridgeRuntime>> = OnceLock::new();

fn generate_token() -> String {
    let mut bytes = [0u8; 24];
    rand::Rng::fill_bytes(&mut rand::rng(), &mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn extension_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?;
    Ok(dir.join("omp").join("app-control.js"))
}

pub fn ensure_extension(app: &AppHandle) -> Result<PathBuf, String> {
    let path = extension_path(app)?;
    let dir = path.parent().ok_or("应用控制扩展路径缺少父目录")?;
    fs::create_dir_all(dir).map_err(|err| format!("创建应用控制扩展目录失败：{err}"))?;
    if fs::read_to_string(&path)
        .map(|old| old == EXTENSION_SOURCE_LF.as_str())
        .unwrap_or(false)
    {
        return Ok(path);
    }
    crate::file_storage::atomic_write(&path, EXTENSION_SOURCE_LF.as_bytes())
        .map_err(|err| format!("写入应用控制扩展失败：{err}"))?;
    Ok(path)
}

/// 应用启动时落盘扩展并起本地桥（仅绑定回环地址）。
pub fn initialize(app: AppHandle) {
    if let Err(error) = ensure_extension(&app) {
        log::warn!("应用控制扩展落盘失败（app 工具不可用）：{error}");
    }
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::bind("127.0.0.1:0").await {
            Ok(listener) => listener,
            Err(error) => {
                log::warn!("应用控制本地服务绑定失败：{error}");
                return;
            }
        };
        let port = match listener.local_addr() {
            Ok(addr) => addr.port(),
            Err(error) => {
                log::warn!("读取应用控制服务端口失败：{error}");
                return;
            }
        };
        let runtime = Arc::new(BridgeRuntime {
            app,
            port,
            tabs: Mutex::new(HashMap::new()),
        });
        if BRIDGE.set(Arc::clone(&runtime)).is_err() {
            return;
        }
        log::info!("应用控制桥接已就绪：http://127.0.0.1:{port}");
        let router = Router::new()
            .route("/capabilities", post(handle_capabilities))
            .route("/call", post(handle_call))
            .route("/job", post(handle_job))
            .with_state(runtime);
        if let Err(error) = axum::serve(listener, router).await {
            log::warn!("应用控制桥接服务退出：{error}");
        }
    });
}

/// 会话结束/启动失败时撤销该会话的桥 Token，避免已退出进程残留的环境变量继续调用动作。
pub fn detach_tab(tab_id: &str) {
    let Some(runtime) = BRIDGE.get() else { return };
    lock(&runtime.tabs).retain(|_, bound| bound != tab_id);
}

/// 决定某次会话是否挂载应用控制扩展。仅桌面端普通会话；定时任务、工作流内部、
/// 跨项目派生（depth>0）、SSH 远端与远程控制发起的会话由调用方排除。
pub fn spawn_attachment(app: &AppHandle, tab_id: &str) -> Option<(PathBuf, Vec<(String, String)>)> {
    let runtime = BRIDGE.get()?;
    let settings = crate::app_actions::read_settings();
    if !settings.enabled {
        return None;
    }
    if crate::agent::is_workflow_actor_tab_id(tab_id) || tab_id.starts_with("sched-") {
        return None;
    }
    let ext = ensure_extension(app).ok()?;
    let token = generate_token();
    {
        let mut tabs = lock(&runtime.tabs);
        // 同一会话重启：旧 Token 立即失效，避免已退出进程继续代表该 tab 调动作。
        tabs.retain(|_, bound| bound != tab_id);
        tabs.insert(token.clone(), tab_id.to_string());
    }
    let env = vec![
        (
            URL_ENV_KEY.to_string(),
            format!("http://127.0.0.1:{}", runtime.port),
        ),
        (TOKEN_ENV_KEY.to_string(), token),
        (TAB_ENV_KEY.to_string(), tab_id.to_string()),
    ];
    Some((ext, env))
}

/// 校验 Bearer Token 并返回该 Token 绑定的 tabId；未登记的 Token 一律拒绝。
fn authenticate_tab(
    headers: &HeaderMap,
    tabs: &Mutex<HashMap<String, String>>,
) -> Option<String> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())?;
    let token = raw.strip_prefix("Bearer ")?;
    lock(tabs).get(token).cloned()
}

fn claimed_tab_allowed(bound_tab: &str, claimed: &str) -> bool {
    claimed.is_empty() || claimed == bound_tab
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

fn parse_body(body: &Bytes) -> Result<Value, Response> {
    serde_json::from_slice::<Value>(body)
        .map_err(|_| json_response(StatusCode::BAD_REQUEST, json!({ "ok": false, "error": "请求体不是合法 JSON" })))
}

async fn handle_capabilities(
    State(runtime): State<Arc<BridgeRuntime>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(tab_id) = authenticate_tab(&headers, &runtime.tabs) else {
        return json_response(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "unauthorized" }));
    };
    let parsed = match parse_body(&body) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let claimed = parsed.get("tabId").and_then(Value::as_str).unwrap_or("");
    if !claimed_tab_allowed(&tab_id, claimed) {
        return json_response(StatusCode::FORBIDDEN, json!({ "ok": false, "error": "tabId 与调用会话不匹配" }));
    }
    let settings = crate::app_actions::read_settings();
    let tier = crate::app_actions::tier_for_tab(&runtime.app, &tab_id);
    let domain = parsed.get("domain").and_then(Value::as_str);
    let keyword = parsed.get("keyword").and_then(Value::as_str);
    let actions = crate::app_actions::capabilities(&settings, &tier, domain, keyword);
    json_response(
        StatusCode::OK,
        json!({
            "ok": true,
            "actions": actions,
            "effect": "immediate",
            "note": "动作返回的 effect 说明生效时机：immediate / new_session / requires_restart。",
        }),
    )
}

async fn handle_call(
    State(runtime): State<Arc<BridgeRuntime>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(tab_id) = authenticate_tab(&headers, &runtime.tabs) else {
        return json_response(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "unauthorized" }));
    };
    let parsed = match parse_body(&body) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let action = parsed.get("action").and_then(Value::as_str).unwrap_or("");
    if action.trim().is_empty() {
        return json_response(StatusCode::OK, json!({ "ok": false, "error": "缺少 action" }));
    }
    let claimed = parsed.get("tabId").and_then(Value::as_str).unwrap_or("");
    if !claimed_tab_allowed(&tab_id, claimed) {
        return json_response(StatusCode::FORBIDDEN, json!({ "ok": false, "error": "tabId 与调用会话不匹配" }));
    }
    let args = parsed.get("args").cloned().unwrap_or_else(|| json!({}));
    if !args.is_object() {
        return json_response(StatusCode::OK, json!({ "ok": false, "error": "args 必须是对象" }));
    }
    match crate::app_actions::call_action(&runtime.app, &tab_id, action, &args).await {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => json_response(StatusCode::OK, json!({ "ok": false, "error": error })),
    }
}

async fn handle_job(
    State(runtime): State<Arc<BridgeRuntime>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(tab_id) = authenticate_tab(&headers, &runtime.tabs) else {
        return json_response(StatusCode::UNAUTHORIZED, json!({ "ok": false, "error": "unauthorized" }));
    };
    let parsed = match parse_body(&body) {
        Ok(value) => value,
        Err(response) => return response,
    };
    let claimed = parsed.get("tabId").and_then(Value::as_str).unwrap_or("");
    if !claimed_tab_allowed(&tab_id, claimed) {
        return json_response(StatusCode::FORBIDDEN, json!({ "ok": false, "error": "tabId 与调用会话不匹配" }));
    }
    let id = parsed.get("jobId").or_else(|| parsed.get("id")).and_then(Value::as_str).unwrap_or("");
    if id.trim().is_empty() {
        return json_response(StatusCode::OK, json!({ "ok": false, "error": "缺少 jobId" }));
    }
    match crate::app_actions::get_job(id, &tab_id) {
        Some(job) => json_response(StatusCode::OK, json!({ "ok": true, "data": job, "effect": "immediate" })),
        None => json_response(StatusCode::OK, json!({ "ok": false, "error": format!("未找到任务：{id}") })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn auth_headers(token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        headers
    }

    #[test]
    fn token_binding_maps_to_its_own_tab() {
        let tabs = Mutex::new(HashMap::from([("tok-a".to_string(), "tab-a".to_string())]));
        assert_eq!(authenticate_tab(&auth_headers("tok-a"), &tabs), Some("tab-a".to_string()));
        assert_eq!(authenticate_tab(&auth_headers("tok-b"), &tabs), None);
        assert_eq!(authenticate_tab(&HeaderMap::new(), &tabs), None);
    }

    #[test]
    fn body_cannot_claim_another_tab() {
        assert!(claimed_tab_allowed("tab-a", ""));
        assert!(claimed_tab_allowed("tab-a", "tab-a"));
        assert!(!claimed_tab_allowed("tab-a", "tab-yolo"));
    }
}
