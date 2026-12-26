//! 动态工作流插件随应用分发：内嵌资源 -> 版本目录 -> omp plugin link。
//!
//! 运行数据始终留在 ~/.pi/workflows；这里只替换插件代码，不碰定义、记录与产物。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::file_storage::atomic_write;
use crate::plugins::run_mutation;

pub(crate) const PLUGIN_NAME: &str = "@quintinshaw/pi-dynamic-workflows";
const MANAGED_DIR: &str = "omp-dynamic-workflows";
const MIN_OMP_VERSION: (u64, u64, u64) = (19, 0, 0);
const REQUIRED_FILES: &[&str] = &[
    "package.json",
    "extensions/workflow.ts",
    "dist/pi-extension.js",
];

include!(concat!(
    env!("OUT_DIR"),
    "/managed_workflow_plugin_assets.rs"
));

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EnsureResult {
    pub version: String,
    /// installed / unchanged / skipped
    pub status: String,
    pub reason: String,
}

impl EnsureResult {
    fn skipped(reason: String) -> Self {
        Self {
            version: String::new(),
            status: "skipped".to_string(),
            reason,
        }
    }
}

/// 启动期受管插件异步注册的就绪通知：避免在 setup 里同步阻塞主窗口拉起，
/// 会话/工作流启动前可按需短暂等待。
static STARTUP_READY: OnceLock<tokio::sync::watch::Receiver<bool>> = OnceLock::new();

pub(crate) fn spawn_startup_ensure() {
    let (tx, rx) = tokio::sync::watch::channel(false);
    if STARTUP_READY.set(rx).is_err() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let result = ensure_for_app().await;
        log::info!(
            "受管动态工作流插件：status={} version={} reason={}",
            result.status,
            result.version,
            result.reason
        );
        if result.status == "skipped"
            && (result.reason.contains("失败") || result.reason.contains("异常"))
        {
            crate::telemetry::record_internal_error_here!(
                crate::telemetry::ErrorCode::Unclassified,
                crate::telemetry::ErrorScope::App,
                crate::telemetry::ErrorStage::Startup,
                Some("managed_workflow_plugin"),
                Some("process"),
                Some(true)
            );
        }
        let _ = tx.send(true);
    });
}

/// 等待启动期受管插件注册落位（最多等 `timeout`）。已完成或未启动时零等待返回。
pub(crate) async fn wait_startup_ready(timeout: Duration) {
    let Some(mut rx) = STARTUP_READY.get().cloned() else {
        return;
    };
    if *rx.borrow() {
        return;
    }
    let _ = tokio::time::timeout(timeout, rx.wait_for(|done| *done)).await;
}

pub(crate) async fn ensure_for_app() -> EnsureResult {
    let omp = crate::omp_env::check_omp_install().await;
    if !omp.installed {
        return EnsureResult::skipped("omp 未安装或不可用".to_string());
    }
    if !omp_version_supported(&omp.version) {
        return EnsureResult::skipped(format!("omp {} 低于受管插件要求的 19.x", omp.version));
    }
    let Some(home) = crate::plugins::user_home() else {
        return EnsureResult::skipped("无法定位用户目录".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let result = ensure_embedded(&home.join(".omp/plugins"));
        if result.status != "skipped" {
            if let Err(error) = ensure_workflow_settings(&home) {
                log::warn!("动态工作流设置写入失败：{error}");
            }
        }
        result
    })
    .await
    .unwrap_or_else(|error| EnsureResult::skipped(format!("受管插件安装任务异常：{error}")))
}

/// 打开工作流子智能体会话持久化：插件默认 persistAgentSessions=false，
/// 不落盘子会话 jsonl 就没有实时转录可读（详情窗口只剩提示词）。
/// 幂等合并用户级 settings.json，保留其它键；返回是否发生写入。
pub(crate) fn ensure_workflow_settings(home: &Path) -> Result<bool, String> {
    let path = home.join(".pi/workflows/settings.json");
    let existing = fs::read_to_string(&path).ok();
    let parsed = existing
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let mut root = parsed
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if root.get("persistAgentSessions").and_then(Value::as_bool) == Some(true) {
        return Ok(false);
    }
    root.insert("persistAgentSessions".into(), Value::Bool(true));
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建工作流设置目录失败：{error}"))?;
    }
    let body = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|error| format!("序列化工作流设置失败：{error}"))?;
    atomic_write(&path, format!("{body}\n").as_bytes())?;
    Ok(true)
}

