//! 应用控制动作的领域实现（Phase 0 域：定时任务、项目、会话、流程库技能、供应商与模型）。
//!
//! 所有状态变更都读写 `app_state` 的文件真相；带副作用的外部操作（会话扫描/删除、
//! 技能写盘、模型配置写盘）复用既有领域命令，保证界面与模型接口落到底层同一实现。
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::LazyLock;
use std::sync::Mutex;

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};

use crate::lock_util::lock;

static STATE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

const CHAT_MODES: [&str; 4] = ["plan", "confirm", "edit", "full"];
const MAX_RUNS_RETURNED: usize = 50;
const MAX_FLOW_ENTRIES: usize = 500;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_state(domain: &str) -> Result<Map<String, Value>, String> {
    let guard = lock(&STATE_LOCK);
    drop(guard);
    let value = crate::app_state::read_data_or_default(domain)?;
    value.as_object().cloned().ok_or_else(|| format!("{domain} 状态数据不是对象"))
}

fn mutate_state<T, F>(app: &AppHandle, domain: &str, f: F) -> Result<T, String>
where
    F: FnOnce(&mut Map<String, Value>) -> Result<T, String>,
{
    let _guard = lock(&STATE_LOCK);
    let mut data = crate::app_state::read_data_or_default(domain)?
        .as_object()
        .cloned()
        .ok_or_else(|| format!("{domain} 状态数据不是对象"))?;
    let out = f(&mut data)?;
    crate::app_state::write_data(Some(app), domain, Value::Object(data))?;
    Ok(out)
}

fn require_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("缺少必填参数 {key}"))
}

fn opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn opt_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

fn string_list(value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(list) = value.as_array() else {
        return Err("参数必须是字符串数组".into());
    };
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        let Some(text) = item.as_str() else {
            return Err("数组元素必须是字符串".into());
        };
        out.push(text.to_string());
    }
    Ok(out)
}

fn require_id_list(args: &Value) -> Result<Vec<String>, String> {
    let ids = string_list(args.get("ids"))?;
    if ids.is_empty() {
        return Err("ids 不能为空：请先查询并传入显式清单".into());
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for id in ids {
        let trimmed = id.trim().to_string();
        if trimmed.is_empty() || !seen.insert(trimmed.clone()) {
            continue;
        }
        out.push(trimmed);
    }
    if out.is_empty() {
        return Err("ids 中没有有效值".into());
    }
    Ok(out)
}

/* ---------- cron 校验（与前端 cron.ts 相同的 5 字段子集） ---------- */

fn parse_cron_field(field: &str, min: i64, max: i64) -> Option<Vec<i64>> {
    let mut out = std::collections::BTreeSet::new();
    for part in field.split(',') {
        if part.is_empty() {
            return None;
        }
        let mut range = part;
        let mut step: i64 = 1;
        if let Some(slash) = part.find('/') {
            range = &part[..slash];
            let raw_step = &part[slash + 1..];
            step = raw_step.parse::<i64>().ok()?;
            if step < 1 {
                return None;
            }
        }
        let (from, to) = if range == "*" {
            (min, max)
        } else if let Some(dash) = range.find('-') {
            let from = range[..dash].parse::<i64>().ok()?;
            let to = range[dash + 1..].parse::<i64>().ok()?;
            (from, to)
        } else {
            let value = range.parse::<i64>().ok()?;
            if part.contains('/') {
                (value, max)
            } else {
                (value, value)
            }
        };
        if from < min || to > max || from > to {
            return None;
        }
        let mut current = from;
        while current <= to {
            out.insert(current);
            let Some(next) = current.checked_add(step) else {
                break;
            };
            current = next;
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out.into_iter().collect())
    }
}

fn validate_cron(expr: &str) -> Result<(), String> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return Err("cron 必须是 5 字段（分 时 日 月 周）".into());
    }
    parse_cron_field(parts[0], 0, 59).ok_or("cron 分钟字段非法")?;
    parse_cron_field(parts[1], 0, 23).ok_or("cron 小时字段非法")?;
    parse_cron_field(parts[2], 1, 31).ok_or("cron 日期字段非法")?;
    parse_cron_field(parts[3], 1, 12).ok_or("cron 月份字段非法")?;
    parse_cron_field(parts[4], 0, 7).ok_or("cron 星期字段非法")?;
    Ok(())
}

/* ---------- 路径比较 ---------- */

fn normalize_cwd(path: &str) -> String {
    let mut text = path.trim().replace('\\', "/");
    while text.len() > 3 && text.ends_with('/') {
        text.pop();
    }
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn same_workspace(a: &str, b: &str) -> bool {
    !a.trim().is_empty() && normalize_cwd(a) == normalize_cwd(b)
}

async fn scan_sessions() -> Result<Vec<crate::sessions::SessionMeta>, String> {
    crate::sessions::list_sessions(Some(1000), Some(true)).await
}

fn session_id_set(ids: &[String]) -> std::collections::BTreeSet<String> {
    ids.iter().cloned().collect()
}

/// 通过桌面主窗问一句「这些会话里有正在运行的吗」——活跃态真相在前端会话注册表。
/// 主窗不可用或超时按失败处理，拒绝删除（宁可不删，不删正在写的转录）。
async fn check_active_sessions(app: &AppHandle, ids: &[String]) -> Result<Vec<String>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let reply = crate::app_actions::request_ui(
        app,
        "activeSessions",
        json!({ "ids": ids }),
    )
    .await
    .map_err(|error| format!("无法确认会话是否正在运行，拒绝执行：{error}"))?;
    active_ids_from_reply(reply.approved, &reply.value)
}

/// 主窗回包解析：未批准、缺字段或字段类型错误都按失败处理，拒绝删除（宁可不删）。
fn active_ids_from_reply(approved: bool, value: &Value) -> Result<Vec<String>, String> {
    if !approved {
        return Err("无法确认会话是否正在运行，拒绝执行".into());
    }
    let list = value
        .get("activeIds")
        .and_then(Value::as_array)
        .ok_or("无法确认会话是否正在运行，拒绝执行：主窗返回结果缺少 activeIds")?;
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        let id = item
            .as_str()
            .ok_or("无法确认会话是否正在运行，拒绝执行：activeIds 含非字符串值")?;
        out.push(id.to_string());
    }
    Ok(out)
}

fn random_suffix() -> String {
    let mut bytes = [0u8; 4];
    rand::Rng::fill_bytes(&mut rand::rng(), &mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/* ---------- 定时任务 ---------- */

fn schedule_list(args: &Value) -> Result<Value, String> {
    let data = read_state("schedules")?;
    let tasks = data.get("tasks").cloned().unwrap_or(json!([]));
    let runs = data.get("runs").cloned().unwrap_or(json!([]));
    let schedule_id = opt_str(args, "scheduleId");
    let runs: Vec<Value> = runs
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|run| {
            schedule_id
                .as_deref()
                .map(|id| run.get("scheduleId").and_then(Value::as_str) == Some(id))
                .unwrap_or(true)
        })
        .collect();
    let runs_out: Vec<Value> = runs.into_iter().rev().take(MAX_RUNS_RETURNED).collect();
    Ok(json!({ "tasks": tasks, "runs": runs_out }))
}

fn schedule_save(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = opt_str(args, "id");
    let name = require_str(args, "name")?;
    let cwd = require_str(args, "cwd")?;
    let cron = require_str(args, "cron")?;
    validate_cron(&cron)?;
    let prompt = require_str(args, "prompt")?;
    let mode_arg = opt_str(args, "mode");
    if let Some(mode) = mode_arg.as_deref() {
        if !CHAT_MODES.contains(&mode) {
            return Err(format!(
                "mode 非法：{mode}（允许 {}）",
                CHAT_MODES.join(" / ")
            ));
        }
    }
    let attachments_arg = if args.get("attachments").is_some() {
        let mut list = string_list(args.get("attachments"))?;
        list.retain(|a| !a.trim().is_empty());
        Some(list)
    } else {
        None
    };
    let model_arg = opt_string_exact(args, "model").map(|value| value.trim().to_string());
    let thinking_arg = opt_string_exact(args, "thinking").map(|value| value.trim().to_string());
    let enabled_arg = opt_bool(args, "enabled");
    let last_fired_arg = args.get("lastFiredAt").and_then(Value::as_f64).map(|v| v as u64);
    let task = mutate_state(app, "schedules", |data| {
        let list = data
            .entry("tasks")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("schedules.tasks 不是数组")?;
        let existing_index = id
            .as_ref()
            .and_then(|wanted| list.iter().position(|item| item.get("id").and_then(Value::as_str) == Some(wanted.as_str())));
        let existing = existing_index.map(|index| list[index].clone());
        let task_id = id
            .clone()
            .or_else(|| existing_index.and_then(|i| list[i].get("id").and_then(Value::as_str).map(str::to_string)))
            .unwrap_or_else(|| format!("task-{}-{}", now_ms(), random_suffix()));
        let created_at = existing_index
            .and_then(|i| list[i].get("createdAt").and_then(Value::as_u64))
            .unwrap_or_else(now_ms);
        // 更新时未传的可选字段保持原值（尤其 lastFiredAt 与 enabled，重置会重复触发/误启用）
        let mode = mode_arg
            .clone()
            .or_else(|| {
                existing
                    .as_ref()
                    .and_then(|item| item.get("mode").and_then(Value::as_str).map(str::to_string))
            })
            .filter(|mode| CHAT_MODES.contains(&mode.as_str()))
            .unwrap_or_else(|| "edit".to_string());
        let attachments = attachments_arg
            .clone()
            .or_else(|| {
                existing
                    .as_ref()
                    .and_then(|item| item.get("attachments").and_then(Value::as_array))
                    .map(|list| {
                        list.iter()
                            .filter_map(|item| item.as_str().map(str::to_string))
                            .collect()
                    })
            })
            .unwrap_or_default();
        let model = model_arg
            .clone()
            .or_else(|| {
                existing
                    .as_ref()
                    .and_then(|item| item.get("model").and_then(Value::as_str).map(str::to_string))
            })
            .unwrap_or_default();
        let thinking = thinking_arg
            .clone()
            .or_else(|| {
                existing
                    .as_ref()
                    .and_then(|item| item.get("thinking").and_then(Value::as_str).map(str::to_string))
            })
            .unwrap_or_default();
        let enabled = enabled_arg
            .or_else(|| existing.as_ref().and_then(|item| item.get("enabled").and_then(Value::as_bool)))
            .unwrap_or(true);
        let last_fired_at = last_fired_arg
            .or_else(|| {
                existing
                    .as_ref()
                    .and_then(|item| item.get("lastFiredAt").and_then(Value::as_f64))
                    .map(|value| value as u64)
            })
            .unwrap_or(0);
        let task = json!({
            "id": task_id,
            "name": name,
            "cwd": cwd,
            "cron": cron,
            "prompt": prompt,
            "model": model,
            "thinking": thinking,
            "mode": mode,
            "attachments": attachments,
            "enabled": enabled,
            "createdAt": created_at,
            "lastFiredAt": last_fired_at,
        });
        match existing_index {
            Some(index) => list[index] = task.clone(),
            None => list.push(task.clone()),
        }
        Ok(task)
    })?;
    Ok(json!({ "task": task }))
}

fn schedule_delete(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    let removed = mutate_state(app, "schedules", |data| {
        let before = data
            .get("tasks")
            .and_then(Value::as_array)
            .map(|list| list.len())
            .unwrap_or(0);
        if let Some(tasks) = data.get_mut("tasks").and_then(Value::as_array_mut) {
            tasks.retain(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str()));
        }
        let after = data
            .get("tasks")
            .and_then(Value::as_array)
            .map(|list| list.len())
            .unwrap_or(0);
        if before == after {
            return Ok(false);
        }
        if let Some(runs) = data.get_mut("runs").and_then(Value::as_array_mut) {
            runs.retain(|run| run.get("scheduleId").and_then(Value::as_str) != Some(id.as_str()));
        }
        Ok(true)
    })?;
    if !removed {
        return Err(format!("未找到定时任务：{id}"));
    }
    Ok(json!({ "deleted": id }))
}

