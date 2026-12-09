//! 远程开发主机：配置只落本机，连接与文件操作一律走系统 OpenSSH。
//!
//! 这里不实现 SSH 协议，也不保管私钥。`ssh` 自己负责 known_hosts、agent、
//! ProxyJump 与密钥解密；本模块只负责参数转义、阶段诊断和版本门禁。

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::file_storage::atomic_write_credential;
use crate::omp_bin::{decode_child_output, kill_process_tree};

const SSH_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_DIR_ENTRIES: usize = 2_000;
/// SSH 输出防御上限：超过此值仍排空管道，但不再保留更多字节，避免大 diff / 目录列表打爆内存。
const MAX_CAPTURE_BYTES: usize = 32 * 1024 * 1024;
/// 同一进程内的主机配置读改写必须整体串行，避免并发保存互相覆盖。
static HOSTS_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RemoteHostsFile {
    /// 本机身份只写进服务器锁文件，用于区分是哪台桌面持有会话。
    #[serde(default = "new_device_id")]
    device_id: String,
    hosts: Vec<RemoteHost>,
}

impl Default for RemoteHostsFile {
    fn default() -> Self {
        default_hosts_file()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHost {
    pub id: String,
    pub name: String,
    /// `~/.ssh/config` 里的 Host 别名或真实主机名；不包含 user@ 前缀。
    pub host: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub profile: Option<String>,
}

fn default_port() -> u16 {
    22
}

fn new_device_id() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    format!("desktop-{}", hex_bytes(&bytes))
}

fn default_hosts_file() -> RemoteHostsFile {
    RemoteHostsFile {
        device_id: new_device_id(),
        hosts: Vec::new(),
    }
}

pub(crate) fn hex_bytes(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbe {
    pub stage: String,
    pub ok: bool,
    pub message: String,
    pub version: Option<String>,
    pub recommended_version: Option<String>,
    pub workspace_valid: Option<bool>,
    /// 远程文件搜索与会话列表依赖 Python3；缺失不阻断基础会话，但界面给出警示。
    #[serde(default)]
    pub python3_valid: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub host: String,
    pub user: Option<String>,
    pub port: u16,
    pub identity_file: Option<String>,
}

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("remote-hosts.json"))
        .map_err(|error| format!("无法定位应用数据目录：{error}"))
}

fn validate_host(host: &RemoteHost) -> Result<(), String> {
    if host.id.trim().is_empty() || !is_safe_token(&host.id) {
        return Err("主机 id 非法".into());
    }
    if host.name.trim().is_empty() || host.name.chars().count() > 80 {
        return Err("主机名称必填且不能超过 80 个字符".into());
    }
    if !is_safe_token(&host.host) || host.host.starts_with('-') {
        return Err(
            "主机地址只能包含字母、数字、点、下划线、连字符或冒号，且不能以连字符开头".into(),
        );
    }
    if let Some(user) = &host.user {
        if !is_safe_token(user) || user.starts_with('-') {
            return Err("用户名非法".into());
        }
    }
    if host.port == 0 {
        return Err("端口必须在 1 到 65535 之间".into());
    }
    if let Some(path) = &host.identity_file {
        if path.contains(['\0', '\n', '\r']) {
            return Err("私钥路径非法".into());
        }
    }
    if let Some(workspace) = &host.workspace {
        normalize_remote_path(workspace)?;
    }
    if let Some(profile) = &host.profile {
        if !is_safe_token(profile) {
            return Err("omp profile 名称非法".into());
        }
    }
    Ok(())
}

fn is_safe_token(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ':'))
}

/// 远端路径只接受绝对路径或 `~/...`；拒绝控制字符，避免穿透 shell 参数。
pub fn normalize_remote_path(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err("远端路径不能为空".into());
    }
    if value.contains(['\0', '\n', '\r']) {
        return Err("远端路径包含控制字符".into());
    }
    if value != "~" && !value.starts_with("~/") && !value.starts_with('/') {
        return Err("远端路径必须是绝对路径或以 ~/ 开头".into());
    }
    Ok(value.to_string())
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn load<R: Runtime>(app: &AppHandle<R>) -> Result<RemoteHostsFile, String> {
    let _guard = HOSTS_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    load_locked(app)
}

fn load_locked<R: Runtime>(app: &AppHandle<R>) -> Result<RemoteHostsFile, String> {
    let path = settings_path(app)?;
    match fs::read(&path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|error| format!("远程主机配置损坏：{error}"))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let config = default_hosts_file();
            save_locked(app, &config)?;
            Ok(config)
        }
        Err(error) => Err(format!("读取远程主机配置失败：{error}")),
    }
}

fn save<R: Runtime>(app: &AppHandle<R>, config: &RemoteHostsFile) -> Result<(), String> {
    let _guard = HOSTS_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    save_locked(app, config)
}

fn save_locked<R: Runtime>(app: &AppHandle<R>, config: &RemoteHostsFile) -> Result<(), String> {
    let path = settings_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建远程主机配置目录失败：{error}"))?;
    }
    let bytes = serde_json::to_vec_pretty(config)
        .map_err(|error| format!("序列化远程主机配置失败：{error}"))?;
    // 主机文件含服务器地址、用户名与私钥路径：按凭据文件口径收紧权限（Unix 0600）。
    atomic_write_credential(&path, &bytes)
}

fn find_host<R: Runtime>(app: &AppHandle<R>, host_id: &str) -> Result<RemoteHost, String> {
    load(app)?
        .hosts
        .into_iter()
        .find(|host| host.id == host_id)
        .ok_or_else(|| "远程主机不存在".to_string())
}

pub fn host_by_id<R: Runtime>(app: &AppHandle<R>, host_id: &str) -> Result<RemoteHost, String> {
    find_host(app, host_id)
}

pub fn remote_destination(host: &RemoteHost) -> String {
    let user = host
        .user
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match user {
        Some(user) => format!("{user}@{}", host.host),
        None => host.host.clone(),
    }
}

/// 所有远端命令都经此构造；不允许调用方自行拼 ssh 目标或安全选项。
pub fn ssh_base(host: &RemoteHost) -> Command {
    let mut command = Command::new("ssh");
    command
        .arg("-T")
        .arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg("ConnectTimeout=10")
        .arg("-o")
        .arg("StrictHostKeyChecking=yes")
        // 不允许 ssh 自动把服务器新密钥写回 known_hosts：指纹变化必须由用户明确重新核对，
        // 否则「变更即拒绝」会被 ssh 自己的增量更新绕过。
        .arg("-o")
        .arg("UpdateHostKeys=no")
        .arg("-p")
        .arg(host.port.to_string());
    if let Some(identity) = host
        .identity_file
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        command.arg("-i").arg(identity);
    }
    command
}

pub fn ssh_command(host: &RemoteHost, remote_args: &[String]) -> Command {
    let mut command = ssh_base(host);
    command.arg("--").arg(remote_destination(host));
    // OpenSSH 把 argv 用空格拼成一行交给远端 shell，不会保留参数边界。
    // 因此每个参数先按 POSIX shell 规则转义，最后作为一个字符串发送。
    command.arg(
        remote_args
            .iter()
            .map(|arg| shell_quote(arg))
            .collect::<Vec<_>>()
            .join(" "),
    );
    command
}

pub fn ssh_tunnel_command(host: &RemoteHost, local_port: u16, remote_port: u16) -> Command {
    let mut command = ssh_base(host);
    command
        .arg("-N")
        .arg("-o")
        .arg("ExitOnForwardFailure=yes")
        .arg("-L")
        .arg(format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"))
        .arg(remote_destination(host));
    command
}

/// 非交互 ssh 不读 .bashrc；覆盖 omp/Hermes 安装脚本常用的两个 bin 目录。
pub fn remote_shell_script(script: &str) -> Vec<String> {
    vec![
        "sh".into(),
        "-c".into(),
        format!("export PATH=\"$HOME/.local/bin:$HOME/.bun/bin:$PATH\"; {script}"),
    ]
}

struct PipeCapture {
    bytes: Vec<u8>,
    overflowed: bool,
}

fn drain_pipe<R: std::io::Read + Send + 'static>(
    mut pipe: R,
) -> std::thread::JoinHandle<std::io::Result<PipeCapture>> {
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        let mut overflowed = false;
        loop {
            let read = pipe.read(&mut chunk)?;
            if read == 0 {
                break;
            }
            if buffer.len() < MAX_CAPTURE_BYTES {
                let take = read.min(MAX_CAPTURE_BYTES - buffer.len());
                buffer.extend_from_slice(&chunk[..take]);
                if take < read {
                    overflowed = true;
                }
            } else {
                overflowed = true;
            }
        }
        Ok(PipeCapture {
            bytes: buffer,
            overflowed,
        })
    })
}

