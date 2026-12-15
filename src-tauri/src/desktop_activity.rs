//! 桌面操作提示小窗：CUA 动作执行时在右下角显示来源会话、目标应用与动作。
//!
//! 为什么用独立小窗：操作发生时主窗口常被目标应用挡住，主窗口内的 toast 看不到。
//! 复用 `float::build_window` 的置顶透明建窗能力，位置固定在屏幕右下角，
//! 内容更新走 `desktop-activity://update` 事件，3.5 秒后自动隐藏。
//!
//! 首次创建时前端还没挂载、事件会丢，所以同时缓存最近一次内容：
//! 窗口挂载后调 `desktop_activity_latest` 补显。
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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
        hide_without_activating(&window)?;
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
    position_bottom_right(&window);
    // 提示窗只用于告知，点击穿透，不挡用户正在操作的区域
    let _ = window.set_ignore_cursor_events(true);
    let _ = window.emit("desktop-activity://update", payload);
    show_without_activating(&window)?;
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(VISIBLE_MS)).await;
        if GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        if let Some(window) = handle.get_webview_window(LABEL) {
            let _ = hide_without_activating(&window);
        }
    });
    Ok(())
}

/// 显示但不激活：浮窗只做告知，激活会把用户正在操作的应用顶下去；更关键的是
/// Windows 的 `Process.MainWindowTitle` 会变成 `desktop-activity`，按标题定位
/// 主窗口的外部工具（内置桌面技能里的 `pc focus`）随即找不到 OMP Desktop
/// （2026-12-14 与 2026-12-15 两次真机测试 QA-029）。
///
/// 三条样式缺一不可，且**只有前两条不够**：`WS_EX_NOACTIVATE` 让点击与显示都不
/// 激活窗口；`WS_EX_TOOLWINDOW` 只影响任务栏与 Alt+Tab，**不影响** .NET
/// `Process.MainWindowHandle` 的判定——它只看「顶层窗口 + `GetWindow(GW_OWNER)==0`
/// + 可见」，所以浮窗一旦显示就会顶掉主窗口的标题（实测 exStyle 含 TOOLWINDOW
/// 仍如此）。因此必须再给浮窗设 owner 主窗口：有 owner 的窗口不进主窗口判定。
/// 扩展样式只在第一次设，`FRAMECHANGED` 让系统重新登记窗口身份。
#[cfg(windows)]
fn show_without_activating(window: &tauri::WebviewWindow) -> Result<(), String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
        GWLP_HWNDPARENT, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };
    static STYLE_APPLIED: AtomicBool = AtomicBool::new(false);
    let handle = window.hwnd().map_err(|error| error.to_string())?;
    let hwnd: HWND = handle.0;
    // owner 必须每次显示都设：窗口重建后 owner 不继承，而主窗口判定只看它
    let owner = window
        .app_handle()
        .get_webview_window("main")
        .and_then(|main| main.hwnd().ok())
        .map(|handle| handle.0 as isize);
    unsafe {
        if let Some(owner) = owner {
            SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner);
        }
        if !STYLE_APPLIED.load(Ordering::SeqCst) {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let wanted = style | WS_EX_NOACTIVATE as isize | WS_EX_TOOLWINDOW as isize;
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted);
            if SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            ) != 0
            {
                STYLE_APPLIED.store(true, Ordering::SeqCst);
            } else {
                log::warn!("desktop-activity: 窗口样式重算失败，提示窗可能仍会激活");
            }
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    Ok(())
}

#[cfg(not(windows))]
fn show_without_activating(window: &tauri::WebviewWindow) -> Result<(), String> {
    window.show().map_err(|error| error.to_string())
}

/// 与 [`show_without_activating`] 成对：显示绕过 tao 之后隐藏也走 Win32，
/// 不依赖 tao 内部的可见态缓存（否则可能出现「Win32 层已显示、tao 以为隐藏」
/// 而隐藏不生效的死浮窗）。
#[cfg(windows)]
fn hide_without_activating(window: &tauri::WebviewWindow) -> Result<(), String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    let handle = window.hwnd().map_err(|error| error.to_string())?;
    let hwnd: HWND = handle.0;
    unsafe {
        ShowWindow(hwnd, SW_HIDE);
    }
    Ok(())
}

#[cfg(not(windows))]
fn hide_without_activating(window: &tauri::WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|error| error.to_string())
}

fn position_bottom_right(window: &tauri::WebviewWindow) {
    let Some(monitor) = window.current_monitor().ok().flatten() else {
        return;
    };
    let scale = monitor.scale_factor();
    let size = monitor.size();
    // 任务栏高度不固定（40-56），按 56 逻辑像素留白，避免压到任务栏。
    let x = size.width as f64 - (WIDTH + 24.0) * scale;
    let y = size.height as f64 - (HEIGHT + 56.0) * scale;
    let _ = window.set_position(tauri::PhysicalPosition::new(
        x.max(0.0) as i32,
        y.max(0.0) as i32,
    ));
}
