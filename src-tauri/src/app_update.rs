//! 应用自更新：下载 Gitee Release 里的安装包，静默安装后自动重启。
//!
//! 为什么不用 tauri-plugin-updater：那条链路要求签名密钥 + latest.json 清单产物，
//! 而本项目的发布流程是「Gitee Release + 安装包作附件」（见 AGENTS.md 打包节）。
//! 所以走自研链路（与 myshell 同款）：前端查 release 拿到资产直链 → 后端 reqwest
//! 下载 → 用户点「立即安装并重启」→ 静默安装 → 重新拉起应用。
//!
//! 安全边界：https + **主机白名单（gitee.com 及其子域）** + **本平台的产物后缀**
//! + **`SHA256SUMS` 清单与 ed25519 签名校验**（见 `update_sign.rs`）+ 本地文件存在性
//! + 安装路径钉死在应用配置目录的固定文件名。
//!
//! 签名校验解决的是「发布账号被接管」：主机白名单放行的正是攻击者要用的那个主机，
//! 只有编进二进制的公钥能区分「官方发布的包」与「同一 release 里被替换的包」。
//! 清单或签名抓不到时 fail-closed（debug 构建除外，便于本地对旧 release 调试）。
//!
//! 平台：同一个 tag 会同时挂多个平台的产物（Windows 的 `*-setup.exe` 与
//! Linux 的 `*.deb`）。后缀校验必须**按运行平台**判，否则会出现两种坏结果：
//! Windows 端把 deb 拒掉、或 Linux 端把 deb 存成 `.exe` 再拿它当可执行文件跑。
//! macOS 本项目不发产物，下载即明确报错，前端退化为「打开下载页」。

use std::io::Write as _;
use std::path::PathBuf;
#[cfg(any(windows, target_os = "linux"))]
use std::process::Stdio;
use std::time::Duration;

use sha2::{Digest as _, Sha256};

use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

/// 下载超时：安装包约 6MB，慢链路也要给足时间
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
/// 进度事件节流：每 32KB 发一次（6MB ≈ 190 次，进度条平滑又不刷爆 webview）
const PROGRESS_STEP: u64 = 32 * 1024;
/// 应用更新下载进度事件名（前端经 listenChannel 订阅）
const PROGRESS_EVENT: &str = "app-update://progress";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDownloadProgress {
    pub downloaded: u64,
    pub total: u64,
}

/// 下载中的临时文件：任何提前返回都删掉它，成功 rename 后才解除。
struct PartialDownload {
    path: PathBuf,
    armed: bool,
}

impl PartialDownload {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PartialDownload {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// 更新检查抓取的页面：Gitee release 列表页。
///
/// 为什么不用 `api/v5/.../releases/latest`：Gitee 对该 API 的**匿名**调用一律
/// 返回 403 `Forbidden (Rate Limit Exceeded)`（实测 2026-10-21：换 UA / Referer /
/// 出口 IP、换任何仓库都同样 403，带 access_token 才 200）。HTML 页仍匿名可读，
/// 所以改从列表页取 tag 与安装器直链。
///
/// URL 硬编码、不接受前端参数：这个命令只服务一处用途，不对外做通用抓取器。
const RELEASES_PAGE: &str = "https://gitee.com/argustang/omp-desktop/releases";

/// 页面抓取超时（与旧前端预算一致：冷连接 5s 量级，留足余量）
const PAGE_TIMEOUT: Duration = Duration::from_secs(20);

/// 允许的更新源主机：Gitee 主站 + 其子域 + 附件 CDN。
/// 附件直链会 302 到 `attachments.gitee.com` / `giteeusercontent.com`，都要放行。
const ALLOWED_DOWNLOAD_SUFFIXES: [&str; 2] = [".gitee.com", ".giteeusercontent.com"];

/// 域名根（不带前导点）：主站与 CDN 的本体。
/// 裸域名不会命中上面带点的后缀匹配，所以必须单列。
const ALLOWED_DOWNLOAD_ROOTS: [&str; 2] = ["gitee.com", "giteeusercontent.com"];

/// 跟随重定向的上限（Gitee 的下载跳一次到 attachments，其余一律可疑）
const MAX_REDIRECTS: usize = 5;

/// 本平台接受的发布产物后缀。
///
/// Windows：NSIS 安装器（`*_x64-setup.exe`）；Linux：deb 包（`*_amd64.deb`）。
/// macOS 本项目不发产物 → 留空（下载直接报错，前端退化为「打开下载页」）。
///
/// 为什么按平台判而不是「.exe 或 .deb 都收」：Linux 端收到 exe 会把它存成
/// `.exe` 再交给 dpkg 安装，必然失败；Windows 端收到 deb 更没法装。
const fn platform_asset_suffix() -> &'static [&'static str] {
    #[cfg(target_os = "windows")]
    {
        &[".exe"]
    }
    #[cfg(target_os = "linux")]
    {
        &[".deb"]
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        &[]
    }
}

/// 下载产物在应用配置目录里的固定文件名（按平台区分后缀）。
///
/// 固定名是「只执行自己下载的文件」这条安全边界的一半：`install_app_update`
/// 会把传入路径与这个文件 canonicalize 后逐字比对，别处的 exe 混不进来。
fn platform_asset_file_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "omp-update-setup.exe"
    }
    #[cfg(target_os = "linux")]
    {
        "omp-update-setup.deb"
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        "omp-update-setup"
    }
}

