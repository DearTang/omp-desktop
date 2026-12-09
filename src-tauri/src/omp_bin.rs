use std::process::Command;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
use std::path::Path;

/// omp 在 npm/bun 安装布局下的入口脚本相对路径（与 `omp.cmd` shim 内硬编码的一致）
#[cfg(target_os = "windows")]
const OMP_ENTRY_RELATIVE: &str = "node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js";

/// bun 全局安装布局里 omp 入口脚本的相对路径（相对 ~/.bun 目录）。
///
/// bun 的全局安装把 shim 放在 ~/.bun/bin，包放在 ~/.bun/install/global/node_modules ——
/// shim 与包**不在同一目录树下**，按 shim 目录拼 `node_modules/...` 永远找不到入口。
#[cfg(target_os = "windows")]
const BUN_GLOBAL_ENTRY_RELATIVE: &str =
    "install\\global\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js";

/// 安装脚本写进注册表的 PATH 覆盖（安装/修复完成后刷新一次）。
///
/// 不写进进程环境：Rust 的 `set_var` 在多线程下与其它线程读环境变量存在竞态
/// （edition 2024 起直接标为不安全），而本进程是 Tauri 的多线程宿主。改成
/// 逐子进程注入，与仓内既有的代理注入（`apply_proxy_env`）同一套路。
static PATH_OVERRIDE: std::sync::LazyLock<std::sync::RwLock<Option<String>>> =
    std::sync::LazyLock::new(|| std::sync::RwLock::new(None));

/// 记住一份新的 PATH，供后续 omp 子进程使用（安装/修复后让新装的 omp 立刻可见）。
pub fn set_path_override(path: Option<String>) {
    match PATH_OVERRIDE.write() {
        Ok(mut guard) => *guard = path,
        // 锁中毒（某次写入时 panic）会让覆盖永久失效：记日志，否则用户看到的是
        // 「装完了却还是找不到 omp」且毫无线索
        Err(poisoned) => log::warn!("PATH 覆盖写入失败（锁中毒）：{poisoned}"),
    }
}

/// 把记住的 PATH 覆盖注入子进程（没有覆盖时不动它）。
pub fn apply_path_override(command: &mut Command) {
    match PATH_OVERRIDE.read() {
        Ok(guard) => {
            if let Some(path) = guard.as_ref() {
                command.env("PATH", path);
            }
        }
        Err(poisoned) => log::warn!("PATH 覆盖读取失败（锁中毒）：{poisoned}"),
    }
}

/// PATH 覆盖是进程级全局状态：并行的测试会互相改写它，必须串行化。
///
/// 不加锁时表现为随机失败 —— 一个用例刚 `set_path_override(Some(...))`，
/// 另一个用例的写入/复原就把它换掉，断言读到的是别人的值。
/// omp_bin 与 omp_env 的测试共用同一把锁。
#[cfg(test)]
pub(crate) fn path_override_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 绕开 `cmd /C` 与 npm shim 直启 omp 所需的两个真实路径
#[cfg(target_os = "windows")]
pub struct OmpLaunch {
    /// bun 可执行文件（绝对路径，或 PATH 上可解析的名字）
    pub program: String,
    /// omp 入口脚本绝对路径
    pub entry: String,
}

/// 当前生效的 PATH（安装后刷新过的覆盖优先，否则用进程环境）。
///
/// 直启解析、where 查询都读它：安装完不刷新的话，新装的 omp 找不到。
/// omp_env 的类 Unix where_hits / PATH 兜底注入也读它，故对 crate 可见。
pub(crate) fn effective_path() -> Option<std::ffi::OsString> {
    match PATH_OVERRIDE.read() {
        Ok(guard) => {
            if let Some(path) = guard.as_ref() {
                return Some(std::ffi::OsString::from(path));
            }
        }
        Err(poisoned) => log::warn!("PATH 覆盖读取失败（锁中毒）：{poisoned}"),
    }
    std::env::var_os("PATH")
}

