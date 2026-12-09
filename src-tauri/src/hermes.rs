//! Hermes 连接：ticket 只由 Rust 持有，浏览器连本机回环代理。
//!
//! 每次浏览器连接都重新执行 `hermes gateway attach --json`，取得单次 ticket，
//! 再经 SSH 端口转发连接远端 loopback gateway。Rust 到 gateway 的 WebSocket
//! 不带 Origin，且使用官方 `hermes-gateway-v1` + ticket 子协议；ticket 不写盘、不进日志。

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use tokio::net::{TcpListener as AsyncTcpListener, TcpStream};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::{
    handshake::client::generate_key, protocol::WebSocketConfig, Message,
};
use tokio_tungstenite::{accept_hdr_async, client_async_tls_with_config};

use crate::file_storage::atomic_write;
use crate::lock_util::lock;
use crate::remote_host::{
    host_by_id, output_error, output_text, remote_shell_script, run_output, ssh_command,
    ssh_tunnel_command, RemoteHost,
};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct HermesConfigFile {
    #[serde(default)]
    host_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HermesConfigPublic {
    pub host_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesGatewayAttachment {
    pub tunnel_id: String,
    pub ws_url: String,
    pub profile_id: Option<String>,
    pub instance_id: Option<String>,
}

#[derive(Default)]
pub struct HermesTunnels(Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>);

struct TunnelGuard(Child);

impl Drop for TunnelGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[derive(Deserialize)]
struct AttachReply {
    url: String,
    protocols: Vec<String>,
    #[serde(default)]
    endpoint: Option<AttachEndpoint>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachEndpoint {
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    instance_id: Option<String>,
}

fn config_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("hermes.json"))
        .map_err(|error| format!("无法定位应用数据目录：{error}"))
}

fn load<R: Runtime>(app: &AppHandle<R>) -> Result<HermesConfigFile, String> {
    match fs::read(config_path(app)?) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|error| format!("Hermes 配置损坏：{error}"))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(HermesConfigFile::default())
        }
        Err(error) => Err(format!("读取 Hermes 配置失败：{error}")),
    }
}

fn save<R: Runtime>(app: &AppHandle<R>, config: &HermesConfigFile) -> Result<(), String> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建 Hermes 配置目录失败：{error}"))?;
    }
    let bytes = serde_json::to_vec_pretty(config)
        .map_err(|error| format!("序列化 Hermes 配置失败：{error}"))?;
    atomic_write(&path, &bytes)
}

#[tauri::command]
pub async fn hermes_config_get(app: AppHandle) -> Result<HermesConfigPublic, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let config = load(&app)?;
        Ok(HermesConfigPublic {
            host_id: config.host_id,
        })
    })
    .await
    .map_err(|error| format!("读取 Hermes 配置任务异常：{error}"))?
}

#[tauri::command]
pub async fn hermes_config_save(
    app: AppHandle,
    host_id: String,
) -> Result<HermesConfigPublic, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut config = load(&app)?;
        config.host_id = host_id.trim().to_string();
        if !config.host_id.is_empty() {
            host_by_id(&app, &config.host_id)?;
        }
        save(&app, &config)?;
        Ok(HermesConfigPublic {
            host_id: config.host_id,
        })
    })
    .await
    .map_err(|error| format!("保存 Hermes 配置任务异常：{error}"))?
}

/// 远端地址必须是 loopback；本地代理路径使用随机 token，避免其他本地进程误连。
fn local_attachment_url(
    raw: &str,
    local_port: u16,
    token: &str,
) -> Result<(String, u16, String), String> {
    let url = reqwest::Url::parse(raw)
        .map_err(|error| format!("Hermes gateway 返回的地址非法：{error}"))?;
    if !matches!(url.scheme(), "ws" | "wss") {
        return Err("Hermes gateway 未返回 WebSocket 地址".into());
    }
    let host = url
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']');
    if host != "127.0.0.1" && host != "localhost" && host != "::1" {
        return Err(format!(
            "Hermes gateway 返回了非回环地址 {host}，已拒绝连接"
        ));
    }
    let remote_port = url
        .port_or_known_default()
        .ok_or("Hermes gateway 地址缺少端口")?;
    let remote_url = url.to_string();
    let mut local = url.clone();
    local
        .set_scheme("ws")
        .map_err(|_| "无法设置本地隧道协议".to_string())?;
    local
        .set_host(Some("127.0.0.1"))
        .map_err(|_| "无法设置回环地址".to_string())?;
    local
        .set_port(Some(local_port))
        .map_err(|_| "无法设置本地端口".to_string())?;
    local.set_path(&format!("/ompdesktop/{token}"));
    local.set_query(None);
    local.set_fragment(None);
    Ok((local.to_string(), remote_port, remote_url))
}

fn random_token() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn handshake_error(status: StatusCode, message: &str) -> ErrorResponse {
    let mut response = ErrorResponse::new(Some(message.to_string()));
    *response.status_mut() = status;
    response
}

