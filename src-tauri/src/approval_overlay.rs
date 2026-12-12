//! 引擎级审批档位的承载文件（`--config` overlay）。
//!
//! 为什么不用 `--approval-mode`：那是启动时被 yargs 解析一次、再经
//! `cfgToolsApprovalMode.override()` 写进 runtime 层（优先级最高）的值——
//! 既切不了档，还会**遮蔽**用户的 `config.yml`。而 `--config` 指定的 overlay
//! 落在 overlay 层，且 omp 在 RPC 模式下对配置文件目录挂了 watcher
//! （`Settings#startWatching`，200ms debounce 后 `#reloadPersistedLayers`），
//! 工具执行时又是**每次重新解析**档位（`ExtensionToolWrapper.execute` →
//! `resolveApprovalFromContext`）：改这个文件即改档，不需要重启会话。
//!
//! 每会话一个文件（`<app_data>/approval-overlays/<tab>.yml`），互不干扰，
//! 也不污染用户的 `~/.omp/agent/config.yml` 与项目 `.omp/config.yml`。
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

use crate::lock_util::lock;
use tauri::Manager;

/// 桌面端默认的单会话子智能体并发上限。
///
/// omp 引擎原生默认是 32，一次批量派发能同时铺开几十个子代理（实测 50+），
/// 把模型侧并发额度与内存一起吃满。桌面端在用户自己的 config.yml **没有**
/// 显式设置 `task.maxConcurrency` 时，通过 `--config` overlay 注入这个值；
/// 用户设置过就原样让用户配置生效，不遮蔽。
const DEFAULT_TASK_MAX_CONCURRENCY: u64 = 5;

/// overlay 目录：`app_data_dir()/approval-overlays`。
fn overlay_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("approval-overlays"))
        .map_err(|error| format!("无法定位应用数据目录：{error}"))
}