fn schedule_run(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    let data = read_state("schedules")?;
    let exists = data
        .get("tasks")
        .and_then(Value::as_array)
        .map(|list| list.iter().any(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str())))
        .unwrap_or(false);
    if !exists {
        return Err(format!("未找到定时任务：{id}"));
    }
    let _ = app.emit_to(
        "main",
        "app-control-schedule-run",
        json!({ "scheduleId": id }),
    );
    Ok(json!({ "requested": true, "scheduleId": id }))
}

/* ---------- 项目 ---------- */

fn project_rows(data: &Map<String, Value>) -> Vec<Value> {
    let mut rows: Vec<Value> = data
        .get("projects")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .map(|(path, meta)| {
                    json!({
                        "path": path,
                        "name": meta.get("name").and_then(Value::as_str).unwrap_or(""),
                        "type": meta.get("type").and_then(Value::as_str).unwrap_or("dev"),
                        "tags": meta.get("tags").cloned().unwrap_or(json!([])),
                        "archivedAt": meta.get("archivedAt").cloned().unwrap_or(Value::Null),
                        "extraDirs": meta.get("extraDirs").cloned().unwrap_or(json!([])),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    rows.sort_by(|a, b| {
        a["path"]
            .as_str()
            .unwrap_or("")
            .cmp(b["path"].as_str().unwrap_or(""))
    });
    rows
}

fn projects_list() -> Result<Value, String> {
    let data = read_state("projects")?;
    let projects = project_rows(&data);
    let archived_sessions: Vec<Value> = data
        .get("archivedSessions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|entry| {
            json!({
                "id": entry.get("id").cloned().unwrap_or(Value::Null),
                "title": entry.get("title").cloned().unwrap_or(Value::Null),
                "cwd": entry.get("cwd").cloned().unwrap_or(Value::Null),
                "archivedAt": entry.get("archivedAt").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    Ok(json!({ "projects": projects, "archivedSessions": archived_sessions }))
}

fn projects_register(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let path = require_str(args, "path")?;
    let p = Path::new(&path);
    if !p.is_absolute() {
        return Err("项目路径必须是绝对路径".into());
    }
    if !p.is_dir() {
        return Err(format!("项目目录不存在：{path}"));
    }
    let name = opt_str(args, "name");
    let kind = opt_str(args, "type").unwrap_or_else(|| "dev".to_string());
    let tags = string_list(args.get("tags"))?;
    let result = mutate_state(app, "projects", |data| {
        let projects = data
            .entry("projects")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("projects.projects 不是对象")?;
        // 与归档/删除同口径匹配已有项目键：同一目录大小写或尾斜杠不同不重复登记。
        let key = projects
            .keys()
            .find(|existing| same_workspace(existing, &path))
            .cloned()
            .unwrap_or_else(|| path.clone());
        let created = !projects.contains_key(&key);
        let restored = projects
            .get(&key)
            .and_then(|meta| meta.get("archivedAt"))
            .map(|value| !value.is_null())
            .unwrap_or(false);
        let meta = projects
            .entry(key.clone())
            .or_insert_with(|| json!({ "path": path, "type": kind }));
        if let Some(obj) = meta.as_object_mut() {
            if let Some(name) = name.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
                obj.insert("name".into(), Value::String(name.to_string()));
            }
            if created {
                obj.insert("type".into(), Value::String(kind.clone()));
            }
            if !tags.is_empty() {
                obj.insert("tags".into(), json!(tags));
            }
            obj.insert("typeChosen".into(), Value::Bool(true));
            obj.remove("archivedAt");
        }
        Ok((created, restored, key))
    })?;
    Ok(json!({ "path": result.2, "created": result.0, "restored": result.1 }))
}

fn projects_update(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let path = require_str(args, "path")?;
    let name = opt_str(args, "name");
    let kind = opt_str(args, "type");
    let tags = if args.get("tags").is_some() {
        Some(string_list(args.get("tags"))?)
    } else {
        None
    };
    mutate_state(app, "projects", |data| {
        let projects = data
            .get_mut("projects")
            .and_then(Value::as_object_mut)
            .ok_or("projects.projects 不是对象")?;
        let meta = projects
            .get_mut(&path)
            .and_then(Value::as_object_mut)
            .ok_or_else(|| format!("未登记的项目：{path}"))?;
        if let Some(name) = name.as_deref() {
            meta.insert("name".into(), Value::String(name.to_string()));
        }
        if let Some(kind) = kind.as_deref() {
            meta.insert("type".into(), Value::String(kind.to_string()));
            meta.insert("typeChosen".into(), Value::Bool(true));
        }
        if let Some(tags) = tags.as_ref() {
            meta.insert("tags".into(), json!(tags));
        }
        Ok(())
    })?;
    Ok(json!({ "updated": path }))
}

async fn projects_archive(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let path = require_str(args, "path")?;
    let exclude = string_list(args.get("excludeIds"))?;
    let exclude_set = session_id_set(&exclude);
    let sessions = scan_sessions().await?;
    let now = now_ms();
    let archived_count = mutate_state(app, "projects", |data| {
        let archived = data
            .entry("archivedSessions")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("projects.archivedSessions 不是数组")?;
        let existing: std::collections::BTreeSet<String> = archived
            .iter()
            .filter_map(|entry| entry.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut count = 0usize;
        for session in &sessions {
            if !same_workspace(&session.cwd, &path) {
                continue;
            }
            if exclude_set.contains(&session.id) || existing.contains(&session.id) {
                continue;
            }
            archived.push(json!({
                "id": session.id,
                "title": session.title,
                "cwd": session.cwd,
                "file": session.file,
                "archivedAt": now,
            }));
            count += 1;
        }
        // 与前端 archiveProject 同口径：有运行中会话被保留时不设项目标记，避免整组消失
        if exclude_set.is_empty() {
            let projects = data
                .get_mut("projects")
                .and_then(Value::as_object_mut)
                .ok_or("projects.projects 不是对象")?;
            let meta = projects
                .get_mut(&path)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| format!("未登记的项目：{path}"))?;
            meta.insert("archivedAt".into(), json!(now));
            if let Some(order) = data.get_mut("projectOrder").and_then(Value::as_array_mut) {
                order.retain(|item| item.as_str().map(|value| !same_workspace(value, &path)).unwrap_or(true));
            }
            if let Some(tag_order) = data.get_mut("tagProjectOrder").and_then(Value::as_object_mut) {
                for value in tag_order.values_mut() {
                    if let Some(list) = value.as_array_mut() {
                        list.retain(|item| {
                            item.as_str()
                                .map(|value| !same_workspace(value, &path))
                                .unwrap_or(true)
                        });
                    }
                }
            }
        }
        Ok(count)
    })?;
    Ok(json!({ "archivedSessions": archived_count, "projectArchived": exclude.is_empty() }))
}

fn projects_restore(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let path = require_str(args, "path")?;
    let restored = mutate_state(app, "projects", |data| {
        let meta = data
            .get_mut("projects")
            .and_then(Value::as_object_mut)
            .and_then(|projects| projects.get_mut(&path))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| format!("未登记的项目：{path}"))?;
        let had = meta.remove("archivedAt").is_some();
        Ok(had)
    })?;
    Ok(json!({ "restored": restored, "path": path }))
}

async fn projects_delete(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let path = require_str(args, "path")?;
    let data = read_state("projects")?;
    let meta = data
        .get("projects")
        .and_then(Value::as_object)
        .and_then(|projects| projects.get(&path))
        .ok_or_else(|| format!("未登记的项目：{path}"))?;
    let archived_at = meta
        .get("archivedAt")
        .and_then(Value::as_f64)
        .filter(|value| *value > 0.0)
        .ok_or_else(|| "只能彻底删除已归档项目：请先归档".to_string())?;
    let cutoff_sec = archived_at / 1000.0;
    let sessions = scan_sessions().await?;
    let targets: Vec<_> = sessions
        .iter()
        .filter(|session| {
            same_workspace(&session.cwd, &path)
                && !session.file.is_empty()
                && (session.modified <= cutoff_sec)
        })
        .collect();
    let ids: Vec<String> = targets.iter().map(|s| s.id.clone()).collect();
    let active = check_active_sessions(app, &ids).await?;
    if !active.is_empty() {
        return Err(format!(
            "以下会话正在运行，拒绝删除：{}",
            active.join(", ")
        ));
    }
    let files: Vec<String> = targets.iter().map(|s| s.file.clone()).collect();
    let deleted = if files.is_empty() {
        0
    } else {
        crate::sessions::delete_sessions(files.clone()).await?
    };
    if deleted != files.len() {
        return Err(format!(
            "会话文件删除不完整（{deleted}/{}），未提交回收站状态",
            files.len()
        ));
    }
    mutate_state(app, "projects", |data| {
        if let Some(list) = data.get_mut("archivedSessions").and_then(Value::as_array_mut) {
            list.retain(|entry| {
                entry
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(|cwd| !same_workspace(cwd, &path))
                    .unwrap_or(true)
            });
        }
        if let Some(projects) = data.get_mut("projects").and_then(Value::as_object_mut) {
            projects.remove(&path);
        }
        for key in ["pinnedProjects", "projectLabels", "collapsedGroups"] {
            if let Some(map) = data.get_mut(key).and_then(Value::as_object_mut) {
                map.remove(&path);
            }
        }
        if let Some(order) = data.get_mut("projectOrder").and_then(Value::as_array_mut) {
            order.retain(|item| item.as_str().map(|value| !same_workspace(value, &path)).unwrap_or(true));
        }
        if let Some(tag_order) = data.get_mut("tagProjectOrder").and_then(Value::as_object_mut) {
            for value in tag_order.values_mut() {
                if let Some(list) = value.as_array_mut() {
                    list.retain(|item| {
                        item.as_str()
                            .map(|value| !same_workspace(value, &path))
                            .unwrap_or(true)
                    });
                }
            }
        }
        Ok(())
    })?;
    Ok(json!({ "deletedFiles": deleted, "deletedSessions": ids }))
}

/* ---------- 会话 ---------- */

/// 打开会话：聚焦主窗口并转发 `notice://open-task`，主窗口工作台按路由 query 打开/恢复。
///
/// 与桌面提醒卡片点击走同一条链路；归档会话在这里直接拒绝（工作台对归档会静默
/// 跳回欢迎页，动作层要给出原因），不存在则不转发（避免工作台尝试 resume 新进程）。
async fn sessions_open(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    let archived = read_state("projects")?
        .get("archivedSessions")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .any(|entry| entry.get("id").and_then(Value::as_str) == Some(id.as_str()))
        })
        .unwrap_or(false);
    if archived {
        return Err("会话已归档：先在回收站恢复再打开".into());
    }
    let sessions = scan_sessions().await?;
    if !sessions.iter().any(|session| session.id == id) {
        return Err(format!("未找到会话：{id}"));
    }
    crate::focus_main_window(app);
    app.emit_to(
        "main",
        "notice://open-task",
        json!({ "taskId": id, "noticeId": "" }),
    )
    .map_err(|error| error.to_string())?;
    Ok(json!({ "opened": true, "id": id }))
}

async fn sessions_list(args: &Value) -> Result<Value, String> {
    let cwd = opt_str(args, "cwd");
    let query = opt_str(args, "query").map(|q| q.to_lowercase());
    let include_archived = opt_bool(args, "includeArchived").unwrap_or(false);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|v| v.clamp(1, 1000) as usize)
        .unwrap_or(200);
    let sessions = scan_sessions().await?;
    let mut rows: Vec<Value> = Vec::new();
    for session in sessions {
        if let Some(wanted) = cwd.as_deref() {
            if !same_workspace(&session.cwd, wanted) {
                continue;
            }
        }
        if let Some(q) = query.as_deref() {
            let hay = format!("{} {}", session.id, session.title).to_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        rows.push(json!({
            "id": session.id,
            "title": session.title,
            "cwd": session.cwd,
            "file": session.file,
            "modified": session.modified,
            "size": session.size,
            "model": session.model,
        }));
        if rows.len() >= limit {
            break;
        }
    }
    let mut out = json!({ "sessions": rows, "count": rows.len() });
    if include_archived {
        let data = read_state("projects")?;
        let archived: Vec<Value> = data
            .get("archivedSessions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|entry| {
                cwd.as_deref()
                    .map(|wanted| {
                        entry
                            .get("cwd")
                            .and_then(Value::as_str)
                            .map(|value| same_workspace(value, wanted))
                            .unwrap_or(false)
                    })
                    .unwrap_or(true)
            })
            .map(|entry| {
                json!({
                    "id": entry.get("id").cloned().unwrap_or(Value::Null),
                    "title": entry.get("title").cloned().unwrap_or(Value::Null),
                    "cwd": entry.get("cwd").cloned().unwrap_or(Value::Null),
                    "archivedAt": entry.get("archivedAt").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        if let Some(obj) = out.as_object_mut() {
            obj.insert("archivedSessions".into(), json!(archived));
        }
    }
    Ok(out)
}

async fn sessions_archive(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let ids = require_id_list(args)?;
    let sessions = scan_sessions().await?;
    let now = now_ms();
    let result = mutate_state(app, "projects", |data| {
        let archived = data
            .entry("archivedSessions")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("projects.archivedSessions 不是数组")?;
        let existing: std::collections::BTreeSet<String> = archived
            .iter()
            .filter_map(|entry| entry.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let mut added = Vec::new();
        let mut unknown = Vec::new();
        for id in &ids {
            if existing.contains(id) {
                continue;
            }
            let Some(session) = sessions.iter().find(|session| session.id == *id) else {
                unknown.push(id.clone());
                continue;
            };
            archived.push(json!({
                "id": session.id,
                "title": session.title,
                "cwd": session.cwd,
                "file": session.file,
                "archivedAt": now,
            }));
            added.push(id.clone());
        }
        if !unknown.is_empty() {
            return Err(format!("未找到会话：{}", unknown.join(", ")));
        }
        Ok(added)
    })?;
    Ok(json!({ "archivedIds": result }))
}

fn sessions_restore(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let ids = require_id_list(args)?;
    let set = session_id_set(&ids);
    let removed = mutate_state(app, "projects", |data| {
        let Some(archived) = data.get_mut("archivedSessions").and_then(Value::as_array_mut) else {
            return Ok(0usize);
        };
        let before = archived.len();
        archived.retain(|entry| {
            entry
                .get("id")
                .and_then(Value::as_str)
                .map(|id| !set.contains(id))
                .unwrap_or(true)
        });
        Ok(before - archived.len())
    })?;
    Ok(json!({ "restored": removed }))
}

async fn sessions_delete(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let ids = require_id_list(args)?;
    let data = read_state("projects")?;
    let mut file_by_id: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    if let Some(archived) = data.get("archivedSessions").and_then(Value::as_array) {
        for entry in archived {
            if let (Some(id), Some(file)) = (
                entry.get("id").and_then(Value::as_str),
                entry.get("file").and_then(Value::as_str),
            ) {
                if ids.iter().any(|wanted| wanted == id) && !file.is_empty() {
                    file_by_id.insert(id.to_string(), file.to_string());
                }
            }
        }
    }
    if file_by_id.len() < ids.len() {
        let sessions = scan_sessions().await?;
        for id in &ids {
            if file_by_id.contains_key(id) {
                continue;
            }
            if let Some(session) = sessions.iter().find(|session| session.id == *id) {
                if !session.file.is_empty() {
                    file_by_id.insert(id.clone(), session.file.clone());
                }
            }
        }
    }
    let missing: Vec<&String> = ids.iter().filter(|id| !file_by_id.contains_key(*id)).collect();
    if !missing.is_empty() {
        let names: Vec<&str> = missing.into_iter().map(String::as_str).collect();
        return Err(format!("未找到会话文件：{}", names.join(", ")));
    }
    let active = check_active_sessions(app, &ids).await?;
    if !active.is_empty() {
        return Err(format!(
            "以下会话正在运行，拒绝删除：{}",
            active.join(", ")
        ));
    }
    let files: Vec<String> = file_by_id.values().cloned().collect();
    let deleted = crate::sessions::delete_sessions(files.clone()).await?;
    if deleted != files.len() {
        return Err(format!(
            "会话文件删除不完整（{deleted}/{}），未提交回收站状态",
            files.len()
        ));
    }
    let set = session_id_set(&ids);
    mutate_state(app, "projects", |data| {
        if let Some(archived) = data.get_mut("archivedSessions").and_then(Value::as_array_mut) {
            archived.retain(|entry| {
                entry
                    .get("id")
                    .and_then(Value::as_str)
                    .map(|id| !set.contains(id))
                    .unwrap_or(true)
            });
        }
        for key in ["sessionNames", "sessionPersonas", "pinnedSessions", "sessionLabels"] {
            if let Some(map) = data.get_mut(key).and_then(Value::as_object_mut) {
                for id in &ids {
                    map.remove(id);
                }
            }
        }
        Ok(())
    })?;
    Ok(json!({ "deletedFiles": deleted, "deletedIds": ids }))
}

/* ---------- 流程库（技能类） ---------- */

fn flows_list(args: &Value) -> Result<Value, String> {
    let data = read_state("flow-library")?;
    let kind = opt_str(args, "kind");
    let keyword = opt_str(args, "keyword").map(|q| q.to_lowercase());
    let entries: Vec<Value> = data
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| {
            if let Some(kind) = kind.as_deref() {
                if entry.get("kind").and_then(Value::as_str) != Some(kind) {
                    return false;
                }
            }
            if let Some(q) = keyword.as_deref() {
                let hay = format!(
                    "{} {} {}",
                    entry.get("name").and_then(Value::as_str).unwrap_or(""),
                    entry.get("title").and_then(Value::as_str).unwrap_or(""),
                    entry.get("description").and_then(Value::as_str).unwrap_or("")
                )
                .to_lowercase();
                if !hay.contains(q) {
                    return false;
                }
            }
            true
        })
        .take(MAX_FLOW_ENTRIES)
        .collect();
    Ok(json!({ "entries": entries }))
}

async fn flows_save(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let content = require_str(args, "content")?;
    let hidden = opt_bool(args, "hidden");
    let scope = opt_str(args, "scope").unwrap_or_else(|| "user".to_string());
    if scope != "user" && scope != "project" {
        return Err("scope 只能是 user 或 project".into());
    }
    let cwd = opt_str(args, "cwd");
    if scope == "project" && cwd.is_none() {
        return Err("scope=project 时必须提供 cwd".into());
    }
    // 更新已有技能未传 description 时保留原描述，避免空串覆盖 frontmatter。
    let mut description = opt_str(args, "description");
    if description.is_none() {
        if let Ok(snapshot) = crate::capabilities::list_capabilities(app.clone(), cwd.clone()).await {
            description = snapshot
                .skills
                .into_iter()
                .find(|skill| skill.name == name && skill.source == scope)
                .map(|skill| skill.description);
        }
    }
    let description = description.unwrap_or_default();
    crate::capabilities::save_skill(
        name.clone(),
        description.clone(),
        content,
        hidden,
        Some(scope.clone()),
        cwd.clone(),
    )
    .await?;
    let now = now_ms();
    let scope_key = if scope == "project" {
        cwd.clone().unwrap_or_default()
    } else {
        "user".to_string()
    };
    let id = format!("skill:{scope_key}:{name}");
    let entry = mutate_state(app, "flow-library", |data| {
        if let Some(dismissed) = data.get_mut("dismissed").and_then(Value::as_array_mut) {
            dismissed.retain(|item| item.as_str() != Some(id.as_str()));
        }
        let entries = data
            .entry("entries")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("flow-library.entries 不是数组")?;
        let existing_index = entries
            .iter()
            .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()));
        let created_at = existing_index
            .and_then(|i| entries[i].get("createdAt").and_then(Value::as_u64))
            .unwrap_or(now);
        let title = existing_index
            .and_then(|i| entries[i].get("title").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| name.clone());
        let tags = existing_index
            .and_then(|i| entries[i].get("tags").cloned())
            .unwrap_or_else(|| json!([]));
        let uses = existing_index
            .and_then(|i| entries[i].get("uses").and_then(Value::as_u64))
            .unwrap_or(0);
        let last_used_at = existing_index
            .and_then(|i| entries[i].get("lastUsedAt").and_then(Value::as_u64))
            .unwrap_or(0);
        let path = existing_index
            .and_then(|i| entries[i].get("path").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_default();
        let entry = json!({
            "id": id,
            "kind": "skill",
            "name": name,
            "title": title,
            "description": description,
            "scope": scope,
            "cwd": if scope == "project" { cwd.clone().unwrap_or_default() } else { String::new() },
            "hidden": hidden.unwrap_or(false),
            "source": "adopted",
            "path": path,
            "missing": false,
            "disabled": false,
            "tags": tags,
            "uses": uses,
            "lastUsedAt": last_used_at,
            "createdAt": created_at,
            "updatedAt": now,
        });
        match existing_index {
            Some(index) => entries[index] = entry.clone(),
            None => entries.push(entry.clone()),
        }
        Ok(entry)
    })?;
    Ok(json!({ "entry": entry }))
}

/* ---------- 供应商与模型 ---------- */

async fn providers_list() -> Result<Value, String> {
    let snapshot = crate::models::read_models_config().await?;
    let providers: Vec<Value> = snapshot
        .providers
        .iter()
        .map(|provider| {
            let models: Vec<Value> = provider
                .models
                .iter()
                .map(|model| {
                    json!({
                        "id": model.id,
                        "alias": model.alias,
                        "name": model.name,
                        "contextWindow": model.context_window,
                        "maxTokens": model.max_tokens,
                        "reasoning": model.reasoning,
                        "supportsTools": model.supports_tools,
                    })
                })
                .collect();
            json!({
                "id": provider.id,
                "alias": provider.alias,
                "baseUrl": provider.base_url,
                "api": provider.api,
                "auth": provider.auth,
                "apiKeyConfigured": !provider.api_key.trim().is_empty(),
                "models": models,
            })
        })
        .collect();
    Ok(json!({ "path": snapshot.path, "providers": providers }))
}

fn parse_models_arg(args: &Value) -> Result<Vec<crate::models::CustomModelEntry>, String> {
    let Some(value) = args.get("models") else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let list = value.as_array().ok_or("models 必须是数组")?;
    let mut out = Vec::with_capacity(list.len());
    for item in list {
        let obj = item.as_object().ok_or("models 元素必须是对象")?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or("models 元素需要 id")?;
        let mut entry = crate::models::CustomModelEntry {
            id: id.to_string(),
            ..Default::default()
        };
        if let Some(alias) = obj.get("alias").and_then(Value::as_str) {
            entry.alias = alias.to_string();
        }
        if let Some(name) = obj.get("name").and_then(Value::as_str) {
            entry.name = name.to_string();
        }
        if let Some(value) = obj.get("contextWindow").and_then(Value::as_u64) {
            entry.context_window = value;
        }
        if let Some(value) = obj.get("maxTokens").and_then(Value::as_u64) {
            entry.max_tokens = value;
        }
        if let Some(value) = obj.get("reasoning").and_then(Value::as_bool) {
            entry.reasoning = value;
        }
        if let Some(value) = obj.get("supportsTools").and_then(Value::as_bool) {
            entry.supports_tools = value;
        }
        if let Some(value) = obj.get("thinking") {
            if !value.is_null() {
                entry.thinking = Some(value.clone());
            }
        }
        if let Some(value) = obj.get("input").and_then(Value::as_array) {
            entry.input = value
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
        }
        if let Some(api) = obj.get("api").and_then(Value::as_str).filter(|v| !v.trim().is_empty()) {
            entry.api = Some(api.trim().to_string());
        }
        out.push(entry);
    }
    Ok(out)
}

async fn providers_save(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    if args
        .get("apiKey")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        return Err("不要在工具参数里提供密钥；密钥由桌面端原生输入框收集".into());
    }
    let snapshot = crate::models::read_models_config().await?;
    let existing = snapshot.providers.iter().find(|p| p.id == id);
    let prompt_key = opt_bool(args, "promptKey").unwrap_or(false);
    let skip_key = opt_bool(args, "skipKey").unwrap_or(false);
    let auth = opt_str(args, "auth");
    let mut api_key = if prompt_key {
        String::new()
    } else {
        existing
            .map(|p| p.api_key.clone())
            .unwrap_or_default()
    };
    if prompt_key
        || (api_key.trim().is_empty()
            && !skip_key
            && auth.as_deref() != Some("none"))
    {
        let reply = crate::app_actions::request_ui(
            app,
            "secret",
            json!({
                "action": "providers.save",
                "providerId": id,
                "message": format!("请输入供应商 {id} 的 API Key。密钥只写入本机配置，不会进入对话或日志。"),
            }),
        )
        .await?;
        if !reply.approved {
            return Err("用户取消了密钥输入".into());
        }
        let secret = reply
            .value
            .get("secret")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if secret.is_empty() {
            return Err("未输入 API Key".into());
        }
        api_key = secret.to_string();
    }
    let mut alias = opt_str(args, "alias").unwrap_or_default();
    if alias.is_empty() {
        if let Some(existing) = existing {
            alias = existing.alias.clone();
        }
    }
    let base_url = opt_str(args, "baseUrl")
        .or_else(|| existing.map(|p| p.base_url.clone()))
        .unwrap_or_default();
    let api = opt_str(args, "api")
        .or_else(|| existing.map(|p| p.api.clone()))
        .unwrap_or_default();
    let auth_header = opt_bool(args, "authHeader")
        .or_else(|| existing.map(|p| p.auth_header))
        .unwrap_or(false);
    let headers: BTreeMap<String, String> = match args.get("headers") {
        Some(value) => value
            .as_object()
            .map(|map| {
                map.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default(),
        None => existing.map(|p| p.headers.clone()).unwrap_or_default(),
    };
    let models = if args.get("models").is_some() {
        parse_models_arg(args)?
    } else {
        existing.map(|p| p.models.clone()).unwrap_or_default()
    };
    let entry = crate::models::CustomProviderEntry {
        id: id.clone(),
        alias,
        base_url,
        api_key: api_key.clone(),
        api,
        auth_header,
        auth: auth.or_else(|| existing.and_then(|p| p.auth.clone())),
        headers,
        models,
    };
    crate::models::save_models_provider(entry).await?;
    Ok(json!({
        "id": id,
        "keyConfigured": !api_key.trim().is_empty(),
        "saved": true,
    }))
}

async fn providers_delete(args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    crate::models::delete_models_provider(id.clone()).await?;
    Ok(json!({ "deleted": id }))
}

async fn models_list(args: &Value) -> Result<Value, String> {
    let cwd = opt_str(args, "cwd");
    let provider = opt_str(args, "provider").map(|p| p.to_lowercase());
    let keyword = opt_str(args, "keyword").map(|q| q.to_lowercase());
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|v| v.clamp(1, 500) as usize)
        .unwrap_or(100);
    let catalog = crate::models::list_omp_models(cwd).await?;
    let total = catalog.len();
    let mut rows = Vec::new();
    for model in catalog {
        if let Some(p) = provider.as_deref() {
            if model.provider.to_lowercase() != p {
                continue;
            }
        }
        if let Some(q) = keyword.as_deref() {
            let hay = format!("{} {} {}", model.provider, model.id, model.name).to_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        rows.push(json!({
            "provider": model.provider,
            "id": model.id,
            "selector": model.selector,
            "name": model.name,
            "kind": model.kind,
            "contextWindow": model.context_window,
            "maxTokens": model.max_tokens,
            "reasoning": model.reasoning,
            "supportsTools": true,
        }));
        if rows.len() >= limit {
            break;
        }
    }
    Ok(json!({ "models": rows, "returned": rows.len(), "total": total }))
}

async fn models_set_roles(args: &Value) -> Result<Value, String> {
    let Some(roles_value) = args.get("roles").and_then(Value::as_object) else {
        return Err("roles 必须是「角色名 -> 模型选择器」的对象".into());
    };
    let mut roles: BTreeMap<String, String> = BTreeMap::new();
    for (role, selector) in roles_value {
        let Some(selector) = selector.as_str().map(str::trim).filter(|v| !v.is_empty()) else {
            return Err(format!("角色 {role} 的模型选择器必须是非空字符串"));
        };
        roles.insert(role.trim().to_string(), selector.to_string());
    }
    if roles.is_empty() {
        return Err("roles 不能为空".into());
    }
    let patch = crate::omp_config::OmpConfigPatch {
        model_roles: Some(roles),
        ..Default::default()
    };
    let snapshot = crate::omp_config::save_omp_config(patch, None).await?;
    Ok(json!({ "roles": snapshot.model_roles }))
}

async fn skills_list(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let cwd = opt_str(args, "cwd");
    let snapshot = crate::capabilities::list_capabilities(app.clone(), cwd).await?;
    let skills = serde_json::to_value(&snapshot.skills).map_err(|e| format!("序列化技能清单失败：{e}"))?;
    let commands = serde_json::to_value(&snapshot.commands).map_err(|e| format!("序列化命令清单失败：{e}"))?;
    Ok(json!({ "skills": skills, "commands": commands }))
}

fn require_bool(args: &Value, key: &str) -> Result<bool, String> {
    args.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("缺少布尔参数 {key}"))
}

fn opt_string_exact(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string)
}

fn opt_string_vec(args: &Value, key: &str) -> Result<Option<Vec<String>>, String> {
    match args.get(key) {
        Some(value) if !value.is_null() => Ok(Some(string_list(Some(value))?)),
        _ => Ok(None),
    }
}

fn to_json<T: serde::Serialize>(value: &T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| format!("序列化结果失败：{error}"))
}

fn config_view(snapshot: crate::omp_config::OmpConfigSnapshot) -> Value {
    json!({
        "path": snapshot.path,
        "exists": snapshot.exists,
        "modelRoles": snapshot.model_roles,
        "modelRoleStorage": snapshot.model_role_storage,
        "themeDark": snapshot.theme_dark,
        "themeLight": snapshot.theme_light,
        "symbolPreset": snapshot.symbol_preset,
        "memoryBackend": snapshot.memory_backend,
        "approvalMode": snapshot.approval_mode,
        "marketplaceAutoUpdate": snapshot.marketplace_auto_update,
        "startupQuiet": snapshot.startup_quiet,
        "startupShowSplash": snapshot.startup_show_splash,
        "webSearchEnabled": snapshot.web_search_enabled,
        "enabledModels": snapshot.enabled_models,
        "taskMaxConcurrency": snapshot.task_max_concurrency,
        "taskPerCallModel": snapshot.task_per_call_model,
        "taskMaxEffort": snapshot.task_max_effort,
        "hindsightGlobalScope": snapshot.hindsight_global_scope,
        "btwInject": snapshot.btw_inject,
        "composerPredictionAlternatives": snapshot.composer_prediction_alternatives,
        "updateAuto": snapshot.update_auto,
    })
}

async fn capabilities_list(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let snapshot = crate::capabilities::list_capabilities(app.clone(), opt_str(args, "cwd")).await?;
    to_json(&snapshot)
}

async fn skills_delete(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let dir = require_str(args, "dir")?;
    crate::capabilities::delete_skill(app.clone(), dir.clone(), opt_str(args, "cwd")).await?;
    Ok(json!({ "deleted": dir }))
}

async fn skills_set_enabled(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let enabled = require_bool(args, "enabled")?;
    crate::capabilities::set_skill_enabled(name.clone(), enabled).await?;
    Ok(json!({ "name": name, "enabled": enabled }))
}

async fn skills_rollback(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let backup = require_str(args, "backup")?;
    crate::capabilities::skill_restore_backup(name.clone(), backup.clone(), opt_str(args, "cwd")).await?;
    Ok(json!({ "name": name, "restored": backup }))
}

async fn skills_read(args: &Value) -> Result<Value, String> {
    let path = require_str(args, "path")?;
    let content = crate::capabilities::read_capability_file(path.clone(), opt_str(args, "cwd")).await?;
    Ok(json!({ "path": path, "content": content }))
}

async fn resources_delete(args: &Value) -> Result<Value, String> {
    let path = require_str(args, "path")?;
    crate::capabilities::delete_resource(path.clone(), opt_str(args, "cwd")).await?;
    Ok(json!({ "deleted": path }))
}

async fn resources_set_enabled(args: &Value) -> Result<Value, String> {
    let id = require_str(args, "extensionId")?;
    let enabled = require_bool(args, "enabled")?;
    crate::capabilities::set_resource_enabled(id.clone(), enabled).await?;
    Ok(json!({ "extensionId": id, "enabled": enabled }))
}

async fn commands_save(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let content = require_str(args, "content")?;
    let scope = opt_str(args, "scope");
    let cwd = opt_str(args, "cwd");
    let mut description = opt_str(args, "description");
    let mut hint = opt_str(args, "argumentHint");
    if description.is_none() || hint.is_none() {
        if let Ok(snapshot) = crate::capabilities::list_capabilities(app.clone(), cwd.clone()).await {
            let source = scope.as_deref().unwrap_or("user");
            if let Some(existing) = snapshot
                .commands
                .into_iter()
                .find(|item| item.name == name && item.source == source)
            {
                if description.is_none() {
                    description = Some(existing.description);
                }
                if hint.is_none() {
                    hint = Some(existing.argument_hint);
                }
            }
        }
    }
    crate::capabilities::save_command(
        name.clone(),
        description.unwrap_or_default(),
        hint.unwrap_or_default(),
        content,
        scope,
        cwd,
    )
    .await?;
    Ok(json!({ "name": name, "saved": true }))
}

async fn hooks_save(args: &Value) -> Result<Value, String> {
    let hook_type = require_str(args, "hookType")?;
    let tool = require_str(args, "tool")?;
    let content = require_str(args, "content")?;
    crate::capabilities::save_hook(
        hook_type.clone(), tool.clone(), content, opt_str(args, "scope"), opt_str(args, "cwd"),
    )
    .await?;
    Ok(json!({ "hookType": hook_type, "tool": tool, "saved": true }))
}

async fn tools_save(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let kind = require_str(args, "kind")?;
    let content = require_str(args, "content")?;
    let scope = opt_str(args, "scope");
    let cwd = opt_str(args, "cwd");
    let mut description = opt_str(args, "description");
    if description.is_none() {
        if let Ok(snapshot) = crate::capabilities::list_capabilities(app.clone(), cwd.clone()).await {
            let source = scope.as_deref().unwrap_or("user");
            description = snapshot
                .tools
                .into_iter()
                .find(|item| item.name == name && item.source == source)
                .map(|item| item.description);
        }
    }
    crate::capabilities::save_tool(
        name.clone(),
        kind.clone(),
        description.unwrap_or_default(),
        content,
        scope,
        cwd,
    )
    .await?;
    Ok(json!({ "name": name, "kind": kind, "saved": true }))
}

async fn subagents_save(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let description = require_str(args, "description")?;
    let system_prompt = require_str(args, "systemPrompt")?;
    crate::capabilities::save_subagent(
        name.clone(),
        description,
        opt_string_vec(args, "tools")?,
        opt_str(args, "model"),
        opt_str(args, "thinkingLevel"),
        opt_str(args, "spawns"),
        opt_str(args, "mcp"),
        opt_str(args, "skills"),
        system_prompt,
    )
    .await?;
    Ok(json!({ "name": name, "saved": true }))
}

async fn subagents_delete(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    crate::capabilities::delete_subagent(name.clone()).await?;
    Ok(json!({ "deleted": name }))
}

async fn subagents_set_enabled(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let enabled = require_bool(args, "enabled")?;
    crate::capabilities::set_subagent_enabled(name.clone(), enabled).await?;
    Ok(json!({ "name": name, "enabled": enabled }))
}

async fn subagents_set_model(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let model = opt_str(args, "model");
    crate::capabilities::set_subagent_model_override(name.clone(), model.clone()).await?;
    Ok(json!({ "name": name, "model": model }))
}

/// 工作区目录参数校验（MCP 项目级路径会拼 `.omp/mcp.json` 并落盘）：
/// 必须是已存在的绝对目录，与 save_skill_impl / resource_target_dir 同口径。
fn validate_optional_workspace(cwd: Option<String>) -> Result<Option<String>, String> {
    match cwd {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            let path = Path::new(trimmed);
            if !path.is_absolute() {
                return Err(format!("工作区必须是绝对路径：{trimmed}"));
            }
            if !path.is_dir() {
                return Err(format!("工作区目录不存在或不可访问：{trimmed}"));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

async fn mcp_save(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let transport = require_str(args, "transport")?;
    let arguments = opt_string_vec(args, "arguments")?;
    let scope = opt_str(args, "scope");
    let cwd = validate_optional_workspace(opt_str(args, "cwd"))?;
    if scope.as_deref() == Some("project") && cwd.is_none() {
        return Err("项目级 MCP 需要先选定工作区".into());
    }
    crate::capabilities::save_mcp_server(
        name.clone(),
        transport,
        opt_str(args, "command"),
        arguments,
        opt_str(args, "url"),
        None,
        None,
        scope,
        cwd,
    )
    .await?;
    Ok(json!({ "name": name, "saved": true }))
}

async fn mcp_delete(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let cwd = validate_optional_workspace(opt_str(args, "cwd"))?;
    crate::capabilities::delete_mcp_server(name.clone(), cwd).await?;
    Ok(json!({ "deleted": name }))
}

async fn mcp_set_enabled(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let enabled = require_bool(args, "enabled")?;
    let cwd = validate_optional_workspace(opt_str(args, "cwd"))?;
    crate::capabilities::set_mcp_enabled(name.clone(), enabled, cwd).await?;
    Ok(json!({ "name": name, "enabled": enabled }))
}

fn context_meta(entry: &crate::context_files::ContextFileEntry) -> Value {
    json!({
        "kind": entry.kind,
        "scope": entry.scope,
        "exists": entry.exists,
        "readable": entry.readable,
        "path": entry.path,
        "revision": entry.revision,
    })
}

async fn context_list(args: &Value) -> Result<Value, String> {
    let entries = crate::context_files::list_context_files(opt_str(args, "cwd")).await?;
    let rows: Vec<Value> = entries.iter().map(context_meta).collect();
    Ok(json!({ "entries": rows }))
}

async fn context_read(args: &Value) -> Result<Value, String> {
    let kind = require_str(args, "kind")?;
    let scope = opt_str(args, "scope").unwrap_or_else(|| "user".to_string());
    let entries = crate::context_files::list_context_files(opt_str(args, "cwd")).await?;
    let entry = entries
        .into_iter()
        .find(|item| item.kind == kind && item.scope == scope)
        .ok_or_else(|| format!("未找到上下文文件：{kind}（{scope}）"))?;
    Ok(json!({
        "kind": entry.kind,
        "scope": entry.scope,
        "exists": entry.exists,
        "readable": entry.readable,
        "path": entry.path,
        "revision": entry.revision,
        "content": entry.content,
    }))
}

async fn context_save(args: &Value) -> Result<Value, String> {
    let kind = require_str(args, "kind")?;
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .ok_or("缺少 content")?
        .to_string();
    let entry = crate::context_files::save_context_file(
        kind,
        opt_str(args, "scope"),
        content,
        opt_str(args, "cwd"),
        opt_str(args, "baseRevision"),
    )
    .await?;
    Ok(context_meta(&entry))
}

async fn context_backups_list(args: &Value) -> Result<Value, String> {
    let kind = require_str(args, "kind")?;
    let backups = crate::context_files::list_context_backups(
        kind, opt_str(args, "scope"), opt_str(args, "cwd"),
    )
    .await?;
    to_json(&backups)
}

async fn context_backups_read(args: &Value) -> Result<Value, String> {
    let kind = require_str(args, "kind")?;
    let backup = require_str(args, "backup")?;
    let content = crate::context_files::read_context_backup(
        kind, opt_str(args, "scope"), backup.clone(), opt_str(args, "cwd"),
    )
    .await?;
    Ok(json!({ "backup": backup, "content": content }))
}

async fn context_backups_restore(args: &Value) -> Result<Value, String> {
    let kind = require_str(args, "kind")?;
    let backup = require_str(args, "backup")?;
    let entry = crate::context_files::restore_context_backup(
        kind, opt_str(args, "scope"), backup, opt_str(args, "cwd"),
    )
    .await?;
    Ok(context_meta(&entry))
}

async fn context_backups_prune(args: &Value) -> Result<Value, String> {
    let kind = require_str(args, "kind")?;
    let pruned = crate::context_files::prune_context_backups(
        kind, opt_str(args, "scope"), opt_str(args, "cwd"),
    )
    .await?;
    Ok(json!({ "pruned": pruned }))
}

async fn evolution_status_handler(app: &AppHandle) -> Result<Value, String> {
    let status = crate::evolution::evolution_status(app.clone()).await?;
    to_json(&status)
}

async fn evolution_suggestions(app: &AppHandle) -> Result<Value, String> {
    let file = crate::evolution::evolution_list_suggestions(app.clone()).await?;
    to_json(&file)
}

async fn evolution_set_enabled(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let enabled = require_bool(args, "enabled")?;
    crate::evolution::evolution_set_enabled(app.clone(), enabled).await?;
    Ok(json!({ "enabled": enabled }))
}

async fn evolution_scan_handler(app: &AppHandle) -> Result<Value, String> {
    let result = crate::evolution::evolution_scan(app.clone()).await?;
    to_json(&result)
}

async fn evolution_apply_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    let entry = crate::evolution::evolution_apply(
        app.clone(),
        id.clone(),
        opt_str(args, "cwd"),
        opt_str(args, "textOverride"),
    )
    .await?;
    Ok(json!({ "id": id, "entry": context_meta(&entry) }))
}

async fn evolution_reject_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    crate::evolution::evolution_reject(app.clone(), id.clone()).await?;
    Ok(json!({ "rejected": id }))
}

async fn workflows_list(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let saved = crate::workflow::workflow_list_saved(app.clone(), opt_str(args, "cwd")).await?;
    to_json(&saved)
}

async fn workflows_get(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let cwd = require_str(args, "cwd")?;
    let id = require_str(args, "id")?;
    let saved = crate::workflow::workflow_get_saved(app.clone(), cwd, id).await?;
    to_json(&saved)
}

async fn workflows_save(args: &Value) -> Result<Value, String> {
    let cwd = require_str(args, "cwd")?;
    let definition = args
        .get("definition")
        .cloned()
        .ok_or("缺少 definition")?;
    let saved = crate::workflow::workflow_save_saved(cwd, definition, opt_str(args, "scope")).await?;
    to_json(&saved)
}

async fn workflows_delete(args: &Value) -> Result<Value, String> {
    let cwd = require_str(args, "cwd")?;
    let id = require_str(args, "id")?;
    crate::workflow::workflow_delete_saved(cwd, id.clone(), opt_str(args, "scope")).await?;
    Ok(json!({ "deleted": id }))
}

async fn workflows_start(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let cwd = require_str(args, "cwd")?;
    let definition_id = require_str(args, "definitionId")?;
    let run_args = args.get("args").cloned().unwrap_or_else(|| json!({}));
    let run_id = crate::workflow::workflow_start(app.clone(), cwd, definition_id, run_args, None).await?;
    Ok(json!({ "runId": run_id }))
}

async fn workflows_runs(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let runs = crate::workflow::workflow_list_runs(app.clone(), opt_str(args, "cwd")).await?;
    to_json(&runs)
}

async fn workflows_get_run(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let cwd = require_str(args, "cwd")?;
    let run_id = require_str(args, "runId")?;
    let run = crate::workflow::workflow_get_run(app.clone(), cwd, run_id).await?;
    to_json(&run)
}

async fn workflows_stop(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let cwd = require_str(args, "cwd")?;
    let run_id = require_str(args, "runId")?;
    crate::workflow::workflow_stop(app.clone(), cwd, run_id.clone()).await?;
    Ok(json!({ "stopped": run_id }))
}

async fn workflows_resume(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let cwd = require_str(args, "cwd")?;
    let run_id = require_str(args, "runId")?;
    let resumed = crate::workflow::workflow_resume(app.clone(), cwd, run_id, None).await?;
    Ok(json!({ "runId": resumed }))
}

async fn config_read(args: &Value) -> Result<Value, String> {
    let snapshot = crate::omp_config::read_omp_config(opt_str(args, "cwd")).await?;
    Ok(config_view(snapshot))
}

async fn config_patch(args: &Value) -> Result<Value, String> {
    let mut patch = crate::omp_config::OmpConfigPatch::default();
    patch.theme_dark = opt_string_exact(args, "themeDark");
    patch.theme_light = opt_string_exact(args, "themeLight");
    patch.symbol_preset = opt_string_exact(args, "symbolPreset");
    patch.memory_backend = opt_string_exact(args, "memoryBackend");
    patch.approval_mode = opt_string_exact(args, "approvalMode");
    patch.marketplace_auto_update = opt_string_exact(args, "marketplaceAutoUpdate");
    patch.startup_quiet = args.get("startupQuiet").and_then(Value::as_bool);
    patch.startup_show_splash = args.get("startupShowSplash").and_then(Value::as_bool);
    patch.web_search_enabled = args.get("webSearchEnabled").and_then(Value::as_bool);
    patch.enabled_models = if args.get("enabledModels").is_some() {
        Some(string_list(args.get("enabledModels"))?)
    } else {
        None
    };
    patch.task_per_call_model = opt_string_exact(args, "taskPerCallModel");
    patch.task_max_effort = opt_string_exact(args, "taskMaxEffort");
    let snapshot = crate::omp_config::save_omp_config(patch, None).await?;
    Ok(config_view(snapshot))
}

async fn config_entries_list(args: &Value) -> Result<Value, String> {
    let entries = crate::omp_config::list_omp_config_entries(opt_str(args, "cwd")).await?;
    to_json(&entries)
}

pub(crate) fn is_secret_config_key(key: &str) -> bool {
    let lower = key.to_lowercase();
    ["apikey", "api_key", "api-key", "token", "secret", "password", "authorization", "cookie", "credential", "privatekey", "private_key", "private-key", "x-auth"]
        .iter()
        .any(|needle| lower.contains(needle))
}

async fn config_entries_set(args: &Value) -> Result<Value, String> {
    let list = args
        .get("entries")
        .and_then(Value::as_array)
        .ok_or("entries 必须是数组")?;
    if list.is_empty() {
        return Err("entries 不能为空".into());
    }
    let mut patches = Vec::with_capacity(list.len());
    for item in list {
        let obj = item.as_object().ok_or("entries 元素必须是对象")?;
        let key = obj
            .get("key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("entries 元素缺少 key")?
            .to_string();
        // 敏感项仅允许清空/删除（value 缺省、null 或空串）；写值一律拒绝。
        let deleting = match obj.get("value") {
            None | Some(Value::Null) => true,
            Some(Value::String(text)) => text.trim().is_empty(),
            _ => false,
        };
        if is_secret_config_key(&key) && !deleting {
            return Err(format!("设置项 {key} 属于凭据/密钥类，不允许经模型写入（仅允许清空/删除），请在设置界面修改"));
        }
        let kind = obj
            .get("kind")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or("entries 元素缺少 kind")?
            .to_string();
        let value = match obj.get("value") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) => Some(text.clone()),
            Some(other) => Some(other.to_string()),
        };
        patches.push(crate::omp_config::OmpConfigEntryPatch {
            key,
            kind,
            value,
            redacted: false,
        });
    }
    let snapshot =
        crate::omp_config::save_omp_config_entries(patches, opt_str(args, "cwd")).await?;
    Ok(config_view(snapshot))
}

async fn usage_get() -> Result<Value, String> {
    let stats = crate::usage::get_usage_stats().await?;
    to_json(&stats)
}

async fn omp_info() -> Result<Value, String> {
    let info = crate::info::get_omp_info().await;
    to_json(&info)
}

async fn omp_check() -> Result<Value, String> {
    let status = crate::omp_env::check_omp_install().await;
    to_json(&status)
}

async fn omp_gc_preview(args: &Value) -> Result<Value, String> {
    let flags = string_list(args.get("flags"))?;
    let result = crate::omp_env::omp_gc_preview(flags).await?;
    to_json(&result)
}

async fn omp_gc_apply(args: &Value) -> Result<Value, String> {
    let flags = string_list(args.get("flags"))?;
    let result = crate::omp_env::omp_gc_apply(flags).await?;
    to_json(&result)
}

async fn autostart_get(app: &AppHandle) -> Result<Value, String> {
    let enabled = crate::system::autostart_enabled(app.clone()).await;
    Ok(json!({ "enabled": enabled }))
}

async fn autostart_set(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let enabled = require_bool(args, "enabled")?;
    crate::system::autostart_set(app.clone(), enabled).await?;
    Ok(json!({ "enabled": enabled }))
}

fn proxy_status() -> Value {
    let settings = crate::proxy::proxy_settings_get();
    json!({
        "enabled": settings.enabled,
        "scheme": settings.scheme,
        "host": settings.host,
        "port": settings.port,
        "usernameConfigured": !settings.username.trim().is_empty(),
        "passwordConfigured": !settings.password.is_empty(),
    })
}

async fn logs_tail(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let bytes = args.get("bytes").and_then(Value::as_u64);
    let tail = crate::logging::app_log_tail(app.clone(), bytes).await?;
    to_json(&tail)
}

async fn remote_hosts_list(app: &AppHandle) -> Result<Value, String> {
    let hosts = crate::remote_host::remote_host_list(app.clone()).await?;
    to_json(&hosts)
}

async fn plugins_list() -> Result<Value, String> {
    let list = crate::plugins::list_plugins().await;
    to_json(&list)
}

async fn plugins_install(args: &Value) -> Result<Value, String> {
    let target = require_str(args, "target")?;
    let force = opt_bool(args, "force").unwrap_or(false);
    let result = crate::plugins::plugin_install(target, opt_str(args, "scope"), force).await?;
    to_json(&result)
}

async fn plugins_uninstall(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let result = crate::plugins::plugin_uninstall(name, opt_str(args, "scope")).await?;
    to_json(&result)
}

async fn plugins_set_enabled(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let enabled = require_bool(args, "enabled")?;
    let result = crate::plugins::plugin_set_enabled(
        app.clone(),
        name,
        enabled,
        opt_str(args, "scope"),
    )
    .await?;
    to_json(&result)
}

async fn resolve_session_file(data: &Map<String, Value>, ids: &[String]) -> Result<std::collections::BTreeMap<String, String>, String> {
    let mut file_by_id: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    if let Some(archived) = data.get("archivedSessions").and_then(Value::as_array) {
        for entry in archived {
            if let (Some(id), Some(file)) = (
                entry.get("id").and_then(Value::as_str),
                entry.get("file").and_then(Value::as_str),
            ) {
                if ids.iter().any(|wanted| wanted == id) && !file.is_empty() {
                    file_by_id.insert(id.to_string(), file.to_string());
                }
            }
        }
    }
    if file_by_id.len() < ids.len() {
        let sessions = scan_sessions().await?;
        for id in ids {
            if file_by_id.contains_key(id) {
                continue;
            }
            if let Some(session) = sessions.iter().find(|session| session.id == *id) {
                if !session.file.is_empty() {
                    file_by_id.insert(id.clone(), session.file.clone());
                }
            }
        }
    }
    Ok(file_by_id)
}

async fn sessions_copy(args: &Value) -> Result<Value, String> {
    let ids = require_id_list(args)?;
    if ids.len() != 1 {
        return Err("sessions.copy 一次只复制一条会话，请传单个 id".into());
    }
    let id = &ids[0];
    let data = read_state("projects")?;
    let files = resolve_session_file(&data, &ids).await?;
    let file = files.get(id).ok_or_else(|| format!("未找到会话文件：{id}"))?;
    let meta = crate::sessions::copy_session(file.clone()).await?;
    to_json(&meta)
}

fn flows_dismiss(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    mutate_state(app, "flow-library", |data| {
        let dismissed = data
            .entry("dismissed")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("flow-library.dismissed 不是数组")?;
        if !dismissed.iter().any(|item| item.as_str() == Some(id.as_str())) {
            dismissed.push(Value::String(id.clone()));
        }
        if let Some(entries) = data.get_mut("entries").and_then(Value::as_array_mut) {
            entries.retain(|entry| entry.get("id").and_then(Value::as_str) != Some(id.as_str()));
        }
        Ok(())
    })?;
    Ok(json!({ "dismissed": id }))
}

fn flows_drafts_list() -> Result<Value, String> {
    let data = read_state("flow-library")?;
    Ok(json!({ "drafts": data.get("pendingDrafts").cloned().unwrap_or(json!([])) }))
}

fn flows_drafts_save(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let kind = require_str(args, "kind")?;
    if kind != "skill" && kind != "workflow" {
        return Err("kind 只能是 skill 或 workflow".into());
    }
    let name = require_str(args, "name")?;
    let title = opt_str(args, "title").unwrap_or_else(|| name.clone());
    let description = opt_str(args, "description").unwrap_or_default();
    let content = opt_str(args, "content");
    let definition = args.get("definition").cloned();
    if kind == "skill" && content.is_none() {
        return Err("kind=skill 时需要 content".into());
    }
    if kind == "workflow" && definition.as_ref().map(|v| !v.is_object()).unwrap_or(true) {
        return Err("kind=workflow 时需要 definition 对象".into());
    }
    let now = now_ms();
    let id = format!("draft-{}-{}", now, random_suffix());
    let session_id = opt_str(args, "sessionId").unwrap_or_default();
    let instruction = opt_str(args, "instruction").unwrap_or_default();
    let draft = mutate_state(app, "flow-library", |data| {
        let drafts = data
            .entry("pendingDrafts")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("flow-library.pendingDrafts 不是数组")?;
        let draft = json!({
            "id": id,
            "kind": kind,
            "name": name,
            "title": title,
            "description": description,
            "content": if kind == "skill" { content.clone().unwrap_or_default() } else { String::new() },
            "definition": definition,
            "sessionId": session_id,
            "instruction": instruction,
            "createdAt": now,
        });
        drafts.insert(0, draft.clone());
        Ok(draft)
    })?;
    Ok(json!({ "draft": draft }))
}

fn flows_drafts_delete(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    let removed = mutate_state(app, "flow-library", |data| {
        let Some(drafts) = data.get_mut("pendingDrafts").and_then(Value::as_array_mut) else {
            return Ok(false);
        };
        let before = drafts.len();
        drafts.retain(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str()));
        Ok(before != drafts.len())
    })?;
    if !removed {
        return Err(format!("未找到草稿：{id}"));
    }
    Ok(json!({ "deleted": id }))
}

async fn skills_files(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let snapshot = crate::capabilities::skill_list_files(name, opt_str(args, "cwd")).await?;
    to_json(&snapshot)
}

async fn skills_file_copy(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let rel_path = require_str(args, "relPath")?;
    let source_path = require_str(args, "sourcePath")?;
    let saved = crate::capabilities::skill_write_file(
        name, rel_path.clone(), source_path, opt_str(args, "cwd"),
    )
    .await?;
    Ok(json!({ "path": saved, "relPath": rel_path }))
}

async fn mcp_probe(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let timeout_ms = args.get("timeoutMs").and_then(Value::as_u64);
    let result = crate::capabilities::probe_mcp_server(name, opt_str(args, "cwd"), timeout_ms).await?;
    to_json(&result)
}

async fn mcp_set_session_override(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let enabled = require_bool(args, "enabled")?;
    crate::capabilities::set_mcp_session_override(name.clone(), enabled).await?;
    Ok(json!({ "name": name, "enabled": enabled }))
}

fn workflows_capabilities(app: &AppHandle) -> Result<Value, String> {
    crate::workflow::workflow_capabilities(app.clone())
}

async fn workflows_script_runs() -> Result<Value, String> {
    let runs = crate::workflow::workflow_list_script_runs().await?;
    to_json(&runs)
}

async fn workflows_export_artifacts(args: &Value) -> Result<Value, String> {
    let run_id = require_str(args, "runId")?;
    let files = crate::workflow::workflow_export_script_artifacts(run_id).await?;
    Ok(json!({ "exported": files }))
}

async fn evolution_auto_state_handler(app: &AppHandle) -> Result<Value, String> {
    let state = crate::evolution::evolution_auto_state(app.clone()).await?;
    to_json(&state)
}

async fn evolution_set_auto_enabled(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let enabled = require_bool(args, "enabled")?;
    crate::evolution::evolution_set_auto_enabled(app.clone(), enabled).await?;
    Ok(json!({ "autoEnabled": enabled }))
}

async fn evolution_blocklist_handler(app: &AppHandle) -> Result<Value, String> {
    let entries = crate::evolution::evolution_blocklist(app.clone()).await?;
    to_json(&entries)
}

async fn evolution_block_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let fp = require_str(args, "fp")?;
    crate::evolution::evolution_block(app.clone(), fp.clone(), opt_str(args, "cwd")).await?;
    Ok(json!({ "blocked": fp }))
}

async fn evolution_unblock_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let fp = require_str(args, "fp")?;
    crate::evolution::evolution_unblock(app.clone(), fp.clone()).await?;
    Ok(json!({ "unblocked": fp }))
}