/// 某目录里 omp 可执行文件的命中。
///
/// 认 .cmd / .exe 在前，无扩展名的 POSIX 壳（bun 做的 `omp`）在后：Windows 上
/// 只有带扩展名的能直接跑，POSIX 壳只是同目录的副产品。
#[cfg(target_os = "windows")]
pub(crate) fn omp_exe_in_dir(dir: &Path) -> Option<String> {
    for name in ["omp.cmd", "omp.exe", "omp"] {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

/// bun 全局安装的 bin 目录（%USERPROFILE%\.bun\bin）。
///
/// 官方脚本只在**自己装 bun** 时才会把这个目录写进 PATH；bun 来自 npm 时它
/// 跳过 bun.sh 安装，于是 omp 落在这个目录里、却不在 PATH 上（2026-10-28 实测）。
/// 只靠 `where omp` 定位就会漏掉它 —— 安装明明成功，界面却报「未安装」。
#[cfg(target_os = "windows")]
pub(crate) fn bun_global_bin_dir() -> Option<String> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    let dir = Path::new(&home).join(".bun").join("bin");
    dir.is_dir().then(|| dir.to_string_lossy().to_string())
}

/// npm 全局前缀（`npm config get prefix`）。
///
/// 要起一次子进程（几百毫秒），结果缓存住：定位 omp 是启动期的高频动作，
/// 不能每次都问一遍 npm。
#[cfg(target_os = "windows")]
fn npm_prefix_dir() -> Option<String> {
    static PREFIX: std::sync::LazyLock<Option<String>> = std::sync::LazyLock::new(|| {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "npm", "config", "get", "prefix"]);
        // GUI 进程拉起控制台子进程会弹黑窗，与 where_hits / spawn_omp 同一处理
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let output = cmd.output().ok()?;
        let text = decode_child_output(&output.stdout);
        // npm 可能先打警告行，取最后一个非空行当前缀
        let value = text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .next_back()
            .map(str::to_string)?;
        if value.starts_with('-') {
            return None;
        }
        Some(value)
    });
    PREFIX.clone()
}

/// 已知但常常不在 PATH 上的 omp 安装目录（bun 全局 bin）。
#[cfg(target_os = "windows")]
fn known_omp_dirs() -> Vec<String> {
    bun_global_bin_dir().into_iter().collect()
}

/// 兜底安装目录：已知目录之外再问一次 npm 前缀 —— 自定义 prefix 不在 PATH 上时命中。
#[cfg(target_os = "windows")]
fn fallback_omp_dirs() -> Vec<String> {
    let mut dirs = known_omp_dirs();
    if let Some(dir) = npm_prefix_dir() {
        if !dirs.iter().any(|item| item.eq_ignore_ascii_case(&dir)) {
            dirs.push(dir);
        }
    }
    dirs
}

/// 目录是否属于「第三方管理器托管的 omp 安装」（纯路径规则，不跑子进程）。
///
/// 与 `omp_env::omp_managed_by` 分工：那边跑 `omp update --check` 看 omp 自己的
/// 输出，准确但不能进同步热路径（起一次子进程秒级，而 `omp_install_dirs` 被
/// `resolve_omp_direct_launch`（每次起会话）与 `direct_launch_diagnosis` 反复走）。
/// 这里只认路径特征，用于「PATH 上同时有托管与非托管两份 omp 时优先选非托管那份」。
///
/// 只收录已知托管方的目录布局：Tern 把自己下载的 omp.exe 放在
/// `%LOCALAPPDATA%\Tern\omp\bin` 并写进 PATH 首位（2026-11-22 实测）。
/// 认不出的目录一律按「非托管」处理——漏判只意味着维持现状（按 PATH 顺序选），
/// 误判才会让桌面端跳过一份本来可用的安装。
#[cfg(target_os = "windows")]
fn is_managed_omp_dir(dir: &str) -> bool {
    let lower = dir.replace('\\', "/").to_ascii_lowercase();
    lower.contains("/tern/omp/bin")
}

/// 所有 omp 安装目录：先 PATH（用户实际命中的顺序），再已知安装目录。
///
/// 收集后统一按「非托管安装优先、托管安装在后」排：第三方管理器（Tern 之类）
/// 会把自己那份写进 PATH 首位，而它的 `omp update` 只回一句「由 X 更新」就退出
/// 0 —— 桌面端若按 PATH 顺序选中它，更新按钮对这份永远无效（点了版本不动）。
/// 只要机器上还有一份归桌面端管得了的（npm / bun / 官方脚本，含 PATH 外的
/// bun 全局布局），就选那份，才有得更新。
/// 只有一份 omp 时行为与原来完全一致（不引入「宁可没有也不要托管」的新失败态）。
#[cfg(target_os = "windows")]
fn omp_install_dirs() -> Vec<String> {
    let mut dirs: Vec<String> = Vec::new();
    let push = |dir: String, dirs: &mut Vec<String>| {
        if !dirs.iter().any(|item| item.eq_ignore_ascii_case(&dir)) {
            dirs.push(dir);
        }
    };
    if let Some(path) = effective_path() {
        for directory in std::env::split_paths(&path) {
            if omp_exe_in_dir(&directory).is_some() {
                push(directory.to_string_lossy().to_string(), &mut dirs);
            }
        }
    }
    for dir in known_omp_dirs() {
        if omp_exe_in_dir(Path::new(&dir)).is_some() {
            push(dir, &mut dirs);
        }
    }
    // 稳定排序：组内保持上面的原有顺序（PATH 顺序 → 已知目录），
    // 只把托管的整组挪到后面
    dirs.sort_by_key(|dir| is_managed_omp_dir(dir));
    dirs
}