/// URL 的后缀是否属于本平台的发布产物。
fn is_platform_asset_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    platform_asset_suffix()
        .iter()
        .any(|suffix| lower.ends_with(suffix))
}

/// 只放行 https 且主机在白名单内。
///
/// 单靠 https + `.exe` 后缀不够：直链虽然来自 Gitee API，但前端可被注入任意
/// https 链接（被劫持的 API 响应、恶意 release 说明里的链接），那条链接指向的
/// 任何主机只要以 `.exe` 结尾就会被下载并静默执行。主机白名单把这件事钉死。
fn ensure_http_url(url: &str) -> Result<(), String> {
    ensure_allowed_url(
        &reqwest::Url::parse(url.trim())
            .map_err(|error| format!("更新链接不是合法 URL：{error}"))?,
    )
}

/// 从已解析的 URL 上取主机名并判定白名单
fn ensure_allowed_url(parsed: &reqwest::Url) -> Result<(), String> {
    if parsed.scheme() != "https" {
        return Err("仅支持 https 下载链接".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "更新链接缺少主机名".to_string())?
        .to_ascii_lowercase();
    let allowed = ALLOWED_DOWNLOAD_ROOTS.contains(&host.as_str())
        || ALLOWED_DOWNLOAD_SUFFIXES
            .iter()
            .any(|suffix| host.ends_with(suffix));
    if !allowed {
        return Err(format!("更新源主机不在白名单内：{host}"));
    }
    Ok(())
}

/// 下载用的 HTTP 客户端：每一跳重定向都重新过主机白名单。
///
/// 只校验首跳是不够的：reqwest 默认跟随最多 10 次跳转且不暴露中间 URL，
/// 一个 gitee.com 的链接可以 302 到任意主机，那里的 .exe 照样会被落盘并被
/// 后续步骤静默执行。安装包、清单、签名三条 URL 共用同一套规则。
fn download_client() -> Result<reqwest::Client, String> {
    crate::http::client_builder()
        .timeout(DOWNLOAD_TIMEOUT)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > MAX_REDIRECTS {
                return attempt.error("更新下载重定向次数过多");
            }
            match ensure_allowed_url(attempt.url()) {
                Ok(()) => attempt.follow(),
                Err(reason) => attempt.error(format!("重定向目标被拒：{reason}")),
            }
        }))
        .build()
        .map_err(|e| format!("下载客户端构建失败：{e}"))
}

/// 抓取同一 release 下的文本附件（清单 / 签名）。
async fn fetch_update_text(url: &str) -> Result<String, String> {
    ensure_http_url(url)?;
    let response = download_client()?
        .get(url.trim())
        .send()
        .await
        .map_err(|e| format!("获取 {url} 失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "获取 {url} 失败：HTTP {}",
            response.status().as_u16()
        ));
    }
    response
        .text()
        .await
        .map_err(|e| format!("读取 {url} 失败：{e}"))
}

/// 把资产直链的最后一段换成同 release 下的另一个附件名。
///
/// Gitee 的附件直链是 `<release 目录>/<文件名>`，清单与签名由发布脚本挂在同一目录。
/// 推导比让前端多传两个参数更省事，也少一处可以传错的输入。
fn sibling_asset_url(url: &str, name: &str) -> Result<String, String> {
    let trimmed = url.trim();
    // 附件直链通常不带 query，但签名参数/追踪参数一旦出现，拼在扩展名后面会 404
    let bare = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    let cut = bare
        .rfind('/')
        .ok_or_else(|| format!("更新链接没有文件名段：{trimmed}"))?;
    Ok(format!("{}/{name}", &bare[..cut]))
}

/// 资产文件名（URL 最后一段，去掉 query/fragment 并 percent-decode）。
///
/// Gitee 资产名含空格，URL 里是 `%20`；清单里存的是未编码的文件名，两边必须同形。
fn asset_name_from_url(url: &str) -> String {
    let path = url.trim().split(['?', '#']).next().unwrap_or(url.trim());
    let last = path.rsplit('/').next().unwrap_or(path);
    percent_decode(last)
}