async fn evolution_delete_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    crate::evolution::evolution_delete_suggestion(app.clone(), id.clone(), opt_str(args, "cwd")).await?;
    Ok(json!({ "deleted": id }))
}

async fn proxy_set(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let current = crate::proxy::proxy_settings_get();
    let next = crate::proxy::ProxySettings {
        enabled: args.get("enabled").and_then(Value::as_bool).unwrap_or(current.enabled),
        scheme: opt_str(args, "scheme").unwrap_or(current.scheme),
        host: opt_str(args, "host").unwrap_or(current.host),
        port: args
            .get("port")
            .and_then(Value::as_u64)
            .map(|value| value.min(65535) as u16)
            .unwrap_or(current.port),
        username: args
            .get("username")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or(current.username),
        password: current.password,
    };
    let mut next = next;
    if opt_bool(args, "promptPassword").unwrap_or(false) {
        let reply = crate::app_actions::request_ui(
            app,
            "secret",
            json!({ "action": "proxy.set", "message": "请输入代理密码（只写入本机代理配置，不进入对话或日志）" }),
        )
        .await?;
        if !reply.approved {
            return Err("用户取消了代理密码输入".into());
        }
        next.password = reply
            .value
            .get("secret")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
    }
    let saved = crate::proxy::proxy_settings_set(next)?;
    Ok(json!({
        "enabled": saved.enabled,
        "scheme": saved.scheme,
        "host": saved.host,
        "port": saved.port,
        "usernameConfigured": !saved.username.trim().is_empty(),
        "passwordConfigured": !saved.password.is_empty(),
    }))
}