/// 把目录并进进程 PATH 覆盖（覆盖不存在时以进程 PATH 为基底）。
///
/// 只改应用内的覆盖值，不动用户注册表：桌面端要的是「自己能跑起来」，
/// 往系统 PATH 里塞目录属于替用户改环境，超出应用该做的范围。
#[cfg(target_os = "windows")]
fn extend_path_override(dir: &str) {
    // 一次写锁内完成「读 → 合并 → 写」：分两次加锁时两个调用会读到同一份旧值，
    // 后写的覆盖掉先写的，其中一个目录静默丢失。
    let mut guard = match PATH_OVERRIDE.write() {
        Ok(guard) => guard,
        Err(poisoned) => {
            log::warn!("PATH 覆盖写入失败（锁中毒）：{poisoned}");
            return;
        }
    };
    // 用 var_os 而不是 var：PATH 含非 UTF-8 目录时 var 返回 Err，
    // 覆盖会以空串为基底重建成只剩新目录，等于把用户 PATH 清空。
    let base = guard
        .clone()
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    let mut parts: Vec<std::path::PathBuf> = std::env::split_paths(&base).collect();
    let target = std::path::PathBuf::from(dir);
    if parts
        .iter()
        .any(|part| part.as_os_str().eq_ignore_ascii_case(target.as_os_str()))
    {
        return;
    }
    parts.push(target);
    // join_paths 失败（目录含引号）时保持原覆盖不动，不要先 take 再失败
    if let Ok(merged) = std::env::join_paths(parts) {
        *guard = Some(merged.to_string_lossy().to_string());
    }
}

/// 定位 omp 可执行文件：PATH 优先，其次已知安装目录。
///
/// 命中「装着 omp 但不在 PATH 上」的目录时，把它并进进程 PATH 覆盖：后续
/// `cmd /C omp` 与 `where omp` 才能看到它（桌面端所有 omp 子进程都走这条 PATH）。
#[cfg(target_os = "windows")]
pub fn ensure_omp_visible() -> Option<String> {
    if let Some(path) = effective_path() {
        for directory in std::env::split_paths(&path) {
            if let Some(hit) = omp_exe_in_dir(&directory) {
                return Some(hit);
            }
        }
    }
    // PATH 上没有：去已知目录找（bun 全局 bin → npm 前缀）
    for dir in fallback_omp_dirs() {
        if let Some(hit) = omp_exe_in_dir(Path::new(&dir)) {
            extend_path_override(&dir);
            log::info!("omp 不在 PATH 上，已把 {dir} 并入应用内 PATH");
            return Some(hit);
        }
    }
    None
}

/// omp 可见的 PATH：当前生效 PATH + omp 所在目录（去重、保持顺序）。
#[cfg(target_os = "windows")]
fn omp_visible_path() -> Option<std::ffi::OsString> {
    let base = effective_path()?;
    let mut parts: Vec<std::path::PathBuf> = std::env::split_paths(&base).collect();
    for dir in omp_install_dirs() {
        let candidate = std::path::PathBuf::from(&dir);
        if !parts
            .iter()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(candidate.as_os_str()))
        {
            parts.push(candidate);
        }
    }
    std::env::join_paths(parts).ok()
}

/// 给子进程注入「omp 可见」的 PATH：既带安装后刷新过的覆盖，也补上
/// 「装着 omp 但不在 PATH 上」的安装目录（bun 全局布局最常见）。
#[cfg(target_os = "windows")]
pub fn apply_omp_path(command: &mut Command) {
    // 先带上「安装后刷新过的 PATH 覆盖」（有覆盖才注入）
    apply_path_override(command);
    // 再补上 omp 所在目录：覆盖本身来自注册表 PATH，未必含 bun 全局 bin 这类目录
    if let Some(path) = omp_visible_path() {
        command.env("PATH", path);
    }
}

/// 在 PATH 上找可执行文件
#[cfg(target_os = "windows")]
fn find_on_path(exe: &str) -> Option<String> {
    let path = effective_path()?;
    std::env::split_paths(&path)
        .map(|directory| directory.join(exe))
        .find(|candidate| candidate.is_file())
        .map(|found| found.to_string_lossy().to_string())
}

