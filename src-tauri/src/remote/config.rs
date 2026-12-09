//! 远程控制的持久化配置，落盘在 `app_data/remote.json`。
//!
//! 为什么不进前端 store：`deviceSecret` 是凭据（与 relay 侧一致的共享密钥），
//! 与 models.yml 的 apiKey、代理的 userinfo 段同类。localStorage 里任何 webview
//! 脚本可读，而本应用会渲染不可信的工具输出，明文凭据不该在那里留**副本**。
//! 真身只在 Rust 侧；前端拿到的只是 `remote_snapshot` 的回显，与
//! ModelsPanel 编辑 apiKey 同款——够用户看见自己填的是什么，不落第二份持久副本。

use std::path::PathBuf;

use base64::Engine as _;
use rand::{Rng, RngExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::file_storage::atomic_write_credential;

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("remote.json"))
        .map_err(|error| format!("获取配置目录失败：{error}"))
}

/// 落盘形态。所有字段都有默认值，便于后续加字段时兼容老配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RemoteConfig {
    /// relay 的 WebSocket 地址，如 `wss://remote.example.com/ws`。
    /// 空串 = 未配置，远程控制不可用。
    pub relay_url: String,
    /// 本机设备 id，首次启动生成后固定。
    pub device_id: String,
    /// **注册码**：与 relay 侧一致，只在注册/重新注册时用一次。
    /// 换过设备密钥之后它就不再上网线了。
    pub device_secret: String,
    /// **设备密钥**：relay 注册时签发，每台设备独有、会过期。
    /// 日常连接只发它；为空表示还没注册过，握手会走注册码路径。
    pub device_key: String,
    /// 总开关。关掉时即使配好了地址也不会连接。
    pub enabled: bool,
    /// 验证码来源：auto = 每次开房随机生成；custom = 用 `custom_code`。
    pub code_mode: CodeMode,
    /// 用户自定义验证码（仅 code_mode = custom 时生效）。
    pub custom_code: String,
    /// 链接有效期档位（天）。白名单 {1, 7, 15, 30}，默认 7：链接失效后房间销毁，
    /// 泄露的旧链接随之作废，默认值不该长达一个月。
    /// relay 侧同样只认这四档，越权值在两端都会被钳回默认。
    #[serde(default = "default_room_ttl_days")]
    pub room_ttl_days: u32,
    /// 房间是否只读（手机只能看不能发）。全新配置默认 true = 只读（最小权限）：
    /// 新用户第一次分享出去的链接不该天然带着桌面控制权，需要手机对话时再显式关闭。
    /// `#[serde(default)]`（缺字段 = false）保持不变：老配置里没有这个字段时
    /// 沿用它一直以来的可控制行为，不因改默认而被切换。
    #[serde(default)]
    pub view_only: bool,
    /// 注册码编号（哪一把码）。留空 = 老版本行为，relay 逐个比对启用码。
    #[serde(default)]
    pub enroll_id: String,
    /// 是否启用共享模型配置同步。默认 false：
    /// 它会把供应商配置（含 API Key）推送到中转服务，必须由用户显式开启。
    #[serde(default)]
    pub models_sync_enabled: bool,
    /// 共享模型配置的**同步密钥**（用户设的口令，用来派生加密密钥）。
    ///
    /// 与 device_key 同级：不是人从界面上「读到」的值，因此 `to_public`
    /// 不回显它，只回显「设没设」。丢了它桶内密文永久解不开。
    #[serde(default)]
    pub models_sync_key: String,
    /// 是否启用会话同步。与模型同步独立：会话内容更私密，
    /// 不该因为「开了模型同步」被动地上传全部对话。
    #[serde(default)]
    pub session_sync_enabled: bool,
    /// 会话同步的加密口令。与 `models_sync_key` 分开，
    /// 两组数据各自一套密钥，泄露一组不影响另一组。
    #[serde(default)]
    pub session_sync_key: String,
}

/// room_ttl_days 的默认档。单独成函数是给 serde(default) 用。
fn default_room_ttl_days() -> u32 {
    7
}

/// 链接有效期的合法档位（天）。UI 下拉与 relay 白名单共用同一组值，
/// 两边改要同步——relay 收到不在表里的值一律回落自己的默认。
pub const ROOM_TTL_DAY_OPTIONS: &[u32] = &[1, 7, 15, 30];

