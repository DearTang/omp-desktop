//! 登录凭据文件（`account-tokens.json`）的**读取层**。
//!
//! 与 `auth_capture`（开窗口抓取 + 写入）拆开的原因：这里只读文件、不引用
//! webview 符号，转发器（zcode_proxy）与配额重置（quota/zcode_reset）等纯后台
//! 模块引用本模块时，不会把 WebviewWindow 相关原生依赖拉进各自的链接单元。
use std::collections::BTreeMap;

use serde_json::Value;
use tauri::Manager;

/// 凭据文件名（应用私有配置目录；写入侧在 auth_capture）
const TOKENS_FILE: &str = "account-tokens.json";

/// 启动时安装的凭据文件路径：转发器（zcode_proxy）等热路径从这里取——
/// 不持有 tauri AppHandle，也避免把 webview 相关符号拉进各自的链接闭包。
static INSTALLED_TOKENS_PATH: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// 应用启动时调用（spawn 侧）：固定凭据文件路径。重复调用不覆盖。
pub fn install_tokens_path(path: std::path::PathBuf) {
    let _ = INSTALLED_TOKENS_PATH.set(path);
}

pub(crate) fn tokens_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(TOKENS_FILE))
        .map_err(|error| format!("获取应用配置目录失败：{error}"))
}

fn load_saved_from(path: &std::path::Path) -> Option<BTreeMap<String, Value>> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 按供应商读已捕获的登录 token 明文（只在 Rust 侧使用，不回 webview）。
pub fn read_captured_token(app: &tauri::AppHandle, provider_id: &str) -> Option<String> {
    let path = tokens_path(app).ok()?;
    read_token_from(&path, provider_id)
}

fn read_token_from(path: &std::path::Path, provider_id: &str) -> Option<String> {
    load_saved_from(path)?
        .get(provider_id)?
        .get("token")?
        .as_str()
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
}

/// `source` 形如 `localStorage:<key>` / `cookie:<key>` / `cookiejar:<key>` /
/// `detect:cookie:<key>`，取 `<key>` 作为字段名；`detect:*` 是通用探测的产物，
/// 没有稳定字段名，返回 None（否则同一次探测的多个 JWT 会挤进同一个 key，后写覆盖先写）。
///
/// **`cookiejar:` 是第三条通道**（2026-10-17）：HttpOnly 会话 Cookie 在
/// `document.cookie` 里看不见，只能由 Rust 侧读 webview 的 Cookie 罐拿到，
/// 那个通道写出的 source 前缀是 `cookiejar:`。不认它的话 Cookie 虽然落盘了、
/// 字段名却进不了 extras（只有主 token 恰好就是它时才侥幸能用），
/// 下游依旧报「未登录」——
///
/// **只在第一个冒号处切分**：字段名自身可能含冒号（实测智谱的
/// `localStorage:oauth:bigmodel:access_token`），按冒号全切再要求恰好三段会把
/// 这类键连同 `localStorage:zcodejwttoken`（两段）一起判为无效并静默丢弃——
/// 表现为「token 抓到了、extras 却是空的」，下游双凭据（账号 JWT + 业务 token）
/// 永远凑不齐，重置额度一直报「尚未获取 ZCode 登录信息」。
pub(crate) fn credential_key(source: &str) -> Option<String> {
    let (kind, key) = source.split_once(':')?;
    if kind != "localStorage" && kind != "cookie" && kind != "cookiejar" {
        return None;
    }
    let key = key.trim();
    if key.is_empty() {
        return None;
    }
    Some(key.to_string())
}

/// 按字段名取已捕获的凭据明文（只在 Rust 侧使用，不回 webview）。
/// 先查 `extras`，再退回主 token——主 token 自身的 `source` 字段名也算命中。
pub fn read_captured_credential(
    app: &tauri::AppHandle,
    provider_id: &str,
    key: &str,
) -> Option<String> {
    let path = tokens_path(app).ok()?;
    read_credential_from(&path, provider_id, key)
}

/// 同上，但用启动时安装的路径（转发器热路径用，不需要 AppHandle）。
pub fn read_captured_credential_installed(provider_id: &str, key: &str) -> Option<String> {
    let path = INSTALLED_TOKENS_PATH.get()?;
    read_credential_from(path, provider_id, key)
}

fn read_credential_from(path: &std::path::Path, provider_id: &str, key: &str) -> Option<String> {
    let saved = load_saved_from(path)?;
    let item = saved.get(provider_id)?;
    if let Some(value) = item
        .get("extras")
        .and_then(|extras| extras.get(key))
        .and_then(Value::as_str)
    {
        let value = value.trim().to_string();
        if !value.is_empty() {
            return Some(value);
        }
    }
    // 主 token 的 source 也可能正是要找的字段名
    let source = item.get("source").and_then(Value::as_str).unwrap_or("");
    if credential_key(source).as_deref() == Some(key) {
        return item
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(str::to_string);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 字段名解析必须按**首个冒号**切分：真实 source 的段数并不固定。
    /// 智谱实测两把凭据是 `localStorage:zcodejwttoken`（两段）与
    /// `localStorage:oauth:bigmodel:access_token`（四段，键名自身含冒号），
    /// 早先「恰好三段」的匹配把两者都判为无效并静默丢弃，extras 恒空——
    /// 表现为登录成功、token 已落盘，重置额度却一直报「尚未获取 ZCode 登录信息」。
    #[test]
    fn credential_key_handles_two_and_multi_segment_sources() {
        // 两段：JWT 那把，必须能取出
        assert_eq!(
            credential_key("localStorage:zcodejwttoken").as_deref(),
            Some("zcodejwttoken")
        );
        // 四段：键名自身含冒号，必须完整保留（下游按全名取用）
        assert_eq!(
            credential_key("localStorage:oauth:bigmodel:access_token").as_deref(),
            Some("oauth:bigmodel:access_token")
        );
        assert_eq!(
            credential_key("cookie:oauth:zai:access_token").as_deref(),
            Some("oauth:zai:access_token")
        );
        assert_eq!(
            credential_key("cookie:bigmodel_token").as_deref(),
            Some("bigmodel_token")
        );
        // HttpOnly Cookie 罐通道：字段名同样要能被下游按原名取到
        assert_eq!(
            credential_key("cookiejar:_token").as_deref(),
            Some("_token")
        );
        assert_eq!(
            credential_key("cookiejar:oauth:zai:access_token").as_deref(),
            Some("oauth:zai:access_token")
        );
        assert_eq!(credential_key("cookiejar:"), None);
        // 通用探测产物没有稳定字段名：仍不归档，避免多个 JWT 挤同一个 key 互相覆盖
        assert_eq!(credential_key("detect:localStorage:abc"), None);
        assert_eq!(credential_key("detect:cookie:abc"), None);
        // 无冒号 / 空前缀 / 空键名
        assert_eq!(credential_key("zcodejwttoken"), None);
        assert_eq!(credential_key("localStorage:"), None);
        assert_eq!(credential_key("localStorage:   "), None);
    }
}
