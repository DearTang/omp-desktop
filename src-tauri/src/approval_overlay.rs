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
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

use tauri::Manager;
use crate::lock_util::lock;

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
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
        "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let stem = name.split('.').next().unwrap_or(name);
    RESERVED.iter().any(|reserved| stem.eq_ignore_ascii_case(reserved))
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
) -> Result<PathBuf, String> {
    if let Some(mode) = mode {
        if !is_valid_mode(mode) {
            return Err(format!("未知的审批模式：{mode}"));
        }
    }
    let path = overlay_path(app, tab_id)?;
    crate::file_storage::atomic_write(
        &path,
        render_overlay(mode, memory_off, plan_pending).as_bytes(),
    )?;
    Ok(path)
}

/// 渲染 overlay 的 YAML 内容。
///
/// 键顺序固定（tools → todo → memory）：多个顶层映射顺序无关，但固定顺序让测试
/// 与人工排查都能一眼对上。
pub(crate) fn render_overlay(mode: Option<&str>, memory_off: bool, plan_pending: bool) -> String {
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
    yaml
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
        // 热切档是「读-改-写」：必须**保住**启动时写下的 `memory.backend: off`。
        // 整份重写只留 approvalMode 会把记忆禁用悄悄摘掉（overlay 被 watcher
        // 热重载 → 记忆后端按全局配置复活），用户界面上开关还显示着「禁用」。
        let memory_off = memory_off_in_file(&path);
        crate::file_storage::atomic_write(
            &path,
            render_overlay(Some(&normalized), memory_off, plan_pending_in_file(&path)).as_bytes(),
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
        crate::file_storage::atomic_write(
            &path,
            render_overlay(mode.as_deref(), memory_off, pending).as_bytes(),
        )
        .map_err(|error| format!("写入计划待确认状态失败：{error}"))
    })
    .await
    .map_err(|error| format!("计划待确认写入任务异常：{error}"))?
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
    use super::{is_valid_mode, lock_handle, normalize_mode, render_overlay, safe_tab_id, OverlayLockExt};

    /// overlay 内容必须同时表达「审批档位」与「记忆禁用」两个键，且互不覆盖。
    ///
    /// 回归背景：记忆禁用原先走 `--tools` 白名单，白名单里含 omp 没注册的名字
    /// 会让会话启动即退（exit 2）；改走 overlay 后，两个键必须能在同一份 YAML
    /// 里共存——热切档重写文件时若漏掉 memory 段，记忆会悄悄复活。
    #[test]
    fn overlay_renders_both_keys() {
        let both = render_overlay(Some("yolo"), true, false);
        assert!(both.contains("approvalMode: yolo"), "应有审批档位：{both}");
        assert!(both.contains("backend: off"), "应有记忆禁用：{both}");
        // 两个键是两个顶层映射：tools 段与 memory 段各自独立成段
        assert!(both.starts_with("tools:\n"), "tools 段应在前：{both}");
        assert!(both.contains("\nmemory:\n"), "memory 段应独立：{both}");

        // 只有档位：不该凭空多出 memory 段（overlay 层会盖住用户的全局记忆配置）
        let only_mode = render_overlay(Some("write"), false, false);
        assert!(only_mode.contains("approvalMode: write"));
        assert!(!only_mode.contains("memory:"), "不该写 memory 段：{only_mode}");

        // 只有记忆禁用：不该凭空多出 tools 段（会盖住用户自己的审批档位）
        let only_memory = render_overlay(None, true, false);
        assert!(only_memory.contains("backend: off"));
        assert!(!only_memory.contains("tools:"), "不该写 tools 段：{only_memory}");

        // 全空：overlay 内容为空串（调用方不该在这种情况下建 overlay）
        assert_eq!(render_overlay(None, false, false), "");
    }

    /// 计划待确认键：与档位、记忆禁用三方共存，且单独出现时不带别的段。
    ///
    /// 回归背景（2026-10-22 事故）：模型出完「## 实施计划」后收到引擎的
    /// 「You stopped with N incomplete todo item(s)」developer 提醒，把它当成
    /// 用户授权继续执行。`todo.reminders: false` 必须在同一份 overlay 里与
    /// 另外两个键和平共处——任何一个键把另一个挤掉，用户界面就会与引擎实际不符。
    #[test]
    fn plan_pending_key_coexists_with_other_keys() {
        let all = render_overlay(Some("write"), true, true);
        assert!(all.contains("approvalMode: write"), "档位不该被挤掉：{all}");
        assert!(all.contains("backend: off"), "记忆禁用不该被挤掉：{all}");
        assert!(all.contains("todo:\n  reminders: false\n"), "应有计划待确认键：{all}");
        // 三个顶层段互不粘连：todo 段前后都必须是行首的顶层键
        assert!(all.contains("\ntodo:\n"), "todo 段应独立成段：{all}");
        assert!(all.contains("reminders: false\n"), "键值形态应固定：{all}");

        // 只有计划待确认：不带别的段（不覆盖用户的档位与记忆配置）
        let only_plan = render_overlay(None, false, true);
        assert_eq!(only_plan, "todo:\n  reminders: false\n");
        assert!(!only_plan.contains("tools:"), "不该写 tools 段：{only_plan}");
        assert!(!only_plan.contains("memory:"), "不该写 memory 段：{only_plan}");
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
                line.lines().nth(1).is_some_and(|value| value.trim() == format!("approvalMode: {expected}")),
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
        std::fs::write(&path, render_overlay(Some("yolo"), true, false)).expect("写 overlay");

        assert!(
            super::memory_off_in_file(&path),
            "写出的 overlay 应能被认回记忆禁用"
        );

        // 模拟热切档：读-改-写后记忆标记仍在
        let memory_off = super::memory_off_in_file(&path);
        std::fs::write(&path, render_overlay(Some("write"), memory_off, false)).expect("重写 overlay");
        assert!(
            super::memory_off_in_file(&path),
            "切档后记忆禁用标记不应丢失"
        );

        // 没有记忆段的文件读出来是 false（而不是误判 true）
        std::fs::write(&path, render_overlay(Some("write"), false, false)).expect("重写 overlay");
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
        let dir = std::env::temp_dir().join(format!("omp-overlay-test-plan-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("wb-test.yml");
        // 起步：档位 + 记忆禁用 + 计划待确认三键齐备
        std::fs::write(&path, render_overlay(Some("always-ask"), true, true)).expect("写 overlay");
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
        std::fs::write(&path, render_overlay(Some("write"), memory_off, plan_pending))
            .expect("重写 overlay");
        assert!(super::plan_pending_in_file(&path), "切档后计划待确认不应丢失");
        assert!(super::memory_off_in_file(&path), "切档后记忆禁用不应丢失");

        // 批准计划：只翻 todo 段，档位与记忆禁用原样保留
        let memory_off = super::memory_off_in_file(&path);
        let mode = super::approval_mode_in_file(&path);
        std::fs::write(&path, render_overlay(mode.as_deref(), memory_off, false)).expect("重写 overlay");
        assert!(!super::plan_pending_in_file(&path), "批准后提醒应恢复");
        assert_eq!(
            super::approval_mode_in_file(&path).as_deref(),
            Some("write"),
            "批准不应改动档位"
        );
        assert!(super::memory_off_in_file(&path), "批准不应改动记忆禁用");

        // 段解析的边界：todo 段写成别的值、或段不存在时按 false（提醒开着）
        std::fs::write(&path, "todo:\n  reminders: true\n").expect("写 overlay");
        assert!(!super::plan_pending_in_file(&path), "reminders: true 不算待确认");
        std::fs::write(&path, "tools:\n  approvalMode: write\n").expect("写 overlay");
        assert!(!super::plan_pending_in_file(&path), "没有 todo 段不算待确认");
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
}
