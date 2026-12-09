//! Windows x64 portable Git: download a pinned MinGit archive, verify its digest,
//! and replace the private installation only after the extracted binary works.

use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::Duration;

use tokio::sync::Mutex;

use serde::Serialize;
use sha2::{Digest as _, Sha256};
use tauri::{AppHandle, Emitter, WebviewWindow};

const DOWNLOAD_URL: &str = "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip";
const SHA256: &str = "e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28";
const VERSION: &str = "2.56.1.2";
const DOWNLOAD_LIMIT: u64 = 100 * 1024 * 1024;
const MAX_ENTRIES: usize = 20_000;
const MAX_EXTRACT_BYTES: u64 = 500 * 1024 * 1024;
const MAX_DEPTH: usize = 32;
const MAX_NAME_BYTES: usize = 1024;
const PROGRESS_EVENT: &str = "git-install-progress";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const GIT_TIMEOUT: Duration = Duration::from_secs(10);
const PROGRESS_STEP: u64 = 64 * 1024;
const MAX_GIT_OUTPUT: usize = 4096;

static INSTALL_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableGitInstall {
    pub path: String,
    pub version: String,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitInstallProgress {
    phase: &'static str,
    downloaded: u64,
    total: u64,
}

/// Download, verify and install the pinned portable Git. The WebView controls
/// only the progress event; URLs and destinations are never supplied by callers.
#[tauri::command]
pub async fn install_portable_git(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<PortableGitInstall, String> {
    #[cfg(not(all(target_os = "windows", target_arch = "x86_64")))]
    {
        let _ = (app, window);
        Err("便携 Git 仅支持 64 位 Windows".to_string())
    }

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        use tauri::Manager as _;

        let root = app
            .path()
            .app_config_dir()
            .map_err(|error| format!("获取应用配置目录失败：{error}"))?
            .join("portable-git");
        let target = root.join(VERSION);

        // Serialize the whole operation: a second click must not race a rename or
        // download the same archive into the same .part file.
        let _serial = INSTALL_LOCK.lock().await;
        if let Some(installed) = existing_install(&target) {
            register_installed(&target);
            return Ok(installed);
        }
        fs::create_dir_all(&root).map_err(|error| format!("创建便携 Git 目录失败：{error}"))?;

        emit_progress(&window, "downloading", 0, 0);
        let response = crate::http::client()
            .get(DOWNLOAD_URL)
            .timeout(DOWNLOAD_TIMEOUT)
            .send()
            .await
            .map_err(|error| format!("下载便携 Git 失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!(
                "下载便携 Git 失败：HTTP {}",
                response.status().as_u16()
            ));
        }
        let total = response.content_length().unwrap_or(0);
        if total > DOWNLOAD_LIMIT {
            return Err(format!(
                "便携 Git 安装包超过 {} MiB 上限",
                DOWNLOAD_LIMIT / 1024 / 1024
            ));
        }

        let archive_path = root.join(format!("{VERSION}.zip.part"));
        let mut download = PartialDownload::new(archive_path.clone());
        let mut file = fs::File::create(&archive_path)
            .map_err(|error| format!("创建便携 Git 下载文件失败：{error}"))?;
        let mut response = response;
        let mut hasher = Sha256::new();
        let mut downloaded = 0_u64;
        let mut last_emitted = 0_u64;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| format!("读取便携 Git 下载失败：{error}"))?
        {
            downloaded = downloaded
                .checked_add(chunk.len() as u64)
                .ok_or_else(|| "便携 Git 下载大小无效".to_string())?;
            if downloaded > DOWNLOAD_LIMIT {
                return Err(format!(
                    "便携 Git 安装包超过 {} MiB 上限",
                    DOWNLOAD_LIMIT / 1024 / 1024
                ));
            }
            file.write_all(&chunk)
                .map_err(|error| format!("写入便携 Git 下载文件失败：{error}"))?;
            hasher.update(&chunk);
            if downloaded - last_emitted >= PROGRESS_STEP || downloaded == total {
                last_emitted = downloaded;
                emit_progress(&window, "downloading", downloaded, total);
            }
        }
        file.flush()
            .map_err(|error| format!("保存便携 Git 下载文件失败：{error}"))?;
        drop(file);

        emit_progress(&window, "verifying", downloaded, total);
        verify_digest(&hasher.finalize(), SHA256)?;

        emit_progress(&window, "extracting", downloaded, total);
        let extract_window = window.clone();
        let extract_target = target.clone();
        let installed = tauri::async_runtime::spawn_blocking(move || {
            extract_and_replace(&archive_path, &extract_target, &extract_window)
        })
        .await
        .map_err(|error| format!("便携 Git 安装任务异常：{error}"))??;
        download.disarm();
        register_installed(&target);
        emit_progress(&window, "done", downloaded, total);
        Ok(installed)
    }
}

