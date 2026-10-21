//! 读 Windows Terminal PowerShell profile 的字体配置。
//!
//! 路径：`%LOCALAPPDATA%\Packages\Microsoft.WindowsTerminal_8wekyb3d8bbwe\LocalState\settings.json`
//! 解析优先级：defaultProfile 指向的 profile → 含 powershell 字样的 profile → profiles.defaults.font
//!
//! 整体定位为「尽力同步」：任何一步失败（包括文件不存在 / JSON 损坏 / 字体字段缺失）都返回 Ok(None)，
//! 调用方走通用等宽字体探测作为回退。错误不进 `Err`，避免前端拿不到结果时整条启动链断掉。
use serde::Serialize;
use std::fs;
use std::path::PathBuf;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WindowsTerminalFont {
    pub face: String,
    pub size: f32,
    /// 命中的 profile 名（如 "PowerShell"），用于设置面板状态展示
    pub source: String,
}

fn local_settings_path() -> Option<PathBuf> {
    let dir: PathBuf = std::env::var_os("LOCALAPPDATA")?.into();
    Some(
        dir.join("Packages")
            .join("Microsoft.WindowsTerminal_8wekyb3d8bbwe")
            .join("LocalState")
            .join("settings.json"),
    )
}

fn read_settings() -> Option<serde_json::Value> {
    let path = local_settings_path()?;
    let text = fs::read_to_string(&path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 从任意 profile 节点抠 font.face / font.size；缺失 face 视为未配置
fn extract_font(value: &serde_json::Value) -> Option<(String, f32)> {
    let face = value
        .get("font")
        .and_then(|f| f.get("face"))
        .and_then(|v| v.as_str())
        .map(str::to_string)?;
    let size = value
        .get("font")
        .and_then(|f| f.get("size"))
        .and_then(|v| v.as_f64())
        .unwrap_or(12.0) as f32;
    Some((face, size))
}

/// 优先 defaultProfile 指向的 profile；找不到再回退到第一个 commandline 含 powershell 的
fn pick_powershell_profile<'a>(value: &'a serde_json::Value) -> Option<&'a serde_json::Value> {
    let list = value
        .get("profiles")
        .and_then(|p| p.get("list"))?
        .as_array()?;
    let default_id = value
        .get("defaultProfile")
        .and_then(|v| v.as_str());
    if let Some(id) = default_id {
        if let Some(profile) = list
            .iter()
            .find(|item| item.get("guid").and_then(|g| g.as_str()) == Some(id))
        {
            return Some(profile);
        }
    }
    list.iter().find(|item| {
        item.get("commandline")
            .and_then(|c| c.as_str())
            .map(|s| s.to_lowercase().contains("powershell"))
            .unwrap_or(false)
    })
}

#[tauri::command]
pub async fn read_windows_terminal_font() -> Result<Option<WindowsTerminalFont>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let value = match read_settings() {
            Some(v) => v,
            None => return Ok(None),
        };

        // 1) profile 自身没设字体时回退 profiles.defaults.font
        let profile = pick_powershell_profile(&value);
        let resolved = profile
            .and_then(extract_font)
            .or_else(|| {
                value
                    .get("profiles")
                    .and_then(|p| p.get("defaults"))
                    .and_then(extract_font)
            });

        let (face, size) = match resolved {
            Some(found) => found,
            None => return Ok(None),
        };
        let source = profile
            .and_then(|p| p.get("name").and_then(|n| n.as_str()))
            .map(str::to_string)
            .unwrap_or_else(|| "Windows Terminal".to_string());

        Ok(Some(WindowsTerminalFont {
            face,
            size,
            source,
        }))
    })
    .await
    .map_err(|err| format!("读取 Windows Terminal 字体任务异常：{err}"))?
}
