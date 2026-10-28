//! omp 安装状态检查与静默更新：定位可执行文件、解析版本号、推断安装渠道、后台执行更新。
//!
//! 前端据此分流两种引导：未安装 → 给出对应平台的安装命令；已安装 → 比对最新版提示更新，
//! 更新由本模块在后台静默执行（前端只传渠道，命令由白名单映射，不接受任意字符串）。
use std::io::Read as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Serialize;

use crate::omp_bin::spawn_omp;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// `omp --version` 的等待上限：卡住的安装（如 shim 交互提示）不能拖死 UI。
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);

/// 静默更新的等待上限：npm / bun 全局安装 + 下载二进制可能较慢。
const UPDATE_TIMEOUT: Duration = Duration::from_secs(300);

/// 更新后健康探测的等待上限：新版本首次启动要把约 190MB 的原生二进制从
/// node_modules 落位到 ~/.omp/natives/<version>/ 再 dlopen（Windows 更新安全机制），
/// 冷启动显著慢于稳态。沿用安装检查的 10 秒预算会把「慢」判成「坏」并触发无谓回滚
/// （2026-10-03 18.5.0 实测：探测在第 10 秒被树杀，装出来的二进制与上游逐字节一致）。
/// 实测冷启动约 1.4 秒，30 秒已是二十倍余量；探测带一次重试，所以单次预算同时
/// 决定最坏等待（两次共 60 秒），不宜再放宽。
const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// 返回给前端的更新输出上限（字符数），避免长日志塞爆 IPC。
const UPDATE_OUTPUT_LIMIT: usize = 4000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpInstallStatus {
    pub installed: bool,
    /// 解析出的语义化版本号（如 18.1.20）；为空表示未安装或输出无法识别
    pub version: String,
    /// `omp --version` 的原始输出，便于排障
    pub raw_version: String,
    /// 可执行文件的绝对路径（which/where 命中；为空表示不在 PATH 上）
    pub path: String,
    /// 推断的安装渠道：script / brew / bun / npm / nix / mise / unknown
    pub channel: String,
    /// 运行平台：windows / macos / linux
    pub platform: String,
    /// CPU 架构（x86_64 / aarch64）：前端据此选原生二进制包做版本对齐
    pub arch: String,
    /// 用户 npm 实际使用的 registry（.npmrc 可指向镜像）：版本检查必须与安装同源
    pub npm_registry: String,
    /// 未安装或执行失败时的原因
    pub error: String,
    /// 已定位到可执行文件但 `--version` 启动失败的原因（典型：npm 渠道 + 系统
    /// bun 低于 omp 的 engines 要求）。非空表示「已安装但无法启动」，前端据此
    /// 走修复引导而不是重新安装。
    pub runtime_error: String,
    /// omp 实际使用的那份 bun 的来源：npm_global / bun_global / standalone /
    /// unknown。前端据此给出与一键修复一致的手动命令（npm 全局渠道的 bun 只能
    /// 用 npm 升，bun.sh 官方脚本装到 ~/.bun/bin 对它无效）。
    pub bun_source: String,
}

/// 检测不到用户配置时的回退 registry
const NPM_OFFICIAL_REGISTRY: &str = "https://registry.npmjs.org";

fn arch_key() -> &'static str {
    std::env::consts::ARCH
}

/// 读用户 npm 实际配置的 registry。版本检查与安装必须同源：对官方源检查、经
/// 镜像安装时，镜像同步滞后会让「检查认为可装」的版本在安装侧解析不到配套的
/// 原生二进制包（optional 依赖 404 被静默跳过），装出启动即崩的 omp。
fn detect_npm_registry() -> String {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C").arg("npm").arg("config").arg("get").arg("registry");
        cmd
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut cmd = Command::new("npm");
        cmd.args(["config", "get", "registry"]);
        cmd
    };
    hide_window(&mut cmd);
    let child = match cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() {
        Ok(child) => child,
        Err(_) => return NPM_OFFICIAL_REGISTRY.to_string(),
    };
    match wait_with_timeout(child) {
        Ok(output) => {
            let value = String::from_utf8_lossy(&output.stdout).trim().trim_end_matches('/').to_string();
            if value.starts_with("http://") || value.starts_with("https://") {
                value
            } else {
                NPM_OFFICIAL_REGISTRY.to_string()
            }
        }
        Err(_) => NPM_OFFICIAL_REGISTRY.to_string(),
    }
}

#[cfg(target_os = "windows")]
fn hide_window(cmd: &mut Command) {
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(target_os = "windows"))]
fn hide_window(_cmd: &mut Command) {}

/// `where <program>` 的全部命中（按 PATH 顺序）。
#[cfg(target_os = "windows")]
fn where_hits(program: &str) -> Vec<String> {
    let mut cmd = Command::new("cmd");
    cmd.arg("/C").arg("where").arg(program);
    hide_window(&mut cmd);
    // 安装后刷新过的 PATH 覆盖 + 「装着 omp 但不在 PATH 上」的安装目录要一并给 where，
    // 否则新装的 omp 定位不到
    crate::omp_bin::apply_omp_path(&mut cmd);
    let out = match cmd.stdout(Stdio::piped()).stderr(Stdio::null()).output() {
        Ok(out) => out,
        Err(_) => return Vec::new(),
    };
    if !out.status.success() {
        return Vec::new();
    }
    crate::omp_bin::decode_child_output(&out.stdout)
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect()
}

/// 从 where 命中里挑出 Windows 上真正可执行的那一项。
///
/// where 按 PATHEXT 顺序列出全部命中，首行常是 npm 生成的 POSIX 壳（无扩展名，
/// Windows 上双击不了），展示给用户会让他对着一个「打不开的路径」排障。实际执行
/// 的是同目录的 omp.cmd / omp.exe，所以展示也取同一项。
#[cfg(target_os = "windows")]
fn pick_executable_hit(hits: &[String]) -> Option<String> {
    hits.iter()
        .find(|path| path.to_ascii_lowercase().ends_with(".cmd"))
        .or_else(|| hits.iter().find(|path| path.to_ascii_lowercase().ends_with(".exe")))
        .or_else(|| hits.iter().find(|path| !path.to_ascii_lowercase().ends_with(".bat")))
        .cloned()
        .or_else(|| hits.first().cloned())
}

/// 定位 omp 可执行文件：Windows 用 `where`，类 Unix 用 `which`（缺失时回落 `command -v`）。
///
/// `where` 的查询 PATH 里已经带上了「装着 omp 但不在用户 PATH 上」的安装目录
/// （bun 全局布局 ~/.bun/bin 就是官方脚本在「bun 来自 npm」时的落点），
/// 所以老口径（PATH 顺序里第一个可执行项）保持不变；真的一条都没有时，
/// 再兜底扫一遍已知安装目录，避免把「装好了」误判成「没装」。
#[cfg(target_os = "windows")]
fn locate_omp() -> Option<String> {
    pick_executable_hit(&where_hits("omp")).or_else(|| crate::omp_bin::ensure_omp_visible())
}

#[cfg(not(target_os = "windows"))]
fn locate_omp() -> Option<String> {
    let direct = Command::new("which").arg("omp").output().ok();
    if let Some(out) = direct {
        if out.status.success() {
            let hit = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !hit.is_empty() {
                return Some(hit);
            }
        }
    }
    let mut cmd = Command::new("sh");
    cmd.arg("-c").arg("command -v omp");
    let out = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).output().ok()?;
    let hit = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if hit.is_empty() { None } else { Some(hit) }
}

/// 从任意 `--version` 输出里抠出首个形如 `18.1.20` 的版本号。
fn extract_version(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if !bytes[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && (bytes[index].is_ascii_digit() || bytes[index] == b'.') {
            index += 1;
        }
        let token = &text[start..index];
        if token.contains('.') && !token.ends_with('.') && !token.starts_with('.') {
            return token.to_string();
        }
    }
    String::new()
}

/// npm / bun 全局安装的包目录名（相对 prefix）。
const OMP_PACKAGE_DIR: &str = "node_modules/@oh-my-pi/pi-coding-agent";

/// npm 全局安装的 bun 的包目录名（相对 prefix）。npm 生成的 `bun.cmd` shim 里
/// 硬编码的就是这个路径下的 bun.exe——判定「bun 是不是 npm 装的」看它，
/// 不看 omp 的包目录（bun 装不装与 omp 在不在是两回事）。
const BUN_PACKAGE_DIR: &str = "node_modules/bun";

/// 官方安装脚本地址。界面上给用户手动复制的是同一条命令（前端
/// `@/config/ompInstall` 的 OMP_OFFICIAL_INSTALL_COMMAND），两边必须一致：
/// 不一致时用户照抄的命令与实际执行的不同。
const OMP_INSTALL_SCRIPT_URL: &str = "https://omp.sh/install.ps1";
/// bun 官方安装/升级脚本地址（同上，与前端 OMP_BUN_UPGRADE_SCRIPT_COMMAND 对应）。
const BUN_INSTALL_SCRIPT_URL: &str = "https://bun.sh/install.ps1";

/// 按安装路径推断渠道，用于给出匹配的更新命令。
fn infer_channel(path: &str) -> &'static str {
    let lower = path.replace('\\', "/").to_ascii_lowercase();
    if lower.is_empty() {
        return "unknown";
    }
    if lower.contains("/.bun/") || lower.contains("/bun/bin") {
        return "bun";
    }
    // npm 全局安装的 bin 只是一层 shim（<prefix>/omp 转发到 <prefix>/node_modules/…/cli.js），
    // 而 prefix 可以是任意自定义目录（本机实测 G:\npmRepo，路径里既没有 node_modules
    // 也没有 /npm/ 这一段），靠字符串规则必然漏判成 unknown —— 那会退化成跑
    // `omp update`，而 npm 装的这份并不归它管：命令退出码 0、版本纹丝不动，
    // 前端据此报「已是最新版本」，用户明明落后却看到「无需更新」。
    // 所以以「同级 node_modules 里确实有本包」为准，命中即 npm。
    if let Some(dir) = Path::new(path).parent() {
        if dir.join(OMP_PACKAGE_DIR).join("package.json").is_file() {
            return "npm";
        }
    }
    if lower.contains("/cellar/") || lower.contains("homebrew") {
        return "brew";
    }
    if lower.contains("/nix/") || lower.contains("/nix/store") {
        return "nix";
    }
    if lower.contains("mise") {
        return "mise";
    }
    if lower.contains("node_modules")
        || lower.contains("/npm/")
        || lower.contains("/roaming/npm")
        || lower.contains("/nvm/")
    {
        return "npm";
    }
    if lower.contains("/programs/omp/") || lower.contains("/usr/local/bin/omp") || lower.contains("/.local/bin/omp") {
        return "script";
    }
    "unknown"
}

