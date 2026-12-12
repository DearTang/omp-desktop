// 上下文文件（AGENTS.md / RULES.md / SYSTEM.md / APPEND_SYSTEM.md）读写。
//
// omp 的指令文件发现规则（omp 文档 guide/context-files）：
// - 用户级：~/.omp/agent/<FILE>（所有项目共享）；
// - 项目级：<cwd>/.omp/<FILE>；AGENTS.md 额外兼容根目录 <cwd>/AGENTS.md，
//   同层级 .omp/ 版本遮蔽根目录版本（不拼接）。
// 这些文件在 omp 启动（新会话）时读取，编辑对已打开会话不生效。
//
// 两个命令都做阻塞文件 IO：按 crate 约定走 spawn_blocking，不占主线程
// （agent 目录可能在漫游/网络盘上，同步命令会冻结 UI）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::capabilities::agent_dir;
use crate::file_storage::{atomic_write, backup_before_write, digest_of};
use crate::lock_util::lock;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextFileEntry {
    /// agents | rules | system | appendSystem
    pub kind: String,
    /// user | project
    pub scope: String,
    /// 是否已存在（未创建的条目保存时新建）
    pub exists: bool,
    /// 文件存在但读取失败（权限/占用）：内容不可信，前端禁编辑防误覆盖
    pub readable: bool,
    /// 实际生效的文件绝对路径（存在时为其路径，不存在时为将创建的路径；无工作区时为空）
    pub path: String,
    pub content: String,
    /// 磁盘内容指纹（`file_storage::content_revision`）。前端保存时原样回传，
    /// 与磁盘现状不一致即拒绝写入——防止后台演化或另一个编辑器把改动静默吞掉。
    /// 文件不存在时为空串（首次创建不做冲突判定）。
    pub revision: String,
}

/// (kind, 文件名)：顺序即设置页展示顺序
const KINDS: &[(&str, &str)] = &[
    ("agents", "AGENTS.md"),
    // 自进化专属文件：与手写正文分开，靠 AGENTS.md 里一行 `@AGENTS.evolved.md`
    // 挂接（omp 的 `@path` 导入按包含它的文件解析相对路径）
    ("evolved", "AGENTS.evolved.md"),
    ("rules", "RULES.md"),
    ("system", "SYSTEM.md"),
    ("appendSystem", "APPEND_SYSTEM.md"),
];

/// 自进化写入的目标类型（唯一）：写手写正文会与用户编辑互相覆盖
pub(crate) const EVOLVED_KIND: &str = "evolved";

/// 挂接记号：必须与 `omp` 的 `@path` 语法完全一致，多一个空格就不生效。
/// 同目录（用户级或项目 `.omp/AGENTS.md`）用前者；项目根目录 `AGENTS.md` 挂接 `.omp/AGENTS.evolved.md` 时用后者。
const EVOLVED_IMPORT: &str = "@AGENTS.evolved.md";
const EVOLVED_IMPORT_FROM_ROOT: &str = "@.omp/AGENTS.evolved.md";

fn kind_file(kind: &str) -> Result<&'static str, String> {
    KINDS
        .iter()
        .find(|(key, _)| *key == kind)
        .map(|(_, file)| *file)
        .ok_or_else(|| format!("未知上下文文件类型：{kind}"))
}

fn parse_scope(scope: Option<&str>) -> Result<&str, String> {
    match scope.map(str::trim).unwrap_or("user") {
        "user" => Ok("user"),
        "project" => Ok("project"),
        other => Err(format!("未知作用域：{other}")),
    }
}

/// 项目根校验：必须是非空**绝对**路径且为已存在目录。
/// Tauri 命令参数对前端不可信：相对路径会静默落到进程工作目录，任意绝对路径
/// 配合 save 的 create_dir_all 可在任意位置建目录写文件（与 agent_start 的
/// 工作区校验同口径）。
fn project_root(cwd: Option<&str>) -> Result<PathBuf, String> {
    let cwd = cwd
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("项目作用域需要工作区路径")?;
    let path = PathBuf::from(cwd);
    if !path.is_absolute() {
        return Err(format!("工作区必须是绝对路径：{cwd}"));
    }
    if !path.is_dir() {
        return Err(format!("工作区目录不存在或不可访问：{cwd}"));
    }
    Ok(path)
}

