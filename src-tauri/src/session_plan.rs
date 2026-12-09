//! 计划文件的落盘与回读。
//!
//! 为什么需要：桌面端的「智能计划」把计划当成一条普通助手消息渲染与判定
//! （`findPendingPlanId` 读消息流内容），而 omp 的上下文压缩会改写消息流——
//! 长会话被压缩后计划正文消失，待确认卡片、批注、恢复会话后的续做依据全部丢失。
//! 引擎自带的 plan mode 用 `local://<slug>-plan.md` 解决这件事，但它没有接到
//! RPC 命令表上（见 `docs/10-zcode-agent-notes.md` 的同批取证），所以只能由
//! 桌面端自己落盘。
//!
//! 落点选 app_data 而不是会话工作区：工作区是用户的代码仓库，往里写应用私有文件
//! 需要 `.gitignore` 配合，否则污染提交历史；而计划的生命周期跟会话绑定，会话删了
//! 计划也就没用了，放应用数据目录更符合归属。
//!
//! 文件名用 sessionId：一个会话一份计划（最新那份覆盖旧值——计划被修订后旧版本
//! 已经没有价值，保留多份只会让「恢复时注入哪一份」变成伪问题）。

use std::path::{Path, PathBuf};

use tauri::Manager;

use crate::file_storage::atomic_write;

/// 计划目录：`app_data_dir()/plans`。
fn plans_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("plans"))
        .map_err(|error| format!("无法定位应用数据目录：{error}"))
}

/// sessionId 只用于拼文件名：非 `[A-Za-z0-9_-]` 一律换成 `_`。
///
/// 与 `approval_overlay::safe_tab_id` 同一套理由（防目录穿越、防 Windows 保留
/// 设备名），但这里不接受空串：空 id 会拼成 `.md`（隐藏文件），调用方拿不到
/// 稳定句柄，不如早失败。
fn safe_session_id(session_id: &str) -> Result<String, String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err("会话 id 为空，无法定位计划文件".to_string());
    }
    let sanitized: String = trimmed
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    // Windows 保留设备名（CON/NUL/COM1…）作文件名会写入失败，加前缀绕开
    let stem = sanitized.split('.').next().unwrap_or(&sanitized);
    let reserved = matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
    ) || {
        let upper = stem.to_ascii_uppercase();
        (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.len() == 4
            && upper.as_bytes()[3].is_ascii_digit()
    };
    Ok(if reserved {
        format!("_{sanitized}")
    } else {
        sanitized
    })
}

fn plan_path(app: &tauri::AppHandle, session_id: &str) -> Result<PathBuf, String> {
    let dir = plans_dir(app)?;
    let name = safe_session_id(session_id)?;
    Ok(dir.join(format!("{name}.md")))
}

/// 写入某会话的计划正文（整份覆盖）。
///
/// 内容为空视作删除：计划被用户「调整」后模型可能给出空回复，把空文件留在盘上
/// 会让下次恢复注入一段空计划，比没有更糟。
#[tauri::command]
pub async fn save_session_plan(
    app: tauri::AppHandle,
    session_id: String,
    content: String,
) -> Result<(), String> {
    let path = plan_path(&app, &session_id)?;
    let remove = content.trim().is_empty();
    blocking(move || {
        if remove {
            remove_plan_file(&path)
        } else {
            write_plan_file(&path, &content)
        }
    })
    .await
}

/// 读回某会话的计划正文；不存在返回空串（不是错误——绝大多数会话没有计划）。
#[tauri::command]
pub async fn load_session_plan(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<String, String> {
    let path = plan_path(&app, &session_id)?;
    blocking(move || match std::fs::read_to_string(&path) {
        Ok(content) => Ok(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("读取计划文件失败：{error}")),
    })
    .await
}

/// 删除某会话的计划；不存在视作成功。
#[tauri::command]
pub async fn remove_session_plan(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    let path = plan_path(&app, &session_id)?;
    blocking(move || remove_plan_file(&path)).await
}

/// 这些命令都是一次小文件读写，但仍是阻塞系统调用：放到阻塞池里跑，
/// 不占 Tauri 的异步运行时线程（与 `sessions.rs` / `approval_overlay.rs` 同一口径）。
async fn blocking<T, F>(job: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|error| format!("计划文件任务失败：{error}"))?
}

fn write_plan_file(path: &Path, content: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|error| format!("创建计划目录失败：{error}"))?;
    }
    atomic_write(path, content.as_bytes())
}

fn remove_plan_file(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("删除计划文件失败：{error}")),
    }
}

/// 该路径是否是本模块管理的计划文件（测试与运维排查用）。
#[cfg(test)]
fn is_plan_file(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()) == Some("md")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_id_is_sanitized_against_traversal() {
        assert_eq!(safe_session_id("abc-123_x").unwrap(), "abc-123_x");
        assert_eq!(
            safe_session_id("../../etc/passwd").unwrap(),
            "______etc_passwd"
        );
        assert_eq!(safe_session_id("a:b/c\\d").unwrap(), "a_b_c_d");
    }

    #[test]
    fn empty_session_id_is_rejected() {
        assert!(safe_session_id("").is_err());
        assert!(safe_session_id("   ").is_err());
    }

    #[test]
    fn windows_reserved_names_get_prefixed() {
        assert_eq!(safe_session_id("CON").unwrap(), "_CON");
        assert_eq!(safe_session_id("com1").unwrap(), "_com1");
        // 长度 5 的不是设备名（COM10 合法）
        assert_eq!(safe_session_id("comp1").unwrap(), "comp1");
    }

    #[test]
    fn plan_file_uses_md_extension() {
        assert!(is_plan_file(Path::new("x/abc.md")));
        assert!(!is_plan_file(Path::new("x/abc.yml")));
    }

    /// 落盘 / 覆盖 / 删除三条路径（`save_session_plan` 的空内容删除分支靠它们）。
    #[test]
    fn plan_file_round_trip_and_remove_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-plan-{}", std::process::id()));
        let path = dir.join("session.md");
        // 目录不存在时自己建（save_session_plan 不再单独 create_dir_all）
        write_plan_file(&path, "## 实施计划\n1. 加表").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "## 实施计划\n1. 加表"
        );
        // 整份覆盖，不追加
        write_plan_file(&path, "## 实施计划\n2. 改接口").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "## 实施计划\n2. 改接口"
        );
        // 删两次都算成功（第二次走 NotFound 分支）
        remove_plan_file(&path).unwrap();
        remove_plan_file(&path).unwrap();
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