/// 校验有效期档位；非法值返回默认档而不是报错——
/// 老配置/手改 JSON 里的怪值不该让整个远程控制起不来。
pub fn normalize_room_ttl_days(raw: u32) -> u32 {
    if ROOM_TTL_DAY_OPTIONS.contains(&raw) {
        raw
    } else {
        default_room_ttl_days()
    }
}

/// 6 位数字验证码的生成方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CodeMode {
    /// 自动生成（默认）：每次开房/刷新都换一串
    Auto,
    /// 用户自定义：一直用同一个
    Custom,
}

impl Default for CodeMode {
    fn default() -> Self {
        CodeMode::Auto
    }
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self {
            relay_url: String::new(),
            device_id: new_device_id(),
            device_secret: String::new(),
            device_key: String::new(),
            enabled: false,
            code_mode: CodeMode::Auto,
            custom_code: String::new(),
            room_ttl_days: default_room_ttl_days(),
            view_only: true,
            enroll_id: String::new(),
            models_sync_enabled: false,
            models_sync_key: String::new(),
            session_sync_enabled: false,
            session_sync_key: String::new(),
        }
    }
}

/// 验证码长度。6 位 = 100 万组合 ≈ 20 bit 熵。
///
/// 单看是很弱的，但它只是**第二道**门：第一道是链接里 128 位的 roomKey。
/// 知道链接不等于能进，还得能报出手机上显示的这 6 位——挡的是
/// 「二维码被拍走 / 浏览器历史被同步」这类泄露，不是挡暴力破解。
pub const CODE_LEN: usize = 6;

/// 随机生成 6 位数字验证码。
///
/// 用 `rand` 而不是 UUID 截断：这里要的是「人能在手机上敲进去」，
/// 且 10^6 空间配合 3 次锁定已经够用。
pub fn generate_code() -> String {
    let mut digits = Vec::with_capacity(CODE_LEN);
    let mut rng = rand::rng();
    for _ in 0..CODE_LEN {
        digits.push(b'0' + rng.random_range(0..10) as u8);
    }
    String::from_utf8(digits).expect("ASCII 数字必定是合法 UTF-8")
}

/// 弱验证码黑名单与结构检查。
///
/// 6 位空间的熵本来就低，自定义时很容易挑到 `000000` / `123456` 这类
/// 「看一眼就能猜到」的值。这里宁可拒绝让用户重填，也不给弱口令开后门。
pub fn validate_custom_code(raw: &str) -> Result<String, &'static str> {
    let code = raw.trim();
    if code.len() != CODE_LEN {
        return Err("长度");
    }
    if !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err("digit");
    }
    if code.bytes().all(|b| b == code.as_bytes()[0]) {
        return Err("same");
    }
    // 连续递增/递减：012345 / 987654 / 456789
    let bytes: Vec<u8> = code.bytes().collect();
    let ascending = bytes.windows(2).all(|w| w[1] == w[0] + 1);
    let descending = bytes.windows(2).all(|w| w[1] + 1 == w[0]);
    if ascending || descending {
        return Err("sequence");
    }
    if is_weak(code) {
        return Err("weak");
    }
    Ok(code.to_string())
}

/// 常用弱口令，逐个拒掉。
const WEAK_CODES: &[&str] = &[
    "000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777", "888888",
    "999999", "123456", "654321", "000123", "121212",
];

fn is_weak(code: &str) -> bool {
    WEAK_CODES.contains(&code)
}