fn join_pipe(
    pipe: Option<std::thread::JoinHandle<std::io::Result<PipeCapture>>>,
) -> Result<Vec<u8>, String> {
    match pipe {
        Some(handle) => handle
            .join()
            .map_err(|_| "读取 ssh 输出线程异常".to_string())?
            .map_err(|error| format!("读取 ssh 输出失败：{error}"))
            .and_then(|capture| {
                if capture.overflowed {
                    Err(format!(
                        "SSH 输出超过 {} MB 上限",
                        MAX_CAPTURE_BYTES / 1024 / 1024
                    ))
                } else {
                    Ok(capture.bytes)
                }
            }),
        None => Ok(Vec::new()),
    }
}

pub(crate) fn run_output(command: Command) -> Result<Output, String> {
    run_output_with_input_timeout(command, None, SSH_TIMEOUT)
}

/** 带 stdin 的远端命令统一走同一套超时与管道排空逻辑。 */
pub(crate) fn run_output_with_input(command: Command, input: Vec<u8>) -> Result<Output, String> {
    run_output_with_input_timeout(command, Some(input), SSH_TIMEOUT)
}

fn run_output_with_input_timeout(
    mut command: Command,
    input: Option<Vec<u8>>,
    timeout: Duration,
) -> Result<Output, String> {
    command.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 ssh：{error}"))?;
    let writer = if let Some(bytes) = input {
        let mut stdin = child.stdin.take().ok_or("无法打开 ssh stdin")?;
        Some(std::thread::spawn(move || {
            use std::io::Write;
            stdin.write_all(&bytes)
        }))
    } else {
        None
    };
    // 必须与等待并发排空管道：ssh 的大输出（文件预览 / git diff / 目录列表）
    // 超过匿名管道缓冲后，只 try_wait 不读会让子进程卡在 write。
    let stdout = child.stdout.take().map(drain_pipe);
    let stderr = child.stderr.take().map(drain_pipe);
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = join_pipe(stdout);
                let stderr = join_pipe(stderr);
                if let Some(writer) = writer {
                    writer
                        .join()
                        .map_err(|_| "ssh stdin 写入线程异常".to_string())?
                        .map_err(|error| format!("写入 ssh stdin 失败：{error}"))?;
                }
                let stdout = stdout?;
                let stderr = stderr?;
                return Ok(Output {
                    status,
                    stdout,
                    stderr,
                });
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                kill_process_tree(&mut child);
                let _ = join_pipe(stdout);
                let _ = join_pipe(stderr);
                if let Some(writer) = writer {
                    let _ = writer.join();
                }
                return Err(format!("SSH 连接超时（{} 秒）", timeout.as_secs()));
            }
            Err(error) => {
                kill_process_tree(&mut child);
                let _ = join_pipe(stdout);
                let _ = join_pipe(stderr);
                if let Some(writer) = writer {
                    let _ = writer.join();
                }
                return Err(format!("等待 ssh 退出失败：{error}"));
            }
        }
    }
}

pub(crate) fn output_text(output: &Output) -> String {
    decode_child_output(&output.stdout)
}

pub(crate) fn output_error(output: &Output) -> String {
    let text = decode_child_output(&output.stderr);
    let line = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .next_back()
        .unwrap_or("ssh 未返回错误详情");
    line.to_string()
}

/// 建议版本在编译期内嵌；改仓库根的 omp-recommended.json 后重新构建即生效。
pub fn recommended_version() -> Option<String> {
    let raw = include_str!("../../omp-recommended.json");
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    value
        .get("recommendedOmpVersion")
        .and_then(|value| value.as_str())
        .map(str::to_string)
}

fn version_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let value = raw
        .trim()
        .trim_start_matches("omp/")
        .trim_start_matches('v');
    let core = value.split('-').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    Some((major, minor, patch))
}

pub(crate) fn probe_remote(host: &RemoteHost) -> Result<RemoteProbe, String> {
    let recommended = recommended_version();
    let output = match run_output(ssh_command(host, &remote_shell_script("omp --version"))) {
        Ok(output) => output,
        Err(error) => {
            return Ok(RemoteProbe {
                stage: "authenticate".into(),
                ok: false,
                message: error,
                version: None,
                recommended_version: recommended,
                workspace_valid: None,
                python3_valid: None,
            })
        }
    };
    if !output.status.success() {
        let detail = output_error(&output);
        let stage = if detail.contains("Host key verification failed") {
            "host-key"
        } else if detail.contains("Permission denied") {
            "authenticate"
        } else if detail.contains("omp") || detail.contains("command not found") {
            "engine"
        } else {
            "connect"
        };
        return Ok(RemoteProbe {
            stage: stage.into(),
            ok: false,
            message: if stage == "host-key" {
                "服务器主机密钥尚未受信任。请点「查看服务器指纹」核对并保存后重试。".into()
            } else {
                detail
            },
            version: None,
            recommended_version: recommended.clone(),
            workspace_valid: None,
            python3_valid: None,
        });
    }
    let text = output_text(&output);
    let version = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string);
    let supported = version
        .as_deref()
        .and_then(version_tuple)
        .zip(recommended.as_deref().and_then(version_tuple))
        .is_some_and(|(actual, minimum)| actual >= minimum);
    if !supported {
        return Ok(RemoteProbe {
            stage: "version".into(),
            ok: false,
            message: format!(
                "远端 omp {} 低于建议版本 {}。请在服务器上自行升级后重新检测。",
                version.as_deref().unwrap_or("（无法解析）"),
                recommended.as_deref().unwrap_or("（未知）")
            ),
            version,
            recommended_version: recommended,
            workspace_valid: None,
            python3_valid: None,
        });
    }
    let workspace_valid = match host.workspace.as_deref() {
        Some(workspace) => {
            let script = format!("{}\ntest -d \"$_omp_path\"", remote_path_setup(workspace));
            let output = match run_output(ssh_command(host, &remote_shell_script(&script))) {
                Ok(output) => output,
                Err(error) => {
                    return Ok(RemoteProbe {
                        stage: "workspace".into(),
                        ok: false,
                        message: error,
                        version: version.clone(),
                        recommended_version: recommended.clone(),
                        workspace_valid: None,
                        python3_valid: None,
                    })
                }
            };
            Some(output.status.success())
        }
        None => None,
    };
    let python3_valid =
        match run_output(ssh_command(host, &remote_shell_script("python3 --version"))) {
            Ok(output) => Some(output.status.success()),
            Err(_) => Some(false),
        };
    let mut message = if workspace_valid == Some(false) {
        "远端工作区不存在或不可访问".to_string()
    } else {
        "远程 omp 已就绪".to_string()
    };
    if python3_valid == Some(false) && workspace_valid != Some(false) {
        message.push_str("；未检测到 Python3，远程文件搜索、会话列表与原子保存不可用");
    }
    Ok(RemoteProbe {
        stage: "ready".into(),
        ok: workspace_valid != Some(false),
        message,
        version,
        recommended_version: recommended,
        workspace_valid,
        python3_valid,
    })
}

/// 服务器公钥指纹（首次连接核对用）：算法 + SHA256 + 可直接写入 known_hosts 的原文行。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHostKey {
    pub algorithm: String,
    pub fingerprint: String,
    /// `ssh-keyscan` 的原始行，信任时原样追加；不接受前端拼装的内容。
    pub key_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFingerprint {
    pub keys: Vec<RemoteHostKey>,
    /// 该主机（按 host 或 `[host]:port`）已在 known_hosts 中登记。
    pub trusted: bool,
}

fn known_host_entry_name(host: &RemoteHost) -> String {
    if host.port == 22 {
        host.host.clone()
    } else {
        format!("[{}]:{}", host.host, host.port)
    }
}

/// OpenSSH 在 Windows 上也按用户目录解析 `~/.ssh/known_hosts`。
fn ssh_user_known_hosts() -> Result<PathBuf, String> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .ok_or_else(|| "无法定位用户目录".to_string())?;
    Ok(PathBuf::from(home).join(".ssh").join("known_hosts"))
}

