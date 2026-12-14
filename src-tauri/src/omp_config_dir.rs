//! omp 配置目录迁移：把 `~/.omp` 搬到用户选定的目录，再用目录联接（junction）
//! 挂回原路径。
//!
//! 仓库里所有 omp 路径都是 `~/.omp` 字面拼接，文件系统层做联接后 omp CLI 与
//! 桌面端两边都无需改动，读写自动跟随。Windows 的 `mklink /J` 不要求管理员
//! 权限，与用户本机现有做法一致（`~/.omp` -> `G:\document\.omp`）。
//!
//! 迁移顺序固定为「复制 → 源目录改名备份 → 建联接 → 校验 → 删备份」：
//! 任一步失败都按阶段回滚，源数据不丢。进程被强杀时由启动自愈兜底：
//! `~/.omp` 缺失但备份在 → 搬回来；联接已建好 → 清掉备份与标记。
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 迁移备份目录名：与 `~/.omp` 同盘，改名是秒级原子操作。
const BACKUP_SUFFIX: &str = ".migrating-bak";
/// 迁移标记文件（落在应用私有配置目录，不放 `~/.omp` 里，迁移期间它可能不在）。
const MARKER_FILE: &str = "omp-config-migration.json";
/// 迁移进度事件：前端遮罩据此显示阶段与百分比。
const PROGRESS_EVENT: &str = "omp-config-migration-progress";

/// 迁移进度：`total_bytes` 为 0 的阶段（统计/建联/校验）不画百分比。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationProgress {
    /// scanning / copying / linking / verifying / cleaning
    pub phase: &'static str,
    pub copied_bytes: u64,
    pub total_bytes: u64,
}

fn home_dir() -> Option<PathBuf> {
    if cfg!(target_os = "windows") {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    } else {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn omp_root() -> Result<PathBuf, String> {
    home_dir()
        .map(|home| home.join(".omp"))
        .ok_or_else(|| "无法确定用户主目录".to_string())
}

fn backup_path(root: &Path) -> PathBuf {
    let mut name = root
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    name.push(BACKUP_SUFFIX);
    root.with_file_name(name)
}

/// 是否为目录联接 / 符号链接。
///
/// Rust 在 Windows 上把 symlink 与 mount point（junction）都判成 symlink，
/// OneDrive 之类的云占位符不在其列，不会误判成「已迁移」。
fn is_reparse_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

/// 展示用真实路径：去掉 Windows canonicalize 加的 `\\?\` 前缀。
pub(crate) fn display_path(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    raw.strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_string))
        .unwrap_or(raw)
}

