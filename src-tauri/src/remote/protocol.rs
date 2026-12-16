//! 远程控制的线上协议。
//!
//! 三方：桌面端（device）、relay 中转、手机端（phone）。relay 是**纯管道**——
//! 它按房间把 `data` 帧在两端之间转发，一个字节的会话内容都不解析。
//! `payload` 恒为 omp 的一行原始 NDJSON，解析只发生在手机端（复用 transcript.ts）
//! 与桌面端渲染层，Rust 侧永不解释帧语义。
//!
//! 与 omp 自带 collab 的分工不同：collab 的 host 端绑定 TUI 交互上下文
//! （CollabHost 吃 InteractiveModeContext，靠 sessionManager.snapshotForReplication
//! 复制整份会话状态），`--mode rpc` 模式下根本起不来。这里的 host 是 Rust 进程
//! 本身，管道已经现成，因此可以做到零解析转发。

use serde::{Deserialize, Serialize};

/// 协议版本。三方握手时各自上报，不一致直接断开，避免字段语义错位。
///
/// v2 把「授权」与「连接」拆成两把钥匙：v1 只有一把共享的 secret，
/// 所有桌面端互相通用且永不过期。v2 起：
///   - `key`  = 本机在 relay 侧注册的设备密钥（每台独有、会过期）
///   - `enroll` = 注册码，只在设备密钥缺失/过期时用来换一把新的
/// 换过之后 `enroll` 永远不再上网线。
pub const PROTOCOL_VERSION: u32 = 3;

/// 单个 omp 帧的字节上限。omp RPC v2 的逻辑帧上限是 64 MiB（见 rpc-client.ts
/// 的 RPC_MAX_CHUNK_BYTES），但真正走网络的单帧超过 8 MiB 就没有实用价值，
/// 且会让弱网手机端内存爆掉。超限直接丢弃并告警，不做分片。
pub const MAX_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;
/// AEAD + base64url 膨胀后的网络上限；relay 与桌面端必须一致。
pub const MAX_ENCRYPTED_PAYLOAD_BYTES: usize = 12 * 1024 * 1024;

/// 会话包单个分片的密文上限（base64 前）。
///
/// 取 1 MiB 而不是贴着 8 MiB：一个 `session_push` 帧除了 `chunk` 还要带
/// 元数据，且 base64 会膨胀 4/3。1 MiB 分片下整帧约 1.4 MiB，离上限
/// 有足够余量，也不至于让一个大包被切成上百帧。
pub const SESSION_CHUNK_BYTES: usize = 1024 * 1024;

/// 已同步的会话包元数据。relay 只存这些明文索引字段用于列表展示，
/// 会话内容本身永远是密文。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionPackMeta {
    /// omp 会话 id（UUID v7）。
    pub session_id: String,
    /// 跨平台的项目身份：优先 git remote，退化时是项目目录名。
    /// 两端据此把「同一个项目」认出来，而不是靠绝对路径。
    pub project_key: String,
    /// 项目显示名（给人看）。
    pub project_name: String,
    /// 推送方机器上的绝对路径。仅作展示与排查，不参与匹配。
    #[serde(default)]
    pub cwd: String,
    /// 会话标题。
    #[serde(default)]
    pub title: String,
    /// 明文归档字节数。
    #[serde(default)]
    pub bytes: usize,
    /// 明文归档的 sha256。
    pub sha256: String,
    /// 版本号：同 id 每推一次自增。0 = 旧数据缺该字段。
    #[serde(default)]
    pub revision: i64,
    /// 服务端记录时间（毫秒）。
    #[serde(default)]
    pub updated_at: i64,
    /// 推送方设备 id。
    #[serde(default)]
    pub updated_by: String,
}

/// `key` 用于 relay 鉴权；内容密钥由手机随机生成，用 `public_key` 封装后
/// 经 relay 转交桌面私钥。relay 不接触内容密钥明文。
/// 链接形态：`https://<host>/r/<roomId>#<key>`
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteLink {
    /// 房间标识（公开，进 URL 路径）
    pub room: String,
    /// 房间鉴权令牌（私密，进 URL fragment，握手交给 relay）
    pub key: String,
    /// 内容密钥交换用公钥。手机扫码后据此封装随机内容密钥。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub public_key: String,
    /// 手机可直接打开的完整地址
    pub url: String,
}