/// 候选路径（按优先级）：项目级 AGENTS.md 的 .omp/ 版本遮蔽根目录版本，其余项目级文件只在 .omp/ 下
fn candidates(kind: &str, scope: &str, cwd: Option<&str>) -> Result<Vec<PathBuf>, String> {
    let file = kind_file(kind)?;
    match scope {
        "user" => {
            let dir = agent_dir().ok_or("无法定位用户主目录")?;
            Ok(vec![dir.join(file)])
        }
        _ => {
            let root = project_root(cwd)?;
            let mut paths = vec![root.join(".omp").join(file)];
            // AGENTS.md 兼容 Claude Code 风格的根目录位置（被 .omp/ 同名文件遮蔽）
            if kind == "agents" {
                paths.push(root.join(file));
            }
            Ok(paths)
        }
    }
}

/// 实际生效路径：第一个存在的候选；都不存在时取首选（保存将创建它）
fn resolve(paths: &[PathBuf]) -> (PathBuf, bool) {
    for path in paths {
        if path.is_file() {
            return (path.clone(), true);
        }
    }
    (paths[0].clone(), false)
}

/// 内容与指纹取自同一次读取：分两次读的话，中间被改过会出现「内容 X + 指纹 Y」，
/// 用户随后保存 X 时校验反而通过（比对的是 Y），乐观并发就失效了。
fn read_entry(path: &Path) -> (String, bool, String) {
    match fs::read(path) {
        Ok(bytes) => {
            // 指纹取自原字节；内容必须严格 UTF-8 才算「可写基线」——GBK / UTF-16
            // 的 AGENTS.md 用 lossy 读出来带 U+FFFD，保存或补导入行会把乱码写回磁盘
            let revision = digest_of(&bytes);
            match String::from_utf8(bytes) {
                Ok(text) => (text, true, revision),
                Err(error) => (
                    String::from_utf8_lossy(error.as_bytes()).into_owned(),
                    false,
                    revision,
                ),
            }
        }
        Err(_) => (String::new(), false, String::new()),
    }
}

fn entry_of(kind: &str, scope: &str, cwd: Option<&str>) -> Result<ContextFileEntry, String> {
    let paths = candidates(kind, scope, cwd)?;
    let (path, exists) = resolve(&paths);
    let (content, readable, revision) = if exists {
        read_entry(&path)
    } else {
        (String::new(), true, String::new())
    };
    Ok(ContextFileEntry {
        kind: kind.to_string(),
        scope: scope.to_string(),
        exists,
        readable,
        path: path.to_string_lossy().into_owned(),
        revision,
        content,
    })
}

/// 无工作区时的项目级占位条目：exists=false、path 为空（保存按钮由前端禁用）
fn placeholder_entry(kind: &str) -> ContextFileEntry {
    ContextFileEntry {
        kind: kind.to_string(),
        scope: "project".to_string(),
        exists: false,
        readable: true,
        path: String::new(),
        revision: String::new(),
        content: String::new(),
    }
}

fn list_context_files_impl(cwd: Option<String>) -> Result<Vec<ContextFileEntry>, String> {
    let mut entries = Vec::new();
    for (kind, _) in KINDS {
        entries.push(entry_of(kind, "user", cwd.as_deref())?);
        // 无工作区：项目级不报错整单（用户级仍可编辑），给占位条目让前端禁用入口
        match entry_of(kind, "project", cwd.as_deref()) {
            Ok(entry) => entries.push(entry),
            Err(_) => entries.push(placeholder_entry(kind)),
        }
    }
    Ok(entries)
}

#[tauri::command]
pub async fn list_context_files(cwd: Option<String>) -> Result<Vec<ContextFileEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || list_context_files_impl(cwd))
        .await
        .map_err(|e| format!("读取上下文文件任务异常：{e}"))?
}

/// 供演化链路复用：读取某个 kind/scope 的实际生效条目（含指纹与内容）
pub(crate) fn load_entry(
    kind: &str,
    scope: &str,
    cwd: Option<&str>,
) -> Result<ContextFileEntry, String> {
    entry_of(kind, scope, cwd)
}

