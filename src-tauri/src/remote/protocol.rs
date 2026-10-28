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
pub const PROTOCOL_VERSION: u32 = 2;

/// 单条 omp 帧的字节上限。omp RPC v2 的逻辑帧上限是 64 MiB（见 rpc-client.ts
/// 的 RPC_MAX_CHUNK_BYTES），但真正走网络的单帧超过 8 MiB 就没有实用价值，
/// 且会让弱网手机端内存爆掉。超限直接丢弃并告警，不做分片。
pub const MAX_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;

/// 房间密钥放 URL fragment（`#key`）而非 query：浏览器不会把 fragment 发给服务器，
/// 密钥因此不进 relay 访问日志、不进 Referer。relay 只见到 roomId。
/// 链接形态：`https://<host>/r/<roomId>#<key>`
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RemoteLink {
    /// 房间标识（公开，进 URL 路径）
    pub room: String,
    /// 房间密钥（私密，进 URL fragment）
    pub key: String,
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
    },
    /// 换一把新密钥并作废旧地址：已连的手机立刻断开（对应桌面端「刷新二维码」）。
    /// 验证码一并更换——链接既然作废，同一个验证码也不该继续有效。
    RoomRefresh { code: String },
    /// 关闭开关：销毁房间并断连。
    RoomDestroy,
    /// 转发一行 omp 帧。relay 不解析内容。
    Data { tab: String, payload: String },
    /// 会话列表快照。
    Index { tabs: Vec<RemoteTab> },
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
    Room { link: RemoteLink, view_only: bool, expires_at: i64 },
    /// 房间没了：桌面端开了新房间、被顶掉，或 relay 重启。
    RoomClosed { reason: String },
    /// 有手机接入。
    Joined { phone_id: String },
    /// 手机断开。
    Left { phone_id: String },
    /// 手机发来的一行 NDJSON，转进对应 tab 的 stdin。
    Data { tab: String, payload: String },
    /// 手机请求打开一个历史/未运行会话：Rust 侧不自己恢复进程，
    /// 只把请求转给渲染层，由它用既有 resume 能力恢复。
    SessionOpen {
        /// 手机端发 camelCase（relay 原样转发），alias 保证能解析；
        /// 曾因缺 alias 被静默丢帧（被空列表 bug 掩盖未暴露）。
        #[serde(alias = "sessionId")]
        session_id: String,
    },
    /// 手机请求在某项目下新建会话。同样由渲染层执行。
    SessionCreate { cwd: String },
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
    TagUpdate { cwd: String, tags: Vec<String> },
    /// 协议/鉴权/参数错误，`code` 用于前端选文案。
    Error { code: String, message: String },
    /// 验证码连续输错达上限，relay 已销毁房间。桌面端据此停掉远程并提醒。
    SecurityLockout { reason: String, attempts: u32 },
    Pong,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 帧用 `t` 作判别字段，新增变体时忘记 rename_all 会静默改变线上形状——
    /// 这里钉住「序列化出 snake_case 的 t」。
    #[test]
    fn wire_tag_is_snake_case() {
        let json = serde_json::to_string(&DesktopToRelay::RoomRefresh { code: "123456".into() }).unwrap();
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
        })
        .unwrap();
        assert!(json.contains(r#""code":"246813""#), "{json}");
        assert!(json.contains(r#""view_only":false"#), "{json}");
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

    /// 帧里的 tabId 用 camelCase：这是渲染层 `FrameEvent` 的既有形状，
    /// 手机端 transcript 解析依赖它。
    #[test]
    fn tab_uses_camel_case() {
        let tab = RemoteTab {
            id: "t1".into(),
            session_id: "s1".into(),
            runtime: "t1".into(),
            title: "T".into(),
            cwd: "C:/x".into(),
            status: "running".into(),
            mode: "edit".into(),
            unread: true,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_100_000,
            tags: vec!["工作".into()],
        };
        let json = serde_json::to_string(&tab).unwrap();
        assert!(json.contains(r#""unread":true"#), "{json}");
        // 手机首页按这两个时间排序/显示「更新于」，字段名对齐 camelCase
        assert!(json.contains(r#""updatedAt":1700000100000"#), "{json}");
        assert!(json.contains(r#""tags":["工作"]"#), "{json}");
        // 会话键 / 会话文件 id / 管道标识三者分开：手机用它列历史会话，
        // 上行帧则由 runtime 决定写哪个 stdin
        assert!(json.contains(r#""sessionId":"s1""#), "{json}");
        assert!(json.contains(r#""runtime":"t1""#), "{json}");
        assert!(json.contains(r#""mode":"edit""#), "{json}");
    }

    /// 旧版桌面端不下发 runtime / sessionId / mode：手机端必须还能解析，
    /// 否则一次桌面端升级滞后就会让整张会话列表变成空表。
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
            serde_json::from_str(r#"{"t":"session_mode","session_id":"s1","mode":"plan"}"#).unwrap();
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
            serde_json::from_str(r#"{"t":"session_model","sessionId":"s1","selector":"p/m"}"#).unwrap();
        match model {
            RelayToDesktop::SessionModel { session_id, selector } => {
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
            RelayToDesktop::HelloOk { device_key, key_expires_at, .. } => {
                assert_eq!(device_key.as_deref(), Some("K"));
                assert_eq!(key_expires_at, 123);
            }
            other => panic!("不应变成 {other:?}"),
        }

        let reused: RelayToDesktop =
            serde_json::from_str(r#"{"t":"hello_ok","device_id":"d1","enrolled":true}"#).unwrap();
        match reused {
            RelayToDesktop::HelloOk { device_key, key_expires_at, .. } => {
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
        let json = serde_json::to_string(&DesktopToRelay::RoomRefresh { code: "1".into() }).unwrap();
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

    /// 协议版本是 2。v1 是共享密钥 + 房间永不过期，与现在的 relay 不兼容。
    #[test]
    fn protocol_version_is_two() {
        assert_eq!(PROTOCOL_VERSION, 2);
    }
}
