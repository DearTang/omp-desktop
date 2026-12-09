//! OpenRouter 模型目录：每日拉取一次，记录各模型的真实上下文长度 / 输出上限 / 输入模态。
//!
//! 为什么需要它：供应商的 `GET /models` 只回模型 **id 清单**，没有任何能力元数据；
//! 桌面端此前只能把上下文长度填成默认值（200k），既不准也让「自动压缩」误判。
//! OpenRouter 的 `/api/v1/models` 是公开且免鉴权的聚合目录，覆盖主流模型的真实规格，
//! 按模型名模糊匹配即可把上下文 / 最大输出 / 图片能力补全。
//!
//! 与 zcode-assistant 的差异：那边落在 sqlite 的 kv 表，这里落 `app_data_dir/openrouter-catalog.json`；
//! 拉取失败一律沿用上一次目录，绝不阻塞启动与任何交互。
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::Manager as _;

const CATALOG_URL: &str = "https://openrouter.ai/api/v1/models";
/// 拉取间隔：同一天只拉一次（启动时触发）
const CATALOG_TTL_MS: i64 = 20 * 60 * 60 * 1000;
const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// 输出长度兜底值（接口未提供 `top_provider.max_completion_tokens` 时）
pub const DEFAULT_OUTPUT_LENGTH: u64 = 131_072;

/// 目录单条记录：模型名（OpenRouter id 的「/」后段，小写）+ 真实上下文与能力
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub name: String,
    pub context_length: u64,
    /// 输出长度上限；接口未提供时兜底 `DEFAULT_OUTPUT_LENGTH`
    #[serde(default = "default_output_length")]
    pub output_length: u64,
    /// 输入模态（`text` / `image` / `audio` …），来自 `architecture.input_modalities`
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub input_modalities: Vec<String>,
    /// 输出模态（`text` / `image` / `audio` …），来自 `architecture.output_modalities`。
    /// 生图模型靠它识别：输入带 image 只说明「能看图」，输出带 image 才是「能生图」。
    /// 旧缓存没有该字段，读出来是空数组。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_modalities: Vec<String>,
    /// 是否具备推理能力（`supported_parameters` 含 `reasoning` / `include_reasoning`）
    #[serde(default)]
    pub reasoning: bool,
    /// 展示名（接口 `name`），供前端提示用
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub display_name: String,
    /// 创建时间（unix 秒 → RFC3339），排序用
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

fn default_output_length() -> u64 {
    DEFAULT_OUTPUT_LENGTH
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    /// 落盘时间（ms epoch）
    pub saved_at: i64,
    pub models: Vec<CatalogEntry>,
}

/* ---------- 落盘 ---------- */

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn catalog_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("openrouter-catalog.json"))
}

pub fn read_catalog(app: &tauri::AppHandle) -> Option<Catalog> {
    let path = catalog_path(app).ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_catalog(app: &tauri::AppHandle, catalog: &Catalog) {
    let Ok(path) = catalog_path(app) else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(catalog) {
        let _ = std::fs::write(path, text);
    }
}

/* ---------- 解析 ---------- */

/// 解析 OpenRouter `/api/v1/models` 响应：取 `data[]`，每条抽模型名 / 上下文 / 输出上限 /
/// 输入模态 / 推理能力，按创建时间从新到旧排序（模糊匹配优先命中最新的那条）。
fn parse_catalog(payload: &Value, saved_at: i64) -> Result<Catalog, String> {
    let array = payload
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| "响应缺少 data 数组".to_string())?;
    let mut models: Vec<CatalogEntry> = array
        .iter()
        .filter_map(|item| {
            // 模型名：id 取「/」后段转小写（"z-ai/glm-5.3" → "glm-5.3"），与用户填的模型 id 对齐
            let raw_id = item.get("id").and_then(Value::as_str)?;
            // `~` 前缀是 OpenRouter 的**动态别名**（`~deepseek/deepseek-flash-latest`），
            // 会在多个真实模型之间漂移，能力字段取的是路由里最大的那个：实测
            // `deepseek-flash-latest` 声明 max_completion_tokens=943718，而真实的
            // `deepseek-v4.1-flash` 只有 131072。这类条目一旦被模糊匹配命中，就会把
            // 虚高的输出上限写进 models.yml，之后每次请求都被上游 400
            // （`Invalid max_tokens value, the valid range of max_tokens is [1, 393216]`）。
            // 别名不是可配置的模型，直接不进目录。
            if raw_id.starts_with('~') {
                return None;
            }
            let name = raw_id.rsplit('/').next()?.trim().to_lowercase();
            if name.is_empty() {
                return None;
            }
            let context_length = item
                .get("context_length")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if context_length == 0 {
                return None;
            }
            let output_length = item
                .get("top_provider")
                .and_then(|top| top.get("max_completion_tokens"))
                .and_then(Value::as_u64)
                .filter(|value| *value > 0)
                .unwrap_or(DEFAULT_OUTPUT_LENGTH);
            let input_modalities = item
                .get("architecture")
                .and_then(|arch| arch.get("input_modalities"))
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|entry| entry.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let output_modalities = item
                .get("architecture")
                .and_then(|arch| arch.get("output_modalities"))
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|entry| entry.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            // 推理能力：supported_parameters 里带 reasoning 相关参数即视为支持
            let reasoning = item
                .get("supported_parameters")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter().any(|entry| {
                        entry
                            .as_str()
                            .map(|text| text.contains("reasoning"))
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false);
            let created_at = item
                .get("created")
                .and_then(Value::as_i64)
                .filter(|value| *value > 0)
                .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0))
                .map(|dt| dt.to_rfc3339());
            Some(CatalogEntry {
                name,
                context_length,
                output_length,
                input_modalities,
                output_modalities,
                reasoning,
                display_name: item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                created_at,
            })
        })
        .collect();
    if models.is_empty() {
        return Err("目录为空，保留上一次数据".into());
    }
    // 从新到旧：模糊匹配时优先命中新版模型
    models.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(Catalog { saved_at, models })
}

