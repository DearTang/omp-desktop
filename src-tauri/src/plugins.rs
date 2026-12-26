//! omp 插件（plugin）生命周期管理：对接 `omp plugin` CLI 子命令。
//!
//! 设计取舍：
//! - 已安装清单 / doctor 走 `omp plugin ... --json`（结构化、稳定）；
//! - 市场浏览没有结构化输出——CLI 里 `discover` 与 `marketplace list` 直接忽略
//!   `--json`（源码参数是 `_flags`），只有人读文本。因此这里改为直接读注册表
//!   `~/.omp/marketplaces.json` 与各市场目录清单 `marketplace.json`，
//!   字段反而比人读输出更全（category / tags / version / author / homepage）；
//! - 所有写操作命令固定为 `omp plugin <action>`，参数逐个以 argv 传递（绝不拼
//!   shell 字符串），并对 scope 做白名单校验，不给 WebView 任意命令执行能力。

use serde::Serialize;
use serde_json::Value as JsonValue;
use std::collections::HashSet;
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use crate::omp_bin::spawn_omp;

/// 只读查询（list / doctor）等待上限
const QUERY_TIMEOUT: Duration = Duration::from_secs(60);
/// `plugin upgrade --dry-run` 等待上限：多数情况只读已落盘的市场缓存，但插件源
/// 需要重新抓取时 omp 会真的走网络（dry-run 输出里就有 "the new version is known
/// only after fetching its source"），不能按纯本地查询给 60s。给到与真升级同量级，
/// 超时会让前端静默保留上一次结果，用户侧表现为「永远检测不到新版本」且无提示。
const DRY_RUN_TIMEOUT: Duration = Duration::from_secs(180);
/// 写操作（install / uninstall / upgrade / marketplace add）等待上限：涉及网络
const MUTATE_TIMEOUT: Duration = Duration::from_secs(300);
/// 返回给前端的输出上限（字符数），避免长日志塞爆 IPC
const OUTPUT_LIMIT: usize = 4000;
/// 单个标识类参数长度上限
const ARG_LIMIT: usize = 512;

/// 市场目录清单的相对路径，按优先级尝试（omp 命名空间优先，Claude Code 兼容回退）
const CATALOG_RELATIVE_PATHS: [&str; 2] = [
    ".omp-plugin/marketplace.json",
    ".claude-plugin/marketplace.json",
];

// ============ 数据模型 ============

/// 已安装的 npm / 本地链接插件（`omp plugin list --json` 的 npm 段）
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PluginNpmEntry {
    pub name: String,
    pub version: String,
    pub path: String,
    /// `omp plugin link` 注册的本地目录；普通 npm 升级命令不接受这类插件。
    pub is_linked: bool,
    /// 随 ompDesktop 分发的插件标识；版本只跟随应用。
    pub managed_by: String,
    pub description: String,
    pub enabled: bool,
    /// null 语义在 CLI 里表示「按默认特性」，这里统一落成空数组
    pub enabled_features: Vec<String>,
    pub available_features: Vec<String>,
    pub extension_count: usize,
    pub skill_count: usize,
    /// manifest.skills 声明目录拼上插件根后的绝对路径（安检扫描目标）
    pub skill_roots: Vec<String>,
    /// manifest 是否显式声明 skills（显式空数组表示插件没有技能，不能回退扫插件根）
    #[serde(skip)]
    pub manifest_skills_declared: bool,
    /// 安检目标验证错误；不序列化到前端，由安检状态显示为 error
    #[serde(skip)]
    pub scan_error: String,
}

/// 已安装的市场插件（`omp plugin list --json` 的 marketplace 段）
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PluginMarketplaceInstalled {
    /// `name@marketplace`
    pub id: String,
    /// 插件名（id 去掉 `@marketplace` 后缀）；卡片只显示这个，前端不自己切字符串
    pub name: String,
    pub marketplace: String,
    pub scope: String,
    pub version: String,
    pub enabled: bool,
    /// 被同 id 的 project 作用域安装遮蔽（project 优先加载）
    pub shadowed: bool,
    /// 安装落盘目录（用户级缓存 / 项目 vendored，安检扫描目标）
    pub install_path: String,
    /// 安装目录验证错误；不发送到普通插件列表
    #[serde(skip)]
    pub scan_error: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PluginListSnapshot {
    pub npm: Vec<PluginNpmEntry>,
    pub marketplace: Vec<PluginMarketplaceInstalled>,
    /// `omp` 可执行文件不可用或命令失败时的原因（清单为空时用于提示）
    pub error: String,
}

/// 供其他模块（skill_security）复用的已装清单快照
pub fn list_plugins_snapshot() -> PluginListSnapshot {
    list_plugins_impl()
}

/// 已配置的市场源（~/.omp/marketplaces.json）
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PluginMarketplaceSource {
    pub name: String,
    pub source_type: String,
    pub source_uri: String,
    /// 目录清单的绝对路径（可能含 `~`），为空表示未能定位
    pub catalog_path: String,
    pub updated_at: String,
}

/// 市场目录里可安装的插件条目
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MarketplacePluginEntry {
    /// `name@marketplace`
    pub id: String,
    /// 插件名（id 去掉 `@marketplace` 后缀）；卡片只显示这个，前端不自己切字符串
    pub name: String,
    pub marketplace: String,
    pub description: String,
    pub version: String,
    pub category: String,
    pub author: String,
    pub homepage: String,
    /// string（相对路径）/ github / url / git-subdir / npm
    pub source_kind: String,
    pub installed: bool,
}

/// 写操作统一结果
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCommandResult {
    pub ok: bool,
    /// 实际执行的命令（展示与排障用）
    pub command: String,
    pub output: String,
    pub exit_code: Option<i32>,
    pub error: String,
}

/// `omp plugin doctor` 的单条检查
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PluginDoctorCheck {
    pub name: String,
    /// ok / warning / error
    pub status: String,
    pub message: String,
    pub fixed: bool,
}

/// 待更新的已装插件（`omp plugin upgrade --dry-run` 的权威结论）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdateEntry {
    /// `name@marketplace`
    pub id: String,
    /// 插件名（id 去掉 `@marketplace` 后缀）；卡片只显示这个，前端不自己切字符串
    pub name: String,
    /// 已装版本
    pub current: String,
    /// 市场里的新版本
    pub latest: String,
}

/// 插件更新检查结果
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdateCheck {
    /// 有新版本的插件
    pub updates: Vec<PluginUpdateEntry>,
    /// 检查失败的原因；空串表示检查成功（哪怕没有更新）
    pub error: String,
}

// ============ 路径 ============

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub(crate) fn user_home() -> Option<PathBuf> {
    home_dir()
}

fn omp_root() -> Option<PathBuf> {
    home_dir().map(|home| home.join(".omp"))
}

fn marketplaces_registry_path() -> Option<PathBuf> {
    omp_root().map(|root| root.join("marketplaces.json"))
}