/// 比较用的规范化键：去掉 `\\?\` 前缀、统一分隔符、去尾分隔符、大小写不敏感
/// （仅用于路径包含判断）。`canonicalize` 在 Windows 返回 verbatim 路径，不先
/// 剥前缀的话与用户输入的目标路径永远比不相等。
fn normalize_key(path: &Path) -> String {
    display_path(path)
        .replace('/', r"\")
        .trim_end_matches('\\')
        .to_lowercase()
}

/// `child` 是否等于 `parent` 或位于其下（组件级，避免 `C:\foo` 命中 `C:\foobar`）。
fn within(child: &str, parent: &str) -> bool {
    child == parent || child.starts_with(&format!("{parent}\\"))
}

/// 解析成真实路径；路径或其上级尚不存在时，解析最近的已存在祖先再把剩余部分拼回。
/// 整条路径都解析不了返回 None。
fn resolve_or_none(path: &Path) -> Option<PathBuf> {
    let mut current = path.to_path_buf();
    let mut pending: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match current.canonicalize() {
            Ok(real) => {
                return Some(
                    pending
                        .iter()
                        .rev()
                        .fold(real, |resolved, part| resolved.join(part)),
                );
            }
            Err(_) => {
                pending.push(current.file_name()?.to_os_string());
                if !current.pop() {
                    return None;
                }
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpConfigDirStatus {
    /// `~/.omp` 的绝对路径
    pub omp_dir: String,
    /// 目录是否存在（不存在 = 本机还没有 omp 配置，没什么可迁）
    pub exists: bool,
    /// 是否已经是联接（已迁移）
    pub is_linked: bool,
    /// 联接到哪里；未联接或解析失败时为 None
    pub target: Option<String>,
}

fn summarize_status(root: &Path) -> OmpConfigDirStatus {
    let linked = is_reparse_link(root);
    OmpConfigDirStatus {
        omp_dir: display_path(root),
        exists: root.exists(),
        is_linked: linked,
        target: linked
            .then(|| std::fs::canonicalize(root).ok())
            .flatten()
            .map(|path| display_path(&path)),
    }
}

/// 配置目录状态（只读）：供首启提示与设置页展示。
#[tauri::command]
pub fn get_omp_config_dir_status() -> Result<OmpConfigDirStatus, String> {
    Ok(summarize_status(&omp_root()?))
}

/// 目标目录校验：错误信息直接展示给用户。
fn validate_target(src: &Path, target: &Path) -> Result<(), String> {
    if !target.is_absolute() {
        return Err("目标目录必须是绝对路径".to_string());
    }
    let src_key = normalize_key(src);
    let target_key = normalize_key(target);
    if target_key.chars().count() <= 2 {
        return Err("目标目录不能是磁盘根目录".to_string());
    }
    if within(&target_key, &src_key) {
        return Err("目标目录不能放在当前配置目录内".to_string());
    }
    if within(&src_key, &target_key) {
        return Err("目标目录不能是当前配置目录的上级目录".to_string());
    }
    // 目标路径会进 Tauri 的图片授权模式，方括号在通配符里有含义：
    // 未闭合的让模式编译失败（应用重启后起不来），成对的让图片永远匹配不上
    if target.to_string_lossy().contains(['[', ']']) {
        return Err("目标目录名不能包含方括号 [ ]".to_string());
    }
    // 字面比较看不出别名：目标经目录联接、映射盘符、短路径落在配置目录内部时，
    // 迁移会把数据复制进旧目录，清理旧目录时连新数据一起删掉。两侧解析成真实路径再比一遍
    if let (Some(src_real), Some(target_real)) = (resolve_or_none(src), resolve_or_none(target)) {
        let src_key = normalize_key(&src_real);
        let target_key = normalize_key(&target_real);
        if within(&target_key, &src_key) {
            return Err("目标目录经链接指向当前配置目录内部，请换一个位置".to_string());
        }
        if within(&src_key, &target_key) {
            return Err("目标目录经链接指向当前配置目录的上级目录，请换一个位置".to_string());
        }
    }
    if target.exists() {
        if !target.is_dir() {
            return Err("目标路径已存在且不是目录".to_string());
        }
        let empty = std::fs::read_dir(target)
            .map_err(|error| format!("目标目录无法读取：{error}"))?
            .next()
            .is_none();
        if !empty {
            return Err("目标目录必须为空（避免与已有数据混在一起）".to_string());
        }
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationOutcome {
    /// 迁移后 `~/.omp` 指向的真实目录
    pub target: String,
    /// 旧副本没删干净时的残留路径（仅提示，不影响使用）
    pub backup_left: Option<String>,
    /// 没有随迁移搬动的链接（符号链接 / 目录联接；相对配置目录的路径）。
    /// robocopy `/XJ` 不复制它们，迁移后旧副本又会被清掉，必须告诉用户。
    pub skipped_links: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct MigrationMarker {
    source: String,
    target: String,
    backup: String,
    /// 迁移前内容所在目录：首次 = source 本身，已联接 = 旧目标目录
    fallback: String,
    /// 迁移前 source 是否已经是目录联接（决定中断时恢复成链接还是普通目录）
    linked: bool,
    /// 只有联接与内容校验都成功，启动自愈才可清理唯一旧副本。
    #[serde(default)]
    verified: bool,
}

fn marker_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(MARKER_FILE))
}

fn write_marker(app: &tauri::AppHandle, marker: &MigrationMarker) -> Result<(), String> {
    let path = marker_path(app).ok_or("无法定位配置迁移标记目录")?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("创建配置迁移标记目录失败：{error}"))?;
    }
    let text = serde_json::to_string(marker)
        .map_err(|error| format!("序列化配置迁移标记失败：{error}"))?;
    crate::file_storage::atomic_write(&path, text.as_bytes())
        .map_err(|error| format!("写入配置迁移标记失败：{error}"))
}

fn clear_marker(app: &tauri::AppHandle) {
    if let Some(path) = marker_path(app) {
        let _ = std::fs::remove_file(path);
    }
}

fn read_marker(app: &tauri::AppHandle) -> Option<MigrationMarker> {
    let path = marker_path(app)?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 按迁移前形态把 `src` 恢复出来：再迁移重建联接，首次迁移搬回备份。
fn restore_source(src: &Path, backup: &Path, fallback: &Path, linked: bool) -> Result<(), String> {
    if linked {
        link_dir(src, fallback).map_err(|error| format!("无法重建目录联接：{error}"))
    } else if backup.exists() {
        std::fs::rename(backup, src).map_err(|error| format!("无法把备份移回原路径：{error}"))
    } else {
        Ok(())
    }
}

/// 中断恢复的实际动作（不碰标记文件，便于单测）。
///
/// - `~/.omp` 是联接且指向新目标：迁移已生效，清掉旧内容（首次迁移是备份目录，
///   再迁移是旧目标目录），绝不能清 `fallback`——首次迁移时它就是 `~/.omp` 本身；
/// - `~/.omp` 是断开的联接（目标已不可达）：移除后按迁移前形态恢复；
/// - `~/.omp` 缺失但迁移前内容还在：同一套恢复；
/// - 其余（复制阶段中断）：源完好，无需动作。
fn recover_impl(marker: &MigrationMarker) -> Result<(), String> {
    let src = PathBuf::from(&marker.source);
    let target = PathBuf::from(&marker.target);
    let backup = PathBuf::from(&marker.backup);
    let fallback = PathBuf::from(&marker.fallback);
    let same = |a: &Path, b: &Path| normalize_key(a) == normalize_key(b);
    if is_reparse_link(&src) {
        match std::fs::canonicalize(&src) {
            // 标记里存的是用户输入的字面路径，目标本身可能是联接或映射盘符：先解析再比
            Ok(resolved)
                if same(
                    &resolved,
                    &std::fs::canonicalize(&target).unwrap_or_else(|_| target.clone()),
                ) =>
            {
                let stale = if marker.linked { &fallback } else { &backup };
                if marker.verified && stale.exists() && !same(stale, &src) && !same(stale, &target)
                {
                    let _ = std::fs::remove_dir_all(stale);
                }
            }
            // 联接指向别处：不是本次迁移留下的形态，不动
            Ok(_) => {}
            Err(_) => {
                // 断开：dir 与 file 各试一次，覆盖 Windows 联接与 Unix 符号链接
                std::fs::remove_dir(&src)
                    .or_else(|_| std::fs::remove_file(&src))
                    .map_err(|error| format!("无法移除失效的目录联接：{error}"))?;
                return restore_source(&src, &backup, &fallback, marker.linked);
            }
        }
        return Ok(());
    }
    if src.exists() {
        return Ok(());
    }
    // 首次迁移用改名备份恢复，再迁移用旧内容目录恢复（fallback 此时指向旧目标）
    restore_source(&src, &backup, &fallback, marker.linked)
}

/// 启动自愈：迁移被强杀/断电打断时把目录恢复成可用状态。
pub fn recover_interrupted_migration(app: &tauri::AppHandle) {
    let Some(marker) = read_marker(app) else {
        return;
    };
    if let Err(error) = recover_impl(&marker) {
        // 恢复不了就保留标记，下次启动再试
        log::error!("omp 配置目录迁移中断恢复失败：{error}");
        crate::telemetry::record_internal_error_here!(
            crate::telemetry::ErrorCode::Unclassified,
            crate::telemetry::ErrorScope::App,
            crate::telemetry::ErrorStage::Startup,
            Some("omp_config_recover"),
            Some("io"),
            Some(false)
        );
        return;
    }
    if !PathBuf::from(&marker.source).exists() {
        log::warn!("omp 配置目录迁移中断：已恢复 {}", marker.source);
    }
    clear_marker(app);
}

/// 复制目录（Windows 走 robocopy；其他平台递归复制）。
pub(crate) fn copy_tree(src: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        // /XJ 排除联接点：不跟随、也不复制链接本身（避免把外部目录搬进来）
        // `\\?\` 前缀路径 robocopy 不认，外部命令一律用去前缀后的展示路径
        let source = display_path(src);
        let destination = display_path(target);
        let output = {
            use std::os::windows::process::CommandExt;
            let mut command = std::process::Command::new("robocopy");
            command
                .arg(&source)
                .arg(&destination)
                .args([
                    "/E", "/R:1", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/XJ",
                ])
                .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            command
                .output()
                .map_err(|error| format!("无法启动 robocopy：{error}"))?
        };
        let code = output.status.code().unwrap_or(-1);
        // robocopy 0~7 都是成功（含「目标已有同名文件」等），8 起为失败
        if code < 0 || code >= 8 {
            // 输出是 GBK 编码，转成 UTF-8 只会得到乱码：只给退出码与可检查的方向
            return Err(format!(
            "复制失败（robocopy 退出码 {code}）：请检查目标磁盘空间、目录权限，以及是否有程序正在占用配置目录"
        ));
        }
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        fn walk(src: &Path, target: &Path) -> Result<(), String> {
            std::fs::create_dir_all(target).map_err(|error| error.to_string())?;
            for entry in std::fs::read_dir(src).map_err(|error| error.to_string())? {
                let entry = entry.map_err(|error| error.to_string())?;
                let path = entry.path();
                let dest = target.join(entry.file_name());
                let file_type = entry.file_type().map_err(|error| error.to_string())?;
                if file_type.is_symlink() {
                    let link = std::fs::read_link(&path).map_err(|error| error.to_string())?;
                    std::os::unix::fs::symlink(link, &dest).map_err(|error| error.to_string())?;
                } else if file_type.is_dir() {
                    walk(&path, &dest)?;
                } else {
                    std::fs::copy(&path, &dest).map_err(|error| error.to_string())?;
                }
            }
            Ok(())
        }
        walk(src, target)
    }
}

/// 建立目录联接。
fn link_dir(link: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let link = display_path(link);
        let target = display_path(target);
        let mut command = std::process::Command::new("cmd");
        // /C 只剥最外层引号；整条命令作为一个原始参数，避免 Rust 先转义内层路径引号。
        command.raw_arg(format!("/D /C mklink /J \"{link}\" \"{target}\""));
        let output = command
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .map_err(|error| format!("无法启动 mklink：{error}"))?;
        if !output.status.success() {
            return Err(format!(
                "创建目录联接失败（退出码 {}）",
                output.status.code().unwrap_or(-1)
            ));
        }
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(target, link)
            .map_err(|error| format!("创建符号链接失败：{error}"))
    }
}

/// 递归统计目录的逻辑字节数，顺带记下被跳过的链接（相对 `root` 的路径）。
///
/// 链接与复制口径一致：robocopy `/XJ` 同样不复制它们，迁移后旧副本又被清掉，
/// 这些链接就没了，必须回传给用户。返回 `(字节数, 链接相对路径)`。
fn scan_tree(root: &Path) -> (u64, Vec<String>) {
    fn walk(root: &Path, dir: &Path, bytes: &mut u64, links: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = path.symlink_metadata() else {
                continue;
            };
            if meta.file_type().is_symlink() {
                links.push(display_path(path.strip_prefix(root).unwrap_or(&path)));
                continue;
            }
            if meta.is_dir() {
                walk(root, &path, bytes, links);
            } else {
                *bytes += meta.len();
            }
        }
    }
    let mut bytes = 0;
    let mut links = Vec::new();
    walk(root, root, &mut bytes, &mut links);
    (bytes, links)
}

/// 目标磁盘可用空间（Windows）；取不到（非 Windows / 特殊卷）返回 None 时跳过预检。
#[cfg(windows)]
fn disk_free_space(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[repr(C)]
    struct LargeInteger {
        low: u32,
        high: u32,
    }
    extern "system" {
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            free_available: *mut LargeInteger,
            total: *mut LargeInteger,
            free_total: *mut LargeInteger,
        ) -> i32;
    }
    let directory: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut available = LargeInteger { low: 0, high: 0 };
    // SAFETY: `directory` 是带 NUL 结尾的宽字符串，两个输出指针分别为可写的
    // ULARGE_INTEGER 与空指针（该 API 允许 total 参数为 null）。
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            directory.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return None;
    }
    Some(((available.high as u64) << 32) | available.low as u64)
}

