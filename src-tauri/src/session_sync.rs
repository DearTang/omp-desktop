//! 跨设备会话同步：把会话打包成自包含归档，加密后经 relay 中转。
//!
//! ## 为什么调 `omp session pack/unpack` 而不是自己做
//!
//! 会话归档的成员布局（`manifest.json` / `session.jsonl` / `artifacts/` /
//! `blobs/`）、blob 的 sha256 引用、跨设备的 cwd 重写、以及「本地副本是
//! 前缀就替换、分叉了就 fork」的落地规则，全在 omp 的 `session-transfer`
//! 里。自己实现等于把这些语义复刻一遍，两边一升级就会错位。
//!
//! ## 路径对应由引擎负责
//!
//! `omp session unpack <包> --cwd <本地目录>` 会做三件事：重写会话头的
//! `cwd` 为本地路径、把 artifacts 与图片 blob 一起搬过去、往会话里追加一条
//! 模型可见的迁移说明（原文写明「旧路径下的文件现在在新路径下」）。
//! 因此本模块只需要决定 `--cwd` 传什么，不需要在会话内容里做路径替换。
//! 历史消息正文里的旧绝对路径**原样保留**——那是 omp 的既有语义。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::omp_bin::spawn_omp;
use crate::sync_crypto;

/// 打包超时。本机实测 13 MB 会话约 2.6 秒；留足大包与慢盘余量。
const PACK_TIMEOUT: Duration = Duration::from_secs(180);
/// 落地超时。unpack 要搬运 artifacts 与 blob，比打包更慢。
const UNPACK_TIMEOUT: Duration = Duration::from_secs(300);
/// lease 查询超时。只读几个锁文件，正常是毫秒级。
const LEASE_TIMEOUT: Duration = Duration::from_secs(30);

/// 单个会话包的上限（加密前）。与 relay 侧 `SESSION_PACK_LIMIT` 同口径：
/// 超限直接拒绝，不做截断——半截的会话包落地后会变成一份残缺会话。
pub const SESSION_PACK_LIMIT: usize = 64 * 1024 * 1024;

#[cfg(target_os = "windows")]
fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(target_os = "windows"))]
fn hide_window(_cmd: &mut Command) {}

