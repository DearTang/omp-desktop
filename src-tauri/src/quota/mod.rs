//! 通用配额查询：**一套协议 + 多个查询器**，取代此前「智谱专用」的单条链路。
//!
//! - 协议：`QuotaSnapshot`（`providerId → metrics[]`），metric 由
//!   「数值语义 kind × 时间窗 window × 取值方式」三个正交维度描述，
//!   覆盖积分 / 金额 / 次数 / 5 小时占比 / 周占比 / 月占比，每条自带刷新时间。
//! - 查询器有两类，**输出同一份快照**，所以托盘 / 悬浮球 / 面板只认一种形状：
//!   1. 内置适配器（`zhipu-coding-plan`：limits 数组靠 `type` 判别；`minimax-coding-plan`：
//!      model_remains 按 model_name 挑档 + 剩余百分比反转 + 周窗状态门控——都是点路径表达不了的）；
//!   2. 声明式 HTTP（`generic-http`，`newapi-balance` 只是它的预填模板）：
//!      请求 + 点路径候选表，**不执行用户脚本**——路径表是纯数据，能离线跑单测，
//!      也不在 Rust 侧开任意代码执行面。
//! - 凭据：默认复用该供应商 models.yml 里的 apiKey（不过 webview）；
//!   需要独立 Key 时填自定义凭据，只落应用私有配置目录，不进 localStorage。

mod adapters;
pub mod auth_flow;
mod auth_presets;
mod extract;
pub mod minimax_credit;
pub mod minimax_reset;
mod script;
mod scripts;
pub mod step;
pub mod zai_oauth;
pub mod zcode_reset;

use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{Emitter, Manager};

use crate::lock_util::lock;
use extract::{normalize, number_at, text_at, timestamp_to_rfc3339};

/// 声明式 HTTP 超时夹取范围（秒）：下限免得立刻超时，上限免得一个源把轮询挂住
const TIMEOUT_BOUNDS: (u64, u64) = (1, 60);

/* ---------- 调试协议（脚本编辑器「变量」弹窗与试查询 trace） ---------- */

/// 一个可放进请求模板的变量：名字（模板里写 `{{name}}`）、实际渲染值、来源。
///
/// 存在的理由：`{{apiKey}}` / `{{token}}` 与 `extraVars` 的取值散落在
/// models.yml、应用私有配置与登录抓取目录里，用户在编辑器里看不到任何一个
/// 字面值，只能靠「查询失败了」猜自己配没配对。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScriptVar {
    /// 不含花括号：`baseUrl` / `apiKey` / `token` / `providerId` / extraVars 名
    pub name: String,
    /// 渲染进请求时的真实值（凭据是明文，见 [`QuotaScriptVars`] 的说明）
    pub value: String,
    /// builtin | credential | extra
    pub origin: String,
    /// 是否凭据类：前端默认打码，点眼睛才显示
    pub secret: bool,
    /// 空 = 可用；非空 = 这个变量用不了的原因（如登录 token 尚未捕获）
    pub note: String,
}

/// 渲染后的一个请求：声明块里的每一行各一份，单请求模式只有一条。
///
/// 用户在弹窗里能看到「到底发了什么」——URL 是否拼错、请求头带没带凭据、
/// 还是凭据写进了 URL 被拒。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RequestPreview {
    /// 声明块里的 name；单请求模式为空串
    pub name: String,
    pub method: String,
    /// 渲染后的完整 URL（凭据一旦出现在这里说明配错了，见 `error`）
    pub url: String,
    /// 渲染后的请求头。值是明文，`Authorization` 由前端默认打码
    pub headers: BTreeMap<String, String>,
    pub body: String,
    /// 预览不合法时的原因（凭据进了 URL / 没填地址 / 声明块解析失败）
    pub error: String,
}

/// 「变量」弹窗的全部内容。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct QuotaScriptVars {
    pub vars: Vec<ScriptVar>,
    pub requests: Vec<RequestPreview>,
    /// 当前生效的脚本是默认脚本还是用户自定义（弹窗里说明「你现在跑的是哪一份」）
    pub custom_script: bool,
}

/* ---------- 协议（与前端 src/api/omp/types.ts 一一对应） ---------- */

/// 一档配额。`used_percent` 是唯一真源：环 / 百分比文案 / 颜色阈值只读它。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct QuotaMetric {
    /// 快照内唯一；内置适配器固定 fiveHour / week / month / balance
    pub key: String,
    /// percent | credits | amount | count
    pub kind: String,
    /// fiveHour | week | month | none
    pub window: String,
    /// 空串 = 由前端按 kind+window 走 i18n 推导
    pub label: String,
    /// percent 恒 '%'；其余由供应商给（USD / CNY / 积分 / 次）
    pub unit: String,
    pub used_percent: Option<f64>,
    pub used: Option<f64>,
    pub total: Option<f64>,
    pub remaining: Option<f64>,
    /// 本档刷新/重置时刻（RFC3339 UTC）；空串 = 供应商未给
    pub resets_at: String,
}

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSnapshot {
    /// models.yml 里的 provider id（omp 内置目录的也用它自己的 id）
    pub provider_id: String,
    pub provider_name: String,
    pub plan_name: String,
    /// 查询实际打到的 API 根地址（适配器解析后的值）；前端按它识别
    /// 「这是不是 Coding Plan 端点」来决定是否展示可重置额度
    pub base_url: String,
    /// 脱敏账号标识（JWT email / userId），无则空
    pub account_label: String,
    pub metrics: Vec<QuotaMetric>,
    /// **补充指标**：参考性的其他用量档（智谱的月度工具调用、中转站的周用量等）。
    ///
    /// 与 `metrics` 分开而不是混在一起，因为三处消费方的语义不同：
    /// 悬浮球只画占比环、托盘 tooltip 只取前 3 档、自动切换按「主配额打满」触发——
    /// 这些都不该被参考档影响。补充指标只进悬浮面板与托盘子菜单。
    ///
    /// 形状与 `QuotaMetric` 完全一致（复用 `extract_metric` 解析），
    /// 不引入第二套字段映射逻辑。
    #[serde(default)]
    pub supplements: Vec<QuotaMetric>,
    /// 本次查询时刻（RFC3339 UTC）
    pub fetched_at: String,
    /// 查询失败原因（成功时为空串）。
    ///
    /// **失败的源也必须出现在载荷里**（2026-10-17 改）：以前 `quota_refresh_all`
    /// 用 `if let Ok(...)` 把失败源直接丢弃，面板于是既看不到这家的任何条目、
    /// 也拿不到失败原因——用户视角就是「配了没反应、刷新没用」。
    /// 带空 metrics + 错误文案进来，前端能区分「没配」与「配了但查不通」。
    #[serde(default)]
    pub error: String,
    /// **账号档案**（登录抓取的凭据档案 id）：账号级资源（重置券 / 积分 /
    /// 订阅额度）按它取登录态。前端据此调取数命令，避免两家共用一把会话。
    #[serde(default)]
    pub account_profile: String,
    /// **登录页模板档案** id：派生该账号的登录捕获档案时用它（登录页与取回字段
    /// 跟模板一样，只有账号不同）。空串 = 该线没有登录档案。
    #[serde(default)]
    pub capture_template: String,
}

impl QuotaSnapshot {
    /// 构造骨架：适配器只管往里塞 metric，公共字段在这里一次填齐。
    pub fn new(provider_id: &str, provider_name: &str) -> Self {
        Self {
            provider_id: provider_id.to_string(),
            provider_name: provider_name.to_string(),
            plan_name: String::new(),
            base_url: String::new(),
            account_label: String::new(),
            metrics: Vec::new(),
            supplements: Vec::new(),
            fetched_at: extract::now_rfc3339(),
            error: String::new(),
            account_profile: String::new(),
            capture_template: String::new(),
        }
    }
}

/* ---------- 查询结果与调试 trace ---------- */

/// 试查询的完整结果：快照 + 脚本调试信息。
///
/// 轮询路径（`quota_refresh_all`）只要快照，`query` 把 trace 丢掉；设置页的
/// 「试查询」按 `includeTrace` 决定要不要这一份——原始响应可能几十 KB，
/// 30 秒一轮的轮询不该为调试付传输代价。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct QuotaQueryTrace {
    pub snapshot: QuotaSnapshot,
    /// 传给脚本的 `response` 原文（多接口时是合并后的对象）。空 = 没取到
    pub response: Value,
    /// 脚本里 `console.log` / `consoleLog` 的输出
    pub logs: Vec<String>,
    /// 脚本失败时的结构化原因（成功为 null）
    pub script_error: Option<script::ScriptError>,
    /// 渲染后的请求预览（含 URL 与请求头，凭据由前端打码）
    pub requests: Vec<RequestPreview>,
}

/* ---------- 查询配置（前端维护，落应用私有配置目录） ---------- */

/// 点路径候选：按顺序取第一个能解析成数字的值，再乘 scale。
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct PathSpec {
    pub paths: Vec<String>,
    /// 单位换算（New API 的 quota 是 500000 一单位）
    pub scale: Option<f64>,
}

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct MetricSpec {
    pub key: String,
    pub kind: String,
    pub window: String,
    pub label: String,
    pub unit: String,
    pub used_percent: PathSpec,
    pub used: PathSpec,
    pub total: PathSpec,
    pub remaining: PathSpec,
    pub resets_at: PathSpec,
}

/// 声明式请求。`newapi-balance` 预置模板也只是「一份填好的这个结构」。
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct HttpRequestSpec {
    pub method: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    /// bearer | raw | none（只在 headers 没显式写 Authorization 时生效）
    pub auth_header: String,
    pub body: String,
    pub timeout_sec: u64,
    pub plan_name: Vec<String>,
    pub account_label: Vec<String>,
    pub metrics: Vec<MetricSpec>,
    /// **补充指标**的字段映射，与 `metrics` 同一套 `MetricSpec` 形状。
    ///
    /// 分开存而不是让用户在 `metrics` 里自己标：补充指标不参与耗尽判定、
    /// 不上悬浮球、不进托盘 tooltip，混在一起就得让每个消费方都多判一次。
    #[serde(default)]
    pub supplements: Vec<MetricSpec>,
}

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct QuotaSource {
    pub provider_id: String,
    pub provider_name: String,
    pub enabled: bool,
    /// zhipu-coding-plan | minimax-coding-plan | newapi-balance | generic-http
    pub preset: String,
    /// 智谱国际站（api.z.ai 用裸 Authorization，国内 bigmodel.cn 用 Bearer）；
    /// MiniMax 国际站（api.minimax.io，国内 api.minimaxi.com）
    pub international: bool,
    /// providerKey（沿用 models.yml 的 apiKey） | custom
    pub credential: String,
    pub custom_credential: String,
    /// **登录器预设 id**（`auth_presets::all()` 之一）：账号密码怎么换成可用会话。
    ///
    /// 空串 = 不用登录器（沿用 `providerKey` / `custom` / `accountToken` 三条老通道）。
    /// 非空时 `account_username` / `account_password` 必填，会话由
    /// `auth_flow::ensure_session` 自动登录、缓存、临近过期自动重登，
    /// 查询返 401 也会强制重登重试一次。
    ///
    /// 可选：旧版配置文件没有这个字段，`#[serde(default)]` 让老配置读得进来。
    #[serde(default)]
    pub auth_flow: String,
    /// 登录器用的账号（明文，与应用私有目录里的其它凭据同权限）
    #[serde(default)]
    pub account_username: String,
    /// 登录器用的密码（明文，同上）
    #[serde(default)]
    pub account_password: String,
    pub base_url: String,
    /// **提取脚本**（JS 源码）：把供应商响应提取成统一 metric。
    ///
    /// 空串 = 用 preset 的默认脚本（Rust 侧生成，见 [`scripts::default_script`]）。
    /// 非空 = 用户自定义，优先于默认脚本。脚本需定义
    /// `function extract(response)` 并返回
    /// `{ planName?, accountLabel?, metrics: [...], supplements?: [...] }`。
    /// 数值字段允许 number 或数字串；时间戳允许秒/毫秒/ISO，由 Rust 归一化。
    ///
    /// 可选：旧版配置文件没有这个字段，`#[serde(default)]` 让老配置读得进来，
    /// 读入即补齐为空串（= 用默认脚本）。
    ///
    /// 前端 `types.ts` 把它标成必填：对话框要 v-model 一个 string，
    /// 可选字段会被 vue-tsc 判成 `string | undefined`。
    ///
    /// 安全模型见 `docs/quota-extractor.md`。
    #[serde(default)]
    pub extractor: String,
    /// **遗留字段**：声明式请求（点路径映射）。保留只为读老配置文件，
    /// 首次读入时迁移成等价的 extractor 脚本（见 [`migrate_legacy_scripts`]）。
    /// 新配置不写它。
    pub request: HttpRequestSpec,
    /// 自定义模板变量：额外支持 `{{name}}` 渲染（如 New API 的 `{{userId}}`）
    pub extra_vars: BTreeMap<String, String>,
    // 查询间隔已全局统一在前端 store（QUOTA_REFRESH_MS = 30 秒），不再逐源配置。
    // 旧配置文件里的 `refreshMinutes` 由 serde 默认忽略，无需迁移脚本。
    /// **账号档案**（登录抓取的凭据档案 id）：账号级资源按它取登录态。
    ///
    /// 空串 = 尚未分配（读配置时由 [`assign_account_profiles`] 算好并落盘）。
    /// 账号级资源（智谱重置券、阶跃订阅额度、MiniMax 券与积分）天然是账号级的：
    /// 同一家第二个账号必须有自己的档案，否则两个供应商共用一把会话，
    /// 界面上两个胶囊内容一模一样（这正是「切到另一个供应商不生效」的根因）。
    pub account_profile: String,
}

impl QuotaSource {
    fn uses_provider_key(&self) -> bool {
        !matches!(self.credential.as_str(), "custom" | "accountToken")
    }
}

/* ---------- 账号档案（账号级资源按它取登录态） ---------- */

/// 该条线**内置**的登录档案 id（存量用户已登录的那把会话就挂在它下面）。
///
/// MiniMax 没有内置档案：它天生一家一账号，档案直接用 provider id
/// （`minimax` / `minimax-wu`），凭据各落各的键。
fn builtin_account_profile(preset: &str) -> Option<&'static str> {
    match preset {
        adapters::PRESET_ZHIPU => Some("zcode"),
        // StepFun 两站**各自是独立的一条线**：国内站与国际站的登录态不互通
        // （官网要分别登录），共用一把会话会让其中一站读到另一站的账号。
        // 分配规则与智谱两个账号同源：第一个源拿内置档案，后续源退回自己的
        // provider id（见 assign_account_profiles）。
        p if adapters::is_step_preset(p) => Some(crate::auth_capture::STEP_PROFILE_ID),
        _ => None,
    }
}

/// 该条线的**登录页模板**档案 id：给新账号派生捕获档案时复用它的字段名。
///
/// 与 [`builtin_account_profile`] 分开的原因：MiniMax 的取数档案是 provider id，
/// 但它的登录页模板仍是内置的 `minimax`（登录页与取回字段都一样，只有账号不同）。
pub fn capture_template_profile(preset: &str) -> Option<&'static str> {
    match preset {
        adapters::PRESET_ZHIPU => Some("zcode"),
        adapters::PRESET_MINIMAX => Some(crate::auth_capture::MINIMAX_PROFILE_ID),
        // 两站登录页与取回字段一样，只有站点不同；共用同一个内置模板档案
        p if adapters::is_step_preset(p) => Some(crate::auth_capture::STEP_PROFILE_ID),
        _ => None,
    }
}