pub(crate) fn plugins_dir() -> Option<PathBuf> {
    omp_root().map(|root| root.join("plugins"))
}

/// 展开路径开头的 `~`（marketplaces.json 里 catalogPath 可能带波浪号）
fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

// ============ 参数校验 ============

/// 标识类参数（插件名 / 安装目标 / 市场名）通用校验：
/// 非空、限长、不以 `-` 开头（避免被 omp 当成 flag 解析）。
fn validate_arg(label: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{label}不能为空"));
    }
    if trimmed.chars().count() > ARG_LIMIT {
        return Err(format!("{label}过长（上限 {ARG_LIMIT} 字符）"));
    }
    if trimmed.starts_with('-') {
        return Err(format!("{label}不能以连字符开头"));
    }
    Ok(trimmed.to_string())
}

/// scope 白名单：空 = 交给 omp 默认（user）
fn normalize_scope(scope: Option<&str>) -> Result<Option<&'static str>, String> {
    match scope.map(str::trim).filter(|item| !item.is_empty()) {
        None => Ok(None),
        Some("user") => Ok(Some("user")),
        Some("project") => Ok(Some("project")),
        Some(other) => Err(format!("未知作用域：{other}（仅支持 user / project）")),
    }
}

// ============ 进程执行 ============

fn truncate(text: String) -> String {
    if text.chars().count() <= OUTPUT_LIMIT {
        return text;
    }
    let head: String = text.chars().take(OUTPUT_LIMIT).collect();
    format!("{head}\n…（输出已截断）")
}

/// 命令展示串（仅用于回显，不参与执行）
fn display_command(args: &[String]) -> String {
    let mut parts = vec!["omp".to_string()];
    parts.extend(args.iter().cloned());
    parts.join(" ")
}

/// 执行 omp 插件命令，stdout 与 stderr **分开**返回。
///
/// 调用方按语义选流：解析结构化输出（JSON / dry-run 清单）只认 stdout——
/// stderr 里固定有 `Warning: MCP server … failed to connect` 之类的告警，
/// 混进来会毁掉解析边界（skill_security 的 `EOF while parsing a list` 同类）。
fn run_omp_split(
    args: &[String],
    timeout: Duration,
) -> Result<(Option<i32>, String, String), String> {
    if args.is_empty() {
        return Err("插件命令为空".to_string());
    }

    let refs: Vec<&str> = args.iter().map(|item| item.as_str()).collect();
    let mut command = spawn_omp(&refs, None);
    let proxy_url = crate::proxy::effective_url(None);
    crate::session_process::apply_proxy_env(&mut command, proxy_url.as_deref());
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| {
            format!(
                "启动 omp 失败：{err}{}",
                crate::omp_env::spawn_enoent_hint(&err)
            )
        })?;

    let stdout_handle = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    // 树杀：child 是 cmd /C 包装进程，kill() 只杀 cmd，
                    // npm install/node 等孙进程会继续写盘（「已终止」不能是假的）
                    crate::omp_bin::kill_process_tree(&mut child);
                    return Err(format!(
                        "omp 插件命令超时（超过 {} 秒），已终止",
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(120));
            }
            Err(err) => return Err(format!("等待 omp 插件命令失败：{err}")),
        }
    };

    let stdout = stdout_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    Ok((status.code(), stdout, stderr))
}

/// 执行 omp 插件命令：无窗口、stdout/stderr 全量读取（防管道写满阻塞）、带超时。
///
/// 返回**合并流**（stdout 在前，stderr 追加在后）。只用于「给人看」或「抠 JSON」的
/// 旧路径；需要区分流的调用方用 `run_omp_split`。
fn run_omp(args: &[String], timeout: Duration) -> Result<(Option<i32>, String), String> {
    let (code, stdout, stderr) = run_omp_split(args, timeout)?;
    let mut text = stdout;
    let trimmed = stderr.trim();
    if !trimmed.is_empty() {
        if !text.trim().is_empty() {
            text.push('\n');
        }
        text.push_str(trimmed);
    }
    Ok((code, truncate(text.trim().to_string())))
}

/// 从命令输出里抠出 JSON：整体解析失败时，取首个 `{`/`[` 到末个 `}`/`]` 的子串
/// （stderr 合并到尾部时会带来噪声）。
fn extract_json(text: &str) -> Option<JsonValue> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<JsonValue>(trimmed) {
        return Some(value);
    }
    let start = trimmed.find(|ch| ch == '{' || ch == '[')?;
    let tail = &trimmed[start..];
    let end = tail.rfind(|ch| ch == '}' || ch == ']')? + 1;
    serde_json::from_str::<JsonValue>(&tail[..end]).ok()
}

/// bun shim / cli.js 自身的启动期错误（omp 自更新正在替换 `dist/cli.js` 时必然出现）。
///
/// 这类输出**不是** JSON，也不是人读文本，而是 shim 打的 `error: Module not found …` /
/// `error: Script not found …`。若不识别，回退的「首 { 到末 }」会把压缩后的
/// cli.js 源码抠出来当前提，错误文案变成几百个字符的乱码，真实原因被埋掉。
fn shim_error_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| line.starts_with("error: "))
        .map(|line| {
            let line = line.to_string();
            // 单行上限：bun 的诊断块很长，取首行 + 缩略即可定位
            if line.chars().count() > 200 {
                let head: String = line.chars().take(200).collect();
                format!("{head}…")
            } else {
                line
            }
        })
}

fn run_omp_json(args: &[String], timeout: Duration) -> Result<JsonValue, String> {
    let command = display_command(args);
    let (code, output) = run_omp(args, timeout)?;
    if let Some(shim_error) = shim_error_line(&output) {
        return Err(format!(
            "`{command}` 没跑起来（退出码 {code:?}）：{shim_error}。omp 正在自更新或安装损坏，稍后重试；持续失败就重装 omp"
        ));
    }
    extract_json(&output).ok_or_else(|| {
        if output.trim().is_empty() {
            format!("`{command}` 没有输出（退出码 {code:?}）")
        } else {
            let preview: String = output.lines().take(3).collect::<Vec<_>>().join(" / ");
            format!("`{command}` 输出无法解析为 JSON：{preview}")
        }
    })
}

fn arg(value: &str) -> String {
    value.to_string()
}

