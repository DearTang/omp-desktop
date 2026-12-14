//! 本地终端：portable-pty 驱动的真 PTY，输出以 base64 转发到前端 xterm。
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::lock_util::lock;
use crate::session_process::SessionJob;

#[derive(Serialize, Clone)]
pub struct PtyOutputEvent {
    #[serde(rename = "tabId")]
    pub tab_id: String,
    /// base64 编码的原始输出字节（避免跨 chunk 的 UTF-8 截断）
    pub data: String,
}

#[derive(Serialize, Clone)]
pub struct PtyExitEvent {
    #[serde(rename = "tabId")]
    pub tab_id: String,
}

pub struct PtySession {
    /// MasterPty 仅 Send 非 Sync，用 Mutex 使 PtySession 可安全跨线程共享。
    /// master / writer 外面再包一层 Arc：调用方可以先把 Arc 克隆出来再放掉注册表锁，
    /// 避免在管道写（可能阻塞）期间占着全局锁，让别的终端命令全部排队。
    pub master: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>>,
    pub writer: Arc<Mutex<Box<dyn Write + Send>>>,
    pub child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    /// 终端整棵进程树的 Job 归属。
    ///
    /// portable-pty 的 `kill()` 只对 shell 本身 `TerminateProcess`：用户在终端里
    /// 起的 dev server / 构建 watch 是它的后代，关标签或退出应用都不会被带走，
    /// 端口与 CPU 照占。挂进 Job 后 `terminate()` 连根终止，退出时句柄关闭也一并回收。
    ///
    /// `None` = 建 Job 或挂入失败（例如宿主本身已被某个 Job 收编，Windows 不允许
    /// 跨 Job 嵌套）——此时终端照常可用，只是退回「只杀 shell」的旧行为。
    pub job: Option<SessionJob>,
}

#[derive(Default)]
pub struct PtyRegistry(pub Mutex<HashMap<String, PtySession>>);

const DEFAULT_COLUMNS: u16 = 120;
const DEFAULT_ROWS: u16 = 32;

/// pty_start 的「查重 → openpty → spawn → 注册」必须整体串行：
/// 并发启动同一 tabId 时，两个调用都能通过查重，先启动的 shell 会被后一个顶掉而无人回收。
static PTY_START_LOCK: Mutex<()> = Mutex::new(());

/// spawn 之后的任何早退都必须终止子进程：Rust 的 Child 不带 kill-on-drop，
/// 直接 drop 会留下一个没人管的 shell 进程。守卫里同时带上 Job，让早退也走
/// 整树终止（Job 兜住 shell 的后代，KillOnDrop 只杀 shell 本身）。
struct KillOnDrop(
    Option<Box<dyn portable_pty::Child + Send + Sync>>,
    Option<SessionJob>,
);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if let Some(job) = &self.1 {
            let _ = job.terminate();
        }
        if let Some(child) = self.0.as_mut() {
            let _ = child.kill();
        }
    }
}

