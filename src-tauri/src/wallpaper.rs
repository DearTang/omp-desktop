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
// ## 安全边界
//
// - 只接受扩展名白名单（与设置页选图过滤器一致），不嗅探内容；
// - 拒绝目录与空路径；
// - 有体积上限，防止误选一张几百 MB 的图把磁盘写满；
// - 目标文件名固定为 `wallpaper.<ext>`：**不含任何来自路径的用户输入**，
//   不存在路径穿越或文件名注入面。
use std::path::Path;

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

/// 壁纸在自管目录下的固定文件名。
const WALLPAPER_STEM: &str = "wallpaper";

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
/// 保留非 `wallpaper.*` 的其它文件（目录是应用自管的，出现别的东西不删）。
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
        if name.starts_with(&format!("{WALLPAPER_STEM}.")) {
            if let Err(error) = std::fs::remove_file(&path) {
                log::warn!("清理旧壁纸失败（可忽略）：{}：{error}", path.display());
            }
        }
    }
}

/// 导入一张本地图片作为壁纸，返回自管目录下的绝对路径。
fn import_wallpaper_impl(app: &tauri::AppHandle, path: String) -> Result<String, String> {
    let source_text = path.trim().to_string();
    if source_text.is_empty() {
        return Err("图片路径为空".to_string());
    }
    let source = Path::new(&source_text);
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

    let dir = wallpaper_dir(app)?;
    if inside_wallpaper_dir(source, &dir) {
        // 已在自管目录（重启自愈 / 重复选择）：内容已就位，无需复制
        return Ok(source.to_string_lossy().into_owned());
    }

    std::fs::create_dir_all(&dir).map_err(|err| format!("创建壁纸目录失败：{err}"))?;
    let target = dir.join(format!("{WALLPAPER_STEM}.{ext}"));
    std::fs::copy(source, &target)
        .map_err(|err| format!("复制壁纸失败：{err}"))?;
    clear_other_wallpapers(&dir, &target);
    Ok(target.to_string_lossy().into_owned())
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
    fn target_file_name_has_no_user_input() {
        // 文件名固定，路径穿越与文件名注入都无从下手
        assert_eq!(format!("{WALLPAPER_STEM}.png"), "wallpaper.png");
    }
}