/* ---------- 模糊匹配 ---------- */

/// 在目录里为模型 id 找最贴切的一条，三级优先：
///
/// 1. **精确同名**：目录里就有这个模型时，绝不能被「更新但更长的名字」抢走——
///    实测 `glm-5.3-flash` 会被 `glm-5.3-flashx`（新、名字更长）错配、`gpt-5.2` 会被
///    `gpt-5.2-codex` 错配，就是因为双向包含 + 按时间取首个。
/// 2. **id 里完整出现某目录名**：取最长的那个（越长越具体）；等长时按目录顺序（新的在前）。
/// 3. **目录名包含 id**：用户填的是目录名的片段（如 `glm-5.3` vs `glm-5.3-flash-20260901`），
///    取最短的那个（最接近）。
fn find_entry<'a>(catalog: &'a [CatalogEntry], model_id: &str) -> Option<&'a CatalogEntry> {
    let id = model_id.trim().to_lowercase();
    if id.is_empty() {
        return None;
    }
    if let Some(exact) = catalog.iter().find(|entry| entry.name == id) {
        return Some(exact);
    }
    let longest_contained = catalog
        .iter()
        .filter(|entry| !entry.name.is_empty() && id.contains(&entry.name))
        .max_by_key(|entry| entry.name.len());
    if longest_contained.is_some() {
        return longest_contained;
    }
    catalog
        .iter()
        .filter(|entry| !entry.name.is_empty() && entry.name.contains(&id))
        .min_by_key(|entry| entry.name.len())
}

/// 模糊匹配上下文长度
pub fn fuzzy_context(catalog: &[CatalogEntry], model_id: &str) -> Option<u64> {
    find_entry(catalog, model_id).map(|entry| entry.context_length)
}

/// 模糊匹配输出长度上限（解析时已兜底，命中必有值）
pub fn fuzzy_output(catalog: &[CatalogEntry], model_id: &str) -> Option<u64> {
    find_entry(catalog, model_id).map(|entry| entry.output_length)
}

/// 模糊匹配输入模态是否含图片
pub fn fuzzy_images(catalog: &[CatalogEntry], model_id: &str) -> Option<bool> {
    find_entry(catalog, model_id)
        .map(|entry| entry.input_modalities.iter().any(|item| item == "image"))
}

/// 模糊匹配推理能力
pub fn fuzzy_reasoning(catalog: &[CatalogEntry], model_id: &str) -> Option<bool> {
    find_entry(catalog, model_id).map(|entry| entry.reasoning)
}

/// 模糊匹配输出模态（`image` 表示该模型能生图，而不是只能读图）
pub fn fuzzy_output_modalities(catalog: &[CatalogEntry], model_id: &str) -> Option<Vec<String>> {
    find_entry(catalog, model_id)
        .map(|entry| entry.output_modalities.clone())
        .filter(|modalities| !modalities.is_empty())
}

/* ---------- 每日拉取 ---------- */