/// 把终端的 shell 挂进专属 Job，返回 None 表示没能挂上（终端照常可用）。
///
/// 失败不阻断启动：宿主本身若已被某个 Job 收编，Windows 拒绝跨 Job 挂入，
/// 这时只能保留旧的「只杀 shell」语义——让终端起不来是更糟的失败模式。
#[cfg(target_os = "windows")]
fn attach_job(child: &(dyn portable_pty::Child + Send + Sync)) -> Option<SessionJob> {
    let job = match SessionJob::new() {
        Ok(job) => job,
        Err(error) => {
            log::warn!("终端 Job 创建失败，退回只终止 shell：{error}");
            return None;
        }
    };
    let Some(handle) = child.as_raw_handle() else {
        log::warn!("终端 shell 未暴露进程句柄，退回只终止 shell");
        return None;
    };
    match job.attach_handle(handle) {
        Ok(()) => Some(job),
        Err(error) => {
            log::warn!("终端挂入 Job 失败，退回只终止 shell：{error}");
            None
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn attach_job(_child: &(dyn portable_pty::Child + Send + Sync)) -> Option<SessionJob> {
    None
}

/// 终止一个终端会话：先整树终止（Job），再兜底杀 shell，并等待整棵树退出。
fn terminate_session(session: &PtySession) -> bool {
    terminate_session_before(session, std::time::Instant::now() + Duration::from_secs(5))
}

fn terminate_session_before(session: &PtySession, deadline: std::time::Instant) -> bool {
    if let Some(job) = &session.job {
        if let Err(error) = job.terminate() {
            log::debug!("终止终端 Job 失败（进程可能已退出）：{error}");
        }
    }
    let _ = lock(&session.child).kill();
    loop {
        let exited = lock(&session.child)
            .try_wait()
            .map(|status| status.is_some())
            .unwrap_or(true);
        let job_empty = match &session.job {
            Some(job) => match job.active_processes() {
                Ok(active) => active == 0,
                Err(error) => {
                    log::debug!("查询终端 Job 活动进程失败：{error}");
                    true
                }
            },
            None => true,
        };
        if exited && job_empty {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            log::warn!("等待终端整树退出超时，停止命令不再阻塞");
            return false;
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn default_shell() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "powershell.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "/bin/bash"
    }
}

fn shell_args(shell: &str) -> Vec<String> {
    #[cfg(target_os = "windows")]
    {
        if shell.to_lowercase().contains("powershell") || shell.to_lowercase().contains("pwsh") {
            vec!["-NoLogo".to_string()]
        } else {
            Vec::new()
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = shell;
        Vec::new()
    }
}

/// 终端启动含 openpty、shell spawn（冷启动 powershell 数百 ms）与全局启动锁的
/// 串行等待：async + spawn_blocking，避免并发开多个终端时把主线程卡在锁上。
/// registry 经 app.state 取（State 参数带借用周期，进不了 'static 闭包）。
fn pty_start_impl(
    app: &AppHandle,
    tab_id: String,
    cwd: Option<String>,
    shell_path: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<(), String> {
    let registry = app.state::<PtyRegistry>();
    // 整段串行化：查重与注册之间不能有第二个调用插进来
    let _start_guard = lock(&PTY_START_LOCK);
    {
        let sessions = lock(&registry.inner().0);
        if sessions.contains_key(&tab_id) {
            return Err(format!("标签 {tab_id} 已有运行中的终端"));
        }
    }

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.unwrap_or(DEFAULT_ROWS),
            cols: cols.unwrap_or(DEFAULT_COLUMNS),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| {
            log::error!("创建 PTY 失败 tab={tab_id}: {e}");
            crate::telemetry::record_internal_error_here!(
                crate::telemetry::ErrorCode::Unclassified,
                crate::telemetry::ErrorScope::App,
                crate::telemetry::ErrorStage::Runtime,
                Some("pty_open"),
                Some("process"),
                Some(true)
            );
            format!("创建 PTY 失败：{e}")
        })?;

    let shell = shell_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| default_shell().to_string());
    log::info!(
        "终端启动 tab={tab_id} shell={shell} cwd={}",
        cwd.as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or("-")
    );

    let mut command = CommandBuilder::new(&shell);
    for arg in shell_args(&shell) {
        command.arg(arg);
    }
    if let Some(dir) = cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if Path::new(dir).is_dir() {
            command.cwd(dir);
        }
    }

    let child = pair.slave.spawn_command(command).map_err(|e| {
        log::error!("启动 shell 失败 tab={tab_id} shell={shell}: {e}");
        crate::telemetry::record_internal_error_here!(
            crate::telemetry::ErrorCode::Unclassified,
            crate::telemetry::ErrorScope::App,
            crate::telemetry::ErrorStage::Runtime,
            Some("pty_spawn_shell"),
            Some("process"),
            Some(true)
        );
        format!("启动 shell 失败：{e}")
    })?;
    drop(pair.slave);
    // 越早挂 Job 越好：挂上之前 shell 已经能派生后代（例如 profile 里的启动命令），
    // 那部分若漏挂在 Job 外，退出时就收不回来了。
    let job = attach_job(child.as_ref());
    // 取读写端的任何一步失败都会走 ? 早退，先挂上 kill-on-drop 兜住子进程
    let mut guard = KillOnDrop(Some(child), job);

    let reader = pair.master.try_clone_reader().map_err(|e| {
        log::error!("读取终端失败 tab={tab_id}: {e}");
        crate::telemetry::record_internal_error_here!(
            crate::telemetry::ErrorCode::Unclassified,
            crate::telemetry::ErrorScope::App,
            crate::telemetry::ErrorStage::Runtime,
            Some("pty_reader"),
            Some("io"),
            Some(false)
        );
        format!("读取终端失败：{e}")
    })?;
    let writer = pair.master.take_writer().map_err(|e| {
        log::error!("写入终端失败 tab={tab_id}: {e}");
        crate::telemetry::record_internal_error_here!(
            crate::telemetry::ErrorCode::Unclassified,
            crate::telemetry::ErrorScope::App,
            crate::telemetry::ErrorStage::Runtime,
            Some("pty_writer"),
            Some("io"),
            Some(false)
        );
        format!("写入终端失败：{e}")
    })?;

    let master: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>> =
        Arc::new(Mutex::new(pair.master));

    // 读线程只负责把输出搬完；退出事件由 watcher 线程发（见下），避免同一次退出前端收到两条
    let output_app = app.clone();
    let output_tab = tab_id.clone();
    thread::spawn(move || {
        let mut reader = reader;
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    // 只投递给主窗口：终端输出是高频分片，广播会让另外几个小窗白白反序列化
                    let _ = output_app.emit_to(
                        "main",
                        "pty-output",
                        PtyOutputEvent {
                            tab_id: output_tab.clone(),
                            data: BASE64.encode(&chunk[..n]),
                        },
                    );
                }
            }
        }
    });

    let watch_child = Arc::new(Mutex::new(guard.0.take().expect("子进程已 spawn")));

    // 先注册进表，再启动 watcher。watcher 的第一次 try_wait 就在线程入口执行
    // （没有先 sleep），若这段时间里 shell 已经退出，它那次 remove 会扑空，
    // 紧接着的 insert 就把一个已死的会话永久留在注册表里——正是本次要修的泄漏。
    lock(&registry.inner().0).insert(
        tab_id.clone(),
        PtySession {
            master,
            writer: Arc::new(Mutex::new(writer)),
            child: Arc::clone(&watch_child),
            // 守卫里的 Job 交接给会话：从此刻起由注册表负责整树终止
            job: guard.1.take(),
        },
    );

    let exit_app = app.clone();
    let exit_tab = tab_id;
    let watcher_child = Arc::clone(&watch_child);
    thread::spawn(move || loop {
        let exited = {
            let mut guard = lock(&watcher_child);
            // 运行中时 try_wait 返回 Ok(None)：必须拿到 Some 才算退出，
            // is_ok() 判断会在终端启动后立刻误报 pty-exit
            guard.try_wait().ok().flatten().is_some()
        };
        if exited {
            log::info!("终端退出 tab={exit_tab}");
            // shell 自然退出时也要把会话摘出注册表：否则 ConPTY 句柄与 PtySession
            // 会一直堆到进程退出，而且这个 tabId 再也起不来新终端。
            if let Some(registry) = exit_app.try_state::<PtyRegistry>() {
                if let Ok(mut sessions) = registry.inner().0.lock() {
                    sessions.remove(&exit_tab);
                }
            }
            let _ = exit_app.emit("pty-exit", PtyExitEvent { tab_id: exit_tab });
            break;
        }
        thread::sleep(Duration::from_millis(250));
    });

    Ok(())
}