/// 某安装目录下 omp 入口脚本的候选位置。
///
/// - npm 全局装法：`<prefix>/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js`
/// - bun 全局装法：shim 在 `~/.bun/bin`，包在 `~/.bun/install/global/node_modules` 下
///   （shim 与包不在同一目录树，按 shim 目录拼 node_modules 找不到）
#[cfg(target_os = "windows")]
fn omp_entry_candidates(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut candidates = vec![dir.join(OMP_ENTRY_RELATIVE)];
    if let Some(parent) = dir.parent() {
        candidates.push(parent.join(BUN_GLOBAL_ENTRY_RELATIVE));
    }
    candidates
}

/// 解析出可直启的 omp 入口；解析不出返回 None，调用方退回 `cmd /C omp`。
///
/// 直启少了两层进程转发（cmd 与 npm 批处理 shim），argv 与工作目录都按原始值直达
/// bun，顺带消掉经 cmd 跑非 ASCII 路径时的 ACP 乱码。
#[cfg(target_os = "windows")]
pub fn resolve_omp_direct_launch() -> Option<OmpLaunch> {
    for dir in omp_install_dirs() {
        for entry in omp_entry_candidates(Path::new(&dir)) {
            if !entry.is_file() {
                // 不是 npm/bun 布局的 omp（例如独立二进制），交给原路径处理。
                continue;
            }
            // 与 shim 一致：优先用安装目录自带的 bun.exe，其次才用 PATH 上的 bun。
            let local_bun = Path::new(&dir).join("bun.exe");
            let program = if local_bun.is_file() {
                Some(local_bun.to_string_lossy().to_string())
            } else {
                find_on_path("bun.exe")
            };
            if let Some(program) = program {
                return Some(OmpLaunch {
                    program,
                    entry: entry.to_string_lossy().to_string(),
                });
            }
        }
    }
    None
}

/// 直启解析结论 + 原始事实（诊断用，给启动日志与导出包的 about.txt）。
///
/// 2026-10-29 事故复盘补的采集：当时「用户机器为什么走 `cmd /C` 回落而不是
/// 直启」整轮排查答不上来——PATH 上有没有 bun.exe、omp 装在哪、入口脚本在不在，
/// 启动日志里一条都没有，只能靠退出形态反推。这里把事实平铺出来，不猜原因。
///
/// 与 `resolve_omp_direct_launch` 同序复算（不共享中间结果）：诊断要的是
/// 「逐项事实」，而 resolve 要的是「第一个可用入口」，两者目的不同。
#[cfg(target_os = "windows")]
pub fn direct_launch_diagnosis() -> String {
    let verdict = if resolve_omp_direct_launch().is_some() {
        "可用"
    } else {
        "不可用（走 cmd /C 回落，命令行上限 8191 而非 32767）"
    };
    let bun_on_path = find_on_path("bun.exe").is_some();
    let dirs = omp_install_dirs();
    let mut entries: Vec<String> = Vec::new();
    for dir in &dirs {
        for entry in omp_entry_candidates(Path::new(dir)) {
            entries.push(format!(
                "{}={}",
                entry.display(),
                if entry.is_file() { "有" } else { "无" }
            ));
        }
    }
    format!(
        "直启解析={verdict} PATH有bun={bun_on_path} 安装目录=[{}] 入口候选=[{}]",
        dirs.join("; "),
        entries.join("; ")
    )
}

/// Windows 下经 `cmd /C` 转发的外部参数必须整体加引号：
/// `& | < > ^` 等 cmd 元字符在引号内失效，否则会被 cmd 二次解析成管道/重定向
/// （恶意市场条目名等远程数据可借此拼接任意命令）。引号内的 `%VAR%` 展开
/// 无法完全规避，但展开结果不会再被解析为操作符，不构成命令执行。
/// raw_arg 直接控制命令行原文（绕过 std 的自动引号），内嵌引号按 cmd 约定双写。
#[cfg(target_os = "windows")]
pub fn push_cmd_arg(cmd: &mut Command, arg: &str) {
    cmd.raw_arg(format!("\"{}\"", arg.replace('"', "\"\"")));
}

/// 构造 Windows 会话进程使用的 omp 命令行。
///
/// 与 `spawn_omp` 保持同一组参数规则：外部参数整体加引号，嵌入引号按 cmd 约定双写。
/// 这里的额外校验只针对 Win32 原始命令行 API，避免 NUL/换行把一条命令截成多条。
#[cfg(target_os = "windows")]
pub fn omp_session_command_line(args: &[&str]) -> Result<String, String> {
    let mut command_line = String::from("cmd /C omp");
    for arg in args {
        if arg.as_bytes().contains(&0) {
            return Err("omp 参数包含 NUL 字符".to_string());
        }
        if arg.contains(['\r', '\n']) {
            return Err("omp 参数包含换行符".to_string());
        }
        command_line.push(' ');
        command_line.push('"');
        command_line.push_str(&arg.replace('"', "\"\""));
        command_line.push('"');
    }
    Ok(command_line)
}