/// 拉取目录（未过期则直接返回缓存）：成功全量替换，失败沿用上一次目录。
/// 返回当前生效的目录（可能来自缓存，也可能是 None = 从未成功拉过）。
pub async fn fetch_catalog(app: &tauri::AppHandle, force: bool) -> Result<Option<Catalog>, String> {
    let cached = read_catalog(app);
    if !force {
        if let Some(catalog) = &cached {
            if now_ms().saturating_sub(catalog.saved_at) < CATALOG_TTL_MS
                && !catalog.models.is_empty()
            {
                return Ok(Some(catalog.clone()));
            }
        }
    }

    let client = crate::http::client_builder()
        .timeout(FETCH_TIMEOUT)
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败：{e}"))?;
    let response = client.get(CATALOG_URL).send().await;
    let catalog = match response {
        Ok(resp) if resp.status().is_success() => {
            let payload: Value = resp
                .json()
                .await
                .map_err(|e| format!("解析响应失败：{e}"))?;
            let parsed = parse_catalog(&payload, now_ms())?;
            log::info!("OpenRouter 模型目录已更新：{} 条", parsed.models.len());
            let app2 = app.clone();
            let to_write = parsed.clone();
            let _ =
                tauri::async_runtime::spawn_blocking(move || write_catalog(&app2, &to_write)).await;
            parsed
        }
        Ok(resp) => {
            let status = resp.status().as_u16();
            // 非 2xx：沿用旧目录（有则用，无则把原因交给调用方）
            return match cached {
                Some(catalog) if !catalog.models.is_empty() => {
                    log::warn!("OpenRouter 目录 HTTP {status}，沿用上一次缓存");
                    Ok(Some(catalog))
                }
                _ => Err(format!("HTTP {status}")),
            };
        }
        Err(error) => {
            return match cached {
                Some(catalog) if !catalog.models.is_empty() => {
                    log::warn!("OpenRouter 目录拉取失败（{error}），沿用上一次缓存");
                    Ok(Some(catalog))
                }
                _ => Err(format!("请求失败：{error}")),
            };
        }
    };
    Ok(Some(catalog))
}

/// 启动时后台拉取（失败只记日志，不打扰用户）
pub fn spawn_daily_fetch(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = fetch_catalog(&app, false).await {
            log::warn!("OpenRouter 模型目录拉取失败（沿用上一次）：{error}");
        }
    });
}

/* ---------- Tauri 命令 ---------- */

/// 目录状态（设置页展示「上次更新 / 收录条数」；models 用于前端做模糊匹配预览）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSnapshot {
    pub fetched: bool,
    pub saved_at: i64,
    pub count: usize,
    /// 是否处于过期状态（前端可提示「可刷新」）
    pub stale: bool,
}

/// 查询目录状态；`refresh = true` 时强制重拉（设置页「立即更新」按钮）
#[tauri::command]
pub async fn openrouter_catalog_status(
    app: tauri::AppHandle,
    refresh: bool,
) -> Result<CatalogSnapshot, String> {
    let catalog = fetch_catalog(&app, refresh).await?;
    Ok(match catalog {
        Some(catalog) => CatalogSnapshot {
            fetched: true,
            stale: now_ms().saturating_sub(catalog.saved_at) >= CATALOG_TTL_MS,
            count: catalog.models.len(),
            saved_at: catalog.saved_at,
        },
        None => CatalogSnapshot {
            fetched: false,
            saved_at: 0,
            count: 0,
            stale: true,
        },
    })
}

/// 单条模型的元数据查询结果（未命中字段为 None，前端回落到自己的默认值）
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelMetadata {
    pub matched: bool,
    pub context_length: Option<u64>,
    pub output_length: Option<u64>,
    pub images: Option<bool>,
    pub reasoning: Option<bool>,
    /// 输出模态；含 `image` 表示能生图（用于自动判定模型级 `api`）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_modalities: Option<Vec<String>>,
}

/// 按模型 id 批量查询 OpenRouter 目录（拉取模型列表后自动补全元数据用）。
/// 目录未就绪时返回 `fetched = false`，前端按默认值处理即可。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelMetadataResult {
    pub fetched: bool,
    pub saved_at: i64,
    pub models: Vec<(String, ModelMetadata)>,
}

