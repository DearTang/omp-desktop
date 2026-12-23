//! Tauri 与 GPUI 的本地共享数据桥。导入只补缺失目标，不覆盖已有数据。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use crate::{app_state, file_storage};

const PROMPTS_KEY: &str = "ompdesktop-prompts";
const PERSONAS_KEY: &str = "ompdesktop-personas";
const MEMORIES_KEY: &str = "ompdesktop-session-memories";
static TRANSFER_LOCK: Mutex<()> = Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    TRANSFER_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

fn app_data_dir() -> Result<PathBuf, String> {
    std::env::var_os("APPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::plugins::user_home().map(|home| home.join("AppData/Roaming")))
        .ok_or_else(|| "无法定位漫游应用数据目录".to_string())
        .map(|path| path.join("ompdesktop"))
}

fn prompts_root() -> Result<PathBuf, String> {
    Ok(app_data_dir()?.join("ompdesktop"))
}

fn worktree_owners_path() -> Result<PathBuf, String> {
    Ok(crate::plugins::user_home()
        .ok_or_else(|| "无法定位用户主目录".to_string())?
        .join(".omp/agent/.ompdesktop/worktree-owners.json"))
}

fn read_object(path: &Path, defaults: Value) -> Result<Value, String> {
    match fs::read(path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes)
                .map_err(|error| format!("解析 {} 失败：{error}", path.display()))?;
            if !value.is_object() {
                return Err(format!("{} 顶层必须是 JSON 对象", path.display()));
            }
            Ok(value)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(defaults),
        Err(error) => Err(format!("读取 {} 失败：{error}", path.display())),
    }
}

fn write_object(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("无法定位 {} 的父目录", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("创建 {} 失败：{error}", parent.display()))?;
    let mut bytes =
        serde_json::to_vec_pretty(value).map_err(|error| format!("序列化失败：{error}"))?;
    bytes.push(b'\n');
    file_storage::atomic_write(path, &bytes)
}

fn lock_owner(raw: &str) -> Option<u32> {
    serde_json::from_str::<Value>(raw)
        .ok()?
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|pid| u32::try_from(pid).ok())
}

fn require_writer() -> Result<(), String> {
    if app_state::is_read_only() {
        return Err("应用状态文件当前为只读模式（另一个应用版本正在使用）".into());
    }
    let path = app_state::state_dir()?.join("writer.lock");
    let owner = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| lock_owner(&raw));
    if owner == Some(std::process::id()) {
        Ok(())
    } else {
        Err("当前进程未持有应用状态写锁，已拒绝写入".into())
    }
}

fn snapshot_object(snapshot: &Value, field: &str) -> Result<Option<Value>, String> {
    match snapshot.get(field) {
        None => Ok(None),
        Some(value) if value.is_object() => Ok(Some(value.clone())),
        Some(_) => Err(format!("snapshot.{field} 必须是对象")),
    }
}

fn validate_export_snapshot(
    snapshot: &Value,
    welcome_drafts: Option<&Value>,
) -> Result<(), String> {
    if !snapshot.is_object() {
        return Err("snapshot 必须是对象".into());
    }
    for field in [
        "prompts",
        "personas",
        "memories",
        "worktreeOwners",
        "welcomeDrafts",
    ] {
        snapshot_object(snapshot, field)?;
    }
    let welcome = welcome_drafts.or_else(|| snapshot.get("welcomeDrafts"));
    if welcome.is_some_and(|value| !value.is_object()) {
        return Err("welcomeDrafts 必须是对象".into());
    }
    Ok(())
}

