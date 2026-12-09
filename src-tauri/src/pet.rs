//! 桌宠（desktop-pet）：petdex（https://petdex.dev）像素桌宠的置顶透明小窗。
//!
//! 窗口只负责承载 webview；宠物渲染（清单拉取、8×9 精灵图 steps 动画）
//! 与宠物选择都在前端 `/desktop-pet` 路由完成。运行状态由主窗口经
//! `pet://state` 事件推送（idle / running / failed / waving）。
//! 选中的宠物精灵图会缓存到 `app_data/pets/<slug>/sprite.webp`（pet_cache_*），
//! 离线时桌宠从缓存加载，不再依赖 petdex 可达。
//!
//! 与悬浮球同款约束：窗口创建必须离开主线程（同步命令在主线程建窗会死锁）。
//!
//! 精灵图下载在 Rust 侧（`pet_sheet_fetch`）：webview fetch 拿字节再经 invoke 传
//! `Vec<u8>` 会序列化成数百万元素的 JSON 数组，慢且曾静默失败（缓存从未写成功）；
//! 后端下载直接落盘并经 `tauri::ipc::Response` 二进制通道返回。
use tauri::{ipc::Response, Manager};

pub(crate) const PET_LABEL: &str = "desktop-pet";
/// 宠物清单（1.7MB+，4868 只）：磁盘缓存 + ETag 条件请求，过期后台 304 刷新近乎零流量
const MANIFEST_URL: &str = "https://petdex.dev/api/manifest";
const MANIFEST_TTL_MS: u64 = 24 * 60 * 60 * 1000;