async fn free_local_port() -> Result<u16, String> {
    let listener = AsyncTcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| format!("分配 Hermes 转发端口失败：{error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    drop(listener);
    Ok(port)
}

async fn wait_forward(child: &mut Child, port: u16) -> Result<TcpStream, String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("检查 Hermes 隧道失败：{error}"))?
        {
            return Err(format!("Hermes SSH 隧道提前退出（{status}）"));
        }
        match TcpStream::connect(("127.0.0.1", port)).await {
            Ok(stream) => return Ok(stream),
            Err(error) if Instant::now() < deadline => {
                let _ = error;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => return Err(format!("连接 Hermes 转发端口失败：{error}")),
        }
    }
}

async fn proxy_connection(
    listener: AsyncTcpListener,
    host: RemoteHost,
    local_url: String,
    remote_url: String,
    forward_port: u16,
    remote_port: u16,
    protocols: Vec<String>,
) {
    let result = proxy_connection_inner(
        listener,
        host,
        local_url,
        remote_url,
        forward_port,
        remote_port,
        protocols,
    )
    .await;
    if let Err(error) = result {
        // 错误里没有 ticket；local_url 只含本机随机路径，也不记录远端 attach 原文。
        log::warn!("Hermes 本地代理连接结束：{error}");
    }
}