fn emit_progress(window: &WebviewWindow, phase: &'static str, downloaded: u64, total: u64) {
    let _ = window.emit(
        PROGRESS_EVENT,
        GitInstallProgress {
            phase,
            downloaded,
            total,
        },
    );
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn register_installed(target: &Path) {
    crate::git::register_portable_git(
        target
            .join("cmd")
            .join("git.exe")
            .to_string_lossy()
            .into_owned(),
    );
}

fn verify_digest(actual: &[u8], expected: &str) -> Result<(), String> {
    let expected = expected.trim();
    if expected.len() != 64
        || !expected.is_ascii()
        || !expected.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("便携 Git 内置 SHA-256 校验值无效".to_string());
    }
    let mut digest = String::with_capacity(actual.len() * 2);
    for byte in actual {
        use std::fmt::Write as _;
        let _ = write!(digest, "{byte:02x}");
    }
    if !digest.eq_ignore_ascii_case(expected) {
        return Err("便携 Git 安装包 SHA-256 校验失败，已中止安装".to_string());
    }
    Ok(())
}

/// A .part download is never exposed as an archive or executable.
struct PartialDownload {
    path: PathBuf,
    armed: bool,
}

impl PartialDownload {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PartialDownload {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn existing_install(target: &Path) -> Option<PortableGitInstall> {
    let git = target.join("cmd").join("git.exe");
    if !git.is_file() {
        return None;
    }
    let version = git_version(&git).ok()?;
    Some(PortableGitInstall {
        path: git.to_string_lossy().to_string(),
        version,
    })
}

/// Reject Windows and POSIX absolute paths, traversal, alternate streams and
/// separators that would be interpreted differently by Windows extraction.
fn safe_relative_path(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.len() > MAX_NAME_BYTES {
        return Err("便携 Git 安装包含非法条目名".to_string());
    }
    if raw
        .chars()
        .any(|ch| ch.is_control() || ch == '\\' || ch == ':')
    {
        return Err(format!("便携 Git 安装包含非法路径：{raw:?}"));
    }
    if raw.starts_with('/') || raw.starts_with("//") {
        return Err(format!("便携 Git 安装包含绝对路径：{raw:?}"));
    }
    let mut relative = PathBuf::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err(format!("便携 Git 安装包含路径穿越：{raw:?}")),
            name => relative.push(name),
        }
    }
    if relative.as_os_str().is_empty() {
        return Err("便携 Git 安装包含空路径".to_string());
    }
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(format!("便携 Git 安装包含非法路径：{raw:?}"));
    }
    if relative.components().count() > MAX_DEPTH {
        return Err(format!("便携 Git 安装目录层级过深：{raw:?}"));
    }
    Ok(relative)
}

fn is_symlink(mode: Option<u32>) -> bool {
    mode.is_some_and(|mode| mode & 0o170000 == 0o120000)
}

fn copy_limited(
    source: &mut impl Read,
    destination: &mut fs::File,
    remaining: u64,
    label: &str,
) -> Result<(), String> {
    let mut buffer = [0_u8; 64 * 1024];
    let mut written = 0_u64;
    loop {
        let read = source
            .read(&mut buffer)
            .map_err(|error| format!("读取 {label} 失败：{error}"))?;
        if read == 0 {
            break;
        }
        written = written
            .checked_add(read as u64)
            .ok_or_else(|| format!("{label} 大小无效"))?;
        if written > remaining {
            return Err("便携 Git 安装包解压体积超过上限".to_string());
        }
        destination
            .write_all(&buffer[..read])
            .map_err(|error| format!("写入 {label} 失败：{error}"))?;
    }
    Ok(())
}

