// 壁纸导入：把用户选的本地图片复制进应用自管的 `app_local_data/wallpapers/` 目录。
//
// ## 为什么不能直接用 `convertFileSrc(用户路径)`
//
// asset 协议的 scope 来自 `tauri.conf.json` 的 `app.security.assetProtocol.scope`，
// 只授权 `$PICTURE` / `$DESKTOP` / `$DOWNLOAD` / `$DOCUMENT` 与 omp blobs。
// 用户把图库放在 `D:\相册与图片\…` 这类自建目录时，`convertFileSrc` 照样拼得出
// `http://asset.localhost/D:/…`，但请求到达 Rust 侧即被 `scope.is_allowed` 判为
// 403 —— 前端拿到的是一个**看起来合法的 URL**，于是 toast 报成功、输入框回填，
// 壁纸却一次都没渲染出来。重启后 store 里的 URL 仍在，请求再次被拒，用户看到
// 「设置生效了，重启就失效」。
//
// 收进自管目录后：scope 授权 `$APPLOCALDATA/wallpapers/**`，与桌宠精灵图缓存
// （`app_data/pets/<slug>/sprite.webp`）、omp blobs 同属「资源进应用自己的目录」
// 的既有模式，同时根治「原图被移动/删除后壁纸失效」。
//
// ## 为什么文件名不能固定
//
// asset URL 由文件路径生成：路径不变则 URL 不变。而**同一个 background-image URL
// 浏览器不会重新取图**（实测 Chromium：CSS 里重复设置同一 URL，请求计数不增加），
// 于是换同格式图片时前端拿到同一个 URL，watch 不触发、页面继续显示旧图，
// 用户描述为「选了新图但壁纸没变」。文件名带单调后缀，保证每次导入都产生新 URL。
//
// ## 安全边界
//
// - 只接受扩展名白名单（与设置页选图过滤器一致），不嗅探内容；
// - 拒绝目录与空路径；
// - 有体积上限，防止误选一张几百 MB 的图把磁盘写满；
// - 文件名 = 固定前缀 + Unix 毫秒后缀 + 白名单扩展名，**不含任何来自用户路径的
//   输入**，不存在路径穿越或文件名注入面。
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::Manager;

/// 单张壁纸体积上限。4K 壁纸通常 3–8MB，16MB 与 `read_image_file` 同口径。
const MAX_WALLPAPER_BYTES: u64 = 16 * 1024 * 1024;

/// 扩展名白名单（小写）。与设置页 `pickLocalBackground` 的过滤器一致：
/// 含 avif，svg 不收（矢量文本，浏览器里当壁纸意义不大且体积不可控）。
const WALLPAPER_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"];

/// 壁纸目录名：`app_local_data_dir()/wallpapers`。
///
/// 用 localdata 而非 data：Windows 上前者是 `%LOCALAPPDATA%`（本机、不同步），
/// 壁纸是本机资源，没有跨机器同步的价值。
const WALLPAPER_DIR: &str = "wallpapers";

/// 壁纸文件名前缀：实际文件名是 `wallpaper-<Unix 毫秒>.<ext>`，见 `wallpaper_file_name`。
const WALLPAPER_STEM: &str = "wallpaper";

/// 生成本次导入的文件名：固定前缀 + 毫秒时间戳 + 白名单扩展名。
///
/// 后缀只有一个作用：让每次导入落在不同路径上，从而拿到不同的 asset URL。
/// 同一 URL 的 `background-image` 浏览器不会重新取图，换图会表现为「点了没反应」。
/// 只含数字，无任何用户输入，无路径穿越面；时间戳撞车时顺延。
fn wallpaper_file_name(dir: &Path, ext: &str) -> PathBuf {
    let mut millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0);
    loop {
        let candidate = dir.join(format!("{WALLPAPER_STEM}-{millis}.{ext}"));
        if !candidate.exists() {
            return candidate;
        }
        millis += 1;
    }
}

/// 扩展名 → 白名单内的小写形式；不在表内返回 None。
fn extension_of(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.trim().to_ascii_lowercase();
    WALLPAPER_EXTENSIONS.contains(&ext.as_str()).then_some(ext)
}

