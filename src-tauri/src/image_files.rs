//! 读本地图片文件为 base64，供输入栏的多模态 `images` 字段使用。
//!
//! ## 为什么需要这条命令
//!
//! 浏览器预览模式下，粘贴/拖入图片走 HTML5 `DataTransfer`，前端能直接拿到 `File` 对象，
//! 用 `FileReader` 转 base64 即可。但在 Tauri 运行时里，文件拖入被
//! `webview.onDragDropEvent` 拦截（HTML5 drop 根本不会触发），**只给得出文件路径**，
//! 拿不到 `File`。
//!
//! 于是拖进来的图片此前只能进「附件」通道（把路径写进正文让模型自己去读），
//! 模型拿到的是一行文本而不是图像 —— 配置里明明声明了支持图像识别，
//! 走多模态通道发图却没有任何入口。
//!
//! 补上这条命令后：拖入图片 → 读成 base64 → 走 `prompt.images`，
//! 与粘贴图片落到完全同一条链路上。
//!
//! ## 安全边界
//!
//! - 只接受**扩展名**是常见图片格式的文件（按扩展名判定，不嗅探内容）；
//! - 拒绝目录与不存在的路径；
//! - 有大小上限（`MAX_IMAGE_BYTES`），避免拖进一个几百 MB 的文件把渲染进程内存打爆；
//! - 错误信息带原因，前端据此 toast，不静默吞掉。
use std::path::Path;

/// 单张图片体积上限：base64 之后还要过 IPC 与模型上下文，给一个硬天花板。
/// 16 MB 远大于任何正常截图，够用且不会因为误拖大文件把内存打爆。
const MAX_IMAGE_BYTES: u64 = 16 * 1024 * 1024;

/// 扩展名 → MIME。前端据此构造 data URL 与 `images[].mimeType`。
/// 只收真正会被模型当图像解析的格式；svg 是矢量文本，交给附件通道更合适。
fn mime_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        _ => return None,
    })
}

/// 读一张本地图片：返回纯 base64（不含 data: 前缀）与 MIME。
fn read_image_impl(path: String) -> Result<(String, String), String> {
    let target = path.trim().to_string();
    if target.is_empty() {
        return Err("图片路径为空".to_string());
    }
    let file = Path::new(&target);
    let mime = mime_of(file).ok_or_else(|| format!("不是支持的图片格式：{target}"))?;
    if !file.is_file() {
        return Err(format!("图片文件不存在：{target}"));
    }

    let size = std::fs::metadata(file)
        .map_err(|err| format!("读取图片属性失败：{err}"))?
        .len();
    if size == 0 {
        return Err(format!("图片文件为空：{target}"));
    }
    if size > MAX_IMAGE_BYTES {
        return Err(format!(
            "图片过大（{:.1} MB，上限 {:.0} MB）：{target}",
            size as f64 / 1024.0 / 1024.0,
            MAX_IMAGE_BYTES as f64 / 1024.0 / 1024.0
        ));
    }

    let bytes = std::fs::read(file).map_err(|err| format!("读取图片失败：{err}"))?;
    Ok((base64_encode(&bytes), mime.to_string()))
}

/// 标准 base64（带填充）。不引 base64 crate —— 这段逻辑短且没有性能敏感场景。
fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[(triple >> 18) as usize & 63] as char);
        out.push(ALPHABET[(triple >> 12) as usize & 63] as char);
        // 只有 1 个字节时第二段是填充，只有 2 个字节时第三段是填充
        out.push(if chunk.len() > 1 {
            ALPHABET[(triple >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[triple as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// 读一张本地图片为 base64（Tauri 命令）。
///
/// 返回 `(data, mimeType)`，`data` 是纯 base64 —— 与 `FileReader.readAsDataURL`
/// 去掉 `data:` 前缀之后的形态一致，所以两条链路（粘贴 / 拖入）能复用同一个
/// `ComposerImage` 结构与同一套压缩逻辑。
#[tauri::command]
pub async fn read_image_file(path: String) -> Result<(String, String), String> {
    tauri::async_runtime::spawn_blocking(move || read_image_impl(path))
        .await
        .map_err(|err| format!("读取图片任务失败：{err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_is_decided_by_extension_case_insensitively() {
        assert_eq!(mime_of(Path::new("a/b.PNG")), Some("image/png"));
        assert_eq!(mime_of(Path::new("x.jpeg")), Some("image/jpeg"));
        assert_eq!(mime_of(Path::new("x.JPG")), Some("image/jpeg"));
        assert_eq!(mime_of(Path::new("x.webp")), Some("image/webp"));
    }

    #[test]
    fn non_image_extensions_are_rejected() {
        // svg 是矢量文本，走附件通道；pdf / 无扩展名同理
        assert_eq!(mime_of(Path::new("a.svg")), None);
        assert_eq!(mime_of(Path::new("a.pdf")), None);
        assert_eq!(mime_of(Path::new("a.txt")), None);
        assert_eq!(mime_of(Path::new("noext")), None);
    }

    #[test]
    fn base64_matches_known_vectors() {
        // RFC 4648 标准测试向量：含 1/2/3 字节三种长度的填充分支
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn reads_a_real_png_into_base64() {
        let dir = std::env::temp_dir().join("ompdesktop-read-image-test");
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("dot.png");
        // 1x1 透明 PNG
        let png: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        std::fs::write(&path, png).expect("写测试图片");

        let (data, mime) = read_image_impl(path.to_string_lossy().to_string()).expect("应能读取");
        assert_eq!(mime, "image/png");
        assert_eq!(
            data.len(),
            png.len().div_ceil(3) * 4,
            "base64 长度应为四倍分组向上取整"
        );
        assert!(
            data.starts_with("iVBORw0KGgoAAAANSUhEUg"),
            "PNG 魔数应编码成标准 base64 开头：{data}"
        );
        assert!(
            data.ends_with("JRU5ErkJggg=="),
            "IEND 之后应有两字节填充：{data}"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn missing_file_and_non_image_report_the_reason() {
        let missing = read_image_impl("C:/definitely-not-here-omp.png".to_string());
        assert!(missing.is_err(), "不存在的文件必须报错而不是返回空串");

        let dir = std::env::temp_dir();
        let not_image = read_image_impl(dir.to_string_lossy().to_string());
        let err = not_image.unwrap_err();
        assert!(
            err.contains("图片格式"),
            "目录应报「不是支持的图片格式」，实际：{err}"
        );
    }

    #[test]
    fn empty_path_is_rejected() {
        assert!(read_image_impl("   ".to_string()).is_err());
    }
}
