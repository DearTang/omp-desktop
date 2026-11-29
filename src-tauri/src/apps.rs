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

/// 同一目录被重复请求的合并窗口。实测 `explorer.exe <dir>` 每次都新开一个窗口
/// （连点两次就有两个），而系统「在文件夹中显示」接口对文件天然复用窗口。
/// 1.5s 足够吞掉双击与连点，又不至于让人「点了没反应」。
#[cfg(any(windows, test))]
const DIR_DEDUPE_WINDOW: std::time::Duration = std::time::Duration::from_millis(1500);

/// 去重状态：上一次打开的目录 + 时间。只用于目录（文件走系统接口，窗口复用由系统负责，
/// 且重复调用还能把已有窗口提到前台——不该被这里吞掉）。
#[cfg(any(windows, test))]
static LAST_DIR_OPEN: std::sync::Mutex<Option<(String, std::time::Instant)>> =
    std::sync::Mutex::new(None);

/// 同一目录在 DIR_DEDUPE_WINDOW 内的第二次请求返回 true（调用方应直接返回成功）。
#[cfg(any(windows, test))]
fn is_duplicate_dir_open(
    state: &std::sync::Mutex<Option<(String, std::time::Instant)>>,
    key: &str,
    now: std::time::Instant,
) -> bool {
    let mut guard = crate::lock_util::lock(state);
    if let Some((last_key, last_at)) = guard.as_ref() {
        if last_key == key && now.saturating_duration_since(*last_at) < DIR_DEDUPE_WINDOW {
            return true;
        }
    }
    *guard = Some((key.to_string(), now));
    false
}