/// 严格核验目标插件是否为当前构建随包内置且未被篡改的受管动态工作流插件。
/// 绝不单信 package.json 里的 managedBy 字段：必须同时校验包名、规范化路径落在
/// 托管版本目录，且磁盘文件树的实时 SHA-256 与编译期嵌入摘要逐字节一致。
pub(crate) fn is_verified_managed_plugin(name: &str, path: &str) -> bool {
    let Some(home) = crate::plugins::user_home() else {
        return false;
    };
    is_verified_managed_plugin_with(
        MANAGED_WORKFLOW_PLUGIN_ASSETS,
        &home.join(".omp/plugins"),
        name,
        Path::new(path),
    )
}

fn is_verified_managed_plugin_with(
    assets: &[ManagedAsset],
    plugins_root: &Path,
    name: &str,
    path: &Path,
) -> bool {
    if name != PLUGIN_NAME {
        return false;
    }
    let Ok((expected_version, expected_revision)) = embedded_metadata(assets, PLUGIN_NAME) else {
        return false;
    };
    let expected_target = plugins_root
        .join("managed")
        .join(MANAGED_DIR)
        .join(&expected_version);
    if !expected_target.is_dir() || !same_target_path(path, &expected_target) {
        return false;
    }
    managed_revision(&expected_target)
        .map(|actual| actual == expected_revision)
        .unwrap_or(false)
}

fn omp_version_supported(raw: &str) -> bool {
    let trimmed = raw.trim().trim_start_matches('v');
    let normalized = trimmed.strip_prefix("omp/").unwrap_or(trimmed);
    let mut parts = normalized.split(['.', '-', '+']);
    let parse = |part: Option<&str>| part.unwrap_or("0").parse::<u64>().unwrap_or(0);
    let version = (
        parse(parts.next()),
        parse(parts.next()),
        parse(parts.next()),
    );
    version >= MIN_OMP_VERSION
}

struct InstallLockGuard(PathBuf);

impl Drop for InstallLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn ensure_embedded(plugins_root: &Path) -> EnsureResult {
    ensure_embedded_with(MANAGED_WORKFLOW_PLUGIN_ASSETS, plugins_root, link_plugin)
}

fn embedded_metadata(assets: &[ManagedAsset], expected_name: &str) -> Result<(String, String), String> {
    use sha2::{Digest, Sha256};
    let manifest_bytes = assets
        .iter()
        .find(|asset| asset.path == "package.json")
        .map(|asset| asset.content)
        .ok_or("受管插件缺少 package.json")?;
    let package: PackageManifest = serde_json::from_slice(manifest_bytes)
        .map_err(|error| format!("受管插件 package.json 无效：{error}"))?;
    if package.name != expected_name {
        return Err(format!("受管插件包名不匹配：{}", package.name));
    }
    validate_version(&package.version)?;
    let mut ordered = assets
        .iter()
        .filter(|asset| asset.path != ".omp-revision")
        .collect::<Vec<_>>();
    ordered.sort_by(|a, b| a.path.cmp(b.path));
    let mut hash = Sha256::new();
    for asset in ordered {
        hash.update(asset.path.as_bytes());
        hash.update([0]);
        hash.update(asset.content);
        hash.update([0]);
    }
    let digest = hash.finalize();
    let revision = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok((package.version, revision))
}

