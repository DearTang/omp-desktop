//! 本地听写模型的桌面端准备。
//!
//! omp 的语音输入默认模型 `fluid-speech-pro` 只覆盖 25 种欧洲语言（说中文会被识别成
//! 英文乱码），而 omp 下载语音模型时**硬编码** `https://huggingface.co`：国内网络与
//! 代理环境下首次启用必然失败（实测代理回 503、TLS 中断），用户看到的是「语音输入
//! 启动失败」，点几次都不会好。
//!
//! 这里把「准备」挪到桌面端：
//! - 固定 `whisper-small`（q8，中英双语，约 250 MB），从国内可达镜像下载到 omp 自己
//!   的缓存目录（ModelScope 主源、hf-mirror 备源），omp 启动时直接命中，不再出网；
//! - 顺带装好它需要的 `@huggingface/transformers` 运行时（omp 首次用到时才装，且走
//!   registry.npmjs.org，国内同样容易失败）。
//!
//! 目录与文件清单必须与 omp 内部实现一致（`~/.omp/agent/cache/tiny-models/<repo>`、
//! `~/.omp/agent/cache/stt-runtime/transformers-<version>`），否则 omp 仍会自己重下。

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// 听写模型仓库：omp 的 `whisper-small` 规格（engine=transformers, dtype=q8）。
const MODEL_REPO: &str = "onnx-community/whisper-small";
/// 运行时版本：必须与 omp 内置的 `@huggingface/transformers` 版本一致，否则它会装第二份。
const RUNTIME_VERSION: &str = "4.3.2";
/// 静音检测模型：transformers 引擎的离线识别会先加载它。
const VAD_REPO: &str = "istupakov/silero-vad-onnx";

/// 模型文件清单与体积（2026-12-16 取自 ModelScope 镜像）。
///
/// 体积只用于「已存在就跳过」的快速判断；实际下载以服务端 Content-Length 为准，
/// 因此镜像更新文件后最多多下一次。
///
/// shortcut: 上游换权重后这里的体积失配 → 每次点击都会重下一次，直到同步本表。
const MODEL_FILES: [(&str, u64); 7] = [
    ("config.json", 2_227),
    ("generation_config.json", 3_893),
    ("preprocessor_config.json", 339),
    ("tokenizer.json", 2_480_466),
    ("tokenizer_config.json", 282_683),
    ("onnx/encoder_model_quantized.onnx", 92_326_160),
    ("onnx/decoder_model_merged_quantized.onnx", 156_750_845),
];
const VAD_FILE: (&str, u64) = ("silero_vad.onnx", 2_204_103);

/// 镜像前缀（`{repo}` 由调用方替换）。主源国内直连，备源兜底。
const MIRRORS: [&str; 2] = [
    "https://www.modelscope.cn/models/{repo}/resolve/master/",
    "https://hf-mirror.com/{repo}/resolve/main/",
];
/// VAD 只在 hf-mirror 上有（ModelScope 无该仓库）。
const VAD_MIRRORS: [&str; 1] = ["https://hf-mirror.com/{repo}/resolve/main/"];
/// 运行时安装用的 npm 镜像（实测比官方快一个数量级）。
const NPM_MIRROR: &str = "https://registry.npmmirror.com";

/// 进度事件：与前端 `dictation-model.ts` 的通道名一致。
const PROGRESS_EVENT: &str = "dictation-model-progress";

/// 串行化模型准备：多处同时触发（两个会话的输入栏同时点语音）会写同一个 `.part`
/// 与同一份运行时目录，必须排队，后进的命中缓存后直接返回。
static PREPARE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SpeechModelProgress {
    /// download / runtime / verify
    phase: &'static str,
    file: String,
    loaded: u64,
    total: u64,
    percent: u32,
}

