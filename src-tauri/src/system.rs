//! 系统级偏好：开机自启动。
//!
//! Windows 由本模块自管 `HKCU\...\Run` 项，不再交给 tauri-plugin-autostart 写：
//! 插件写出的值既不带引号、末尾还残留一个空格（实测形如
//! `E:\Program Files\OMP Desktop\ompdesktop.exe `），路径含空格时可靠性差、
//! 系统「启动应用」面板里也容易被判为异常项。这里统一写成标准形式：
//!
//! ```text
//! "E:\Program Files\OMP Desktop\ompdesktop.exe" --autostart
//! ```
//!
//! 另外加了自愈：应用升级/搬迁后旧路径会失效，启动时发现登记路径与当前 exe
//! 不一致就重写一遍（以及时格式不标准时一并纠正）。
//! 非 Windows 平台仍沿用插件（macOS LaunchAgent / Linux .desktop）。
use std::path::Path;
use tauri::AppHandle;

/// 自启动拉起时附加的标记参数（用于日志区分「登录自启」与「手动打开」）
pub const AUTOSTART_FLAG: &str = "--autostart";

/// 标准自启动命令：`"<exe 完整路径>" --autostart`
pub fn autostart_command(exe: &Path) -> String {
    format!("\"{}\" {}", exe.display(), AUTOSTART_FLAG)
}

/// 本次进程是否由登录自启动拉起
pub fn launched_by_autostart() -> bool {
    std::env::args().any(|arg| arg == AUTOSTART_FLAG)
}

#[cfg(target_os = "windows")]
mod platform {
    use super::autostart_command;
    use std::path::PathBuf;
    use std::process::Command;
    use tauri::AppHandle;

    /// 当前用户登录启动项（无需管理员权限）
    const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    /// Windows 下隐藏 reg.exe 的控制台窗口
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn reg(args: &[&str]) -> Option<std::process::Output> {
        use std::os::windows::process::CommandExt;
        let mut command = Command::new("reg");
        command.args(args).creation_flags(CREATE_NO_WINDOW);
        command.output().ok()
    }

    /// 启动项名称：与产品名一致（与插件此前写入的名称保持兼容，便于接管旧项）
    fn value_name(app: &AppHandle) -> String {
        app.config()
            .product_name
            .clone()
            .unwrap_or_else(|| app.package_info().name.clone())
    }

    fn current_exe() -> Result<PathBuf, String> {
        std::env::current_exe().map_err(|error| format!("取当前程序路径失败：{error}"))
    }