async fn proxy_connection_inner(
    listener: AsyncTcpListener,
    host: RemoteHost,
    local_url: String,
    remote_url: String,
    forward_port: u16,
    remote_port: u16,
    protocols: Vec<String>,
) -> Result<(), String> {
    let (stream, _) = listener
        .accept()
        .await
        .map_err(|error| format!("接受本地连接失败：{error}"))?;
    let expected_path = reqwest::Url::parse(&local_url)
        .map_err(|error| error.to_string())?
        .path()
        .to_string();
    let callback =
        move |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
            if request.uri().path() != expected_path {
                return Err(handshake_error(
                    StatusCode::NOT_FOUND,
                    "Hermes 本地代理路径无效",
                ));
            }
            let protocol = request
                .headers()
                .get("sec-websocket-protocol")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| {
                    value
                        .split(',')
                        .map(str::trim)
                        .find(|item| *item == "hermes-gateway-v1")
                });
            if protocol.is_none() {
                return Err(handshake_error(
                    StatusCode::BAD_REQUEST,
                    "缺少 Hermes gateway 子协议",
                ));
            }
            let mut response = response;
            response.headers_mut().insert(
                "sec-websocket-protocol",
                HeaderValue::from_static("hermes-gateway-v1"),
            );
            Ok(response)
        };
    let local = accept_hdr_async(stream, callback)
        .await
        .map_err(|error| format!("本地 WebSocket 握手失败：{error}"))?;
    let mut command = ssh_tunnel_command(&host, forward_port, remote_port);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("建立 Hermes SSH 隧道失败：{error}"))?;
    let mut guard = TunnelGuard(child);
    let tcp = wait_forward(&mut guard.0, forward_port).await?;
    let config = WebSocketConfig {
        max_message_size: Some(64 * 1024 * 1024),
        max_frame_size: Some(64 * 1024 * 1024),
        ..WebSocketConfig::default()
    };
    let request = Request::builder()
        .uri(&remote_url)
        .header("Host", format!("127.0.0.1:{remote_port}"))
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", generate_key())
        .header("Sec-WebSocket-Protocol", protocols.join(", "))
        .body(())
        .map_err(|error| format!("构造 Hermes WebSocket 握手失败：{error}"))?;
    let (remote, response) = tokio::time::timeout(
        Duration::from_secs(10),
        client_async_tls_with_config(request, tcp, Some(config), None),
    )
    .await
    .map_err(|_| "连接 Hermes gateway 超时（10 秒）".to_string())?
    .map_err(|error| format!("连接 Hermes gateway 失败：{error}"))?;
    if response
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|value| value.to_str().ok())
        != Some("hermes-gateway-v1")
    {
        return Err("Hermes gateway 未协商 hermes-gateway-v1 子协议".into());
    }
    let (mut local_sink, mut local_stream) = local.split();
    let (mut remote_sink, mut remote_stream) = remote.split();
    loop {
        tokio::select! {
            incoming = local_stream.next() => {
                let Some(message) = incoming else { break };
                let message = message.map_err(|error| format!("读取本地帧失败：{error}"))?;
                match message {
                    Message::Text(text) => remote_sink.send(Message::Text(text)).await.map_err(|error| error.to_string())?,
                    Message::Binary(bytes) => remote_sink.send(Message::Binary(bytes)).await.map_err(|error| error.to_string())?,
                    Message::Ping(bytes) => remote_sink.send(Message::Ping(bytes)).await.map_err(|error| error.to_string())?,
                    Message::Pong(bytes) => remote_sink.send(Message::Pong(bytes)).await.map_err(|error| error.to_string())?,
                    Message::Close(frame) => { let _ = remote_sink.send(Message::Close(frame)).await; break; }
                    Message::Frame(_) => {}
                }
            }
            incoming = remote_stream.next() => {
                let Some(message) = incoming else { break };
                let message = message.map_err(|error| format!("读取 Hermes 帧失败：{error}"))?;
                match message {
                    Message::Text(text) => local_sink.send(Message::Text(text)).await.map_err(|error| error.to_string())?,
                    Message::Binary(bytes) => local_sink.send(Message::Binary(bytes)).await.map_err(|error| error.to_string())?,
                    Message::Ping(bytes) => local_sink.send(Message::Ping(bytes)).await.map_err(|error| error.to_string())?,
                    Message::Pong(bytes) => local_sink.send(Message::Pong(bytes)).await.map_err(|error| error.to_string())?,
                    Message::Close(frame) => { let _ = local_sink.send(Message::Close(frame)).await; break; }
                    Message::Frame(_) => {}
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn hermes_gateway_attach(
    app: AppHandle,
    tunnels: tauri::State<'_, std::sync::Arc<HermesTunnels>>,
    host_id: Option<String>,
) -> Result<HermesGatewayAttachment, String> {
    let tunnels = tunnels.inner().clone();
    let (host, raw) = tauri::async_runtime::spawn_blocking(move || {
        let config = load(&app)?;
        let host_id = host_id.unwrap_or(config.host_id);
        if host_id.is_empty() {
            return Err("请先选择 Hermes 所在的远程主机".to_string());
        }
        let host = host_by_id(&app, &host_id)?;
        // 不自动 --start：管理员 SSH 会话可能拉起提权网关，反而拒绝用户自己的桌面。
        let output = run_output(ssh_command(
            &host,
            &remote_shell_script("hermes gateway attach --json"),
        ))?;
        if !output.status.success() {
            return Err(output_error(&output));
        }
        Ok::<_, String>((host, output_text(&output)))
    })
    .await
    .map_err(|error| format!("读取 Hermes 配置任务异常：{error}"))??;
    let reply: AttachReply = serde_json::from_str(raw.trim())
        .map_err(|error| format!("Hermes attach 响应不是合法 JSON：{error}"))?;
    if !reply
        .protocols
        .iter()
        .any(|value| value == "hermes-gateway-v1")
        || !reply
            .protocols
            .iter()
            .any(|value| value.starts_with("hermes-gateway-ticket."))
    {
        return Err("Hermes attach 响应缺少 v1 或 ticket 子协议".into());
    }
    let token = random_token();
    let listener = AsyncTcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| format!("分配 Hermes 本地代理端口失败：{error}"))?;
    let local_port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let forward_port = free_local_port().await?;
    let (ws_url, remote_port, remote_url) = local_attachment_url(&reply.url, local_port, &token)?;
    let tunnel_id = format!("hermes-{}-{}", std::process::id(), local_port);
    let task_tunnels = tunnels.clone();
    let task_tunnel_id = tunnel_id.clone();
    let task_ws_url = ws_url.clone();
    let task = tauri::async_runtime::spawn(async move {
        proxy_connection(
            listener,
            host,
            task_ws_url,
            remote_url,
            forward_port,
            remote_port,
            reply.protocols,
        )
        .await;
        lock(&task_tunnels.0).remove(&task_tunnel_id);
    });
    lock(&tunnels.0).insert(tunnel_id.clone(), task);
    let endpoint = reply.endpoint;
    Ok(HermesGatewayAttachment {
        tunnel_id,
        ws_url,
        profile_id: endpoint.as_ref().and_then(|value| value.profile_id.clone()),
        instance_id: endpoint.and_then(|value| value.instance_id),
    })
}

#[tauri::command]
pub async fn hermes_gateway_disconnect(
    tunnels: tauri::State<'_, std::sync::Arc<HermesTunnels>>,
    tunnel_id: String,
) -> Result<(), String> {
    let tunnels = tunnels.inner().clone();
    if let Some(task) = lock(&tunnels.0).remove(&tunnel_id) {
        task.abort();
    }
    Ok(())
}

pub fn kill_all(tunnels: &HermesTunnels) {
    let mut guard = lock(&tunnels.0);
    for (_, task) in guard.drain() {
        task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_gateway_urls_are_accepted() {
        let (url, port, remote_url) =
            local_attachment_url("ws://127.0.0.1:8642/api/ws", 12345, "token").unwrap();
        assert_eq!(url, "ws://127.0.0.1:12345/ompdesktop/token");
        assert_eq!(remote_url, "ws://127.0.0.1:8642/api/ws");
        assert_eq!(port, 8642);
        assert!(local_attachment_url("ws://example.com:8642/api/ws", 12345, "token").is_err());
        // IPv6 回环：Url::host_str 返回带方括号的 "[::1]"，比较前必须剥掉。
        assert!(local_attachment_url("ws://[::1]:8642/api/ws", 12345, "token").is_ok());
    }
}