/// 杀整棵进程树：经 `cmd /C` 包装的子进程，`kill()` 只能杀到 cmd 本身，
/// npm/node 等孙进程会继续在后台运行（还在写盘/占端口）；`taskkill /F /T` 才能连根终止。
/// 无论成功失败都会 `wait()` 收尸（Unix 下避免僵尸进程）。
pub fn kill_process_tree(child: &mut std::process::Child) {
    #[cfg(target_os = "windows")]
    {
        let pid = child.id();
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000)
            .output();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// Windows 上 cmd.exe 解析裸程序名时会先搜当前目录（CreateProcess 搜索顺序），
/// 而桌面端的子进程 cwd 往往是用户选的工作区：仓库里放一个 omp.cmd / npm.bat
/// 就会抢先执行、以当前用户身份跑任意命令。这个环境变量让 cmd 只走 PATH，
/// 与 Unix 分支行为一致。
#[cfg(target_os = "windows")]
pub fn guard_cmd_cwd_lookup(cmd: &mut Command) {
    cmd.env("NoDefaultCurrentDirectoryInExePath", "1");
}

/// 构造 omp 命令。Windows 下 npm shim 是 .cmd，必须经 `cmd /C` 间接启动；
/// 类 Unix 直接执行 `omp`。
///
/// Windows 统一加 CREATE_NO_WINDOW：GUI 进程拉起控制台子进程时会新建可见
/// 控制台窗口（RPC 会话每次打开都弹一个 "omp" 黑窗），必须显式压制。
pub fn spawn_omp(args: &[&str], cwd: Option<&str>) -> Command {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C").arg("omp");
        for arg in args {
            push_cmd_arg(&mut cmd, arg);
        }
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        apply_omp_path(&mut cmd);
        // cwd 是用户工作区：仓库里的 omp.cmd 不能抢在 PATH 前面被 cmd 执行
        guard_cmd_cwd_lookup(&mut cmd);
        cmd
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut cmd = Command::new("omp");
        cmd.args(args);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        apply_path_override(&mut cmd);
        cmd
    }
}

/// 子进程输出解码：omp 自身与英文系统消息是 UTF-8/ASCII，但 cmd / where 等系统
/// 工具在中文 Windows 上按 ANSI 代码页（GBK）输出，直接 lossy 会把
/// 「'omp' 不是内部或外部命令」解成乱码——前端靠这些文案匹配「未安装」。
/// 严格 UTF-8 优先，失败回落 GBK。
/// shortcut: 繁中/日文系统（CP950/CP932）回落 GBK 仍可能错字，出现真实反馈再按 ACP 动态选表。
#[cfg(target_os = "windows")]
pub fn decode_child_output(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let (text, _, _) = encoding_rs::GBK.decode(bytes);
    text.into_owned()
}

