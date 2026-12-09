//! 技能推荐清单（catalog）用户层存储 + 项目技术栈指纹分析。
//!
//! catalog 内置层在前端 `src/config/skillCatalog.ts`（随应用版本发布），
//! 这里只管两件事：
//! - 用户层 patch（隐藏 / 覆盖分类摘要 / 自定义条目）持久化到 app data，
//!   合并逻辑在前端纯函数（内置为底、用户覆盖、新增自动出现、隐藏持久生效）；
//! - 项目指纹：读工作区清单文件（package.json / Cargo.toml / pyproject.toml /
//!   requirements.txt / go.mod / *.csproj / pom.xml），抽出语言与依赖包名。
//!   依赖名 → 分类标签的映射也放在前端 catalog 文件里，Rust 只报原始信号。

use serde::Serialize;
use serde_json::{Map, Value as JsonValue};
use std::fs;
use std::path::{Path, PathBuf};

use crate::file_storage::atomic_write;

/// 存储文件名（Tauri app data 目录下）
const STORE_FILE: &str = "skill-catalog-user.json";
/// 用户 patch 里的条目数 / 字段长度上限（防异常膨胀）
const MAX_ENTRIES: usize = 500;
const MAX_TEXT: usize = 2000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStackSnapshot {
    /// 语言/运行时标签：typescript / javascript / rust / python / go / csharp / java
    pub languages: Vec<String>,
    /// 清单文件里出现的依赖包名（小写、去版本）
    pub packages: Vec<String>,
    /// 实际读到的清单文件相对路径（前端展示「指纹来源」用）
    pub manifest_files: Vec<String>,
}

fn store_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("无法定位应用数据目录：{err}"))?;
    fs::create_dir_all(&dir).map_err(|err| format!("创建应用数据目录失败：{err}"))?;
    Ok(dir.join(STORE_FILE))
}

fn is_bounded_string(value: &JsonValue) -> bool {
    match value.as_str() {
        Some(text) => !text.is_empty() && text.chars().count() <= MAX_TEXT,
        None => false,
    }
}