/// 执行写操作并包装成统一结果（命令执行失败不抛错，交由前端展示输出）
pub(crate) fn run_mutation(args: Vec<String>) -> Result<PluginCommandResult, String> {
    let command = display_command(&args);
    log::info!("omp 插件命令：{command}");
    match run_omp(&args, MUTATE_TIMEOUT) {
        Ok((exit_code, output)) => {
            let ok = exit_code == Some(0);
            if !ok {
                // 失败必须带输出尾部：退出码只说「失败了」，不说为什么。前端虽然
                // 也展示 output，但用户报障时带来的是日志包，不是当时的界面——
                // 2026-10-29 排查「omp plugin marketplace update 失败」时就只有
                // 一行 exit=Some(1)，真实原因（代理/网络）完全看不到。
                let tail: String = output
                    .lines()
                    .rev()
                    .take(3)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join(" / ");
                log::warn!("omp 插件命令失败：{command} exit={exit_code:?} 输出尾部={tail}");
            }
            Ok(PluginCommandResult {
                ok,
                command,
                error: if ok {
                    String::new()
                } else {
                    match exit_code {
                        Some(code) => format!("命令退出码 {code}"),
                        None => "命令被信号中断".to_string(),
                    }
                },
                output,
                exit_code,
            })
        }
        Err(err) => {
            // 启动失败 / 超时走这里；不进上面的 Ok 分支，日志里要留完整原因
            log::warn!("omp 插件命令执行失败：{command} 原因={err}");
            Ok(PluginCommandResult {
                ok: false,
                command,
                output: String::new(),
                exit_code: None,
                error: err,
            })
        }
    }
}

// ============ JSON 读取辅助 ============

fn as_string(value: &JsonValue) -> String {
    value.as_str().unwrap_or_default().to_string()
}

fn field(value: &JsonValue, key: &str) -> String {
    value.get(key).map(as_string).unwrap_or_default()
}

fn json_string_list(value: &JsonValue, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(|node| node.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn json_array_len(value: &JsonValue, key: &str) -> usize {
    value
        .get(key)
        .and_then(|node| node.as_array())
        .map(|items| items.len())
        .unwrap_or(0)
}

/// manifest.skills 只接受规范相对路径。字符串层面的盘符 / UNC 校验不能依赖
/// 当前构建平台，否则 Windows 路径在 Unix CI 上会被误当普通相对路径。
fn manifest_skill_relative_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("manifest skills 路径不能为空".to_string());
    }
    let normalized = trimmed.replace('\\', "/");
    let looks_drive_qualified = normalized.as_bytes().get(1) == Some(&b':')
        && normalized
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic);
    if normalized.starts_with('/') || looks_drive_qualified {
        return Err(format!("manifest skills 路径必须为相对路径：{trimmed}"));
    }

    let mut relative = PathBuf::new();
    for part in normalized.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err(format!("manifest skills 路径禁止包含 ..：{trimmed}")),
            value if value.contains(':') => {
                return Err(format!("manifest skills 路径禁止包含盘符：{trimmed}"))
            }
            value => relative.push(value),
        }
    }
    if relative.as_os_str().is_empty() {
        return Err("manifest skills 路径不能只包含 . 或斜杠".to_string());
    }
    Ok(relative)
}

/// 将 manifest 声明解析为 canonical 目录；路径必须在插件根内且真实存在。
fn resolve_manifest_skill_roots(base: &str, manifest: &JsonValue) -> Result<Vec<PathBuf>, String> {
    let Some(skills) = manifest.get("skills") else {
        return Ok(Vec::new());
    };
    let items = skills
        .as_array()
        .ok_or("manifest skills 必须是字符串数组")?;
    if items.is_empty() {
        return Ok(Vec::new());
    }
    if base.trim().is_empty() {
        return Err("插件根目录为空，无法验证 manifest skills".to_string());
    }
    let base_path = Path::new(base);
    if !base_path.is_absolute() {
        return Err(format!("插件根目录必须是绝对路径：{base}"));
    }
    let canonical_base =
        fs::canonicalize(base_path).map_err(|err| format!("无法验证插件根目录 {base}：{err}"))?;
    if !canonical_base.is_dir() {
        return Err(format!("插件根目录不是目录：{base}"));
    }

    let mut roots = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let raw = item
            .as_str()
            .ok_or_else(|| format!("manifest skills[{}] 必须是字符串", index))?;
        let relative = manifest_skill_relative_path(raw)?;
        let candidate = canonical_base.join(relative);
        let canonical = fs::canonicalize(&candidate)
            .map_err(|err| format!("无法验证 manifest skills 路径 {raw}：{err}"))?;
        if !canonical.starts_with(&canonical_base) {
            return Err(format!("manifest skills 路径逃逸插件根目录：{raw}"));
        }
        if !canonical.is_dir() {
            return Err(format!("manifest skills 路径不是目录：{raw}"));
        }
        if !roots.contains(&canonical) {
            roots.push(canonical);
        }
    }
    Ok(roots)
}

// ============ 已安装清单 ============

fn parse_npm_entry(value: &JsonValue) -> PluginNpmEntry {
    let manifest = value.get("manifest").cloned().unwrap_or(JsonValue::Null);
    let available_features = manifest
        .get("features")
        .and_then(|node| node.as_object())
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    let base = field(value, "path");
    let manifest_skills_declared = manifest.get("skills").is_some();
    let (skill_roots, scan_error) = match resolve_manifest_skill_roots(&base, &manifest) {
        Ok(roots) => (
            roots
                .into_iter()
                .map(|path| path.to_string_lossy().to_string())
                .collect(),
            String::new(),
        ),
        Err(err) => (Vec::new(), err),
    };
    let (is_linked, managed_by) = plugin_origin(&base);
    PluginNpmEntry {
        name: field(value, "name"),
        version: field(value, "version"),
        path: base,
        is_linked,
        managed_by,
        description: field(&manifest, "description"),
        // 字段缺失时按启用处理（omp 只在显式禁用时写 enabled: false）
        enabled: value
            .get("enabled")
            .and_then(|node| node.as_bool())
            .unwrap_or(true),
        enabled_features: json_string_list(value, "enabledFeatures"),
        available_features,
        extension_count: json_array_len(&manifest, "extensions"),
        skill_count: json_array_len(&manifest, "skills"),
        skill_roots,
        manifest_skills_declared,
        scan_error,
    }
}

