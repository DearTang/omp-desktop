//! 置顶提示小窗（桌面操作提示 / 会话提醒卡片）共用的显示与定位。
//!
//! 显示但不激活：浮窗只做告知，激活会把用户正在操作的应用顶下去；更关键的是
//! Windows 的 `Process.MainWindowTitle` 会变成浮窗的 label，按标题定位主窗口的
//! 外部工具（内置桌面技能里的 `pc focus`）随即找不到 OMP Desktop
//! （2026-12-14 与 2026-12-15 两次真机测试 QA-029）。
//!
//! 三条样式缺一不可，且**只有前两条不够**：`WS_EX_NOACTIVATE` 让点击与显示都不
//! 激活窗口；`WS_EX_TOOLWINDOW` 只影响任务栏与 Alt+Tab，**不影响** .NET
//! `Process.MainWindowHandle` 的判定——它只看「顶层窗口 + `GetWindow(GW_OWNER)==0`
//! + 可见」，所以浮窗一旦显示就会顶掉主窗口的标题（实测 exStyle 含 TOOLWINDOW
//! 仍如此）。因此必须再给浮窗设 owner 主窗口：有 owner 的窗口不进主窗口判定。
//! 扩展样式只在第一次设，`FRAMECHANGED` 让系统重新登记窗口身份。
use std::sync::{LazyLock, Mutex};

use tauri::{Manager, WebviewWindow};

use crate::lock_util::lock;

/// 已应用过扩展样式的 hwnd（按句柄记录：两个提示窗各自只需设一次）。
static STYLED: LazyLock<Mutex<Vec<isize>>> = LazyLock::new(|| Mutex::new(Vec::new()));

/// 主窗口最近一次所在显示器的几何（含虚拟桌面原点；物理像素 + 缩放）。
///
/// 主窗口最小化后它的 `current_monitor()` 会退化成主屏：Windows 的
/// `MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)` 对最小化窗口用的是
/// -32000 的最小化矩形，最近的显示器就是主屏——不缓存就会把副屏上的主窗口
/// 的提醒弹到主屏。`Moved` / 启动时记录，最小化期间沿用。
static MAIN_MONITOR: LazyLock<Mutex<Option<MonitorMetrics>>> = LazyLock::new(|| Mutex::new(None));

#[derive(Clone, Copy, Debug, PartialEq)]
struct MonitorMetrics {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
}

fn metrics_of(monitor: &tauri::Monitor) -> MonitorMetrics {
    let position = *monitor.position();
    let size = *monitor.size();
    MonitorMetrics {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        scale: monitor.scale_factor(),
    }
}

/// 记录主窗口当前所在显示器（主窗口最小化时跳过，避免把退化后的主屏写进缓存）。
pub(crate) fn record_main_monitor(app: &tauri::AppHandle) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    if main.is_minimized().unwrap_or(false) {
        return;
    }
    if let Ok(Some(monitor)) = main.current_monitor() {
        *lock(&MAIN_MONITOR) = Some(metrics_of(&monitor));
    }
}

/// 选目标显示器：主窗口未最小化时用它的当前显示器；最小化时其 `current_monitor()`
/// 不可信，优先用最近一次记录；都没有才回落主窗口当前值、浮窗自己的显示器、主屏。
fn choose_monitor_metrics(
    main_minimized: bool,
    main_current: Option<MonitorMetrics>,
    cached: Option<MonitorMetrics>,
    own: Option<MonitorMetrics>,
    primary: Option<MonitorMetrics>,
) -> Option<MonitorMetrics> {
    if !main_minimized {
        if let Some(metrics) = main_current {
            return Some(metrics);
        }
    }
    if let Some(metrics) = cached {
        return Some(metrics);
    }
    if let Some(metrics) = main_current {
        return Some(metrics);
    }
    own.or(primary)
}

#[cfg(windows)]
pub(crate) fn show_without_activating(window: &WebviewWindow) -> Result<(), String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
        GWLP_HWNDPARENT, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };
    let handle = window.hwnd().map_err(|error| error.to_string())?;
    let hwnd: HWND = handle.0;
    // owner 必须每次显示都设：窗口重建后 owner 不继承，而主窗口判定只看它
    let owner = window
        .app_handle()
        .get_webview_window("main")
        .and_then(|main| main.hwnd().ok())
        .map(|handle| handle.0 as isize);
    let styled = lock(&STYLED).contains(&(hwnd as isize));
    unsafe {
        if let Some(owner) = owner {
            SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner);
        }
        if !styled {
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
                lock(&STYLED).push(hwnd as isize);
            } else {
                log::warn!("overlay: 窗口样式重算失败，提示窗可能仍会激活");
            }
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn show_without_activating(window: &WebviewWindow) -> Result<(), String> {
    window.show().map_err(|error| error.to_string())
}