/// 给所有源算好账号档案。
///
/// **同一家供应商的内置档案只给第一个源**——防止「后加的那个供应商」把存量
/// 账号的会话认成自己的（模型页与悬浮窗会显示别人的登录态）。
///
/// **例外：同一条线的多个站点可以共用内置档案。** StepFun 拆成国内 / 国际两个
/// preset 后，两站是同一家、同一把登录会话（捕获档案按账号管理，不按站点），
/// 若按源去重，第二个站点会退化用自己的 providerId 而读不到登录态。
/// 判据是「这条源的内置档案是否已被**别的线**占用」：同线（智谱 / StepFun 两站）
/// 不互斥，跨线才占。
///
/// 「第一个」= 首次分配时的配置顺序。此后档案绑定**落盘**、不再重算——
/// 设置页保存一条源会把它挪到列表末尾（`filter` + `push`），若按顺序重算，
/// 存量用户已登录的那把会话会在改一次配置后易主，两个供应商又串味。
fn assign_account_profiles(sources: &mut [QuotaSource]) -> bool {
    // 存量判定：**整份配置一条档案都没有**才允许把内置档案分给第一个同线源。
    // 一旦有源绑了档案（现代配置），新加的源一律用自己的 provider id——
    // 否则「后加的那个供应商」会把存量账号的会话认成自己的，
    // 模型页与悬浮窗就会显示别人的登录态。
    let legacy = sources
        .iter()
        .all(|source| source.account_profile.trim().is_empty());
    let mut taken: Vec<String> = Vec::new();
    let mut changed = false;
    for source in sources.iter_mut() {
        let explicit = source.account_profile.trim().to_string();
        let profile = if !explicit.is_empty() {
            explicit
        } else if legacy {
            match builtin_account_profile(&source.preset) {
                Some(builtin) if !taken.iter().any(|item| item == builtin) => builtin.to_string(),
                _ => source.provider_id.trim().to_string(),
            }
        } else {
            source.provider_id.trim().to_string()
        };
        if !taken.iter().any(|item| item == &profile) {
            taken.push(profile.clone());
        }
        if source.account_profile != profile {
            source.account_profile = profile;
            changed = true;
        }
    }
    changed
}

/// 该源该用哪个登录档案（档案字段为空时按单源规则兜底）。
///
/// 供「试查询」用：草稿还没进配置列表，没有顺序可言。
pub fn account_profile_of(source: &QuotaSource) -> String {
    let explicit = source.account_profile.trim();
    if !explicit.is_empty() {
        return explicit.to_string();
    }
    builtin_account_profile(&source.preset)
        .map(|profile| profile.to_string())
        .unwrap_or_else(|| source.provider_id.trim().to_string())
}

/* ---------- 供应商 → 账号档案（转发器热路径与设置页共用） ---------- */

/// 启动时安装的配额配置路径：转发器（`zcode_proxy`）的 plan / MiniMax Code 路由
/// 与设置页的登录态探针都要按供应商解析档案，但热路径不持 AppHandle。
static INSTALLED_SOURCES_PATH: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// 解析结果缓存（路径 + mtime + 已分配档案的源表），见 [`resolve_profile_at`]。
type ProfileCache = (std::path::PathBuf, std::time::SystemTime, Vec<QuotaSource>);
static PROFILE_CACHE: std::sync::Mutex<Option<ProfileCache>> = std::sync::Mutex::new(None);

/// 应用启动时调用（spawn 侧）：固定配额配置路径。重复调用不覆盖。
pub fn install_sources_path(path: std::path::PathBuf) {
    let _ = INSTALLED_SOURCES_PATH.set(path);
}

/// 按供应商解析它绑定的账号档案；不认识这个供应商时退回 provider id 本身。
///
/// **只解析、不落盘**：档案的持久化仍由 [`load_sources`] 在启动时完成。
/// 这里再跑一遍分配只是为了让「还没落盘的新配置」也能算对（分配是幂等的）。
///
/// 走缓存：这是转发器的**每请求**路径（每条 plan / MiniMax Code 调用一次），
/// 每次读盘 + 解析整份配额配置毫无必要。键取文件 mtime（保存配置必然改写它），
/// 所以设置页改完立刻生效，不需要额外的失效通知。
/// 配置里该 provider **实际绑定**的账号档案；`None` = 配置里没有这条源
/// （文件缺失 / 解析失败 / 找不到该 provider）。
///
/// 与 [`resolve_profile_at`] 的区别：后者把「没找到」回落成 providerId，
/// 而第二个同线账号绑定的档案**就是它自己的 providerId**——两者同形，
/// 只比字符串无法区分「配置里没有这条源」与「绑到自己」。
fn bound_profile_at(path: &std::path::Path, provider_id: &str) -> Option<String> {
    let id = provider_id.trim();
    if id.is_empty() {
        return None;
    }
    let Ok(mtime) = std::fs::metadata(path).and_then(|meta| meta.modified()) else {
        return None;
    };
    let mut cache = lock(&PROFILE_CACHE);
    let fresh = matches!(
        cache.as_ref(),
        Some((cached_path, cached_mtime, _)) if cached_path == path && *cached_mtime == mtime
    );
    if !fresh {
        let parsed = std::fs::read_to_string(path)
            .ok()
            .filter(|text| !text.trim().is_empty())
            .and_then(|text| serde_json::from_str::<Vec<QuotaSource>>(&text).ok());
        match parsed {
            Some(mut sources) => {
                assign_account_profiles(&mut sources);
                *cache = Some((path.to_path_buf(), mtime, sources));
            }
            // 读不出 / 解析失败：不留旧缓存（配置文件已被改坏，旧结论不再成立）
            None => {
                *cache = None;
                return None;
            }
        }
    }
    let Some((_, _, sources)) = cache.as_ref() else {
        return None;
    };
    sources
        .iter()
        .find(|source| source.provider_id.trim() == id)
        .map(|source| source.account_profile.trim().to_string())
}

fn resolve_profile_at(path: &std::path::Path, provider_id: &str) -> String {
    let id = provider_id.trim();
    if id.is_empty() {
        return String::new();
    }
    bound_profile_at(path, id)
        .filter(|profile| !profile.is_empty())
        .unwrap_or_else(|| id.to_string())
}

/// 单条源的登录档案：显式指定 > 配置里该源绑定的档案 > 单源规则。
///
/// `bound` = 配置里该源落盘的 account_profile（`None` = 配置里没有这条源）。
/// 不能用「bound == providerId」判「没有这条源」：第二个同线账号绑定的档案
/// 就是它自己的 providerId，按单源规则回落会与第一个账号共用同一把会话。
fn login_profile_of(source: &QuotaSource, bound: Option<String>) -> String {
    let explicit = source.account_profile.trim();
    if !explicit.is_empty() {
        return explicit.to_string();
    }
    if source.provider_id.trim().is_empty() {
        return account_profile_of(source);
    }
    match bound {
        Some(profile) if !profile.trim().is_empty() => profile,
        Some(_) => source.provider_id.trim().to_string(),
        None => account_profile_of(source),
    }
}

/// 设置页 / 登录流程用：按供应商解析账号档案。
pub fn account_profile_for_provider(app: &tauri::AppHandle, provider_id: &str) -> String {
    match sources_path(app) {
        Ok(path) => resolve_profile_at(&path, provider_id),
        Err(_) => provider_id.trim().to_string(),
    }
}

/// 同上，但用启动时安装的路径（转发器热路径用，不需要 AppHandle）。
pub fn account_profile_for_provider_installed(provider_id: &str) -> String {
    match INSTALLED_SOURCES_PATH.get() {
        Some(path) => resolve_profile_at(path, provider_id),
        None => provider_id.trim().to_string(),
    }
}

/* ---------- 模板变量 ---------- */

/// `{{apiKey}} / {{baseUrl}} / {{providerId}}` + `extraVars` 与登录器变量的替换。
/// baseUrl 去掉尾斜杠：url 模板里通常直接拼 `/api/...`，留着尾斜杠会出 `//api`。
///
/// `{{token}}` 与 `{{apiKey}}` 同值（凭据在 `resolve_credential` 里已按
/// providerKey / custom / accountToken / 登录器四种模式取好），单独给一个名字是让
/// 「登录态接口」与「Key 接口」在脚本声明块里能写出差别：前者写
/// `Authorization: Bearer {{token}}`，后者写 `X-Api-Key: {{apiKey}}`，
/// 两处读同一份凭据但语义自分。
///
/// `login_vars`（登录器算出的 `{{userId}}` 等）由调用方**一次算好**传进来：
/// 它要读会话缓存文件，而本函数在轮询里每个请求都要跑几遍（声明块里每个
/// 头一次），每次都读盘会把 30 秒一轮的轮询拖成几十次文件 IO。
/// 优先级低于 extraVars：用户显式填的同名变量应该赢过自动值。
fn render_template(
    text: &str,
    source: &QuotaSource,
    credential: &str,
    login_vars: &BTreeMap<String, String>,
) -> String {
    let mut out = text
        .replace("{{apiKey}}", credential)
        .replace("{{token}}", credential)
        .replace("{{baseUrl}}", source.base_url.trim().trim_end_matches('/'))
        .replace("{{providerId}}", source.provider_id.trim());
    for (name, value) in login_vars {
        out = out.replace(&format!("{{{{{name}}}}}"), value);
    }
    for (name, value) in &source.extra_vars {
        out = out.replace(&format!("{{{{{name}}}}}"), value);
    }
    out
}

/// **URL 专用的**模板渲染：凭据一律不进 URL。
///
/// 为什么单独一套：URL 会出现在错误信息里（reqwest 的 `Error` Display 带
/// 完整 URL），而错误串一路走到悬浮面板的 `<span>{{ current.error }}</span>`
/// ——把 `{{apiKey}}` 渲染进 URL 等于把明文 Key 显示在屏幕上、也写进日志。
/// 凭据该走的地方是请求头（`auth_header`）与请求体。
///
/// `{{token}}` 一并拦截：它与 `{{apiKey}}` 同值，放进 URL 是同一个泄露面。
fn render_url_template(text: &str, source: &QuotaSource) -> String {
    let mut out = text
        .replace("{{baseUrl}}", source.base_url.trim().trim_end_matches('/'))
        .replace("{{providerId}}", source.provider_id.trim());
    for (name, value) in &source.extra_vars {
        out = out.replace(&format!("{{{{{name}}}}}"), value);
    }
    out
}

/* ---------- 声明式查询器 ---------- */

/// 脚本顶部 `@quota-requests` 声明块解析出来的一个请求。
///
/// 字段与 `HttpRequestSpec` 的请求部分一一对应（同一种东西在两个地方出现，
/// 但这里只从脚本里读，不写回配置：脚本是唯一真源，配置里的 `request`
/// 只在「脚本没有声明块」时兜底）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DeclaredRequest {
    /// 响应在合并对象里的键，也是失败信息在 `$errors` 里的键。必填且非 `$errors`。
    pub name: String,
    pub method: String,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    /// bearer | raw | none（headers 没显式写 Authorization 时生效）
    pub auth_header: String,
    pub body: String,
    pub timeout_sec: u64,
}

/// 保留键：失败原因挂在这里（`{ $errors: { usage: "..." } }`）。
///
/// 之所以不用「失败键直接不出现」：脚本里 `response.usage ?? {}` 两种情况都走
/// 空对象，分不清「接口挂了」与「接口返回空」，用户就没法写「接口 2 失败时
/// 至少把接口 1 的余额展示出来」这种分流。
const ERRORS_KEY: &str = "$errors";

/// 从脚本里解析 `@quota-requests` 声明块。
///
/// 形态（每行一个 JSON 对象，必须是行注释，块头注释会被跳过）：
///
/// ```text
/// // @quota-requests
/// // {"name":"balance","method":"GET","url":"{{baseUrl}}/api/user/self",...}
/// // {"name":"usage","method":"GET","url":"{{baseUrl}}/api/usage"}
/// ```
///
/// 解析规则与失败都是**可行动**的：坏 JSON 报第几行、缺 name / 重名 /
/// 撞上 `$errors` 都说清是哪个名字——声明块写在脚本最顶部，报错不带行号
/// 时用户得逐行对。
fn parse_declared_requests(script: &str) -> Result<Vec<DeclaredRequest>, String> {
    let mut requests: Vec<DeclaredRequest> = Vec::new();
    let mut in_block = false;
    for (index, raw_line) in script.lines().enumerate() {
        let line = raw_line.trim();
        if !in_block {
            // 块头：只认行注释形态，`/* @quota-requests */` 不认（一行一个请求的
            // 语法靠换行分隔，块注释里塞多行 JSON 反而更难读）
            if line == "// @quota-requests" {
                in_block = true;
            }
            continue;
        }
        // 块在第一个非 `// ` 前缀的行结束：JSON 之后的代码就是提取逻辑
        let Some(payload) = line.strip_prefix("//") else {
            break;
        };
        let payload = payload.trim();
        if payload.is_empty() {
            continue;
        }
        let line_no = index + 1;
        let request: DeclaredRequest = serde_json::from_str(payload)
            .map_err(|error| format!("脚本第 {line_no} 行的接口声明不是合法 JSON：{error}"))?;
        let name = request.name.trim();
        if name.is_empty() {
            return Err(format!(
                "脚本第 {line_no} 行的接口声明缺少 name（响应合并对象用它做键）"
            ));
        }
        if name == ERRORS_KEY {
            return Err(format!(
                "脚本第 {line_no} 行的接口名不能是 {ERRORS_KEY}：这是保留键，失败原因挂在它下面"
            ));
        }
        if requests.iter().any(|item| item.name.trim() == name) {
            return Err(format!(
                "脚本第 {line_no} 行的接口名「{name}」重复：每个接口的名字要唯一"
            ));
        }
        if request.url.trim().is_empty() {
            return Err(format!("脚本第 {line_no} 行的接口「{name}」没有 url"));
        }
        requests.push(request);
    }
    Ok(requests)
}

/// 返回 `(快照, 原始响应)`：第二项供自定义提取脚本重解析用（见 [`query`]）。
///
/// 多接口来自脚本顶部的 `@quota-requests` 声明块（见 [`parse_declared_requests`]）：
/// 并发发完把响应按 `name` 合并成一个对象交给脚本，失败的那路进 `$errors`。
/// **脚本没有声明块时**回落老行为——用 `source.request` 发单个请求，响应原样
/// 交给脚本（存量自定义脚本与迁移产物零改动）。
async fn run_declarative(
    source: &QuotaSource,
    spec: &HttpRequestSpec,
    credential: &str,
    script: &str,
    login_vars: &BTreeMap<String, String>,
) -> Result<(QuotaSnapshot, Value), String> {
    let declared = parse_declared_requests(script)?;
    if declared.is_empty() {
        return run_single_declarative(source, spec, credential, login_vars).await;
    }
    // 并发发全部请求。逐个 await 会让第二个接口的耗时叠在第一个上，
    // 而这两个请求之间没有依赖（这正是要拆成多接口的原因）。
    let mut handles = Vec::with_capacity(declared.len());
    for request in &declared {
        handles.push(fetch_one(source, request, credential, login_vars));
    }
    let results = futures_util::future::join_all(handles).await;

    let mut merged = serde_json::Map::new();
    let mut errors = serde_json::Map::new();
    let mut failures = Vec::new();
    for (request, result) in declared.iter().zip(results) {
        match result {
            Ok(value) => {
                merged.insert(request.name.trim().to_string(), value);
            }
            Err(error) => {
                failures.push(format!("{}：{}", request.name.trim(), error));
                errors.insert(request.name.trim().to_string(), Value::String(error));
            }
        }
    }
    // 全挂才算这条查询失败：一个都没拿到时喂给脚本的只有 `$errors`，
    // 脚本再怎么写都产不出档位，不如直接把原因报出来（与老行为一致）。
    if merged.is_empty() {
        return Err(format!("全部接口查询失败：{}", failures.join("；")));
    }
    if !errors.is_empty() {
        merged.insert(ERRORS_KEY.to_string(), Value::Object(errors));
    }

    let mut snapshot = QuotaSnapshot::new(&source.provider_id, &source.provider_name);
    snapshot.base_url = source.base_url.trim().trim_end_matches('/').to_string();
    // 套餐名 / 账号标识 / 档位全交给脚本：声明式字段映射（spec.metrics 等）
    // 是「老配置迁移期」的产物，多接口下脚本自己能取，不再从这里解析。
    Ok((snapshot, Value::Object(merged)))
}