fn plugin_origin(base: &str) -> (bool, String) {
    let path = Path::new(base);
    // Windows 的目录联接（NTFS Junction）在 Rust std 中 file_type().is_symlink() 返回 false，
    // 而 read_link 同时识别符号链接与目录联接。
    let linked = fs::read_link(path).is_ok();
    let managed_by = fs::read_to_string(path.join("package.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<JsonValue>(&text).ok())
        .and_then(|package| {
            let read = |key: &str| {
                package
                    .get(key)
                    .and_then(|manifest| manifest.get("managedBy"))
                    .and_then(JsonValue::as_str)
                    .map(str::to_string)
            };
            read("omp").or_else(|| read("pi"))
        })
        .unwrap_or_default();
    (linked, managed_by)
}

fn parse_marketplace_installed(value: &JsonValue) -> PluginMarketplaceInstalled {
    let id = field(value, "id");
    let (name, marketplace) = split_plugin_id(&id);
    let entry = value
        .get("entries")
        .and_then(|node| node.as_array())
        .and_then(|items| items.first())
        .cloned()
        .unwrap_or(JsonValue::Null);
    PluginMarketplaceInstalled {
        id,
        name,
        marketplace,
        scope: field(value, "scope"),
        version: field(&entry, "version"),
        enabled: entry
            .get("enabled")
            .and_then(|node| node.as_bool())
            .unwrap_or(true),
        shadowed: value
            .get("shadowedBy")
            .map(|node| !node.is_null())
            .unwrap_or(false),
        install_path: field(&entry, "installPath"),
        scan_error: String::new(),
    }
}

/// `name@marketplace` → (name, marketplace)；无法拆分时整体作为 name
fn split_plugin_id(id: &str) -> (String, String) {
    match id.rfind('@') {
        Some(index) if index > 0 && index + 1 < id.len() => {
            (id[..index].to_string(), id[index + 1..].to_string())
        }
        _ => (id.to_string(), String::new()),
    }
}

fn list_plugins_impl() -> PluginListSnapshot {
    let args = vec![arg("plugin"), arg("list"), arg("--json")];
    let value = match run_omp_json(&args, QUERY_TIMEOUT) {
        Ok(value) => value,
        Err(err) => {
            return PluginListSnapshot {
                npm: Vec::new(),
                marketplace: Vec::new(),
                error: err,
            }
        }
    };

    let npm = value
        .get("npm")
        .and_then(|node| node.as_array())
        .map(|items| items.iter().map(parse_npm_entry).collect())
        .unwrap_or_default();
    let marketplace = value
        .get("marketplace")
        .and_then(|node| node.as_array())
        .map(|items| items.iter().map(parse_marketplace_installed).collect())
        .unwrap_or_default();

    PluginListSnapshot {
        npm,
        marketplace,
        error: String::new(),
    }
}

/// 已安装的市场插件 id 集合（市场页标记「已安装」用；失败不致命）
fn installed_marketplace_ids() -> HashSet<String> {
    list_plugins_impl()
        .marketplace
        .into_iter()
        .map(|item| item.id)
        .collect()
}

// ============ 市场源 ============

/// 读 `~/.omp/marketplaces.json`；文件缺失时回落解析 CLI 文本
/// （回落路径拿不到 catalogPath，市场页会再尝试缓存目录）。
fn read_marketplace_sources() -> Result<Vec<PluginMarketplaceSource>, String> {
    let mut sources = Vec::new();
    if let Some(path) = marketplaces_registry_path() {
        if path.is_file() {
            let text = fs::read_to_string(&path)
                .map_err(|err| format!("读取 marketplaces.json 失败：{err}"))?;
            let value: JsonValue = serde_json::from_str(&text)
                .map_err(|err| format!("解析 marketplaces.json 失败：{err}"))?;
            if let Some(items) = value.get("marketplaces").and_then(|node| node.as_array()) {
                for item in items {
                    sources.push(PluginMarketplaceSource {
                        name: field(item, "name"),
                        source_type: field(item, "sourceType"),
                        source_uri: field(item, "sourceUri"),
                        catalog_path: field(item, "catalogPath"),
                        updated_at: field(item, "updatedAt"),
                    });
                }
            }
            return Ok(sources);
        }
    }

    // 回落：CLI 文本（`Configured Marketplaces:` 后的 `  <name>  <uri>` 行）
    let args = vec![arg("plugin"), arg("marketplace"), arg("list")];
    let Ok((_, output)) = run_omp(&args, QUERY_TIMEOUT) else {
        return Ok(sources);
    };
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.ends_with(':') || trimmed.starts_with("No marketplaces") {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(name) = parts.next() else { continue };
        let uri = parts.collect::<Vec<_>>().join(" ");
        sources.push(PluginMarketplaceSource {
            name: name.to_string(),
            source_type: String::new(),
            source_uri: uri,
            catalog_path: String::new(),
            updated_at: String::new(),
        });
    }
    Ok(sources)
}

/// 定位市场目录清单：优先注册表记录的 catalogPath，缺失时回落到缓存目录。
fn resolve_catalog_path(source: &PluginMarketplaceSource) -> Option<PathBuf> {
    if !source.catalog_path.trim().is_empty() {
        let candidate = expand_tilde(&source.catalog_path);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let cache_root = plugins_dir()?
        .join("cache")
        .join("marketplaces")
        .join(&source.name);
    for relative in CATALOG_RELATIVE_PATHS {
        let candidate = cache_root.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn source_kind_of(value: &JsonValue) -> String {
    match value.get("source") {
        Some(JsonValue::String(_)) => "path".to_string(),
        Some(node) => field(node, "source"),
        None => String::new(),
    }
}

fn author_of(value: &JsonValue) -> String {
    match value.get("author") {
        Some(JsonValue::String(text)) => text.clone(),
        Some(node) => field(node, "name"),
        None => String::new(),
    }
}

/// 读单个市场的目录清单并展开插件条目；清单缺失/损坏时返回原因（调用方跳过该市场）
fn read_catalog(
    source: &PluginMarketplaceSource,
    installed: &HashSet<String>,
) -> Result<Vec<MarketplacePluginEntry>, String> {
    let path = resolve_catalog_path(source)
        .ok_or_else(|| format!("未找到市场「{}」的目录清单，可尝试刷新该市场", source.name))?;
    let text = fs::read_to_string(&path).map_err(|err| format!("读取目录清单失败：{err}"))?;
    let value: JsonValue =
        serde_json::from_str(&text).map_err(|err| format!("解析目录清单失败：{err}"))?;
    let items = value
        .get("plugins")
        .and_then(|node| node.as_array())
        .ok_or_else(|| "目录清单缺少 plugins 字段".to_string())?;

    Ok(items
        .iter()
        .map(|item| {
            let name = field(item, "name");
            let id = format!("{name}@{}", source.name);
            MarketplacePluginEntry {
                installed: installed.contains(&id),
                id,
                name,
                marketplace: source.name.clone(),
                description: field(item, "description"),
                version: field(item, "version"),
                category: field(item, "category"),
                author: author_of(item),
                homepage: field(item, "homepage"),
                source_kind: source_kind_of(item),
            }
        })
        .filter(|entry| !entry.name.is_empty())
        .collect())
}

fn list_marketplace_plugins_impl(
    marketplace: Option<&str>,
) -> Result<Vec<MarketplacePluginEntry>, String> {
    let sources = read_marketplace_sources()?;
    let requested = marketplace.map(str::trim).filter(|item| !item.is_empty());

    let selected: Vec<&PluginMarketplaceSource> = match requested {
        Some(name) => {
            let matched: Vec<&PluginMarketplaceSource> = sources
                .iter()
                .filter(|source| source.name == name)
                .collect();
            if matched.is_empty() {
                return Err(format!("未找到市场「{name}」，请先在市场管理中刷新或添加"));
            }
            matched
        }
        None => sources.iter().collect(),
    };

    let installed = installed_marketplace_ids();
    let mut out = Vec::new();
    for source in selected {
        match read_catalog(source, &installed) {
            Ok(mut entries) => out.append(&mut entries),
            Err(err) => log::warn!("市场「{}」目录读取失败：{err}", source.name),
        }
    }
    Ok(out)
}

// ============ Tauri 命令 ============

#[tauri::command]
pub async fn list_plugins() -> PluginListSnapshot {
    tauri::async_runtime::spawn_blocking(list_plugins_impl)
        .await
        .unwrap_or_else(|err| PluginListSnapshot {
            npm: Vec::new(),
            marketplace: Vec::new(),
            error: format!("插件清单任务异常：{err}"),
        })
}

#[tauri::command]
pub async fn list_plugin_marketplaces() -> Result<Vec<PluginMarketplaceSource>, String> {
    tauri::async_runtime::spawn_blocking(read_marketplace_sources)
        .await
        .map_err(|err| format!("市场清单任务异常：{err}"))?
}

#[tauri::command]
pub async fn list_marketplace_plugins(
    marketplace: Option<String>,
) -> Result<Vec<MarketplacePluginEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        list_marketplace_plugins_impl(marketplace.as_deref())
    })
    .await
    .map_err(|err| format!("市场插件任务异常：{err}"))?
}

#[tauri::command]
pub async fn plugin_install(
    target: String,
    scope: Option<String>,
    force: bool,
) -> Result<PluginCommandResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = validate_arg("安装目标", &target)?;
        let scope = normalize_scope(scope.as_deref())?;
        let mut args = vec![arg("plugin"), arg("install"), target];
        if let Some(scope) = scope {
            args.push(arg("--scope"));
            args.push(arg(scope));
        }
        if force {
            args.push(arg("--force"));
        }
        run_mutation(args)
    })
    .await
    .map_err(|err| format!("插件安装任务异常：{err}"))?
}

