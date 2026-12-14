//! 异常退出取证：被外部强杀时留下可查证据。
//!
//! ## 为什么需要
//!
//! 应用被外部强杀（杀软清理、资源调度器、系统会话结束）时，进程没有任何机会
//! 写日志：没有 panic 钩子、没有 `RunEvent::Exit`、没有 WER 崩溃事件。事后
//! 只看 app.log 只能看到「最后一条日志之后就没了」，无法判断是崩溃、被杀、
//! 还是自己退的 —— 排查必须靠外部证据（事件日志、dump），而那些往往被
//! 管理员策略关掉（本机 `Windows Error Reporting\Disabled=1` 就是）。
//!
//! ## 机制：按 pid 分文件的脏关闭标记
//!
//! 启动时写 `crash-marker-<pid>.txt`，正常退出路径（`RunEvent::Exit`）删除它。
//! 下次启动时检查**上次那个 pid** 的标记是否还在：还在即证明上次进程没有走到
//! 正常退出 —— 被强杀、崩在 panic 钩子之前、或被调试器挂起后强杀。
//!
//! ## 为什么按 pid 分文件而不是单个固定文件
//!
//! 单实例插件（`tauri-plugin-single-instance`）会让第二个实例在启动早期就
//! 退出。若用固定文件，第二个实例的「正常退出清理」会删掉第一个实例的标记，
//! 于是真崩溃也被抹掉。按 pid 分文件后，每个进程只管自己的标记，互不干扰。
//!
//! ## 关机不误报
//!
//! 关机会强杀进程，`RunEvent::Exit` 不保证送达，标记会残留 —— 但那是正常收尾。
//! 判据：标记的写入时刻**早于系统启动时刻**，即上一次是关机/重启结束的。
//! （不能用 `GetSystemShutdownFlag`：它在下次启动时已复位，拿不到那信息。）
//!
//! ## 取舍
//!
//! - 只覆盖「进程整体死亡」，管不到「进程活着但某个窗口崩了」—— 那是另一类问题。
//! - 标记放在日志目录，扫描时按日志保留期兜底清理，不会无限增长。
//! - pid 会被系统回收复用：标记里额外记下进程创建时刻，靠它区分「上次那个
//!   进程还在跑」与「pid 现在归了别人」。两者对不上即删除标记。
//! - Windows 与 Linux 均支持 `process_alive`、进程创建身份与系统启动时刻判定；
//!   其余平台取不到这些信息，退化为「有残留就报」——宁可多报一次。

use std::path::{Path, PathBuf};

/// 标记文件名前缀（完整名 `crash-marker-<pid>.txt`）
const MARKER_PREFIX: &str = "crash-marker-";

/// 标记文件后缀
const MARKER_SUFFIX: &str = ".txt";

/// 标记内容：第一行启动时刻（Unix 毫秒），第二行本进程的创建标识（Windows / Linux 有）。
///
/// 创建时刻是**身份**：pid 会被系统回收复用，光凭 pid 无法区分「上次那个进程
/// 还活着」与「这个 pid 现在归别人了」。第一行旧格式（单行）仍能读，创建时刻
/// 缺失时退化为「只按 pid 判」。
fn marker_content() -> String {
    let epoch_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    match process_creation_millis(std::process::id()) {
        Some(created) => format!("{epoch_ms}\n{created}"),
        None => format!("{epoch_ms}"),
    }
}

/// 标记文件的 (写入时刻, 进程创建时刻)；都取不到时返回 (0, None)
fn parse_marker(text: &str) -> (u64, Option<u64>) {
    let mut lines = text.lines();
    let epoch = lines
        .next()
        .unwrap_or("")
        .trim()
        .parse::<u64>()
        .unwrap_or(0);
    let created = lines
        .next()
        .and_then(|line| line.trim().parse::<u64>().ok());
    (epoch, created)
}

/// 本进程的标记文件路径
fn marker_path(dir: &Path) -> PathBuf {
    dir.join(format!(
        "{MARKER_PREFIX}{}{MARKER_SUFFIX}",
        std::process::id()
    ))
}

/// 列出日志目录里所有标记文件（不含本次启动写的那个）
fn other_markers(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mine = marker_path(dir);
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            name.starts_with(MARKER_PREFIX) && name.ends_with(MARKER_SUFFIX) && path != &mine
        })
        .collect()
}

