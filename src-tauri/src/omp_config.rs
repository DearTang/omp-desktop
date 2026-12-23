//! omp 全局设置（`~/.omp/agent/config.yml`）的可视化读写。
//!
//! 与 `models.yml` 的分工：这里管的是 omp settings 层——模型角色（modelRoles）、
//! 界面（theme / symbolPreset）、行为（memory.backend / tools.approvalMode / startup.*）、
//! Web 搜索（web_search.enabled）等；models.yml 管自定义模型与供应商定义。
//!
//! 写回策略与其余能力页一致：读整份 YAML → 只改桌面端表单覆盖的键 → 全量写回；
//! 表单未涉及的键（hooks / tui / statusLine / 各工具开关等）原样保留。
//! 注意 serde_yaml 是全量重序列化，注释与原有格式会丢失（UI 已就此提示），
//! 因此额外提供 `write_omp_config_raw` 让高级用户直接覆盖整份文本。
//!
//! 生效时机：omp 在**启动时**读取配置（无热加载），保存后新会话才生效。
//!
//! 除上述固定表单外，还提供「全量设置浏览器」所需的两条命令：
//! `list_omp_config_entries` 直接解析 `omp config list`（分组 / 类型 / 枚举值都来自 omp 自己），
//! `save_omp_config_entries` 按 dotted key 写回任意键，从而覆盖 omp 支持的**全部**设置项，
//! 而不是把表单字段写死在桌面端（omp 每次升级新增的设置项无需改动本文件）。
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};

use crate::file_storage::{
    atomic_write, backup_before_write, config_path_in, content_revision, existing_config_path_in,
};

/* ---------- 与前端交换的类型 ---------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpConfigSnapshot {
    /// 全局配置绝对路径（不存在时为将要创建的目标路径）
    pub path: String,
    pub exists: bool,
    /// 原始 YAML 文本（高级编辑器用）
    pub raw: String,
    /// `raw` 那一刻的磁盘内容指纹（SHA-256 前 16 位）。整份覆盖写回时回传做
    /// 乐观并发检测：指纹变了说明文件在打开之后被外部改过（另一窗口、手改、
    /// omp CLI 自己写），此时覆盖会把那些改动无声吞掉，必须让用户先重新读取。
    /// 文件不存在时为空串 = 无基线，首次创建不做冲突判定。
    pub raw_revision: String,
    /// modelRoles：角色名 → 模型 selector
    pub model_roles: BTreeMap<String, String>,
    /// global | project（空 = 未设置，按 omp 默认 global）
    pub model_role_storage: String,
    pub theme_dark: String,
    pub theme_light: String,
    /// unicode | nerd | ascii
    pub symbol_preset: String,
    /// off | local | hindsight | mnemopi
    pub memory_backend: String,
    /// always-ask | write | yolo
    pub approval_mode: String,
    /// `marketplace.autoUpdate`：off | notify | auto（空 = 未设置，走 omp 默认 notify）。
    /// 默认值 notify 只写 omp debug log、TUI 不显示，桌面端提供显式设置入口。
    pub marketplace_auto_update: String,
    pub startup_quiet: Option<bool>,
    pub startup_show_splash: Option<bool>,
    /// `web_search.enabled`：None = 未显式设置（omp 默认 true）。
    pub web_search_enabled: Option<bool>,
    /// `enabledModels` 白名单（空 = 未设置，全部模型可用）。
    /// 会话侧（RPC get_available_models / set_model）按它过滤；空列表写回时删除该键。
    pub enabled_models: Vec<String>,
    /// `task.maxConcurrency`：单会话内可并发的子智能体数上限（未设置为 None）。
    /// 桌面端会话在未设置时经 `--config` overlay 注入默认 5（omp 引擎原生默认 32）。
    /// 引擎侧是 session 级信号量——「每个会话各算一份」，多开会话的总并发是该值的倍数。
    pub task_max_concurrency: Option<u64>,
    /// `task.perCallModel`（18.14.2+）：off | eval | on。
    /// 任务项或 eval `agent()`/`workpool()` 能否指定单个模型。
    pub task_per_call_model: String,
    /// `task.maxEffort`：子智能体思考档位上限（minimal..max）。
    pub task_max_effort: String,
    /// `mcp.namespaceThreshold`（19.8.2+）：MCP 服务器工具数超过该值就聚合为一个
    /// `mcp-<server>` 命名空间命令（0 = 禁用聚合）。None = 未设置（omp 默认 12）。
    pub mcp_namespace_threshold: Option<u64>,
    /// `hindsight.globalScope`（18.16.0+）：记忆能否存成 global 作用域供所有项目召回。
    /// 需要 hindsight.scoping 为 global 或 per-project-tagged 才真正生效。
    /// `None` = 未设置（回退 omp 默认 false）——**不能合并成 false**：前端要据此
    /// 判断「用户改过没」，合并后一次保存就会把已有的 true 抹掉。
    pub hindsight_global_scope: Option<bool>,
    /// `btw.inject`（18.16.0+）：侧问草稿的 `<inject>` 块可注入主会话。
    pub btw_inject: Option<bool>,
    /// `composer.predictionAlternatives`（18.16.0+）：一次预测请求返回多个候选。
    pub composer_prediction_alternatives: Option<bool>,
    /// `update.auto`（18.16.0+）：omp 后台自动安装更新。None = 未设置（回退 omp 默认 false）。
    /// 与「显式 false」必须分开：前端据此判断用户是否开过这个开关。
    pub update_auto: Option<bool>,
    /// `stt.enabled`：语音听写总开关（None = 未设置，omp 默认关闭）。
    pub stt_enabled: Option<bool>,
    /// `stt.language`：识别语言（空串 = 未设置，omp 默认 en）。桌面端跟随界面语言同步。
    pub stt_language: String,
    /// 当前工作区项目级配置（只读展示）：`<cwd>/.omp/config.yml`
    pub project_path: String,
    pub project_exists: bool,
}

/// 表单提交的改动集合：字段为 None 表示「不修改」；
/// 字符串为空、列表为空表示「从配置中删除该项」。
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OmpConfigPatch {
    pub model_roles: Option<BTreeMap<String, String>>,
    pub model_role_storage: Option<String>,
    pub theme_dark: Option<String>,
    pub theme_light: Option<String>,
    pub symbol_preset: Option<String>,
    pub memory_backend: Option<String>,
    pub approval_mode: Option<String>,
    /// `marketplace.autoUpdate`：off | notify | auto（空串 = 删键，回退 omp 默认 notify）。
    pub marketplace_auto_update: Option<String>,
    pub startup_quiet: Option<bool>,
    pub startup_show_splash: Option<bool>,
    /// `web_search.enabled`：None = 不修改。
    pub web_search_enabled: Option<bool>,
    pub enabled_models: Option<Vec<String>>,
    /// `task.maxConcurrency`：外层 None = 不修改；内层 None = 删除该键
    /// （回退桌面端默认 5，omp 引擎原生默认 32）。
    ///
    /// **必须带 `deserialize_with`**：serde 对 `Option<Option<T>>` 的默认实现会把
    /// JSON `null` 直接折成外层 `None`（= 不修改），内层那个「删键」分支永远不可达，
    /// 于是并发上限一旦设置就再也删不掉。这里的自定义函数把「字段缺失」与
    /// 「显式 null」分开：缺失 → `None`，null → `Some(None)`，数值 → `Some(Some(n))`。
    #[serde(default, deserialize_with = "double_option")]
    pub task_max_concurrency: Option<Option<u64>>,
    /// `task.perCallModel`：off | eval | on（空串 = 删键）。
    pub task_per_call_model: Option<String>,
    /// `task.maxEffort`：minimal | low | medium | high | xhigh | max（空串 = 删键）。
    pub task_max_effort: Option<String>,
    /// `mcp.namespaceThreshold`：外层 None = 不修改；内层 None = 删键（回退 omp 默认 12）。
    #[serde(default, deserialize_with = "double_option")]
    pub mcp_namespace_threshold: Option<Option<u64>>,
    /// `hindsight.globalScope`：外层 None = 不修改；内层 None = 删键（回退 omp 默认 false）。
    #[serde(default, deserialize_with = "double_option")]
    pub hindsight_global_scope: Option<Option<bool>>,
    /// `btw.inject`：外层 None = 不修改；内层 None = 删键（回退 omp 默认 false）。
    #[serde(default, deserialize_with = "double_option")]
    pub btw_inject: Option<Option<bool>>,
    /// `composer.predictionAlternatives`：外层 None = 不修改；内层 None = 删键（回退 omp 默认 false）。
    #[serde(default, deserialize_with = "double_option")]
    pub composer_prediction_alternatives: Option<Option<bool>>,
    /// `update.auto`：外层 None = 不修改；内层 None = 删键（回退 omp 默认 false）。
    #[serde(default, deserialize_with = "double_option")]
    pub update_auto: Option<Option<bool>>,
}

/// 「缺字段 / null / 有值」三态反序列化：缺失 → None，null → Some(None)，值 → Some(Some(v))。
fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// `omp config list` 解析出的单个设置项（全量设置浏览器的数据源）
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OmpConfigEntry {
    /// dotted key，如 `theme.dark`
    pub key: String,
    /// omp 自带分组：appearance / context / files / interaction / …
    pub tab: String,
    /// boolean | number | string | enum | array | record
    pub kind: String,
    /// kind=enum 时的可选值
    pub options: Vec<String>,
    /// 当前值的文本形态；未设置或已脱敏时为空串
    pub value: String,
    /// 是否在 config.yml 中显式设置过（未设置 = 走 omp 内置默认值）
    pub set: bool,
    /// 敏感项：omp 只回显 ********，不可读取也不可回写
    pub redacted: bool,
}

/// 全量设置浏览器的改动项：value 为 null / 空串表示删除该键（回退到内置默认值）
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OmpConfigEntryPatch {
    pub key: String,
    pub kind: String,
    pub value: Option<String>,
    /// 与 OmpConfigEntry.redacted 同义：敏感项在界面上是不可编辑的「已脱敏」标签。
    ///
    /// 当前**没有**活的泄漏路径：parse_config_list 在识别出全星号值时就把 value
    /// 置空（见 parse_entry_list），前端拿不到掩码、OmpConfigBrowser 对该项也不渲染
    /// 输入控件。保留此字段是纵深防御——将来若有客户端直接回传掩码，
    /// save_omp_config_entries 会识别并跳过写入，不至于把真实凭据改成八个星号。
    #[serde(default)]
    pub redacted: bool,
}

/// omp 对敏感项的回显掩码。与 parse_config_list 识别用的是同一个常量。
const REDACTED_MASK: &str = "********";

/// 该 patch 是否只是把脱敏掩码原样回传（因而必须跳过写入）。
/// 用户真填了新值、或旧调用方没标 redacted，都返回 false。
fn is_redacted_mask(entry: &OmpConfigEntryPatch) -> bool {
    entry.redacted && entry.value.as_deref().map(str::trim) == Some(REDACTED_MASK)
}

/* ---------- 路径与 YAML 读写 ---------- */