async fn remote_hosts_save(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let host = require_str(args, "host")?;
    let id = opt_str(args, "id").unwrap_or_else(|| format!("host-{}-{}", now_ms(), random_suffix()));
    let entry = crate::remote_host::RemoteHost {
        id,
        name,
        host,
        user: opt_str(args, "user"),
        port: args
            .get("port")
            .and_then(Value::as_u64)
            .map(|value| value.clamp(1, 65535) as u16)
            .unwrap_or(22),
        identity_file: opt_str(args, "identityFile"),
        workspace: opt_str(args, "workspace"),
        profile: opt_str(args, "profile"),
    };
    let saved = crate::remote_host::remote_host_save(app.clone(), entry).await?;
    to_json(&saved)
}

async fn remote_hosts_remove(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    crate::remote_host::remote_host_remove(app.clone(), id.clone()).await?;
    Ok(json!({ "deleted": id }))
}

async fn remote_hosts_probe(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let id = require_str(args, "id")?;
    let result = crate::remote_host::remote_host_probe(app.clone(), id).await?;
    to_json(&result)
}

async fn migrate_config_dir(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let target = require_str(args, "target")?;
    let outcome = crate::omp_config_dir::migrate_omp_config_dir(app.clone(), target).await?;
    to_json(&outcome)
}

