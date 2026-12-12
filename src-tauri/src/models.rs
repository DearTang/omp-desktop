//! 模型管理：读写 omp 原生 `~/.omp/agent/models.yml`（自定义供应商 + 多模型），
//! 并通过 `omp models --json` 拉取模型目录，供桌面端自动填充
//! 上下文长度 / 类型（推理·图片）/ 最大输出长度。
//!
//! 落盘策略与其余能力页一致：只改桌面端管理的键，用户手写的
//! `compat` / `headers` / `discovery` / `modelOverrides` 等原样保留。
use std::fs;
use std::io::Read as _;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};

use crate::lock_util::lock;
use crate::omp_bin::spawn_omp;

const MODELS_TIMEOUT: Duration = Duration::from_secs(40);

/// 桌面端管理的供应商键（其余键原样保留）
const MANAGED_PROVIDER_KEYS: [&str; 8] = [
    "alias",
    "baseUrl",
    "apiKey",
    "api",
    "authHeader",
    "auth",
    "headers",
    "models",
];

/// 桌面端管理的模型键
const MANAGED_MODEL_KEYS: [&str; 10] = [
    "id",
    "alias",
    "name",
    "contextWindow",
    "maxTokens",
    "reasoning",
    "thinking",
    "input",
    "supportsTools",
    "api",
];

/* ---------- 与前端交换的类型 ---------- */

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CustomModelEntry {
    /// 模型 id（models[].id，必填）
    pub id: String,
    /// 别名（缺省 = id，老配置加载时若为空自动补全）
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub name: String,
    /// 上下文窗口（tokens）
    #[serde(default)]
    pub context_window: u64,
    /// 最大输出（tokens）
    #[serde(default)]
    pub max_tokens: u64,
    /// 支持推理
    #[serde(default)]
    pub reasoning: bool,
    /// 思考强度元数据（mode/efforts/defaultLevel…）：形状随 omp 版本演进，
    /// 这里按原样透传不解释——「ZCode 同款通道」开关靠它下发 anthropic-adaptive 模式
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<serde_json::Value>,
    /// 输入模态：text / image
    #[serde(default)]
    pub input: Vec<String>,
    /// 支持工具调用
    #[serde(default)]
    pub supports_tools: bool,
    /// 模型级线协议覆盖（`models[].api`）。
    ///
    /// provider 级 `api` 只能是对话协议，生图 / 语音 / 向量模型靠这个字段把单条
    /// 模型改成非对话协议（`openrouter-images` → 目录 kind=image）。空 = 跟随
    /// provider，不落盘。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderEntry {
    /// 供应商标识（models.yml providers 下的键）
    pub id: String,
    /// 别名（缺省 = id）
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    /// 线协议：openai-completions / anthropic-messages …
    #[serde(default)]
    pub api: String,
    /// apiKey 是否注入 `Authorization: Bearer`（否则按协议默认头）
    #[serde(default)]
    pub auth_header: bool,
    /// omp 的鉴权模式：apiKey / none / oauth。
    ///
    /// 必须透传：omp 的 `resolveCustomModelIsOAuth` 在 `api: anthropic-messages`
    /// 且本字段缺省时**强制走 OAuth 形态**，那种形态下不按 API Key 发 `x-api-key`
    /// （本地转发器因此报 401 missing api key）。写侧早先无条件写 `none`/删键，
    /// 会把用户显式配的 `apiKey` 抹掉。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<String>,
    /// 附加请求头（原样并入每个请求）：「ZCode 同款通道」开关用它复刻 ZCode 的
    /// 客户端标识头；为空不落盘
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub headers: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub models: Vec<CustomModelEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsConfigSnapshot {
    /// models.yml 绝对路径（供设置页展示）
    pub path: String,
    pub providers: Vec<CustomProviderEntry>,
}

/// `omp models --json` 的单条模型元数据
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpCatalogModel {
    pub provider: String,
    /// 目录类型：chat / image / tts / stt / embedding / rerank / search / tiny …
    ///
    /// 模型级 `api` 覆盖决定它（`openrouter-images` → image），所以同一供应商下
    /// 可以既有对话模型又有生图模型。会话选择器只认 `chat`，见
    /// `catalogToModelInfos` 的过滤。
    pub kind: String,
    pub id: String,
    pub selector: String,
    pub name: String,
    pub context_window: u64,
    pub max_tokens: u64,
    pub reasoning: bool,
    pub input: Vec<String>,
    /// 该模型接受的思考等级。**形态随通道而异**：CLI `models --json` 是裸数组
    /// `["low","high","max"]`，RPC `get_available_models` 是对象
    /// `{mode, efforts:[...], defaultLevel, …}`，所以这里按原样透传，
    /// 由前端 `parseThinkingSpec` 兼容两种形态（Rust 侧不做归一，避免两处规则漂移）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<serde_json::Value>,
}

/* ---------- 路径与 YAML 读写 ---------- */

fn agent_dir() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(home.join(".omp").join("agent"))
}

/// 写入目标：已存在的文件优先（.yml → .yaml），都不存在时用 models.yml
fn models_path() -> Option<PathBuf> {
    let dir = agent_dir()?;
    let yml = dir.join("models.yml");
    if yml.is_file() {
        return Some(yml);
    }
    let yaml = dir.join("models.yaml");
    if yaml.is_file() {
        return Some(yaml);
    }
    Some(yml)
}

fn existing_models_path() -> Option<PathBuf> {
    let dir = agent_dir()?;
    let yml = dir.join("models.yml");
    if yml.is_file() {
        return Some(yml);
    }
    let yaml = dir.join("models.yaml");
    if yaml.is_file() {
        return Some(yaml);
    }
    None
}

/// models.yml 是「读 → 改 → 写」的多写者共享文件：UI 保存、启动补修、以及
/// zcode_proxy 的端口漂移同步都会改它。两个写者交错（A 读、B 读、A 写、B 写）
/// 会把先写的那份改动整份丢掉，而这份文件里存着全部供应商与明文 Key。
/// 所有读改写一律经这里串行化。
static MODELS_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 在独占锁内执行一次 models.yml 的读改写。
pub(crate) fn with_models_write<T>(run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    // 中毒的锁照样放行：前一个写者 panic 不该让模型配置永久不可写
    let _guard = lock(&MODELS_WRITE_LOCK);
    run()
}

/// 供 zcode_proxy 端口漂移同步复用（其余模块不要直接读写 models.yml）
pub(crate) fn read_root() -> Result<Value, String> {
    let Some(path) = existing_models_path() else {
        return Ok(Value::Mapping(Mapping::new()));
    };
    let text =
        fs::read_to_string(&path).map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
    if text.trim().is_empty() {
        return Ok(Value::Mapping(Mapping::new()));
    }
    serde_yaml::from_str(&text).map_err(|e| format!("解析 models.yml 失败：{e}"))
}

pub(crate) fn write_root(root: &Value) -> Result<(), String> {
    let path = models_path().ok_or("无法定位用户主目录")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let text = serde_yaml::to_string(root).map_err(|e| format!("序列化 models.yml 失败：{e}"))?;
    // 原子写：models.yml 里存着全部供应商与明文 API Key，写到一半被中断会整份报废，
    // 而用户手上没有任何备份。同 crate 的 omp_config 走的是同一条路径。
    //
    // 权限收紧（0600）：文件里是明文 API Key，且**替换语义会用新临时文件覆盖旧
    // inode**——即使原文件是 omp 以 0600 写的，替换后新文件按 umask 变成 0644，
    // 权限被静默放宽。同机其他用户读到即得全部供应商密钥。
    crate::file_storage::atomic_write_credential(&path, text.as_bytes())
        .map_err(|e| format!("写入 {} 失败：{e}", path.display()))
}

/* ---------- YAML 值读取助手 ---------- */

pub(crate) fn key(name: &str) -> Value {
    Value::String(name.to_string())
}

pub(crate) fn as_str(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        _ => String::new(),
    }
}

fn as_u64(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(number)) => number.as_u64().unwrap_or(0),
        Some(Value::String(text)) => text.parse().unwrap_or(0),
        _ => 0,
    }
}

fn as_bool(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(flag)) => *flag,
        Some(Value::String(text)) => text == "true",
        _ => false,
    }
}