/// 根据手写 `AGENTS.md` 与 `AGENTS.evolved.md` 的实际路径计算相对导入行。
/// omp 的 `@path` 按包含它的文件所在目录解析：同目录用 `@AGENTS.evolved.md`，
/// 项目根目录 `AGENTS.md` 挂接 `.omp/AGENTS.evolved.md` 时必须用 `@.omp/AGENTS.evolved.md`。
fn import_line_for(agents_path: &Path, scope: &str, cwd: Option<&str>) -> &'static str {
    let same_dir = candidates(EVOLVED_KIND, scope, cwd)
        .ok()
        .and_then(|paths| paths.into_iter().next())
        .map(|evolved_path| evolved_path.parent() == agents_path.parent())
        .unwrap_or(true);
    if same_dir {
        EVOLVED_IMPORT
    } else {
        EVOLVED_IMPORT_FROM_ROOT
    }
}

fn has_import_for(content: &str, target: &str) -> bool {
    content.lines().any(|line| line.trim() == target)
}

/// 手写 AGENTS.md 是否已挂接同目录自进化专属文件。
/// 生产路径按实际路径选目标行（`has_import_for`）；这里固定同目录版本供契约测试。
#[cfg(test)]
pub(crate) fn has_import(content: &str) -> bool {
    has_import_for(content, EVOLVED_IMPORT)
}

/// 内存里补上或迁移为目标导入行（纯函数，不落盘）。
///
/// 当目标为项目根目录导入行 `@.omp/AGENTS.evolved.md` 且文件里残留旧版 `@AGENTS.evolved.md` 时，
/// 就地替换为正确路径，避免留下失效导入行或出现重复行。
pub(crate) fn ensure_import_line_for(content: &str, target: &str) -> String {
    if has_import_for(content, target) {
        return content.to_string();
    }
    if target == EVOLVED_IMPORT_FROM_ROOT && has_import_for(content, EVOLVED_IMPORT) {
        let mut out = String::with_capacity(content.len() + 6);
        let mut replaced = false;
        for chunk in content.split_inclusive('\n') {
            let (body, ending) = match chunk.strip_suffix("\r\n") {
                Some(b) => (b, "\r\n"),
                None => match chunk.strip_suffix('\n') {
                    Some(b) => (b, "\n"),
                    None => (chunk, ""),
                },
            };
            if !replaced && body.trim() == EVOLVED_IMPORT {
                out.push_str(EVOLVED_IMPORT_FROM_ROOT);
                out.push_str(ending);
                replaced = true;
            } else {
                out.push_str(chunk);
            }
        }
        return out;
    }
    let mut next = content.trim_end().to_string();
    if !next.is_empty() {
        next.push_str("\n\n");
    }
    next.push_str(target);
    next.push('\n');
    next
}

/// 同目录导入行补齐（`ensure_import_line_for` 的默认版本），供契约测试。
#[cfg(test)]
pub(crate) fn ensure_import_line(content: &str) -> String {
    ensure_import_line_for(content, EVOLVED_IMPORT)
}

/// 确保手写 AGENTS.md 里存在指向 `AGENTS.evolved.md` 的正确相对导入行，返回「这次是否修改了文件」。
///
/// 自进化每次写入前都要确认这一行存在：缺了它（或根目录写了错误相对路径）
/// 专属文件的内容对新会话完全不生效，而面板上看起来一切正常——静默失效比报错更糟。
pub(crate) fn ensure_import(scope: &str, cwd: Option<&str>) -> Result<bool, String> {
    let entry = load_entry("agents", scope, cwd)?;
    if !entry.readable {
        return Err("AGENTS.md 当前不可读（可能被占用），已阻止追加导入行".to_string());
    }
    let target = import_line_for(Path::new(&entry.path), scope, cwd);
    if has_import_for(&entry.content, target) {
        return Ok(false);
    }
    let next = ensure_import_line_for(&entry.content, target);
    save_entry(
        "agents",
        scope,
        next,
        cwd,
        if entry.exists {
            Some(entry.revision.clone())
        } else {
            None
        },
    )?;
    Ok(true)
}

/// 供演化链路复用：带 revision 校验地写回（与设置页保存同一条事务路径）
pub(crate) fn save_entry(
    kind: &str,
    scope: &str,
    content: String,
    cwd: Option<&str>,
    base_revision: Option<String>,
) -> Result<ContextFileEntry, String> {
    save_context_file_impl(
        kind.to_string(),
        Some(scope.to_string()),
        content,
        cwd.map(str::to_string),
        base_revision,
    )
}

/// 保存冲突的稳定错误前缀：前端据此走 i18n，而不是把 Rust 的中文原样塞进英文界面
pub const CONFLICT_MARKER: &str = "conflict:";