pub(crate) fn agent_dir() -> Option<PathBuf> {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    } else {
        std::env::var("HOME").ok().map(PathBuf::from)
    }?;
    Some(home.join(".omp").join("agent"))
}

/// 写入目标：已有 config.yml 优先，其次 config.yaml；都不存在时创建 config.yml。
fn config_path() -> Option<PathBuf> {
    Some(config_path_in(&agent_dir()?))
}

fn existing_config_path() -> Option<PathBuf> {
    existing_config_path_in(&agent_dir()?)
}

fn read_root() -> Result<Value, String> {
    let Some(path) = existing_config_path() else {
        return Ok(Value::Mapping(Mapping::new()));
    };
    let label = path.file_name().unwrap_or_default().to_string_lossy();
    let text = fs::read_to_string(&path).map_err(|e| format!("读取 {label} 失败：{e}"))?;
    if text.trim().is_empty() {
        return Ok(Value::Mapping(Mapping::new()));
    }
    serde_yaml::from_str(&text).map_err(|e| format!("解析 {label} 失败：{e}"))
}

/// config.yml 备份保留份数。10 份覆盖一个月内的多次配置调整，又不至于在
/// 目录里堆出几十个 .bak（用户要靠肉眼找 config.yml）。
const CONFIG_BACKUP_KEEP: usize = 10;

fn write_root(root: &Value) -> Result<(), String> {
    let path = config_path().ok_or("无法定位用户主目录")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let label = path.file_name().unwrap_or_default().to_string_lossy();
    let text = serde_yaml::to_string(root).map_err(|e| format!("序列化 {label} 失败：{e}"))?;
    // 覆盖前先备份旧内容：定点写虽然只碰自己那几个键，但手滑整份写坏时
    // 没有版本历史就只能靠记忆恢复。备份失败不阻断本次写入（见 backup_before_write）。
    backup_before_write(&path, CONFIG_BACKUP_KEEP);
    atomic_write(&path, text.as_bytes())
}

/* ---------- YAML 读取助手 ---------- */

fn key(name: &str) -> Value {
    Value::String(name.to_string())
}

fn lookup<'a>(root: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut node = root;
    for name in path {
        node = node.get(*name)?;
    }
    Some(node)
}

fn string_at(root: &Value, path: &[&str]) -> String {
    lookup(root, path)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn bool_at(root: &Value, path: &[&str]) -> Option<bool> {
    lookup(root, path).and_then(Value::as_bool)
}

/// 读取 `task.maxConcurrency` 这类数值键。非数字值（手改坏的 `"eight"`、
/// 误写成序列）一律按「未设置」处理：界面显示空而非把脏值回显成生效值。
fn number_at(root: &Value, path: &[&str]) -> Option<u64> {
    lookup(root, path).and_then(Value::as_u64)
}

fn string_list_at(root: &Value, path: &[&str]) -> Vec<String> {
    lookup(root, path)
        .and_then(Value::as_sequence)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn string_map_at(root: &Value, path: &[&str]) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();
    if let Some(mapping) = lookup(root, path).and_then(Value::as_mapping) {
        for (role, selector) in mapping {
            let (Some(role), Some(selector)) = (role.as_str(), selector.as_str()) else {
                continue;
            };
            let role = role.trim();
            let selector = selector.trim();
            if !role.is_empty() && !selector.is_empty() {
                result.insert(role.to_string(), selector.to_string());
            }
        }
    }
    result
}

/* ---------- YAML 写入助手 ---------- */

/// 写入 `task.maxConcurrency`（单会话内子智能体并发上限）。
///
/// **校验与落盘必须走同一个函数**：UI 传来的值先在这里过一遍值域，
/// 再写进 YAML——分成两步的话，校验放前端、后端只管写，
/// 绕过界面的调用方就能把 0 / 65 写进配置。
///
/// 值域 1..=64：0 在引擎里是「不限」，但上游记录过某些版本把 0 clamp 成 1
/// （并发退化为串行）；写坏比不写更危险，因此不提供 0 这一档。
fn set_task_max_concurrency(root: &mut Value, value: u64) -> Result<(), String> {
    if !(1..=64).contains(&value) {
        return Err(format!(
            "task.maxConcurrency 必须是 1 到 64 的整数（收到 {value}）"
        ));
    }
    set_at(
        root,
        &["task", "maxConcurrency"],
        Some(Value::Number(value.into())),
    )
}

/// `mcp.namespaceThreshold`：0 合法（显式禁用聚合），上限 1000 防手滑写出荒谬值。
fn set_mcp_namespace_threshold(root: &mut Value, value: u64) -> Result<(), String> {
    if value > 1000 {
        return Err(format!(
            "mcp.namespaceThreshold 必须是 0 到 1000 的整数（收到 {value}）"
        ));
    }
    set_at(
        root,
        &["mcp", "namespaceThreshold"],
        Some(Value::Number(value.into())),
    )
}

/// 删除 `path` 指向的键，并顺带清理因此变空的父映射链（避免残留 `theme: {}`）
fn remove_at(root: &mut Value, path: &[&str]) -> Result<(), String> {
    fn walk(node: &mut Value, path: &[&str]) -> Result<bool, String> {
        if path.len() == 1 {
            if let Some(mapping) = node.as_mapping_mut() {
                mapping.remove(key(path[0]));
            }
            return Ok(node.as_mapping().map(Mapping::is_empty).unwrap_or(false));
        }

        let child_empty = {
            let mapping = node.as_mapping_mut().ok_or("config.yml 层级必须是映射")?;
            match mapping.get_mut(key(path[0])) {
                Some(child) => walk(child, &path[1..])?,
                // 键不存在：无事可做
                None => return Ok(false),
            }
        };

        if child_empty {
            if let Some(mapping) = node.as_mapping_mut() {
                mapping.remove(key(path[0]));
            }
        }
        Ok(node.as_mapping().map(Mapping::is_empty).unwrap_or(false))
    }

    if path.is_empty() {
        return Ok(());
    }
    walk(root, path).map(|_| ())
}

/// 写入 `path`：逐级创建映射；value 为 None 时等价于删除
fn set_at(root: &mut Value, path: &[&str], value: Option<Value>) -> Result<(), String> {
    if !root.is_mapping() {
        *root = Value::Mapping(Mapping::new());
    }
    let Some((last, parents)) = path.split_last() else {
        return Ok(());
    };
    if value.is_none() {
        return remove_at(root, path);
    }

    let mut node = &mut *root;
    for name in parents {
        match node.get(*name) {
            // 已是映射：直接下钻
            Some(value) if value.is_mapping() => {}
            // 序列绝不能被静默替换：那是用户自己写的一整段数据，
            // 覆盖成 {} 等于无声吃掉内容。让用户先迁移。
            Some(value) if value.is_sequence() => {
                return Err(format!(
                    "config.yml 中 {name} 是列表或非映射值，无法写入其子键；请先把它改成映射"
                ))
            }
            // 缺失或标量：按原样重建一个映射（标量是历史写法，测试已固化这个行为）
            _ => {
                node.as_mapping_mut()
                    .ok_or("config.yml 层级必须是映射")?
                    .insert(key(name), Value::Mapping(Mapping::new()));
            }
        }
        node = node.get_mut(*name).ok_or("config.yml 结构异常")?;
    }
    node.as_mapping_mut()
        .ok_or("config.yml 层级必须是映射")?
        .insert(key(last), value.unwrap());
    Ok(())
}

fn set_string(root: &mut Value, path: &[&str], value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return remove_at(root, path);
    }
    set_at(root, path, Some(Value::String(trimmed.to_string())))
}