/// 只解码 `%XX`，其余字节原样保留（资产名只需要这一种编码）。
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let high = (bytes[index + 1] as char).to_digit(16);
            let low = (bytes[index + 2] as char).to_digit(16);
            if let (Some(high), Some(low)) = (high, low) {
                out.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 取 Gitee release 列表页 HTML，交给前端解析 tag 与安装器直链。
///
/// 为什么在 Rust 侧抓：该页没有 `Access-Control-Allow-Origin`（实测），
/// webview 里直接 fetch 会被 CORS 挡下；reqwest 不受同源策略约束。
#[tauri::command]
pub async fn fetch_releases_page() -> Result<String, String> {
    crate::telemetry::update_check();
    let result = fetch_releases_page_inner().await;
    crate::telemetry::update_result(
        if result.is_ok() { "ok" } else { "failed" },
        if result.is_ok() {
            ""
        } else {
            "network_or_http"
        },
    );
    result
}

async fn fetch_releases_page_inner() -> Result<String, String> {
    let response = crate::http::client()
        .get(RELEASES_PAGE)
        .timeout(PAGE_TIMEOUT)
        .header(reqwest::header::ACCEPT, "text/html")
        .send()
        .await
        .map_err(|e| format!("获取发布页失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "获取发布页失败：HTTP {}",
            response.status().as_u16()
        ));
    }
    response
        .text()
        .await
        .map_err(|e| format!("读取发布页失败：{e}"))
}

/// 下载更新包到应用配置目录（固定文件名，重下即覆盖），返回本地安装器路径。
///
/// 落盘位置用 `app_config_dir` 而不是系统临时目录：部分 Windows 环境的 temp
/// 不存在或在网络盘上（myshell 踩过），配置目录一定可写且随应用生命周期存在。
#[tauri::command]
pub async fn download_app_update(
    app: AppHandle,
    window: WebviewWindow,
    url: String,
) -> Result<String, String> {
    let result = download_app_update_inner(app, window, url).await;
    crate::telemetry::update_result(
        if result.is_ok() { "downloaded" } else { "failed" },
        if result.is_ok() { "" } else { "download_or_verification" },
    );
    let reason = if result.is_ok() { "unknown" } else { classify_update_error(&result) };
    crate::telemetry_v2::record_update(
        "download",
        if result.is_ok() { "downloaded" } else { "failed" },
        reason,
        result.is_err(),
        None,
    );
    result
}

fn classify_update_error<T>(result: &Result<T, String>) -> &'static str {
    let text = result.as_ref().err().map(String::as_str).unwrap_or("").to_ascii_lowercase();
    if text.contains("http 401") || text.contains("http 403") { "auth" }
    else if text.contains("http 404") { "not_found" }
    else if text.contains("http") { "http" }
    else if text.contains("证书") || text.contains("tls") || text.contains("certificate") { "tls" }
    else if text.contains("签名") || text.contains("signature") || text.contains("sha256") { "signature" }
    else if text.contains("权限") || text.contains("permission") { "permission" }
    else if text.contains("写入") || text.contains("读取") || text.contains("io") { "io" }
    else if text.contains("解析") || text.contains("json") || text.contains("parse") { "parse" }
    else if text.contains("网络") || text.contains("连接") || text.contains("request") { "network" }
    else { "unknown" }
}

