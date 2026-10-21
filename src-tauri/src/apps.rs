//! 用外部程序打开当前项目：系统文件管理器（资源管理器 / Finder / xdg-open）与 VS Code。
//!
//! 只接受白名单 target，路径由调用方给出（前端已确保是当前项目目录），
//! 拉起进程后立即返回 —— 不等待、不接管输出（explorer / code 会自行常驻）。
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
fn hide_window(cmd: &mut Command) {
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(target_os = "windows"))]
fn hide_window(_cmd: &mut Command) {}

/// 程序是否在 PATH 上：Windows 用 `where`，类 Unix 用 `which`。
#[cfg(target_os = "windows")]
fn which(program: &str) -> bool {
    let mut cmd = Command::new("cmd");
    cmd.arg("/C").arg("where").arg(program);
    hide_window(&mut cmd);
    cmd.stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(not(target_os = "windows"))]
fn which(program: &str) -> bool {
    Command::new("which")
        .arg(program)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// 拉起进程后立即返回（外部程序常驻，不做 wait，也不读取输出）。
fn spawn_detached(cmd: &mut Command, what: &str) -> Result<(), String> {
    hide_window(cmd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("{what}失败：{err}"))
}

/// 系统文件管理器：目录直接打开；文件在父目录中选中定位。
///
/// `pub(crate)`：托盘「导出日志」打完包要在资源管理器里定位那个 zip，
/// 复用这里的 `/select` 归一化与坏路径校验，不再写第二份。
pub(crate) fn open_in_file_manager(path: &str) -> Result<(), String> {
    let target = std::path::Path::new(path);
    // 对话里提到的路径可能并不存在，explorer 对坏路径是静默失败——
    // 这里提前校验，把明确错误还给前端 toast
    if !target.exists() {
        return Err(format!("路径不存在：{path}"));
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        cmd.arg(explorer_arg(path, target.is_file()));
        spawn_detached(&mut cmd, "打开资源管理器")
    }

    #[cfg(target_os = "macos")]
    {
        // open -R = 在访达中选中定位；目录保持原行为（打开该目录本身）
        let mut cmd = Command::new("open");
        if target.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(path);
        spawn_detached(&mut cmd, "打开访达")
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if !which("xdg-open") {
            return Err("未找到 xdg-open，无法打开文件管理器".to_string());
        }
        // Linux 无统一的「定位文件」入口，文件退化为打开父目录
        let dir = if target.is_file() {
            target.parent().unwrap_or(target).to_string_lossy().into_owned()
        } else {
            path.to_string()
        };
        let mut cmd = Command::new("xdg-open");
        cmd.arg(dir);
        spawn_detached(&mut cmd, "打开文件管理器")
    }
}

/// explorer 定位参数：文件用 `/select,<path>`（父目录中选中）；目录原样打开。
/// 含空格路径作为单参数交给 Command（自动加引号），explorer 接受 `"/select,C:\a b"` 形式。
/// 路径统一归一成反斜杠：explorer 的 /select 参数解析器不吃正斜杠——
/// `explorer /select,F:/a/b.md` 会静默失败并回退打开默认位置（实测落在桌面）。
#[cfg(target_os = "windows")]
fn explorer_arg(path: &str, is_file: bool) -> String {
    let normalized = path.replace('/', "\\");
    if is_file {
        format!("/select,{normalized}")
    } else {
        normalized
    }
}

/// VS Code：以该目录作为工作区打开（`code <dir>`）。
fn open_in_vscode(dir: &str) -> Result<(), String> {
    if !which("code") {
        return Err(
            "未找到 VS Code 命令行（code）：请在 VS Code 中执行 “Shell Command: Install 'code' command in PATH”".to_string(),
        );
    }

    #[cfg(target_os = "windows")]
    {
        // Windows 下 code 是 code.cmd，必须经 cmd /C 间接启动。
        // 项目路径走 raw_arg 整体加引号：`& | < > ^` 等 cmd 元字符在引号内失效，
        // 否则含这些字符的目录名会被 cmd 二次解析（与 omp_bin::push_cmd_arg 同一约定）
        let mut cmd = Command::new("cmd");
        cmd.arg("/C").arg("code");
        crate::omp_bin::push_cmd_arg(&mut cmd, dir);
        spawn_detached(&mut cmd, "打开 VS Code")
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut cmd = Command::new("code");
        cmd.arg(dir);
        spawn_detached(&mut cmd, "打开 VS Code")
    }
}

/// 用系统默认浏览器打开 URL（版本更新页 / 发布说明等外部链接）。
///
/// 只放行 http(s)：避免把任意字符串交给系统协议处理器（file:// 等会打开本地内容）。
/// Windows 走 `rundll32 url.dll,FileProtocolHandler`，不经 cmd，链接里的 `&` 不会被二次解释。
fn open_external_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("rundll32");
        cmd.arg("url.dll,FileProtocolHandler").arg(url);
        spawn_detached(&mut cmd, "打开链接")
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        cmd.arg(url);
        spawn_detached(&mut cmd, "打开链接")
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if !which("xdg-open") {
            return Err("未找到 xdg-open，无法打开链接".to_string());
        }
        let mut cmd = Command::new("xdg-open");
        cmd.arg(url);
        spawn_detached(&mut cmd, "打开链接")
    }
}