fn host_in_known_hosts(host: &RemoteHost) -> bool {
    let name = known_host_entry_name(host);
    Command::new("ssh-keygen")
        .args(["-F", &name])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

/// `ssh-keyscan` 取服务器公钥：不建立会话、不做认证，只读主机密钥。
fn keyscan_host_keys(host: &RemoteHost) -> Result<Vec<String>, String> {
    let mut command = Command::new("ssh-keyscan");
    command
        .arg("-T")
        .arg("10")
        .arg("-p")
        .arg(host.port.to_string())
        .arg("--")
        .arg(&host.host);
    let output = run_output(command)?;
    let text = output_text(&output);
    let lines: Vec<String> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(str::to_string)
        .collect();
    if lines.is_empty() {
        return Err(format!(
            "服务器未返回公钥（端口 {} 可能不可达或禁用了 ssh-keyscan）：{}",
            host.port,
            output_error(&output)
        ));
    }
    Ok(lines)
}

/// 解析 `ssh-keygen -lf -` 的一行输出：`<bits> SHA256:<hash> [comment] (ALGO)`。
/// 注释可能为空（或就是主机名），所以按「SHA256: 令牌 + 末尾括号算法」取值。
pub(crate) fn parse_keygen_fingerprint(text: &str) -> Option<(String, String)> {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    let fingerprint = line
        .split_whitespace()
        .find(|token| token.starts_with("SHA256:"))?
        .to_string();
    let algorithm = line
        .rsplit_once('(')
        .and_then(|(_, rest)| rest.split_once(')'))
        .map(|(algorithm, _)| algorithm.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "UNKNOWN".to_string());
    Some((algorithm, fingerprint))
}

fn fingerprint_of_key_line(line: &str) -> Result<(String, String), String> {
    let mut command = Command::new("ssh-keygen");
    command.args(["-E", "sha256", "-lf", "-"]);
    let output = run_output_with_input(command, format!("{line}\n").into_bytes())?;
    if !output.status.success() {
        return Err(format!("计算公钥指纹失败：{}", output_error(&output)));
    }
    parse_keygen_fingerprint(&output_text(&output))
        .ok_or_else(|| "无法解析 ssh-keygen 输出的指纹".to_string())
}

pub fn fingerprint_host(host: &RemoteHost) -> Result<RemoteFingerprint, String> {
    let lines = keyscan_host_keys(host)?;
    let mut keys = Vec::with_capacity(lines.len());
    for line in lines {
        let (algorithm, fingerprint) = fingerprint_of_key_line(&line)?;
        keys.push(RemoteHostKey {
            algorithm,
            fingerprint,
            key_line: line,
        });
    }
    if keys.is_empty() {
        return Err("服务器未返回可解析的公钥".to_string());
    }
    Ok(RemoteFingerprint {
        keys,
        trusted: host_in_known_hosts(host),
    })
}

fn validate_fingerprint_format(fingerprint: &str) -> Result<(), String> {
    let rest = fingerprint
        .strip_prefix("SHA256:")
        .ok_or_else(|| "指纹格式非法（缺少 SHA256: 前缀）".to_string())?;
    if rest.is_empty()
        || !rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '='))
    {
        return Err("指纹格式非法".into());
    }
    Ok(())
}

/// 信任服务器公钥：只写 `ssh-keyscan` 现取到、且与用户确认值一致的原始行。
///
/// 已有 known_hosts 条目时直接拒绝（指纹变化可能是中间人，必须人工处理）；
/// 这样「变更即拒绝」，不会静默覆盖旧记录。
pub fn trust_host_keys(host: &RemoteHost, fingerprints: &[String]) -> Result<(), String> {
    if fingerprints.is_empty() {
        return Err("未提供要信任的指纹".into());
    }
    for fingerprint in fingerprints {
        validate_fingerprint_format(fingerprint)?;
    }
    if host_in_known_hosts(host) {
        return Err(
            "该主机已在 known_hosts 中登记。若服务器密钥确实变更，请人工核对后删除 ~/.ssh/known_hosts 中的旧条目。"
                .into(),
        );
    }
    let lines = keyscan_host_keys(host)?;
    let mut matched = Vec::new();
    for line in lines {
        let (_, fingerprint) = fingerprint_of_key_line(&line)?;
        if fingerprints.iter().any(|value| value == &fingerprint) {
            matched.push(line);
        }
    }
    if matched.is_empty() {
        return Err(
            "服务器指纹与确认值不一致（可能被中间人替换或服务器已更换密钥），已拒绝写入".into(),
        );
    }
    let path = ssh_user_known_hosts()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建 .ssh 目录失败：{error}"))?;
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("打开 known_hosts 失败：{error}"))?;
    for line in matched {
        writeln!(file, "{line}").map_err(|error| format!("写入 known_hosts 失败：{error}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn remote_host_fingerprint(
    app: AppHandle,
    host_id: String,
) -> Result<RemoteFingerprint, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = find_host(&app, &host_id)?;
        fingerprint_host(&host)
    })
    .await
    .map_err(|error| format!("读取服务器指纹任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_host_trust(
    app: AppHandle,
    host_id: String,
    fingerprints: Vec<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = find_host(&app, &host_id)?;
        trust_host_keys(&host, &fingerprints)
    })
    .await
    .map_err(|error| format!("保存服务器指纹任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_host_list(app: AppHandle) -> Result<Vec<RemoteHost>, String> {
    tauri::async_runtime::spawn_blocking(move || load(&app).map(|config| config.hosts))
        .await
        .map_err(|error| format!("读取远程主机任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_host_save(app: AppHandle, host: RemoteHost) -> Result<RemoteHost, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = HOSTS_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        validate_host(&host)?;
        let mut config = load_locked(&app)?;
        if let Some(index) = config.hosts.iter().position(|item| item.id == host.id) {
            config.hosts[index] = host.clone();
        } else {
            config.hosts.push(host.clone());
        }
        save_locked(&app, &config)?;
        Ok(host)
    })
    .await
    .map_err(|error| format!("保存远程主机任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_host_remove(app: AppHandle, host_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = HOSTS_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let mut config = load_locked(&app)?;
        config.hosts.retain(|host| host.id != host_id);
        save_locked(&app, &config)
    })
    .await
    .map_err(|error| format!("删除远程主机任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_host_probe(app: AppHandle, host_id: String) -> Result<RemoteProbe, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = find_host(&app, &host_id)?;
        probe_remote(&host)
    })
    .await
    .map_err(|error| format!("检测远程主机任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_host_list_dirs(
    app: AppHandle,
    host_id: String,
    path: String,
) -> Result<Vec<RemoteDirEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = find_host(&app, &host_id)?;
        let path = normalize_remote_path(&path)?;
        // 跳过含控制字符的名字：当前协议按行分隔，无法无损表示这种罕见名字。
        let script = format!(
            "{setup}\n\
             cd \"$_omp_path\" 2>/dev/null || exit 3\n\
             count=0\n\
             for entry in * .[!.]* ..?*; do\n\
               [ \"$count\" -ge {max} ] && break\n\
               [ -e \"$entry\" ] || continue\n\
               name=${{entry##*/}}\n\
               case \"$name\" in *[[:cntrl:]]*) continue;; esac\n\
               if [ -d \"$entry\" ]; then printf 'D\\t%s\\n' \"$name\"; else printf 'F\\t%s\\n' \"$name\"; fi\n\
               count=$((count + 1))\n\
             done",
            setup = remote_path_setup(&path),
            max = MAX_DIR_ENTRIES,
        );
        let output = run_output(ssh_command(&host, &remote_shell_script(&script)))?;
        if !output.status.success() {
            return Err(match output.status.code() {
                Some(3) => "远端目录不存在或不可访问".into(),
                _ => output_error(&output),
            });
        }
        let mut entries: Vec<RemoteDirEntry> = output_text(&output)
            .lines()
            .filter_map(|line| {
                let (kind, name) = line.split_once('\t')?;
                if name.is_empty() || name == "." || name == ".." {
                    return None;
                }
                let child = if path.ends_with('/') {
                    format!("{path}{name}")
                } else {
                    format!("{path}/{name}")
                };
                Some(RemoteDirEntry {
                    name: name.to_string(),
                    path: child,
                    is_dir: kind == "D",
                })
            })
            .take(MAX_DIR_ENTRIES)
            .collect();
        entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        Ok(entries)
    })
    .await
    .map_err(|error| format!("浏览远端目录任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_path_resolve(
    app: AppHandle,
    host_id: String,
    path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let host = find_host(&app, &host_id)?;
        let path = normalize_remote_path(&path)?;
        // pwd -P 取物理路径：远端会话头记录的是 omp 进程的 cwd（物理路径），
        // 项目登记必须与它同形，侧栏分组键才对得上；`$PWD` 在符号链接下是逻辑路径。
        let script = format!(
            "{}\ncd \"$_omp_path\" 2>/dev/null || exit 3\npwd -P",
            remote_path_setup(&path)
        );
        let output = run_output(ssh_command(&host, &remote_shell_script(&script)))?;
        if !output.status.success() {
            return Err(match output.status.code() {
                Some(3) => "远端目录不存在或不可访问".into(),
                _ => output_error(&output),
            });
        }
        Ok(output_text(&output).trim().to_string())
    })
    .await
    .map_err(|error| format!("解析远端路径任务异常：{error}"))?
}

