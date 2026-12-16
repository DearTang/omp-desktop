//! 主窗口背景材质（Windows 透明窗口的系统模糊）。
//!
//! 「透过窗口看到下方窗口并模糊」只能由系统合成器完成（Acrylic）：
//! - Windows 11 22621+：`DwmSetWindowAttribute(DWMWA_SYSTEMBACKDROP_TYPE = DWMSBT_TRANSIENTWINDOW)`；
//! - Windows 10 1803+：降级到 `SetWindowCompositionAttribute` 的
//!   `ACCENT_ENABLE_ACRYLICBLURBEHIND`（未文档化导出，运行时按名取地址）。
//!
//! 本模块只切换系统背景材质，不改窗口透明本身（主窗口在 `tauri.conf.json`
//! 固定 `transparent: true`）。`opaque` 档由页面铺实色底遮住透明窗口；
//! `clear` / `acrylic` 档由前端透明 token（`--window-frost`）控制页面层遮盖。
//!
//! 系统 Acrylic 的模糊半径固定、没有可调参数；「磨砂强度」滑杆调的是页面层
//! 着色浓度（前端 CSS），不是系统模糊半径。

use tauri::Manager;

const MAIN_WINDOW_LABEL: &str = "main";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MaterialMode {
    Opaque,
    Clear,
    Acrylic,
}

impl MaterialMode {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "opaque" => Ok(Self::Opaque),
            "clear" => Ok(Self::Clear),
            "acrylic" => Ok(Self::Acrylic),
            other => Err(format!("未知的窗口材质：{other}")),
        }
    }
}

/// 切换主窗口背景材质。仅设置主窗口；辅助小窗是独立透明窗口，不在这里处理。
#[tauri::command]
pub fn set_window_material(app: tauri::AppHandle, mode: String, dark: bool) -> Result<(), String> {
    let mode = MaterialMode::parse(&mode)?;
    let window = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "主窗口不存在".to_string())?;
    apply_window_material(&window, mode, dark)
}

