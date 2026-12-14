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
    if !content_matches(mime, &bytes) {
        return Err(format!(
            "图片文件内容无效（不是有效的 {} 图片）：{target}",
            format_label(mime)
        ));
    }
    Ok((base64_encode(&bytes), mime.to_string()))
}

/// 头部魔数与**结构完整性**都要与扩展名声明的格式一致。
///
/// 只按扩展名判定会让「改名的垃圾文件」一路走到渲染层：IPC 返回一个必然解码
/// 失败的 data URL，消息里只剩破图，点开查看器才报「图片加载失败」。在源头
/// 拦一次，所有消费方（消息图片、输入栏、文件预览、ask 插图）都拿到明确错误。
///
/// 只查魔数还会放过截断文件：签名完整、数据被截断的 PNG 交给 webview 解码失败，
/// 消费方只剩静默破图、拿不到原因（2026-12-14 真机测试 QA-045）。所以再按各格式
/// 的尾标记与长度自洽性判一次。
fn content_matches(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => png_complete(bytes),
        "image/jpeg" => jpeg_complete(bytes),
        "image/gif" => gif_complete(bytes),
        "image/webp" => webp_complete(bytes),
        "image/bmp" => bmp_complete(bytes),
        _ => false,
    }
}

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// PNG 块序列必须自洽并走到 `IEND`：每块 length(4) + type(4) + data + crc(4)，
/// 任意一步越过文件末尾即判为截断（不校验 CRC：截断与改名的垃圾文件在这里已经挡住，
/// CRC 全检要引入校验和实现，收益不足以抵消成本）。
fn png_complete(bytes: &[u8]) -> bool {
    if !bytes.starts_with(&PNG_SIGNATURE) {
        return false;
    }
    let mut at = PNG_SIGNATURE.len();
    let mut first = true;
    while at + 12 <= bytes.len() {
        let len =
            u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]) as usize;
        let kind = &bytes[at + 4..at + 8];
        if len > MAX_IMAGE_BYTES as usize || at + 12 + len > bytes.len() {
            return false;
        }
        if first && kind != b"IHDR" {
            return false;
        }
        first = false;
        at += 12 + len;
        if kind == b"IEND" {
            // IEND 之后允许残留字节（部分编码器会追加内容），块本身必须完整
            return true;
        }
    }
    false
}

fn jpeg_complete(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) && bytes.ends_with(&[0xFF, 0xD9])
}

fn gif_complete(bytes: &[u8]) -> bool {
    (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"))
        && bytes.len() >= 14
        && bytes.last() == Some(&0x3B)
}

fn webp_complete(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || !bytes.starts_with(b"RIFF") || &bytes[8..12] != b"WEBP" {
        return false;
    }
    let riff = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    // RIFF 长度是 data 段长度：加 8 字节头应等于文件长度（奇数段允许补 1 字节）
    riff + 8 == bytes.len() || riff + 9 == bytes.len()
}

fn bmp_complete(bytes: &[u8]) -> bool {
    if bytes.len() < 14 || !bytes.starts_with(b"BM") {
        return false;
    }
    let declared = u32::from_le_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]) as usize;
    // 少数编码器把 bfSize 留 0；其余必须与实际长度一致
    declared == 0 || declared == bytes.len()
}

/// 错误文案里的格式名（与 `mime_of` 的支持集一致）
fn format_label(mime: &str) -> &'static str {
    match mime {
        "image/png" => "PNG",
        "image/jpeg" => "JPEG",
        "image/gif" => "GIF",
        "image/webp" => "WebP",
        "image/bmp" => "BMP",
        _ => "图片",
    }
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

    /// 1x1 透明 PNG（结构完整）：魔数与完整性用例共用
    const ONE_PIXEL_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    #[test]
    fn content_magic_matches_only_its_own_format() {
        assert!(content_matches("image/png", ONE_PIXEL_PNG));
        assert!(!content_matches("image/jpeg", ONE_PIXEL_PNG));
        let jpeg: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0xFF, 0xD9];
        assert!(content_matches("image/jpeg", jpeg));
        assert!(!content_matches("image/png", jpeg));
        let gif: &[u8] = b"GIF89a\x01\x00\x01\x00\x00\x00\x00;";
        assert!(content_matches("image/gif", gif));
        let webp: &[u8] = b"RIFF\x08\x00\x00\x00WEBPVP8 ";
        assert!(content_matches("image/webp", webp));
        assert!(!content_matches("image/webp", b"RIFF\x08\x00\x00\x00WAVEfmt "));
        // BITMAPFILEHEADER 至少 14 字节，bfSize 声明须与实际长度一致
        let bmp: &[u8] = b"BM\x0E\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00";
        assert!(content_matches("image/bmp", bmp));
        // 43 字节高熵垃圾（真实事故：截图写盘时把路径字符串当 base64 解码）
        let garbage: &[u8] = &[
            0x09, 0x4B, 0x1E, 0xAE, 0xC6, 0xAB, 0x82, 0xEB, 0x00, 0xA6, 0x90, 0xDA, 0xB5, 0xA2,
            0xE8, 0x71,
        ];
        assert!(!content_matches("image/png", garbage));
    }

    #[test]
    fn truncated_png_is_rejected() {
        // 签名与 IHDR 完整、IDAT 被截断：只剩魔数校验时这里会放行（QA-045 的成因）
        assert!(!content_matches("image/png", &ONE_PIXEL_PNG[..64]));
        assert!(!content_matches("image/png", &ONE_PIXEL_PNG[..8]));
        // 块长度越过文件末尾
        assert!(!content_matches("image/png", &ONE_PIXEL_PNG[..40]));
    }

    #[test]
    fn truncated_jpeg_is_rejected() {
        assert!(!content_matches("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]));
    }

    #[test]
    fn truncated_image_file_is_rejected_with_reason() {
        let dir = std::env::temp_dir().join("ompdesktop-read-image-truncated-test");
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("cut.png");
        std::fs::write(&path, &ONE_PIXEL_PNG[..64]).expect("写截断图片");

        let err = read_image_impl(path.to_string_lossy().to_string()).unwrap_err();
        assert!(
            err.contains("内容无效") && err.contains("PNG"),
            "截断图片应报内容无效，实际：{err}"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn image_extension_with_garbage_content_is_rejected() {
        let dir = std::env::temp_dir().join("ompdesktop-read-image-garbage-test");
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("broken.png");
        std::fs::write(&path, [0x09u8, 0x4B, 0x1E, 0xAE, 0xC6, 0xAB, 0x82, 0xEB])
            .expect("写垃圾文件");

        let err = read_image_impl(path.to_string_lossy().to_string()).unwrap_err();
        assert!(
            err.contains("内容无效") && err.contains("PNG"),
            "应报内容与扩展名不符，实际：{err}"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn reads_a_real_png_into_base64() {
        let dir = std::env::temp_dir().join("ompdesktop-read-image-test");
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let path = dir.join("dot.png");
        let png = ONE_PIXEL_PNG;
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
