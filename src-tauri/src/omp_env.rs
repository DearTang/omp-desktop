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

/// 定位 omp 可执行文件：Windows 用 `where`，类 Unix 用 `which`（缺失时回落 `command -v`）。
#[cfg(target_os = "windows")]
fn locate_omp() -> Option<String> {
    let mut cmd = Command::new("cmd");
    cmd.arg("/C").arg("where").arg("omp");
    hide_window(&mut cmd);
    let out = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|line| line.trim().to_string())
        .find(|line| !line.is_empty())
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
    }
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

    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if raw.is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let reason = if stderr.is_empty() {
            format!("omp --version 退出码 {:?}", output.status.code())
        } else {
            stderr
        };
        return not_installed(path, arch, npm_registry, reason);
    }

    let version = extract_version(&raw);
    let unparsable = version.is_empty();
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

fn truncate_output(text: String) -> String {
    if text.chars().count() <= UPDATE_OUTPUT_LIMIT {
        return text;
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
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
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

    Ok((status.code(), truncate_output(text.trim().to_string())))
}

/// 取输出的首个非空行作为摘要（命令报错通常第一行就是原因，如
/// `error: Unknown option '--self'`）；仅剩退出码时也能给出一点可读信息。
fn summarize_output(output: &str) -> String {
    let line = output
        .lines()
        .map(|item| item.trim())
        .find(|item| !item.is_empty())
        .unwrap_or("");
    let trimmed: String = line.chars().take(200).collect();
    trimmed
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
            // 优先把命令自己的首行错误回给界面（「退出码 1」本身无法定位问题），
            // 拿不到输出时退回退出码描述
            let detail = summarize_output(&output);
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
    // 用 probe_detail 而不是 summarize_output：Bun 的栈输出首行是**源码**（实测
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