/// 启动时清掉上次进程遗留的 overlay。会话进程随本进程退出而终止，
/// 新进程启动时不可能还有活着的会话在用这些文件（同 `path_guard` 的预置思路）。
///
/// 第二个本应用实例被 `tauri-plugin-single-instance`（Cargo.toml）拦在启动之前，
/// 不存在「两个进程同时跑、互相清对方 overlay」的情形；真要放开多实例，
/// 这里就得改成只清带 pid/实例标识的文件。
pub fn initialize(app: &tauri::AppHandle) {
    let Ok(dir) = overlay_dir(app) else {
        log::warn!("无法定位应用数据目录：审批 overlay 不可用");
        return;
    };
    if let Err(error) = std::fs::create_dir_all(&dir) {
        log::warn!("创建审批 overlay 目录失败：{error}");
        return;
    }
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut removed = 0u32;
    for entry in entries.flatten() {
        // 一并清 `.tmp`：atomic_write 落盘到 rename 之间崩掉/被杀会留下临时文件
        // （名如 `.wb-x.yml.<pid>.<nonce>.tmp`），扩展名不是 yml，每启一次堆一层。
        let is_stale = matches!(
            entry.path().extension().and_then(|ext| ext.to_str()),
            Some("yml" | "tmp")
        );
        if is_stale && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    if removed > 0 {
        log::info!("清理遗留的审批 overlay {removed} 个");
    }
}

/// tab_id 只用于拼文件名：非字母数字/连字符/下划线一律换成 `_`，杜绝路径穿越
/// （`.` 也换——留着 `..` 就是目录穿越）。
///
/// 保留设备名的判定必须**在点号替换之前**做：Windows 的设备名规则看「`.` 前首段」，
/// `com1.log` 的设备名是 `com1`；若先把 `.` 换成 `_` 得到 `com1_log`，首段判定就
/// 再也认不出它。因此顺序是「先判保留名 → 再全量 sanitize → 空前缀」。
///
/// 两个额外的硬约束（Windows）：
/// - **保留设备名**：`CON` / `NUL` / `AUX` / `PRN` / `COM1-9` / `LPT1-9` 命中时
///   统一加 `_` 前缀（写入否则会失败在「无法分配唯一临时文件」这类与真实原因
///   无关的错误上）。
/// - **空 id**：会拼成 `.yml`（隐藏文件），同样加前缀。
///
/// 大小写不做折叠：注册表键区分大小写，折叠会让两个不同会话映射到同一文件。
///
/// `pub(crate)`：会话注入文件（`session_inject`）按 tab 命名时用同一套规则，
/// 两处漂移会让同一 tab 的 overlay 与注入文件对不上。
pub(crate) fn safe_tab_id(tab_id: &str) -> String {
    // 保留设备名按原始串判（带扩展名的形态在这里才认得出）
    if is_windows_reserved_name(tab_id) {
        return format!("_{}", sanitize_chars(tab_id));
    }
    let sanitized = sanitize_chars(tab_id);
    if sanitized.is_empty() {
        return "_".to_string();
    }
    sanitized
}

/// 非 `[A-Za-z0-9_-]` 一律换成 `_`（含点号与路径分隔符）。
fn sanitize_chars(tab_id: &str) -> String {
    tab_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

/// Windows 保留设备名判定（不区分大小写）。
///
/// 只比 **`.` 前的首段**：设备名规则是「文件名去掉扩展名后等于保留名」即命中，
/// `com1.log` 与 `com1` 一样是设备。调用方（`safe_tab_id`）保证这里拿到的是
/// 未经 sanitize 的原始串。
fn is_windows_reserved_name(name: &str) -> bool {
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let stem = name.split('.').next().unwrap_or(name);
    RESERVED
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

fn overlay_path(app: &tauri::AppHandle, tab_id: &str) -> Result<PathBuf, String> {
    let dir = overlay_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建审批 overlay 目录失败：{error}"))?;
    Ok(dir.join(format!("{}.yml", safe_tab_id(tab_id))))
}

/// 只认 omp 认识的三档：拼错的值会让 omp 启动即退出，早失败好过静默不生效。
pub(crate) fn is_valid_mode(mode: &str) -> bool {
    matches!(mode, "always-ask" | "write" | "yolo")
}

/// 档位归一：**校验与落盘必须走同一个函数**，否则两端对不上（见 set_approval_overlay）。
///
/// 去掉首尾空白（含换行/制表）：前端只传这三个字面量，空白只可能来自别处的拼接，
/// 而留着它会让 YAML 值里出现换行，把整份 overlay 解析坏。
pub(crate) fn normalize_mode(mode: &str) -> String {
    mode.trim().to_string()
}

/// 写入某会话的 overlay，返回文件路径。
///
/// overlay 承载**三类**会话级设置：
/// - `tools.approvalMode`：引擎级审批档位（always-ask | write | yolo）。
/// - `memory.backend: off`：关掉记忆子系统的**唯一正确**方式。
/// - `todo.reminders: false`：计划待确认期间掐掉引擎的 todo 自动续跑提醒。
///
/// **为什么计划待确认要掐 todo 提醒**：`TodoTracker#checkCompletion` 在回合收尾时
/// 若发现未完成的 todo，会往会话追加一条 developer 消息
/// 「You stopped with N incomplete todo item(s)…」并 `scheduleAgentContinue` 自动
/// 接着跑。那条消息在 RPC 宿主里的观感与「用户要求继续」无法区分——2026-10-22 的
/// 事故正是模型据此在「## 实施计划」门口自行拍板执行。`todo.reminders` 是引擎的
/// 正规设置项（`tools/settings.ts`，默认 true），走 overlay 即可按会话关掉它，
/// 不必改引擎。
///
/// 这个键只由 `set_plan_pending`（会话态热切换）写：启动路径一律传 false——
/// 计划是在会话跑起来之后才由模型产出的，起步时无从预知（历史会话要等消息加载完
/// 才知道末尾挂没挂计划，而那个窗口里没有回合在跑，引擎的提醒也发不出来）。
///
/// **为什么记忆禁用不走 `--tools` 白名单**（这是本仓库实测踩过的坑）：
/// `--tools` 里只要出现一个**该会话没注册**的名字，omp 就启动即退（exit 2）：
/// - 名字压根不存在 → `Unknown tools in --tools: python, notebook, browser, computer`；
/// - 名字存在但本会话没挂上 → `Built-in tools unavailable in this session: memory_edit, …`。
/// 记忆工具属后者：`memory.backend` 对 RPC 宿主默认 `off`（omp 的
/// `protocolDefault: ["rpc","acp"]`），于是 `memory_edit/recall/reflect/retain`
/// 永远不注册——把白名单写全就是必死的启动失败。
///
/// 而 `memory.backend` 是**设置项**（omp `cfgMemoryBackend`，值域
/// off/local/hindsight/mnemopi/sharpshooter），走 `--config` overlay 正是它的正规
/// 通道：overlay 层优先级高于项目层与全局层（`#mergeOwnLayers` 的合并顺序
/// global → project → configOverlay → overrides），写 `off` 一定盖住用户的全局
/// `local`。
///
/// **前提：调用方已持有 `lock_handle(tab_id)` 的写入锁。** 本函数不取锁——
/// 锁必须覆盖启动路径「写 overlay → spawn → 注册表 insert」整段（见
/// `start_agent_process`），若在函数内部再取同一把 `std::sync::Mutex` 会
/// 自死锁（回归：ocr 第三轮审计 P0）。omp 对 `--config` 指向的文件采用
/// **严格**加载，缺失会直接报 `Config overlay not found` 起不来。
pub(crate) fn write(
    app: &tauri::AppHandle,
    tab_id: &str,
    mode: Option<&str>,
    memory_off: bool,
    plan_pending: bool,
    disabled_agents: &[String],
    disabled_extensions: &[String],
    task_max_concurrency: Option<u64>,
    agent_model_overrides: &BTreeMap<String, String>,
) -> Result<PathBuf, String> {
    if let Some(mode) = mode {
        if !is_valid_mode(mode) {
            return Err(format!("未知的审批模式：{mode}"));
        }
    }
    let path = overlay_path(app, tab_id)?;
    crate::file_storage::atomic_write(
        &path,
        render_overlay(
            mode,
            memory_off,
            plan_pending,
            disabled_agents,
            disabled_extensions,
            task_max_concurrency,
            agent_model_overrides,
        )
        .as_bytes(),
    )?;
    Ok(path)
}

/// 展开并合并本会话的 `task.agentModelOverrides`。
///
/// 约定：
/// - 保留键 `"*"` 表示将当前工作区全部已发现子智能体统一指向该模型（用于「全部同主模型」与「统一指定模型」）；
/// - 其它键按子智能体名覆盖（用于单子代理「同主模型」动态跟随当前主模型）；
/// - 若本次传入为空，返回空映射（不在 overlay 中写出该段，继续沿用 config.yml）。
pub(crate) fn agent_model_overrides_for_session(
    session_overrides: Option<&BTreeMap<String, String>>,
    cwd: Option<&str>,
) -> BTreeMap<String, String> {
    let Some(overrides) = session_overrides else {
        return BTreeMap::new();
    };
    let mut cleaned: BTreeMap<String, String> = BTreeMap::new();
    for (k, v) in overrides {
        let key = k.trim();
        let val = v.trim();
        if !key.is_empty() && !val.is_empty() {
            cleaned.insert(key.to_string(), val.to_string());
        }
    }
    if cleaned.is_empty() {
        return BTreeMap::new();
    }
    if let Some(wildcard) = cleaned.remove("*") {
        let mut expanded = BTreeMap::new();
        for name in crate::capabilities::all_subagent_names(cwd) {
            expanded.insert(name, wildcard.clone());
        }
        for (name, model) in cleaned {
            expanded.insert(name, model);
        }
        return expanded;
    }
    // 非通配模式：先保留全局/项目已有的静态覆写，再覆盖本次会话动态条目
    let mut merged = read_agent_model_overrides(cwd);
    for (name, model) in cleaned {
        merged.insert(name, model);
    }
    merged
}

fn read_agent_model_overrides(cwd: Option<&str>) -> BTreeMap<String, String> {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(dir) = crate::capabilities::agent_dir() {
        paths.push(crate::file_storage::config_path_in(&dir));
    }
    if let Some(cwd) = cwd.map(str::trim).filter(|value| !value.is_empty()) {
        paths.push(crate::file_storage::config_path_in(
            &std::path::Path::new(cwd).join(".omp"),
        ));
    }
    let mut out = BTreeMap::new();
    for path in paths {
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        let Ok(value) = serde_yaml::from_str::<serde_yaml::Value>(&text) else {
            continue;
        };
        for (name, model) in
            crate::capabilities::config_string_map(&value, &["task", "agentModelOverrides"])
        {
            out.insert(name, model);
        }
    }
    out
}

/// 本会话该注入的 `task.maxConcurrency`：用户全局/项目配置都没显式设置时给默认 5。
///
/// 只认合法的正整数（`number_at` 同口径）：手改坏的 `"eight"` / 5.0 视为未设置，
/// 让 overlay 的默认值兜住——否则一个笔误就让会话回到引擎默认 32，界面却看不出
/// 任何异常。返回 `None` = 用户已设置，不写该键，不遮蔽用户配置。
pub(crate) fn task_max_concurrency_for_session(cwd: Option<&str>) -> Option<u64> {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(dir) = crate::capabilities::agent_dir() {
        paths.push(crate::file_storage::config_path_in(&dir));
    }
    if let Some(cwd) = cwd.map(str::trim).filter(|value| !value.is_empty()) {
        paths.push(crate::file_storage::config_path_in(
            &std::path::Path::new(cwd).join(".omp"),
        ));
    }
    if configured_task_max_concurrency(&paths).is_some() {
        None
    } else {
        Some(DEFAULT_TASK_MAX_CONCURRENCY)
    }
}

/// 从若干份 `config.yml` 里找显式设置的 `task.maxConcurrency`（先命中先返回）。
fn configured_task_max_concurrency(paths: &[PathBuf]) -> Option<u64> {
    for path in paths {
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        let Ok(value) = serde_yaml::from_str::<serde_yaml::Value>(&text) else {
            continue;
        };
        if let Some(limit) = value
            .get("task")
            .and_then(|task| task.get("maxConcurrency"))
            .and_then(serde_yaml::Value::as_u64)
        {
            return Some(limit);
        }
    }
    None
}

/// 本会话要写进 overlay 的 `disabledExtensions`：全局与项目层已有条目 ∪ 禁掉的 MCP。
///
/// MCP 部分按白名单反算：`mcp:<全部已登记服务器 − 本会话允许集>`。`None` 表示
/// 这个会话不做 MCP 白名单控制（工作流 actor 等内部进程），直接返回空——不写该键
/// 就等于沿用全局层，也不会为了复刻全局层而多挂一份 overlay。
///
/// **必须取并集，不能只写本会话那几条**：omp 的 `#deepMerge` 对数组是整体替换
/// （settings.ts:3977），overlay 层只写 `["mcp:dbx"]` 会把全局 `disabledExtensions`
/// 里的 `skill:*` 在这个会话里一并放出来 —— 用户关掉的技能突然复活。
/// 全局/项目层已有的 `mcp:*` 条目原样保留：用户在 omp 配置层禁掉的服务器，
/// 桌面端白名单不该越权解禁。
pub(crate) fn disabled_extensions_for_session(
    mcp_allowed: Option<&[String]>,
    cwd: Option<&str>,
) -> Vec<String> {
    let Some(allowed) = mcp_allowed else {
        return Vec::new();
    };
    merge_disabled_extensions(
        read_disabled_extensions(cwd),
        &crate::capabilities::registered_mcp_server_names(cwd),
        allowed,
    )
}

/// 本会话要写进 overlay 的 `task.disabledAgents`：全局与项目层已有条目 ∪
/// 「已装团队型子智能体 − 本项目绑定的成员」。
///
/// 项目绑定的语义是**白名单**：绑了团的项目只用选中的团。omp 没有启用名单，
/// 只能反算成禁用名单写进 `--config` overlay。`allowed` 为 `None` = 这个项目
/// 没绑定团，不做任何控制（存量项目行为不变）。
///
/// 只收窄 `team-` 前缀的团成员：用户手写、按部门导入的散装角色、内置与插件角色
/// 一律不受影响——否则给项目选一个团会顺手禁掉用户自己的子智能体。
///
/// 必须取并集（同 `disabled_extensions_for_session`）：omp 对数组是整体替换，
/// 只写本会话反算出的条目会解禁用户全局/项目层本就关掉的角色。
pub(crate) fn disabled_agents_for_session(
    allowed: Option<&[String]>,
    cwd: Option<&str>,
) -> Vec<String> {
    let Some(allowed) = allowed else {
        return Vec::new();
    };
    merge_disabled_agents(read_disabled_agents(cwd), &installed_team_agents(), allowed)
}

/// 并集 + 白名单反算（纯函数，便于单测）：基础禁用项原样保留，再补上
/// 「已装团成员 − 允许集」的条目。
fn merge_disabled_agents(
    mut base: Vec<String>,
    installed: &[String],
    allowed: &[String],
) -> Vec<String> {
    base.extend(
        installed
            .iter()
            .filter(|name| !allowed.iter().any(|item| item.trim() == name.as_str()))
            .cloned(),
    );
    base.sort();
    base.dedup();
    base
}

/// 已装的团队型子智能体名：`~/.omp/agent/agents/` 下以 `team-` 开头的 `.md` 文件名。
///
/// 只读文件名不解析 frontmatter：`save_subagent` 用 name 作文件名，团成员的命名
/// 由 `teamAgentName` 统一生成，文件名就是 omp 认的名字。
/// shortcut: 用户手工改名导致文件名与 frontmatter name 分叉时按文件名算。
fn installed_team_agents() -> Vec<String> {
    let Some(dir) = crate::capabilities::agent_dir().map(|dir| dir.join("agents")) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("md") {
                return None;
            }
            let name = path.file_stem()?.to_str()?;
            name.starts_with("team-").then(|| name.to_string())
        })
        .collect()
}

/// 读全局 `~/.omp/agent/config.yml` 与项目 `<cwd>/.omp/config.yml` 的
/// `task.disabledAgents`。任一份读不到都按空处理，最坏结果是少保留几条禁用项。
fn read_disabled_agents(cwd: Option<&str>) -> Vec<String> {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(dir) = crate::capabilities::agent_dir() {
        paths.push(crate::file_storage::config_path_in(&dir));
    }
    if let Some(cwd) = cwd.map(str::trim).filter(|value| !value.is_empty()) {
        paths.push(crate::file_storage::config_path_in(
            &std::path::Path::new(cwd).join(".omp"),
        ));
    }
    let mut out: Vec<String> = Vec::new();
    for path in paths {
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        let Ok(value) = serde_yaml::from_str::<serde_yaml::Value>(&text) else {
            continue;
        };
        out.extend(crate::capabilities::config_string_list(
            &value,
            &["task", "disabledAgents"],
        ));
    }
    out
}

/// 并集 + 白名单反算（纯函数，便于单测）：基础禁用项原样保留，再补上
/// 「全部已登记服务器 − 允许集」的 `mcp:<name>` 条目。
fn merge_disabled_extensions(
    mut base: Vec<String>,
    all_servers: &[String],
    allowed: &[String],
) -> Vec<String> {
    base.extend(mcp_disabled_entries(all_servers, allowed));
    base.sort();
    base.dedup();
    base
}

/// 白名单反算（纯函数，便于单测）：全部已登记服务器 − 允许集，折成 `mcp:<name>` 条目。
fn mcp_disabled_entries(all_servers: &[String], allowed: &[String]) -> Vec<String> {
    all_servers
        .iter()
        .filter(|name| !allowed.iter().any(|item| item.trim() == name.as_str()))
        .map(|name| format!("mcp:{name}"))
        .collect()
}

/// 读全局 `~/.omp/agent/config.yml` 与项目 `<cwd>/.omp/config.yml` 的 `disabledExtensions`。
///
/// 任一份读不到/解析失败都按空处理：最坏结果是这份 overlay 少保留几条全局禁用项
/// （该会话里那些条目复活），不会让会话起不来。overlay 自身的写入方（
/// `set_approval_overlay` / `set_plan_pending`）不重算这个并集，而是用
/// `disabled_extensions_in_file` 原样读回，避免把已经展开的列表再展开一次。
fn read_disabled_extensions(cwd: Option<&str>) -> Vec<String> {
    let mut paths: Vec<PathBuf> = Vec::new();
    if let Some(dir) = crate::capabilities::agent_dir() {
        paths.push(crate::file_storage::config_path_in(&dir));
    }
    if let Some(cwd) = cwd.map(str::trim).filter(|value| !value.is_empty()) {
        paths.push(crate::file_storage::config_path_in(
            &std::path::Path::new(cwd).join(".omp"),
        ));
    }
    read_disabled_extensions_from(&paths)
}

/// 从若干份 `config.yml` 汇总 `disabledExtensions`（后读到的追加在后，调用方去重排序）。
fn read_disabled_extensions_from(paths: &[PathBuf]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for path in paths {
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        let Ok(value) = serde_yaml::from_str::<serde_yaml::Value>(&text) else {
            continue;
        };
        out.extend(crate::capabilities::config_string_list(
            &value,
            &["disabledExtensions"],
        ));
    }
    out
}

/// 渲染 overlay 的 YAML 内容。
///
/// 键顺序固定（tools → todo → memory → task → disabledExtensions）：多个顶层映射
/// 顺序无关，但固定顺序让测试与人工排查都能一眼对上。
///
/// `disabledExtensions` 与 `task.disabledAgents` 的条目一律加双引号：值形如
/// `mcp:dbx` / `team-x-lead`，含冒号时裸写虽在 YAML plain scalar 里合法，但序列项
/// `- mcp:dbx` 与 `- mcp: dbx` 只差一个空格，一旦别处的拼接带上空格就会变成映射而
/// 整行语义改变。引号消除这个歧义。
pub(crate) fn render_overlay(
    mode: Option<&str>,
    memory_off: bool,
    plan_pending: bool,
    disabled_agents: &[String],
    disabled_extensions: &[String],
    task_max_concurrency: Option<u64>,
    agent_model_overrides: &BTreeMap<String, String>,
) -> String {
    let mut yaml = String::new();
    if let Some(mode) = mode {
        yaml.push_str(&format!("tools:\n  approvalMode: {mode}\n"));
    }
    if plan_pending {
        yaml.push_str("todo:\n  reminders: false\n");
    }
    if memory_off {
        yaml.push_str("memory:\n  backend: off\n");
    }
    // 三个键同属 `task:` 段，必须合并写出：各写一个顶层 `task:` 是重复键，
    // 严格解析要么报错要么后者覆盖前者。
    if task_max_concurrency.is_some()
        || !disabled_agents.is_empty()
        || !agent_model_overrides.is_empty()
    {
        yaml.push_str("task:\n");
        if let Some(limit) = task_max_concurrency {
            yaml.push_str(&format!("  maxConcurrency: {limit}\n"));
        }
        if !disabled_agents.is_empty() {
            yaml.push_str("  disabledAgents:\n");
            for item in disabled_agents {
                yaml.push_str(&format!("    - {}\n", yaml_quote(item)));
            }
        }
        if !agent_model_overrides.is_empty() {
            yaml.push_str("  agentModelOverrides:\n");
            for (name, model) in agent_model_overrides {
                yaml.push_str(&format!(
                    "    {}: {}\n",
                    yaml_quote(name),
                    yaml_quote(model)
                ));
            }
        }
    }
    if !disabled_extensions.is_empty() {
        yaml.push_str("disabledExtensions:\n");
        for item in disabled_extensions {
            yaml.push_str(&format!("  - {}\n", yaml_quote(item)));
        }
    }
    yaml
}

/// 序列项的最小安全引号：双引号内转义反斜杠、双引号与换行，其余原样。
///
/// 条目来自服务器名（`[a-zA-Z0-9_.-]`）与全局配置，正常不会含特殊字符；
/// 这里仍做转义，因为 overlay 解析失败会让整个 `--config` 加载失败（omp 严格加载）。
/// 换行必须换成空格：双引号 YAML 标量里的裸换行会被折叠成空格，值静默变形后
/// 该 MCP 实际没被禁用（仍会 spawn 进程）——与 `capabilities.rs` 的同名函数同口径。
fn yaml_quote(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', " ");
    format!("\"{escaped}\"")
}

/// 删除某会话的 overlay；不存在视作成功（退出与停止两条路径都会走到）。
pub(crate) fn remove(app: &tauri::AppHandle, tab_id: &str) {
    // 与 set_approval_overlay 共用同一把按 tab_id 的锁：切档的「判存在 + 写」
    // 与这里的删除若并发，会出现「删完又被 atomic_write 建回来」的孤儿文件，
    // 且命令还返回成功（omp 早已不在，界面却显示新档位）。
    let lock = lock_handle(tab_id);
    let _guard = lock.lock_ignore_poison();
    let Ok(dir) = overlay_dir(app) else {
        return;
    };
    let path = dir.join(format!("{}.yml", safe_tab_id(tab_id)));
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => log::warn!("清理审批 overlay 失败 {}: {error}", path.display()),
    }
}