fn log_settings() -> Result<Value, String> {
    to_json(&crate::logging::app_log_settings())
}

async fn set_log_retention_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let days = args
        .get("days")
        .and_then(Value::as_u64)
        .ok_or("缺少数字参数 days")?;
    let saved = crate::logging::set_log_retention(app.clone(), days).await?;
    to_json(&saved)
}

async fn diagnostics_preview_handler(app: &AppHandle) -> Result<Value, String> {
    let preview = crate::log_export::diagnostics_preview(app.clone()).await?;
    to_json(&preview)
}

async fn diagnostics_export_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let preview = crate::log_export::diagnostics_preview(app.clone()).await?;
    let cancelled: Option<Vec<usize>> = args
        .get("cancelled")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_u64().map(|v| v as usize))
                .collect()
        });
    let result = crate::log_export::export_diagnostics(app.clone(), preview, cancelled).await?;
    to_json(&result)
}

async fn quota_refresh(app: &AppHandle) -> Result<Value, String> {
    crate::quota::quota_refresh_all(app.clone()).await.map_err(|e| e.message)?;
    Ok(json!({ "requested": true }))
}

async fn plugins_upgrade(args: &Value) -> Result<Value, String> {
    let result = crate::plugins::plugin_upgrade(opt_str(args, "name"), opt_str(args, "scope")).await?;
    to_json(&result)
}

