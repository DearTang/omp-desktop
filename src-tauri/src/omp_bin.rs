use std::process::Command;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
use std::path::Path;

/// omp 在 npm/bun 安装布局下的入口脚本相对路径（与 `omp.cmd` shim 内硬编码的一致）
#[cfg(target_os = "windows")]
const OMP_ENTRY_RELATIVE: &str = "node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js";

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
fn effective_path() -> Option<std::ffi::OsString> {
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

/// PATH 各目录里 omp shim 所在目录，按 PATH 顺序去重
#[cfg(target_os = "windows")]
fn omp_install_dirs() -> Vec<String> {
    let Some(path) = effective_path() else {
        return Vec::new();
    };
    let mut dirs: Vec<String> = Vec::new();
    for directory in std::env::split_paths(&path) {
        // npm/bun 装出来的是 omp.cmd（另有无扩展名的 POSIX 壳）；nvmd 之类会给 omp.exe。
        // 每个目录只认第一个命中项，顺序即用户实际调用 omp 时的解析顺序。
        for name in ["omp.cmd", "omp", "omp.exe"] {
            let candidate = directory.join(name);
            if !candidate.is_file() {
                continue;
            }
            if let Some(parent) = candidate.parent() {
                let dir = parent.to_string_lossy().to_string();
                if !dirs.contains(&dir) {
                    dirs.push(dir);
                }
            }
            break;
        }
    }
    dirs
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

/// 解析出可直启的 omp 入口；解析不出返回 None，调用方退回 `cmd /C omp`。
///
/// 直启少了两层进程转发（cmd 与 npm 批处理 shim），argv 与工作目录都按原始值直达
/// bun，顺带消掉经 cmd 跑非 ASCII 路径时的 ACP 乱码。
#[cfg(target_os = "windows")]
pub fn resolve_omp_direct_launch() -> Option<OmpLaunch> {
    for dir in omp_install_dirs() {
        let entry = Path::new(&dir).join(OMP_ENTRY_RELATIVE);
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
    None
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
        apply_path_override(&mut cmd);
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
    use super::{
        apply_path_override, decode_child_output, effective_path, omp_session_command_line,
        resolve_omp_direct_launch, set_path_override,
    };

    #[test]
    fn decodes_utf8_output_untouched() {
        assert_eq!(decode_child_output("omp 18.1.20\n".as_bytes()), "omp 18.1.20\n");
        // 合法 UTF-8 中文（omp 自身输出）不走 GBK 分支
        assert_eq!(decode_child_output("错误：模型不存在".as_bytes()), "错误：模型不存在");
    }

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