#[tauri::command]
pub async fn plugin_uninstall(
    name: String,
    scope: Option<String>,
) -> Result<PluginCommandResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = validate_arg("插件名", &name)?;
        let scope = normalize_scope(scope.as_deref())?;
        let mut args = vec![arg("plugin"), arg("uninstall"), name];
        if let Some(scope) = scope {
            args.push(arg("--scope"));
            args.push(arg(scope));
        }
        run_mutation(args)
    })
    .await
    .map_err(|err| format!("插件卸载任务异常：{err}"))?
}

#[tauri::command]
pub async fn plugin_set_enabled(
    app: tauri::AppHandle,
    name: String,
    enabled: bool,
    scope: Option<String>,
) -> Result<PluginCommandResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = validate_arg("插件名", &name)?;
        if enabled {
            crate::skill_security::ensure_plugin_enable_allowed(&app, &name)?;
        }
        let scope = normalize_scope(scope.as_deref())?;
        let action = if enabled { "enable" } else { "disable" };
        let mut args = vec![arg("plugin"), arg(action), name];
        if let Some(scope) = scope {
            args.push(arg("--scope"));
            args.push(arg(scope));
        }
        run_mutation(args)
    })
    .await
    .map_err(|err| format!("插件启停任务异常：{err}"))?
}

fn is_safe_package_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.contains(['/', '\\', ':', '\0'])
}

/// 区分非 scoped 插件的 `@version`/`@tag` 与市场后缀 `@marketplace`。
fn looks_like_npm_version_spec(spec: &str) -> bool {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return false;
    }
    trimmed.bytes().next().is_some_and(|byte| {
        byte.is_ascii_digit() || matches!(byte, b'^' | b'~' | b'=' | b'>' | b'<' | b'*')
    }) || matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "latest" | "next" | "canary" | "beta" | "alpha" | "rc"
    )
}

/// 解析待升级目标对应的 `node_modules` 相对路径；拒绝路径穿越，剥离 npm 版本说明符。
/// 返回 `Ok(None)` 表示市场插件（`name@marketplace`），不在 `node_modules` 下。
fn upgrade_node_modules_relative(name: &str) -> Result<Option<PathBuf>, String> {
    if name.starts_with('/')
        || name.contains('\\')
        || name.contains(':')
        || name.split('/').any(|part| part == "..")
    {
        return Err(format!("插件名包含非法路径字符：{name}"));
    }
    if name.starts_with('@') {
        let Some((scope, rest)) = name.split_once('/') else {
            return Err(format!("插件名格式非法：{name}"));
        };
        let pkg = rest.split_once('@').map_or(rest, |(pkg, _)| pkg);
        if !is_safe_package_segment(scope) || !is_safe_package_segment(pkg) {
            return Err(format!("插件名包含非法路径字符：{name}"));
        }
        return Ok(Some(PathBuf::from(scope).join(pkg)));
    }
    if let Some((pkg, suffix)) = name.split_once('@') {
        if !is_safe_package_segment(pkg) {
            return Err(format!("插件名包含非法路径字符：{name}"));
        }
        if !looks_like_npm_version_spec(suffix) {
            return Ok(None);
        }
        return Ok(Some(PathBuf::from(pkg)));
    }
    if !is_safe_package_segment(name) {
        return Err(format!("插件名包含非法路径字符：{name}"));
    }
    Ok(Some(PathBuf::from(name)))
}