/// 每会话一把写入锁的注册表（进程内唯一）。
static OVERLAY_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 某 tab 的写入锁句柄：调用方持有它即持锁，guard 的生命周期由调用方局部变量决定
/// （不需要伪造 `'static`）。锁本体存在 `OVERLAY_LOCKS` 表里，活到进程结束。
pub(crate) fn lock_handle(tab_id: &str) -> Arc<Mutex<()>> {
    let mut guard = lock(&OVERLAY_LOCKS);
    Arc::clone(
        guard
            .entry(safe_tab_id(tab_id))
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

/// 每会话一把写入锁：切档是「读-改-写」语义，两次并发调用各自 spawn_blocking +
/// 独立临时文件 rename，完成顺序无保证——最后落盘的可能是**较早**的请求，
/// 文件停在旧档位而界面显示新档位。锁按 tab_id 分，不同会话互不阻塞。
///
/// 启动路径（`start_agent_process` 的「写 overlay → spawn → 注册表 insert」）也持
/// 这把锁：否则停止会话的 `remove` 可以插进写与 spawn 之间，把 omp 正要加载的文件
/// 删掉（启动失败报 `Config overlay not found`，原因与真实操作对不上）；写与 insert
/// 之间被插则更糟——停止先删、spawn 又建出一个 omp 早已不在的孤儿文件。
/// spawn 是同步 CreateProcess、不跨 await，持锁不会阻塞其他会话（同 tab 此刻本就不
/// 该有第二个会话，注册表查重拦着）。
///
/// 用法（必须是两步，不能链式）：
/// ```ignore
/// let lock = approval_overlay::lock_handle(&tab_id);
/// let _guard = lock.lock_ignore_poison();
/// ```
/// 链式写 `lock_handle(..).lock_ignore_poison()` 时临时 `Arc` 在语句末尾就 drop，
/// guard 的借用源没了，锁实际上没被持有（编译期靠生命周期拦下，但错误信息难懂）。
pub(crate) trait OverlayLockExt {
    fn lock_ignore_poison(&self) -> std::sync::MutexGuard<'_, ()>;
}

impl OverlayLockExt for Mutex<()> {
    fn lock_ignore_poison(&self) -> std::sync::MutexGuard<'_, ()> {
        // 中毒时取回内层继续用：锁内只做文件 IO，一次 panic 不该让该会话此后的
        // 所有写都失败。
        lock(&self)
    }
}

/// 会话运行中切换审批档位：改写该会话的 overlay 文件即可，omp 的配置 watcher
/// 会在 200ms 内重载它，之后每次工具执行都按新档位判定——不必重启会话。
///
/// 文件必须是**已存在**的（启动时由 `write` 落盘）：写一个 omp 从未加载过的
/// 新路径，watcher 不会去监视它，改了也不生效。
///
/// 「先判存在再写」不能解决正确性，只用来给出可读的错误：真正的保证是把
/// 判存在与写入放进同一把按 tab_id 的锁里（见 `write_lock`），否则两步之间
/// 会话退出删掉文件、随后 atomic_write 又把它建回来——命令返回 Ok、界面显示
/// 新档位，而 omp 早已不在，还留下一个孤儿文件。
#[tauri::command]
pub async fn set_approval_overlay(
    app: tauri::AppHandle,
    tab_id: String,
    mode: String,
) -> Result<(), String> {
    // 校验与落盘共用**同一个**归一值：写未归一的原文会产出
    // `approvalMode: \nyolo` —— YAML 严格解析下 approvalMode 变 null、yolo 成
    // 根级裸键，omp 的 watcher 重载失败，热切档静默失效（而前端已按成功返回，
    // 界面显示新档位、引擎仍按旧档位跑）。启动路径（agent.rs）本就是先 trim
    // 再验再写，这里与它对齐。
    let normalized = normalize_mode(&mode);
    if !is_valid_mode(&normalized) {
        return Err(format!("未知的审批模式：{mode}"));
    }
    let lock = lock_handle(&tab_id);
    tauri::async_runtime::spawn_blocking(move || {
        // 句柄先于 guard 声明（move 进闭包），guard 才不会提前释放
        let _guard = lock.lock_ignore_poison();
        let dir = overlay_dir(&app)?;
        let path = dir.join(format!("{}.yml", safe_tab_id(&tab_id)));
        // 锁内复查：会话退出路径的 remove 也在这把锁里排队，因此这里看到的存在性
        // 在写入完成前不会被删掉（见 remove 的注释）。
        if !path.is_file() {
            return Err(format!("会话 {tab_id} 没有运行中的审批配置，无法改档"));
        }
        // 热切档是「读-改-写」：必须**保住**启动时写下的 `memory.backend: off`
        // 与 `disabledExtensions`。整份重写只留 approvalMode 会把记忆禁用悄悄摘掉
        // （overlay 被 watcher 热重载 → 记忆后端按全局配置复活），也会把本会话
        // 额外禁用的 MCP 服务器放出来（它们会去 spawn 进程、抢 chrome profile）。
        let memory_off = memory_off_in_file(&path);
        let disabled = disabled_extensions_in_file(&path);
        let agents = disabled_agents_in_file(&path);
        let concurrency = task_max_concurrency_in_file(&path);
        let model_overrides = agent_model_overrides_in_file(&path);
        crate::file_storage::atomic_write(
            &path,
            render_overlay(
                Some(&normalized),
                memory_off,
                plan_pending_in_file(&path),
                &agents,
                &disabled,
                concurrency,
                &model_overrides,
            )
            .as_bytes(),
        )
        .map_err(|error| format!("写入审批档位失败：{error}"))
    })
    .await
    .map_err(|error| format!("审批档位写入任务异常：{error}"))?
}

/// 计划待确认闸门（前端会话态）：会话以「## 实施计划」待确认起步时把引擎的
/// todo 自动续跑提醒关掉，用户批准（「按计划执行」/ 自己回复）后再打开。
///
/// 与 `set_approval_overlay` 同一把按 tab 的锁、同一种「读-改-写」：两类键
/// （approvalMode / memory / todo）共用一份 overlay，单独写任一类都会把另外
/// 两类悄悄抹掉。omp 对 overlay 目录挂了 watcher（200ms debounce），改完即生效，
/// 不需要重启会话——这正是它能在「模型刚出完计划」与「用户点批准」之间切的原因。
#[tauri::command]
pub async fn set_plan_pending(
    app: tauri::AppHandle,
    tab_id: String,
    pending: bool,
) -> Result<(), String> {
    let lock = lock_handle(&tab_id);
    tauri::async_runtime::spawn_blocking(move || {
        // 句柄先于 guard 声明（move 进闭包），guard 才不会提前释放
        let _guard = lock.lock_ignore_poison();
        let dir = overlay_dir(&app)?;
        let path = dir.join(format!("{}.yml", safe_tab_id(&tab_id)));
        if !path.is_file() {
            return Err(format!("会话 {tab_id} 没有运行中的配置 overlay"));
        }
        let memory_off = memory_off_in_file(&path);
        let mode = approval_mode_in_file(&path);
        let disabled = disabled_extensions_in_file(&path);
        let agents = disabled_agents_in_file(&path);
        let concurrency = task_max_concurrency_in_file(&path);
        let model_overrides = agent_model_overrides_in_file(&path);
        crate::file_storage::atomic_write(
            &path,
            render_overlay(
                mode.as_deref(),
                memory_off,
                pending,
                &agents,
                &disabled,
                concurrency,
                &model_overrides,
            )
            .as_bytes(),
        )
        .map_err(|error| format!("写入计划待确认状态失败：{error}"))
    })
    .await
    .map_err(|error| format!("计划待确认写入任务异常：{error}"))?
}

/// 会话级 MCP 开关的热生效：重算白名单并写回本会话的 `--config` overlay，
/// **不重启会话进程**。
///
/// omp 把 `--config` overlay 也纳入了配置轮询（`config/settings.ts` 的
/// `startWatching`：500ms 轮询 + 200ms debounce），改完约 0.7s 后
/// `disabledExtensions` 就是新值；前端随后发一条 `/mcp reload` 触发 MCP
/// 重新发现即生效。前提是引擎把 RPC 侧的 `/mcp reload` 接到真实重连
/// （旧版只在 TUI 里重连，RPC 是空实现），所以调用方必须先做能力判定，
/// 判定不过就走原来的重启路径。
///
/// 与另两条 overlay 写入路径同一把按 tab 的锁、同一种「读-改-写」：
/// approvalMode / memory / todo 三类键原样带回，否则会静默摘掉记忆禁用或
/// 把用户全局禁用的技能放出来。
#[tauri::command]
pub async fn set_session_mcp_allowed(
    app: tauri::AppHandle,
    tab_id: String,
    workspace: Option<String>,
    allowed: Vec<String>,
) -> Result<(), String> {
    let lock = lock_handle(&tab_id);
    tauri::async_runtime::spawn_blocking(move || {
        // 句柄先于 guard 声明（move 进闭包），guard 才不会提前释放
        let _guard = lock.lock_ignore_poison();
        let dir = overlay_dir(&app)?;
        let path = dir.join(format!("{}.yml", safe_tab_id(&tab_id)));
        if !path.is_file() {
            return Err(format!("会话 {tab_id} 没有运行中的配置 overlay"));
        }
        let memory_off = memory_off_in_file(&path);
        let mode = approval_mode_in_file(&path);
        let pending = plan_pending_in_file(&path);
        let disabled = disabled_extensions_for_session(Some(&allowed), workspace.as_deref());
        let agents = disabled_agents_in_file(&path);
        let concurrency = task_max_concurrency_in_file(&path);
        let model_overrides = agent_model_overrides_in_file(&path);
        crate::file_storage::atomic_write(
            &path,
            render_overlay(
                mode.as_deref(),
                memory_off,
                pending,
                &agents,
                &disabled,
                concurrency,
                &model_overrides,
            )
            .as_bytes(),
        )
        .map_err(|error| format!("写入会话 MCP 名单失败：{error}"))
    })
    .await
    .map_err(|error| format!("会话 MCP 名单写入任务异常：{error}"))?
}

/// 会话级子代理模型覆写热更新：主会话切换模型或策略变更时更新本会话 overlay 中的
/// `task.agentModelOverrides`（omp 会在 200ms 内热重载，无需重启会话）。
#[tauri::command]
pub async fn set_session_agent_model_overrides(
    app: tauri::AppHandle,
    tab_id: String,
    workspace: Option<String>,
    overrides: BTreeMap<String, String>,
) -> Result<(), String> {
    let lock = lock_handle(&tab_id);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock_ignore_poison();
        let dir = overlay_dir(&app)?;
        let path = dir.join(format!("{}.yml", safe_tab_id(&tab_id)));
        if !path.is_file() {
            return Ok(());
        }
        let memory_off = memory_off_in_file(&path);
        let mode = approval_mode_in_file(&path);
        let pending = plan_pending_in_file(&path);
        let disabled = disabled_extensions_in_file(&path);
        let agents = disabled_agents_in_file(&path);
        let concurrency = task_max_concurrency_in_file(&path);
        let resolved = if overrides.is_empty() {
            BTreeMap::new()
        } else {
            agent_model_overrides_for_session(Some(&overrides), workspace.as_deref())
        };
        crate::file_storage::atomic_write(
            &path,
            render_overlay(
                mode.as_deref(),
                memory_off,
                pending,
                &agents,
                &disabled,
                concurrency,
                &resolved,
            )
            .as_bytes(),
        )
        .map_err(|error| format!("写入会话子代理模型覆盖失败：{error}"))
    })
    .await
    .map_err(|error| format!("会话子代理模型覆盖任务异常：{error}"))?
}