/// 上下文文件的「读基线 → 备份 → 原子写」必须整体串行：设置页与演化建议是两个
/// 并发写入方（两个 spawn_blocking 线程），各自先比对 revision 再写盘时，
/// 两者都能通过校验，后写者仍会静默吞掉前者。
static WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn save_context_file_impl(
    kind: String,
    scope: Option<String>,
    content: String,
    cwd: Option<String>,
    base_revision: Option<String>,
) -> Result<ContextFileEntry, String> {
    // 中毒的锁照样放行：前一个写者 panic 不该让上下文文件永久不可写
    let _guard = lock(&WRITE_LOCK);
    save_context_file_locked(kind, scope, content, cwd, base_revision)
}

/// 写入实现：调用方必须已持有 `WRITE_LOCK`。锁是非重入的，快照命令已经拿着它，
/// 在锁内只能调这个版本——再进 `save_context_file_impl` 会自锁死。
fn save_context_file_locked(
    kind: String,
    scope: Option<String>,
    content: String,
    cwd: Option<String>,
    base_revision: Option<String>,
) -> Result<ContextFileEntry, String> {
    let kind = kind.trim().to_string();
    let scope = parse_scope(scope.as_deref())?;
    let paths = candidates(&kind, scope, cwd.as_deref())?;
    // 已存在（含被遮蔽的旧位置）时写回原文件，避免新建 .omp/ 版本把旧内容遮蔽掉
    let (path, exists) = resolve(&paths);
    // 一次读取同时拿到可读性与指纹：分两次读会让「读到可读」与「算指纹」之间
    // 的改动落到基线里，冲突检测随之失效
    let (_, readable, current_revision) = if exists {
        read_entry(&path)
    } else {
        (String::new(), true, String::new())
    };
    if !readable {
        return Err("文件当前不可读（可能被占用），已阻止覆盖".to_string());
    }
    // 乐观并发：调用方若带基线（设置页打开时读到的指纹、或演化链路写入前的现状），
    // 磁盘必须仍是那一份。后台演化与设置页编辑器是两路写入方，没有这道校验时
    // 后写者会静默吞掉前者。
    if let Some(base) = base_revision
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        if current_revision != base {
            return Err(format!(
                "{CONFLICT_MARKER}磁盘内容已变化（设置页编辑器或演化建议写入过），请重新加载后再保存"
            ));
        }
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    // 上下文文件没有版本历史：一次误覆盖就只能靠记忆恢复，按日期戳留 10 份
    if exists {
        backup_before_write(&path, 10);
    }
    // 手写 AGENTS.md 必须保住导入行：设置页编辑器、「优化提示词」整份重生成、
    // 秒级快照回滚都是直接覆盖该文件，没有这道兜底时导入行一丢，
    // AGENTS.evolved.md 里全部自进化规则对新会话静默失效，而面板看起来一切正常。
    // 位置不挑：`@path` 按包含它的文件解析，放哪一行都能挂上。
    let content = if kind == "agents" {
        let target = import_line_for(&path, scope, cwd.as_deref());
        ensure_import_line_for(&content, target)
    } else {
        content
    };
    atomic_write(&path, content.as_bytes()).map_err(|err| format!("写入上下文文件失败：{err}"))?;
    Ok(ContextFileEntry {
        kind,
        scope: scope.to_string(),
        exists: true,
        readable: true,
        path: path.to_string_lossy().into_owned(),
        // 直接用刚写下去的字节算：再读一次盘既多一次 IO，也会把外部编辑器
        // 抢在这两步之间的写入算成本次的基线
        revision: digest_of(content.as_bytes()),
        content,
    })
}

#[tauri::command]
pub async fn save_context_file(
    kind: String,
    scope: Option<String>,
    content: String,
    cwd: Option<String>,
    base_revision: Option<String>,
) -> Result<ContextFileEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_context_file_impl(kind, scope, content, cwd, base_revision)
    })
    .await
    .map_err(|e| format!("保存上下文文件任务异常：{e}"))?
}

/// 上下文文件的备份列表（秒级快照，按时间倒序）
#[tauri::command]
pub async fn list_context_backups(
    kind: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<Vec<crate::file_storage::SnapshotEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = parse_scope(scope.as_deref())?;
        let paths = candidates(&kind, scope, cwd.as_deref())?;
        let (path, _) = resolve(&paths);
        Ok(crate::file_storage::list_snapshots(&path))
    })
    .await
    .map_err(|e| format!("读取备份列表任务异常：{e}"))?
}