/// 拦截不允许走普通 npm 升级的单插件目标（应用内置或本地链接插件）。
fn reject_unmanaged_upgrade_in(plugins_root: &Path, name: &str) -> Result<(), String> {
    let Some(relative) = upgrade_node_modules_relative(name)? else {
        return Ok(());
    };
    let path = plugins_root.join("node_modules").join(relative);
    if fs::symlink_metadata(&path).is_err() {
        return Ok(());
    }
    let (linked, managed_by) = plugin_origin(&path.to_string_lossy());
    if managed_by == "ompDesktop" {
        return Err("应用内置插件随应用版本更新，不支持单独升级".to_string());
    }
    if linked {
        return Err("本地链接插件不支持单独升级".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn plugin_upgrade(
    name: Option<String>,
    scope: Option<String>,
) -> Result<PluginCommandResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut args = vec![arg("plugin"), arg("upgrade")];
        if let Some(raw) = name
            .as_deref()
            .map(str::trim)
            .filter(|item| !item.is_empty())
        {
            let validated = validate_arg("插件名", raw)?;
            if let Some(root) = plugins_dir() {
                reject_unmanaged_upgrade_in(&root, &validated)?;
            }
            args.push(validated);
        }
        let scope = normalize_scope(scope.as_deref())?;
        if let Some(scope) = scope {
            args.push(arg("--scope"));
            args.push(arg(scope));
        }
        run_mutation(args)
    })
    .await
    .map_err(|err| format!("插件升级任务异常：{err}"))?
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PluginFeaturesResult {
    pub plugin: String,
    /// null 归一成空数组：GUI 只需要「当前启用」与「可选项」两个列表
    pub enabled_features: Vec<String>,
    pub available_features: Vec<String>,
}

fn json_string_array(value: &JsonValue) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn run_plugin_features(
    name: String,
    enable: Option<Vec<String>>,
    disable: Option<Vec<String>>,
) -> Result<PluginFeaturesResult, String> {
    let name = validate_arg("插件名", &name)?;
    // `--json` 不能漏：该命令默认输出人读文本（"Features for ..."），
    // run_omp_json 会因解析失败把整个能力面板打成「不支持」（前端把错误吞成
    // supported:false，界面上只是开关消失，不会报错）。
    let mut args = vec![arg("plugin"), arg("features"), name, arg("--json")];
    // 能力名进命令行，与插件名同款校验（拒绝 NUL/换行注入）
    for (flag, list) in [
        ("--enable", enable.as_deref()),
        ("--disable", disable.as_deref()),
    ] {
        let Some(items) = list else { continue };
        let joined = items
            .iter()
            .map(|item| validate_arg("能力名", item))
            .collect::<Result<Vec<_>, _>>()?
            .join(",");
        if joined.is_empty() {
            continue;
        }
        args.push(arg(flag));
        args.push(joined);
    }
    let timeout = if enable.is_some() || disable.is_some() {
        MUTATE_TIMEOUT
    } else {
        QUERY_TIMEOUT
    };
    let value = run_omp_json(&args, timeout)?;
    Ok(PluginFeaturesResult {
        plugin: field(&value, "plugin"),
        enabled_features: json_string_array(
            value.get("enabledFeatures").unwrap_or(&JsonValue::Null),
        ),
        available_features: json_string_array(
            value.get("availableFeatures").unwrap_or(&JsonValue::Null),
        ),
    })
}

/// 只读查询插件的可开关能力（`omp plugin features <name> --json`）。
/// 写操作拆到 `plugin_set_features`，保证远程只读模式不能越权改插件配置。
#[tauri::command]
pub async fn plugin_features(name: String) -> Result<PluginFeaturesResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_plugin_features(name, None, None))
        .await
        .map_err(|err| format!("插件能力任务异常：{err}"))?
}

/// 修改插件的可开关能力（`omp plugin features --enable/--disable`），需写权限。
#[tauri::command]
pub async fn plugin_set_features(
    name: String,
    enable: Option<Vec<String>>,
    disable: Option<Vec<String>>,
) -> Result<PluginFeaturesResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_plugin_features(name, enable, disable))
        .await
        .map_err(|err| format!("插件能力任务异常：{err}"))?
}

#[tauri::command]
pub async fn plugin_marketplace_add(source: String) -> Result<PluginCommandResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = validate_arg("市场源", &source)?;
        run_mutation(vec![arg("plugin"), arg("marketplace"), arg("add"), source])
    })
    .await
    .map_err(|err| format!("市场添加任务异常：{err}"))?
}

#[tauri::command]
pub async fn plugin_marketplace_remove(name: String) -> Result<PluginCommandResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = validate_arg("市场名", &name)?;
        run_mutation(vec![arg("plugin"), arg("marketplace"), arg("remove"), name])
    })
    .await
    .map_err(|err| format!("市场移除任务异常：{err}"))?
}

#[tauri::command]
pub async fn plugin_marketplace_update(
    name: Option<String>,
) -> Result<PluginCommandResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut args = vec![arg("plugin"), arg("marketplace"), arg("update")];
        if let Some(raw) = name
            .as_deref()
            .map(str::trim)
            .filter(|item| !item.is_empty())
        {
            args.push(validate_arg("市场名", raw)?);
        }
        run_mutation(args)
    })
    .await
    .map_err(|err| format!("市场刷新任务异常：{err}"))?
}

/// 解析 `omp plugin upgrade --dry-run` 的输出，取出待更新项。
///
/// dry-run 输出形如（stdout）：
/// `[dry-run] Would upgrade mattpocock-skills@mattpocock (user): 1.3.1 -> 1.3.2`
///
/// 为什么用 dry-run 而不是自己比对市场清单：市场清单里插件条目的 `version`
/// 字段**经常是空的**（anthropic / ponytail / claude-plugins-official 全都空，
/// 版本只写在各插件目录的 `.claude-plugin/plugin.json` 里），自己比对永远
/// 判不出「有新版本」。dry-run 走的是 omp 自己的安装记录与市场源，结论权威。
///
/// 只认 `"): "` 这一个分隔符：`rsplit_once` 之外的切法都会在 id 自带冒号时
/// 把 id 与版本一起切错——marketplace 允许 git URL 形态（`git@github.com:org/repo`），
/// 那时 `name@marketplace` 里就带冒号。
fn parse_dry_run_upgrades(output: &str) -> Vec<PluginUpdateEntry> {
    let mut out = Vec::new();
    for line in output.lines() {
        let Some(rest) = line.trim().strip_prefix("[dry-run] Would upgrade ") else {
            continue;
        };
        // `name@marketplace (scope): from -> to`
        let Some((id, versions)) = rest.split_once("): ") else {
            continue;
        };
        // 去掉 ` (scope)` 尾巴；无 scope 的形态整段保留
        let id = id
            .split_once(" (")
            .map(|(head, _)| head)
            .unwrap_or(id)
            .trim();
        let Some((from, to)) = versions.split_once("->") else {
            continue;
        };
        let current = from.trim();
        let latest = to.trim();
        if id.is_empty() || current.is_empty() || latest.is_empty() {
            continue;
        }
        // name 取最后一个 `@` 之前的部分：插件名可能自带 `@`（npm scope 包），
        // 分隔符是「插件名与 marketplace 之间」的那个 @
        let name = id
            .rsplit_once('@')
            .map(|(head, _)| head)
            .filter(|head| !head.is_empty())
            .unwrap_or(id);
        out.push(PluginUpdateEntry {
            id: id.to_string(),
            name: name.to_string(),
            current: current.to_string(),
            latest: latest.to_string(),
        });
    }
    out
}

/// 检查已装插件是否有新版本。
///
/// 不做市场刷新：刷新是重活（git clone 全市场目录），且在目录被占用时会
/// 整个失败（实测 EPERM rename）。更新判定交给 omp 自己的 dry-run，它读的是
/// 已落盘的市场缓存，足以判断版本差距。
fn check_plugin_updates_impl() -> PluginUpdateCheck {
    let args = vec![arg("plugin"), arg("upgrade"), arg("--dry-run")];
    match run_omp_split(&args, DRY_RUN_TIMEOUT) {
        // 只解析 stdout：stderr 里是 MCP 断连告警 / git 进度回显，混进来会造出幽灵升级项
        Ok((Some(0), stdout, _)) => PluginUpdateCheck {
            updates: parse_dry_run_upgrades(&stdout),
            error: String::new(),
        },
        Ok((code, stdout, stderr)) => {
            // 人看的归人看：stdout 与 stderr 都可能是原因所在，各取尾部
            let tail = [stdout.as_str(), stderr.as_str()]
                .iter()
                .flat_map(|text| text.lines().rev().take(2))
                .collect::<Vec<_>>()
                .join(" / ");
            let exit = match code {
                Some(code) => format!("退出码 {code}"),
                None => "命令被信号中断".to_string(),
            };
            let error = if tail.is_empty() {
                format!("检查插件更新失败（{exit}）")
            } else {
                format!("检查插件更新失败（{exit}）：{tail}")
            };
            log::warn!("omp plugin upgrade --dry-run 失败：{error}");
            PluginUpdateCheck {
                updates: Vec::new(),
                error,
            }
        }
        Err(err) => {
            log::warn!("omp plugin upgrade --dry-run 执行失败：{err}");
            PluginUpdateCheck {
                updates: Vec::new(),
                error: err,
            }
        }
    }
}