#[cfg(not(windows))]
fn disk_free_space(_path: &Path) -> Option<u64> {
    None
}

fn gigabytes(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0 * 1024.0)
}

/// 复制并上报进度：复制放后台线程，前台按固定间隔扫描目标大小。
///
/// robocopy 没有百分比输出（且输出随系统语言变化），靠「源总大小已知 + 目标
/// 已落地字节」算进度，跨平台且不受本地化影响。
fn copy_with_progress(
    src: &Path,
    target: &Path,
    total_bytes: u64,
    progress: &mut dyn FnMut(MigrationProgress),
) -> Result<(), String> {
    let source = src.to_path_buf();
    let destination = target.to_path_buf();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(copy_tree(&source, &destination));
    });
    loop {
        // 1.5s 一次：扫描目标本身要遍历全树，间隔太短会和复制的磁盘 IO 抢带宽
        match receiver.recv_timeout(std::time::Duration::from_millis(1500)) {
            Ok(result) => {
                progress(MigrationProgress {
                    phase: "copying",
                    copied_bytes: total_bytes,
                    total_bytes,
                });
                return result;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let copied = scan_tree(target).0.min(total_bytes);
                progress(MigrationProgress {
                    phase: "copying",
                    copied_bytes: copied,
                    total_bytes,
                });
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err("复制线程异常退出".to_string())
            }
        }
    }
}

