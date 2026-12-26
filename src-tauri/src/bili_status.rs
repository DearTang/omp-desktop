//! billion-context（bili）会话压缩状态读取：供上下文容量面板的「上下文压缩」小节展示。
//!
//! bili 是 omp 插件：全局启停记在 `~/.omp/plugins/omp-plugins.lock.json`（缺省启用）；
//! inline 模式下插件在 omp 子进程内起 127.0.0.1 临时端口（控制 API，端口不落盘），
//! 用会话根进程 pid 查监听表定位。控制 API 是 bili 私有协议（`/__bili/...`），
//! 字段宽松解析，任何一步失败返回 None，前端据此整段隐藏。
//!
//! shortcut: 依赖 bili 0.1.219 的私有接口与 Windows GetExtendedTcpTable；
//! bili 改字段或加认证时升级本模块的解析/探测。

use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

const PLUGIN_NAME: &str = "billion-context";
const HTTP_TIMEOUT: Duration = Duration::from_millis(800);
const MAX_BODY_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BiliSessionStatus {
    pub installed: bool,
    pub enabled: bool,
    pub version: String,
    pub blocks: u32,
    pub net_saved: Option<i64>,
    pub fold_count: Option<u32>,
    pub cache_hit_pct: Option<u32>,
    pub context_tokens: u64,
    pub context_limit: u64,
    pub web_url: Option<String>,
}

/// 读取当前 tab 对应会话的 bili 压缩账本。
///
/// 前置条件（任一不满足返回 None）：插件已安装且全局启用；会话根进程在线；
/// 该进程在 127.0.0.1 有 bili 的监听端口；控制 API 返回有效快照。
#[tauri::command]
pub async fn read_bili_status(
    registry: tauri::State<'_, crate::agent::AgentRegistry>,
    tab_id: String,
    session_id: String,
) -> Result<Option<BiliSessionStatus>, String> {
    let Some(plugins_dir) = crate::plugins::plugins_dir() else {
        return Ok(None);
    };
    let state = plugin_state(&plugins_dir);
    if !state.installed || !state.enabled {
        return Ok(None);
    }
    let session_id = session_id.trim();
    if session_id.is_empty() || session_id.len() > 200 {
        return Ok(None);
    }
    let Some(pid) = registry
        .inner()
        .session_pids()
        .into_iter()
        .find(|(tab, _)| tab == &tab_id)
        .map(|(_, pid)| pid)
    else {
        return Ok(None);
    };
    let ports = loopback_listening_ports(pid);
    if ports.is_empty() {
        return Ok(None);
    }
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .timeout(HTTP_TIMEOUT)
        .build()
    else {
        return Ok(None);
    };
    Ok(read_snapshot(&client, &ports, session_id).await)
}