#[cfg(windows)]
fn apply_window_material(
    window: &tauri::WebviewWindow,
    mode: MaterialMode,
    dark: bool,
) -> Result<(), String> {
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_SYSTEMBACKDROP_TYPE, DWMSBT_NONE, DWMSBT_TRANSIENTWINDOW,
    };

    let handle = window
        .hwnd()
        .map_err(|err| format!("无法获取主窗口句柄：{err}"))?;
    let hwnd: HWND = handle.0;

    let backdrop = match mode {
        MaterialMode::Acrylic => DWMSBT_TRANSIENTWINDOW,
        MaterialMode::Opaque | MaterialMode::Clear => DWMSBT_NONE,
    };
    // SAFETY: hwnd 来自存活 WebviewWindow 的窗口句柄；backdrop 是栈上 i32，
    // 大小与 DWMWA_SYSTEMBACKDROP_TYPE 期望的 DWORD 一致，调用期间有效。
    let dwm_result = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_SYSTEMBACKDROP_TYPE as u32,
            &backdrop as *const i32 as *const c_void,
            std::mem::size_of::<i32>() as u32,
        )
    };
    // HRESULT >= 0 为成功；Windows 10 没有这个属性，返回负值后走旧 API。
    let dwm_ok = dwm_result >= 0;

    match mode {
        MaterialMode::Acrylic => {
            if dwm_ok {
                return Ok(());
            }
            set_legacy_accent(hwnd, LegacyAccent::Acrylic, dark)
        }
        MaterialMode::Opaque | MaterialMode::Clear => {
            if !dwm_ok {
                // 清不掉时页面铺实色 / 纯透明仍可用，不把关闭材质视作失败。
                let _ = set_legacy_accent(hwnd, LegacyAccent::Disabled, dark);
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
#[derive(Clone, Copy)]
enum LegacyAccent {
    Disabled,
    Acrylic,
}

/// Win10 旧式亚克力着色（`ACCENT_POLICY.GradientColor` 的内存布局是 0xAABBGGRR，
/// 最高字节为 alpha）。暗色取冷灰蓝、浅色取接近白，60% 不透明度留出透感。
#[cfg(windows)]
fn legacy_tint(dark: bool) -> u32 {
    if dark {
        0x9924_1A16
    } else {
        0x99FA_F5F2
    }
}

#[cfg(windows)]
fn set_legacy_accent(hwnd: windows_sys::Win32::Foundation::HWND, accent: LegacyAccent, dark: bool) -> Result<(), String> {
    use std::ffi::c_void;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};

    #[repr(C)]
    struct AccentPolicy {
        accent_state: i32,
        accent_flags: i32,
        gradient_color: u32,
        animation_id: i32,
    }

    #[repr(C)]
    struct WindowCompositionAttribData {
        attrib: i32,
        pv_data: *mut c_void,
        cb_data: usize,
    }

    const WCA_ACCENT_POLICY: i32 = 19;
    const ACCENT_DISABLED: i32 = 0;
    const ACCENT_ENABLE_ACRYLICBLURBEHIND: i32 = 4;

    let module_name: Vec<u16> = "user32.dll\0".encode_utf16().collect();
    // SAFETY: module_name 是 NUL 结尾的 UTF-16 字符串，且在整个调用期间存活。
    let user32 = unsafe { GetModuleHandleW(module_name.as_ptr()) };
    if user32.is_null() {
        return Err("无法加载 user32.dll".to_string());
    }
    // SAFETY: user32 已检查非空且是有效模块句柄；函数名是 NUL 结尾的静态字节串。
    let Some(proc_addr) = (unsafe { GetProcAddress(user32, b"SetWindowCompositionAttribute\0".as_ptr()) }) else {
        return Err("当前系统不支持窗口背景材质".to_string());
    };
    // SAFETY: 只有 GetProcAddress 返回非空地址才转换；FARPROC 与目标函数指针
    // 大小一致，目标签名按 Win32 `extern "system"` 约定声明。
    let set_window_composition_attribute: unsafe extern "system" fn(
        windows_sys::Win32::Foundation::HWND,
        *mut WindowCompositionAttribData,
    ) -> i32 = unsafe { std::mem::transmute(proc_addr) };

    let (accent_state, gradient_color) = match accent {
        LegacyAccent::Disabled => (ACCENT_DISABLED, 0),
        LegacyAccent::Acrylic => (ACCENT_ENABLE_ACRYLICBLURBEHIND, legacy_tint(dark)),
    };
    let mut policy = AccentPolicy {
        accent_state,
        accent_flags: 0,
        gradient_color,
        animation_id: 0,
    };
    let mut data = WindowCompositionAttribData {
        attrib: WCA_ACCENT_POLICY,
        pv_data: &mut policy as *mut AccentPolicy as *mut c_void,
        cb_data: std::mem::size_of::<AccentPolicy>(),
    };
    // SAFETY: 函数指针来自系统 user32 导出、签名匹配；hwnd 为有效窗口句柄，
    // data 指向栈上结构且其 pv_data 在调用期间指向同栈上的 policy。
    let ok = unsafe { set_window_composition_attribute(hwnd, &mut data) };
    if ok == 0 {
        Err("设置窗口背景材质失败".to_string())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn apply_window_material(
    _window: &tauri::WebviewWindow,
    mode: MaterialMode,
    _dark: bool,
) -> Result<(), String> {
    match mode {
        // 关闭材质在任何平台都是无副作用的，直接成功，避免前端反复回退。
        MaterialMode::Opaque => Ok(()),
        MaterialMode::Clear | MaterialMode::Acrylic => {
            Err("当前系统不支持窗口背景材质（仅 Windows）".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_accepts_known_modes_and_rejects_unknown() {
        assert_eq!(MaterialMode::parse("opaque"), Ok(MaterialMode::Opaque));
        assert_eq!(MaterialMode::parse("clear"), Ok(MaterialMode::Clear));
        assert_eq!(MaterialMode::parse("acrylic"), Ok(MaterialMode::Acrylic));
        assert!(MaterialMode::parse("bogus").is_err());
        assert!(MaterialMode::parse("").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn legacy_tint_uses_abgr_alpha_layout() {
        for dark in [true, false] {
            assert_eq!(legacy_tint(dark) >> 24, 0x99, "最高字节是 60% alpha");
        }
        let dark = legacy_tint(true);
        // 低字节是红色通道：冷色暗底蓝 > 红；浅色底三通道都高
        assert!((dark & 0xff) < ((dark >> 16) & 0xff));
        assert!((legacy_tint(false) & 0xff) > 0xf0);
    }
}