fn ensure_embedded_with(
    assets: &[ManagedAsset],
    plugins_root: &Path,
    link: impl FnOnce(&Path) -> Result<(), String>,
) -> EnsureResult {
    let managed_root = plugins_root.join("managed").join(MANAGED_DIR);
    if let Err(error) = fs::create_dir_all(&managed_root) {
        return EnsureResult::skipped(format!("创建受管插件目录失败：{error}"));
    }
    let lock_path = managed_root.join("install.lock");
    let _lock = match acquire_lock(&lock_path) {
        Ok(guard) => guard,
        Err(error) => return EnsureResult::skipped(error),
    };
    let result = (|| {
        // 无变更快速路径：直接对比内存资源摘要与已安装版本，避免每次启动全量落盘写删。
        if let Ok((version, revision)) = embedded_metadata(assets, PLUGIN_NAME) {
            let target = managed_root.join(&version);
            let link_path = plugins_root.join("node_modules").join(PLUGIN_NAME);
            let current_revision =
                fs::read_to_string(target.join(".omp-revision")).unwrap_or_default();
            if target.is_dir()
                && current_revision == revision
                && same_target_path(&link_path, &target)
            {
                let state_path = plugins_root.join("omp-plugins.lock.json");
                let state = read_lock_state(&state_path, PLUGIN_NAME);
                if state.version.as_deref() != Some(version.as_str()) {
                    write_lock_state(&state_path, PLUGIN_NAME, &state, &version)?;
                }
                return Ok(EnsureResult {
                    version,
                    status: "unchanged".to_string(),
                    reason: String::new(),
                });
            }
        }
        let staging = managed_root.join(format!(".staging-{}", std::process::id()));
        let _ = fs::remove_dir_all(&staging);
        fs::create_dir_all(&staging).map_err(|error| format!("创建插件暂存目录失败：{error}"))?;
        let write_result = (|| -> Result<EnsureResult, String> {
            for asset in assets {
                let target = staging.join(asset.path);
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|error| format!("创建插件暂存目录失败：{error}"))?;
                }
                atomic_write(&target, asset.content)?;
            }
            ensure_at(&staging, &managed_root, plugins_root, PLUGIN_NAME, link)
        })();
        let _ = fs::remove_dir_all(&staging);
        write_result
    })();
    result.unwrap_or_else(EnsureResult::skipped)
}

fn acquire_lock(path: &Path) -> Result<InstallLockGuard, String> {
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(_) => Ok(InstallLockGuard(path.to_path_buf())),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            // shortcut: 进程被强杀会遗留锁，5 分钟后按残留处理；安装本身只需数秒。
            let stale = fs::metadata(path)
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age > Duration::from_secs(300));
            if stale {
                fs::remove_file(path)
                    .map_err(|error| format!("清理受管插件残留锁失败：{error}"))?;
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(path)
                    .map(|_| InstallLockGuard(path.to_path_buf()))
                    .map_err(|error| format!("重试创建受管插件锁失败：{error}"))
            } else {
                Err("另一个应用实例正在安装受管插件".to_string())
            }
        }
        Err(error) => Err(format!("创建受管插件锁失败：{error}")),
    }
}

#[derive(Deserialize)]
struct PackageManifest {
    name: String,
    version: String,
    #[serde(default)]
    omp: Option<Value>,
    #[serde(default)]
    pi: Option<Value>,
}

fn package_manifest(root: &Path) -> Result<PackageManifest, String> {
    let text = fs::read_to_string(root.join("package.json"))
        .map_err(|error| format!("读取受管插件 package.json 失败：{error}"))?;
    serde_json::from_str(&text).map_err(|error| format!("受管插件 package.json 无效：{error}"))
}

fn validate_version(version: &str) -> Result<(), String> {
    let starts_with_digit = version
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_digit);
    if version.is_empty()
        || !starts_with_digit
        || version == "."
        || version == ".."
        || version.contains("..")
        || !version
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-+".contains(&byte))
    {
        return Err(format!("受管插件版本号非法：{version}"));
    }
    Ok(())
}

fn is_safe_relative_path(raw: &str) -> bool {
    if raw.is_empty() || raw.contains(':') || raw.contains('\\') {
        return false;
    }
    let mut components = Path::new(raw).components();
    let mut has_normal = false;
    for component in &mut components {
        match component {
            Component::Normal(_) => has_normal = true,
            _ => return false,
        }
    }
    has_normal
}

fn validate_tree(root: &Path, expected_name: &str) -> Result<String, String> {
    let package = package_manifest(root)?;
    if package.name != expected_name {
        return Err(format!("受管插件包名不匹配：{}", package.name));
    }
    validate_version(&package.version)?;
    let manifest = package.omp.as_ref().or(package.pi.as_ref());
    let extensions = manifest
        .and_then(|value| value.get("extensions"))
        .and_then(Value::as_array)
        .ok_or("受管插件缺少 extensions 清单")?;
    if extensions.is_empty() {
        return Err("受管插件 extensions 清单为空".to_string());
    }
    for extension in extensions {
        let relative = extension.as_str().ok_or("受管插件扩展路径必须是字符串")?;
        if !is_safe_relative_path(relative) {
            return Err(format!("受管插件扩展路径非法：{relative}"));
        }
        if !root.join(relative).is_file() {
            return Err(format!("受管插件扩展不存在：{relative}"));
        }
    }
    for relative in REQUIRED_FILES {
        if !root.join(relative).is_file() {
            return Err(format!("受管插件缺少文件：{relative}"));
        }
    }
    Ok(package.version)
}