/// 进度上报：`app` 为 None 时只做下载（单测用，没有 Tauri 应用句柄）。
fn emit(app: Option<&AppHandle>, phase: &'static str, file: &str, loaded: u64, total: u64) {
    let Some(app) = app else { return };
    let percent = if total > 0 {
        ((loaded.min(total) * 100) / total) as u32
    } else {
        0
    };
    let _ = app.emit(
        PROGRESS_EVENT,
        SpeechModelProgress {
            phase,
            file: file.to_string(),
            loaded,
            total,
            percent,
        },
    );
}

fn cache_root() -> Result<PathBuf, String> {
    let agent = crate::omp_config::agent_dir().ok_or("无法定位用户主目录")?;
    Ok(agent.join("cache"))
}

fn model_dir() -> Result<PathBuf, String> {
    Ok(cache_root()?.join("tiny-models").join(MODEL_REPO))
}

fn vad_dir() -> Result<PathBuf, String> {
    Ok(cache_root()?.join("tiny-models").join(VAD_REPO))
}

fn runtime_dir() -> Result<PathBuf, String> {
    Ok(cache_root()?
        .join("stt-runtime")
        .join(format!("transformers-{RUNTIME_VERSION}")))
}

fn file_ready(path: &Path, expected: u64) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.len() == expected)
        .unwrap_or(false)
}

/// 下载客户端：**直连**，不继承系统/环境代理。
///
/// 镜像在国内直连可达，而用户机器上的代理恰恰是失败源（实测 CONNECT 503 / TLS
/// 中断）。模型体积大，走一条不稳定的代理只会把失败点挪到中途。
fn download_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|error| format!("下载客户端构建失败：{error}"))
}

fn sources(mirrors: &[&str], repo: &str) -> Vec<String> {
    mirrors
        .iter()
        .map(|prefix| prefix.replace("{repo}", repo))
        .collect()
}

/// 下载单个文件到 `dest`（先写 `.part`，字节数对上再改名）。
async fn download_one(
    app: Option<&AppHandle>,
    client: &reqwest::Client,
    bases: &[String],
    rel: &str,
    dest: &Path,
    expected: u64,
) -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();
    for base in bases {
        let url = format!("{base}{rel}");
        let response = match client.get(&url).send().await {
            Ok(response) if response.status().is_success() => response,
            Ok(response) => {
                errors.push(format!("{url} → HTTP {}", response.status().as_u16()));
                continue;
            }
            Err(error) => {
                errors.push(format!("{url} → {error}"));
                continue;
            }
        };
        let total = response.content_length().unwrap_or(expected);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建模型目录失败：{e}"))?;
        }
        let part = dest.with_extension("part");
        let mut file = match std::fs::File::create(&part) {
            Ok(file) => file,
            Err(error) => {
                errors.push(format!("创建 {} 失败：{error}", part.display()));
                continue;
            }
        };
        let mut response = response;
        let mut loaded: u64 = 0;
        let mut failed: Option<String> = None;
        let mut last_percent: u32 = u32::MAX;
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    use std::io::Write;
                    // 逐块同步写入（单块 ≤ 数十 KB），与 app_update.rs 同口径：不为异步 fs 引依赖
                    if let Err(error) = file.write_all(&chunk) {
                        failed = Some(format!("写入 {} 失败：{error}", part.display()));
                        break;
                    }
                    loaded += chunk.len() as u64;
                    // 每个网络块都 emit 会产生近万条 IPC 消息；只在整数百分比变化时上报
                    let percent = if total > 0 {
                        ((loaded.min(total) * 100) / total) as u32
                    } else {
                        0
                    };
                    if percent != last_percent {
                        last_percent = percent;
                        emit(app, "download", rel, loaded, total);
                    }
                }
                Ok(None) => break,
                Err(error) => {
                    failed = Some(format!("{url} 读取中断：{error}"));
                    break;
                }
            }
        }
        drop(file);
        if let Some(reason) = failed {
            let _ = std::fs::remove_file(&part);
            errors.push(reason);
            continue;
        }
        if total > 0 && loaded != total {
            let _ = std::fs::remove_file(&part);
            errors.push(format!("{url} 字节数不符：{loaded} != {total}"));
            continue;
        }
        std::fs::rename(&part, dest).map_err(|e| format!("保存 {} 失败：{e}", dest.display()))?;
        return Ok(());
    }
    Err(format!(
        "下载 {rel} 失败（已试 {} 个镜像）：{}",
        bases.len(),
        errors.join("；")
    ))
}