/// 手机端可见的会话条目。桌面端渲染层定期整表推给 Rust，再由 relay 转发。
/// 手机据此渲染会话列表——relay 不认识 tab，它只认字符串。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTab {
    /// 手机端会话键。运行中的会话是渲染层 tabId——Rust 给每一行 omp NDJSON
    /// 打的 `tab` 字段就是它，手机按它归档消息，两者必须相等。
    pub id: String,
    /// 会话文件 id（omp session id）。手机请求恢复会话时用它；历史条目等于 `id`。
    #[serde(default)]
    pub session_id: String,
    /// 本次恢复的源会话文件 id；resume fork 后手机仍用它迁移历史条目。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub resume_id: String,
    /// 运行中会话的管道标识（与 `id` 相同）；空串 = 该会话当前没在跑，
    /// 上行帧无处可写，Rust 侧直接拒绝。
    #[serde(default)]
    pub runtime: String,
    /// 会话标题（渲染层给的可读名）
    pub title: String,
    /// 工作区路径
    pub cwd: String,
    /// 运行态：idle / running / completed / error / stopped（只有会话文件）
    pub status: String,
    /// 当前对话模式 plan / confirm / edit / full；历史会话为空串（未知）
    #[serde(default)]
    pub mode: String,
    /// 是否有未读的新输出（手机不在前台时置位，回到前台清掉）
    #[serde(default)]
    pub unread: bool,
    /// 会话创建时刻（ms，首条消息时间；取不到为 0）。手机首页按创建时间排序用。
    #[serde(default)]
    pub created_at: i64,
    /// 最近活动时刻（ms，帧流或末条消息，取大者；取不到为 0）。
    /// 手机首页显示「更新于 …」并按更新时间排序用。0 = 旧版桌面端未提供。
    #[serde(default)]
    pub updated_at: i64,
    /// 项目标签（渲染层 projects store 里的项目标签；旧桌面端/未打标签 = 空）。
    /// 可选字段，旧手机解析忽略、旧桌面不发，两端互兼容，无需升协议版本。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// 会话是否被置顶（渲染层 projects store 的组内置顶）。旧桌面端/未置顶 = false。
    /// 与 `projectOrder` 同源：远程端没有桌面那份 localStorage，只能由桌面下发。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pinned: bool,
    /// 侧栏右侧小点的运行结果：running / failed / done / stopped。
    ///
    /// 与 `status`（idle/running/error/stopped）分开而不是复用：`status` 被
    /// 手机聊天页的词条映射消费，语义是「这条会话此刻怎么样」；这里是侧栏
    /// 小点的**上一次回合结果**，由桌面 `visibleRunState` 算出（含「看过的
    /// 失败不再挂红」与持久化运行记录回落），远程端自己算不出来——它没有
    /// 桌面那份注册表与运行记录账本。旧桌面端缺失时为空串，远程端按 stopped 处理。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub run_state: String,
}

/// 侧栏外观快照：桌面端 projects store 与 settings 里**决定列表顺序与可见性**的那部分。
///
/// 远程端（手机/浏览器）跑的是 relay 域名下的另一份页面，这些账本在它那儿是空的：
/// `projectOrder`（项目拖拽序）为空 → 项目组按「各组最新会话 mtime」排，与桌面
/// 用户拖出来的顺序不一致；`archivedSessionIds` 为空 → 回收站里的会话照常显示
/// （桌面 43 条、远程 186 条的那种差距）；`pinnedSessions` 为空 → 组内置顶失效；
/// `sessionNames` 为空 → 桌面改过的会话名远程看不到；`activeWorkspace` 为空 →
/// 当前工作区置顶失效。
///
/// 运行态不在这里：它随每个 `RemoteTab.runState` 逐条下发（见该字段注释）。
///
/// 全量推而非增量：会话数百条量级，且只在变化时才发（桌面轮询里比较后推送）。
/// shortcut: 若单机会话上千、快照本身开始占带宽，再改增量 diff。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidebarSnapshot {
    /// 当前工作区（侧栏第一个项目组置顶的依据）
    #[serde(default)]
    pub active_workspace: String,
    /// 项目组顺序（桌面拖出来的；未提及的项目在桌面侧按原相对顺序追加，远程端同样处理）
    #[serde(default)]
    pub project_order: Vec<String>,
    /// 置顶的会话 id 集合（组内置顶）
    #[serde(default)]
    pub pinned_session_ids: Vec<String>,
    /// 已归档（回收站中）的会话 id 集合——远程侧栏要过滤掉它们
    #[serde(default)]
    pub archived_session_ids: Vec<String>,
    /// 已归档项目的路径集合——远程侧栏要整组隐藏
    #[serde(default)]
    pub archived_project_paths: Vec<String>,
    /// 会话显示名覆盖（sessionId → 桌面改过的名字）
    #[serde(default)]
    pub session_names: std::collections::HashMap<String, String>,
    /// 「已看过该会话失败」的水位线（sessionId → 时刻）：远程端据此撤掉红点，
    /// 与桌面「点进去看过就不提醒」同一口径
    #[serde(default)]
    pub handled_failures: std::collections::HashMap<String, i64>,
    /// 会话级 worktree 目录 → 源仓库根（桌面 worktree-owners 账本）：远程端据此
    /// 把 worktree 会话归到源项目。新桌面端恒发（含空表），远程端据此清掉旧映射；
    /// 旧桌面端缺省时 serde default 为空表且远程端保留本地账本。
    #[serde(default)]
    pub worktree_owners: std::collections::HashMap<String, String>,
}

// ---------------------------------------------------------------- 桌面端 → relay

