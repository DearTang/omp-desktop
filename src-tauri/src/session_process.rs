//! 受管会话进程：Windows 下把每个 omp RPC 会话原子放入专属 Job。
//!
//! Job 只管理会话根进程及其后代，不把 ompDesktop 自身、更新器或外部应用放进去。
//! 这样宿主异常退出时，Windows 会在最后一个 Job HANDLE 关闭后回收整棵会话树。
//!
//! 启动一律走 `std::process::Command` + spawn 后 `AssignProcessToJobObject`。
//! 这里曾用裸 `CreateProcessW` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 手工接管三根管道，
//! 结果子进程拿到的 stdin 是断开的：omp 在 rpc 分支首句就读 `Bun.stdin`，随即
//! `ENOTCONN` fatal，会话秒退（父进程写 stdin 也报「拒绝访问」）。同一条命令改由
//! `std::process::Command` + `Stdio::piped()` 启动则正常回 `{"type":"ready"}`。
//! 故此处不再自建管道与属性表。

use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Stdio};

use std::io;
use std::io::{Read, Write};

#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use std::ptr;

#[cfg(windows)]
use windows_sys::Win32::Foundation::HANDLE;
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

#[cfg(not(windows))]
use crate::omp_bin::spawn_omp;
#[cfg(windows)]
use crate::omp_bin::{omp_session_command_line, resolve_omp_direct_launch, OmpLaunch};
use crate::remote_host::{remote_shell_script, shell_quote, ssh_command, RemoteHost};

#[derive(Debug, Clone, Copy)]
pub struct SessionExit {
    pub code: Option<i32>,
}

pub struct SessionProcess {
    child: Child,
    id: u32,
}

impl SessionProcess {
    pub fn id(&self) -> u32 {
        self.id
    }

    // Child 的三个方法都要求 &mut；调用方一律通过 Arc<Mutex<..>> 拿可变守卫，
    // 所以签名跟着 Child 走即可，不额外引入内部可变性。
    pub fn try_wait(&mut self) -> io::Result<Option<SessionExit>> {
        Ok(self.child.try_wait()?.map(|status| SessionExit {
            code: status.code(),
        }))
    }

    /// Windows 侧不提供：终止整棵会话树走 `SessionJob::terminate`（KILL_ON_JOB_CLOSE），
    /// 单杀根进程会留下仍在写盘的工具子进程。
    #[cfg(not(windows))]
    pub fn kill(&mut self) -> io::Result<()> {
        self.child.kill()
    }
}

#[cfg(windows)]
pub struct SessionJob {
    handle: OwnedHandle,
}

#[cfg(not(windows))]
pub struct SessionJob;