/// 读回 overlay 里「记忆已关」的标记。
///
/// 只认本模块自己写出的那种形状：顶层 `memory:` 段下一行 `backend: off`。
/// 文件由 `render_overlay` 生成（YAML 键名固定），不需要通用 YAML 解析器；
/// 万一被外部改坏，最坏结果是记忆禁用被摘掉（退回 omp 自己的配置），
/// 不会让会话起不来。
fn memory_off_in_file(path: &std::path::Path) -> bool {
    let Ok(content) = std::fs::read_to_string(path) else {
        return false;
    };
    let mut in_memory = false;
    for line in content.lines() {
        let trimmed = line.trim_end();
        if trimmed == "memory:" {
            in_memory = true;
            continue;
        }
        if in_memory {
            // 顶层键（无缩进）出现 → 记忆段结束
            if !line.starts_with(' ') && !line.starts_with('\t') {
                return false;
            }
            if trimmed.trim_start() == "backend: off" {
                return true;
            }
        }
    }
    false
}

/// 读回 overlay 里的「计划待确认」标记（`todo:` 段下 `reminders: false`）。
///
/// 与 `memory_off_in_file` 同一套段解析思路：只认本模块写出的形状，读不出来时
/// 按 false（提醒开着）处理——最坏结果是引擎又发 todo 续跑提醒，不会让会话起不来。
fn plan_pending_in_file(path: &std::path::Path) -> bool {
    let Ok(content) = std::fs::read_to_string(path) else {
        return false;
    };
    let mut in_todo = false;
    for line in content.lines() {
        let trimmed = line.trim_end();
        if trimmed == "todo:" {
            in_todo = true;
            continue;
        }
        if in_todo {
            if !line.starts_with(' ') && !line.starts_with('\t') {
                return false;
            }
            if trimmed.trim_start() == "reminders: false" {
                return true;
            }
        }
    }
    false
}

/// 读回 overlay 里的 `disabledExtensions` 列表（顶层序列，逐行 `- "值"`）。
///
/// 与 `memory_off_in_file` 同一套段解析思路，但列表必须**完整取回**：
/// `set_approval_overlay` / `set_plan_pending` 是整份重写，读漏一条就等于
/// 那个 MCP 服务器在该会话里被悄悄启用（它会去 spawn 进程、抢浏览器 profile）。
/// 解析不出条目时按空处理——最坏结果是本会话额外禁用的服务器复活，
/// 不会比整份 overlay 写坏更糟。
fn disabled_extensions_in_file(path: &std::path::Path) -> Vec<String> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    let mut in_section = false;
    for line in content.lines() {
        let trimmed = line.trim_end();
        let indented = line.starts_with(' ') || line.starts_with('\t');
        let body = trimmed.trim_start();
        if !indented {
            if body == "disabledExtensions:" {
                in_section = true;
                continue;
            }
            // 顶层的序列项仍属于本段（YAML 允许 `- item` 与键同缩进，手改文件常见）；
            // 其余顶层行（下一个键）结束本段。
            if !(in_section && body.starts_with('-')) {
                in_section = false;
                continue;
            }
        }
        if !in_section {
            continue;
        }
        let Some(value) = body.strip_prefix('-') else {
            continue;
        };
        let value = unquote_yaml_scalar(value.trim());
        if !value.is_empty() {
            out.push(value);
        }
    }
    out
}