/// patch 结构校验：{ hidden: string[], modified: { id: {categories?, summary?} }, custom: entry[] }
/// entry = { id, installTarget, categories: string[], summary, skill? }
fn validate_patch(patch: &JsonValue) -> Result<(), String> {
    let Some(obj) = patch.as_object() else {
        return Err("推荐清单 patch 必须是对象".to_string());
    };
    for key in obj.keys() {
        if !matches!(key.as_str(), "hidden" | "modified" | "custom") {
            return Err(format!("patch 含未知字段：{key}"));
        }
    }
    if let Some(hidden) = obj.get("hidden") {
        let list = hidden.as_array().ok_or("hidden 必须是字符串数组")?;
        if list.len() > MAX_ENTRIES {
            return Err("hidden 条目过多".to_string());
        }
        for item in list {
            if !is_bounded_string(item) {
                return Err("hidden 条目必须是非空字符串".to_string());
            }
        }
    }
    if let Some(modified) = obj.get("modified") {
        let map = modified.as_object().ok_or("modified 必须是对象")?;
        if map.len() > MAX_ENTRIES {
            return Err("modified 条目过多".to_string());
        }
        for (id, value) in map {
            if id.is_empty() || id.chars().count() > MAX_TEXT {
                return Err("modified 键不合法".to_string());
            }
            let Some(fields) = value.as_object() else {
                return Err("modified 值必须是对象".to_string());
            };
            for key in fields.keys() {
                if !matches!(key.as_str(), "categories" | "summary") {
                    return Err(format!("modified 含未知字段：{key}"));
                }
            }
            if let Some(categories) = fields.get("categories") {
                let list = categories.as_array().ok_or("categories 必须是字符串数组")?;
                if list.len() > 20 {
                    return Err("categories 过多".to_string());
                }
                for item in list {
                    if !is_bounded_string(item) {
                        return Err("categories 条目必须是非空字符串".to_string());
                    }
                }
            }
            if let Some(summary) = fields.get("summary") {
                // 与 custom 条目同一长度上限：patch 是整份写回 app data 的，
                // 不设界就能把存储文件撑到任意大
                if summary
                    .as_str()
                    .map(|text| text.chars().count() <= MAX_TEXT)
                    != Some(true)
                {
                    return Err("summary 必须是长度受限的字符串".to_string());
                }
            }
        }
    }
    if let Some(custom) = obj.get("custom") {
        let list = custom.as_array().ok_or("custom 必须是数组")?;
        if list.len() > MAX_ENTRIES {
            return Err("custom 条目过多".to_string());
        }
        for item in list {
            let entry = item.as_object().ok_or("custom 条目必须是对象")?;
            if !entry.get("id").map(is_bounded_string).unwrap_or(false) {
                return Err("custom 条目缺少合法 id".to_string());
            }
            if !entry
                .get("installTarget")
                .map(is_bounded_string)
                .unwrap_or(false)
            {
                return Err("custom 条目缺少合法 installTarget".to_string());
            }
            if !entry
                .get("summary")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().count() <= MAX_TEXT)
                .unwrap_or(false)
            {
                return Err("custom 条目缺少合法 summary".to_string());
            }
            let categories = entry
                .get("categories")
                .and_then(|v| v.as_array())
                .ok_or("custom 条目缺少 categories 数组")?;
            for category in categories {
                if !is_bounded_string(category) {
                    return Err("custom 条目 categories 不合法".to_string());
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn skill_catalog_get_patch(app: tauri::AppHandle) -> Result<JsonValue, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(path) = store_path(&app) else {
            return Ok(JsonValue::Object(Map::new()));
        };
        let text = fs::read_to_string(path).unwrap_or_default();
        let value: JsonValue = serde_json::from_str(&text).unwrap_or(JsonValue::Object(Map::new()));
        if !value.is_object() {
            return Ok(JsonValue::Object(Map::new()));
        }
        Ok(value)
    })
    .await
    .map_err(|err| format!("读取推荐清单任务异常：{err}"))?
}

#[tauri::command]
pub async fn skill_catalog_set_patch(
    app: tauri::AppHandle,
    patch: JsonValue,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_patch(&patch)?;
        let path = store_path(&app)?;
        let text = serde_json::to_string_pretty(&patch)
            .map_err(|err| format!("序列化推荐清单失败：{err}"))?;
        atomic_write(&path, (text + "\n").as_bytes())
            .map_err(|err| format!("写入推荐清单失败：{err}"))
    })
    .await
    .map_err(|err| format!("保存推荐清单任务异常：{err}"))?
}

// ============ 项目指纹 ============

fn read_trimmed(path: &Path) -> Option<String> {
    fs::read_to_string(path)
        .ok()
        .map(|text| text.trim().to_string())
}

/// package.json 的依赖键（dependencies + devDependencies + optionalDependencies）
fn package_json_deps(text: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<JsonValue>(text) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for section in ["dependencies", "devDependencies", "optionalDependencies"] {
        if let Some(map) = value.get(section).and_then(|node| node.as_object()) {
            out.extend(map.keys().map(|key| key.to_lowercase()));
        }
    }
    out
}

/// TOML 段落里的非包名键（pyproject 元数据 / poetry 版本约束）
const TOML_META_KEYS: [&str; 8] = [
    "name",
    "version",
    "description",
    "requires-python",
    "license",
    "readme",
    "authors",
    "python",
];

/// 从列表值文本（`[ "a>=1", "b" ]`）里提取引号内的包名
fn collect_list_packages(list_text: &str, out: &mut Vec<String>) {
    for item in list_text.split('"') {
        let name = item
            .split(['>', '<', '=', '~', '!', ';', ' ', '[', ']', ','])
            .next()
            .unwrap_or("")
            .trim();
        if !name.is_empty() {
            out.push(name.to_lowercase());
        }
    }
}