/// 单请求路径（脚本没有 `@quota-requests` 块时走这里）。
async fn run_single_declarative(
    source: &QuotaSource,
    spec: &HttpRequestSpec,
    credential: &str,
    login_vars: &BTreeMap<String, String>,
) -> Result<(QuotaSnapshot, Value), String> {
    // 凭据不许进 URL：模板里写了就报错，不静默渲染
    for placeholder in ["{{apiKey}}", "{{token}}"] {
        if spec.url.contains(placeholder) {
            return Err(format!(
                "查询地址里不能放 {placeholder}：凭据会随 URL 出现在错误信息与日志中，请改用请求头"
            ));
        }
    }
    let url = render_url_template(&spec.url, source);
    if url.trim().is_empty() {
        return Err("未配置查询地址".into());
    }
    let root = fetch_one(
        source,
        &DeclaredRequest {
            name: String::new(),
            method: spec.method.clone(),
            url: spec.url.clone(),
            headers: spec.headers.clone(),
            auth_header: spec.auth_header.clone(),
            body: spec.body.clone(),
            timeout_sec: spec.timeout_sec,
        },
        credential,
        login_vars,
    )
    .await?;

    let mut snapshot = QuotaSnapshot::new(&source.provider_id, &source.provider_name);
    snapshot.base_url = source.base_url.trim().trim_end_matches('/').to_string();
    if let Some(plan) = text_at(&root, &spec.plan_name) {
        snapshot.plan_name = plan;
    }
    if let Some(account) = text_at(&root, &spec.account_label) {
        snapshot.account_label = account;
    }
    for (index, metric_spec) in spec.metrics.iter().enumerate() {
        snapshot
            .metrics
            .push(extract_metric(&root, metric_spec, index));
    }
    // 补充指标走同一条解析链路（`extract_metric` 本就是纯函数），
    // 不另写一套取值逻辑——两套必然漂移。
    // key 命名空间与主配额分开：补充指标的 key 允许与主配额重名
    // （如两家都有 "week"），快照内唯一性只在其所属数组内要求。
    for (index, metric_spec) in spec.supplements.iter().enumerate() {
        snapshot
            .supplements
            .push(extract_metric(&root, metric_spec, index));
    }
    Ok((snapshot, root))
}

/// 请求拼装前的静态校验（URL + header）。**纯函数，不碰网络**——单测直接测它。
///
/// 存在的原因：reqwest 在 `client.request()` / `.header()` 失败时只报一句
/// "builder error"（`Kind::Builder` 的 Display 不含 source），既不说哪非法也
/// 不给原串。最常见的成因是 Base URL 没填——渲染出来是 `/api/user/self`
/// 这种相对路径，而 `url.trim().is_empty()` 抓不到它，用户看到的就是
/// 「配额请求失败：builder error」，无从下手。
fn validate_request(
    source: &QuotaSource,
    request: &DeclaredRequest,
    login_vars: &BTreeMap<String, String>,
) -> Result<(), String> {
    let where_ = if request.name.trim().is_empty() {
        String::new()
    } else {
        format!("接口「{}」的", request.name.trim())
    };
    for placeholder in ["{{apiKey}}", "{{token}}"] {
        if request.url.contains(placeholder) {
            return Err(format!(
                "{where_}查询地址里不能放 {placeholder}：凭据会随 URL 出现在错误信息与日志中，请改用请求头"
            ));
        }
    }
    let url = render_url_template(&request.url, source);
    if url.trim().is_empty() {
        return Err(format!("{where_}未配置查询地址"));
    }
    let parsed = reqwest::Url::parse(&url).map_err(|error| {
        format!(
            "{where_}查询地址不是合法的 URL：{url}（{error}）。Base URL 需填完整地址，如 https://relay.example.com"
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "{where_}查询地址只支持 http/https，当前是 {}：{url}",
            parsed.scheme()
        ));
    }
    for (name, value) in &request.headers {
        if reqwest::header::HeaderName::from_bytes(name.as_bytes()).is_err() {
            return Err(format!("{where_}请求头名不合法：{name}"));
        }
        // header 值渲染后才校验：模板变量（如 {{token}}）可能带进非法字符。
        // 脱敏后再进文案：值里可能是凭据。
        let rendered = render_template(value, source, "", login_vars);
        if reqwest::header::HeaderValue::from_str(&rendered).is_err() {
            return Err(format!(
                "{where_}请求头 {name} 的值含非法字符（控制字符或非 ASCII）：{}",
                crate::redact::scrub(&rendered)
            ));
        }
    }
    Ok(())
}

/// 发一个请求并解析成 JSON。URL / 头 / 体都过模板渲染（`{{baseUrl}}` 等）。
///
/// 拆成独立函数是多接口的前提：`run_declarative` 里的每个 declared request
/// 都要走同一条拼装链路，写两遍必然漂移（老代码就是这样，单请求版与
/// `fetch_one` 现在是同一份）。
async fn fetch_one(
    source: &QuotaSource,
    request: &DeclaredRequest,
    credential: &str,
    login_vars: &BTreeMap<String, String>,
) -> Result<Value, String> {
    validate_request(source, request, login_vars)?;
    let where_ = if request.name.trim().is_empty() {
        String::new()
    } else {
        format!("接口「{}」的", request.name.trim())
    };
    let url = render_url_template(&request.url, source);
    let method = match request.method.trim().to_ascii_uppercase().as_str() {
        "" | "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        other => return Err(format!("{where_}不支持的请求方法：{other}")),
    };
    let timeout = request
        .timeout_sec
        .clamp(TIMEOUT_BOUNDS.0, TIMEOUT_BOUNDS.1);
    let mut builder = crate::http::client()
        .request(method, &url)
        .timeout(Duration::from_secs(timeout));
    // headers 里显式写了 Authorization 就不注入：用户自己写的 `Bearer {{apiKey}}` 优先，
    // 免得「模板里带了占位符」和「authHeader 模式」两处打架。
    let explicit_auth = request
        .headers
        .keys()
        .any(|name| name.eq_ignore_ascii_case("authorization"));
    if !explicit_auth && !credential.is_empty() {
        match request.auth_header.as_str() {
            "bearer" => builder = builder.header("Authorization", format!("Bearer {credential}")),
            "raw" => builder = builder.header("Authorization", credential),
            _ => {}
        }
    }
    // 校验已在 validate_request 做过，这里只管拼装
    for (name, value) in &request.headers {
        builder = builder.header(
            name.as_str(),
            render_template(value, source, credential, login_vars),
        );
    }
    if !request.body.trim().is_empty() {
        builder = builder.body(render_template(
            &request.body,
            source,
            credential,
            login_vars,
        ));
    }

    let response = builder
        .send()
        .await
        // reqwest 的错误串带完整 URL（含用户自己拼进去的查询参数），
        // 而这个错误会一路显示到悬浮面板。统一过一遍脱敏再出去。
        .map_err(|error| format!("配额请求失败：{}", crate::redact::scrub(&error.to_string())))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("配额响应读取失败：{error}"))?;
    if !status.is_success() {
        // 401/403 带上响应体：中转站把「会话失效」写在 body 的 message 里
        // （如 "Unauthorized, not logged in"），只有状态码时上层分不清
        // 「该重登」与「这个接口就是不给访问」，自动重登也就无从触发。
        // 截断到 200 字符：错误串一路显示到悬浮面板，整页 HTML 会刷屏。
        if matches!(status.as_u16(), 401 | 403) {
            let snippet: String = text.chars().take(200).collect();
            return Err(format!(
                "配额接口返回 HTTP {status}：{}",
                crate::redact::scrub(&snippet)
            ));
        }
        return Err(format!("配额接口返回 HTTP {status}"));
    }
    serde_json::from_str(&text).map_err(|error| format!("配额响应不是合法 JSON：{error}"))
}

/// 一条 metric：缺省 kind/window 兜底，避免声明漏填让前端拿到空串进未知分支。
///
/// `pub(crate)`：补充指标与主配额共用它（`adapters` 与 `mod` 各有一处调用），
/// 但不出 crate——对外只有 `query()` 一个入口。
pub(crate) fn extract_metric(root: &Value, spec: &MetricSpec, index: usize) -> QuotaMetric {
    let key = match spec.key.trim() {
        "" => format!("m{index}"),
        key => key.to_string(),
    };
    let kind = match spec.kind.trim() {
        "" if !spec.used_percent.paths.is_empty() => "percent",
        "" => "amount",
        kind => kind,
    };
    let window = match spec.window.trim() {
        "" => "none",
        window => window,
    };
    QuotaMetric {
        key,
        kind: kind.to_string(),
        window: window.to_string(),
        label: spec.label.trim().to_string(),
        unit: spec.unit.trim().to_string(),
        used_percent: number_at(root, &spec.used_percent),
        used: number_at(root, &spec.used),
        total: number_at(root, &spec.total),
        remaining: number_at(root, &spec.remaining),
        resets_at: spec
            .resets_at
            .paths
            .iter()
            .filter_map(|path| extract::value_at(root, path))
            .find_map(timestamp_to_rfc3339)
            .unwrap_or_default(),
    }
}

/* ---------- 统一入口 ---------- */

/// 脚本产物覆写到快照上。
///
/// **套餐名与账号标识只在非空时覆写**：脚本可能只关心 metrics（极简写法），
/// 此时应保留适配器已经填好的套餐名（如 MiniMax 的 "MiniMax Coding Plan"），
/// 而不是被空串擦掉。
fn apply_script_output(snapshot: &mut QuotaSnapshot, out: script::ScriptOutput) {
    if !out.plan_name.is_empty() {
        snapshot.plan_name = out.plan_name;
    }
    if !out.account_label.is_empty() {
        snapshot.account_label = out.account_label;
    }
    snapshot.metrics = out.metrics;
    snapshot.supplements = out.supplements;
    normalize(snapshot);
}

/// 按 preset 分派。**所有查询器都从这里出，所以快照形状永远一致。**
///
/// 只要快照、不要调试信息的调用方（轮询 / 托盘）用这个；设置页「试查询」走
/// [`query_traced`]，多拿一份原始响应与脚本日志。
pub async fn query(
    source: &QuotaSource,
    app: Option<&tauri::AppHandle>,
) -> Result<QuotaSnapshot, String> {
    // 轮询 / 托盘不要请求预览：preview_requests 要 clone 整份脚本、解析声明块、
    // 渲染模板再 collect，一轮全做完了又被这里丢掉——30 秒一轮 × 每个启用源。
    query_traced_inner(source, app, false)
        .await
        .map(|trace| trace.snapshot)
}

/// 同 [`query`]，另带脚本调试信息（原始响应、日志、结构化错误、请求预览）。
///
/// # 提取脚本
///
/// 每条通道先拿原始响应（查询器返回 `(快照, 原始响应)`），再交给
/// [`script::run_extractor_detailed`] 解析成 metric：
/// - `source.extractor` 非空 → 用用户的（自定义优先）
/// - 否则 → 用 [`scripts::default_script`] 生成的默认脚本
///
/// 这样四家内置适配器与用户自定义源走**同一条提取路径**，用户看到的就是
/// 系统在跑的逻辑；HTTP 层（URL、鉴权、Cookie、超时）仍在 Rust 侧，脚本碰不到。
pub async fn query_traced(
    source: &QuotaSource,
    app: Option<&tauri::AppHandle>,
) -> Result<QuotaQueryTrace, String> {
    query_traced_inner(source, app, true).await
}

async fn query_traced_inner(
    source: &QuotaSource,
    app: Option<&tauri::AppHandle>,
    with_preview: bool,
) -> Result<QuotaQueryTrace, String> {
    let credential = resolve_credential(source, app).await;
    // 登录器算出的变量（如 New API 的 userId）一次算好，整条查询链路复用——
    // 它读会话缓存文件，每个请求头都算一遍会把轮询拖成几十次 IO
    let login_vars = auth_flow_extra_vars(source);
    // 账号级资源（券 / 积分 / 订阅额度）按**账号档案**取登录态：
    // 同一家第二个账号有自己的档案，两个供应商不再共用一把会话。
    let profile = account_profile_of(source);
    // 提取脚本：用户改过就用用户的，否则用 preset 默认脚本。
    // 两条路都跑同一条引擎入口，所以「试查询」看到的就是线上在跑的。
    //
    // 默认脚本与 Rust 适配器逻辑逐 fixture 等价（见 scripts.rs 的单测），
    // 代价是每轮 30 秒轮询多起一次 boa 引擎（约 1ms 启动 + 一次解析），
    // 换来的是：用户在弹窗里改脚本能直接改到生效路径，不存在
    // 「默认走 Rust、改过才走脚本」两套行为。
    //
    // **选脚本必须在分发之前**：generic-http 的多接口声明写在脚本顶部，
    // `run_declarative` 要拿到脚本才知道该发几个请求。
    let script = if source.extractor.trim().is_empty() {
        scripts::default_script(&source.preset, source).unwrap_or_default()
    } else {
        source.extractor.clone()
    };
    // 站点已由 preset 决定（StepFun 拆成国内 / 国际两个 preset）。
    // 这里**只读**、不写回 `source.international`：`query_traced_inner` 拿的是不可变引用，
    // 且那个字段现在只是 preset 的派生缓存（设置页 `applyPreset` 已同步），
    // 唯一真相源是 preset。适配器内部按需反推即可。
    let step_site = adapters::is_step_preset(&source.preset)
        .then(|| adapters::step_international(&source.preset));
    let (mut snapshot, raw) = run_query_with_reauth(
        source,
        app,
        &credential,
        &script,
        &login_vars,
        &profile,
        step_site,
    )
    .await?;
    let mut logs = Vec::new();
    let mut script_error = None;
    if !script.trim().is_empty() {
        match script::run_extractor_detailed(&script, &raw) {
            Ok((out, captured)) => {
                apply_script_output(&mut snapshot, out);
                logs = captured;
            }
            // 脚本挂了不能拖垮整条查询：保留 Rust 适配器的结果，把原因报出来。
            // 静默回退会让用户以为自己的脚本生效了。
            Err(error) => {
                if snapshot.error.trim().is_empty() {
                    snapshot.error = error.to_string();
                }
                script_error = Some(error);
            }
        }
    }
    snapshot.provider_id = source.provider_id.trim().to_string();
    if snapshot.provider_name.trim().is_empty() {
        snapshot.provider_name = source.provider_name.trim().to_string();
    }
    if snapshot.fetched_at.is_empty() {
        snapshot.fetched_at = extract::now_rfc3339();
    }
    // 快照带上档案：前端要按它调账号级取数命令（券 / 积分 / 重置次数）
    snapshot.account_profile = profile.clone();
    snapshot.capture_template = capture_template_profile(&source.preset)
        .unwrap_or_default()
        .to_string();
    normalize(&mut snapshot);
    Ok(QuotaQueryTrace {
        snapshot,
        response: raw,
        logs,
        script_error,
        requests: if with_preview {
            preview_requests(source, &credential, &login_vars)
        } else {
            Vec::new()
        },
    })
}