async fn plugins_check_updates() -> Result<Value, String> {
    let result = crate::plugins::plugin_check_updates().await;
    to_json(&result)
}

async fn plugins_features(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let result = crate::plugins::plugin_features(name).await?;
    to_json(&result)
}

async fn plugins_set_features(args: &Value) -> Result<Value, String> {
    let name = require_str(args, "name")?;
    let enable = opt_string_vec(args, "enable")?;
    let disable = opt_string_vec(args, "disable")?;
    let result = crate::plugins::plugin_set_features(name, enable, disable).await?;
    to_json(&result)
}

async fn plugins_doctor() -> Result<Value, String> {
    let checks = crate::plugins::plugin_doctor().await?;
    to_json(&checks)
}

async fn plugins_doctor_fix() -> Result<Value, String> {
    let checks = crate::plugins::plugin_doctor_fix().await?;
    to_json(&checks)
}

async fn plugins_marketplaces() -> Result<Value, String> {
    let sources = crate::plugins::list_plugin_marketplaces().await?;
    to_json(&sources)
}

async fn plugins_market_list(args: &Value) -> Result<Value, String> {
    let entries = crate::plugins::list_marketplace_plugins(opt_str(args, "marketplace")).await?;
    to_json(&entries)
}

async fn market_skills_search(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let source = require_str(args, "source")?;
    let query = args.get("query").and_then(Value::as_str).unwrap_or("").to_string();
    let page = args.get("page").and_then(Value::as_u64).map(|v| v as u32);
    let result = crate::market::market_skill_search(app.clone(), source, query, page).await?;
    to_json(&result)
}