/// 出站帧也 derive Deserialize：手机端与 relay 侧的契约测试要能把桌面端
/// 实际发出的 JSON 读回来核对，而不是各写一份字面量。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum DesktopToRelay {
    /// 连接建立后的第一帧。
    ///
    /// 两条鉴权路径：**有 `key` 走快路径**（已注册设备），没有 `key`
    /// 或 relay 回 `key_expired` 时才带 `enroll` 重新注册。注册码只在
    /// 这一刻上网线，之后每次连接都只发设备密钥。
    Hello {
        device_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        key: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        enroll: Option<String>,
        /// 注册码编号（用哪一把码）。省略 = 老版本客户端，relay 走
        /// 「逐个比对启用码」的兼容路径；带上则只校验那一把，一次 scrypt。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enroll_id: Option<String>,
        protocol: u32,
        /// 平台/版本，仅用于 relay 侧日志
        meta: String,
    },
    /// 申请房间。view_only 决定 link 是只读还是可控制。
    /// `code` 是 6 位数字验证码，空串 = 不需要二次确认。
    /// `ttl_days` 是链接有效期档位（1/7/15/30），0 = 用 relay 默认；
    /// relay 只认白名单档位，其余一律回落默认——客户端值只作建议。
    RoomCreate {
        view_only: bool,
        code: String,
        #[serde(default)]
        ttl_days: u32,
        /// 手机封装内容密钥用的 RSA 公钥；relay 原样放进房间链接。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content_public_key: Option<String>,
    },
    /// 换一把新密钥并作废旧地址：已连的手机立刻断开（对应桌面端「刷新二维码」）。
    /// 验证码一并更换——链接既然作废，同一个验证码也不该继续有效。
    /// `view_only` 是桌面端当前的档位：刷新后的链接按它定档，「切到只读再刷新」
    /// 拿到的才是只读链接。旧桌面端的帧不带这个字段，relay 沿用房间原档位。
    RoomRefresh {
        code: String,
        view_only: bool,
    },
    /// 关闭开关：销毁房间并断连。
    RoomDestroy,
    /// 转发一行 omp 帧。relay 不解析内容。
    Data {
        tab: String,
        /// 会话内容的 AEAD 密文；relay 原样转发，不解析。
        payload: String,
    },
    /// 会话列表快照。
    ///
    /// `sidebar` 是侧栏外观账本（项目顺序 / 归档 / 置顶 / 改名 / 失败水位线），
    /// 远程端没有桌面那份 localStorage，只能随帧下发。可选：旧桌面端不发，
    /// relay 与旧手机按缺省处理（远程端退回本地默认，即不同步——不是崩溃）。
    Index {
        tabs: Vec<RemoteTab>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sidebar: Option<SidebarSnapshot>,
    },
    /// 内容密钥已解封装，手机可以开始收发密文。
    SecretReady,
    /// 拉取共享模型配置。应答是 `models_state`。
    ///
    /// 桶由 relay 按本设备的注册码分组决定，客户端不指定、也无法指定——
    /// 否则任何一台设备都能声称自己是另一把码，读写别人的配置。
    ModelsPull,
    /// 推送共享模型配置。
    ///
    /// `payload` 是桌面端加密后的密文，relay 原样存储与转发，不解析内容。
    /// `base_revision` 是推送方上次看到（或初始的 0）的版本号，不匹配时
    /// relay 回 `models_conflict` 且不覆盖；`force` 是用户在确认框里按过
    /// 「仍要覆盖」后的重推。
    ModelsPush {
        base_revision: i64,
        force: bool,
        payload: String,
    },
    /// 列出租户桶内已同步的会话包元数据。应答是 `session_index`。
    ///
    /// 桶与模型配置同源（relay 按注册码分组），客户端不指定也无法指定。
    SessionList,
    /// 开始推送一个会话包。分包是因为单帧上限 8 MiB，而实测单会话归档
    /// 可以到十几 MiB。`payload` 是**密文**，relay 不解析。
    ///
    /// 同一 `session_id` 重复推送即覆盖（版本号自增）。`bytes` 是明文归档
    /// 字节数，relay 据此做配额；`sha256` 是明文摘要，用于「内容没变」
    /// 的判重与落地完整性核对。
    SessionPush {
        session_id: String,
        project_key: String,
        project_name: String,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        title: String,
        bytes: usize,
        sha256: String,
        /// 密文总长（字节），relay 据此校验分片是否到齐。
        payload_bytes: usize,
        /// 当前分片下标（从 0 开始）。
        index: usize,
        /// 分片总数。
        total: usize,
        /// 本片密文（base64）。所有分片按 `index` 顺序拼接后才是完整密文。
        chunk: String,
    },
    /// 拉取一个会话包的密文。应答是若干 `session_chunk` + 最后一个 `session_done`。
    SessionFetch {
        session_id: String,
    },
    Ping,
}

// ---------------------------------------------------------------- relay → 桌面端