/// `task.perCallModel` 的合法值（omp 18.14.2+）。
const TASK_PER_CALL_MODES: [&str; 3] = ["off", "eval", "on"];

/// `task.maxEffort` 的合法值（omp 的思考档位阶梯，不含 off——那是独立开关）。
const TASK_MAX_EFFORTS: [&str; 6] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/// `marketplace.autoUpdate` 的合法值（omp 官方 marketplace 文档）。
/// notify 是 omp 默认值，但只写 debug log、TUI 不显示。
const MARKETPLACE_AUTO_UPDATES: [&str; 3] = ["off", "notify", "auto"];

/// 写入一个受值域约束的字符串键（enum）。
///
/// **与 `set_task_max_concurrency` 同一条理由**：UI 传来的值必须在这里过一遍值域
/// 再落盘。这两个键都是 omp 的 enum，写进清单外的值会让 omp 启动即退
///（config.yml 是严格加载），而用户看到的是「一开会话就退出」这种没法自证的故障。
/// 空串 = 删键（回退引擎默认），与 `set_string` 一致。
fn set_enum_string(
    root: &mut Value,
    path: &[&str],
    value: &str,
    allowed: &[&str],
) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return remove_at(root, path);
    }
    if !allowed.contains(&trimmed) {
        return Err(format!(
            "{} 必须是 {}（收到 {trimmed}）",
            path.join("."),
            allowed.join(" | ")
        ));
    }
    set_string(root, path, trimmed)
}

fn set_string_list(root: &mut Value, path: &[&str], list: &[String]) -> Result<(), String> {
    let mut items: Vec<String> = Vec::new();
    for item in list {
        let trimmed = item.trim();
        if !trimmed.is_empty() && !items.iter().any(|existing| existing == trimmed) {
            items.push(trimmed.to_string());
        }
    }
    if items.is_empty() {
        return remove_at(root, path);
    }
    set_at(
        root,
        path,
        Some(Value::Sequence(
            items.into_iter().map(Value::String).collect(),
        )),
    )
}

/* ---------- 命令 ---------- */

fn project_config_path(cwd: Option<&str>) -> (String, bool) {
    let Some(cwd) = cwd.map(str::trim).filter(|value| !value.is_empty()) else {
        return (String::new(), false);
    };
    let dir = Path::new(cwd).join(".omp");
    let path = config_path_in(&dir);
    let exists = path.is_file();
    (path.to_string_lossy().to_string(), exists)
}

fn snapshot(cwd: Option<&str>) -> Result<OmpConfigSnapshot, String> {
    let path = config_path().ok_or("无法定位用户主目录")?;
    let root = read_root()?;
    let existing = existing_config_path();
    let raw = existing
        .as_ref()
        .and_then(|path| fs::read_to_string(path).ok())
        .unwrap_or_default();
    let raw_revision = existing
        .as_ref()
        .map(|path| content_revision(path))
        .unwrap_or_default();
    let (project_path, project_exists) = project_config_path(cwd);

    Ok(OmpConfigSnapshot {
        path: path.to_string_lossy().to_string(),
        exists: existing.is_some(),
        raw,
        raw_revision,
        model_roles: string_map_at(&root, &["modelRoles"]),
        model_role_storage: string_at(&root, &["modelRoleStorage"]),
        theme_dark: string_at(&root, &["theme", "dark"]),
        theme_light: string_at(&root, &["theme", "light"]),
        symbol_preset: string_at(&root, &["symbolPreset"]),
        memory_backend: string_at(&root, &["memory", "backend"]),
        approval_mode: string_at(&root, &["tools", "approvalMode"]),
        marketplace_auto_update: string_at(&root, &["marketplace", "autoUpdate"]),
        startup_quiet: bool_at(&root, &["startup", "quiet"]),
        startup_show_splash: bool_at(&root, &["startup", "showSplash"]),
        web_search_enabled: bool_at(&root, &["web_search", "enabled"]),
        enabled_models: string_list_at(&root, &["enabledModels"]),
        task_max_concurrency: number_at(&root, &["task", "maxConcurrency"]),
        task_per_call_model: string_at(&root, &["task", "perCallModel"]),
        task_max_effort: string_at(&root, &["task", "maxEffort"]),
        mcp_namespace_threshold: number_at(&root, &["mcp", "namespaceThreshold"]),
        hindsight_global_scope: bool_at(&root, &["hindsight", "globalScope"]),
        btw_inject: bool_at(&root, &["btw", "inject"]),
        composer_prediction_alternatives: bool_at(&root, &["composer", "predictionAlternatives"]),
        update_auto: bool_at(&root, &["update", "auto"]),
        stt_enabled: bool_at(&root, &["stt", "enabled"]),
        stt_language: string_at(&root, &["stt", "language"]),
        project_path,
        project_exists,
    })
}

/// 读取全局 config.yml（含原始文本）与当前工作区的项目级配置路径。
/// 本组读写命令统一 impl + spawn_blocking（config.yml 同在 ~/.omp/agent，
/// 漫游盘上同步读写会冻结主线程；list_omp_config_entries 已是先例）。
fn read_omp_config_impl(cwd: Option<String>) -> Result<OmpConfigSnapshot, String> {
    snapshot(cwd.as_deref())
}

#[tauri::command]
pub async fn read_omp_config(cwd: Option<String>) -> Result<OmpConfigSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || read_omp_config_impl(cwd))
        .await
        .map_err(|e| format!("配置读取任务失败：{e}"))?
}