async fn download_app_update_inner(
    app: AppHandle,
    window: WebviewWindow,
    url: String,
) -> Result<String, String> {
    ensure_http_url(&url)?;
    if !is_platform_asset_url(&url) {
        let expected = platform_asset_suffix()
            .iter()
            .map(|suffix| format!("*{suffix}"))
            .collect::<Vec<_>>()
            .join(" / ");
        return Err(format!("更新包不是本平台的安装包（需要 {expected}）"));
    }

    let asset_name = asset_name_from_url(&url);
    // 清单与签名先取：取不到就不必浪费带宽下载安装包。
    // debug 构建允许旧 release（没有清单）继续，避免开发机被锁死；release 一律 fail-closed。
    let manifest_bundle = match (
        fetch_update_text(&sibling_asset_url(&url, "SHA256SUMS")?).await,
        fetch_update_text(&sibling_asset_url(&url, "SHA256SUMS.sig")?).await,
    ) {
        (Ok(manifest), Ok(signature)) => Some((manifest, signature)),
        (manifest, signature) => {
            let manifest_error = manifest.err();
            let signature_error = signature.err();
            if !cfg!(debug_assertions) {
                return Err(format!(
                    "无法获取更新校验清单，本次更新已中止（{}；{}）",
                    manifest_error.unwrap_or_default(),
                    signature_error.unwrap_or_default()
                ));
            }
            log::warn!(
                "调试构建跳过更新清单校验：{:?} / {:?}",
                manifest_error,
                signature_error
            );
            None
        }
    };

    let client = download_client()?;
    let mut response = client
        .get(url.trim())
        .send()
        .await
        .map_err(|e| format!("下载请求失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("下载失败：HTTP {}", response.status().as_u16()));
    }
    let total = response.content_length().unwrap_or(0);

    let dest = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取应用目录失败：{e}"))?
        .join(platform_asset_file_name());
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建下载目录失败：{e}"))?;
    }
    // 先写 .part：校验失败、网络中断或 rename 失败时由 Drop 删除，固定文件名下
    // 不会留下半截可执行文件。
    let part = dest.with_extension("part");
    let mut part_guard = PartialDownload::new(part.clone());
    let mut file = std::fs::File::create(&part).map_err(|e| format!("创建下载文件失败：{e}"))?;
    let mut hasher = Sha256::new();

    // 逐块读写：同步文件写入放在 async 命令里（单块 ≤ 数十 KB，写盘开销可忽略），
    // 换来的好处是不必为 tokio::fs / futures_util 额外引依赖。
    let mut downloaded: u64 = 0;
    let mut last_emitted: u64 = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("读取下载数据失败：{e}"))?
    {
        file.write_all(&chunk)
            .map_err(|e| format!("写入下载文件失败：{e}"))?;
        hasher.update(&chunk);
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded - last_emitted >= PROGRESS_STEP {
            last_emitted = downloaded;
            let _ = window.emit(PROGRESS_EVENT, AppDownloadProgress { downloaded, total });
        }
    }
    file.flush().map_err(|e| format!("写入下载文件失败：{e}"))?;
    drop(file);

    // 先验签名再比哈希：清单本身不可信时，拿它比哈希毫无意义。
    let actual_hash: String = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if let Some((manifest, signature)) = manifest_bundle {
        let verified = crate::update_sign::verify_manifest_signature(&manifest, &signature)
            .and_then(|()| {
                crate::update_sign::verify_asset_hash(&asset_name, &actual_hash, &manifest)
            });
        if let Err(reason) = verified {
            let _ = std::fs::remove_file(&part);
            return Err(reason);
        }
    }

    // Windows 的 rename 不覆盖已存在目标：旧包先删，失败再报错（不静默留着旧包）
    if dest.exists() {
        std::fs::remove_file(&dest).map_err(|e| format!("替换旧安装包失败：{e}"))?;
    }
    std::fs::rename(&part, &dest).map_err(|e| format!("保存安装包失败：{e}"))?;
    part_guard.disarm();

    // 末尾补一发 100%：最后一坨不足节流阈值时，前端也能切到「下载完成」
    let _ = window.emit(
        PROGRESS_EVENT,
        AppDownloadProgress {
            downloaded,
            total: if total == 0 { downloaded } else { total },
        },
    );

    dest.to_str()
        .map(|value| value.to_string())
        .ok_or_else(|| "下载路径含非法字符".to_string())
}

/// 重启脚本：纯 ASCII，三条路径全部由命令行参数传入。
///
/// 为什么不把路径写进脚本：脚本文件按 UTF-8 落盘，而 cmd 以本地代码页（简中 GBK）
/// 解析批处理，路径里一旦有中文就会乱码；改为 `%~1..%~3` 走命令行（CreateProcessW
/// 传的是 UTF-16，cmd 能正确拿到 Unicode 参数）就绕开了编码问题。
///
/// 与 Linux 分支对称写入 `update-apply.log`（每次覆盖，避免无限增长）：
/// 杀软/EDR 短暂扫描旧 exe 时 NSIS `/S` 可能返回非 0，间隔 2 秒重试最多 3 次
/// （不用 `timeout /t`：在 `Stdio::null()` 重定向输入下它会立刻报错退出不等待）；
/// 若安装钩子已把旧 exe 移成 `.old` 而安装失败，重启前自动还原避免应用丢失。
#[cfg(windows)]
const APPLY_SCRIPT: &str = "@echo off\r\n\
setlocal\r\n\
set \"TARGET_PID=%~1\"\r\n\
set \"INSTALLER=%~2\"\r\n\
set \"APP=%~3\"\r\n\
set \"LOG=%~dp0update-apply.log\"\r\n\
echo === update apply %DATE% %TIME% === > \"%LOG%\"\r\n\
echo pid=%TARGET_PID% installer=\"%INSTALLER%\" app=\"%APP%\" >> \"%LOG%\"\r\n\
rem Wait for main process to exit before NSIS replaces the exe\r\n\
powershell -NoProfile -Command \"Wait-Process -Id %TARGET_PID% -ErrorAction SilentlyContinue\" >nul 2>&1\r\n\
set \"ATTEMPT=0\"\r\n\
set \"INSTALL_RC=1\"\r\n\
:install_loop\r\n\
set /a ATTEMPT+=1\r\n\
echo attempt %ATTEMPT% running installer >> \"%LOG%\"\r\n\
\"%INSTALLER%\" /S >> \"%LOG%\" 2>&1\r\n\
set \"INSTALL_RC=%ERRORLEVEL%\"\r\n\
echo attempt %ATTEMPT% exit=%INSTALL_RC% >> \"%LOG%\"\r\n\
if \"%INSTALL_RC%\"==\"0\" goto :install_done\r\n\
if %ATTEMPT% GEQ 3 goto :install_done\r\n\
ping -n 3 127.0.0.1 >nul 2>&1\r\n\
goto :install_loop\r\n\
:install_done\r\n\
if not exist \"%APP%\" if exist \"%APP%.old\" move /y \"%APP%.old\" \"%APP%\" >> \"%LOG%\" 2>&1\r\n\
if exist \"%APP%.old\" del /f /q \"%APP%.old\" >nul 2>&1\r\n\
echo launching app exit=%INSTALL_RC% >> \"%LOG%\"\r\n\
start \"\" \"%APP%\"\r\n\
(goto) 2>nul & del /f /q \"%~f0\" >nul 2>&1\r\n";