/// 建好联接后的校验：能读目录，且迁移前内容里存在的 `agent/config.yml` 经联接同样可读。
fn verify_link(src: &Path, fallback: &Path) -> Result<(), String> {
    std::fs::read_dir(src).map_err(|error| format!("配置目录无法读取：{error}"))?;
    let probe = fallback.join("agent").join("config.yml");
    if probe.is_file() && !src.join("agent").join("config.yml").is_file() {
        return Err("配置目录联接校验失败：agent/config.yml 读不到".to_string());
    }
    Ok(())
}

/// 失败回滚：把 `~/.omp` 恢复成迁移前形态。
fn restore(src: &Path, fallback: &Path, linked: bool, backup: &Path) {
    if is_reparse_link(src) {
        let _ = std::fs::remove_dir(src);
    }
    if linked {
        // 再迁移：旧内容目录一直没动，重建联接即可
        let _ = link_dir(src, fallback);
    } else if backup.exists() && !src.exists() {
        let _ = std::fs::rename(backup, src);
    }
}

fn rollback_target(target: &Path) {
    // 本轮复制出来的残片：留着会让下次迁移因「目标必须为空」卡住
    let _ = std::fs::remove_dir_all(target);
}

/// 迁移主体（不碰标记文件，便于单测）：返回（没能删掉的旧内容路径，未搬动的链接）。
///
/// `linked` = 迁移前 source 是否已是联接；`fallback` = 迁移前内容所在目录
/// （首次迁移即 source 本身，再迁移是旧目标目录，供失败回滚与校验使用）。
fn migrate_tree(
    src: &Path,
    target: &Path,
    backup: &Path,
    linked: bool,
    fallback: &Path,
    progress: &mut dyn FnMut(MigrationProgress),
) -> Result<(Option<PathBuf>, Vec<String>), String> {
    let result = migrate_tree_steps(src, target, backup, linked, fallback, progress);
    if result.is_err() {
        // 本轮复制/建联失败：清掉目标残片（源已由 restore 恢复），下次重试不被「目标必须为空」卡住
        rollback_target(target);
    }
    result
}