/// 按 preset 分派执行一次查询（无重试）。
async fn run_query_once(
    source: &QuotaSource,
    app: Option<&tauri::AppHandle>,
    credential: &str,
    script: &str,
    login_vars: &BTreeMap<String, String>,
    profile: &str,
    step_site: Option<bool>,
) -> Result<(QuotaSnapshot, Value), String> {
    match source.preset.as_str() {
        adapters::PRESET_ZHIPU => adapters::query_zhipu(source, credential).await,
        adapters::PRESET_MINIMAX => adapters::query_minimax(source, credential, profile, app).await,
        // 国内 / 国际两站走同一个适配器，站点由 preset 反推
        p if adapters::is_step_preset(p) => {
            step::query_step(source, credential, profile, app, step_site.unwrap_or(false)).await
        }
        _ => {
            let spec = adapters::resolve_request(source);
            run_declarative(source, &spec, credential, script, login_vars).await
        }
    }
}

/// 登录态失效（401）时强制重登并重试一次。
///
/// **只对登录器源生效**：`providerKey` / `custom` / `accountToken` 三条老通道
/// 没有「重新登录」的能力（静态凭据过期只能用户自己换），重试只会白打一次接口。
///
/// 重试前清掉会话缓存：不清理的话 `ensure_session(force=true)` 仍会重登，
/// 但缓存里那把失效会话会让「查询前检查」这一步误判成还能用。
async fn run_query_with_reauth(
    source: &QuotaSource,
    app: Option<&tauri::AppHandle>,
    credential: &str,
    script: &str,
    login_vars: &BTreeMap<String, String>,
    profile: &str,
    step_site: Option<bool>,
) -> Result<(QuotaSnapshot, Value), String> {
    let result = run_query_once(
        source, app, credential, script, login_vars, profile, step_site,
    )
    .await;
    let uses_auth_flow = !source.auth_flow.trim().is_empty();
    let unauthorized = matches!(&result, Err(error) if is_unauthorized(error));
    if !uses_auth_flow || !unauthorized {
        return result;
    }
    log::info!(
        "[配额登录器] {} 会话失效，强制重登后重试",
        source.provider_id
    );
    auth_flow::clear_session(profile);
    let renewed = match auth_flow_session(source, app, true).await {
        Ok(value) => value,
        Err(error) => {
            // 重登也失败：报重登的原因，别把「密码错了」说成「查询失败」
            return Err(format!("登录态已失效且重新登录失败：{error}"));
        }
    };
    // 重登后 extra vars 可能变（换了账号），一并刷新
    let renewed_vars = auth_flow_extra_vars(source);
    match run_query_once(
        source,
        app,
        &renewed,
        script,
        &renewed_vars,
        profile,
        step_site,
    )
    .await
    {
        Ok(value) => Ok(value),
        Err(error) => Err(format!("登录态已失效，重新登录后仍查询失败：{error}")),
    }
}

/// 这条错误是不是「登录态失效」。
///
/// 判据是 HTTP 401 / 403 + 响应体里带 unauthorized / not logged in 一类字样。
/// 只看状态码不够：部分中转站把会话失效写成 400 + `{"success":false,
/// "message":"未登录"}`，而 401 也可能是「这个接口就是要登录但你没配凭据」——
/// 后者重登也没用（没有账号密码可登），所以必须两条同时满足。
fn is_unauthorized(error: &str) -> bool {
    let lower = error.to_lowercase();
    let status_hit = lower.contains("http 401") || lower.contains("http 403");
    let body_hit = lower.contains("unauthorized")
        || lower.contains("not logged in")
        || lower.contains("未登录")
        || lower.contains("登录态")
        || lower.contains("token is expired")
        || lower.contains("session");
    status_hit && body_hit
}

/// 渲染出这条源实际会发的请求（不发送）。
///
/// 只对声明式模板有意义：内置适配器（智谱 / MiniMax / StepFun）的请求在各自
/// 适配器里按站点拼，与脚本无关，给一条空列表而不是编一个「大概是这样」的
/// 地址——猜出来的预览比没有更误导。
fn preview_requests(
    source: &QuotaSource,
    credential: &str,
    login_vars: &BTreeMap<String, String>,
) -> Vec<RequestPreview> {
    let script = if source.extractor.trim().is_empty() {
        scripts::default_script(&source.preset, source).unwrap_or_default()
    } else {
        source.extractor.clone()
    };
    let declared = match parse_declared_requests(&script) {
        Ok(declared) => declared,
        Err(error) => {
            return vec![RequestPreview {
                name: String::new(),
                method: String::new(),
                url: String::new(),
                headers: BTreeMap::new(),
                body: String::new(),
                error,
            }]
        }
    };
    let requests: Vec<DeclaredRequest> = if declared.is_empty() {
        let spec = adapters::resolve_request(source);
        if spec.url.trim().is_empty() {
            return Vec::new();
        }
        vec![DeclaredRequest {
            name: String::new(),
            method: spec.method,
            url: spec.url,
            headers: spec.headers,
            auth_header: spec.auth_header,
            body: spec.body,
            timeout_sec: spec.timeout_sec,
        }]
    } else {
        declared
    };
    requests
        .into_iter()
        .map(|request| {
            // 与 fetch_one 同一套校验：预览要能提前暴露「凭据写进了 URL」这种错
            let mut error = String::new();
            for placeholder in ["{{apiKey}}", "{{token}}"] {
                if request.url.contains(placeholder) {
                    error = format!("查询地址里不能放 {placeholder}：凭据会随 URL 出现在错误信息与日志中，请改用请求头");
                }
            }
            let mut headers = BTreeMap::new();
            for (name, value) in &request.headers {
                headers.insert(name.clone(), render_template(value, source, credential, login_vars));
            }
            // 与 fetch_one 一致：显式写了 Authorization 就不另注入
            let explicit_auth = headers
                .keys()
                .any(|name| name.eq_ignore_ascii_case("authorization"));
            if !explicit_auth && !credential.is_empty() {
                match request.auth_header.as_str() {
                    "bearer" => {
                        headers.insert("Authorization".into(), format!("Bearer {credential}"));
                    }
                    "raw" => {
                        headers.insert("Authorization".into(), credential.to_string());
                    }
                    _ => {}
                }
            }
            RequestPreview {
                name: request.name.trim().to_string(),
                method: if request.method.trim().is_empty() {
                    "GET".to_string()
                } else {
                    request.method.trim().to_ascii_uppercase()
                },
                url: render_url_template(&request.url, source),
                headers,
                body: render_template(&request.body, source, credential, login_vars),
                error,
            }
        })
        .collect()
}

/// 凭据取值：登录器会话优先，其次三条老通道（登录抓取 token / provider Key / 自定义）。
///
/// 登录器会话由 [`auth_flow::ensure_session`] 异步取得，所以本函数是 async 的——
/// 调用方在 `query_traced_inner` 里 await 一次，之后整条查询链路都用这一个值。
async fn resolve_credential(source: &QuotaSource, app: Option<&tauri::AppHandle>) -> String {
    // 登录器：账号密码换会话。失败时给空串，由下游报「登录态失效」类错误
    // （不在这里 escalate：凭据取不到与查询失败是两件事，混在一起会让
    //  「密码错了」与「网络不通」共用一句文案）
    if !source.auth_flow.trim().is_empty() {
        return auth_flow_session(source, app, false)
            .await
            .unwrap_or_default();
    }
    if source.credential == "accountToken" {
        // 登录抓取的官网 token：按**账号档案**从应用私有目录取
        // （同一家第二个账号各有各的档案，不能都读同一个键）
        return app
            .and_then(|handle| {
                crate::auth_capture::read_captured_token(handle, &account_profile_of(source))
            })
            .unwrap_or_default();
    }
    // "both"（StepFun 专用）：控制台登录态由适配器自己按档案读，
    // 这里仍返回 API Key，余额查询才能用
    if source.uses_provider_key() {
        crate::models::provider_credential(&source.provider_id)
            .map(|(_, key)| key)
            .unwrap_or_default()
    } else {
        source.custom_credential.trim().to_string()
    }
}

/// 取登录器会话，并把它注入用的**完整形态**返回（`Cookie` 值或 Bearer token）。
///
/// 查询脚本里写 `{{token}}` 时拿到的是这个值，所以 `session_inject` 决定它的形状：
/// `Cookie` → `session=xxx`，`Bearer` → 裸 token，`Header` → 裸值（头名由脚本写）。
///
/// `force` = 无视过期强制重登（查询返 401 后的兜底路径）。
async fn auth_flow_session(
    source: &QuotaSource,
    _app: Option<&tauri::AppHandle>,
    force: bool,
) -> Result<String, String> {
    use auth_flow::{SessionInject, SessionSource};
    let preset = source.auth_flow.trim();
    let flow = auth_presets::flow(preset).ok_or_else(|| format!("未知登录器预设：{preset}"))?;
    if source.account_username.trim().is_empty() || source.account_password.trim().is_empty() {
        return Err("未填写账号或密码".into());
    }
    let profile = account_profile_of(source);
    let session = auth_flow::ensure_session(
        &flow,
        &profile,
        source.account_username.trim(),
        source.account_password.trim(),
        &source.base_url,
        force,
    )
    .await?;
    // 注入形态由预设决定，与登录器强绑定（New API 要 Cookie、Bearer 站点要 token）
    let value = match (flow.session_source, flow.session_inject) {
        (SessionSource::SetCookie, SessionInject::Cookie) => {
            format!("{}={}", flow.inject_name.trim(), session.value)
        }
        (SessionSource::SetCookie, SessionInject::Header) => session.value.clone(),
        (SessionSource::BodyPath, SessionInject::Bearer) => session.value.clone(),
        (SessionSource::BodyPath, SessionInject::Header) => session.value.clone(),
        _ => session.value.clone(),
    };
    Ok(value)
}

/// 登录器带出来的额外变量（如 `userId`）并入模板变量表。
///
/// 与 `extra_vars` 分开：这里是**登录时算出来**的，用户改不了也不该改
/// （New API 的 `New-Api-User` 填错就是 401）。
fn auth_flow_extra_vars(source: &QuotaSource) -> BTreeMap<String, String> {
    if source.auth_flow.trim().is_empty() {
        return BTreeMap::new();
    }
    auth_flow::load_session(&account_profile_of(source))
        .map(|session| session.extra_vars)
        .unwrap_or_default()
}

/// 按查询模板给出默认端点根地址（源里 `baseUrl` 为空时用）。
///
/// 与适配器 `query_zhipu` / `query_minimax` 里的 `default_root` 同一张表，
/// 供失败快照补 `base_url`——前端按域名识别供应商（重置券/积分区块、
/// 「去登录」入口都挂在这上面），空域名等于整块功能消失。
fn default_base_url(source: &QuotaSource) -> &'static str {
    match source.preset.as_str() {
        adapters::PRESET_ZHIPU => {
            if source.international {
                "https://api.z.ai"
            } else {
                "https://bigmodel.cn"
            }
        }
        adapters::PRESET_MINIMAX => {
            if source.international {
                "https://api.minimax.io"
            } else {
                "https://api.minimaxi.com"
            }
        }
        adapters::PRESET_STEP => "https://api.stepfun.com",
        adapters::PRESET_STEP_INTL => "https://api.stepfun.ai",
        _ => "",
    }
}

/* ---------- 配置存储（应用私有目录，不过 webview） ---------- */

const SOURCES_FILE: &str = "quota-sources.json";
/// 旧版单供应商 Key 文件：迁移后删除
const LEGACY_ZHIPU_KEY_FILE: &str = "zhipu-quota-key.json";

fn config_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|error| format!("获取应用配置目录失败：{error}"))
}

fn sources_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(config_dir(app)?.join(SOURCES_FILE))
}

/// 读取全部配额源；首次运行时把旧版智谱 Key 迁成一条内置适配器配置。
#[tauri::command]
pub async fn quota_sources_get(app: tauri::AppHandle) -> Result<Vec<QuotaSource>, String> {
    tauri::async_runtime::spawn_blocking(move || load_sources(&app))
        .await
        .map_err(|error| format!("读取配额配置任务异常：{error}"))?
}

fn load_sources(app: &tauri::AppHandle) -> Result<Vec<QuotaSource>, String> {
    let path = sources_path(app)?;
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("读取配额配置失败：{error}")),
    };
    let mut sources: Vec<QuotaSource> = if text.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(&text).map_err(|error| format!("解析配额配置失败：{error}"))?
    };
    if sources.is_empty() && migrate_legacy_zhipu_key(app) {
        sources.push(legacy_zhipu_source());
    }
    // StepFun 国内 / 国际拆成两个 preset：老配置用 `international` 开关表达站点，
    // 读入时改写成对应 preset（幂等，落盘一次后不再触发）。
    // 漏了这一步，存量国际站用户升级后会掉回国内模板、查不到数据。
    if migrate_step_presets(&mut sources) {
        save_sources(app, &sources)?;
    }
    // 「账号密码登录」曾拆成独立预设（newapi-account），后合并回
    // newapi-balance + 凭据区 authFlow：读入时改写（幂等，落盘一次后不再触发）。
    // 不迁的话用户那条源会显示成已下架的模板，且 UI 上没有入口改回去。
    if migrate_newapi_account_preset(&mut sources) {
        save_sources(app, &sources)?;
    }
    // 分配账号档案（存量配置没有这个字段）：算完**立刻落盘**，
    // 让「哪个供应商用哪把会话」成为稳定事实——否则用户改一次配置
    // （设置页保存会把源挪到列表末尾）就可能让存量登录态易主。
    if assign_account_profiles(&mut sources) {
        save_sources(app, &sources)?;
    }
    // 老「字段映射」配置迁成提取脚本：迁完**立刻落盘**，之后 `request`
    // 只是遗留字段（保留是为了用户能看到自己原来配的是什么）。
    //
    // 只在 extractor 为空时迁：用户已经改过脚本就不动他的。
    if migrate_legacy_scripts(&mut sources) {
        save_sources(app, &sources)?;
    }
    // 敏感字段（DPAPI）：解密读入 + 明文密码转密文迁移。
    // 解密失败的（换机器/重装后 master key 不在）置空待重填——留着密文
    // 会让每次启动都报一遍同样的警告，且用户无从下手。
    if decrypt_source_passwords(&mut sources) {
        save_sources(app, &sources)?;
    }
    Ok(sources)
}

/// StepFun 老配置（`preset: "step-plan"` + `international` 开关）→ 新 preset。
///
/// 返回是否有源被改写（调用方据此决定要不要落盘）。
///
/// 幂等：`step-plan-intl` 不在匹配条件里，迁过一次再读不会再次改写。
/// `international` 字段**保留原值**：它现在是 preset 的派生缓存（`query` 会按
/// preset 覆写），但删字段会让老配置文件读不进来（serde 默认忽略未知字段，
/// 删的是 Rust 侧定义，读老文件仍安全；留着则是为了设置页旧代码不断）。
fn migrate_step_presets(sources: &mut [QuotaSource]) -> bool {
    let mut changed = false;
    for source in sources.iter_mut() {
        if source.preset == adapters::PRESET_STEP && source.international {
            source.preset = adapters::PRESET_STEP_INTL.to_string();
            changed = true;
        }
    }
    changed
}