fn extract_archive(archive_path: &Path, staging: &Path) -> Result<(), String> {
    let archive_file = fs::File::open(archive_path)
        .map_err(|error| format!("打开便携 Git 安装包失败：{error}"))?;
    let mut archive = zip::ZipArchive::new(archive_file)
        .map_err(|error| format!("便携 Git 安装包不是有效 ZIP：{error}"))?;
    if archive.len() > MAX_ENTRIES {
        return Err(format!("便携 Git 安装包条目超过 {MAX_ENTRIES} 个上限"));
    }

    // Validate the entire directory before creating any file. This also ensures
    // a malicious later entry cannot leave a partially extracted staging tree.
    let mut files = Vec::with_capacity(archive.len());
    let mut total = 0_u64;
    for index in 0..archive.len() {
        let file = archive
            .by_index(index)
            .map_err(|error| format!("读取安装包条目失败：{error}"))?;
        // zip 9 起条目名可能不是合法 UTF-8：解码失败直接拒绝，再走同一套路径校验。
        let raw = file
            .name()
            .map_err(|error| format!("读取安装包条目名失败：{error}"))?;
        let raw = raw.as_ref();
        let relative = safe_relative_path(raw)?;
        let directory = file.is_dir() || raw.ends_with('/');
        if is_symlink(file.unix_mode()) {
            return Err(format!("便携 Git 安装包含符号链接：{raw}"));
        }
        if directory {
            continue;
        }
        total = total
            .checked_add(file.size())
            .ok_or_else(|| "便携 Git 安装包解压体积无效".to_string())?;
        if total > MAX_EXTRACT_BYTES {
            return Err(format!(
                "便携 Git 安装包解压体积超过 {} MiB 上限",
                MAX_EXTRACT_BYTES / 1024 / 1024
            ));
        }
        files.push((index, relative, file.size()));
    }

    let mut written_total = 0_u64;
    for (index, relative, size) in files {
        let mut source = archive
            .by_index(index)
            .map_err(|error| format!("读取安装包条目失败：{error}"))?;
        let destination = staging.join(&relative);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("创建便携 Git 解压目录失败：{error}"))?;
        }
        let mut output = fs::File::create(&destination)
            .map_err(|error| format!("创建便携 Git 文件失败：{error}"))?;
        // A single entry may not exceed its declared size or the remaining
        // actual output budget, even if the ZIP metadata lies.
        let remaining = MAX_EXTRACT_BYTES.saturating_sub(written_total);
        let cap = size.min(remaining);
        copy_limited(&mut source, &mut output, cap, &relative.to_string_lossy())?;
        output
            .flush()
            .map_err(|error| format!("保存便携 Git 文件失败：{error}"))?;
        written_total = written_total
            .checked_add(
                output
                    .metadata()
                    .map_err(|error| format!("读取便携 Git 文件大小失败：{error}"))?
                    .len(),
            )
            .ok_or_else(|| "便携 Git 安装包解压体积无效".to_string())?;
    }
    Ok(())
}

fn unique_sibling(target: &Path, tag: &str) -> PathBuf {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or_default();
    target.with_file_name(format!(
        ".{}.{tag}-{}-{nonce}",
        target.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    ))
}

fn extract_and_replace(
    archive_path: &Path,
    target: &Path,
    window: &WebviewWindow,
) -> Result<PortableGitInstall, String> {
    let _parent = target
        .parent()
        .ok_or_else(|| "便携 Git 安装路径无效".to_string())?;
    let staging = unique_sibling(target, "new");
    fs::create_dir(&staging).map_err(|error| format!("创建便携 Git 暂存目录失败：{error}"))?;
    let mut keep_staging = true;
    let result = (|| {
        extract_archive(archive_path, &staging)?;
        let staged_git = staging.join("cmd").join("git.exe");
        if !staged_git.is_file() {
            return Err("便携 Git 安装包缺少 cmd/git.exe".to_string());
        }
        git_version(&staged_git)?;
        emit_progress(window, "starting", 0, 0);
        let retired = unique_sibling(target, "old");
        let had_old = target.exists();
        if had_old {
            fs::rename(target, &retired)
                .map_err(|error| format!("移走旧便携 Git 失败：{error}"))?;
        }
        if let Err(error) = fs::rename(&staging, target) {
            let rollback = if had_old {
                fs::rename(&retired, target)
                    .map_err(|rollback| format!("；恢复旧版本失败：{rollback}"))
            } else {
                Ok(())
            };
            return Err(match rollback {
                Ok(()) => format!("切换便携 Git 版本失败：{error}"),
                Err(rollback) => format!("切换便携 Git 版本失败：{error}{rollback}"),
            });
        }
        keep_staging = false;
        match git_version(&target.join("cmd").join("git.exe")) {
            Ok(version) => Ok(PortableGitInstall {
                path: target
                    .join("cmd")
                    .join("git.exe")
                    .to_string_lossy()
                    .to_string(),
                version,
            }),
            Err(error) => {
                // A broken replacement must not strand the user without Git.
                let broken = unique_sibling(target, "broken");
                fs::rename(target, &broken)
                    .map_err(|move_error| format!("{error}；移走损坏版本失败：{move_error}"))?;
                let rollback = if had_old {
                    fs::rename(&retired, target)
                        .map_err(|restore| format!("；恢复旧版本失败：{restore}"))
                } else {
                    Ok(())
                };
                let _ = fs::remove_dir_all(&broken);
                rollback?;
                Err(error)
            }
        }
    })();
    if keep_staging {
        let _ = fs::remove_dir_all(&staging);
    }
    if let Some(parent) = target.parent() {
        remove_private_retired(
            parent,
            &target.file_name().unwrap_or_default().to_string_lossy(),
        );
    }
    result
}