fn migrate_tree_steps(
    src: &Path,
    target: &Path,
    backup: &Path,
    linked: bool,
    fallback: &Path,
    progress: &mut dyn FnMut(MigrationProgress),
) -> Result<(Option<PathBuf>, Vec<String>), String> {
    // 目标目录自动新建：原生目录框只能选已存在目录，手输/远程下发的路径可能不存在
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("无法创建目标目录的上级目录：{error}"))?;
    }
    std::fs::create_dir_all(target).map_err(|error| format!("无法创建目标目录：{error}"))?;

    // 统计 + 空间预检：空间不够就别白跑一遍复制再回滚
    progress(MigrationProgress {
        phase: "scanning",
        copied_bytes: 0,
        total_bytes: 0,
    });
    let (total_bytes, mut skipped_links) = scan_tree(fallback);
    // Windows 的 robocopy `/XJ` 不复制链接；Unix 分支原样复制，没有未搬动的链接
    if !cfg!(windows) {
        skipped_links.clear();
    }
    progress(MigrationProgress {
        phase: "scanning",
        copied_bytes: 0,
        total_bytes,
    });
    if let Some(free) = disk_free_space(target) {
        if free < total_bytes {
            return Err(format!(
                "目标磁盘可用空间不足：需要 {:.1} GB，可用 {:.1} GB",
                gigabytes(total_bytes),
                gigabytes(free)
            ));
        }
    }

    copy_with_progress(fallback, target, total_bytes, progress)?;
    // 复制完整性校验：字节数对不上就不切换（宁可不迁，也不能给出半份配置）
    let copied = scan_tree(target).0;
    if copied < total_bytes {
        return Err(format!(
            "复制校验失败：目标 {copied} 字节，源 {total_bytes} 字节"
        ));
    }

    // 切换：源目录全程保留（首次=改名到同盘备份，再迁移=保留旧目标），任一步失败可回滚
    progress(MigrationProgress {
        phase: "linking",
        copied_bytes: total_bytes,
        total_bytes,
    });
    if linked {
        // 删联接本身（不动旧内容），随后建立指向新目标的联接
        if let Err(error) = std::fs::remove_dir(src) {
            return Err(format!(
                "无法移除旧的目录联接（可能有程序正在使用）：{error}"
            ));
        }
    } else {
        if backup.exists() {
            std::fs::remove_dir_all(backup)
                .map_err(|error| format!("清理上次迁移的残留备份失败：{error}"))?;
        }
        if let Err(error) = std::fs::rename(src, backup) {
            return Err(format!(
                "无法移动原配置目录（可能有 omp 进程正在运行，先关闭所有会话再试）：{error}"
            ));
        }
    }
    if let Err(error) = link_dir(src, target) {
        restore(src, fallback, linked, backup);
        return Err(error);
    }
    progress(MigrationProgress {
        phase: "verifying",
        copied_bytes: total_bytes,
        total_bytes,
    });
    if let Err(error) = verify_link(src, fallback) {
        restore(src, fallback, linked, backup);
        return Err(error);
    }
    let stale = if linked { fallback } else { backup };
    if normalize_key(stale) == normalize_key(target) {
        return Ok((None, skipped_links));
    }
    progress(MigrationProgress {
        phase: "cleaning",
        copied_bytes: total_bytes,
        total_bytes,
    });
    // 旧内容/备份删不掉不影响使用（数据已在新目标），只提示残留
    Ok((
        std::fs::remove_dir_all(stale)
            .is_err()
            .then(|| stale.to_path_buf()),
        skipped_links,
    ))
}

fn migrate_impl(app: &tauri::AppHandle, target: &str) -> Result<MigrationOutcome, String> {
    let src = omp_root()?;
    if !src.is_dir() && !is_reparse_link(&src) {
        return Err("本机还没有 omp 配置目录，无需迁移".to_string());
    }
    let target = PathBuf::from(target.trim());
    validate_target(&src, &target)?;
    // 已联接：内容在旧目标目录里，新目标不能与旧内容目录互相包含
    let linked = is_reparse_link(&src);
    let fallback = if linked {
        std::fs::canonicalize(&src)
            .map_err(|error| format!("无法解析当前目录联接的目标：{error}"))?
    } else {
        src.clone()
    };
    if linked {
        validate_target(&fallback, &target)?;
    }
    let backup = backup_path(&src);
    let mut marker = MigrationMarker {
        source: display_path(&src),
        target: display_path(&target),
        backup: display_path(&backup),
        fallback: display_path(&fallback),
        linked,
        verified: false,
    };
    write_marker(app, &marker)?;
    let (leftover, skipped_links) = {
        use tauri::Emitter;
        let mut progress = |event: MigrationProgress| {
            let _ = app.emit(PROGRESS_EVENT, event);
        };
        match migrate_tree(&src, &target, &backup, linked, &fallback, &mut progress) {
            Ok((leftover, skipped_links)) => (leftover, skipped_links),
            Err(error) => {
                // 源目录没有恢复成可用状态（缺失，或联接断开）：保留标记，
                // 下次启动由自愈把可用目录接回去
                let usable = if is_reparse_link(&src) {
                    std::fs::canonicalize(&src).is_ok()
                } else {
                    src.is_dir()
                };
                if !usable {
                    return Err(error);
                }
                // 复制阶段失败：源目录仍可用，标记清掉避免下次误判
                clear_marker(app);
                return Err(error);
            }
        }
    };
    marker.verified = true;
    if let Err(error) = write_marker(app, &marker) {
        log::warn!("配置目录已迁移，但更新恢复标记失败：{error}");
    }
    // 图片 blob 的授权模式只在应用启动时登记一次：迁移后请求路径解析到新位置，
    // 不补一条的话，会话里的图片在重启前全部会被拒
    if let Err(error) = tauri::Manager::asset_protocol_scope(app)
        .allow_directory(src.join("agent").join("blobs"), true)
    {
        log::warn!("迁移后追加图片目录授权失败（重启后恢复）：{error}");
    }
    Ok(MigrationOutcome {
        target: display_path(&target),
        backup_left: leftover.map(|path| display_path(&path)),
        skipped_links,
    })
}