/// 导出可供 GPUI 导入的共享数据；欢迎草稿由 Tauri 调用方附加。
#[tauri::command]
pub fn desktop_transfer_export(
    welcome_drafts: Option<Value>,
    snapshot: Option<Value>,
) -> Result<Value, String> {
    let snapshot = snapshot.unwrap_or_else(|| json!({}));
    validate_export_snapshot(&snapshot, welcome_drafts.as_ref())?;
    let welcome_drafts = welcome_drafts.or_else(|| snapshot.get("welcomeDrafts").cloned());
    let _guard = lock();
    let root = prompts_root()?;
    let prompts = match snapshot.get("prompts") {
        Some(value) => value.clone(),
        None => read_object(
            &root.join(format!("{PROMPTS_KEY}.json")),
            json!({
                "global": [], "byType": {}, "byProject": {}, "disabledBuiltin": [],
                "builtinOrder": [], "builtinEdits": {}, "businessTypes": ["dev", "design", "daily"],
                "businessTypeNames": {}, "sessionOrder": []
            }),
        )?,
    };
    let personas = match snapshot.get("personas") {
        Some(value) => value.clone(),
        None => read_object(
            &root.join(format!("{PERSONAS_KEY}.json")),
            json!({"personas": [], "activeId": "", "personaBySession": {}}),
        )?,
    };
    let memories = match snapshot.get("memories") {
        Some(value) => value.clone(),
        None => read_object(
            &root.join(format!("{MEMORIES_KEY}.json")),
            json!({"byProject": {}, "bySession": {}}),
        )?,
    };
    let owners = match snapshot.get("worktreeOwners") {
        Some(value) => value.clone(),
        None => read_object(&worktree_owners_path()?, json!({}))?,
    };
    Ok(json!({
        "schemaVersion": 1,
        "prompts": prompts,
        "personas": personas,
        "memories": memories,
        "worktreeOwners": owners,
        "welcomeDrafts": welcome_drafts.unwrap_or(Value::Null),
        "settings": app_state::read_data_or_default("settings")?,
    }))
}

fn object_field<'a>(
    payload: &'a Value,
    field: &str,
) -> Result<Option<&'a Map<String, Value>>, String> {
    match payload.get(field) {
        None => Ok(None),
        Some(value) => value
            .as_object()
            .map(Some)
            .ok_or_else(|| format!("导入字段 {field} 必须是对象")),
    }
}

fn validate_import(payload: &Value) -> Result<(), String> {
    if !payload.is_object() {
        return Err("导入数据顶层必须是 JSON 对象".into());
    }
    if let Some(value) = payload.get("schemaVersion") {
        let version = value
            .as_u64()
            .ok_or_else(|| "schemaVersion 必须是整数".to_string())?;
        if version > 1 {
            return Err(format!("导入数据 schemaVersion={version} 高于当前支持的 1"));
        }
    }
    for field in [
        "prompts",
        "personas",
        "memories",
        "settings",
        "worktreeOwners",
    ] {
        object_field(payload, field)?;
    }
    if let Some(drafts) = payload
        .get("welcomeDrafts")
        .or_else(|| payload.get("gpuiWelcomeDrafts"))
    {
        let drafts = drafts
            .as_object()
            .ok_or_else(|| "welcomeDrafts 必须是对象".to_string())?;
        let projects = drafts
            .get("projects")
            .and_then(Value::as_object)
            .ok_or_else(|| "welcomeDrafts.projects 必须是对象".to_string())?;
        if projects.values().any(|draft| !draft.is_object()) {
            return Err("欢迎草稿必须是 JSON 对象".into());
        }
    }
    if let Some(owners) = object_field(payload, "worktreeOwners")? {
        if owners.values().any(|source| !source.is_string()) {
            return Err("worktreeOwners 的值必须是字符串".into());
        }
    }
    Ok(())
}