#[tauri::command]
pub async fn remote_host_import_ssh_config() -> Result<Vec<SshConfigHost>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .ok_or_else(|| "无法定位用户目录".to_string())?;
        let path = PathBuf::from(home).join(".ssh").join("config");
        let text = fs::read_to_string(path).unwrap_or_default();
        Ok(parse_ssh_config(&text))
    })
    .await
    .map_err(|error| format!("导入 SSH 配置任务异常：{error}"))?
}

fn parse_ssh_config(text: &str) -> Vec<SshConfigHost> {
    let mut aliases: Vec<String> = Vec::new();
    let mut hostname = String::new();
    let mut user = None;
    let mut port = 22;
    let mut identity = None;
    let mut result = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, value)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let key = key.to_ascii_lowercase();
        let value = value.trim();
        match key.as_str() {
            "host" => {
                if !aliases.is_empty() {
                    push_ssh_host(
                        &mut result,
                        &aliases,
                        &hostname,
                        user.take(),
                        port,
                        identity.take(),
                    );
                }
                aliases = value.split_whitespace().map(str::to_string).collect();
                hostname.clear();
                port = 22;
            }
            "hostname" => hostname = value.to_string(),
            "user" => user = Some(value.to_string()),
            "port" => port = value.parse().unwrap_or(22),
            "identityfile" => identity = Some(value.to_string()),
            _ => {}
        }
    }
    if !aliases.is_empty() {
        push_ssh_host(&mut result, &aliases, &hostname, user, port, identity);
    }
    result
}

fn push_ssh_host(
    result: &mut Vec<SshConfigHost>,
    aliases: &[String],
    hostname: &str,
    user: Option<String>,
    port: u16,
    identity: Option<String>,
) {
    for alias in aliases {
        if alias.contains(['*', '?', '!']) {
            continue;
        }
        result.push(SshConfigHost {
            alias: alias.clone(),
            host: if hostname.is_empty() {
                alias.clone()
            } else {
                hostname.to_string()
            },
            user: user.clone(),
            port,
            identity_file: identity.clone(),
        });
    }
}

pub fn workspace_lock_key(workspace: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(workspace.as_bytes());
    digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn lock_root() -> &'static str {
    "$HOME/.omp/agent/locks"
}

pub fn lock_dir(workspace: &str) -> String {
    format!("{}/{}.lock", lock_root(), workspace_lock_key(workspace))
}

/// 串行化同一工作区的锁操作。guard 只含 PID，清理前先确认持有者已死亡，绝不删除活跃 guard。
/// 不依赖 flock / Python，适配仅带基础 coreutils 的远端环境；崩溃残留由后继持有者回收。
pub(crate) fn lease_guard_script() -> &'static str {
    "_omp_lease_guard=\"$lock.guard\"\n\
     _omp_lease_lock() {\n\
       _omp_guard_wait=0\n\
       while ! mkdir \"$_omp_lease_guard\" 2>/dev/null; do\n\
         _omp_guard_pid=$(cat \"$_omp_lease_guard/pid\" 2>/dev/null)\n\
         case \"$_omp_guard_pid\" in (*[!0-9]*|'') _omp_guard_pid='';; esac\n\
         if [ -n \"$_omp_guard_pid\" ] && ! kill -0 \"$_omp_guard_pid\" 2>/dev/null && mkdir \"$_omp_lease_guard.reap\" 2>/dev/null; then\n\
           _omp_reap_pid=$(cat \"$_omp_lease_guard/pid\" 2>/dev/null)\n\
           case \"$_omp_reap_pid\" in (*[!0-9]*|'') _omp_reap_pid='';; esac\n\
           if [ -n \"$_omp_reap_pid\" ] && [ \"$_omp_reap_pid\" = \"$_omp_guard_pid\" ] && ! kill -0 \"$_omp_reap_pid\" 2>/dev/null; then\n\
             _omp_stale_guard=\"$_omp_lease_guard.stale.$$.$RANDOM\"\n\
             if mv \"$_omp_lease_guard\" \"$_omp_stale_guard\" 2>/dev/null; then rm -rf \"$_omp_stale_guard\"; fi\n\
           fi\n\
           rmdir \"$_omp_lease_guard.reap\" 2>/dev/null || true\n\
         fi\n\
         _omp_guard_wait=$((_omp_guard_wait + 1))\n\
         [ \"$_omp_guard_wait\" -lt 400 ] || return 14\n\
         sleep 0.05\n\
       done\n\
       _omp_lease_owned=1\n\
       printf '%s' $$ > \"$_omp_lease_guard/pid\" || { _omp_lease_owned=0; rmdir \"$_omp_lease_guard\" 2>/dev/null || true; return 14; }\n\
     }\n\
     _omp_lease_unlock() {\n\
       [ \"${_omp_lease_owned:-0}\" = 1 ] || return 0\n\
       _omp_lease_owned=0\n\
       if [ \"$(cat \"$_omp_lease_guard/pid\" 2>/dev/null)\" = \"$$\" ]; then rm -f \"$_omp_lease_guard/pid\"; fi\n\
       rmdir \"$_omp_lease_guard\" 2>/dev/null || true\n\
     }"
}

pub fn acquire_script(
    workspace: &str,
    owner_json: &str,
    owner_token: &str,
) -> Result<String, String> {
    let lock = lock_dir(workspace);
    let owner = shell_quote(owner_json);
    let token = shell_quote(owner_token);
    Ok(format!(
        "{guard}\n_omp_lease_lock || exit 14\n\
         if mkdir \"$lock\" 2>/dev/null; then\n\
           printf '%s' $$ > \"$lock/pid\" || exit 13\n\
           printf '%s' \"$(ps -p $$ -o lstart= 2>/dev/null || true)\" > \"$lock/start\" || exit 13\n\
           printf '%s' {owner} > \"$lock/owner.json\" || exit 13\n\
           printf '%s' {token} > \"$lock/token\" || exit 13\n\
           printf 'acquired\\n'\n\
           exit 0\n\
         fi\n\
         pid=$(cat \"$lock/pid\" 2>/dev/null)\n\
         case \"$pid\" in (*[!0-9]*|'') pid='';; (*) ;; esac\n\
         if [ -z \"$pid\" ]; then\n\
           if [ -f \"$lock/owner.json\" ]; then printf 'busy\\tinitializing\\n'; exit 11; else printf 'stale\\tmissing-owner\\n'; exit 12; fi\n\
         fi\n\
         if [ \"$(ps -p \"$pid\" -o lstart= 2>/dev/null)\" = \"$(cat \"$lock/start\" 2>/dev/null)\" ] && kill -0 \"$pid\" 2>/dev/null; then\n\
           printf 'busy\\t%s\\n' \"$pid\"\n\
           exit 11\n\
         fi\n\
         if kill -0 \"$pid\" 2>/dev/null; then\n\
           printf 'busy\\t%s\\n' \"$pid\"\n\
           exit 11\n\
         fi\n\
         if [ ! -f \"$lock/owner.json\" ]; then\n\
           printf 'stale\\tmissing-owner\\n'\n\
           exit 12\n\
         fi\n\
         owner=$(cat \"$lock/owner.json\" 2>/dev/null)\n\
         printf 'stale\\t%s\\n' \"$owner\"\n\
         exit 12",
        guard = format!("lock={lock}\numask 077\n{tree}\nmkdir -p {root} || exit 10\n{guard}\ntrap '_omp_lease_unlock' EXIT", tree = terminate_process_tree_script(), root = lock_root(), guard = lease_guard_script()),
    ))
}

/// 取租约的退出码语义（与 acquire_script 一致）。
const LEASE_EXIT_BUSY: i32 = 11;
const LEASE_EXIT_STALE: i32 = 12;

/// 取租约失败的三种语义：忙（别的会话持有）、残留锁（持锁进程已死）、其他失败。
#[derive(Debug)]
pub enum LeaseError {
    /// 锁被活着的进程持有。
    Busy(String),
    /// 锁是残留的（持锁进程已死）——只能由用户确认后接管。
    Stale,
    /// SSH 或脚本本身失败。
    Failed(String),
}

/// 取得远端工作区租约。
///
/// busy（11）时**重试**若干次：重开会话时旧会话的清理是异步的（前端 dispose
/// 不等远端释放），旧租约往往在几百毫秒后才消失。立刻报「另一台 ompDesktop
/// 正在使用」是假阳性——持有者多半就是本机刚关掉的那个会话。
/// stale（12）不重试：那是残留锁，只能由用户确认后接管。
pub fn acquire_lease(
    host: &RemoteHost,
    workspace: &str,
    owner_json: &str,
    owner_token: &str,
) -> Result<(), LeaseError> {
    let script = remote_shell_script(
        &acquire_script(workspace, owner_json, owner_token).map_err(LeaseError::Failed)?,
    );
    acquire_lease_with(|| match run_output(ssh_command(host, &script)) {
        Ok(output) => Ok((output.status.code(), output_text(&output))),
        Err(error) => Err(error),
    })
}