fn parse_model(item: &Value) -> Option<CustomModelEntry> {
    let map = item.as_mapping()?;
    let id = as_str(map.get(key("id")));
    if id.is_empty() {
        return None;
    }
    let input = map
        .get(key("input"))
        .and_then(|value| value.as_sequence())
        .map(|seq| {
            seq.iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    // alias 缺省 = id：老配置无 alias 字段时（serde default 给空串）兜底，保证下游永远拿到非空别名
    let alias_raw = as_str(map.get(key("alias")));
    let alias = if alias_raw.trim().is_empty() {
        id.clone()
    } else {
        alias_raw
    };
    Some(CustomModelEntry {
        id,
        alias,
        name: as_str(map.get(key("name"))),
        context_window: as_u64(map.get(key("contextWindow"))),
        max_tokens: as_u64(map.get(key("maxTokens"))),
        reasoning: as_bool(map.get(key("reasoning"))),
        // models.yml 是 yaml 树、结构体给前端的是 JSON：跨格式转一次，非法形状当没有
        thinking: map
            .get(key("thinking"))
            .and_then(|value| serde_json::to_value(value).ok()),
        input,
        supports_tools: as_bool(map.get(key("supportsTools"))),
        api: {
            let raw = as_str(map.get(key("api")));
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        },
    })
}

pub(crate) fn parse_providers(root: &Value) -> Vec<CustomProviderEntry> {
    let mut out = Vec::new();
    let Some(providers) = root
        .get(key("providers"))
        .and_then(|value| value.as_mapping())
    else {
        return out;
    };
    for (entry_key, entry_value) in providers {
        let Some(id) = entry_key.as_str() else {
            continue;
        };
        let Some(map) = entry_value.as_mapping() else {
            continue;
        };
        let models = map
            .get(key("models"))
            .and_then(|value| value.as_sequence())
            .map(|seq| seq.iter().filter_map(parse_model).collect())
            .unwrap_or_default();
        let alias_raw = as_str(map.get(key("alias")));
        let alias = if alias_raw.trim().is_empty() {
            id.to_string()
        } else {
            alias_raw
        };
        out.push(CustomProviderEntry {
            id: id.to_string(),
            alias,
            base_url: as_str(map.get(key("baseUrl"))),
            api_key: as_str(map.get(key("apiKey"))),
            api: as_str(map.get(key("api"))),
            auth_header: as_bool(map.get(key("authHeader"))),
            auth: map
                .get(key("auth"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|mode| !mode.is_empty())
                .map(str::to_string),
            headers: map
                .get(key("headers"))
                .and_then(|value| value.as_mapping())
                .map(|headers| {
                    headers
                        .iter()
                        .filter_map(|(entry_key, entry_value)| {
                            Some((
                                entry_key.as_str()?.to_string(),
                                entry_value.as_str()?.to_string(),
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default(),
            models,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/* ---------- 供配额查询复用凭据 ---------- */

/// 按 provider id 取 models.yml 里的 (baseUrl, apiKey)。
///
/// 配额查询默认「沿用该供应商自己的 Key」，所以必须走这里，而不是让前端把 key
/// 再抄一份进配额配置：webview 能读到的明文越少越好，凭据真身只有 models.yml 一份。
/// 读不到（omp 内置目录供应商、或该条没写 key）返回 None，由调用方要求用户单独填。
pub fn provider_credential(provider_id: &str) -> Option<(String, String)> {
    let id = provider_id.trim();
    if id.is_empty() {
        return None;
    }
    let root = read_root().ok()?;
    let provider = parse_providers(&root)
        .into_iter()
        .find(|item| item.id == id)?;
    Some((provider.base_url, provider.api_key))
}

/* ---------- 写入 ---------- */

fn model_to_mapping(
    provider_id: &str,
    model: &CustomModelEntry,
    existing: Option<&Mapping>,
) -> Mapping {
    let mut map = match existing {
        Some(map) => map
            .iter()
            .filter(|(entry_key, _)| {
                entry_key
                    .as_str()
                    .map(|name| !MANAGED_MODEL_KEYS.contains(&name))
                    .unwrap_or(true)
            })
            .map(|(entry_key, entry_value)| (entry_key.clone(), entry_value.clone()))
            .collect::<Mapping>(),
        None => Mapping::new(),
    };
    map.insert(key("id"), Value::String(model.id.clone()));
    // alias 落盘：缺省 = id，保证文件里永远有别名
    let alias = model.alias.trim();
    map.insert(
        key("alias"),
        Value::String(if alias.is_empty() {
            model.id.clone()
        } else {
            alias.to_string()
        }),
    );
    if !model.name.trim().is_empty() {
        map.insert(key("name"), Value::String(model.name.trim().to_string()));
    }
    if model.context_window > 0 {
        map.insert(
            key("contextWindow"),
            Value::Number(model.context_window.into()),
        );
    }
    if model.max_tokens > 0 {
        map.insert(key("maxTokens"), Value::Number(model.max_tokens.into()));
    }
    if model.reasoning {
        map.insert(key("reasoning"), Value::Bool(true));
    }
    if let Some(thinking) = model.thinking.as_ref().filter(|value| !value.is_null()) {
        // JSON → yaml 树（落盘格式）：thinking 形状由前端定义，这里只透传
        if let Ok(rendered) = serde_yaml::to_value(thinking) {
            map.insert(key("thinking"), rendered);
        }
    }
    if !model.input.is_empty() {
        map.insert(
            key("input"),
            Value::Sequence(
                model
                    .input
                    .iter()
                    .map(|item| Value::String(item.clone()))
                    .collect(),
            ),
        );
    }
    if model.supports_tools {
        map.insert(key("supportsTools"), Value::Bool(true));
    }
    // 模型级协议：非对话类型（生图 / 语音 / 向量）全靠它，空值不写
    if let Some(api) = model
        .api
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        map.insert(key("api"), Value::String(api.to_string()));
    }
    ensure_dsml_think_guard(&model.id, &mut map);
    ensure_minimax_effort_guard(provider_id, &model.id, &mut map);
    map
}

/// omp 对 id 含 deepseek 的模型自动启用 DSML 流扫描器（streamMarkupHealingPattern:"dsml"），
/// 该扫描器没有代码跨度保护：模型正文里出现字面量 `<think>`（哪怕包在反引号里，
/// 例如对话正在讨论「剥 <think>」这类话题）会被当成内联思考段起点，其后全部内容
/// 静默转入不可见思考块、可见文本断在半句（2026-10-06 会话 01a10791 定案并实测复现）。
/// 写入时切到 "thinking" 基础修复器即可保留反引号代码跨度保护；用户显式写过的
/// streamMarkupHealingPattern 不覆盖（想回 dsml 的场景照样成立）。裸写的 <think>
/// 在任何模式下都会被切，属 omp 设计行为，不在本防护范围。
pub(crate) fn ensure_dsml_think_guard(model_id: &str, map: &mut Mapping) {
    if !model_id.to_ascii_lowercase().contains("deepseek") {
        return;
    }
    let compat_key = key("compat");
    if !map.contains_key(&compat_key) {
        map.insert(compat_key.clone(), Value::Mapping(Mapping::new()));
    }
    let Some(compat) = map.get_mut(&compat_key).and_then(Value::as_mapping_mut) else {
        return; // compat 不是映射（手写异常形状）：不动它
    };
    let pattern_key = key("streamMarkupHealingPattern");
    if compat.contains_key(&pattern_key) {
        return;
    }
    compat.insert(pattern_key, Value::String("thinking".into()));
}

/// omp 内置的 minimax 类规则把 m2/m3 家族的 `low`/`medium`/`high` 映射成线值
/// `"adaptive"`（`classes/minimax.kdl:56` 与 `:64`），而 MiniMax API 只认
/// low/medium/high/xhigh/max —— 实测 M2/M2.1/M2.5/M2.5-highspeed/M2.5-lightning/
/// M2.7/M2.7-highspeed/M3 共 8 个模型全部 400
/// `invalid reasoning_effort: "adaptive"`（M3.1-Flash-Preview 另有更精确的规则，本就正常）。
/// 写入恒等映射把线值拉回合法集合。
///
/// **判定范围必须与 omp 规则逐字对齐**，宽一点就会误伤：
/// - provider 必须是那两条规则列举的 minimax 官方/关联 id。同名模型挂在
///   `wu-gateway` 这类第三方网关下时 omp 不套用该规则（实测线上发的是 `high`），
///   此时补映射会反过来盖掉网关自己的档位语义。
/// - 模型 id 需含 m2/m3 家族片段（omp 用 taxonomy 的 `*minimax-m2*` / `*minimax-m3*` 匹配）。
///
/// 只写 low/medium/high 三档：`minimal` 不在受影响规则的档位内，`xhigh`/`max`
/// 的兜底本就是恒等，写进去只会平白覆盖其它规则。
pub(crate) fn ensure_minimax_effort_guard(provider_id: &str, model_id: &str, map: &mut Mapping) {
    const AFFECTED_PROVIDERS: [&str; 5] = [
        "minimax",
        "minimax-cn",
        "minimax-code",
        "minimax-code-cn",
        "vercel-ai-gateway",
    ];
    let provider = provider_id.trim().to_ascii_lowercase();
    if !AFFECTED_PROVIDERS.contains(&provider.as_str()) {
        return;
    }
    let model = model_id.to_ascii_lowercase();
    if !model.contains("minimax-m2") && !model.contains("minimax-m3") {
        return;
    }
    let compat_key = key("compat");
    if !map.contains_key(&compat_key) {
        map.insert(compat_key.clone(), Value::Mapping(Mapping::new()));
    }
    let Some(compat) = map.get_mut(&compat_key).and_then(Value::as_mapping_mut) else {
        return; // compat 不是映射（手写异常形状）：不动它
    };
    let effort_key = key("reasoningEffortMap");
    if compat.contains_key(&effort_key) {
        return; // 用户（或先前版本）显式写过映射：不覆盖
    }
    let mut identity = Mapping::new();
    for level in ["low", "medium", "high"] {
        identity.insert(key(level), Value::String(level.to_string()));
    }
    compat.insert(effort_key, Value::Mapping(identity));
}

/// 修复既有配置：给 models.yml 里已存在的受影响模型补上恒等映射（幂等）。
/// 保存路径的防护只能管新写入，历史条目要靠这里补；返回改动条数。
fn heal_minimax_effort_map(root: &mut Value) -> usize {
    let Some(providers) = root
        .get_mut(key("providers"))
        .and_then(Value::as_mapping_mut)
    else {
        return 0;
    };
    let mut changed = 0usize;
    for (provider_key, node) in providers.iter_mut() {
        let provider_id = provider_key.as_str().unwrap_or_default().to_string();
        let Some(models) = node.get_mut(key("models")).and_then(Value::as_sequence_mut) else {
            continue;
        };
        for model in models.iter_mut() {
            let Some(map) = model.as_mapping_mut() else {
                continue;
            };
            let id = as_str(map.get(key("id")));
            if id.is_empty() {
                continue;
            }
            let before = map.get(key("compat")).cloned();
            ensure_minimax_effort_guard(&provider_id, &id, map);
            if map.get(key("compat")) != before.as_ref() {
                changed += 1;
            }
        }
    }
    changed
}

/// 启动时调用：读 models.yml、补修 minimax 线值映射，仅在真有改动时落盘。
pub fn heal_minimax_effort_map_on_disk() -> Result<usize, String> {
    with_models_write(|| {
        let mut root = read_root()?;
        if !root.is_mapping() {
            return Ok(0);
        }
        let changed = heal_minimax_effort_map(&mut root);
        if changed > 0 {
            write_root(&root)?;
        }
        Ok(changed)
    })
}

/// 覆盖桌面端管理的键，保留用户手写键（compat/headers/…），并按 omp 校验补齐 auth
fn provider_to_mapping(provider: &CustomProviderEntry, existing: Option<&Mapping>) -> Mapping {
    let mut map = match existing {
        Some(map) => map
            .iter()
            .filter(|(entry_key, _)| {
                entry_key
                    .as_str()
                    .map(|name| !MANAGED_PROVIDER_KEYS.contains(&name))
                    .unwrap_or(true)
            })
            .map(|(entry_key, entry_value)| (entry_key.clone(), entry_value.clone()))
            .collect::<Mapping>(),
        None => Mapping::new(),
    };

    let base_url = provider.base_url.trim();
    if !base_url.is_empty() {
        map.insert(key("baseUrl"), Value::String(base_url.to_string()));
    }
    // alias 落盘：缺省 = id
    let alias = provider.alias.trim();
    map.insert(
        key("alias"),
        Value::String(if alias.is_empty() {
            provider.id.clone()
        } else {
            alias.to_string()
        }),
    );
    let api_key = provider.api_key.trim();
    if !api_key.is_empty() {
        map.insert(key("apiKey"), Value::String(api_key.to_string()));
    }
    // auth 透传：omp 在 `api: anthropic-messages` 且本字段缺省时强制 OAuth 形态，
    // 那种形态只发 Authorization、不发 x-api-key。用户在 yml 里显式写的模式要保住，
    // 只有「无 key」时才回落到 none（否则 omp 会因缺 apiKey 拒绝该供应商）。
    match provider.auth.as_deref().map(str::trim) {
        Some(mode) if !mode.is_empty() => {
            map.insert(key("auth"), Value::String(mode.to_string()));
        }
        _ if api_key.is_empty() => {
            map.insert(key("auth"), Value::String("none".to_string()));
        }
        _ => {
            map.remove(key("auth"));
        }
    }
    let api = provider.api.trim();
    if !api.is_empty() {
        map.insert(key("api"), Value::String(api.to_string()));
    }
    if provider.auth_header {
        map.insert(key("authHeader"), Value::Bool(true));
    }
    if provider.headers.is_empty() {
        // 开关关掉时把 headers 键整个拿掉，不留一个空映射在文件里
        map.remove(key("headers"));
    } else {
        let headers = Mapping::from_iter(
            provider
                .headers
                .iter()
                .map(|(name, value)| (Value::String(name.clone()), Value::String(value.clone()))),
        );
        map.insert(key("headers"), Value::Mapping(headers));
    }
    if !provider.models.is_empty() {
        // 同名模型保留其手写键（cost / compat / thinking 等）
        let existing_models: Vec<&Mapping> = existing
            .and_then(|map| map.get(key("models")))
            .and_then(Value::as_sequence)
            .map(|seq| seq.iter().filter_map(Value::as_mapping).collect())
            .unwrap_or_default();
        let rendered = provider
            .models
            .iter()
            .map(|model| {
                let matched = existing_models
                    .iter()
                    .find(|entry| as_str(entry.get(key("id"))) == model.id);
                Value::Mapping(model_to_mapping(&provider.id, model, matched.copied()))
            })
            .collect();
        map.insert(key("models"), Value::Sequence(rendered));
    }
    map
}

fn validate_provider(provider: &CustomProviderEntry) -> Result<(), String> {
    if provider.id.trim().is_empty() {
        return Err("供应商 id 不能为空".into());
    }
    if provider.id.contains(char::is_whitespace) {
        return Err("供应商 id 不能包含空白字符".into());
    }
    if !provider.models.is_empty() && provider.base_url.trim().is_empty() {
        return Err("自定义模型必须填写 baseUrl".into());
    }
    if !provider.models.is_empty() && provider.api.trim().is_empty() {
        return Err("自定义模型必须选择线协议（api）".into());
    }
    Ok(())
}

/* ---------- Tauri 命令 ---------- */
// 本组命令都要读写 ~/.omp/agent/models.yml（该目录可能位于漫游/网络盘，
// 参见 context_files.rs 的说明），统一 impl + spawn_blocking 避免冻结主线程。

fn read_models_config_impl() -> Result<ModelsConfigSnapshot, String> {
    let path = models_path().ok_or("无法定位用户主目录")?;
    let root = read_root()?;
    Ok(ModelsConfigSnapshot {
        path: path.to_string_lossy().to_string(),
        providers: parse_providers(&root),
    })
}

#[tauri::command]
pub async fn read_models_config() -> Result<ModelsConfigSnapshot, String> {
    tauri::async_runtime::spawn_blocking(read_models_config_impl)
        .await
        .map_err(|e| format!("模型配置读取任务失败：{e}"))?
}

/// 新增/更新一个自定义供应商（整体覆盖 models 列表）
fn save_models_provider_impl(provider: CustomProviderEntry) -> Result<(), String> {
    validate_provider(&provider)?;
    with_models_write(|| {
        let mut root = read_root()?;
        if !root.is_mapping() {
            root = Value::Mapping(Mapping::new());
        }
        let root_map = root.as_mapping_mut().ok_or("models.yml 根节点必须是映射")?;
        let providers_key = key("providers");
        if !root_map
            .get(&providers_key)
            .map(Value::is_mapping)
            .unwrap_or(false)
        {
            root_map.insert(providers_key.clone(), Value::Mapping(Mapping::new()));
        }
        let providers = root_map
            .get_mut(&providers_key)
            .and_then(Value::as_mapping_mut)
            .ok_or("providers 节点必须是映射")?;
        let id = provider.id.trim().to_string();
        let existing = providers.get(key(&id)).and_then(Value::as_mapping);
        let mapping = provider_to_mapping(&provider, existing);
        providers.insert(key(&id), Value::Mapping(mapping));
        write_root(&root)
    })
}

#[tauri::command]
pub async fn save_models_provider(provider: CustomProviderEntry) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_models_provider_impl(provider))
        .await
        .map_err(|e| format!("模型配置保存任务失败：{e}"))?
}

fn delete_models_provider_impl(id: String) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("供应商 id 不能为空".into());
    }
    let id = trimmed.to_string();
    with_models_write(move || {
        let mut root = read_root()?;
        if let Some(providers) = root
            .get_mut(key("providers"))
            .and_then(Value::as_mapping_mut)
        {
            providers.remove(key(&id));
        }
        write_root(&root)
    })
}

#[tauri::command]
pub async fn delete_models_provider(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || delete_models_provider_impl(id))
        .await
        .map_err(|e| format!("模型配置删除任务失败：{e}"))?
}

/// 过滤失效的工作区目录：`omp models --json` 以全局模型目录为主，历史记录里残留的
/// 已删除目录 / 已清理 worktree 直接传给 `current_dir` 会在 Windows 报 os error 267
/// （目录名称无效），回落为 `None` 即可正常拉取模型目录。
fn effective_models_cwd(cwd: Option<&str>) -> Option<&str> {
    let dir = cwd?.trim();
    if dir.is_empty() {
        return None;
    }
    std::path::Path::new(dir).is_dir().then_some(dir)
}

/// `omp models --json`（实现体）：内置目录 + 已配置供应商的模型元数据
///
/// 必须带 `--kind all`：不带时 omp 只回 chat，生图 / 语音 / 向量模型在桌面端
/// 完全不可见（模型管理列不出、也无法按类型新增）。
fn list_omp_models_impl(cwd: Option<String>) -> Result<Vec<OmpCatalogModel>, String> {
    let effective_cwd = effective_models_cwd(cwd.as_deref());
    let mut command = spawn_omp(&["models", "--kind", "all", "--json"], effective_cwd);
    let proxy_url = crate::proxy::effective_url(None);
    crate::session_process::apply_proxy_env(&mut command, proxy_url.as_deref());
    hide_window(&mut command);
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            format!(
                "启动 omp 失败：{e}{}",
                crate::omp_env::spawn_enoent_hint(&e)
            )
        })?;
    let output = wait_with_timeout(child)?;
    if !output.status.success() {
        let err = crate::omp_bin::decode_child_output(&output.stderr);
        let detail = err.trim();
        if !detail.is_empty() {
            return Err(format!("omp models 执行失败：{detail}"));
        }
        // stderr 为空说明进程被信号/控制事件终止（Windows 常见 0x40010004），
        // 只有退出码能定性——空文案会让这条失败无法排查
        let status = output
            .status
            .code()
            .map(|code| code.to_string())
            .unwrap_or_else(|| format!("{:?}", output.status));
        return Err(format!("omp models 执行失败（退出码 {status}，无 stderr）"));
    }
    let text = crate::omp_bin::decode_child_output(&output.stdout);
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析 omp models 输出失败：{e}"))?;
    let list = json
        .get("models")
        .and_then(|value| value.as_array())
        .or_else(|| json.as_array())
        .cloned()
        .unwrap_or_default();

    let models = list
        .iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(|value| value.as_str())?.to_string();
            let provider = item
                .get("provider")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string();
            let selector = item
                .get("selector")
                .and_then(|value| value.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("{provider}/{id}"));
            let input = item
                .get("input")
                .and_then(|value| value.as_array())
                .map(|seq| {
                    seq.iter()
                        .filter_map(|entry| entry.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            Some(OmpCatalogModel {
                provider,
                // 缺省 chat：老 omp 版本不带 kind 字段，语义与 chat 一致
                kind: item
                    .get("kind")
                    .and_then(|value| value.as_str())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("chat")
                    .to_string(),
                id,
                selector,
                name: item
                    .get("name")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default()
                    .to_string(),
                context_window: item
                    .get("contextWindow")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(0),
                max_tokens: item
                    .get("maxTokens")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(0),
                reasoning: item
                    .get("reasoning")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
                input,
                // 思考等级：CLI 输出可能是数组也可能是对象，原样带走
                thinking: item
                    .get("thinking")
                    .filter(|value| !value.is_null())
                    .cloned(),
            })
        })
        .collect();
    Ok(models)
}

/// 会 spawn omp 进程（models --json 冷启动秒级）：异步 + spawn_blocking，避免冻结主线程。
#[tauri::command]
pub async fn list_omp_models(cwd: Option<String>) -> Result<Vec<OmpCatalogModel>, String> {
    tauri::async_runtime::spawn_blocking(move || list_omp_models_impl(cwd))
        .await
        .map_err(|e| format!("模型目录任务失败：{e}"))?
}

/* ---------- 子进程 ---------- */

#[cfg(target_os = "windows")]
fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(target_os = "windows"))]
fn hide_window(_cmd: &mut Command) {}

/// 带超时的 wait：spawn 后立即起读线程排空管道——等退出后才读的话，子进程输出
/// 超过管道缓冲（约 64KB）会阻塞在写端永不退出，被误报成超时；超时杀进程树并报错
fn wait_with_timeout(mut child: std::process::Child) -> Result<std::process::Output, String> {
    let deadline = Instant::now() + MODELS_TIMEOUT;
    let stdout_handle = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = stdout_handle
                    .and_then(|handle| handle.join().ok())
                    .unwrap_or_default();
                let stderr = stderr_handle
                    .and_then(|handle| handle.join().ok())
                    .unwrap_or_default();
                return Ok(std::process::Output {
                    status,
                    stdout,
                    stderr,
                });
            }
            Ok(None) => {}
            Err(err) => return Err(format!("等待 omp 结束失败：{err}")),
        }
        if Instant::now() >= deadline {
            crate::omp_bin::kill_process_tree(&mut child);
            return Err("omp models 超时".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/* ---------- 连接测试 / 配置导入导出 ---------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionResult {
    pub ok: bool,
    pub status: Option<u16>,
    pub latency_ms: u64,
    pub message: String,
}

/// 供应商连通性测试：GET {baseUrl}/models（OpenAI 兼容目录），
/// anthropic 端点自动换 x-api-key 头；10s 超时，返回状态码与延迟。
#[tauri::command]
pub async fn test_provider_connection(
    base_url: String,
    api_key: Option<String>,
) -> Result<TestConnectionResult, String> {
    let base = base_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err("baseUrl 不能为空".into());
    }
    let client = crate::http::client_builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败：{e}"))?;
    let mut request = client.get(format!("{base}/models"));
    if let Some(key) = api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        request = request.bearer_auth(key);
        if base.to_lowercase().contains("anthropic") {
            request = request
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01");
        }
    }
    let started = Instant::now();
    let response = request.send().await;
    let latency_ms = started.elapsed().as_millis() as u64;
    Ok(match response {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let ok = resp.status().is_success();
            TestConnectionResult {
                ok,
                status: Some(status),
                latency_ms,
                message: if ok {
                    "连接成功".into()
                } else {
                    format!("HTTP {status}（检查 baseUrl / API Key）")
                },
            }
        }
        Err(e) => TestConnectionResult {
            ok: false,
            status: None,
            latency_ms,
            message: format!("请求失败：{e}"),
        },
    })
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProbeModelHealthResult {
    /// 模型当前是否可用（2xx）
    pub ok: bool,
    /// ok / auth / rate-limit / transient / unsupported
    pub kind: String,
    pub status: Option<u16>,
    pub latency_ms: u64,
    pub message: String,
}

/// 探测结果分类：只有 2xx 算恢复；401/403 不会自行恢复，429 仍受限流，
/// 其余（5xx / 连接失败 / 超时）按瞬时故障继续退避。
fn classify_probe_status(status: Option<u16>) -> &'static str {
    match status {
        Some(code) if (200..300).contains(&code) => "ok",
        Some(401) | Some(403) => "auth",
        Some(429) => "rate-limit",
        _ => "transient",
    }
}

/// 按供应商 baseUrl 拼 API 路径：已带 `/v1` 直接接，否则补一段。
fn join_api_path(base: &str, path: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    if base.ends_with("/v1") {
        format!("{base}{path}")
    } else {
        format!("{base}/v1{path}")
    }
}

/// 探测某个模型当前是否可用：发一次最小请求（1 输出 token），供降级后的自动恢复判断。
///
/// 为什么不复用 `test_provider_connection`：那条只测 `GET /models`，目录可达不等于
/// 模型可调用（429 额度耗尽时目录照样 200）。这里按线协议发最小 completion：
/// - `openai-completions` → `POST /chat/completions`；
/// - `anthropic-messages` → `POST /messages`；
/// - 其余协议回落 `GET /models`（只证明连通性，仍按 2xx 判恢复）。
///
/// 凭据只从 models.yml 读、只在 Rust 侧使用，不回传前端。解析不到配置时返回
/// `unsupported` 而不是 Err：调用方据此停止探测，不需要区分异常分支。
#[tauri::command]
pub async fn probe_model_health(selector: String) -> Result<ProbeModelHealthResult, String> {
    let unsupported = |message: &str| ProbeModelHealthResult {
        ok: false,
        kind: "unsupported".into(),
        status: None,
        latency_ms: 0,
        message: message.into(),
    };
    let selector = selector.trim();
    let Some((provider_id, model_id)) = selector.split_once('/') else {
        return Ok(unsupported("selector 需要 provider/model"));
    };
    if provider_id.is_empty() || model_id.is_empty() {
        return Ok(unsupported("selector 需要 provider/model"));
    }
    let root = match read_root() {
        Ok(root) => root,
        Err(error) => return Ok(unsupported(&format!("读取 models.yml 失败：{error}"))),
    };
    let Some(provider) = parse_providers(&root)
        .into_iter()
        .find(|item| item.id == provider_id)
    else {
        return Ok(unsupported(
            "供应商不在 models.yml（可能是内置 OAuth 供应商）",
        ));
    };
    if provider.auth.as_deref() == Some("oauth") {
        return Ok(unsupported("OAuth 供应商无法用 API Key 探测"));
    }
    let api_key = provider.api_key.trim();
    if api_key.is_empty() {
        return Ok(unsupported("供应商没有配置 API Key"));
    }
    let model_api = provider
        .models
        .iter()
        .find(|model| model.id == model_id)
        .and_then(|model| model.api.clone())
        .filter(|value| !value.trim().is_empty());
    let api = model_api.unwrap_or_else(|| provider.api.clone());

    let client = crate::http::client_builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败：{e}"))?;
    let started = Instant::now();
    let response = match api.as_str() {
        "anthropic-messages" => {
            client
                .post(join_api_path(&provider.base_url, "/messages"))
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&serde_json::json!({
                    "model": model_id,
                    "max_tokens": 1,
                    "messages": [{ "role": "user", "content": "ping" }]
                }))
                .send()
                .await
        }
        "openai-completions" => {
            client
                .post(join_api_path(&provider.base_url, "/chat/completions"))
                .bearer_auth(api_key)
                .json(&serde_json::json!({
                    "model": model_id,
                    "max_tokens": 1,
                    "stream": false,
                    "messages": [{ "role": "user", "content": "ping" }]
                }))
                .send()
                .await
        }
        _ => {
            client
                .get(join_api_path(&provider.base_url, "/models"))
                .bearer_auth(api_key)
                .send()
                .await
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    Ok(match response {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let kind = classify_probe_status(Some(status));
            ProbeModelHealthResult {
                ok: kind == "ok",
                kind: kind.into(),
                status: Some(status),
                latency_ms,
                message: format!("HTTP {status}"),
            }
        }
        Err(error) => ProbeModelHealthResult {
            ok: false,
            kind: "transient".into(),
            status: None,
            latency_ms,
            message: format!("请求失败：{error}"),
        },
    })
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelsResult {
    pub ok: bool,
    pub message: String,
    /// 去重排序后的模型 id 清单
    pub models: Vec<String>,
    /// 其中属于生图端点的模型 id（OpenRouter 的 `/images/models` 补充而来）。
    /// 前端据此把模型级 `api` 直接填成生图协议，用户不必逐条手改。
    #[serde(default)]
    pub image_models: Vec<String>,
}

/// 兼容三种 `GET /models` 响应形态：`{data:[{id}]}` / `{models:[{id}|"id"]}` / 裸数组
fn collect_model_ids(payload: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let push = |entry: &Value, out: &mut Vec<String>| {
        let id = entry
            .as_str()
            .map(str::to_string)
            .or_else(|| {
                entry
                    .get(key("id"))
                    .and_then(|value| value.as_str())
                    .map(str::to_string)
            })
            .or_else(|| {
                entry
                    .get(key("name"))
                    .and_then(|value| value.as_str())
                    .map(str::to_string)
            });
        if let Some(id) = id {
            let trimmed = id.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
    };
    let candidates = payload
        .get(key("data"))
        .and_then(Value::as_sequence)
        .or_else(|| payload.get(key("models")).and_then(Value::as_sequence))
        .or_else(|| payload.as_sequence());
    if let Some(entries) = candidates {
        for entry in entries {
            push(entry, &mut out);
        }
    }
    out.sort();
    out.dedup();
    out
}

/// 「拉取模型」：GET {baseUrl}/models 读回供应商真实模型清单。
/// 预设里的模型名会滞后，这里以供应商接口为准；失败返回 ok=false 与原因。
#[tauri::command]
pub async fn list_provider_models(
    base_url: String,
    api_key: Option<String>,
    api: Option<String>,
) -> Result<ProviderModelsResult, String> {
    const MAX_MODELS: usize = 500;
    let base = base_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err("baseUrl 不能为空".into());
    }
    let client = crate::http::client_builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败：{e}"))?;

    let mut request = client.get(format!("{base}/models"));
    let anthropic =
        api.as_deref() == Some("anthropic-messages") || base.to_lowercase().contains("anthropic");
    if let Some(key) = api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        request = request.bearer_auth(key);
        if anthropic {
            request = request
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01");
        }
    }

    let response = request.send().await.map_err(|e| format!("请求失败：{e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Ok(ProviderModelsResult {
            ok: false,
            message: format!("HTTP {}（检查 baseUrl / API Key）", status.as_u16()),
            models: Vec::new(),
            image_models: Vec::new(),
        });
    }
    let payload: Value = response
        .json()
        .await
        .map_err(|e| format!("解析响应失败：{e}"))?;
    let mut models = collect_model_ids(&payload);

    // 生图模型不在 `/models` 里：OpenRouter 的 71 个生图模型只有 10 个同时出现在
    // `/models`（`gpt-image-2`、`seedream-4.5` 等只有 `/images/models` 才有）。
    // 不补这一步，用户在 OpenRouter 供应商下根本拉不到能生图的模型。
    // 该端点是 OpenRouter 专有，其它供应商返回 404 时静默忽略。
    let mut image_models: Vec<String> = Vec::new();
    if base.contains("openrouter") {
        match fetch_openrouter_image_models(&client, &base, api_key.as_deref()).await {
            Ok(ids) => image_models = ids,
            Err(reason) => log::info!("拉取 OpenRouter 生图模型失败（忽略）：{reason}"),
        }
        for id in &image_models {
            if !models.contains(id) {
                models.push(id.clone());
            }
        }
        models.sort();
    }

    models.truncate(MAX_MODELS);
    let message = if image_models.is_empty() {
        format!("{} 个模型", models.len())
    } else {
        format!(
            "{} 个模型（含 {} 个生图）",
            models.len(),
            image_models.len()
        )
    };
    log::info!("拉取供应商模型 base={base} → {message}");
    Ok(ProviderModelsResult {
        ok: true,
        message,
        models,
        image_models,
    })
}

/// OpenRouter 生图模型清单：`GET {base}/images/models`（只在该供应商上尝试）。
///
/// 该端点返回 `{data:[{id,…}]}`，与 `/models` 同形；缺失或非 2xx 时由调用方忽略。
async fn fetch_openrouter_image_models(
    client: &reqwest::Client,
    base: &str,
    api_key: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut request = client.get(format!("{base}/images/models"));
    if let Some(key) = api_key.map(str::trim).filter(|value| !value.is_empty()) {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|e| format!("请求失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    let payload: Value = response
        .json()
        .await
        .map_err(|e| format!("解析响应失败：{e}"))?;
    Ok(collect_model_ids(&payload))
}

/* ---------- 从其它工具的配置导入供应商 ---------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImportedProvider {
    /// 建议的供应商标识（来源文件里的键名 / 工具名）
    pub id: String,
    pub base_url: String,
    pub api_key: String,
    /// 识别到的模型 id 清单
    pub models: Vec<String>,
}

/// 各工具配置文件的默认路径（探测不到时前端引导「选择文件」导入）
fn default_tool_config_paths(source: &str) -> Vec<PathBuf> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()
        .map(PathBuf::from);
    let appdata = std::env::var("APPDATA").ok().map(PathBuf::from);
    let mut paths: Vec<PathBuf> = Vec::new();
    let Some(home) = home else { return paths };
    match source {
        "claudecode" => {
            paths.push(home.join(".claude").join("settings.json"));
            paths.push(home.join(".claude.json"));
        }
        "opencode" => {
            paths.push(home.join(".config").join("opencode").join("opencode.json"));
            paths.push(home.join(".config").join("opencode").join("opencode.jsonc"));
            paths.push(home.join("opencode.json"));
        }
        "omp" => {
            if let Some(path) = existing_models_path() {
                paths.push(path);
            }
        }
        // 以下工具配置路径无公开约定：探测常见位置，失败时由用户手动选择文件
        "zcode" => {
            if let Some(app) = &appdata {
                paths.push(app.join("com.zcode-assistant.app").join("providers.json"));
                paths.push(app.join("ZCode").join("config").join("providers.json"));
            }
        }
        "qoder" => {
            if let Some(app) = &appdata {
                paths.push(app.join("Qoder").join("settings.json"));
            }
            paths.push(home.join(".qoder").join("settings.json"));
        }
        "workbuddy" => {
            if let Some(app) = &appdata {
                paths.push(app.join("WorkBuddy").join("settings.json"));
            }
            paths.push(home.join(".workbuddy").join("settings.json"));
        }
        _ => {}
    }
    paths
}

/// 去掉 JSONC 注释（// 与 /* */），保留字符串字面量内的内容
fn strip_jsonc_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut in_string = false;
    let mut escaped = false;
    while let Some(current) = chars.next() {
        if in_string {
            out.push(current);
            if escaped {
                escaped = false;
            } else if current == '\\' {
                escaped = true;
            } else if current == '"' {
                in_string = false;
            }
            continue;
        }
        if current == '"' {
            in_string = true;
            out.push(current);
            continue;
        }
        if current == '/' {
            match chars.peek() {
                Some('/') => {
                    for skipped in chars.by_ref() {
                        if skipped == '\n' {
                            out.push('\n');
                            break;
                        }
                    }
                    continue;
                }
                Some('*') => {
                    chars.next();
                    let mut previous = ' ';
                    for skipped in chars.by_ref() {
                        if previous == '*' && skipped == '/' {
                            break;
                        }
                        previous = skipped;
                    }
                    continue;
                }
                _ => {}
            }
        }
        out.push(current);
    }
    out
}

/// 强语义 URL 键（命中即认定为 baseUrl）；弱语义 "url" 单列，只作回退
const STRONG_URL_MARKS: [&str; 4] = ["baseurl", "base_url", "apibase", "endpoint"];
const KEY_MARKS: [&str; 6] = [
    "apikey",
    "api_key",
    "authtoken",
    "auth_token",
    "token",
    "key",
];

fn looks_like_url(text: &str) -> bool {
    text.starts_with("http://") || text.starts_with("https://")
}

/// 从 JSON 对象字段里按键名启发式提取 baseUrl / apiKey。
/// URL 分两档匹配：先找强语义键（baseUrl / apiBase / endpoint），都没有再退到
/// 宽泛的 "url"——避免 download_url / docs_url 之类的字段抢先占位。
fn extract_pair(map: &serde_json::Map<String, serde_json::Value>) -> (String, String) {
    let mut base_url = String::new();
    let mut fallback_url = String::new();
    let mut api_key = String::new();
    for (key, value) in map {
        let Some(text) = value.as_str() else { continue };
        let lower = key.to_lowercase();
        if base_url.is_empty() && looks_like_url(text) {
            if STRONG_URL_MARKS.iter().any(|mark| lower.contains(mark)) {
                base_url = text.to_string();
            } else if fallback_url.is_empty() && lower.contains("url") {
                fallback_url = text.to_string();
            }
        }
        if api_key.is_empty() && KEY_MARKS.iter().any(|mark| lower.contains(mark)) {
            // 命中面宽（如 "key"），只收看起来像密钥的值（避免把注释字段当密钥）
            if text.len() >= 8 && !text.contains(' ') {
                api_key = text.to_string();
            }
        }
    }
    if base_url.is_empty() {
        base_url = fallback_url;
    }
    (base_url, api_key)
}

/// env 风格字段（Claude Code 的 settings.json）：ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN
fn extract_env_pair(map: &serde_json::Map<String, serde_json::Value>) -> (String, String) {
    let Some(env) = map.get("env").and_then(|value| value.as_object()) else {
        return (String::new(), String::new());
    };
    let mut base_url = String::new();
    let mut api_key = String::new();
    for (key, value) in env {
        let Some(text) = value.as_str() else { continue };
        let upper = key.to_uppercase();
        if base_url.is_empty() && upper.contains("BASE_URL") && looks_like_url(text) {
            base_url = text.to_string();
        } else if api_key.is_empty() && (upper.contains("AUTH_TOKEN") || upper.contains("API_KEY"))
        {
            api_key = text.to_string();
        }
    }
    (base_url, api_key)
}

/// models 节点 → 模型 id 清单（数组：字符串或 {id|name}；对象：键为 id）
fn collect_json_models(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                match item {
                    serde_json::Value::String(text) => out.push(text.clone()),
                    serde_json::Value::Object(map) => {
                        let id = map
                            .get("id")
                            .or_else(|| map.get("name"))
                            .and_then(|value| value.as_str());
                        if let Some(id) = id {
                            out.push(id.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        serde_json::Value::Object(map) => {
            for key in map.keys() {
                out.push(key.clone());
            }
        }
        _ => {}
    }
}

/// 递归启发式提取：对象里带 url/key 字段（或 models 节点）即视为一个供应商候选；
/// 子对象键名作为下一层 owner（provider 嵌套映射能按供应商标识分组）。
fn extract_json_providers(
    value: &serde_json::Value,
    owner: &str,
    out: &mut Vec<ImportedProvider>,
    depth: usize,
) {
    if depth > 8 {
        return;
    }
    match value {
        serde_json::Value::Object(map) => {
            let (direct_url, direct_key) = extract_pair(map);
            let (env_url, env_key) = extract_env_pair(map);
            let base_url = if direct_url.is_empty() {
                env_url
            } else {
                direct_url
            };
            let api_key = if direct_key.is_empty() {
                env_key
            } else {
                direct_key
            };
            let mut models: Vec<String> = Vec::new();
            if let Some(models_node) = map.get("models") {
                collect_json_models(models_node, &mut models);
            }
            if !base_url.is_empty() || !api_key.is_empty() || !models.is_empty() {
                out.push(ImportedProvider {
                    id: if owner.is_empty() {
                        "imported".to_string()
                    } else {
                        owner.to_string()
                    },
                    base_url,
                    api_key,
                    models,
                });
            }
            for (key, child) in map {
                let child_owner = match key.as_str() {
                    // 透明容器：不改变归属名
                    "env" | "options" | "config" | "settings" | "provider" | "providers"
                    | "npm" => owner.to_string(),
                    _ => {
                        if owner.is_empty() || owner == "imported" {
                            key.clone()
                        } else {
                            owner.to_string()
                        }
                    }
                };
                match child {
                    serde_json::Value::Object(_) | serde_json::Value::Array(_) => {
                        extract_json_providers(child, &child_owner, out, depth + 1);
                    }
                    _ => {}
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                extract_json_providers(item, owner, out, depth + 1);
            }
        }
        _ => {}
    }
}

fn dedup_imported(mut providers: Vec<ImportedProvider>) -> Vec<ImportedProvider> {
    providers.retain(|provider| {
        !provider.base_url.is_empty() || !provider.api_key.is_empty() || !provider.models.is_empty()
    });
    let mut seen = std::collections::HashSet::new();
    providers.retain(|provider| {
        seen.insert((
            provider.id.clone(),
            provider.base_url.clone(),
            provider.api_key.clone(),
        ))
    });
    // id 冲突加序号：先固定 base 再逐个试候选（不能用 while used.insert 递增，
    // 那样每轮插入的都是新 key、永远成功，会无限循环）
    let mut used = std::collections::HashSet::new();
    for provider in &mut providers {
        if !used.insert(provider.id.clone()) {
            let base = provider.id.clone();
            let mut index = 2;
            loop {
                let candidate = format!("{base}-{index}");
                if used.insert(candidate.clone()) {
                    provider.id = candidate;
                    break;
                }
                index += 1;
                if index > 1000 {
                    break; // 理论到不了：防御性上限
                }
            }
        }
    }
    providers.truncate(20);
    providers
}

/// 从其它工具的配置文件导入供应商（claudecode / opencode / zcode / omp / qoder / workbuddy）。
/// `path` 缺省时按各工具的默认路径探测；omp 也支持指定导出的 models.yml。
#[tauri::command]
pub async fn import_provider_config(
    source: String,
    path: Option<String>,
) -> Result<Vec<ImportedProvider>, String> {
    let candidates: Vec<PathBuf> = match path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(picked) => vec![PathBuf::from(picked)],
        None => default_tool_config_paths(&source),
    };
    let file = candidates
        .iter()
        .find(|candidate| candidate.is_file())
        .ok_or("未找到该工具的配置文件，请改用「选择文件」导入")?;
    let text = fs::read_to_string(file).map_err(|e| format!("读取配置文件失败：{e}"))?;
    let looks_yaml = matches!(
        file.extension().and_then(|ext| ext.to_str()),
        Some("yml") | Some("yaml")
    );
    let json_root: serde_json::Value = if looks_yaml {
        let yaml: Value =
            serde_yaml::from_str(&text).map_err(|e| format!("解析 YAML 失败：{e}"))?;
        serde_json::to_value(&yaml).map_err(|e| format!("转换 YAML 失败：{e}"))?
    } else {
        let cleaned = strip_jsonc_comments(&text);
        serde_json::from_str(&cleaned).map_err(|e| format!("解析配置文件失败：{e}"))?
    };
    let mut providers: Vec<ImportedProvider> = Vec::new();
    extract_json_providers(&json_root, "", &mut providers, 0);
    let providers = dedup_imported(providers);
    if providers.is_empty() {
        return Err("配置文件里没找到可识别的供应商信息（baseUrl / API Key / 模型清单）".into());
    }
    log::info!(
        "从 {source} 导入供应商配置（{}）：{} 个候选",
        file.display(),
        providers.len()
    );
    Ok(providers)
}

/// 导入/导出路径只收模型配置文件的后缀（路径本身来自前端文件对话框，
/// 但前端被注入时这层白名单能挡住「导出到任意可执行文件 / 读取任意文件」）
fn validate_config_file_path(path: &str, label: &str) -> Result<(), String> {
    let suffix = std::path::Path::new(path.trim())
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(suffix.as_str(), "yml" | "yaml" | "json") {
        return Err(format!("{label}只支持 .yml / .yaml / .json 文件"));
    }
    Ok(())
}

/// 导出 models.yml 到指定路径（原样备份；尚无配置时写出空骨架）
fn export_models_config_impl(path: String) -> Result<(), String> {
    validate_config_file_path(&path, "导出目标")?;
    let source = models_path().ok_or("无法定位用户主目录")?;
    if source.exists() {
        std::fs::copy(&source, &path)
            .map(|_| ())
            .map_err(|e| format!("导出失败：{e}"))?;
    } else {
        std::fs::write(&path, "providers: {}\n").map_err(|e| format!("导出失败：{e}"))?;
    }
    log::info!("模型配置已导出到 {path}");
    Ok(())
}

#[tauri::command]
pub async fn export_models_config(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || export_models_config_impl(path))
        .await
        .map_err(|e| format!("模型配置导出任务失败：{e}"))?
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub imported: usize,
    pub file: String,
}

/// 从文件导入 providers（JSON / YAML 皆可，形如 {providers: {id: {...}}}），同名覆盖。
/// 兼容 zcode-assistant 导出的 Pi models.json（同为 providers 映射）。
fn import_models_config_impl(path: String) -> Result<ImportSummary, String> {
    validate_config_file_path(&path, "导入文件")?;
    let text = fs::read_to_string(&path).map_err(|e| format!("读取失败：{e}"))?;
    // YAML 1.2 是 JSON 的超集：两种格式统一按 YAML 解析
    let value: Value = serde_yaml::from_str(&text).map_err(|e| format!("文件解析失败：{e}"))?;
    let Some(imported) = value.get(key("providers")).and_then(Value::as_mapping) else {
        return Err("文件缺少 providers 节点（不是模型配置文件）".into());
    };

    let mut imported = imported.clone();
    // 导入的文件多半来自别处（导出备份 / 其它工具），可能带着会 400 的 minimax 配置：
    // 与保存路径同一道防护，避免「导入即坏」
    for (provider_key, node) in imported.iter_mut() {
        let provider_id = provider_key.as_str().unwrap_or_default().to_string();
        let Some(models) = node.get_mut(key("models")).and_then(Value::as_sequence_mut) else {
            continue;
        };
        for model in models.iter_mut() {
            let Some(map) = model.as_mapping_mut() else {
                continue;
            };
            let id = as_str(map.get(key("id")));
            if !id.is_empty() {
                ensure_minimax_effort_guard(&provider_id, &id, map);
            }
        }
    }

    let count = with_models_write(move || {
        let mut root = read_root()?;
        if !root.is_mapping() {
            root = Value::Mapping(Mapping::new());
        }
        let root_map = root.as_mapping_mut().ok_or("根节点必须是映射")?;
        let providers_key = key("providers");
        if !root_map
            .get(&providers_key)
            .map(Value::is_mapping)
            .unwrap_or(false)
        {
            root_map.insert(providers_key.clone(), Value::Mapping(Mapping::new()));
        }
        let providers = root_map
            .get_mut(&providers_key)
            .and_then(Value::as_mapping_mut)
            .ok_or("providers 节点必须是映射")?;

        let mut count = 0usize;
        for (id, node) in imported.iter() {
            if node.as_mapping().is_some() {
                providers.insert(id.clone(), node.clone());
                count += 1;
            }
        }
        if count == 0 {
            return Err("文件中没有可导入的供应商".into());
        }
        write_root(&root)?;
        Ok(count)
    })?;
    log::info!("模型配置导入完成：{count} 个供应商（{path}）");
    Ok(ImportSummary {
        imported: count,
        file: path,
    })
}

#[tauri::command]
pub async fn import_models_config(path: String) -> Result<ImportSummary, String> {
    tauri::async_runtime::spawn_blocking(move || import_models_config_impl(path))
        .await
        .map_err(|e| format!("模型配置导入任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// headers / thinking 必须完整往返：UI 保存走 parse → 映射 → 落盘，
    /// 任何一环丢字段都会把「ZCode 同款通道」写出的配置悄悄剥掉。
    #[test]
    fn headers_and_thinking_round_trip_through_provider_mapping() {
        let yaml = serde_yaml::from_str::<Value>(
            r#"
providers:
  zhipu-coding-plan:
    baseUrl: https://open.bigmodel.cn/api/anthropic
    apiKey: k
    api: anthropic-messages
    headers:
      http-referer: https://zcode.z.ai
      x-zcode-agent: glm
    models:
    - id: glm-5.3
      alias: glm-5.3
      contextWindow: 1310720
      maxTokens: 131072
      reasoning: true
      thinking:
        mode: anthropic-adaptive
        efforts: [low, medium, high, max]
        defaultLevel: max
      input: [text]
      supportsTools: true
"#,
        )
        .unwrap();
        let providers = parse_providers(&yaml);
        assert_eq!(providers.len(), 1);
        let provider = &providers[0];
        assert_eq!(
            provider.headers.get("x-zcode-agent").map(String::as_str),
            Some("glm")
        );
        let thinking = provider.models[0].thinking.as_ref().unwrap();
        assert_eq!(
            thinking.get("mode").and_then(serde_json::Value::as_str),
            Some("anthropic-adaptive")
        );

        let rendered = provider_to_mapping(provider, None);
        let headers = rendered
            .get(key("headers"))
            .and_then(Value::as_mapping)
            .unwrap();
        assert_eq!(
            headers.get(key("http-referer")).and_then(Value::as_str),
            Some("https://zcode.z.ai")
        );
        let model = rendered
            .get(key("models"))
            .and_then(Value::as_sequence)
            .unwrap()[0]
            .as_mapping()
            .unwrap();
        let thinking = model.get(key("thinking")).unwrap();
        assert_eq!(
            thinking.get("defaultLevel").and_then(Value::as_str),
            Some("max")
        );
    }

    /// 没 headers 的供应商不能写出一个空的 headers 映射进文件
    #[test]
    fn provider_without_headers_writes_no_headers_key() {
        let provider = CustomProviderEntry {
            id: "p".into(),
            alias: "p".into(),
            base_url: "https://api.example.com/v1".into(),
            api_key: "k".into(),
            api: "openai-completions".into(),
            auth_header: false,
            auth: None,
            headers: Default::default(),
            models: vec![],
        };
        let rendered = provider_to_mapping(&provider, None);
        assert!(rendered.get(key("headers")).is_none());
    }

    /// 显式配置的 `auth` 模式必须原样写回：omp 在 anthropic-messages 下靠它区分
    /// 「按 API Key 发 x-api-key」与「OAuth 形态只发 Authorization」，写侧早先
    /// 无条件写 none/删键会把用户配置抹掉（2026-10-11 实测：转发器因收不到
    /// x-api-key 而 401）。
    #[test]
    fn explicit_auth_mode_survives_roundtrip() {
        let provider = CustomProviderEntry {
            id: "p".into(),
            alias: "p".into(),
            base_url: "http://127.0.0.1:48770/p/anthropic".into(),
            api_key: "k".into(),
            api: "anthropic-messages".into(),
            auth_header: false,
            auth: Some("apiKey".into()),
            headers: Default::default(),
            models: vec![],
        };
        let rendered = provider_to_mapping(&provider, None);
        assert_eq!(
            rendered.get(key("auth")).and_then(Value::as_str),
            Some("apiKey"),
            "显式 auth 模式被写侧抹掉了"
        );

        // 无 key 且未显式声明：回落到 none（omp 需要它才不拒该供应商）
        let anon = CustomProviderEntry {
            api_key: String::new(),
            auth: None,
            ..provider
        };
        let rendered = provider_to_mapping(&anon, None);
        assert_eq!(
            rendered.get(key("auth")).and_then(Value::as_str),
            Some("none")
        );

        // 有 key 且未显式声明：不写 auth，交给 omp 按协议默认推导
        let derived = CustomProviderEntry {
            auth: None,
            ..anon.clone()
        };
        let derived = CustomProviderEntry {
            api_key: "k".into(),
            ..derived
        };
        let rendered = provider_to_mapping(&derived, None);
        assert!(
            rendered.get(key("auth")).is_none(),
            "不该凭空写一个 auth 出来"
        );
    }

    /// deepseek 系模型写入时自动带上 think 防护 compat（删了重加也不丢）；
    /// 用户显式写过的 pattern 不覆盖；非 deepseek 模型不动。
    #[test]
    fn deepseek_models_get_think_guard_and_respect_explicit_compat() {
        let model = CustomModelEntry {
            id: "deepseek-v4.1-flash".into(),
            alias: "deepseek-v4.1-flash".into(),
            name: "deepseek".into(),
            reasoning: true,
            supports_tools: true,
            ..Default::default()
        };
        // 新写入（含「删除模型 → 保存 → 再新增」场景：existing 里没有该条目）
        let map = model_to_mapping("wu-gateway", &model, None);
        let compat = map
            .get(key("compat"))
            .and_then(Value::as_mapping)
            .expect("deepseek 模型应自动获得 compat");
        assert_eq!(
            compat
                .get(key("streamMarkupHealingPattern"))
                .and_then(Value::as_str),
            Some("thinking")
        );

        // 旧条目手写了 dsml：保留用户选择
        let mut old_compat = Mapping::new();
        old_compat.insert(
            key("streamMarkupHealingPattern"),
            Value::String("dsml".into()),
        );
        let mut existing = Mapping::new();
        existing.insert(key("id"), Value::String("deepseek-v4.1-flash".into()));
        existing.insert(key("compat"), Value::Mapping(old_compat));
        let map = model_to_mapping("wu-gateway", &model, Some(&existing));
        let compat = map.get(key("compat")).and_then(Value::as_mapping).unwrap();
        assert_eq!(
            compat
                .get(key("streamMarkupHealingPattern"))
                .and_then(Value::as_str),
            Some("dsml"),
            "显式指定的 pattern 不能被覆盖"
        );

        // 旧条目 compat 只有别的键：补 pattern 且保留原键
        let mut old_compat = Mapping::new();
        old_compat.insert(key("extraBody"), Value::String("x".into()));
        let mut existing = Mapping::new();
        existing.insert(key("id"), Value::String("deepseek-v4.1-flash".into()));
        existing.insert(key("compat"), Value::Mapping(old_compat));
        let map = model_to_mapping("wu-gateway", &model, Some(&existing));
        let compat = map.get(key("compat")).and_then(Value::as_mapping).unwrap();
        assert_eq!(
            compat.get(key("extraBody")).and_then(Value::as_str),
            Some("x")
        );
        assert_eq!(
            compat
                .get(key("streamMarkupHealingPattern"))
                .and_then(Value::as_str),
            Some("thinking")
        );

        // 非 deepseek 模型不注入
        let other = CustomModelEntry {
            id: "glm-5.3".into(),
            alias: "glm-5.3".into(),
            ..Default::default()
        };
        let map = model_to_mapping("wu-gateway", &other, None);
        assert!(
            map.get(key("compat")).is_none(),
            "非 deepseek 模型不应被注入 compat"
        );

        // id 大小写不敏感（DeepSeek-V4 之类写法）
        let cased = CustomModelEntry {
            id: "DeepSeek-V4".into(),
            alias: "DeepSeek-V4".into(),
            ..Default::default()
        };
        let map = model_to_mapping("wu-gateway", &cased, None);
        assert!(
            map.get(key("compat")).and_then(Value::as_mapping).is_some(),
            "id 匹配应大小写不敏感"
        );
    }

    /// minimax 官方供应商的 m2/m3 模型写入时自动补恒等 reasoningEffortMap：
    /// omp 内置规则会把 low/medium/high 映射成线值 "adaptive"，而 MiniMax API 拒收。
    /// 判定必须与 omp 规则同范围：网关供应商与 M3.1（另有精确规则）都不注入。
    #[test]
    fn minimax_models_get_identity_effort_map_only_on_affected_scope() {
        let m3 = CustomModelEntry {
            id: "MiniMax-M3".into(),
            alias: "MiniMax-M3".into(),
            reasoning: true,
            ..Default::default()
        };
        let map = model_to_mapping("minimax", &m3, None);
        let effort = map
            .get(key("compat"))
            .and_then(Value::as_mapping)
            .and_then(|compat| compat.get(key("reasoningEffortMap")))
            .and_then(Value::as_mapping)
            .expect("minimax 官方供应商的 M3 应补 reasoningEffortMap");
        for level in ["low", "medium", "high"] {
            assert_eq!(
                effort.get(key(level)).and_then(Value::as_str),
                Some(level),
                "{level} 应映射为恒等"
            );
        }
        assert!(effort.get(key("xhigh")).is_none(), "未受影响的档位不应写入");

        // 同 id 挂在第三方网关下：omp 不套用该规则，补映射反而会改掉网关语义
        let map = model_to_mapping("wu-gateway", &m3, None);
        assert!(
            map.get(key("compat")).is_none(),
            "网关供应商不应被注入 minimax 映射"
        );

        // M3.1 有更精确的规则，本就发合法档位
        let m31 = CustomModelEntry {
            id: "MiniMax-M3.1-Flash-Preview".into(),
            alias: "MiniMax-M3.1-Flash-Preview".into(),
            ..Default::default()
        };
        let map = model_to_mapping("minimax", &m31, None);
        let effort = map
            .get(key("compat"))
            .and_then(Value::as_mapping)
            .and_then(|compat| compat.get(key("reasoningEffortMap")))
            .and_then(Value::as_mapping)
            .expect("M3.1 命中 m3 家族片段，同样补映射（恒等，无副作用）");
        assert_eq!(
            effort.get(key("high")).and_then(Value::as_str),
            Some("high")
        );

        // 非 minimax 模型不受影响
        let glm = CustomModelEntry {
            id: "glm-5.3".into(),
            alias: "glm-5.3".into(),
            ..Default::default()
        };
        let map = model_to_mapping("zhipu-coding-plan", &glm, None);
        assert!(map.get(key("compat")).is_none());

        // 用户显式写过的映射不覆盖
        let mut user_compat = Mapping::new();
        let mut user_map = Mapping::new();
        user_map.insert(key("high"), Value::String("max".into()));
        user_compat.insert(key("reasoningEffortMap"), Value::Mapping(user_map));
        let mut existing = Mapping::new();
        existing.insert(key("id"), Value::String("MiniMax-M3".into()));
        existing.insert(key("compat"), Value::Mapping(user_compat));
        let map = model_to_mapping("minimax", &m3, Some(&existing));
        let effort = map
            .get(key("compat"))
            .and_then(Value::as_mapping)
            .and_then(|compat| compat.get(key("reasoningEffortMap")))
            .and_then(Value::as_mapping)
            .unwrap();
        assert_eq!(
            effort.get(key("high")).and_then(Value::as_str),
            Some("max"),
            "用户显式映射不能被覆盖"
        );
        assert!(effort.get(key("low")).is_none(), "不应混入我们的恒等档位");
    }

    /// 启动修复：历史配置里已有的 minimax 模型要补上映射；幂等（第二次跑 0 处改动）
    #[test]
    fn heal_minimax_effort_map_backfills_existing_and_is_idempotent() {
        let mut root = serde_yaml::from_str::<Value>(
            r#"
providers:
  minimax:
    baseUrl: https://api.minimaxi.com/v1
    models:
    - id: MiniMax-M3
      alias: MiniMax-M3
    - id: MiniMax-M2.5
      alias: MiniMax-M2.5
  wu-gateway:
    baseUrl: https://gateway.example.com/v1
    models:
    - id: minimax-m3
      alias: minimax-m3
"#,
        )
        .unwrap();

        let changed = heal_minimax_effort_map(&mut root);
        assert_eq!(changed, 2, "只补 minimax 官方供应商下的两条");

        let providers = root
            .get(key("providers"))
            .and_then(Value::as_mapping)
            .unwrap();
        let minimax_models = providers
            .get(key("minimax"))
            .and_then(|node| node.get(key("models")))
            .and_then(Value::as_sequence)
            .unwrap();
        for model in minimax_models {
            let effort = model
                .get(key("compat"))
                .and_then(Value::as_mapping)
                .and_then(|compat| compat.get(key("reasoningEffortMap")))
                .and_then(Value::as_mapping)
                .expect("历史条目应被补上映射");
            assert_eq!(
                effort.get(key("high")).and_then(Value::as_str),
                Some("high")
            );
        }

        let gateway_models = providers
            .get(key("wu-gateway"))
            .and_then(|node| node.get(key("models")))
            .and_then(Value::as_sequence)
            .unwrap();
        assert!(
            gateway_models[0].get(key("compat")).is_none(),
            "网关下的同名模型不该被改"
        );

        // 幂等：已补过的配置再跑一次没有改动
        assert_eq!(heal_minimax_effort_map(&mut root), 0);
    }

    /// 导入路径不走 model_to_mapping，必须自带同一道防护：否则导入一份含
    /// minimax M3 的备份，回到「每次请求 400」的状态。
    #[test]
    fn import_applies_minimax_effort_guard_to_imported_providers() {
        let mut imported: serde_yaml::Mapping = serde_yaml::from_str(
            r#"
minimax:
  baseUrl: https://api.minimaxi.com/v1
  api: openai-completions
  models:
  - id: MiniMax-M3
    alias: MiniMax-M3
wu-gateway:
  baseUrl: https://gateway.example.com/v1
  models:
  - id: minimax-m3
    alias: minimax-m3
"#,
        )
        .unwrap();

        // 复刻 import_models_config_impl 里的循环
        for (provider_key, node) in imported.iter_mut() {
            let provider_id = provider_key.as_str().unwrap_or_default().to_string();
            let Some(models) = node.get_mut(key("models")).and_then(Value::as_sequence_mut) else {
                continue;
            };
            for model in models.iter_mut() {
                let Some(map) = model.as_mapping_mut() else {
                    continue;
                };
                let id = as_str(map.get(key("id")));
                if !id.is_empty() {
                    ensure_minimax_effort_guard(&provider_id, &id, map);
                }
            }
        }

        let minimax = imported
            .get(key("minimax"))
            .and_then(Value::as_mapping)
            .unwrap();
        let model = minimax
            .get(key("models"))
            .and_then(Value::as_sequence)
            .unwrap()[0]
            .as_mapping()
            .unwrap();
        let effort = model
            .get(key("compat"))
            .and_then(Value::as_mapping)
            .and_then(|compat| compat.get(key("reasoningEffortMap")))
            .and_then(Value::as_mapping)
            .expect("导入的 minimax M3 应被补上映射");
        assert_eq!(
            effort.get(key("high")).and_then(Value::as_str),
            Some("high")
        );

        let gateway = imported
            .get(key("wu-gateway"))
            .and_then(Value::as_mapping)
            .unwrap();
        let gateway_model = gateway
            .get(key("models"))
            .and_then(Value::as_sequence)
            .unwrap()[0]
            .as_mapping()
            .unwrap();
        assert!(
            gateway_model.get(key("compat")).is_none(),
            "网关下的同名模型不动"
        );
    }

    /// 开关关掉后的回写：原有 headers 键要被移除，thinking 要从模型上消失
    #[test]
    fn disabling_removes_existing_headers_and_thinking() {
        let existing_yaml = serde_yaml::from_str::<Value>(
            r#"
providers:
  p:
    baseUrl: https://open.bigmodel.cn/api/anthropic
    apiKey: k
    api: anthropic-messages
    headers:
      x-zcode-agent: glm
    models:
    - id: m
      alias: m
      thinking:
        mode: anthropic-adaptive
"#,
        )
        .unwrap();
        let existing = existing_yaml
            .get(key("providers"))
            .and_then(|p| p.get(key("p")))
            .and_then(Value::as_mapping)
            .cloned()
            .unwrap();
        let mut provider = parse_providers(&existing_yaml).remove(0);
        provider.headers.clear();
        provider.models[0].thinking = None;
        provider.api = "openai-completions".into();
        let rendered = provider_to_mapping(&provider, Some(&existing));
        assert!(
            rendered.get(key("headers")).is_none(),
            "关闭后残留 headers 键会变成无效配置"
        );
        let model = rendered
            .get(key("models"))
            .and_then(Value::as_sequence)
            .unwrap()[0]
            .as_mapping()
            .unwrap();
        assert!(
            model.get(key("thinking")).is_none(),
            "关闭后残留 thinking 会被 omp 拒绝（efforts 缺失）"
        );
    }

    /// 模型级 api：生图 / 语音模型的唯一落盘通道，必须能写能读能清
    #[test]
    fn model_level_api_round_trips_and_clears() {
        let existing_yaml = serde_yaml::from_str::<Value>(
            r#"
providers:
  or:
    baseUrl: https://openrouter.ai/api/v1
    apiKey: k
    api: openai-completions
    models:
    - id: google/gemini-2.5-flash-image
      alias: nano-banana
      api: openrouter-images
"#,
        )
        .unwrap();
        let existing = existing_yaml
            .get(key("providers"))
            .and_then(|p| p.get(key("or")))
            .and_then(Value::as_mapping)
            .cloned()
            .unwrap();
        let mut provider = parse_providers(&existing_yaml).remove(0);
        assert_eq!(provider.models[0].api.as_deref(), Some("openrouter-images"));

        // 原样回写：api 必须在 MANAGED_MODEL_KEYS 里，否则会被当作未知键重复插入
        let rendered = provider_to_mapping(&provider, Some(&existing));
        let model = rendered
            .get(key("models"))
            .and_then(Value::as_sequence)
            .unwrap()[0]
            .as_mapping()
            .unwrap();
        assert_eq!(
            model.get(key("api")).and_then(Value::as_str),
            Some("openrouter-images")
        );

        // 改成对话模型（清空 api）后，文件里的 api 必须消失，否则 omp 仍按生图协议走
        provider.models[0].api = None;
        let rendered = provider_to_mapping(&provider, Some(&existing));
        let model = rendered
            .get(key("models"))
            .and_then(Value::as_sequence)
            .unwrap()[0]
            .as_mapping()
            .unwrap();
        assert!(
            model.get(key("api")).is_none(),
            "清空后残留 api 会让模型仍是生图类型"
        );
    }
}

#[cfg(test)]
mod probe_tests {
    use super::{classify_probe_status, join_api_path};

    #[test]
    fn probe_status_classification_covers_recovery_and_terminal_cases() {
        assert_eq!(classify_probe_status(Some(200)), "ok");
        assert_eq!(classify_probe_status(Some(204)), "ok");
        assert_eq!(classify_probe_status(Some(401)), "auth");
        assert_eq!(classify_probe_status(Some(403)), "auth");
        assert_eq!(classify_probe_status(Some(429)), "rate-limit");
        assert_eq!(classify_probe_status(Some(500)), "transient");
        assert_eq!(classify_probe_status(Some(503)), "transient");
        assert_eq!(classify_probe_status(None), "transient");
    }

    #[test]
    fn probe_api_path_keeps_existing_v1_prefix() {
        assert_eq!(
            join_api_path("https://api.example.com/v1", "/chat/completions"),
            "https://api.example.com/v1/chat/completions"
        );
        assert_eq!(
            join_api_path("https://api.example.com/v1/", "/messages"),
            "https://api.example.com/v1/messages"
        );
        assert_eq!(
            join_api_path("https://api.example.com", "/models"),
            "https://api.example.com/v1/models"
        );
    }

    #[test]
    fn effective_models_cwd_drops_missing_or_blank_paths() {
        use super::effective_models_cwd;
        let existing = std::env::temp_dir();
        let existing_str = existing.to_string_lossy().into_owned();
        assert_eq!(effective_models_cwd(Some(&existing_str)), Some(existing_str.as_str()));
        assert_eq!(effective_models_cwd(None), None);
        assert_eq!(effective_models_cwd(Some("   ")), None);
        assert_eq!(
            effective_models_cwd(Some("Z:/definitely-missing-ompdesktop-models-cwd-xyz")),
            None
        );
    }
}