/// 运行时是否已就绪（omp 自己的探针口径：两个包目录都在）。
fn runtime_ready(dir: &Path) -> bool {
    dir.join("node_modules")
        .join("@huggingface")
        .join("transformers")
        .join("package.json")
        .is_file()
        && dir.join("node_modules").join("onnxruntime-node").join("package.json").is_file()
}

/// 装运行时：写与 omp 相同的 package.json，再用 bun 装（带 npm 镜像）。
fn install_runtime(app: Option<AppHandle>, dir: &Path) -> Result<(), String> {
    emit(app.as_ref(), "runtime", "transformers", 0, 1);
    std::fs::create_dir_all(dir).map_err(|e| format!("创建运行时目录失败：{e}"))?;
    let manifest = format!(
        "{{\n\t\"private\": true,\n\t\"type\": \"module\",\n\t\"dependencies\": {{\n\t\t\"@huggingface/transformers\": \"{RUNTIME_VERSION}\"\n\t}},\n\t\"trustedDependencies\": [\"onnxruntime-node\"]\n}}\n"
    );
    std::fs::write(dir.join("package.json"), manifest)
        .map_err(|e| format!("写入运行时清单失败：{e}"))?;

    let bun = bun_executable();
    let mut command = std::process::Command::new(&bun);
    command
        .args(["install", "--cwd"])
        .arg(dir)
        .args(["--production", "--registry", NPM_MIRROR]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = command
        .output()
        .map_err(|e| format!("启动 {bun} 失败：{e}"))?;
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "安装语音运行时失败（{bun} install）：{}",
            format!("{stdout}\n{stderr}").trim()
        ));
    }
    if !runtime_ready(dir) {
        return Err("安装语音运行时后仍找不到 @huggingface/transformers 或 onnxruntime-node".into());
    }
    emit(app.as_ref(), "runtime", "transformers", 1, 1);
    Ok(())
}

/// omp 实际会用的那份 bun：优先与 omp 同目录的那只，其次 PATH。
fn bun_executable() -> String {
    #[cfg(target_os = "windows")]
    if let Some(launch) = crate::omp_bin::resolve_omp_direct_launch() {
        return launch.program;
    }
    "bun".to_string()
}

/// 准备听写模型（幂等）：文件与运行时都齐了就只做一次 stat，立即返回。
#[tauri::command]
pub async fn prepare_dictation_model(app: AppHandle) -> Result<(), String> {
    let _guard = PREPARE_LOCK.lock().await;
    let dir = model_dir()?;
    let vad = vad_dir()?;

    emit(Some(&app), "verify", "", 0, 0);
    let model_sources = sources(&MIRRORS, MODEL_REPO);
    let missing_model: Vec<(&str, u64)> = MODEL_FILES
        .iter()
        .copied()
        .filter(|(rel, size)| !file_ready(&dir.join(rel), *size))
        .collect();
    let vad_dest = vad.join(VAD_FILE.0);
    let missing_vad = !file_ready(&vad_dest, VAD_FILE.1);
    // 缓存命中（常态）不构建 reqwest 客户端：新建 Client 要加载根证书，每次点语音都白花
    if !missing_model.is_empty() || missing_vad {
        let client = download_client()?;
        for (rel, size) in missing_model {
            let dest = dir.join(rel);
            download_one(Some(&app), &client, &model_sources, rel, &dest, size).await?;
        }
        if missing_vad {
            let vad_sources = sources(&VAD_MIRRORS, VAD_REPO);
            download_one(Some(&app), &client, &vad_sources, VAD_FILE.0, &vad_dest, VAD_FILE.1).await?;
        }
    }

    let runtime = runtime_dir()?;
    if !runtime_ready(&runtime) {
        // bun install 是同步子进程，可能跑几十秒：放 blocking 线程池，别卡住 tokio worker
        let install_app = app.clone();
        tauri::async_runtime::spawn_blocking(move || install_runtime(Some(install_app), &runtime))
            .await
            .map_err(|error| format!("安装语音运行时任务失败：{error}"))??;
    }

    emit(Some(&app), "ready", "", 1, 1);
    Ok(())
}

