//! 本地配置/状态文件的安全落盘辅助。
//!
//! 统一保证：临时文件与目标同目录、`create_new` 避免并发覆盖、写完 `sync_all`，
//! 最后再原子替换目标。Windows 不能用 `std::fs::rename` 覆盖已有文件，因此
//! 通过 `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` 替换。

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// omp 配置的稳定选择：已有 `config.yml` 优先，其次 `config.yaml`；
/// 两者都不存在时默认创建 `config.yml`。
pub(crate) fn config_path_in(dir: &Path) -> PathBuf {
    let yml = dir.join("config.yml");
    if yml.is_file() {
        return yml;
    }
    let yaml = dir.join("config.yaml");
    if yaml.is_file() {
        return yaml;
    }
    yml
}

pub(crate) fn existing_config_path_in(dir: &Path) -> Option<PathBuf> {
    let path = config_path_in(dir);
    path.is_file().then_some(path)
}

/// 读取文件内容的版本指纹（SHA-256 十六进制前 16 位），用于乐观并发检测。
///
/// 配置这类「多个写入方、整份覆盖」的文件，只靠 mtime + size 不够：
/// 同秒内改回原值、或两个进程先后写出会得到同样的元数据。内容摘要能唯一
/// 判定「磁盘内容是否仍是我打开时看到的那份」。文件不存在时返回空串，
/// 调用方按「无基线」处理（首次创建，不做冲突判定）。
pub(crate) fn content_revision(path: &Path) -> String {
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    digest_of(&bytes)
}

/// 与 `content_revision` 同算法的内存版本：调用方已经读完字节时复用，
/// 避免「读内容」与「读指纹」两次 IO 之间文件被改，导致返回的 content 与
/// revision 描述的不是同一份数据（随后的保存会莫名冲突）。
pub(crate) fn digest_of(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn create_temp_file(dir: &Path, target_name: &str) -> Result<(PathBuf, File), String> {
    let pid = std::process::id();
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    for _ in 0..32 {
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!(".{target_name}.{pid}.{nonce}.{counter}.tmp"));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("创建临时文件失败：{err}")),
        }
    }
    Err("无法分配唯一临时文件".to_string())
}

/// 同目录临时文件 + fsync + 原子替换；失败时尽力清理临时文件。
///
/// Windows 上目标被其他进程持有（杀毒实时扫描、用户拿编辑器打开）时
/// `MoveFileExW` 返回 `ERROR_ACCESS_DENIED`（os error 5）。这类占用通常几十毫秒
/// 内就放开，直接失败会把一次本可成功的档位切换 / 配置保存判成错误
/// （实测审批档位热切偶发「替换目标文件失败：拒绝访问」）。这里短重试几次，
/// 只认 AccessDenied——其他错误（磁盘满、路径非法）重试没有意义。
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    const REPLACE_RETRIES: u32 = 3;
    const REPLACE_BACKOFF_MS: u64 = 50;

    let dir = path.parent().ok_or("目标路径缺少父目录")?;
    let target_name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let (temp_path, mut temp_file) = create_temp_file(dir, &target_name)?;

    let write_result = temp_file
        .write_all(bytes)
        .and_then(|_| temp_file.sync_all());
    drop(temp_file);
    if let Err(err) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("写入临时文件失败：{err}"));
    }

    for attempt in 0..=REPLACE_RETRIES {
        match replace_file(&temp_path, path) {
            Ok(()) => return Ok(()),
            // 目标被占用：等一会再试（临时文件已写好，重试零成本）。
            // Windows 上占用有两种错误码：ERROR_ACCESS_DENIED(5) 映射 PermissionDenied，
            // ERROR_SHARING_VIOLATION(32) 落在 Uncategorized（raw_os_error = Some(32)）。
            Err(err) if is_transient_replace_error(&err) && attempt < REPLACE_RETRIES => {
                std::thread::sleep(std::time::Duration::from_millis(REPLACE_BACKOFF_MS));
            }
            Err(err) => {
                let _ = fs::remove_file(&temp_path);
                return Err(format!("替换目标文件失败：{err}"));
            }
        }
    }
    unreachable!("最后一次 attempt 必然落进 Err 分支返回")
}

