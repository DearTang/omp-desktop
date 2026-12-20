//! 桌面操作提示小窗：CUA 动作执行时在右上角显示来源会话、目标应用与动作。
//!
//! 为什么用独立小窗：操作发生时主窗口常被目标应用挡住，主窗口内的 toast 看不到。
//! 复用 `float::build_window` 的置顶透明建窗能力，位置固定在屏幕右上角
//! （与会话提醒卡片窗同一角、上下排布），内容更新走 `desktop-activity://update`
//! 事件，3.5 秒后自动隐藏。
//!
//! 首次创建时前端还没挂载、事件会丢，所以同时缓存最近一次内容：
//! 窗口挂载后调 `desktop_activity_latest` 补显。
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use serde::Serialize;
use tauri::{Emitter, Manager};

use crate::lock_util::lock;

const LABEL: &str = "desktop-activity";
const WIDTH: f64 = 340.0;
const HEIGHT: f64 = 112.0;
const VISIBLE_MS: u64 = 3_500;

/// 每次显示都递增：旧的自动隐藏计时器发现代际变了就退出，不会提前收起新内容。
static GENERATION: AtomicU64 = AtomicU64::new(0);
static LATEST: LazyLock<Mutex<Option<ActivityPayload>>> = LazyLock::new(|| Mutex::new(None));
/// 「查询或创建」互斥：多会话并发触发时，判空与建窗之间隔着完整建窗，
/// 两个任务会各自判定「窗口不存在」并重复创建（第二个因 label 重复失败）。
static SHOW_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize)]
pub(crate) struct ActivityPayload {
    pub session: String,
    pub action: String,
    pub target: String,
}

#[tauri::command]
pub async fn desktop_activity_show(
    app: tauri::AppHandle,
    session: String,
    action: String,
    target: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        show_impl(
            &app,
            ActivityPayload {
                session,
                action,
                target,
            },
        )
    })
    .await
    .map_err(|error| format!("桌面操作提示任务失败：{error}"))?
}

/// 首次挂载时前端拿最近一次内容：窗口刚创建时前端还没注册事件监听。
#[tauri::command]
pub fn desktop_activity_latest() -> Option<ActivityPayload> {
    lock(&LATEST).clone()
}

#[tauri::command]
pub fn desktop_activity_hide(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        crate::overlay_window::hide_without_activating(&window)?;
    }
    Ok(())
}

fn show_impl(app: &tauri::AppHandle, payload: ActivityPayload) -> Result<(), String> {
    let _guard = lock(&SHOW_LOCK);
    *lock(&LATEST) = Some(payload.clone());
    let window = match app.get_webview_window(LABEL) {
        Some(window) => window,
        None => {
            let window = crate::float::build_window(app, LABEL, WIDTH, HEIGHT)?;
            crate::float::watch_dpi(&window, WIDTH, HEIGHT);
            window
        }
    };
    crate::overlay_window::position_top_right(&window, WIDTH, 24.0);
    // 提示窗只用于告知，点击穿透，不挡用户正在操作的区域
    let _ = window.set_ignore_cursor_events(true);
    let _ = window.emit("desktop-activity://update", payload);
    crate::overlay_window::show_without_activating(&window)?;
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(VISIBLE_MS)).await;
        if GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        if let Some(window) = handle.get_webview_window(LABEL) {
            let _ = crate::overlay_window::hide_without_activating(&window);
        }
    });
    Ok(())
}