fn import_stores(
    payload: &Value,
    root: &Path,
    mut settings: Value,
    owners_path: &Path,
) -> Result<(Value, Value), String> {
    let mut imported: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for (field, key) in [
        ("prompts", PROMPTS_KEY),
        ("personas", PERSONAS_KEY),
        ("memories", MEMORIES_KEY),
    ] {
        let Some(value) = object_field(payload, field)? else {
            continue;
        };
        let path = root.join(format!("{key}.json"));
        if path.exists() {
            skipped.push(field.into());
            continue;
        }
        write_object(&path, &Value::Object(value.clone()))?;
        imported.push(field.into());
    }

    if let Some(owners) = object_field(payload, "worktreeOwners")? {
        if owners_path.exists() {
            skipped.push("worktreeOwners".into());
        } else {
            write_object(owners_path, &Value::Object(owners.clone()))?;
            imported.push("worktreeOwners".into());
        }
    }

    let drafts = payload
        .get("welcomeDrafts")
        .or_else(|| payload.get("gpuiWelcomeDrafts"));
    let incoming_settings = object_field(payload, "settings")?.cloned();
    if drafts.is_none() && incoming_settings.is_none() {
        return Ok((
            json!({ "imported": imported, "skipped": skipped }),
            settings,
        ));
    }
    let settings_object = settings
        .as_object_mut()
        .ok_or_else(|| "settings.json 的 data 必须是对象".to_string())?;
    if let Some(drafts) = drafts {
        let projects = drafts["projects"].as_object().expect("已校验欢迎草稿");
        let stored = settings_object
            .entry("gpuiWelcomeDrafts")
            .or_insert_with(|| json!({"projects": {}}));
        let stored = stored
            .as_object_mut()
            .ok_or_else(|| "gpuiWelcomeDrafts 必须是对象".to_string())?;
        let stored_projects = stored.entry("projects").or_insert_with(|| json!({}));
        let stored_projects = stored_projects
            .as_object_mut()
            .ok_or_else(|| "gpuiWelcomeDrafts.projects 必须是对象".to_string())?;
        let mut added = false;
        for (cwd, draft) in projects {
            if !stored_projects.contains_key(cwd) {
                stored_projects.insert(cwd.clone(), draft.clone());
                added = true;
            }
        }
        if added {
            imported.push("welcomeDrafts".into());
        } else {
            skipped.push("welcomeDrafts".into());
        }
    }
    if let Some(incoming) = incoming_settings {
        for (key, value) in incoming {
            if settings_object.contains_key(&key) {
                skipped.push(key.clone());
            } else {
                settings_object.insert(key.clone(), value);
                imported.push(key);
            }
        }
    }
    Ok((
        json!({ "imported": imported, "skipped": skipped }),
        settings,
    ))
}

/// 导入缺失共享数据；已有文件、项目和设置字段保持不变。
#[tauri::command]
pub fn desktop_transfer_import(payload: Value) -> Result<Value, String> {
    let _guard = lock();
    require_writer()?;
    validate_import(&payload)?;
    let settings = app_state::read_data_or_default("settings")?;
    let (report, settings) = import_stores(
        &payload,
        &prompts_root()?,
        settings,
        &worktree_owners_path()?,
    )?;
    if payload.get("welcomeDrafts").is_some()
        || payload.get("gpuiWelcomeDrafts").is_some()
        || payload.get("settings").is_some()
    {
        app_state::write_data(None, "settings", settings)?;
    }
    Ok(report)
}