/// 系统文件管理器：目录直接打开（同目录连点合并）；文件在父目录中选中定位。
///
/// `pub(crate)`：托盘「导出日志」打完包要在资源管理器里定位那个 zip，
/// 复用这里的坏路径校验与定位实现，不再写第二份。
pub(crate) fn open_in_file_manager(path: &str) -> Result<(), String> {
    let target = std::path::Path::new(path);
    // 对话里提到的路径可能并不存在，explorer 对坏路径是静默失败——
    // 这里提前校验，把明确错误还给前端 toast
    if !target.exists() {
        return Err(format!("路径不存在：{path}"));
    }

    #[cfg(target_os = "windows")]
    {
        if target.is_file() {
            return reveal_in_explorer(path);
        }
        // explorer.exe 只吃反斜杠路径
        let normalized = path.replace('/', "\\");
        let key = target
            .canonicalize()
            .unwrap_or_else(|_| target.to_path_buf())
            .to_string_lossy()
            .to_ascii_lowercase();
        if is_duplicate_dir_open(&LAST_DIR_OPEN, &key, std::time::Instant::now()) {
            return Ok(());
        }
        let mut cmd = Command::new("explorer");
        cmd.arg(normalized);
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

/// 「在文件夹中显示」：`SHOpenFolderAndSelectItems` 打开父目录并选中该文件。
///
/// 不用 `explorer.exe /select,<path>`：后者每次调用都新开一个资源管理器窗口
/// （实测同路径连点三次 = 三个窗口），而系统接口会复用已打开的目标目录窗口。
/// 代价是首次调用同步阻塞到 shell 就绪（实测冷启动 ~2.6s、热调用 <100ms），
/// 所以命令入口是 async + spawn_blocking，不占主线程。
///
/// 路径先归一成反斜杠：`ILCreateFromPathW` 只接受 Win32 路径
/// （`F:/a/b.md` 直接返回 NULL → E_FAIL）。
#[cfg(target_os = "windows")]
fn reveal_in_explorer(path: &str) -> Result<(), String> {
    use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::UI::Shell::{
        ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems,
    };

    // Explorer 的「在文件夹中显示」要 STA；已被本线程初始化成 MTA 时
    // （RPC_E_CHANGED_MODE）照样能调，只是不需要配对 CoUninitialize。
    let hr = unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
    let owned = hr >= 0;
    if hr < 0 && hr != windows_sys::Win32::Foundation::RPC_E_CHANGED_MODE {
        return Err(format!("打开资源管理器失败：COM 初始化错误 0x{hr:08X}"));
    }

    let result = (|| {
        let wide: Vec<u16> = path
            .replace('/', "\\")
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: wide 以 NUL 结尾且在本作用域内存活；返回的 pidl 由我们释放。
        let pidl = unsafe { ILCreateFromPathW(wide.as_ptr()) };
        if pidl.is_null() {
            return Err(format!("打开资源管理器失败：路径无法解析（{path}）"));
        }
        // 冷启动期间 shell 尚未就绪时 SHOpenFolderAndSelectItems 会返回 E_FAIL
        // （实测连点第二次偶发失败）。重试有界：成功即走，最坏多等 ~300ms。
        let mut hr;
        let mut attempt = 0;
        loop {
            // SAFETY: cidl=0 表示「整条 pidl 就是目标」；apidl 为 null 与 cidl=0 一致。
            hr = unsafe { SHOpenFolderAndSelectItems(pidl, 0, std::ptr::null(), 0) };
            if hr >= 0 || attempt == 2 {
                break;
            }
            attempt += 1;
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
        unsafe { ILFree(pidl) };
        if hr < 0 {
            return Err(format!("打开资源管理器失败：0x{hr:08X}"));
        }
        Ok(())
    })();

    if owned {
        unsafe { CoUninitialize() };
    }
    result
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

/// 保存前端生成的导出文件（SVG 图表 / PNG 图片）到保存对话框选定的路径。
///
/// 路径来自系统保存对话框（用户已确认落点），但仍要求绝对路径且父目录存在——
/// 这条命令不做「新建目录」之类的额外能力。内容用 base64 传输：二进制 PNG
/// 不该经过字符串编码层，任何编码转换都会改字节。
#[tauri::command]
pub async fn save_export_file(path: String, base64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_export_file_impl(&path, &base64))
        .await
        .map_err(|error| format!("写入导出文件任务异常：{error}"))?
}

fn save_export_file_impl(path: &str, base64: &str) -> Result<(), String> {
    use base64::Engine;
    const MAX_EXPORT_BYTES: usize = 64 * 1024 * 1024;
    // 解码会放大 3/4：先按编码长度挡一次，避免超大输入在 decode 里先分配一遍再被拒
    const MAX_BASE64_LEN: usize = MAX_EXPORT_BYTES / 3 * 4 + 8;
    let target = std::path::PathBuf::from(path.trim());
    if !target.is_absolute() {
        return Err("导出路径必须是绝对路径".to_string());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "导出路径没有父目录".to_string())?;
    if !parent.is_dir() {
        return Err(format!("导出目录不存在：{}", parent.display()));
    }
    if base64.len() > MAX_BASE64_LEN {
        return Err("导出内容超过 64 MB".to_string());
    }
    let data = base64::engine::general_purpose::STANDARD
        .decode(base64.as_bytes())
        .map_err(|err| format!("导出内容解码失败：{err}"))?;
    if data.len() > MAX_EXPORT_BYTES {
        return Err("导出内容超过 64 MB".to_string());
    }
    std::fs::write(&target, data).map_err(|err| format!("写入导出文件失败：{err}"))
}

/// 打开资源管理器 / VS Code。
///
/// async + spawn_blocking：explorer 的「在文件夹中显示」是同步 Shell 调用
/// （冷启动实测 2.6s），放在同步命令里会卡住 webview 的主线程回调。
#[tauri::command]
pub async fn open_in_app(target: String, path: String) -> Result<(), String> {
    let dir = path.trim().to_string();
    if dir.is_empty() {
        return Err("项目路径为空，请先在顶部选择一个项目".to_string());
    }
    // explorer 也承接对话里的文件路径（在文件夹中显示），存在性由
    // open_in_file_manager 校验报错；vscode 只吃目录（工作区语义）
    if target != "explorer" && !std::path::Path::new(&dir).is_dir() {
        return Err(format!("目录不存在：{dir}"));
    }

    tauri::async_runtime::spawn_blocking(move || match target.as_str() {
        "explorer" => open_in_file_manager(&dir),
        "vscode" => open_in_vscode(&dir),
        other => Err(format!("未支持的打开方式：{other}")),
    })
    .await
    .map_err(|error| format!("打开任务失败：{error}"))?
}

/// 在桌面端弹出原生目录选择框，把选中的绝对路径回给调用方。
///
/// 远程 Web 端（浏览器）没有本机文件系统权限，`plugin-dialog` 的前端调用
/// 只在 Tauri webview 里成立。工作区/项目目录这类路径语义又必须在桌面端
/// 解析，所以把选择动作放回 Rust：远程端点「选择文件夹」时由桌面弹框。
#[tauri::command]
pub async fn pick_directory(app: tauri::AppHandle, title: Option<String>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app.dialog().file().set_title(title.unwrap_or_default());
    builder = builder.set_directory("");
    builder.pick_folder(move |picked| {
        let _ = tx.send(picked.map(|path| path.to_string()));
    });
    rx.await.map_err(|_| "目录选择被中断".to_string())
}

/// blob 标识是否合法：只认非空 hex。
///
/// 这是任意文件读取的入口——`../` 之类的路径片段必须在拼路径**之前**挡掉，
/// 不能只依赖 join 后的 canonicalize 检查（symlink 仍可能越界）。
fn is_valid_blob_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_hexdigit())
}

/// 读取 omp 的会话图片 blob（`~/.omp/agent/blobs/<hash>`），返回 base64。
///
/// 远程 Web 端拿不到本机 asset 协议（`convertFileSrc` 只在 Tauri webview 成立），
/// 会话里的图因此在远程端一片空白。这里把字节读出来交给远程端渲染。
///
/// 只认 hex 文件名且必须落在 blobs 目录内：这是**任意文件读取**的入口，
/// 放宽就等于把用户磁盘开放给房间密钥。
#[tauri::command]
pub async fn read_omp_blob(hash: String) -> Result<String, String> {
    let name = hash.trim().to_string();
    if !is_valid_blob_name(&name) {
        return Err("blob 标识非法".to_string());
    }
    let app = tauri::async_runtime::spawn_blocking(move || {
        // 主目录定位沿用仓库约定（USERPROFILE，非 Windows 回退 HOME）
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(std::path::PathBuf::from)
            .ok_or_else(|| "无法确定用户主目录".to_string())?;
        let dir = home.join(".omp").join("agent").join("blobs");
        let path = dir.join(&name);
        // 再确认一次落点：join 不接受分隔符，但 symlink 仍可能指向别处。
        let real_dir = std::fs::canonicalize(&dir).map_err(|e| format!("blob 目录不可读：{e}"))?;
        let real = std::fs::canonicalize(&path).map_err(|e| format!("blob 不存在：{e}"))?;
        if !real.starts_with(&real_dir) {
            return Err("blob 路径越界".to_string());
        }
        let bytes = std::fs::read(&real).map_err(|e| format!("blob 读取失败：{e}"))?;
        Ok::<String, String>(base64_encode(&bytes))
    })
    .await
    .map_err(|error| format!("blob 读取任务失败：{error}"))??;
    Ok(app)
}

/// 字节 → base64（标准字母表 + padding）。
fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[(triple >> 18) as usize & 63] as char);
        out.push(ALPHABET[(triple >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { ALPHABET[(triple >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { ALPHABET[triple as usize & 63] as char } else { '=' });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{base64_encode, is_duplicate_dir_open, is_valid_blob_name, save_export_file_impl, DIR_DEDUPE_WINDOW};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    #[test]
    fn blob_name_only_accepts_hex() {
        assert!(is_valid_blob_name("a1b2c3"));
        assert!(is_valid_blob_name("DEADBEEF"));
        // 路径片段 / 分隔符 / 空串都要被拒：这是任意文件读取的入口
        assert!(!is_valid_blob_name(""));
        assert!(!is_valid_blob_name("../secrets"));
        assert!(!is_valid_blob_name("a/b"));
        assert!(!is_valid_blob_name("a.txt"));
        assert!(!is_valid_blob_name("a b"));
    }

    #[test]
    fn base64_matches_known_vectors() {
        // RFC 4648 标准字母表 + padding
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn same_dir_within_window_is_duplicate() {
        // explorer.exe 每调一次新开一个窗口：双击会留下两个。窗口内合并成一个。
        let state = Mutex::new(None);
        let t0 = Instant::now();
        assert!(!is_duplicate_dir_open(&state, r"f:\a\b", t0));
        assert!(is_duplicate_dir_open(&state, r"f:\a\b", t0 + Duration::from_millis(80)));
        assert!(is_duplicate_dir_open(&state, r"f:\a\b", t0 + DIR_DEDUPE_WINDOW - Duration::from_millis(1)));
    }

    #[test]
    fn other_dir_or_expired_window_opens_again() {
        let state = Mutex::new(None);
        let t0 = Instant::now();
        assert!(!is_duplicate_dir_open(&state, r"f:\a", t0));
        // 换目录：必须真的打开
        assert!(!is_duplicate_dir_open(&state, r"f:\b", t0 + Duration::from_millis(50)));
        // 回到刚才那个目录但已过窗：也重新打开（窗口从 t0+50ms 那次计算）
        assert!(!is_duplicate_dir_open(&state, r"f:\b", t0 + DIR_DEDUPE_WINDOW + Duration::from_millis(100)));
    }

    #[test]
    fn export_rejects_oversize_base64_before_decoding() {
        // 回归：修前先 decode 再判大小，超限输入会先分配整份解码结果再被拒；
        // 现在长度在解码前挡住，错误消息必须是「超过 64 MB」而不是解码失败。
        let path = std::env::temp_dir().join(format!("omp-export-test-{}.bin", std::process::id()));
        let target = path.to_string_lossy().to_string();
        let huge = "A".repeat(64 * 1024 * 1024 / 3 * 4 + 9);
        let error = save_export_file_impl(&target, &huge).unwrap_err();
        assert!(error.contains("超过 64 MB"), "超限输入应在解码前被拒：{error}");
        assert!(!path.exists(), "被拒的导出不得落盘");
    }
}