#[tauri::command]
pub async fn plugin_check_updates() -> PluginUpdateCheck {
    tauri::async_runtime::spawn_blocking(check_plugin_updates_impl)
        .await
        .unwrap_or_else(|err| PluginUpdateCheck {
            updates: Vec::new(),
            error: format!("插件更新检查任务异常：{err}"),
        })
}

fn run_plugin_doctor(fix: bool) -> Result<Vec<PluginDoctorCheck>, String> {
    let mut args = vec![arg("plugin"), arg("doctor"), arg("--json")];
    if fix {
        args.push(arg("--fix"));
    }
    let timeout = if fix { MUTATE_TIMEOUT } else { QUERY_TIMEOUT };
    let value = run_omp_json(&args, timeout)?;
    let items = value.as_array().cloned().unwrap_or_default();
    Ok(items
        .iter()
        .map(|item| PluginDoctorCheck {
            name: field(item, "name"),
            status: field(item, "status"),
            message: field(item, "message"),
            fixed: item
                .get("fixed")
                .and_then(|node| node.as_bool())
                .unwrap_or(false),
        })
        .collect())
}

/// 只读插件体检（`omp plugin doctor --json`）。
/// 自动修复拆到 `plugin_doctor_fix`，保证远程只读模式不会修改磁盘状态。
#[tauri::command]
pub async fn plugin_doctor() -> Result<Vec<PluginDoctorCheck>, String> {
    tauri::async_runtime::spawn_blocking(|| run_plugin_doctor(false))
        .await
        .map_err(|err| format!("插件体检任务异常：{err}"))?
}