/// 兼容旧 WebView localStorage 原始字符串；key 为空时按 JSON 形状识别。
#[tauri::command]
pub fn desktop_transfer_import_legacy(key: String, raw: String) -> Result<(), String> {
    let _guard = lock();
    require_writer()?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|error| format!("解析导入值失败：{error}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "导入值的顶层必须是 JSON 对象".to_string())?;
    let detected = if object.contains_key("global") || object.contains_key("byType") {
        PROMPTS_KEY
    } else if object.contains_key("personas") {
        PERSONAS_KEY
    } else if object.contains_key("byProject") {
        MEMORIES_KEY
    } else {
        return Err("无法识别导入值，请显式传入存储 key".into());
    };
    let key = if key.is_empty() {
        detected
    } else {
        key.as_str()
    };
    if ![PROMPTS_KEY, PERSONAS_KEY, MEMORIES_KEY].contains(&key) {
        return Err(format!("不支持的存储 key：{key}"));
    }
    let path = prompts_root()?.join(format!("{key}.json"));
    let mut merged = read_object(&path, json!({}))?;
    if let Some(existing) = merged.as_object_mut() {
        existing.extend(object.clone());
    }
    write_object(&path, &merged)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "omp-desktop-transfer-{label}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn import_preserves_existing_files_and_merges_projects() {
        let temp = temp_dir("merge");
        let root = temp.join("shared");
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join(format!("{PROMPTS_KEY}.json")),
            br#"{"global":[],"future":{"keep":true}}"#,
        )
        .unwrap();
        let owners = temp.join("owners.json");
        let settings = json!({
            "gpuiWelcomeDrafts": {
                "future": {"keep": true},
                "projects": {"F:/existing": {"text": "旧稿", "future": 1}}
            },
            "keep": 1
        });
        let (report, settings) = import_stores(
            &json!({
                "prompts": {"global": [{"id": "ignored"}]},
                "personas": {"personas": [{"id": "p", "future": 1}]},
                "welcomeDrafts": {"projects": {
                    "F:/existing": {"text": "新稿"},
                    "F:/new": {"text": "另一个项目"}
                }},
                "settings": {"keep": 2, "added": true},
                "worktreeOwners": {"F:/worktree": "F:/source"}
            }),
            &root,
            settings,
            &owners,
        )
        .unwrap();
        let imported = report["imported"].as_array().unwrap();
        let mut imported: Vec<_> = imported.iter().filter_map(Value::as_str).collect();
        imported.sort_unstable();
        assert_eq!(
            imported,
            ["added", "personas", "welcomeDrafts", "worktreeOwners"]
        );
        let skipped = report["skipped"].as_array().unwrap();
        let mut skipped: Vec<_> = skipped.iter().filter_map(Value::as_str).collect();
        skipped.sort_unstable();
        assert_eq!(skipped, ["keep", "prompts"]);
        let prompts: Value =
            serde_json::from_slice(&fs::read(root.join(format!("{PROMPTS_KEY}.json"))).unwrap())
                .unwrap();
        assert_eq!(prompts["future"]["keep"], true);
        assert_eq!(prompts["global"], json!([]));
        assert_eq!(settings["gpuiWelcomeDrafts"]["future"]["keep"], true);
        assert_eq!(
            settings["gpuiWelcomeDrafts"]["projects"]["F:/existing"]["text"],
            "旧稿"
        );
        assert_eq!(
            settings["gpuiWelcomeDrafts"]["projects"]["F:/existing"]["future"],
            1
        );
        assert_eq!(
            settings["gpuiWelcomeDrafts"]["projects"]["F:/new"]["text"],
            "另一个项目"
        );
        assert_eq!(settings["keep"], 1);
        assert_eq!(settings["added"], true);
        assert_eq!(
            fs::read_to_string(owners).unwrap(),
            "{\n  \"F:/worktree\": \"F:/source\"\n}\n"
        );
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn export_snapshot_validates_every_store() {
        assert!(validate_export_snapshot(&json!({}), None).is_ok());
        let valid = json!({
            "prompts": {"global": []},
            "personas": {"personas": []},
            "memories": {},
            "worktreeOwners": {},
            "welcomeDrafts": {"projects": {}}
        });
        assert!(validate_export_snapshot(&valid, None).is_ok());
        for field in [
            "prompts",
            "personas",
            "memories",
            "worktreeOwners",
            "welcomeDrafts",
        ] {
            let mut invalid = valid.clone();
            invalid[field] = json!([]);
            assert!(validate_export_snapshot(&invalid, None).is_err());
        }
        assert!(validate_export_snapshot(&json!([]), None).is_err());
        assert!(validate_export_snapshot(&json!({}), Some(&json!(["bad"]))).is_err());
    }

    #[test]
    fn writer_lock_requires_a_valid_current_pid() {
        assert_eq!(lock_owner(r#"{"pid":42,"startedAt":1}"#), Some(42));
        assert_eq!(lock_owner(r#"{"pid":4294967296}"#), None);
        assert_eq!(lock_owner(r#"{"pid":"42"}"#), None);
        assert_eq!(lock_owner("broken"), None);
    }

    #[test]
    fn rejects_malformed_or_future_payload_before_writing() {
        let temp = temp_dir("invalid");
        let root = temp.join("shared");
        for payload in [
            json!([]),
            json!({"schemaVersion": 2}),
            json!({"prompts": []}),
            json!({"welcomeDrafts": {"projects": []}}),
            json!({"welcomeDrafts": {"projects": {"F:/x": "bad"}}}),
            json!({"worktreeOwners": {"F:/x": 1}}),
        ] {
            assert!(validate_import(&payload).is_err(), "{payload}");
        }
        assert!(validate_import(&json!({"gpuiWelcomeDrafts": {"projects": {}}})).is_ok());
        assert!(!root.exists());
        fs::remove_dir_all(temp).unwrap();
    }
}