/// 取租约的重试循环。`run` 跑一次脚本，返回 (退出码, 标准输出)。
///
/// 抽成闭包是为了能在不连 SSH 的情况下测重试与分类（见 tests）。
fn acquire_lease_with<F>(mut run: F) -> Result<(), LeaseError>
where
    F: FnMut() -> Result<(Option<i32>, String), String>,
{
    const RETRIES: u32 = 8;
    let mut last = String::new();
    for attempt in 0..RETRIES {
        let (code, text) = run().map_err(LeaseError::Failed)?;
        match code {
            Some(0) => return Ok(()),
            Some(LEASE_EXIT_BUSY) => {
                last = text.trim().to_string();
                if attempt + 1 < RETRIES {
                    // 退避 100→700ms：旧会话的远端清理要过 SSH，窗口通常在 1 秒内。
                    std::thread::sleep(std::time::Duration::from_millis(
                        100 * (attempt + 1) as u64,
                    ));
                    continue;
                }
            }
            Some(LEASE_EXIT_STALE) => return Err(LeaseError::Stale),
            _ => return Err(LeaseError::Failed(format!("取得工作区锁失败：{text}"))),
        }
    }
    Err(LeaseError::Busy(last))
}

fn release_dir_script(lock: &str, owner_token: &str) -> String {
    let lock = lock.to_string();
    let token = shell_quote(owner_token);
    format!(
        "lock={lock}\n{guard}\ntrap '_omp_lease_unlock' EXIT\n_omp_lease_lock || exit 14\n\
         current=$(cat \"$lock/token\" 2>/dev/null)\n\
         [ \"$current\" = {token} ] || exit 0\n\
         _omp_lock_snapshot=\"$lock.release.$$.$RANDOM\"\n\
         mv \"$lock\" \"$_omp_lock_snapshot\" 2>/dev/null || exit 0\n\
         rm -rf \"$_omp_lock_snapshot\"\n\
         exit 0",
        guard = lease_guard_script(),
    )
}

pub fn release_script(workspace: &str, owner_token: &str) -> String {
    release_dir_script(&lock_dir(workspace), owner_token)
}

pub(crate) fn release_session_commands() -> String {
    format!(
        "_omp_release_session() {{\n\
           _omp_lease_lock || return 14\n\
           [ \"$(cat \"$lock/token\" 2>/dev/null)\" = \"$token\" ] || {{ _omp_lease_unlock; return 0; }}\n\
           _omp_lock_snapshot=\"$lock.release.$$.$RANDOM\"\n\
           mv \"$lock\" \"$_omp_lock_snapshot\" 2>/dev/null || {{ _omp_lease_unlock; return 0; }}\n\
           rm -rf \"$_omp_lock_snapshot\"\n\
           _omp_lease_unlock\n\
         }}"
    )
}

/// 把 `~/...` 在远端展开；普通参数不能用这个 helper。
pub fn remote_path_setup(path: &str) -> String {
    let p = shell_quote(path);
    format!("_omp_path={p}\ncase \"$_omp_path\" in \"~\") _omp_path=\"$HOME\";; \"~/\"*) _omp_path=\"$HOME/${{_omp_path#\\~/}}\";; esac")
}

pub fn workspace_exists(host: &RemoteHost, workspace: &str) -> Result<bool, String> {
    let script = format!("{}\ntest -d \"$_omp_path\"", remote_path_setup(workspace));
    Ok(
        run_output(ssh_command(host, &remote_shell_script(&script)))?
            .status
            .success(),
    )
}

pub fn write_remote_text(host: &RemoteHost, path: &str, content: &str) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    let p = shell_quote(&path);
    let script = format!(
        "umask 077\n\
         mkdir -p \"$HOME/.omp/agent/session-injects\"\n\
         p={p}\n\
         case \"$p\" in \"~/\"*) p=\"$HOME/${{p#\\~/}}\";; esac\n\
         tmp=$(mktemp \"$(dirname \"$p\")/.ompdesktop.XXXXXX\") || exit 3\n\
         trap 'rm -f \"$tmp\"' EXIT\n\
         cat > \"$tmp\"\n\
         chmod 600 \"$tmp\" 2>/dev/null || true\n\
         mv -f \"$tmp\" \"$p\"\n\
         trap - EXIT"
    );
    let output = run_output_with_input(
        ssh_command(host, &remote_shell_script(&script)),
        content.as_bytes().to_vec(),
    )?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!("上传远端注入文件失败：{}", output_error(&output)))
    }
}

pub fn remove_remote_text(host: &RemoteHost, path: &str) -> Result<(), String> {
    let path = normalize_remote_path(path)?;
    let p = shell_quote(&path);
    let script = format!(
        "p={p}\n\
         case \"$p\" in \"~/\"*) p=\"$HOME/${{p#\\~/}}\";; esac\n\
         rm -f \"$p\" 2>/dev/null"
    );
    let output = run_output(ssh_command(host, &remote_shell_script(&script)))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!("删除远端注入文件失败：{}", output_error(&output)))
    }
}

pub fn device_id<R: Runtime>(app: &AppHandle<R>) -> Result<String, String> {
    Ok(load(app)?.device_id)
}

pub fn canonical_workspace_script(workspace: &str) -> Result<String, String> {
    let path = normalize_remote_path(workspace)?;
    Ok(format!(
        "{}\ncd \"$_omp_path\" && pwd -P",
        remote_path_setup(&path)
    ))
}

pub fn canonical_workspace(host: &RemoteHost, workspace: &str) -> Result<String, String> {
    let output = run_output(ssh_command(
        host,
        &remote_shell_script(&canonical_workspace_script(workspace)?),
    ))?;
    if !output.status.success() {
        return Err(format!(
            "无法规范化远端工作区路径：{}",
            output_error(&output)
        ));
    }
    let canonical = output_text(&output);
    let canonical = canonical.trim_end_matches(['\r', '\n']);
    if !canonical.starts_with('/') || canonical.contains(['\0', '\n', '\r']) {
        return Err("远端工作区路径规范化结果无效".into());
    }
    Ok(canonical.to_string())
}

/// 在远端 shell 中递归终止进程树；每次调用使用子 shell，避免递归时覆盖父层变量。
pub(crate) fn terminate_process_tree_script() -> &'static str {
    "_omp_signal_tree() (\n\
       root=$1\n\
       sig=$2\n\
       children=$(ps -eo pid=,ppid= 2>/dev/null | awk -v root=\"$root\" '$2 == root { print $1 }')\n\
       for child in $children; do _omp_signal_tree \"$child\" \"$sig\"; done\n\
       kill -s \"$sig\" \"$root\" 2>/dev/null || true\n\
     )"
}

/// 停止前先按 owner token 终止远端 omp；本机 ssh 被 Job 杀掉不会替远端收尾。
pub fn cleanup_lease(host: &RemoteHost, workspace: &str, owner_token: &str) -> Result<(), String> {
    let script = cleanup_script(workspace, owner_token);
    let output = run_output(ssh_command(host, &remote_shell_script(&script))).map_err(|error| {
        log::warn!(
            "清理远端工作区锁失败 host={} workspace={workspace}: {error}",
            host.name
        );
        error
    })?;
    if output.status.success() {
        Ok(())
    } else {
        let error = format!(
            "清理远端工作区锁失败 host={} workspace={workspace} 退出码={:?}: {}",
            host.name,
            output.status.code(),
            output_error(&output)
        );
        log::warn!("{error}");
        Err(error)
    }
}

