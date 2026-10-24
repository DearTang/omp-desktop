//! 对话完成提醒：系统提示音 + 任务栏闪烁。
//!
//! 声音走 Windows 的 `MessageBeep(MB_OK)`，取系统声音方案里的「默认响声」，
//! 用户在「设置 → 个性化 → 主题 → 声音」里改的是同一份配置，无需内置音频资源。
//! 任务栏闪烁不在这里做：前端（主窗口 webview）本身就是目标窗口，直接用
//! `@tauri-apps/api/window` 的 `requestUserAttention` 少一层 IPC。
//!
//! 触发条件「主窗口不在前台」由前端判定（`document.hasFocus()`）：
//! 用户正在看界面时不出声，只在最小化到托盘 / 被其它窗口盖住时提醒。

/// 播放一次系统提示音。
///
/// 失败静默：这是纯锦上添花的反馈，不该让回合收尾链路背一个错误分支。
/// Windows 上 `MessageBeep` 同步播放，时长由系统方案决定（默认约 1 秒）。
#[tauri::command]
pub fn play_done_sound() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Diagnostics::Debug::MessageBeep;
        use windows_sys::Win32::UI::WindowsAndMessaging::MB_OK;
        // 返回值是上一个声音句柄，无错误语义可言；用户静默了系统提示音时同样返回 0
        unsafe {
            MessageBeep(MB_OK);
        }
    }
    // 非 Windows 平台没有等价物：命令保留形状，调用方按 no-op 处理
}

#[cfg(test)]
mod tests {
    /// 命令必须可从任意线程调用（Tauri 同步命令在多线程 IPC 上分发），
    /// 非 Windows 路径下至少保证不 panic。
    #[test]
    fn play_done_sound_does_not_panic() {
        super::play_done_sound();
    }
}
