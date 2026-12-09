//! 读系统剪贴板里的文件路径（Windows `CF_HDROP`）。
//!
//! ## 为什么需要这条命令
//!
//! 粘贴**图片**能直接拿 `File`（转 base64 走多模态），但**附件通道是路径制的**：
//! 模型按路径回读原件。而 WebView2 的 paste 事件只给 `File`、`file.path` 恒为 null
//! （实测复制两个文件后：`types=["Files"]`、`items=[file …]`、`path=null`）。
//! 前端拿不到路径，`handlePaste` 又只收 `image/*`，于是复制文件在输入框里 Ctrl+V
//! 毫无反应 —— 文件既没进附件、也没进多模态。
//!
//! 路径只存在于系统剪贴板的 `CF_HDROP`（Explorer 复制/剪切写的就是它）。取回来后
//! 直接复用拖入那条分流链路（图片进多模态、其余进附件清单），不新增第三种入口。
//!
//! ## 边界
//!
//! 非 Windows、剪贴板被别的程序占用（`OpenClipboard` 失败）、剪贴板里没有文件
//! 一律返回空列表：调用方据此退回 HTML5 图片那条路，不报错、不弹窗。

/// 从宽字符缓冲区取字符串：截到第一个 NUL，非法 UTF-16 返回 None。
fn wide_to_path(wide: &[u16]) -> Option<String> {
    let end = wide
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(wide.len());
    let text = String::from_utf16(&wide[..end]).ok()?;
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    Some(text.to_string())
}

#[cfg(windows)]
fn read_paths() -> Vec<String> {
    use core::ffi::c_void;

    const CF_HDROP: u32 = 15;
    /// `DragQueryFileW` 用这个伪索引查询文件数量
    const COUNT_QUERY: u32 = 0xFFFF_FFFF;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut c_void;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn DragQueryFileW(hdrop: *mut c_void, index: u32, file: *mut u16, length: u32) -> u32;
    }

    // SAFETY: 句柄只在本函数内使用，且获取后到 CloseClipboard 之间不会被释放；
    // 所有缓冲区长度都按 DragQueryFileW 返回的字符数分配。
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return Vec::new();
        }
        // 剪贴板同一时刻只允许一个进程打开：占用时直接返回空，宁可这次粘不上也不卡界面
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Vec::new();
        }
        let drop = GetClipboardData(CF_HDROP);
        let mut paths = Vec::new();
        if !drop.is_null() {
            let count = DragQueryFileW(drop, COUNT_QUERY, std::ptr::null_mut(), 0);
            for index in 0..count {
                let length = DragQueryFileW(drop, index, std::ptr::null_mut(), 0);
                if length == 0 {
                    continue;
                }
                let mut buffer = vec![0u16; length as usize + 1];
                let written = DragQueryFileW(drop, index, buffer.as_mut_ptr(), buffer.len() as u32);
                if written == 0 {
                    continue;
                }
                buffer.truncate(written as usize);
                if let Some(path) = wide_to_path(&buffer) {
                    paths.push(path);
                }
            }
        }
        CloseClipboard();
        paths
    }
}

#[cfg(not(windows))]
fn read_paths() -> Vec<String> {
    Vec::new()
}

/// 剪贴板里的文件路径（资源管理器复制/剪切的那批文件）。
///
/// 没有文件时返回空数组 —— 截图、复制的文本、浏览器里的图片都不走这里。
#[tauri::command]
pub async fn clipboard_file_paths() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(read_paths)
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wide_buffer_is_trimmed_at_nul() {
        let wide: Vec<u16> = "C:\\tmp\\a.txt\0garbage".encode_utf16().collect();
        assert_eq!(wide_to_path(&wide), Some("C:\\tmp\\a.txt".to_string()));
    }

    #[test]
    fn empty_buffer_yields_none() {
        assert_eq!(wide_to_path(&[]), None);
        assert_eq!(wide_to_path(&[0, b'a' as u16]), None);
        // 只有空白（DragQueryFileW 异常回包）也不该出现在附件清单里
        let blank: Vec<u16> = "   \0".encode_utf16().collect();
        assert_eq!(wide_to_path(&blank), None);
    }

    /// 手动验证用：读本机当前剪贴板（只读，不会改动内容）。
    /// `cargo test clipboard_file_paths -- --ignored --nocapture`
    #[test]
    #[ignore = "依赖本机剪贴板内容，仅手动验证"]
    fn reads_current_clipboard() {
        println!("{:?}", read_paths());
    }
}