/// 只写表单覆盖的键，其余键（hooks / tui / 工具开关等）原样保留
fn save_omp_config_impl(
    patch: OmpConfigPatch,
    cwd: Option<String>,
) -> Result<OmpConfigSnapshot, String> {
    let mut root = read_root()?;

    // modelRoles 整表替换：先清空，再写入非空角色（前端提交的就是完整角色表）
    if let Some(roles) = patch.model_roles {
        remove_at(&mut root, &["modelRoles"])?;
        for (role, selector) in roles {
            if role.trim().is_empty() {
                continue;
            }
            set_string(&mut root, &["modelRoles", role.trim()], &selector)?;
        }
    }

    if let Some(value) = patch.model_role_storage.as_deref() {
        set_string(&mut root, &["modelRoleStorage"], value)?;
    }
    if let Some(value) = patch.theme_dark.as_deref() {
        set_string(&mut root, &["theme", "dark"], value)?;
    }
    if let Some(value) = patch.theme_light.as_deref() {
        set_string(&mut root, &["theme", "light"], value)?;
    }
    if let Some(value) = patch.symbol_preset.as_deref() {
        set_string(&mut root, &["symbolPreset"], value)?;
    }
    if let Some(value) = patch.memory_backend.as_deref() {
        set_string(&mut root, &["memory", "backend"], value)?;
    }
    if let Some(value) = patch.approval_mode.as_deref() {
        set_string(&mut root, &["tools", "approvalMode"], value)?;
    }
    if let Some(value) = patch.marketplace_auto_update.as_deref() {
        set_enum_string(
            &mut root,
            &["marketplace", "autoUpdate"],
            value,
            &MARKETPLACE_AUTO_UPDATES,
        )?;
    }
    if let Some(value) = patch.startup_quiet {
        set_at(&mut root, &["startup", "quiet"], Some(Value::Bool(value)))?;
    }
    if let Some(value) = patch.startup_show_splash {
        set_at(
            &mut root,
            &["startup", "showSplash"],
            Some(Value::Bool(value)),
        )?;
    }
    if let Some(value) = patch.web_search_enabled {
        set_at(
            &mut root,
            &["web_search", "enabled"],
            Some(Value::Bool(value)),
        )?;
    }
    if let Some(list) = patch.enabled_models.as_ref() {
        set_string_list(&mut root, &["enabledModels"], list)?;
    }
    if let Some(limit) = patch.task_max_concurrency {
        match limit {
            Some(value) => set_task_max_concurrency(&mut root, value)?,
            // 清空 = 删键，桌面端会话回退默认 5（omp 引擎原生默认 32）
            None => remove_at(&mut root, &["task", "maxConcurrency"])?,
        }
    }
    if let Some(value) = patch.task_per_call_model.as_deref() {
        set_enum_string(
            &mut root,
            &["task", "perCallModel"],
            value,
            &TASK_PER_CALL_MODES,
        )?;
    }
    if let Some(value) = patch.task_max_effort.as_deref() {
        set_enum_string(&mut root, &["task", "maxEffort"], value, &TASK_MAX_EFFORTS)?;
    }
    if let Some(threshold) = patch.mcp_namespace_threshold {
        match threshold {
            Some(value) => set_mcp_namespace_threshold(&mut root, value)?,
            // 清空 = 删键，回退 omp 默认 12
            None => remove_at(&mut root, &["mcp", "namespaceThreshold"])?,
        }
    }
    // 三态：None = 不修改；Some(None) = 删键（回退 omp 默认 false）；Some(Some(v)) = 写入
    if let Some(flag) = patch.hindsight_global_scope {
        set_at(
            &mut root,
            &["hindsight", "globalScope"],
            flag.map(Value::Bool),
        )?;
    }
    if let Some(flag) = patch.btw_inject {
        set_at(&mut root, &["btw", "inject"], flag.map(Value::Bool))?;
    }
    if let Some(flag) = patch.composer_prediction_alternatives {
        set_at(
            &mut root,
            &["composer", "predictionAlternatives"],
            flag.map(Value::Bool),
        )?;
    }
    // 三态同上：None = 不修改；Some(None) = 删键（回退 omp 默认 false）；Some(Some(v)) = 写入
    if let Some(flag) = patch.update_auto {
        set_at(&mut root, &["update", "auto"], flag.map(Value::Bool))?;
    }

    write_root(&root)?;
    snapshot(cwd.as_deref())
}

#[tauri::command]
pub async fn save_omp_config(
    patch: OmpConfigPatch,
    cwd: Option<String>,
) -> Result<OmpConfigSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || save_omp_config_impl(patch, cwd))
        .await
        .map_err(|e| format!("配置保存任务失败：{e}"))?
}

/// raw 覆盖写冲突错误：前端按「内容已被外部修改，请重新读取」处理（重新读盘而非覆盖）。
pub(crate) const CONFLICT_RAW_WRITE: &str =
    "__CONFIG_CONFLICT__ 配置已被外部修改，请重新读取后再保存";

/// 整份覆盖前的乐观并发闸门：基线为空串（打开时文件不存在）时放行，否则指纹必须与磁盘一致。
fn ensure_no_raw_write_conflict(path: &Path, base_revision: &str) -> Result<(), String> {
    if base_revision.trim().is_empty() {
        return Ok(());
    }
    if content_revision(path) != base_revision {
        return Err(CONFLICT_RAW_WRITE.to_string());
    }
    Ok(())
}

/// 高级：直接用整份 YAML 文本覆盖全局配置（先校验能解析且根节点为映射）
///
/// `base_revision` 是前端打开编辑器时拿到的内容指纹。不一致即表示 config.yml
/// 在打开之后被别处改过（另一个应用窗口、手改文件、omp CLI 自己写），此时
/// 整份覆盖会无声吞掉那些改动——这正是「配置改完莫名消失」的成因，故直接拒绝，
/// 让用户先重新读取再决定。指纹为空串表示文件当时不存在（首次创建），跳过校验。
fn write_omp_config_raw_impl(
    raw: String,
    base_revision: String,
    cwd: Option<String>,
) -> Result<OmpConfigSnapshot, String> {
    let parsed: Value = serde_yaml::from_str(&raw).map_err(|e| format!("YAML 解析失败：{e}"))?;
    if !parsed.is_mapping() {
        return Err("配置根节点必须是映射（key: value 结构）".to_string());
    }
    let path = config_path().ok_or("无法定位用户主目录")?;
    ensure_no_raw_write_conflict(&path, &base_revision)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let text = if raw.ends_with('\n') {
        raw
    } else {
        format!("{raw}\n")
    };
    backup_before_write(&path, CONFIG_BACKUP_KEEP);
    atomic_write(&path, text.as_bytes())?;
    snapshot(cwd.as_deref())
}

/// raw 覆盖写的入参：`baseRevision` 缺失（老前端 / 首次创建）时 `None`，跳过冲突检测。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpRawWriteArgs {
    pub raw: String,
    #[serde(default)]
    pub base_revision: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
}

#[tauri::command]
pub async fn write_omp_config_raw(args: OmpRawWriteArgs) -> Result<OmpConfigSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_omp_config_raw_impl(args.raw, args.base_revision.unwrap_or_default(), args.cwd)
    })
    .await
    .map_err(|e| format!("配置写入任务失败：{e}"))?
}

/* ---------- 全量设置：`omp config list` ---------- */

const CONFIG_LIST_TIMEOUT: Duration = Duration::from_secs(20);

#[cfg(target_os = "windows")]
fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(target_os = "windows"))]
fn hide_window(_cmd: &mut Command) {}

/// 带超时的 wait：spawn 后立即起读线程排空管道（等退出后才读会在输出超过管道
/// 缓冲时死锁并误报超时）；超时杀进程树（cmd /C 的孙进程 kill 不波及），omp 卡住时不阻塞设置页
fn wait_with_timeout(mut child: std::process::Child) -> Result<std::process::Output, String> {
    let deadline = Instant::now() + CONFIG_LIST_TIMEOUT;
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
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("等待 omp 失败：{e}"))?
        {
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
        if Instant::now() >= deadline {
            crate::omp_bin::kill_process_tree(&mut child);
            return Err("omp config list 执行超时".to_string());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 去掉 ANSI 颜色转义（管道下 omp 通常已关闭颜色，这里兜底）
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            out.push(ch);
            continue;
        }
        // ESC 开头：一直吞到序列终结字母（如 `[36m` 的 m）
        for next in chars.by_ref() {
            if next.is_ascii_alphabetic() {
                break;
            }
        }
    }
    out
}