/// 敏感字段（DPAPI）读入迁移：解密 `accountPassword`，失败的置空。
///
/// 返回 true = 需要落盘，两种情况：
/// 1. 解密失败置空了密码（磁盘上留旧密文只会让下次启动再报一遍警告）；
/// 2. 磁盘上还是**明文**密码（加密功能上线前的旧配置）——本函数只标记，
///    加密由 `save_sources` 落盘时统一做，这里不改值，避免「明文改明文」
///    的假迁移。
///
/// 用户名不加密：它不是秘密（登录页上明文显示），加密只增加排障成本。
fn decrypt_source_passwords(sources: &mut [QuotaSource]) -> bool {
    let mut needs_save = false;
    for source in sources.iter_mut() {
        if source.account_password.is_empty() {
            continue;
        }
        if crate::secret_store::is_protected(&source.account_password) {
            match crate::secret_store::unprotect(&source.account_password) {
                Ok(plain) => source.account_password = plain,
                Err(error) => {
                    log::warn!(
                        "配额源 {} 的密码解密失败，已置空待重填：{error}",
                        source.provider_id
                    );
                    source.account_password = String::new();
                    needs_save = true;
                }
            }
        } else if crate::secret_store::supports_encryption() {
            // 明文（旧配置）：读入直通，标记落盘——save 侧会把它转成密文形态。
            // 不支持加密的平台（非 Windows）不标记：明文转明文，
            // 每次启动都白写一遍盘还会刷新 mtime。
            needs_save = true;
        }
    }
    needs_save
}

/// `newapi-account`（已废弃的独立预设）→ `newapi-balance` + `authFlow`。
/// 返回是否有源被改写（调用方据此决定要不要落盘）。
///
/// 幂等：`newapi-balance` 不在匹配条件里，迁过一次再读不会再次改写。
/// `authFlow` 只在为空时补 `newapi-encrypted`——用户若手改过别的登录器预设，尊重原值。
/// `extractor` 与已发布版本的默认脚本逐字相同时一并清空：那是我们生成的
/// 写死 USD 系数版，不清的话迁移后余额继续按美元显示，新默认（自适应
/// quota_per_unit）永远接管不了；用户手改过的脚本不动。
fn migrate_newapi_account_preset(sources: &mut [QuotaSource]) -> bool {
    let legacy_default = scripts::legacy_newapi_default_script();
    let mut changed = false;
    for source in sources.iter_mut() {
        if source.preset != adapters::PRESET_NEWAPI_ACCOUNT {
            continue;
        }
        source.preset = adapters::PRESET_NEWAPI.into();
        if source.auth_flow.trim().is_empty() {
            source.auth_flow = crate::quota::auth_presets::NEWAPI_ENCRYPTED.into();
        }
        if source.extractor.trim() == legacy_default.trim() {
            source.extractor = String::new();
        }
        changed = true;
    }
    changed
}

/// 老 `request`（字段映射）→ `extractor`（提取脚本）。
/// 返回是否有源被改写（调用方据此决定要不要落盘）。
fn migrate_legacy_scripts(sources: &mut [QuotaSource]) -> bool {
    let mut changed = false;
    for source in sources.iter_mut() {
        if !source.extractor.trim().is_empty() {
            continue;
        }
        if let Some(script) = scripts::migrate_request_to_script(&source.request) {
            source.extractor = script;
            changed = true;
        }
    }
    changed
}

/// 旧版 `zhipu-quota-key.json` 还在就搬进新配置，搬完删原文件。
/// 搬完即删：留着等于给同一份凭据多留一个明文副本。
fn migrate_legacy_zhipu_key(app: &tauri::AppHandle) -> bool {
    let Ok(legacy) = config_dir(app).map(|dir| dir.join(LEGACY_ZHIPU_KEY_FILE)) else {
        return false;
    };
    let Ok(text) = std::fs::read_to_string(&legacy) else {
        return false;
    };
    let key = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| value.get("key").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();
    let _ = std::fs::remove_file(&legacy);
    !key.trim().is_empty()
}

fn legacy_zhipu_source() -> QuotaSource {
    QuotaSource {
        provider_id: "zhipu".into(),
        provider_name: "智谱 GLM".into(),
        enabled: true,
        preset: adapters::PRESET_ZHIPU.into(),
        international: false,
        credential: "custom".into(),
        custom_credential: String::new(),
        auth_flow: String::new(),
        account_username: String::new(),
        account_password: String::new(),
        account_profile: "zcode".into(),
        base_url: String::new(),
        extractor: String::new(),
        request: HttpRequestSpec::default(),
        extra_vars: BTreeMap::new(),
    }
}

/// 配额源的地址校验。
///
/// 用户自填的第三方网关是**允许**的（这是功能本身），所以不限制主机；
/// 但协议必须收敛到 http/https：`file:` / `javascript:` 之类交给 HTTP 客户端
/// 没有意义，只会变成一条看不懂的失败。
fn validate_source(source: &QuotaSource) -> Result<(), String> {
    let base = source.base_url.trim();
    if base.is_empty() {
        return Ok(());
    }
    let parsed = reqwest::Url::parse(base)
        .map_err(|error| format!("「{}」的查询地址不是合法 URL：{error}", source.provider_id))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!(
            "「{}」的查询地址只支持 http/https，实际是 {}",
            source.provider_id,
            parsed.scheme()
        ));
    }
    Ok(())
}

fn save_sources(app: &tauri::AppHandle, sources: &[QuotaSource]) -> Result<(), String> {
    for source in sources {
        validate_source(source)?;
    }
    // 落盘前补齐账号档案：新加的源还没有档案绑定，
    // 而档案决定它读哪把会话（不补就是 provider id 与内置档案两种语义混用）。
    let mut sources = sources.to_vec();
    // 敏感字段（DPAPI）加密落盘：内存态是明文（load 侧已解密），写盘前
    // 统一转密文。protect 幂等（已是密文形态的原样通过），读-改-写路径
    // 反复调用不会二次加密。
    for source in &mut sources {
        source.account_password = crate::secret_store::protect(&source.account_password);
    }
    assign_account_profiles(&mut sources);
    let path = sources_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
    }
    let text = serde_json::to_string_pretty(&sources)
        .map_err(|error| format!("序列化配额配置失败：{error}"))?;
    // 配额源含供应商 API Key：落盘后收紧权限（见 atomic_write_credential 的说明）
    crate::file_storage::atomic_write_credential(&path, text.as_bytes())
}

/// 整体覆盖配额源列表（设置页保存）
#[tauri::command]
pub async fn quota_sources_set(
    app: tauri::AppHandle,
    sources: Vec<QuotaSource>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_sources(&app, &sources))
        .await
        .map_err(|error| format!("写入配额配置任务异常：{error}"))?
}

use crate::command_error::CommandError;

/// 设置页「试查询」：拿草稿直接查一次，不落盘。
///
/// `include_trace` 为真时连原始响应与脚本日志一起返回（设置页要展示它们）；
/// 其它调用方传假，省掉那份可能几十 KB 的载荷。
#[tauri::command]
pub async fn quota_query_test(
    app: tauri::AppHandle,
    source: QuotaSource,
    include_trace: Option<bool>,
) -> Result<QuotaQueryTrace, CommandError> {
    if source.provider_id.trim().is_empty() {
        return Err(CommandError::new("QUOTA_CONFIG_MISSING", "缺少供应商"));
    }
    let mut trace = query_traced(&source, Some(&app)).await.map_err(CommandError::quota)?;
    if include_trace != Some(true) {
        // 原始响应与请求头里有凭据与账号标识：不需要时一律不送出进程
        trace.response = Value::Null;
        trace.requests.clear();
    }
    Ok(trace)
}

/// 设置页「变量」弹窗：这条源全部可用占位符的**实际取值**，以及渲染后的请求。
///
/// 返回的是明文凭据（API Key / 登录 token / 自定义凭据）：这是「变量」弹窗
/// 的整个目的——让用户能核对配没配对。因此这条命令在远程端分级里是 deny，
/// 只能在桌面端本地调用。
#[tauri::command]
pub async fn quota_script_vars(
    app: tauri::AppHandle,
    preset: String,
    source: QuotaSource,
) -> Result<QuotaScriptVars, String> {
    let credential = resolve_credential(&source, Some(&app)).await;
    let mut vars = vec![
        ScriptVar {
            name: "baseUrl".into(),
            value: effective_base_url(&source),
            origin: "builtin".into(),
            secret: false,
            note: String::new(),
        },
        ScriptVar {
            name: "providerId".into(),
            value: source.provider_id.trim().to_string(),
            origin: "builtin".into(),
            secret: false,
            note: String::new(),
        },
    ];
    // 凭据没取到时要说明原因，否则用户只看到一个空值，不知道是没配还是没登录
    let credential_note = if credential.trim().is_empty() {
        if !source.auth_flow.trim().is_empty() {
            "登录器未能取得会话：检查账号密码是否填写正确、Base URL 是否可达".to_string()
        } else {
            match source.credential.as_str() {
                "accountToken" => "尚未捕获登录 token：点「登录 token」旁的抓取按钮登录一次",
                "custom" => "自定义凭据还是空的",
                _ => "该供应商在模型配置里没有 API Key",
            }
            .to_string()
        }
    } else {
        String::new()
    };
    for name in ["apiKey", "token"] {
        vars.push(ScriptVar {
            name: name.into(),
            value: credential.clone(),
            origin: "credential".into(),
            secret: true,
            note: credential_note.clone(),
        });
    }
    // 登录器算出来的变量（如 New API 的 userId）单独一组：用户改不了也不该改，
    // 与 extraVars 分开才能在弹窗里说明「这是登录时自动提取的」
    for (name, value) in auth_flow_extra_vars(&source) {
        vars.push(ScriptVar {
            name,
            value,
            origin: "login".into(),
            secret: false,
            note: "登录时自动提取".into(),
        });
    }
    for (name, value) in &source.extra_vars {
        vars.push(ScriptVar {
            name: name.clone(),
            value: value.clone(),
            origin: "extra".into(),
            secret: false,
            note: if value.trim().is_empty() {
                "值为空"
            } else {
                ""
            }
            .to_string(),
        });
    }
    // `preset` 参数只用于让前端能按模板提示：脚本与请求预览都从 `source` 推导，
    // 与真正查询走同一条路径，避免「弹窗说一套、查询发另一套」
    let _ = preset;
    Ok(QuotaScriptVars {
        vars,
        requests: preview_requests(&source, &credential, &auth_flow_extra_vars(&source)),
        custom_script: !source.extractor.trim().is_empty(),
    })
}

/// 该源的生效 Base URL：配置里填了就认它，否则按 preset 取默认站点。
fn effective_base_url(source: &QuotaSource) -> String {
    let configured = source.base_url.trim().trim_end_matches('/');
    if !configured.is_empty() {
        return configured.to_string();
    }
    default_base_url(source).to_string()
}

/// 设置页提取脚本编辑器：拿该 preset 的默认脚本。
///
/// 前端不存副本（见 `commands.ts` 里 `quotaDefaultScript` 的说明），
/// 所以每次打开对话框都要问一次；`source` 只用来决定脚本内容里的
/// 站点差异（国内 / 国际），不影响 HTTP 层。
#[tauri::command]
pub async fn quota_default_script(preset: String, source: QuotaSource) -> Result<String, String> {
    Ok(scripts::default_script(&preset, &source).unwrap_or_default())
}

/// 一条线该用哪个登录档案（前端「去登录」据此派生捕获档案）。
///
/// 返回两个值：
/// - `template`：登录页模板档案 id（同一家第二个账号复用它的字段名与登录页）；
/// - `profile`：这条源实际绑定的账号档案（取凭据用）。
///
/// 前端不自己算这两者：档案规则在 Rust 侧只有一份实现，两边各算一套
/// 必然漂移（前端按 A 登录、Rust 按 B 取数，登录成功却仍说未登录）。
#[tauri::command]
pub async fn quota_login_profile(
    app: tauri::AppHandle,
    preset: String,
    provider_id: String,
    account_profile: Option<String>,
) -> Result<QuotaLoginProfile, String> {
    let explicit = account_profile.unwrap_or_default();
    let source = QuotaSource {
        provider_id,
        preset,
        account_profile: explicit.clone(),
        ..Default::default()
    };
    // 未显式指定档案时**先查配额配置里该供应商已绑定的那条**：同一家的第二个
    // 账号（如 zhipu-wu）在配置里绑的是自己的 providerId，按单源规则会回落到
    // 内置的 `zcode` —— 两个账号共用一把会话，表现就是「登录了却看到别人的额度」。
    // 配置里没有该源时才走单源规则：这样智谱新供应商仍会落到存量的 `zcode` 档案。
    let bound = match sources_path(&app) {
        Ok(path) => bound_profile_at(&path, &source.provider_id),
        Err(_) => None,
    };
    let profile = login_profile_of(&source, bound);
    Ok(QuotaLoginProfile {
        profile,
        template: capture_template_profile(&source.preset)
            .unwrap_or_default()
            .to_string(),
    })
}

/// 登录档案信息（前端据此派生捕获档案并调取数命令）。
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct QuotaLoginProfile {
    /// 这条源绑定的账号档案 id（取凭据用）
    pub profile: String,
    /// 登录页模板档案 id（派生捕获档案用；空串 = 该线没有登录档案）
    pub template: String,
}

