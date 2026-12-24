//! 远程控制：把 omp 的 NDJSON 帧经自建 relay 转发给手机。
//!
//! ## 拓扑
//!
//! ```text
//!   手机浏览器 ──wss──> relay（你的服务器，托管手机页 + 纯管道转发）
//!                        ▲
//!                        │ 出站 wss（桌面端只外拨，永不开端口）
//!                   ompDesktop ──NDJSON 逐行──> omp --mode rpc
//! ```
//!
//! 桌面端**只外拨**。这是穿透 NAT 的唯一方式：本机在路由器后面，inbound 端口
//! 映射不可用；出站连接在无公网 IP、严格 NAT、公司防火墙下都能建立。
//!
//! ## 为什么自己建，而不是用 omp 自带的 collab
//!
//! omp 有完整的远程协作子系统（`collab/` + `wss://my.omp.sh`），但它的 host
//! 端 `CollabHost` 吃 `InteractiveModeContext`，靠 `sessionManager.snapshotForReplication`
//! 复制整份会话状态，重度依赖 TUI 的 `ui.requestRender()` / `statusLine`。
//! 那是 TUI 专属能力，`--mode rpc` 模式下既没有 `/collab` 命令也没有对应 RPC
//! 方法（实测七种 collab_* type 全部 Unknown command，`omp collab list` 恒空）。
//! 而桌面端持有的本来就是现成的 stdio 管道，做零解析转发反而最省。
//!
//! ## 关键约束：Rust 侧不解析帧
//!
//! `payload` 恒为 omp 的一行原始 NDJSON，本模块只做路由，不解释帧语义。
//! 会话帧解析发生在手机端（复用 `transcript.ts`）与桌面端渲染层。
//! 命令代理是例外：授权与事件通道由 Rust 强制执行，渲染层只执行已授权帧。

mod cmd_policy;
pub mod config;
pub mod key_exchange;
pub mod protocol;

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, oneshot};

use crate::agent::{self, AgentRegistry};
use crate::lock_util::lock;
use crate::models_sync;
use crate::sync_crypto;
use config::{CodeMode, RemoteConfig, RemoteConfigPublic};
use protocol::{
    DesktopToRelay, RelayToDesktop, RemoteLink, RemoteTab, SessionPackMeta, SidebarSnapshot,
    MAX_ENCRYPTED_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES, PROTOCOL_VERSION,
};

/// 验证码连续输错多少次即停远程。必须与 relay 的 `MAX_CODE_ATTEMPTS` 一致，
/// 否则两端对「还剩几次」的认知会错位。
pub const MAX_CODE_ATTEMPTS: u32 = 3;

/// 本机地址豁免 TLS 要求。回环上的连接不经过任何网络，抓包的人本来就
/// 能看到本机上的任何东西，要求 wss 只会让自测跑不起来。
///
/// 主机名必须**精确**匹配：`ws://127.0.0.1.evil.com` 不是回环。
/// 原来的 `starts_with` 前缀判断会把它放行，于是「明文传输豁免」这条
/// 安全边界形同虚设——设备密钥与全部会话内容会走明文 WebSocket 发给
/// 攻击者服务器，而界面上看不出任何异常（地址看着像本机）。
fn is_loopback_url(url: &str) -> bool {
    let Some(rest) = url.trim().strip_prefix("ws://") else {
        return false;
    };
    // IPv6 字面量带方括号（`[::1]:8787`），要先摘掉整段再判，
    // 否则按 ':' 切端口会把主机名切成 `[`。
    if let Some(inner) = rest.strip_prefix('[') {
        let host = inner.split(']').next().unwrap_or("");
        return host == "::1";
    }
    // 主机段到第一个 '/' 或 ':' 为止（端口在 IPv4/域名后）
    let host = rest.split(['/', '?']).next().unwrap_or("");
    let host = host.split_once(':').map(|(name, _)| name).unwrap_or(host);
    matches!(host, "127.0.0.1" | "localhost")
}

/// relay 地址 →（主机, 端口）。`wss` 缺省 443、`ws` 缺省 80，剥掉 userinfo 与路径。
///
/// 自己解析而不是交给 tungstenite：TCP 必须由 `proxy::connect_tunnel` 建
/// （应用代理只在那一层生效），而 `connect_async*` 不接受外部流。
fn relay_endpoint(url: &str) -> Result<(String, u16), String> {
    let (scheme, rest) = url
        .trim()
        .split_once("://")
        .ok_or_else(|| "远程服务地址无效".to_string())?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // userinfo（`wss://user:pass@host`）不属于连接目标
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let default_port = if scheme.eq_ignore_ascii_case("wss") {
        443
    } else {
        80
    };

    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        // IPv6 字面量：`[::1]:8443`
        let (host, tail) = inner
            .split_once(']')
            .ok_or_else(|| "远程服务地址无效".to_string())?;
        (host, tail.strip_prefix(':').map(str::to_string))
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => (host, Some(port.to_string())),
            None => (authority, None),
        }
    };
    if host.is_empty() {
        return Err("远程服务地址无效".to_string());
    }
    let port = match port {
        Some(raw) if !raw.is_empty() => raw
            .parse()
            .map_err(|_| "远程服务地址端口无效".to_string())?,
        _ => default_port,
    };
    Ok((host.to_string(), port))
}

/// 毫秒时间戳 → 可读文本。只用于日志与快照里的「到期」说明。
fn format_millis(value: i64) -> String {
    if value <= 0 {
        return "未知时间".to_string();
    }
    let delta = value.saturating_sub(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    );
    if delta <= 0 {
        return "已到期".to_string();
    }
    let minutes = delta / 60_000;
    if minutes < 60 {
        format!("{minutes} 分钟后")
    } else if minutes < 60 * 24 {
        format!("{} 小时 {} 分后", minutes / 60, minutes % 60)
    } else {
        format!("{} 天后", minutes / (60 * 24))
    }
}

/// 状态机。对齐 ZCode「移动端远程控制」的六态，前端词条也按同一口径写。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemotePhase {
    /// 未开启（没配地址 / 没密钥 / 开关关）
    Idle,
    /// 启动中（正在连 relay）
    Starting,
    /// 等待手机连接（已连上 relay，房间已开，手机还没扫码）
    Running,
    /// 正在连接手机（relay 报告有手机接入，正在建流）
    Connecting,
    /// 手机已连接
    Active,
    /// 连接失败
    Error,
}

/// 状态快照。事件与命令返回同一个结构，前端只有一种消费路径。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSnapshot {
    pub config: RemoteConfigPublic,
    pub phase: RemotePhase,
    pub link: Option<RemoteLink>,
    /// 房间密钥的到期时间（毫秒时间戳），0 = 未知。面板据此显示倒计时。
    pub link_expires_at: i64,
    pub view_only: bool,
    /// 当前房间的 6 位验证码（空串 = 未启用二次确认）。
    /// 面板要把它显示得足够醒目——它是用户在手机上要敲的那串。
    pub code: String,
    /// 当前手机接入数（正常上限为 1，relay 单页配对）
    pub phones: usize,
    /// 已接入的远程端（网页/手机）应用版本。
    ///
    /// 握手时由远程端自报（旧版桌面端没有这条链路，恒为空串）。
    /// 面板据此提示「桌面端与网页版本不匹配」。
    pub client_version: String,
    /// 最近一次失败原因（中文，可直接展示）；无失败时为空串
    pub message: String,
    pub tabs: Vec<RemoteTab>,
}

/// 出站队列容量。
///
/// 上界而非无界：relay 卡住而 socket 未断时，无界队列会被 omp 的高频流灌爆。
/// 满了就丢帧并计数——**这是有意的取舍**：等手机不如让会话跑下去。
/// 代价是丢 `response` 帧时手机端的请求会等到超时（可重试），
/// 好过反向背压把正在跑的 agent 卡死。手机端断流后会自动重连补齐。
const OUTBOUND_CAPACITY: usize = 4096;

/// 出站队列总字节上限。仅按帧数限制挡不住单帧 8 MiB 的加密数据，
/// 4096 帧满载可达 32 GiB；超过预算的可重建进度帧直接丢弃。
const OUTBOUND_BYTES: usize = 32 * 1024 * 1024;

/// 单个会话包上传/下载的密文总字节上限，超限立即失败并释放已累积分片。
const SESSION_PACK_MAX_BYTES: usize = 64 * 1024 * 1024;