fn platform_key() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// 带超时的 wait_with_output：轮询退出状态，超时则杀掉子进程并判定检测失败。
/// 超时预算由调用方给：安装检查要快（VERSION_TIMEOUT），更新后的首次启动要宽
/// （HEALTH_PROBE_TIMEOUT，冷启动要落位原生二进制）。
fn wait_with_timeout_for(
    mut child: std::process::Child,
    timeout: Duration,
) -> std::io::Result<std::process::Output> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            let mut stdout = Vec::new();
            if let Some(mut out) = child.stdout.take() {
                let _ = out.read_to_end(&mut stdout);
            }
            let mut stderr = Vec::new();
            if let Some(mut err) = child.stderr.take() {
                let _ = err.read_to_end(&mut stderr);
            }
            return Ok(std::process::Output { status, stdout, stderr });
        }
        if std::time::Instant::now() >= deadline {
            // 树杀：child 是 cmd /C 包装进程，kill() 只杀 cmd，npm/node 孙进程会继续跑；
            // kill_process_tree 内部已含 wait() 收尸
            crate::omp_bin::kill_process_tree(&mut child);
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("omp --version 超过 {} 秒未返回", timeout.as_secs()),
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn wait_with_timeout(child: std::process::Child) -> std::io::Result<std::process::Output> {
    wait_with_timeout_for(child, VERSION_TIMEOUT)
}

fn not_installed(path: String, arch: &str, npm_registry: String, error: String) -> OmpInstallStatus {
    // bun 来源要在 path 被 move 之前算：它要读 omp 同目录下那份 bun.exe
    let bun_source = bun_source_key(&detect_bun_source(&path));
    OmpInstallStatus {
        installed: false,
        version: String::new(),
        raw_version: String::new(),
        channel: infer_channel(&path).to_string(),
        path,
        platform: platform_key().to_string(),
        arch: arch.to_string(),
        npm_registry,
        error,
        runtime_error: String::new(),
        bun_source,
    }
}

/// BunSource → 下发给前端的标识。
fn bun_source_key(source: &BunSource) -> String {
    match source {
        BunSource::NpmGlobal => "npm_global",
        BunSource::Standalone => "standalone",
        BunSource::Unknown => "unknown",
    }
    .to_string()
}

fn check_omp_install_impl() -> OmpInstallStatus {
    let path = locate_omp().unwrap_or_default();
    let arch = arch_key();
    let npm_registry = detect_npm_registry();

    let child = match spawn_omp(&["--version"], None)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => return not_installed(path, arch, npm_registry, format!("{err}")),
    };

    let output = match wait_with_timeout(child) {
        Ok(output) => output,
        Err(err) => return not_installed(path, arch, npm_registry, format!("{err}")),
    };

    let raw = crate::omp_bin::decode_child_output(&output.stdout).trim().to_string();
    if raw.is_empty() {
        let stderr = crate::omp_bin::decode_child_output(&output.stderr).trim().to_string();
        let reason = if stderr.is_empty() {
            format!("omp --version 退出码 {:?}", output.status.code())
        } else {
            stderr
        };
        let mut status = not_installed(path.clone(), arch, npm_registry, reason);
        // 定位到了可执行文件却起不来（bun 过旧 / 安装损坏）：是「装坏了」不是「没装」，
        // 标记给前端走修复引导；误判成未安装会诱导重装、掩盖真实原因。
        if !path.trim().is_empty() {
            status.runtime_error = status.error.clone();
        }
        return status;
    }

    let version = extract_version(&raw);
    let unparsable = version.is_empty();
    let bun_source = bun_source_key(&detect_bun_source(&path));
    OmpInstallStatus {
        installed: !unparsable,
        version,
        raw_version: raw,
        channel: infer_channel(&path).to_string(),
        path,
        platform: platform_key().to_string(),
        arch: arch.to_string(),
        npm_registry,
        error: if unparsable {
            "无法从 --version 输出中解析版本号".to_string()
        } else {
            String::new()
        },
        runtime_error: String::new(),
        bun_source,
    }
}

/// 启动健康检查会 spawn omp 进程（冷启动可达秒级）：同步命令跑主线程会冻结 UI，
/// spawn_blocking 挪到线程池执行。
#[tauri::command]
pub async fn check_omp_install() -> OmpInstallStatus {
    tauri::async_runtime::spawn_blocking(check_omp_install_impl)
        .await
        .unwrap_or_else(|_| {
            not_installed(
                String::new(),
                arch_key(),
                NPM_OFFICIAL_REGISTRY.to_string(),
                "检测任务失败".to_string(),
            )
        })
}