/// 原子替换的**瞬时占用**判定：目标被其他进程持有（杀毒实时扫描、编辑器打开）。
/// 只在这两种错误码上重试；磁盘满 / 路径非法重试没有意义。
fn is_transient_replace_error(err: &std::io::Error) -> bool {
    if err.kind() == ErrorKind::PermissionDenied {
        return true;
    }
    matches!(err.raw_os_error(), Some(5) | Some(32))
}

/// 写**含凭据**的配置文件：在 `atomic_write` 之上收紧文件权限。
///
/// 临时文件用 `OpenOptions` 默认权限创建（umask 决定，Unix 上通常 0644），
/// 于是 `network-proxy.json`（代理密码）与 `quota-sources.json`（供应商 Key）
/// 在多用户 Unix 机器上对同机其他用户可读。Windows 上不做处理：
/// ACL 由用户目录继承，改权限要走 winapi 且本产品只发 Windows 包。
///
/// **权限收紧失败不让写入失败**：文件已经正确落盘，拿不到更严的权限是
/// 环境限制（如挂载在忽略 chmod 的文件系统上），此时报错反而让用户丢配置。
pub(crate) fn atomic_write_credential(path: &Path, bytes: &[u8]) -> Result<(), String> {
    atomic_write(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
            log::warn!(
                "凭据文件权限收紧失败（内容已正确落盘）：{}：{error}",
                path.display()
            );
        }
    }
    Ok(())
}

/// 覆盖写入前把现有内容备份为日期戳文件，保留最近 `keep` 份。
///
/// 用于「整份覆盖写、且没有版本历史」的配置（config.yml）：一次手滑写坏内容后
/// 只能靠记忆恢复太脆弱。备份名沿用 `models.yml.bak-2026-10-12` 的日期戳风格，
/// 恢复方式就是把 `.bak-<日期>` 改名回原名，无需专用工具。
///
/// 同一天多次保存会落到同一个文件名——这是刻意的：那一天里最后一次保存前的
/// 内容才是「上一个版本」，中间态没有保留价值。
///
/// **备份失败不让写入失败**：主写入失败可以重试，但若因为备份失败（如磁盘满、
/// 权限不足）就把正常保存一并拦下，用户反而改不动配置了。这里只记日志。
pub(crate) fn backup_before_write(path: &Path, keep: usize) {
    let Ok(bytes) = fs::read(path) else {
        return; // 文件还不存在，没有可备份的内容
    };
    let Some(dir) = path.parent() else {
        return;
    };
    let Some(name) = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
    else {
        return;
    };

    let stamp = timestamp_suffix();
    let backup_path = dir.join(format!("{name}.bak-{stamp}"));
    if let Err(error) = fs::write(&backup_path, &bytes) {
        log::warn!(
            "配置备份失败（继续写入）：{}：{error}",
            backup_path.display()
        );
        return;
    }
    prune_old_backups(dir, &name, keep);
}

/// 本地日期戳 `%Y-%m-%d`，与 models.yml.bak 的命名一致。
/// 取本地时区而非 UTC：备份是给人看的，跨时区同步机器时「哪一天」以用户日历为准。
fn timestamp_suffix() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// 清理超出保留份数的旧备份。**清理失败只记日志**：备份已落盘，多留几份只是占点空间。
fn prune_old_backups(dir: &Path, name: &str, keep: usize) {
    let prefix = format!("{name}.bak-");
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    // 文件名含日期戳，字典序即时间序；同名只可能有一份，故排序稳定。
    let mut backups: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().starts_with(&prefix))
                .unwrap_or(false)
        })
        .collect();
    if backups.len() <= keep {
        return;
    }
    backups.sort();
    for stale in backups.drain(..backups.len() - keep) {
        if let Err(error) = fs::remove_file(&stale) {
            log::warn!("旧备份清理失败（可忽略）：{}：{error}", stale.display());
        }
    }
}