/// 给前端看的配置视图。
///
/// **回显用户自己填的内容**：注册码与自定义验证码明文回去。这是用户的要求，
/// 也和 `models.yml` 的 apiKey 同款——真身仍只在 Rust，前端只拿镜像编辑。
/// 少一个「填了没有」的布尔状态，用户不必在两处对答案。
///
/// **唯独设备密钥不回显**：那不是人填的，是 relay 签发的凭据，
/// 界面上只需要「已登记 / 未登记」这个结论（`enrolled`）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfigPublic {
    pub relay_url: String,
    pub device_id: String,
    /// 注册码明文（用户自己填的，界面可编辑、可点开看）。
    pub device_secret: String,
    /// 是否已在本 relay 注册过（有设备密钥）。
    /// false = 首次连接会用注册码换一枚；true = 走快路径。
    pub enrolled: bool,
    pub enabled: bool,
    pub code_mode: CodeMode,
    /// 自定义验证码明文（空串 = 还没设过，走自动生成）。
    pub custom_code: String,
    /// 链接有效期档位（天），仅四档白名单，见 ROOM_TTL_DAY_OPTIONS。
    pub room_ttl_days: u32,
    /// 房间是否只读（手机只能看不能发）。UI 开关的双向值。
    pub view_only: bool,
    /// 注册码编号（哪一把码）。与注册码一样是用户填的，照常回显。
    pub enroll_id: String,
    /// 是否启用共享模型配置同步。UI 开关的双向值。
    pub models_sync_enabled: bool,
    /// 同步密钥设了没有。**不回显密钥本身**——与 device_key 同理，
    /// 界面只需要「已设置 / 未设置」这个结论。
    pub models_sync_key_set: bool,
    /// 是否启用会话同步。UI 开关的双向值。
    pub session_sync_enabled: bool,
    /// 会话同步密钥设了没有。与模型同步同款：不回显密钥本身。
    pub session_sync_key_set: bool,
}

impl RemoteConfig {
    /// 地址与注册码齐了才可能连得上；缺任一项都应给出可执行的提示而不是让连接超时。
    ///
    /// 注意判的是**注册码**而不是设备密钥：没密钥只是「还没注册」，
    /// 握手会自动走注册流程，那不是缺配置。
    pub fn missing_prerequisite(&self) -> Option<&'static str> {
        if self.relay_url.trim().is_empty() {
            return Some("relayUrl");
        }
        if self.device_secret.trim().is_empty() {
            return Some("deviceSecret");
        }
        None
    }

    /// 是否有可用于快路径的设备密钥。
    pub fn has_device_key(&self) -> bool {
        !self.device_key.trim().is_empty()
    }

    pub fn to_public(&self) -> RemoteConfigPublic {
        RemoteConfigPublic {
            relay_url: self.relay_url.trim().to_string(),
            device_id: self.device_id.clone(),
            device_secret: self.device_secret.trim().to_string(),
            enrolled: self.has_device_key(),
            enabled: self.enabled,
            code_mode: self.code_mode,
            custom_code: self.custom_code.trim().to_string(),
            room_ttl_days: self.room_ttl_days,
            view_only: self.view_only,
            enroll_id: self.enroll_id.clone(),
            models_sync_enabled: self.models_sync_enabled,
            models_sync_key_set: !self.models_sync_key.trim().is_empty(),
            session_sync_enabled: self.session_sync_enabled,
            session_sync_key_set: !self.session_sync_key.trim().is_empty(),
        }
    }

    /// 忘记本机注册状态，下次握手重新走注册流程。
    ///
    /// 用于「设备密钥疑似泄露」或「换了 relay 但地址没改」两种情况。
    pub fn forget_device_key(&mut self) {
        self.device_key.clear();
    }

    /// 本次开房/刷新实际用的验证码。
    ///
    /// 自动模式下每次都换新串：链接刷新后旧码立刻作废，两者生命周期对齐。
    /// 自定义模式下校验不过就**回落到自动**而不是开一个无码房间——
    /// 静默降级会让用户以为有二次确认，实际没有。
    pub fn effective_code(&self) -> String {
        match self.code_mode {
            CodeMode::Auto => generate_code(),
            CodeMode::Custom => match validate_custom_code(&self.custom_code) {
                Ok(code) => code,
                Err(reason) => {
                    log::warn!("自定义验证码不可用（{reason}），本次改用自动生成");
                    generate_code()
                }
            },
        }
    }
}

/// 16 字节随机 → base64url（无 padding）。
///
/// base64url 而非 hex：URL fragment 与 HTTP header 都不需要再转义，
/// 且同等熵下短 4 个字符，二维码密度也更好。
pub fn random_token() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// 设备 id 带一个短前缀，方便在 relay 日志里一眼认出（不泄露任何机器信息）。
pub fn new_device_id() -> String {
    format!("ompdesktop-{}", random_token())
}