#[cfg(windows)]
impl SessionJob {
    pub(crate) fn new() -> Result<Self, String> {
        let raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if raw.is_null() {
            return Err(format!("创建会话 Job 失败：{}", io::Error::last_os_error()));
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        // omp 的共享 daemon 需要跨会话存活；普通子进程仍随 Job 关闭回收。
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        let ok = unsafe {
            SetInformationJobObject(
                handle.as_raw_handle() as HANDLE,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(format!("设置会话 Job 失败：{}", io::Error::last_os_error()));
        }
        Ok(Self { handle })
    }

    pub fn terminate(&self) -> io::Result<()> {
        if unsafe { TerminateJobObject(self.handle.as_raw_handle() as HANDLE, 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// 把已启动的会话根进程挂进本 Job，其后代随之纳入 KILL_ON_JOB_CLOSE。
    fn attach(&self, child: &Child) -> io::Result<()> {
        self.attach_handle(child.as_raw_handle())
    }

    /// 接受 portable-pty 等只暴露裸句柄的子进程。
    pub(crate) fn attach_handle(&self, handle: std::os::windows::io::RawHandle) -> io::Result<()> {
        let ok = unsafe {
            AssignProcessToJobObject(self.handle.as_raw_handle() as HANDLE, handle as HANDLE)
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(crate) fn active_processes(&self) -> io::Result<u32> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        let ok = unsafe {
            QueryInformationJobObject(
                self.handle.as_raw_handle() as HANDLE,
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut _,
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(info.ActiveProcesses)
    }
}
#[cfg(not(windows))]
impl SessionJob {
    pub(crate) fn new() -> Result<Self, String> {
        Ok(Self)
    }

    pub fn terminate(&self) -> std::io::Result<()> {
        Ok(())
    }

    pub(crate) fn active_processes(&self) -> std::io::Result<u32> {
        Ok(0)
    }
}

pub struct SessionChildStdin {
    inner: ChildStdin,
}

impl Write for SessionChildStdin {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.inner.write(data)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

pub struct SessionChildOutput {
    inner: ChildStdout,
}

impl Read for SessionChildOutput {
    fn read(&mut self, data: &mut [u8]) -> std::io::Result<usize> {
        self.inner.read(data)
    }
}

pub struct SessionChildError {
    inner: ChildStderr,
}

impl Read for SessionChildError {
    fn read(&mut self, data: &mut [u8]) -> std::io::Result<usize> {
        self.inner.read(data)
    }
}

pub struct SessionSpawn {
    pub process: SessionProcess,
    pub job: SessionJob,
    pub stdin: SessionChildStdin,
    pub stdout: SessionChildOutput,
    pub stderr: SessionChildError,
}

/// 受管会话要管控的代理环境变量。
///
/// 大小写别名一并列出：Linux/macOS 上环境变量名区分大小写、Bun 与 curl 优先读小写，
/// 只清大写会留下 `http_proxy` 继续生效。Windows 上 `env_remove` 本身不区分大小写，
/// 列全只为同一份逻辑在两个平台行为一致。
const PROXY_ENV_VARS: [&str; 8] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

/// 把子进程的代理环境收敛到设置页这一个来源（先清干净再按需注入）。
///
/// **先无条件清干净再按需注入**，不是「启用时覆盖」。企业环境常在 HKLM 里预置
/// `HTTP_PROXY`，ompDesktop 与它拉起的 omp 都会原样继承；omp 跑在 Bun 上，Bun 的
/// `fetch` 默认读这个变量，于是「设置里关掉代理」成了空操作——模型照样从企业代理
/// 出去，界面上却显示未启用。显式清除才能让这个开关真的说了算。
///
/// 受管会话与插件命令都经过这里：插件命令要 clone 市场源、拉 npm 包，
/// 同样得让设置页说了算。企业代理连 github 的两种典型坏法——CONNECT 返回 503、
/// 或 TLS 收尾缺 close_notify（`schannel: server closed abruptly`）——都会让
/// clone 失败，用户看到的只是「添加市场一直没反应」。
///
/// 作用域仅限这两个 spawn 点：用户在终端里手敲的 `omp` 不经过这里，
/// 仍按机器自己的环境变量走，两条路径互不干扰。
pub(crate) fn apply_proxy_env(command: &mut std::process::Command, proxy: Option<&str>) {
    for name in PROXY_ENV_VARS {
        command.env_remove(name);
    }
    if let Some(proxy) = proxy {
        command
            .env("HTTP_PROXY", proxy)
            .env("HTTPS_PROXY", proxy)
            .env("NO_PROXY", "localhost,127.0.0.1");
    }
}

/// 启动一个带 Job 保护的 omp RPC 会话。
///
/// `extra_env` 用于把本会话的配置交给 omp 进程内的扩展读（例如路径护栏的允许列表）。
/// 这里不写用户的 ~/.omp 目录：扩展脚本由应用落在自己的 app_data 下，靠
/// `--extension=<绝对路径>` 挂载，允许路径走环境变量。
pub fn spawn_omp_session(
    args: &[&str],
    workspace: Option<&str>,
    proxy: Option<&str>,
    extra_env: &[(&str, &str)],
) -> Result<SessionSpawn, String> {
    #[cfg(windows)]
    let mut command = build_omp_command(args, workspace)?;
    #[cfg(not(windows))]
    let mut command = spawn_omp(args, workspace);

    apply_proxy_env(&mut command, proxy);
    for (key, value) in extra_env {
        command.env(key, value);
    }
    spawn_session_command(command, "omp")
}

/// 远程 omp 仍是同一个 stdio RPC 进程，只把本机 spawn 换成系统 ssh。
/// 参数在远端 shell 上逐个转义；workspace/profile 也来自同一份主机配置。
pub fn spawn_remote_omp_session(
    host: &RemoteHost,
    args: &[&str],
    workspace: &str,
    profile: Option<&str>,
    lease_dir: Option<&str>,
) -> Result<SessionSpawn, String> {
    let mut command_line = vec!["omp".to_string()];
    if let Some(profile) = profile.map(str::trim).filter(|value| !value.is_empty()) {
        command_line.push("--profile".into());
        command_line.push(profile.to_string());
    }
    command_line.extend(args.iter().map(|arg| (*arg).to_string()));
    let script = remote_session_script(&command_line, workspace, lease_dir);
    let command = ssh_command(host, &remote_shell_script(&script));
    spawn_session_command(command, "远程 omp")
}

fn remote_session_script(
    command_line: &[String],
    workspace: &str,
    lease_dir: Option<&str>,
) -> String {
    let quoted_args = command_line
        .iter()
        .map(|arg| shell_quote(arg))
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(dir) = lease_dir {
        return format!(
            "{}\ncd \"$_omp_path\" || exit 4\n\
             lock={dir}\n\
             token=$(cat \"$lock/token\" 2>/dev/null) || exit 5\n\
             [ -n \"$token\" ] || exit 5\n\
             exec 3<&0\n\
             {release_commands}\n\
             {tree}\n\
             _omp_stop_session() {{\n\
               _omp_signal_tree \"$child\" TERM\n\
               _omp_stop_wait=0\n\
               while [ \"$_omp_stop_wait\" -lt 40 ] && kill -0 \"$child\" 2>/dev/null; do sleep 0.05; _omp_stop_wait=$((_omp_stop_wait + 1)); done\n\
               _omp_signal_tree \"$child\" KILL\n\
               kill -9 \"$child\" 2>/dev/null || true\n\
               wait \"$child\" 2>/dev/null || true\n\
               _omp_release_session\n\
             }}\n\
             trap '_omp_stop_session' EXIT\n\
             trap 'exit 143' TERM\n\
             trap 'exit 130' INT\n\
             trap 'exit 129' HUP\n\
             {quoted_args} <&3 &\n\
             child=$!\n\
             printf '%s' \"$child\" > \"$lock/pid\" || exit 5\n\
             printf '%s' \"$(ps -p \"$child\" -o lstart= 2>/dev/null || true)\" > \"$lock/start\" || exit 5\n\
             wait \"$child\"",
            crate::remote_host::remote_path_setup(workspace),
            dir = shell_quote(dir),
            release_commands = format!("{}\n{}", crate::remote_host::lease_guard_script(), crate::remote_host::release_session_commands()),
            tree = crate::remote_host::terminate_process_tree_script(),
        );
    }
    format!(
        "{}\ncd \"$_omp_path\" || exit 4\n{quoted_args}",
        crate::remote_host::remote_path_setup(workspace)
    )
}

pub(crate) fn spawn_session_command(
    mut command: std::process::Command,
    label: &str,
) -> Result<SessionSpawn, String> {
    // Windows 统一加 CREATE_NO_WINDOW：GUI 进程拉起控制台子进程会弹黑窗。
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    // 挂上 Job 之前的任何一步失败都会让子进程走 ? 早退，而 Rust 的 Child 不带
    // kill-on-drop —— 那会留下一个没人管的 omp 进程（还在写盘、占端口）。
    // 显式守卫兜住，注册成功后再 take 走所有权。
    let mut guard = ChildGuard(Some(
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| {
                format!(
                    "启动{label}失败：{error}{}",
                    if label == "omp" {
                        crate::omp_env::spawn_enoent_hint(&error)
                    } else {
                        String::new()
                    }
                )
            })?,
    ));

    let job = SessionJob::new()?;
    #[cfg(windows)]
    job.attach(guard.0.as_ref().expect("刚 spawn，必然存在"))
        .map_err(|error| format!("把 omp 会话挂入 Job 失败：{error}"))?;
    let (id, stdin, stdout, stderr) = {
        let child = guard.0.as_mut().expect("刚 spawn，必然存在");
        let id = child.id();
        let stdin = SessionChildStdin {
            inner: child.stdin.take().expect("stdin 已 piped"),
        };
        let stdout = SessionChildOutput {
            inner: child.stdout.take().expect("stdout 已 piped"),
        };
        let stderr = SessionChildError {
            inner: child.stderr.take().expect("stderr 已 piped"),
        };
        (id, stdin, stdout, stderr)
    };
    // 所有权交接给 SessionProcess：守卫里已无子进程，析构不会再杀
    let child = guard.0.take().expect("刚 spawn，必然存在");
    Ok(SessionSpawn {
        process: SessionProcess { child, id },
        job,
        stdin,
        stdout,
        stderr,
    })
}

/// 探活子进程使用与真实会话相同的 Job 生命周期，返回仍持有的 Job。
pub(crate) fn spawn_probe_command(
    mut command: std::process::Command,
) -> Result<(Child, SessionJob), String> {
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("启动 MCP 探活失败：{error}"))?;
    #[cfg(windows)]
    {
        let job = SessionJob::new().map_err(|error| {
            let _ = crate::omp_bin::kill_process_tree(&mut child);
            format!("创建 MCP 探活 Job 失败：{error}")
        })?;
        if let Err(error) = job.attach(&child) {
            let _ = crate::omp_bin::kill_process_tree(&mut child);
            return Err(format!("把 MCP 探活挂入 Job 失败：{error}"));
        }
        Ok((child, job))
    }
    #[cfg(not(windows))]
    {
        Ok((child, SessionJob))
    }
}

/// 早退时终止子进程；`take()` 走之后守卫即失效，不再干预。
struct ChildGuard(Option<std::process::Child>);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(child) = self.0.as_mut() {
            crate::omp_bin::kill_process_tree(child);
        }
    }
}

/// 回落路径（`cmd /C`）的单条命令行上限：约 8191 字符。
///
/// 2026-10-29 事故的源头：超过它 cmd 只会打印一句没头没尾的「命令行太长。」
/// 并 exit 1——用户看到的故障是「会话进程已退出 (code 1)」，无从知道是哪段
/// 参数超的、该改什么。所以在 spawn 前拦下，点名最长的几段参数。
#[cfg(windows)]
const CMD_LINE_LIMIT: usize = 8191;

/// 直启路径（CreateProcess 的 `lpCommandLine`）上限：32767 字符。
/// 超限时 Rust 的 spawn 直接 `ENAMETOOLONG` 失败（连 pid 都不会有），
/// 与回落路径的故障形态完全不同，所以两条路各自按各自的上限预检。
#[cfg(windows)]
const DIRECT_LINE_LIMIT: usize = 32767;

/// 参数值在日志里的预览上限：超过只记长度。
///
/// 2026-10-29 事故复盘：故障定位最需要的三件事——走了哪条启动路径、命令行
/// 总长、哪段参数把命令行撑爆的——当时一条都没有，只能靠退出形态反推。
/// 这段摘要就是补这三样。注入文本 2026-10-29 起改走文件（`session_inject`），
/// 命令行里不再有大段原文，但工作区路径、模型名等仍值得留痕。
#[cfg(windows)]
const ARG_PREVIEW_CHARS: usize = 48;

/// 把平铺的参数列表格式化为可读摘要：`--flag=预览(长度)` 成对记录，
/// 无值的 flag 单独记录。超过预览上限的值只记长度（不往日志里灌原文）。
#[cfg(windows)]
pub(crate) fn summarize_args(args: &[&str]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut index = 0;
    while index < args.len() {
        let arg = args[index];
        let takes_value = arg.starts_with("--")
            && args
                .get(index + 1)
                .is_some_and(|next| !next.starts_with("--"));
        if takes_value {
            let value = args[index + 1];
            let count = value.chars().count();
            let preview: String = value.chars().take(ARG_PREVIEW_CHARS).collect();
            let shown = if count > ARG_PREVIEW_CHARS {
                format!("…({count})")
            } else {
                preview
            };
            parts.push(format!("{arg}={shown}"));
            index += 2;
        } else {
            let count = arg.chars().count();
            let preview: String = arg.chars().take(ARG_PREVIEW_CHARS).collect();
            let shown = if count > ARG_PREVIEW_CHARS {
                format!("…({count})")
            } else {
                preview
            };
            parts.push(shown);
            index += 1;
        }
    }
    parts.join(" ")
}

/// 命令行超长的可操作报错：点名最长的几段参数（截断预览），
/// 而不是让用户对着一句「命令行太长。」猜。
#[cfg(windows)]
fn line_too_long_error(args: &[&str], limit: usize) -> String {
    let mut ranked: Vec<&str> = args.iter().copied().collect();
    ranked.sort_by_key(|arg| std::cmp::Reverse(arg.chars().count()));
    let longest: Vec<String> = ranked
        .iter()
        .take(3)
        .map(|arg| {
            let preview: String = arg.chars().take(48).collect();
            format!("{count} 字符「{preview}…」", count = arg.chars().count())
        })
        .collect();
    format!(
        "omp 启动参数超过 Windows 命令行上限 {limit} 字符；最长的几段：{}。请缩短工作区路径，或检查配置/扩展指向的路径",
        longest.join("、")
    )
}

/// 组装 Windows 下启动 omp 的命令。
///
/// 优先直启 `bun.exe cli.js`：绕开 `cmd /C` 与 npm 批处理 shim，两者都会多套一层
/// 进程转发。解析不到入口时回落到 `cmd /C omp`（`.cmd` 只有 cmd 能执行），
/// 最坏情况与改动前一致。
#[cfg(windows)]
fn build_omp_command(
    args: &[&str],
    workspace: Option<&str>,
) -> Result<std::process::Command, String> {
    let mut command = if let Some(launch) = resolve_omp_direct_launch() {
        let (command, line_len) = build_direct_command(&launch, args, workspace)?;
        // 启动路径与参数形貌落日志：2026-10-29「命令行太长」事故定位时，
        // 「走了直启还是回落、总长多少、哪段大」三条都缺，只能靠退出形态反推
        log::info!(
            "omp 启动命令：路径=直启 program={} entry={} 命令行约 {line_len} 字符 参数 {}",
            launch.program,
            launch.entry,
            summarize_args(args)
        );
        command
    } else {
        let command = build_cmd_fallback(args, workspace)?;
        log::info!(
            "omp 启动命令：路径=回落(cmd /C omp) 参数 {}",
            summarize_args(args)
        );
        command
    };
    // 安装/修复后刷新过的 PATH 覆盖 + 「装着 omp 但不在 PATH 上」的安装目录
    crate::omp_bin::apply_omp_path(&mut command);
    Ok(command)
}

#[cfg(windows)]
fn build_direct_command(
    launch: &OmpLaunch,
    args: &[&str],
    workspace: Option<&str>,
) -> Result<(std::process::Command, usize), String> {
    // 最坏情况的长度估计：std 只给含空格/制表符的参数加引号，这里一律按加引号算
    // （+3 = 1 空格 + 2 引号）。最坏估计仍不超上限就绝不会超。
    let mut line_len = launch.program.chars().count() + 1 + launch.entry.chars().count();
    for arg in std::iter::once(launch.entry.as_str()).chain(args.iter().copied()) {
        validate_arg(arg)?;
        line_len += arg.chars().count() + 3;
    }
    if line_len > DIRECT_LINE_LIMIT {
        return Err(line_too_long_error(args, DIRECT_LINE_LIMIT));
    }
    let mut command = std::process::Command::new(&launch.program);
    command.arg(&launch.entry);
    command.args(args);
    if let Some(dir) = workspace {
        command.current_dir(dir);
    }
    Ok((command, line_len))
}

#[cfg(windows)]
fn build_cmd_fallback(
    args: &[&str],
    workspace: Option<&str>,
) -> Result<std::process::Command, String> {
    // raw_arg 直接送整条命令行：cmd 的 /C 需要拿到未经 std 二次引号化的原文，
    // 否则 `>` `&` 等元字符会在引号内被吃掉重定向语义。
    let line = omp_session_command_line(args)?;
    let rest = line.strip_prefix("cmd ").unwrap_or(&line);
    if rest.chars().count() > CMD_LINE_LIMIT {
        return Err(line_too_long_error(args, CMD_LINE_LIMIT));
    }
    let mut command = std::process::Command::new("cmd");
    command.raw_arg(rest);
    if let Some(dir) = workspace {
        command.current_dir(dir);
    }
    Ok(command)
}

/// 校验 omp 参数能否安全交给子进程。
///
/// 直启不经 cmd，但 NUL 会截断参数、换行在回落的 `cmd /C` 路径里会拆命令。
#[cfg(windows)]
fn validate_arg(arg: &str) -> Result<(), String> {
    if arg.as_bytes().contains(&0) {
        return Err("omp 参数包含 NUL 字符".to_string());
    }
    if arg.contains(['\r', '\n']) {
        return Err("omp 参数包含换行符".to_string());
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod remote_shell_tests {
    use super::*;
    use std::fs;
    use std::process::{Command, Stdio};

    #[test]
    fn remote_managed_shell_terminates_child_and_releases_lease_on_term() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home =
            std::env::temp_dir().join(format!("omp-remote-shell-{}-{nonce}", std::process::id()));
        let workspace = home.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let lock = home.join("lease.lock");
        fs::create_dir_all(&lock).unwrap();
        fs::write(lock.join("token"), "session-a").unwrap();
        fs::write(lock.join("owner.json"), r#"{"deviceId":"audit"}"#).unwrap();
        let marker = home.join("child.pid");
        let fake_omp = home.join("omp");
        fs::write(
            &fake_omp,
            format!(
                "#!/bin/sh\nprintf '%s' \"$$\" > '{}'\nsleep 30\n",
                marker.display()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fake_omp, fs::Permissions::from_mode(0o755)).unwrap();
        let old_path = std::env::var_os("PATH").unwrap_or_default();
        let mut paths = vec![home.clone()];
        paths.extend(std::env::split_paths(&old_path));
        let script = remote_session_script(
            &["omp".into(), "--mode".into(), "rpc-ui".into()],
            workspace.to_str().unwrap(),
            lock.to_str(),
        );
        let mut shell = Command::new("sh")
            .arg("-c")
            .arg(&script)
            .env("HOME", &home)
            .env("PATH", std::env::join_paths(paths).unwrap())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !marker.exists() {
            assert!(std::time::Instant::now() < deadline, "子进程未启动");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let child_pid: i32 = fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
        Command::new("sh")
            .arg("-c")
            .arg(format!("kill -TERM {}", shell.id()))
            .status()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while lock.exists() {
            assert!(
                std::time::Instant::now() < deadline,
                "托管 shell 未释放租约"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = shell.wait();
        let alive = Command::new("sh")
            .arg("-c")
            .arg(format!("kill -0 {child_pid} 2>/dev/null"))
            .status()
            .unwrap()
            .success();
        assert!(!alive, "远端 omp 子进程仍存活");
        let _ = fs::remove_dir_all(home);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::lock_util::lock;
    use std::env;
    use std::fs;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Command;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        ExitProcess, OpenProcess, WaitForSingleObject, CREATE_BREAKAWAY_FROM_JOB,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    const CRASH_MARKER_ENV: &str = "OMP_DESKTOP_JOB_CRASH_MARKER";

    /// 回归 2026-10-29 事故：回落路径（cmd /C）的命令行超过 8191 字符时，
    /// cmd 只打印一句「命令行太长。」并 exit 1——有 pid、秒退、stderr 没头没尾，
    /// 用户完全看不出该改什么。预检必须在 spawn 前拦下，并点名最长的参数。
    #[test]
    fn cmd_fallback_rejects_overlong_command_line() {
        // 真实形态：--append-system-prompt 的注入人格/记忆把总长推过上限
        // （现在注入走文件、命令行只剩路径，这里用等长的假参数复现同一形态）。
        let long = "x".repeat(9000);
        let args = vec![
            "--mode",
            "rpc-ui",
            "--cwd",
            r"E:\a_conversation",
            "--append-system-prompt",
            long.as_str(),
        ];
        let error = build_cmd_fallback(&args, None).expect_err("超长命令行应被预检拦下");
        assert!(
            error.contains("8191") && error.contains("9000 字符"),
            "错误应点名上限与最长参数：{error}"
        );

        // 未超限的普通参数照常通过（预检不该误伤）
        let normal = vec!["--mode", "rpc-ui", "--cwd", r"E:\a_conversation"];
        assert!(build_cmd_fallback(&normal, None).is_ok());
    }

    /// 直启路径的上限是 32767（CreateProcess），与回落路径各自按各自的上限拦。
    #[test]
    fn direct_launch_rejects_overlong_command_line() {
        let launch = OmpLaunch {
            program: r"C:\omp\bun.exe".to_string(),
            entry: r"C:\omp\node_modules\@oh-my-pi\pi-coding-agent\dist\cli.js".to_string(),
        };
        let long = "y".repeat(40000);
        let args = vec!["--mode", "rpc-ui", "--append-system-prompt", long.as_str()];
        let error = build_direct_command(&launch, &args, None).expect_err("超长命令行应被预检拦下");
        assert!(error.contains("32767"), "错误应点名直启路径上限：{error}");
        assert!(build_direct_command(&launch, &["--mode", "rpc-ui"], None).is_ok());
    }

    /// 启动日志的参数摘要：成对的记 `--flag=值`，长值只记长度（不往日志灌原文），
    /// 无值 flag 单独记。摘要用来回答「哪段把命令行撑爆了」。
    #[test]
    fn summarize_args_pairs_flags_and_truncates_long_values() {
        let long = "x".repeat(100);
        let summary = summarize_args(&[
            "--mode",
            "rpc-ui",
            "--cwd",
            r"E:\a_conversation",
            "--append-system-prompt",
            long.as_str(),
            "--no-title",
        ]);
        assert!(
            summary.contains("--mode=rpc-ui"),
            "成对参数应记值：{summary}"
        );
        assert!(
            summary.contains(r"--cwd=E:\a_conversation"),
            "短值应全文预览：{summary}"
        );
        assert!(
            summary.contains("--append-system-prompt=…(100)"),
            "长值只记长度：{summary}"
        );
        assert!(
            summary.contains(" --no-title"),
            "无值 flag 单独记：{summary}"
        );
    }

    /// 起一个走 cmd 的受管进程树（cmd 是根，被测的子进程是它的后代）。
    fn spawn_managed(raw_args: &str) -> (SessionProcess, SessionJob) {
        let mut command = std::process::Command::new("cmd");
        // raw_arg 送原文：cmd 的 /C 需要自己那份重定向/管道语义
        command.raw_arg(raw_args);
        let child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .expect("创建受管测试进程");
        let job = SessionJob::new().expect("创建测试 Job");
        job.attach(&child).expect("挂入测试 Job");
        let id = child.id();
        (SessionProcess { child, id }, job)
    }

    fn spawn_test_tree() -> (SessionProcess, SessionJob) {
        spawn_managed("/C ping -n 30 127.0.0.1 >NUL")
    }

    /// 采集文件名用的原子计数器：`Instant::now().elapsed()` 在进程启动初期可能
    /// 给出相同纳秒值，两个并行测试会撞同一个文件、互相截断对方的输出。
    static PROBE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    /// 起一个把自己看到的代理环境写进文件的 cmd，文件内容即子进程实收环境。
    fn spawned_proxy_env(proxy: Option<&str>) -> Vec<(String, String)> {
        let capture = env::temp_dir().join(format!(
            "ompdesktop-proxy-env-{}-{}.txt",
            std::process::id(),
            PROBE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = fs::remove_file(&capture);

        let mut command = std::process::Command::new("cmd");
        command.raw_arg(format!("/C set >\"{}\"", capture.display()));
        apply_proxy_env(&mut command, proxy);
        let output = command.output().expect("执行环境采集子进程");
        assert!(output.status.success(), "环境采集子进程失败");

        // `set` 会把整个环境转储出来，其中可能含非 ASCII 值（中文路径、区域设置等）。
        // cmd 按 ANSI 代码页写出，这里 lossy 解码即可：断言只看代理变量，全是 ASCII，
        // 无关变量的乱码不会影响判定（真出问题时断言消息里的值同样 lossy）。
        let text = fs::read(&capture).expect("读取环境采集结果");
        let _ = fs::remove_file(&capture);
        String::from_utf8_lossy(&text)
            .lines()
            .filter_map(|line| line.split_once('='))
            .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.to_string()))
            .collect()
    }

    /// 两个代理测试都要改进程级环境变量（模拟机器上预置了 HTTP_PROXY），
    /// 共享同一份全局状态，并行跑会互相看到对方的值。取锁把它们串起来。
    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        lock(&LOCK)
    }

    #[test]
    fn remote_session_script_signals_the_whole_process_tree() {
        let script = remote_session_script(
            &["omp".into(), "--mode".into(), "rpc-ui".into()],
            "/srv/app",
            Some("/locks/app.lock"),
        );
        assert!(script.contains("_omp_signal_tree \"$child\" TERM"));
        assert!(script.contains("_omp_signal_tree \"$child\" KILL"));
        assert!(script.contains("ps -eo pid=,ppid="));
        assert!(!script.contains("kill \"$child\" 2>/dev/null || true"));
    }

    #[test]
    fn disabled_proxy_clears_inherited_machine_proxy() {
        // 机器级 HTTP_PROXY（企业环境常在 HKLM 预置）会被 ompDesktop 继承并传给 omp。
        // 代理未启用时必须清干净，否则「设置里关掉代理」对 Bun 的 fetch 是空操作。
        let _guard = env_lock();
        env::set_var("HTTP_PROXY", "http://corp-proxy.invalid:3128");
        let seen = spawned_proxy_env(None);
        env::remove_var("HTTP_PROXY");

        for name in PROXY_ENV_VARS {
            assert!(
                !seen.iter().any(|(key, _)| key.eq_ignore_ascii_case(name)),
                "代理未启用时子进程仍继承了 {name}（值：{:?}）",
                seen.iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, v)| v)
            );
        }
    }

    #[test]
    fn enabled_proxy_overrides_machine_proxy_instead_of_adding_to_it() {
        let _guard = env_lock();
        env::set_var("HTTP_PROXY", "http://corp-proxy.invalid:3128");
        env::set_var("ALL_PROXY", "socks5://corp-proxy.invalid:1080");
        let seen = spawned_proxy_env(Some("http://user:pw@desktop-proxy.invalid:8080"));
        env::remove_var("HTTP_PROXY");
        env::remove_var("ALL_PROXY");

        let value = |name: &str| {
            seen.iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.clone())
        };
        assert_eq!(
            value("HTTP_PROXY").as_deref(),
            Some("http://user:pw@desktop-proxy.invalid:8080"),
            "HTTP_PROXY 应被设置页的配置值覆盖"
        );
        assert_eq!(
            value("HTTPS_PROXY").as_deref(),
            Some("http://user:pw@desktop-proxy.invalid:8080")
        );
        assert_eq!(value("NO_PROXY").as_deref(), Some("localhost,127.0.0.1"));
        assert_eq!(value("ALL_PROXY"), None, "ALL_PROXY 应被清除而非继承机器值");
    }

    #[test]
    fn closing_job_handle_terminates_the_session_tree() {
        // cmd 是 Job 根，ping 是其后代；不使用真实 omp 或用户进程。
        let (mut process, job) = spawn_test_tree();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let active = job.active_processes().expect("查询 Job 活动进程数");
            if active >= 2 {
                break;
            }
            assert!(Instant::now() < deadline, "受管测试进程树未启动");
            std::thread::sleep(Duration::from_millis(50));
        }

        // 唯一的 Job HANDLE 随 guard 关闭；不调用 taskkill/TerminateProcess。
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if process.try_wait().expect("查询根进程状态").is_some() {
                break;
            }
            assert!(Instant::now() < deadline, "Job 关闭后根进程仍未退出");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    const BREAKAWAY_MARKER_ENV: &str = "OMP_DESKTOP_JOB_BREAKAWAY_MARKER";

    // helper 通过进程环境传递标记路径，两个 helper 测试必须串行。
    static HELPER_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// 受管子进程模拟 omp：其共享 daemon 用 CREATE_BREAKAWAY_FROM_JOB 脱离会话 Job。
    #[test]
    fn breakaway_child_helper() {
        let Ok(marker) = env::var(BREAKAWAY_MARKER_ENV) else {
            return;
        };
        let mut child = Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB)
            .spawn()
            .expect("启动脱离 Job 的测试进程");
        fs::write(&marker, child.id().to_string()).expect("写入脱离进程 PID");
        std::thread::sleep(Duration::from_secs(10));
        child.kill().expect("清理脱离的测试进程");
        child.wait().expect("等待脱离的测试进程退出");
    }

    #[test]
    fn breakaway_child_survives_job_close() {
        let _guard = HELPER_ENV_LOCK.lock().expect("helper 环境锁");
        // omp 的共享 daemon 通过 CREATE_BREAKAWAY_FROM_JOB 请求脱离会话 Job；
        // 关闭一个会话不能连带终止其他会话仍在使用的 daemon。
        let marker = env::temp_dir().join(format!(
            "ompdesktop-job-breakaway-{}-{}.txt",
            std::process::id(),
            PROBE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = fs::remove_file(&marker);
        let exe = env::current_exe().expect("获取测试二进制路径");
        let exe = exe.to_string_lossy().replace('"', "\"\"");
        env::set_var(BREAKAWAY_MARKER_ENV, &marker);
        let (mut owner, job) = spawn_managed(&format!(
            "/C \"{}\" --exact session_process::tests::breakaway_child_helper --nocapture",
            exe
        ));
        env::remove_var(BREAKAWAY_MARKER_ENV);

        let start_deadline = deadline();
        let pid = loop {
            if let Ok(text) = fs::read_to_string(&marker) {
                break text.trim().parse::<u32>().expect("脱离进程 PID");
            }
            assert!(Instant::now() < start_deadline, "受管子进程未启动脱离进程");
            std::thread::sleep(Duration::from_millis(20));
        };
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | PROCESS_TERMINATE,
                0,
                pid,
            )
        };
        assert!(!raw.is_null(), "无法打开脱离进程");
        let detached = unsafe { OwnedHandle::from_raw_handle(raw) };

        drop(job);
        let exit_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if owner.try_wait().expect("查询 owner 状态").is_some() {
                break;
            }
            assert!(Instant::now() < exit_deadline, "Job 关闭后 owner 未退出");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            unsafe { WaitForSingleObject(detached.as_raw_handle() as HANDLE, 0) },
            WAIT_TIMEOUT,
            "允许脱离后，会话 Job 关闭仍杀死了共享 daemon 对应进程"
        );

        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(
                detached.as_raw_handle() as HANDLE,
                1,
            );
        }
        assert_eq!(
            unsafe { WaitForSingleObject(detached.as_raw_handle() as HANDLE, 5_000) },
            WAIT_OBJECT_0,
            "脱离的测试进程未退出"
        );
        let _ = fs::remove_file(marker);
    }

    fn deadline() -> Instant {
        Instant::now() + Duration::from_secs(5)
    }

    #[test]
    fn crash_owner_helper() {
        let Ok(marker) = env::var(CRASH_MARKER_ENV) else {
            return;
        };
        let (process, _job) = spawn_test_tree();
        fs::write(&marker, process.id().to_string()).expect("写入崩溃测试 PID");
        // 给父测试时间先打开 ping 的 process handle；随后绕过所有 Rust Drop。
        std::thread::sleep(Duration::from_millis(500));
        unsafe { ExitProcess(0) }
    }

    #[test]
    fn owner_process_crash_closes_job_and_kills_descendant() {
        let _guard = HELPER_ENV_LOCK.lock().expect("helper 环境锁");
        let marker = env::temp_dir().join(format!(
            "ompdesktop-job-crash-{}-{}.txt",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        ));
        let _ = fs::remove_file(&marker);
        let exe = env::current_exe().expect("获取测试二进制路径");
        let exe = exe.to_string_lossy().replace('"', "\"\"");
        let command = format!(
            "/C \"{}\" --exact session_process::tests::crash_owner_helper --nocapture",
            exe
        );
        env::set_var(CRASH_MARKER_ENV, &marker);
        let (mut owner, owner_job) = spawn_managed(&command);
        env::remove_var(CRASH_MARKER_ENV);

        let marker_deadline = Instant::now() + Duration::from_secs(5);
        let pid = loop {
            if let Ok(text) = fs::read_to_string(&marker) {
                break text.parse::<u32>().expect("崩溃测试 PID");
            }
            assert!(Instant::now() < marker_deadline, "崩溃测试未写入后代 PID");
            std::thread::sleep(Duration::from_millis(20));
        };
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        assert!(!raw.is_null(), "无法打开崩溃测试后代进程");
        let descendant = unsafe { OwnedHandle::from_raw_handle(raw) };

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if owner.try_wait().expect("查询 owner 状态").is_some() {
                break;
            }
            assert!(Instant::now() < deadline, "崩溃测试 owner 未退出");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            unsafe { WaitForSingleObject(descendant.as_raw_handle() as HANDLE, 5_000) },
            WAIT_OBJECT_0,
            "owner 异常退出后 Job 后代仍存活"
        );
        drop(descendant);
        drop(owner_job);
        let _ = fs::remove_file(marker);
    }
}