/// 解析 `omp config list` 文本输出：
/// ```text
/// [appearance]
///   theme.dark = titanium (string)
///   symbolPreset = nerd (unicode|nerd|ascii)
///   auth.broker.token = (not set) (string)
///   modelRoles = {"default":"a/b"} (record)
/// ```
fn parse_config_list(text: &str) -> Vec<OmpConfigEntry> {
    let mut entries: Vec<OmpConfigEntry> = Vec::new();
    let mut tab = String::from("internal");

    for raw in strip_ansi(text).lines() {
        let line = raw.trim();
        if line.is_empty() || line == "Settings:" {
            continue;
        }
        // 分组标题 `[xxx]`
        if let Some(rest) = line.strip_prefix('[') {
            if let Some((name, _)) = rest.split_once(']') {
                tab = name.trim().to_string();
            }
            continue;
        }
        // 形如 `key = value (type)`；key 是 dotted identifier，按首个 " = " 切分
        let Some((key, rest)) = line.split_once(" = ") else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() || key.contains(' ') {
            continue;
        }
        // 末尾的 `(...)` 是类型或枚举取值
        let (value, meta) = match rest.rfind(" (") {
            Some(index) if rest.ends_with(')') => {
                (&rest[..index], &rest[index + 2..rest.len() - 1])
            }
            _ => (rest, ""),
        };
        let value = value.trim();

        let (set, redacted, value) = if value == "(not set)" {
            (false, false, "")
        } else if !value.is_empty() && value.chars().all(|ch| ch == '*') {
            (true, true, "")
        } else {
            (true, false, value)
        };

        let (kind, options) = if meta.contains('|') {
            let options: Vec<String> = meta
                .split('|')
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty())
                .collect();
            (if options.is_empty() { "string" } else { "enum" }, options)
        } else {
            (
                match meta {
                    "boolean" => "boolean",
                    "number" => "number",
                    "array" => "array",
                    "record" => "record",
                    _ => "string",
                },
                Vec::new(),
            )
        };

        entries.push(OmpConfigEntry {
            key: key.to_string(),
            tab: tab.clone(),
            kind: kind.to_string(),
            options,
            value: value.to_string(),
            set,
            redacted,
        });
    }

    entries
}

/// 把表单文本值按 kind 解析成 YAML 值：None 表示删除该键
fn parse_entry_value(entry: &OmpConfigEntryPatch) -> Result<Option<Value>, String> {
    let Some(raw) = entry.value.as_deref() else {
        return Ok(None);
    };
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }

    match entry.kind.as_str() {
        "boolean" => match raw.to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => Ok(Some(Value::Bool(true))),
            "false" | "0" | "no" | "off" => Ok(Some(Value::Bool(false))),
            other => Err(format!(
                "{}：布尔值只能是 true / false（收到 {other}）",
                entry.key
            )),
        },
        "number" => {
            if let Ok(int) = raw.parse::<i64>() {
                Ok(Some(Value::Number(int.into())))
            } else {
                let float: f64 = raw
                    .parse()
                    .map_err(|_| format!("{}：不是合法数字（收到 {raw}）", entry.key))?;
                Ok(Some(Value::Number(float.into())))
            }
        }
        // JSON 是 YAML 的子集，数组 / 记录统一交给 serde_yaml 解析后再校验形状
        "array" => {
            let value: Value = serde_yaml::from_str(raw)
                .map_err(|e| format!("{}：不是合法 JSON 数组（{e}）", entry.key))?;
            if !value.is_sequence() {
                return Err(format!("{}：需要 JSON 数组，如 [\"a\", \"b\"]", entry.key));
            }
            Ok(Some(value))
        }
        "record" => {
            let value: Value = serde_yaml::from_str(raw)
                .map_err(|e| format!("{}：不是合法 JSON 对象（{e}）", entry.key))?;
            if !value.is_mapping() {
                return Err(format!("{}：需要 JSON 对象，如 {{\"a\": 1}}", entry.key));
            }
            Ok(Some(value))
        }
        _ => Ok(Some(Value::String(raw.to_string()))),
    }
}

/// 列出 omp 支持的全部设置项（含分组 / 类型 / 枚举取值与当前值）。
/// 异步 + spawn_blocking：命令含子进程 spawn 与最长 20s 等待，不能占主线程。
#[tauri::command]
pub async fn list_omp_config_entries(cwd: Option<String>) -> Result<Vec<OmpConfigEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || list_omp_config_entries_impl(cwd))
        .await
        .map_err(|e| format!("设置项列表任务失败：{e}"))?
}

fn list_omp_config_entries_impl(cwd: Option<String>) -> Result<Vec<OmpConfigEntry>, String> {
    let mut command = crate::omp_bin::spawn_omp(&["config", "list"], cwd.as_deref());
    let proxy_url = crate::proxy::effective_url(None);
    crate::session_process::apply_proxy_env(&mut command, proxy_url.as_deref());
    hide_window(&mut command);
    command
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0")
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = command.spawn().map_err(|e| {
        format!(
            "启动 omp 失败：{e}{}",
            crate::omp_env::spawn_enoent_hint(&e)
        )
    })?;
    let output = wait_with_timeout(child)?;
    if !output.status.success() {
        let err = crate::omp_bin::decode_child_output(&output.stderr);
        return Err(format!("omp config list 执行失败：{}", err.trim()));
    }
    let entries = parse_config_list(&crate::omp_bin::decode_child_output(&output.stdout));
    if entries.is_empty() {
        return Err("未能从 omp config list 输出中解析出设置项".to_string());
    }
    Ok(entries)
}

/// 按 dotted key 写回任意设置项（全量设置浏览器用）：value 为空即删除该键
fn save_omp_config_entries_impl(
    entries: Vec<OmpConfigEntryPatch>,
    cwd: Option<String>,
) -> Result<OmpConfigSnapshot, String> {
    let mut root = read_root()?;
    for entry in entries {
        let path: Vec<&str> = entry
            .key
            .split('.')
            .filter(|part| !part.is_empty())
            .collect();
        if path.is_empty() {
            continue;
        }
        // 纵深防御：敏感项界面上是「已脱敏」标签而非真值。若有客户端把掩码原样回传，
        // 必须跳过——写进去就是把用户的真实凭据永久改成八个星号。
        // 用户真要改这个键时输入的是别的值，那照常写入。
        if is_redacted_mask(&entry) {
            continue;
        }
        let value = parse_entry_value(&entry)?;
        set_at(&mut root, &path, value)?;
    }
    write_root(&root)?;
    snapshot(cwd.as_deref())
}

