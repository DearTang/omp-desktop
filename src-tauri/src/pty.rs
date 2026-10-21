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
}

#[derive(Default)]
pub struct PtyRegistry(pub Mutex<HashMap<String, PtySession>>);

const DEFAULT_COLUMNS: u16 = 120;
const DEFAULT_ROWS: u16 = 32;

/// pty_start 的「查重 → openpty → spawn → 注册」必须整体串行：
/// 并发启动同一 tabId 时，两个调用都能通过查重，先启动的 shell 会被后一个顶掉而无人回收。
static PTY_START_LOCK: Mutex<()> = Mutex::new(());

/// spawn 之后的任何早退都必须终止子进程：Rust 的 Child 不带 kill-on-drop，
/// 直接 drop 会留下一个没人管的 shell 进程。
struct KillOnDrop(Option<Box<dyn portable_pty::Child + Send + Sync>>);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if let Some(child) = self.0.as_mut() {
            let _ = child.kill();
        }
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
    let _start_guard = PTY_START_LOCK.lock().unwrap_or_else(|err| err.into_inner());
    {
        let sessions = registry.inner().0.lock().unwrap();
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
        cwd.as_deref().map(str::trim).filter(|v| !v.is_empty()).unwrap_or("-")
    );

    let mut command = CommandBuilder::new(&shell);
    for arg in shell_args(&shell) {
        command.arg(arg);
    }
    if let Some(dir) = cwd.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        if Path::new(dir).is_dir() {
            command.cwd(dir);
        }
    }

    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| {
            log::error!("启动 shell 失败 tab={tab_id} shell={shell}: {e}");
            format!("启动 shell 失败：{e}")
        })?;
    drop(pair.slave);
    // 取读写端的任何一步失败都会走 ? 早退，先挂上 kill-on-drop 兜住子进程
    let mut guard = KillOnDrop(Some(child));

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| {
            log::error!("读取终端失败 tab={tab_id}: {e}");
            format!("读取终端失败：{e}")
        })?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| {
            log::error!("写入终端失败 tab={tab_id}: {e}");
            format!("写入终端失败：{e}")
        })?;

    let master: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>> = Arc::new(Mutex::new(pair.master));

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
    registry.inner().0.lock().unwrap().insert(
        tab_id.clone(),
        PtySession {
            master,
            writer: Arc::new(Mutex::new(writer)),
            child: Arc::clone(&watch_child),
        },
    );

    let exit_app = app.clone();
    let exit_tab = tab_id;
    let watcher_child = Arc::clone(&watch_child);
    thread::spawn(move || loop {
        let exited = {
            let mut guard = watcher_child.lock().unwrap();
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
        let sessions = registry.inner().0.lock().unwrap();
        let session = sessions
            .get(&tab_id)
            .ok_or_else(|| format!("标签 {tab_id} 没有运行中的终端"))?;
        Arc::clone(&session.writer)
    };
    let mut writer = writer.lock().unwrap();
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
        let sessions = registry.inner().0.lock().unwrap();
        let session = sessions
            .get(&tab_id)
            .ok_or_else(|| format!("标签 {tab_id} 没有运行中的终端"))?;
        Arc::clone(&session.master)
    };
    let resized = master.lock().unwrap().resize(PtySize {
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
pub fn pty_stop(registry: State<PtyRegistry>, tab_id: String) -> Result<(), String> {
    log::info!("终端主动停止 tab={tab_id}");
    let session = registry.inner().0.lock().unwrap().remove(&tab_id);
    if let Some(session) = session {
        let _ = session.child.lock().unwrap().kill();
    }
    Ok(())
}

/// 应用退出时清掉所有 PTY 会话（见 lib.rs 的 RunEvent::Exit）。
/// 终端里跑着的是交互式 shell，父进程退出不会带走它，必须显式杀。
pub fn kill_all(app: &AppHandle) {
    let registry = app.state::<PtyRegistry>();
    let drained: Vec<(String, PtySession)> = {
        let mut guard = registry.inner().0.lock().unwrap();
        guard.drain().collect()
    };
    if !drained.is_empty() {
        log::info!("退出清场：停止 {} 个终端会话", drained.len());
    }
    for (_, session) in drained {
        let _ = session.child.lock().unwrap().kill();
    }
}
