//! 会话提醒卡片窗：主窗口不可见时，在屏幕右上角（操作提示窗下方）显示
//! 授权/选择/计划/完成/失败提醒卡片，点击卡片回到对应会话。
//!
//! 显示不激活、owner 主窗口（见 `overlay_window`，保住 `Process.MainWindowTitle`
//! 让 `pc focus` 找得到主窗口）；不设点击穿透——卡片要可点击。
//!
//! 队列与已读状态都在主窗口，这里只做显示与事件转发：
//! - `desktop_notice_update`：主窗口推快照（无条目时改调 hide）；
//! - `desktop_notice_latest`：首次挂载补显（窗口刚创建时前端还没注册监听）；
//! - `desktop_notice_open`：聚焦主窗口并转发 `notice://open-task`；
//! - `desktop_notice_dismiss`：转发 `notice://dismiss`；
//! - `desktop_notice_hide`：隐藏窗口。
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::lock_util::lock;

const LABEL: &str = "desktop-notice";
const WIDTH: f64 = 340.0;
/// 与操作提示窗（340×112，top=24）上下排布：间隔 8 逻辑像素
const TOP: f64 = 144.0;
/// 单张卡片高度与间距（与 views/desktop-notice 的样式对齐）
const CARD_HEIGHT: f64 = 84.0;
const CARD_GAP: f64 = 8.0;
const PADDING: f64 = 16.0;
const MORE_HEIGHT: f64 = 32.0;
const MAX_VISIBLE: usize = 3;

/// 「查询或创建」互斥：多会话并发推送时，判空与建窗之间隔着完整建窗。
static SHOW_LOCK: Mutex<()> = Mutex::new(());
static LATEST: LazyLock<Mutex<Option<Vec<NoticePayload>>>> = LazyLock::new(|| Mutex::new(None));

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NoticePayload {
    id: String,
    task_id: String,
    title: String,
    kind: String,
    detail: String,
}

fn window_height(count: usize) -> f64 {
    let visible = count.min(MAX_VISIBLE);
    let more = if count > visible { MORE_HEIGHT } else { 0.0 };
    PADDING + visible as f64 * CARD_HEIGHT + visible.saturating_sub(1) as f64 * CARD_GAP + more
}

#[tauri::command]
pub async fn desktop_notice_update(
    app: tauri::AppHandle,
    notices: Vec<NoticePayload>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || update_impl(&app, notices))
        .await
        .map_err(|error| format!("桌面提醒窗更新任务失败：{error}"))?
}

/// 首次挂载时前端拿最近一次内容：窗口刚创建时前端还没注册事件监听。
#[tauri::command]
pub fn desktop_notice_latest() -> Option<Vec<NoticePayload>> {
    lock(&LATEST).clone()
}

#[tauri::command]
pub async fn desktop_notice_hide(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || hide_impl(&app))
        .await
        .map_err(|error| format!("桌面提醒窗隐藏任务失败：{error}"))?
}

/// 点击卡片：聚焦主窗口并让主窗口路由跳转到对应会话。
#[tauri::command]
pub fn desktop_notice_open(
    app: tauri::AppHandle,
    task_id: String,
    notice_id: String,
) -> Result<(), String> {
    crate::focus_main_window(&app);
    app.emit_to(
        "main",
        "notice://open-task",
        serde_json::json!({ "taskId": task_id, "noticeId": notice_id }),
    )
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn desktop_notice_dismiss(app: tauri::AppHandle, notice_id: String) -> Result<(), String> {
    app.emit_to(
        "main",
        "notice://dismiss",
        serde_json::json!({ "noticeId": notice_id }),
    )
    .map_err(|error| error.to_string())
}

fn update_impl(app: &tauri::AppHandle, notices: Vec<NoticePayload>) -> Result<(), String> {
    if notices.is_empty() {
        return hide_impl(app);
    }
    let _guard = lock(&SHOW_LOCK);
    let height = window_height(notices.len());
    let (window, created) = match app.get_webview_window(LABEL) {
        Some(window) => (window, false),
        None => {
            let window = crate::float::build_window(app, LABEL, WIDTH, height)?;
            register_dpi_fix(&window);
            (window, true)
        }
    };
    if !created {
        let _ = window.set_size(tauri::LogicalSize::new(WIDTH, height));
    }
    crate::overlay_window::position_top_right(&window, WIDTH, TOP);
    // 卡片可点击：不穿透。窗口仍不激活，点击由 WebView 接收后 invoke 命令跳转
    let _ = window.set_ignore_cursor_events(false);
    *lock(&LATEST) = Some(notices.clone());
    let _ = window.emit("desktop-notice://update", &notices);
    crate::overlay_window::show_without_activating(&window)?;
    Ok(())
}

fn hide_impl(app: &tauri::AppHandle) -> Result<(), String> {
    let _guard = lock(&SHOW_LOCK);
    *lock(&LATEST) = None;
    if let Some(window) = app.get_webview_window(LABEL) {
        crate::overlay_window::hide_without_activating(&window)?;
    }
    Ok(())
}

/// DPI 变化后按当前条目数重设尺寸（高度随条目数变化，不能用 `watch_dpi` 的固定值）。
fn register_dpi_fix(window: &tauri::WebviewWindow) {
    let handle = window.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::ScaleFactorChanged { .. }) {
            return;
        }
        let window = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            let count = lock(&LATEST).as_ref().map(|items| items.len()).unwrap_or(0);
            if count == 0 {
                return;
            }
            crate::float::compact_style(&window, WIDTH, window_height(count));
            // DPI 变化后显示器几何/缩放可能换了，重新按主窗口所在屏贴右上角
            crate::overlay_window::position_top_right(&window, WIDTH, TOP);
        });
    });
}