/* ---------- 静默更新 ---------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpUpdateResult {
    pub ok: bool,
    pub channel: String,
    /// 实际执行的命令（展示与排障用）
    pub command: String,
    /// 合并后的 stdout + stderr（已截断）
    pub output: String,
    pub exit_code: Option<i32>,
    pub version_before: String,
    pub version_after: String,
    pub error: String,
}

/// 渠道 → 固定更新命令。前端只传渠道标识，命令在 Rust 侧白名单映射，
/// 避免把「执行任意命令」的能力暴露给 WebView。
/// `pinned` 是前端「检查时已验证二进制对齐」的目标版本（调用前已做字符白名单）：
/// 装检查时验证过的版本而不是 @latest，消除检查→安装之间 registry 内容漂移
/// （镜像同步窗口、上游中途撤包）造成「检查认为能装、实际装不上」的窗口。
fn update_argv(channel: &str, pinned: Option<&str>) -> Option<Vec<String>> {
    let agent_spec = |unpinned: &str| match pinned {
        Some(version) => format!("@oh-my-pi/pi-coding-agent@{version}"),
        None => unpinned.to_string(),
    };
    let word = |text: &str| text.to_string();
    match channel {
        // 官方安装脚本安装的二进制自我更新；渠道未知时也先试这条路。
        // 注意：`omp update` 只认 --force/-f、--check/-c、--plugins/-l、--canary、--stable，
        // 传 --self 会被判 Unknown option 并以退出码 1 失败（历史版本曾误传该参数）。
        "script" | "unknown" => Some(vec![word("omp"), word("update")]),
        // bun 的 update 不支持钉版本，有目标版本时切到 add
        "bun" => Some(vec![
            word("bun"),
            word(if pinned.is_some() { "add" } else { "update" }),
            word("-g"),
            agent_spec("@oh-my-pi/pi-coding-agent"),
        ]),
        "npm" => Some(vec![
            word("npm"),
            word("install"),
            word("-g"),
            agent_spec("@oh-my-pi/pi-coding-agent@latest"),
        ]),
        "brew" => Some(vec![word("brew"), word("upgrade"), word("omp")]),
        "nix" => Some(vec![word("nix"), word("profile"), word("upgrade"), word("omp")]),
        "mise" => Some(vec![word("mise"), word("use"), word("-g"), word("github:can1357/oh-my-pi@latest")]),
        _ => None,
    }
}

fn truncate_output(text: &str) -> String {
    if text.chars().count() <= UPDATE_OUTPUT_LIMIT {
        return text.to_string();
    }
    let head: String = text.chars().take(UPDATE_OUTPUT_LIMIT).collect();
    format!("{head}\n…（输出已截断）")
}

/// 读取当前 omp 版本与 `--version` 的原始输出（更新前后各调一次：
/// 版本用于比对与健康判定，输出用于失败时把 omp 自己的报错带给界面）。
/// 第三个返回值是「探测本身失败」的原因（启动失败/超时），成功时为空 ——
/// 空输出不等于无信息：得让调用方区分「omp 崩了没输出」与「我们根本没测成」。
fn probe_version_with_timeout(timeout: Duration) -> (String, String, String) {
    let child = match spawn_omp(&["--version"], None)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => return (String::new(), String::new(), format!("启动 omp 失败：{err}")),
    };
    match wait_with_timeout_for(child, timeout) {
        Ok(output) => {
            let stdout = crate::omp_bin::decode_child_output(&output.stdout).trim().to_string();
            let stderr = crate::omp_bin::decode_child_output(&output.stderr).trim().to_string();
            let mut raw = stdout.clone();
            if !stderr.is_empty() {
                if !raw.is_empty() {
                    raw.push('\n');
                }
                raw.push_str(&stderr);
            }
            let version = extract_version(&stdout);
            // 有原始输出时留给 probe_detail 挑可读行；完全没输出时至少把退出码带回去，
            // 否则界面只能显示一对空括号。
            let failure = if version.is_empty() && raw.is_empty() {
                match output.status.code() {
                    Some(code) => format!("omp --version 无输出，退出码 {code}"),
                    None => "omp --version 无输出，进程被强制终止".to_string(),
                }
            } else {
                String::new()
            };
            (version, raw, failure)
        }
        Err(err) => (String::new(), String::new(), format!("{err}")),
    }
}

/// 健康检查失败时从 `omp --version` 输出里挑最有诊断价值的一行：
/// Bun 的崩溃输出以源码行号开头（`965 | ...`，其中还夹着 `throw new Error(`），
/// 真正可读的错误在行首的 `error:` 上；匹配必须锚定行首，否则会捞到源码行。
fn probe_detail(raw: &str) -> String {
    let lines: Vec<&str> = raw.lines().map(str::trim).collect();
    let found = lines
        .iter()
        .find(|line| line.to_ascii_lowercase().starts_with("error"))
        .or_else(|| lines.iter().find(|line| line.to_ascii_lowercase().contains("error:")))
        .or_else(|| lines.iter().find(|line| !line.is_empty()))
        .copied()
        .unwrap_or("");
    found.chars().take(200).collect()
}

/// 更新后的健康探测：给冷启动足够的预算，失败时再补测一次。
///
/// 首次启动新版本要把约 190MB 原生二进制落位到版本缓存目录再 dlopen（Windows
/// 更新安全机制），这段时间 omp 一个字符都不输出 —— 单次探测一旦卡在冷启动上，
/// 就会把「慢」判成「坏」。补测时缓存已就位，快得多，因此这一次重试能救回误判，
/// 而真坏掉的安装会以同样的方式再失败一次。
///
/// 返回 `(版本号, 原始输出, 探测失败原因)`：第三个值只在拿不到版本时非空，
/// 保证调用方永远有话可说（旧实现超时与空输出都返回空串，界面只剩一对空括号）。
fn probe_health() -> (String, String, String) {
    let (version, raw, failure) = probe_version_with_timeout(HEALTH_PROBE_TIMEOUT);
    if !version.is_empty() {
        return (version, raw, String::new());
    }
    let (retry_version, retry_raw, retry_failure) = probe_version_with_timeout(HEALTH_PROBE_TIMEOUT);
    if !retry_version.is_empty() {
        return (retry_version, retry_raw, String::new());
    }
    // 两次都没版本号：优先留信息量更大的一份（有输出的那次留给 probe_detail）
    if raw.is_empty() && !retry_raw.is_empty() {
        (retry_version, retry_raw, retry_failure)
    } else {
        (version, raw, if failure.is_empty() { retry_failure } else { failure })
    }
}

/// 健康检查失败的原因文本：优先 omp 自己吐出的可读错误，其次探测层面的原因
/// （超时 / 无输出+退出码），最后兜一句通用说明 —— 不允许为空。
fn health_failure_detail(raw: &str, probe_failure: &str) -> String {
    let from_output = probe_detail(raw);
    if !from_output.is_empty() {
        return from_output;
    }
    if !probe_failure.is_empty() {
        return probe_failure.to_string();
    }
    "omp --version 未返回任何输出".to_string()
}

/// 失败结论的措辞：omp 自己打印了可读错误才算「无法启动」；一个字都没输出时，
/// 我们只知道「健康检查没通过」，把探测超时说成「无法启动」是过度断言
/// （2026-10-03 就是这种情形：冷启动被 10 秒预算树杀，二进制其实完好）。
fn health_failure_label(raw: &str) -> &'static str {
    if probe_detail(raw).is_empty() {
        "更新后 omp 健康检查未通过"
    } else {
        "更新后 omp 无法启动"
    }
}

/// 健康检查失败后的回滚命令。只有能钉住版本的渠道才敢自动回滚：
/// npm 可以装指定版本；bun 的 `update -g` 不支持 pin，script 渠道的 `omp update`
/// 只会再拉一次 latest（还是那个坏版本），回滚没有意义。
/// 版本号会拼进命令行，除数字与点外的字符一律拒绝。
fn rollback_argv(channel: &str, version: &str) -> Option<Vec<String>> {
    if version.is_empty() || !version.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    match channel {
        "npm" => Some(vec![
            "npm".to_string(),
            "install".to_string(),
            "-g".to_string(),
            format!("@oh-my-pi/pi-coding-agent@{version}"),
        ]),
        _ => None,
    }
}

/// 静默执行命令：无窗口、无终端接管，stdout/stderr 在线程里全量读取（防管道写满阻塞）。
///
/// `cwd`：必须在指定目录里跑的传 Some（`omp commit` 要读当前仓库的 diff）；
/// 其余调用方（npm/bun 更新）跟随 GUI 进程的工作目录即可。
/// `label`：只出现在报错文案里，「更新」/「清理」/「生成提交信息」各不相同。
fn run_quiet(
    argv: &[&str],
    timeout: Duration,
    cwd: Option<&str>,
    label: &str,
) -> Result<(Option<i32>, String), String> {
    if argv.is_empty() {
        return Err(format!("{label}命令为空"));
    }

    if let Some(dir) = cwd {
        if !Path::new(dir).is_dir() {
            return Err(format!("{label}失败：工作目录不存在：{dir}"));
        }
    }

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C");
        // 程序名裸写、只给参数加引号，与 omp_bin::push_cmd_arg /
        // capabilities::push_cmd_program 同一套规则。
        //
        // 程序名**不能**整体加引号：`cmd /C "node" "--version"` 会把
        // `"node" "--version"` 连成一个不存在的可执行名，退出码 1 报
        // 「不是内部或外部命令」（实测）。argv[0] 由渠道白名单固定，不含空格，
        // 因此裸写即可；参数仍逐个加引号防元字符注入。
        let (program, args) = argv.split_first().expect("argv 已在函数入口判空");
        cmd.raw_arg(*program);
        for arg in args {
            crate::omp_bin::push_cmd_arg(&mut cmd, arg);
        }
        cmd
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut cmd = Command::new(argv[0]);
        for arg in &argv[1..] {
            cmd.arg(arg);
        }
        cmd
    };

    hide_window(&mut cmd);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("启动{label}命令失败：{err}"))?;

    let stdout_handle = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });

    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    // child 是 cmd /C 包装进程：kill() 只杀 cmd，npm/node 孙进程会继续
                    // 在后台安装（「已终止」是假的）；必须树杀，树死后读管道线程也随之退出
                    crate::omp_bin::kill_process_tree(&mut child);
                    return Err(format!("{label}超时（超过 {} 秒），已终止", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(120));
            }
            Err(err) => return Err(format!("等待{label}进程失败：{err}")),
        }
    };

    let mut text = stdout_handle.and_then(|handle| handle.join().ok()).unwrap_or_default();
    if let Some(stderr) = stderr_handle.and_then(|handle| handle.join().ok()) {
        let trimmed = stderr.trim();
        if !trimmed.is_empty() {
            if !text.trim().is_empty() {
                text.push('\n');
            }
            text.push_str(trimmed);
        }
    }

    Ok((status.code(), truncate_output(text.trim())))
}

/// 一行输出像不像「失败原因」（中英文常见标记）。
fn is_error_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.starts_with("error")
        || lower.contains("error:")
        || lower.contains("failed")
        || lower.contains("failure")
        || lower.contains("exception")
        || line.contains("失败")
        || line.contains("错误")
}

/// 输出里最后一个带错误标记的行（没有则空）。
///
/// 与 `pick_error_line` 的区别：不拿「最后一行」兜底 —— 成功输出末尾往往是
/// 「Run 'omp' to get started!」这类客套话，当成失败原因会误导人。
fn last_error_line(output: &str) -> String {
    output
        .lines()
        .map(|item| item.trim())
        .filter(|item| !item.is_empty() && is_error_line(item))
        .next_back()
        .unwrap_or("")
        .chars()
        .take(200)
        .collect()
}

/// 从命令输出里挑最有诊断价值的一行作为失败原因。
///
/// **不能取首行**：官方安装脚本的输出首行恒是进度文案（`Installing via bun...`），
/// 真正的原因在末尾的 stderr（`Failed to install ... via bun` 及其原因）——
/// 只看首行时界面只能给出「Installing via bun...（退出码 1）」这种没法排障的话
/// （2026-10-28 实测，用户据此无法判断是网络断还是装坏了）。
///
/// 策略：优先带错误标记的行，取**最后**一条（末尾的 throw 消息比前面的告警更接近
/// 根因）；没有错误标记时退到最后一个非空行。
fn pick_error_line(output: &str) -> String {
    let lines: Vec<&str> = output
        .lines()
        .map(|item| item.trim())
        .filter(|item| !item.is_empty())
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    let picked = lines
        .iter()
        .rev()
        .find(|line| is_error_line(line))
        .or_else(|| lines.last())
        .copied()
        .unwrap_or("");
    picked.chars().take(200).collect()
}

fn run_update(channel: &str, target_version: Option<&str>) -> Result<OmpUpdateResult, String> {
    let channel = channel.trim().to_ascii_lowercase();
    let channel = if channel.is_empty() { "unknown".to_string() } else { channel };

    if cfg!(target_os = "windows") && matches!(channel.as_str(), "brew" | "nix") {
        return Err("Homebrew / Nix 渠道在 Windows 上不可用，请改选官方安装脚本 / Bun / npm".to_string());
    }

    // 前端传来的目标版本只在「纯数字 + 点」时采信：它会被拼进命令行，非法值宁可
    // 退回渠道默认（@latest / update），也不冒命令注入的风险（另有健康检查兜底）
    let mut pinned = target_version.map(str::trim).filter(|version| !version.is_empty());
    if let Some(invalid) = pinned {
        if invalid.is_empty() || !invalid.chars().all(|c| c.is_ascii_digit() || c == '.') {
            log::warn!("忽略非法的 omp 更新目标版本：{invalid:?}");
            pinned = None;
        }
    }

    let argv = update_argv(&channel, pinned).ok_or_else(|| format!("未支持的安装渠道：{channel}"))?;
    log::info!("omp 更新开始：channel={channel} command={}", argv.join(" "));
    // 更新前的版本号是回滚目标，不能因为一次冷启动超时就丢掉：用宽预算单次探测
    // （稳态下 ~1.2 秒返回，预算宽窄不影响正常路径；不重试是为了不把最坏等待翻倍）。
    let (version_before, _, _) = probe_version_with_timeout(HEALTH_PROBE_TIMEOUT);
    let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
    let (exit_code, output) = run_quiet(&argv_ref, UPDATE_TIMEOUT, None, "更新")?;
    let (mut version_after, raw_after, probe_failure) = probe_health();

    // 退出码 0 不代表 omp 还能用：上游曾出现主包已发、配套原生二进制包未跟上，
    // npm 对 404 的 optional 依赖静默跳过，装完 omp 启动即崩、所有会话秒退
    // （2026-10-01 v18.4.8 实测）。健康判定以「--version 仍能出版本号」为准，
    // 失败且有可钉的前版本时自动回滚，别把用户的 CLI 留在坏状态。
    let mut ok = exit_code == Some(0);
    let mut rollback_note = String::new();
    if ok && version_after.is_empty() {
        ok = false;
        let detail = health_failure_detail(&raw_after, &probe_failure);
        let label = health_failure_label(&raw_after);
        match rollback_argv(&channel, &version_before) {
            Some(rollback) => {
                let rollback_ref: Vec<&str> = rollback.iter().map(String::as_str).collect();
                log::warn!("omp 更新后健康检查失败，回滚到 {version_before}：{detail}");
                match run_quiet(&rollback_ref, UPDATE_TIMEOUT, None, "回滚") {
                    // 必须校验退出码：`run_quiet` 对任何正常退出都返回 Ok（码在元组里），
                    // 回滚命令以非零码失败时也走 Ok(_)，会把「没回滚成功」报成「已回滚」。
                    Ok((code, _)) if code == Some(0) => {
                        // 回滚后同样走宽预算探测：被回滚到的版本可能刚被新版启动时的
                        // 陈旧缓存清理删掉（cleanupStaleNativeVersions），首启要重新落位
                        let (restored, _, _) = probe_health();
                        if restored.is_empty() {
                            rollback_note = format!(
                                "{label}（{detail}），回滚到 {version_before} 后仍无法启动，请手动执行：npm install -g @oh-my-pi/pi-coding-agent@{version_before}"
                            );
                        } else {
                            version_after = restored;
                            rollback_note = format!("{label}（{detail}），已自动回滚到 {version_before}");
                        }
                    }
                    _ => {
                        rollback_note = format!(
                            "{label}（{detail}），自动回滚失败，请手动执行：npm install -g @oh-my-pi/pi-coding-agent@{version_before}"
                        );
                    }
                }
            }
            None => {
                rollback_note = format!(
                    "{label}（{detail}），请手动重装 omp 或更换安装渠道"
                );
            }
        }
    }

    if ok {
        log::info!("omp 更新完成：{version_before} → {version_after}（{channel}）");
    } else {
        log::warn!("omp 更新失败：channel={channel} exit={exit_code:?} {version_before} → {version_after} {rollback_note}");
    }

    let hint = if argv.get(1).map(String::as_str) == Some("update") {
        "；可点「重新检测」确认当前版本，或到 omp.sh 查看手动更新方式"
    } else {
        ""
    };

    Ok(OmpUpdateResult {
        ok,
        channel,
        command: argv.join(" "),
        error: if ok {
            String::new()
        } else if !rollback_note.is_empty() {
            // 健康检查失败（可能含回滚结果）：这是比更新命令输出更进一步的结论，优先展示
            rollback_note
        } else {
            // 优先把命令自己的错误行回给界面（「退出码 1」本身无法定位问题），
            // 拿不到输出时退回退出码描述
            let detail = pick_error_line(&output);
            match (exit_code, detail.is_empty()) {
                (Some(code), false) => format!("{detail}（退出码 {code}）{hint}"),
                (Some(code), true) => format!("更新命令退出码 {code}{hint}"),
                (None, false) => format!("更新进程被信号中断：{detail}{hint}"),
                (None, true) => "更新进程被信号中断".to_string(),
            }
        },
        output,
        exit_code,
        version_before,
        version_after,
    })
}

/// 后台静默更新 omp：阻塞命令放到线程池，IPC 立即返回，不弹终端也不阻塞 UI。
/// `target_version` 为前端检查时验证过二进制对齐的版本号，空/非法时退回渠道默认。
#[tauri::command]
pub async fn update_omp(channel: String, target_version: Option<String>) -> Result<OmpUpdateResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_update(&channel, target_version.as_deref()))
        .await
        .unwrap_or_else(|err| Err(format!("更新任务异常：{err}")))
}

/* ---------- 一键安装 / 修复（未装引导与「装了起不来」修复共用） ---------- */