/// 带超时地跑一次 omp 子命令，返回 stdout。
///
/// spawn 后立即起读线程排空管道——等退出后才读的话，子进程输出超过管道
/// 缓冲（约 64KB）会阻塞在写端永不退出，被误报成超时。
fn run_omp_capture(args: &[&str], cwd: Option<&str>, timeout: Duration) -> Result<String, String> {
    let mut command = spawn_omp(args, cwd);
    hide_window(&mut command);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!(
                "启动 omp 失败：{error}{}",
                crate::omp_env::spawn_enoent_hint(&error)
            )
        })?;

    use std::io::Read;
    let stdout_handle = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = stdout_handle
                    .and_then(|handle| handle.join().ok())
                    .unwrap_or_default();
                let stderr = stderr_handle
                    .and_then(|handle| handle.join().ok())
                    .unwrap_or_default();
                let out = crate::omp_bin::decode_child_output(&stdout);
                let err = crate::omp_bin::decode_child_output(&stderr);
                if !status.success() {
                    let detail = if err.trim().is_empty() {
                        out.trim().to_string()
                    } else {
                        err.trim().to_string()
                    };
                    return Err(if detail.is_empty() {
                        format!("omp {} 退出码 {:?}", args.join(" "), status.code())
                    } else {
                        detail
                    });
                }
                return Ok(out);
            }
            Ok(None) => {}
            Err(error) => {
                // 查不到状态不代表子进程已退出：不杀就会留下孤儿 omp
                crate::omp_bin::kill_process_tree(&mut child);
                return Err(format!("等待 omp 结束失败：{error}"));
            }
        }
        if Instant::now() >= deadline {
            crate::omp_bin::kill_process_tree(&mut child);
            return Err(format!("omp {} 超时", args.join(" ")));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 一次打包的结果：加密后的载荷 + 明文摘要。
#[derive(Debug, Clone)]
pub struct PackedSession {
    /// base64 密文（算法见 [`crate::sync_crypto`]）。
    pub payload: String,
    /// 明文归档的 sha256（十六进制）。用于「内容没变就不重推」的判重，
    /// 以及 relay 侧的完整性核对。
    pub sha256: String,
    /// 明文归档字节数（未加密）。前端据此显示体量、relay 据此限流。
    pub bytes: usize,
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// 会话文件是否真在会话目录树内。两侧都是 canonicalize 的结果，按路径组件比较：
/// 字符串前缀会让 `sessions-bak/` 这种同前缀的兄弟目录混进来。
fn inside_sessions_dir(root: &Path, source: &Path) -> bool {
    matches!(source.strip_prefix(root), Ok(relative) if !relative.as_os_str().is_empty())
}

/// 打包会话并加密。`session_file` 必须是本机 sessions 目录下的 `.jsonl`。
pub fn pack_session(
    session_file: &str,
    passphrase: &str,
    staging: &Path,
) -> Result<PackedSession, String> {
    let source = PathBuf::from(session_file.trim());
    if !source.is_file() {
        return Err(format!("会话文件不存在：{}", source.display()));
    }
    // 信任边界：session_file 来自 remote_session_push（控制档远程端可自行构造），
    // 只检查「是个文件」等于允许把任意本机文件打包加密上传。只放行 sessions
    // 目录树下的 .jsonl 会话文件。
    let root = crate::sessions::agent_sessions_dir().ok_or("无法定位用户主目录")?;
    let inside = match (root.canonicalize(), source.canonicalize()) {
        (Ok(root), Ok(source)) => inside_sessions_dir(&root, &source),
        _ => false,
    };
    if !inside || source.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
        return Err(format!("会话文件不在本机会话目录内：{}", source.display()));
    }
    let archive = staging.join(format!("{}.tar", uuid_like()));
    let result = run_omp_capture(
        &[
            "session",
            "pack",
            &source.to_string_lossy(),
            &archive.to_string_lossy(),
        ],
        source.parent().and_then(|dir| dir.to_str()),
        PACK_TIMEOUT,
    );
    let bytes = match result {
        Ok(_) => std::fs::read(&archive).map_err(|error| format!("读取会话包失败：{error}"))?,
        Err(error) => {
            let _ = std::fs::remove_file(&archive);
            return Err(error);
        }
    };
    let _ = std::fs::remove_file(&archive);

    if bytes.is_empty() {
        return Err("会话包为空：omp 没有产出归档".into());
    }
    if bytes.len() > SESSION_PACK_LIMIT {
        return Err(format!(
            "会话包 {} MiB，超过单包上限 {} MiB",
            bytes.len() / (1024 * 1024),
            SESSION_PACK_LIMIT / (1024 * 1024)
        ));
    }

    let sha256 = sha256_hex(&bytes);
    let payload = sync_crypto::encrypt_bytes(&bytes, passphrase)?;
    Ok(PackedSession {
        payload,
        sha256,
        bytes: bytes.len(),
    })
}

/// 一次落地的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpackedSession {
    /// 落地后的会话文件绝对路径（omp 打印的那一行）。
    pub session_file: String,
}