#[tauri::command]
pub async fn pty_start(
    app: AppHandle,
    tab_id: String,
    cwd: Option<String>,
    shell_path: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        pty_start_impl(&app, tab_id, cwd, shell_path, cols, rows)
    })
    .await
    .map_err(|e| format!("终端启动任务失败：{e}"))?
}

/// 管道写在 shell 不消费输入（缓冲满）时会长时间阻塞：spawn_blocking，
/// 别让大段粘贴把主线程冻住。锁的语义不变（先拿 Arc 再放注册表锁）。
fn pty_input_impl(app: &AppHandle, tab_id: String, data: String) -> Result<(), String> {
    let registry = app.state::<PtyRegistry>();
    // 先把 Arc 克隆出来再放锁：管道写会阻塞，占着注册表锁会让所有终端命令排队
    let writer = {
        let sessions = lock(&registry.inner().0);
        let session = sessions
            .get(&tab_id)
            .ok_or_else(|| format!("标签 {tab_id} 没有运行中的终端"))?;
        Arc::clone(&session.writer)
    };
    let mut writer = lock(&writer);
    writer
        .write_all(data.as_bytes())
        .and_then(|_| writer.flush())
        .map_err(|e| {
            log::warn!("写入终端失败 tab={tab_id}: {e}");
            format!("写入终端失败：{e}")
        })
}

#[tauri::command]
pub async fn pty_input(app: AppHandle, tab_id: String, data: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || pty_input_impl(&app, tab_id, data))
        .await
        .map_err(|e| format!("终端写入任务失败：{e}"))?
}