/// 与 [`show_without_activating`] 成对：显示绕过 tao 之后隐藏也走 Win32，
/// 不依赖 tao 内部的可见态缓存（否则可能出现「Win32 层已显示、tao 以为隐藏」
/// 而隐藏不生效的死浮窗）。
#[cfg(windows)]
pub(crate) fn hide_without_activating(window: &WebviewWindow) -> Result<(), String> {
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
pub(crate) fn hide_without_activating(window: &WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|error| error.to_string())
}

fn target_monitor_metrics(window: &WebviewWindow) -> Option<MonitorMetrics> {
    let app = window.app_handle();
    let main = app.get_webview_window("main");
    let main_minimized = main.as_ref().map(|m| m.is_minimized().unwrap_or(false)).unwrap_or(false);
    let main_current = main
        .as_ref()
        .and_then(|m| m.current_monitor().ok().flatten())
        .as_ref()
        .map(metrics_of);
    let cached = *lock(&MAIN_MONITOR);
    // 主窗口未最小化时顺手刷新缓存（提醒触发时主窗口可能已跨屏移动过）
    if !main_minimized {
        if let Some(metrics) = main_current {
            *lock(&MAIN_MONITOR) = Some(metrics);
        }
    }
    let own = window.current_monitor().ok().flatten().as_ref().map(metrics_of);
    let primary = window.primary_monitor().ok().flatten().as_ref().map(metrics_of);
    choose_monitor_metrics(main_minimized, main_current, cached, own, primary)
}

/// 目标坐标：显示器原点 + 屏内右上角（右侧留 24 逻辑像素避开贴边误触）。
///
/// 不把 x/y 夹到 0：虚拟桌面里主屏左侧/上方的副屏坐标是负数，夹取会把窗口
/// 甩回主屏边缘。
fn top_right_position(metrics: MonitorMetrics, width: f64, top: f64) -> (i32, i32) {
    let x = metrics.x as f64 + metrics.width as f64 - (width + 24.0) * metrics.scale;
    let y = metrics.y as f64 + top * metrics.scale;
    (x.round() as i32, y.round() as i32)
}

/// 贴到显示器右上角：`top` 为距屏幕顶部的逻辑像素。
///
/// 显示器取主窗口所在的那块（主窗口在副屏时提示跟随副屏），坐标加上该显示器在
/// 虚拟桌面里的原点——只按 `size` 算会永远落在主屏坐标范围里。主窗口最小化时
/// 用最近记录的主窗口显示器（见 `MAIN_MONITOR`）。
pub(crate) fn position_top_right(window: &WebviewWindow, width: f64, top: f64) {
    let Some(metrics) = target_monitor_metrics(window) else {
        return;
    };
    let (x, y) = top_right_position(metrics, width, top);
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

#[cfg(test)]
mod tests {
    use super::{choose_monitor_metrics, top_right_position, MonitorMetrics};

    const PRIMARY: MonitorMetrics = MonitorMetrics {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        scale: 1.0,
    };
    const SECONDARY: MonitorMetrics = MonitorMetrics {
        x: 1920,
        y: 0,
        width: 2560,
        height: 1440,
        scale: 1.25,
    };

    #[test]
    fn uses_main_window_monitor_when_not_minimized() {
        assert_eq!(
            choose_monitor_metrics(false, Some(SECONDARY), Some(PRIMARY), None, Some(PRIMARY)),
            Some(SECONDARY)
        );
    }

    #[test]
    fn keeps_cached_main_monitor_when_minimized() {
        // 最小化后 main_current 会退化成主屏，不能覆盖缓存里的副屏
        assert_eq!(
            choose_monitor_metrics(true, Some(PRIMARY), Some(SECONDARY), Some(PRIMARY), Some(PRIMARY)),
            Some(SECONDARY)
        );
    }

    #[test]
    fn positions_follow_virtual_desktop_origin() {
        assert_eq!(top_right_position(PRIMARY, 340.0, 24.0), (1556, 24));
        // 副屏在主屏右侧、缩放 1.25：x = 1920 + 2560 - 364*1.25
        assert_eq!(top_right_position(SECONDARY, 340.0, 24.0), (4025, 30));
        // 副屏在主屏左侧（负坐标）不能被夹回主屏
        let left = MonitorMetrics { x: -1920, y: 0, width: 1920, height: 1080, scale: 1.0 };
        assert_eq!(top_right_position(left, 340.0, 24.0), (-364, 24));
    }

    #[test]
    fn falls_back_to_main_current_then_own_then_primary() {
        assert_eq!(
            choose_monitor_metrics(true, Some(PRIMARY), None, Some(SECONDARY), Some(PRIMARY)),
            Some(PRIMARY)
        );
        assert_eq!(
            choose_monitor_metrics(false, None, None, Some(SECONDARY), Some(PRIMARY)),
            Some(SECONDARY)
        );
        assert_eq!(
            choose_monitor_metrics(false, None, None, None, Some(PRIMARY)),
            Some(PRIMARY)
        );
        assert_eq!(choose_monitor_metrics(false, None, None, None, None), None);
    }
}