async fn market_skills_install(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let staging_id = require_str(args, "stagingId")?;
    let accept_risky = opt_bool(args, "acceptRisky").unwrap_or(false);
    let force = opt_bool(args, "force").unwrap_or(false);
    let result = crate::market::market_skill_install(
        app.clone(),
        staging_id,
        opt_str(args, "scope"),
        opt_str(args, "cwd"),
        accept_risky,
        force,
    )
    .await?;
    to_json(&result)
}

async fn float_ball_set_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let visible = require_bool(args, "visible")?;
    crate::float::float_ball_set(app.clone(), visible).await?;
    Ok(json!({ "visible": visible }))
}

async fn pet_set_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let visible = require_bool(args, "visible")?;
    crate::pet::pet_set(app.clone(), visible).await?;
    Ok(json!({ "visible": visible }))
}

async fn activity_show_handler(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let session = require_str(args, "session")?;
    let action = require_str(args, "action")?;
    let target = require_str(args, "target")?;
    crate::desktop_activity::desktop_activity_show(app.clone(), session, action, target).await?;
    Ok(json!({ "shown": true }))
}

async fn app_restart_handler(app: &AppHandle) -> Result<Value, String> {
    let clone = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        crate::restart_app(&clone);
    });
    Ok(json!({ "restarting": true }))
}

async fn omp_update_handler(args: &Value) -> Result<Value, String> {
    let channel = require_str(args, "channel")?;
    let result = crate::omp_env::update_omp(channel, opt_str(args, "targetVersion")).await?;
    to_json(&result)
}

async fn omp_install_handler(args: &Value) -> Result<Value, String> {
    let mode = require_str(args, "mode")?;
    let result = crate::omp_env::install_omp(mode).await?;
    to_json(&result)
}

async fn evolution_auto_scan_action(app: &AppHandle) -> Result<Value, String> {
    let result = crate::evolution::evolution_auto_scan(app.clone()).await?;
    serde_json::to_value(result).map_err(|error| format!("序列化失败：{error}"))
}

async fn evolution_auto_apply_action(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let ids = require_id_list(args)?;
    let suggestions = crate::evolution::evolution_list_suggestions(app.clone()).await?;
    let items: Vec<_> = suggestions.items.into_iter().filter(|item| ids.contains(&item.id)).collect();
    if items.is_empty() {
        return Err("没有匹配的建议 id".to_string());
    }
    let result = crate::evolution::evolution_auto_apply(app.clone(), items, opt_str(args, "cwd")).await?;
    serde_json::to_value(result).map_err(|error| format!("序列化失败：{error}"))
}

async fn quota_sources_list(app: &AppHandle) -> Result<Value, String> {
    let sources = crate::quota::quota_sources_get(app.clone()).await?;
    let list: Vec<Value> = sources
        .into_iter()
        .map(|source| {
            let base = source
                .base_url
                .split(['?', '#'])
                .next()
                .unwrap_or_default()
                .to_string();
            json!({
                "providerId": source.provider_id,
                "providerName": source.provider_name,
                "enabled": source.enabled,
                "preset": source.preset,
                "international": source.international,
                "baseUrl": base,
                "hasCustomCredential": !source.custom_credential.is_empty(),
                "authFlow": source.auth_flow,
                "hasAccountPassword": !source.account_password.is_empty(),
            })
        })
        .collect();
    Ok(json!({ "sources": list }))
}

fn remote_hub(app: &AppHandle) -> tauri::State<'_, std::sync::Arc<crate::remote::RemoteHub>> {
    use tauri::Manager;
    app.state::<std::sync::Arc<crate::remote::RemoteHub>>()
}

async fn models_sync_pull(app: &AppHandle) -> Result<Value, String> {
    let report = crate::remote::remote_models_pull(remote_hub(app)).await?;
    serde_json::to_value(report).map_err(|error| format!("序列化失败：{error}"))
}

async fn models_sync_push(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let base_revision = args
        .get("baseRevision")
        .and_then(Value::as_i64)
        .ok_or_else(|| "缺少 baseRevision（先用 models.sync.pull 或查询远端版本）".to_string())?;
    let force = opt_bool(args, "force").unwrap_or(false);
    let report = crate::remote::remote_models_push(remote_hub(app), base_revision, force).await?;
    serde_json::to_value(report).map_err(|error| format!("序列化失败：{error}"))
}

async fn sessions_sync_enabled_set(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let enabled = require_bool(args, "enabled")?;
    let snapshot = crate::remote::remote_set_session_sync_enabled(remote_hub(app), enabled)?;
    serde_json::to_value(snapshot).map_err(|error| format!("序列化失败：{error}"))
}

async fn models_sync_enabled_set(app: &AppHandle, args: &Value) -> Result<Value, String> {
    let enabled = require_bool(args, "enabled")?;
    let snapshot = crate::remote::remote_set_models_sync_enabled(remote_hub(app), enabled)?;
    serde_json::to_value(snapshot).map_err(|error| format!("序列化失败：{error}"))
}

async fn app_update_download(app: &AppHandle, args: &Value) -> Result<Value, String> {
    use tauri::Manager;
    let url = require_str(args, "url")?;
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在，无法下载更新".to_string())?;
    let installer = crate::app_update::download_app_update(app.clone(), window, url).await?;
    Ok(json!({ "installer": installer }))
}

async fn ui_action(
    app: &AppHandle,
    tab_id: &str,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let reply = crate::app_actions::request_ui(
        app,
        "uiAction",
        json!({ "action": name, "args": args, "tabId": tab_id }),
    )
    .await?;
    if !reply.approved {
        return Err(reply
            .value
            .get("error")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or("主窗执行动作失败")
            .to_string());
    }
    Ok(reply.value.get("data").cloned().unwrap_or(Value::Null))
}