struct LockState {
    version: Option<String>,
    enabled: Option<bool>,
    enabled_features: Option<Value>,
}

fn read_lock_state(path: &Path, plugin_name: &str) -> LockState {
    let value = fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let entry = value
        .as_ref()
        .and_then(|value| value.get("plugins"))
        .and_then(|plugins| plugins.get(plugin_name));
    LockState {
        version: entry
            .and_then(|entry| entry.get("version"))
            .and_then(Value::as_str)
            .map(str::to_string),
        enabled: entry
            .and_then(|entry| entry.get("enabled"))
            .and_then(Value::as_bool),
        enabled_features: entry
            .and_then(|entry| entry.get("enabledFeatures"))
            .cloned(),
    }
}

fn write_lock_state(
    path: &Path,
    plugin_name: &str,
    state: &LockState,
    version: &str,
) -> Result<(), String> {
    let mut value = fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| serde_json::json!({ "version": 2, "plugins": {} }));
    let plugins = value
        .get_mut("plugins")
        .and_then(Value::as_object_mut)
        .ok_or("omp 插件锁文件缺少 plugins 对象")?;
    let entry = plugins
        .entry(plugin_name.to_string())
        .or_insert_with(|| serde_json::json!({}));
    let entry = entry.as_object_mut().ok_or("omp 插件锁条目无效")?;
    entry.insert("version".to_string(), Value::String(version.to_string()));
    if let Some(enabled) = state.enabled {
        entry.insert("enabled".to_string(), Value::Bool(enabled));
    }
    if let Some(features) = &state.enabled_features {
        entry.insert("enabledFeatures".to_string(), features.clone());
    }
    let text =
        serde_json::to_vec_pretty(&value).map_err(|error| format!("序列化插件锁失败：{error}"))?;
    atomic_write(path, &text)
}