#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let target = url.trim();
    if target.is_empty() {
        return Err("链接为空".to_string());
    }
    if !(target.starts_with("https://") || target.starts_with("http://")) {
        return Err(format!("只支持 http(s) 链接：{target}"));
    }
    open_external_url(target)
}

/// 用系统默认程序打开导出的会话 HTML（浏览器阅读全量会话的出口）。
///
/// 与 open_url 同走系统协议处理通道，但语义是「打开本机刚导出的产物」：
/// 只放行已存在的 .html 文件，不把它变成通用 file:// 入口。
#[tauri::command]
pub fn open_html_export(path: String) -> Result<(), String> {
    let target = path.trim().to_string();
    if target.is_empty() {
        return Err("文件路径为空".to_string());
    }
    let file = std::path::Path::new(&target);
    if !file.is_file() {
        return Err(format!("文件不存在：{target}"));
    }
    let is_html = file
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("html"))
        .unwrap_or(false);
    if !is_html {
        return Err(format!("仅支持打开 .html 文件：{target}"));
    }
    open_external_url(&target)
}

#[tauri::command]
pub fn open_in_app(target: String, path: String) -> Result<(), String> {
    let dir = path.trim().to_string();
    if dir.is_empty() {
        return Err("项目路径为空，请先在顶部选择一个项目".to_string());
    }
    // explorer 也承接对话里的文件路径（/select 定位），存在性由
    // open_in_file_manager 校验报错；vscode 只吃目录（工作区语义）
    if target != "explorer" && !std::path::Path::new(&dir).is_dir() {
        return Err(format!("目录不存在：{dir}"));
    }

    match target.as_str() {
        "explorer" => open_in_file_manager(&dir),
        "vscode" => open_in_vscode(&dir),
        other => Err(format!("未支持的打开方式：{other}")),
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::explorer_arg;

    #[test]
    fn explorer_arg_selects_files_and_opens_dirs_as_is() {
        assert_eq!(explorer_arg(r"C:\a b\c.txt", true), r"/select,C:\a b\c.txt");
        assert_eq!(explorer_arg(r"C:\a b", false), r"C:\a b");
    }

    #[test]
    fn explorer_arg_normalizes_forward_slashes() {
        // 对话里给出的路径常是正斜杠写法：/select 参数不吃它，会静默回退到桌面
        assert_eq!(explorer_arg("F:/tmp/项目开发日志规范.md", true), r"/select,F:\tmp\项目开发日志规范.md");
        assert_eq!(explorer_arg("F:/tmp", false), r"F:\tmp");
        assert_eq!(explorer_arg(r"C:\a/mixed\path", true), r"/select,C:\a\mixed\path");
    }
}