/// 安装/修复链的等待上限：官方脚本最重会下载独立 omp.exe（约 190MB），bun 官方
/// 升级脚本另下约 100MB；UPDATE_TIMEOUT 的 300 秒会把慢网络误判成超时并树杀。
/// 与 COMMIT_TIMEOUT 同量级：宁可多等，也不把正常下载杀在半路。
const INSTALL_TIMEOUT: Duration = Duration::from_secs(1200);

/// 模式 → 固定命令链。与 update_argv 同理：前端只传模式标识，命令行在 Rust 侧
/// 白名单映射，WebView 拿不到任意命令执行能力。
/// - install：跑 omp.sh 官方脚本。无 bun 的机器自动落独立 omp.exe（零前置依赖，
///   不需要 Node）；已有达标 bun 时走 bun 安装。
/// - repair：定位到 omp 但起不来（典型：npm 渠道 + 系统 bun 低于 omp 的 engines
///   要求）。omp 官方脚本对旧 bun 只抛错不升级，所以先升 bun 再跑 omp 官方脚本。
///
/// bun 升级方式按 **omp 实际使用的那份 bun 的来源**分流，不是按 omp 的渠道猜：
/// npm 生成的 omp.cmd shim 是「同目录有 bun.exe 就用它，否则才查 PATH」
/// （实测 G:\npmRepo\omp.cmd），所以 npm 全局安装的 omp 用的往往就是 npm prefix
/// 下那份 bun。给它跑 bun.sh 官方脚本只会把新 bun 装进 ~/.bun/bin，而 PATH 上
/// 旧 bun 仍在前面 —— 官方脚本自己的 Assert-BunVersion 也会读旧 bun，报
/// 「Bun 1.3.14 or newer is required」，修复无效。
fn install_chain(mode: &str, bun_source: BunSource) -> Option<Vec<Vec<String>>> {
    let run_script = |url: &str| {
        vec![
            "powershell".to_string(),
            "-NoProfile".to_string(),
            "-ExecutionPolicy".to_string(),
            "Bypass".to_string(),
            "-Command".to_string(),
            format!("irm {url} | iex"),
        ]
    };
    let omp_official = run_script(OMP_INSTALL_SCRIPT_URL);
    // npm 全局安装的 bun：更新包本体（更新 prefix 下那份 bun.exe）
    let bun_via_npm = vec![
        "npm".to_string(),
        "install".to_string(),
        "-g".to_string(),
        "bun@latest".to_string(),
    ];
    // 独立安装的 bun（官方脚本 / ~/.bun/bin）：走 bun 官方升级脚本
    let bun_via_script = run_script(BUN_INSTALL_SCRIPT_URL);
    let bun_upgrade = match bun_source {
        // npm 全局安装的 bun：只能靠 npm 升（更新 npm prefix 下那份 bun.exe）。
        // 反过来不成立——独立安装的 bun 不在 npm prefix 里，npm 装到 prefix
        // 就打不中它了，所以 Standalone 走官方脚本。
        BunSource::NpmGlobal => bun_via_npm,
        BunSource::Standalone => bun_via_script,
        BunSource::Unknown => {
            // 说不清 bun 从哪来时先试官方脚本：它装到 ~/.bun/bin 并写 PATH，
            // 覆盖面最广；失败后界面会给出手动命令让用户自己选渠道。
            bun_via_script
        }
    };
    // 归一放在白名单入口：调用方传 "INSTALL" / " install " 也只能映射到固定链，
    // 而不会因为大小写不同落到 None（静默失败）或未来加分支时漏判
    match mode.trim().to_ascii_lowercase().as_str() {
        "install" => Some(vec![omp_official]),
        "repair" => Some(vec![bun_upgrade, omp_official]),
        _ => None,
    }
}

/// omp 实际使用的那份 bun 的来源，决定「一键修复」用哪种方式升 bun。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BunSource {
    /// npm 全局安装的 bun（prefix 下那份 bun.exe，如 G:\npmRepo\bun.exe）
    NpmGlobal,
    /// 官方脚本 / bun 全局安装的 bun（~/.bun/bin/bun.exe）
    Standalone,
    /// 判断不出来（第三方目录里的独立 bun 二进制等）
    Unknown,
}

/// 定位 omp 实际会用的那份 bun 及其来源。
///
/// 判定顺序与 npm shim 的解析顺序一致：omp.cmd 同目录的 bun.exe 优先
/// （shim 里的 `IF EXIST "%dp0%\bun.exe"`），没有才查 PATH。取错这份 bun，
/// 升级就打在无关的副本上——用户 PATH 上有多份 bun 时（实测 G:\npmRepo 与
/// ~/.nvmd/bin 各一份）这直接决定修复是否有效。
fn detect_bun_source(omp_path: &str) -> BunSource {
    // 1) omp 同目录的 bun.exe：npm/bun 全局 shim 实际会用的那份
    if let Some(dir) = Path::new(omp_path).parent() {
        if dir.join("bun.exe").is_file() {
            return classify_bun_dir(dir);
        }
    }
    // 2) PATH 上的 bun：按 where 的真实顺序取第一份可执行项（PATH 上有多份 bun 时，
    //    顺序即实际生效的那份——用「npm prefix 优先」近似会选错）
    for hit in where_hits("bun") {
        let path = Path::new(&hit);
        if !path.to_string_lossy().to_ascii_lowercase().ends_with(".exe") {
            continue;
        }
        if let Some(dir) = path.parent() {
            return classify_bun_dir(dir);
        }
    }
    BunSource::Unknown
}

/// 按 bun 所在目录判定它的来源。
///
/// 口径与「怎么升它才能升到这一份」严格对应：
/// - 同级有 **bun 自己的包目录** → npm 全局安装的 bun（npm prefix 下那份，
///   `npm install -g bun@latest` 才升得到它）。判定看的是 bun 的包目录，不是
///   omp 的：两者同在 npm prefix 下，但 bun 装不装与 omp 在不在没关系。
/// - 目录是 ~/.bun → 官方脚本 / bun 全局装的那份，官方脚本升得动；
/// - 其余目录（第三方目录里的独立 bun 二进制，如 ~/.nvmd/bin）→ 来源不明，
///   不能假定 npm 或官方脚本能升到它（升了也是升到别处），归 Unknown 走覆盖面
///   最广的官方脚本，并在界面上给出手动命令让用户自己选渠道。
fn classify_bun_dir(dir: &Path) -> BunSource {
    if dir.join(BUN_PACKAGE_DIR).join("package.json").is_file() {
        return BunSource::NpmGlobal;
    }
    let lower = dir.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    if lower.contains("/.bun/") {
        return BunSource::Standalone;
    }
    BunSource::Unknown
}