fn ensure_at(
    source: &Path,
    managed_root: &Path,
    plugins_root: &Path,
    plugin_name: &str,
    link: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<EnsureResult, String> {
    let version = validate_tree(source, plugin_name)
        .map_err(|error| format!("校验随包插件资源失败：{error}"))?;
    let target = managed_root.join(&version);
    let revision = managed_revision(source)?;
    let current_revision = fs::read_to_string(target.join(".omp-revision")).unwrap_or_default();
    let content_changed = current_revision != revision;
    if !target.is_dir() || current_revision != revision {
        let temp = managed_root.join(format!(".installing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp);
        crate::omp_config_dir::copy_tree(source, &temp)?;
        atomic_write(&temp.join(".omp-revision"), revision.as_bytes())?;
        if let Err(error) = validate_tree(&temp, plugin_name) {
            let _ = fs::remove_dir_all(&temp);
            return Err(error);
        }
        let old = if target.is_dir() {
            move_aside(&target, managed_root)?
        } else {
            None
        };
        if let Err(error) = fs::rename(&temp, &target) {
            let _ = fs::remove_dir_all(&temp);
            restore_backup(&target, old.as_deref());
            return Err(format!("切换受管插件版本失败：{error}"));
        }
        if let Some(old) = old {
            let _ = fs::remove_dir_all(old);
        }
    }

    let link_path = plugins_root.join("node_modules").join(plugin_name);
    let state_path = plugins_root.join("omp-plugins.lock.json");
    let state = read_lock_state(&state_path, plugin_name);
    if same_target_path(&link_path, &target) {
        write_lock_state(&state_path, plugin_name, &state, &version)?;
        if content_changed {
            prune_old_versions(managed_root, &version);
        }
        return Ok(EnsureResult {
            version,
            status: if content_changed {
                "installed"
            } else {
                "unchanged"
            }
            .to_string(),
            reason: String::new(),
        });
    }

    let lock_before = fs::read(&state_path).ok();
    let backup = move_aside(&link_path, managed_root)?;
    if let Err(error) = link(&target) {
        remove_link_or_dir(&link_path);
        restore_backup(&link_path, backup.as_deref());
        restore_lock(&state_path, lock_before.as_deref());
        return Err(format!("注册受管插件失败：{error}"));
    }
    if let Err(error) = write_lock_state(&state_path, plugin_name, &state, &version) {
        remove_link_or_dir(&link_path);
        restore_backup(&link_path, backup.as_deref());
        restore_lock(&state_path, lock_before.as_deref());
        return Err(format!("保存受管插件启停状态失败：{error}"));
    }
    prune_old_versions(managed_root, &version);
    log::info!("受管插件 {plugin_name} 已切换到 {version}");
    if let Some(path) = backup {
        log::info!("原插件已保留在 {}", path.display());
    }
    Ok(EnsureResult {
        version,
        status: "installed".to_string(),
        reason: String::new(),
    })
}

/// 同一插件版本随应用更新时，用资源摘要识别内容变化。
fn managed_revision(root: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut files = Vec::new();
    collect_asset_paths(root, &mut files)?;
    let mut entries = Vec::with_capacity(files.len());
    for file in files {
        let relative = file
            .strip_prefix(root)
            .map_err(|error| format!("解析插件资源相对路径失败 {}：{error}", file.display()))?
            .to_string_lossy()
            .replace('\\', "/");
        entries.push((relative, file));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hash = Sha256::new();
    for (relative, file) in entries {
        hash.update(relative.as_bytes());
        hash.update([0]);
        let bytes = fs::read(&file)
            .map_err(|error| format!("读取插件资源失败 {}：{error}", file.display()))?;
        hash.update(bytes);
        hash.update([0]);
    }
    let digest = hash.finalize();
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn collect_asset_paths(dir: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir)
        .map_err(|error| format!("读取插件资源目录失败 {}：{error}", dir.display()))?;
    for entry in entries {
        let entry = entry
            .map_err(|error| format!("读取插件资源条目失败 {}：{error}", dir.display()))?;
        let path = entry.path();
        if path.file_name().is_some_and(|name| name == ".omp-revision") {
            continue;
        }
        if path.is_dir() {
            collect_asset_paths(&path, files)?;
        } else {
            files.push(path);
        }
    }
    Ok(())
}

fn remove_link_or_dir(path: &Path) {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return;
    };
    if metadata.file_type().is_symlink() || fs::read_link(path).is_ok() {
        if fs::remove_file(path).is_err() {
            let _ = fs::remove_dir(path);
        }
    } else if metadata.is_dir() {
        let _ = fs::remove_dir_all(path);
    } else {
        let _ = fs::remove_file(path);
    }
}

fn restore_lock(path: &Path, before: Option<&[u8]>) {
    if let Some(before) = before {
        if let Err(error) = atomic_write(path, before) {
            log::error!("恢复插件锁失败：{error}");
        }
    } else {
        let _ = fs::remove_file(path);
    }
}

fn semver_sort_key(version: &str) -> (u64, u64, u64, &str) {
    let mut parts = version.split(['.', '-', '+']);
    let parse = |part: Option<&str>| part.unwrap_or("0").parse::<u64>().unwrap_or(0);
    (
        parse(parts.next()),
        parse(parts.next()),
        parse(parts.next()),
        version,
    )
}

/// 只保留当前与上一版本；备份目录不参与清理。
fn prune_old_versions(managed_root: &Path, current: &str) {
    let Ok(entries) = fs::read_dir(managed_root) else {
        return;
    };
    let mut versions = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            (entry.file_type().is_ok_and(|kind| kind.is_dir())
                && name.chars().next().is_some_and(|ch| ch.is_ascii_digit())
                && path.join(".omp-revision").is_file())
            .then_some(name)
        })
        .collect::<Vec<_>>();
    versions.sort_by(|a, b| semver_sort_key(a).cmp(&semver_sort_key(b)));
    if let Some(index) = versions.iter().position(|version| version == current) {
        versions.remove(index);
    }
    while versions.len() > 1 {
        let old = versions.remove(0);
        let path = managed_root.join(old);
        if let Err(error) = fs::remove_dir_all(&path) {
            log::warn!("清理旧受管插件失败 {}：{error}", path.display());
        }
    }
}

fn canonical_path(path: &Path) -> Option<PathBuf> {
    let target = fs::canonicalize(path).ok()?;
    #[cfg(windows)]
    let target = target
        .to_string_lossy()
        .strip_prefix(r"\\?\")
        .map(str::to_string)
        .map(PathBuf::from)
        .unwrap_or(target);
    Some(target)
}

fn same_target_path(link_path: &Path, target: &Path) -> bool {
    match (canonical_path(link_path), canonical_path(target)) {
        (Some(actual), Some(expected)) => actual == expected,
        _ => false,
    }
}

fn move_aside(link_path: &Path, managed_root: &Path) -> Result<Option<PathBuf>, String> {
    if fs::symlink_metadata(link_path).is_err() {
        return Ok(None);
    }
    let backup_root = managed_root.join("backups");
    fs::create_dir_all(&backup_root).map_err(|error| format!("创建插件备份目录失败：{error}"))?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let backup = backup_root.join(format!("{}-{nonce}", std::process::id()));
    fs::rename(link_path, &backup).map_err(|error| format!("备份原插件失败：{error}"))?;
    Ok(Some(backup))
}

fn restore_backup(link_path: &Path, backup: Option<&Path>) {
    let Some(backup) = backup else {
        return;
    };
    if let Err(error) = fs::rename(backup, link_path) {
        log::error!("恢复原插件失败：{}：{error}", backup.display());
    }
}

fn link_plugin(target: &Path) -> Result<(), String> {
    let result = run_mutation(vec![
        "plugin".to_string(),
        "link".to_string(),
        target.to_string_lossy().to_string(),
    ])?;
    if result.ok {
        Ok(())
    } else {
        Err(format!("{}：{}", result.error, result.output))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(root: &Path, version: &str) -> PathBuf {
        let source = root.join("resource");
        fs::create_dir_all(source.join("extensions")).unwrap();
        fs::create_dir_all(source.join("dist")).unwrap();
        fs::write(
            source.join("package.json"),
            serde_json::json!({
                "name": PLUGIN_NAME,
                "version": version,
                "pi": { "extensions": ["extensions/workflow.ts"] }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            source.join("extensions/workflow.ts"),
            "export default () => {}\n",
        )
        .unwrap();
        fs::write(
            source.join("dist/pi-extension.js"),
            "export default () => {}\n",
        )
        .unwrap();
        source
    }

    fn temp_dir(name: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("ompdesktop-managed-{name}-{nonce}"));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn install(source: &Path, plugins: &Path) -> EnsureResult {
        ensure_at(
            source,
            &plugins.join("managed").join(MANAGED_DIR),
            plugins,
            PLUGIN_NAME,
            |target| create_test_link(target, &plugins.join("node_modules").join(PLUGIN_NAME)),
        )
        .unwrap()
    }

    #[cfg(windows)]
    fn create_test_link(target: &Path, link: &Path) -> Result<(), String> {
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        let display = |path: &Path| {
            path.to_string_lossy()
                .strip_prefix(r"\\?\")
                .map(str::to_string)
                .unwrap_or_else(|| path.to_string_lossy().to_string())
        };
        let status = std::process::Command::new("powershell").args(["-NoProfile", "-Command", "New-Item -ItemType Junction -Path $env:OMP_TEST_LINK -Target $env:OMP_TEST_TARGET | Out-Null"]).env("OMP_TEST_LINK", display(link)).env("OMP_TEST_TARGET", display(target)).output().map_err(|error| error.to_string())?;
        if status.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&status.stderr).to_string())
        }
    }

    #[cfg(not(windows))]
    fn create_test_link(target: &Path, link: &Path) -> Result<(), String> {
        use std::os::unix::fs::symlink;
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        symlink(target, link).map_err(|error| error.to_string())
    }

    #[test]
    fn workflow_settings_enables_persistence_and_preserves_other_keys() {
        let home = temp_dir("settings");
        let path = home.join(".pi/workflows/settings.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"persistAgentSessions":false,"defaultConcurrency":3}"#).unwrap();

        assert!(ensure_workflow_settings(&home).unwrap());
        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["persistAgentSessions"], Value::Bool(true));
        assert_eq!(saved["defaultConcurrency"], 3);
        // 已开启时幂等跳过，不改写文件
        assert!(!ensure_workflow_settings(&home).unwrap());
    }

    #[test]
    fn installs_version_preserves_disabled_state_and_is_idempotent() {
        let root = temp_dir("idempotent");
        let source = fixture(&root, "3.16.0");
        let plugins = root.join("plugins");
        fs::create_dir_all(&plugins).unwrap();
        fs::write(
            plugins.join("omp-plugins.lock.json"),
            serde_json::json!({ "version": 2, "plugins": { PLUGIN_NAME: { "enabled": false } } })
                .to_string(),
        )
        .unwrap();
        let first = install(&source, &plugins);
        let second = install(&source, &plugins);
        assert_eq!(first.status, "installed");
        assert_eq!(second.status, "unchanged");
        let state: Value = serde_json::from_str(
            &fs::read_to_string(plugins.join("omp-plugins.lock.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(state["plugins"][PLUGIN_NAME]["enabled"], false);
        assert_eq!(state["plugins"][PLUGIN_NAME]["version"], "3.16.0");
        assert!(plugins
            .join("managed")
            .join(MANAGED_DIR)
            .join("3.16.0/dist/pi-extension.js")
            .is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn same_version_content_change_reinstalls_managed_copy() {
        let root = temp_dir("revision");
        let source = fixture(&root, "3.16.0");
        let plugins = root.join("plugins");
        fs::create_dir_all(&plugins).unwrap();
        assert_eq!(install(&source, &plugins).status, "installed");
        fs::write(
            source.join("dist/pi-extension.js"),
            "export default () => 'changed';\n",
        )
        .unwrap();
        assert_eq!(install(&source, &plugins).status, "installed");
        assert_eq!(install(&source, &plugins).status, "unchanged");
        let content = fs::read_to_string(
            plugins
                .join("managed")
                .join(MANAGED_DIR)
                .join("3.16.0/dist/pi-extension.js"),
        )
        .unwrap();
        assert!(content.contains("changed"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_link_restores_previous_plugin_and_lock() {
        let root = temp_dir("rollback");
        let source = fixture(&root, "3.16.0");
        let plugins = root.join("plugins");
        let link = plugins.join("node_modules").join(PLUGIN_NAME);
        fs::create_dir_all(&link).unwrap();
        fs::write(link.join("old.txt"), "old").unwrap();
        let state_path = plugins.join("omp-plugins.lock.json");
        fs::write(
            &state_path,
            serde_json::json!({ "version": 2, "plugins": { PLUGIN_NAME: { "enabled": false } } })
                .to_string(),
        )
        .unwrap();
        let result = ensure_at(
            &source,
            &plugins.join("managed").join(MANAGED_DIR),
            &plugins,
            PLUGIN_NAME,
            |_| Err("boom".to_string()),
        );
        let error = match result {
            Ok(value) => panic!("unexpected success: {value:?}"),
            Err(error) => error,
        };
        assert!(error.contains("boom"));
        assert!(link.join("old.txt").is_file());
        let state: Value = serde_json::from_str(&fs::read_to_string(&state_path).unwrap()).unwrap();
        assert_eq!(state["plugins"][PLUGIN_NAME]["enabled"], false);
        assert!(plugins
            .join("managed")
            .join(MANAGED_DIR)
            .join("backups")
            .is_dir());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_unsafe_version_and_missing_extensions() {
        let root = temp_dir("validation");
        for bad_version in ["../escape", "..", ".", "3..16", "v3.16.0"] {
            let source = fixture(&root, bad_version);
            assert!(
                validate_tree(&source, PLUGIN_NAME).is_err(),
                "应拒绝非法版本号：{bad_version}"
            );
        }
        let source = fixture(&root, "3.16.0");
        fs::write(root.join("outside.ts"), "export default () => {}\n").unwrap();
        fs::write(
            source.join("package.json"),
            serde_json::json!({
                "name": PLUGIN_NAME,
                "version": "3.16.0",
                "pi": { "extensions": ["../outside.ts"] }
            })
            .to_string(),
        )
        .unwrap();
        assert!(
            validate_tree(&source, PLUGIN_NAME).is_err(),
            "应拒绝越界 extensions 路径"
        );
        fs::write(
            source.join("package.json"),
            serde_json::json!({ "name": PLUGIN_NAME, "version": "3.16.0" }).to_string(),
        )
        .unwrap();
        assert!(validate_tree(&source, PLUGIN_NAME).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn prunes_old_versions_by_semver_order() {
        let root = temp_dir("prune-semver");
        for ver in ["3.9.0", "3.10.0", "3.11.0"] {
            let dir = root.join(ver);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join(".omp-revision"), "rev").unwrap();
        }
        prune_old_versions(&root, "3.11.0");
        assert!(!root.join("3.9.0").exists(), "应清理最老的 3.9.0");
        assert!(root.join("3.10.0").is_dir(), "应保留紧邻上一版本 3.10.0");
        assert!(root.join("3.11.0").is_dir(), "应保留当前版本 3.11.0");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unchanged_embedded_install_takes_fast_path_without_relinking() {
        let root = temp_dir("fast-path");
        let plugins = root.join("plugins");
        fs::create_dir_all(&plugins).unwrap();
        const PKG: &[u8] = br#"{"name":"@quintinshaw/pi-dynamic-workflows","version":"3.16.0","pi":{"extensions":["extensions/workflow.ts"]}}"#;
        const EXT: &[u8] = b"export default () => {}\n";
        const ASSETS: &[ManagedAsset] = &[
            ManagedAsset { path: "package.json", content: PKG },
            ManagedAsset { path: "extensions/workflow.ts", content: EXT },
            ManagedAsset { path: "dist/pi-extension.js", content: EXT },
        ];
        let first = ensure_embedded_with(ASSETS, &plugins, |target| {
            create_test_link(target, &plugins.join("node_modules").join(PLUGIN_NAME))
        });
        assert_eq!(first.status, "installed");
        let second = ensure_embedded_with(ASSETS, &plugins, |_| {
            panic!("无变更快速路径不应重新 link");
        });
        assert_eq!(second.status, "unchanged");
        assert_eq!(second.version, "3.16.0");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn accepts_only_supported_omp_major() {
        assert!(omp_version_supported("omp/19.5.1"));
        assert!(omp_version_supported("20.0.0"));
        assert!(!omp_version_supported("18.14.0"));
    }

    #[test]
    fn verified_managed_plugin_requires_matching_path_and_unmodified_content() {
        let root = temp_dir("verify-managed");
        let plugins = root.join("plugins");
        fs::create_dir_all(&plugins).unwrap();
        const PKG: &[u8] = br#"{"name":"@quintinshaw/pi-dynamic-workflows","version":"3.16.0","omp":{"managedBy":"ompDesktop","extensions":["extensions/workflow.ts"]},"pi":{"extensions":["extensions/workflow.ts"]}}"#;
        const EXT: &[u8] = b"export default () => {}\n";
        const ASSETS: &[ManagedAsset] = &[
            ManagedAsset { path: "package.json", content: PKG },
            ManagedAsset { path: "extensions/workflow.ts", content: EXT },
            ManagedAsset { path: "dist/pi-extension.js", content: EXT },
        ];
        let link_path = plugins.join("node_modules").join(PLUGIN_NAME);
        let outcome = ensure_embedded_with(ASSETS, &plugins, |target| {
            create_test_link(target, &link_path)
        });
        assert_eq!(outcome.status, "installed");
        assert!(is_verified_managed_plugin_with(
            ASSETS,
            &plugins,
            PLUGIN_NAME,
            &link_path
        ));
        assert!(!is_verified_managed_plugin_with(
            ASSETS,
            &plugins,
            "other-plugin",
            &link_path
        ));

        // 第三方目录即使伪造完全相同的内容和 managedBy，不在受管目录内也必须拒绝。
        let spoof = root.join("spoof");
        fs::create_dir_all(spoof.join("extensions")).unwrap();
        fs::create_dir_all(spoof.join("dist")).unwrap();
        fs::write(spoof.join("package.json"), PKG).unwrap();
        fs::write(spoof.join("extensions/workflow.ts"), EXT).unwrap();
        fs::write(spoof.join("dist/pi-extension.js"), EXT).unwrap();
        assert!(!is_verified_managed_plugin_with(
            ASSETS,
            &plugins,
            PLUGIN_NAME,
            &spoof
        ));

        // 托管目录中任意文件被改动 1 字节，即使 .omp-revision 未变也必须校验失败。
        let target_ext = plugins
            .join("managed")
            .join(MANAGED_DIR)
            .join("3.16.0")
            .join("extensions/workflow.ts");
        fs::write(&target_ext, b"export default () => { /* tampered */ }\n").unwrap();
        assert!(!is_verified_managed_plugin_with(
            ASSETS,
            &plugins,
            PLUGIN_NAME,
            &link_path
        ));

        fs::remove_dir_all(root).unwrap();
    }
}
