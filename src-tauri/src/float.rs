//! 悬浮球（float-ball）+ 悬停信息面板（float-panel）：两个独立置顶小窗，共用一个 SPA。
//!
//! 交互（对齐 zcode-assistant）：
//! - 悬浮球：拖拽移动；悬停 → 显示面板；单击 → 固定/取消固定面板；双击 → 打开主界面；
//! - 面板：悬停自身取消收起，鼠标离开立即收起；固定态忽略自动收起，点 ✕ 或再单击球才收起；
//! - 跨窗口协调走事件总线：`float://ball-leave`（球离开，前端 emit）、
//!   `float://panel-pinned`（固定态变更，本模块 emit）。
//!
//! 窗口创建必须离开主线程（见 float_ball_set 注释）：同步命令/托盘回调在主线程上建窗会死锁。
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager};

/// 面板固定态（进程内唯一；前端由 float://panel-pinned 同步）
static PANEL_PINNED: AtomicBool = AtomicBool::new(false);

/// 建窗通用参数（悬浮球/面板/桌宠共用）。
///
/// Windows 特例：tao 的 decorations(false) 只是用 NCCALCSIZE 抵消标题栏，
/// WS_CAPTION|WS_SYSMENU 样式位仍在，系统因此对窗口强制 SM_CXMINTRACK 最小宽
/// （150% 缩放下实测 202 物理像素 ≈ 134.7 逻辑像素），64px 的球会被撑出一圈
/// 挡鼠标又收不掉的透明边。建窗后把样式换成 WS_POPUP 再重设尺寸即可精确贴住
/// 内容；tao 后续 show/hide 按内部 flags 回写样式时带 SWP_NOSIZE，已设好的
/// 尺寸不会被重新钳制。
pub(crate) fn build_window(
    app: &tauri::AppHandle,
    label: &str,
    width: f64,
    height: f64,
) -> Result<tauri::WebviewWindow, String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(label)
        // 与主窗口同一串（含 HideCursorWhileTyping 开关），见 WEBVIEW_BROWSER_ARGS
        .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
        .inner_size(width, height)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(false)
        // 先隐藏再收紧：不让被钳制的初始宽度闪一帧
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    compact_style(&window, width, height);
    Ok(window)
}

/// DPI 变化后重新收紧窗口：tao 收到 WM_DPICHANGED 会按新缩放重设窗口尺寸，
/// 而它按内部 flags 回写的样式里 WS_CAPTION 又回来了（带标题栏的窗口会被系统
/// 钳到 SM_CXMINTRACK 最小宽），所以要再压一次样式 + 尺寸。
pub(crate) fn watch_dpi(window: &tauri::WebviewWindow, width: f64, height: f64) {
    let handle = window.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::ScaleFactorChanged { .. }) {
            return;
        }
        // 让 tao 先按新缩放落完尺寸，再压回去
        let window = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            compact_style(&window, width, height);
        });
    });
}

/// 见 build_window 注释：WS_POPUP 化 + 按逻辑尺寸精确重设窗口
fn compact_style(window: &tauri::WebviewWindow, width: f64, height: f64) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, SWP_FRAMECHANGED,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_CAPTION, WS_MAXIMIZEBOX,
            WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU,
        };
        if let Ok(handle) = window.hwnd() {
            unsafe {
                // tauri 的 HWND（windows crate）与 windows-sys 的 HWND 同为 *mut c_void
                let hwnd: HWND = handle.0;
                // 取样式失败返回 0：真窗口的样式必含非零位，0 判失败安全。
                // 不判的话会把 WS_POPUP 之外的样式位（含 WS_VISIBLE）全剥掉，窗口损坏。
                let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
                if style == 0 {
                    // 读样式失败：跳过样式收紧，但下面的 set_size 仍要执行
                    // （尺寸收紧与样式收紧是两件事，各自有各的失败面）。
                    log::warn!("float: 读取窗口样式失败，跳过样式收紧");
                } else {
                    let popup_style = (style | WS_POPUP as isize)
                        & !(WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX) as isize;
                    SetWindowLongPtrW(hwnd, GWL_STYLE, popup_style);
                    // SetWindowPos 返回 FALSE = 帧重算被跳过：WS_CAPTION 残留会让
                    // set_size 仍被 SM_CXMINTRACK 钳制，整个收紧静默失效。
                    if SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_NOACTIVATE,
                    ) == 0
                    {
                        log::warn!("float: 窗口样式收紧未生效（SetWindowPos 失败）");
                    }
                }

            }
        }
    }
    let _ = window.set_size(tauri::LogicalSize::new(width, height));
}