/// 从 `reg query … /v Path` 的输出里取 PATH 值。值本身可含空格，不能按空白
/// 切分，只能锚定类型标记（REG_SZ / REG_EXPAND_SZ）取其后整段。
fn parse_reg_path_line(line: &str) -> Option<String> {
    let pos = line.find("REG_EXPAND_SZ").or_else(|| line.find("REG_SZ"))?;
    line[pos..]
        .split_once(char::is_whitespace)
        .map(|(_, value)| value.trim().to_string())
}

/// 展开 `%VAR%`（REG_EXPAND_SZ 里的未展开引用）；未知的变量保留原样。
fn expand_percent_vars(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        result.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) => {
                let name = &after[..end];
                match std::env::var(name) {
                    Ok(value) => result.push_str(&value),
                    // 未知名按原样保留，宁可路径里多一段也不吞用户内容
                    Err(_) => result.push_str(&rest[start..start + end + 2]),
                }
                rest = &after[end + 1..];
            }
            None => {
                result.push_str(&rest[start..]);
                return result;
            }
        }
    }
    result.push_str(rest);
    result
}

#[cfg(target_os = "windows")]
fn registry_query_path(key: &str) -> Option<String> {
    let output = Command::new("reg")
        .args(["query", key, "/v", "Path"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = crate::omp_bin::decode_child_output(&output.stdout);
    text.lines()
        .map(str::trim_start)
        .filter(|line| line.starts_with("Path"))
        .find_map(parse_reg_path_line)
        .filter(|value| !value.is_empty())
}

/// 安装脚本把新目录写进注册表 PATH，而 GUI 进程的 PATH 还是启动时的快照——
/// 不刷新的话装完立刻复检仍找不到 omp，只能提示重启。
///
/// 只更新「子进程 PATH 覆盖」，不改进程自身环境：Rust 的 `set_var` 在多线程下
/// 与其它线程读环境变量存在竞态（edition 2024 起直接标为不安全），而本进程是
/// Tauri 的多线程宿主；逐子进程注入与仓内既有的代理注入同一套路。
///
/// 读取失败返回 Err，调用方据此降级为「重启应用生效」，不阻塞安装结果本身。
#[cfg(target_os = "windows")]
fn refresh_path_from_registry() -> Result<(), String> {
    let machine = registry_query_path(r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
        .ok_or("读取系统 PATH 失败")?;
    let user = registry_query_path(r"HKCU\Environment").ok_or("读取用户 PATH 失败")?;
    // Machine 在前 User 在后，与 Windows 登录时的组合顺序一致
    let merged = format!("{};{}", expand_percent_vars(&machine), expand_percent_vars(&user));
    crate::omp_bin::set_path_override(Some(merged));
    Ok(())
}

/// 安装命令的重试策略：失败后再试一次，中间等一小会儿。
///
/// 网络抖动是这类安装的主要失败原因（官方脚本要拉约 190MB 原生二进制包，
/// 一次断流就前功尽弃）——2026-10-28 实测：同样的命令在应用里连挂两次、
/// 在终端里却是成功的。原地重试一次的成功率明显高于让用户再点一次安装。
const INSTALL_MAX_ATTEMPTS: u32 = 2;
const INSTALL_RETRY_DELAY: Duration = Duration::from_secs(5);

/// 执行一条安装命令，失败时按 `attempts` 重试（重试之间等 `delay`）。
///
/// 抽成闭包形式是为了能单测重试次数，不必真跑一条会失败的安装命令。
fn run_with_retry<F>(mut step: F, attempts: u32, delay: Duration) -> Result<(Option<i32>, String), String>
where
    F: FnMut() -> Result<(Option<i32>, String), String>,
{
    let mut attempt = 0;
    loop {
        attempt += 1;
        let (code, output) = step()?;
        if code == Some(0) || attempt >= attempts {
            return Ok((code, output));
        }
        log::warn!("安装命令第 {attempt} 次失败（退出码 {code:?}），{} 秒后重试", delay.as_secs());
        if !delay.is_zero() {
            std::thread::sleep(delay);
        }
    }
}

fn run_install(mode: &str) -> Result<OmpInstallResult, String> {
    let mode = mode.trim().to_ascii_lowercase();
    if !cfg!(target_os = "windows") {
        return Err("一键安装目前仅支持 Windows；其他平台请按 omp.sh 文档手动安装".to_string());
    }
    // repair 必须知道 omp 实际用的那份 bun 从哪来：升级打在错的副本上等于没修
    let omp_path = locate_omp().unwrap_or_default();
    let bun_source = detect_bun_source(&omp_path);
    log::info!("omp {mode} 开始：bun 来源={bun_source:?} omp={omp_path}");
    let chain = install_chain(&mode, bun_source)
        .ok_or_else(|| format!("未支持的安装模式：{mode}"))?;
    log::info!(
        "omp {mode} 命令：{}",
        chain.iter().map(|argv| argv.join(" ")).collect::<Vec<_>>().join(" && ")
    );
    let (version_before, _, _) = probe_version_with_timeout(HEALTH_PROBE_TIMEOUT);

    let mut combined = String::new();
    let mut exit_code: Option<i32> = None;
    for argv in &chain {
        // 第一步是升 bun（repair 链），其余是装 omp；标签只进报错文案
        let is_bun_step = argv.iter().any(|arg| arg.contains("bun.sh") || arg.contains("bun@latest"));
        let label = if is_bun_step { "升级 bun" } else { "安装 omp" };
        let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
        let (code, output) = run_with_retry(
            || run_quiet(&argv_ref, INSTALL_TIMEOUT, None, label),
            INSTALL_MAX_ATTEMPTS,
            INSTALL_RETRY_DELAY,
        )?;
        exit_code = code;
        if !combined.is_empty() {
            combined.push_str("\n…\n");
        }
        combined.push_str(&output);
        // 链式命令在失败点中断：repair 的第二步依赖第一步（bun 没升上去，omp 脚本必败）
        if code != Some(0) {
            break;
        }
    }

    let path_refreshed = refresh_path_from_registry().is_ok();
    let (version_after, raw_after, probe_failure) = probe_health();

    // 结论分三层，别混成一句「失败」：
    // 1) 安装脚本自己失败 → 报脚本的错误行 + 退出码（错误行不是首行，见 pick_error_line）
    // 2) 脚本成功但仍认不出 omp → 报「装完了但没找到」，并说明 PATH 没刷新的那一层
    // 3) 脚本成功且 omp 可用 → 成功
    let script_ok = exit_code == Some(0);
    let ok = script_ok && !version_after.is_empty();
    let exit_text = exit_code.map(|code| code.to_string()).unwrap_or_default();
    let error = if !script_ok {
        let detail = pick_error_line(&combined);
        if detail.is_empty() {
            format!("安装命令失败（退出码 {exit_text}）")
        } else {
            format!("{detail}（退出码 {exit_text}）")
        }
    } else if version_after.is_empty() {
        // 脚本「成功」了却认不出 omp：这里只取真正的错误行，别把脚本末尾的
        // 客套话（Run 'omp' to get started!）当成失败原因
        let detail = last_error_line(&combined);
        let mut text = if detail.is_empty() {
            "安装命令已完成，但仍未找到可用的 omp".to_string()
        } else {
            format!("安装命令已完成，但仍未找到可用的 omp：{detail}")
        };
        if !path_refreshed {
            text.push_str("；未能自动刷新系统 PATH，请重启应用后再检测");
        } else {
            let detail = health_failure_detail(&raw_after, &probe_failure);
            if !detail.is_empty() {
                text.push_str(&format!("：{detail}"));
            }
        }
        text
    } else {
        String::new()
    };

    if ok {
        log::info!("omp {mode} 完成：{version_before} → {version_after}");
    } else {
        log::warn!("omp {mode} 失败：exit={exit_code:?} {error}");
        // 完整输出也进日志：界面上只有一行摘要，排障时真正有用的是脚本自己的原文
        // （2026-10-28：界面只显示「Installing via bun...（退出码 1）」，日志里也没有原文）
        log::info!("omp {mode} 输出：{}", truncate_output(&combined));
    }

    Ok(OmpInstallResult {
        ok,
        mode: mode.clone(),
        command: chain
            .iter()
            .map(|argv| argv.join(" "))
            .collect::<Vec<_>>()
            .join(" && "),
        error,
        output: combined,
        exit_code,
        version_before,
        version_after,
    })
}

/// 一键安装 / 修复的结果。与 OmpUpdateResult 分开：这里的 `mode` 是
/// install / repair（动作），不是安装渠道（script / npm / bun …），
/// 两者混用会让前端拿渠道白名单去解释一个动作标识。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpInstallResult {
    pub ok: bool,
    /// install（未安装）/ repair（已装但无法启动）
    pub mode: String,
    /// 实际执行的命令（展示 / 排障）
    pub command: String,
    /// 合并后的 stdout + stderr（已截断）
    pub output: String,
    pub exit_code: Option<i32>,
    pub version_before: String,
    pub version_after: String,
    pub error: String,
}

/// 一键安装 / 修复 omp：阻塞命令放线程池（与 update_omp 同款），前端只传
/// install / repair 模式标识，命令由白名单映射。
#[tauri::command]
pub async fn install_omp(mode: String) -> Result<OmpInstallResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_install(&mode))
        .await
        .unwrap_or_else(|err| Err(format!("安装任务异常：{err}")))
}

/* ---------- omp gc：存储垃圾回收（复用 run_quiet 的等待 / 树杀 / 截断） ---------- */