/// 宠物缓存根目录：`app_data_dir/pets/<slug>/sprite.webp`
fn pet_cache_path(app: &tauri::AppHandle, slug: &str) -> Result<std::path::PathBuf, String> {
    // slug 只允许字母数字与连字符，防止路径穿越
    let safe: String = slug
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    if safe.is_empty() {
        return Err("无效的宠物 slug".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("pets")
        .join(safe);
    Ok(dir.join("sprite.webp"))
}

/// 后台线程写缓存（下载成功但写盘失败时，调用方仍可用已下载字节渲染，故错误向上返回）。
/// `display_name` 非空时随缓存写 meta.json，供本地宠物库直接显示宠物名（本地导入 /
/// 清单未覆盖的宠物没有清单名可查）。
fn pet_cache_store(
    app: &tauri::AppHandle,
    slug: &str,
    bytes: &[u8],
    display_name: &str,
) -> Result<(), String> {
    let path = pet_cache_path(app, slug)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        if !display_name.is_empty() {
            if let Ok(text) =
                serde_json::to_string(&serde_json::json!({ "displayName": display_name }))
            {
                let _ = std::fs::write(parent.join("meta.json"), text);
            }
        }
    } else {
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 后端下载 petdex 精灵图：写入本地缓存并按二进制返回（无缓存命中路径的前端入口）。
/// URL 限定 petdex 资产域，防止命令被当作任意代理使用。displayName 随缓存落 meta.json。
#[tauri::command]
pub async fn pet_sheet_fetch(
    app: tauri::AppHandle,
    url: String,
    slug: String,
    display_name: Option<String>,
) -> Result<Response, String> {
    if !url.starts_with("https://assets.petdex.dev/") {
        return Err("非 petdex 资产地址".into());
    }
    let client = crate::http::client();
    let response = client
        .get(url)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    const MAX_SHEET: u64 = 24 * 1024 * 1024;
    if response.content_length().is_some_and(|len| len > MAX_SHEET) {
        return Err("精灵图超出大小上限".into());
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_SHEET {
        return Err("精灵图超出大小上限".into());
    }
    // Bytes 的 clone 是引用计数（不拷贝）：缓存写盘与 IPC 返回共用同一份底层内存，
    // 只在返回 IPC 响应时物化一次（此前两次 to_vec 双份峰值内存）
    let cached = bytes.clone();
    let stored = tauri::async_runtime::spawn_blocking({
        let display_name = display_name.unwrap_or_default();
        move || pet_cache_store(&app, &slug, &cached, &display_name)
    })
    .await
    .map_err(|e| format!("桌宠缓存任务失败：{e}"))?;
    if let Err(e) = stored {
        // 渲染不受影响（字节已到手），只是下次启动还得再下载一次
        log::warn!("桌宠精灵图缓存写入失败：{e}");
    }
    Ok(Response::new(bytes.to_vec()))
}

/// 读取本地缓存的宠物精灵图（二进制返回；空 body = 无缓存，前端回退在线拉取）
#[tauri::command]
pub async fn pet_cache_load(app: tauri::AppHandle, slug: String) -> Result<Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let path = pet_cache_path(&app, &slug)?;
        if path.exists() {
            std::fs::read(&path).map_err(|e| e.to_string())
        } else {
            Ok(Vec::new())
        }
    })
    .await
    .map_err(|e| format!("桌宠缓存读取失败：{e}"))??;
    Ok(Response::new(bytes))
}

/* ---------- 宠物清单：磁盘缓存 + TTL + ETag 条件刷新 ---------- */

/// 清单磁盘缓存结构（pets 保持上游原样，不逐字段建模，抗清单字段演进）
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestCache {
    saved_at: i64,
    #[serde(default)]
    etag: Option<String>,
    pets: serde_json::Value,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetManifestInfo {
    pets: serde_json::Value,
    cached_at: i64,
}

fn manifest_cache_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("pets");
    Ok(dir.join("manifest.json"))
}

fn read_manifest_cache(app: &tauri::AppHandle) -> Option<ManifestCache> {
    let path = manifest_cache_path(app).ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_manifest_cache(app: &tauri::AppHandle, cache: &ManifestCache) {
    let Ok(path) = manifest_cache_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(cache) {
        let _ = std::fs::write(path, text);
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 宠物清单（本地缓存优先）：24h 内直接用盘缓存；过期带 ETag 条件请求刷新
/// （304 秒回、200 全量 1.7MB 一次）；离线时退回旧缓存。pets 字段原样透传给前端。
#[tauri::command]
pub async fn pet_manifest(app: tauri::AppHandle) -> Result<PetManifestInfo, String> {
    let cached = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || read_manifest_cache(&app)
    })
    .await
    .map_err(|e| format!("清单缓存读取失败：{e}"))?;

    if let Some(cache) = &cached {
        if now_ms().saturating_sub(cache.saved_at) < MANIFEST_TTL_MS as i64 && cache.pets.is_array()
        {
            return Ok(PetManifestInfo {
                pets: cache.pets.clone(),
                cached_at: cache.saved_at,
            });
        }
    }

    let client = crate::http::client();
    let mut request = client
        .get(MANIFEST_URL)
        .timeout(std::time::Duration::from_secs(30));
    if let Some(etag) = cached.as_ref().and_then(|cache| cache.etag.as_deref()) {
        request = request.header(reqwest::header::IF_NONE_MATCH, etag);
    }
    let response = request.send().await.map_err(|e| e.to_string())?;
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if response.status() == reqwest::StatusCode::NOT_MODIFIED {
        // 内容没变：只更新落盘时间，免掉 1.7MB 全量
        if let Some(mut cache) = cached {
            cache.saved_at = now_ms();
            cache.etag = etag.or(cache.etag);
            let info = PetManifestInfo {
                pets: cache.pets.clone(),
                cached_at: cache.saved_at,
            };
            let app2 = app.clone();
            let _ =
                tauri::async_runtime::spawn_blocking(move || write_manifest_cache(&app2, &cache))
                    .await;
            return Ok(info);
        }
    }
    if response.status().is_success() {
        let body: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
        if body.get("pets").is_some_and(|pets| pets.is_array()) {
            let cache = ManifestCache {
                saved_at: now_ms(),
                etag,
                pets: body["pets"].clone(),
            };
            let info = PetManifestInfo {
                pets: cache.pets.clone(),
                cached_at: cache.saved_at,
            };
            let app2 = app.clone();
            let _ =
                tauri::async_runtime::spawn_blocking(move || write_manifest_cache(&app2, &cache))
                    .await;
            return Ok(info);
        }
    }

    // 刷新失败（304 无缓存可续 / 非 200 / 响应异常）：退回旧盘缓存
    if let Some(cache) = cached {
        if cache.pets.is_array() {
            return Ok(PetManifestInfo {
                pets: cache.pets,
                cached_at: cache.saved_at,
            });
        }
    }
    Err("宠物清单拉取失败（petdex.dev 不可达且无本地缓存）".into())
}

/* ---------- 本地宠物库：已缓存精灵图的枚举与清理 ---------- */

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetCacheEntry {
    pub slug: String,
    pub bytes: u64,
    pub cached_at: i64,
    /// 缓存时记录的宠物名（meta.json；在线下载或本地导入时写入，可能缺省）
    pub display_name: Option<String>,
}

/// 读取宠物目录下 meta.json 里的 displayName（无文件/解析失败返回 None）
fn read_pet_meta_name(dir: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("meta.json")).ok()?;
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()?
        .get("displayName")?
        .as_str()
        .map(str::to_owned)
}

/// 列出本地已缓存的宠物（app_data/pets/<slug>/sprite.webp）
#[tauri::command]
pub async fn pet_cache_list(app: tauri::AppHandle) -> Result<Vec<PetCacheEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("pets");
        let mut entries = Vec::new();
        let dir = std::fs::read_dir(&root).map_err(|e| e.to_string())?;
        for item in dir.flatten() {
            if !item.path().is_dir() {
                continue; // manifest.json 等文件跳过
            }
            let Some(slug) = item.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let sheet = item.path().join("sprite.webp");
            let Ok(meta) = std::fs::metadata(&sheet) else {
                continue;
            };
            let cached_at = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            entries.push(PetCacheEntry {
                slug,
                bytes: meta.len(),
                cached_at,
                display_name: read_pet_meta_name(&item.path()),
            });
        }
        entries.sort_by(|a, b| b.cached_at.cmp(&a.cached_at));
        Ok(entries)
    })
    .await
    .map_err(|e| format!("宠物库扫描失败：{e}"))?
}