fn reserve_outbound_bytes(counter: &AtomicUsize, len: usize, limit: usize) -> bool {
    let mut current = counter.load(Ordering::Relaxed);
    loop {
        let Some(next) = current.checked_add(len) else {
            return false;
        };
        if next > limit {
            return false;
        }
        match counter.compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

/// 写侧任务的队列守卫：任务退出或 abort 时排空未发送帧并归还字节预算。
struct OutboundQueueGuard {
    rx: mpsc::Receiver<String>,
    outbound_bytes: Arc<AtomicUsize>,
}

impl Drop for OutboundQueueGuard {
    fn drop(&mut self) {
        self.rx.close();
        while let Ok(text) = self.rx.try_recv() {
            self.outbound_bytes.fetch_sub(text.len(), Ordering::Relaxed);
        }
    }
}

/// 单帧出站预算的 Drop 守卫：发送 future 被超时取消或发送失败时归还预留字节。
struct OutboundReservation {
    counter: Arc<AtomicUsize>,
    len: usize,
    armed: bool,
}

impl OutboundReservation {
    fn new(counter: Arc<AtomicUsize>, len: usize) -> Self {
        Self {
            counter,
            len,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for OutboundReservation {
    fn drop(&mut self) {
        if self.armed {
            self.counter.fetch_sub(self.len, Ordering::Relaxed);
        }
    }
}

/// 心跳间隔与超时。手机/relay 任一侧静默失效都要能被发现，
/// 否则界面停在「手机已连接」而实际早已不通。
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(60);

/// 重连退避上限。中转服务临时不可用时不该把日志刷爆。
const RECONNECT_MAX: Duration = Duration::from_secs(30);

/// 握手期连续失败多少次即停用远程。
///
/// 握手期失败几乎都是协议层不匹配（`hello_required` / `bad_protocol` /
/// 首帧非 hello 这类），重连一万次结果完全相同：实测 `hello_required`
/// 曾按 1s→2s→4s→8s→16s→30s×N 的退避空转 87 次、持续 1.5 小时，
/// 期间远程控制完全不可用而日志刷了 174 行。留 5 次容错给中途抖动的
/// 网络，够了；再往上只是把同一句话重复 30 秒一次。
const MAX_HANDSHAKE_FAILURES: u32 = 5;

/// 握手期某个错误是否应立刻停用远程。返回停用原因（None = 继续重试）。
///
/// 与 `bad_enroll` 的判定同级：`bad_protocol` 是「重试无意义」—— 页面上显示的
/// 服务端版本与客户端对不上，改设置也没用，只能等两边升级。
/// 停用原因直接复用 relay 自己的文案：那份文案本来就是给用户看的，
/// 本地再复述一遍只会出现两个说法。
fn fatal_handshake_error(code: &str, message: &str, failures: u32) -> Option<String> {
    if code == "bad_protocol" {
        return Some(message.to_string());
    }
    if failures >= MAX_HANDSHAKE_FAILURES {
        return Some(format!("连续 {failures} 次握手失败，已停止重试：{message}"));
    }
    None
}

/// 这一帧是否要求房间里至少有台手机。
///
/// 只有会话内容与列表如此：房间里没人时它们没有任何接收方，推上去纯属
/// 浪费上行带宽，也等于让桌面上在写的内容白白过一遍链路。
/// 握手、开房、刷新、销毁、心跳一律不设门槛——它们决定的是链接本身
/// 能不能建出来，门槛加在这里会表现为「扫了码永远连不上」。
fn needs_phone(frame: &DesktopToRelay) -> bool {
    matches!(
        frame,
        DesktopToRelay::Data { .. } | DesktopToRelay::Index { .. }
    )
}

/// 入站 WebSocket 消息上限。
///
/// 手机发来的 data 帧在业务层按 `MAX_ENCRYPTED_PAYLOAD_BYTES` 校验，传输层必须
/// 至少放行同样大小：8 MiB 明文经 AEAD + base64url 会超过 8 MiB，若这里仍按明文
/// 上限配置，tungstenite 会在进入解析前直接断开连接。出站方向不经过该限制。
fn websocket_config() -> tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
    tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
        // 默认 64 MiB。异常或恶意的中转推一个大帧，桌面端会先把它整个
        // 分配下来才轮到业务层校验——限制必须落在传输层，而不是解析之后。
        max_message_size: Some(MAX_ENCRYPTED_PAYLOAD_BYTES),
        ..Default::default()
    }
}

/// 手机发来的、会改变桌面状态的会话请求帧（恢复历史会话 / 新建会话 / 切对话模式 /
/// 切模型 / 改项目标签）。它们不写会话 stdin，所以不走 `on_phone_payload` 里对
/// `Data` 帧的那道只读拦截，得在转发给渲染层之前单独判一次档位。
fn is_session_mutation(frame: &RelayToDesktop) -> bool {
    matches!(
        frame,
        RelayToDesktop::SessionOpen { .. }
            | RelayToDesktop::SessionCreate { .. }
            | RelayToDesktop::SessionMode { .. }
            | RelayToDesktop::SessionModel { .. }
            | RelayToDesktop::TagUpdate { .. }
    )
}

/// 状态变化事件名。前端设置面板与侧栏入口都监听它。
pub const STATUS_EVENT: &str = "remote://status";
/// 验证码错误达上限被锁定的事件。与 STATUS_EVENT 分开是为了让它
/// **必达**：锁定是需要用户立刻知道的安全事件，不能只混在状态变化里。
pub const LOCKOUT_EVENT: &str = "remote://lockout";

/// 手机请求打开/新建会话的事件。会话的恢复与新建都要渲染层的
/// session-registry（Rust 侧只握裸管道），所以这里只做转发：
/// `{"t":"session_open","sessionId":…}` / `{"t":"session_create","cwd":…}`。
pub const SESSION_REQUEST_EVENT: &str = "remote://session-request";
/// 泛化命令代理的保留 tab。全功能 Web 端的命令请求/应答/事件全部借用既有
/// `data` 帧承载——relay 是纯管道，`data` 是它保证透传的唯一业务通道，复用
/// 意味着 relay 零改动、PROTOCOL_VERSION 不动，旧桌面端/旧手机端互不干扰。
/// 不会与真实会话 tabId 冲突：那是渲染层生成的 uuid 风格标识。
pub const REMOTE_CMD_TAB: &str = "__cmd__";

/// 远程命令代理事件。Rust 只转发不执行：执行在渲染层（与 session_open 同一
/// 模式——那里是恢复会话，这里是调用白名单内的任意命令），于是 200+ 个
/// tauri 命令一个都不用在 Rust 侧写路由。
pub const CMD_REQUEST_EVENT: &str = "remote://cmd-request";

/// 同组其他设备推送了共享模型配置。渲染层收到即拉一次（带去抖）。
///
/// 只带「有更新」不带内容：让每台机器自己决定何时拉，避免在别人正编辑
/// models.yml 时把一次全量写盘塞进去。
pub const MODELS_UPDATED_EVENT: &str = "remote://models-updated";

/// 同步帧的往返超时。正常是一次请求-响应；卡住说明链路有问题，
/// 而用户正等着一个确认框，不能无限期挂着。
const MODELS_SYNC_TIMEOUT: Duration = Duration::from_secs(30);

/// 会话包下载超时。一个十几 MiB 的包分成十几片陆续到达，慢网下要留足余量。
const SESSION_FETCH_TIMEOUT: Duration = Duration::from_secs(120);

/// 会话包推送确认超时。分片发完后等 relay 组装与落盘。
const SESSION_PUSH_TIMEOUT: Duration = Duration::from_secs(120);

/// 自定义验证码被拒的原因 → 可直接展示的中文。
fn reason_code_message(reason: &'static str) -> String {
    match reason {
        "长度" => "验证码必须是 6 位数字".to_string(),
        "digit" => "验证码只能包含数字".to_string(),
        "same" => "验证码不能是同一个数字重复 6 次".to_string(),
        "sequence" => "验证码不能是连续递增或递减的序列".to_string(),
        "weak" => "这个验证码太常见，请换一串".to_string(),
        _ => "验证码不可用".to_string(),
    }
}

pub struct RemoteHub {
    app: AppHandle,
    config: Mutex<RemoteConfig>,
    phase: Mutex<RemotePhase>,
    link: Mutex<Option<RemoteLink>>,
    /// 手机生成、经桌面 RSA 私钥解封装的内容密钥；relay 无法解开。
    content_secret: Mutex<String>,
    content_public_key: String,
    /// 串行化「取计数器 → 加密 → 入队」。只锁计数器不够：两帧可以按
    /// counter 1、2 的顺序加密，却以 2、1 的顺序进入发送队列。
    data_send_lock: Mutex<()>,
    last_frame_counter: Mutex<u64>,
    view_only: Mutex<bool>,
    /// 当前房间用的验证码。本地生成、中转只做校验，所以这里就是真相来源。
    current_code: Mutex<String>,
    /// 已接入的远程端自报的应用版本（握手时写入；空串 = 未握手或旧版客户端）。
    client_version: Mutex<String>,
    phones: AtomicUsize,
    tabs: Mutex<Vec<RemoteTab>>,
    /// 侧栏账本缓存。与 `tabs` 一起下发：重连时手机/浏览器拿到的是
    /// 「最后一份完整外观」，而不是只有会话条目、顺序与归档全丢。
    sidebar: Mutex<Option<SidebarSnapshot>>,
    message: Mutex<String>,
    /// 房间密钥到期时间（毫秒时间戳）。面板的倒计时读它。
    link_expires_at: Mutex<i64>,
    /// 出站帧队列。连接断开时置空——旧连接的残留 sender 会让新连接误判为「已连」。
    sink: Mutex<Option<mpsc::Sender<String>>>,
    /// 连接代次。旧连接的收尾逻辑据此自我淘汰，
    /// 避免「A 连接刚断、B 连接刚建，A 的收尾把 B 的状态清了」。
    generation: AtomicU64,
    /// 连接循环的归属标记。每次 start() 自增；循环醒来发现令牌变了就退出。
    ///
    /// 只看 `running` 是不够的：退避用的 `sleep` 不可取消，stop() 把 running
    /// 置 false 之后，紧跟着的 start() 又把它置回 true，于是旧循环睡醒时
    /// 读到的是「正在运行」，继续握手 —— 两个循环同时连、同时申请房间。
    /// 令牌把「有没有被取代」和「开关开没开」分成两件事。
    loop_token: AtomicU64,
    /// 掉帧计数，只进日志。持续增长说明手机端网络跟不上。
    dropped: AtomicU64,
    /// 出站队列中尚未被写侧取走的字节数，与 OUTBOUND_BYTES 配合。
    outbound_bytes: Arc<AtomicUsize>,
    /// 是否还打算保持连接。stop 时置 false，让重连循环自行退出。
    running: AtomicBool,
    /// 是否已连上 relay。omp 每一帧都会走 send()，这个原子量让
    /// 「远程没开」时的热路径只付一次 relaxed 读，不必每帧抢互斥锁。
    active: AtomicBool,
    /// `models_pull` 的等待者。relay 回 `models_state` 时 complete。
    ///
    /// 同步帧没有 tab 归属、也不是流式的，用 oneshot 做请求-响应关联最直接。
    /// Option 而不是裸 Sender：连接断开时 take 出来发一个错误，
    /// 让 await 的那一端立刻失败而不是挂到超时。
    models_pull_pending: Mutex<Option<oneshot::Sender<Result<ModelsPullResult, String>>>>,
    /// `models_push` 的等待者。relay 回 `models_pushed` / `models_conflict` 时 complete。
    models_push_pending: Mutex<Option<oneshot::Sender<Result<ModelsPushResult, String>>>>,
    /// `session_list` 的等待者。relay 回 `session_index` 时 complete。
    session_list_pending: Mutex<Option<oneshot::Sender<Result<Vec<SessionPackMeta>, String>>>>,
    /// 在途的分片上传：`(session_id, 等待确认的 oneshot)`。
    ///
    /// 分片是一条条发出去的，没有单独的「开始/结束」握手——最后一片到达时
    /// relay 才组装、落盘并回 `session_pushed`。
    session_push_pending: Mutex<Option<(String, oneshot::Sender<Result<i64, String>>)>>,
    /// 在途的分片下载。
    session_fetch_pending: Mutex<Option<SessionFetchState>>,
}

/// 一次下载的累积状态。relay 按 `index` 逐片推来，收齐后 complete 等待者。
struct SessionFetchState {
    session_id: String,
    /// 收到的分片，下标 → 密文片段。用 BTreeMap 保证按序拼接。
    chunks: std::collections::BTreeMap<usize, String>,
    /// 已累积分片的密文字节数，受 SESSION_PACK_MAX_BYTES 约束。
    bytes: usize,
    total: usize,
    tx: oneshot::Sender<Result<SessionBlob, String>>,
}

/// 下载完成的一个会话包。
#[derive(Debug, Clone)]
pub struct SessionBlob {
    pub session_id: String,
    /// 明文归档的 sha256（relay 索引里记录的）。落地前拿它校验解密结果，
    /// 挡住传输或存储损坏。
    pub sha256: String,
    /// 拼接后的完整密文（base64）。
    pub payload: String,
}

/// `models_pull` 的应答内容（已从协议帧转成业务字段）。
#[derive(Debug, Clone)]
pub struct ModelsPullResult {
    /// 桶的版本号。0 = 该桶还没有配置（新组首次拉取）。
    pub revision: i64,
    /// 密文 payload。空串 = 没有配置。
    pub payload: String,
    pub updated_at: i64,
    /// 上次推送这台机器的设备号（relay 侧记录的 deviceId）。
    pub updated_by: String,
}

/// `models_push` 的应答内容。
#[derive(Debug, Clone)]
pub enum ModelsPushResult {
    /// 推送成功，`revision` 是新版本号。
    Pushed { revision: i64, at: i64 },
    /// 乐观锁冲突，未覆盖。桌面端弹确认框后带 force 重推。
    Conflict {
        revision: i64,
        updated_at: i64,
        updated_by: String,
    },
}

impl RemoteHub {
    pub fn new(app: AppHandle) -> Self {
        let config = config::load(&app);
        let content_public_key = key_exchange::RemoteKeyPair::load_or_create(&app)
            .map(|pair| pair.public_pem().to_string())
            .unwrap_or_else(|error| {
                log::warn!("远程内容公钥初始化失败：{error}");
                String::new()
            });
        Self {
            app,
            config: Mutex::new(config),
            // 启动一律停在 Idle：真正的连接由 lib.rs setup 在 manage 之后按
            // enabled 决定是否发起。这里不做「预判」——那时连 relay 都还没连上。
            phase: Mutex::new(RemotePhase::Idle),
            link: Mutex::new(None),
            content_secret: Mutex::new(String::new()),
            content_public_key,
            data_send_lock: Mutex::new(()),
            last_frame_counter: Mutex::new(0),
            view_only: Mutex::new(true),
            current_code: Mutex::new(String::new()),
            client_version: Mutex::new(String::new()),
            phones: AtomicUsize::new(0),
            tabs: Mutex::new(Vec::new()),
            sidebar: Mutex::new(None),
            message: Mutex::new(String::new()),
            link_expires_at: Mutex::new(0),
            sink: Mutex::new(None),
            generation: AtomicU64::new(0),
            loop_token: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            outbound_bytes: Arc::new(AtomicUsize::new(0)),
            running: AtomicBool::new(false),
            active: AtomicBool::new(false),
            models_pull_pending: Mutex::new(None),
            models_push_pending: Mutex::new(None),
            session_list_pending: Mutex::new(None),
            session_push_pending: Mutex::new(None),
            session_fetch_pending: Mutex::new(None),
        }
    }

    pub fn snapshot(&self) -> RemoteSnapshot {
        RemoteSnapshot {
            config: lock(&self.config).to_public(),
            phase: *lock(&self.phase),
            link: lock(&self.link).clone(),
            link_expires_at: *lock(&self.link_expires_at),
            view_only: *lock(&self.view_only),
            code: lock(&self.current_code).clone(),
            phones: self.phones.load(Ordering::Relaxed),
            client_version: lock(&self.client_version).clone(),
            message: lock(&self.message).clone(),
            tabs: lock(&self.tabs).clone(),
        }
    }

    fn set_phase(&self, phase: RemotePhase, message: &str) {
        {
            let mut guard = lock(&self.phase);
            if *guard == phase && message.is_empty() {
                return;
            }
            *guard = phase;
        }
        if !message.is_empty() {
            *lock(&self.message) = message.to_string();
        } else if phase != RemotePhase::Error {
            lock(&self.message).clear();
        }
        log::info!("远程控制状态 → {phase:?} {message}");
        self.emit_status();
    }

    fn emit_status(&self) {
        let _ = self.app.emit(STATUS_EVENT, self.snapshot());
    }

    /// 转发手机端的会话请求给渲染层。
    ///
    /// 恢复历史会话、新建会话、切换对话模式都需要渲染层的会话状态
    /// （Rust 侧只握裸管道，没有会话元数据），所以这里只做形状转换与转发，
    /// 不在此处校验 sessionId/cwd/mode 是否合法——渲染层按在册列表校验即可。
    fn emit_session_request(&self, payload: serde_json::Value) {
        log::info!("远程：手机请求 {payload}，转交渲染层处理");
        let _ = self.app.emit(SESSION_REQUEST_EVENT, payload);
    }

    /// 握手帧入队。**必须同步完成**：`Sender::send` 是 async fn，写成
    /// `let _ = tx.send(text)` 只会丢掉 future，帧一字节都进不了队列，
    /// 结果是 relay 收到的第一帧是 data，被以 `hello_required` 拒绝。
    /// 抽成函数是为了让这条约束能被测试钉住。
    fn enqueue_handshake(sender: &mpsc::Sender<String>, text: String) -> bool {
        match sender.try_send(text) {
            Ok(()) => true,
            Err(error) => {
                log::warn!("远程握手帧入队失败：{error}");
                false
            }
        }
    }

    /// 投递一帧到 relay。队列满即丢弃并计数（见 OUTBOUND_CAPACITY 的取舍说明）。
    fn send(&self, frame: &DesktopToRelay) {
        // omp 每个 delta 都会走到这里；远程没开时先用一次原子读挡掉，
        // 省掉序列化与互斥锁
        if !self.active.load(Ordering::Relaxed) {
            return;
        }
        // 房间里没人时，会话内容与列表没有任何接收方：推上去纯属浪费上行带宽，
        // 也是「桌面上在写什么」白白过一遍链路。手机接入时由 Joined 事件补推一次。
        if needs_phone(frame) && self.phones.load(Ordering::Relaxed) == 0 {
            return;
        }
        // 计数器分配在 encrypt_remote_frame 内，必须把「取号 → 加密 → 入队」
        // 合成一个临界区，否则并发线程可能按 2、1 的顺序把密文放进队列。
        let _send_guard =
            matches!(frame, DesktopToRelay::Data { .. }).then(|| lock(&self.data_send_lock));
        let text = match frame {
            DesktopToRelay::Data { tab, payload } => {
                let secret = lock(&self.content_secret).clone();
                if secret.is_empty() {
                    return;
                }
                match sync_crypto::encrypt_remote_frame(payload.as_bytes(), &secret) {
                    Ok(encrypted) => serde_json::to_string(&DesktopToRelay::Data {
                        tab: tab.clone(),
                        payload: encrypted,
                    }),
                    Err(error) => {
                        log::warn!("远程会话帧加密失败，丢弃：{error}");
                        return;
                    }
                }
            }
            other => serde_json::to_string(&other),
        };
        let text = match text {
            Ok(text) => text,
            Err(error) => {
                log::warn!("远程帧序列化失败：{error}");
                return;
            }
        };
        let sender = lock(&self.sink).clone();
        let Some(sender) = sender else {
            return; // 刚断开还没清 active：连接任务会兜住
        };
        let len = text.len();
        if !reserve_outbound_bytes(&self.outbound_bytes, len, OUTBOUND_BYTES) {
            let dropped = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
            if dropped % 100 == 1 {
                log::warn!("远程出站字节超限，累计丢弃 {dropped} 帧（手机端网络跟不上）");
            }
            return;
        }
        match sender.try_send(text) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.outbound_bytes.fetch_sub(len, Ordering::Relaxed);
                let dropped = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
                if dropped % 100 == 1 {
                    log::warn!("远程出站队列已满，累计丢弃 {dropped} 帧（手机端网络跟不上）");
                }
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                // 写侧已关闭：连接正在收尾，交给连接任务统一处理
                self.outbound_bytes.fetch_sub(len, Ordering::Relaxed);
            }
        }
    }

    /// omp 子进程吐出一行 NDJSON —— 由 agent.rs 的 observer 调用。
    pub fn on_agent_frame(&self, tab_id: &str, line: &str) {
        if line.len() > MAX_PAYLOAD_BYTES {
            log::warn!("远程帧超限 {tab_id}：{} 字节，丢弃", line.len());
            return;
        }
        self.send(&DesktopToRelay::Data {
            tab: tab_id.to_string(),
            payload: line.to_string(),
        });
    }

    /// omp 子进程退出。手机上对应会话要立刻显示为已结束，否则会一直转圈。
    pub fn on_agent_exit(&self, tab_id: &str, code: Option<i32>) {
        let payload = serde_json::json!({
            "type": "omp_exit",
            "tabId": tab_id,
            "code": code,
        })
        .to_string();
        self.send(&DesktopToRelay::Data {
            tab: tab_id.to_string(),
            payload,
        });
    }

    /// 手机发来一行 NDJSON —— 写进对应会话的 stdin。
    ///
    /// 未知 tab 直接拒绝：房间密钥泄露后，攻击者能对任意 tabId 灌帧，
    /// 这里必须挡在写入之前（写进去就等于在别人的会话里发消息）。
    fn on_phone_payload(&self, tab_id: &str, payload: &str, phone_id: Option<&str>) {
        if payload.len() > MAX_ENCRYPTED_PAYLOAD_BYTES {
            log::warn!("远程上行密文超限 {tab_id}：{} 字节，拒绝", payload.len());
            return;
        }
        let counter = match sync_crypto::remote_frame_counter(payload) {
            Ok(counter) => counter,
            Err(error) => {
                log::warn!("远程上行帧计数器非法，拒绝：{error}");
                return;
            }
        };
        let secret = lock(&self.content_secret).clone();
        let decoded = match sync_crypto::decrypt_remote_frame(payload, &secret) {
            Ok(decoded) => decoded,
            Err(error) => {
                log::warn!("远程上行帧认证失败 {tab_id}，拒绝：{error}");
                return;
            }
        };
        {
            let mut last = lock(&self.last_frame_counter);
            if counter <= *last {
                log::warn!("远程上行帧重复或乱序，拒绝");
                return;
            }
            *last = counter;
        }
        if decoded.len() > MAX_PAYLOAD_BYTES {
            log::warn!("远程上行明文超限 {tab_id}：{} 字节，拒绝", decoded.len());
            return;
        }
        let Ok(decoded) = String::from_utf8(decoded) else {
            log::warn!("远程上行帧不是 UTF-8，拒绝");
            return;
        };
        let payload = decoded.as_str();
        // 命令代理帧不进会话 stdin，但由 Rust 按真实档位校验命令与事件通道。
        if tab_id == REMOTE_CMD_TAB {
            self.on_phone_cmd(payload, phone_id);
            return;
        }
        // 桌面端这一侧的兜底。只读房间里 relay 也会拦，但真正的写入动作
        // 发生在本模块（写 omp 的 stdin），而这里是唯一能保证「只读就是只读」
        // 的地方——中转漏检、或房间密钥泄露后有人直连中转，都不能把
        // 帧写进用户的会话。
        if *lock(&self.view_only) {
            log::warn!("只读房间收到上行帧 {tab_id}，拒绝");
            return;
        }
        // 按手机端的会话键找到条目，实际写入目标是它的 runtime：
        // 历史会话（只有会话文件、没在跑）runtime 为空，没有 stdin 可写。
        // 把「会话键」与「管道标识」分开，是因为手机要能列出未运行的会话，
        // 而它们的 id 是会话文件 id，与渲染层 tabId 不是一回事。
        let runtime = {
            let tabs = lock(&self.tabs);
            match tabs.iter().find(|tab| tab.id == tab_id) {
                Some(tab) if !tab.runtime.is_empty() => Some(tab.runtime.clone()),
                Some(_) => None,
                None => {
                    log::warn!("远程上行引用未知会话 {tab_id}，拒绝");
                    return;
                }
            }
        };
        let Some(runtime) = runtime else {
            log::warn!("远程上行指向未运行的会话 {tab_id}，拒绝");
            return;
        };
        // send_agent_line 是**同步**的：它持 stdin 锁做阻塞 write_all，
        // 而 agent.rs 自己的约定是「调用方在专用线程里执行」。在 tokio
        // worker 上直接调，一旦 omp 停止消费、管道写满，这个 worker 就被
        // 永久占住，同一个 runtime 上的其它远程连接一起僵掉。
        let app = self.app.clone();
        let body = payload.to_string();
        tauri::async_runtime::spawn_blocking(move || {
            let registry = app.state::<AgentRegistry>();
            if let Err(error) = agent::send_agent_line(&registry, &runtime, &body) {
                log::warn!("远程上行写入失败 {runtime}：{error}");
            }
        });
    }

    /// 手机发来一条命令代理帧（`cmd_handshake` / `cmd_request` / `event_subscribe`）。
    ///
    /// Rust 按真实 view_only 校验，并覆盖手机附带的档位与授权字段。拒绝直接
    /// 回 cmd_response；允许才 emit 渲染层执行，渲染层必须检查 remoteAuthorized。
    /// `phone_id` 一并附上：渲染层的幂等收据按「手机 + reqId」建键。
    fn on_phone_cmd(&self, payload: &str, phone_id: Option<&str>) {
        let Ok(mut frame) = serde_json::from_str::<serde_json::Value>(payload) else {
            log::warn!("远程命令帧不是合法 JSON，丢弃");
            return;
        };
        let Some(map) = frame.as_object_mut() else {
            log::warn!("远程命令帧不是 JSON 对象，丢弃");
            return;
        };
        // 缺省时不插这个键（而不是插空串）：渲染层据此区分「旧 relay 不带身份」
        // 与「带了但为空」——前者退化成单命名空间，后者按空命名空间处理。
        if let Some(phone) = phone_id.filter(|value| !value.is_empty()) {
            map.insert("phoneId".to_string(), serde_json::json!(phone));
        }
        let view_only = *lock(&self.view_only);
        if !cmd_policy::authorize_command_frame(&mut frame, view_only) {
            if let Some(response) = frame.get("remoteDeniedResponse") {
                let payload = serde_json::to_string(response)
                    .unwrap_or_else(|_| "{\"t\":\"cmd_response\",\"ok\":false}".to_string());
                self.send(&DesktopToRelay::Data {
                    tab: REMOTE_CMD_TAB.to_string(),
                    payload,
                });
            }
            let frame_kind = frame.get("t").and_then(|value| value.as_str()).unwrap_or("unknown");
            let cmd = frame.get("cmd").and_then(|value| value.as_str()).unwrap_or("-");
            log::warn!("远程命令被 Rust 策略拒绝：type={frame_kind} cmd={cmd} view_only={view_only}");
            return;
        }
        if frame.get("t").and_then(|value| value.as_str()) == Some("cmd_handshake") {
            let version = frame
                .get("version")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .trim()
                .to_string();
            *lock(&self.client_version) = version;
            // 状态变了要推：面板上的版本提示依赖它
            self.emit_status();
        }
        // 只记录帧类型：cmd_request 的 args 可携带写入内容 / 路径 / 配置值，
        // 整帧落日志等于把用户数据留在 app.log（7 天保留期）。
        let frame_kind = frame
            .get("t")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown")
            .to_string();
        log::info!("远程：手机命令代理 {frame_kind}，转交渲染层处理");
        let _ = self.app.emit(CMD_REQUEST_EVENT, frame);
    }

    /// 渲染层推送会话列表。手机据此渲染首页。
    ///
    /// `sidebar` 是侧栏外观账本（项目顺序 / 归档 / 置顶 / 改名 / 失败水位线）。
    /// 远程端没有桌面那份 localStorage，缺了它列表顺序与可见性就与桌面不一致。
    /// `None` = 桌面端还没推过（旧版本 / 远程刚开）：只发 tabs，远程端退回本地默认。
    pub fn publish_index(&self, tabs: Vec<RemoteTab>, sidebar: Option<SidebarSnapshot>) {
        *lock(&self.tabs) = tabs.clone();
        *lock(&self.sidebar) = sidebar.clone();
        self.send(&DesktopToRelay::Index { tabs, sidebar });
        self.emit_status();
    }

    /* ---------- 共享模型配置同步 ---------- */

    /// 同步前置检查：远程开着、已连上 relay、同步开关打开、密钥已设。
    ///
    /// 四项分别报错而不是合成一句「同步不可用」——用户看到「同步开关未开启」
    /// 知道该去哪，看到「未设置同步密钥」知道该填什么。
    fn models_sync_prerequisite(&self) -> Result<(), String> {
        if !lock(&self.config).enabled {
            return Err("远程控制未开启".into());
        }
        if !lock(&self.config).models_sync_enabled {
            return Err("模型配置同步未开启".into());
        }
        if lock(&self.config).models_sync_key.trim().is_empty() {
            return Err("未设置同步密钥".into());
        }
        if !self.active.load(Ordering::Relaxed) {
            return Err("尚未连接到中转服务".into());
        }
        Ok(())
    }

    /// 拉取共享模型配置，返回密文与版本信息。
    ///
    /// 解密与合并在调用方（models_sync）做：hub 只负责把帧发出去、把应答收回来，
    /// 不认识配置内容。超时 30 秒——正常是一次往返，卡住说明链路有问题，
    /// 而用户正等着一个确认框。
    pub async fn pull_models(&self) -> Result<ModelsPullResult, String> {
        self.models_sync_prerequisite()?;
        let (tx, rx) = oneshot::channel();
        {
            let mut slot = lock(&self.models_pull_pending);
            if slot.is_some() {
                return Err("上一次拉取还在进行中".into());
            }
            *slot = Some(tx);
        }
        self.send(&DesktopToRelay::ModelsPull);
        match tokio::time::timeout(MODELS_SYNC_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("拉取被中断（连接可能已断开）".into()),
            Err(_) => {
                lock(&self.models_pull_pending).take();
                Err("拉取超时：中转服务未响应".into())
            }
        }
    }

    /// 推送共享模型配置。
    ///
    /// `base_revision` 是乐观锁的基准（调用方从本地记账取，首次为 0）；
    /// `force` 是用户在冲突确认框里按过「仍要覆盖」后的重推。
    pub async fn push_models(
        &self,
        base_revision: i64,
        force: bool,
        payload: String,
    ) -> Result<ModelsPushResult, String> {
        self.models_sync_prerequisite()?;
        let (tx, rx) = oneshot::channel();
        {
            let mut slot = lock(&self.models_push_pending);
            if slot.is_some() {
                return Err("上一次推送还在进行中".into());
            }
            *slot = Some(tx);
        }
        self.send(&DesktopToRelay::ModelsPush {
            base_revision,
            force,
            payload,
        });
        match tokio::time::timeout(MODELS_SYNC_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("推送被中断（连接可能已断开）".into()),
            Err(_) => {
                lock(&self.models_push_pending).take();
                Err("推送超时：中转服务未响应".into())
            }
        }
    }

    /// relay 回 `models_state`：交给等待中的 pull。
    fn on_models_state(&self, result: ModelsPullResult) {
        if let Some(tx) = lock(&self.models_pull_pending).take() {
            let _ = tx.send(Ok(result));
        }
    }

    /// relay 回 `models_pushed` / `models_conflict`：交给等待中的 push。
    fn on_models_push_result(&self, result: ModelsPushResult) {
        if let Some(tx) = lock(&self.models_push_pending).take() {
            let _ = tx.send(Ok(result));
        }
    }

    /// 连接断开时把所有等待者叫醒。
    ///
    /// 不做这一步的话，pending 的 oneshot 会一直挂着，而下一个 pull/push
    /// 会因为「上一次还在进行中」被拒——表现为断线一次之后同步永久失灵，
    /// 直到重启应用。
    fn fail_pending_models_sync(&self, reason: &str) {
        if let Some(tx) = lock(&self.models_pull_pending).take() {
            let _ = tx.send(Err(reason.to_string()));
        }
        if let Some(tx) = lock(&self.models_push_pending).take() {
            let _ = tx.send(Err(reason.to_string()));
        }
        if let Some(tx) = lock(&self.session_list_pending).take() {
            let _ = tx.send(Err(reason.to_string()));
        }
        if let Some(state) = lock(&self.session_fetch_pending).take() {
            let _ = state.tx.send(Err(reason.to_string()));
        }
        if let Some((_, tx)) = lock(&self.session_push_pending).take() {
            let _ = tx.send(Err(reason.to_string()));
        }
    }

    /// relay 用 `error` 帧明确拒绝（限流 / 包过大 / id 非法）时叫醒会话同步
    /// 的等待者。不做这一步的话，用户要白等 120 秒超时，期间槽位还占着，
    /// 后续重试全部被「上一次还在进行中」拒绝。
    fn fail_pending_session_sync(&self, reason: &str) {
        if let Some(tx) = lock(&self.session_list_pending).take() {
            let _ = tx.send(Err(reason.to_string()));
        }
        if let Some(state) = lock(&self.session_fetch_pending).take() {
            let _ = state.tx.send(Err(reason.to_string()));
        }
        if let Some((_, tx)) = lock(&self.session_push_pending).take() {
            let _ = tx.send(Err(reason.to_string()));
        }
    }

    /* ---------- 会话包同步 ---------- */

    /// 会话同步前置检查。与模型同步同源，但开关与密钥是独立的两项。
    ///
    /// 分开的原因是两者的敏感度不同：会话内容比供应商配置更私密，
    /// 共用一个开关会让「开了模型同步」意外等于「允许上传全部对话」。
    fn session_sync_prerequisite(&self) -> Result<(), String> {
        if !lock(&self.config).enabled {
            return Err("远程控制未开启".into());
        }
        if !lock(&self.config).session_sync_enabled {
            return Err("会话同步未开启".into());
        }
        if lock(&self.config).session_sync_key.trim().is_empty() {
            return Err("未设置会话同步密钥".into());
        }
        if !self.active.load(Ordering::Relaxed) {
            return Err("尚未连接到中转服务".into());
        }
        Ok(())
    }

    pub(crate) fn session_sync_key(&self) -> String {
        lock(&self.config).session_sync_key.trim().to_string()
    }

    /// 列出本组已同步的会话包。
    pub async fn list_sessions(&self) -> Result<Vec<SessionPackMeta>, String> {
        self.session_sync_prerequisite()?;
        let (tx, rx) = oneshot::channel();
        {
            let mut slot = lock(&self.session_list_pending);
            if slot.is_some() {
                return Err("上一次会话列表请求还在进行中".into());
            }
            *slot = Some(tx);
        }
        self.send(&DesktopToRelay::SessionList);
        match tokio::time::timeout(MODELS_SYNC_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("请求被中断（连接可能已断开）".into()),
            Err(_) => {
                lock(&self.session_list_pending).take();
                Err("请求超时：中转服务未响应".into())
            }
        }
    }

    /// 推送一个会话分片：先等出站字节预算，不因瞬时满载静默丢片。
    async fn send_session_chunk(&self, frame: &DesktopToRelay) -> Result<(), String> {
        let text = serde_json::to_string(frame)
            .map_err(|error| format!("会话分片序列化失败：{error}"))?;
        let len = text.len();
        loop {
            if !self.active.load(Ordering::Relaxed) {
                return Err("与中转服务的连接已断开".into());
            }
            let sender = lock(&self.sink).clone();
            let Some(sender) = sender else {
                return Err("与中转服务的连接已断开".into());
            };
            if reserve_outbound_bytes(&self.outbound_bytes, len, OUTBOUND_BYTES) {
                let mut reservation =
                    OutboundReservation::new(Arc::clone(&self.outbound_bytes), len);
                return match sender.send(text).await {
                    Ok(()) => {
                        reservation.disarm();
                        Ok(())
                    }
                    Err(_) => Err("与中转服务的连接已断开".into()),
                };
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// 分片推送一个会话包。最后一片到达时 relay 组装并落盘并回 `session_pushed`。
    ///
    /// 分片按顺序逐片发送（同一条出站队列 = 同一条有序 WS 连接），不做并发：
    /// 乱序到达会让 relay 组装出错。发送阶段和等待确认共用同一个超时预算。
    pub async fn push_session(
        &self,
        meta: SessionPackMeta,
        payload: String,
    ) -> Result<i64, String> {
        self.session_sync_prerequisite()?;
        if payload.len() > SESSION_PACK_MAX_BYTES {
            return Err(format!(
                "会话包过大：{} 字节，超过上限 {} 字节",
                payload.len(),
                SESSION_PACK_MAX_BYTES
            ));
        }
        let (tx, rx) = oneshot::channel();
        {
            let mut slot = lock(&self.session_push_pending);
            if slot.is_some() {
                return Err("上一次会话推送还在进行中".into());
            }
            *slot = Some((meta.session_id.clone(), tx));
        }
        let total = payload.len().div_ceil(protocol::SESSION_CHUNK_BYTES).max(1);
        let outcome = tokio::time::timeout(SESSION_PUSH_TIMEOUT, async {
            for index in 0..total {
                let start = index * protocol::SESSION_CHUNK_BYTES;
                let end = (start + protocol::SESSION_CHUNK_BYTES).min(payload.len());
                let chunk = payload.get(start..end).unwrap_or("").to_string();
                self.send_session_chunk(&DesktopToRelay::SessionPush {
                    session_id: meta.session_id.clone(),
                    project_key: meta.project_key.clone(),
                    project_name: meta.project_name.clone(),
                    cwd: meta.cwd.clone(),
                    title: meta.title.clone(),
                    bytes: meta.bytes,
                    sha256: meta.sha256.clone(),
                    payload_bytes: payload.len(),
                    index,
                    total,
                    chunk,
                })
                .await?;
            }
            rx.await
                .map_err(|_| "推送被中断（连接可能已断开）".to_string())?
        })
        .await;

        match outcome {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(error)) => {
                lock(&self.session_push_pending).take();
                Err(error)
            }
            Err(_) => {
                lock(&self.session_push_pending).take();
                Err("推送超时：中转服务未响应".into())
            }
        }
    }

    /// relay 回 `session_pushed`：交给等待中的 push。
    fn on_session_pushed(&self, session_id: &str, revision: i64, at: i64) {
        let mut slot = lock(&self.session_push_pending);
        if slot.as_ref().map(|(id, _)| id.as_str()) != Some(session_id) {
            log::warn!("收到无主的会话推送确认 {session_id}");
            return;
        }
        if let Some((_, tx)) = slot.take() {
            let _ = tx.send(Ok(revision));
        }
        log::info!("会话包已推送 {session_id} rev={revision} at={at}");
    }

    /// 拉取一个会话包的密文。relay 逐片推 `session_chunk`，`session_done` 收尾。
    pub async fn fetch_session(&self, session_id: &str) -> Result<SessionBlob, String> {
        self.session_sync_prerequisite()?;
        let (tx, rx) = oneshot::channel();
        {
            let mut slot = lock(&self.session_fetch_pending);
            if slot.is_some() {
                return Err("上一次会话下载还在进行中".into());
            }
            *slot = Some(SessionFetchState {
                session_id: session_id.to_string(),
                chunks: std::collections::BTreeMap::new(),
                bytes: 0,
                total: 0,
                tx,
            });
        }
        self.send(&DesktopToRelay::SessionFetch {
            session_id: session_id.to_string(),
        });
        match tokio::time::timeout(SESSION_FETCH_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("下载被中断（连接可能已断开）".into()),
            Err(_) => {
                lock(&self.session_fetch_pending).take();
                Err("下载超时：中转服务未响应".into())
            }
        }
    }

    /// relay 回 `session_index`：交给等待中的 list。
    fn on_session_index(&self, items: Vec<SessionPackMeta>) {
        if let Some(tx) = lock(&self.session_list_pending).take() {
            let _ = tx.send(Ok(items));
        }
    }

    /// relay 回一片 `session_chunk`：累积，收齐后 complete。
    fn on_session_chunk(&self, session_id: &str, index: usize, total: usize, chunk: String) {
        let mut slot = lock(&self.session_fetch_pending);
        let Some(state) = slot.as_mut() else {
            log::warn!("收到无主的会话分片 {session_id}#{index}");
            return;
        };
        if state.session_id != session_id {
            log::warn!("会话分片 id 不匹配 {session_id}，期望 {}", state.session_id);
            return;
        }
        state.total = total;
        state.bytes += chunk.len();
        if state.bytes > SESSION_PACK_MAX_BYTES {
            let Some(state) = slot.take() else { return };
            let _ = state.tx.send(Err(format!(
                "会话包超过上限 {} 字节",
                SESSION_PACK_MAX_BYTES
            )));
            return;
        }
        state.chunks.insert(index, chunk);
        // 收齐也不在这里 complete：`session_done` 紧跟着会带来 sha256 与明文
        // 字节数，缺了它们无法校验落地。早一步放走等待者等于丢校验。
    }

    /// relay 回 `session_done`：校验字段到齐，拼装并放走等待者。
    ///
    /// 这是下载的**唯一**收尾点。分片先到、done 后到是固定顺序
    /// （relay 在 `session_fetch` 分支里同步发完两批帧）。
    fn on_session_done(&self, session_id: &str, sha256: &str) {
        let mut slot = lock(&self.session_fetch_pending);
        let Some(state) = slot.as_mut() else { return };
        if state.session_id != session_id {
            return;
        }
        if state.total > 0 && state.chunks.len() < state.total {
            let Some(state) = slot.take() else { return };
            let _ = state.tx.send(Err("会话分片不完整".into()));
            return;
        }
        let Some(state) = slot.take() else { return };
        let payload: String = state.chunks.into_values().collect();
        let _ = state.tx.send(Ok(SessionBlob {
            session_id: state.session_id,
            sha256: sha256.to_string(),
            payload,
        }));
    }

    fn relay_url(&self) -> String {
        lock(&self.config).relay_url.trim().to_string()
    }

    /// 装/卸出站队列。`active` 与 `sink` 必须同进同出——
    /// send() 靠 active 的原子读做热路径短路，两者错位要么丢帧要么空转。
    fn set_sink(&self, sender: Option<mpsc::Sender<String>>) {
        let installed = sender.is_some();
        *lock(&self.sink) = sender;
        self.active.store(installed, Ordering::Relaxed);
    }

    /// 开启：起一个后台任务连 relay 并申请房间。重复调用是幂等的。
    pub fn start(self: &Arc<Self>) {
        let config = lock(&self.config).clone();
        if let Some(missing) = config.missing_prerequisite() {
            let text = match missing {
                "relayUrl" => "未配置远程服务地址",
                _ => "未配置设备密钥",
            };
            self.set_phase(RemotePhase::Idle, text);
            return;
        }
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        // 换令牌：上一次 start() 起的循环（可能正卡在不可取消的退避 sleep 里）
        // 醒来后会发现自己已被取代并自行退出
        self.loop_token.fetch_add(1, Ordering::SeqCst);
        self.set_phase(RemotePhase::Starting, "");
        let hub = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            hub.run_connection_loop().await;
        });
    }

    /// 关闭：清 running 让重连循环退出，销毁房间，断开手机。
    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        // 代次 +1：正在跑的那个连接任务下次醒来即失效
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.send(&DesktopToRelay::RoomDestroy);
        // 队列的接收端在连接任务里，这里只断 sender；连接任务退出时会自行清理
        self.set_sink(None);
        *lock(&self.link) = None;
        *lock(&self.link_expires_at) = 0;
        self.phones.store(0, Ordering::Relaxed);
        self.set_phase(RemotePhase::Idle, "");
    }

    /// 忘掉本机的设备密钥，下次握手改用注册码重新注册。
    ///
    /// 两处调用：relay 报 `key_expired`（自动），以及用户在面板上点
    /// 「重新注册」（怀疑密钥泄露、或换了 relay 但地址没改）。
    fn forget_device_key(&self) {
        let mut config = lock(&self.config);
        if config.device_key.trim().is_empty() {
            return;
        }
        config.forget_device_key();
        if let Err(error) = config::save(&self.app, &config) {
            log::warn!("清除设备密钥失败：{error}");
        }
        log::info!("已清除本机设备密钥，下次连接将重新注册");
    }

    /// 刷新二维码：换一把新密钥，旧地址立即作废。
    /// 验证码一并换新——链接既然作废，同一个码不该继续有效。
    pub fn refresh(self: &Arc<Self>) {
        let (code, view_only) = {
            let config = lock(&self.config);
            (config.effective_code(), config.view_only)
        };
        *lock(&self.current_code) = code.clone();
        // 刷新即按新档位生效：旧链接在 relay 换钥后立即断开，本地不能在新房间
        // 就绪前继续用旧档位放行会话请求。
        *lock(&self.view_only) = view_only;
        // 刷新链接作废旧手机连接；新手机重新扫码后用公钥封装新的内容密钥。
        self.send(&DesktopToRelay::RoomRefresh { code, view_only });
        *lock(&self.content_secret) = String::new();
        *lock(&self.link) = None;
        *lock(&self.link_expires_at) = 0;
        // 刷新期间不应继续展示旧地址
        self.emit_status();
    }

    /// 验证码连续输错达上限：relay 已销毁房间，这里把远程彻底停掉。
    ///
    /// 停得比「断开」更彻底——**连总开关一起关掉并落盘**。理由是这属于
    /// 安全事件：如果只断连接、开关还开着，重连循环会立刻又开一个新房间，
    /// 攻击者就能反复触发，用户根本来不及处理。要恢复必须由用户手动重新开启。
    fn on_lockout(self: &Arc<Self>, reason: &str, attempts: u32) {
        // relay 报来的次数是权威值，但两端常量必须一致才谈得上「对齐」——
        // relay 侧改了阈值而这里没跟上时，attempts 会小于本地上限，
        // 那说明服务端放宽了策略。此时仍然停远程（宁可严），但把差异记进日志，
        // 否则这个常量会一直是个没人读的装饰。
        if attempts < MAX_CODE_ATTEMPTS {
            log::warn!(
                "中转服务的验证码容错次数（{attempts}）与本端（{MAX_CODE_ATTEMPTS}）不一致，两端需同步调整"
            );
        }
        log::error!("远程安全锁定：{reason}（累计 {attempts} 次）");
        crate::telemetry::record_internal_error_here!(
            crate::telemetry::ErrorCode::Network,
            crate::telemetry::ErrorScope::App,
            crate::telemetry::ErrorStage::Runtime,
            Some("remote_lockout"),
            Some("auth"),
            Some(false)
        );
        self.shutdown_with_error(reason);
        // 单独再发一次：前端要据此弹提醒，状态快照里只有 message 容易被忽略
        let _ = self.app.emit(
            LOCKOUT_EVENT,
            serde_json::json!({ "reason": reason, "attempts": attempts }),
        );
    }

    /// 永久性失败的统一收尾：**总开关关掉并落盘**，重连循环退出，状态停在
    /// Error 并保留原因。只断连接不关开关的话，重连循环会立刻再试一轮，
    /// 而永久性错误（验证码锁定、注册码被拒）重试一万次也是同样结果。
    fn shutdown_with_error(&self, reason: &str) {
        {
            let mut config = lock(&self.config);
            if config.enabled {
                config.enabled = false;
                let snapshot = config.clone();
                if let Err(error) = config::save(&self.app, &snapshot) {
                    log::warn!("停用远程控制时落盘失败：{error}");
                }
            }
        }
        self.running.store(false, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.set_sink(None);
        *lock(&self.link) = None;
        *lock(&self.link_expires_at) = 0;
        *lock(&self.current_code) = String::new();
        self.phones.store(0, Ordering::Relaxed);
        self.set_phase(RemotePhase::Error, reason);
    }

    /// 验证码方式切换。自定义码非法时直接报错，不静默改配置。
    pub fn set_code_mode(
        self: &Arc<Self>,
        mode: CodeMode,
        custom: Option<String>,
    ) -> Result<(), String> {
        {
            let mut config = lock(&self.config);
            if let Some(code) = custom {
                let normalized =
                    config::validate_custom_code(&code).map_err(reason_code_message)?;
                config.custom_code = normalized;
            }
            config.code_mode = mode;
            if mode == CodeMode::Custom && config.custom_code.is_empty() {
                return Err("请先填写 6 位数字验证码".into());
            }
        }
        let snapshot = lock(&self.config).clone();
        config::save(&self.app, &snapshot)?;
        self.emit_status();
        Ok(())
    }

    fn config_mut(&self) -> std::sync::MutexGuard<'_, RemoteConfig> {
        lock(&self.config)
    }

    /// 落库配置。地址或密钥变更时必须断开重连——旧连接握着手里的旧凭据，
    /// 留着会出现「改了地址却还连着旧 relay」的错觉。
    pub fn update_config(
        self: &Arc<Self>,
        relay_url: Option<String>,
        device_secret: Option<String>,
        room_ttl_days: Option<u32>,
        view_only: Option<bool>,
        enroll_id: Option<String>,
    ) -> Result<(), String> {
        // 只有凭据/地址变更才需要断开重连；有效期档位只影响之后建的房间，
        // 在跑的房间由用户点「刷新二维码」主动按新档续期，改档不该踢掉手机。
        let mut credentials_changed = false;
        {
            let mut config = self.config_mut();
            if let Some(url) = relay_url {
                let changed = url.trim() != config.relay_url.trim();
                config.relay_url = url.trim().to_string();
                // 换了中转服务 = 换了一套设备表，旧设备密钥在那边不存在。
                // 不清掉的话新地址会一直报 unknown_device，而用户看不出原因。
                if changed {
                    config.forget_device_key();
                    credentials_changed = true;
                }
            }
            if let Some(secret) = device_secret {
                if secret.trim() != config.device_secret.trim() {
                    config.forget_device_key();
                    credentials_changed = true;
                }
                config.device_secret = secret.trim().to_string();
            }
            if let Some(days) = room_ttl_days {
                // 白名单外的值钳回默认：UI 下拉不会产出，兜的是手改 JSON
                config.room_ttl_days = config::normalize_room_ttl_days(days);
            }
            if let Some(read_only) = view_only {
                config.view_only = read_only;
            }
            if let Some(id) = enroll_id {
                let next = id.trim().to_string();
                // 编号变了 = 换了一把码，本机那把设备密钥属于旧码名下。
                // 不清掉的话新码的台数上限算不进这台，新码的配额被白占。
                if next != config.enroll_id {
                    config.forget_device_key();
                    credentials_changed = true;
                }
                config.enroll_id = next;
            }
        }
        let snapshot_config = lock(&self.config).clone();
        config::save(&self.app, &snapshot_config)?;
        if credentials_changed {
            self.stop();
            if snapshot_config.enabled {
                self.start();
            }
        }
        self.emit_status();
        Ok(())
    }

    /// 清掉本机设备密钥并立刻用注册码重新连一次。
    ///
    /// 断开重连是必须的：光落盘不管的话，连接任务手里还握着一把作废的密钥，
    /// 用户点了按钮却什么都没发生。
    pub fn reset_enrollment(self: &Arc<Self>) -> Result<(), String> {
        self.forget_device_key();
        let was_enabled = lock(&self.config).enabled;
        self.stop();
        if was_enabled {
            self.start();
        }
        self.emit_status();
        Ok(())
    }

    pub fn set_enabled(self: &Arc<Self>, enabled: bool) -> Result<(), String> {
        {
            let mut config = self.config_mut();
            if config.enabled == enabled {
                return Ok(());
            }
            config.enabled = enabled;
        }
        let snapshot_config = lock(&self.config).clone();
        config::save(&self.app, &snapshot_config)?;
        if enabled {
            self.start();
        } else {
            self.stop();
        }
        self.emit_status();
        Ok(())
    }

    /// 开/关共享模型配置同步。
    ///
    /// 不需要重连：同步走的是同一条已鉴权的 ws 连接，与房间无关。
    /// 关掉只是让推送/拉取入口拒绝执行，本机已有的供应商配置不动。
    pub fn set_models_sync_enabled(self: &Arc<Self>, enabled: bool) -> Result<(), String> {
        {
            let mut config = self.config_mut();
            if config.models_sync_enabled == enabled {
                return Ok(());
            }
            config.models_sync_enabled = enabled;
        }
        let snapshot_config = lock(&self.config).clone();
        config::save(&self.app, &snapshot_config)?;
        self.emit_status();
        Ok(())
    }

    /// 设置同步密钥（口令）。空串 = 清除，清除后推送/拉取都会拒绝执行。
    ///
    /// 落盘的是口令本身而不是派生出的密钥：派生是确定性的（scrypt 参数固定），
    /// 每次重新派生比多存一份材料更安全——`remote.json` 里因此只有一份
    /// 需要保密的东西。
    pub fn set_models_sync_key(self: &Arc<Self>, key: String) -> Result<(), String> {
        {
            let mut config = self.config_mut();
            let next = key.trim().to_string();
            if next == config.models_sync_key.trim() {
                return Ok(());
            }
            config.models_sync_key = next;
        }
        let snapshot_config = lock(&self.config).clone();
        config::save(&self.app, &snapshot_config)?;
        self.emit_status();
        Ok(())
    }

    /// 同步密钥明文。只在本模块内部转手（加解密在同一进程内完成），
    /// 不经任何 IPC 出去——`to_public` 只回显「设没设」。
    pub(crate) fn models_sync_key(&self) -> String {
        lock(&self.config).models_sync_key.trim().to_string()
    }

    /// 开/关会话同步。与模型同步同款：不需要重连，关掉只让入口拒绝执行。
    pub fn set_session_sync_enabled(self: &Arc<Self>, enabled: bool) -> Result<(), String> {
        {
            let mut config = self.config_mut();
            if config.session_sync_enabled == enabled {
                return Ok(());
            }
            config.session_sync_enabled = enabled;
        }
        let snapshot_config = lock(&self.config).clone();
        config::save(&self.app, &snapshot_config)?;
        self.emit_status();
        Ok(())
    }

    /// 设置会话同步口令。空串 = 清除，清除后推送/拉取都会拒绝执行。
    pub fn set_session_sync_key(self: &Arc<Self>, key: String) -> Result<(), String> {
        {
            let mut config = self.config_mut();
            let next = key.trim().to_string();
            if next == config.session_sync_key.trim() {
                return Ok(());
            }
            config.session_sync_key = next;
        }
        let snapshot_config = lock(&self.config).clone();
        config::save(&self.app, &snapshot_config)?;
        self.emit_status();
        Ok(())
    }

    /// 连接 + 重连主循环。整个生命周期只跑在一个任务里，
    /// 退避在这里统一处理，避免每个失败分支各写一套重试。
    async fn run_connection_loop(self: Arc<Self>) {
        let mut backoff = Duration::from_secs(1);
        // 本循环持有的连接代次，循环外还要用它判断收尾时「我是不是最新一代」
        let mut generation = 0u64;
        // 握手期服务端明确拒绝的连续失败次数。**只在 connect_once 里自增**
        // （那是唯一知道「这是握手拒绝而非网络抖动」的地方），握手成功归零。
        // 单靠退避上限不够：协议层不匹配会一路退避到 30s 再无限重试，
        // 远程实际已不可用，日志却每 30 秒重复同一句。
        let mut handshake_failures = 0u32;
        // 本循环的归属令牌。被新的 start() 取代就退出
        let my_token = self.loop_token.load(Ordering::SeqCst);
        let superseded = || self.loop_token.load(Ordering::SeqCst) != my_token;
        while self.running.load(Ordering::SeqCst) && !superseded() {
            generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;

            match self.connect_once(generation, &mut handshake_failures).await {
                Ok(()) => {
                    // 正常断开（对方关的、服务重启的）：退避重置
                    backoff = Duration::from_secs(1);
                }
                Err(error) => {
                    if !self.running.load(Ordering::SeqCst) || superseded() {
                        break;
                    }
                    log::warn!("远程连接失败（{}s 后重试）：{error}", backoff.as_secs());
                    self.set_phase(RemotePhase::Error, &error);
                }
            }

            if !self.running.load(Ordering::SeqCst) || superseded() {
                break;
            }
            // 退避要可被取代打断。单纯 sleep 的话，stop() 之后紧跟着的
            // start() 会把 running 置回 true，睡醒的旧循环读到的仍是「运行中」，
            // 于是两个循环同时握手、同时申请房间。
            let wait = tokio::time::sleep(backoff);
            tokio::pin!(wait);
            tokio::select! {
                _ = &mut wait => {}
                _ = Self::wait_for_supersede(Arc::clone(&self), my_token) => break,
            }
            backoff = (backoff * 2).min(RECONNECT_MAX);
        }

        // 收尾：只在本代仍是最新连接时清状态，否则会踩掉刚建好的下一代
        if !superseded() && self.generation.load(Ordering::SeqCst) <= generation {
            self.set_sink(None);
            *lock(&self.link) = None;
            *lock(&self.link_expires_at) = 0;
            self.phones.store(0, Ordering::Relaxed);
            if self.running.load(Ordering::SeqCst) {
                self.set_phase(RemotePhase::Error, "远程连接已断开");
            } else {
                self.set_phase(RemotePhase::Idle, "");
            }
        }
    }

    /// 单次连接：握手 → 申请房间 → 收发循环，直到断开。
    ///
    /// 收 `&Arc<Self>` 而非 `&self`：锁定处理要改的是 hub 的整体状态
    /// （停连接、落盘开关），而它们散落在各个 `&self` 方法里，
    /// 拿不到 Arc 就没法在需要时重新取一次连接任务句柄。
    ///
    /// `my_generation` 是本代连接的身份。收尾时只有「我仍是最新一代」
    /// 才允许清 sink——否则 stop() 之后紧跟着的 start() 已经把新连接的
    /// sender 装上了，这一代无条件 set_sink(None) 会把它顶掉。表现是面板
    /// 仍显示「手机已连接」而所有帧静默丢失，日志里什么都没有。
    async fn connect_once(
        self: &Arc<Self>,
        my_generation: u64,
        handshake_failures: &mut u32,
    ) -> Result<(), String> {
        let url = self.relay_url();
        if url.is_empty() {
            return Err("未配置远程服务地址".into());
        }
        self.set_phase(RemotePhase::Starting, "");
        log::info!("远程控制：连接 relay {url}");

        // 设备密钥与注册码都是长期凭据，明文过网等于把它们交给链路上的任何人。
        // 回环地址是唯一的例外（本机自测），其余一律要求 TLS。
        if !url.starts_with("wss://") && !is_loopback_url(&url) {
            return Err("远程服务地址必须以 wss:// 开头（凭据不允许明文传输）".into());
        }

        let (host, port) = relay_endpoint(&url)?;

        let config = websocket_config();
        // 连接超时：目标（或代理）不可达时 TCP connect 会挂到系统级超时
        // （Windows 上约两分钟），这期间既进不了 select! 也感知不到 stop()，
        // 退避形同虚设。上限同时罩住隧道建立、TLS 与 WebSocket 握手三段。
        // 帧大小上限走 WebSocketConfig，Nagle 由 `proxy::connect_tunnel` 关掉。
        let (stream, _) = tokio::time::timeout(Duration::from_secs(15), async {
            // TCP 由 `proxy::connect_tunnel` 建（代理启用时经 HTTP CONNECT /
            // SOCKS5 隧道），WebSocket 与 TLS 握手在它给出的流上完成。
            // 直接交给 `connect_async*` 的话它会自己 `TcpStream::connect`，
            // 完全绕过设置页的应用代理。
            let socket = crate::proxy::connect_tunnel(&host, port).await?;
            tokio_tungstenite::client_async_tls_with_config(&url, socket, Some(config), None)
                .await
                .map_err(|error| std::io::Error::other(error.to_string()))
        })
        .await
        .map_err(|_| "连接远程服务超时（15 秒）".to_string())?
        .map_err(|error| format!("连接远程服务失败：{error}"))?;
        let (mut sink, mut source) = stream.split();
        let (tx, rx) = mpsc::channel::<String>(OUTBOUND_CAPACITY);

        // 握手帧也走队列：sink 归写侧任务独占，旁路直接 send 会与它并发写同一个
        // WebSocket（tungstenite 的 sink 不允许），帧序也会乱。
        //
        // 优先用设备密钥走快路径；没有才退回注册码。两条路径互斥，
        // 绝不能同时发——那等于每次连接都把注册码送上网络。
        let (key, enroll, device_id, view_only, enroll_id) = {
            let config = lock(&self.config);
            let device_key = config.device_key.trim().to_string();
            (
                if device_key.is_empty() {
                    None
                } else {
                    Some(device_key)
                },
                if config.has_device_key() {
                    None
                } else {
                    Some(config.device_secret.trim().to_string())
                },
                config.device_id.clone(),
                config.view_only,
                // 空串 = 不带该字段，relay 走兼容路径逐个比对启用码
                match config.enroll_id.trim() {
                    "" => None,
                    id => Some(id.to_string()),
                },
            )
        };
        let hello = DesktopToRelay::Hello {
            device_id,
            key,
            enroll,
            enroll_id,
            protocol: PROTOCOL_VERSION,
            meta: format!("{} {}", env!("CARGO_PKG_VERSION"), std::env::consts::OS),
        };
        if let Ok(text) = serde_json::to_string(&hello) {
            let len = text.len();
            if reserve_outbound_bytes(&self.outbound_bytes, len, OUTBOUND_BYTES)
                && !Self::enqueue_handshake(&tx, text)
            {
                self.outbound_bytes.fetch_sub(len, Ordering::Relaxed);
            }
        }
        self.set_sink(Some(tx));

        // 写侧任务：从队列取帧发出去，与读侧互不阻塞
        let outbound_bytes = Arc::clone(&self.outbound_bytes);
        let writer = tokio::spawn(async move {
            let mut guard = OutboundQueueGuard { rx, outbound_bytes };
            while let Some(text) = guard.rx.recv().await {
                let len = text.len();
                guard.outbound_bytes.fetch_sub(len, Ordering::Relaxed);
                if sink
                    .send(tokio_tungstenite::tungstenite::Message::Text(text))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });

        let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
        heartbeat.tick().await; // 首次 tick 立即返回，跳过
        let mut last_recv = tokio::time::Instant::now();
        let mut handshake_done = false;

        let result = loop {
            tokio::select! {
                incoming = source.next() => {
                    let Some(message) = incoming else {
                        break Err("远程服务关闭了连接".to_string());
                    };
                    let text = match message {
                        Ok(tokio_tungstenite::tungstenite::Message::Text(text)) => text,
                        Ok(tokio_tungstenite::tungstenite::Message::Close(_)) => {
                            break Err("远程服务请求断开".to_string())
                        }
                        Ok(_) => continue,
                        Err(error) => break Err(format!("连接错误：{error}")),
                    };
                    last_recv = tokio::time::Instant::now();
                    let frame: RelayToDesktop = match serde_json::from_str(&text) {
                        Ok(frame) => frame,
                        Err(error) => {
                            log::warn!("无法解析的远程帧：{error}");
                            continue;
                        }
                    };
                    // 只读房间的桌面端兜底：relay 那边也拦，但真正起会话的是这台机器，
                    // 中转漏检或被绕过时不能让一条只读链接在桌面上新建会话。
                    if *lock(&self.view_only) && is_session_mutation(&frame) {
                        log::warn!("只读房间收到会话请求帧，拒绝");
                        continue;
                    }
                    match frame {
                        RelayToDesktop::HelloOk { device_id: assigned, device_key, key_expires_at, .. } => {
                            handshake_done = true;
                            // 刚注册时 relay 会回一枚新密钥，必须落盘；快路径重连时是空的。
                            // 不落盘的话每次启动都要重新注册，注册码就等于天天上网线。
                            if let Some(issued) = device_key.filter(|k| !k.trim().is_empty()) {
                                let mut config = lock(&self.config);
                                config.device_key = issued;
                                if let Err(error) = config::save(&self.app, &config) {
                                    log::warn!("设备密钥落盘失败，下次启动需重新注册：{error}");
                                }
                                log::info!("设备已在中转服务注册");
                            }
                            if key_expires_at > 0 {
                                log::info!("设备密钥有效期至 {}", format_millis(key_expires_at));
                            }
                            log::info!("远程握手通过，设备 {assigned}");
                            // 握手一旦通过，此前的握手失败计数就该清零：它衡量的是
                            // 「连续握手被拒」，不是「连接总失败」。连上又断的房间刷新
                            // 不该让下一次真正的握手拒绝直接顶到停用上限。
                            *handshake_failures = 0;
                            self.set_phase(RemotePhase::Running, "");
                            self.emit_status();
                            // 验证码在本地生成：relay 只负责比对，不生成也不持有真值来源。
                            // 有效期档位同样由本端决定，relay 白名单钳制。
                            //
                            // 重连（link 还在）时沿用 current_code：relay 会按设备
                            // 复用房间的旧码，这里若换成新生成的码，面板显示的码与
                            // 房间实际生效的码就会错位——手机照面板输三次就把房间
                            // 锁死了。relay 端房间已死时，旧码直接用于新建，同样
                            // 自洽。首次建房（link 为空）才生成新码。
                            let (ttl_days, fresh_code) = {
                                let config = lock(&self.config);
                                (config.room_ttl_days, config.effective_code())
                            };
                            let existing = if lock(&self.link).is_some() {
                                lock(&self.current_code).clone()
                            } else {
                                String::new()
                            };
                            // 防御：空码复用等于把二次确认静默关掉
                            let code = if existing.trim().is_empty() { fresh_code } else { existing };
                            *lock(&self.current_code) = code.clone();
                            let public_key = (!self.content_public_key.is_empty()).then(|| self.content_public_key.clone());
                            self.send(&DesktopToRelay::RoomCreate { view_only, code, ttl_days, content_public_key: public_key });
                        }
                        RelayToDesktop::SecretEnvelope { secret } => {
                            match key_exchange::RemoteKeyPair::load_or_create(&self.app) {
                                Ok(pair) => match pair.unwrap_secret(&secret) {
                                    Ok(opened) => {
                                        *lock(&self.content_secret) = opened;
                                        *lock(&self.last_frame_counter) = 0;
                                        self.send(&DesktopToRelay::SecretReady);
                                        log::info!("远程内容密钥已建立");
                                    }
                                    Err(error) => log::warn!("远程内容密钥解封装失败：{error}"),
                                },
                                Err(error) => log::warn!("远程内容密钥读取失败：{error}"),
                            }
                        }
                        RelayToDesktop::Room { link, view_only: room_view_only, expires_at } => {
                            // relay 若替换内容公钥，就能解开手机封装的内容密钥。
                            // 桌面端必须核对回传公钥与本机生成值完全一致，否则拒绝建房。
                            if link.public_key != self.content_public_key {
                                self.running.store(false, Ordering::SeqCst);
                                self.set_phase(RemotePhase::Error, "中转返回的内容加密公钥与本机不一致，已停止远程");
                                break Err("远程内容公钥校验失败".into());
                            }
                            *lock(&self.view_only) = room_view_only;
                            *lock(&self.link) = Some(link.clone());
                            *lock(&self.link_expires_at) = expires_at;
                            log::info!(
                                "远程房间就绪 {}（{}），{} 到期",
                                link.room,
                                if room_view_only { "只读" } else { "可控制" },
                                format_millis(expires_at)
                            );
                            self.emit_status();
                        }
                        RelayToDesktop::Joined { phone_id } => {
                            // 先置位再补推 Index：send 的门槛靠这个计数放行
                            self.phones.store(1, Ordering::Relaxed);
                            log::info!("远程手机接入 {phone_id}");
                            self.set_phase(RemotePhase::Connecting, "");
                            self.emit_status();
                            // 补一份会话列表：手机刚连上时还没有
                            let tabs = lock(&self.tabs).clone();
                            let sidebar = lock(&self.sidebar).clone();
                            self.send(&DesktopToRelay::Index { tabs, sidebar });
                            self.set_phase(RemotePhase::Active, "");
                        }
                        RelayToDesktop::Left { phone_id } => {
                            self.phones.store(0, Ordering::Relaxed);
                            // 远程端已断开：版本号随之失效，否则面板会一直显示
                            // 上一个客户端的版本（那是别人的，不是现在这个）
                            *lock(&self.client_version) = String::new();
                            log::info!("远程手机断开 {phone_id}");
                            self.set_phase(RemotePhase::Running, "");
                        }
                        RelayToDesktop::RoomClosed { reason } => {
                            *lock(&self.link) = None;
                            *lock(&self.link_expires_at) = 0;
                            self.phones.store(0, Ordering::Relaxed);
                            self.set_phase(RemotePhase::Running, &reason);
                        }
                        RelayToDesktop::Data { tab, payload, phone_id } => {
                            self.on_phone_payload(&tab, &payload, phone_id.as_deref())
                        }
                        RelayToDesktop::SessionOpen { session_id } => self.emit_session_request(
                            serde_json::json!({ "t": "session_open", "sessionId": session_id }),
                        ),
                        RelayToDesktop::SessionCreate { cwd } => self.emit_session_request(
                            serde_json::json!({ "t": "session_create", "cwd": cwd }),
                        ),
                        RelayToDesktop::SessionMode { session_id, mode } => self.emit_session_request(
                            serde_json::json!({ "t": "session_mode", "sessionId": session_id, "mode": mode }),
                        ),
                        RelayToDesktop::SessionModel { session_id, selector } => self.emit_session_request(
                            serde_json::json!({ "t": "session_model", "sessionId": session_id, "selector": selector }),
                        ),
                        RelayToDesktop::TagUpdate { cwd, tags } => self.emit_session_request(
                            serde_json::json!({ "t": "tag_update", "cwd": cwd, "tags": tags }),
                        ),
                        RelayToDesktop::ModelsState {
                            revision,
                            payload,
                            updated_at,
                            updated_by,
                        } => self.on_models_state(ModelsPullResult {
                            revision,
                            payload,
                            updated_at,
                            updated_by,
                        }),
                        RelayToDesktop::ModelsPushed { revision, at } => self
                            .on_models_push_result(ModelsPushResult::Pushed { revision, at }),
                        RelayToDesktop::ModelsConflict {
                            revision,
                            updated_at,
                            updated_by,
                        } => self.on_models_push_result(ModelsPushResult::Conflict {
                            revision,
                            updated_at,
                            updated_by,
                        }),
                        RelayToDesktop::ModelsUpdated { at, by } => {
                            log::info!("共享模型配置已更新（{by}，{at}）");
                            // 只通知，不自动拉：拉取要写 models.yml（凭据文件），
                            // 必须由用户点确认后才做。渲染层收到事件后弹入口。
                            let _ = self
                                .app
                                .emit(MODELS_UPDATED_EVENT, serde_json::json!({ "at": at, "by": by }));
                        }
                        RelayToDesktop::SessionIndex { items } => self.on_session_index(items),
                        RelayToDesktop::SessionChunk { session_id, index, total, chunk } => {
                            self.on_session_chunk(&session_id, index, total, chunk)
                        }
                        RelayToDesktop::SessionDone { session_id, sha256, .. } => {
                            self.on_session_done(&session_id, &sha256)
                        }
                        RelayToDesktop::SessionPushed { session_id, revision, at, .. } => {
                            self.on_session_pushed(&session_id, revision, at)
                        }
                        RelayToDesktop::SecurityLockout { reason, attempts } => {
                            self.on_lockout(&reason, attempts);
                        }
                        RelayToDesktop::Error { code, message } => {
                            log::warn!("远程服务返回错误 {code}：{message}");
                            // 设备密钥过期/被吊销：清掉本机记录再断，让下一次重连
                            // 自动走注册码重新注册。不清的话会拿着同一把废密钥
                            // 无限重试，每次都得到同样的 key_expired。
                            if code == "key_expired" || code == "unknown_device" || code == "bad_secret" {
                                self.forget_device_key();
                            }
                            // 注册码被拒是永久性错误：重试永远得到同一个结果，
                            // 每 30 秒空转一次还消耗 relay 的注册限流。像验证码
                            // 锁定一样直接关掉总开关并落盘，让面板回到「未启用」，
                            // 由用户改对注册码后重新开启。
                            if code == "bad_enroll" {
                                self.shutdown_with_error(&message);
                                break Err(message);
                            }
                            // 会话同步的等待者也要立刻失败：relay 已明确拒绝，
                            // 挂着等 120 秒超时只会让用户以为卡死。
                            self.fail_pending_session_sync(&message);
                            if !handshake_done {
                                // 服务端明确拒绝的握手失败：先判要不要直接停用。
                                // 只对「服务端给了 code 的」计数 —— 连接超时、
                                // 心跳超时这类网络抖动重连一次就好，算进去会让
                                // 断网几分钟就永久停用远程。
                                *handshake_failures = handshake_failures.saturating_add(1);
                                if let Some(fatal) =
                                    fatal_handshake_error(&code, &message, *handshake_failures)
                                {
                                    log::error!("远程握手连续失败，已停用远程控制：{fatal}");
                                    crate::telemetry::record_internal_error_here!(
                                        crate::telemetry::ErrorCode::Network,
                                        crate::telemetry::ErrorScope::App,
                                        crate::telemetry::ErrorStage::Runtime,
                                        Some("remote_handshake_fatal"),
                                        Some("auth"),
                                        Some(false)
                                    );
                                    self.shutdown_with_error(&fatal);
                                    break Err(fatal);
                                }
                                break Err(message);
                            }
                            self.set_phase(RemotePhase::Error, &message);
                        }
                        RelayToDesktop::Pong => {}
                    }
                }

                _ = heartbeat.tick() => {
                    if last_recv.elapsed() > HEARTBEAT_TIMEOUT {
                        break Err("远程服务心跳超时".to_string());
                    }
                    // 心跳走队列而不是直连 sink：与业务帧同一条有序通道
                    self.send(&DesktopToRelay::Ping);
                }

                // 必须是普通分支而不是 select! 的 else 分支：
                // else 只在「其余分支全部就绪且禁用」时触发，而上面两个分支
                // 都是永不完成的长驻 await，else 永远不会执行 —— 本地关开关
                // 就再也传不到读循环里。
                _ = self.until_disconnected() => {
                    break Err("远程控制已关闭".to_string());
                }
            }
        };

        // 只在本代仍是最新连接时清 sink，避免顶掉刚装好的下一代
        if self.generation.load(Ordering::SeqCst) == my_generation {
            self.set_sink(None);
        }
        // 在途的同步请求必须叫醒：oneshot 挂着不只会让这一次调用永远等待，
        // 还会让后续所有 pull/push 撞上「上一次还在进行中」而直接被拒，
        // 表现为断线一次之后同步永久失灵，直到重启应用。
        self.fail_pending_models_sync("与中转服务的连接已断开");
        writer.abort();
        result
    }

    /// 轮询 `running`。tokio::select! 需要一个可 await 的分支来感知本地关闭，
    /// 没有真正的通知通道可用时这是最小代价的写法（20s 心跳节奏，感知够快）。
    async fn until_disconnected(&self) {
        while self.running.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// 轮询「我是否已被新的 start() 取代」。与 until_disconnected 同理，
    /// 只是看的是令牌而不是开关——开关会被下一次 start() 立刻置回 true。
    async fn wait_for_supersede(hub: Arc<Self>, my_token: u64) {
        loop {
            if hub.loop_token.load(Ordering::SeqCst) != my_token {
                return;
            }
            if !hub.running.load(Ordering::SeqCst) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
}

// ------------------------------------------------------------------ Tauri 命令

#[tauri::command]
pub fn remote_snapshot(hub: State<'_, std::sync::Arc<RemoteHub>>) -> RemoteSnapshot {
    hub.snapshot()
}

#[tauri::command]
pub fn remote_update_config(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    relay_url: Option<String>,
    device_secret: Option<String>,
    room_ttl_days: Option<u32>,
    view_only: Option<bool>,
    enroll_id: Option<String>,
) -> Result<RemoteSnapshot, String> {
    hub.update_config(
        relay_url,
        device_secret,
        room_ttl_days,
        view_only,
        enroll_id,
    )?;
    Ok(hub.snapshot())
}

#[tauri::command]
pub fn remote_set_enabled(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    enabled: bool,
) -> Result<RemoteSnapshot, String> {
    hub.set_enabled(enabled)?;
    Ok(hub.snapshot())
}

/// 忘掉本机设备密钥，下次连接用注册码重新注册一枚。
///
/// 用于「设备密钥疑似泄露」或「换了中转服务但地址填错」两种情况——
/// 这两种都会表现为「明明配了却连不上」，没有这个按钮就只能手删配置文件。
#[tauri::command]
pub fn remote_reset_enrollment(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
) -> Result<RemoteSnapshot, String> {
    hub.reset_enrollment()?;
    Ok(hub.snapshot())
}

#[tauri::command]
pub fn remote_refresh(hub: State<'_, std::sync::Arc<RemoteHub>>) -> RemoteSnapshot {
    hub.refresh();
    hub.snapshot()
}

#[tauri::command]
pub fn remote_publish_index(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    tabs: Vec<RemoteTab>,
    // 侧栏账本。旧桌面端不带这个参数：Option 天然按缺失解析成 None。
    sidebar: Option<SidebarSnapshot>,
) -> Result<(), String> {
    hub.publish_index(tabs, sidebar);
    Ok(())
}

/* ---------- 共享模型配置同步 ---------- */

/// 开/关模型配置同步。不需要重连：同步走同一条已鉴权的 ws 连接。
#[tauri::command]
pub fn remote_set_models_sync_enabled(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    enabled: bool,
) -> Result<RemoteSnapshot, String> {
    hub.set_models_sync_enabled(enabled)?;
    Ok(hub.snapshot())
}

/// 设置同步密钥（口令）。空串 = 清除，清除后推送/拉取都会拒绝执行。
#[tauri::command]
pub fn remote_set_models_sync_key(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    key: String,
) -> Result<RemoteSnapshot, String> {
    hub.set_models_sync_key(key)?;
    Ok(hub.snapshot())
}

/// 拉取共享配置并写入本机 models.yml。
///
/// 返回实际合并的供应商数。解密失败（密钥不匹配 / 数据损坏）是硬错误，
/// 原样抛给前端——绝不静默跳过，否则用户会以为同步成功而本机配置没变。
#[tauri::command]
pub async fn remote_models_pull(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
) -> Result<ModelsPullReport, String> {
    let key = hub.models_sync_key();
    let result = hub.pull_models().await?;
    if result.payload.trim().is_empty() {
        // 桶里还没有配置（新组首次拉取）：不是错误，也不用写盘
        return Ok(ModelsPullReport {
            imported: 0,
            revision: result.revision,
            updated_at: result.updated_at,
            updated_by: result.updated_by,
        });
    }
    let imported = models_sync::apply_remote_models(&result.payload, &key)?;
    Ok(ModelsPullReport {
        imported,
        revision: result.revision,
        updated_at: result.updated_at,
        updated_by: result.updated_by,
    })
}

/// 推送本机配置到共享桶。
///
/// 推的是**磁盘真相**（`read_root()`），不是前端缓存。撞上乐观锁时返回
/// `conflict` 字段，前端据此弹确认框，用户按过确认才带 force 重推。
#[tauri::command]
pub async fn remote_models_push(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    base_revision: i64,
    force: bool,
) -> Result<ModelsPushReport, String> {
    let key = hub.models_sync_key();
    let payload = models_sync::build_push_payload(&key)?;
    match hub.push_models(base_revision, force, payload).await? {
        ModelsPushResult::Pushed { revision, at } => Ok(ModelsPushReport {
            revision,
            at,
            conflict: None,
        }),
        ModelsPushResult::Conflict {
            revision,
            updated_at,
            updated_by,
        } => Ok(ModelsPushReport {
            revision,
            at: updated_at,
            conflict: Some(ModelsConflictInfo {
                revision,
                updated_at,
                updated_by,
            }),
        }),
    }
}

/// 拉取结果。`imported` 是实际合并进本机的供应商数。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsPullReport {
    pub imported: usize,
    pub revision: i64,
    pub updated_at: i64,
    pub updated_by: String,
}

/// 推送结果。`conflict` 非空 = 未覆盖，需要用户确认后 force 重推。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsPushReport {
    pub revision: i64,
    pub at: i64,
    pub conflict: Option<ModelsConflictInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsConflictInfo {
    pub revision: i64,
    pub updated_at: i64,
    pub updated_by: String,
}

/* ---------- 会话包同步 ---------- */

/// 开/关会话同步。与模型同步同款：不需要重连。
#[tauri::command]
pub fn remote_set_session_sync_enabled(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    enabled: bool,
) -> Result<RemoteSnapshot, String> {
    hub.set_session_sync_enabled(enabled)?;
    Ok(hub.snapshot())
}

/// 设置会话同步口令。空串 = 清除，清除后推送/拉取都会拒绝执行。
#[tauri::command]
pub fn remote_set_session_sync_key(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    key: String,
) -> Result<RemoteSnapshot, String> {
    hub.set_session_sync_key(key)?;
    Ok(hub.snapshot())
}

/// 列出本组已同步的会话包。
#[tauri::command]
pub async fn remote_session_list(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
) -> Result<Vec<SessionPackMeta>, String> {
    hub.list_sessions().await
}

/// 打包一个本机会话并推送到远端。
///
/// 打包调 `omp session pack`：归档成员布局、artifacts、图片 blob 全由引擎
/// 决定，这里只把它产出的 tar 加密后分片送出。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPushReport {
    pub session_id: String,
    pub project_key: String,
    pub revision: i64,
    pub bytes: usize,
    pub sha256: String,
}

#[tauri::command]
pub async fn remote_session_push(
    app: AppHandle,
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    session_file: String,
    project_key: String,
    project_name: String,
    cwd: String,
    title: String,
) -> Result<SessionPushReport, String> {
    let hub = hub.inner().clone();
    let key = hub.session_sync_key();
    if key.is_empty() {
        return Err("未设置会话同步密钥".into());
    }
    let staging = crate::session_sync::ensure_staging(&app)?;
    // pack 是阻塞的子进程等待，必须离开 tokio worker
    let packed = tauri::async_runtime::spawn_blocking({
        let file = session_file.clone();
        let staging = staging.clone();
        let key = key.clone();
        move || crate::session_sync::pack_session(&file, &key, &staging)
    })
    .await
    .map_err(|error| format!("打包任务失败：{error}"))??;

    let session_id = session_id_of(&session_file);
    if session_id.is_empty() {
        return Err("无法从会话文件名解析出会话 id".into());
    }
    let meta = SessionPackMeta {
        session_id: session_id.clone(),
        project_key,
        project_name,
        cwd,
        title,
        bytes: packed.bytes,
        sha256: packed.sha256.clone(),
        revision: 0,
        updated_at: 0,
        updated_by: String::new(),
    };
    let revision = hub.push_session(meta.clone(), packed.payload).await?;
    Ok(SessionPushReport {
        session_id,
        project_key: meta.project_key,
        revision,
        bytes: packed.bytes,
        sha256: packed.sha256,
    })
}

/// 从远端拉取一个会话包并落地到 `cwd`。
///
/// 落地走 `omp session unpack`：它负责重写会话头 cwd、搬运 artifacts 与
/// blob、追加迁移说明——路径对应的核心语义在引擎里，这里不重复实现。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPullReport {
    pub session_id: String,
    pub session_file: String,
}

#[tauri::command]
pub async fn remote_session_pull(
    app: AppHandle,
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    session_id: String,
    cwd: String,
) -> Result<SessionPullReport, String> {
    let hub = hub.inner().clone();
    let key = hub.session_sync_key();
    if key.is_empty() {
        return Err("未设置会话同步密钥".into());
    }
    let blob = hub.fetch_session(&session_id).await?;
    let staging = crate::session_sync::ensure_staging(&app)?;
    let unpacked = tauri::async_runtime::spawn_blocking({
        let payload = blob.payload.clone();
        let cwd = cwd.clone();
        let key = key.clone();
        let staging = staging.clone();
        // 摘要来自 relay 索引，比对能挡住传输/存储损坏；空串 = 旧数据不校验
        let expected = blob.sha256.clone();
        move || crate::session_sync::unpack_session(&payload, &key, &cwd, &staging, &expected)
    })
    .await
    .map_err(|error| format!("落地任务失败：{error}"))??;
    Ok(SessionPullReport {
        session_id: blob.session_id,
        session_file: unpacked.session_file,
    })
}

/// 查询哪些会话正被运行中的 omp 持有。自动同步据此跳过正在写的会话。
#[tauri::command]
pub async fn session_lease_probe(session_ids: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::session_sync::leased_sessions(&session_ids))
        .await
        .map_err(|error| format!("租约查询任务失败：{error}"))?
}