/* ------------------------------------------------------------------ *
 * 秒级快照：给「优化上下文提示词」这类需要逐次回滚的操作用
 *
 * 与 `backup_before_write` 的区别只在命名粒度：那个是按天、同一天互相覆盖，
 * 用作「上一个版本」；这里一次操作一份，能在备份列表里逐条挑着回滚。
 * 不改 `timestamp_suffix`，避免动到 config.yml 既有文案与保留策略。
 * ------------------------------------------------------------------ */

/// 备份文件名里可解析的时间戳部分：`YYYY-MM-DD_HHmmss`
const SNAPSHOT_STAMP_FORMAT: &str = "%Y-%m-%d_%H%M%S";

/// 备份保留份数上限（一次优化可能连写几次，20 份约覆盖一周高频操作）
pub(crate) const SNAPSHOT_KEEP: usize = 20;

/// 一份可回滚的备份
#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotEntry {
    /// 备份文件名（回滚时原样传回）
    pub name: String,
    /// 毫秒时间戳（从文件名解析；解析不出来为 0）
    pub created_at: i64,
    /// 字节数，便于 UI 显示规模
    pub bytes: u64,
}

fn snapshot_prefix(name: &str) -> String {
    format!("{name}.bak-")
}

fn snapshot_stamp_to_ms(stamp: &str) -> i64 {
    // 同秒去重会加 `-2`、`-3` 后缀：解析前剥掉，否则这些快照会被当成
    // 「不是秒级格式」而整个从列表里消失
    let core = stamp.split('-').take(3).collect::<Vec<_>>().join("-");
    chrono::NaiveDateTime::parse_from_str(&core, SNAPSHOT_STAMP_FORMAT)
        .ok()
        .and_then(|value| value.and_local_timezone(chrono::Local).single())
        .map(|value| value.timestamp_millis())
        .unwrap_or(0)
}

/// 复制当前内容为一份秒级快照，返回备份文件名。
///
/// 同一秒内连续调用（回滚会先备份再写入）会撞名：撞了就加 `-2`、`-3` 后缀，
/// 而不是互相覆盖——覆盖会让「回滚前留的那份」把用户刚要离开的版本抹掉。
pub(crate) fn snapshot_of(path: &Path, keep: usize) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|err| format!("读取待备份文件失败：{err}"))?;
    let dir = path.parent().ok_or("备份失败：路径没有父目录")?;
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .ok_or("备份失败：路径没有文件名")?;
    let stamp = chrono::Local::now()
        .format(SNAPSHOT_STAMP_FORMAT)
        .to_string();
    let base = format!("{}{stamp}", snapshot_prefix(&name));
    let mut backup_name = base.clone();
    let mut attempt = 2;
    while dir.join(&backup_name).exists() {
        if attempt > 99 {
            return Err("同一秒内的备份过多，请稍后重试".to_string());
        }
        backup_name = format!("{base}-{attempt}");
        attempt += 1;
    }
    let backup_path = dir.join(&backup_name);
    fs::write(&backup_path, &bytes).map_err(|err| format!("写入备份失败：{err}"))?;
    prune_snapshots(path, keep)?;
    Ok(backup_name)
}