/// 结束 omp 的语音 worker（`__omp_worker_stt`）。
///
/// 为什么需要：worker 是常驻进程，切换模型后它仍握着上一份运行时；旧版 sherpa 模型
/// 与 transformers 引擎在同一进程里会因同名 `onnxruntime.dll` 冲突而报
/// `LoadLibrary failed: 操作系统无法运行 %1`。杀掉后 omp 会在下次听写时重起一个干净的。
///
/// 返回结束的进程数。
#[tauri::command]
pub async fn restart_dictation_worker() -> Result<u32, String> {
    // 进程枚举 / 结束是同步系统调用：放 blocking 线程池，避免卡住 tokio worker
    tauri::async_runtime::spawn_blocking(kill_dictation_workers)
        .await
        .map_err(|error| format!("结束语音 worker 任务失败：{error}"))
}

const WORKER_MARKER: &str = "__omp_worker_stt";

fn kill_dictation_workers() -> u32 {
    let pids = crate::perf::pids_with_cmdline_marker(WORKER_MARKER);
    let mut killed = 0;
    for pid in pids {
        // 不结束自己：本进程命令行里不含该标记，这里只是把边界写死。
        if pid == std::process::id() {
            continue;
        }
        if terminate(pid) {
            killed += 1;
        }
    }
    killed
}

#[cfg(target_os = "windows")]
fn terminate(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    // SAFETY: OpenProcess 返回的句柄已判空且归本函数独占，请求了 PROCESS_TERMINATE 权限，
    // TerminateProcess / CloseHandle 的参数类型与所有权均满足要求，句柄只关闭一次。
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if handle.is_null() {
            return false;
        }
        let ok = TerminateProcess(handle, 1) != 0;
        CloseHandle(handle);
        ok
    }
}

#[cfg(not(target_os = "windows"))]
fn terminate(_pid: u32) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 模型清单覆盖_omp_的_sherpa_之外全部文件() {
        // 缺一个 omp 就会重新出网下载（正是本次要消除的失败点）
        let names: Vec<&str> = MODEL_FILES.iter().map(|(name, _)| *name).collect();
        for required in [
            "config.json",
            "generation_config.json",
            "preprocessor_config.json",
            "tokenizer.json",
            "tokenizer_config.json",
            "onnx/encoder_model_quantized.onnx",
            "onnx/decoder_model_merged_quantized.onnx",
        ] {
            assert!(names.contains(&required), "缺少 {required}");
        }
        assert!(MODEL_FILES.iter().all(|(_, size)| *size > 0));
    }

    #[test]
    fn 镜像前缀都带_repo_占位() {
        for prefix in MIRRORS.iter().chain(VAD_MIRRORS.iter()) {
            assert!(prefix.contains("{repo}"), "{prefix} 缺 {{repo}}");
            assert!(prefix.ends_with('/'), "{prefix} 需以 / 结尾才能拼相对路径");
        }
    }

    #[test]
    fn 源码镜像按_repo_展开() {
        let urls = sources(&MIRRORS, MODEL_REPO);
        assert_eq!(urls.len(), 2);
        assert!(urls[0].starts_with("https://www.modelscope.cn/models/onnx-community/whisper-small/"));
        assert!(urls[1].starts_with("https://hf-mirror.com/onnx-community/whisper-small/"));
    }
}