/// 读配置。文件不存在 = 首次启动，落一份带新 device_id 的默认配置。
/// 解析失败同样回落默认：远程控制不该因为一个坏 JSON 就让应用起不来。
pub fn load<R: Runtime>(app: &AppHandle<R>) -> RemoteConfig {
    let path = match settings_path(app) {
        Ok(path) => path,
        Err(error) => {
            log::warn!("远程配置读取失败，沿用默认：{error}");
            return RemoteConfig::default();
        }
    };
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => {
            // 首次启动：落盘一次，让 device_id 稳定下来（否则每次启动都换 id，
            // relay 侧会看成一台新设备）
            let fresh = RemoteConfig::default();
            if let Err(error) = save(app, &fresh) {
                log::warn!("远程配置初始化落盘失败：{error}");
            }
            return fresh;
        }
    };
    match serde_json::from_str::<RemoteConfig>(&raw) {
        Ok(mut parsed) => {
            // 老配置或被手改成空串时补一个 id，避免 relay 侧认不出设备
            if parsed.device_id.trim().is_empty() {
                parsed.device_id = new_device_id();
                if let Err(error) = save(app, &parsed) {
                    log::warn!("远程配置补写 device_id 失败：{error}");
                }
            }
            parsed
        }
        Err(error) => {
            log::warn!("远程配置解析失败，沿用默认：{error}");
            RemoteConfig::default()
        }
    }
}