/// 读一份备份的内容（UI 预览用）
#[tauri::command]
pub async fn read_context_backup(
    kind: String,
    scope: Option<String>,
    backup: String,
    cwd: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = parse_scope(scope.as_deref())?;
        let paths = candidates(&kind, scope, cwd.as_deref())?;
        let (path, _) = resolve(&paths);
        crate::file_storage::read_snapshot(&path, &backup)
    })
    .await
    .map_err(|e| format!("读取备份任务异常：{e}"))?
}

/// 回滚的同步内核：命令只是把它丢进 spawn_blocking。
/// 单独拆出来是为了让单测能直接驱动这条路径（含导入行补回）。
fn restore_context_backup_impl(
    kind: &str,
    scope: &str,
    backup: &str,
    cwd: Option<&str>,
) -> Result<ContextFileEntry, String> {
    let _guard = lock(&WRITE_LOCK);
    let paths = candidates(kind, scope, cwd)?;
    let (path, _) = resolve(&paths);
    crate::file_storage::restore_snapshot(&path, backup, crate::file_storage::SNAPSHOT_KEEP)?;
    // 回滚到一份旧快照可能把导入行送回「还没挂接自进化」的年代，
    // 之后所有自进化规则对新会话静默失效。回滚后按当前内容补一次。
    let (content, readable, revision) = read_entry(&path);
    let target = import_line_for(&path, scope, cwd);
    if kind == "agents" && readable && !has_import_for(&content, target) {
        let next = ensure_import_line_for(&content, target);
        if crate::file_storage::atomic_write(&path, next.as_bytes()).is_ok() {
            let (fixed, fixed_readable, fixed_revision) = read_entry(&path);
            return Ok(ContextFileEntry {
                kind: kind.to_string(),
                scope: scope.to_string(),
                exists: true,
                readable: fixed_readable,
                path: path.to_string_lossy().into_owned(),
                content: fixed,
                revision: fixed_revision,
            });
        }
    }
    Ok(ContextFileEntry {
        kind: kind.to_string(),
        scope: scope.to_string(),
        exists: true,
        readable,
        path: path.to_string_lossy().into_owned(),
        content,
        revision,
    })
}

/// 回滚到指定备份（回滚前会自动把当前内容再存一份）
#[tauri::command]
pub async fn restore_context_backup(
    kind: String,
    scope: Option<String>,
    backup: String,
    cwd: Option<String>,
) -> Result<ContextFileEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = parse_scope(scope.as_deref())?;
        restore_context_backup_impl(&kind, scope, &backup, cwd.as_deref())
    })
    .await
    .map_err(|e| format!("回滚上下文文件任务异常：{e}"))?
}

/// 清理旧备份，只保留最近 `SNAPSHOT_KEEP` 份，返回删除数量
#[tauri::command]
pub async fn prune_context_backups(
    kind: String,
    scope: Option<String>,
    cwd: Option<String>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = parse_scope(scope.as_deref())?;
        let paths = candidates(&kind, scope, cwd.as_deref())?;
        let (path, _) = resolve(&paths);
        crate::file_storage::prune_snapshots(&path, crate::file_storage::SNAPSHOT_KEEP)
    })
    .await
    .map_err(|e| format!("清理备份任务异常：{e}"))?
}