/// 解密并落地到 `cwd`。
///
/// `payload` 是 [`pack_session`] 产出的 base64 密文。`expected_sha256` 是
/// relay 索引里记录的明文摘要：解密后比对，不一致说明包在传输或存储中被
/// 破坏，此时**不能落地**——一份静默损坏的会话比没有更糟。空串 = 不校验
/// （旧数据缺该字段）。
///
/// 落地目录必须已存在——`omp session unpack` 自己会拒绝对不存在的目录操作，
/// 这里提前给出可读文案。
pub fn unpack_session(
    payload: &str,
    passphrase: &str,
    cwd: &str,
    staging: &Path,
    expected_sha256: &str,
) -> Result<UnpackedSession, String> {
    let target = PathBuf::from(cwd.trim());
    if !target.is_dir() {
        return Err(format!("目标项目目录不存在：{}", target.display()));
    }
    let plain = sync_crypto::decrypt_bytes(payload, passphrase)?;
    let expected = expected_sha256.trim();
    if !expected.is_empty() {
        let actual = sha256_hex(&plain);
        if actual != expected {
            return Err(format!(
                "会话包校验失败：摘要不符（期望 {expected}，实际 {actual}），文件可能在传输中损坏"
            ));
        }
    }
    let archive = staging.join(format!("{}.tar", uuid_like()));
    // 解出来的明文是完整会话（可能含凭据与隐私）：缓存目录权限宽松，
    // 用收紧权限的原子写，进程崩溃时不把明文留在磁盘上可读
    crate::file_storage::atomic_write_credential(&archive, &plain)
        .map_err(|error| format!("写入临时会话包失败：{error}"))?;

    let result = run_omp_capture(
        &[
            "session",
            "unpack",
            &archive.to_string_lossy(),
            "--cwd",
            &target.to_string_lossy(),
        ],
        Some(&target.to_string_lossy()),
        UNPACK_TIMEOUT,
    );
    let _ = std::fs::remove_file(&archive);

    // omp 把会话文件路径打在 stdout 的唯一一行；stderr 是给人看的说明
    // （「Replaced the local copy…」/「Unpacked as a fork…」）。
    let stdout = result?;
    let session_file = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .next_back()
        .unwrap_or("")
        .to_string();
    if session_file.is_empty() {
        return Err("omp session unpack 没有返回落地路径".into());
    }
    Ok(UnpackedSession { session_file })
}

/// 查询哪些会话正被运行中的 omp 持有（有租约）。
///
/// 打包一个正在写的会话会拿到半截内容，所以自动同步必须跳过这些 id。
/// omp 返回 `{held: [...], unknown: [...]}`；这里只关心 `held`。
pub fn leased_sessions(ids: &[String]) -> Result<Vec<String>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut args: Vec<&str> = vec!["session", "lease", "--json", "--"];
    for id in ids {
        args.push(id.as_str());
    }
    let text = run_omp_capture(&args, None, LEASE_TIMEOUT)?;
    let value: serde_json::Value = serde_json::from_str(text.trim())
        .map_err(|error| format!("解析 omp session lease 输出失败：{error}"))?;
    Ok(value
        .get("held")
        .and_then(|held| held.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default())
}

/// 标记本机会话副本「已迁走」：之后再 resume 它会 fork 而不是续写。
///
/// 第一版没有界面入口（推送到远端后本机副本仍可继续用），因此不保留这段
/// 死代码：需要「远端成为唯一活跃副本」时再接进来，命令是
/// `omp session moved <file> --to <label>`。

/// 极简唯一名。只用于临时文件，不参与任何持久化语义。
fn uuid_like() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 8];
    rand::rng().fill_bytes(&mut bytes);
    let mut out = String::with_capacity(16);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// 临时暂存目录。由调用方（命令层）在启动时创建一次并复用。
pub fn ensure_staging(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let base = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("无法定位缓存目录：{error}"))?
        .join("session-sync");
    std::fs::create_dir_all(&base).map_err(|error| format!("创建暂存目录失败：{error}"))?;
    Ok(base)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn missing_session_file_is_rejected() {
        let staging = std::env::temp_dir();
        let error = pack_session("C:/definitely/missing.jsonl", "k", &staging).unwrap_err();
        assert!(error.contains("不存在"), "{error}");
    }

    #[test]
    fn unpack_rejects_missing_target_dir() {
        let staging = std::env::temp_dir();
        let error =
            unpack_session("", "k", "C:/definitely/missing-project", &staging, "").unwrap_err();
        assert!(error.contains("不存在"), "{error}");
    }

    #[test]
    fn empty_lease_list_short_circuits() {
        assert_eq!(leased_sessions(&[]).unwrap(), Vec::<String>::new());
    }

    #[test]
    fn sessions_dir_check_is_component_based() {
        let root = Path::new(r"C:\omp\agent\sessions");
        assert!(inside_sessions_dir(root, &root.join("a.jsonl")));
        assert!(inside_sessions_dir(
            Path::new("/omp/sessions"),
            Path::new("/omp/sessions/sub/b.jsonl")
        ));
        // 同前缀的兄弟目录、目录本身都不算
        assert!(!inside_sessions_dir(
            root,
            Path::new(r"C:\omp\agent\sessions-bak\a.jsonl")
        ));
        assert!(!inside_sessions_dir(root, root));
    }
}