/// 从文件名里取出 pid
fn pid_from_name(path: &Path) -> Option<u32> {
    let name = path.file_name()?.to_str()?;
    let digits = name
        .strip_prefix(MARKER_PREFIX)?
        .strip_suffix(MARKER_SUFFIX)?;
    digits.parse().ok()
}

/// 该 pid 的进程是否还活着
///
/// **不能用 `OpenProcess` 是否成功来判断**：Windows 上已终止但句柄未完全回收的
/// 进程，`OpenProcess` 仍然返回有效句柄（实测强杀后立刻探测依然成功）——
/// 那样判出来「还活着」，被强杀的进程留下的标记就永远检不出来（正是这里要抓的）。
///
/// 正确判据是读退出码：`GetExitCodeProcess` 对已终止进程返回其退出码，
/// 对运行中的进程返回 `STILL_ACTIVE (259)`。
#[cfg(target_os = "windows")]
fn process_alive(pid: u32) -> bool {
    process_handle(pid)
        .map(|handle| {
            /// `STILL_ACTIVE` —— 进程尚未结束时 `GetExitCodeProcess` 返回它
            const STILL_ACTIVE: u32 = 259;
            let mut code: u32 = 0;
            // SAFETY: handle 由 process_handle 返回，非空且带
            // PROCESS_QUERY_LIMITED_INFORMATION 权限（读退出码需要它）；
            // &mut code 指向本栈上的有效 u32。调用后立即关闭句柄。
            let ok = unsafe {
                windows_sys::Win32::System::Threading::GetExitCodeProcess(handle, &mut code)
            } != 0;
            // SAFETY: 句柄由本函数独占（process_handle 返回所有权转移的裸句柄，
            // 未克隆），此处是唯一一次关闭，之后不再使用。
            unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
            // 取不到退出码：无法判定，按「不在了」处理（与打不开句柄同一口径）
            ok && code == STILL_ACTIVE
        })
        // 打不开：进程不存在，或权限不足。权限不足时宁可当成「不在了」——
        // 误报一次「上次异常退出」远好于漏报。
        .unwrap_or(false)
}

/// 打开一个只够查询的进程句柄（调用方负责关闭）
#[cfg(target_os = "windows")]
fn process_handle(pid: u32) -> Option<windows_sys::Win32::Foundation::HANDLE> {
    // SAFETY: 纯查询调用，不继承句柄（bInheritHandle=0），无前置不变量；
    // 返回的句柄所有权交给调用方，null 即失败（已在此判掉）。
    let handle = unsafe {
        windows_sys::Win32::System::Threading::OpenProcess(
            windows_sys::Win32::System::Threading::PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        )
    };
    if handle.is_null() {
        None
    } else {
        Some(handle)
    }
}

/// 进程创建时刻（Unix 毫秒）。取不到返回 None。
#[cfg(target_os = "windows")]
fn process_creation_millis(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::FILETIME;

    let handle = process_handle(pid)?;
    let mut created = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut exit = created;
    let mut kernel = created;
    let mut user = created;
    // SAFETY: 四个 FILETIME 都是本栈上的有效可写变量；handle 带查询权限。
    // 系统会把四项一并写入，失败时保持初值（`ok` 已判掉）。
    let ok = unsafe {
        windows_sys::Win32::System::Threading::GetProcessTimes(
            handle,
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    } != 0;
    // SAFETY: 句柄由本函数独占，此处唯一一次关闭。
    unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
    if !ok {
        return None;
    }
    // FILETIME 是「1601-01-01 起的 100ns 数」→ Unix 毫秒
    let ticks = ((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64;
    const EPOCH_DIFF_100NS: u64 = 116_444_736_000_000_000;
    ticks
        .checked_sub(EPOCH_DIFF_100NS)
        .map(|since| since / 10_000)
}

/// 从 Linux `/proc/<pid>/stat` 解析出 (进程状态字符, 启动时刻 starttime ticks)。
///
/// comm 字段被括号包裹且自身可能含空格与 `)`，必须从最后一个 `)` 之后切分。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_linux_proc_stat(content: &str) -> Option<(char, u64)> {
    let close = content.rfind(')')?;
    let rest = content.get(close + 1..)?.trim_start();
    let mut fields = rest.split_whitespace();
    let state = fields.next()?.chars().next()?;
    // 括号后第 1 个字段是 stat 第 3 列（state），starttime 是第 22 列 → 再跳过 18 个取第 20 个（索引 19）。
    let starttime = fields.nth(18)?.parse::<u64>().ok()?;
    Some((state, starttime))
}

/// 从 Linux `/proc/stat` 提取系统启动时刻 `btime`（Unix 毫秒）。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_linux_boot_time_millis(content: &str) -> Option<u64> {
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("btime ") {
            if let Ok(secs) = rest.trim().parse::<u64>() {
                return secs.checked_mul(1000);
            }
        }
    }
    None
}