/// 读回 overlay 里的 `task.disabledAgents` 列表。
///
/// 与 `disabled_extensions_in_file` 同源需求：三处热重写（切审批档 / 计划待确认 /
/// MCP 白名单）都是整份重写，读漏这个段就等于项目级的专家团限制在会话中途
/// 被悄悄解除——切一次档，所有团又都可用。
fn disabled_agents_in_file(path: &std::path::Path) -> Vec<String> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    let mut in_task = false;
    let mut in_agents = false;
    for line in content.lines() {
        let trimmed = line.trim_end();
        let indented = line.starts_with(' ') || line.starts_with('\t');
        let body = trimmed.trim_start();
        if !indented {
            // 顶层键：只有 `task:` 打开本段，其余顶层行一律结束
            in_task = body == "task:";
            in_agents = false;
            continue;
        }
        if !in_task {
            continue;
        }
        if body == "disabledAgents:" {
            in_agents = true;
            continue;
        }
        if !in_agents {
            continue;
        }
        let Some(value) = body.strip_prefix('-') else {
            // 同级或更浅缩进的其它键 → 列表结束
            in_agents = false;
            continue;
        };
        let value = unquote_yaml_scalar(value.trim());
        if !value.is_empty() {
            out.push(value);
        }
    }
    out
}

/// 读回 overlay 里的 `task.agentModelOverrides` 映射，确保其它热重写路径保留该段。
fn agent_model_overrides_in_file(path: &std::path::Path) -> BTreeMap<String, String> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    let Ok(value) = serde_yaml::from_str::<serde_yaml::Value>(&content) else {
        return BTreeMap::new();
    };
    crate::capabilities::config_string_map(&value, &["task", "agentModelOverrides"])
}

/// 读回 overlay 里的 `task.maxConcurrency`（`task:` 段下的标量）。
///
/// 三处热重写都是整份重写，读漏这个键就等于把桌面端的默认并发限制在会话中途
/// 摘掉：omp 的 watcher 热重载后立刻回到引擎默认 32，而界面没有任何提示。
/// 文件里本来没有该键（用户显式配置过、overlay 没注入）时返回 None，重写后仍无。
fn task_max_concurrency_in_file(path: &std::path::Path) -> Option<u64> {
    let content = std::fs::read_to_string(path).ok()?;
    let mut in_task = false;
    for line in content.lines() {
        let trimmed = line.trim_end();
        if !trimmed.starts_with(' ') && !trimmed.starts_with('\t') {
            in_task = trimmed == "task:";
            continue;
        }
        if !in_task {
            continue;
        }
        let entry = trimmed.trim_start();
        if let Some(value) = entry.strip_prefix("maxConcurrency:") {
            return value.trim().parse::<u64>().ok();
        }
    }
    None
}

/// 还原 `render_overlay` 写出的引号形态；不带引号的值原样返回（兼容手改的文件）。
fn unquote_yaml_scalar(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
                continue;
            }
            out.push(ch);
        }
        return out;
    }
    trimmed.to_string()
}

/// 供跨项目协作等内部模块读取某个运行中会话当前的实时审批档位（不持写锁，只读一次文件）。
pub(crate) fn approval_mode_for_tab(app: &tauri::AppHandle, tab_id: &str) -> Option<String> {
    let dir = overlay_dir(app).ok()?;
    let path = dir.join(format!("{}.yml", safe_tab_id(tab_id)));
    approval_mode_in_file(&path)
}