/// 悬浮球窗口：默认贴在屏幕右缘、垂直居中（随缩放换算物理像素）
fn spawn_ball(app: tauri::AppHandle) -> Result<(), String> {
    let window = build_window(&app, "float-ball", 64.0, 64.0)?;
    watch_dpi(&window, 64.0, 64.0);
    if let Some(monitor) = window.current_monitor().ok().flatten() {
        let scale = monitor.scale_factor();
        let size = monitor.size();
        // 窗口 = 球的交互盒（64×64）。x 与旧版（100 宽窗口 -150）保持同一可见
        // 位置：旧 CSS 里球在 100 宽 stage 内偏移 18，新窗口球贴满 → 右移 18
        let x = size.width as f64 - 132.0 * scale;
        // 沿用旧版 112 高窗口的算式：可见球的屏幕位置不随收紧跳变
        let y = (size.height as f64 - 112.0 * scale) / 2.0;
        let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
    }
    // 球被拖动时面板跟着走：只重摆可见的面板，隐藏态不动它（显示时会重摆）
    let move_app = app.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::Moved(_)) {
            return;
        }
        if let Some(panel) = move_app.get_webview_window("float-panel") {
            if panel.is_visible().unwrap_or(false) {
                reposition_panel(&move_app, &panel);
            }
        }
    });
    crate::visibility::show(&app, "float-ball");
    log::info!("悬浮球窗口已创建");
    Ok(())
}

/// 面板贴球摆位：贴球左侧，贴住屏幕左缘时回落到球右侧。
/// 创建与每次显示都要走这里——球拖走后旧坐标就失效了。
/// 面板高度随配额档位自适应后可能很高：贴住屏幕底缘，不让面板伸出屏幕。
fn reposition_panel(app: &tauri::AppHandle, panel: &tauri::WebviewWindow) {
    let Some(ball) = app.get_webview_window("float-ball") else { return };
    let Ok(scale) = ball.scale_factor() else { return };
    if let (Ok(pos), Ok(size)) = (ball.outer_position(), ball.outer_size()) {
        let panel_w = 252.0 * scale;
        let x = if pos.x as f64 - panel_w - 8.0 > 0.0 {
            pos.x as f64 - panel_w - 8.0
        } else {
            pos.x as f64 + size.width as f64 / scale + 8.0
        };
        let mut y = (pos.y as f64 - 20.0 * scale).max(0.0);
        let panel_h = panel.outer_size().map(|s| s.height as f64).unwrap_or(0.0);
        if let Some(monitor) = ball.current_monitor().ok().flatten() {
            let max_y = monitor.size().height as f64 - panel_h - 8.0;
            if max_y >= 0.0 {
                y = y.min(max_y);
            }
        }
        let _ = panel.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
    }
}

/// 信息面板窗口：贴在悬浮球左侧（贴边时回落到球右侧）
fn spawn_panel(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    let window = build_window(app, "float-panel", 252.0, 210.0)?;
    reposition_panel(app, &window);
    log::info!("悬浮球面板窗口已创建");
    Ok(window)
}

/// 悬浮球开关（async：避免主线程建窗死锁）。
#[tauri::command]
pub async fn float_ball_set(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || float_ball_set_impl(app, visible))
        .await
        .map_err(|e| format!("悬浮球任务失败：{e}"))?
}