#[tauri::command]
pub async fn save_omp_config_entries(
    entries: Vec<OmpConfigEntryPatch>,
    cwd: Option<String>,
) -> Result<OmpConfigSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || save_omp_config_entries_impl(entries, cwd))
        .await
        .map_err(|e| format!("设置项保存任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(yaml: &str) -> Value {
        serde_yaml::from_str(yaml).expect("测试 YAML 应可解析")
    }

    fn render(value: &Value) -> String {
        serde_yaml::to_string(value).expect("测试值应可序列化")
    }

    #[test]
    fn writes_nested_keys_and_keeps_untouched_ones() {
        let mut root = parse("modelRoles:\n  default: a/b\nsymbolPreset: nerd\n");
        set_string(&mut root, &["theme", "dark"], "titanium").unwrap();
        set_string(&mut root, &["memory", "backend"], "local").unwrap();
        set_at(&mut root, &["startup", "quiet"], Some(Value::Bool(true))).unwrap();

        let text = render(&root);
        assert!(
            text.contains("symbolPreset: nerd"),
            "未涉及的表单键应保留：{text}"
        );
        assert!(text.contains("titanium"), "应写入 theme.dark：{text}");
        assert!(
            text.contains("backend: local"),
            "应写入 memory.backend：{text}"
        );
        assert!(text.contains("quiet: true"), "应写入 startup.quiet：{text}");
        assert_eq!(string_at(&root, &["modelRoles", "default"]), "a/b");
    }

    #[test]
    fn clearing_a_field_removes_key_and_prunes_empty_parent() {
        let mut root = parse("theme:\n  dark: titanium\nsymbolPreset: nerd\n");
        set_string(&mut root, &["theme", "dark"], "  ").unwrap();

        let text = render(&root);
        assert!(!text.contains("theme"), "清空后应移除空父映射：{text}");
        assert!(text.contains("symbolPreset: nerd"));
    }

    #[test]
    fn scalar_parent_is_rebuilt_as_mapping() {
        let mut root = parse("theme: titanium\n");
        set_string(&mut root, &["theme", "dark"], "titanium").unwrap();
        assert_eq!(string_at(&root, &["theme", "dark"]), "titanium");
    }

    #[test]
    fn sequence_parent_is_rejected_instead_of_silently_overwritten() {
        // 覆盖成 {} 会无声吃掉用户写的整段列表；必须报错让用户先迁移
        let mut root = parse("plugins: [a, b, c]\n");
        let error = set_string(&mut root, &["plugins", "beta"], "true").unwrap_err();
        assert!(error.contains("plugins"), "错误信息要指明是哪一段：{error}");
        // 原文必须原样还在
        let text = render(&root);
        assert!(
            text.contains("a") && text.contains("c"),
            "列表内容被改动了：{text}"
        );
    }

    #[test]
    fn string_list_is_trimmed_deduped_and_removed_when_empty() {
        let mut root = parse("{}\n");
        let items = vec![
            "perplexity".to_string(),
            " perplexity ".to_string(),
            "exa".to_string(),
            String::new(),
        ];
        set_string_list(&mut root, &["statusLine", "leftSegments"], &items).unwrap();
        assert_eq!(
            string_list_at(&root, &["statusLine", "leftSegments"]),
            vec!["perplexity", "exa"]
        );

        set_string_list(&mut root, &["statusLine", "leftSegments"], &[]).unwrap();
        assert!(string_list_at(&root, &["statusLine", "leftSegments"]).is_empty());
        assert!(
            !render(&root).contains("statusLine"),
            "空列表应连带清理父映射"
        );
    }

    #[test]
    fn enabled_models_round_trip_and_clear() {
        // enabledModels 是顶层键：写入保留其它设置，清空时整键删除（回到「全部可用」）
        let mut root = parse("modelRoles:\n  default: a/b\n");
        let items = vec![
            "wu-gateway/**".to_string(),
            "zhipu-coding-plan/glm-5.3".to_string(),
        ];
        set_string_list(&mut root, &["enabledModels"], &items).unwrap();
        assert_eq!(
            string_list_at(&root, &["enabledModels"]),
            vec!["wu-gateway/**", "zhipu-coding-plan/glm-5.3"]
        );
        let text = render(&root);
        assert!(text.contains("modelRoles"), "未涉及的键应保留：{text}");
        assert!(text.contains("glm-5.3"), "应写入 enabledModels：{text}");

        set_string_list(&mut root, &["enabledModels"], &[]).unwrap();
        assert!(string_list_at(&root, &["enabledModels"]).is_empty());
        assert!(!render(&root).contains("enabledModels"), "清空后应整键删除");
    }

    const SAMPLE_LIST: &str = "Settings:\n\
\n\
[appearance]\n\
  theme.dark = titanium (string)\n\
  symbolPreset = nerd (unicode|nerd|ascii)\n\
  colorBlindMode = false (boolean)\n\
  images.autoResize = (not set) (boolean)\n\
  images.urls.credentials = ******** (record)\n\
  statusLine.leftSegments = [\"vim\",\"model\"] (array)\n\
  collab.webUrl =  (string)\n\
\n\
[files]\n\
  edit.mode = hashline (apply_patch|hashline|patch)\n\
  edit.fuzzyThreshold = 0.95 (number)\n\
  modelRoles = {\"default\":\"a/b\"} (record)\n\
";

    #[test]
    fn parses_tabs_types_and_enum_options() {
        let entries = parse_config_list(SAMPLE_LIST);
        let find = |key: &str| {
            entries
                .iter()
                .find(|entry| entry.key == key)
                .unwrap_or_else(|| panic!("缺少设置项 {key}"))
                .clone()
        };

        let dark = find("theme.dark");
        assert_eq!(dark.tab, "appearance");
        assert_eq!(dark.kind, "string");
        assert_eq!(dark.value, "titanium");
        assert!(dark.set && !dark.redacted);

        assert_eq!(find("symbolPreset").kind, "enum");
        assert_eq!(
            find("symbolPreset").options,
            vec!["unicode", "nerd", "ascii"]
        );

        assert_eq!(find("colorBlindMode").kind, "boolean");
        assert_eq!(find("colorBlindMode").value, "false");

        // 未设置 / 已脱敏 / 空字符串：值与 set 标记要能区分
        let auto = find("images.autoResize");
        assert!(!auto.set && auto.value.is_empty());
        let secret = find("images.urls.credentials");
        assert!(secret.redacted && secret.value.is_empty());
        let empty = find("collab.webUrl");
        assert!(empty.set && empty.value.is_empty());

        assert_eq!(find("statusLine.leftSegments").kind, "array");
        assert_eq!(find("statusLine.leftSegments").value, "[\"vim\",\"model\"]");
        assert_eq!(find("modelRoles").tab, "files");
        assert_eq!(find("modelRoles").kind, "record");
        assert_eq!(find("edit.fuzzyThreshold").kind, "number");
    }

    #[test]
    fn strips_ansi_and_skips_noise_lines() {
        let colored = "\u{1b}[36m[appearance]\u{1b}[39m\n  \u{1b}[33mtheme.dark\u{1b}[39m = titanium (string)\n";
        let entries = parse_config_list(colored);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].key, "theme.dark");
        assert_eq!(entries[0].tab, "appearance");
    }

    fn patch(key: &str, kind: &str, value: Option<&str>) -> OmpConfigEntryPatch {
        OmpConfigEntryPatch {
            key: key.to_string(),
            kind: kind.to_string(),
            value: value.map(str::to_string),
            redacted: false,
        }
    }

    /// 敏感项回传掩码时必须被识别（纵深防御：写进去就等于把真实凭据改成八个星号）。
    #[test]
    fn redacted_mask_is_never_written_back() {
        let masked = OmpConfigEntryPatch {
            key: "images.urls.credentials".to_string(),
            kind: "record".to_string(),
            value: Some(REDACTED_MASK.to_string()),
            redacted: true,
        };
        assert!(is_redacted_mask(&masked), "掩码 + redacted 必须被识别");

        // 用户真填了新值时照常写入
        let replaced = OmpConfigEntryPatch {
            value: Some("user:newpass".to_string()),
            ..masked.clone()
        };
        assert!(!is_redacted_mask(&replaced), "用户填的新值不是掩码");

        // 没标 redacted 的旧调用方保持原行为
        let legacy = OmpConfigEntryPatch {
            redacted: false,
            ..masked
        };
        assert!(!is_redacted_mask(&legacy));
    }

    #[test]
    fn entry_values_are_parsed_by_kind_and_empty_clears() {
        assert_eq!(
            parse_entry_value(&patch("a.b", "boolean", Some("true"))).unwrap(),
            Some(Value::Bool(true))
        );
        assert_eq!(
            parse_entry_value(&patch("a.b", "number", Some("0.95"))).unwrap(),
            Some(Value::Number(0.95.into()))
        );
        assert_eq!(
            parse_entry_value(&patch("a.b", "number", Some("-1"))).unwrap(),
            Some(Value::Number((-1).into()))
        );
        assert_eq!(
            parse_entry_value(&patch("a.b", "array", Some("[\"x\"]"))).unwrap(),
            Some(Value::Sequence(vec![Value::String("x".to_string())]))
        );
        assert!(parse_entry_value(&patch("a.b", "array", Some("{}"))).is_err());
        assert!(parse_entry_value(&patch("a.b", "boolean", Some("maybe"))).is_err());
        // 空串 / None = 删除该键
        assert_eq!(
            parse_entry_value(&patch("a.b", "string", Some("  "))).unwrap(),
            None
        );
        assert_eq!(
            parse_entry_value(&patch("a.b", "string", None)).unwrap(),
            None
        );
    }

    #[test]
    fn entry_patch_writes_nested_dotted_keys() {
        let mut root = parse("theme:\n  dark: titanium\n");
        let path: Vec<&str> = "statusLine.leftSegments".split('.').collect();
        set_at(
            &mut root,
            &path,
            parse_entry_value(&patch(
                "statusLine.leftSegments",
                "array",
                Some("[\"model\"]"),
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            string_list_at(&root, &["statusLine", "leftSegments"]),
            vec!["model"]
        );
        assert_eq!(string_at(&root, &["theme", "dark"]), "titanium");
    }

    #[test]
    fn web_search_enabled_patch_uses_current_key() {
        let patch: OmpConfigPatch = serde_json::from_str(r#"{"webSearchEnabled":false}"#).unwrap();
        assert_eq!(patch.web_search_enabled, Some(false));

        let mut root = parse("{}\n");
        if let Some(value) = patch.web_search_enabled {
            set_at(
                &mut root,
                &["web_search", "enabled"],
                Some(Value::Bool(value)),
            )
            .unwrap();
        }
        assert_eq!(bool_at(&root, &["web_search", "enabled"]), Some(false));
        assert!(render(&root).contains("web_search:"));
    }

    #[test]
    fn reads_model_roles_map() {
        let root = parse("modelRoles:\n  default: a/b:high\n  smol: c/d\n  broken: 3\n");
        let roles = string_map_at(&root, &["modelRoles"]);
        assert_eq!(roles.get("default").map(String::as_str), Some("a/b:high"));
        assert_eq!(roles.get("smol").map(String::as_str), Some("c/d"));
        // 非字符串值不应进入角色表
        assert!(!roles.contains_key("broken"));
    }

    /// 回归：`taskMaxConcurrency` 必须在 JSON 上区分「字段缺失」与「显式 null」。
    ///
    /// 曾经的 bug：直接写 `Option<Option<u64>>`，serde 把 null 折成外层 None
    /// （= 不修改），`remove_at` 的删键分支永远不可达——并发上限设过之后删不掉。
    #[test]
    fn task_max_concurrency_patch_distinguishes_absent_from_null() {
        let absent: OmpConfigPatch = serde_json::from_str("{}").unwrap();
        assert!(
            absent.task_max_concurrency.is_none(),
            "字段缺失必须读成「不修改」"
        );

        let explicit_null: OmpConfigPatch =
            serde_json::from_str(r#"{"taskMaxConcurrency": null}"#).unwrap();
        assert_eq!(
            explicit_null.task_max_concurrency,
            Some(None),
            "显式 null 必须读成「删除该键」"
        );

        let value: OmpConfigPatch = serde_json::from_str(r#"{"taskMaxConcurrency": 8}"#).unwrap();
        assert_eq!(value.task_max_concurrency, Some(Some(8)));
    }

    /// 18.14.2 / 18.16.0 新增的五个键：必须能整存整取，且空值走删键。
    ///
    /// 这三个布尔键与 taskMaxConcurrency 同属三态（缺字段 / null / 有值）：
    /// 少一层 Option 就会把「删键回退默认」折成「不修改」，用户一旦关过开关
    /// 就再也回不到引擎默认。
    #[test]
    fn new_task_and_interaction_keys_round_trip_and_clear() {
        let mut root = parse(
            "task:\n  maxConcurrency: 8\nhindsight:\n  globalScope: true\nbtw:\n  inject: true\ncomposer:\n  predictionAlternatives: true\n",
        );
        assert_eq!(string_at(&root, &["task", "perCallModel"]), "");
        assert_eq!(string_at(&root, &["task", "maxEffort"]), "");
        assert_eq!(bool_at(&root, &["hindsight", "globalScope"]), Some(true));
        assert_eq!(bool_at(&root, &["btw", "inject"]), Some(true));
        assert_eq!(
            bool_at(&root, &["composer", "predictionAlternatives"]),
            Some(true)
        );

        // 三态反序列化
        let absent: OmpConfigPatch = serde_json::from_str("{}").unwrap();
        assert!(absent.hindsight_global_scope.is_none(), "字段缺失 = 不修改");
        let explicit_null: OmpConfigPatch =
            serde_json::from_str(r#"{"hindsightGlobalScope": null}"#).unwrap();
        assert_eq!(
            explicit_null.hindsight_global_scope,
            Some(None),
            "显式 null = 删键回退默认"
        );
        let value: OmpConfigPatch =
            serde_json::from_str(r#"{"btwInject": true, "composerPredictionAlternatives": false}"#)
                .unwrap();
        assert_eq!(value.btw_inject, Some(Some(true)));
        assert_eq!(value.composer_prediction_alternatives, Some(Some(false)));

        // 写入两个字符串键 + 翻一个布尔键
        set_string(&mut root, &["task", "perCallModel"], "eval").unwrap();
        set_string(&mut root, &["task", "maxEffort"], "high").unwrap();
        set_at(&mut root, &["btw", "inject"], Some(Value::Bool(false))).unwrap();
        assert_eq!(string_at(&root, &["task", "perCallModel"]), "eval");
        assert_eq!(string_at(&root, &["task", "maxEffort"]), "high");
        assert_eq!(bool_at(&root, &["btw", "inject"]), Some(false));

        // 删键：布尔键与空父映射一并清掉
        remove_at(&mut root, &["btw", "inject"]).unwrap();
        assert_eq!(bool_at(&root, &["btw", "inject"]), None);
        assert!(!render(&root).contains("btw"), "应连带清掉空的 btw 段");
        // 未涉及的键不受影响
        assert_eq!(number_at(&root, &["task", "maxConcurrency"]), Some(8));
        assert_eq!(bool_at(&root, &["hindsight", "globalScope"]), Some(true));
    }

    /// 回归：snapshot 的三个布尔键必须区分「未设置」与「显式 false」。
    ///
    /// 曾经的实现是 `.unwrap_or(false)`：两者被合并，前端拿到 false 后无从判断
    /// 「用户改过没」，于是保存时一律提交 false——用户在表单里改了**别的**项，
    /// 一次保存就把 omp 里已有的 true 抹成默认值，且没有任何提示。
    #[test]
    fn boolean_snapshot_keys_keep_unset_distinct_from_false() {
        // 未设置：必须是 None，不能是 Some(false)
        let root = parse("task:\n  maxConcurrency: 8\n");
        assert_eq!(bool_at(&root, &["hindsight", "globalScope"]), None);
        assert_eq!(bool_at(&root, &["btw", "inject"]), None);
        assert_eq!(
            bool_at(&root, &["composer", "predictionAlternatives"]),
            None
        );

        // 显式 false：必须是 Some(false)
        let root = parse("hindsight:\n  globalScope: false\nbtw:\n  inject: false\ncomposer:\n  predictionAlternatives: false\n");
        assert_eq!(bool_at(&root, &["hindsight", "globalScope"]), Some(false));
        assert_eq!(bool_at(&root, &["btw", "inject"]), Some(false));
        assert_eq!(
            bool_at(&root, &["composer", "predictionAlternatives"]),
            Some(false)
        );

        // 显式 true：必须是 Some(true)
        let root = parse("btw:\n  inject: true\n");
        assert_eq!(bool_at(&root, &["btw", "inject"]), Some(true));
    }

    /// `update.auto`（omp 后台自更新）与其它布尔键同属三态：
    /// snapshot 要能区分「未设置」（None）与「显式 false」，patch 要能区分
    /// 「不修改」（字段缺失）与「删键」（显式 null）。
    #[test]
    fn update_auto_round_trips_and_clears() {
        let mut root = parse("symbolPreset: nerd\n");
        assert_eq!(bool_at(&root, &["update", "auto"]), None);

        set_at(&mut root, &["update", "auto"], Some(Value::Bool(true))).unwrap();
        assert_eq!(bool_at(&root, &["update", "auto"]), Some(true));
        assert_eq!(
            string_at(&root, &["symbolPreset"]),
            "nerd",
            "未涉及的键不受影响"
        );

        // 翻成 false 仍要能读出来（不能与「未设置」混淆）
        set_at(&mut root, &["update", "auto"], Some(Value::Bool(false))).unwrap();
        assert_eq!(bool_at(&root, &["update", "auto"]), Some(false));

        // 删键：键与空的父映射 update 一并清掉
        remove_at(&mut root, &["update", "auto"]).unwrap();
        assert_eq!(bool_at(&root, &["update", "auto"]), None);
        assert!(
            !render(&root).contains("update"),
            "应连带清掉空的 update 段"
        );

        let absent: OmpConfigPatch = serde_json::from_str("{}").unwrap();
        assert!(absent.update_auto.is_none(), "字段缺失 = 不修改");
        let explicit_null: OmpConfigPatch =
            serde_json::from_str(r#"{"updateAuto": null}"#).unwrap();
        assert_eq!(
            explicit_null.update_auto,
            Some(None),
            "显式 null = 删键回退默认"
        );
        let value: OmpConfigPatch = serde_json::from_str(r#"{"updateAuto": true}"#).unwrap();
        assert_eq!(value.update_auto, Some(Some(true)));
    }

    /// 回归：enum 键必须拒收清单外的值。
    ///
    /// 曾经的实现直接用 `set_string`：调用方传 `"always"` / `"ultra"` 也照写，
    /// 而 omp 对 config.yml 是**严格**加载——启动即退，用户看到的是
    /// 「一开会话就退出」，既无法自证也没法自己修。
    #[test]
    fn enum_keys_reject_values_outside_omp_domain() {
        let mut root = parse("task:\n  maxConcurrency: 8\n");

        // 合法值：照写
        set_enum_string(
            &mut root,
            &["task", "perCallModel"],
            "eval",
            &TASK_PER_CALL_MODES,
        )
        .unwrap();
        assert_eq!(string_at(&root, &["task", "perCallModel"]), "eval");
        set_enum_string(
            &mut root,
            &["task", "maxEffort"],
            "xhigh",
            &TASK_MAX_EFFORTS,
        )
        .unwrap();
        assert_eq!(string_at(&root, &["task", "maxEffort"]), "xhigh");

        // marketplace.autoUpdate 同样受值域约束：写进 notify/off/auto 之外的值
        // 会让 omp 启动即退（config.yml 严格加载）
        for good in MARKETPLACE_AUTO_UPDATES {
            set_enum_string(
                &mut root,
                &["marketplace", "autoUpdate"],
                good,
                &MARKETPLACE_AUTO_UPDATES,
            )
            .unwrap();
            assert_eq!(string_at(&root, &["marketplace", "autoUpdate"]), good);
        }
        for bad in ["never", "NOTIFY", "auto;rm", "off auto"] {
            let error = set_enum_string(
                &mut root,
                &["marketplace", "autoUpdate"],
                bad,
                &MARKETPLACE_AUTO_UPDATES,
            )
            .expect_err(&format!("{bad} 必须被拒"));
            assert!(
                error.contains("marketplace.autoUpdate") && error.contains(bad.trim()),
                "错误信息要点名键与收到的值：{error}"
            );
            assert_eq!(
                string_at(&root, &["marketplace", "autoUpdate"]),
                "auto",
                "被拒后配置必须保持原值"
            );
        }

        // 清单外的值：拒绝且不留下半写状态
        for bad in ["always", "ultra", "OFF", "on;rm", "eval on"] {
            let error = set_enum_string(
                &mut root,
                &["task", "perCallModel"],
                bad,
                &TASK_PER_CALL_MODES,
            )
            .expect_err(&format!("{bad} 必须被拒"));
            assert!(
                error.contains("task.perCallModel") && error.contains(bad.trim()),
                "错误信息要点名键与收到的值：{error}"
            );
            assert_eq!(
                string_at(&root, &["task", "perCallModel"]),
                "eval",
                "被拒后配置必须保持原值"
            );
        }

        // 带空白的合法值：trim 后照写（与 set_string 一致）
        set_enum_string(
            &mut root,
            &["task", "perCallModel"],
            "  on  ",
            &TASK_PER_CALL_MODES,
        )
        .unwrap();
        assert_eq!(string_at(&root, &["task", "perCallModel"]), "on");

        // 空串 = 删键（回退引擎默认），与 set_string 一致
        set_enum_string(
            &mut root,
            &["task", "perCallModel"],
            "  ",
            &TASK_PER_CALL_MODES,
        )
        .unwrap();
        assert_eq!(string_at(&root, &["task", "perCallModel"]), "");
        set_enum_string(
            &mut root,
            &["marketplace", "autoUpdate"],
            "  ",
            &MARKETPLACE_AUTO_UPDATES,
        )
        .unwrap();
        assert_eq!(string_at(&root, &["marketplace", "autoUpdate"]), "");
        // 未涉及的键不受影响
        assert_eq!(string_at(&root, &["task", "maxEffort"]), "xhigh");
    }

    #[test]
    fn task_max_concurrency_round_trips_and_prunes_empty_parent() {
        let mut root = parse("modelRoles:\n  default: a/b\n");
        // 写入 4：保留其余键，落在 task.maxConcurrency
        set_at(
            &mut root,
            &["task", "maxConcurrency"],
            Some(Value::Number(4u64.into())),
        )
        .unwrap();
        assert_eq!(number_at(&root, &["task", "maxConcurrency"]), Some(4));
        assert_eq!(string_at(&root, &["modelRoles", "default"]), "a/b");

        // 删除：键与空的父映射 task 一并清掉（不残留 `task: {}`）
        remove_at(&mut root, &["task", "maxConcurrency"]).unwrap();
        assert_eq!(number_at(&root, &["task", "maxConcurrency"]), None);
        assert!(!render(&root).contains("task"), "应连带清掉空的 task 段");
    }

    #[test]
    fn task_max_concurrency_reads_dirty_value_as_unset() {
        // 手改坏的字符串 / 序列不能回显成「生效值」，界面按未设置（空）处理
        let root = parse("task:\n  maxConcurrency: eight\n");
        assert_eq!(number_at(&root, &["task", "maxConcurrency"]), None);
        let list = parse("task:\n  maxConcurrency: [8]\n");
        assert_eq!(number_at(&list, &["task", "maxConcurrency"]), None);
    }

    #[test]
    fn task_max_concurrency_rejects_zero_and_out_of_range() {
        // 0 在引擎里是「不限」，但上游有把 0 clamp 成 1（串行）的版本；
        // 越界值与 0 一律拒绝，写坏比不写更危险。
        for bad in [0u64, 65, 999] {
            let mut root = parse("{}\n");
            let error = set_task_max_concurrency(&mut root, bad).unwrap_err();
            assert!(
                error.contains("task.maxConcurrency") && error.contains(&bad.to_string()),
                "错误信息要点名键与收到的值：{error}"
            );
            // 被拒后配置不得留下半写状态
            assert_eq!(number_at(&root, &["task", "maxConcurrency"]), None);
        }
        let mut ok = parse("{}\n");
        set_task_max_concurrency(&mut ok, 64).unwrap();
        assert_eq!(number_at(&ok, &["task", "maxConcurrency"]), Some(64));
    }

    #[test]
    fn mcp_namespace_threshold_round_trips_allows_zero_and_rejects_over_max() {
        let mut root = parse("modelRoles:\n  default: a/b\n");
        // 0 是合法值（显式禁用聚合）
        set_mcp_namespace_threshold(&mut root, 0).unwrap();
        assert_eq!(number_at(&root, &["mcp", "namespaceThreshold"]), Some(0));
        assert_eq!(string_at(&root, &["modelRoles", "default"]), "a/b");
        set_mcp_namespace_threshold(&mut root, 20).unwrap();
        assert_eq!(number_at(&root, &["mcp", "namespaceThreshold"]), Some(20));

        // 删除：键与空的父映射 mcp 一并清掉（不残留 `mcp: {}`）
        remove_at(&mut root, &["mcp", "namespaceThreshold"]).unwrap();
        assert_eq!(number_at(&root, &["mcp", "namespaceThreshold"]), None);
        assert!(!render(&root).contains("mcp"), "应连带清掉空的 mcp 段");

        // 越界拒绝且不留半写状态
        for bad in [1001u64, 9999] {
            let mut root = parse("{}\n");
            let error = set_mcp_namespace_threshold(&mut root, bad).unwrap_err();
            assert!(error.contains("mcp.namespaceThreshold"), "错误信息要点名键：{error}");
            assert_eq!(number_at(&root, &["mcp", "namespaceThreshold"]), None);
        }
    }

    #[test]
    fn mcp_namespace_threshold_patch_distinguishes_absent_from_null() {
        let absent: OmpConfigPatch = serde_json::from_str("{}").unwrap();
        assert!(absent.mcp_namespace_threshold.is_none());
        let explicit_null: OmpConfigPatch =
            serde_json::from_str(r#"{"mcpNamespaceThreshold": null}"#).unwrap();
        assert_eq!(explicit_null.mcp_namespace_threshold, Some(None));
        let value: OmpConfigPatch =
            serde_json::from_str(r#"{"mcpNamespaceThreshold": 0}"#).unwrap();
        assert_eq!(value.mcp_namespace_threshold, Some(Some(0)));
    }

    #[test]
    fn raw_write_rejects_stale_baseline_but_allows_matching_and_empty() {
        use std::time::{SystemTime, UNIX_EPOCH};
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("系统时间应有效")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-config-conflict-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.yml");

        // 文件不存在时任何基线都放行（首次创建场景）
        assert!(ensure_no_raw_write_conflict(&path, "").is_ok());

        fs::write(&path, "a: 1\n").unwrap();
        let baseline = content_revision(&path);
        // 基线与磁盘一致 → 放行
        assert!(ensure_no_raw_write_conflict(&path, &baseline).is_ok());

        // 外部改过 → 拒绝，且错误带前端识别的前缀
        fs::write(&path, "a: 2\n").unwrap();
        let err = ensure_no_raw_write_conflict(&path, &baseline).unwrap_err();
        assert!(
            err.starts_with("__CONFIG_CONFLICT__"),
            "冲突错误须带机器可读前缀：{err}"
        );

        // 空基线在文件已存在时也放行（老版本前端不传该字段，不能把它卡死）
        assert!(ensure_no_raw_write_conflict(&path, "").is_ok());

        fs::remove_dir_all(dir).unwrap();
    }
}