/// 执行插件体检并自动修复（`omp plugin doctor --json --fix`），需写权限。
#[tauri::command]
pub async fn plugin_doctor_fix() -> Result<Vec<PluginDoctorCheck>, String> {
    tauri::async_runtime::spawn_blocking(|| run_plugin_doctor(true))
        .await
        .map_err(|err| format!("插件体检修复任务异常：{err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn test_dir(name: &str) -> PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-plugins-{name}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn npm_value(path: &Path, skills: JsonValue) -> JsonValue {
        json!({
            "name": "demo-plugin",
            "version": "1.0.0",
            "path": path,
            "manifest": { "skills": skills }
        })
    }

    #[test]
    fn manifest_skill_paths_reject_escape_forms_cross_platform() {
        for value in [
            "../outside",
            "skills/../../outside",
            "/absolute/path",
            "\\\\server\\share\\skills",
            "C:\\outside",
            "C:outside",
            "\\\\?\\C:\\outside",
            "skills/C:/outside",
        ] {
            assert!(
                manifest_skill_relative_path(value).is_err(),
                "应拒绝逃逸路径：{value}"
            );
        }
        assert_eq!(
            manifest_skill_relative_path("./skills/nested").unwrap(),
            PathBuf::from("skills").join("nested")
        );
    }

    #[test]
    fn npm_entry_marks_managed_origin() {
        let base = test_dir("managed-origin");
        fs::write(
            base.join("package.json"),
            serde_json::json!({
                "name": "demo-plugin",
                "version": "1.0.0",
                "omp": { "managedBy": "ompDesktop", "skills": [] }
            })
            .to_string(),
        )
        .unwrap();
        let entry = parse_npm_entry(&npm_value(&base, json!([])));
        assert_eq!(entry.managed_by, "ompDesktop");
        assert!(!entry.is_linked);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn plugin_origin_falls_back_to_pi_managed_by_and_detects_link() {
        let root = test_dir("origin-link");
        let target = root.join("target");
        fs::create_dir_all(&target).unwrap();
        fs::write(
            target.join("package.json"),
            serde_json::json!({
                "name": "demo-plugin",
                "version": "1.0.0",
                "omp": { "skills": [] },
                "pi": { "managedBy": "ompDesktop" }
            })
            .to_string(),
        )
        .unwrap();
        let link = root.join("linked-plugin");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let status = std::process::Command::new("cmd")
                .raw_arg(format!(
                    "/D /C mklink /J \"{}\" \"{}\"",
                    link.display(),
                    target.display()
                ))
                .output()
                .unwrap();
            assert!(status.status.success());
        }
        #[cfg(not(windows))]
        {
            std::os::unix::fs::symlink(&target, &link).unwrap();
        }
        let (is_linked, managed_by) = plugin_origin(&link.to_string_lossy());
        assert!(is_linked, "目录联接或符号链接必须识别为 is_linked");
        assert_eq!(managed_by, "ompDesktop");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn parse_npm_entry_canonicalizes_contained_manifest_paths() {
        let base = test_dir("canonical-contained");
        let skills = base.join("skills");
        fs::create_dir_all(&skills).unwrap();
        let entry = parse_npm_entry(&npm_value(&base, json!(["./skills", "./skills"])));
        assert!(entry.scan_error.is_empty(), "{}", entry.scan_error);
        assert!(entry.manifest_skills_declared);
        assert_eq!(entry.skill_roots.len(), 1);
        assert_eq!(
            PathBuf::from(&entry.skill_roots[0]),
            fs::canonicalize(&skills).unwrap()
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn parse_npm_entry_records_manifest_validation_error() {
        let base = test_dir("manifest-error");
        let entry = parse_npm_entry(&npm_value(&base, json!(["../escape"])));
        assert!(!entry.scan_error.is_empty());
        assert!(entry.skill_roots.is_empty());
        fs::remove_dir_all(base).unwrap();

        let base = test_dir("manifest-non-string");
        let entry = parse_npm_entry(&npm_value(&base, json!([42])));
        assert!(entry.scan_error.contains("必须是字符串"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn explicit_empty_manifest_skills_does_not_fall_back_to_plugin_root() {
        let base = test_dir("manifest-empty");
        let entry = parse_npm_entry(&npm_value(&base, json!([])));
        assert!(entry.scan_error.is_empty());
        assert!(entry.manifest_skills_declared);
        assert!(entry.skill_roots.is_empty());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn shim_error_line_catches_bun_module_errors() {
        // omp 自更新替换 dist/cli.js 的瞬间，bun shim 吐的是这行（实测 2026-11-11）
        let text = "error: Module not found \"C:\\Users\\x\\.bun\\install\\global\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js\"\n";
        let line = shim_error_line(text).expect("应识别");
        assert!(line.contains("Module not found"), "{line}");
        // 单行上限：bun 的诊断块很长，必须截断
        let long = format!("error: {}\n", "a".repeat(400));
        let line = shim_error_line(&long).expect("应识别");
        assert!(line.chars().count() <= 203, "长度 {}", line.chars().count());
    }

    #[test]
    fn shim_error_line_ignores_normal_output() {
        // 人读文本与 JSON 里也可能出现 "error:" 字样，但不是行首 error: 形态
        assert!(shim_error_line("npm warn error: deprecated\n").is_none());
        assert!(shim_error_line("{\"npm\": []}\n").is_none());
        assert!(shim_error_line("").is_none());
        // 仅行首匹配，避免把 MCP 告警里嵌的 error: 误判
        assert!(shim_error_line("Warning: error: connecting to mcp\n").is_none());
    }

    #[test]
    fn parse_dry_run_upgrades_reads_pending_updates() {
        // 实测 omp 的 dry-run 输出形态（2026-10-30，omp 18.14.0）
        let output =
            "[dry-run] Would upgrade mattpocock-skills@mattpocock (user): 1.3.1 -> 1.3.2\n\
[dry-run] Would upgrade ponytail@ponytail (user): 5.3.2 -> 5.3.3\n";
        let updates = parse_dry_run_upgrades(output);
        assert_eq!(updates.len(), 2);
        assert_eq!(updates[0].id, "mattpocock-skills@mattpocock");
        assert_eq!(updates[0].name, "mattpocock-skills");
        assert_eq!(updates[0].current, "1.3.1");
        assert_eq!(updates[0].latest, "1.3.2");
        assert_eq!(updates[1].id, "ponytail@ponytail");
        assert_eq!(updates[1].name, "ponytail");
        assert_eq!(updates[1].current, "5.3.2");
        assert_eq!(updates[1].latest, "5.3.3");
    }

    #[test]
    fn parse_dry_run_upgrades_splits_name_at_last_at_sign() {
        // 插件名自带 @（npm scope 包）：name 必须取完整 scope 名，
        // 不能按首个 @ 切成 "@anthropic"
        let output =
            "[dry-run] Would upgrade @anthropic/claude-plugins@anthropic (user): 1.0.0 -> 1.1.0\n";
        let updates = parse_dry_run_upgrades(output);
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].id, "@anthropic/claude-plugins@anthropic");
        assert_eq!(updates[0].name, "@anthropic/claude-plugins");
    }

    #[test]
    fn parse_dry_run_upgrades_handles_id_containing_colon() {
        // marketplace 允许 git URL 形态，`name@marketplace` 自带冒号：
        // 拿首个冒号切会把 id 与版本都切错
        let output = "[dry-run] Would upgrade foo@git@github.com:org/repo (user): 1.0.0 -> 2.0.0\n";
        let updates = parse_dry_run_upgrades(output);
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].id, "foo@git@github.com:org/repo");
        assert_eq!(updates[0].current, "1.0.0");
        assert_eq!(updates[0].latest, "2.0.0");
    }

    #[test]
    fn parse_dry_run_upgrades_ignores_non_upgrade_lines() {
        // 已是最新时 omp 只打印一行总结，不含任何待升级项
        let output = "[dry-run] All marketplace plugins are up to date\n";
        assert!(parse_dry_run_upgrades(output).is_empty());
        // 其它前缀（reinstall / validate）不算「有新版本」，不能混进更新列表
        let output = "[dry-run] Would reinstall foo@bar (user); the new version is known only after fetching its source\n";
        assert!(parse_dry_run_upgrades(output).is_empty());
    }

    #[test]
    fn reject_unmanaged_upgrade_blocks_builtin_and_allows_normal_npm_or_market() {
        let root = test_dir("upgrade-guard");
        let builtin = root.join("node_modules/@quintinshaw/pi-dynamic-workflows");
        fs::create_dir_all(&builtin).unwrap();
        fs::write(
            builtin.join("package.json"),
            r#"{"name":"@quintinshaw/pi-dynamic-workflows","omp":{"managedBy":"ompDesktop"}}"#,
        )
        .unwrap();
        let normal = root.join("node_modules/demo-plugin");
        fs::create_dir_all(&normal).unwrap();
        fs::write(normal.join("package.json"), r#"{"name":"demo-plugin"}"#).unwrap();

        let linked_target = root.join("linked-src");
        fs::create_dir_all(&linked_target).unwrap();
        fs::write(linked_target.join("package.json"), r#"{"name":"local-dev"}"#).unwrap();
        let linked = root.join("node_modules/local-dev");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let status = std::process::Command::new("cmd")
                .raw_arg(format!(
                    "/D /C mklink /J \"{}\" \"{}\"",
                    linked.display(),
                    linked_target.display()
                ))
                .output()
                .unwrap();
            assert!(status.status.success());
        }
        #[cfg(not(windows))]
        {
            std::os::unix::fs::symlink(&linked_target, &linked).unwrap();
        }

        let err = reject_unmanaged_upgrade_in(&root, "@quintinshaw/pi-dynamic-workflows")
            .expect_err("应拒绝应用内置插件单独升级");
        assert!(err.contains("应用内置"));
        // 带 @version / @tag 后缀时同样必须命中内置与本地链接插件拦截，不能绕过
        let err_tag = reject_unmanaged_upgrade_in(&root, "@quintinshaw/pi-dynamic-workflows@latest")
            .expect_err("带 @latest 后缀也应拒绝应用内置插件升级");
        assert!(err_tag.contains("应用内置"));
        let err_ver = reject_unmanaged_upgrade_in(&root, "@quintinshaw/pi-dynamic-workflows@4.0.0")
            .expect_err("带版本号后缀也应拒绝应用内置插件升级");
        assert!(err_ver.contains("应用内置"));
        let err_linked = reject_unmanaged_upgrade_in(&root, "local-dev@latest")
            .expect_err("带 @latest 后缀的本地链接插件也应拒绝单独升级");
        assert!(err_linked.contains("本地链接"));
        // 含路径穿越或盘符/绝对路径的非法输入必须拒绝，不得跳出 node_modules
        assert!(reject_unmanaged_upgrade_in(&root, "../../outside").is_err());
        assert!(reject_unmanaged_upgrade_in(&root, "@scope/../../outside").is_err());
        assert!(reject_unmanaged_upgrade_in(&root, "C:/Windows/System32").is_err());
        assert!(reject_unmanaged_upgrade_in(&root, "demo-plugin").is_ok());
        assert!(reject_unmanaged_upgrade_in(&root, "demo-plugin@latest").is_ok());
        assert!(reject_unmanaged_upgrade_in(&root, "foo@market").is_ok());

        let _ = fs::remove_dir_all(&root);
    }
}