/// derive Serialize 便于契约测试：把实际产出的帧序列化出来核对字段名，
/// 而不是各写一份字面量。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum RelayToDesktop {
    /// 握手通过。此后桌面端才允许申请房间。
    ///
    /// `device_key` 只在**刚注册**时回一次，桌面端必须落盘；
    /// 走快路径重连时它是空的，此时 `key_expires_at` 仍然有用。
    HelloOk {
        device_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_key: Option<String>,
        enrolled: bool,
        /// 设备密钥的到期时间（毫秒时间戳）。桌面端据此提前重新注册。
        #[serde(default)]
        key_expires_at: i64,
    },
    /// 房间就绪，`url` 是手机扫码用的完整地址（含 fragment）。
    Room {
        link: RemoteLink,
        view_only: bool,
        expires_at: i64,
    },
    /// 手机已用公钥封装内容密钥，密文随本帧交给桌面端。
    SecretEnvelope {
        secret: String,
    },
    /// 房间没了：桌面端开了新房间、被顶掉、或 relay 重启。
    RoomClosed {
        reason: String,
    },
    /// 有手机接入。
    Joined {
        phone_id: String,
    },
    /// 手机断开。
    Left {
        phone_id: String,
    },
    /// 手机发来的一行 NDJSON，转进对应 tab 的 stdin。
    ///
    /// `phone_id` 是 relay 给这台手机分配的稳定身份（`hello_ok` 里同一个值）。
    /// 只用于命令代理帧的幂等命名空间：桌面端按「哪台手机 + 哪个 reqId」
    /// 建收据键，否则两台手机同时重连时 reqId 可能撞。
    /// 旧 relay 不带这个字段，`None` 时桌面端退化成单命名空间（原行为）。
    Data {
        tab: String,
        payload: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        phone_id: Option<String>,
    },
    /// 手机请求打开一个历史/未运行会话：Rust 侧不自己恢复进程，
    /// 只把请求转给渲染层，由它用既有 resume 能力恢复。
    SessionOpen {
        /// 手机端发 camelCase（relay 原样转发），alias 保证能解析；
        /// 曾因缺 alias 被静默丢帧（被空列表 bug 掩盖未暴露）。
        #[serde(alias = "sessionId")]
        session_id: String,
    },
    /// 手机请求在某项目下新建会话。同样由渲染层执行。
    SessionCreate {
        cwd: String,
    },
    /// 手机请求切换某会话的对话模式（plan / confirm / edit / full）。
    /// 模式是渲染层概念（提示词指令 + 引擎审批档位），Rust 只转发。
    SessionMode {
        #[serde(alias = "sessionId")]
        session_id: String,
        mode: String,
    },
    /// 手机请求切换某会话的模型。与 session_mode 同型：Rust 只转发，
    /// 渲染层执行与桌面选择器同一套逻辑（set_model + 思考档对齐 + 溢出压缩）。
    SessionModel {
        #[serde(alias = "sessionId")]
        session_id: String,
        selector: String,
    },
    /// 手机请求更新某项目的标签。与 session_open 同型：Rust 只转发，
    /// 渲染层写 projects store 后由索引轮询把新标签推回手机。
    TagUpdate {
        cwd: String,
        tags: Vec<String>,
    },
    /// 共享模型配置的当前状态（`models_pull` 的应答）。
    ///
    /// `payload` 是**密文**：桌面端加密后的一段 base64，Rust 与 relay 都不解析。
    /// `revision` 为 0 表示该桶还没有配置（新组首次拉取）。
    ModelsState {
        revision: i64,
        payload: String,
        updated_at: i64,
        updated_by: String,
    },
    /// 推送成功。`revision` 是新版本号，桌面端据此更新本地记账
    /// （下一次推送的 `base_revision` 就是它）。
    ModelsPushed {
        revision: i64,
        at: i64,
    },
    /// 乐观锁冲突：桶已被其他设备更新，**未覆盖**。桌面端弹确认框，
    /// 用户确认后带 `force` 重推。
    ModelsConflict {
        revision: i64,
        updated_at: i64,
        updated_by: String,
    },
    /// 同桶内其他设备刚推送了配置。只带「有更新」，不带内容——
    /// 收到帧的机器自己发 `models_pull` 去拉。
    ModelsUpdated {
        at: i64,
        by: String,
    },
    /// 本组已同步的会话包清单（`session_list` 的应答）。
    SessionIndex {
        items: Vec<SessionPackMeta>,
    },
    /// 推送被接受。`revision` 是该会话包的新版本号，`at` 是服务端时间。
    SessionPushed {
        session_id: String,
        revision: i64,
        at: i64,
        bytes: usize,
    },
    /// 下载一个会话包的密文分片。按收到的顺序拼接即可，
    /// 最后一片由 `session_done` 收尾。
    SessionChunk {
        session_id: String,
        index: usize,
        total: usize,
        chunk: String,
    },
    /// 会话包下载完毕。`sha256` 与推送时上报的一致才可信。
    SessionDone {
        session_id: String,
        sha256: String,
        bytes: usize,
    },
    /// 协议/鉴权/参数错误，`code` 用于前端选文案。
    Error {
        code: String,
        message: String,
    },
    /// 验证码连续输错达上限，relay 已销毁房间。桌面端据此停掉远程并提醒。
    SecurityLockout {
        reason: String,
        attempts: u32,
    },
    Pong,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 帧用 `t` 作判别字段，新增变体时忘记 rename_all 会静默改变线上形状——
    /// 这里钉住「序列化出 snake_case 的 t」。
    #[test]
    fn wire_tag_is_snake_case() {
        let json = serde_json::to_string(&DesktopToRelay::RoomRefresh {
            code: "123456".into(),
            view_only: false,
        })
        .unwrap();
        assert!(json.contains(r#""t":"room_refresh""#), "{json}");
        let json = serde_json::to_string(&DesktopToRelay::RoomDestroy).unwrap();
        assert_eq!(json, r#"{"t":"room_destroy"}"#);
    }

    /// 验证码必须原样随开房帧带出去。字段名对不上时 relay 会当成「无验证码」，
    /// 看起来一切正常，实际少了一层二次确认——所以钉住形状。
    #[test]
    fn room_create_carries_code() {
        let json = serde_json::to_string(&DesktopToRelay::RoomCreate {
            view_only: false,
            code: "246813".into(),
            ttl_days: 30,
            content_public_key: Some("PUBLIC KEY".into()),
        })
        .unwrap();
        assert!(json.contains(r#""code":"246813""#), "{json}");
        assert!(json.contains(r#""view_only":false"#), "{json}");
        assert!(
            json.contains(r#""content_public_key":"PUBLIC KEY""#),
            "{json}"
        );
    }

    /// 刷新帧必须带档位：relay 以它覆盖房间档位。缺了这个字段，用户切到只读后
    /// 刷新出来的仍是可控制链接——分享出去等于把桌面交了出去。
    #[test]
    fn room_refresh_carries_view_only() {
        let json = serde_json::to_string(&DesktopToRelay::RoomRefresh {
            code: "246813".into(),
            view_only: true,
        })
        .unwrap();
        assert!(json.contains(r#""t":"room_refresh""#), "{json}");
        assert!(json.contains(r#""view_only":true"#), "{json}");
    }

    /// 锁定帧的 snake_case 判别值要固定：relay 与前端都按这个字面量判断。
    #[test]
    fn lockout_frame_shape() {
        let frame = RelayToDesktop::SecurityLockout {
            reason: "验证码连续输错 3 次".into(),
            attempts: 3,
        };
        let json = serde_json::to_string(&frame).unwrap();
        assert!(json.contains(r#""t":"security_lockout""#), "{json}");
        assert!(json.contains(r#""attempts":3"#), "{json}");
    }

    /// `enroll_id` 有值必须原样带出去（relay 据此只校验那一把码）；
    /// 空值必须**整个字段消失**而不是发空串——relay 把空串当成
    /// 「用户填了个无效编号」而拒登，兼容路径就永远走不到。
    #[test]
    fn enroll_id_omitted_when_unset() {
        let hello = DesktopToRelay::Hello {
            device_id: "d1".into(),
            key: None,
            enroll: Some("secret".into()),
            enroll_id: Some("omp-1a2b3c4d".into()),
            protocol: PROTOCOL_VERSION,
            meta: "test".into(),
        };
        let json = serde_json::to_string(&hello).unwrap();
        assert!(json.contains(r#""enroll_id":"omp-1a2b3c4d""#), "{json}");

        let hello = DesktopToRelay::Hello {
            device_id: "d1".into(),
            key: None,
            enroll: Some("secret".into()),
            enroll_id: None,
            protocol: PROTOCOL_VERSION,
            meta: "test".into(),
        };
        let json = serde_json::to_string(&hello).unwrap();
        assert!(!json.contains("enroll_id"), "{json}");
    }

    /// Data 帧的 payload 必须原样带出去：Rust 不解释、不改写这一行。
    #[test]
    fn data_payload_is_opaque() {
        let line = r#"{"type":"message_update","data":{"type":"text_delta","delta":"hi"}}"#;
        let frame = DesktopToRelay::Data {
            tab: "t1".into(),
            payload: line.into(),
        };
        let back: DesktopToRelay =
            serde_json::from_str(&serde_json::to_string(&frame).unwrap()).unwrap();
        match back {
            DesktopToRelay::Data { tab, payload } => {
                assert_eq!(tab, "t1");
                assert_eq!(payload, line);
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// relay → 桌面端反向解析：未知 t 必须报错而不是被忽略，
    /// 否则协议升级时旧端会静默收不到消息。
    #[test]
    fn unknown_relay_frame_is_rejected() {
        assert!(serde_json::from_str::<RelayToDesktop>(r#"{"t":"from_the_future"}"#).is_err());
    }

    /// 上行 Data 帧的 `phone_id` 是**可选**字段。
    ///
    /// 旧 relay 不带它（那时还没有命令幂等），桌面端必须照常解析——
    /// 少一个字段就整帧报错，等于旧 relay 配新桌面端完全不能用。
    /// 带上时也要能原样取出，渲染层的幂等收据按它分桶。
    #[test]
    fn uplink_data_phone_id_is_optional() {
        let bare: RelayToDesktop =
            serde_json::from_str(r#"{"t":"data","tab":"__cmd__","payload":"{}"}"#).unwrap();
        match bare {
            RelayToDesktop::Data { phone_id, .. } => assert!(phone_id.is_none()),
            other => panic!("不应变成 {other:?}"),
        }

        let tagged: RelayToDesktop = serde_json::from_str(
            r#"{"t":"data","tab":"__cmd__","payload":"{}","phone_id":"phone-1"}"#,
        )
        .unwrap();
        match tagged {
            RelayToDesktop::Data { phone_id, .. } => {
                assert_eq!(phone_id.as_deref(), Some("phone-1"))
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 帧里的 tabId 用 camelCase：这是渲染层 `FrameEvent` 的既有形状，
    /// 手机端 transcript 解析依赖它。
    #[test]
    fn tab_uses_camel_case() {
        let tab = RemoteTab {
            id: "t1".into(),
            session_id: "s1".into(),
            resume_id: "s0".into(),
            runtime: "t1".into(),
            title: "T".into(),
            cwd: "C:/x".into(),
            status: "running".into(),
            mode: "edit".into(),
            unread: true,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_100_000,
            tags: vec!["工作".into()],
            pinned: true,
            run_state: "running".into(),
        };
        let json = serde_json::to_string(&tab).unwrap();
        assert!(json.contains(r#""unread":true"#), "{json}");
        // 手机首页按这两个时间排序/显示「更新于」，字段名对齐 camelCase
        assert!(json.contains(r#""updatedAt":1700000100000"#), "{json}");
        assert!(json.contains(r#""tags":["工作"]"#), "{json}");
        // 会话键 / 会话文件 id / 管道标识三者分开：手机用它列历史会话，
        // 上行帧则由 runtime 决定写哪个 stdin
        assert!(json.contains(r#""sessionId":"s1""#), "{json}");
        assert!(json.contains(r#""resumeId":"s0""#), "{json}");
        assert!(json.contains(r#""runtime":"t1""#), "{json}");
        assert!(json.contains(r#""mode":"edit""#), "{json}");
        // 侧栏小点的运行结果与置顶：远程端没有桌面的注册表与账本，只能随条下发
        assert!(json.contains(r#""runState":"running""#), "{json}");
        assert!(json.contains(r#""pinned":true"#), "{json}");
    }

    /// 旧版桌面端不下发 runtime / sessionId / mode / pinned / runState：
    /// 手机端必须还能解析，否则一次桌面端升级滞后就会让整张会话列表变成空表。
    #[test]
    fn tab_without_new_fields_still_parses() {
        let tab: RemoteTab = serde_json::from_str(
            r#"{"id":"t1","title":"T","cwd":"C:/x","status":"running","unread":false}"#,
        )
        .unwrap();
        assert_eq!(tab.session_id, "");
        assert_eq!(tab.runtime, "");
        assert_eq!(tab.mode, "");
        assert!(tab.tags.is_empty());
        assert!(!tab.pinned);
        assert_eq!(tab.run_state, "");
    }

    /// 侧栏账本随 Index 帧下发，且**旧帧（无 sidebar）仍能解析**。
    ///
    /// 兼容是双向的：旧桌面端不发 sidebar，远程端退回本地默认（不同步）；
    /// 新桌面端发了，旧远程端按 serde default 整个忽略——两条路都不许崩。
    #[test]
    fn index_carries_sidebar_snapshot() {
        let mut names = std::collections::HashMap::new();
        names.insert("s1".to_string(), "MySQL 连接频繁失效".to_string());
        let mut handled = std::collections::HashMap::new();
        handled.insert("s2".to_string(), 1_700_000_000_000);
        let frame = DesktopToRelay::Index {
            tabs: vec![RemoteTab {
                id: "t1".into(),
                ..Default::default()
            }],
            sidebar: Some(SidebarSnapshot {
                active_workspace: "F:/work/omp".into(),
                project_order: vec!["F:/work/omp".into(), "F:/work/pet".into()],
                pinned_session_ids: vec!["s1".into()],
                archived_session_ids: vec!["s9".into()],
                archived_project_paths: vec!["F:/work/old".into()],
                session_names: names,
                handled_failures: handled,
                worktree_owners: std::collections::HashMap::from([(
                    "C:/Users/x/.omp/wt/main-abc".to_string(),
                    "F:/work/omp".to_string(),
                )]),
            }),
        };
        let json = serde_json::to_string(&frame).unwrap();
        assert!(
            json.contains(r#""sidebar":{"activeWorkspace":"F:/work/omp""#),
            "{json}"
        );
        assert!(
            json.contains(r#""projectOrder":["F:/work/omp","F:/work/pet"]"#),
            "{json}"
        );
        assert!(json.contains(r#""pinnedSessionIds":["s1"]"#), "{json}");
        assert!(json.contains(r#""archivedSessionIds":["s9"]"#), "{json}");
        assert!(
            json.contains(r#""sessionNames":{"s1":"MySQL 连接频繁失效"}"#),
            "{json}"
        );
        assert!(
            json.contains(r#""handledFailures":{"s2":1700000000000}"#),
            "{json}"
        );
        assert!(
            json.contains(r#""worktreeOwners":{"C:/Users/x/.omp/wt/main-abc":"F:/work/omp"}"#),
            "{json}"
        );

        let back: DesktopToRelay = serde_json::from_str(&json).unwrap();
        match back {
            DesktopToRelay::Index { tabs, sidebar } => {
                assert_eq!(tabs.len(), 1);
                let sidebar = sidebar.expect("sidebar 必须往返");
                assert_eq!(sidebar.active_workspace, "F:/work/omp");
                assert_eq!(sidebar.project_order.len(), 2);
                assert_eq!(sidebar.pinned_session_ids, vec!["s1".to_string()]);
                assert_eq!(sidebar.session_names["s1"], "MySQL 连接频繁失效");
                assert_eq!(sidebar.worktree_owners["C:/Users/x/.omp/wt/main-abc"], "F:/work/omp");
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 没有 sidebar 的旧 Index 帧：tabs 照常，sidebar 为 None。
    #[test]
    fn index_without_sidebar_still_parses() {
        let back: DesktopToRelay =
            serde_json::from_str(r#"{"t":"index","tabs":[{"id":"t1","title":"T","cwd":"C:/x","status":"idle","unread":false}]}"#)
                .unwrap();
        match back {
            DesktopToRelay::Index { tabs, sidebar } => {
                assert_eq!(tabs.len(), 1);
                assert!(sidebar.is_none());
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 空账本的 sidebar 要整个字段消失，而不是发一坨空容器：
    /// 每 2 秒一次的轮询里这几十个字节没有意义，且会让「是否真的同步了」难以判断。
    #[test]
    fn index_omits_sidebar_when_unset() {
        let frame = DesktopToRelay::Index {
            tabs: vec![],
            sidebar: None,
        };
        let json = serde_json::to_string(&frame).unwrap();
        assert!(!json.contains("sidebar"), "{json}");
    }

    /// 标签更新帧的线上形状：手机按 tag_update 发（camelCase 字段由手机端构造），
    /// 桌面端按 cwd + tags 读；空标签数组 = 清空该项目的标签。
    #[test]
    fn tag_update_frame_shape() {
        let frame: RelayToDesktop =
            serde_json::from_str(r#"{"t":"tag_update","cwd":"C:/x","tags":["a","b"]}"#).unwrap();
        match frame {
            RelayToDesktop::TagUpdate { cwd, tags } => {
                assert_eq!(cwd, "C:/x");
                assert_eq!(tags, vec!["a", "b"]);
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 模式帧的线上形状固定：relay 只做白名单转发，手机端按 `session_mode` 发，
    /// 桌面端按 `session_id` + `mode` 读。字段名漂了就是「点了没反应」。
    #[test]
    fn session_mode_frame_shape() {
        let frame: RelayToDesktop =
            serde_json::from_str(r#"{"t":"session_mode","session_id":"s1","mode":"plan"}"#)
                .unwrap();
        match frame {
            RelayToDesktop::SessionMode { session_id, mode } => {
                assert_eq!(session_id, "s1");
                assert_eq!(mode, "plan");
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 手机端的控制帧字段是 camelCase（`sessionId`），relay 原样转发，
    /// 桌面端按 snake_case 字段读——没有 alias 时这些帧会被静默丢弃，
    /// 表现为「手机点了没反应、日志只有一行无法解析的远程帧」。
    #[test]
    fn phone_control_frames_parse_camel_case() {
        let open: RelayToDesktop =
            serde_json::from_str(r#"{"t":"session_open","sessionId":"s1"}"#).unwrap();
        match open {
            RelayToDesktop::SessionOpen { session_id } => assert_eq!(session_id, "s1"),
            other => panic!("不应变成 {other:?}"),
        }
        let mode: RelayToDesktop =
            serde_json::from_str(r#"{"t":"session_mode","sessionId":"s1","mode":"plan"}"#).unwrap();
        match mode {
            RelayToDesktop::SessionMode { session_id, mode } => {
                assert_eq!(session_id, "s1");
                assert_eq!(mode, "plan");
            }
            other => panic!("不应变成 {other:?}"),
        }
        let model: RelayToDesktop =
            serde_json::from_str(r#"{"t":"session_model","sessionId":"s1","selector":"p/m"}"#)
                .unwrap();
        match model {
            RelayToDesktop::SessionModel {
                session_id,
                selector,
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(selector, "p/m");
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 走快路径时不得把设备密钥或注册码塞进 hello 之外的任何地方，
    /// 也**不能**顺手把 enroll 一起带上——那等于每次连接都把注册码发上网线，
    /// 「注册完就不再上网」这个设计前提就没了。
    #[test]
    fn fast_path_hello_carries_key_not_enroll() {
        let json = serde_json::to_string(&DesktopToRelay::Hello {
            device_id: "d1".into(),
            key: Some("k".into()),
            enroll: None,
            enroll_id: None,
            protocol: PROTOCOL_VERSION,
            meta: "m".into(),
        })
        .unwrap();
        assert!(json.contains(r#""key":"k""#), "{json}");
        assert!(!json.contains("enroll"), "快路径不该带注册码：{json}");
    }

    /// 注册路径相反：没有设备密钥，只能带注册码。
    /// 两条路径互斥，少写一条就意味着这台设备永远连不上。
    #[test]
    fn enroll_hello_carries_enroll_not_key() {
        let json = serde_json::to_string(&DesktopToRelay::Hello {
            device_id: "d1".into(),
            enroll: Some("code".into()),
            key: None,
            enroll_id: Some("eid".into()),
            protocol: PROTOCOL_VERSION,
            meta: "m".into(),
        })
        .unwrap();
        assert!(json.contains(r#""enroll":"code""#), "{json}");
        assert!(!json.contains(r#""key":"#), "{json}");
    }

    /// hello_ok 刚注册时回一枚设备密钥；快路径重连时不回（沿用本地的）。
    /// 两种形状都要能被解析，桌面端据此决定要不要落盘。
    #[test]
    fn hello_ok_carries_device_key_only_on_fresh_enrollment() {
        let fresh: RelayToDesktop = serde_json::from_str(
            r#"{"t":"hello_ok","device_id":"d1","device_key":"K","enrolled":true,"key_expires_at":123}"#,
        )
        .unwrap();
        match fresh {
            RelayToDesktop::HelloOk {
                device_key,
                key_expires_at,
                ..
            } => {
                assert_eq!(device_key.as_deref(), Some("K"));
                assert_eq!(key_expires_at, 123);
            }
            other => panic!("不应变成 {other:?}"),
        }

        let reused: RelayToDesktop =
            serde_json::from_str(r#"{"t":"hello_ok","device_id":"d1","enrolled":true}"#).unwrap();
        match reused {
            RelayToDesktop::HelloOk {
                device_key,
                key_expires_at,
                ..
            } => {
                assert_eq!(device_key, None);
                assert_eq!(key_expires_at, 0);
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 房间帧必须带到期时间。少了它桌面端没法提前提醒「链接要失效了」，
    /// 用户只会在扫码之后才发现链接已经死了。
    #[test]
    fn room_frame_carries_expiry() {
        let json = serde_json::to_string(&DesktopToRelay::RoomRefresh {
            code: "1".into(),
            view_only: false,
        })
        .unwrap();
        assert!(json.contains(r#""t":"room_refresh""#), "{json}");
        let back: RelayToDesktop = serde_json::from_str(
            r#"{"t":"room","link":{"room":"r","key":"k","url":"u"},"view_only":false,"expires_at":999}"#,
        )
        .unwrap();
        match back {
            RelayToDesktop::Room { expires_at, .. } => assert_eq!(expires_at, 999),
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// 协议版本 3 起 data 帧为 AEAD 密文，鉴权密钥与内容密钥分离。
    #[test]
    fn protocol_version_is_three() {
        assert_eq!(PROTOCOL_VERSION, 3);
    }

    /// 会话同步帧的判别值必须与 relay 侧的字面量一致。
    ///
    /// 与 models 帧同一个坑：拼错的表现是「点了同步静默无响应」——
    /// relay 的 default 分支静默忽略未知帧。
    #[test]
    fn session_frames_wire_tags() {
        let list = serde_json::to_string(&DesktopToRelay::SessionList).unwrap();
        assert!(list.contains(r#""t":"session_list""#), "{list}");

        let push = serde_json::to_string(&DesktopToRelay::SessionPush {
            session_id: "01a1".into(),
            project_key: "github.com/x/y".into(),
            project_name: "y".into(),
            cwd: "F:/y".into(),
            title: "标题".into(),
            bytes: 10,
            sha256: "ab".into(),
            payload_bytes: 20,
            index: 0,
            total: 1,
            chunk: "cipher".into(),
        })
        .unwrap();
        assert!(push.contains(r#""t":"session_push""#), "{push}");
        // 分片字段缺一不可：少了 total 就无法判断是否到齐
        assert!(push.contains(r#""index":0"#), "{push}");
        assert!(push.contains(r#""total":1"#), "{push}");

        let fetch = serde_json::to_string(&DesktopToRelay::SessionFetch {
            session_id: "01a1".into(),
        })
        .unwrap();
        assert!(fetch.contains(r#""t":"session_fetch""#), "{fetch}");

        let done = serde_json::to_string(&RelayToDesktop::SessionDone {
            session_id: "01a1".into(),
            sha256: "ab".into(),
            bytes: 10,
        })
        .unwrap();
        assert!(done.contains(r#""t":"session_done""#), "{done}");
    }

    /// 元数据是全 camelCase 的：渲染层直接读字段，不经中间转换。
    #[test]
    fn session_pack_meta_is_camel_case() {
        let meta = SessionPackMeta {
            session_id: "s".into(),
            project_key: "p".into(),
            project_name: "P".into(),
            cwd: "/x".into(),
            title: "t".into(),
            bytes: 1,
            sha256: "h".into(),
            revision: 1,
            updated_at: 2,
            updated_by: "d".into(),
        };
        let json = serde_json::to_string(&meta).unwrap();
        assert!(json.contains(r#""sessionId":"s""#), "{json}");
        assert!(json.contains(r#""projectKey":"p""#), "{json}");
        assert!(json.contains(r#""updatedAt":2"#), "{json}");
    }

    /// 四个新帧的判别值必须与 relay 侧的字面量一致。
    ///
    /// 拼错的表现是「拉取/推送静默无响应」——relay 的 default 分支静默忽略
    /// 未知帧，桌面端那边连一条错误都收不到。
    #[test]
    fn models_frames_wire_tags() {
        let pull = serde_json::to_string(&DesktopToRelay::ModelsPull).unwrap();
        assert!(pull.contains(r#""t":"models_pull""#), "{pull}");

        let push = serde_json::to_string(&DesktopToRelay::ModelsPush {
            base_revision: 7,
            force: true,
            payload: "ciphertext".into(),
        })
        .unwrap();
        assert!(push.contains(r#""t":"models_push""#), "{push}");
        // 乐观锁的两个字段必须原样过网：少一个就变成 last-write-wins
        assert!(push.contains(r#""base_revision":7"#), "{push}");
        assert!(push.contains(r#""force":true"#), "{push}");

        let state = serde_json::to_string(&RelayToDesktop::ModelsState {
            revision: 3,
            payload: "cipher".into(),
            updated_at: 123,
            updated_by: "d1".into(),
        })
        .unwrap();
        assert!(state.contains(r#""t":"models_state""#), "{state}");
        assert!(state.contains(r#""revision":3"#), "{state}");

        let pushed =
            serde_json::to_string(&RelayToDesktop::ModelsPushed { revision: 4, at: 5 }).unwrap();
        assert!(pushed.contains(r#""t":"models_pushed""#), "{pushed}");
        assert!(pushed.contains(r#""revision":4"#), "{pushed}");

        let conflict = serde_json::to_string(&RelayToDesktop::ModelsConflict {
            revision: 9,
            updated_at: 10,
            updated_by: "d2".into(),
        })
        .unwrap();
        assert!(conflict.contains(r#""t":"models_conflict""#), "{conflict}");
        assert!(conflict.contains(r#""revision":9"#), "{conflict}");

        let updated = serde_json::to_string(&RelayToDesktop::ModelsUpdated {
            at: 11,
            by: "d3".into(),
        })
        .unwrap();
        assert!(updated.contains(r#""t":"models_updated""#), "{updated}");
        assert!(updated.contains(r#""by":"d3""#), "{updated}");
    }

    /// relay 发的是 snake_case，桌面端必须能解析回来。
    ///
    /// 两侧各写一份字面量时，字段名漂移只会让某一侧静默拿到空值——
    /// 这里反向解析一遍实际产出的 JSON。
    #[test]
    fn models_frames_round_trip_from_relay() {
        let state: RelayToDesktop = serde_json::from_str(
            r#"{"t":"models_state","revision":2,"payload":"abc","updated_at":100,"updated_by":"d1"}"#,
        )
        .unwrap();
        match state {
            RelayToDesktop::ModelsState {
                revision,
                payload,
                updated_at,
                updated_by,
            } => {
                assert_eq!(revision, 2);
                assert_eq!(payload, "abc");
                assert_eq!(updated_at, 100);
                assert_eq!(updated_by, "d1");
            }
            other => panic!("不应变成 {other:?}"),
        }

        let conflict: RelayToDesktop = serde_json::from_str(
            r#"{"t":"models_conflict","revision":8,"updated_at":200,"updated_by":"d9"}"#,
        )
        .unwrap();
        match conflict {
            RelayToDesktop::ModelsConflict {
                revision,
                updated_at,
                updated_by,
            } => {
                assert_eq!(revision, 8);
                assert_eq!(updated_at, 200);
                assert_eq!(updated_by, "d9");
            }
            other => panic!("不应变成 {other:?}"),
        }

        let updated: RelayToDesktop =
            serde_json::from_str(r#"{"t":"models_updated","at":300,"by":"d7"}"#).unwrap();
        match updated {
            RelayToDesktop::ModelsUpdated { at, by } => {
                assert_eq!(at, 300);
                assert_eq!(by, "d7");
            }
            other => panic!("不应变成 {other:?}"),
        }
    }

    /// payload 对 Rust 是不透明的：加解密与合并都在 models_sync 模块，
    /// 协议层不做任何解释。这条钉住「Rust 不解析配置内容」的边界。
    #[test]
    fn models_payload_is_opaque() {
        // 任意字符串（包括不是 base64 的）都必须能构造帧
        let frame = DesktopToRelay::ModelsPush {
            base_revision: 0,
            force: false,
            payload: "完全不是 base64 的一段中文".into(),
        };
        let json = serde_json::to_string(&frame).unwrap();
        let back: DesktopToRelay = serde_json::from_str(&json).unwrap();
        match back {
            DesktopToRelay::ModelsPush { payload, .. } => {
                assert_eq!(payload, "完全不是 base64 的一段中文")
            }
            other => panic!("不应变成 {other:?}"),
        }
    }
}