/// 动作执行入口。所有写动作经此读写文件真相，副作用复用既有领域命令。
pub async fn execute(
    app: &AppHandle,
    tab_id: &str,
    action: &str,
    args: &Value,
) -> Result<Value, String> {
    match action {
        "schedules.list" => schedule_list(args),
        "schedules.save" => schedule_save(app, args),
        "schedules.delete" => schedule_delete(app, args),
        "schedules.run" => schedule_run(app, args),
        "projects.list" => projects_list(),
        "projects.register" => projects_register(app, args),
        "projects.update" => projects_update(app, args),
        "projects.archive" => projects_archive(app, args).await,
        "projects.restore" => projects_restore(app, args),
        "projects.delete" => projects_delete(app, args).await,
        "sessions.list" => sessions_list(args).await,
        "sessions.open" => sessions_open(app, args).await,
        "sessions.archive" => sessions_archive(app, args).await,
        "sessions.restore" => sessions_restore(app, args),
        "sessions.delete" => sessions_delete(app, args).await,
        "flows.list" => flows_list(args),
        "flows.save" => flows_save(app, args).await,
        "providers.list" => providers_list().await,
        "providers.save" => providers_save(app, args).await,
        "providers.delete" => providers_delete(args).await,
        "models.list" => models_list(args).await,
        "models.set_roles" => models_set_roles(args).await,
        "skills.list" => skills_list(app, args).await,
        "capabilities.list" => capabilities_list(app, args).await,
        "skills.delete" => skills_delete(app, args).await,
        "skills.set_enabled" => skills_set_enabled(args).await,
        "skills.rollback" => skills_rollback(args).await,
        "skills.read" => skills_read(args).await,
        "resources.delete" => resources_delete(args).await,
        "resources.read" => skills_read(args).await,
        "resources.set_enabled" => resources_set_enabled(args).await,
        "commands.save" => commands_save(app, args).await,
        "hooks.save" => hooks_save(args).await,
        "tools.save" => tools_save(app, args).await,
        "subagents.save" => subagents_save(args).await,
        "subagents.delete" => subagents_delete(args).await,
        "subagents.set_enabled" => subagents_set_enabled(args).await,
        "subagents.set_model" => subagents_set_model(args).await,
        "mcp.save" => mcp_save(args).await,
        "mcp.delete" => mcp_delete(args).await,
        "mcp.set_enabled" => mcp_set_enabled(args).await,
        "context.list" => context_list(args).await,
        "context.read" => context_read(args).await,
        "context.save" => context_save(args).await,
        "context.backups.list" => context_backups_list(args).await,
        "context.backups.read" => context_backups_read(args).await,
        "context.backups.restore" => context_backups_restore(args).await,
        "context.backups.prune" => context_backups_prune(args).await,
        "evolution.status" => evolution_status_handler(app).await,
        "evolution.suggestions" => evolution_suggestions(app).await,
        "evolution.set_enabled" => evolution_set_enabled(app, args).await,
        "evolution.scan" => evolution_scan_handler(app).await,
        "evolution.apply" => evolution_apply_handler(app, args).await,
        "evolution.reject" => evolution_reject_handler(app, args).await,
        "workflows.list" => workflows_list(app, args).await,
        "workflows.get" => workflows_get(app, args).await,
        "workflows.save" => workflows_save(args).await,
        "workflows.delete" => workflows_delete(args).await,
        "workflows.start" => workflows_start(app, args).await,
        "workflows.runs" => workflows_runs(app, args).await,
        "workflows.get_run" => workflows_get_run(app, args).await,
        "workflows.stop" => workflows_stop(app, args).await,
        "workflows.resume" => workflows_resume(app, args).await,
        "config.read" => config_read(args).await,
        "config.patch" => config_patch(args).await,
        "config.entries.list" => config_entries_list(args).await,
        "config.entries.set" => config_entries_set(args).await,
        "usage.get" => usage_get().await,
        "omp.info" => omp_info().await,
        "omp.check" => omp_check().await,
        "omp.gc.preview" => omp_gc_preview(args).await,
        "omp.gc.apply" => omp_gc_apply(args).await,
        "system.autostart_get" => autostart_get(app).await,
        "system.autostart_set" => autostart_set(app, args).await,
        "proxy.status" => Ok(proxy_status()),
        "logs.tail" => logs_tail(app, args).await,
        "remote_hosts.list" => remote_hosts_list(app).await,
        "plugins.list" => plugins_list().await,
        "plugins.install" => plugins_install(args).await,
        "plugins.uninstall" => plugins_uninstall(args).await,
        "plugins.set_enabled" => plugins_set_enabled(app, args).await,
        "window.show_main" => {
            crate::focus_main_window(app);
            Ok(json!({ "shown": true }))
        }
        "sessions.copy" => sessions_copy(args).await,
        "flows.dismiss" => flows_dismiss(app, args),
        "flows.drafts.list" => flows_drafts_list(),
        "flows.drafts.save" => flows_drafts_save(app, args),
        "flows.drafts.delete" => flows_drafts_delete(app, args),
        "skills.files" => skills_files(args).await,
        "skills.file.copy" => skills_file_copy(args).await,
        "mcp.probe" => mcp_probe(args).await,
        "mcp.set_session_override" => mcp_set_session_override(args).await,
        "workflows.capabilities" => workflows_capabilities(app),
        "workflows.script_runs" => workflows_script_runs().await,
        "workflows.export_artifacts" => workflows_export_artifacts(args).await,
        "evolution.auto_state" => evolution_auto_state_handler(app).await,
        "evolution.set_auto_enabled" => evolution_set_auto_enabled(app, args).await,
        "evolution.blocklist" => evolution_blocklist_handler(app).await,
        "evolution.block" => evolution_block_handler(app, args).await,
        "evolution.unblock" => evolution_unblock_handler(app, args).await,
        "evolution.delete" => evolution_delete_handler(app, args).await,
        "proxy.set" => proxy_set(app, args).await,
        "remote_hosts.save" => remote_hosts_save(app, args).await,
        "remote_hosts.remove" => remote_hosts_remove(app, args).await,
        "remote_hosts.probe" => remote_hosts_probe(app, args).await,
        "system.migrate_config_dir" => migrate_config_dir(app, args).await,
        "logs.settings" => log_settings(),
        "logs.set_retention" => set_log_retention_handler(app, args).await,
        "logs.diagnostics_preview" => diagnostics_preview_handler(app).await,
        "logs.diagnostics_export" => diagnostics_export_handler(app, args).await,
        "quota.refresh" => quota_refresh(app).await,
        "plugins.upgrade" => plugins_upgrade(args).await,
        "plugins.check_updates" => plugins_check_updates().await,
        "plugins.features" => plugins_features(args).await,
        "plugins.set_features" => plugins_set_features(args).await,
        "plugins.doctor" => plugins_doctor().await,
        "plugins.doctor_fix" => plugins_doctor_fix().await,
        "plugins.marketplaces" => plugins_marketplaces().await,
        "plugins.market_list" => plugins_market_list(args).await,
        "market.skills.search" => market_skills_search(app, args).await,
        "market.skills.install" => market_skills_install(app, args).await,
        "window.float_ball" => float_ball_set_handler(app, args).await,
        "window.pet" => pet_set_handler(app, args).await,
        "window.activity_show" => activity_show_handler(app, args).await,
        "app.restart" => app_restart_handler(app).await,
        "omp.update" => omp_update_handler(args).await,
        "omp.install" => omp_install_handler(args).await,
        "evolution.auto_scan" => evolution_auto_scan_action(app).await,
        "evolution.auto_apply" => evolution_auto_apply_action(app, args).await,
        "quota.sources.list" => quota_sources_list(app).await,
        "telemetry.get" => to_json(&crate::telemetry::telemetry_get()),
        "telemetry.set" => {
            let enabled = require_bool(args, "enabled")?;
            to_json(&crate::telemetry::telemetry_acknowledge(enabled)?)
        }
        "models.sync.set_enabled" => models_sync_enabled_set(app, args).await,
        "models.sync.pull" => models_sync_pull(app).await,
        "models.sync.push" => models_sync_push(app, args).await,
        "sessions.sync.enabled_set" => sessions_sync_enabled_set(app, args).await,
        "app.update.download" => app_update_download(app, args).await,
        "app.update.install" => {
            let installer = require_str(args, "installer")?;
            crate::app_update::install_app_update(app.clone(), installer)?;
            Ok(json!({ "installing": true }))
        }
        "skills.security.state" => {
            to_json(&crate::skill_security::skill_security_state(app.clone()).await?)
        }
        "skills.security.scan_plugin" => {
            let plugin_id = require_str(args, "pluginId")?;
            let model = opt_str(args, "model");
            to_json(
                &crate::skill_security::skill_security_scan_plugin(app.clone(), plugin_id, model)
                    .await?,
            )
        }
        "skills.security.release" => {
            let skill = require_str(args, "skill")?;
            crate::skill_security::skill_security_release(app.clone(), skill).await?;
            Ok(json!({ "released": true }))
        }
        "skills.security.repair_prompt" => {
            let skill = require_str(args, "skill")?;
            let prompt = crate::skill_security::skill_security_repair_prompt(app.clone(), skill).await?;
            Ok(json!({ "prompt": prompt }))
        }
        "skills.repair.run" => {
            let skill = require_str(args, "skill")?;
            let model = opt_str(args, "model");
            to_json(&crate::skill_security::skill_repair_run(app.clone(), skill, model).await?)
        }
        "skills.repair.rollback" => {
            let backup_path = require_str(args, "backupPath")?;
            crate::skill_security::skill_repair_rollback(app.clone(), backup_path).await?;
            Ok(json!({ "rolledBack": true }))
        }
        "market.skills.preview" => {
            let source = require_str(args, "source")?;
            let id = require_str(args, "id")?;
            to_json(
                &crate::market::market_skill_preview(
                    app.clone(),
                    source,
                    id,
                    opt_str(args, "scope"),
                    opt_str(args, "cwd"),
                )
                .await?,
            )
        }
        other
            if other == "sessions.memories.bind"
                || other.starts_with("sessions.active.")
                || other.starts_with("sessions.queue.")
                || other.starts_with("sessions.sync.")
                || other.starts_with("flows.")
                || other.starts_with("prompts.")
                || other.starts_with("personas.")
                || other.starts_with("memories.")
                || other.starts_with("guardrails.")
                || other.starts_with("autoswitch.")
                || other.starts_with("settings.")
                || other.starts_with("appearance.")
                || other.starts_with("shortcuts.") =>
        {
            ui_action(app, tab_id, other, args).await
        }
        other => Err(format!("未实现的动作：{other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cron_accepts_standard_and_ranges() {
        assert!(validate_cron("0 9 * * 1-5").is_ok());
        assert!(validate_cron("*/15 * * * *").is_ok());
        assert!(validate_cron("0 0 1,15 1-12 7").is_ok());
    }

    #[test]
    fn cron_large_step_does_not_overflow() {
        assert_eq!(parse_cron_field("1/9223372036854775807", 1, 31), Some(vec![1]));
        assert!(validate_cron("1/9223372036854775807 * * * *").is_ok());
    }

    #[test]
    fn active_session_reply_is_fail_closed() {
        assert!(active_ids_from_reply(false, &json!({ "activeIds": [] })).is_err());
        assert!(active_ids_from_reply(true, &json!({})).is_err());
        assert!(active_ids_from_reply(true, &json!({ "activeIds": ["a", 1] })).is_err());
        assert_eq!(
            active_ids_from_reply(true, &json!({ "activeIds": ["a", "b"] })).unwrap(),
            vec!["a".to_string(), "b".to_string()]
        );
    }

    #[test]
    fn mcp_workspace_must_be_absolute_existing_dir() {
        let existing = std::env::temp_dir();
        assert_eq!(
            validate_optional_workspace(Some(existing.display().to_string())).unwrap(),
            Some(existing.display().to_string())
        );
        assert!(validate_optional_workspace(Some("relative/work".into())).is_err());
        let missing = existing.join("ompdesktop-missing-workspace-dir");
        assert!(validate_optional_workspace(Some(missing.display().to_string())).is_err());
        assert!(validate_optional_workspace(None).unwrap().is_none());
    }

    #[test]
    fn cron_rejects_bad_shapes() {
        assert!(validate_cron("0 9 * *").is_err());
        assert!(validate_cron("60 * * * *").is_err());
        assert!(validate_cron("*/0 * * * *").is_err());
        assert!(validate_cron("0 9 32 * *").is_err());
        assert!(validate_cron("0 9 * 13 *").is_err());
    }

    #[test]
    fn workspace_compare_normalizes_separators() {
        let a = if cfg!(windows) { "C:\\Work\\A" } else { "/work/a" };
        let b = if cfg!(windows) { "c:/work/a/" } else { "/work/a/" };
        assert!(same_workspace(a, b));
        assert!(!same_workspace(a, "/work/ab"));
    }

    #[test]
    fn secret_config_keys_are_rejected_by_name() {
        assert!(is_secret_config_key("providers.foo.apiKey"));
        assert!(is_secret_config_key("mcp.headers.x-api-key"));
        assert!(is_secret_config_key("mcp.headers.x-auth"));
        assert!(is_secret_config_key("auth.broker.token"));
        assert!(is_secret_config_key("providers.foo.password"));
        assert!(is_secret_config_key("mcp.headers.Authorization"));
        assert!(!is_secret_config_key("tools.approvalMode"));
        assert!(!is_secret_config_key("theme.dark"));
    }

    #[test]
    fn id_list_requires_explicit_non_empty() {
        assert!(require_id_list(&json!({})).is_err());
        assert!(require_id_list(&json!({ "ids": [] })).is_err());
        let ids = require_id_list(&json!({ "ids": ["a", "a", " b "] })).unwrap();
        assert_eq!(ids, vec!["a".to_string(), "b".to_string()]);
    }
}