/// `app_local_data/wallpapers` 的绝对路径（不创建目录）。
fn wallpaper_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("无法定位应用本地数据目录：{err}"))?;
    Ok(dir.join(WALLPAPER_DIR))
}

/// 源文件是否已经在壁纸目录内：是则原样返回，不复制。
///
/// 启动自愈与重复选同一张图都会走到这里，避免每次重启都把 4K 图再拷一遍。
fn inside_wallpaper_dir(path: &Path, dir: &Path) -> bool {
    path.starts_with(dir)
}

/// 清掉壁纸目录里的其它壁纸文件：换图后磁盘只留一份。
///
/// 同时认旧命名 `wallpaper.<ext>`（v1.78.1 用过的固定名）与新命名
/// `wallpaper-<毫秒>.<ext>`；保留非壁纸文件（目录是应用自管的，出现别的东西不删）。
fn clear_other_wallpapers(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || path == keep {
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let is_wallpaper = name
            .strip_prefix(WALLPAPER_STEM)
            .is_some_and(|rest| rest.starts_with('.') || rest.starts_with('-'));
        if is_wallpaper {
            if let Err(error) = std::fs::remove_file(&path) {
                log::warn!("清理旧壁纸失败（可忽略）：{}：{error}", path.display());
            }
        }
    }
}

/// 导入一张本地图片作为壁纸，返回自管目录下的绝对路径。
fn import_wallpaper_impl(app: &tauri::AppHandle, path: String) -> Result<String, String> {
    let dir = wallpaper_dir(app)?;
    let stored = import_into_dir(&dir, path.trim())?;
    Ok(stored.to_string_lossy().into_owned())
}

/// 导入的纯逻辑部分（不含 Tauri 依赖，便于单测）：校验源图后复制进 `dir`。
fn import_into_dir(dir: &Path, source_text: &str) -> Result<PathBuf, String> {
    if source_text.is_empty() {
        return Err("图片路径为空".to_string());
    }
    let source = Path::new(source_text);
    let ext = extension_of(source).ok_or_else(|| format!("不是支持的图片格式：{source_text}"))?;
    if !source.is_file() {
        return Err(format!("图片文件不存在：{source_text}"));
    }
    let size = std::fs::metadata(source)
        .map_err(|err| format!("读取图片属性失败：{err}"))?
        .len();
    if size == 0 {
        return Err(format!("图片文件为空：{source_text}"));
    }
    if size > MAX_WALLPAPER_BYTES {
        return Err(format!(
            "图片过大（{:.1} MB，上限 {:.0} MB）：{source_text}",
            size as f64 / 1024.0 / 1024.0,
            MAX_WALLPAPER_BYTES as f64 / 1024.0 / 1024.0
        ));
    }

    if inside_wallpaper_dir(source, dir) {
        // 已在自管目录（重启自愈 / 重复选择）：内容已就位，无需复制
        return Ok(source.to_path_buf());
    }

    std::fs::create_dir_all(dir).map_err(|err| format!("创建壁纸目录失败：{err}"))?;
    let target = wallpaper_file_name(dir, &ext);
    std::fs::copy(source, &target).map_err(|err| format!("复制壁纸失败：{err}"))?;
    clear_other_wallpapers(dir, &target);
    Ok(target)
}