/// TOML 表键与字符串列表条目（行级 + 多行列表缓冲，够用的解析）：
/// - `key = [ "pkg>=1", ... ]`（PEP 621 dependencies，可折行）→ 提取列表条目；
/// - `key = "..."`（poetry 依赖表）→ 键名当包名，元数据键跳过。
fn toml_table_keys(text: &str, section: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_section = false;
    let mut list_buf: Option<String> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') && !trimmed.contains('=') {
            if in_section {
                break;
            }
            in_section = trimmed
                .trim_start_matches('[')
                .trim_end_matches(']')
                .split('.')
                .map(str::trim)
                .collect::<Vec<_>>()
                .join(".")
                == section;
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some(buf) = list_buf.as_mut() {
            buf.push_str(trimmed);
            if buf.contains(']') {
                collect_list_packages(buf, &mut out);
                list_buf = None;
            }
            continue;
        }
        let Some((key, value)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim().trim_matches('"').to_lowercase();
        let value = value.trim();
        if value.starts_with('[') {
            if let Some(end) = value.rfind(']') {
                collect_list_packages(&value[..end], &mut out);
            } else {
                list_buf = Some(value.to_string());
            }
        } else if !key.is_empty() && !TOML_META_KEYS.contains(&key.as_str()) {
            out.push(key);
        }
    }
    out
}

fn requirements_packages(text: &str) -> Vec<String> {
    text.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('-') {
                return None;
            }
            let name = trimmed
                .split(['>', '<', '=', '~', '!', ';', '[', ' '])
                .next()
                .unwrap_or("")
                .trim();
            if name.is_empty() {
                None
            } else {
                Some(name.to_lowercase())
            }
        })
        .collect()
}

fn go_mod_packages(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_require = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("require (") {
            in_require = true;
            continue;
        }
        if in_require && trimmed == ")" {
            in_require = false;
            continue;
        }
        if in_require || trimmed.starts_with("require ") {
            let parts = trimmed
                .trim_start_matches("require")
                .split_whitespace()
                .collect::<Vec<_>>();
            if let Some(module) = parts.first() {
                let name = module.rsplit('/').next().unwrap_or(module).to_lowercase();
                if !name.is_empty() {
                    out.push(name);
                }
            }
        }
    }
    out
}

fn csproj_packages(text: &str) -> Vec<String> {
    // PackageReference Include="xxx" 的粗提取（XML 不引库，行级够用）
    let mut out = Vec::new();
    for line in text.lines() {
        let lower = line.to_lowercase();
        if !lower.contains("packagereference") {
            continue;
        }
        if let Some(start) = line.find("Include=\"") {
            let rest = &line[start + "Include=\"".len()..];
            if let Some(end) = rest.find('"') {
                out.push(rest[..end].to_lowercase());
            }
        }
    }
    out
}

fn pom_artifacts(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_deps = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.contains("<dependencies>") {
            in_deps = true;
            continue;
        }
        if trimmed.contains("</dependencies>") {
            in_deps = false;
            continue;
        }
        if in_deps && trimmed.starts_with("<artifactId>") && trimmed.ends_with("</artifactId>") {
            let name = trimmed
                .trim_start_matches("<artifactId>")
                .trim_end_matches("</artifactId>");
            if !name.is_empty() {
                out.push(name.to_lowercase());
            }
        }
    }
    out
}