/// 把当前内容写盘并留一份秒级快照，返回写盘后的条目（含新指纹）。
///
/// 「点优化先备份」要的是**这一刻**的还原点：`save_context_file_impl` 里的
/// `backup_before_write` 是按天命名（同一天互相覆盖），做不了逐次回滚。
/// 返回条目而不是快照名：前端随后的写入必须用写盘后的新指纹做基线，
/// 拿打开对话框时的旧指纹去保存，dirty 草稿场景必然冲突。
#[tauri::command]
pub async fn snapshot_context_file(
    kind: String,
    scope: Option<String>,
    content: String,
    cwd: Option<String>,
    base_revision: Option<String>,
) -> Result<ContextFileEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 与保存共用一把锁：中间被别的写入方插进来，快照就不是「写盘后那一刻」
        let _guard = lock(&WRITE_LOCK);
        let scope = parse_scope(scope.as_deref())?;
        // 直接在已持有的 WRITE_LOCK 内调实现：锁是非重入的，
        // 再进 save_context_file_impl 会自锁死（命令永不返回、后续写入全阻塞）
        let entry = save_context_file_locked(
            kind.clone(),
            Some(scope.to_string()),
            content,
            cwd.clone(),
            base_revision,
        )?;
        let paths = candidates(&kind, scope, cwd.as_deref())?;
        let (path, _) = resolve(&paths);
        crate::file_storage::snapshot_of(&path, crate::file_storage::SNAPSHOT_KEEP)?;
        Ok(entry)
    })
    .await
    .map_err(|e| format!("创建备份任务异常：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::file_storage::content_revision;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_project(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("系统时间应有效")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-context-{name}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("应能创建测试目录");
        dir
    }

    fn save(dir: &Path, content: &str, base: Option<&str>) -> Result<ContextFileEntry, String> {
        save_context_file_impl(
            "agents".to_string(),
            Some("project".to_string()),
            content.to_string(),
            Some(dir.to_string_lossy().into_owned()),
            base.map(str::to_string),
        )
    }

    #[test]
    fn save_writes_and_returns_matching_revision() {
        let dir = temp_project("save");
        let entry = save(&dir, "hello\n", None).expect("首次保存应成功");
        assert!(entry.exists);
        // 落盘的是「正文 + 导入行」：返回的指纹必须与磁盘一致
        let on_disk = fs::read_to_string(&entry.path).unwrap();
        assert_eq!(on_disk, "hello\n\n@AGENTS.evolved.md\n");
        assert_eq!(entry.revision, content_revision(Path::new(&entry.path)));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn save_rejects_when_disk_changed_after_load() {
        let dir = temp_project("conflict");
        let first = save(&dir, "v1\n", None).expect("首次保存应成功");

        // 另一个人（演化建议 / 编辑器）改了磁盘
        fs::write(&first.path, "v2 from elsewhere\n").unwrap();

        let err = save(&dir, "v1 edited\n", Some(&first.revision))
            .err()
            .expect("基线过期必须拒绝");
        assert!(err.starts_with(CONFLICT_MARKER), "错误要带稳定前缀：{err}");
        // 拒绝时绝不落盘：磁盘仍是别人写的那份
        assert_eq!(
            fs::read_to_string(&first.path).unwrap(),
            "v2 from elsewhere\n"
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn save_accepts_matching_revision_and_empty_baseline() {
        let dir = temp_project("accept");
        let first = save(&dir, "v1\n", None).expect("首次保存应成功");

        let second = save(&dir, "v2\n", Some(&first.revision)).expect("基线一致应成功");
        // 每次落盘都会带上导入行，所以比较的是「正文在、导入行唯一」
        let text = fs::read_to_string(&second.path).unwrap();
        assert!(text.contains("v2"), "正文应写进去：{text}");
        assert_eq!(
            text.matches("@AGENTS.evolved.md").count(),
            1,
            "导入行只能有一行：{text}"
        );
        assert_ne!(second.revision, first.revision, "内容变了指纹必须变");

        // 空基线按「无基线」处理（首次创建不做冲突判定）
        let third = save(&dir, "v3\n", Some("")).expect("空基线应放行");
        assert!(fs::read_to_string(&third.path).unwrap().contains("v3"));
        fs::remove_dir_all(dir).unwrap();
    }

    /// 背景演化与设置页是两个并发写入方：串行化生效时，后来的请求必然看到
    /// 前一个写下的内容，因此带旧基线的那个必须失败而不是静默覆盖。
    #[test]
    fn concurrent_saves_with_stale_baseline_never_lose_a_write() {
        let dir = temp_project("concurrent");
        let first = save(&dir, "base\n", None).expect("首次保存应成功");
        let base = first.revision;
        let path = PathBuf::from(&first.path);

        let mut handles = Vec::new();
        for index in 0..8 {
            let dir = dir.clone();
            let base = base.clone();
            handles.push(std::thread::spawn(move || {
                save(&dir, &format!("writer-{index}\n"), Some(&base)).is_ok()
            }));
        }
        let mut succeeded = 0usize;
        for handle in handles {
            if handle.join().expect("线程不应 panic") {
                succeeded += 1;
            }
        }
        assert_eq!(succeeded, 1, "同一基线只允许一个写入方通过");
        let final_text = fs::read_to_string(&path).unwrap();
        assert!(
            final_text.starts_with("writer-"),
            "落盘的是胜出者的内容：{final_text}"
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn import_line_is_unique_per_file() {
        let dir = temp_project("import");
        let path = dir.join(".omp").join("AGENTS.md");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "# Hand written\n\n- keep me\n").unwrap();

        let cwd = dir.to_string_lossy().into_owned();
        assert!(ensure_import("project", Some(&cwd)).expect("首次应追加导入行"));
        let text = fs::read_to_string(&path).unwrap();
        assert!(has_import(&text), "应写入导入行：{text}");
        assert!(text.contains("- keep me"), "手写正文不能被改动：{text}");

        // 第二次调用必须无操作：多一行重复导入会让 omp 重复加载同一文件
        assert!(!ensure_import("project", Some(&cwd)).expect("重复调用不该失败"));
        let again = fs::read_to_string(&path).unwrap();
        assert_eq!(
            again.matches("@AGENTS.evolved.md").count(),
            1,
            "导入行只能有一行：{again}"
        );

        // 手写文件不存在时也要能建出带导入行的文件
        let empty = temp_project("import-empty");
        let empty_cwd = empty.to_string_lossy().into_owned();
        assert!(ensure_import("project", Some(&empty_cwd)).expect("应创建 AGENTS.md"));
        let created = empty.join(".omp").join("AGENTS.md");
        assert_eq!(
            fs::read_to_string(&created).unwrap().trim(),
            "@AGENTS.evolved.md"
        );

        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(empty).unwrap();
    }

    /// 手写 AGENTS.md 的任何覆盖路径（设置页保存、优化写回、快照回滚）
    /// 都不能把导入行写丢：丢了它，AGENTS.evolved.md 里全部规则对新会话静默失效。
    #[test]
    fn save_agents_always_keeps_import_line() {
        let dir = temp_project("save-import");
        let path = dir.join(".omp").join("AGENTS.md");

        // 新建文件：即便用户交了没有导入行的正文，落盘也必须补上
        let created = save(&dir, "# 手写正文\n", None).expect("新建应成功");
        let text = fs::read_to_string(&created.path).unwrap();
        assert_eq!(text, "# 手写正文\n\n@AGENTS.evolved.md\n");
        assert_eq!(created.path, path.to_string_lossy().into_owned());

        // 覆盖时用户（或模型）删掉了导入行：仍要补回，且不重复
        let overwritten =
            save(&dir, "# 改写后的正文\n", Some(&created.revision)).expect("覆盖应成功");
        let text = fs::read_to_string(&overwritten.path).unwrap();
        assert_eq!(
            text.matches("@AGENTS.evolved.md").count(),
            1,
            "不能补出第二行：{text}"
        );
        assert!(text.contains("# 改写后的正文"), "用户正文不能被改：{text}");

        // 已有导入行时一个字符都不能动：用户调整过位置/写法也不重排
        let kept = save(
            &dir,
            "@AGENTS.evolved.md\n\n# 导入行放在最上面\n",
            Some(&overwritten.revision),
        )
        .expect("覆盖应成功");
        assert_eq!(
            fs::read_to_string(&kept.path).unwrap(),
            "@AGENTS.evolved.md\n\n# 导入行放在最上面\n"
        );

        fs::remove_dir_all(dir).unwrap();
    }

    /// 纯函数版补行：不依赖 scope/cwd，供任何只拿到正文的写入路径使用。
    #[test]
    fn ensure_import_line_is_idempotent_pure() {
        assert_eq!(ensure_import_line(""), "@AGENTS.evolved.md\n");
        assert_eq!(ensure_import_line("a\n"), "a\n\n@AGENTS.evolved.md\n");
        // 已有即原样返回（含 CRLF、前后空白等形态都不动）
        let existing = "a\r\n\r\n  @AGENTS.evolved.md  \r\n";
        assert_eq!(ensure_import_line(existing), existing);
        // 根目录 AGENTS.md 残留旧 @AGENTS.evolved.md 时，应原地迁移为 @.omp/AGENTS.evolved.md
        assert_eq!(
            ensure_import_line_for("a\r\n\r\n@AGENTS.evolved.md\r\n", EVOLVED_IMPORT_FROM_ROOT),
            "a\r\n\r\n@.omp/AGENTS.evolved.md\r\n"
        );
    }

    /// 仓库根目录存在 AGENTS.md（没有 .omp/AGENTS.md）时，导入行必须写 `@.omp/AGENTS.evolved.md`
    /// 才能让 omp 正确加载 `.omp/AGENTS.evolved.md`；旧版写错的 `@AGENTS.evolved.md` 应自动迁移。
    #[test]
    fn root_project_agents_uses_dot_omp_relative_import() {
        let dir = temp_project("root-import");
        let root_agents = dir.join("AGENTS.md");
        fs::write(&root_agents, "# 项目说明\n\n@AGENTS.evolved.md\n").unwrap();
        let cwd = dir.to_string_lossy().into_owned();

        assert!(
            ensure_import("project", Some(&cwd)).expect("应把根目录旧导入行迁移为相对路径")
        );
        let text = fs::read_to_string(&root_agents).unwrap();
        assert_eq!(text, "# 项目说明\n\n@.omp/AGENTS.evolved.md\n");
        assert!(
            !ensure_import("project", Some(&cwd)).expect("二次调用应幂等无操作")
        );

        // 保存根目录 AGENTS.md 时去掉导入行，也会自动补回 @.omp/AGENTS.evolved.md
        let saved = save(&dir, "# 新正文\n", None).expect("保存应成功");
        assert_eq!(saved.path, root_agents.to_string_lossy().into_owned());
        assert_eq!(
            fs::read_to_string(&root_agents).unwrap(),
            "# 新正文\n\n@.omp/AGENTS.evolved.md\n"
        );

        fs::remove_dir_all(dir).unwrap();
    }

    /// 回滚到「还没挂接自进化」的旧快照后必须补回导入行：
    /// 否则 rules 文件还在，但新会话一条都读不到。
    #[test]
    fn rollback_restores_import_line() {
        let dir = temp_project("rollback-import");
        let path = dir.join(".omp").join("AGENTS.md");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "# 旧正文，没有导入行\n").unwrap();
        let old = crate::file_storage::snapshot_of(&path, 20).expect("应能创建快照");
        fs::write(&path, "# 新正文\n\n@AGENTS.evolved.md\n").unwrap();

        let entry =
            restore_context_backup_impl("agents", "project", &old, Some(dir.to_str().unwrap()))
                .expect("回滚应成功");
        assert!(
            has_import(&entry.content),
            "回滚到旧快照后导入行必须补回：{:?}",
            entry.content
        );
        assert!(
            entry.content.contains("# 旧正文"),
            "快照正文不能被丢：{:?}",
            entry.content
        );

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn snapshots_are_listed_newest_first_and_restorable() {
        let dir = temp_project("snapshot");
        let path = dir.join("AGENTS.md");
        fs::write(&path, "v1\n").unwrap();

        let first = crate::file_storage::snapshot_of(&path, 20).expect("应能创建快照");
        fs::write(&path, "v2\n").unwrap();
        let list = crate::file_storage::list_snapshots(&path);
        assert_eq!(list.len(), 1, "只应有一份快照");
        assert_eq!(list[0].name, first);
        assert_eq!(
            crate::file_storage::read_snapshot(&path, &first).unwrap(),
            "v1\n",
            "快照内容必须是写入前的那一刻"
        );

        // 回滚：内容回到快照，且回滚前的内容自己也留了一份
        crate::file_storage::restore_snapshot(&path, &first, 20).expect("回滚应成功");
        assert_eq!(fs::read_to_string(&path).unwrap(), "v1\n");
        let after = crate::file_storage::list_snapshots(&path);
        assert_eq!(after.len(), 2, "回滚前也要留一份，能反悔回来：{after:?}");
        assert!(
            after.iter().any(
                |entry| crate::file_storage::read_snapshot(&path, &entry.name).unwrap() == "v2\n"
            ),
            "回滚应保留回滚前的内容"
        );

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn backup_names_cannot_escape_the_directory() {
        let dir = temp_project("traversal");
        let path = dir.join("AGENTS.md");
        fs::write(&path, "v1\n").unwrap();
        for bad in ["../AGENTS.md.bak-x", "..\\AGENTS.md.bak-x", "AGENTS.md", ""] {
            assert!(
                crate::file_storage::read_snapshot(&path, bad).is_err(),
                "非法备份名必须被拒绝：{bad}"
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