fn cleanup_script(workspace: &str, owner_token: &str) -> String {
    let lock = lock_dir(workspace);
    let token = shell_quote(owner_token);
    format!(
        "lock={lock}\n{tree}\n{guard}\ntrap '_omp_lease_unlock' EXIT\n_omp_lease_lock || exit 14\n\
         current=$(cat \"$lock/token\" 2>/dev/null)\n\
         [ \"$current\" = {token} ] || exit 0\n\
         pid=$(cat \"$lock/pid\" 2>/dev/null)\n\
         case \"$pid\" in (*[!0-9]*|'') pid='';; (*) ;; esac\n\
        if [ -n \"$pid\" ] && kill -0 \"$pid\" 2>/dev/null; then\n\
           if [ \"$(ps -p \"$pid\" -o lstart= 2>/dev/null)\" != \"$(cat \"$lock/start\" 2>/dev/null)\" ]; then\n\
             if [ -f \"$lock/start\" ]; then exit 6; fi\n\
           fi\n\
           args=$(ps -p \"$pid\" -o args= 2>/dev/null)\n\
           case \"$args\" in (*omp*--mode*rpc*) ;; (*) exit 6;; esac\n\
         fi\n\
         _omp_lock_snapshot=\"$lock.release.$$.$RANDOM\"\n\
         mv \"$lock\" \"$_omp_lock_snapshot\" 2>/dev/null || exit 0\n\
         pid=$(cat \"$_omp_lock_snapshot/pid\" 2>/dev/null)\n\
         case \"$pid\" in (*[!0-9]*|'') pid='';; (*) ;; esac\n\
         if [ -n \"$pid\" ] && kill -0 \"$pid\" 2>/dev/null; then\n\
           if [ \"$(ps -p \"$pid\" -o lstart= 2>/dev/null)\" != \"$(cat \"$_omp_lock_snapshot/start\" 2>/dev/null)\" ]; then\n\
             if [ -f \"$_omp_lock_snapshot/start\" ]; then [ ! -e \"$lock\" ] && mv \"$_omp_lock_snapshot\" \"$lock\"; exit 6; fi\n\
           fi\n\
           args=$(ps -p \"$pid\" -o args= 2>/dev/null)\n\
           case \"$args\" in (*omp*--mode*rpc*) ;; (*) [ ! -e \"$lock\" ] && mv \"$_omp_lock_snapshot\" \"$lock\"; exit 6;; esac\n\
           _omp_signal_tree \"$pid\" TERM\n\
           kill \"$pid\" 2>/dev/null || {{ [ ! -e \"$lock\" ] && mv \"$_omp_lock_snapshot\" \"$lock\"; exit 5; }}\n\
           i=0\n\
           while [ \"$i\" -lt 40 ] && kill -0 \"$pid\" 2>/dev/null; do sleep 0.05; i=$((i + 1)); done\n\
           _omp_signal_tree \"$pid\" KILL\n\
           kill -9 \"$pid\" 2>/dev/null || true\n\
         fi\n\
         rm -rf \"$_omp_lock_snapshot\"\n\
         exit 0",
        tree = terminate_process_tree_script(),
        guard = lease_guard_script(),
    )
}

/// 强制接管只清理已确认不活跃的锁；活跃 PID 一律拒绝。
pub fn force_release_lease(host: &RemoteHost, workspace: &str) -> Result<(), String> {
    let script = force_release_script(workspace);
    let output = run_output(ssh_command(host, &remote_shell_script(&script)))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "工作区仍有活跃会话（PID {}），不能强制接管",
            output_text(&output).trim()
        ))
    }
}

