//! 私网项目预览窗口：只接受回环或 RFC1918 地址的 HTTP(S) 页面。
//! 它是独立 WebView，不注入桌面 SPA、不授予 Tauri 命令，也不读取任意文件。

use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use url::{Host, Url};

const WINDOW_LABEL: &str = "project-preview";
static OPEN_LOCK: Mutex<()> = Mutex::new(());

fn private_preview_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "预览地址无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("预览只允许无凭据的 HTTP(S) 地址".to_string());
    }
    let allowed = match url.host() {
        Some(Host::Domain("localhost")) => true,
        Some(Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    if !allowed {
        return Err("预览仅允许本机或私网 IP，不允许公网地址与域名".to_string());
    }
    Ok(url)
}

fn navigate_or_create(app: &AppHandle, raw: &str) -> Result<(), String> {
    let url = private_preview_url(raw)?;
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        window
            .navigate(url.clone())
            .map_err(|error| format!("切换预览失败：{error}"))?;
        window
            .show()
            .map_err(|error| format!("显示预览失败：{error}"))?;
        window
            .set_focus()
            .map_err(|error| format!("聚焦预览失败：{error}"))?;
        return Ok(());
    }
    WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::External(url))
        .title("OMP 项目预览")
        .inner_size(1120.0, 760.0)
        .min_inner_size(640.0, 480.0)
        .center()
        .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
        .visible(false)
        .on_navigation(move |next| private_preview_url(next.as_str()).is_ok())
        .build()
        .map_err(|error| format!("创建预览窗口失败：{error}"))?;
    let window = app
        .get_webview_window(WINDOW_LABEL)
        .ok_or("预览窗口创建后不存在")?;
    window
        .show()
        .map_err(|error| format!("显示预览失败：{error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("聚焦预览失败：{error}"))?;
    Ok(())
}

#[tauri::command]
pub async fn open_project_preview(app: AppHandle, url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = OPEN_LOCK.lock().map_err(|_| "预览窗口锁已失效")?;
        navigate_or_create(&app, &url)
    })
    .await
    .map_err(|error| format!("预览任务失败：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::private_preview_url;

    #[test]
    fn accepts_only_loopback_and_private_http() {
        for url in [
            "http://127.0.0.1:5173",
            "https://localhost:3000",
            "http://10.1.2.3:8080",
            "http://192.168.1.2",
        ] {
            assert!(private_preview_url(url).is_ok(), "{url}");
        }
        assert!(private_preview_url("http://[::1]:5173").is_ok());
        for url in [
            "https://example.com",
            "file:///C:/Windows/win.ini",
            "http://127.0.0.1.evil.example",
            "http://user:pass@127.0.0.1",
            "http://169.254.169.254",
            "http://8.8.8.8",
            "http://[::ffff:127.0.0.1]",
        ] {
            assert!(private_preview_url(url).is_err(), "{url}");
        }
    }
}
