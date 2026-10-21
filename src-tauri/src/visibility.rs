//! 窗口可见性广播：把 Rust 侧的 hide/show 同步给该窗口的前端。
//!
//! WebView2 在窗口被 hide 之后**不会**翻转 `document.hidden`（实测仍为 visible，
//! rAF 照常按 60fps 出帧），前端因此拿不到「看不见了」的信号。挂到托盘后，侧栏的
//! 呼吸状态点、桌宠精灵等无限动画会一直出帧，白白占着 CPU/GPU。
//!
//! 所有 hide/show 都走这里，前端统一监听 `window://visibility` 暂停/恢复动画与轮询。
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Clone)]
struct VisibilityEvent {
    visible: bool,
}

/// 隐藏窗口并通知前端（窗口不存在时静默）
pub fn hide(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.hide();
        emit(app, label, false);
    }
}

/// 显示窗口并通知前端
pub fn show(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.show();
        emit(app, label, true);
    }
}

/// 窗口已由调用方显示（如 focus_main_window 还要做置顶兜底）：只补发通知
pub fn notify_visible(app: &AppHandle, label: &str, visible: bool) {
    emit(app, label, visible);
}

fn emit(app: &AppHandle, label: &str, visible: bool) {
    let _ = app.emit_to(label, "window://visibility", VisibilityEvent { visible });
}