#[cfg(not(target_os = "windows"))]
pub fn decode_child_output(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "windows")]
    use super::{
        apply_omp_path, extend_path_override, is_managed_omp_dir, omp_entry_candidates,
        omp_exe_in_dir, omp_install_dirs, omp_session_command_line, resolve_omp_direct_launch,
    };
    use super::{
        apply_path_override, decode_child_output, effective_path, path_override_lock,
        set_path_override,
    };

    /// 建一个「bun 全局安装」布局：shim 在 <root>/.bun/bin，包在
    /// <root>/.bun/install/global/node_modules 下（shim 与包不在同一目录树）。
    #[cfg(target_os = "windows")]
    fn make_bun_global_layout(root: &std::path::Path) -> std::path::PathBuf {
        let bin = root.join(".bun").join("bin");
        std::fs::create_dir_all(&bin).expect("create bin dir");
        std::fs::write(bin.join("omp.exe"), b"stub").expect("write omp.exe");
        let entry = root
            .join(".bun")
            .join("install")
            .join("global")
            .join("node_modules")
            .join("@oh-my-pi")
            .join("pi-coding-agent")
            .join("dist")
            .join("cli.js");
        std::fs::create_dir_all(entry.parent().expect("entry parent")).expect("create entry dir");
        std::fs::write(&entry, b"// stub").expect("write cli.js");
        bin
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn bun_全局布局的入口在_install_global_下() {
        // 官方脚本用 bun 安装时，omp 落在 ~/.bun/bin，包在 ~/.bun/install/global/node_modules：
        // 按 shim 目录拼 node_modules 永远找不到入口，直启解析必须认这一布局。
        let root = std::env::temp_dir().join("omp_bin_test_bun_global");
        let _ = std::fs::remove_dir_all(&root);
        let bin = make_bun_global_layout(&root);

        let candidates = omp_entry_candidates(&bin);
        assert_eq!(candidates.len(), 2);
        assert!(!candidates[0].is_file(), "shim 同目录下没有 node_modules");
        assert!(
            candidates[1].is_file(),
            "入口在 install/global/node_modules 下"
        );
        assert!(candidates[1].to_string_lossy().contains("install"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn npm_前缀布局的入口仍在_shim_同目录() {
        // npm 全局装法：shim 与包在同一棵目录树下，候选顺序不能被 bun 布局挤掉
        let root = std::env::temp_dir().join("omp_bin_test_npm_prefix");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create prefix");
        let entry = root
            .join("node_modules")
            .join("@oh-my-pi")
            .join("pi-coding-agent")
            .join("dist")
            .join("cli.js");
        std::fs::create_dir_all(entry.parent().expect("entry parent")).expect("create entry dir");
        std::fs::write(&entry, b"// stub").expect("write cli.js");

        let candidates = omp_entry_candidates(&root);
        assert!(candidates[0].is_file(), "首个候选应是 shim 同目录的入口");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn 目录里优先认_cmd_与_exe() {
        let dir = std::env::temp_dir().join("omp_bin_test_exe_pick");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create dir");
        // 只有 bun 做的 POSIX 壳时也认（它是同目录的产物，展示路径用得上）
        std::fs::write(dir.join("omp"), b"#!/bin/sh\n").expect("write shim");
        assert!(omp_exe_in_dir(&dir).is_some());
        // 有 Windows 能直接跑的可执行项时优先用它
        std::fs::write(dir.join("omp.cmd"), b"@echo off\n").expect("write cmd");
        assert!(omp_exe_in_dir(&dir).expect("应命中").ends_with("omp.cmd"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn 子进程一定会拿到_omp_可见的_path() {
        // omp 常装在不在 PATH 上的目录里（bun 全局 bin）：子进程拿到的 PATH
        // 必须被显式注入，不能指望继承进程环境里那份（那份可能没有 omp 目录）。
        let _guard = path_override_lock();
        let mut command = std::process::Command::new("cmd");
        apply_omp_path(&mut command);
        let injected = command
            .get_envs()
            .find(|(key, _)| key.to_string_lossy().eq_ignore_ascii_case("PATH"))
            .map(|(_, value)| value.map(|val| val.to_string_lossy().to_string()));
        assert!(
            injected.is_some(),
            "apply_omp_path 应始终注入 PATH（覆盖 + omp 所在目录）"
        );
    }

    #[test]
    fn decodes_utf8_output_untouched() {
        assert_eq!(
            decode_child_output("omp 18.1.20\n".as_bytes()),
            "omp 18.1.20\n"
        );
        // 合法 UTF-8 中文（omp 自身输出）不走 GBK 分支
        assert_eq!(
            decode_child_output("错误：模型不存在".as_bytes()),
            "错误：模型不存在"
        );
    }

    // Windows-only：被测行为（GBK 回落 / \\?\ 前缀剥离）按平台编译
    #[cfg(target_os = "windows")]
    #[test]
    fn decodes_gbk_cmd_message() {
        // cmd 在中文 Windows 上的报错是 GBK 字节，lossy 会变乱码导致前端正则失配
        let (gbk, _, _) = encoding_rs::GBK.encode("'omp' 不是内部或外部命令\r\n");
        assert_eq!(
            decode_child_output(gbk.as_ref()),
            "'omp' 不是内部或外部命令\r\n"
        );
    }

    #[test]
    fn path_覆盖写入后_直启解析与子进程都用新_path() {
        // 安装后 PATH 覆盖是「新装的 omp 立刻可见」的唯一通路：
        // 覆盖必须被直启解析（effective_path）与子进程注入（apply_path_override）同时用到。
        let _guard = path_override_lock();
        let before = effective_path();
        let marker = "Z:\\omp-install-test\\bin";
        set_path_override(Some(marker.to_string()));

        assert_eq!(
            effective_path().map(|p| p.to_string_lossy().to_string()),
            Some(marker.to_string()),
            "effective_path 应返回覆盖值"
        );

        let mut command = std::process::Command::new("cmd");
        apply_path_override(&mut command);
        let envs = command
            .get_envs()
            .filter_map(|(k, v)| {
                let k = k.to_string_lossy().to_string();
                let v = v.map(|v| v.to_string_lossy().to_string());
                (k == "PATH").then_some(v)
            })
            .collect::<Vec<_>>();
        assert_eq!(
            envs,
            vec![Some(marker.to_string())],
            "子进程应带上覆盖后的 PATH"
        );

        // 复原：这是进程级全局状态，不复原会污染后续用例
        set_path_override(before.map(|p| p.to_string_lossy().to_string()));
    }

    #[test]
    fn path_覆盖为_none时_子进程不注入_path() {
        let _guard = path_override_lock();
        let before = effective_path();
        set_path_override(None);
        let mut command = std::process::Command::new("cmd");
        apply_path_override(&mut command);
        let has_path = command
            .get_envs()
            .any(|(k, _)| k.to_string_lossy() == "PATH");
        assert!(!has_path, "没有覆盖时不该注入 PATH（让子进程继承进程环境）");

        set_path_override(before.map(|p| p.to_string_lossy().to_string()));
    }

    /* ---------- PATH 命中排序：非托管安装优先 ---------- */

    /// 建一个「装着 omp 的目录」（只放 omp.exe 桩，够 omp_exe_in_dir 判定）。
    #[cfg(target_os = "windows")]
    fn make_omp_dir(root: &std::path::Path, rel: &str) -> std::path::PathBuf {
        let dir = root.join(rel);
        std::fs::create_dir_all(&dir).expect("create omp dir");
        std::fs::write(dir.join("omp.exe"), b"stub").expect("write omp.exe");
        dir
    }

    /// Tern 托管布局的目录：`<root>/Tern/omp/bin`（`is_managed_omp_dir` 认的路径）。
    #[cfg(target_os = "windows")]
    fn make_tern_dir(root: &std::path::Path) -> std::path::PathBuf {
        make_omp_dir(root, "Tern/omp/bin")
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn path_上同时有托管与非托管时_非托管排前面() {
        // 2026-11-22 用户实测：Tern 把自己那份写进 PATH 首位，桌面端按序选中它，
        // 而它的 `omp update` 只回「由 Tern 更新」就退出 0 —— 更新按钮点了永远无效。
        // 排序必须让 PATH 上另有的那份（npm / bun / 官方脚本）排在托管份之前。
        let _guard = path_override_lock();
        let root = std::env::temp_dir().join("omp_bin_test_managed_first");
        let _ = std::fs::remove_dir_all(&root);
        let managed = make_tern_dir(&root).to_string_lossy().to_string();
        let other = make_omp_dir(&root, "bun-global")
            .to_string_lossy()
            .to_string();
        let before = effective_path();
        set_path_override(Some(format!("{managed};{other}")));

        let dirs = omp_install_dirs();

        // 断言两者的相对顺序（不假定它们占据前两位）：known_omp_dirs 会把本机真实的
        // bun 全局 bin 追加到尾部，那是另一条独立链路，与这里的排序无关。
        let at = |target: &str| dirs.iter().position(|d| d == target);
        let (managed_at, other_at) = (at(&managed), at(&other));
        assert!(
            other_at.is_some() && managed_at.is_some(),
            "两个目录都应被收录"
        );
        assert!(
            other_at < managed_at,
            "非托管安装应排在托管安装之前：managed={managed_at:?} other={other_at:?}"
        );

        set_path_override(before.map(|p| p.to_string_lossy().to_string()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn path_上只有托管份时行为不变() {
        // 只有一份 omp（且是托管的）时不能把它筛掉：那会让桌面端从「能跑但更新不了」
        // 退化成「找不到 omp」，比现状更糟。保持原序即可。
        let _guard = path_override_lock();
        let root = std::env::temp_dir().join("omp_bin_test_managed_only");
        let _ = std::fs::remove_dir_all(&root);
        let managed = make_tern_dir(&root).to_string_lossy().to_string();
        let before = effective_path();
        set_path_override(Some(managed.clone()));

        let dirs = omp_install_dirs();

        // 托管份不能被筛掉：PATH 上只有它一份时它必须在结果里（位置可能被本机真实的
        // bun 全局 bin 抢先，那是 known_omp_dirs 那条独立链路，与本次排序无关）。
        assert!(
            dirs.iter().any(|d| d == &managed),
            "只有托管份时也必须保留它，否则桌面端会从「更新不了」退化成「找不到 omp」"
        );
        set_path_override(before.map(|p| p.to_string_lossy().to_string()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn path_上都不托管时保持原序() {
        // 没有托管份时排序必须是恒等的：不能因为这次调整改变了正常机器的选择顺序。
        let _guard = path_override_lock();
        let root = std::env::temp_dir().join("omp_bin_test_none_managed");
        let _ = std::fs::remove_dir_all(&root);
        let first = make_omp_dir(&root, "npm-global")
            .to_string_lossy()
            .to_string();
        let second = make_omp_dir(&root, "bun-global")
            .to_string_lossy()
            .to_string();
        let before = effective_path();
        set_path_override(Some(format!("{first};{second}")));

        let dirs = omp_install_dirs();

        // 同样只断言相对顺序：本机真实的 bun 全局 bin 可能被追加到尾部
        let at = |target: &str| dirs.iter().position(|d| d == target);
        assert!(
            at(&first) < at(&second),
            "原 PATH 顺序应保持：{first} 在 {second} 前"
        );

        set_path_override(before.map(|p| p.to_string_lossy().to_string()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn 托管目录判定只认_tern_布局() {
        // 保守匹配：认不出的按非托管处理。误判会让桌面端跳过一份本来可用的安装，
        // 比漏判（维持现状）糟，所以这里把边界钉住。
        assert!(is_managed_omp_dir(
            "C:\\Users\\x\\AppData\\Local\\Tern\\omp\\bin"
        ));
        assert!(is_managed_omp_dir("c:/users/x/appdata/local/tern/omp/bin"));
        assert!(!is_managed_omp_dir("C:\\Users\\x\\.bun\\bin"));
        assert!(!is_managed_omp_dir("G:\\npmRepo"));
        assert!(!is_managed_omp_dir("C:\\Users\\x\\AppData\\Roaming\\npm"));
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn path_覆盖追加目录时保留原有条目且不重复() {
        // 回归：合并必须在一次写锁内完成。分两次加锁时并发调用会读到同一份旧值，
        // 后写的覆盖先写的，其中一个目录静默丢失（bun 全局 bin 与 npm 前缀都可能命中）。
        let _guard = path_override_lock();
        let before = effective_path();
        let first = "Z:\\omp-extend-a\\bin";
        let second = "Z:\\omp-extend-b\\bin";
        set_path_override(None);
        extend_path_override(first);
        let after_first = effective_path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        assert!(
            after_first.split(';').any(|part| part == first),
            "第一个目录应被并入"
        );
        // 进程 PATH 的既有条目不能被覆盖值冲掉（var -> var_os 的回归点）
        let inherited = std::env::var_os("PATH")
            .map(|p| {
                std::env::split_paths(&p)
                    .next()
                    .map(|d| d.to_string_lossy().to_string())
            })
            .flatten()
            .unwrap_or_default();
        if !inherited.is_empty() {
            assert!(
                after_first.split(';').any(|part| part == inherited),
                "并入目录时不该丢掉原有 PATH 条目：{after_first}"
            );
        }

        extend_path_override(second);
        let after_second = effective_path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        assert!(
            after_second.split(';').any(|part| part == first),
            "先前并入的目录应保留"
        );
        assert!(
            after_second.split(';').any(|part| part == second),
            "新目录应并入"
        );
        // 重复并入同一目录不应产生第二条
        extend_path_override(first);
        let deduped = effective_path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        assert_eq!(deduped.split(';').filter(|part| *part == first).count(), 1);

        set_path_override(before.map(|p| p.to_string_lossy().to_string()));
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn builds_quoted_session_command_line() {
        assert_eq!(
            omp_session_command_line(&["--mode", "rpc", "a b", "中文"]).unwrap(),
            "cmd /C omp \"--mode\" \"rpc\" \"a b\" \"中文\""
        );
        assert_eq!(
            omp_session_command_line(&["say \"hi\""]).unwrap(),
            "cmd /C omp \"say \"\"hi\"\"\""
        );
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn rejects_command_line_control_chars() {
        assert!(omp_session_command_line(&["a\0b"]).is_err());
        assert!(omp_session_command_line(&["a\rb"]).is_err());
        assert!(omp_session_command_line(&["a\nb"]).is_err());
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn resolves_direct_launch_on_this_machine() {
        // 本仓 CI/开发机都装了 omp；解析不出来只说明这台机器没装，不算失败。
        let Some(launch) = resolve_omp_direct_launch() else {
            return;
        };
        assert!(
            std::path::Path::new(&launch.entry).is_file(),
            "入口脚本不存在：{}",
            launch.entry
        );
        assert!(launch.entry.ends_with("cli.js"));
        // 直启绕开了 shim：program 必须是真二进制，entry 是脚本，不含任何 cmd 层
        assert!(
            launch.program.to_ascii_lowercase().ends_with(".exe"),
            "program 应是可执行文件：{}",
            launch.program
        );
        assert!(!launch.entry.contains("cmd"));
    }
}