/// 导入本地图片为壁纸（Tauri 命令）。
///
/// 前端拿返回的绝对路径调 `convertFileSrc` 生成 asset URL——该 URL 落在
/// `assetProtocol.scope` 的 `$APPLOCALDATA/wallpapers/**` 内，重启后依然放行。
#[tauri::command]
pub async fn import_wallpaper(app: tauri::AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || import_wallpaper_impl(&app, path))
        .await
        .map_err(|err| format!("导入壁纸任务失败：{err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_whitelist_is_case_insensitive() {
        assert_eq!(extension_of(Path::new("a/b.PNG")), Some("png".to_string()));
        assert_eq!(extension_of(Path::new("x.JPEG")), Some("jpeg".to_string()));
        assert_eq!(extension_of(Path::new("x.avif")), Some("avif".to_string()));
        assert_eq!(extension_of(Path::new("x.jpg ")), Some("jpg".to_string()));
    }

    #[test]
    fn non_image_extensions_are_rejected() {
        // svg 是矢量文本；pdf / 无扩展名同理
        assert_eq!(extension_of(Path::new("a.svg")), None);
        assert_eq!(extension_of(Path::new("a.pdf")), None);
        assert_eq!(extension_of(Path::new("noext")), None);
    }

    #[test]
    fn wallpaper_file_name_is_unique_per_import() {
        // 同一毫秒内连续两次导入也必须落在不同路径上：路径不变 = asset URL 不变 =
        // 浏览器不重新取图，换图表现为「点了没反应」。
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-wallpaper-name-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let first = wallpaper_file_name(&dir, "png");
        std::fs::write(&first, b"x").expect("touch first");
        let second = wallpaper_file_name(&dir, "png");
        assert_ne!(first, second, "two imports must produce different paths");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wallpaper_file_name_has_no_user_input() {
        // 文件名只由固定前缀 + 数字 + 白名单扩展名组成，路径穿越与注入无从下手
        let dir = Path::new("C:\\base");
        let name = wallpaper_file_name(dir, "png");
        let name = name.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with("wallpaper-"), "got {name}");
        assert!(name.ends_with(".png"), "got {name}");
        assert!(
            name.trim_start_matches("wallpaper-")
                .trim_end_matches(".png")
                .chars()
                .all(|c| c.is_ascii_digit()),
            "got {name}"
        );
    }

    #[test]
    fn consecutive_imports_produce_distinct_paths() {
        // 端到端回归：连续两次导入同格式图片必须返回不同路径。
        // 这正是用户报的「换了背景图没反应」——路径相同则 asset URL 相同，
        // 浏览器不会重新取图。
        let root = std::env::temp_dir().join(format!(
            "ompdesktop-wallpaper-import-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let src_dir = root.join("src");
        let dst_dir = root.join("dst");
        std::fs::create_dir_all(&src_dir).expect("create src");
        std::fs::create_dir_all(&dst_dir).expect("create dst");

        let a = src_dir.join("a.jpg");
        let b = src_dir.join("b.jpg");
        std::fs::write(&a, b"first-image").expect("write a");
        std::fs::write(&b, b"second-image").expect("write b");

        let first = import_into_dir(&dst_dir, a.to_str().unwrap()).expect("import a");
        let second = import_into_dir(&dst_dir, b.to_str().unwrap()).expect("import b");

        assert_ne!(
            first, second,
            "两次导入必须落到不同路径（否则 URL 不变、不刷新）"
        );
        assert_eq!(std::fs::read(&second).unwrap(), b"second-image");
        assert!(!first.exists(), "旧壁纸应被清理，磁盘只留一份");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reimport_inside_wallpaper_dir_keeps_path() {
        // 启动自愈走这条：URL 已在自管目录内，必须原样返回，不能每次重启都换文件
        let root = std::env::temp_dir().join(format!(
            "ompdesktop-wallpaper-idempotent-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create dir");
        let existing = root.join("wallpaper-1000.jpg");
        std::fs::write(&existing, b"x").expect("write");

        let stored = import_into_dir(&root, existing.to_str().unwrap()).expect("import");
        assert_eq!(stored, existing);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_and_new_names_are_both_cleaned() {
        let dir =
            std::env::temp_dir().join(format!("ompdesktop-wallpaper-clean-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let keep = dir.join("wallpaper-2000.jpg");
        let legacy = dir.join("wallpaper.jpg");
        let stale = dir.join("wallpaper-1000.png");
        let foreign = dir.join("notes.txt");
        for path in [&keep, &legacy, &stale, &foreign] {
            std::fs::write(path, b"x").expect("touch");
        }

        clear_other_wallpapers(&dir, &keep);

        assert!(keep.exists(), "当前壁纸不能被删");
        assert!(!legacy.exists(), "旧固定名壁纸应被清理");
        assert!(!stale.exists(), "更早的带后缀壁纸应被清理");
        assert!(foreign.exists(), "非壁纸文件必须保留");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