/// 会话文件名形如 `<时间戳>_<会话id>.jsonl`。取不到返回空串。
fn session_id_of(session_file: &str) -> String {
    std::path::Path::new(session_file.trim())
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| stem.rsplit_once('_').map(|(_, id)| id.to_string()))
        .unwrap_or_default()
}

/// 切换验证码方式。自定义码非法时后端直接拒绝并给出原因，
/// 不做静默兜底——静默降级会让用户以为有二次确认而实际没有。
#[tauri::command]
pub fn remote_set_code(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    mode: CodeMode,
    custom_code: Option<String>,
) -> Result<RemoteSnapshot, String> {
    hub.set_code_mode(mode, custom_code)?;
    Ok(hub.snapshot())
}

/// 渲染层 → 手机的命令代理帧（`cmd_response` / `event_push`）。
///
/// 与 `on_phone_cmd` 对称的另一半：Rust 只打包进保留 tab，不解释内容。
/// 远程未连接时 send() 自行丢弃——手机端的请求-响应配对靠超时收尾。
#[tauri::command]
pub fn remote_cmd_send(
    hub: State<'_, std::sync::Arc<RemoteHub>>,
    payload: String,
) -> Result<(), String> {
    if payload.len() > MAX_PAYLOAD_BYTES {
        return Err(format!("命令代理帧超限：{} 字节", payload.len()));
    }
    hub.send(&DesktopToRelay::Data {
        tab: REMOTE_CMD_TAB.to_string(),
        payload,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回环豁免必须按**精确主机名**判。
    ///
    /// 回归的是前缀判断：`ws://127.0.0.1.evil.com` 曾被判成回环，于是
    /// 「明文传输豁免」这条边界失效——设备密钥与全部会话内容会走明文
    /// WebSocket 发给攻击者服务器，界面上却看不出任何异常。
    #[test]
    fn loopback_exemption_requires_exact_host() {
        for ok in [
            "ws://127.0.0.1",
            "ws://127.0.0.1:8787",
            "ws://127.0.0.1:8787/ws",
            "ws://localhost",
            "ws://localhost:8787/ws",
            "ws://[::1]",
            "ws://[::1]:8787/ws",
        ] {
            assert!(is_loopback_url(ok), "回环地址应放行：{ok}");
        }
        for bad in [
            "ws://127.0.0.1.evil.com/ws",
            "ws://localhost.evil.com/ws",
            "ws://127.0.0.1x/ws",
            "ws://localhost.evil/ws",
            "wss://127.0.0.1.evil.com/ws",
            "https://127.0.0.1/ws",
            "ws://10.0.0.1:8787/ws",
        ] {
            assert!(!is_loopback_url(bad), "非回环地址不应放行明文：{bad}");
        }
    }

    /// relay 地址解析：TCP 由自建隧道建立，主机/端口必须从这里取对
    #[test]
    fn relay_endpoint_parses_host_and_port() {
        assert_eq!(
            relay_endpoint("wss://relay.example.com/ws").unwrap(),
            ("relay.example.com".to_string(), 443)
        );
        assert_eq!(
            relay_endpoint("wss://relay.example.com:8443/ws").unwrap(),
            ("relay.example.com".to_string(), 8443)
        );
        assert_eq!(
            relay_endpoint("ws://127.0.0.1:8787").unwrap(),
            ("127.0.0.1".to_string(), 8787)
        );
        // IPv6 字面量：方括号只属于 URL，连接目标不带
        assert_eq!(
            relay_endpoint("wss://[::1]:9000/ws").unwrap(),
            ("::1".to_string(), 9000)
        );
        assert_eq!(
            relay_endpoint("wss://[::1]/ws").unwrap(),
            ("::1".to_string(), 443)
        );
        // userinfo 不属于连接目标
        assert_eq!(
            relay_endpoint("wss://user:pw@relay.example.com/ws").unwrap(),
            ("relay.example.com".to_string(), 443)
        );
        assert!(relay_endpoint("relay.example.com/ws").is_err());
        assert!(relay_endpoint("wss://").is_err());
        assert!(relay_endpoint("wss://relay.example.com:abc/ws").is_err());
    }

    #[test]
    fn phase_serializes_as_camel_case() {
        // 前端按这些字面量选文案，拼错不会报错只会静默落到默认分支
        assert_eq!(
            serde_json::to_string(&RemotePhase::Idle).unwrap(),
            r#""idle""#
        );
        assert_eq!(
            serde_json::to_string(&RemotePhase::Running).unwrap(),
            r#""running""#
        );
    }

    /// 握手帧必须真的进队列。
    ///
    /// 回归的是「`let _ = tx.send(text)` 丢掉 future」：那样 hello 一字节都
    /// 发不出去，relay 收到的第一帧是 data，直接以 `hello_required` 拒绝，
    /// 表现是远程控制永远停在「连接失败：首帧必须是 hello」。
    #[test]
    fn handshake_frame_really_enters_queue() {
        let (tx, mut rx) = mpsc::channel::<String>(OUTBOUND_CAPACITY);
        assert!(RemoteHub::enqueue_handshake(&tx, r#"{"t":"hello"}"#.to_string()));
        assert_eq!(rx.try_recv().unwrap(), r#"{"t":"hello"}"#);
    }

    #[test]
    fn outbound_queue_guard_releases_undelivered_bytes_on_drop() {
        let (tx, rx) = mpsc::channel::<String>(8);
        let counter = Arc::new(AtomicUsize::new(0));
        for text in ["abc", "defg"] {
            assert!(reserve_outbound_bytes(&counter, text.len(), OUTBOUND_BYTES));
            tx.try_send(text.to_string()).unwrap();
        }
        assert_eq!(counter.load(Ordering::Relaxed), 7);
        drop(OutboundQueueGuard {
            rx,
            outbound_bytes: Arc::clone(&counter),
        });
        assert_eq!(counter.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn failed_handshake_enqueue_reports_false() {
        let (tx, _rx) = mpsc::channel::<String>(1);
        tx.try_send("occupied".to_string()).unwrap();
        assert!(!RemoteHub::enqueue_handshake(&tx, "hello".to_string()));
    }

    #[test]
    fn outbound_reservation_guard_releases_cancelled_send_budget() {
        let counter = Arc::new(AtomicUsize::new(0));
        assert!(reserve_outbound_bytes(&counter, 10, 100));
        {
            let _guard = OutboundReservation::new(Arc::clone(&counter), 10);
        }
        assert_eq!(
            counter.load(Ordering::Relaxed),
            0,
            "发送 future 被取消时预留字节必须归还"
        );
        assert!(reserve_outbound_bytes(&counter, 10, 100));
        let mut guard = OutboundReservation::new(Arc::clone(&counter), 10);
        guard.disarm();
        drop(guard);
        assert_eq!(
            counter.load(Ordering::Relaxed),
            10,
            "发送成功后已入队的字节由 writer 归还，守卫不能重复扣减"
        );
    }

    #[test]
    fn outbound_byte_budget_rejects_oversized_and_recovers_after_drain() {
        let counter = AtomicUsize::new(0);
        assert!(reserve_outbound_bytes(&counter, 60, 100));
        assert!(!reserve_outbound_bytes(&counter, 50, 100));
        assert_eq!(counter.load(Ordering::Relaxed), 60);
        counter.fetch_sub(60, Ordering::Relaxed);
        assert!(reserve_outbound_bytes(&counter, 100, 100));
    }

    /// 协议版本不匹配重试无意义：第一次就必须停用。
    #[test]
    fn bad_protocol_is_fatal_on_first_failure() {
        let fatal =
            fatal_handshake_error("bad_protocol", "版本不一致", 1).expect("版本不匹配不该重试");
        assert_eq!(fatal, "版本不一致", "沿用 relay 原文案，不另造说法");
    }

    /// 回归 `hello_required` 空转 87 次：同类拒绝累计到上限必须停用。
    #[test]
    fn repeated_handshake_rejection_eventually_goes_fatal() {
        let msg = "首帧必须是 hello";
        for failures in 1..MAX_HANDSHAKE_FAILURES {
            assert!(
                fatal_handshake_error("hello_required", msg, failures).is_none(),
                "第 {failures} 次仍应重试（给网络抖动留余量）"
            );
        }
        let fatal = fatal_handshake_error("hello_required", msg, MAX_HANDSHAKE_FAILURES)
            .expect("达到上限必须停用，否则会 30s 一次无限空转");
        assert!(fatal.contains(msg), "停用原因要带上服务端原文：{fatal}");
    }

    /// 计数只加在握手期：握手通过后的错误不能触发停用判定。
    /// （调用点保证只在 `!handshake_done` 时调用本函数，这里钉住边界值。）
    #[test]
    fn fatal_reason_stays_out_of_reach_before_threshold() {
        assert!(fatal_handshake_error("hello_required", "x", 0).is_none());
    }

    /// 门槛只挡内容帧，不能挡建链帧。
    ///
    /// 这是本改动的全部风险点：门槛一旦误伤 room_create，手机扫了码
    /// 永远停在「等待手机」，而且桌面端看不出任何异常。
    #[test]
    fn only_content_frames_need_a_phone() {
        assert!(needs_phone(&DesktopToRelay::Data {
            tab: "t".into(),
            payload: "{}".into()
        }));
        assert!(needs_phone(&DesktopToRelay::Index {
            tabs: Vec::new(),
            sidebar: None,
        }));

        for frame in [
            DesktopToRelay::RoomDestroy,
            DesktopToRelay::Ping,
            DesktopToRelay::RoomRefresh {
                code: "123456".into(),
                view_only: false,
            },
            DesktopToRelay::RoomCreate {
                view_only: false,
                code: String::new(),
                ttl_days: 30,
                content_public_key: None,
            },
        ] {
            assert!(!needs_phone(&frame), "建链帧被门槛挡住，手机将永远连不上");
        }
        // hello 带设备密钥，不能因为逐字段构造而漏掉判定
        let hello = DesktopToRelay::Hello {
            device_id: "d".into(),
            key: None,
            enroll: None,
            enroll_id: None,
            protocol: PROTOCOL_VERSION,
            meta: String::new(),
        };
        assert!(!needs_phone(&hello));
    }

    /// 入站传输层上限必须覆盖 AEAD + base64url 后的最大明文帧。
    #[test]
    fn websocket_limit_covers_encrypted_payload() {
        let config = websocket_config();
        assert_eq!(config.max_message_size, Some(MAX_ENCRYPTED_PAYLOAD_BYTES));
        assert!(
            config.max_message_size.unwrap() > MAX_PAYLOAD_BYTES,
            "加密帧比明文大，传输层不能仍按明文上限截断"
        );
    }

    /// 只读兜底必须恰好覆盖五类会话请求帧，且不能误伤 `Data` 与 `Pong`：
    /// `Data` 有自己的拦截，`Pong` 是心跳，挡了连接会被判死。
    #[test]
    fn session_mutation_covers_exactly_the_request_frames() {
        assert!(is_session_mutation(&RelayToDesktop::SessionOpen {
            session_id: "s".into()
        }));
        assert!(is_session_mutation(&RelayToDesktop::SessionCreate {
            cwd: "c".into()
        }));
        assert!(is_session_mutation(&RelayToDesktop::SessionMode {
            session_id: "s".into(),
            mode: "edit".into()
        }));
        assert!(is_session_mutation(&RelayToDesktop::SessionModel {
            session_id: "s".into(),
            selector: "m".into()
        }));
        assert!(is_session_mutation(&RelayToDesktop::TagUpdate {
            cwd: "c".into(),
            tags: Vec::new()
        }));

        assert!(!is_session_mutation(&RelayToDesktop::Data {
            tab: "t".into(),
            payload: "{}".into(),
            phone_id: None
        }));
        assert!(!is_session_mutation(&RelayToDesktop::Pong));
    }
}