/// 并发迁移守卫：两个迁移同时跑会互相删对方的目录。
static MIGRATION_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct MigrationGuard;

impl Drop for MigrationGuard {
    fn drop(&mut self) {
        MIGRATION_RUNNING.store(false, std::sync::atomic::Ordering::Release);
    }
}

/// 把 `~/.omp` 迁移到指定目录并建立目录联接。
///
/// 阻塞式长任务（8 GB 级数据分钟级）：async + spawn_blocking，避免冻结主线程。
/// 执行期间不要跑 omp 会话；失败时源目录保持原样。
#[tauri::command]
pub async fn migrate_omp_config_dir(
    app: tauri::AppHandle,
    target: String,
) -> Result<MigrationOutcome, String> {
    if MIGRATION_RUNNING.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return Err("已有迁移任务正在进行".to_string());
    }
    // guard 放进阻塞任务：即使调用方的 future 被丢弃，后台迁移仍持有锁直到真正结束
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = MigrationGuard;
        migrate_impl(&app, &target)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omp-cfg-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn target_inside_source_is_rejected() {
        let base = temp_dir("inside");
        let src = base.join(".omp");
        std::fs::create_dir_all(&src).unwrap();
        let error = validate_target(&src, &src.join("moved")).unwrap_err();
        assert!(error.contains("配置目录内"), "{error}");
        std::fs::remove_dir_all(base).ok();
    }

    #[test]
    fn target_parent_of_source_is_rejected() {
        let base = temp_dir("parent");
        let src = base.join(".omp");
        std::fs::create_dir_all(&src).unwrap();
        let error = validate_target(&src, &base).unwrap_err();
        assert!(error.contains("上级"), "{error}");
        std::fs::remove_dir_all(base).ok();
    }

    #[test]
    fn relative_target_is_rejected() {
        let base = temp_dir("relative");
        let src = base.join(".omp");
        std::fs::create_dir_all(&src).unwrap();
        let error = validate_target(&src, Path::new("moved")).unwrap_err();
        assert!(error.contains("绝对路径"), "{error}");
        std::fs::remove_dir_all(base).ok();
    }

    #[test]
    fn non_empty_target_is_rejected() {
        let base = temp_dir("nonempty");
        let src = base.join(".omp");
        let target = base.join("moved");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("keep.txt"), "x").unwrap();
        let error = validate_target(&src, &target).unwrap_err();
        assert!(error.contains("必须为空"), "{error}");
        std::fs::remove_dir_all(base).ok();
    }

    #[test]
    fn sibling_empty_target_is_accepted() {
        let base = temp_dir("ok");
        let src = base.join(".omp");
        let target = base.join("moved");
        std::fs::create_dir_all(&src).unwrap();
        assert!(validate_target(&src, &target).is_ok());
        std::fs::remove_dir_all(base).ok();
    }

    #[cfg(windows)]
    #[test]
    fn migration_round_trips() {
        let base = temp_dir("migrate");
        let src = base.join(".omp");
        // 目标不存在：验证自动新建（含新的一级目录）
        let target = base.join("new-store").join("store");
        let backup = backup_path(&src);
        std::fs::create_dir_all(src.join("agent")).unwrap();
        std::fs::write(src.join("agent").join("config.yml"), "model: test\n").unwrap();
        assert!(!is_reparse_link(&src));

        let mut phases = Vec::new();
        let (left, skipped) = migrate_tree(&src, &target, &backup, false, &src, &mut |event| {
            phases.push(event.phase);
        })
        .expect("迁移应成功");
        assert!(left.is_none(), "备份应删干净");
        assert!(skipped.is_empty(), "源目录没有链接，不应报未搬动");
        assert!(target.is_dir(), "目标目录应被自动创建");
        assert!(phases.contains(&"scanning"), "应上报统计阶段");
        assert!(phases.contains(&"copying"), "应上报复制阶段");
        assert!(phases.contains(&"linking"), "应上报建联阶段");
        assert!(phases.contains(&"cleaning"), "应上报清理阶段");
        assert!(is_reparse_link(&src), "原路径应变成目录联接");
        assert_eq!(
            std::fs::read_to_string(src.join("agent").join("config.yml")).unwrap(),
            "model: test\n",
            "经联接应读到目标目录内容"
        );
        let status = summarize_status(&src);
        assert!(status.is_linked);
        assert!(status.target.is_some());

        // 先删链接本身，再删目标（remove_dir_all 会跟随联接删到目标）
        std::fs::remove_dir(&src).unwrap();
        std::fs::remove_dir_all(&target).ok();
        std::fs::remove_dir_all(base).ok();
    }

    #[cfg(windows)]
    #[test]
    fn relocating_an_already_linked_dir_switches_target() {
        let base = temp_dir("relink");
        let src = base.join(".omp");
        let first = base.join("store-1");
        let second = base.join("store-2");
        let backup = backup_path(&src);
        std::fs::create_dir_all(src.join("agent")).unwrap();
        std::fs::write(src.join("agent").join("config.yml"), "model: first\n").unwrap();

        migrate_tree(&src, &first, &backup, false, &src, &mut |_| {}).expect("首次迁移应成功");
        let previous = std::fs::canonicalize(&src).unwrap();
        let (left, _) = migrate_tree(&src, &second, &backup, true, &previous, &mut |_| {})
            .expect("再迁移应成功");
        assert!(left.is_none(), "旧目标应删干净");
        assert!(is_reparse_link(&src));
        assert!(!first.exists(), "旧目标目录应被删除");
        assert_eq!(
            std::fs::read_to_string(src.join("agent").join("config.yml")).unwrap(),
            "model: first\n",
            "经新联接应读到迁移前内容"
        );

        std::fs::remove_dir(&src).unwrap();
        std::fs::remove_dir_all(&second).ok();
        std::fs::remove_dir_all(base).ok();
    }

    fn marker_for(
        src: &Path,
        target: &Path,
        backup: &Path,
        fallback: &Path,
        linked: bool,
    ) -> MigrationMarker {
        MigrationMarker {
            source: display_path(src),
            target: display_path(target),
            backup: display_path(backup),
            fallback: display_path(fallback),
            linked,
            verified: true,
        }
    }

    /// canonicalize 在 Windows 返回 verbatim 路径：校验必须能识别「目标在新目标目录内」，
    /// 否则再迁移会把旧目标复制进它自己的子目录。
    #[cfg(windows)]
    #[test]
    fn target_inside_verbatim_source_is_rejected() {
        let base = temp_dir("verbatim");
        let store = base.join("store");
        std::fs::create_dir_all(store.join("agent")).unwrap();
        let verbatim = std::fs::canonicalize(&store).unwrap();
        assert!(
            verbatim.to_string_lossy().starts_with(r"\\?\"),
            "canonicalize 应带 verbatim 前缀"
        );
        let error = validate_target(&verbatim, &store.join("nested")).unwrap_err();
        assert!(error.contains("配置目录内"), "{error}");
        std::fs::remove_dir_all(base).ok();
    }

    #[test]
    fn unverified_migration_never_deletes_the_only_old_copy() {
        let base = temp_dir("recover-unverified");
        let src = base.join(".omp");
        let target = base.join("store");
        let backup = backup_path(&src);
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("partial.txt"), "partial").unwrap();
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("original.txt"), "original").unwrap();
        link_dir(&src, &target).unwrap();
        let mut marker = marker_for(&src, &target, &backup, &src, false);
        marker.verified = false;
        recover_impl(&marker).unwrap();
        assert!(
            backup.join("original.txt").is_file(),
            "未完成校验时必须保留唯一旧副本"
        );
        fs::remove_dir(&src).unwrap();
        fs::remove_dir_all(&target).ok();
        fs::remove_dir_all(&backup).ok();
        fs::remove_dir_all(base).ok();
    }

    #[cfg(windows)]
    #[test]
    fn recovery_restores_backup_when_source_is_missing() {
        let base = temp_dir("recover");
        let src = base.join(".omp");
        let backup = backup_path(&src);
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("marker.txt"), "x").unwrap();
        let marker = marker_for(&src, &base.join("store"), &backup, &src, false);
        recover_impl(&marker).unwrap();
        assert!(src.join("marker.txt").is_file());
        assert!(!backup.exists());
        std::fs::remove_dir_all(base).ok();
    }

    /// 首次迁移在建联后中断：`~/.omp` 已是可用联接，只能清备份，不能把联接删掉。
    #[cfg(windows)]
    #[test]
    fn recovery_keeps_link_when_first_migration_linked_already() {
        let base = temp_dir("recover-linked");
        let src = base.join(".omp");
        let target = base.join("store");
        let backup = backup_path(&src);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("data.txt"), "x").unwrap();
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("old.txt"), "x").unwrap();
        link_dir(&src, &target).unwrap();

        // 首次迁移的 fallback 就是 src 本身
        let marker = marker_for(&src, &target, &backup, &src, false);
        recover_impl(&marker).unwrap();
        assert!(is_reparse_link(&src), "联接必须保留");
        assert!(src.join("data.txt").is_file(), "联接应仍能读到目标内容");
        assert!(!backup.exists(), "备份应被清掉");

        std::fs::remove_dir(&src).unwrap();
        std::fs::remove_dir_all(&target).ok();
        std::fs::remove_dir_all(base).ok();
    }

    /// 再迁移中断：旧目标目录是待清理对象，联接必须保留。
    #[cfg(windows)]
    #[test]
    fn recovery_cleans_previous_target_when_relink_interrupted() {
        let base = temp_dir("recover-relink");
        let src = base.join(".omp");
        let old_target = base.join("store-old");
        let new_target = base.join("store-new");
        let backup = backup_path(&src);
        std::fs::create_dir_all(&old_target).unwrap();
        std::fs::write(old_target.join("old.txt"), "x").unwrap();
        std::fs::create_dir_all(&new_target).unwrap();
        std::fs::write(new_target.join("new.txt"), "x").unwrap();
        link_dir(&src, &new_target).unwrap();

        let marker = marker_for(&src, &new_target, &backup, &old_target, true);
        recover_impl(&marker).unwrap();
        assert!(is_reparse_link(&src));
        assert!(!old_target.exists(), "旧目标应在中断恢复时清掉");
        assert!(src.join("new.txt").is_file());

        std::fs::remove_dir(&src).unwrap();
        std::fs::remove_dir_all(&new_target).ok();
        std::fs::remove_dir_all(base).ok();
    }

    /// 目标目录被删掉形成的断联接：移除后按迁移前形态恢复。
    #[cfg(windows)]
    #[test]
    fn recovery_rebuilds_from_backup_when_link_is_broken() {
        let base = temp_dir("recover-broken");
        let src = base.join(".omp");
        let target = base.join("store");
        let backup = backup_path(&src);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("marker.txt"), "x").unwrap();
        link_dir(&src, &target).unwrap();
        std::fs::remove_dir_all(&target).unwrap();
        assert!(std::fs::canonicalize(&src).is_err(), "目标删除后联接应断开");

        let marker = marker_for(&src, &target, &backup, &src, false);
        recover_impl(&marker).unwrap();
        assert!(!is_reparse_link(&src));
        assert!(src.join("marker.txt").is_file(), "应从备份恢复出普通目录");
        assert!(!backup.exists());
        std::fs::remove_dir_all(base).ok();
    }

    #[test]
    fn reparse_check_does_not_follow_plain_directories() {
        let base = temp_dir("plain");
        assert!(!is_reparse_link(&base));
        std::fs::remove_dir_all(base).ok();
    }

    #[cfg(windows)]
    #[test]
    fn junction_paths_with_spaces_and_percent_are_literal() {
        let base = temp_dir("literal-path");
        let src = base.join(".omp % literal");
        let target = base.join("store % literal");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("marker.txt"), "x").unwrap();
        let backup = backup_path(&src);
        fs::rename(&src, &backup).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("marker.txt"), "x").unwrap();
        link_dir(&src, &target).unwrap();
        assert_eq!(fs::read_to_string(src.join("marker.txt")).unwrap(), "x");
        fs::remove_dir(&src).unwrap();
        fs::rename(&backup, &src).unwrap();
        fs::remove_dir_all(&target).ok();
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn target_with_brackets_is_rejected() {
        let base = temp_dir("brackets");
        let src = base.join(".omp");
        std::fs::create_dir_all(&src).unwrap();
        let error = validate_target(&src, &base.join("[store]")).unwrap_err();
        assert!(error.contains("方括号"), "{error}");
        std::fs::remove_dir_all(base).ok();
    }

    /// 目标是目录联接、指向配置目录内部：字面看不出来，解析后必须拒绝，
    /// 否则再迁移会把旧目录连同新数据一起删掉。
    #[cfg(windows)]
    #[test]
    fn target_junction_pointing_inside_source_is_rejected() {
        let base = temp_dir("junction-inside");
        let src = base.join(".omp");
        std::fs::create_dir_all(src.join("nest")).unwrap();
        let alias = base.join("alias");
        link_dir(&alias, &src.join("nest")).unwrap();
        let error = validate_target(&src, &alias).unwrap_err();
        assert!(error.contains("经链接"), "{error}");
        std::fs::remove_dir(&alias).unwrap();
        std::fs::remove_dir_all(base).ok();
    }

    /// 目标本身是目录联接：中断恢复不能把「联接指向它」误判成指向别处，否则备份永久残留。
    #[cfg(windows)]
    #[test]
    fn recovery_cleans_backup_when_target_is_a_junction() {
        let base = temp_dir("recover-alias");
        let src = base.join(".omp");
        let real = base.join("real-store");
        let alias = base.join("alias");
        let backup = backup_path(&src);
        std::fs::create_dir_all(&real).unwrap();
        std::fs::write(real.join("data.txt"), "x").unwrap();
        link_dir(&alias, &real).unwrap();
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("old.txt"), "x").unwrap();
        link_dir(&src, &alias).unwrap();

        let marker = marker_for(&src, &alias, &backup, &src, false);
        recover_impl(&marker).unwrap();
        assert!(is_reparse_link(&src));
        assert!(src.join("data.txt").is_file());
        assert!(!backup.exists(), "备份应被清掉");

        std::fs::remove_dir(&src).unwrap();
        std::fs::remove_dir(&alias).unwrap();
        std::fs::remove_dir_all(&real).ok();
        std::fs::remove_dir_all(base).ok();
    }

    /// 源目录里有目录联接：robocopy `/XJ` 不会搬它，必须回传清单而不是悄悄丢掉。
    #[cfg(windows)]
    #[test]
    fn migration_reports_links_it_did_not_move() {
        let base = temp_dir("skipped-links");
        let src = base.join(".omp");
        let outside = base.join("elsewhere");
        let target = base.join("store");
        let backup = backup_path(&src);
        std::fs::create_dir_all(src.join("agent")).unwrap();
        std::fs::write(src.join("agent").join("config.yml"), "model: test\n").unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        link_dir(&src.join("agent").join("blobs"), &outside).unwrap();

        let (left, skipped) =
            migrate_tree(&src, &target, &backup, false, &src, &mut |_| {}).expect("迁移应成功");
        assert!(left.is_none());
        assert_eq!(
            skipped,
            vec![Path::new("agent")
                .join("blobs")
                .to_string_lossy()
                .to_string()]
        );
        assert!(
            !target.join("agent").join("blobs").exists(),
            "链接不应被复制"
        );
        assert!(outside.is_dir(), "链接指向的内容必须原样保留");
        assert!(
            !src.join("agent").join("blobs").exists(),
            "迁移后该链接不复存在"
        );

        std::fs::remove_dir(&src).unwrap();
        std::fs::remove_dir_all(&target).ok();
        std::fs::remove_dir_all(&outside).ok();
        std::fs::remove_dir_all(base).ok();
    }
}