#[tauri::command]
pub fn pty_resize(
    registry: State<PtyRegistry>,
    tab_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    // 同 pty_input：先拿 Arc，再放注册表锁
    let master = {
        let sessions = lock(&registry.inner().0);
        let session = sessions
            .get(&tab_id)
            .ok_or_else(|| format!("标签 {tab_id} 没有运行中的终端"))?;
        Arc::clone(&session.master)
    };
    let resized = lock(&master).resize(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    });
    resized.map_err(|e| {
        log::warn!("调整终端尺寸失败 tab={tab_id} {cols}x{rows}: {e}");
        format!("调整终端尺寸失败：{e}")
    })
}

#[tauri::command]
pub async fn pty_stop(app: AppHandle, tab_id: String) -> Result<(), String> {
    log::info!("终端主动停止 tab={tab_id}");
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<PtyRegistry>();
        let session = lock(&registry.inner().0).remove(&tab_id);
        if let Some(session) = session {
            terminate_session(&session);
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("终端停止任务异常：{error}"))?
}

/// 应用退出时清掉所有 PTY 会话（见 lib.rs 的 RunEvent::Exit）。
/// 终端里跑着的是交互式 shell，父进程退出不会带走它，必须显式杀；
/// 用户在终端里起的任务（dev server / watch）是 shell 的后代，靠 Job 一并终止。
pub fn kill_all(app: &AppHandle) {
    let registry = app.state::<PtyRegistry>();
    let drained: Vec<(String, PtySession)> = {
        let mut guard = lock(&registry.inner().0);
        guard.drain().collect()
    };
    if !drained.is_empty() {
        log::info!("退出清场：停止 {} 个终端会话", drained.len());
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    for (_, session) in &drained {
        let _ = lock(&session.child).kill();
        if let Some(job) = &session.job {
            let _ = job.terminate();
        }
    }
    for (_, session) in drained {
        terminate_session_before(&session, deadline);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// 起一个不依赖终端输入的执行体，返回 (会话, Job)。
    ///
    /// 不在测试里往 PTY 写命令：ConPTY 会先发 `ESC[6n` 光标查询并等应答，
    /// 没有真实终端模拟器时输入不生效。这里让 shell 自己带着命令启动，
    /// 测的是「shell 与其后代是否在同一个 Job 里」这一件事。
    fn spawn_session(command_line: &str) -> PtySession {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("创建测试 PTY");
        let mut builder = CommandBuilder::new("cmd.exe");
        builder.args(["/C", command_line]);
        let child = pair.slave.spawn_command(builder).expect("启动测试 shell");
        let job = attach_job(child.as_ref()).expect("测试环境应能挂入 Job");
        // 读端必须存在：ConPTY 在没有任何读端时输出会积压在管道里
        let mut reader = pair.master.try_clone_reader().expect("取读取端");
        thread::spawn(move || {
            let mut sink = [0u8; 4096];
            while matches!(reader.read(&mut sink), Ok(n) if n > 0) {}
        });
        let writer = pair.master.take_writer().expect("取写入端");
        PtySession {
            master: Arc::new(Mutex::new(pair.master)),
            writer: Arc::new(Mutex::new(writer)),
            child: Arc::new(Mutex::new(child)),
            job: Some(job),
        }
    }

    /// 终端进程必须进入 Job：`kill()` 只杀 shell，终端里跑的 dev server 是它的
    /// 后代，不归 Job 管就会在关标签/退出应用后继续占端口。
    #[test]
    fn shell_is_placed_in_its_own_job() {
        let session = spawn_session("ping -n 30 127.0.0.1 >NUL");
        let job = session.job.as_ref().expect("会话应持有 Job");
        assert_eq!(
            job.active_processes().expect("查询 Job 进程数"),
            1,
            "挂入后 Job 内应恰好有 shell 一个进程"
        );
        terminate_session(&session);
    }

    /// `terminate_session` 必须把 Job 清空：残留的作业进程意味着关标签后
    /// 后台任务还在跑。
    #[test]
    fn terminate_session_reports_job_empty() {
        let session = spawn_session("ping -n 30 127.0.0.1 >NUL");
        assert!(terminate_session(&session));
        assert_eq!(
            session
                .job
                .as_ref()
                .and_then(|job| job.active_processes().ok()),
            Some(0)
        );
    }
}