fn float_ball_set_impl(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    if let Some(_window) = app.get_webview_window("float-ball") {
        if visible {
            crate::visibility::show(&app, "float-ball");
            log::info!("悬浮球窗口已显示");
        } else {
            let _ = hide_panel(&app);
            crate::visibility::hide(&app, "float-ball");
        }
        return Ok(());
    }
    if !visible {
        return Ok(());
    }
    spawn_ball(app)
}

/// 托盘切换悬浮球（托盘回调在主线程：创建动作丢到异步运行时）
pub fn toggle_ball(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("float-ball") else {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = float_ball_set(app, true).await {
                log::warn!("悬浮球创建失败：{error}");
            }
        });
        return;
    };
    if window.is_visible().unwrap_or(false) {
        let _ = hide_panel(app);
        crate::visibility::hide(app, "float-ball");
    } else {
        crate::visibility::show(app, "float-ball");
    }
}

/// 显示信息面板（球悬停触发）：已存在时先按球当前位置重摆再显示
#[tauri::command]
pub async fn show_float_panel(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        if let Some(panel) = app.get_webview_window("float-panel") {
            // 面板是 hide 而不是销毁：上次手动切过的供应商会留在前端 selectedId 里。
            // 从收起态重新打开时广播一次，让前端把浏览位置收回「默认供应商」。
            let was_hidden = !panel.is_visible().unwrap_or(false);
            reposition_panel(&app, &panel);
            panel.show().map_err(|e| e.to_string())?;
            if was_hidden {
                let _ = app.emit("float://panel-shown", ());
            }
            return Ok(());
        }
        // 新建的面板前端从 selectedId=null 起步，本身就是默认供应商，无需广播
        spawn_panel(&app)?.show().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("面板显示任务失败：{e}"))?
}

/// 收起面板（固定态下忽略）
#[tauri::command]
pub fn hide_float_panel(app: tauri::AppHandle) -> Result<(), String> {
    if PANEL_PINNED.load(Ordering::SeqCst) {
        return Ok(());
    }
    hide_panel(&app)
}

fn hide_panel(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(panel) = app.get_webview_window("float-panel") {
        panel.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 切换面板固定态并广播（球单击 / 面板 ✕ 走这里）
#[tauri::command]
pub fn toggle_float_panel_pin(app: tauri::AppHandle) -> Result<bool, String> {
    let next = !PANEL_PINNED.load(Ordering::SeqCst);
    PANEL_PINNED.store(next, Ordering::SeqCst);
    if !next {
        let _ = hide_panel(&app);
    }
    let _ = app.emit("float://panel-pinned", next);
    Ok(next)
}

/// 面板当前固定态（窗口初始化时拉取）
#[tauri::command]
pub fn float_panel_pinned() -> bool {
    PANEL_PINNED.load(Ordering::SeqCst)
}

/// 球上鼠标离开 → 通知面板延迟隐藏（两窗跨域 hover 需经后端广播，
/// 前端 JS emit 不保证投递到其他 webview）
#[tauri::command]
pub fn ball_leave(app: tauri::AppHandle) -> Result<(), String> {
    app.emit("float://ball-leave", ()).map_err(|e| e.to_string())
}

/// 最近一次广播的配额（悬浮球/面板挂载时立即出数，不必等下一轮轮询）
#[tauri::command]
pub fn last_quota() -> Option<serde_json::Value> {
    crate::tray::last_quota()
}

/// 面板 ✕：收起面板（若是固定态则同时取消固定）
#[tauri::command]
pub fn close_float_panel(app: tauri::AppHandle) -> Result<(), String> {
    if PANEL_PINNED.load(Ordering::SeqCst) {
        PANEL_PINNED.store(false, Ordering::SeqCst);
        let _ = app.emit("float://panel-pinned", false);
    }
    hide_panel(&app)
}

/// 面板按内容 resize 之后重摆位置（贴底时长高的面板要收回屏幕内）
#[tauri::command]
pub fn float_panel_reposition(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(panel) = app.get_webview_window("float-panel") {
        reposition_panel(&app, &panel);
    }
    Ok(())
}