/// 手动刷新全部启用的配额源（悬浮面板刷新按钮）。
/// 不依赖主窗口 webview：Rust 直接查询并走与前端广播同一条链
/// （托盘 + `quota://updated`），面板 / 悬浮球 / 托盘即时更新。
#[tauri::command]
pub async fn quota_refresh_all(app: tauri::AppHandle) -> Result<(), CommandError> {
    let load_app = app.clone();
    let sources = tauri::async_runtime::spawn_blocking(move || load_sources(&load_app))
        .await
        .map_err(|error| CommandError::quota(format!("读取配额配置任务异常：{error}")))?
        .map_err(|error| CommandError::quota(format!("读取配额配置失败：{error}")))?;
    let enabled: Vec<QuotaSource> = sources
        .into_iter()
        .filter(|source| source.enabled)
        .collect();
    if enabled.is_empty() {
        return Ok(());
    }
    let mut snapshots: Vec<QuotaSnapshot> = Vec::with_capacity(enabled.len());
    for source in &enabled {
        // 单源失败不拦其余源（手动刷新要的是「尽量新」），但**失败源仍进载荷**：
        // 丢弃它会让界面既没有这家、也没有失败原因，用户只能看到「配了没反应」。
        match query(source, Some(&app)).await {
            Ok(snapshot) => snapshots.push(snapshot),
            Err(error) => {
                log::warn!("配额查询失败 {}：{error}", source.provider_id);
                let mut failed = QuotaSnapshot::new(
                    &source.provider_id,
                    if source.provider_name.trim().is_empty() {
                        &source.provider_id
                    } else {
                        &source.provider_name
                    },
                );
                // 失败快照也要能识别供应商：面板按 baseUrl 域名决定重置券/积分区块
                // 与「去登录」入口，源里 baseUrl 为空时按 preset 补默认端点，
                // 否则用户看到配额报错却没有登录入口（与前端 store 同一张表）
                failed.base_url = if source.base_url.trim().is_empty() {
                    default_base_url(source).to_string()
                } else {
                    source.base_url.trim().trim_end_matches('/').to_string()
                };
                failed.error = error;
                failed.account_profile = account_profile_of(source);
                failed.capture_template = capture_template_profile(&source.preset)
                    .unwrap_or_default()
                    .to_string();
                snapshots.push(failed);
            }
        }
    }
    // primary 沿用上次广播值（它来自主窗口的默认模型选择，Rust 不掌握）
    let last = crate::tray::last_quota();
    let primary = last.as_ref().and_then(|payload| {
        payload
            .get("primary")
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    // 展示口径同样沿用上次广播：缺了它 DisplayMode 会兜底成「已用」，
    // 于是用户选了「剩余量」却在这条刷新路径上被悄悄翻回去（托盘文案与颜色都跟着变）。
    let display_mode = last
        .as_ref()
        .and_then(|payload| payload.get("displayMode").cloned())
        .unwrap_or_else(|| Value::String("used".to_string()));
    let payload = serde_json::json!({
        "primary": primary,
        "snapshots": snapshots,
        "displayMode": display_mode,
    });
    crate::tray::refresh_tray(&app, &payload);
    let _ = app.emit("quota://updated", payload);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn metric_spec(key: &str, remaining_paths: &[&str], used_percent_paths: &[&str]) -> MetricSpec {
        let to_spec = |paths: &[&str]| PathSpec {
            paths: paths.iter().map(|p| p.to_string()).collect(),
            scale: None,
        };
        MetricSpec {
            key: key.to_string(),
            remaining: to_spec(remaining_paths),
            used_percent: to_spec(used_percent_paths),
            ..Default::default()
        }
    }

    /* ---------- 敏感字段（DPAPI）读入迁移 ---------- */

    /// 明文密码（旧配置）读入：值不动，但要标记落盘（save 侧转密文）。
    /// Windows 上才标记——不支持加密的平台明文转明文是白写盘。
    #[test]
    fn plain_password_flags_a_save_to_migrate() {
        let mut sources = vec![QuotaSource {
            account_password: "plain-secret".into(),
            ..Default::default()
        }];
        let needs_save = decrypt_source_passwords(&mut sources);
        assert_eq!(
            needs_save,
            crate::secret_store::supports_encryption(),
            "明文密码在支持加密的平台上必须触发落盘迁移"
        );
        assert_eq!(sources[0].account_password, "plain-secret", "读入不改变值");
    }

    /// 废弃预设迁移：newapi-account → newapi-balance + authFlow；幂等；尊重已填的 authFlow。
    #[test]
    fn deprecated_newapi_account_preset_merges_into_balance() {
        let mut sources = vec![QuotaSource {
            preset: adapters::PRESET_NEWAPI_ACCOUNT.into(),
            ..Default::default()
        }];
        assert!(
            migrate_newapi_account_preset(&mut sources),
            "废弃预设应被改写"
        );
        assert_eq!(sources[0].preset, adapters::PRESET_NEWAPI);
        assert_eq!(
            sources[0].auth_flow,
            crate::quota::auth_presets::NEWAPI_ENCRYPTED
        );
        assert!(
            !migrate_newapi_account_preset(&mut sources),
            "迁过一次不再改写"
        );
        // 用户手填过别的登录器预设时不覆盖
        let mut manual = vec![QuotaSource {
            preset: adapters::PRESET_NEWAPI_ACCOUNT.into(),
            auth_flow: "account-password-bearer".into(),
            ..Default::default()
        }];
        assert!(migrate_newapi_account_preset(&mut manual));
        assert_eq!(manual[0].auth_flow, "account-password-bearer");
        // 普通配置不动
        let mut plain = vec![QuotaSource {
            preset: adapters::PRESET_NEWAPI.into(),
            ..Default::default()
        }];
        assert!(!migrate_newapi_account_preset(&mut plain));
        // 存量默认脚本（写死 USD）要被清掉让新默认接管；手改过的保留
        let mut with_default = vec![QuotaSource {
            preset: adapters::PRESET_NEWAPI_ACCOUNT.into(),
            extractor: scripts::legacy_newapi_default_script(),
            ..Default::default()
        }];
        assert!(migrate_newapi_account_preset(&mut with_default));
        assert_eq!(
            with_default[0].extractor, "",
            "旧默认脚本应被清空，让自适应版接管"
        );
        let mut hand_edited = vec![QuotaSource {
            preset: adapters::PRESET_NEWAPI_ACCOUNT.into(),
            extractor: "// 手改\nfunction extract(r){return{metrics:[]}}".into(),
            ..Default::default()
        }];
        assert!(migrate_newapi_account_preset(&mut hand_edited));
        assert!(hand_edited[0].extractor.contains("手改"), "用户脚本不动");
    }

    /// 密文密码读入：解密回明文，不再标记落盘（磁盘形态已正确）。
    #[test]
    fn protected_password_decrypts_without_extra_save() {
        let stored = crate::secret_store::protect("plain-secret");
        if crate::secret_store::supports_encryption() {
            let mut sources = vec![QuotaSource {
                account_password: stored,
                ..Default::default()
            }];
            assert!(
                !decrypt_source_passwords(&mut sources),
                "密文不该再触发落盘"
            );
            assert_eq!(sources[0].account_password, "plain-secret");
        }
    }

    /// 空 / 无密码的源零开销：不标记、不动值。
    #[test]
    fn absent_password_is_a_no_op() {
        let mut sources = vec![QuotaSource::default()];
        assert!(!decrypt_source_passwords(&mut sources));
        assert_eq!(sources[0].account_password, "");
    }

    #[test]
    fn source_defaults_disable_itself() {
        // serde default 出来的空配置必须是「关的」：读取侧拿不到字段时不能默认开查询
        let source: QuotaSource = serde_json::from_str("{}").unwrap();
        assert!(!source.enabled);
        assert_eq!(source.preset, "");
        assert!(source.uses_provider_key());
    }

    #[test]
    fn credential_source_switches_on_custom_only() {
        let mut source = QuotaSource {
            credential: "custom".into(),
            ..Default::default()
        };
        assert!(!source.uses_provider_key());
        source.credential = "providerKey".into();
        assert!(source.uses_provider_key());
    }

    /// 旧配置文件里带 `refreshMinutes`（该字段已删，间隔改全局统一 30 秒）必须仍能解析：
    /// 用户的 quota-sources.json 是长期资产，删字段不能让老文件整个读不出来
    /// （前端解析失败会静默成空列表 = 所有源凭空消失）。serde 默认忽略未知字段，这里锁住。
    #[test]
    fn source_round_trips_through_the_persisted_file_shape() {
        let json = r#"[{
          "providerId": "relay", "providerName": "中转站", "enabled": true,
          "preset": "generic-http", "credential": "custom", "customCredential": "K",
          "baseUrl": "https://relay.example.com", "refreshMinutes": 15,
          "extraVars": { "userId": "42" },
          "request": {
            "method": "GET", "url": "{{baseUrl}}/api/user/self", "authHeader": "bearer",
            "headers": { "New-Api-User": "{{userId}}" }, "timeoutSec": 10,
            "metrics": [{ "key": "balance", "kind": "amount", "window": "none", "unit": "USD",
              "remaining": { "paths": ["data.quota"], "scale": 0.000002 } }]
          }
        }]"#;
        let parsed: Vec<QuotaSource> = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(
            parsed[0].extra_vars.get("userId").map(String::as_str),
            Some("42")
        );
        assert_eq!(parsed[0].request.metrics[0].remaining.scale, Some(0.000002));
        // 写回磁盘的形状必须还能读回来（配置是长期资产，不能只在内存里活一轮）
        let back: Vec<QuotaSource> =
            serde_json::from_str(&serde_json::to_string(&parsed).unwrap()).unwrap();
        assert_eq!(back[0].provider_id, "relay");
        assert_eq!(
            back[0]
                .request
                .headers
                .get("New-Api-User")
                .map(String::as_str),
            Some("{{userId}}")
        );
    }

    /// 外部落盘的真实配置全字段形状（含 null scale / 空 headers 的显式写法）：
    /// 手工编辑或脚本写入的文件若解析失败会被前端静默成空列表，这里锁住解析口径。
    #[test]
    fn deserializes_fully_explicit_external_file_shape() {
        let json = r#"[{
          "providerId": "zhipu-coding-plan", "providerName": "zhipu-coding-plan",
          "enabled": true, "preset": "zhipu-coding-plan", "international": false,
          "credential": "providerKey", "customCredential": "", "baseUrl": "",
          "request": { "method": "GET", "url": "", "headers": {}, "authHeader": "bearer",
            "body": "", "timeoutSec": 15, "planName": [], "accountLabel": [], "metrics": [] },
          "extraVars": {}, "refreshMinutes": 10
        }, {
          "providerId": "openRouter", "providerName": "openRouter",
          "enabled": true, "preset": "generic-http", "international": false,
          "credential": "providerKey", "customCredential": "",
          "baseUrl": "https://openrouter.ai/api/v1",
          "request": { "method": "GET", "url": "{{baseUrl}}/credits", "headers": {},
            "authHeader": "bearer", "body": "", "timeoutSec": 15, "planName": [], "accountLabel": [],
            "metrics": [{ "key": "balance", "kind": "amount", "window": "none", "label": "",
              "unit": "USD",
              "usedPercent": { "paths": [], "scale": null },
              "used": { "paths": ["data.total_usage"], "scale": null },
              "total": { "paths": ["data.total_credits"], "scale": null },
              "remaining": { "paths": [], "scale": null },
              "resetsAt": { "paths": [], "scale": null } }] },
          "extraVars": {}, "refreshMinutes": 10
        }]"#;
        let parsed: Vec<QuotaSource> = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.len(), 2);
        assert!(parsed.iter().all(|source| source.enabled));
        let openrouter = &parsed[1];
        assert_eq!(openrouter.request.url, "{{baseUrl}}/credits");
        assert_eq!(
            openrouter.request.metrics[0].used.paths,
            ["data.total_usage"]
        );
        assert_eq!(openrouter.request.metrics[0].remaining.scale, None);
    }

    #[test]
    fn template_renders_placeholders_and_trims_base_url() {
        let mut source = QuotaSource {
            base_url: "https://example.com/".into(),
            provider_id: "my-provider".into(),
            ..Default::default()
        };
        assert_eq!(
            render_template(
                "{{baseUrl}}/api/x?id={{providerId}}",
                &source,
                "K",
                &Default::default()
            ),
            "https://example.com/api/x?id=my-provider"
        );
        assert_eq!(
            render_template("Bearer {{apiKey}}", &source, "K", &Default::default()),
            "Bearer K"
        );
        source.extra_vars.insert("userId".into(), "42".into());
        assert_eq!(
            render_template("u={{userId}}", &source, "K", &Default::default()),
            "u=42"
        );
    }

    #[test]
    fn extract_metric_fills_defaults_for_under_specified_entries() {
        let root = serde_json::json!({ "a": { "pct": 42 }, "b": { "left": 3.5 } });
        let percent = extract_metric(&root, &metric_spec("", &[], &["a.pct"]), 7);
        assert_eq!(percent.key, "m7", "漏填 key 时按位置兜底，保证快照内唯一");
        assert_eq!(percent.kind, "percent", "只给 usedPercent 就该判成占比");
        assert_eq!(percent.window, "none");
        assert_eq!(percent.used_percent, Some(42.0));

        let balance = extract_metric(&root, &metric_spec("balance", &["b.left"], &[]), 0);
        assert_eq!(balance.kind, "amount", "没写 kind 的绝对量默认按金额");
        assert_eq!(balance.remaining, Some(3.5));
    }

    #[test]
    fn extract_metric_reads_reset_time_from_first_parsable_candidate() {
        let root = serde_json::json!({ "a": "nope", "b": 1_757_000_000_000i64 });
        let spec = MetricSpec {
            key: "k".into(),
            used: PathSpec {
                paths: vec!["a".into()],
                scale: None,
            },
            resets_at: PathSpec {
                paths: vec!["a".into(), "b".into()],
                scale: None,
            },
            ..Default::default()
        };
        let metric = extract_metric(&root, &spec, 0);
        assert_eq!(metric.resets_at, "2025-09-04T15:33:20.000Z");
    }

    /// 同一条线的**第二个**账号必须拿到自己的档案：
    /// 账号级资源（重置券 / 积分 / 订阅额度）共用一把会话就是看错账。
    #[test]
    fn second_account_of_the_same_line_gets_its_own_profile() {
        let mut sources = vec![
            QuotaSource {
                provider_id: "minimax".into(),
                preset: adapters::PRESET_MINIMAX.into(),
                ..Default::default()
            },
            QuotaSource {
                provider_id: "minimax-wu".into(),
                preset: adapters::PRESET_MINIMAX.into(),
                ..Default::default()
            },
        ];
        assign_account_profiles(&mut sources);
        assert_eq!(sources[0].account_profile, "minimax");
        assert_eq!(sources[1].account_profile, "minimax-wu");
    }

    /// 智谱 / 阶跃的内置档案（存量用户已登录的那把会话）只给**第一个**源：
    /// 第二个源另起档案，两个账号各看各的。
    #[test]
    fn builtin_profile_goes_to_the_first_source_only() {
        let mut sources = vec![
            QuotaSource {
                provider_id: "zhipu-coding-plan".into(),
                preset: adapters::PRESET_ZHIPU.into(),
                ..Default::default()
            },
            QuotaSource {
                provider_id: "zhipu-wu".into(),
                preset: adapters::PRESET_ZHIPU.into(),
                ..Default::default()
            },
        ];
        assign_account_profiles(&mut sources);
        assert_eq!(sources[0].account_profile, "zcode");
        assert_eq!(sources[1].account_profile, "zhipu-wu");
    }

    /// 档案绑定**落盘**、不再重算：设置页保存会把源挪到列表末尾，
    /// 若按顺序重算，存量用户已登录的那把会话会在改一次配置后易主。
    #[test]
    fn assigned_profile_is_sticky_across_reassignment() {
        let mut sources = vec![
            QuotaSource {
                provider_id: "zhipu-wu".into(),
                preset: adapters::PRESET_ZHIPU.into(),
                ..Default::default()
            },
            QuotaSource {
                provider_id: "zhipu-coding-plan".into(),
                preset: adapters::PRESET_ZHIPU.into(),
                ..Default::default()
            },
        ];
        assign_account_profiles(&mut sources);
        // 换顺序后重算：已分配的档案不许易主
        sources.reverse();
        assert!(
            !assign_account_profiles(&mut sources),
            "已分配的档案不该被重算改掉"
        );
        // 换顺序后两个档案各归各家：先拿到内置档案的那个保住它，另一个保住 provider id
        let zhipu_wu = sources
            .iter()
            .find(|s| s.provider_id == "zhipu-wu")
            .unwrap();
        assert_eq!(zhipu_wu.account_profile, "zcode");
        let zhipu_plan = sources
            .iter()
            .find(|s| s.provider_id == "zhipu-coding-plan")
            .unwrap();
        assert_eq!(zhipu_plan.account_profile, "zhipu-coding-plan");
    }

    /// 登录模板档案与取数档案**分开**：MiniMax 的取数档案是 provider id，
    /// 登录页模板仍是内置的 `minimax`（登录页一样，只有账号不同）。
    #[test]
    fn login_template_is_independent_from_the_credential_profile() {
        assert_eq!(
            capture_template_profile(adapters::PRESET_MINIMAX),
            Some("minimax")
        );
        let source = QuotaSource {
            provider_id: "minimax-wu".into(),
            preset: adapters::PRESET_MINIMAX.into(),
            ..Default::default()
        };
        assert_eq!(account_profile_of(&source), "minimax-wu");
    }

    /// 存量配置（两个智谱 + 两个 MiniMax + 一个阶跃，都没有 accountProfile 字段）
    /// 首次读入后，内置档案必须落在**用户原本登录的那个源**上，
    /// 其余各源另起档案——否则升级一次就有账号开始看别人的额度。
    #[test]
    fn legacy_config_keeps_existing_logins_on_their_own_sources() {
        let json = r#"[
          { "providerId": "zhipu-coding-plan", "providerName": "zhipu-coding-plan",
            "enabled": true, "preset": "zhipu-coding-plan", "credential": "providerKey" },
          { "providerId": "minimax", "providerName": "minimax",
            "enabled": true, "preset": "minimax-coding-plan", "credential": "providerKey" },
          { "providerId": "stepFun", "providerName": "stepFun",
            "enabled": true, "preset": "step-plan", "credential": "providerKey" },
          { "providerId": "minimax-wu", "providerName": "minimax-wu",
            "enabled": true, "preset": "minimax-coding-plan", "credential": "providerKey" },
          { "providerId": "zhipu-wu", "providerName": "zhipu-wu",
            "enabled": true, "preset": "zhipu-coding-plan", "credential": "providerKey" }
        ]"#;
        let mut sources: Vec<QuotaSource> = serde_json::from_str(json).unwrap();
        // 存量文件没有这个字段：解析出来必须是空串，交给分配逻辑兜底
        assert!(sources
            .iter()
            .all(|source| source.account_profile.is_empty()));
        assign_account_profiles(&mut sources);
        let profile_of = |id: &str| {
            sources
                .iter()
                .find(|source| source.provider_id == id)
                .unwrap()
                .account_profile
                .clone()
        };
        // 存量登录态挂在 zcode / minimax / stepfun 三个内置档案下：归第一个源
        assert_eq!(profile_of("zhipu-coding-plan"), "zcode");
        assert_eq!(profile_of("minimax"), "minimax");
        assert_eq!(profile_of("stepFun"), "stepfun");
        // 后加的第二个账号各起档案，不再共用会话
        assert_eq!(profile_of("minimax-wu"), "minimax-wu");
        assert_eq!(profile_of("zhipu-wu"), "zhipu-wu");

        // 落盘再读回来：分配结果必须是持久事实，不是内存里的临时值
        let round_trip: Vec<QuotaSource> =
            serde_json::from_str(&serde_json::to_string(&sources).unwrap()).unwrap();
        assert_eq!(
            round_trip
                .iter()
                .find(|source| source.provider_id == "zhipu-coding-plan")
                .unwrap()
                .account_profile,
            "zcode"
        );
        assert_eq!(
            round_trip
                .iter()
                .find(|source| source.provider_id == "zhipu-wu")
                .unwrap()
                .account_profile,
            "zhipu-wu"
        );
        // 再分配一次不该有任何变化（读配置每次都会调它）
        let mut again = round_trip;
        assert!(
            !assign_account_profiles(&mut again),
            "第二次读取不该改动已有档案"
        );
    }

    /// 现代配置（已有源绑了档案）里新加的源**一律用自己的 provider id**：
    /// 内置档案只属于存量那把会话，后加的第二家不会认领它。
    ///
    /// 回归现场：`zhipu-wu` 被分到 `zcode` 档案，模型页因此显示
    /// `zhipu-coding-plan` 的登录态（用户明明没登录这个账号）。
    #[test]
    fn new_source_in_a_modern_config_never_inherits_the_builtin_profile() {
        let mut sources = vec![
            QuotaSource {
                provider_id: "zhipu-coding-plan".into(),
                preset: adapters::PRESET_ZHIPU.into(),
                account_profile: "zcode".into(),
                ..Default::default()
            },
            // 新加的源：档案未分配
            QuotaSource {
                provider_id: "zhipu-wu".into(),
                preset: adapters::PRESET_ZHIPU.into(),
                ..Default::default()
            },
        ];
        assign_account_profiles(&mut sources);
        assert_eq!(sources[0].account_profile, "zcode", "已绑定的档案不许易主");
        assert_eq!(sources[1].account_profile, "zhipu-wu", "新源该用自己的 id");
    }

    /// 供应商 → 档案的解析：命中配额源则用它的绑定，未登记则回退 provider id。
    /// 这是模型页徽标与转发器取 JWT 的共同入口，两头必须一致。
    #[test]
    fn provider_profile_resolution_maps_registry_and_falls_back() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-profile-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("quota-sources.json");
        let json = r#"[
          { "providerId": "zhipu-coding-plan", "preset": "zhipu-coding-plan",
            "accountProfile": "zcode" },
          { "providerId": "zhipu-wu", "preset": "zhipu-coding-plan",
            "accountProfile": "zhipu-wu" },
          { "providerId": "minimax", "preset": "minimax-coding-plan",
            "accountProfile": "minimax-wu" }
        ]"#;
        std::fs::write(&path, json).unwrap();

        assert_eq!(resolve_profile_at(&path, "zhipu-coding-plan"), "zcode");
        assert_eq!(resolve_profile_at(&path, "zhipu-wu"), "zhipu-wu");
        // 绑定查询要能区分「配置里有这条源」与「没有」：前者即使绑到自己也要如实返回
        assert_eq!(
            bound_profile_at(&path, "zhipu-wu"),
            Some("zhipu-wu".to_string())
        );
        assert_eq!(bound_profile_at(&path, "openrouter"), None);
        // 显式绑到别的名字：解析结果必须听配置的，不按 id 猜
        assert_eq!(resolve_profile_at(&path, "minimax"), "minimax-wu");
        // 未登记 / 空 id：回退 id 本身，不误读任何存量会话
        assert_eq!(resolve_profile_at(&path, "openrouter"), "openrouter");
        assert_eq!(resolve_profile_at(&path, ""), "");
        // 文件不存在也不 panic：同样回退 id
        assert_eq!(resolve_profile_at(&dir.join("nope.json"), "x"), "x");

        // 缓存必须跟着文件走：改配置后立刻生效（转发器热路径每条请求都查一次）
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(
            &path,
            r#"[{ "providerId": "minimax", "preset": "minimax-coding-plan",
                  "accountProfile": "minimax-relogin" }]"#,
        )
        .unwrap();
        assert_eq!(resolve_profile_at(&path, "minimax"), "minimax-relogin");
        // 配置被改坏：不能拿旧缓存顶着，回退 id
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(&path, "{ not json").unwrap();
        assert_eq!(resolve_profile_at(&path, "minimax"), "minimax");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 登录档案选择：配置里存在的源一律用它的绑定，即使绑定值就是 provider id。
    ///
    /// 回归现场：修前把 `bound == providerId` 当「配置里没有该源」的哨兵，
    /// 第二个同线账号（zhipu-wu）因此回落到内置 `zcode`，两个账号共用一把会话。
    #[test]
    fn login_profile_prefers_the_bound_profile_over_the_single_source_rule() {
        let second = QuotaSource {
            provider_id: "zhipu-wu".into(),
            preset: adapters::PRESET_ZHIPU.into(),
            ..Default::default()
        };
        assert_eq!(
            login_profile_of(&second, Some("zhipu-wu".into())),
            "zhipu-wu",
            "绑到自己的第二个同线账号不得回落内置档案"
        );
        // 配置里没有这条源：仍走单源规则（智谱新供应商落到存量 zcode）
        assert_eq!(login_profile_of(&second, None), "zcode");
        // 显式指定优先
        let explicit = QuotaSource {
            account_profile: "custom".into(),
            ..second.clone()
        };
        assert_eq!(
            login_profile_of(&explicit, Some("zhipu-wu".into())),
            "custom"
        );
        // 配置里有源但档案为空（理论上分配时已填）：用自己的 provider id
        assert_eq!(login_profile_of(&second, Some(String::new())), "zhipu-wu");
    }

    /* ---------- 脚本顶部 @quota-requests 声明块 ---------- */

    /// 声明块解析：两行 JSON → 两个请求；块在第一个非 `//` 行结束。
    #[test]
    fn declared_requests_parse_two_lines_and_stop_at_code() {
        let script = r#"// 说明
// @quota-requests
// {"name":"balance","method":"GET","url":"{{baseUrl}}/a","timeoutSec":10}
// {"name":"usage","method":"POST","url":"{{baseUrl}}/b","timeoutSec":10}

function extract(response) { return { metrics: [] } }
"#;
        let requests = parse_declared_requests(script).expect("两块应能解析");
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].name, "balance");
        assert_eq!(requests[1].method, "POST");
        assert_eq!(requests[1].timeout_sec, 10);
    }

    /// 没有声明块 = 空清单（调用方据此回落单请求老路径）。
    #[test]
    fn declared_requests_absent_yields_empty() {
        assert!(
            parse_declared_requests("function extract(r) { return { metrics: [] } }")
                .unwrap()
                .is_empty()
        );
    }

    /// 坏 JSON 报第几行：声明块在脚本最顶部，不带行号用户得逐行对。
    #[test]
    fn declared_requests_bad_json_reports_line() {
        let script = "// @quota-requests\n// {not json}\n";
        let error = parse_declared_requests(script).expect_err("坏 JSON 必须报错");
        assert!(error.contains('2'), "要带行号：{error}");
        assert!(error.contains("JSON"), "{error}");
    }

    /// name 缺失 / 重复 / 撞保留键都要说清是哪个名字。
    #[test]
    fn declared_requests_reject_bad_names() {
        let missing = parse_declared_requests("// @quota-requests\n// {\"url\":\"/a\"}\n")
            .expect_err("缺 name");
        assert!(missing.contains("name"), "{missing}");

        let dup = parse_declared_requests(
            "// @quota-requests\n// {\"name\":\"a\",\"url\":\"/a\"}\n// {\"name\":\"a\",\"url\":\"/b\"}\n",
        )
        .expect_err("重名");
        assert!(dup.contains('3') && dup.contains("重复"), "{dup}");

        let reserved = parse_declared_requests(
            "// @quota-requests\n// {\"name\":\"$errors\",\"url\":\"/a\"}\n",
        )
        .expect_err("保留键");
        assert!(
            reserved.contains("$errors") && reserved.contains("保留"),
            "{reserved}"
        );

        let no_url = parse_declared_requests("// @quota-requests\n// {\"name\":\"a\"}\n")
            .expect_err("缺 url");
        assert!(no_url.contains("url"), "{no_url}");
    }

    /// `{{token}}` 与 `{{apiKey}}` 同值：登录态接口与 Key 接口写不同占位符，
    /// 但读的是同一份凭据（resolve_credential 已按模式取好）。
    #[test]
    fn token_placeholder_renders_same_credential() {
        let source = QuotaSource::default();
        let header = render_template(
            "Authorization: Bearer {{token}}",
            &source,
            "sk-secret",
            &Default::default(),
        );
        assert_eq!(header, "Authorization: Bearer sk-secret");
        let key = render_template(
            "X-Api-Key: {{apiKey}}",
            &source,
            "sk-secret",
            &Default::default(),
        );
        assert_eq!(key, "X-Api-Key: sk-secret");
    }

    /// 凭据（含 {{token}}）不许进 URL：错误信息与日志都会带完整 URL。
    #[tokio::test]
    async fn url_template_refuses_credentials() {
        let source = QuotaSource::default();
        for placeholder in ["{{apiKey}}", "{{token}}"] {
            let request = DeclaredRequest {
                name: "balance".into(),
                url: format!("https://x.test/api?key={placeholder}"),
                ..Default::default()
            };
            let error = fetch_one(&source, &request, "sk-secret", &Default::default())
                .await
                .expect_err("凭据进 URL 必须被拒");
            assert!(
                error.contains("接口「balance」"),
                "要带上是哪个接口：{error}"
            );
            assert!(error.contains(placeholder), "{error}");
        }
    }

    /// 空 URL / 坏方法都在发请求前被拒（省一次必然失败的连接）。
    #[tokio::test]
    async fn fetch_one_rejects_empty_url_and_bad_method() {
        let source = QuotaSource::default();
        let empty = DeclaredRequest {
            name: "balance".into(),
            url: "  ".into(),
            ..Default::default()
        };
        let error = fetch_one(&source, &empty, "k", &Default::default())
            .await
            .expect_err("空 URL");
        assert!(error.contains("未配置查询地址"), "{error}");

        let bad = DeclaredRequest {
            name: "usage".into(),
            url: "https://x.test/api".into(),
            method: "DELETE".into(),
            ..Default::default()
        };
        let error = fetch_one(&source, &bad, "k", &Default::default())
            .await
            .expect_err("坏方法");
        assert!(error.contains("DELETE"), "{error}");
    }

    /// `{{baseUrl}}` 尾斜杠要去掉：拼 `/api` 时留尾斜杠会出 `//api`。
    #[test]
    fn url_template_strips_trailing_slash_of_base_url() {
        let mut source = QuotaSource::default();
        source.base_url = "https://relay.example.com/".into();
        let rendered = render_url_template("{{baseUrl}}/api/user/self", &source);
        assert_eq!(rendered, "https://relay.example.com/api/user/self");
    }

    /* ---------- 多接口合并（真实 HTTP） ---------- */

    /// 按路径回不同 JSON 的最小服务：`/a` 与 `//b` 各回一份，别的路径 404。
    /// 只服务单个连接（Connection: close），两个请求各起一次。
    async fn spawn_router() -> String {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buffer = [0u8; 2048];
                    let read = stream.read(&mut buffer).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                    let path = request
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("")
                        .to_string();
                    let (status, body) = match path.as_str() {
                        "/a" => ("200 OK", r#"{"quota":500000}"#),
                        "/b" => ("200 OK", r#"{"used_rate":42}"#),
                        _ => ("404 Not Found", r#"{"error":"nope"}"#),
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    fn declared_two(source_url: &str, second_url: &str) -> Vec<DeclaredRequest> {
        serde_json::from_str::<Vec<DeclaredRequest>>(&format!(
            r#"[{{"name":"balance","url":"{source_url}","timeoutSec":5}},
                {{"name":"usage","url":"{second_url}","timeoutSec":5}}]"#
        ))
        .unwrap()
    }

    /* ---------- 请求预览（变量弹窗的「实际会发什么」） ---------- */

    /// 声明块里的每一行各出一条预览，URL / 头 / 体都渲染过。
    #[test]
    fn preview_renders_declared_requests() {
        let mut source = QuotaSource {
            preset: "generic-http".into(),
            base_url: "https://relay.example.com/".into(),
            ..Default::default()
        };
        source.extra_vars.insert("userId".into(), "42".into());
        source.extractor = r#"// @quota-requests
// {"name":"balance","url":"{{baseUrl}}/api/self","headers":{"X-User":"{{userId}}"},"timeoutSec":5}
// {"name":"usage","method":"POST","url":"{{baseUrl}}/api/usage","body":"{\"k\":\"{{userId}}\"}"}
"#
        .to_string();
        let previews = preview_requests(&source, "sk-secret", &Default::default());
        assert_eq!(previews.len(), 2);
        // baseUrl 尾斜杠要去掉：留着会出现 //api
        assert_eq!(previews[0].url, "https://relay.example.com/api/self");
        assert_eq!(
            previews[0].headers.get("X-User").map(String::as_str),
            Some("42")
        );
        assert_eq!(previews[0].method, "GET", "没写 method 兜底成 GET");
        assert_eq!(previews[1].method, "POST");
        assert_eq!(previews[1].body, r#"{"k":"42"}"#);
        assert!(previews[0].error.is_empty());
    }

    /// 凭据写进 URL：预览要直接标错（与 fetch_one 同一条规则）。
    #[test]
    fn preview_flags_credential_in_url() {
        let mut source = QuotaSource {
            preset: "generic-http".into(),
            ..Default::default()
        };
        source.extractor = r#"// @quota-requests
// {"name":"bad","url":"https://x/api?key={{apiKey}}"}
"#
        .to_string();
        let previews = preview_requests(&source, "sk-secret", &Default::default());
        assert_eq!(previews.len(), 1);
        assert!(
            previews[0].error.contains("不能放"),
            "{}",
            previews[0].error
        );
    }

    /// 单请求模式（脚本里删掉了声明块）也有一条预览，取「通用配置」那个地址。
    #[test]
    fn preview_falls_back_to_single_request() {
        let source = QuotaSource {
            preset: "generic-http".into(),
            base_url: "https://relay.example.com".into(),
            extractor: "function extract(r) { return { metrics: [] } }".into(),
            request: HttpRequestSpec {
                method: "GET".into(),
                url: "{{baseUrl}}/api/self".into(),
                ..Default::default()
            },
            ..Default::default()
        };
        let previews = preview_requests(&source, "sk-secret", &Default::default());
        assert_eq!(previews.len(), 1);
        assert!(previews[0].name.is_empty(), "单请求没有声明名");
        assert_eq!(previews[0].url, "https://relay.example.com/api/self");
    }

    /// 默认的 generic-http 脚本自带声明块：不给自定义脚本时预览也该是两条。
    #[test]
    fn preview_uses_default_script_declarations() {
        let source = QuotaSource {
            preset: "generic-http".into(),
            base_url: "https://relay.example.com".into(),
            ..Default::default()
        };
        let previews = preview_requests(&source, "sk-secret", &Default::default());
        assert_eq!(previews.len(), 2, "默认脚本声明了 balance 与 usage");
        assert_eq!(previews[0].name, "balance");
    }

    /// 声明块写坏了：预览要报出来（而不是给一条空列表让用户以为没问题）。
    #[test]
    fn preview_reports_broken_declaration() {
        let mut source = QuotaSource {
            preset: "generic-http".into(),
            ..Default::default()
        };
        source.extractor = "// @quota-requests\n// {not json}\n".to_string();
        let previews = preview_requests(&source, "", &Default::default());
        assert_eq!(previews.len(), 1);
        assert!(previews[0].error.contains("JSON"), "{}", previews[0].error);
    }

    /// 两个接口都成功：响应按 name 合并，没有 `$errors` 键。
    #[tokio::test]
    async fn multi_request_merges_by_name_without_errors_key() {
        let base = spawn_router().await;
        let source = QuotaSource::default();
        let requests = declared_two(&format!("{base}/a"), &format!("{base}/b"));
        let vars = BTreeMap::new();
        let mut handles = Vec::new();
        for request in &requests {
            handles.push(fetch_one(&source, request, "", &vars));
        }
        let results = futures_util::future::join_all(handles).await;

        let mut merged = serde_json::Map::new();
        for (request, result) in requests.iter().zip(results) {
            merged.insert(request.name.clone(), result.expect("两个接口都应成功"));
        }
        let value = Value::Object(merged);
        assert_eq!(value["balance"]["quota"], 500000);
        assert_eq!(value["usage"]["used_rate"], 42);
        assert!(value.get(ERRORS_KEY).is_none(), "全成功时不该有 $errors");
    }

    /// 一个失败：成功的照常进合并对象，失败的进 `$errors`（脚本可分流）。
    #[tokio::test]
    async fn multi_request_partial_failure_lands_in_errors_key() {
        let base = spawn_router().await;
        let source = QuotaSource::default();
        let requests = declared_two(&format!("{base}/a"), &format!("{base}/missing"));
        let vars = BTreeMap::new();
        let mut handles = Vec::new();
        for request in &requests {
            handles.push(fetch_one(&source, request, "", &vars));
        }
        let results = futures_util::future::join_all(handles).await;

        let mut merged = serde_json::Map::new();
        let mut errors = serde_json::Map::new();
        for (request, result) in requests.iter().zip(results) {
            match result {
                Ok(value) => {
                    merged.insert(request.name.clone(), value);
                }
                Err(error) => {
                    errors.insert(request.name.clone(), Value::String(error));
                }
            }
        }
        merged.insert(ERRORS_KEY.to_string(), Value::Object(errors));
        let value = Value::Object(merged);
        assert_eq!(value["balance"]["quota"], 500000, "成功的接口要保留");
        assert_eq!(
            value[ERRORS_KEY]["usage"],
            "配额接口返回 HTTP 404 Not Found"
        );
    }

    /// 凭据只进请求头：`Authorization` 显式写了就不再自动注入，
    /// 且 {{token}} 在头里被渲染成真值。
    #[tokio::test]
    async fn credential_renders_only_into_headers() {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buffer = [0u8; 2048];
                let read = stream.read(&mut buffer).await.unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&buffer[..read]).to_string());
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    )
                    .await;
            }
        });
        let source = QuotaSource::default();
        let request = DeclaredRequest {
            name: "balance".into(),
            url: format!("http://127.0.0.1:{}/a", addr.port()),
            headers: [("Authorization".to_string(), "Bearer {{token}}".to_string())]
                .into_iter()
                .collect(),
            ..Default::default()
        };
        fetch_one(&source, &request, "sk-secret", &Default::default())
            .await
            .expect("应成功");
        let seen = rx.await.expect("服务端应收到请求");
        // 头名由 reqwest 归一成小写，凭据值必须原样出现在头里
        assert!(
            seen.to_ascii_lowercase()
                .contains("authorization: bearer sk-secret"),
            "{seen}"
        );
        assert!(!seen.contains("sk-secret/"), "凭据不能出现在请求行：{seen}");
    }

    /* ---------- StepFun 国内 / 国际拆 preset ---------- */

    /// 站点只由 preset 决定：两个 preset 各自反推，且互不串。
    #[test]
    fn step_preset_drives_the_site() {
        assert!(!adapters::step_international(adapters::PRESET_STEP));
        assert!(adapters::step_international(adapters::PRESET_STEP_INTL));
        assert!(adapters::is_step_preset(adapters::PRESET_STEP));
        assert!(adapters::is_step_preset(adapters::PRESET_STEP_INTL));
        assert!(!adapters::is_step_preset(adapters::PRESET_ZHIPU));
        assert!(!adapters::is_step_preset("generic-http"));
    }

    /// 两站默认域名按 preset 给：迁错了 preset 就会打错站、查不到数据。
    #[test]
    fn default_base_url_follows_step_preset() {
        let cn = QuotaSource {
            preset: adapters::PRESET_STEP.into(),
            ..Default::default()
        };
        let intl = QuotaSource {
            preset: adapters::PRESET_STEP_INTL.into(),
            ..Default::default()
        };
        assert_eq!(default_base_url(&cn), "https://api.stepfun.com");
        assert_eq!(default_base_url(&intl), "https://api.stepfun.ai");
    }

    /// 两站是**两条独立的线**（登录态不互通）：内置档案映射两个 preset 都认，
    /// 但分配时按「第一个源拿内置档案，后续源退回自己的 id」——与智谱两个账号
    /// 同规则。共用一把会让其中一站读到另一站的账号。
    #[test]
    fn step_sites_keep_independent_profiles() {
        assert_eq!(
            builtin_account_profile(adapters::PRESET_STEP),
            Some(crate::auth_capture::STEP_PROFILE_ID)
        );
        assert_eq!(
            builtin_account_profile(adapters::PRESET_STEP_INTL),
            Some(crate::auth_capture::STEP_PROFILE_ID),
            "两站都用内置档案 id，但分配时各自独立"
        );
        assert_eq!(
            capture_template_profile(adapters::PRESET_STEP),
            capture_template_profile(adapters::PRESET_STEP_INTL),
            "登录页模板也共用"
        );

        let mut sources = vec![
            QuotaSource {
                provider_id: "step-cn".into(),
                preset: adapters::PRESET_STEP.into(),
                ..Default::default()
            },
            QuotaSource {
                provider_id: "step-intl".into(),
                preset: adapters::PRESET_STEP_INTL.into(),
                ..Default::default()
            },
        ];
        assert!(assign_account_profiles(&mut sources), "两条都应被分配");
        assert_eq!(
            sources[0].account_profile,
            crate::auth_capture::STEP_PROFILE_ID,
            "第一个源拿内置档案"
        );
        assert_eq!(
            sources[1].account_profile, "step-intl",
            "第二个源退回自己的 id：两站登录态不互通，不能共用"
        );
    }

    /// 跨线仍互斥：智谱之后再加 StepFun，StepFun 不能蹭 zcode 那把会话。
    #[test]
    fn cross_line_profiles_stay_exclusive() {
        let mut sources = vec![
            QuotaSource {
                provider_id: "zhipu".into(),
                preset: adapters::PRESET_ZHIPU.into(),
                ..Default::default()
            },
            QuotaSource {
                provider_id: "step".into(),
                preset: adapters::PRESET_STEP.into(),
                ..Default::default()
            },
        ];
        assign_account_profiles(&mut sources);
        assert_eq!(sources[0].account_profile, "zcode");
        assert_eq!(
            sources[1].account_profile,
            crate::auth_capture::STEP_PROFILE_ID,
            "跨线不能共用：StepFun 拿自己的内置档案，不蹭 zcode 那把"
        );
    }

    /// 存量国际站配置迁成 `step-plan-intl`；迁过再读不变（幂等）。
    #[test]
    fn legacy_step_international_migrates_to_its_own_preset() {
        let mut sources = vec![QuotaSource {
            provider_id: "step".into(),
            preset: adapters::PRESET_STEP.into(),
            international: true,
            ..Default::default()
        }];
        assert!(migrate_step_presets(&mut sources), "国际站老配置应被改写");
        assert_eq!(sources[0].preset, adapters::PRESET_STEP_INTL);

        // 幂等：再跑一次不改写
        assert!(!migrate_step_presets(&mut sources));
        assert_eq!(sources[0].preset, adapters::PRESET_STEP_INTL);

        // 国内站老配置不动
        let mut cn = vec![QuotaSource {
            provider_id: "step".into(),
            preset: adapters::PRESET_STEP.into(),
            international: false,
            ..Default::default()
        }];
        assert!(!migrate_step_presets(&mut cn));
        assert_eq!(cn[0].preset, adapters::PRESET_STEP);
    }

    /// 两份默认脚本：地址各写各自站点，提取逻辑完全一致。
    #[test]
    fn step_default_scripts_differ_only_by_site_address() {
        let cn =
            crate::quota::scripts::default_script(adapters::PRESET_STEP, &QuotaSource::default())
                .expect("国内站应能生成");
        let intl = crate::quota::scripts::default_script(
            adapters::PRESET_STEP_INTL,
            &QuotaSource::default(),
        )
        .expect("国际站应能生成");
        assert!(
            cn.contains("api.stepfun.com"),
            "国内站脚本要写国内域名：{cn}"
        );
        assert!(!cn.contains("api.stepfun.ai"), "国内站脚本不该出现国际域名");
        assert!(intl.contains("api.stepfun.ai"), "国际站脚本要写国际域名");
        assert!(
            !intl.contains("api.stepfun.com"),
            "国际站脚本不该出现国内域名"
        );
        assert!(
            cn.contains("国内站") && intl.contains("国际站"),
            "头部要说明站点"
        );
        // 提取逻辑一致：去掉头部注释后两份脚本应完全相同
        let body = |script: &str| {
            script
                .split("function extract")
                .nth(1)
                .unwrap_or("")
                .to_string()
        };
        assert_eq!(body(&cn), body(&intl), "两站提取逻辑必须一致");
        // 两份都要真能跑
        crate::quota::script::run_extractor(&cn, &serde_json::json!({})).expect("国内站脚本应能跑");
        crate::quota::script::run_extractor(&intl, &serde_json::json!({}))
            .expect("国际站脚本应能跑");
    }

    /// **本次修复的回归**：Base URL 没填时，渲染出的 `/api/user/self` 是相对路径，
    /// reqwest 只会报一句 "builder error"（根因被 Display 吞掉），用户无从下手。
    /// 这里锁住「提前校验、报错带原串与 Base URL 提示」。
    #[test]
    fn validate_request_explains_a_missing_base_url_instead_of_builder_error() {
        let source = QuotaSource {
            base_url: String::new(),
            ..Default::default()
        };
        let request = DeclaredRequest {
            name: "self".into(),
            url: "{{baseUrl}}/api/user/self".into(),
            ..Default::default()
        };
        let error = validate_request(&source, &request, &Default::default())
            .expect_err("相对 URL 必须被拒");
        assert!(
            error.contains("不是合法的 URL"),
            "要说清是 URL 不合法：{error}"
        );
        assert!(
            error.contains("/api/user/self"),
            "要带上渲染出的原串：{error}"
        );
        assert!(error.contains("Base URL"), "要提示去填 Base URL：{error}");
        assert!(
            error.contains("接口「self」"),
            "多接口时要点名是哪个：{error}"
        );
    }

    /// 协议不是 http/https 时同样提前拒：reqwest 那条路径也只有 "builder error"。
    #[test]
    fn validate_request_rejects_non_http_schemes() {
        let source = QuotaSource {
            base_url: "ftp://relay.example.com".into(),
            ..Default::default()
        };
        let request = DeclaredRequest {
            url: "{{baseUrl}}/api/user/self".into(),
            ..Default::default()
        };
        let error =
            validate_request(&source, &request, &Default::default()).expect_err("ftp 必须被拒");
        assert!(
            error.contains("只支持 http/https"),
            "要说明协议不支持：{error}"
        );
    }

    /// 合法配置必须放行：中转站的 `New-Api-User` 连字符头名与 Cookie 值都要能过。
    #[test]
    fn validate_request_accepts_the_newapi_cookie_shape() {
        let source = QuotaSource {
            base_url: "http://192.168.58.251:30000".into(),
            ..Default::default()
        };
        let request = DeclaredRequest {
            name: "self".into(),
            url: "{{baseUrl}}/api/user/self".into(),
            headers: [
                (
                    "Cookie".to_string(),
                    "session=MTc5NTA1MjkwMHxE==".to_string(),
                ),
                ("New-Api-User".to_string(), "267".to_string()),
            ]
            .into_iter()
            .collect(),
            ..Default::default()
        };
        validate_request(&source, &request, &Default::default())
            .expect("中转站的 Cookie + New-Api-User 组合必须放行");
    }

    /// header 值含控制字符时提前拒：reqwest 同样只给 "builder error"。
    #[test]
    fn validate_request_rejects_control_characters_in_header_values() {
        let source = QuotaSource {
            base_url: "http://relay.example.com".into(),
            ..Default::default()
        };
        let request = DeclaredRequest {
            url: "{{baseUrl}}/api/user/self".into(),
            headers: [("X-Bad".to_string(), "abc\u{1}def".to_string())]
                .into_iter()
                .collect(),
            ..Default::default()
        };
        let error =
            validate_request(&source, &request, &Default::default()).expect_err("控制字符必须被拒");
        assert!(error.contains("X-Bad"), "要点名是哪个头：{error}");
        assert!(error.contains("非法字符"), "要说明原因：{error}");
    }

    /// 凭据占位符写进 URL 仍要被拒（原有规则，抽函数后不能丢）。
    #[test]
    fn validate_request_still_rejects_credentials_in_the_url() {
        let source = QuotaSource {
            base_url: "http://relay.example.com".into(),
            ..Default::default()
        };
        let request = DeclaredRequest {
            url: "{{baseUrl}}/api/user/self?token={{token}}".into(),
            ..Default::default()
        };
        let error = validate_request(&source, &request, &Default::default())
            .expect_err("凭据进 URL 必须被拒");
        assert!(error.contains("不能放 {{token}}"), "要沿用原话术：{error}");
    }
}