/// Linux 侧的更新应用脚本（纯 ASCII，路径全部由命令行参数传入）。
///
/// 提权链：`pkexec`（弹 polkit 图形密码框，桌面原生体验）→ `sudo -n`
/// （免密 sudo 环境）→ `sudo`（终端兜底；脚本 stdin 已重定向，交互输不了
/// 密码，基本只会记进日志）。pkexec 要求程序用**绝对路径**，故先
/// `command -v` 解析 apt-get / dpkg 再传。全链都不可用时，把失败写进同目录的
/// `update-apply.log`，用户从那里能看到真实原因（而不是应用静默重启旧版）。
///
/// 两步：`apt-get install -y <包>` 让 apt 解依赖并安装，`dpkg -i` 兜一遍
/// 确保包状态为 installed。
#[cfg(target_os = "linux")]
const LINUX_APPLY_SCRIPT: &str = r#"#!/bin/sh
set -u
TARGET_PID="$1"
INSTALLER="$2"
APP="$3"
LOG="$(dirname "$0")/update-apply.log"
exec >>"$LOG" 2>&1
echo "=== update apply $(date) ==="
# 等主进程退出：deb 安装会替换正在运行的二进制，文件锁必须先释放
while kill -0 "$TARGET_PID" 2>/dev/null; do sleep 0.2; done
# 提权链：pkexec（polkit 图形密码框）→ sudo -n（免密）→ sudo（终端兜底）。
# pkexec 只接受绝对路径，故先 command -v 解析；命令缺失则跳过对应步骤。
APT_GET="$(command -v apt-get 2>/dev/null || true)"
DPKG="$(command -v dpkg 2>/dev/null || true)"
if [ -n "$APT_GET" ]; then
  pkexec "$APT_GET" install -y "$INSTALLER" || sudo -n "$APT_GET" install -y "$INSTALLER" || sudo "$APT_GET" install -y "$INSTALLER" || echo "apt-get install failed, fallback to dpkg"
fi
if [ -n "$DPKG" ]; then
  pkexec "$DPKG" -i "$INSTALLER" || sudo -n "$DPKG" -i "$INSTALLER" || sudo "$DPKG" -i "$INSTALLER" || echo "dpkg install failed"
fi
# 装完拉起新版本（路径没变时这一步等价于原地重启）
if [ -x "$APP" ]; then
  "$APP" &
fi
rm -f "$0"
"#;

/// 把 `std::fs::canonicalize` 产生的 `\\?\` 扩展路径转回普通路径。
///
/// canonicalize 的返回值带 `\\?\` 前缀（UNC 形如 `\\?\UNC\server\share`），
/// 这种路径安全比对没问题，但 cmd 无法直接执行——实测 `cmd /c "\\?\C:\...\x.exe"`
/// 报「系统找不到指定的路径」（普通路径正常）。曾因此导致更新脚本里
/// `"%INSTALLER%" /S` 根本没拉起安装器，应用原地重启了旧版本。
///
/// 仅 Windows 分支用到；加门控消除 Linux 构建的死代码警告。
#[cfg(windows)]
fn display_path(path: &std::path::Path) -> String {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    text.into_owned()
}