/// 扫描/回收的超时预算：gc 会扫全部会话目录并（apply 时）压缩冷会话，
/// 大机器上分钟级不罕见。超时即树杀，界面按失败处理（不会留下半跑的子进程）。
const GC_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpGcResult {
    pub ok: bool,
    /// 是否真的执行了清理（false = 仅预览，未改动任何文件）
    pub applied: bool,
    /// `omp gc` 的原始输出（前端展示，人可读）
    pub output: String,
    /// 退出码；Some(0) 才是成功。None 表示进程被杀/未正常退出。
    pub exit_code: Option<i32>,
    pub error: String,
}

/// 构造 `omp gc` 的 argv。
/// - `apply=false`：**只预览**，不传 `--apply`（omp 默认 dry-run），零破坏。
/// - `apply=true`：显式加 `--apply`；由用户在对话框里二次确认后才可能走到这里。
/// - flags 由前端按固定枚举白名单给出，不接受任意字符串拼接。
fn gc_argv(apply: bool, flags: &[String]) -> Result<Vec<String>, String> {
    // 白名单逐条照 omp gc --help 抄（2026-10-19 实测 v18.12.2），且只放行**布尔开关**。
    // 带取值的那些（--agent-dir=… / --cold-archive-after-days=… 等）一律不开前端通道：
    // 路径类拼进命令行就是注入面，保留策略类则与本应用自己的留存概念打架，
    // 两个策略源分庭抗礼更糟。不给比给错好。
    const ALLOWED: [&str; 5] = ["--blobs", "--archive", "--wal", "--stale", "--compress"];
    let mut argv = vec!["omp".to_string(), "gc".to_string()];
    for flag in flags {
        let trimmed = flag.trim();
        // 只认精确命中：带 `=` 的形态（哪怕名字在白名单里）也拒，省得将来有人
        // 往白名单里加一个取值开关时忘了改这里。
        if !ALLOWED.contains(&trimmed) {
            return Err(format!("不支持的清理项：{flag}"));
        }
        argv.push(trimmed.to_string());
    }
    if apply {
        argv.push("--apply".to_string());
    }
    Ok(argv)
}

fn run_gc(apply: bool, flags: &[String]) -> Result<OmpGcResult, String> {
    let argv = gc_argv(apply, flags)?;
    log::info!("omp gc 开始：apply={apply} flags={}", argv[2..].join(" "));
    let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
    // gc 走 omp 全局 agent 目录（~/.omp/agent），不需要仓库 cwd
    let (exit_code, output) = run_quiet(&argv_ref, GC_TIMEOUT, None, "存储回收")?;
    let ok = exit_code == Some(0);
    if ok {
        log::info!("omp gc 完成：apply={apply}（{} 字节输出）", output.len());
    } else {
        log::warn!("omp gc 失败：apply={apply} exit={exit_code:?}");
    }
    // 先算 error 再移 output：光给「退出码 1」无法定位，优先回 omp 自己吐的那行。
    // 用 probe_detail 而不是 pick_error_line：Bun 的栈输出首行是**源码**（实测
    // `omp gc --wal --stale` 撞到 gc.lock 时报的是 `58103 | SELECT 1`），
    // probe_detail 锚定行首的 `error:` 才捞得到真正的
    // `error: GC already running: …`。
    let error = if ok {
        String::new()
    } else if exit_code.is_none() {
        "清理进程超时或被终止，已终止其进程树".to_string()
    } else {
        let summary = probe_detail(&output);
        if summary.is_empty() {
            format!("清理失败（退出码 {}）", exit_code.unwrap_or(-1))
        } else {
            summary
        }
    };
    Ok(OmpGcResult {
        ok,
        applied: apply && ok,
        output,
        exit_code,
        error,
    })
}

/// 预览清理范围（`omp gc` 不带 `--apply`，omp 默认 dry-run）。
#[tauri::command]
pub async fn omp_gc_preview(flags: Vec<String>) -> Result<OmpGcResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_gc(false, &flags))
        .await
        .unwrap_or_else(|err| Err(format!("清理预览任务异常：{err}")))
}

/// 真正执行清理（`omp gc --apply`，不可逆：会归档/压缩/回收）。
#[tauri::command]
pub async fn omp_gc_apply(flags: Vec<String>) -> Result<OmpGcResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_gc(true, &flags))
        .await
        .unwrap_or_else(|err| Err(format!("清理任务异常：{err}")))
}

/* ---------- omp commit：让引擎生成提交信息（只预览，绝不自动提交） ---------- */

/// 生成提交信息的等待上限。
///
/// 实测（v18.12.2，28 文件 / +2414−44 的发布批次变更）跑了 **589 秒**——它要分
/// 批次读每个文件、再让模型起草。沿用 UPDATE_TIMEOUT 的 300 秒会把**正常的大改动**
/// 判成超时并树杀掉，用户只看到一句「超时」而实际命令还在正常工作。
/// 给到 20 分钟：大变更超时的概率远低于误杀的代价。
const COMMIT_TIMEOUT: Duration = Duration::from_secs(1200);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpCommitMessage {
    pub ok: bool,
    /// omp 原样输出。**人读文本**，不是 JSON——`omp commit` 没有 `--json`，
    /// 所以前端只能整段展示/填入文本框，不做结构化解析。
    pub output: String,
    pub exit_code: Option<i32>,
    pub error: String,
}

/// 构造 `omp commit` 的 argv。
///
/// `--dry-run` 是**唯一**安全路径：omp commit 默认会改 CHANGELOG 并真的提交，
/// GUI 侧只负责把文案填进输入框，提交与否由用户在 Git 面板里点。
fn commit_argv(model: Option<&str>) -> Vec<String> {
    // 第一个元素是**程序名**（`run_quiet` 直接拿 argv[0] 当 exe）：
    // 与 `gc_argv` / `update_argv` 一致，必须是 `omp`。漏掉它时 Windows 上会
    // 执行 `cmd /C commit --dry-run`（要么报「不是内部或外部命令」，要么跑起
    // PATH 上恰好同名的别的程序）。
    let mut argv: Vec<String> = vec!["omp".into(), "commit".into(), "--dry-run".into()];
    // 模型名会拼进命令行（Windows 上还要过 cmd /C）：只放行纯 id 形态
    // （字母数字 / - . : _ /），非法值宁可不传也不能给注入面。
    // 同 run_update 对 target_version 的处理思路。
    if let Some(model) = model.map(str::trim).filter(|value| !value.is_empty()) {
        if model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | ':' | '_' | '/'))
        {
            argv.push("--model".into());
            argv.push(model.to_string());
        } else {
            log::warn!("忽略非法的 omp commit 模型名：{model:?}");
        }
    }
    // 刻意**不开** `--context`：自由文本要经 cmd /C 的二次解析（`&` `|` `"` 都是
    // 注入面），与其写一个覆盖不全的转义器，不如不给这个参数——diff 本身就是
    // 最完整的上下文。shortcut: 无附加上下文入口，需要时由用户在提交框里手写。
    argv
}

fn run_commit_generate(cwd: Option<String>, model: Option<String>) -> Result<OmpCommitMessage, String> {
    let argv = commit_argv(model.as_deref());
    let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
    log::info!("omp commit --dry-run 开始：cwd={:?} args={}", cwd, argv.join(" "));
    let (exit_code, output) = run_quiet(&argv_ref, COMMIT_TIMEOUT, cwd.as_deref(), "生成提交信息")?;
    let ok = exit_code == Some(0);
    if ok {
        log::info!("omp commit --dry-run 完成（{} 字节）", output.len());
    } else {
        log::warn!("omp commit --dry-run 失败：exit={exit_code:?}");
    }
    Ok(OmpCommitMessage {
        ok,
        exit_code,
        error: if ok {
            String::new()
        } else if exit_code.is_none() {
            "生成提交信息超时或被终止，已终止其进程树".to_string()
        } else {
            let detail = probe_detail(&output);
            if detail.is_empty() {
                format!("生成提交信息失败（退出码 {}）", exit_code.unwrap_or(-1))
            } else {
                detail
            }
        },
        output,
    })
}