fn analyze_stack_impl(cwd: String) -> Result<ProjectStackSnapshot, String> {
    let trimmed = cwd.trim().to_string();
    if trimmed.is_empty() {
        return Err("项目路径不能为空".to_string());
    }
    let root = PathBuf::from(&trimmed);
    if !root.is_dir() {
        return Err(format!("目录不存在：{trimmed}"));
    }

    let mut languages: Vec<String> = Vec::new();
    let mut packages: Vec<String> = Vec::new();
    let mut manifest_files: Vec<String> = Vec::new();
    let mut push_packages = |names: Vec<String>| packages.extend(names);

    if let Some(text) = read_trimmed(&root.join("package.json")) {
        manifest_files.push("package.json".to_string());
        languages.push(if root.join("tsconfig.json").is_file() {
            "typescript".to_string()
        } else {
            "javascript".to_string()
        });
        push_packages(package_json_deps(&text));
    }
    if let Some(text) = read_trimmed(&root.join("Cargo.toml")) {
        manifest_files.push("Cargo.toml".to_string());
        languages.push("rust".to_string());
        push_packages(toml_table_keys(&text, "dependencies"));
    }
    if let Some(text) = read_trimmed(&root.join("pyproject.toml")) {
        manifest_files.push("pyproject.toml".to_string());
        languages.push("python".to_string());
        // PEP 621 是字符串列表，poetry 是表键，两种都收
        push_packages(toml_table_keys(&text, "project"));
        push_packages(toml_table_keys(&text, "tool.poetry.dependencies"));
    } else if let Some(text) = read_trimmed(&root.join("requirements.txt")) {
        manifest_files.push("requirements.txt".to_string());
        languages.push("python".to_string());
        push_packages(requirements_packages(&text));
    }
    if let Some(text) = read_trimmed(&root.join("go.mod")) {
        manifest_files.push("go.mod".to_string());
        languages.push("go".to_string());
        push_packages(go_mod_packages(&text));
    }
    if let Some(text) = read_trimmed(&root.join("pom.xml")) {
        manifest_files.push("pom.xml".to_string());
        languages.push("java".to_string());
        push_packages(pom_artifacts(&text));
    }
    // csproj 文件名带项目名，取目录里第一个
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) == Some("csproj") {
                if let Some(text) = read_trimmed(&path) {
                    manifest_files.push(
                        path.file_name()
                            .map(|name| name.to_string_lossy().to_string())
                            .unwrap_or_default(),
                    );
                    languages.push("csharp".to_string());
                    push_packages(csproj_packages(&text));
                }
                break;
            }
        }
    }

    let mut seen = std::collections::BTreeSet::new();
    packages.retain(|name| name.chars().count() <= 100 && seen.insert(name.clone()));
    languages.sort();
    languages.dedup();

    Ok(ProjectStackSnapshot {
        languages,
        packages,
        manifest_files,
    })
}

#[tauri::command]
pub async fn project_stack_analyze(cwd: String) -> Result<ProjectStackSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || analyze_stack_impl(cwd))
        .await
        .map_err(|err| format!("项目分析任务异常：{err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pyproject_pep621_list_extracts_packages() {
        let text = "[project]\nname = \"demo\"\ndependencies = [\n    \"requests>=2.0\",\n    \"pydantic~=2\",\n]\n[tool.poetry.dependencies]\npython = \"^3.11\"\nflask = \"^3\"\n";
        let packages = toml_table_keys(text, "project");
        assert!(
            packages.contains(&"requests".to_string()),
            "应提取列表条目：{packages:?}"
        );
        assert!(packages.contains(&"pydantic".to_string()));
        assert!(
            !packages.contains(&"dependencies".to_string()),
            "不应把字段名当包名"
        );
        let poetry = toml_table_keys(text, "tool.poetry.dependencies");
        assert!(poetry.contains(&"flask".to_string()));
    }

    #[test]
    fn requirements_and_go_mod_parse() {
        let requirements = "# comment\nrequests>=2.0\nflask==3.0.1\n-r base.txt\n";
        let packages = requirements_packages(requirements);
        assert_eq!(packages, vec!["requests".to_string(), "flask".to_string()]);

        let go_mod = "module demo\n\ngo 1.22\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9\n\tgolang.org/x/text v0.14\n)\n";
        let modules = go_mod_packages(go_mod);
        assert!(modules.contains(&"gin".to_string()));
        assert!(modules.contains(&"text".to_string()));
    }
}