fn force_release_script(workspace: &str) -> String {
    let lock = lock_dir(workspace);
    format!(
        "lock={lock}\n{guard}\ntrap '_omp_lease_unlock' EXIT\n_omp_lease_lock || exit 14\n\
         if [ ! -d \"$lock\" ]; then exit 0; fi\n\
         pid=$(cat \"$lock/pid\" 2>/dev/null)\n\
         case \"$pid\" in (*[!0-9]*|'') pid='';; (*) ;; esac\n\
         if [ -f \"$lock/owner.json\" ]; then\n\
           if [ -z \"$pid\" ]; then printf 'busy\\tinitializing\\n'; exit 11; fi\n\
           if kill -0 \"$pid\" 2>/dev/null && {{ [ ! -f \"$lock/start\" ] || [ \"$(ps -p \"$pid\" -o lstart= 2>/dev/null)\" = \"$(cat \"$lock/start\" 2>/dev/null)\" ]; }}; then\n\
             printf 'busy\\t%s\\n' \"$pid\"\n             exit 11\n\
           fi\n\
         fi\n\
         _omp_lock_snapshot=\"$lock.force.$$.$RANDOM\"\n\
         mv \"$lock\" \"$_omp_lock_snapshot\" 2>/dev/null || exit 0\n\
         pid=$(cat \"$_omp_lock_snapshot/pid\" 2>/dev/null)\n\
         case \"$pid\" in (*[!0-9]*|'') pid='';; (*) ;; esac\n\
         if [ -f \"$_omp_lock_snapshot/owner.json\" ]; then\n\
           if [ -z \"$pid\" ]; then [ ! -e \"$lock\" ] && mv \"$_omp_lock_snapshot\" \"$lock\"; printf 'busy\\tinitializing\\n'; exit 11; fi\n\
           if kill -0 \"$pid\" 2>/dev/null && {{ [ ! -f \"$_omp_lock_snapshot/start\" ] || [ \"$(ps -p \"$pid\" -o lstart= 2>/dev/null)\" = \"$(cat \"$_omp_lock_snapshot/start\" 2>/dev/null)\" ]; }}; then\n\
             if [ ! -e \"$lock\" ]; then mv \"$_omp_lock_snapshot\" \"$lock\"; fi\n\
             printf 'busy\\t%s\\n' \"$pid\"\n\
             exit 11\n\
           fi\n\
         fi\n\
         owner=$(cat \"$_omp_lock_snapshot/owner.json\" 2>/dev/null)\n\
         printf 'released\\t%s\\n' \"$owner\"\n\
         rm -rf \"$_omp_lock_snapshot\"\n\
         exit 0",
        guard = lease_guard_script(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_path_rejects_relative_and_control_characters() {
        assert!(normalize_remote_path("~/app").is_ok());
        assert!(normalize_remote_path("~/.omp/agent/session-injects/x.txt").is_ok());
        assert!(normalize_remote_path("/srv/app").is_ok());
        assert!(normalize_remote_path("app").is_err());
        assert!(normalize_remote_path("$HOME/.omp/agent/x").is_err());
        assert!(normalize_remote_path("/srv/app\nrm -rf /").is_err());
    }

    #[test]
    fn run_output_drains_large_pipes_while_waiting() {
        let mut command = Command::new("sh");
        command.arg("-c").arg("head -c 200000 /dev/zero");
        let output = run_output(command).unwrap();
        assert_eq!(output.stdout.len(), 200_000);
    }

    #[test]
    fn run_output_with_input_writes_stdin_and_collects_stdout() {
        let mut command = Command::new("sh");
        command.arg("-c").arg("head -c 12");
        let output = run_output_with_input_timeout(
            command,
            Some(b"remote-input".to_vec()),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(output.stdout, b"remote-input");
    }

    #[test]
    fn run_output_with_input_times_out_without_hanging() {
        let mut command = Command::new("sh");
        command.arg("-c").arg("sleep 5");
        let error =
            run_output_with_input_timeout(command, None, Duration::from_millis(50)).unwrap_err();
        assert!(error.contains("超时"), "{error}");
    }

    #[test]
    fn shell_quote_escapes_single_quotes() {
        assert_eq!(shell_quote("/tmp/it's here"), "'/tmp/it'\\''s here'");
    }

    #[test]
    fn ssh_config_import_keeps_aliases_and_skips_patterns() {
        let hosts = parse_ssh_config(
            "Host dev prod\n  HostName example.com\n  User deploy\n  Port 2222\nHost *\n  User ignored\n",
        );
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "dev");
        assert_eq!(hosts[0].host, "example.com");
        assert_eq!(hosts[0].user.as_deref(), Some("deploy"));
        assert_eq!(hosts[0].port, 2222);
    }

    #[test]
    fn version_comparison_handles_omp_prefix() {
        assert_eq!(version_tuple("omp/19.3.0"), Some((19, 3, 0)));
        assert!(version_tuple("18.14.0") < version_tuple("18.14.1"));
    }

    #[test]
    fn workspace_lock_is_stable_and_not_the_raw_path() {
        assert_eq!(
            workspace_lock_key("/srv/app"),
            workspace_lock_key("/srv/app")
        );
        assert_ne!(workspace_lock_key("/srv/app"), "/srv/app");
    }

    struct LeaseFixture {
        home: PathBuf,
        workspace: String,
    }

    impl LeaseFixture {
        fn new() -> Self {
            static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let nonce = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let home = std::env::temp_dir().join(format!(
                "omp-lease-test-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                nonce
            ));
            let fixture = Self {
                home,
                workspace: "/srv/omp-test".into(),
            };
            fs::create_dir_all(&fixture.home).unwrap();
            fixture
        }

        fn lock(&self) -> PathBuf {
            self.home
                .join(".omp/agent/locks")
                .join(format!("{}.lock", workspace_lock_key(&self.workspace)))
        }

        fn seed_owner(&self, owner: &str) {
            fs::create_dir_all(self.lock()).unwrap();
            fs::write(self.lock().join("owner.json"), owner).unwrap();
        }

        fn spawn_shell(&self, script: &str) -> (std::process::Child, String, String) {
            let mut holder = Command::new("sh")
                .arg("-c")
                .arg(format!("{script} & child=$!; printf '%s\\n' \"$child\"; ps -p \"$child\" -o lstart=; wait \"$child\""))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            use std::io::BufRead;
            let mut lines = std::io::BufReader::new(holder.stdout.take().unwrap()).lines();
            let pid = lines.next().unwrap().unwrap().trim().to_string();
            let start = lines.next().unwrap().unwrap();
            assert!(
                !pid.is_empty() && !start.trim().is_empty(),
                "测试 shell 未启动"
            );
            (holder, pid, start)
        }

        fn seed_live_pid(&self, pid: &str, start: &str) {
            fs::write(self.lock().join("pid"), pid).unwrap();
            fs::write(self.lock().join("start"), start).unwrap();
        }

        fn seed_mismatched_pid(&self, pid: &str) {
            fs::write(self.lock().join("pid"), pid).unwrap();
            fs::write(self.lock().join("start"), "snapshot-start").unwrap();
        }

        fn run(&self, script: &str) -> Output {
            Command::new("sh")
                .arg("-c")
                .arg(script)
                .env("HOME", self.home.to_string_lossy().replace('\\', "/"))
                .output()
                .unwrap()
        }
    }

    impl Drop for LeaseFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.home);
        }
    }

    fn assert_exit(output: &Output, code: i32) {
        assert_eq!(
            output.status.code(),
            Some(code),
            "stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn lease_scripts_acquire_and_owner_release() {
        let fixture = LeaseFixture::new();
        let owner = r#"{"deviceId":"owner-a"}"#;
        let acquired =
            fixture.run(&acquire_script(&fixture.workspace, owner, "session-a").unwrap());
        assert_exit(&acquired, 0);
        assert_eq!(acquired.stdout, b"acquired\n");
        assert_eq!(
            fs::read_to_string(fixture.lock().join("owner.json")).unwrap(),
            owner
        );
        assert!(fixture.lock().join("pid").is_file());
        assert_eq!(
            fs::read_to_string(fixture.lock().join("token")).unwrap(),
            "session-a"
        );

        assert_exit(
            &fixture.run(&release_script(&fixture.workspace, "session-a")),
            0,
        );
        assert!(!fixture.lock().exists());
    }

    #[test]
    #[cfg_attr(
        windows,
        ignore = "Git Bash 无法稳定查看原生进程 PID；POSIX 远端脚本由 Unix 测试覆盖"
    )]
    fn lease_scripts_reject_lock_held_by_live_pid() {
        let fixture = LeaseFixture::new();
        let (mut holder, pid, start) = fixture.spawn_shell("sleep 30");
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fixture.seed_live_pid(&pid, &start);

        let output = fixture.run(
            &acquire_script(&fixture.workspace, r#"{"deviceId":"owner-b"}"#, "session-b").unwrap(),
        );
        let _ = Command::new("sh")
            .arg("-c")
            .arg(format!("kill {} 2>/dev/null || true", pid.trim()))
            .status();
        let _ = holder.wait();
        assert_exit(&output, 11);
        assert_eq!(output.stdout, format!("busy\t{}", pid).as_bytes());
        assert!(fixture.lock().exists());
    }

    #[test]
    fn lease_scripts_report_stale_lock_with_dead_pid() {
        let fixture = LeaseFixture::new();
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fs::write(fixture.lock().join("pid"), "99999999").unwrap();

        let output = fixture.run(
            &acquire_script(&fixture.workspace, r#"{"deviceId":"owner-b"}"#, "session-b").unwrap(),
        );
        assert_exit(&output, 12);
        assert_eq!(
            output.stdout,
            format!("stale\t{}\n", r#"{"deviceId":"owner-a"}"#).as_bytes()
        );
        assert!(fixture.lock().exists());
    }

    #[test]
    fn lease_scripts_non_owner_release_keeps_lock() {
        let fixture = LeaseFixture::new();
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fs::write(fixture.lock().join("pid"), "99999999").unwrap();

        assert_exit(
            &fixture.run(&release_script(&fixture.workspace, "session-b")),
            0,
        );
        assert_eq!(
            fs::read_to_string(fixture.lock().join("owner.json")).unwrap(),
            r#"{"deviceId":"owner-a"}"#
        );
        assert!(fixture.lock().join("pid").exists());
    }

    #[test]
    fn lease_scripts_treat_owner_without_pid_as_busy() {
        for pid in [None, Some("not-a-pid")] {
            let fixture = LeaseFixture::new();
            fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
            fs::write(fixture.lock().join("token"), "session-a").unwrap();
            if let Some(pid) = pid {
                fs::write(fixture.lock().join("pid"), pid).unwrap();
            }

            let acquire = fixture.run(
                &acquire_script(&fixture.workspace, r#"{"deviceId":"owner-b"}"#, "session-b")
                    .unwrap(),
            );
            assert_exit(&acquire, 11);
            assert_eq!(acquire.stdout, b"busy\tinitializing\n");
            let force = fixture.run(&force_release_script(&fixture.workspace));
            assert_exit(&force, 11);
            assert_eq!(force.stdout, b"busy\tinitializing\n");
            assert_eq!(
                fs::read_to_string(fixture.lock().join("token")).unwrap(),
                "session-a"
            );
        }
    }

    /// busy 时必须重试：旧会话的远端清理是异步的，立刻取锁会假报「另一台在用」。
    #[test]
    fn lease_acquire_retries_while_busy_then_succeeds() {
        let mut calls = 0;
        let result = acquire_lease_with(|| {
            calls += 1;
            if calls < 3 {
                Ok((Some(LEASE_EXIT_BUSY), "busy\t1234\n".to_string()))
            } else {
                Ok((Some(0), "acquired\n".to_string()))
            }
        });
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(calls, 3);
    }

    /// stale 不重试：残留锁只能由用户确认后接管，反复重试没有意义。
    #[test]
    fn lease_acquire_does_not_retry_stale_lock() {
        let mut calls = 0;
        let result = acquire_lease_with(|| {
            calls += 1;
            Ok((Some(LEASE_EXIT_STALE), "stale\t{}\n".to_string()))
        });
        assert!(matches!(result, Err(LeaseError::Stale)), "{result:?}");
        assert_eq!(calls, 1);
    }

    /// 一直 busy 时重试到上限再报错，并把持有者信息带回去。
    #[test]
    fn lease_acquire_gives_up_after_retries_with_holder_detail() {
        let mut calls = 0;
        let result = acquire_lease_with(|| {
            calls += 1;
            Ok((Some(LEASE_EXIT_BUSY), "busy\t4242\n".to_string()))
        });
        match result {
            Err(LeaseError::Busy(detail)) => assert!(detail.contains("4242"), "{detail}"),
            other => panic!("期望 Busy，实际 {other:?}"),
        }
        assert!(calls > 1, "busy 应该重试过");
    }

    /// 脚本本身失败（SSH 断了之类）不重试：重试只是把同一个错误重复几次。
    #[test]
    fn lease_acquire_reports_script_failure_without_retry() {
        let mut calls = 0;
        let result = acquire_lease_with(|| {
            calls += 1;
            Ok((Some(255), "ssh: connect failed".to_string()))
        });
        assert!(matches!(result, Err(LeaseError::Failed(_))), "{result:?}");
        assert_eq!(calls, 1);
    }

    #[test]
    #[cfg_attr(
        windows,
        ignore = "Git Bash 无法稳定查看原生进程 PID；POSIX 远端脚本由 Unix 测试覆盖"
    )]
    fn lease_cleanup_terminates_owned_process_and_releases() {
        let fixture = LeaseFixture::new();
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fs::write(fixture.lock().join("token"), "session-a").unwrap();
        let (mut holder, pid, start) =
            fixture.spawn_shell("bash -c \"exec -a 'omp --mode rpc-ui' sleep 30\"");
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fixture.seed_live_pid(&pid, &start);

        assert_exit(
            &fixture.run(&cleanup_script(&fixture.workspace, "session-a")),
            0,
        );
        let status = Command::new("sh")
            .arg("-c")
            .arg(format!("kill -0 {} 2>/dev/null", pid.trim()))
            .status();
        assert_eq!(status.unwrap().code(), Some(1));
        assert!(!fixture.lock().exists());
        let _ = holder.wait();
    }

    #[test]
    #[cfg_attr(
        windows,
        ignore = "Git Bash 无法稳定查看原生进程 PID；POSIX 远端脚本由 Unix 测试覆盖"
    )]
    fn lease_cleanup_terminates_owned_process_tree_and_releases() {
        let fixture = LeaseFixture::new();
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fs::write(&fixture.lock().join("token"), "session-a").unwrap();
        let (mut holder, pid, start) = fixture.spawn_shell("sh -c 'sleep 30 & wait'");
        fixture.seed_live_pid(&pid, &start);
        let child = Command::new("sh")
            .arg("-c")
            .arg(format!(
                "ps -eo pid=,ppid= | awk -v p={pid} '$2 == p {{print $1}}'"
            ))
            .output()
            .unwrap();
        let descendant = String::from_utf8_lossy(&child.stdout).trim().to_string();
        assert!(!descendant.is_empty(), "测试必须真实启动子进程");

        assert_exit(
            &fixture.run(&cleanup_script(&fixture.workspace, "session-a")),
            0,
        );
        let status = Command::new("sh")
            .arg("-c")
            .arg(format!("kill -0 {} 2>/dev/null", pid.trim()))
            .status();
        assert_eq!(status.unwrap().code(), Some(1));
        let descendant = Command::new("sh")
            .arg("-c")
            .arg(format!("kill -0 {descendant} 2>/dev/null"))
            .status();
        assert_eq!(descendant.unwrap().code(), Some(1));
        assert!(!fixture.lock().exists());
        let _ = holder.wait();
    }

    #[test]
    #[cfg_attr(
        windows,
        ignore = "Git Bash 无法稳定查看原生进程 PID；POSIX 远端脚本由 Unix 测试覆盖"
    )]
    fn lease_cleanup_refuses_reused_pid_of_unrelated_process() {
        let fixture = LeaseFixture::new();
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fs::write(fixture.lock().join("token"), "session-a").unwrap();
        let (mut holder, pid, _) = fixture.spawn_shell("sleep 30");
        fixture.seed_mismatched_pid(&pid);
        assert_exit(
            &fixture.run(&cleanup_script(&fixture.workspace, "session-a")),
            6,
        );
        assert!(Command::new("sh")
            .arg("-c")
            .arg(format!("kill -0 {pid} 2>/dev/null"))
            .status()
            .unwrap()
            .success());
        let _ = holder.kill();
        let _ = holder.wait();
        assert!(fixture.lock().exists());
    }

    #[test]
    #[cfg_attr(
        windows,
        ignore = "Git Bash 无法稳定查看原生进程 PID；POSIX 远端脚本由 Unix 测试覆盖"
    )]
    fn lease_cleanup_preserves_lock_taken_over_while_stopping() {
        let fixture = LeaseFixture::new();
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fs::write(fixture.lock().join("token"), "session-a").unwrap();
        let (mut holder, pid, start) =
            fixture.spawn_shell("bash -c \"exec -a 'omp --mode rpc-ui' sleep 30\"");
        fixture.seed_live_pid(&pid, &start);
        let lock = fixture.lock();
        let harness = format!(
            "_omp_checked=0\nkill() {{\n\
               if [ \"$1\" = -0 ]; then\n\
                 if [ \"$_omp_checked\" = 1 ]; then return 1; fi\n\
                 _omp_checked=1; return 0\n\
               fi\n\
               return 0\n\
             }}\nmv() {{\n\
               command mv \"$@\" || return $?\n\
               if [ \"$1\" = \"$lock\" ]; then\n\
                 mkdir \"$lock\"\n\
                 printf %s session-b > \"$lock/token\"\n\
                 printf %s '{{\"deviceId\":\"owner-b\"}}' > \"$lock/owner.json\"\n\
               fi\n\
             }}\n{}",
            cleanup_script(&fixture.workspace, "session-a"),
        );

        assert_exit(&fixture.run(&harness), 0);
        let _ = holder.kill();
        let _ = holder.wait();
        assert_eq!(fs::read_to_string(lock.join("token")).unwrap(), "session-b");
        assert_eq!(
            fs::read_to_string(lock.join("owner.json")).unwrap(),
            r#"{"deviceId":"owner-b"}"#
        );
    }

    #[test]
    fn lease_release_and_force_preserve_new_owner_created_during_snapshot() {
        for force in [false, true] {
            let fixture = LeaseFixture::new();
            fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
            fs::write(fixture.lock().join("token"), "session-a").unwrap();
            fs::write(fixture.lock().join("pid"), "99999999").unwrap();
            let lock = fixture.lock();
            let script = if force {
                force_release_script(&fixture.workspace)
            } else {
                release_script(&fixture.workspace, "session-a")
            };
            let harness = format!(
                "mv() {{\n\
                   command mv \"$@\" || return $?\n\
                   if [ \"$1\" = \"$lock\" ]; then\n\
                     mkdir \"$lock\"\n\
                     printf %s session-b > \"$lock/token\"\n\
                     printf %s '{{\"deviceId\":\"owner-b\"}}' > \"$lock/owner.json\"\n\
                   fi\n\
                 }}\n{}",
                script,
            );

            let output = fixture.run(&harness);
            assert_exit(&output, 0);
            assert_eq!(fs::read_to_string(lock.join("token")).unwrap(), "session-b");
            assert_eq!(
                fs::read_to_string(lock.join("owner.json")).unwrap(),
                r#"{"deviceId":"owner-b"}"#
            );
        }
    }

    #[test]
    fn remote_host_config_mutations_share_one_lock() {
        let lock = HOSTS_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        assert!(HOSTS_LOCK.try_lock().is_err());
        drop(lock);
        assert!(HOSTS_LOCK.try_lock().is_ok());
    }

    #[test]
    fn canonical_workspace_script_normalizes_tilde_and_real_path() {
        let fixture = LeaseFixture::new();
        fs::create_dir_all(fixture.home.join("app")).unwrap();
        let tilde = fixture.run(&canonical_workspace_script("~/app").unwrap());
        assert_exit(&tilde, 0);
        let canonical = String::from_utf8(tilde.stdout).unwrap();
        let canonical = canonical.trim();
        assert!(canonical.ends_with("/app"));
        assert!(canonical.starts_with('/'));
        assert_ne!(lock_dir("~/app"), lock_dir(canonical));
    }

    #[test]
    #[cfg_attr(
        windows,
        ignore = "Git Bash 无法稳定查看原生进程 PID；POSIX 远端脚本由 Unix 测试覆盖"
    )]
    fn force_release_script_rejects_live_pid() {
        let fixture = LeaseFixture::new();
        let (mut holder, pid, start) = fixture.spawn_shell("sleep 30");
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fixture.seed_live_pid(&pid, &start);

        let output = fixture.run(&force_release_script(&fixture.workspace));
        let _ = Command::new("sh")
            .arg("-c")
            .arg(format!("kill {} 2>/dev/null || true", pid.trim()))
            .status();
        let _ = holder.wait();
        assert_exit(&output, 11);
        assert_eq!(output.stdout, format!("busy\t{}", pid).as_bytes());
        assert!(fixture.lock().exists());
    }

    #[test]
    fn force_release_script_clears_dead_pid_lock() {
        let fixture = LeaseFixture::new();
        fixture.seed_owner(r#"{"deviceId":"owner-a"}"#);
        fs::write(fixture.lock().join("pid"), "99999999").unwrap();

        let output = fixture.run(&force_release_script(&fixture.workspace));
        assert_exit(&output, 0);
        assert_eq!(
            output.stdout,
            format!("released\t{}\n", r#"{"deviceId":"owner-a"}"#).as_bytes()
        );
        assert!(!fixture.lock().exists());
    }

    #[test]
    fn parse_keygen_fingerprint_handles_comment_and_bare_shapes() {
        assert_eq!(
            parse_keygen_fingerprint("256 SHA256:abc+/def= host.example.com (ED25519)"),
            Some(("ED25519".to_string(), "SHA256:abc+/def=".to_string()))
        );
        // 没有 comment 时只剩算法括号
        assert_eq!(
            parse_keygen_fingerprint("2048 SHA256:xyz= (RSA)"),
            Some(("RSA".to_string(), "SHA256:xyz=".to_string()))
        );
        assert_eq!(parse_keygen_fingerprint(""), None);
        assert_eq!(parse_keygen_fingerprint("no fingerprint here"), None);
    }

    #[test]
    fn known_host_entry_name_brackets_non_default_ports() {
        let host = RemoteHost {
            id: "h".into(),
            name: "n".into(),
            host: "example.com".into(),
            user: None,
            port: 22,
            identity_file: None,
            workspace: None,
            profile: None,
        };
        assert_eq!(known_host_entry_name(&host), "example.com");
        let mut custom = host.clone();
        custom.port = 2222;
        assert_eq!(known_host_entry_name(&custom), "[example.com]:2222");
    }

    #[test]
    fn hosts_file_serializes_no_credential_fields() {
        let host = RemoteHost {
            id: "host-1".into(),
            name: "服务器".into(),
            host: "example.com".into(),
            user: Some("deploy".into()),
            port: 22,
            identity_file: Some("~/.ssh/id_ed25519".into()),
            workspace: None,
            profile: None,
        };
        let file = RemoteHostsFile {
            device_id: "desktop-test".into(),
            hosts: vec![host],
        };
        let text = serde_json::to_string(&file).unwrap();
        for forbidden in ["password", "privateKey", "passphrase", "secret", "token"] {
            assert!(
                !text.to_lowercase().contains(&forbidden.to_lowercase()),
                "{forbidden} 不应出现在主机配置里：{text}"
            );
        }
    }
}