pub fn save<R: Runtime>(app: &AppHandle<R>, config: &RemoteConfig) -> Result<(), String> {
    let path = settings_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
    }
    let bytes =
        serde_json::to_vec_pretty(config).map_err(|error| format!("序列化失败：{error}"))?;
    // 含注册码与设备密钥：落盘后收紧权限（Unix 0600）。
    // 与 network-proxy.json / quota-sources.json 同一口径——这三个文件里存的都是
    // 能直接当凭据用的东西，不能因为「顺手用了普通 atomic_write」就少一道。
    atomic_write_credential(&path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_has_stable_device_id() {
        let a = RemoteConfig::default();
        let b = RemoteConfig::default();
        assert!(a.device_id.starts_with("ompdesktop-"));
        assert_ne!(a.device_id, b.device_id, "两次默认应生成不同设备 id");
    }

    /// 全新配置的两个安全默认：只读 + 7 天。已落盘的配置存的是用户的选择，
    /// 反序列化原样读回，不受这两个默认影响。
    #[test]
    fn fresh_config_defaults_to_view_only_and_short_ttl() {
        let config = RemoteConfig::default();
        assert!(config.view_only);
        assert_eq!(config.room_ttl_days, 7);
        assert!(ROOM_TTL_DAY_OPTIONS.contains(&config.room_ttl_days));
        // 老配置缺 view_only 字段：仍是可控制，不被新默认切换
        let legacy: RemoteConfig = serde_json::from_str("{}").unwrap();
        assert!(!legacy.view_only);
    }

    #[test]
    fn generated_code_is_six_digits() {
        for _ in 0..200 {
            let code = generate_code();
            assert_eq!(code.len(), CODE_LEN, "{code}");
            assert!(code.bytes().all(|b| b.is_ascii_digit()), "{code}");
        }
    }

    #[test]
    fn weak_custom_codes_are_rejected() {
        // 用户最容易挑到的几类弱值：全同、连续、常见口令
        for bad in ["000000", "111111", "123456", "654321", "012345", "987654"] {
            assert!(validate_custom_code(bad).is_err(), "{bad} 应被拒绝");
        }
        for good in ["246813", "918273", "506241"] {
            assert!(validate_custom_code(good).is_ok(), "{good} 应通过");
        }
    }

    #[test]
    fn custom_code_must_be_six_digits() {
        assert_eq!(validate_custom_code("12345"), Err("长度"));
        assert_eq!(validate_custom_code("1234567"), Err("长度"));
        assert_eq!(validate_custom_code("12a456"), Err("digit"));
    }

    /// 自定义码失效时必须回落到自动生成，而不是开一个无码房间——
    /// 后者会让用户以为有二次确认，实际谁拿到链接都能进。
    #[test]
    fn invalid_custom_code_falls_back_to_generated() {
        let config = RemoteConfig {
            code_mode: CodeMode::Custom,
            custom_code: "123456".into(),
            ..RemoteConfig::default()
        };
        let code = config.effective_code();
        assert_eq!(code.len(), CODE_LEN);
        assert_ne!(code, "123456");
    }

    /// 自定义模式每次开房用同一个码；自动模式每次都换。
    #[test]
    fn custom_mode_is_stable_across_rooms() {
        let config = RemoteConfig {
            code_mode: CodeMode::Custom,
            custom_code: "918273".into(),
            ..RemoteConfig::default()
        };
        assert_eq!(config.effective_code(), "918273");
        assert_eq!(config.effective_code(), "918273");
    }

    /// 用户自己填的两项（注册码、自定义验证码）必须回显，
    /// 界面才能显示「我填的到底是什么」而不是一个「已配置」。
    #[test]
    fn public_view_echoes_user_entered_values() {
        let config = RemoteConfig {
            device_secret: "enroll-code".into(),
            custom_code: "918273".into(),
            code_mode: CodeMode::Custom,
            ..RemoteConfig::default()
        };
        let public = config.to_public();
        assert_eq!(public.device_secret, "enroll-code");
        assert_eq!(public.custom_code, "918273");
    }

    #[test]
    fn token_is_url_safe_and_distinct() {
        let a = random_token();
        let b = random_token();
        assert_ne!(a, b);
        assert!(
            a.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "token 只能含 base64url 字符：{a}"
        );
    }

    /// 缺地址 / 缺密钥要能被区分开，前端据此给不同的提示文案。
    #[test]
    fn missing_prerequisite_is_specific() {
        let base = RemoteConfig {
            relay_url: "wss://x/ws".into(),
            device_id: "d1".into(),
            device_secret: "s".into(),
            enabled: true,
            ..RemoteConfig::default()
        };
        assert_eq!(base.missing_prerequisite(), None);

        let no_url = RemoteConfig {
            relay_url: "  ".into(),
            ..base.clone()
        };
        assert_eq!(no_url.missing_prerequisite(), Some("relayUrl"));

        let no_secret = RemoteConfig {
            device_secret: "".into(),
            ..base
        };
        assert_eq!(no_secret.missing_prerequisite(), Some("deviceSecret"));
    }

    /// 有没有设备密钥决定走快路径还是注册路径，但**不算缺配置**：
    /// 没密钥只是「还没注册」，握手会自动用注册码换一枚。
    /// 把它算进缺配置会让用户以为要先配点什么，其实什么都不用填。
    #[test]
    fn missing_device_key_is_not_a_missing_prerequisite() {
        let mut config = RemoteConfig {
            relay_url: "wss://x/ws".into(),
            device_secret: "enroll".into(),
            ..RemoteConfig::default()
        };
        assert!(!config.has_device_key());
        assert_eq!(config.missing_prerequisite(), None);
        assert!(!config.to_public().enrolled);

        config.device_key = "issued-key".into();
        assert!(config.has_device_key());
        assert!(config.to_public().enrolled);
    }

    /// relay 签发的设备密钥不得经 `to_public` 泄漏——
    /// 它不是人填的，界面只需要 `enrolled` 这个结论。
    #[test]
    fn public_view_never_exposes_device_key() {
        let config = RemoteConfig {
            device_key: "issued-device-key".into(),
            device_secret: "enroll-code".into(),
            ..RemoteConfig::default()
        };
        let json = serde_json::to_string(&config.to_public()).unwrap();
        assert!(!json.contains("issued-device-key"), "{json}");
        // 状态要照常回显，否则面板显示成「未登记」而用户以为没注册成功
        assert!(config.to_public().enrolled);
    }

    /// 忘记设备密钥后回到「未登记」，注册码必须留着——
    /// 重新登记正是靠它换新密钥的，一起清掉就没法自助恢复了。
    #[test]
    fn forgetting_device_key_keeps_enroll_code() {
        let mut config = RemoteConfig {
            device_secret: "enroll-code".into(),
            device_key: "issued".into(),
            ..RemoteConfig::default()
        };
        config.forget_device_key();
        assert!(!config.has_device_key());
        assert_eq!(config.device_secret, "enroll-code");
    }

    /// 老配置（没有 deviceKey 字段）必须能读出来，且落到「未登记」而不是报错。
    /// 没有这一条，升级后应用会因一个坏 JSON 起不来。
    #[test]
    fn legacy_config_without_device_key_still_loads() {
        let legacy =
            r#"{"relayUrl":"wss://x/ws","deviceId":"d1","deviceSecret":"s","enabled":true}"#;
        let config: RemoteConfig = serde_json::from_str(legacy).unwrap();
        assert_eq!(config.relay_url, "wss://x/ws");
        assert!(!config.has_device_key());
        assert!(!config.to_public().enrolled);
    }
}