/// Linux 上存的是 `/proc/<pid>/stat` 的 `starttime`（开机后时钟滴答数）：
/// 同一进程恒等，PID 复用必然不同，无需额外依赖 libc 查询 CLK_TCK。
#[cfg(target_os = "linux")]
fn process_creation_millis(pid: u32) -> Option<u64> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    parse_linux_proc_stat(&text).map(|(_, starttime)| starttime)
}

#[cfg(target_os = "linux")]
fn process_alive(pid: u32) -> bool {
    let Ok(text) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    // 僵尸/死亡态（Z/X/x）视为已退出，避免僵尸进程挡住异常退出检出。
    parse_linux_proc_stat(&text).is_some_and(|(state, _)| !matches!(state, 'Z' | 'X' | 'x'))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn process_creation_millis(_pid: u32) -> Option<u64> {
    None
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn process_alive(_pid: u32) -> bool {
    false
}

/// 系统启动时刻（Unix 毫秒）
///
/// 用 `GetTickCount64`（开机至今的毫秒数）从当前时刻倒推：`GetSystemTimeAsFileTime`
/// 给的是**当前**时刻，拿它当开机时刻会让「标记早于开机」这个判据恒成立 ——
/// 每个标记都被当成关机残留删掉，崩溃检测就整个失效了（正是这里要抓的东西）。
#[cfg(target_os = "windows")]
fn system_boot_time_millis() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    // GetTickCount64 是开机以来的毫秒数（u64，不会溢出）
    Some(now_ms.saturating_sub(unsafe { GetTickCount64() }))
}

#[cfg(target_os = "linux")]
fn system_boot_time_millis() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/stat").ok()?;
    parse_linux_boot_time_millis(&text)
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn system_boot_time_millis() -> Option<u64> {
    None
}

/// 启动时调用：检查上次是否非正常退出，并写入本次的存活标记。
///
/// `log_dir` 是本应用的日志目录（`app_log_dir()`）—— 跟随 identifier，
/// 测试构建（`com.argustang.ompdesktop.test`）不会写进正式版的目录。
///
/// 返回「上次异常退出」的描述列表（无则空）。
pub fn mark_started(log_dir: &Path) -> Vec<String> {
    let findings = collect_leftovers(log_dir);

    // 写本次的标记（覆盖同 pid 的旧文件）
    let _ = std::fs::create_dir_all(log_dir);
    let _ = std::fs::write(&marker_path(log_dir), marker_content());

    findings
}

/// 上次异常退出的描述
///
/// 两条清理口径（都是「这条标记已经不可能再提供有效信息」的情形）：
/// - **超过日志保留期**：标记随日志目录一起被清理，否则被判「进程还活着」
///   的标记永远不会删（本模块的注释承诺过这件事，但 `prune_log_dir` 只收
///   `.log` 扩展名，`.txt` 从来不在它的集合里）。
/// - **内容早于系统启动**：关机/重启结束的正常收尾。
fn collect_leftovers(dir: &Path) -> Vec<String> {
    let mut findings = Vec::new();
    let boot_time = system_boot_time_millis();
    let now = std::time::SystemTime::now();
    let retention = std::time::Duration::from_secs(
        crate::logging::retention_days().saturating_mul(24 * 60 * 60),
    );
    for path in other_markers(dir) {
        let Some(pid) = pid_from_name(&path) else {
            continue;
        };
        // 保留期兜底：与日志同寿。放最前面，避免「进程活着就 continue」把
        // 陈年标记永久留下（pid 被别的进程复用是常态，不是例外）。
        let stale = std::fs::metadata(&path)
            .and_then(|meta| meta.modified())
            .map(|mtime| {
                now.duration_since(mtime)
                    .map(|age| age >= retention)
                    .unwrap_or(false)
            })
            .unwrap_or(false);
        if stale {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        let (epoch_ms, recorded_created) = std::fs::read_to_string(&path)
            .map(|text| parse_marker(&text))
            .unwrap_or((0, None));
        if process_alive(pid) {
            // 进程还活着：可能是「上次那个进程仍在跑」（单实例第二实例、
            // 上次崩溃后被拉起），也可能是 pid 被系统复用给了别人。
            //
            // 用**进程创建时刻**区分：两者一致才是同一个进程，此时保留标记
            // 等它正常退出时自行清理；明确不一致说明 pid 已经被复用，那条标记
            // 永远不可能再对应到真凶，删掉（否则它会在几周后挂到一个不相干的
            // pid 上被误报成「上次进程未正常结束」）。
            //
            // **两种「取不到」都必须保守**（宁可漏报，不要误删证据）：
            // - 标记里没记创建时刻（旧格式 / 未实现平台）：无法区分 → 保留；
            // - 现在读不到创建时刻（权限不足、进程刚好退出）：同样无法区分 → 保留。
            //   只有「读到了、且与记录不符」才删除。
            let same_process = match (recorded_created, process_creation_millis(pid)) {
                (Some(recorded), Some(current)) => recorded == current,
                _ => true,
            };
            if !same_process {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }
        // 标记写在系统启动之前 → 上次是关机/重启结束的，不是异常退出
        if let Some(boot) = boot_time {
            if epoch_ms != 0 && epoch_ms < boot {
                let _ = std::fs::remove_file(&path);
                continue;
            }
        }
        findings.push(format!(
            "上次进程未正常结束（pid {pid}，启动时刻 {epoch_ms}）——可能被外部强杀"
        ));
        // 已被本次启动消费：删掉，避免每次启动都重复报同一次
        let _ = std::fs::remove_file(&path);
    }
    findings
}

/// 正常退出时调用：删除本进程的存活标记。
///
/// 幂等：文件不存在就什么都不做（重复调用无害）。
pub fn mark_clean_exit(log_dir: &Path) {
    let _ = std::fs::remove_file(marker_path(log_dir));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 三个测试都会扫同一个目录、并删掉彼此的标记文件 —— 必须串行。
    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn lock_tests() -> std::sync::MutexGuard<'static, ()> {
        TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 独立临时目录：测试不碰真实日志目录
    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-crash-marker-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn marker_content_is_epoch_millis() {
        let content = marker_content();
        let (epoch, created) = parse_marker(&content);
        assert!(epoch > 0, "首行应为毫秒时间戳，实际：{content}");
        // Windows 与 Linux 上应带第二行的进程创建标识（身份判据）；其余平台只有一行
        #[cfg(any(target_os = "windows", target_os = "linux"))]
        assert!(
            created.is_some(),
            "Windows/Linux 上标记应包含进程创建标识，实际：{content}"
        );
        #[cfg(not(any(target_os = "windows", target_os = "linux")))]
        assert!(created.is_none());
    }

    /// 旧格式（单行时间戳）必须仍能读——升级前留下的标记不能变成垃圾。
    #[test]
    fn legacy_single_line_marker_still_parses() {
        let (epoch, created) = parse_marker("1700000000000\n");
        assert_eq!(epoch, 1_700_000_000_000);
        assert_eq!(created, None);

        let (epoch, created) = parse_marker("1700000000000");
        assert_eq!(epoch, 1_700_000_000_000);
        assert_eq!(created, None);
    }

    #[test]
    fn pid_round_trips_through_filename() {
        let path = Path::new("crash-marker-12345.txt");
        assert_eq!(pid_from_name(path), Some(12345));
        assert_eq!(pid_from_name(Path::new("other.txt")), None);
        assert_eq!(pid_from_name(Path::new("crash-marker-abc.txt")), None);
    }

    #[test]
    fn clean_exit_is_idempotent() {
        let dir = temp_dir("clean");
        mark_clean_exit(&dir);
        mark_clean_exit(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 核心行为：一个**已死进程**的残留标记必须被检出，并写进 findings。
    ///
    /// 用一个几乎不可能被占用的 pid（u32::MAX）—— 它对应的进程必然不存在，
    /// 于是 `process_alive` 必为 false，标记必然被判为异常退出。
    ///
    /// 标记内容必须是**当前**时间戳：内容早于系统启动时刻会被判成
    /// 「关机残留」而跳过（那是正常收尾，不该报警）。
    #[test]
    fn leftover_marker_of_dead_process_is_detected() {
        let _guard = lock_tests();
        let dir = temp_dir("dead");
        let dead_pid = u32::MAX;
        let path = dir.join(format!("{MARKER_PREFIX}{dead_pid}{MARKER_SUFFIX}"));
        let _ = std::fs::write(&path, marker_content());

        let findings = collect_leftovers(&dir);

        assert!(
            findings.iter().any(|f| f.contains(&dead_pid.to_string())),
            "死进程的残留标记应被检出，实际 findings：{findings:?}"
        );
        assert!(
            !path.exists(),
            "被消费后标记文件应删除，避免每次启动重复报同一次"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 标记内容早于系统启动时刻 → 上次是关机/重启结束的，不该报警。
    #[test]
    fn marker_from_before_boot_is_not_reported() {
        let _guard = lock_tests();
        let dir = temp_dir("boot");
        let Some(boot) = system_boot_time_millis() else {
            let _ = std::fs::remove_dir_all(&dir);
            return; // 非 Windows：没有系统启动时刻可判
        };
        let dead_pid = u32::MAX - 1;
        let path = dir.join(format!("{MARKER_PREFIX}{dead_pid}{MARKER_SUFFIX}"));
        // 系统启动前 1 小时
        let _ = std::fs::write(&path, (boot.saturating_sub(3_600_000)).to_string());

        let findings = collect_leftovers(&dir);

        assert!(
            !findings.iter().any(|f| f.contains(&dead_pid.to_string())),
            "关机残留不该报成异常退出，实际 findings：{findings:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 活着的进程（这里就用测试进程自己）不算异常退出。
    // Windows-only：靠 cmd /C ping 起探针子进程，并读进程创建时刻（ToolHelp）。
    #[cfg(target_os = "windows")]
    #[test]
    fn marker_of_live_process_is_not_reported() {
        use std::os::windows::process::CommandExt;

        let _guard = lock_tests();
        let dir = temp_dir("live");
        // 必须是**另一个**活进程：用本进程 pid 会被 other_markers 的
        // `path != &mine` 直接过滤掉，process_alive 根本不会被调用 ——
        // 那样即使判活逻辑改坏（例如退回「OpenProcess 成功就算活着」）测试也通过。
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn()
            .expect("启动测试子进程");
        let pid = child.id();
        let path = dir.join(format!("{MARKER_PREFIX}{pid}{MARKER_SUFFIX}"));
        // 内容带真实创建时刻：与当前进程一致时才算「同一个进程还活着」。
        // 注意不能拿 marker_content() 当首行——它本身就是「epoch\ncreated」两行。
        let created = process_creation_millis(pid).expect("取子进程创建时刻");
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or(0);
        let _ = std::fs::write(&path, format!("{epoch}\n{created}"));

        let findings = collect_leftovers(&dir);

        assert!(
            !findings.iter().any(|f| f.contains(&pid.to_string())),
            "活进程的标记不该报成异常退出，实际 findings：{findings:?}"
        );
        assert!(path.exists(), "活进程的标记应保留，等它正常退出时自行清理");

        child.kill().expect("终止测试子进程");
        child.wait().expect("回收测试子进程");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 回归：pid 被复用（存活进程的创建时刻与标记里记的对不上）时，
    /// 那条标记必须被删掉——它永远不可能再对应到真凶，留着只会在几周后
    /// 挂到一个不相干的 pid 上被误报成「上次进程未正常结束」。
    #[cfg(target_os = "windows")]
    #[test]
    fn marker_of_reused_pid_is_discarded() {
        use std::os::windows::process::CommandExt;

        let _guard = lock_tests();
        let dir = temp_dir("reused");
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
            .creation_flags(0x0800_0000)
            .spawn()
            .expect("启动测试子进程");
        let pid = child.id();
        let created = process_creation_millis(pid).expect("取子进程创建时刻");
        let path = dir.join(format!("{MARKER_PREFIX}{pid}{MARKER_SUFFIX}"));
        // 创建时刻故意写早一毫秒：模拟「这个 pid 现在归了另一个更晚启动的进程」
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or(0);
        let _ = std::fs::write(&path, format!("{epoch}\n{}", created.saturating_sub(1)));

        let findings = collect_leftovers(&dir);

        assert!(
            findings.is_empty(),
            "pid 被复用不是异常退出证据，实际 findings：{findings:?}"
        );
        assert!(!path.exists(), "pid 已被复用的标记必须删除，否则会陈旧误报");

        child.kill().expect("终止测试子进程");
        child.wait().expect("回收测试子进程");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 回归：超过日志保留期的标记必须被清掉。
    ///
    /// `prune_log_dir` 只收 `.log` 扩展名，`.txt` 标记从来不在它的集合里；
    /// 没有这道兜底的话，被判「进程还活着」的标记会永久累积（pid 复用是常态）。
    /// 这里把文件 mtime 往前推，模拟一份陈年标记。
    #[cfg(target_os = "windows")]
    #[test]
    fn stale_marker_is_pruned() {
        let _guard = lock_tests();
        let dir = temp_dir("stale");
        let dead_pid = u32::MAX - 2;
        let path = dir.join(format!("{MARKER_PREFIX}{dead_pid}{MARKER_SUFFIX}"));
        let _ = std::fs::write(&path, marker_content());
        // 把 mtime 推到保留期之外（保留期最少 1 天，推 400 天足够越过任何合法配置）
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(400 * 24 * 60 * 60);
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(old).expect("设置 mtime");

        let findings = collect_leftovers(&dir);

        assert!(
            findings.is_empty(),
            "过期标记不该报成异常退出，实际 findings：{findings:?}"
        );
        assert!(!path.exists(), "超过保留期的标记应被清掉");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端：启动写标记 → 正常退出删标记 → 下次启动不报异常。
    #[test]
    fn clean_exit_leaves_no_leftover_for_next_start() {
        let _guard = lock_tests();
        let dir = temp_dir("e2e");

        // 第一次启动：没有残留，不该报任何东西
        assert!(mark_started(&dir).is_empty(), "首次启动不该报异常退出");
        assert!(marker_path(&dir).exists(), "启动后应写下存活标记");

        // 正常退出：标记被删
        mark_clean_exit(&dir);
        assert!(!marker_path(&dir).exists(), "正常退出后标记应被删除");

        // 第二次启动：没有残留，仍不该报异常
        assert!(
            mark_started(&dir).is_empty(),
            "正常退出后重启不该报异常退出"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn linux_proc_stat_handles_parens_in_comm_and_zombie_state() {
        let sample = "4321 (Web Content (1)) S 100 4321 4321 0 -1 4194304 1 0 0 0 12 3 0 0 20 0 4 0 9876543 12345 100";
        assert_eq!(parse_linux_proc_stat(sample), Some(('S', 9_876_543)));

        let zombie = "4322 (omp-desktop) Z 1 4322 4322 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555 0 0";
        assert_eq!(parse_linux_proc_stat(zombie), Some(('Z', 555)));
        assert_eq!(parse_linux_proc_stat("broken"), None);

        let proc_stat = "cpu 1 2 3\nintr 0\nbtime 1765000000\nprocesses 123\n";
        assert_eq!(
            parse_linux_boot_time_millis(proc_stat),
            Some(1_765_000_000_000)
        );
        assert_eq!(parse_linux_boot_time_millis("cpu 1 2 3\n"), None);
    }

    /// **回归**：真实进程被终止后，必须判为「不在了」。
    ///
    /// 曾经的 bug：用 `OpenProcess` 是否成功判存活，而 Windows 上已终止但
    /// 句柄未回收的进程 `OpenProcess` 仍然成功 —— 于是被强杀的进程留下的
    /// 标记永远被判成「进程还活着」，异常退出一次都报不出来。
    /// 正确判据是 `GetExitCodeProcess` 返回 `STILL_ACTIVE (259)`。
    #[cfg(target_os = "windows")]
    #[test]
    fn terminated_process_is_not_alive() {
        use std::os::windows::process::CommandExt;

        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >NUL"])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn()
            .expect("启动测试子进程");
        let pid = child.id();
        assert!(process_alive(pid), "刚启动的进程应判为活着");

        child.kill().expect("终止测试子进程");
        child.wait().expect("回收测试子进程");

        // 终止后可能有一小段「句柄未回收」的窗口，此时 OpenProcess 仍成功，
        // 但退出码已经不是 STILL_ACTIVE —— 判据必须看退出码。
        assert!(
            !process_alive(pid),
            "已终止的进程必须判为不在了（pid {pid}）"
        );
    }
}