/// 删除一只宠物的本地缓存（正在使用不影响当前渲染，下次启动回退在线拉取）
#[tauri::command]
pub async fn pet_cache_remove(app: tauri::AppHandle, slug: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let safe: String = slug
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        if safe.is_empty() {
            return Err("无效的宠物 slug".into());
        }
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("pets")
            .join(&safe);
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| format!("宠物缓存删除失败：{e}"))?
}

/* ---------- 本地导入：宠物文件夹（pet.json + 精灵图）直接拷入缓存 ---------- */

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetImportResult {
    pub slug: String,
    pub display_name: String,
    pub bytes: u64,
}

/// 精灵图字节是否为浏览器可解的图片（webp / png 魔数），防止把任意文件导入当精灵图
fn looks_like_spritesheet(bytes: &[u8]) -> bool {
    bytes.len() >= 12
        && (bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP"
            || bytes.starts_with(b"\x89PNG\r\n\x1a\n"))
}

/// 从本地宠物文件夹导入缓存：文件夹需包含精灵图（pet.json 的 spritesheetPath 或
/// sprite/spritesheet.webp|png），pet.json 可选（提供 id/slug 与 displayName）。
/// 典型来源是 petdex 官方桌面端的安装目录（~/.petdex/pets/<slug>/）。
#[tauri::command]
pub async fn pet_cache_import(
    app: tauri::AppHandle,
    path: String,
) -> Result<PetImportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = std::path::PathBuf::from(&path);
        if !dir.is_dir() {
            return Err("选择的路径不是文件夹".into());
        }

        // pet.json（可选）：id/slug + displayName + spritesheetPath
        let mut slug: Option<String> = None;
        let mut display_name = String::new();
        let mut sheet_rel: Option<String> = None;
        if let Ok(text) = std::fs::read_to_string(dir.join("pet.json")) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                for key in ["id", "slug"] {
                    if let Some(found) = value.get(key).and_then(|v| v.as_str()) {
                        slug = Some(found.to_owned());
                        break;
                    }
                }
                if let Some(name) = value.get("displayName").and_then(|v| v.as_str()) {
                    display_name = name.to_owned();
                }
                if let Some(rel) = value.get("spritesheetPath").and_then(|v| v.as_str()) {
                    // 相对路径为主；绝对路径也必须真的落在该文件夹内。
                    // Path::join 遇到绝对路径会整个替换掉基准，所以「join 后 is_file()」
                    // 等于放行了磁盘上任意可读图片——这里补上 canonicalize 后的包含校验。
                    let candidate = dir.join(rel);
                    let inside = std::fs::canonicalize(&dir)
                        .ok()
                        .zip(std::fs::canonicalize(&candidate).ok())
                        .is_some_and(|(base, real)| real.starts_with(&base));
                    if inside && candidate.is_file() {
                        sheet_rel = Some(rel.to_owned());
                    }
                }
            }
        }
        let slug = slug.unwrap_or_else(|| {
            dir.file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default()
        });

        // 精灵图：pet.json 指定优先，否则按常见命名回退
        let sheet_path = sheet_rel
            .map(|rel| dir.join(rel))
            .or_else(|| {
                [
                    "spritesheet.webp",
                    "sprite.webp",
                    "spritesheet.png",
                    "sprite.png",
                ]
                .iter()
                .map(|name| dir.join(name))
                .find(|p| p.is_file())
            })
            .ok_or_else(|| "文件夹里没找到精灵图（spritesheet.webp / sprite.png 等）".to_owned())?;

        let bytes = std::fs::read(&sheet_path).map_err(|e| format!("精灵图读取失败：{e}"))?;
        if !looks_like_spritesheet(&bytes) {
            return Err("精灵图文件不是 webp/png 图片".into());
        }
        const MAX_SHEET: u64 = 24 * 1024 * 1024;
        if bytes.len() as u64 > MAX_SHEET {
            return Err("精灵图超出大小上限".into());
        }
        let size = bytes.len() as u64;
        pet_cache_store(&app, &slug, &bytes, &display_name)?;
        Ok(PetImportResult {
            slug,
            display_name,
            bytes: size,
        })
    })
    .await
    .map_err(|e| format!("本地导入任务失败：{e}"))?
}