async fn read_snapshot(
    client: &reqwest::Client,
    ports: &[u16],
    session_id: &str,
) -> Option<BiliSessionStatus> {
    for &port in ports {
        let base = format!("http://127.0.0.1:{port}");
        let Some(meta) = get_json(client, &format!("{base}/__bili/status")).await else {
            continue;
        };
        let Some(version) = meta
            .get("version")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let plugin_url = format!(
            "{base}/__bili/plugin/status?conversationId={}",
            encode_query(session_id)
        );
        let Some(plugin) = get_json(client, &plugin_url).await else {
            continue;
        };
        if plugin.get("ok").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        if let Some(conversation) = plugin.get("conversationId").and_then(Value::as_str) {
            if conversation != session_id {
                continue;
            }
        }
        let Some(blocks) = active_block_count(&plugin) else {
            continue;
        };
        let sessions_url = format!("{base}/__bili/sessions?page=1&pageSize=200&state=live");
        let metrics = get_json(client, &sessions_url)
            .await
            .and_then(|body| parse_session_metrics(&body, session_id));
        return Some(BiliSessionStatus {
            installed: true,
            enabled: true,
            version: version.to_string(),
            blocks,
            net_saved: metrics.as_ref().and_then(|m| m.net_saved),
            fold_count: metrics.as_ref().and_then(|m| m.fold_count),
            cache_hit_pct: metrics.as_ref().and_then(|m| m.cache_hit_pct),
            context_tokens: plugin
                .get("contextTokens")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            context_limit: plugin
                .get("contextLimit")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            web_url: plugin
                .get("webUrl")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
    None
}

async fn get_json(client: &reqwest::Client, url: &str) -> Option<Value> {
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let text = response.text().await.ok()?;
    if text.len() > MAX_BODY_BYTES {
        return None;
    }
    serde_json::from_str(&text).ok()
}

fn encode_query(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct PluginState {
    installed: bool,
    enabled: bool,
}

fn plugin_state(plugins_dir: &Path) -> PluginState {
    PluginState {
        installed: plugins_dir
            .join("node_modules")
            .join(PLUGIN_NAME)
            .join("package.json")
            .is_file(),
        enabled: lock_enabled(plugins_dir),
    }
}

/// omp 只在显式禁用时写 `enabled: false`；缺键/文件缺失/解析失败都按启用处理。
fn lock_enabled(plugins_dir: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(plugins_dir.join("omp-plugins.lock.json")) else {
        return true;
    };
    let Ok(root) = serde_json::from_str::<Value>(&text) else {
        return true;
    };
    root.get("plugins")
        .and_then(Value::as_object)
        .and_then(|plugins| plugins.get(PLUGIN_NAME))
        .and_then(|entry| entry.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn active_block_count(plugin_status: &Value) -> Option<u32> {
    let blocks = plugin_status.get("blocks")?.as_array()?;
    let active = blocks
        .iter()
        .filter(|block| block.get("active").and_then(Value::as_bool) == Some(true))
        .count();
    u32::try_from(active).ok()
}

#[derive(Debug, Clone, PartialEq, Default)]
struct SessionMetrics {
    net_saved: Option<i64>,
    fold_count: Option<u32>,
    cache_hit_pct: Option<u32>,
}

fn parse_session_metrics(sessions_body: &Value, session_id: &str) -> Option<SessionMetrics> {
    let sessions = sessions_body.get("sessions")?.as_array()?;
    let entry = sessions
        .iter()
        .find(|session| session.get("id").and_then(Value::as_str) == Some(session_id))?;
    Some(SessionMetrics {
        net_saved: entry.get("netSaved").and_then(Value::as_i64),
        fold_count: entry
            .get("foldCount")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok()),
        cache_hit_pct: entry
            .get("cacheHitPct")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok()),
    })
}

/// MIB_TCPROW_OWNER_PID 的三个字段：属主 pid、本地地址（网络序字节）、本地端口（网络序低 16 位）。
fn pick_loopback_ports(rows: &[(u32, u32, u32)], pid: u32) -> Vec<u16> {
    let mut ports: Vec<u16> = rows
        .iter()
        .filter(|(row_pid, addr, _)| *row_pid == pid && addr.to_ne_bytes()[0] == 127)
        .map(|(_, _, raw_port)| u16::from_be((*raw_port & 0xffff) as u16))
        .filter(|port| *port != 0)
        .collect();
    ports.sort_unstable();
    ports.dedup();
    ports
}

#[cfg(windows)]
fn loopback_listening_ports(pid: u32) -> Vec<u16> {
    use core::ffi::c_void;
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;

    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;

    unsafe {
        let mut size = 0u32;
        let first = GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        );
        if first != ERROR_INSUFFICIENT_BUFFER || size == 0 {
            return Vec::new();
        }
        // 用 u32 缓冲保证 4 字节对齐（MIB_TCPTABLE_OWNER_PID 首字段是计数，之后是 4 字节对齐的行）
        let mut buffer: Vec<u32> = vec![0; (size as usize + 3) / 4];
        let result = GetExtendedTcpTable(
            buffer.as_mut_ptr() as *mut c_void,
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        );
        if result != 0 {
            return Vec::new();
        }
        let count = buffer[0] as usize;
        let rows = std::slice::from_raw_parts(
            buffer.as_ptr().add(1) as *const MIB_TCPROW_OWNER_PID,
            count,
        );
        let tuples: Vec<(u32, u32, u32)> = rows
            .iter()
            .map(|row| (row.dwOwningPid, row.dwLocalAddr, row.dwLocalPort))
            .collect();
        pick_loopback_ports(&tuples, pid)
    }
}

#[cfg(not(windows))]
fn loopback_listening_ports(_pid: u32) -> Vec<u16> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn temp_plugins_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-bili-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn plugin_state_requires_installed_package_and_respects_lock() {
        let dir = temp_plugins_dir("plugin");
        assert_eq!(
            plugin_state(&dir),
            PluginState {
                installed: false,
                enabled: true
            }
        );
        let package = dir
            .join("node_modules")
            .join(PLUGIN_NAME)
            .join("package.json");
        fs::create_dir_all(package.parent().unwrap()).unwrap();
        fs::write(&package, "{}").unwrap();
        assert_eq!(
            plugin_state(&dir),
            PluginState {
                installed: true,
                enabled: true
            }
        );
        fs::write(
            dir.join("omp-plugins.lock.json"),
            r#"{"plugins":{"billion-context":{"version":"0.1.219","enabled":false}}}"#,
        )
        .unwrap();
        assert_eq!(
            plugin_state(&dir),
            PluginState {
                installed: true,
                enabled: false
            }
        );
        fs::write(dir.join("omp-plugins.lock.json"), "not json").unwrap();
        assert!(plugin_state(&dir).enabled);
        fs::write(
            dir.join("omp-plugins.lock.json"),
            r#"{"plugins":{"other":{"enabled":false}}}"#,
        )
        .unwrap();
        assert!(plugin_state(&dir).enabled);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pick_loopback_ports_filters_pid_and_loopback_and_decodes_network_port() {
        let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
        let lan = u32::from_ne_bytes([192, 168, 1, 5]);
        let raw = |port: u16| u32::from(port.to_be());
        let rows = [
            (100, loopback, raw(33445)),
            (100, loopback, raw(33444)),
            (100, lan, raw(8080)),
            (200, loopback, raw(80)),
            (100, loopback, raw(33445)),
        ];
        assert_eq!(pick_loopback_ports(&rows, 100), vec![33444, 33445]);
        assert!(pick_loopback_ports(&rows, 300).is_empty());
    }

    #[test]
    fn active_block_count_counts_only_active_blocks() {
        let plugin = json!({
            "blocks": [
                { "id": "b1", "active": true },
                { "id": "b2", "active": false },
                { "id": "b3", "active": true }
            ]
        });
        assert_eq!(active_block_count(&plugin), Some(2));
        assert_eq!(active_block_count(&json!({ "blocks": [] })), Some(0));
        assert_eq!(active_block_count(&json!({})), None);
    }

    #[test]
    fn parse_session_metrics_reads_matching_session_only() {
        let body = json!({
            "sessions": [
                { "id": "other", "netSaved": 1, "foldCount": 1, "cacheHitPct": 1 },
                { "id": "s1", "netSaved": 228217, "foldCount": 7, "cacheHitPct": 89 }
            ]
        });
        assert_eq!(
            parse_session_metrics(&body, "s1"),
            Some(SessionMetrics {
                net_saved: Some(228217),
                fold_count: Some(7),
                cache_hit_pct: Some(89)
            })
        );
        assert_eq!(parse_session_metrics(&body, "missing"), None);
        assert_eq!(parse_session_metrics(&json!({}), "s1"), None);
        assert_eq!(
            parse_session_metrics(&json!({"sessions":[{"id":"s1"}]}), "s1"),
            Some(SessionMetrics::default())
        );
    }

    #[test]
    fn encode_query_escapes_reserved_characters() {
        assert_eq!(encode_query("01a2-b1d2_771d.bf93~x"), "01a2-b1d2_771d.bf93~x");
        assert_eq!(encode_query("a b/c?d"), "a%20b%2Fc%3Fd");
    }
}