#[tauri::command]
pub async fn lookup_model_metadata(
    app: tauri::AppHandle,
    ids: Vec<String>,
) -> Result<ModelMetadataResult, String> {
    let catalog = fetch_catalog(&app, false).await?;
    let Some(catalog) = catalog else {
        return Ok(ModelMetadataResult {
            fetched: false,
            saved_at: 0,
            models: Vec::new(),
        });
    };
    let entries = catalog.models.as_slice();
    let models = ids
        .into_iter()
        .map(|id| {
            let metadata = ModelMetadata {
                matched: find_entry(entries, &id).is_some(),
                context_length: fuzzy_context(entries, &id),
                output_length: fuzzy_output(entries, &id),
                images: fuzzy_images(entries, &id),
                reasoning: fuzzy_reasoning(entries, &id),
                output_modalities: fuzzy_output_modalities(entries, &id),
            };
            (id, metadata)
        })
        .collect();
    Ok(ModelMetadataResult {
        fetched: true,
        saved_at: catalog.saved_at,
        models,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, ctx: u64, out: u64, created: &str) -> CatalogEntry {
        CatalogEntry {
            name: name.to_string(),
            context_length: ctx,
            output_length: out,
            input_modalities: vec![],
            output_modalities: vec![],
            reasoning: false,
            display_name: String::new(),
            created_at: Some(created.to_string()),
        }
    }

    #[test]
    fn fuzzy_prefers_newest_and_matches_case_insensitive() {
        let catalog = vec![
            entry("glm-4.6", 200_000, 131_072, "2026-07-01T00:00:00Z"),
            entry("qwen3.8-27b", 262_144, 8_192, "2026-08-14T17:00:00Z"),
            entry(
                "qwen3.8-27b-20260801",
                131_072,
                4_096,
                "2026-08-01T00:00:00Z",
            ),
        ];
        // 大小写不敏感 + 前缀段忽略（"Qwen/Qwen3.8-27B" → qwen3.8-27b）
        assert_eq!(fuzzy_context(&catalog, "Qwen/Qwen3.8-27B"), Some(262_144));
        assert_eq!(fuzzy_output(&catalog, "Qwen/Qwen3.8-27B"), Some(8_192));
        // id 含目录名（带后缀）→ 取最长的那个目录名（越具体越准）
        assert_eq!(
            fuzzy_context(&catalog, "qwen3.8-27b-instruct"),
            Some(262_144)
        );
        // 目录名含 id → 取最短的那个（最接近）
        assert_eq!(fuzzy_context(&catalog, "glm-4.6"), Some(200_000));
        // 未收录
        assert_eq!(fuzzy_context(&catalog, "no-such-model"), None);
        assert_eq!(fuzzy_reasoning(&catalog, "no-such-model"), None);
    }

    /// 回归：双向包含若按目录顺序取首个，会把 A 错配到「更新且名字更长」的 A-后缀 模型
    #[test]
    fn exact_name_wins_over_longer_newer_variant() {
        let catalog = vec![
            // 新版本排在前面（created 从新到旧），名字更长
            entry("glm-5.3-flashx", 1_048_576, 131_072, "2026-09-01T00:00:00Z"),
            entry("glm-5.3-flash", 1_048_576, 131_072, "2026-08-01T00:00:00Z"),
        ];
        // 精确同名必须命中自己，而不是 flashx
        assert_eq!(
            find_entry(&catalog, "glm-5.3-flash").map(|e| e.name.as_str()),
            Some("glm-5.3-flash")
        );
        assert_eq!(
            find_entry(&catalog, "glm-5.3-flashx").map(|e| e.name.as_str()),
            Some("glm-5.3-flashx")
        );

        let codex = vec![
            entry("gpt-5.2-codex", 400_000, 128_000, "2026-09-01T00:00:00Z"),
            entry("gpt-5.2", 400_000, 128_000, "2026-08-01T00:00:00Z"),
        ];
        assert_eq!(
            find_entry(&codex, "gpt-5.2").map(|e| e.name.as_str()),
            Some("gpt-5.2")
        );

        // 没有精确同名时，取 id 里出现的**最长**目录名（最具体）
        let variants = vec![
            entry("gpt-5.2", 100, 10, "2026-09-01T00:00:00Z"),
            entry("gpt-5.2-codex", 200, 20, "2026-08-01T00:00:00Z"),
        ];
        assert_eq!(
            fuzzy_context(&variants, "openai/gpt-5.2-codex-high"),
            Some(200)
        );
    }

    #[test]
    fn parse_extracts_capabilities_and_sorts_newest_first() {
        let payload: Value = serde_json::json!({
            "data": [
                {
                    "id": "vendor/old-model",
                    "context_length": 1000,
                    "created": 1_700_000_000_i64,
                    "architecture": { "input_modalities": ["text"] },
                    "supported_parameters": ["temperature"]
                },
                {
                    "id": "Vendor/New-Model",
                    "context_length": 2000,
                    "top_provider": { "max_completion_tokens": 4096 },
                    "created": 1_800_000_000_i64,
                    "architecture": { "input_modalities": ["text", "image"] },
                    "supported_parameters": ["reasoning", "temperature"]
                }
            ]
        });
        let catalog = parse_catalog(&payload, 1_234).unwrap();
        assert_eq!(catalog.models.len(), 2);
        // id 后段转小写，created 从新到旧
        assert_eq!(catalog.models[0].name, "new-model");
        assert_eq!(catalog.models[0].context_length, 2000);
        assert_eq!(catalog.models[0].output_length, 4096);
        assert!(catalog.models[0].reasoning);
        assert_eq!(catalog.models[0].input_modalities, vec!["text", "image"]);
        assert_eq!(catalog.models[1].name, "old-model");
        // 未提供 max_completion_tokens → 兜底默认值
        assert_eq!(catalog.models[1].output_length, DEFAULT_OUTPUT_LENGTH);
        assert!(!catalog.models[1].reasoning);
    }

    /// 回归：OpenRouter 的 `~vendor/model-latest` 动态别名不入目录。
    ///
    /// 实测 `~deepseek/deepseek-flash-latest` 声明 max_completion_tokens=943718，
    /// 而真实模型 `deepseek-v4.1-flash` 只有 131072；别名一旦被模糊匹配命中，
    /// 就会把虚高上限写进 models.yml，导致每次请求都被上游 400。
    #[test]
    fn parse_drops_dynamic_tilde_aliases() {
        let payload: Value = serde_json::json!({
            "data": [
                {
                    "id": "~deepseek/deepseek-flash-latest",
                    "context_length": 1_048_576,
                    "top_provider": { "max_completion_tokens": 943_718 }
                },
                {
                    "id": "deepseek/deepseek-v4.1-flash",
                    "context_length": 1_048_576,
                    "top_provider": { "max_completion_tokens": 131_072 }
                }
            ]
        });
        let catalog = parse_catalog(&payload, 1).unwrap();
        assert_eq!(catalog.models.len(), 1, "动态别名不应进目录");
        assert_eq!(catalog.models[0].name, "deepseek-v4.1-flash");
        // 别名被丢掉后，`deepseek-flash` 这类模糊 id 不再命中虚高条目
        assert_eq!(fuzzy_output(&catalog.models, "deepseek-flash"), None);
        assert_eq!(
            fuzzy_output(&catalog.models, "deepseek-v4.1-flash"),
            Some(131_072)
        );
    }

    #[test]
    fn parse_rejects_empty_or_missing_data() {
        assert!(parse_catalog(&serde_json::json!({}), 0).is_err());
        // context_length 缺失 / 为 0 的条目直接丢弃，全丢则整体失败
        let empty = serde_json::json!({ "data": [{ "id": "a/b" }] });
        assert!(parse_catalog(&empty, 0).is_err());
    }

    #[test]
    fn fuzzy_images_reports_modality() {
        let mut catalog = vec![entry(
            "vision-model",
            200_000,
            8_192,
            "2026-08-01T00:00:00Z",
        )];
        catalog[0].input_modalities = vec!["text".into(), "image".into()];
        assert_eq!(fuzzy_images(&catalog, "vision-model"), Some(true));
        assert_eq!(fuzzy_images(&catalog, "text-only"), None);
    }

    /// 生图模型识别靠 output_modalities：输入带 image 只是「能看图」
    #[test]
    fn output_modalities_distinguish_generators_from_viewers() {
        let mut catalog = vec![
            entry("vision-model", 200_000, 8_192, "2026-08-01T00:00:00Z"),
            entry("image-model", 32_768, 32_768, "2026-08-02T00:00:00Z"),
        ];
        catalog[0].input_modalities = vec!["text".into(), "image".into()];
        catalog[0].output_modalities = vec!["text".into()];
        catalog[1].input_modalities = vec!["text".into()];
        catalog[1].output_modalities = vec!["image".into()];
        assert_eq!(
            fuzzy_output_modalities(&catalog, "vision-model"),
            Some(vec!["text".to_string()])
        );
        assert_eq!(
            fuzzy_output_modalities(&catalog, "image-model"),
            Some(vec!["image".to_string()])
        );
        // 旧缓存没有该字段 → None（调用方回落「不自动判定」）
        assert_eq!(fuzzy_output_modalities(&catalog, "no-such-model"), None);
    }

    #[test]
    fn parse_reads_output_modalities() {
        let payload: Value = serde_json::json!({
            "data": [{
                "id": "google/gemini-2.5-flash-image",
                "context_length": 32_768,
                "architecture": {
                    "input_modalities": ["text", "image"],
                    "output_modalities": ["image"]
                }
            }]
        });
        let catalog = parse_catalog(&payload, 1).unwrap();
        assert_eq!(catalog.models[0].output_modalities, vec!["image"]);
    }
}