/// 读回 overlay 里的审批档位（`tools:` 段下 `approvalMode: <值>`）。
///
/// `set_plan_pending` 重写文件时要原样保留档位：它拿不到 mode 参数（那次调用
/// 与档位无关），丢掉就会把会话打回 omp 自己的 `config.yml` 档位。
fn approval_mode_in_file(path: &std::path::Path) -> Option<String> {
    let content = std::fs::read_to_string(path).ok()?;
    let mut in_tools = false;
    for line in content.lines() {
        let trimmed = line.trim_end();
        if trimmed == "tools:" {
            in_tools = true;
            continue;
        }
        if in_tools {
            if !line.starts_with(' ') && !line.starts_with('\t') {
                return None;
            }
            let entry = trimmed.trim_start();
            if let Some(value) = entry.strip_prefix("approvalMode:") {
                let value = value.trim();
                if is_valid_mode(value) {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{
        is_valid_mode, lock_handle, normalize_mode, render_overlay as render_overlay_full,
        safe_tab_id, OverlayLockExt,
    };

    /// 旧签名垫片：绝大多数用例不关心并发上限与子代理模型覆盖。
    fn render_overlay(
        mode: Option<&str>,
        memory_off: bool,
        plan_pending: bool,
        disabled_agents: &[String],
        disabled_extensions: &[String],
    ) -> String {
        render_overlay_full(
            mode,
            memory_off,
            plan_pending,
            disabled_agents,
            disabled_extensions,
            None,
            &std::collections::BTreeMap::new(),
        )
    }

    /// overlay 内容必须同时表达「审批档位」与「记忆禁用」两个键，且互不覆盖。
    ///
    /// 回归背景：记忆禁用原先走 `--tools` 白名单，白名单里含 omp 没注册的名字
    /// 会让会话启动即退（exit 2）；改走 overlay 后，两个键必须能在同一份 YAML
    /// 里共存——热切档重写文件时若漏掉 memory 段，记忆会悄悄复活。
    #[test]
    fn overlay_renders_both_keys() {
        let both = render_overlay(Some("yolo"), true, false, &[], &[]);
        assert!(both.contains("approvalMode: yolo"), "应有审批档位：{both}");
        assert!(both.contains("backend: off"), "应有记忆禁用：{both}");
        // 两个键是两个顶层映射：tools 段与 memory 段各自独立成段
        assert!(both.starts_with("tools:\n"), "tools 段应在前：{both}");
        assert!(both.contains("\nmemory:\n"), "memory 段应独立：{both}");

        // 只有档位：不该凭空多出 memory 段（overlay 层会盖住用户的全局记忆配置）
        let only_mode = render_overlay(Some("write"), false, false, &[], &[]);
        assert!(only_mode.contains("approvalMode: write"));
        assert!(
            !only_mode.contains("memory:"),
            "不该写 memory 段：{only_mode}"
        );

        // 只有记忆禁用：不该凭空多出 tools 段（会盖住用户自己的审批档位）
        let only_memory = render_overlay(None, true, false, &[], &[]);
        assert!(only_memory.contains("backend: off"));
        assert!(
            !only_memory.contains("tools:"),
            "不该写 tools 段：{only_memory}"
        );

        // 全空：overlay 内容为空串（调用方不该在这种情况下建 overlay）
        assert_eq!(render_overlay(None, false, false, &[], &[]), "");
    }

    /// 计划待确认键：与档位、记忆禁用三方共存，且单独出现时不带别的段。
    ///
    /// 回归背景（2026-10-22 事故）：模型出完「## 实施计划」后收到引擎的
    /// 「You stopped with N incomplete todo item(s)」developer 提醒，把它当成
    /// 用户授权继续执行。`todo.reminders: false` 必须在同一份 overlay 里与
    /// 另外两个键和平共处——任何一个键把另一个挤掉，用户界面就会与引擎实际不符。
    #[test]
    fn plan_pending_key_coexists_with_other_keys() {
        let all = render_overlay(Some("write"), true, true, &[], &[]);
        assert!(all.contains("approvalMode: write"), "档位不该被挤掉：{all}");
        assert!(all.contains("backend: off"), "记忆禁用不该被挤掉：{all}");
        assert!(
            all.contains("todo:\n  reminders: false\n"),
            "应有计划待确认键：{all}"
        );
        // 三个顶层段互不粘连：todo 段前后都必须是行首的顶层键
        assert!(all.contains("\ntodo:\n"), "todo 段应独立成段：{all}");
        assert!(all.contains("reminders: false\n"), "键值形态应固定：{all}");

        // 只有计划待确认：不带别的段（不覆盖用户的档位与记忆配置）
        let only_plan = render_overlay(None, false, true, &[], &[]);
        assert_eq!(only_plan, "todo:\n  reminders: false\n");
        assert!(
            !only_plan.contains("tools:"),
            "不该写 tools 段：{only_plan}"
        );
        assert!(
            !only_plan.contains("memory:"),
            "不该写 memory 段：{only_plan}"
        );
    }

    /// 校验值与落盘值必须是同一个：原先校验 trim、落盘写原文，带空白的 mode
    /// 会产出 `approvalMode: \nyolo` —— YAML 严格解析下 approvalMode 变 null、yolo 成
    /// 根级裸键，omp 热重载失败而前端已按成功返回（界面新档位 / 引擎旧档位）。
    #[test]
    fn normalize_matches_validated_value() {
        for (raw, expected) in [
            ("yolo", "yolo"),
            (" write ", "write"),
            ("\n always-ask\t", "always-ask"),
        ] {
            let normalized = normalize_mode(raw);
            assert!(is_valid_mode(&normalized), "{raw:?} 归一后应合法");
            assert_eq!(normalized, expected);
            // 落盘串必须是「键: 值」两行、值里再无换行：带换行就解析成非法 YAML
            let line = format!("tools:\n  approvalMode: {normalized}\n");
            assert_eq!(line.matches('\n').count(), 2, "{raw:?} 归一后应是两行");
            assert!(
                line.lines()
                    .nth(1)
                    .is_some_and(|value| value.trim() == format!("approvalMode: {expected}")),
                "{raw:?} 应落到 approvalMode 键上"
            );
        }
    }

    #[test]
    fn rejects_unknown_modes() {
        for mode in ["always-ask", "write", "yolo"] {
            assert!(is_valid_mode(mode), "{mode} 应被接受");
        }
        for mode in ["", "ask", "YOLO", "yolo ", "__proto__"] {
            assert!(!is_valid_mode(mode), "{mode} 不应被接受");
        }
    }

    /// `disabledExtensions`：带条目时渲染成顶层序列，空列表时整段不出现。
    ///
    /// 不写空段是硬约束：overlay 层对数组是**整体替换**（omp `#deepMerge`），
    /// 一份没用到会话级禁用的 overlay 若写了空数组，会把全局 `disabledExtensions`
    /// 里的 skill 禁用项在该会话里全部解除。
    #[test]
    fn disabled_extensions_section_only_renders_when_non_empty() {
        let with = render_overlay(None, false, false, &[], &["mcp:dbx".to_string()]);
        assert_eq!(with, "disabledExtensions:\n  - \"mcp:dbx\"\n");
        // 与其它键共存时各自独立成段
        let all = render_overlay(
            Some("write"),
            true,
            false,
            &[],
            &["mcp:dbx".to_string(), "skill:docx".to_string()],
        );
        assert!(all.contains("approvalMode: write"), "档位应保留：{all}");
        assert!(all.contains("backend: off"), "记忆禁用应保留：{all}");
        assert!(
            all.contains("\ndisabledExtensions:\n"),
            "段应独立成段：{all}"
        );

        // 空列表：整段不出现（不是空数组）
        for empty in [
            render_overlay(None, false, false, &[], &[]),
            render_overlay(Some("yolo"), false, false, &[], &[]),
        ] {
            assert!(
                !empty.contains("disabledExtensions"),
                "空列表不该写段：{empty}"
            );
        }
    }

    /// 条目含引号/反斜杠时序列项仍是合法 YAML（否则 `--config` 严格加载整份失败）。
    #[test]
    fn disabled_extensions_entries_are_quoted() {
        let rendered = render_overlay(
            None,
            false,
            false,
            &[],
            &["a\"b".to_string(), "c\\d".to_string()],
        );
        let parsed: serde_yaml::Value = serde_yaml::from_str(&rendered).expect("渲染结果应可解析");
        let items = parsed
            .get("disabledExtensions")
            .and_then(|value| value.as_sequence())
            .expect("应有序列");
        let values: Vec<&str> = items.iter().filter_map(|item| item.as_str()).collect();
        assert_eq!(values, vec!["a\"b", "c\\d"], "转义后应原样还原");
    }

    /// 条目含换行时不能跨行：双引号 YAML 标量里的裸换行会被折叠成空格，
    /// 值静默变形后该 MCP 实际没被禁用（仍会 spawn 进程）。
    ///
    /// 修前：`yaml_quote` 只转义 `\` 与 `"`，渲染出跨行标量，解析回来的值是
    /// "mcp:a b"（空格替换）而不是 "mcp:a\nb"——断言必挂。
    #[test]
    fn disabled_extensions_newline_does_not_split_the_scalar() {
        let rendered = render_overlay(None, false, false, &[], &["mcp:a\nb".to_string()]);
        let parsed: serde_yaml::Value = serde_yaml::from_str(&rendered).expect("渲染结果应可解析");
        let items = parsed
            .get("disabledExtensions")
            .and_then(|value| value.as_sequence())
            .expect("应有序列");
        let values: Vec<&str> = items.iter().filter_map(|item| item.as_str()).collect();
        // 换行折叠成空格是可接受的结果（不再是裸换行跨行）；关键是值仍是一个标量
        assert_eq!(
            values,
            vec!["mcp:a b"],
            "换行应折叠进同一个标量：{rendered}"
        );
    }

    /// 两条「读-改-写」路径都必须把 `disabledExtensions` 原样带回去。
    ///
    /// 事故形态：用户在本会话关掉 dbx → 切一次审批档位 → 整份重写只留
    /// approvalMode / memory / todo → dbx 在下一帧被 omp 重新加载并 spawn 进程，
    /// 界面开关还显示「已禁用」。
    #[test]
    fn disabled_extensions_survive_both_rewrite_paths() {
        let dir =
            std::env::temp_dir().join(format!("omp-overlay-test-disabled-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("wb-test.yml");
        let disabled = vec!["mcp:dbx".to_string(), "skill:docx".to_string()];
        std::fs::write(
            &path,
            render_overlay(Some("yolo"), true, true, &[], &disabled),
        )
        .expect("写 overlay");
        assert_eq!(
            super::disabled_extensions_in_file(&path),
            disabled,
            "应能原样读回"
        );

        // 热切档路径（set_approval_overlay 的读-改-写）
        let memory_off = super::memory_off_in_file(&path);
        let plan_pending = super::plan_pending_in_file(&path);
        let read_back = super::disabled_extensions_in_file(&path);
        std::fs::write(
            &path,
            render_overlay(Some("write"), memory_off, plan_pending, &[], &read_back),
        )
        .expect("重写 overlay");
        assert_eq!(
            super::disabled_extensions_in_file(&path),
            disabled,
            "切档后不应丢失"
        );

        // 计划闸门路径（set_plan_pending 的读-改-写）
        let memory_off = super::memory_off_in_file(&path);
        let mode = super::approval_mode_in_file(&path);
        let read_back = super::disabled_extensions_in_file(&path);
        std::fs::write(
            &path,
            render_overlay(mode.as_deref(), memory_off, false, &[], &read_back),
        )
        .expect("重写 overlay");
        assert_eq!(
            super::disabled_extensions_in_file(&path),
            disabled,
            "计划闸门重写后不应丢失"
        );

        // 边界：没有该段（未使用会话级禁用）读回空列表；手改的无引号形态也认
        std::fs::write(&path, render_overlay(Some("write"), false, false, &[], &[]))
            .expect("写 overlay");
        assert!(
            super::disabled_extensions_in_file(&path).is_empty(),
            "无段时应为空"
        );
        std::fs::write(&path, "disabledExtensions:\n- mcp:dbx\n").expect("写 overlay");
        assert_eq!(
            super::disabled_extensions_in_file(&path),
            vec!["mcp:dbx".to_string()],
            "无引号形态也应认得"
        );
        assert!(
            super::disabled_extensions_in_file(&dir.join("missing.yml")).is_empty(),
            "文件缺失时为空"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `None`（不做白名单控制）时 MCP 条目一条不写。
    ///
    /// 真实读盘路径（registered_mcp_server_names → 用户的 mcp.json）不适合在单测里
    /// 触碰，这里只验证「不做控制」这条不依赖环境的分支。
    #[test]
    fn session_disabled_extensions_skips_mcp_when_uncontrolled() {
        assert!(super::disabled_extensions_for_session(None, None).is_empty());
    }

    /// 专家团白名单：`None` 不控制（存量项目行为不变），空段不写。
    #[test]
    fn session_disabled_agents_skips_when_uncontrolled() {
        assert!(super::disabled_agents_for_session(None, Some("F:/work/proj")).is_empty());
    }

    /// `task.disabledAgents` 段：有条目时渲染成二级序列，空列表时整段不出现。
    ///
    /// 不写空段的理由同 `disabledExtensions`：overlay 层对数组整体替换，写空数组
    /// 会把全局/项目层本来就禁用的角色在这个会话里全部放出来。
    #[test]
    fn disabled_agents_section_only_renders_when_non_empty() {
        let with = render_overlay(
            None,
            false,
            false,
            &["team-due-diligence-lead".to_string()],
            &[],
        );
        assert_eq!(
            with,
            "task:\n  disabledAgents:\n    - \"team-due-diligence-lead\"\n"
        );
        // 渲染结果必须是合法 YAML，且落在 task.disabledAgents 路径上（omp 严格加载）
        let parsed: serde_yaml::Value = serde_yaml::from_str(&with).expect("渲染结果应可解析");
        let items = parsed
            .get("task")
            .and_then(|task| task.get("disabledAgents"))
            .and_then(|value| value.as_sequence())
            .expect("应有 task.disabledAgents 序列");
        assert_eq!(items.len(), 1);

        // 与其它键共存：各段独立，互不吞并
        let all = render_overlay(
            Some("write"),
            true,
            true,
            &["team-a-lead".to_string()],
            &["mcp:dbx".to_string()],
        );
        assert!(all.contains("approvalMode: write"), "档位应保留：{all}");
        assert!(all.contains("reminders: false"), "计划闸门应保留：{all}");
        assert!(
            all.contains("\ntask:\n  disabledAgents:\n"),
            "段应独立成段：{all}"
        );
        assert!(
            all.contains("\ndisabledExtensions:\n"),
            "MCP 段应保留：{all}"
        );

        // 空列表：整段不出现
        for empty in [
            render_overlay(None, false, false, &[], &[]),
            render_overlay(Some("yolo"), false, false, &[], &["mcp:dbx".to_string()]),
        ] {
            assert!(!empty.contains("task:"), "空列表不该写段：{empty}");
        }
    }

    /// 反算口径：基础禁用项保留 + 已装团成员里不在允许集的全禁，去重排序。
    #[test]
    fn merge_disabled_agents_keeps_base_and_subtracts_allowed() {
        let base = vec!["team-legacy-lead".to_string()];
        let installed = vec![
            "team-due-diligence-lead".to_string(),
            "team-due-diligence-legal".to_string(),
            "team-marketing-lead".to_string(),
            "team-marketing-copy".to_string(),
        ];
        let allowed = vec![
            "team-due-diligence-lead".to_string(),
            " team-due-diligence-legal ".to_string(),
        ];
        let merged = super::merge_disabled_agents(base, &installed, &allowed);
        assert_eq!(
            merged,
            vec![
                "team-legacy-lead",
                "team-marketing-copy",
                "team-marketing-lead"
            ],
            "允许集内的一律解禁，其余照禁，基础层保留"
        );
    }

    /// 三处热重写路径都必须把 `task.disabledAgents` 原样带回。
    ///
    /// 事故形态：项目绑定了团 → 用户切一次审批档位 / 批准计划 / 改 MCP 名单 →
    /// 整份重写只保留别的键 → 项目团限制在会话中途静默解除，所有团又都可用。
    #[test]
    fn disabled_agents_survive_all_rewrite_paths() {
        let dir =
            std::env::temp_dir().join(format!("omp-overlay-test-agents-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("wb-test.yml");
        let agents = vec![
            "team-marketing-copy".to_string(),
            "team-marketing-lead".to_string(),
        ];
        std::fs::write(
            &path,
            render_overlay(Some("yolo"), true, true, &agents, &[]),
        )
        .expect("写 overlay");
        assert_eq!(
            super::disabled_agents_in_file(&path),
            agents,
            "应能原样读回"
        );

        // 热切档路径（set_approval_overlay 的读-改-写）
        let memory_off = super::memory_off_in_file(&path);
        let plan_pending = super::plan_pending_in_file(&path);
        let disabled = super::disabled_extensions_in_file(&path);
        let read_back = super::disabled_agents_in_file(&path);
        std::fs::write(
            &path,
            render_overlay(
                Some("write"),
                memory_off,
                plan_pending,
                &read_back,
                &disabled,
            ),
        )
        .expect("重写 overlay");
        assert_eq!(
            super::disabled_agents_in_file(&path),
            agents,
            "切档后不应丢失"
        );

        // 计划闸门路径
        let memory_off = super::memory_off_in_file(&path);
        let mode = super::approval_mode_in_file(&path);
        let read_back = super::disabled_agents_in_file(&path);
        std::fs::write(
            &path,
            render_overlay(mode.as_deref(), memory_off, true, &read_back, &[]),
        )
        .expect("重写 overlay");
        assert_eq!(
            super::disabled_agents_in_file(&path),
            agents,
            "计划闸门重写后不应丢失"
        );

        // 边界：无该段 → 空；手改的无引号形态也认
        std::fs::write(&path, render_overlay(Some("write"), false, false, &[], &[]))
            .expect("写 overlay");
        assert!(
            super::disabled_agents_in_file(&path).is_empty(),
            "无段时应为空"
        );
        std::fs::write(&path, "task:\n  disabledAgents:\n  - team-x-lead\n").expect("写 overlay");
        assert_eq!(
            super::disabled_agents_in_file(&path),
            vec!["team-x-lead".to_string()],
            "无引号形态也应认得"
        );
        assert!(
            super::disabled_agents_in_file(&dir.join("missing.yml")).is_empty(),
            "文件缺失时为空"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 白名单反算：全部已登记 − 允许集，其余全部禁掉。
    #[test]
    fn mcp_disabled_entries_block_everything_not_allowed() {
        let servers = vec![
            "dbx".to_string(),
            "mem0".to_string(),
            "obsidian".to_string(),
        ];
        // 空白名单 = 默认全禁（「一个 MCP 都不启动」的默认态）
        let mut all = super::mcp_disabled_entries(&servers, &[]);
        all.sort();
        assert_eq!(all, vec!["mcp:dbx", "mcp:mem0", "mcp:obsidian"]);
        // 允许集里的解禁，其余照禁；空白名与前后空白都归一
        let mut some =
            super::mcp_disabled_entries(&servers, &[" mem0 ".to_string(), String::new()]);
        some.sort();
        assert_eq!(some, vec!["mcp:dbx", "mcp:obsidian"]);
    }

    /// 热改会话 MCP 名单（`set_session_mcp_allowed`）用的合并口径：基础层
    /// （全局/项目 `disabledExtensions`）原样保留，只重算 `mcp:` 那部分。
    ///
    /// 覆盖写空的后果：全局关掉的 skill 在本会话复活；重复条目的后果：
    /// 同一服务器被写两遍（数组整体替换，不影响语义但每次开关都在涨文件）。
    #[test]
    fn merge_disabled_extensions_keeps_base_and_recomputes_mcp() {
        let base = vec![
            "skill:docx".to_string(),
            "mcp:legacy".to_string(),
            "skill:xlsx".to_string(),
        ];
        let servers = vec!["dbx".to_string(), "mem0".to_string(), "legacy".to_string()];
        let merged =
            super::merge_disabled_extensions(base.clone(), &servers, &["mem0".to_string()]);
        assert_eq!(
            merged,
            vec!["mcp:dbx", "mcp:legacy", "skill:docx", "skill:xlsx"],
            "基础层保留、mcp 段按新允许集重算、去重排序"
        );
        // 允许集包含基础层已禁的条目时同样只出现一次（去重）
        let merged = super::merge_disabled_extensions(base, &servers, &servers);
        assert_eq!(merged, vec!["mcp:legacy", "skill:docx", "skill:xlsx"]);
    }

    /// 全局与项目两层的 `disabledExtensions` 必须并进本会话的名单。
    ///
    /// overlay 的数组是整体替换：只写本会话那几条会把用户在全局关掉的六个 skill
    /// 在这个会话里全放出来（引擎 `#deepMerge` 不合并数组）。
    #[test]
    fn session_disabled_extensions_merges_global_and_project_layers() {
        let dir = std::env::temp_dir().join(format!("omp-overlay-merge-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let global = dir.join("config.yml");
        let project = dir.join("project.yml");
        std::fs::write(
            &global,
            "disabledExtensions:\n  - skill:docx\n  - skill:xlsx\n",
        )
        .expect("写全局");
        std::fs::write(
            &project,
            "disabledExtensions:\n  - skill:docx\n  - mcp:legacy\n",
        )
        .expect("写项目");

        let merged = super::read_disabled_extensions_from(&[global, project]);
        assert_eq!(
            merged,
            vec!["skill:docx", "skill:xlsx", "skill:docx", "mcp:legacy"],
            "两层应原样汇总（去重交给调用方）"
        );

        // 缺文件 / 坏文件都只跳过那一层，不影响其它层
        let broken = dir.join("broken.yml");
        std::fs::write(&broken, "disabledExtensions: [unclosed").expect("写坏文件");
        let merged = super::read_disabled_extensions_from(&[
            dir.join("missing.yml"),
            broken,
            dir.join("project.yml"),
        ]);
        assert_eq!(
            merged,
            vec!["skill:docx", "mcp:legacy"],
            "坏与缺的层应被跳过"
        );

        // 非序列值（形如 `disabledExtensions: on`）也按空处理，不 panic
        let odd = dir.join("odd.yml");
        std::fs::write(&odd, "disabledExtensions: on\n").expect("写异常形状");
        assert!(super::read_disabled_extensions_from(&[odd]).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitizes_path_separators() {
        assert_eq!(safe_tab_id("wb-1-abc"), "wb-1-abc");
        // 路径分隔符与点号一律替换：`..` 逃不出 overlay 目录
        assert_eq!(safe_tab_id("../../etc/passwd"), "______etc_passwd");
        assert_eq!(safe_tab_id("a\\b"), "a_b");
        assert_eq!(safe_tab_id("wb.1.abc"), "wb_1_abc");
    }

    /// Windows 保留设备名与空 id：`CON.yml` 仍是设备名（写入会失败在临时文件
    /// 分配上，报错与真实原因无关）；空 id 会拼成 `.yml` 隐藏文件。
    #[test]
    fn prefixes_reserved_and_empty_ids() {
        for reserved in ["CON", "con", "Nul", "COM1", "lpt9", "PRN", "AUX"] {
            assert!(
                safe_tab_id(reserved).starts_with('_'),
                "{reserved} 应加前缀避开设备名"
            );
        }
        assert_eq!(safe_tab_id(""), "_");
        // 带扩展名的保留名同样命中：设备名规则看的是「`.` 前首段」，
        // `com1.log` 与 `com1` 一样会落到 CON 设备上。判定在 sanitize 之前做，
        // 所以点号还没被换成 `_`、首段仍认得出（换成 `com1_log` 就漏了）。
        for reserved in ["com1.log", "CON.txt", "lpt9.yml", "aux.foo.bar"] {
            assert!(
                safe_tab_id(reserved).starts_with('_'),
                "{reserved} 的首段是设备名，应加前缀"
            );
            assert!(
                !safe_tab_id(reserved).contains('.'),
                "{reserved} 结果不应残留点号"
            );
        }
        // 首段不是保留名时带点 id 不受影响（点号照常替换）
        assert_eq!(safe_tab_id("wb.1"), "wb_1");
        // 前缀之后仍是普通文件名的 id 不受影响
        assert_eq!(safe_tab_id("console"), "console");
        assert_eq!(safe_tab_id("com10"), "com10");
    }

    /// 同一 tab 必须拿到同一把锁（`write` / `remove` / `set_approval_overlay` /
    /// 启动路径共用它才能互斥），不同 tab 互不阻塞。
    ///
    /// 回归（ocr 审计 P1-1）：启动路径原先不持这把锁，「停止会话」的 remove 能插进
    /// 「写 overlay → spawn」之间，把 omp 正要 --config 加载的文件删掉。
    #[test]
    fn lock_handle_is_shared_per_tab_and_isolated_across_tabs() {
        let a = lock_handle("wb-1");
        let b = lock_handle("wb-1");
        let c = lock_handle("wb-2");
        // Arc 指向同一把锁（ptr 相等），不同 tab 是不同实例
        assert!(std::ptr::eq(&*a, &*b), "同 tab 两次取锁必须是同一把");
        assert!(!std::ptr::eq(&*a, &*c), "不同 tab 必须是不同的锁");

        // 持锁期间第二个句柄阻塞（try_lock 失败）——证明它真的在互斥
        let guard = a.lock_ignore_poison();
        assert!(b.try_lock().is_err(), "同 tab 的第二把锁应被挡住");
        assert!(c.try_lock().is_ok(), "不同 tab 的锁不该被挡住");
        drop(guard);
        assert!(b.try_lock().is_ok(), "释放后同 tab 应能再拿");
    }

    /// 热切档重写 overlay 后，记忆禁用的标记必须还在。
    ///
    /// 回归：热切档原先整份重写只留 `approvalMode`，启动时写下的
    /// `memory.backend: off` 被抹掉 → omp 的 watcher 热重载 → 记忆后端按全局
    /// 配置复活，而界面开关还显示「禁用」。
    #[test]
    fn memory_off_survives_approval_mode_rewrite() {
        let dir = std::env::temp_dir().join(format!("omp-overlay-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("wb-test.yml");
        std::fs::write(&path, render_overlay(Some("yolo"), true, false, &[], &[]))
            .expect("写 overlay");

        assert!(
            super::memory_off_in_file(&path),
            "写出的 overlay 应能被认回记忆禁用"
        );

        // 模拟热切档：读-改-写后记忆标记仍在
        let memory_off = super::memory_off_in_file(&path);
        std::fs::write(
            &path,
            render_overlay(Some("write"), memory_off, false, &[], &[]),
        )
        .expect("重写 overlay");
        assert!(
            super::memory_off_in_file(&path),
            "切档后记忆禁用标记不应丢失"
        );

        // 没有记忆段的文件读出来是 false（而不是误判 true）
        std::fs::write(&path, render_overlay(Some("write"), false, false, &[], &[]))
            .expect("重写 overlay");
        assert!(
            !super::memory_off_in_file(&path),
            "没写 memory 段时不应认成禁用"
        );

        // 文件不存在时同样按 false 处理（不能让热切档整体失败）
        assert!(!super::memory_off_in_file(&dir.join("missing.yml")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 计划待确认标记在另外两类键的重写后都必须原样留着。
    ///
    /// 事故现场：模型出计划 → 前端把 `todo.reminders` 关掉 → 用户此时切了个对话
    /// 模式（走 `set_approval_overlay` 重写文件）。若那条路径不读回 todo 段，
    /// 引擎的自动续跑提醒立刻复活，等于闸门被一次普通切档悄悄拆掉。
    #[test]
    fn plan_pending_survives_approval_mode_rewrite() {
        let dir =
            std::env::temp_dir().join(format!("omp-overlay-test-plan-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("wb-test.yml");
        // 起步：档位 + 记忆禁用 + 计划待确认三键齐备
        std::fs::write(
            &path,
            render_overlay(Some("always-ask"), true, true, &[], &[]),
        )
        .expect("写 overlay");
        assert!(super::plan_pending_in_file(&path), "应认回计划待确认");
        assert!(super::memory_off_in_file(&path), "记忆禁用应在");
        assert_eq!(
            super::approval_mode_in_file(&path).as_deref(),
            Some("always-ask"),
            "档位应能读回"
        );

        // 热切档：读-改-写后 todo 段还在（这正是 set_approval_overlay 的行为）
        let memory_off = super::memory_off_in_file(&path);
        let plan_pending = super::plan_pending_in_file(&path);
        std::fs::write(
            &path,
            render_overlay(Some("write"), memory_off, plan_pending, &[], &[]),
        )
        .expect("重写 overlay");
        assert!(
            super::plan_pending_in_file(&path),
            "切档后计划待确认不应丢失"
        );
        assert!(super::memory_off_in_file(&path), "切档后记忆禁用不应丢失");

        // 批准计划：只翻 todo 段，档位与记忆禁用原样保留
        let memory_off = super::memory_off_in_file(&path);
        let mode = super::approval_mode_in_file(&path);
        std::fs::write(
            &path,
            render_overlay(mode.as_deref(), memory_off, false, &[], &[]),
        )
        .expect("重写 overlay");
        assert!(!super::plan_pending_in_file(&path), "批准后提醒应恢复");
        assert_eq!(
            super::approval_mode_in_file(&path).as_deref(),
            Some("write"),
            "批准不应改动档位"
        );
        assert!(super::memory_off_in_file(&path), "批准不应改动记忆禁用");

        // 段解析的边界：todo 段写成别的值、或段不存在时按 false（提醒开着）
        std::fs::write(&path, "todo:\n  reminders: true\n").expect("写 overlay");
        assert!(
            !super::plan_pending_in_file(&path),
            "reminders: true 不算待确认"
        );
        std::fs::write(&path, "tools:\n  approvalMode: write\n").expect("写 overlay");
        assert!(
            !super::plan_pending_in_file(&path),
            "没有 todo 段不算待确认"
        );
        assert_eq!(
            super::approval_mode_in_file(&path).as_deref(),
            Some("write"),
            "档位段应能单独读回"
        );
        assert!(
            super::approval_mode_in_file(&dir.join("missing.yml")).is_none(),
            "文件缺失时档位读不出来"
        );
        // 段被外部改坏（非法档位值）：按没有档位处理，而不是把坏值写回文件
        std::fs::write(&path, "tools:\n  approvalMode: yolo!!\n").expect("写 overlay");
        assert!(
            super::approval_mode_in_file(&path).is_none(),
            "非法档位值不该被读回"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 桌面端默认并发上限：只有该键时写出 task 段；与 `disabledAgents` 共存时
    /// 合并成同一个 `task:` 顶层键（重复键会让 --config 的严格解析失败）。
    #[test]
    fn task_concurrency_merges_with_disabled_agents() {
        let empty_models = std::collections::BTreeMap::new();
        let only = render_overlay_full(None, false, false, &[], &[], Some(5), &empty_models);
        assert_eq!(only, "task:\n  maxConcurrency: 5\n");

        let agents = vec!["team-marketing-lead".to_string()];
        let both = render_overlay_full(None, false, false, &agents, &[], Some(5), &empty_models);
        assert_eq!(
            both.matches("task:").count(),
            1,
            "task 段只能出现一次：{both}"
        );
        let parsed: serde_yaml::Value = serde_yaml::from_str(&both).expect("渲染结果应可解析");
        assert_eq!(
            parsed
                .get("task")
                .and_then(|task| task.get("maxConcurrency"))
                .and_then(serde_yaml::Value::as_u64),
            Some(5)
        );
        assert_eq!(
            parsed
                .get("task")
                .and_then(|task| task.get("disabledAgents"))
                .and_then(serde_yaml::Value::as_sequence)
                .map(Vec::len),
            Some(1),
            "团禁用列表应保留：{both}"
        );

        // 不传该键时整段不出现（不能凭空写 0 或空值）
        assert_eq!(
            render_overlay_full(None, false, false, &[], &[], None, &empty_models),
            ""
        );
    }

    /// 三处热重写都必须把 `task.maxConcurrency` 原样带回。
    ///
    /// 事故形态：默认 5 写进 overlay → 用户切一次审批档位 → 整份重写只留别的键 →
    /// omp 的 watcher 热重载后立刻回到引擎默认 32，界面没有任何提示。
    #[test]
    fn task_concurrency_survives_rewrite_paths() {
        let dir = std::env::temp_dir().join(format!(
            "omp-overlay-test-concurrency-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("wb-test.yml");
        let empty_models = std::collections::BTreeMap::new();
        let agents = vec!["team-a-lead".to_string()];
        std::fs::write(
            &path,
            render_overlay_full(Some("yolo"), true, true, &agents, &[], Some(5), &empty_models),
        )
        .expect("写 overlay");
        assert_eq!(
            super::task_max_concurrency_in_file(&path),
            Some(5),
            "应能读回"
        );

        // 热切档路径（set_approval_overlay 的读-改-写）
        let memory_off = super::memory_off_in_file(&path);
        let plan_pending = super::plan_pending_in_file(&path);
        let disabled = super::disabled_extensions_in_file(&path);
        let read_agents = super::disabled_agents_in_file(&path);
        let concurrency = super::task_max_concurrency_in_file(&path);
        std::fs::write(
            &path,
            render_overlay_full(
                Some("write"),
                memory_off,
                plan_pending,
                &read_agents,
                &disabled,
                concurrency,
                &empty_models,
            ),
        )
        .expect("重写 overlay");
        assert_eq!(
            super::task_max_concurrency_in_file(&path),
            Some(5),
            "切档后不应丢失"
        );
        assert_eq!(
            super::disabled_agents_in_file(&path),
            agents,
            "团限制也不应丢失"
        );

        // 无该段 → None：用户显式配置过的会话本就不注入，重写后也不该凭空补上
        std::fs::write(&path, "task:\n  disabledAgents:\n    - \"team-a-lead\"\n")
            .expect("写 overlay");
        assert_eq!(super::task_max_concurrency_in_file(&path), None);
        assert_eq!(
            super::disabled_agents_in_file(&path),
            agents,
            "同一 task 段里的列表仍应读得出来"
        );
        assert_eq!(
            super::task_max_concurrency_in_file(&dir.join("missing.yml")),
            None
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 用户配置里显式设置过就返回该值（会话侧据此不注入默认 5，不遮蔽用户配置）。
    #[test]
    fn configured_task_max_concurrency_reads_user_layers() {
        let dir =
            std::env::temp_dir().join(format!("omp-overlay-test-config-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let global = dir.join("config.yml");
        let project = dir.join("project.yml");

        assert_eq!(
            super::configured_task_max_concurrency(&[dir.join("missing.yml")]),
            None,
            "缺文件按未设置处理"
        );
        std::fs::write(&global, "task:\n  maxConcurrency: 12\n").expect("写全局");
        assert_eq!(
            super::configured_task_max_concurrency(&[global.clone()]),
            Some(12)
        );
        // 两层都设置时取先读到的一份：这里只判「设置过没有」，值本身以命中层为准
        std::fs::write(&project, "task:\n  maxConcurrency: 2\n").expect("写项目");
        assert_eq!(
            super::configured_task_max_concurrency(&[global.clone(), project.clone()]),
            Some(12)
        );
        assert_eq!(
            super::configured_task_max_concurrency(&[project.clone()]),
            Some(2),
            "只有项目层设置也算"
        );

        // 坏值 / 非整数 / 坏文件一律按未设置：交给桌面端默认 5 兜底
        for (name, body) in [
            ("bad.yml", "task:\n  maxConcurrency: eight\n"),
            ("float.yml", "task:\n  maxConcurrency: 5.5\n"),
            ("broken.yml", "task: [unclosed\n"),
        ] {
            let path = dir.join(name);
            std::fs::write(&path, body).expect("写异常形态");
            assert_eq!(
                super::configured_task_max_concurrency(&[path]),
                None,
                "{name} 应按未设置处理"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_model_overrides_render_and_survive_rewrite() {
        let dir = std::env::temp_dir().join(format!(
            "omp-overlay-test-models-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("wb-models.yml");
        let mut overrides = std::collections::BTreeMap::new();
        overrides.insert("scout".to_string(), "zhipu/glm-5.4".to_string());
        overrides.insert("reviewer".to_string(), "@slow".to_string());
        let rendered = render_overlay_full(
            Some("write"),
            false,
            false,
            &[],
            &[],
            Some(5),
            &overrides,
        );
        assert_eq!(rendered.matches("task:").count(), 1, "task 段只能出现一次");
        let parsed: serde_yaml::Value = serde_yaml::from_str(&rendered).expect("YAML 合法");
        assert_eq!(
            parsed
                .get("task")
                .and_then(|t| t.get("agentModelOverrides"))
                .and_then(|m| m.get("scout"))
                .and_then(serde_yaml::Value::as_str),
            Some("zhipu/glm-5.4")
        );
        std::fs::write(&path, &rendered).expect("写 overlay");
        let read_back = super::agent_model_overrides_in_file(&path);
        assert_eq!(read_back, overrides, "切档重写时应完整读回 agentModelOverrides");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