    /// 已登记的自启动命令（没有则 None）
    pub fn stored_command(app: &AppHandle) -> Option<String> {
        let output = reg(&["query", RUN_KEY, "/v", &value_name(app)])?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        // 输出形如：    OMP Desktop    REG_SZ    "C:\...\ompdesktop.exe" --autostart
        for line in text.lines() {
            let line = line.trim();
            if let Some(index) = line.find("REG_SZ") {
                let value = line[index + "REG_SZ".len()..].trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
        None
    }

    pub fn enabled(app: &AppHandle) -> bool {
        stored_command(app).is_some()
    }

    /// 是否运行在 cargo 输出目录（target/debug | target/release）。
    /// 这类构建（含本地 release 测试包）不该动用户的启动项：
    /// 一跑就把启动项指向 target 里的临时程序，删目录后开机启动就废了。
    pub(crate) fn is_dev_build_path(exe: &std::path::Path) -> bool {
        let text = exe.to_string_lossy().to_lowercase().replace('/', "\\");
        text.contains("\\target\\debug\\") || text.contains("\\target\\release\\")
    }

    pub fn write(app: &AppHandle, command: &str) -> Result<(), String> {
        let output = reg(&[
            "add",
            RUN_KEY,
            "/v",
            &value_name(app),
            "/t",
            "REG_SZ",
            "/d",
            command,
            "/f",
        ])
        .ok_or_else(|| "无法调用 reg.exe 写入启动项".to_string())?;
        if !output.status.success() {
            return Err(format!(
                "写入启动项失败：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    pub fn remove(app: &AppHandle) -> Result<(), String> {
        let output = reg(&["delete", RUN_KEY, "/v", &value_name(app), "/f"])
            .ok_or_else(|| "无法调用 reg.exe 删除启动项".to_string())?;
        if !output.status.success() {
            // reg.exe 的错误文案跟随系统语言，中文 Windows 上是 GBK 字节，
            // 按 UTF-8 解码后 `contains("找不到")` 永远不成立——「本来就没这一项」
            // 的幂等场景会误报失败。改成回查一次：值确实没了就算成功。
            if stored_command(app).is_none() {
                return Ok(());
            }
            return Err(format!(
                "删除启动项失败：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    /// 打开/关闭自启动；开启时写入标准命令
    pub fn set_enabled(app: &AppHandle, enable: bool) -> Result<(), String> {
        if !enable {
            return remove(app);
        }
        // 开发模式（target/debug）写的是依赖 dev 服务器的调试程序，等于把用户
        // 本来可用的启动项写坏；本地 release 测试包同样在 target 目录下、随时会被删。
        // 两种都直接拒绝并说明。
        if cfg!(debug_assertions) {
            return Err("开发模式不写入开机自启动（会指向调试程序）；请在安装版中设置".to_string());
        }
        let exe = current_exe()?;
        if !exe.is_file() {
            return Err(format!("程序路径不存在：{}", exe.display()));
        }
        if is_dev_build_path(&exe) {
            return Err("当前运行的是 target 目录里的构建（测试包/开发构建），不写入开机自启动；请安装正式包后设置".to_string());
        }
        write(app, &autostart_command(&exe))
    }

    /// 启动时自愈：已开启但命令不是「当前 exe + 标记参数」→ 重写；返回新命令。
    /// 开发模式不参与：调试程序路径不该覆盖安装版的正确启动项。
    pub fn heal(app: &AppHandle) -> Option<String> {
        if cfg!(debug_assertions) {
            return None;
        }
        let stored = stored_command(app)?;
        let exe = current_exe().ok()?;
        // 本地测试包同样不参与自愈：不能把安装版的启动项改成 target 里的临时程序
        if is_dev_build_path(&exe) {
            return None;
        }
        let expected = autostart_command(&exe);
        if stored == expected {
            return None;
        }
        match write(app, &expected) {
            Ok(()) => Some(expected),
            Err(error) => {
                log::warn!("自启动项自愈失败：{error}");
                None
            }
        }
    }
}

/// reg.exe 子进程的同步等待（杀软扫描时可达数百 ms）：spawn_blocking，
/// 别让设置页开关把主线程卡住。
fn autostart_enabled_impl(app: &AppHandle) -> bool {
    #[cfg(target_os = "windows")]
    {
        platform::enabled(app)
    }
    #[cfg(not(target_os = "windows"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().unwrap_or(false)
    }
}

#[tauri::command]
pub async fn autostart_enabled(app: AppHandle) -> bool {
    tauri::async_runtime::spawn_blocking(move || autostart_enabled_impl(&app))
        .await
        .unwrap_or(false)
}

fn autostart_set_impl(app: &AppHandle, enable: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        platform::set_enabled(app, enable)?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let autostart = app.autolaunch();
        let result = if enable {
            autostart.enable()
        } else {
            autostart.disable()
        };
        result.map_err(|e| format!("设置开机自启动失败：{e}"))?;
    }
    log::info!("开机自启动已{}", if enable { "开启" } else { "关闭" });
    Ok(())
}

#[tauri::command]
pub async fn autostart_set(app: AppHandle, enable: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || autostart_set_impl(&app, enable))
        .await
        .map_err(|e| format!("自启动设置任务失败：{e}"))?
}

/// 启动时调用：修正失效/不规范的启动项，并记录当前状态（便于排查「自启动没生效」）
pub fn bootstrap(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        if cfg!(debug_assertions) {
            // 开发模式：只报告状态（自愈会把启动项改成调试程序路径，不能做）
            match platform::stored_command(app) {
                Some(command) => log::info!("自启动项（现有登记）：{command}"),
                None => log::info!("自启动项：未开启"),
            }
            return;
        }
        if let Some(fixed) = platform::heal(app) {
            log::info!("自启动项已修正为：{fixed}");
        }
        match platform::stored_command(app) {
            Some(command) => log::info!("自启动项：{command}（本次由{}拉起）", launch_origin()),
            None => log::info!("自启动项：未开启"),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        log::info!("本次由{}拉起", launch_origin());
    }
}

fn launch_origin() -> &'static str {
    if launched_by_autostart() {
        "登录自启动"
    } else {
        "手动启动"
    }
}

/// 极早期启动标记（main 最开头调用，早于 Tauri/日志插件初始化）。
///
/// release 安装版没有控制台，如果进程在日志插件接管之前就退出（WebView2 缺失、
/// 被安全软件拦截、参数异常等），日志文件里什么都留不下，只能看到「自启动没生效」。
/// 这里追加一行「时间戳 + 参数」到 `logs/launch.log`，用来区分：
/// - 文件里没有对应时间点的记录 → 登录时根本没被拉起（启动项/系统策略问题）；
/// - 有记录但 app.log 没有「OMP Desktop 启动」 → 拉起了但初始化阶段就失败。
#[cfg(target_os = "windows")]
pub fn mark_launch() {
    use std::io::Write;
    // 开发模式不记：dev 也跑在同一个 identifier 目录下，会把安装版的诊断记录搅混
    if cfg!(debug_assertions) {
        return;
    }
    // 同样跳过 target/ 下的 release 测试包：它虽然不是 debug 构建，但 identifier
    // 是 com.argustang.ompdesktop.test，日志却会落进正式版的目录（下面硬编码的就是
    // 正式 identifier），一跑就把安装版的启动记录搅混。与 set_enabled 的同一口径。
    if std::env::current_exe()
        .map(|exe| platform::is_dev_build_path(&exe))
        .unwrap_or(false)
    {
        return;
    }
    // 安装版日志目录：%LOCALAPPDATA%\<identifier>\logs（与 tauri 日志插件同处）
    let Some(local) = std::env::var_os("LOCALAPPDATA") else {
        return;
    };
    let dir = std::path::PathBuf::from(local)
        .join("com.argustang.ompdesktop")
        .join("logs");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("launch.log");
    // 纯排查用途，不做长期保留：超过 64KB 直接重写
    if std::fs::metadata(&path)
        .map(|meta| meta.len() > 64 * 1024)
        .unwrap_or(false)
    {
        let _ = std::fs::remove_file(&path);
    }
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    else {
        return;
    };
    let epoch_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    let args: Vec<String> = std::env::args().skip(1).collect();
    let _ = writeln!(
        file,
        "[{epoch_ms}][pid {}][v:{}][b:{}][{}] args={args:?}",
        std::process::id(),
        crate::logging::app_version(),
        crate::logging::app_build_id(),
        launch_origin()
    );
}

#[cfg(not(target_os = "windows"))]
pub fn mark_launch() {}

#[cfg(test)]
mod tests {
    use super::autostart_command;
    use std::path::Path;

    #[test]
    fn autostart_command_quotes_path_with_spaces() {
        let command = autostart_command(Path::new(r"E:\Program Files\OMP Desktop\ompdesktop.exe"));
        assert_eq!(
            command,
            "\"E:\\Program Files\\OMP Desktop\\ompdesktop.exe\" --autostart"
        );
    }
}