/// Only touch entries this module created next to the versioned target.
/// Never follow links or recurse into arbitrary paths supplied by callers.
fn remove_private_retired(parent: &Path, target_name: &str) {
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let prefix = format!(".{target_name}.old-");
    let broken_prefix = format!(".{target_name}.broken-");
    let new_prefix = format!(".{target_name}.new-");
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !(name.starts_with(&prefix)
            || name.starts_with(&broken_prefix)
            || name.starts_with(&new_prefix))
        {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.file_type().is_symlink() {
            let _ = fs::remove_file(entry.path());
        } else if metadata.is_dir() {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// Run Git directly (never through cmd) with a bounded timeout and bounded
/// captured output. Windows console applications must not flash a window.
fn git_version(git: &Path) -> Result<String, String> {
    let mut command = Command::new(git);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("启动便携 Git 失败：{error}"))?;
    let deadline = std::time::Instant::now() + GIT_TIMEOUT;
    let status = loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("等待便携 Git 失败：{error}"))?
        {
            break status;
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "便携 Git --version 超过 {} 秒未返回",
                GIT_TIMEOUT.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut output = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        stdout
            .take(MAX_GIT_OUTPUT as u64 + 1)
            .read_to_end(&mut output)
            .map_err(|error| format!("读取便携 Git 版本失败：{error}"))?;
    }
    if let Some(stderr) = child.stderr.take() {
        let _ = stderr
            .take(MAX_GIT_OUTPUT as u64 + 1)
            .read_to_end(&mut Vec::new());
    }
    if !status.success() {
        return Err("便携 Git --version 执行失败".to_string());
    }
    if output.len() > MAX_GIT_OUTPUT {
        return Err("便携 Git 版本输出过长".to_string());
    }
    let text = String::from_utf8_lossy(&output);
    let version = text
        .trim()
        .strip_prefix("git version ")
        .unwrap_or("")
        .trim();
    if version.is_empty() {
        return Err("便携 Git 版本输出无效".to_string());
    }
    Ok(version.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut output = Vec::new();
        let mut central = Vec::new();
        for (name, contents) in entries {
            let offset = output.len() as u32;
            let crc = crc32(contents);
            local_header(&mut output, name, contents, crc);
            central_header(&mut central, name, contents, crc, offset, 0o100644);
        }
        let central_offset = output.len() as u32;
        output.extend_from_slice(&central);
        end_record(
            &mut output,
            central.len() as u32,
            central_offset,
            entries.len() as u16,
        );
        output
    }

    fn crc32(bytes: &[u8]) -> u32 {
        let mut crc = !0_u32;
        for byte in bytes {
            crc ^= *byte as u32;
            for _ in 0..8 {
                crc = (crc >> 1) ^ (0xedb8_8320 & (0_u32.wrapping_sub(crc & 1)));
            }
        }
        !crc
    }

    fn local_header(output: &mut Vec<u8>, name: &str, contents: &[u8], crc: u32) {
        output.extend_from_slice(&0x0403_4b50_u32.to_le_bytes());
        output.extend_from_slice(&20_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes()); // stored
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&crc.to_le_bytes());
        output.extend_from_slice(&(contents.len() as u32).to_le_bytes());
        output.extend_from_slice(&(contents.len() as u32).to_le_bytes());
        output.extend_from_slice(&(name.len() as u16).to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(name.as_bytes());
        output.extend_from_slice(contents);
    }

    fn central_header(
        output: &mut Vec<u8>,
        name: &str,
        contents: &[u8],
        crc: u32,
        offset: u32,
        mode: u32,
    ) {
        output.extend_from_slice(&0x0201_4b50_u32.to_le_bytes());
        output.extend_from_slice(&0x0314_u16.to_le_bytes()); // Unix, ZIP 2.0
        output.extend_from_slice(&20_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&crc.to_le_bytes());
        output.extend_from_slice(&(contents.len() as u32).to_le_bytes());
        output.extend_from_slice(&(contents.len() as u32).to_le_bytes());
        output.extend_from_slice(&(name.len() as u16).to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes()); // extra length
        output.extend_from_slice(&0_u16.to_le_bytes()); // comment length
        output.extend_from_slice(&0_u16.to_le_bytes()); // disk number
        output.extend_from_slice(&0_u16.to_le_bytes()); // internal attributes
        output.extend_from_slice(&(mode << 16).to_le_bytes()); // external attributes: Unix mode
        output.extend_from_slice(&offset.to_le_bytes());
        output.extend_from_slice(name.as_bytes());
    }

    fn end_record(output: &mut Vec<u8>, central_size: u32, central_offset: u32, entries: u16) {
        output.extend_from_slice(&0x0605_4b50_u32.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
        output.extend_from_slice(&entries.to_le_bytes());
        output.extend_from_slice(&entries.to_le_bytes());
        output.extend_from_slice(&central_size.to_le_bytes());
        output.extend_from_slice(&central_offset.to_le_bytes());
        output.extend_from_slice(&0_u16.to_le_bytes());
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "omp-git-install-{tag}-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn safe_relative_path_accepts_normal_entries() {
        assert_eq!(
            safe_relative_path("cmd/git.exe").unwrap(),
            PathBuf::from("cmd/git.exe")
        );
        assert_eq!(
            safe_relative_path("mingw64/bin/git-core/git.exe").unwrap(),
            PathBuf::from("mingw64/bin/git-core/git.exe")
        );
    }

    #[test]
    fn safe_relative_path_rejects_escapes_and_absolute_names() {
        for raw in [
            "../evil.exe",
            "cmd/../../evil.exe",
            "/etc/passwd",
            "//server/share/evil.exe",
            "\\\\server\\share\\evil.exe",
            "C:/evil.exe",
            "C:\\evil.exe",
            "cmd\\git.exe",
            "cmd/git.exe:stream",
        ] {
            assert!(safe_relative_path(raw).is_err(), "accepted {raw:?}");
        }
    }

    #[test]
    fn safe_relative_path_rejects_symlink_entries() {
        assert!(is_symlink(Some(0o120777)));
        assert!(!is_symlink(Some(0o100755)));
        assert!(!is_symlink(None));
    }

    #[test]
    fn rejects_symlink_archive() {
        let root = temp_dir("symlink");
        let zip_path = root.join("archive.zip");
        let mut output = Vec::new();
        let mut central = Vec::new();
        local_header(
            &mut output,
            "cmd/git.exe",
            b"/outside/git.exe",
            crc32(b"/outside/git.exe"),
        );
        central_header(
            &mut central,
            "cmd/git.exe",
            b"/outside/git.exe",
            crc32(b"/outside/git.exe"),
            0,
            0o120777,
        );
        let central_offset = output.len() as u32;
        output.extend_from_slice(&central);
        end_record(&mut output, central.len() as u32, central_offset, 1);
        fs::write(&zip_path, output).unwrap();
        let mut archive = zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
        assert_eq!(archive.by_index(0).unwrap().unix_mode(), Some(0o120777));
        let destination = root.join("staging");
        assert!(extract_archive(&zip_path, &destination).is_err());
        assert!(!destination.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn extracts_normal_archive() {
        let root = temp_dir("extract-ok");
        let zip_path = root.join("archive.zip");
        fs::write(
            &zip_path,
            archive(&[
                ("cmd/git.exe", b"git-binary"),
                ("mingw64/share/file", b"data"),
            ]),
        )
        .unwrap();
        let destination = root.join("staging");
        fs::create_dir(&destination).unwrap();
        extract_archive(&zip_path, &destination).unwrap();
        assert_eq!(
            fs::read(destination.join("cmd/git.exe")).unwrap(),
            b"git-binary"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_path_traversal_archive() {
        let root = temp_dir("traversal");
        let zip_path = root.join("archive.zip");
        fs::write(&zip_path, archive(&[("../evil.exe", b"bad")])).unwrap();
        let destination = root.join("staging");
        assert!(extract_archive(&zip_path, &destination).is_err());
        assert!(!destination.join("evil.exe").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn digest_mismatch_is_rejected() {
        let mut hasher = Sha256::new();
        hasher.update(b"tampered archive");
        assert!(verify_digest(&hasher.finalize(), SHA256).is_err());
        let empty = Sha256::new().finalize();
        assert!(verify_digest(&empty, SHA256).is_err());
        assert!(verify_digest(&empty, "not-a-sha256").is_err());
    }

    #[test]
    fn digest_match_is_accepted() {
        let mut hasher = Sha256::new();
        hasher.update(b"known bytes");
        let actual = hasher.finalize();
        let expected: String = actual.iter().map(|byte| format!("{byte:02x}")).collect();
        verify_digest(&actual, &expected).unwrap();
        verify_digest(&actual, expected.to_ascii_uppercase().as_str()).unwrap();
    }
}