/// 列出某个文件的全部快照，按时间倒序（最新在前）
pub(crate) fn list_snapshots(path: &Path) -> Vec<SnapshotEntry> {
    let Some(dir) = path.parent() else {
        return Vec::new();
    };
    let Some(name) = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
    else {
        return Vec::new();
    };
    let prefix = snapshot_prefix(&name);
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<SnapshotEntry> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let file_name = entry.file_name().to_string_lossy().to_string();
            let stamp = file_name.strip_prefix(&prefix)?.to_string();
            // 只认秒级格式：按天命名的历史备份留给 `backup_before_write`，
            // 混进列表会让用户误以为能逐次回滚
            let created_at = snapshot_stamp_to_ms(&stamp);
            if created_at == 0 {
                return None;
            }
            Some(SnapshotEntry {
                name: file_name,
                created_at,
                bytes: entry.metadata().ok().map(|meta| meta.len()).unwrap_or(0),
            })
        })
        .collect();
    // 同秒撞名的快照 created_at 相同：加文件名次键保证「保留哪份」是确定的——
    // 倒序里让 `-2` 后缀（同秒内更晚写入）排前，淘汰先创建的那份
    out.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.name.cmp(&a.name)));
    out
}

/// 读一份快照的内容（UI 预览用）
pub(crate) fn read_snapshot(path: &Path, backup_name: &str) -> Result<String, String> {
    let dir = path.parent().ok_or("路径没有父目录")?;
    let target = dir.join(safe_backup_name(backup_name)?);
    let bytes = fs::read(&target).map_err(|err| format!("读取备份失败：{err}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// 回滚到某份快照：先把当前内容再存一份快照，避免「回滚回滚」丢东西。
pub(crate) fn restore_snapshot(
    path: &Path,
    backup_name: &str,
    keep: usize,
) -> Result<String, String> {
    let dir = path.parent().ok_or("路径没有父目录")?;
    let name = safe_backup_name(backup_name)?;
    let target = dir.join(&name);
    if !target.is_file() {
        return Err(format!("备份不存在：{name}"));
    }
    let bytes = fs::read(&target).map_err(|err| format!("读取备份失败：{err}"))?;
    // 回滚前也留一份：用户随时能反悔到回滚前
    if path.is_file() {
        snapshot_of(path, keep)?;
    }
    atomic_write(path, &bytes)?;
    Ok(name)
}

/// 清理到只保留最近 `keep` 份，返回删除数量
pub(crate) fn prune_snapshots(path: &Path, keep: usize) -> Result<usize, String> {
    let snapshots = list_snapshots(path);
    if snapshots.len() <= keep {
        return Ok(0);
    }
    let dir = path.parent().ok_or("路径没有父目录")?;
    let mut removed = 0usize;
    for entry in snapshots.into_iter().skip(keep) {
        if fs::remove_file(dir.join(&entry.name)).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// 备份名只能是不含路径分隔符的纯文件名：参数来自前端，`..` 会逃出目录。
fn safe_backup_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name.contains(".bak-")
    {
        return Err(format!("非法的备份文件名：{raw}"));
    }
    Ok(name.to_string())
}

#[cfg(windows)]
fn replace_file(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            existing_file_name: *const u16,
            new_file_name: *const u16,
            flags: u32,
        ) -> i32;
    }

    let wide = |path: &Path| {
        let mut value: Vec<u16> = path.as_os_str().encode_wide().collect();
        value.push(0);
        value
    };
    let source = wide(source);
    let target = wide(target);
    let ok = unsafe {
        MoveFileExW(
            source.as_ptr(),
            target.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_file(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::rename(source, target)?;
    // Unix 上同步目录项，确保 rename 本身也能跨崩溃持久化。
    File::open(target.parent().unwrap_or_else(|| Path::new(".")))?.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("系统时间应有效")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-file-storage-{name}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("应能创建测试目录");
        dir
    }

    #[test]
    fn config_selection_prefers_existing_yml() {
        let dir = test_dir("config-selection");
        let yaml = dir.join("config.yaml");
        fs::write(&yaml, "yaml: true\n").unwrap();
        assert_eq!(existing_config_path_in(&dir), Some(yaml.clone()));

        let yml = dir.join("config.yml");
        fs::write(&yml, "yml: true\n").unwrap();
        assert_eq!(config_path_in(&dir), yml);
        assert_eq!(existing_config_path_in(&dir), Some(yml));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn config_selection_defaults_to_yml() {
        let dir = test_dir("config-default");
        assert_eq!(config_path_in(&dir), dir.join("config.yml"));
        assert_eq!(existing_config_path_in(&dir), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn revision_is_stable_for_same_content_and_changes_with_content() {
        let dir = test_dir("revision");
        let target = dir.join("config.yml");

        // 文件不存在 → 空串（调用方按「无基线」处理）
        assert_eq!(content_revision(&target), "");

        fs::write(&target, "a: 1\n").unwrap();
        let first = content_revision(&target);
        assert!(!first.is_empty());
        // 同样内容（同 size）读两次必须一致，否则每次保存都误报冲突
        assert_eq!(content_revision(&target), first);

        // 内容变了（哪怕长度相同）指纹必须跟着变，否则检测不到外部改动
        fs::write(&target, "a: 2\n").unwrap();
        assert_ne!(content_revision(&target), first);

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn backup_snapshots_existing_content_and_prunes_to_keep() {
        let dir = test_dir("backup-keep");
        let target = dir.join("config.yml");

        // 文件不存在时不产生备份（没有内容可备）
        backup_before_write(&target, 3);
        assert_eq!(backup_count(&dir, "config.yml"), 0);

        // 反复写不同内容并备份：每天一个文件，所以同一天只会覆盖同名那份，
        // 这里直接造出多个不同日期戳的备份来验证份数上限
        fs::write(&target, "v1\n").unwrap();
        backup_before_write(&target, 3);
        for (index, body) in ["v2\n", "v3\n", "v4\n", "v5\n"].iter().enumerate() {
            fs::write(&target, body).unwrap();
            // 同日戳会互相覆盖，故先备份再把已有备份改成更早的日期
            backup_before_write(&target, 3);
            let existing = dated_backups(&dir, "config.yml");
            let oldest = existing.first().expect("至少应有一份备份").clone();
            let renamed = dir.join(format!("config.yml.bak-2020-01-{:02}", index));
            fs::rename(oldest, renamed).unwrap();
        }
        assert!(
            backup_count(&dir, "config.yml") <= 3,
            "备份份数应被裁剪到 keep 以内，实际 {}",
            backup_count(&dir, "config.yml")
        );

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn backup_preserves_previous_content() {
        let dir = test_dir("backup-content");
        let target = dir.join("config.yml");

        fs::write(&target, "modelRoles:\n  default: a/b\n").unwrap();
        backup_before_write(&target, 5);

        let backups = dated_backups(&dir, "config.yml");
        assert_eq!(backups.len(), 1, "应有且仅有一份日期戳备份");
        // 备份内容必须是「写入前」的旧内容
        assert_eq!(
            fs::read_to_string(&backups[0]).unwrap(),
            "modelRoles:\n  default: a/b\n"
        );

        fs::remove_dir_all(dir).unwrap();
    }

    fn dated_backups(dir: &Path, name: &str) -> Vec<PathBuf> {
        let prefix = format!("{name}.bak-");
        let mut found: Vec<PathBuf> = fs::read_dir(dir)
            .expect("应能读取目录")
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .map(|file| file.to_string_lossy().starts_with(&prefix))
                    .unwrap_or(false)
            })
            .collect();
        found.sort();
        found
    }

    fn backup_count(dir: &Path, name: &str) -> usize {
        dated_backups(dir, name).len()
    }

    #[test]
    fn atomic_write_replaces_existing_target() {
        let dir = test_dir("atomic-replace");
        let target = dir.join("state.json");
        fs::write(&target, "old").unwrap();

        atomic_write(&target, b"new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "成功后不应残留临时文件");
        fs::remove_dir_all(dir).unwrap();
    }

    /// 瞬时占用判定：杀毒扫描 / 编辑器持有目标时的两种 Windows 错误码都要重试，
    /// 而磁盘满、路径非法这类重试无意义的错误必须放行。
    #[test]
    fn transient_replace_errors_are_only_sharing_violations() {
        use std::io::ErrorKind;
        let sharing = std::io::Error::from_raw_os_error(32);
        let access = std::io::Error::from_raw_os_error(5);
        let denied = std::io::Error::from(ErrorKind::PermissionDenied);
        let full = std::io::Error::from(ErrorKind::WriteZero);
        let not_found = std::io::Error::from(ErrorKind::NotFound);

        assert!(is_transient_replace_error(&sharing), "共享冲突(32)要重试");
        assert!(is_transient_replace_error(&access), "拒绝访问(5)要重试");
        assert!(
            is_transient_replace_error(&denied),
            "PermissionDenied 要重试"
        );
        assert!(!is_transient_replace_error(&full), "磁盘满不该重试");
        assert!(!is_transient_replace_error(&not_found), "路径缺失不该重试");
    }

    /// 目标被独占持有时写入最终成功（重试路径），且不残留临时文件。
    /// Windows 专属：靠共享冲突真实复现；其他平台跳过。
    #[test]
    #[cfg(windows)]
    fn atomic_write_survives_transient_target_lock() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = test_dir("atomic-lock");
        let target_path = dir.join("approval.yml");
        fs::write(&target_path, "old").unwrap();
        // FILE_SHARE_NONE：其他进程连读都不许，MoveFileExW 必然吃 sharing violation
        let holder = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&target_path)
            .expect("以独占方式持有目标");
        let outcome = std::thread::spawn(move || {
            let _keep = holder;
            // 持有 60ms 后释放：只比单次退避(50ms)长一点。这个用例验证的是
            // 「瞬时占用会被重试吸收」，时间窗必须留足余量——卡在重试预算
            // 边界（原先 120ms vs 150ms）时，CI 高负载下 sleep 抖动会让它偶发失败。
            std::thread::sleep(std::time::Duration::from_millis(60));
        });
        // 等持有生效再写，确保第一次替换真的撞上占用
        std::thread::sleep(std::time::Duration::from_millis(20));

        atomic_write(&target_path, b"after-lock").expect("占用释放后应写入成功");
        outcome.join().unwrap();
        assert_eq!(fs::read_to_string(&target_path).unwrap(), "after-lock");
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "重试成功后不应残留临时文件");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// 凭据写入与普通写入的内容语义一致（只是多一道权限收紧）
    #[test]
    fn credential_write_writes_same_content() {
        let dir = test_dir("credential-content");
        let target = dir.join("network-proxy.json");
        atomic_write_credential(&target, br#"{"password":"s3cret"}"#).unwrap();
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            r#"{"password":"s3cret"}"#
        );
        fs::remove_dir_all(dir).unwrap();
    }

    /// 覆盖已有凭据文件：权限收紧不能把原子替换的语义弄丢
    #[test]
    fn credential_write_replaces_existing_target() {
        let dir = test_dir("credential-replace");
        let target = dir.join("quota-sources.json");
        fs::write(&target, "old").unwrap();
        atomic_write_credential(&target, b"new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        let leftovers = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "成功后不应残留临时文件");
        fs::remove_dir_all(dir).unwrap();
    }

    /// Unix 上凭据文件必须是 0600（同机其他用户不可读）。
    /// Windows 上没有对应语义，只断言「写入成功且内容正确」。
    #[cfg(unix)]
    #[test]
    fn credential_write_restricts_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir("credential-mode");
        let target = dir.join("network-proxy.json");
        atomic_write_credential(&target, b"{}").unwrap();
        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "凭据文件应为 0600，实际 {mode:o}");

        // 覆盖写也要保持收紧：先造一个宽松权限的旧文件
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();
        atomic_write_credential(&target, b"{}").unwrap();
        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "覆盖写后应重新收紧为 0600，实际 {mode:o}");
        fs::remove_dir_all(dir).unwrap();
    }
}