#[tauri::command]
pub async fn omp_commit_generate(
    cwd: Option<String>,
    model: Option<String>,
) -> Result<OmpCommitMessage, String> {
    tauri::async_runtime::spawn_blocking(move || run_commit_generate(cwd, model))
        .await
        .unwrap_or_else(|err| Err(format!("生成提交信息任务异常：{err}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 建一个「npm 全局 prefix」：<dir>/omp 是 shim，包在 <dir>/node_modules 下。
    /// prefix 用一个不含 npm/node_modules 字样的名字，复现本机 G:\npmRepo 的形态。
    fn make_npm_prefix(dir: &std::path::Path) {
        let pkg = dir.join(OMP_PACKAGE_DIR);
        std::fs::create_dir_all(&pkg).expect("create package dir");
        std::fs::write(pkg.join("package.json"), "{}").expect("write package.json");
        std::fs::write(dir.join("omp"), "#!/bin/sh\n").expect("write shim");
    }

    #[test]
    fn 安装命令失败会重试一次() {
        // 网络抖动是这类安装的主要失败原因：同一命令原地重试比让用户再点一次靠谱
        let mut calls = 0;
        let (code, _output) = run_with_retry(
            || {
                calls += 1;
                Ok((Some(1), "boom".to_string()))
            },
            INSTALL_MAX_ATTEMPTS,
            Duration::ZERO,
        )
        .expect("重试后仍应返回结果");
        assert_eq!(calls, 2, "失败应重试到 INSTALL_MAX_ATTEMPTS 次");
        assert_eq!(code, Some(1));
    }

    #[test]
    fn 安装命令成功不重试() {
        let mut calls = 0;
        let (code, _output) = run_with_retry(
            || {
                calls += 1;
                Ok((Some(0), "ok".to_string()))
            },
            INSTALL_MAX_ATTEMPTS,
            Duration::ZERO,
        )
        .expect("成功");
        assert_eq!(code, Some(0));
        assert_eq!(calls, 1, "成功不应重试");
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn bun_全局目录里的_omp_能被认出() {
        // 官方脚本用 bun 安装时，omp 落在 ~/.bun/bin；该目录常常不在 PATH 上
        let Some(dir) = crate::omp_bin::bun_global_bin_dir() else {
            return;
        };
        // 这台机器没有这个布局就跳过
        if !std::path::Path::new(&dir).join("omp.exe").is_file() {
            return;
        }
        let hit = crate::omp_bin::omp_exe_in_dir(std::path::Path::new(&dir))
            .expect("bun 全局目录里的 omp 应能被认出");
        assert!(hit.ends_with("omp.exe"), "命中的应是 omp.exe：{hit}");
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn 检测能认出_不在_path_上的_omp() {
        // 2026-10-28 的真实故障：omp 装在 ~/.bun/bin（不在 PATH 上），
        // 桌面端只认 `where omp` 时永远判「未安装」。
        // 这台机器没装 omp 时跳过。
        if crate::omp_bin::ensure_omp_visible().is_none() {
            return;
        }
        let status = check_omp_install_impl();
        assert!(status.installed, "应检出 omp：{}", status.error);
        assert!(!status.version.is_empty(), "应解析出版本号");
    }

    #[test]
    fn 失败原因取末尾错误行而不是首行进度文案() {
        // 官方安装脚本的输出形态：首行是进度文案，末尾才是真正的失败原因。
        // 只取首行时界面只能给出「Installing via bun...（退出码 1）」这种没法排障的话。
        let output = "Installing via bun...\nbun add v1.3.14\nerror: Failed to install @oh-my-pi/pi-coding-agent via bun\n";
        assert_eq!(
            pick_error_line(output),
            "error: Failed to install @oh-my-pi/pi-coding-agent via bun"
        );

        // 多个错误行时取最后一个（末尾的 throw 更接近根因）
        let multi = "error: 第一次失败\nwarn: 提示\nerror: 最后一次失败";
        assert_eq!(pick_error_line(multi), "error: 最后一次失败");

        // 没有错误标记时退到最后一个非空行
        assert_eq!(pick_error_line("第一行\n最后一行\n"), "最后一行");

        // 中文失败标记同样认
        assert_eq!(pick_error_line("安装失败：网络超时"), "安装失败：网络超时");

        // 空输出不给出内容（调用方回落到退出码描述）
        assert_eq!(pick_error_line("   \n\n"), "");

        // 「装完了但没找到」这条分支只取真正的错误行：
        // 脚本成功输出的末尾客套话不能当成失败原因
        assert_eq!(
            last_error_line("Installing via bun...\n[OK] Installed omp via bun\nRun 'omp' to get started!"),
            ""
        );
        assert_eq!(
            last_error_line("Installing via bun...\nerror: something broke\nRun 'omp' to get started!"),
            "error: something broke"
        );
    }

    #[test]
    fn 安装链白名单只认固定模式与命令() {
        let install = install_chain("install", BunSource::Unknown).expect("install 模式有链");
        assert_eq!(install.len(), 1);
        assert_eq!(install[0][0], "powershell");
        assert_eq!(install[0].last().map(String::as_str), Some("irm https://omp.sh/install.ps1 | iex"));

        // 未知模式一律 None：WebView 传什么都映射不出命令，无注入面
        assert!(install_chain("rm -rf /", BunSource::Unknown).is_none());
        assert!(install_chain("", BunSource::Unknown).is_none());
        assert!(install_chain("install; whoami", BunSource::Unknown).is_none());
    }

    #[test]
    fn 修复链的_bun_升级按_bun_来源分流() {
        // npm 全局安装的 bun：必须更新 npm 包本体（更新 prefix 下那份 bun.exe）。
        // 给它跑 bun.sh 官方脚本只会装到 ~/.bun/bin，PATH 上旧 bun 仍在前面，
        // omp 官方脚本的 Assert-BunVersion 读到的还是旧版本 → 修复无效。
        let npm_chain = install_chain("repair", BunSource::NpmGlobal).expect("repair 模式有链");
        assert_eq!(npm_chain.len(), 2);
        assert_eq!(npm_chain[0], vec!["npm", "install", "-g", "bun@latest"]);
        assert_eq!(npm_chain[1].last().map(String::as_str), Some("irm https://omp.sh/install.ps1 | iex"));

        // 独立安装的 bun（官方脚本 / ~/.bun/bin）：走 bun 官方升级脚本
        let standalone = install_chain("repair", BunSource::Standalone).expect("repair 模式有链");
        assert_eq!(standalone[0].last().map(String::as_str), Some("irm https://bun.sh/install.ps1 | iex"));

        // 说不清来源时先试官方脚本（覆盖面最广）
        let unknown = install_chain("repair", BunSource::Unknown).expect("repair 模式有链");
        assert_eq!(unknown[0].last().map(String::as_str), Some("irm https://bun.sh/install.ps1 | iex"));
    }

    #[test]
    fn bun_来源_按_omp_同目录优先判定() {
        // 复现本机形态：npm prefix 下有 omp.cmd 与 bun.exe，bun 是 npm 全局装的
        let dir = std::env::temp_dir().join("omp_env_test_bun_source");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create prefix");
        make_npm_prefix(&dir);
        std::fs::write(dir.join("bun.exe"), b"stub").expect("write bun.exe");
        // npm 全局安装的 bun：prefix 下有 bun 自己的包目录（bun.cmd shim 转发到
        // node_modules/bun/bin/bun.exe）
        std::fs::create_dir_all(dir.join(BUN_PACKAGE_DIR)).expect("create bun package dir");
        std::fs::write(dir.join(BUN_PACKAGE_DIR).join("package.json"), "{}").expect("write bun package.json");

        assert_eq!(detect_bun_source(&dir.join("omp.cmd").to_string_lossy()), BunSource::NpmGlobal);

        // 同目录有 bun.exe 但同级没有 bun 的包目录、也不在 ~/.bun 下 → 来源不明
        let bun_dir = std::env::temp_dir().join("omp_env_test_bun_only");
        let _ = std::fs::remove_dir_all(&bun_dir);
        std::fs::create_dir_all(&bun_dir).expect("create bun dir");
        std::fs::write(bun_dir.join("bun.exe"), b"stub").expect("write bun.exe");
        assert_eq!(detect_bun_source(&bun_dir.join("omp.cmd").to_string_lossy()), BunSource::Unknown);

        let _ = std::fs::remove_file(dir.join("bun.exe"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&bun_dir);
    }

    #[test]
    fn bun_来源_判定看_bun_自己的包目录_而非_omp_的() {
        // npm prefix 下装了 bun 但没装 omp：bun 仍是 npm 全局安装的
        // （`npm install -g bun@latest` 升得到它），不能因为缺 omp 的包目录
        // 就判成来源不明——那会让修复去打错的副本。
        let dir = std::env::temp_dir().join("omp_env_test_bun_only_pkg");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(BUN_PACKAGE_DIR)).expect("create bun package dir");
        std::fs::write(dir.join(BUN_PACKAGE_DIR).join("package.json"), "{}").expect("write package.json");
        assert_eq!(classify_bun_dir(&dir), BunSource::NpmGlobal);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn where_命中里_优先取可执行项() {
        // npm 生成的 POSIX 壳（无扩展名）在 where 输出里排第一，但它在 Windows 上
        // 双击不了，展示给用户会让他对着一个打不开的路径排障
        let hits = vec![
            "G:\\npmRepo\\omp".to_string(),
            "G:\\npmRepo\\omp.cmd".to_string(),
            "C:\\Users\\x\\.nvmd\\bin\\omp.exe".to_string(),
        ];
        assert_eq!(pick_executable_hit(&hits), Some("G:\\npmRepo\\omp.cmd".to_string()));

        // 只有 .exe 时取 .exe
        let exe_only = vec!["C:\\Users\\x\\.nvmd\\bin\\omp.exe".to_string()];
        assert_eq!(pick_executable_hit(&exe_only), Some("C:\\Users\\x\\.nvmd\\bin\\omp.exe".to_string()));

        // 全是壳时回落到首行，总比没有强
        let shells = vec!["G:\\npmRepo\\omp".to_string()];
        assert_eq!(pick_executable_hit(&shells), Some("G:\\npmRepo\\omp".to_string()));

        assert_eq!(pick_executable_hit(&[]), None);
    }

    #[test]
    fn 安装模式_大小写与空白归一() {
        // 前端传 "INSTALL" / " install " 都应映射到同一白名单链
        assert_eq!(
            install_chain("INSTALL", BunSource::NpmGlobal),
            install_chain("install", BunSource::NpmGlobal)
        );
        assert!(install_chain(" install ", BunSource::NpmGlobal).is_some());
    }

    #[test]
    fn reg_path_解析_值可含空格() {
        // reg query 的值列本身可能带空格，只能锚定类型标记取其后整段
        assert_eq!(
            parse_reg_path_line("    Path    REG_EXPAND_SZ    C:\\Program Files\\x;%FOO%\\bin"),
            Some("C:\\Program Files\\x;%FOO%\\bin".to_string())
        );
        assert_eq!(
            parse_reg_path_line("    Path    REG_SZ    C:\\bin"),
            Some("C:\\bin".to_string())
        );
        assert_eq!(
            parse_reg_path_line("    ConsoleFont    REG_SZ    SimSun"),
            // 纯函数只锚类型标记取值；key 是否为 Path 由调用方过滤（registry_query_path）
            Some("SimSun".to_string())
        );
        // 没有 REG_ 类型标记的行解析不出值（如空行或截断输出）
        assert_eq!(parse_reg_path_line("    Path"), None);
    }

    #[test]
    fn 百分号变量_展开已知_保留未知() {
        std::env::set_var("OMP_TEST_VAR", "C:\\somewhere");
        assert_eq!(expand_percent_vars("%OMP_TEST_VAR%\\bin"), "C:\\somewhere\\bin");
        // 未知名保留原样；孤立 % 也不吞内容
        assert_eq!(expand_percent_vars("%NO_SUCH_VAR_XYZ%\\x"), "%NO_SUCH_VAR_XYZ%\\x");
        assert_eq!(expand_percent_vars("100% 剩余"), "100% 剩余");
    }

    #[test]
    fn 自定义前缀的_npm_全局安装识别为_npm() {
        let dir = std::env::temp_dir().join("omp_env_test_npm_prefix");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create prefix");
        make_npm_prefix(&dir);

        let shim = dir.join("omp");
        assert_eq!(infer_channel(&shim.to_string_lossy()), "npm");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 同级没有包目录时按路径规则回落() {
        // 纯路径字符串判定，不碰文件系统
        assert_eq!(infer_channel(""), "unknown");
        assert_eq!(infer_channel("/home/user/.bun/bin/omp"), "bun");
        assert_eq!(infer_channel("/opt/homebrew/bin/omp"), "brew");
        assert_eq!(infer_channel("/nix/store/abc/omp"), "nix");
        assert_eq!(infer_channel("/usr/local/bin/omp"), "script");
        // 前缀里没有 node_modules、磁盘上也没有对应包目录：不能凭空判成 npm。
        // 用一个保证不存在的目录，否则本机若恰好装在该路径下会命中（推断本就读盘）。
        assert_eq!(infer_channel("/nonexistent-omp-prefix-xyz/omp"), "unknown");
    }

    #[test]
    fn npm_渠道映射到_npm_install() {
        let argv = update_argv("npm", None).expect("npm channel supported");
        assert_eq!(argv, vec!["npm", "install", "-g", "@oh-my-pi/pi-coding-agent@latest"]);
    }

    #[test]
    fn 带目标版本时钉版本安装() {
        let argv = update_argv("npm", Some("18.4.6")).expect("npm channel supported");
        assert_eq!(argv, vec!["npm", "install", "-g", "@oh-my-pi/pi-coding-agent@18.4.6"]);
        // bun 的 update 不支持钉版本，有目标版本时切到 add
        let argv = update_argv("bun", Some("18.4.6")).expect("bun channel supported");
        assert_eq!(argv, vec!["bun", "add", "-g", "@oh-my-pi/pi-coding-agent@18.4.6"]);
        let argv = update_argv("bun", None).expect("bun channel supported");
        assert_eq!(argv, vec!["bun", "update", "-g", "@oh-my-pi/pi-coding-agent"]);
    }

    #[test]
    fn npm_回滚命令钉住更新前版本() {
        let argv = rollback_argv("npm", "18.4.6").expect("npm rollback supported");
        assert_eq!(
            argv,
            vec!["npm", "install", "-g", "@oh-my-pi/pi-coding-agent@18.4.6"]
        );
    }

    #[test]
    fn 回滚命令拒绝空版本_非法字符_与不可钉版本的渠道() {
        // 版本号会被拼进命令行，数字与点之外一律拒绝
        assert!(rollback_argv("npm", "").is_none());
        assert!(rollback_argv("npm", "18.4.6;calc").is_none());
        assert!(rollback_argv("npm", "18a4b6").is_none());
        // bun 的 update 不支持 pin、omp update 只会再拉 latest，都无从回滚
        assert!(rollback_argv("bun", "18.4.6").is_none());
        assert!(rollback_argv("script", "18.4.6").is_none());
        assert!(rollback_argv("unknown", "18.4.6").is_none());
    }

    #[test]
    fn 健康检查摘要优先取_error_行() {
        // Bun 崩溃输出的首行是源码行号，`error:` 行才是可读的原因
        let raw = "965 | \t`Supported platforms...`\n970 | throw new Error(\nerror: Failed to load pi_natives native addon.";
        assert!(probe_detail(raw).starts_with("error: Failed to load pi_natives"));
        // 没有 error 行时退回首条非空行
        assert_eq!(probe_detail("plain output"), "plain output");
        assert_eq!(probe_detail(""), "");
    }

    #[test]
    fn 健康检查失败原因永不为空() {
        // omp 自己吐了可读错误 → 用它
        assert!(health_failure_detail("error: boom", "omp --version 超过 30 秒未返回").starts_with("error: boom"));
        // 无输出但探测层知道原因（超时/启动失败）→ 用探测原因，不能留空
        assert_eq!(
            health_failure_detail("", "omp --version 超过 30 秒未返回"),
            "omp --version 超过 30 秒未返回"
        );
        // 两层都空 → 兜底说明，绝不返回空串（空串会让界面显示「无法启动（）」）
        assert!(!health_failure_detail("", "").is_empty());
    }

    #[test]
    fn 无输出时不断言无法启动() {
        // 有可读错误 → 敢说「无法启动」
        assert_eq!(health_failure_label("error: Failed to load pi_natives"), "更新后 omp 无法启动");
        // 一个字都没输出（典型是探测超时）→ 只报健康检查未通过，别过度断言
        assert_eq!(health_failure_label(""), "更新后 omp 健康检查未通过");
    }

    #[test]
    fn 健康探测预算宽于安装检查() {
        // 冷启动要落位约 190MB 原生二进制；沿用 10 秒会把「慢」判成「坏」并误触发回滚
        assert!(HEALTH_PROBE_TIMEOUT > VERSION_TIMEOUT);
        assert!(HEALTH_PROBE_TIMEOUT >= Duration::from_secs(30));
    }

    /* ---------- omp gc 的 argv 白名单 ---------- */

    #[test]
    fn gc_预览不带_apply() {
        let argv = gc_argv(false, &[]).expect("预览");
        // omp 的 gc 默认就是 dry-run：不传 --apply 就不会改动任何文件
        assert_eq!(argv, vec!["omp".to_string(), "gc".to_string()]);
        assert!(!argv.iter().any(|item| item == "--apply"));
    }

    #[test]
    fn gc_执行才带_apply_且放行白名单开关() {
        let flags = vec!["--blobs".to_string(), "--stale".to_string()];
        let argv = gc_argv(true, &flags).expect("执行");
        assert!(argv.iter().any(|item| item == "--apply"));
        assert!(argv.iter().any(|item| item == "--blobs"));
        assert!(argv.iter().any(|item| item == "--stale"));
        // --apply 必须在 flags 之后追加：用户显式选择在前，最终动作在后
        assert_eq!(argv.last().map(String::as_str), Some("--apply"));
    }

    #[test]
    fn gc_拒绝白名单外的开关与一切取值形态() {
        // 防命令注入的边界：前端只能挑固定枚举的布尔开关，任何别的一律拒
        for bad in ["--exec", "-rf", "&& del", "--apply"] {
            assert!(gc_argv(false, &[bad.to_string()]).is_err(), "不该放行 {bad}");
        }
        // omp gc 确实有这些取值开关，但**故意不开前端通道**：路径类是注入面，
        // 留存策略类与本应用自己的留存概念冲突（两个策略源打架）。
        // 即便名字在白名单里，带 `=` 的形态也拒 —— 防止将来有人加了取值开关却忘了改这里。
        for bad in ["--agent-dir=C:\\x", "--retain-newest-global=10", "--compress-after-days=7"] {
            assert!(gc_argv(false, &[bad.to_string()]).is_err(), "不该放行 {bad}");
        }
    }

    #[test]
    fn gc_白名单只含帮助里真实存在的布尔开关() {
        // 与 `omp gc --help`（v18.12.2 实测）对齐：五个布尔开关 + 我们自己追加的 --apply
        let argv = gc_argv(true, &["--blobs".into(), "--archive".into(), "--wal".into(), "--stale".into(), "--compress".into()]).expect("全选");
        assert_eq!(argv, vec!["omp", "gc", "--blobs", "--archive", "--wal", "--stale", "--compress", "--apply"]);
    }

    /* ---------- omp commit 的 argv ---------- */

    #[test]
    fn commit_恒带_dry_run_且不带_push() {
        let argv = commit_argv(None);
        // --dry-run 是硬约束：不带它 omp 会改 CHANGELOG 并真的提交
        assert_eq!(argv, vec!["omp".to_string(), "commit".to_string(), "--dry-run".to_string()]);
        // 更不能带 --push：GUI 侧只填文本框，推送由用户在面板里点
        assert!(!argv.iter().any(|item| item == "--push"));
        assert!(!argv.iter().any(|item| item == "--no-changelog" || item == "--legacy"));
    }

    #[test]
    fn commit_放行合法模型名_拒绝注入形态() {
        assert_eq!(
            commit_argv(Some("zhipu-coding-plan/glm-5.3-flash:high")),
            vec!["omp", "commit", "--dry-run", "--model", "zhipu-coding-plan/glm-5.3-flash:high"]
        );
        // cmd /C 的注入面：一个模型名里带 & | " 空格就足以在 Windows 上拼出第二条命令。
        // 非法值不报错而是**静默丢弃**（退回 omp 全局默认模型），GUI 才不会因
        // 一个非法模型名整条功能不可用。
        for bad in ["a & calc", "a | calc", "a\"b", "a b", "a;b", "a`b", "a%PATH%b"] {
            assert_eq!(commit_argv(Some(bad)), vec!["omp", "commit", "--dry-run"], "不该放行 {bad}");
        }
        // 空/纯空白等价于不传
        assert_eq!(commit_argv(Some("  ")), vec!["omp", "commit", "--dry-run"]);
    }

    /// 回归：`run_quiet` 的 argv[0] 是**程序名**，不能整体加引号。
    ///
    /// 曾经的 bug：整个 argv 都交给 `push_cmd_arg`，生成 `cmd /C "where" "cmd"`。
    /// cmd 对首个引号段做特殊处理，把 `"where" "cmd"` 连成一个不存在的可执行名，
    /// 退出码 1 报「不是内部或外部命令」——Windows 上 omp 更新 / 存储回收 /
    /// 生成提交信息三个入口全部恒定失败。
    ///
    /// 用 `where` 做被测程序：它在 System32 里必然存在，且「找不到目标」时
    /// 退出码是 0，能干净地区分「命令根本没被启动」（1）与「启动了但没命中」。
    #[cfg(target_os = "windows")]
    #[test]
    fn run_quiet_keeps_program_name_unquoted() {
        let (code, _) = run_quiet(&["where", "cmd.exe"], Duration::from_secs(20), None, "测试")
            .expect("where 应能启动");
        assert_eq!(
            code,
            Some(0),
            "程序名被整体加引号时 cmd 找不到该命令（退出码 1）"
        );
    }
}
