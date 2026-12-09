//! 会话级系统提示词注入的承载文件（`--append-system-prompt`）。
//!
//! # 为什么注入不走命令行原文
//!
//! 2026-10-29 事故：某会话启动 0.5 秒退 code 1、stderr 只有 cmd 自带的
//! 「命令行太长。」——omp 进程实际起来了（有 pid），是 **cmd.exe 拒绝执行**：
//! 机器上没有 bun.exe 时启动走 `cmd /C omp` 回落路径（`build_cmd_fallback`），
//! cmd 的单条命令行上限约 8191 字符，而 `--append-system-prompt` 里的人格 /
//! 会话记忆注入没有任何长度限制，把这个会话的总长推过了上限。同机其他会话
//! 注入短所以照常能起——故障只盯上注入长的会话，且每次重试都同样超长、
//! 同样必败。
//!
//! omp 对这个参数是「文本或文件」解析（dist/cli.js 的 `tB`/`QF`，
//! 18.9.0–18.13.3 全系实测一致）：
//!
//! ```text
//! async function tB(e, t) {
//!   if (!e) return e;
//!   else if (e.includes('\n')) return e;        // 含换行 → 当文本
//!   try { return await Bun.file(e).text(); }    // 否则先当文件路径读内容
//!   catch { return e; }                         // 读不到 → 静默当文本
//! }
//! ```
//!
//! 所以注入一律落盘、命令行只传绝对路径：8191 上限消失，人格/记忆想多长
//! 都行。失效模式也安全——老版本 omp 没有这段逻辑时只会把路径当文本注入
//! （人格不生效，但会话起得来），不会比现在更糟。
//!
//! # 文件组织
//!
//! 与审批 overlay 同构：每会话一个文件（`<app_data>/session-injects/<tab>.txt`），
//! 按 tab_id 的文件名规则、原子写、退出清理、启动清遗留全部照抄
//! `approval_overlay`。**调用方必须持有 `approval_overlay::lock_handle(tab_id)`**：
//! 写文件与 spawn 之间若被「停止会话」插进来删掉文件，omp 启动时读到的就是
//! 一个空路径或陈旧内容（与 overlay 的 `Config overlay not found` 同型事故）。
use std::path::PathBuf;

use tauri::Manager;

use crate::file_storage::atomic_write;

/// 注入文件目录：`app_data_dir()/session-injects`。
fn inject_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("session-injects"))
        .map_err(|error| format!("无法定位应用数据目录：{error}"))
}

/// 启动时清掉上次进程遗留的注入文件（会话进程随本进程退出而终止，
/// 不存在还有活着的会话在读它们；同 `approval_overlay::initialize` 的预置思路）。
pub fn initialize(app: &tauri::AppHandle) {
    let Ok(dir) = inject_dir(app) else {
        log::warn!("无法定位应用数据目录：会话注入文件不可用");
        return;
    };
    if let Err(error) = std::fs::create_dir_all(&dir) {
        log::warn!("创建会话注入目录失败：{error}");
        return;
    }
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut removed = 0u32;
    for entry in entries.flatten() {
        // 一并清 `.tmp`：atomic_write 落盘到 rename 之间崩掉会留下临时文件
        // （名如 `.wb-x.txt.<pid>.<nonce>.tmp`），扩展名不是 txt，每启一次堆一层。
        if is_stale_entry(entry.path().extension().and_then(|ext| ext.to_str()))
            && std::fs::remove_file(entry.path()).is_ok()
        {
            removed += 1;
        }
    }
    if removed > 0 {
        log::info!("清理遗留的会话注入文件 {removed} 个");
    }
}

/// 启动清遗留时判定某目录项是否是上次进程留下的注入文件（或它的原子写临时文件）。
fn is_stale_entry(ext: Option<&str>) -> bool {
    matches!(ext, Some("txt" | "tmp"))
}

/// 某会话注入文件的文件名（`<safe_tab_id>.txt`）。
///
/// tab_id 规则与审批 overlay 共用（`safe_tab_id`）：两处漂移会让同一 tab 的
/// overlay 与注入文件对不上，清理时漏一半。
fn inject_file_name(tab_id: &str) -> String {
    format!("{}.txt", crate::approval_overlay::safe_tab_id(tab_id))
}

/// 写入某会话的注入文件，返回文件路径（调用方负责随后拼进 `--append-system-prompt`）。
///
/// **前提：调用方已持有 `approval_overlay::lock_handle(tab_id)` 的写入锁**
/// （与 `approval_overlay::write` 同一把锁、同一临界区：启动路径的
/// 「写文件 → spawn → 注册表 insert」整段都要在锁内，理由见该函数文档）。
/// 本函数不自己取锁——内部再取同一把 `std::sync::Mutex` 就是自死锁。
pub(crate) fn write(app: &tauri::AppHandle, tab_id: &str, text: &str) -> Result<PathBuf, String> {
    let path = inject_path(app, tab_id)?;
    atomic_write(&path, text.as_bytes())?;
    Ok(path)
}

/// 删除某会话的注入文件；不存在视作成功（退出与停止两条路径都会走到）。
pub(crate) fn remove(app: &tauri::AppHandle, tab_id: &str) {
    let Ok(dir) = inject_dir(app) else {
        return;
    };
    let path = dir.join(format!(
        "{}.txt",
        crate::approval_overlay::safe_tab_id(tab_id)
    ));
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => log::warn!("清理会话注入文件失败 {}: {error}", path.display()),
    }
}

fn inject_path(app: &tauri::AppHandle, tab_id: &str) -> Result<PathBuf, String> {
    let dir = inject_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建会话注入目录失败：{error}"))?;
    Ok(dir.join(inject_file_name(tab_id)))
}

#[cfg(all(test, windows))]
mod tests {
    use super::{inject_file_name, is_stale_entry};

    /// 注入文件名必须与审批 overlay 共用同一套 tab_id 规则：这里用 `..` 与
    /// 保留设备名各打一枪，规则漂移会直接体现在文件名上。
    #[test]
    fn inject_file_name_sanitizes_tab_id() {
        assert_eq!(
            inject_file_name("wb-1793268915438-r9dbiq"),
            "wb-1793268915438-r9dbiq.txt"
        );
        // 路径穿越字符全换成 `_`（`.`, `/`, `\` 都在内）
        assert_eq!(inject_file_name("../../etc/passwd"), "______etc_passwd.txt");
        // Windows 保留设备名加 `_` 前缀（否则写入失败在无关的错误上）
        assert_eq!(inject_file_name("CON"), "_CON.txt");
    }

    /// 启动清遗留只认 `.txt` 与 `.tmp`：目录里可能有别的东西（比如用户自己
    /// 放的说明文件），多删一个都是事故。
    #[test]
    fn stale_entry_only_matches_txt_and_tmp() {
        assert!(is_stale_entry(Some("txt")));
        assert!(is_stale_entry(Some("tmp")));
        assert!(!is_stale_entry(Some("yml"))); // 那是 overlay 的地盘
        assert!(!is_stale_entry(Some("md")));
        assert!(!is_stale_entry(None));
    }
}