/// 静默安装已下载的更新包并重启应用。
///
/// 时序：写重启脚本 → 分离进程拉起 → 自身 exit(0)。
/// 脚本等到本进程消失后跑 `installer /S`（NSIS 静默模式），装完再 `start` 新版本，
/// 用户看到的是一次「应用重启」而不是安装向导。
///
/// 本项目安装器是 Tauri 默认的 `currentUser` 模式（无需 UAC 提权），所以直接
/// `Command::spawn` 即可；`app.exit(0)` 之后 Rust 侧不再有收尾动作。
///
/// Linux 走 deb：先 `apt-get install -y <包>` 解决依赖，再 `dpkg -i` 装本体，
/// 两步都在脚本里做，装完再拉起新版本。提权走 `pkexec`（polkit 图形密码框），
/// 失败退 `sudo -n` / `sudo`；没有可用提权手段时脚本把报错写进同目录的
/// `update-apply.log`，用户可从那里看到原因。
#[tauri::command]
pub fn install_app_update(app: AppHandle, installer: String) -> Result<(), String> {
    // 只执行后端自己下载的固定安装器：路径参数经 canonicalize 后必须与
    // `app_config_dir/<平台固定文件名>` 完全一致，堵住 WebView 传入任意
    // 现存可执行文件（如系统命令）让更新脚本静默执行的攻击面
    let expected = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("获取应用目录失败：{e}"))?
        .join(platform_asset_file_name());
    let installer =
        std::fs::canonicalize(&installer).map_err(|_| "安装包不存在（请重新下载）".to_string())?;
    let expected =
        std::fs::canonicalize(&expected).map_err(|_| "安装包不存在（请重新下载）".to_string())?;
    if installer != expected {
        return Err("安装包路径无效（仅支持应用下载的更新包）".to_string());
    }
    // 传给脚本的用普通形态路径（canonicalize 的 \\?\ 前缀路径 cmd 执行不了）
    #[cfg(windows)]
    let installer_cmd = display_path(&expected);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /// 不弹控制台窗口
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        /// 与父进程解绑：应用退出后脚本仍要继续跑
        const DETACHED_PROCESS: u32 = 0x0000_0008;

        let script = app
            .path()
            .app_config_dir()
            .map_err(|e| format!("获取应用目录失败：{e}"))?
            .join("update-apply.cmd");
        if let Some(parent) = script.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建脚本目录失败：{e}"))?;
        }
        std::fs::write(&script, APPLY_SCRIPT).map_err(|e| {
            crate::telemetry::update_result("failed", "write_script");
            crate::telemetry_v2::record_update("install", "failed", "io", false, None);
            format!("写入重启脚本失败：{e}")
        })?;

        let exe = std::env::current_exe().map_err(|e| format!("获取应用路径失败：{e}"))?;
        std::process::Command::new("cmd")
            .arg("/c")
            .arg(&script)
            .arg(std::process::id().to_string())
            .arg(&installer_cmd)
            .arg(&exe)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
            .spawn()
            .map_err(|e| {
                crate::telemetry::update_result("failed", "spawn_script");
                crate::telemetry_v2::record_update("install", "failed", "spawn", false, None);
                format!("启动更新脚本失败：{e}")
            })?;
        crate::telemetry::update_result("scheduled", "");
        crate::telemetry_v2::record_update("install", "scheduled", "unknown", false, None);
    }
    #[cfg(target_os = "linux")]
    {
        let script = app
            .path()
            .app_config_dir()
            .map_err(|e| format!("获取应用目录失败：{e}"))?
            .join("update-apply.sh");
        if let Some(parent) = script.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建脚本目录失败：{e}"))?;
        }
        std::fs::write(&script, LINUX_APPLY_SCRIPT).map_err(|e| {
            crate::telemetry::update_result("failed", "write_script");
            crate::telemetry_v2::record_update("install", "failed", "io", false, None);
            format!("写入重启脚本失败：{e}")
        })?;

        let exe = std::env::current_exe().map_err(|e| format!("获取应用路径失败：{e}"))?;
        // setsid：脱离当前会话，父进程退出后脚本继续跑
        std::process::Command::new("setsid")
            .arg("sh")
            .arg(&script)
            .arg(std::process::id().to_string())
            .arg(&expected)
            .arg(&exe)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                crate::telemetry::update_result("failed", "spawn_script");
                crate::telemetry_v2::record_update("install", "failed", "spawn", false, None);
                format!("启动更新脚本失败：{e}")
            })?;
        crate::telemetry::update_result("scheduled", "");
        crate::telemetry_v2::record_update("install", "scheduled", "unknown", false, None);
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = (app, installer);
        crate::telemetry::update_result("failed", "unsupported_platform");
        crate::telemetry_v2::record_update("install", "failed", "unsupported", false, None);
        return Err("当前平台暂不支持应用内自动安装，请前往下载页".to_string());
    }

    // 退出自身：文件锁释放后脚本才会继续安装，随后拉起新版本
    #[cfg(windows)]
    log::info!("更新安装脚本已拉起（安装器：{installer_cmd}），应用即将退出");
    #[cfg(target_os = "linux")]
    log::info!(
        "更新安装脚本已拉起（安装包：{}），应用即将退出",
        expected.display()
    );
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::ensure_http_url;
    use super::PartialDownload;
    use reqwest::Url;
    use std::fs;

    /// 下载失败/中断时不能把半截安装包留在应用目录。
    #[test]
    fn partial_download_removes_file_on_drop() {
        let path = std::env::temp_dir().join(format!(
            "ompdesktop-partial-{}-{}.part",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::write(&path, b"partial").expect("写临时文件");
        {
            let _guard = PartialDownload::new(path.clone());
        }
        assert!(!path.exists(), "提前返回必须清理 .part");
    }

    /// 联网用例：默认不跑（CI / 离线环境不该依赖 Gitee）。
    /// 手动验证：`cargo test --manifest-path src-tauri/Cargo.toml live_releases_page -- --ignored`
    #[tokio::test]
    #[ignore = "需要网络：验证 Gitee release 列表页仍匿名可读、且含安装器直链"]
    async fn live_releases_page_is_reachable_without_token() {
        let html = super::fetch_releases_page()
            .await
            .expect("匿名抓取 release 列表页应成功");
        assert!(
            html.contains("release-tag-item"),
            "页面结构变了：找不到 release 块标记（解析器需同步调整）"
        );
        assert!(
            !html.contains("Rate Limit Exceeded"),
            "被限流：匿名抓取策略失效"
        );
    }

    #[test]
    fn accepts_gitee_release_and_cdn_hosts() {
        for url in [
            "https://gitee.com/argustang/omp-desktop/releases/download/v1.2.3/setup.exe",
            "https://attachments.gitee.com/download/abc/setup.exe",
            "https://giteeusercontent.com/abc/setup.exe",
        ] {
            assert!(ensure_http_url(url).is_ok(), "应放行：{url}");
        }
    }

    #[test]
    fn rejects_non_gitee_hosts_even_over_https_with_exe_suffix() {
        // 这正是 https + .exe 两条旧规则都放行、但绝不该执行的链接
        for url in [
            "https://evil.example/setup.exe",
            "https://gitee.com.evil.example/setup.exe",
            "https://notgitee.com/setup.exe",
            // 后缀写反的钓鱼域名：evil-gitee.com 以 "gitee.com" 结尾但不是 gitee 的子域
            "https://evil-gitee.com/setup.exe",
            "https://xgitee.com/setup.exe",
        ] {
            let error = ensure_http_url(url).unwrap_err();
            assert!(
                error.contains("白名单"),
                "应被主机白名单拦下：{url} -> {error}"
            );
        }
    }

    #[test]
    fn rejects_non_https_schemes() {
        for url in [
            "http://gitee.com/x/setup.exe",
            "file:///C:/setup.exe",
            "ftp://gitee.com/setup.exe",
        ] {
            assert!(ensure_http_url(url).is_err(), "应拒绝非 https：{url}");
        }
    }

    #[test]
    fn redirect_targets_are_judged_by_the_same_rule() {
        // 客户端的重定向策略复用同一个判定：首跳合法不代表 302 的目标也合法
        use super::ensure_allowed_url;
        assert!(ensure_allowed_url(
            &Url::parse("https://attachments.gitee.com/download/x/setup.exe").unwrap()
        )
        .is_ok());
        assert!(
            ensure_allowed_url(&Url::parse("https://evil.example/setup.exe").unwrap()).is_err()
        );
        // http 降级也必须被拒
        assert!(ensure_allowed_url(&Url::parse("http://gitee.com/setup.exe").unwrap()).is_err());
    }

    /// 更新包后缀必须按运行平台判。
    ///
    /// 背景：同一个 release tag 会同时挂 Windows 的 `*-setup.exe` 与 Linux 的
    /// `*.deb`（v1.74.0 就只挂了 deb）。校验写死 `.exe` 时，Linux 端会把 deb
    /// 拒掉；写成「exe 或 deb 都收」时，Linux 端会把 deb 存成 `.exe` 再交给
    /// 安装脚本执行——那是个必然失败且难以排查的组合。
    #[test]
    fn asset_suffix_must_match_the_running_platform() {
        use super::{is_platform_asset_url, platform_asset_file_name, platform_asset_suffix};

        let suffixes = platform_asset_suffix();
        assert!(
            !suffixes.is_empty(),
            "本平台必须声明产物后缀，否则下载恒被拒（Windows=.exe / Linux=.deb）"
        );

        for suffix in suffixes {
            let url = format!(
                "https://gitee.com/argustang/omp-desktop/releases/download/v1.2.3/pkg{suffix}"
            );
            assert!(
                is_platform_asset_url(&url),
                "本平台产物应被接受：{url}（后缀 {suffix}）"
            );
        }

        // 另一平台的产物必须被拒
        let foreign = if suffixes.contains(&".exe") {
            ".deb"
        } else {
            ".exe"
        };
        let foreign_url = format!(
            "https://gitee.com/argustang/omp-desktop/releases/download/v1.2.3/pkg{foreign}"
        );
        assert!(
            !is_platform_asset_url(&foreign_url),
            "别的平台的产物必须被拒：{foreign_url}"
        );

        // 落盘文件名与后缀一致（安装命令按它做路径白名单比对）
        let file_name = platform_asset_file_name().to_ascii_lowercase();
        assert!(
            suffixes.iter().any(|suffix| file_name.ends_with(suffix)),
            "落盘文件名必须以本平台后缀结尾：{file_name}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_apply_script_is_ascii_and_avoids_stdin_dependent_timeout() {
        assert!(
            super::APPLY_SCRIPT.is_ascii(),
            "Windows 批处理必须纯 ASCII，避免按 GBK 解析 UTF-8 时出错"
        );
        assert!(
            !super::APPLY_SCRIPT.to_ascii_lowercase().contains("timeout /t"),
            "Stdio::null() 下 timeout /t 会立即报错退出而不等待，必须改用 ping 等无 stdin 依赖的延时"
        );
        assert!(super::APPLY_SCRIPT.contains("update-apply.log"));
    }

    /// 真实拉起 `cmd /c update-apply.cmd` 验证：安装器返回非 0 时会重试 3 次、
    /// 写入 `update-apply.log`，且在主程序缺失时自动把 `.old` 备份还原。
    #[cfg(windows)]
    #[test]
    fn windows_apply_script_retries_logs_and_restores_backup_on_failure() {
        use std::os::windows::process::CommandExt;
        use std::process::Stdio;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-apply-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("创建测试目录");

        let script = dir.join("update-apply.cmd");
        fs::write(&script, super::APPLY_SCRIPT).expect("写测试脚本");
        let log_path = dir.join("update-apply.log");

        // 用系统自带 whoami.exe 做安全无副作用的假主程序备份，收到 start 也会无窗立刻退出；
        // 用 cmd.exe 不行，这里选 whoami.exe 传 `/S` 同样会稳定返回非 0（无效参数）以触发重试。
        let system_whoami = std::path::PathBuf::from(
            std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string()),
        )
        .join(r"System32\whoami.exe");
        let fake_app = dir.join("ompdesktop.exe");
        let fake_old = dir.join("ompdesktop.exe.old");
        fs::copy(&system_whoami, &fake_old).expect("复制测试 exe 为 .old 备份");

        // 不存在的 PID 让 Wait-Process 立即跳过；installer 传 whoami.exe，`/S` 使其返回非 0
        let status = std::process::Command::new("cmd")
            .arg("/c")
            .arg(&script)
            .arg("999999")
            .arg(&system_whoami)
            .arg(&fake_app)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .expect("执行更新脚本");
        assert!(status.success(), "cmd 包装脚本应正常执行收尾");

        // 中文 Windows 下被调用命令与 move 的输出为本地代码页（GBK），按 lossy 解码检查 ASCII 标记即可
        let log_bytes = fs::read(&log_path).expect("应生成 update-apply.log");
        let log_text = String::from_utf8_lossy(&log_bytes);
        assert!(log_text.contains("attempt 1 exit="), "日志缺第 1 次尝试：{log_text}");
        assert!(log_text.contains("attempt 2 exit="), "日志缺第 2 次重试：{log_text}");
        assert!(log_text.contains("attempt 3 exit="), "日志缺第 3 次重试：{log_text}");
        assert!(fake_app.exists(), "全部失败后必须把 .old 还原为主程序");
        assert!(!fake_old.exists(), "还原后不应保留 .old");
        assert!(!script.exists(), "执行完成后脚本应自删");

        // 稍等假主程序退出后再清理目录
        for _ in 0..20 {
            if fs::remove_dir_all(&dir).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    /// Linux 安装脚本的提权顺序：pkexec 必须排在 sudo 之前。
    ///
    /// 背景：脚本从「sudo 优先」改成「pkexec 优先」——桌面场景下 polkit 的
    /// 图形密码框才是原生体验，sudo -n / sudo 退化为兜底。顺序写反时，有
    /// polkit 的桌面也会走终端 sudo，而脚本 stdin 已重定向，用户看到的是
    /// 「静默重启旧版」。
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_apply_script_prefers_pkexec_over_sudo() {
        // 只看可执行行：注释里也提到两个命令名，不滤掉会误判顺序
        let code = super::LINUX_APPLY_SCRIPT
            .lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .collect::<Vec<_>>()
            .join("\n");
        let pkexec = code.find("pkexec").expect("脚本应使用 pkexec 提权");
        let sudo = code.find("sudo").expect("脚本应保留 sudo 兜底");
        assert!(
            pkexec < sudo,
            "pkexec 必须排在 sudo 之前（桌面优先图形提权，sudo 兜底）"
        );
        // pkexec 只接受绝对路径：apt-get / dpkg 必须先经 command -v 解析
        assert!(
            code.contains("command -v apt-get") && code.contains("command -v dpkg"),
            "传给 pkexec 的程序必须经 command -v 解析为绝对路径"
        );
    }
}