/// 桌宠窗口默认位：屏幕右下角（比悬浮球更靠边），随缩放换算物理像素
fn spawn_pet(app: &tauri::AppHandle) -> Result<(), String> {
    let window = crate::float::build_window(app, PET_LABEL, 96.0, 104.0)?;
    crate::float::watch_dpi(&window, 96.0, 104.0);
    if let Some(monitor) = window.current_monitor().ok().flatten() {
        let scale = monitor.scale_factor();
        let size = monitor.size();
        // 窗口 = 精灵帧盒（96×104）。坐标沿旧版可见精灵位置反推：旧 120×150
        // 窗口内精灵居中（偏移 ~19/23），新窗口精灵贴满 → 补回同样的边距
        let x = size.width as f64 - 211.0 * scale;
        let y = size.height as f64 - 247.0 * scale;
        let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
    }
    crate::visibility::show(app, PET_LABEL);
    log::info!("桌宠窗口已创建");
    Ok(())
}

/// 桌宠开关（async：避免主线程建窗死锁）
#[tauri::command]
pub async fn pet_set(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || pet_set_impl(app, visible))
        .await
        .map_err(|e| format!("桌宠任务失败：{e}"))?
}

fn pet_set_impl(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    if let Some(_window) = app.get_webview_window(PET_LABEL) {
        if visible {
            // 经 visibility::show：桌宠窗口隐藏时前端会暂停精灵动画，恢复时同样要知道
            crate::visibility::show(&app, PET_LABEL);
            log::info!("桌宠窗口已显示");
        } else {
            crate::visibility::hide(&app, PET_LABEL);
        }
        return Ok(());
    }
    if !visible {
        return Ok(());
    }
    spawn_pet(&app)
}

/* ---------- 右键菜单：窗口已收紧到精灵大小（96×104），HTML 菜单放不下 → 原生菜单 ----------
 * 文案由前端按当前语言传入；选择结果经 pet://menu 事件回前端，复用原有三段逻辑。 */

#[derive(serde::Deserialize)]
pub struct PetMenuLabels {
    pub random: String,
    pub manage: String,
    pub hide: String,
}

/// 在鼠标处弹出桌宠原生菜单（随机换一只 / 管理宠物 / 隐藏桌宠）
#[tauri::command]
pub fn pet_open_menu(
    app: tauri::AppHandle,
    window: tauri::Window,
    labels: PetMenuLabels,
) -> Result<(), String> {
    use tauri::menu::{ContextMenu, IsMenuItem, Menu, MenuItem};
    let random = MenuItem::with_id(&app, "pet-menu-random", labels.random, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let manage = MenuItem::with_id(&app, "pet-menu-manage", labels.manage, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let hide = MenuItem::with_id(&app, "pet-menu-hide", labels.hide, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let items: Vec<&dyn IsMenuItem<tauri::Wry>> = vec![&random, &manage, &hide];
    let menu = Menu::with_items(&app, &items).map_err(|e| e.to_string())?;
    menu.popup(window).map_err(|e| e.to_string())
}
