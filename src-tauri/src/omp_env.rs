//! omp 安装状态检查与静默更新：定位可执行文件、解析版本号、推断安装渠道、后台执行更新。
//!
//! 前端据此分流两种引导：未安装 → 给出对应平台的安装命令；已安装 → 比对最新版提示更新，
//! 更新由本模块在后台静默执行（前端只传渠道，命令由白名单映射，不接受任意字符串）。
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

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
    /// 「这份 omp 由谁托管更新」：空 = 桌面端自己的渠道（script / bun / npm…）。
    /// 非空是第三方管理器的名字（典型：Tern 把它装的 omp.exe 写进 PATH 首位，
    /// 并让 `omp update` 只回一句「由 Tern 更新」就退出 0）。此时桌面端的更新
    /// 命令对它一律无效，只能提示用户去那个管理器里升。
    pub managed_by: String,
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
        cmd.arg("/C")
            .arg("npm")
            .arg("config")
            .arg("get")
            .arg("registry");
        // npm 与 omp 同在 nvm / bun 全局目录，GUI 会话 PATH 上没有：与 where_hits
        // 同一处理，否则探测静默回落官方源，镜像同步滞后会让「检查认为可装」的
        // 版本在安装侧解析不到配套原生二进制（optional 依赖 404 被静默跳过）。
        crate::omp_bin::apply_omp_path(&mut cmd);
        cmd
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut cmd = Command::new("npm");
        cmd.args(["config", "get", "registry"]);
        // 同上：注入 locate_omp 兜底并进来的 PATH 覆盖，别让探测回落官方源
        crate::omp_bin::apply_path_override(&mut cmd);
        cmd
    };
    hide_window(&mut cmd);
    let child = match cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return NPM_OFFICIAL_REGISTRY.to_string(),
    };
    match wait_with_timeout(child) {
        Ok(output) => {
            let value = String::from_utf8_lossy(&output.stdout)
                .trim()
                .trim_end_matches('/')
                .to_string();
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

/// `where <program>` 的类 Unix 对应：按 PATH 顺序列出可执行命中。
///
/// 类 Unix 没有 PATHEXT：命中即目录下的同名可执行文件。`npm` / `bun` 在 PATH 上
/// 即视为「可用」（能不能真跑由命令自身退出码兜底，与 Windows 侧口径一致）。
/// 读**生效 PATH**（安装后注入的覆盖优先）而不是进程环境：locate_omp 的兜底
/// 命中会把 omp 所在目录并进覆盖，bun 多半在同目录，查询要能看到它。
/// 不需要 apply_omp_path：Linux 侧没有注册表 PATH 覆盖，安装脚本改的是
/// shell 启动文件，GUI 进程的 PATH 直接继承登录会话。
#[cfg(not(target_os = "windows"))]
fn where_hits(program: &str) -> Vec<String> {
    let Some(path) = crate::omp_bin::effective_path() else {
        return Vec::new();
    };
    std::env::split_paths(&path)
        .filter(|directory| !directory.as_os_str().is_empty())
        .filter_map(|directory| {
            let candidate = directory.join(program);
            is_executable_file(&candidate).then(|| candidate.to_string_lossy().to_string())
        })
        .collect()
}

/// 类 Unix 可执行判定：常规文件且带任一执行位。
#[cfg(not(target_os = "windows"))]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt as _;

    path.metadata()
        .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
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
        .or_else(|| {
            hits.iter()
                .find(|path| path.to_ascii_lowercase().ends_with(".exe"))
        })
        .or_else(|| {
            hits.iter()
                .find(|path| !path.to_ascii_lowercase().ends_with(".bat"))
        })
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
    // 1) 生效 PATH（含此前兜底注入的覆盖）上的可执行命中
    if let Some(hit) = where_hits("omp").into_iter().next() {
        return Some(hit);
    }
    // 2) 外部 which / command -v（进程环境 PATH，与上面基本重合，留作双保险）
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
    let out = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let hit = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !hit.is_empty() {
        return Some(hit);
    }
    // 3) 已知安装目录兜底扫描（与 Windows 侧 ensure_omp_visible 的
    //    fallback_omp_dirs 对应）。GUI 会话不加载 shell 启动文件，nvm / bun
    //    全局安装的 omp 不在会话 PATH 上——「装好了却判未安装」就是这么来的。
    //    命中后把所在目录并进 PATH 覆盖：spawn_omp 按名字起进程，看不到这个
    //    目录照样 ENOENT（omp 的 cli.js shebang 还要同目录的 bun）。
    for dir in fallback_omp_dirs_unix() {
        let candidate = dir.join("omp");
        if is_executable_file(&candidate) {
            extend_path_override_unix(&dir);
            log::info!("omp 不在 PATH 上，已把 {} 并入应用内 PATH", dir.display());
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

/// 类 Unix 上 omp 的已知安装目录（PATH 查询落空后的兜底扫描顺序）。
///
/// - nvm 全局（`npm i -g`）：`~/.nvm/versions/node/<ver>/bin`，多版本时装在哪
///   个都算，取高版本优先
/// - bun 全局：`~/.bun/bin`
/// - npm 自定义 prefix：`~/.npm-global/bin`；用户级 prefix：`~/.local/bin`
/// - 系统级：`/usr/local/bin`
#[cfg(not(target_os = "windows"))]
fn fallback_omp_dirs_unix() -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return vec![PathBuf::from("/usr/local/bin")];
    };
    let nvm_root = std::env::var_os("NVM_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".nvm"));
    fallback_omp_dirs_unix_with(&home, &nvm_root)
}

/// 纯函数版：home / nvm_root 显式传入，不动进程环境，便于单测。
#[cfg(not(target_os = "windows"))]
fn fallback_omp_dirs_unix_with(home: &Path, nvm_root: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(nvm_root.join("versions").join("node")) {
        let mut versions: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path().join("bin"))
            .filter(|dir| dir.is_dir())
            .collect();
        // 目录名形如 v24.18.0：按点分数字段比大小。直接字符串比会把 v9
        // 排到 v24 后面，多版本共存时优先扫到旧的那份。
        versions.sort_by(|a, b| nvm_version_key(b).cmp(&nvm_version_key(a)));
        dirs.extend(versions);
    }
    dirs.push(home.join(".bun").join("bin"));
    dirs.push(home.join(".npm-global").join("bin"));
    dirs.push(home.join(".local").join("bin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs
}

/// nvm 版本目录名的可比较键：`v24.18.0` → `[24, 18, 0]`。
#[cfg(not(target_os = "windows"))]
fn nvm_version_key(dir: &Path) -> Vec<u64> {
    dir.parent()
        .and_then(|version_dir| version_dir.file_name())
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
        .trim_start_matches('v')
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect()
}

/// 「包在、但 bin 入口不在」的损坏检测（纯函数版）：返回损坏现场的包目录。
///
/// `omp update` 换包中途被打断的典型残局——2026-11-01 实测：包内容已是新版、
/// bin 符号链接缺失（或只剩 `.omp-XXXX` 原子替换临时链），所有 spawn 报 ENOENT。
/// 此时「重装」能修，与「从没装过」是两回事：报错文案必须分开，否则用户按
/// 「未安装」引导重来一遍，装的还是坏的。
///
/// bin 目录 → 包目录的两种布局都认：
/// - npm prefix / nvm：`<dir>/../lib/node_modules/<pkg>`
/// - bun 全局：`<home>/.bun/install/global/node_modules/<pkg>`
#[cfg(not(target_os = "windows"))]
fn omp_install_corruption_in(bin_dirs: &[PathBuf], home: Option<&Path>) -> Option<PathBuf> {
    // bin 入口在任何候选目录里都找不到，才谈得上「损坏」（在 = 没坏）
    if bin_dirs
        .iter()
        .any(|dir| is_executable_file(&dir.join("omp")))
    {
        return None;
    }
    let mut package_dirs: Vec<PathBuf> = bin_dirs
        .iter()
        .filter_map(|dir| dir.parent())
        .map(|parent| parent.join("lib").join(OMP_PACKAGE_DIR))
        .collect();
    if let Some(home) = home {
        package_dirs.push(
            home.join(".bun")
                .join("install")
                .join("global")
                .join("node_modules")
                .join(OMP_PACKAGE_DIR),
        );
    }
    package_dirs
        .into_iter()
        .find(|package| package.join("package.json").is_file())
}

/// 安装损坏的人话描述（含修复命令）；没损坏返回 None。只实现非 Windows。
#[cfg(not(target_os = "windows"))]
fn omp_install_corruption() -> Option<String> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let package = omp_install_corruption_in(&fallback_omp_dirs_unix(), home.as_deref())?;
    Some(format!(
        "omp 安装损坏：包目录 {} 在，但找不到 omp 可执行文件（更新中断的典型残局）。修复：npm i -g @oh-my-pi/pi-coding-agent@latest",
        package.display()
    ))
}

/// spawn ENOENT 时的附加诊断文本（没有可补充的返回空串）。
///
/// 六个 spawn omp 的点（会话 / 插件 / 模型 / 配置 / 探测 / 会话进程）统一拼它，
/// 把「没装」和「装坏了」区分开——后者的修复动作是重装，不是装。
pub fn spawn_enoent_hint(err: &std::io::Error) -> String {
    if err.kind() != std::io::ErrorKind::NotFound {
        return String::new();
    }
    #[cfg(not(target_os = "windows"))]
    {
        omp_install_corruption()
            .map(|detail| format!("（{detail}）"))
            .unwrap_or_default()
    }
    #[cfg(target_os = "windows")]
    {
        let _ = err;
        String::new()
    }
}

/// 把 omp 所在目录并进 PATH 覆盖（没有覆盖则基于生效 PATH 新建）。
///
/// 与 Windows 侧 extend_path_override 同思路：不改进程自身环境（Rust 的
/// set_var 在多线程下有竞态），只让后续子进程带上——spawn_omp 每次都会
/// apply_path_override。
#[cfg(not(target_os = "windows"))]
fn extend_path_override_unix(dir: &Path) {
    let base = crate::omp_bin::effective_path().unwrap_or_default();
    let mut parts: Vec<PathBuf> = std::env::split_paths(&base).collect();
    if !parts.iter().any(|part| part == dir) {
        parts.push(dir.to_path_buf());
    }
    match std::env::join_paths(parts) {
        Ok(joined) => {
            crate::omp_bin::set_path_override(Some(joined.to_string_lossy().into_owned()))
        }
        Err(_) => log::warn!("PATH 覆盖拼接失败（含非 UTF-8 路径段），omp 所在目录未注入"),
    }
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
    if lower.contains("/programs/omp/")
        || lower.contains("/usr/local/bin/omp")
        || lower.contains("/.local/bin/omp")
    {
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

/// 「第三方管理器托管了这份 omp 的更新」的识别（纯函数）。
///
/// 背景：Tern（终端）会把自己下载的 omp.exe 装到 `%LOCALAPPDATA%\Tern\omp\bin`
/// 并写进用户 PATH 首位，同时让 omp 内置的自更新对这份安装只回一句
/// 「…is installed and kept up to date by Tern; update it from Tern.」就**退出 0**。
/// 桌面端据此判「更新成功」、版本却纹丝不动，用户只看到一句「请重试」，
/// 而界面上根本没有渠道可切——重试多少次都一样。
///
/// 识别的是 omp 的输出句式而不是路径：路径规则（`infer_channel`）回答的是
/// 「这份是谁装的」，这里要回答的是「这份归谁更新」，两者可以不一致
/// （Tern 装的 omp 在 bun 全局目录里也是 bun 渠道，但更新仍归 Tern）。
///
/// 句式会随第三方产品改动而失效：失其时退化成「更新命令退出码 0 但版本没动」
/// 的既有提示（`omp.updateNoVersionChange`），不比现在差。匹配保守——
/// 只认「is installed and kept up to date by X; update it from X」这一种完整句式，
/// 不做模糊推断，避免把 omp 自己的正常输出误判成托管。
pub fn omp_managed_by(output: &str) -> String {
    // 取首个非空行：这句提示可能跟在 `Current version: …` 之后
    let line = output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    // 例：C:\...\omp.exe is installed and kept up to date by Tern; update it from Tern.
    let marker = "is installed and kept up to date by ";
    let Some(rest) = line.split_once(marker).map(|(_, rest)| rest) else {
        return String::new();
    };
    // 管理器名到分号为止；分号后是 "update it from <manager>."
    let (manager, tail) = match rest.split_once(';') {
        Some((manager, tail)) => (manager, tail),
        None => return String::new(),
    };
    let manager = manager.trim();
    if manager.is_empty() {
        return String::new();
    }
    // 尾巴必须是 "update it from <同一个管理器>"：两句对不上说明句式已变，
    // 宁可不识别，也不把一个未知来源的输出标成托管。尾巴末尾可能带句点
    // （原文是 `… update it from Tern.`），先剥掉再比对。
    let tail = tail.trim().trim_end_matches('.');
    if !tail.starts_with("update it from") || !tail.ends_with(manager) {
        return String::new();
    }
    manager.to_string()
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
            return Ok(std::process::Output {
                status,
                stdout,
                stderr,
            });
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

fn not_installed(
    path: String,
    arch: &str,
    npm_registry: String,
    error: String,
) -> OmpInstallStatus {
    // bun 来源要在 path 被 move 之前算：它要读 omp 同目录下那份 bun.exe
    let bun_source = bun_source_key(&bun_source_of(&path));
    // 装坏了（更新中断残局）要和「从没装过」分开说：修复动作是重装不是装
    #[cfg(not(target_os = "windows"))]
    let error = match omp_install_corruption() {
        Some(detail) => format!("{error}；{detail}"),
        None => error,
    };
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
        managed_by: String::new(),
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

/// 「只给状态上报用的 bun 来源（找不到 bun 时按 unknown）。」
fn bun_source_of(omp_path: &str) -> BunSource {
    detect_bun_exe(omp_path)
        .map(|(_, source)| source)
        .unwrap_or(BunSource::Unknown)
}

/// 跑一次 `omp update --check`，把它的输出交回给 `omp_managed_by` 判托管。
///
/// 为什么不看路径：`infer_channel` 回答「这份是谁装的」，托管问的是「这份归谁
/// 更新」——Tern 装的 omp 放在 bun 全局目录里仍是 bun 渠道，但更新归 Tern。
/// 只有 omp 自己知道它这份归不归自更新管，所以直接问它。
///
/// `--check` 是**只读**的（实测 Tern 托管下输出一句提示、退出码 0，不改任何东西），
/// 失败时返回空串 = 「不托管」，不影响检测主流程。
fn probe_managed_by() -> String {
    match spawn_omp(&["update", "--check"], None)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => match wait_with_timeout(child) {
            Ok(output) => {
                let stdout = crate::omp_bin::decode_child_output(&output.stdout);
                let stderr = crate::omp_bin::decode_child_output(&output.stderr);
                // 这句提示在 stdout 与 stderr 都见过（Tern 走 stderr），两路都看
                format!("{stdout}\n{stderr}")
            }
            Err(_) => String::new(),
        },
        Err(_) => String::new(),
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

    let raw = crate::omp_bin::decode_child_output(&output.stdout)
        .trim()
        .to_string();
    if raw.is_empty() {
        let stderr = crate::omp_bin::decode_child_output(&output.stderr)
            .trim()
            .to_string();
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
    let bun_source = bun_source_key(&bun_source_of(&path));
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
        managed_by: if unparsable {
            String::new()
        } else {
            omp_managed_by(&probe_managed_by())
        },
    }
}

/// 当前这份 omp 是否由第三方管理器托管更新（`probe_managed_by` + 判定）。
fn managed_omp_of_current_install() -> Option<String> {
    let manager = omp_managed_by(&probe_managed_by());
    (!manager.is_empty()).then_some(manager)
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

/// 环境快照（一行，给启动日志用）：omp 版本 / 渠道 / 可执行路径 / 直启判定。
///
/// 2026-10-29 事故复盘补的采集：当时「用户机器为什么走 `cmd /C` 回落而不是直启」
/// 花了整轮排查——PATH 上有没有 bun、omp 什么布局、版本多少，启动日志里一条都
/// 没有，只能靠退出形态反推。启动时打一条，导出包的 about.txt 放同一份事实
/// （见 `log_export` 的 omp 环境段）。
pub async fn environment_report() -> String {
    let status = check_omp_install().await;
    #[cfg(windows)]
    let launch = crate::omp_bin::direct_launch_diagnosis();
    #[cfg(not(windows))]
    let launch = "非 Windows：直接执行 omp".to_string();
    let mut report = format!(
        "omp {}｜渠道={}｜可执行={}｜{}",
        if status.version.is_empty() {
            format!("未知（{}）", status.error)
        } else {
            status.version.clone()
        },
        status.channel,
        if status.path.is_empty() {
            "不在 PATH"
        } else {
            status.path.as_str()
        },
        launch,
    );
    if !status.installed {
        report.push_str("｜未安装/不可用");
    }
    if !status.runtime_error.is_empty() {
        report.push_str(&format!("｜运行时报错：{}", status.runtime_error));
    }
    if !status.managed_by.is_empty() {
        // 托管安装：渠道名会骗人（Tern 装在 bun 全局目录仍是 bun 渠道），
        // 排障时第一眼要看见「这份不归桌面端管」
        report.push_str(&format!("｜更新由 {} 托管", status.managed_by));
    }
    report
}

/// 同步探测 omp 版本（给日志导出的 about.txt 用；启动日志走异步的
/// `environment_report`，不阻塞 UI）。失败也返回可读原因——「探测失败」
/// 本身是排查线索，空串只会让读包的人以为没这项。
pub fn version_probe_sync() -> String {
    let child = match spawn_omp(&["--version"], None)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return format!("探测失败：{error}"),
    };
    match wait_with_timeout(child) {
        Ok(output) => {
            let stdout = crate::omp_bin::decode_child_output(&output.stdout);
            let stderr = crate::omp_bin::decode_child_output(&output.stderr);
            let text = if stdout.trim().is_empty() {
                stderr.trim()
            } else {
                stdout.trim()
            };
            let first = text.lines().next().unwrap_or("<空>");
            format!("{first}（退出码 {:?}）", output.status.code())
        }
        Err(error) => format!("探测失败：{error}"),
    }
}

/// 退出遥测等路径复用最近一次版本探测结果，避免每次同步 `omp --version` 阻塞。
const VERSION_PROBE_CACHE_TTL: Duration = Duration::from_secs(60);

fn probe_with_cache(
    cache: &std::sync::Mutex<Option<(String, Instant)>>,
    now: Instant,
    probe: impl FnOnce() -> String,
) -> String {
    // 探测全程持锁（单飞）：多个会话同时退出时只 spawn 一次 `omp --version`，
    // 其余线程等缓存写回后直接复用。
    let Ok(mut guard) = cache.lock() else {
        return probe();
    };
    if let Some((value, at)) = guard.as_ref() {
        if now.saturating_duration_since(*at) < VERSION_PROBE_CACHE_TTL {
            return value.clone();
        }
    }
    let probed = probe();
    *guard = Some((probed.clone(), now));
    probed
}

static VERSION_PROBE_CACHE: std::sync::LazyLock<std::sync::Mutex<Option<(String, Instant)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

/// 带 60 秒缓存的版本探测（成功与失败都缓存，避免退出路径反复超时等待）。
pub fn version_probe_cached() -> String {
    probe_with_cache(&VERSION_PROBE_CACHE, Instant::now(), version_probe_sync)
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
        "nix" => Some(vec![
            word("nix"),
            word("profile"),
            word("upgrade"),
            word("omp"),
        ]),
        "mise" => Some(vec![
            word("mise"),
            word("use"),
            word("-g"),
            word("github:can1357/oh-my-pi@latest"),
        ]),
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
        Err(err) => {
            return (
                String::new(),
                String::new(),
                format!("启动 omp 失败：{err}{}", spawn_enoent_hint(&err)),
            )
        }
    };
    match wait_with_timeout_for(child, timeout) {
        Ok(output) => {
            let stdout = crate::omp_bin::decode_child_output(&output.stdout)
                .trim()
                .to_string();
            let stderr = crate::omp_bin::decode_child_output(&output.stderr)
                .trim()
                .to_string();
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
        .or_else(|| {
            lines
                .iter()
                .find(|line| line.to_ascii_lowercase().contains("error:"))
        })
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
    let (retry_version, retry_raw, retry_failure) =
        probe_version_with_timeout(HEALTH_PROBE_TIMEOUT);
    if !retry_version.is_empty() {
        return (retry_version, retry_raw, String::new());
    }
    // 两次都没版本号：优先留信息量更大的一份（有输出的那次留给 probe_detail）
    if raw.is_empty() && !retry_raw.is_empty() {
        (retry_version, retry_raw, retry_failure)
    } else {
        (
            version,
            raw,
            if failure.is_empty() {
                retry_failure
            } else {
                failure
            },
        )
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
/// npm 可以装指定版本；bun 用 `bun add -g <pkg>@<version>` 钉。
/// 版本号会拼进命令行，除数字与点外的字符一律拒绝。
///
/// npm 系渠道（npm / unknown / script）再加一道「这份安装确实归 npm 管」的校验
/// （`npm root -g` 下能找到本包）：script 渠道的独立二进制安装不归 npm 管，硬装
/// 会在 npm prefix 里造出第二份 omp，PATH 命中哪份全看顺序——比不回滚更糟。
/// nvm 布局（包在 `<ver>/lib/node_modules`）同样过这道校验：2026-11-01 的实测
/// 事故里，被 script 渠道卡住无法回滚的正是这条路径。
fn rollback_argv(channel: &str, version: &str) -> Option<Vec<String>> {
    if version.is_empty() || !version.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    if channel == "bun" {
        return Some(vec![
            "bun".to_string(),
            "add".to_string(),
            "-g".to_string(),
            format!("@oh-my-pi/pi-coding-agent@{version}"),
        ]);
    }
    if matches!(channel, "npm" | "unknown" | "script") && omp_is_npm_managed() {
        return Some(vec![
            "npm".to_string(),
            "install".to_string(),
            "-g".to_string(),
            format!("@oh-my-pi/pi-coding-agent@{version}"),
        ]);
    }
    None
}

/// omp 这份安装是否归 npm 管：`npm root -g` 指向的目录下确实有本包。
///
/// 比路径字符串规则可靠（nvm / 自定义 prefix / 系统级布局都覆盖），也比解析
/// `npm ls -g` 的输出简单。npm 不在 PATH 上或起不来时按「不管」处理——回滚不了
/// 好过在错的地方装出第二份 omp。
fn omp_is_npm_managed() -> bool {
    let Ok((code, output)) = run_quiet(
        &["npm", "root", "-g"],
        Duration::from_secs(20),
        None,
        "探测 npm 全局目录",
    ) else {
        return false;
    };
    if code != Some(0) {
        return false;
    }
    // `npm root -g` 输出的就是 node_modules 目录本身，包路径不能再拼 node_modules
    // 前缀（拼了会变成 node_modules/node_modules/...，永远找不到）。
    // 输出可能混有 npm 的告警行：逐行试，任一行指向的目录里有本包就算。
    let package = OMP_PACKAGE_DIR.trim_start_matches("node_modules/");
    output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .any(|line| Path::new(line).join(package).join("package.json").is_file())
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
        // omp / npm / bun 都可能装在 PATH 外（bun 全局 ~/.bun/bin、npm 前缀）：
        // 与 where_hits 同一处理，把安装目录一并给到子进程，否则更新命令
        // （omp update / npm i -g …）在「装好了但不在 PATH 上」的机器上必然 ENOENT。
        crate::omp_bin::apply_omp_path(&mut cmd);
        // cwd 是用户工作区（提交信息生成等）：仓库里的 omp.cmd 不能抢在 PATH 前
        crate::omp_bin::guard_cmd_cwd_lookup(&mut cmd);
        cmd
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut cmd = Command::new(argv[0]);
        for arg in &argv[1..] {
            cmd.arg(arg);
        }
        // GUI 会话不加载 shell 启动文件，nvm / bun 全局安装的 omp 不在进程 PATH 上：
        // locate_omp 兜底命中时会把所在目录并进 PATH 覆盖（spawn_omp 每次都注入），
        // 这里漏注入就会「启动更新命令失败：没有那个文件或目录 (os error 2)」——
        // 检测走 spawn_omp 所以正常，唯独更新命令这条链没走覆盖。
        crate::omp_bin::apply_path_override(&mut cmd);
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
                    return Err(format!(
                        "{label}超时（超过 {} 秒），已终止",
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(120));
            }
            Err(err) => return Err(format!("等待{label}进程失败：{err}")),
        }
    };

    let mut text = stdout_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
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
    let channel = if channel.is_empty() {
        "unknown".to_string()
    } else {
        channel
    };

    if cfg!(target_os = "windows") && matches!(channel.as_str(), "brew" | "nix") {
        return Err(
            "Homebrew / Nix 渠道在 Windows 上不可用，请改选官方安装脚本 / Bun / npm".to_string(),
        );
    }

    // 前端传来的目标版本只在「纯数字 + 点」时采信：它会被拼进命令行，非法值宁可
    // 退回渠道默认（@latest / update），也不冒命令注入的风险（另有健康检查兜底）
    let mut pinned = target_version
        .map(str::trim)
        .filter(|version| !version.is_empty());
    if let Some(invalid) = pinned {
        if invalid.is_empty() || !invalid.chars().all(|c| c.is_ascii_digit() || c == '.') {
            log::warn!("忽略非法的 omp 更新目标版本：{invalid:?}");
            pinned = None;
        }
    }

    let argv =
        update_argv(&channel, pinned).ok_or_else(|| format!("未支持的安装渠道：{channel}"))?;
    log::info!("omp 更新开始：channel={channel} command={}", argv.join(" "));

    // 托管安装：更新归第三方管理器（Tern 之类），桌面端的更新命令对它永远无效
    // —— `omp update` 对这类安装只回一句「由 X 更新」就退出 0，跑完版本纹丝不动，
    // 用户反复点「更新」只看到「请重试」，而界面上没有渠道可切。
    // 直接拒绝，把「去 X 里升」说清楚，别空跑一次命令再让人重试。
    if let Some(manager) = managed_omp_of_current_install() {
        log::warn!("omp 由 {manager} 托管更新，跳过桌面端更新命令（channel={channel}）");
        return Ok(OmpUpdateResult {
            ok: false,
            channel,
            command: argv.join(" "),
            output: String::new(),
            exit_code: None,
            version_before: probe_version_with_timeout(HEALTH_PROBE_TIMEOUT).0,
            version_after: String::new(),
            error: format!(
                "这份 omp 由 {manager} 管理更新（{manager} 装的这份不受 omp update 与桌面端渠道命令影响）。请在 {manager} 里升级，或改用官方安装脚本装一份归桌面端管理的 omp"
            ),
        });
    }

    // 更新前把 bun 顶到 omp 要求的水平：更新命令都不动 bun，而 omp 新版的 engines
    // 会抬高 bun 下限（18.14.2 起 1.4.4）——不升就是「换包成功、omp 起不来」。
    // 失败不阻断：健康检查 + 回滚兜底（2026-11-01 实测事故的根因）。
    #[cfg(not(target_os = "windows"))]
    {
        let omp_path = locate_omp().unwrap_or_default();
        if let Err(err) = ensure_bun_minimum(&omp_path) {
            log::warn!("bun 预升级失败，继续更新：{err}");
        }
    }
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
                            rollback_note =
                                format!("{label}（{detail}），已自动回滚到 {version_before}");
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
                rollback_note = format!("{label}（{detail}），请手动重装 omp 或更换安装渠道");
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
pub async fn update_omp(
    channel: String,
    target_version: Option<String>,
) -> Result<OmpUpdateResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_update(&channel, target_version.as_deref())
    })
    .await
    .unwrap_or_else(|err| Err(format!("更新任务异常：{err}")))?;
    if result.ok {
        // 升级到 19.x 后立即补注册随包动态工作流插件，不必重启应用。
        let ensured = crate::managed_workflow_plugin::ensure_for_app().await;
        log::info!(
            "omp 更新后同步受管动态工作流插件：status={} version={} reason={}",
            ensured.status,
            ensured.version,
            ensured.reason
        );
    }
    Ok(result)
}

/* ---------- 一键安装 / 修复（未装引导与「装了起不来」修复共用） ---------- */

/// 安装/修复链的等待上限：omp 官方脚本最重会下载独立 omp.exe（约 190MB），
/// UPDATE_TIMEOUT 的 300 秒会把慢网络误判成超时并树杀。与 COMMIT_TIMEOUT 同量级：
/// 宁可多等，也不把正常下载杀在半路。
const INSTALL_TIMEOUT: Duration = Duration::from_secs(1200);

/// 升 bun 的等待上限。走 npm 渠道实测 10 秒装完，5 分钟足够吸收冷 DNS 与首次
/// 解析的抖动；再久就是真卡住，不该无限等。
const BUN_UPGRADE_TIMEOUT: Duration = Duration::from_secs(300);

/// 升 bun 用的包规格。**不走 bun.sh 官方脚本**：它从 GitHub releases 直连拉
/// 约 187MB 压缩包，2026-10-28 本机实测 22KB/s（≈2.4 小时），必然先撞
/// INSTALL_TIMEOUT 再被「失败重试一次」放大。同一份二进制走 npmmirror 实测
/// 19.7MB/s（55MB 用 2.8 秒），走 npm 官方源 429KB/s。
const BUN_NPM_SPEC: &str = "bun@latest";

/// 国内镜像。**显式传而不是靠用户 `.npmrc`**：2026-10-29 实测同一份 bun 包
/// npmmirror 19.7MB/s、npmjs 官方源 429KB/s（差 46 倍），`bun add bun@latest`
/// 走镜像 4 秒、走官方源 30 秒。没配 `.npmrc` 的机器（全新安装很常见）必须
/// 也能拿到这个速度，否则修复照样要等半分钟以上。
const NPM_MIRROR_REGISTRY: &str = "https://registry.npmmirror.com";

/// 给安装子进程注入代理环境变量的 PowerShell 前置段（没有代理时为空串）。
///
/// 安装链路里真正出网的是 `System32\curl.exe`（bun 引导）与 `bun install`
/// （官方脚本的 Install-ViaBun）——两者只读 `HTTP_PROXY`/`HTTPS_PROXY` 环境
/// 变量，不读系统代理栈。设置页配了代理就必须显式注入：企业网直连被墙时
/// 它们必挂，而 PowerShell 的 `Invoke-RestMethod` 走 .NET 代理栈却可能照常
/// 成功——「同一条命令在终端里能跑、在应用里必败」的错觉就来自这种双栈差异
/// （2026-10-29 本机实测：无代理 env 时 curl 连 npmmirror 21 秒超时，IRM 0.6 秒通）。
///
/// 没配代理时返回空串：子进程按继承自本进程的环境走，企业机器在 HKLM 预置的
/// `HTTP_PROXY` 那条路继续有效，不覆盖用户既有设置。
fn ps_proxy_env_prefix(proxy: Option<&str>) -> String {
    let Some(url) = proxy.map(str::trim).filter(|value| !value.is_empty()) else {
        return String::new();
    };
    // 单引号 PS 字符串：URL 里理论上可出现的单引号要翻倍转义
    let escaped = url.replace('\'', "''");
    format!(
        "$env:HTTP_PROXY='{escaped}';$env:HTTPS_PROXY='{escaped}';$env:NO_PROXY='localhost,127.0.0.1';"
    )
}

/* ---------- 安装前网络预检 ---------- */

/// 预检探测的三个目标，对应安装链路真正会连的服务：
/// - 镜像：bun 引导（curl 取 tarball）与官方脚本的 `bun install -g` 都走它；
/// - omp.sh：官方安装脚本本体，两条安装路径的共同入口；
/// - build.stencil.so：官方脚本 `-Binary` 兜底通道的 API 与下载源
///   （脚本内 `$BuildUrl`，bun 缺失时才会走到）。
const PREFLIGHT_MIRROR: &str = "https://registry.npmmirror.com/";
const PREFLIGHT_SCRIPT: &str = "https://omp.sh/";
const PREFLIGHT_BUILD: &str = "https://build.stencil.so/";

/// 单个探测的超时。被墙的网络表现为「连接挂着不回」，8 秒足够区分慢与不通；
/// 三个探测并行，总耗时上限约 8 秒，相对动辄几分钟的安装可忽略。
const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(8);

/// 预检结果：三个目标各自是否可达。
#[derive(Clone, Copy, Default, Debug)]
struct PreflightReport {
    mirror: bool,
    script: bool,
    build: bool,
}

impl PreflightReport {
    /// 判定「不必再试」。三条路全断才算，缺一条都可能有路径能走：
    /// - 拿不到官方脚本（omp.sh 不通）：两条路都无从谈起；
    /// - 镜像不通且本机已有 bun：脚本只会走 Install-ViaBun（镜像下载），
    ///   不会退独立二进制；升 bun 同样只走镜像——同样必败；
    /// - 镜像不通且没有 bun：还有独立二进制通道（build.stencil.so）。
    fn hopeless(&self, bun_present: bool) -> bool {
        !self.script || (!self.mirror && (bun_present || !self.build))
    }
}

/// 用与安装子进程完全一致的方式探测一个 URL：`System32\curl.exe` + 同样的环境。
///
/// 特意不用 reqwest：安装时出网靠 curl 与 bun（都只读环境变量），预检必须
/// 复现同一条路，否则「预检说通了、装的时候挂」比不预检更糟。有代理时显式
/// 注入（与真正执行时注入的一致），没有时不碰环境——子进程继承什么，探测
/// 就继承什么（企业机 HKLM 预置代理那条路因此同样被验证到）。
fn probe_install_endpoint(url: &str, proxy: Option<&str>) -> bool {
    let system_root =
        std::env::var_os("SystemRoot").unwrap_or_else(|| std::ffi::OsString::from(r"C:\Windows"));
    let curl = Path::new(&system_root).join("System32").join("curl.exe");
    let mut cmd = Command::new(&curl);
    cmd.arg("-s")
        .arg("-o")
        .arg("NUL")
        .arg("--max-time")
        .arg(PREFLIGHT_TIMEOUT.as_secs().to_string())
        .arg(url);
    if let Some(proxy) = proxy.map(str::trim).filter(|value| !value.is_empty()) {
        cmd.env("HTTP_PROXY", proxy)
            .env("HTTPS_PROXY", proxy)
            .env("NO_PROXY", "localhost,127.0.0.1");
    }
    hide_window(&mut cmd);
    cmd.status().map(|status| status.success()).unwrap_or(false)
}

/// 并行探测三个目标：黑墙时每个都要等满超时，串行会到 24 秒。
fn preflight_network(proxy: Option<&str>) -> PreflightReport {
    let proxy = proxy.map(str::trim).filter(|value| !value.is_empty());
    std::thread::scope(|scope| {
        let mirror = scope.spawn(|| probe_install_endpoint(PREFLIGHT_MIRROR, proxy));
        let script = scope.spawn(|| probe_install_endpoint(PREFLIGHT_SCRIPT, proxy));
        let build = scope.spawn(|| probe_install_endpoint(PREFLIGHT_BUILD, proxy));
        PreflightReport {
            mirror: mirror.join().unwrap_or(false),
            script: script.join().unwrap_or(false),
            build: build.join().unwrap_or(false),
        }
    })
}

/// 模式 → 固定命令链。与 update_argv 同理：前端只传模式标识，命令行在 Rust 侧
/// 白名单映射，WebView 拿不到任意命令执行能力。
///
/// install 与 repair 都只剩「跑 omp.sh 官方脚本」一步，但两者的**前置动作不同**：
/// - repair：先升 bun（`run_bun_upgrade`）。omp 官方脚本对旧 bun 只抛错不升级，
///   omp 起不来多半就是 bun 太旧。
/// - install：本机可能已有（但太旧的）bun —— 那正是「装了 omp 却起不来」的
///   常见起点，用户也可能直接点「一键安装」。官方脚本的 Test-BunInstalled 只看
///   `Get-Command bun` 能不能找到，找到就走 `bun install -g omp`，然后
///   Assert-BunVersion 抛「Bun 1.4.4 or newer is required」——不升 bun 就白跑。
///   所以 install 在有 bun 时也要先升；完全没有 bun 时先引导装一份（见
///   `bun_bootstrap_argv`）。
///
/// `path_prefix`：给脚本进程注入的 PATH 前置目录（bun 所在目录）。两个用途：
/// - 引导装出的 bun 在 `~/.bun/bin`，该目录此刻还不在 PATH 上，不注入的话
///   脚本的 `Get-Command bun` 找不到它，只能退回下 244MB 独立 omp.exe；
/// - 已有 bun 但只在 omp 同目录、不在 PATH 上时同理。
///
/// `registry_env`：给脚本进程注入 `BUN_CONFIG_REGISTRY`。脚本内部跑
/// `bun install -g omp` 读的是 bun 自己的 registry（默认官方源，实测 omp
/// 全量要 2 分钟档）；注入镜像后同一动作 34 秒。bun 认这个环境变量（已实测）。
///
/// `proxy`：设置页配了代理时注入 `HTTP_PROXY`/`HTTPS_PROXY`（curl 与 bun 只认
/// 这个，不认系统代理栈），没配则空——子进程按继承的环境走。
fn install_chain(
    mode: &str,
    path_prefix: Option<&str>,
    registry_env: bool,
    proxy: Option<&str>,
) -> Option<Vec<Vec<String>>> {
    let mut prelude = String::new();
    if let Some(dir) = path_prefix {
        // PS 单引号字符串里的单引号要写成两个；目录来自系统路径，正常不含，防呆
        let escaped = dir.replace('\'', "''");
        prelude.push_str(&format!("$env:PATH='{escaped};'+$env:PATH;"));
    }
    if registry_env {
        prelude.push_str(&format!(
            "$env:BUN_CONFIG_REGISTRY='{NPM_MIRROR_REGISTRY}';"
        ));
    }
    prelude.push_str(&ps_proxy_env_prefix(proxy));
    let omp_official = vec![
        "powershell".to_string(),
        "-NoProfile".to_string(),
        "-ExecutionPolicy".to_string(),
        "Bypass".to_string(),
        "-Command".to_string(),
        format!("{prelude}irm {OMP_INSTALL_SCRIPT_URL} | iex"),
    ];
    match mode.trim().to_ascii_lowercase().as_str() {
        "install" | "repair" => Some(vec![omp_official]),
        _ => None,
    }
}

/// bun 升级的两步计划：先把新 bun 下到暂存目录，再覆盖目标 bun.exe。
///
/// 不用 `bun.sh/install.ps1`：它从 GitHub releases 直连拉约 187MB（本机实测
/// 22KB/s，≈2.4 小时）。两条快通道都走国内镜像（实测 4 秒）：
/// - `npm install -g bun --registry <镜像> --prefix <staging>`（有 npm 时优先）
/// - `<bun.exe> add bun --registry <镜像>`（没有 npm 时的后备：bun 自己就能解析
///   npm 包，实测 4.1 秒且不需要 package.json）
///
/// 不让包管理器直写目标目录，是因为它们在 Windows 只产出 shim
/// （`bun` / `bun.cmd` / `bun.ps1`）与 `node_modules/bun/bin/bun.exe`，
/// **不覆盖目录根部那个裸 `bun.exe`**（本机实测：`G:\npmRepo` 根部的 bun.exe
/// 由更早的装法留下）。PATH 查找按 PATHEXT 走，裸 exe 仍会先命中，
/// 于是一路「升级成功、版本没变」——修复等于没做。
struct BunUpgradePlan {
    /// 暂存目录（独立临时目录，装完即删）
    staging: PathBuf,
    /// 所有可能被执行的 bun.exe（逐份覆盖）。为什么是复数：npm prefix 里可以
    /// **同时**存在根部的裸 `bun.exe` 与 `node_modules/bun/bin/bun.exe`，而
    /// PATH 解析按 PATHEXT 命中根部那份（实测：`Get-Command bun` 返回裸 exe）。
    /// 只覆盖其中一份就会漏掉真正生效的那份。
    targets: Vec<PathBuf>,
    /// 用哪个包管理器下载：npm 缺失时退回 bun 自身
    fetcher: BunFetcher,
}

/// 下新 bun 用哪个包管理器。
///
/// `Bun` 带**绝对路径**：omp 可能装在 `~/.bun/bin`（其 bun.exe 未必在 PATH 上，
/// 或不在首位），按名字 `bun` 起进程会命中另一份甚至找不到。
#[derive(Clone, PartialEq, Eq, Debug)]
enum BunFetcher {
    /// `npm install -g bun@latest --registry <镜像> --prefix <staging>`
    Npm,
    /// `<bun.exe> add bun@latest --registry <镜像>`（在 staging 目录里跑；
    /// bun 自身已在手，零前置依赖，实测 4 秒）
    Bun(PathBuf),
}

impl BunUpgradePlan {
    fn new(targets: Vec<PathBuf>, fetcher: BunFetcher) -> Self {
        Self {
            staging: std::env::temp_dir().join("omp-bun-upgrade"),
            targets,
            fetcher,
        }
    }

    /// 下载命令。`argv[0]` 由枚举固定（npm 或已定位到的 bun.exe），
    /// 不含用户输入，无注入面。
    ///
    /// 两条都显式带镜像源：实测镜像 19.7MB/s vs 官方 429KB/s（差 46 倍），
    /// 且没配 `.npmrc` 的机器很常见（全新安装）——靠用户配置就等于让一部分人
    /// 退回到慢几十倍的路。
    fn fetch_argv(&self) -> Vec<String> {
        let staging = self.staging.to_string_lossy().to_string();
        match &self.fetcher {
            BunFetcher::Npm => vec![
                "npm".to_string(),
                "install".to_string(),
                "-g".to_string(),
                BUN_NPM_SPEC.to_string(),
                "--registry".to_string(),
                NPM_MIRROR_REGISTRY.to_string(),
                "--prefix".to_string(),
                staging,
            ],
            BunFetcher::Bun(bun_exe) => vec![
                bun_exe.to_string_lossy().to_string(),
                "add".to_string(),
                BUN_NPM_SPEC.to_string(),
                "--registry".to_string(),
                NPM_MIRROR_REGISTRY.to_string(),
            ],
        }
    }

    /// bun 渠道要在 staging 里跑（`bun add` 装到当前目录），npm 渠道用 --prefix。
    fn fetch_cwd(&self) -> Option<String> {
        match self.fetcher {
            BunFetcher::Bun(_) => Some(self.staging.to_string_lossy().to_string()),
            BunFetcher::Npm => None,
        }
    }

    /// 展示文案：真实执行是「下载 + 逐份覆盖」两步，说明清楚免得看日志的人误解。
    fn display(&self) -> String {
        let prefix = match self.fetcher {
            // bun add 的工作目录不进 argv，文案里补出来才看得出装到哪
            BunFetcher::Bun(_) => format!("(在 {} 里) ", self.staging.display()),
            BunFetcher::Npm => String::new(),
        };
        let targets = self
            .targets
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join("、");
        format!("{prefix}{}  →  覆盖 {targets}", self.fetch_argv().join(" "))
    }
}

/// 挑下载方式：有 npm 就用 npm，没有就用**已经定位到的 bun**。
///
/// `bun_exe` 是 omp 实际会用的 bun（`detect_bun_exe` 的结果），repair 的前提
/// 就是它存在——所以「没有 npm」时不必去下载 bun，拿现成的这只就能解析 npm 包。
///
/// 两条路都只需能连上 npm registry，**都不依赖 GitHub**：没有 npm 时也绝不
/// 退回 bun.sh 官方脚本（那会重新引入 187MB 的 GitHub 直连慢通道）。
fn pick_fetcher(bun_exe: &Path) -> BunFetcher {
    if npm_available() {
        BunFetcher::Npm
    } else {
        BunFetcher::Bun(bun_exe.to_path_buf())
    }
}

/// `npm` 是否可用（`where npm` 命中即可，不实际执行）。
///
/// 只看能否找到：npm 存在但坏掉时由命令自身的退出码兜底，不必在这里预判。
#[cfg(target_os = "windows")]
fn npm_available() -> bool {
    where_hits("npm").iter().any(|hit| {
        hit.to_ascii_lowercase().ends_with(".cmd") || hit.to_ascii_lowercase().ends_with(".exe")
    })
}

#[cfg(not(target_os = "windows"))]
fn npm_available() -> bool {
    !where_hits("npm").is_empty()
}

/// omp 要求的 bun 下限：18.14.2 起 engines 要求 1.4.4（启动时 Assert-BunVersion
/// 直接抛错，换完包也起不来）。上游再抬高时同步改这里。
#[cfg(not(target_os = "windows"))]
const BUN_MINIMUM_VERSION: (u64, u64, u64) = (1, 4, 4);

/// bun 版本号解析：`bun --version` 输出形如 `1.4.4`（可能带 `+build` 后缀）。
/// 取不出按 None，调用方按「可能太旧」处理。
#[cfg(not(target_os = "windows"))]
fn parse_bun_version(text: &str) -> Option<(u64, u64, u64)> {
    let token = text.split_whitespace().next()?;
    let bare = token.split(['+', '-']).next()?;
    let mut parts = bare.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    Some((major, minor, patch))
}

/// 取 bun 版本：起一次 `bun --version`（绝对路径，不依赖 PATH）。起不来或输出
/// 解析不了都算 None——bun 装坏时（npm 12 拦了 postinstall）它的 --version
/// 直接报错，也必须走到升级分支。
#[cfg(not(target_os = "windows"))]
fn bun_version_of(bun_exe: &Path) -> Option<(u64, u64, u64)> {
    let argv = [bun_exe.to_string_lossy().to_string()];
    let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
    let (code, output) =
        run_quiet(&argv_ref, Duration::from_secs(15), None, "探测 bun 版本").ok()?;
    if code != Some(0) {
        return None;
    }
    parse_bun_version(&output)
}

/// 更新前把 bun 顶到 omp 要求的水平。
///
/// 所有渠道的更新命令（`omp update` / `npm i -g` / `bun add -g`）都不动 bun，而
/// omp 新版的 engines 会抬高 bun 下限——不升就是「换包成功、omp 起不来」，健康
/// 检查必败，script/unknown 渠道又回滚不了，用户被留在坏状态（2026-11-01 实测）。
/// 与 repair 路径同一思路：先升 bun 再更新。
///
/// 只实现非 Windows：Windows 的 bun 升级是「暂存下载 + 覆盖运行中的 exe」那套
/// （run_bun_upgrade），属于安装/修复流程，接进更新链路需要 Windows 实测，
/// 这里不做没验证过的改动。
///
/// 失败不阻断更新（调用方记日志继续）：健康检查 + 回滚是兜底。
#[cfg(not(target_os = "windows"))]
fn ensure_bun_minimum(omp_path: &str) -> Result<(), String> {
    let Some((targets, source)) = detect_bun_exe(omp_path) else {
        return Ok(()); // 没有 bun：更新命令自己会报错，不在这里猜
    };
    let bun_exe = targets[0].clone();
    if let Some(version) = bun_version_of(&bun_exe) {
        if version >= BUN_MINIMUM_VERSION {
            return Ok(());
        }
    }
    log::info!(
        "bun 版本低于 omp 要求的 {}.{}.{}，更新前先升级（来源 {source:?}）",
        BUN_MINIMUM_VERSION.0,
        BUN_MINIMUM_VERSION.1,
        BUN_MINIMUM_VERSION.2
    );
    // NpmGlobal → npm 顶（bun 是 npm 全局装的，npm i -g 才升得到 PATH 命中的那一份）；
    // 其余（~/.bun/bin 独立装）→ bun 自身升级
    let upgrade = match source {
        BunSource::NpmGlobal => vec![
            "npm".to_string(),
            "i".to_string(),
            "-g".to_string(),
            BUN_NPM_SPEC.to_string(),
            "--registry".to_string(),
            NPM_MIRROR_REGISTRY.to_string(),
        ],
        _ => vec![bun_exe.to_string_lossy().to_string(), "upgrade".to_string()],
    };
    let upgrade_ref: Vec<&str> = upgrade.iter().map(String::as_str).collect();
    let (code, output) = run_quiet(&upgrade_ref, BUN_UPGRADE_TIMEOUT, None, "升级 bun")?;
    if code != Some(0) {
        return Err(format!(
            "升级 bun 失败（退出码 {code:?}）：{}",
            truncate_output(&output)
        ));
    }
    // npm 12 起默认拦 postinstall：包装上了但二进制没落位，bun --version 直接报错。
    // 补一次 --allow-scripts 重装（npm < 11 不认这个旗标，所以只在校验不过时用）。
    let still_broken = bun_version_of(&bun_exe)
        .map(|version| version < BUN_MINIMUM_VERSION)
        .unwrap_or(true);
    if still_broken && matches!(source, BunSource::NpmGlobal) {
        log::warn!("bun 升级后仍不可用（npm 可能拦了 postinstall），带 --allow-scripts 重试");
        let retry = vec![
            "npm".to_string(),
            "i".to_string(),
            "-g".to_string(),
            "--allow-scripts=bun".to_string(),
            BUN_NPM_SPEC.to_string(),
            "--registry".to_string(),
            NPM_MIRROR_REGISTRY.to_string(),
        ];
        let retry_ref: Vec<&str> = retry.iter().map(String::as_str).collect();
        let (code, output) = run_quiet(&retry_ref, BUN_UPGRADE_TIMEOUT, None, "升级 bun")?;
        if code != Some(0) {
            return Err(format!(
                "带 --allow-scripts 重装 bun 失败（退出码 {code:?}）：{}",
                truncate_output(&output)
            ));
        }
    }
    match bun_version_of(&bun_exe) {
        Some(version) if version >= BUN_MINIMUM_VERSION => Ok(()),
        _ => Err("bun 升级后版本仍低于 omp 要求，更新大概率会失败".to_string()),
    }
}

/// bun 完全缺失时的引导脚本（PowerShell 单行，**不依赖 npm**）。
///
/// 从镜像直接取 `@oven/bun-windows-x64` 的 tarball：查 latest → curl 下载 →
/// 系统 tar 解包 → 落到 `~/.bun/bin/bun.exe`（bun 官方安装器的标准位置，
/// omp 装好后的 shim 也在这个目录、按「同目录优先」用它）。全程只用 Windows
/// 自带的 curl.exe / tar.exe（Win10 1803+ 都有），实测 5.9 秒。
///
/// 老的 npm 引导（`npm install -g bun`）已删：它要求装了 npm（6~14 秒），
/// tarball 引导更快（5.9 秒）且零前置——「连 npm 都没有」的机器也因此走快通道，
/// 不必退回 244MB 独立 omp.exe（R2 CDN 实测 1.2MB/s ≈ 3.4 分钟）。
///
/// 全程单引号（PS 字符串）：`-Command` 参数经 cmd /C 转发，内嵌双引号会被吃掉。
fn bun_bootstrap_script() -> String {
    [
        "$ErrorActionPreference='Stop'",
        "$ProgressPreference='SilentlyContinue'",
        "$d=Join-Path $env:USERPROFILE '.bun\\bin'",
        "New-Item -ItemType Directory -Force -Path $d|Out-Null",
        "$t=Join-Path $env:TEMP 'omp-bun-boot'",
        "Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue",
        "New-Item -ItemType Directory -Force -Path $t|Out-Null",
        // latest 元数据里带 dist.tarball，免去自己拼版本号
        "$m=Invoke-RestMethod 'https://registry.npmmirror.com/@oven/bun-windows-x64/latest'",
        // 显式 System32 路径：PATH 上可能有 Git 的 GNU tar/curl，行为不同
        "& (Join-Path $env:SystemRoot 'System32\\curl.exe') -sL -o (Join-Path $t 'bun.tgz') $m.dist.tarball",
        "& (Join-Path $env:SystemRoot 'System32\\tar.exe') -xzf (Join-Path $t 'bun.tgz') -C $t",
        // 目标可能已存在且正被运行（检测漏网 / 手动装过）：Windows 不许写打开
        // 运行中的 exe，但允许改名——先让位再落新文件，旧件 delete-pending 自动消失
        "$b=Join-Path $d 'bun.exe'",
        "if(Test-Path $b){Move-Item $b ($b+'.old') -Force}",
        "Move-Item (Join-Path $t 'package\\bin\\bun.exe') $b -Force",
        "Remove-Item ($b+'.old') -Force -ErrorAction SilentlyContinue",
        "Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue",
        // 把 ~/.bun/bin 写进用户 PATH（不存在时）：官方安装器会写，我们不写的话
        // bun/omp 只在这个应用进程里可见——新终端找不到命令，应用的健康检查在
        // PATH 覆盖未注入的窗口也会误判「未安装」，引导框反复弹出（2026-10-29
        // 实测）。整段包 try/catch：PATH 写失败只退化为「装好但不进 PATH」，
        // 不能炸掉整个引导（首跑实测曾因这里异常整体失败）。全新机器用户 Path
        // 值可能不存在（GetValueKind 抛异常），那时直接新建。用注册表原类型
        // 写回而不是 SetEnvironmentVariable：后者会把 REG_EXPAND_SZ 烘焙成
        // REG_SZ，展开掉别的 %VAR% 条目。
        "try{$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)",
        "$r=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
        "if($null -eq $r){$k.SetValue('Path',$d,[Microsoft.Win32.RegistryValueKind]::String)}elseif($r -notlike ('*'+$d+'*')){$k.SetValue('Path',($d+';'+$r),$k.GetValueKind('Path'))}",
        "$k.Close()}catch{}",
        // 装完自证：能出版本号才算成功，坏包不会静默过
        "& $b --version",
    ]
    .join(";")
}

/// bun 缺失时的引导安装命令（纯函数，便于单测决策逻辑）。
///
/// best_effort 执行：System32 没有 tar.exe（Win10 1803 前）或镜像不可达时失败，
/// 官方脚本下独立 omp.exe 的兜底通道不受影响。
///
/// `proxy`：设置页配了代理时前置注入 `HTTP_PROXY`/`HTTPS_PROXY`——引导里的
/// `curl.exe` 只读环境变量，企业网不注入必挂。
fn bun_bootstrap_argv(bun_missing: bool, proxy: Option<&str>) -> Option<Vec<String>> {
    bun_missing.then(|| {
        let script = format!("{}{}", ps_proxy_env_prefix(proxy), bun_bootstrap_script());
        vec![
            "powershell".to_string(),
            "-NoProfile".to_string(),
            "-ExecutionPolicy".to_string(),
            "Bypass".to_string(),
            "-Command".to_string(),
            script,
        ]
    })
}

/// 引导装出的 bun 落点（`~/.bun/bin`），install_chain 的 PATH 前置目录用。
fn bun_bootstrap_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            return PathBuf::from(profile).join(".bun").join("bin");
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home).join(".bun").join("bin");
    }
    PathBuf::from(".bun").join("bin")
}

/// 执行 bun 升级：下载到暂存 → 覆盖目标 bun.exe → 清理暂存。
///
/// 覆盖要重试：目标 bun.exe 常被正在跑的 omp 会话占着（GUI 开着会话时 bun 进程
/// 就在跑），Windows 以「另一个程序正在使用此文件」拒绝写入，而这类占用通常在
/// 秒级内释放。
fn run_bun_upgrade(plan: &BunUpgradePlan, label: &str) -> Result<(Option<i32>, String), String> {
    let _ = std::fs::remove_dir_all(&plan.staging);
    // bun 渠道要在 staging 里跑，先建出来；npm 渠道由 --prefix 自己建
    if matches!(plan.fetcher, BunFetcher::Bun(_)) {
        std::fs::create_dir_all(&plan.staging).map_err(|err| {
            format!(
                "{label}失败：无法创建暂存目录 {}：{err}",
                plan.staging.display()
            )
        })?;
    }
    let argv = plan.fetch_argv();
    let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
    let (code, output) = run_quiet(
        &argv_ref,
        BUN_UPGRADE_TIMEOUT,
        plan.fetch_cwd().as_deref(),
        label,
    )?;
    if code != Some(0) {
        return Ok((code, output));
    }

    let staged = plan
        .staging
        .join("node_modules")
        .join("bun")
        .join("bin")
        .join("bun.exe");
    if !staged.is_file() {
        return Ok((
            Some(1),
            format!(
                "{output}\nnpm 已成功但暂存目录里没有 bun.exe：{}",
                staged.display()
            ),
        ));
    }

    // 逐份覆盖。任何一份失败都算失败——漏掉 PATH 实际命中的那份就等于没修
    let mut covered = Vec::new();
    for target in &plan.targets {
        let mut last_err = String::new();
        let mut ok = false;
        for attempt in 1..=BUN_COPY_ATTEMPTS {
            match copy_over_maybe_running(&staged, target) {
                Ok(_) => {
                    covered.push(target.display().to_string());
                    ok = true;
                    break;
                }
                Err(err) => {
                    last_err = err.to_string();
                    log::warn!(
                        "覆盖 bun 第 {attempt} 次失败（{}）：{last_err}",
                        target.display()
                    );
                    if attempt < BUN_COPY_ATTEMPTS {
                        std::thread::sleep(BUN_COPY_RETRY_DELAY);
                    }
                }
            }
        }
        if !ok {
            // 覆盖失败不静默：留着暂存目录，用户可手动拷
            return Ok((
                Some(1),
                format!(
                    "{output}\n覆盖 {} 失败：{last_err}\n可手动把 {} 复制过去",
                    target.display(),
                    staged.display()
                ),
            ));
        }
    }
    let _ = std::fs::remove_dir_all(&plan.staging);
    Ok((Some(0), format!("{output}\n已覆盖 {}", covered.join("、"))))
}

/// 覆盖一个可能正在运行的 exe。
///
/// Windows 不允许以写模式打开正在运行的 exe（`fs::copy` 直接报错），但**允许
/// 把它改名**——加载器给 exe 开的是「可读 + 可删除共享」。所以写失败时先把
/// 目标改名让位（`bun.exe` → `bun.old`），把新文件放到原名上，再清理旧的；
/// 旧文件若仍被进程占用会进 delete-pending，进程退出后自动消失。这与 bun /
/// omp 自身的升级器同一套路（本机实测：GUI 开着会话时 bun 进程长驻，
/// 直接 copy 三次重试全失败，2026-10-29）。
fn copy_over_maybe_running(src: &Path, dst: &Path) -> std::io::Result<()> {
    if std::fs::copy(src, dst).is_ok() {
        return Ok(());
    }
    let aside = {
        // bun.exe → bun.old（保留同目录，rename 不能跨卷）
        let mut name = dst.file_name().unwrap_or_default().to_os_string();
        name.push(".old");
        dst.with_file_name(name)
    };
    let _ = std::fs::remove_file(&aside);
    let direct = std::fs::rename(dst, &aside);
    if direct.is_err() {
        // 让位也失败（既不在运行也不是权限问题能解的）：重试一次原样 copy，
        // 把它的错误作为最终错误返回
        return std::fs::copy(src, dst).map(|_| ());
    }
    match std::fs::copy(src, dst) {
        Ok(_) => {
            let _ = std::fs::remove_file(&aside);
            Ok(())
        }
        Err(after) => {
            // 还原，别把用户留在「bun 没了」的状态
            let _ = std::fs::rename(&aside, dst);
            Err(after)
        }
    }
}

const BUN_COPY_ATTEMPTS: u32 = 3;
const BUN_COPY_RETRY_DELAY: Duration = Duration::from_millis(800);

/// 把一个 bun 入口（裸 `bun.exe` / `bun.cmd` / 无扩展名壳）解析成真实二进制。
///
/// npm 全局安装的标准布局**只有 shim**（`bun` / `bun.cmd` / `bun.ps1`），真实
/// 二进制在 `<dir>/node_modules/bun/bin/bun.exe`——只认字面 `.exe` 会把这种
/// 机器判成「没有 bun」，跳过升级，然后 omp 官方脚本用 `Get-Command bun`
/// （能解析 .cmd）找到旧 bun 并被版本断言挡死。实测 2026-10-29。
fn resolve_bun_entry(entry: &Path) -> Option<PathBuf> {
    let lower = entry.to_string_lossy().to_ascii_lowercase();
    if lower.ends_with(".exe") {
        return if entry.is_file() {
            Some(entry.to_path_buf())
        } else {
            None
        };
    }
    // shim（.cmd / 无扩展名壳）：转发到同目录 node_modules 里的真实二进制
    let nested = entry
        .parent()?
        .join(BUN_PACKAGE_DIR)
        .join("bin")
        .join("bun.exe");
    if nested.is_file() {
        Some(nested)
    } else {
        None
    }
}

/// omp 实际会用的那份 bun 的来源。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BunSource {
    /// npm 全局安装的 bun（prefix 下那份 bun.exe，如 G:\npmRepo\bun.exe）
    NpmGlobal,
    /// 官方脚本 / bun 全局安装的 bun（~/.bun/bin/bun.exe）
    Standalone,
    /// 判断不出来（第三方目录里的独立 bun 二进制等）
    Unknown,
}

/// 定位 omp 实际会用的 bun，以及**所有可能被 PATH 解析命中**的 bun.exe。
///
/// 判定顺序与 shim 的解析顺序一致：omp 同目录的 bun 入口优先
/// （omp.cmd 里的 `IF EXIST "%dp0%\bun.exe"`），没有才查 PATH。
///
/// 返回的第一项是「omp 实际会执行的那份」，其余是需要一起覆盖的副本——
/// npm prefix 可以同时存在根部裸 `bun.exe` 与 `node_modules/bun/bin/bun.exe`，
/// 而 PATH 按 PATHEXT 命中根部那份（实测 `Get-Command bun` 返回裸 exe），
/// 只覆盖其一就是「升级成功、版本没变」。
fn detect_bun_exe(omp_path: &str) -> Option<(Vec<PathBuf>, BunSource)> {
    let mut targets: Vec<PathBuf> = Vec::new();
    let mut primary_dir: Option<PathBuf> = None;

    // 1) omp 同目录的 bun 入口：npm/bun 全局 shim 实际会用的那份
    if let Some(dir) = Path::new(omp_path).parent() {
        for name in ["bun.exe", "bun.cmd", "bun"] {
            if let Some(real) = resolve_bun_entry(&dir.join(name)) {
                primary_dir = Some(dir.to_path_buf());
                targets.push(real);
                break;
            }
        }
    }
    // 2) PATH 上的 bun：按 where 的真实顺序解析每一个入口
    for hit in where_hits("bun") {
        if let Some(real) = resolve_bun_entry(Path::new(&hit)) {
            if !targets.iter().any(|t| t == &real) {
                if primary_dir.is_none() {
                    primary_dir = real.parent().map(Path::to_path_buf);
                }
                targets.push(real);
            }
        }
    }
    let dir = primary_dir?;
    Some((targets, classify_bun_dir(&dir)))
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
    let lower = dir
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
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
    let machine =
        registry_query_path(r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
            .ok_or("读取系统 PATH 失败")?;
    let user = registry_query_path(r"HKCU\Environment").ok_or("读取用户 PATH 失败")?;
    // Machine 在前 User 在后，与 Windows 登录时的组合顺序一致
    let merged = format!(
        "{};{}",
        expand_percent_vars(&machine),
        expand_percent_vars(&user)
    );
    crate::omp_bin::set_path_override(Some(merged));
    Ok(())
}

/// 类 Unix 侧没有注册表：安装脚本改的是 shell 启动文件，GUI 进程的 PATH 直接
/// 继承登录会话，装完立刻可见；这里无事可做（返回 Ok 让调用方按「已刷新」
/// 报文案，不再追加「请重启应用」的提示）。
#[cfg(not(target_os = "windows"))]
fn refresh_path_from_registry() -> Result<(), String> {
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
fn run_with_retry<F>(
    mut step: F,
    attempts: u32,
    delay: Duration,
) -> Result<(Option<i32>, String), String>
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
        log::warn!(
            "安装命令第 {attempt} 次失败（退出码 {code:?}），{} 秒后重试",
            delay.as_secs()
        );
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
    // 代理选路：设置页配了就走它（curl / bun 只认环境变量），没配就按继承的
    // 环境直连（企业机 HKLM 常预置 HTTP_PROXY，那条路继续有效）。
    let proxy = crate::proxy::effective_url(None);
    // 出网前的连通性预检。内网整体阻断外网时安装链路每一步都注定失败，而默认
    // 路径要空跑两轮 bun 引导 + 两轮官方脚本（数分钟）才吐一个退出码 1——
    // 用户看到的就是「点了没反应、再点还是失败」。先花至多 8 秒探明，全不通
    // 就地失败并指引去设置里配代理（2026-10-29 用户实测反馈）。
    let preflight = preflight_network(proxy.as_deref());
    // repair 必须知道 omp 实际用的那份 bun 在哪：升级打在错的副本上等于没修
    let omp_path = locate_omp().unwrap_or_default();
    let bun = detect_bun_exe(&omp_path);
    if preflight.hopeless(bun.is_some()) {
        log::warn!(
            "omp {mode} 预检失败，未执行安装：镜像={} 脚本={} 构建API={} 已有bun={} 代理={}",
            preflight.mirror,
            preflight.script,
            preflight.build,
            bun.is_some(),
            proxy
                .as_deref()
                .map(crate::proxy::redact_url)
                .unwrap_or_else(|| "未配置（按继承环境）".to_string())
        );
        return Ok(OmpInstallResult {
            ok: false,
            mode,
            command: String::new(),
            error: "网络连接异常：无法连接到安装服务器，请在设置中配置网络代理后重试".to_string(),
            error_kind: Some("network".to_string()),
            output: String::new(),
            exit_code: None,
            version_before: String::new(),
            version_after: String::new(),
        });
    }
    match &bun {
        Some((targets, source)) => {
            let list = targets
                .iter()
                .map(|t| t.display().to_string())
                .collect::<Vec<_>>()
                .join("、");
            log::info!("omp {mode} 开始：bun 来源={source:?} bun=[{list}] omp={omp_path}")
        }
        None => log::info!("omp {mode} 开始：PATH 上没有 bun，交给官方脚本自行安装 omp={omp_path}"),
    }
    // 两种模式在有 bun 时都先升 bun：
    // - repair 的前提就是「omp 起不来」，多半是 bun 太旧；
    // - install 遇上「本机已有旧 bun」也过不去——omp 官方脚本会走 bun 通道，
    //   然后 Assert-BunVersion 直接抛错，等于白跑一轮。
    // 完全没有 bun 时从镜像引导装一份（不依赖 npm，实测 5.9 秒）：官方脚本随即
    // 走 Install-ViaBun 的镜像快通道（约 34 秒）；引导失败（老系统无 tar.exe /
    // 镜像不可达）由 best_effort 兜底，退回官方脚本下 244MB 独立 omp.exe。
    let bun_plan = bun
        .as_ref()
        .map(|(targets, _)| BunUpgradePlan::new(targets.clone(), pick_fetcher(&targets[0])));
    let bun_bootstrap = bun_bootstrap_argv(bun.is_none(), proxy.as_deref());
    // 镜像不通时跳过 bun 引导：它只能从镜像取包，跑了也必然失败，而 curl 在
    // 被墙网络上每个 Attempt 要挂满 20+ 秒（best_effort 也得干等）。预检已确认
    // 此时没有 bun 且独立二进制通道可达，官方脚本会自己走兜底。
    let bun_bootstrap = if preflight.mirror {
        bun_bootstrap
    } else {
        None
    };
    // 给 omp 脚本注入的 PATH 前置目录：引导装的 bun 在 ~/.bun/bin（尚不在 PATH）；
    // 已有 bun 时用它实际所在目录（可能只在 omp 同目录、不在 PATH 上）
    let bun_dir_for_path = if bun_bootstrap.is_some() {
        Some(bun_bootstrap_dir())
    } else {
        bun.as_ref()
            .and_then(|(targets, _)| targets[0].parent().map(Path::to_path_buf))
    };
    let chain = install_chain(
        &mode,
        bun_dir_for_path
            .as_deref()
            .map(|p| p.to_string_lossy().into_owned())
            .as_deref(),
        true,
        proxy.as_deref(),
    )
    .ok_or_else(|| format!("未支持的安装模式：{mode}"))?;
    let command_line = [
        bun_plan
            .as_ref()
            .map(BunUpgradePlan::display)
            .unwrap_or_default(),
        bun_bootstrap
            .as_ref()
            .map(|argv| argv.join(" "))
            .unwrap_or_default(),
    ]
    .into_iter()
    .filter(|step| !step.is_empty())
    .chain(chain.iter().map(|argv| argv.join(" ")))
    .collect::<Vec<_>>()
    .join(" && ");
    // 代理地址（含账号密码 / 桥令牌）会原样出现在步骤文本里：落盘前统一脱敏
    let command_line = proxy
        .as_deref()
        .map(|url| command_line.replace(url, &crate::proxy::redact_url(url)))
        .unwrap_or(command_line);
    log::info!("omp {mode} 命令：{command_line}");
    let (version_before, _, _) = probe_version_with_timeout(HEALTH_PROBE_TIMEOUT);

    // best_effort 步骤失败不中断链（bootstrap 失败还有官方脚本的独立二进制兜底）
    let mut steps: Vec<(&str, Vec<String>, bool, Duration)> = Vec::new();
    if let Some(plan) = &bun_plan {
        steps.push(("升级 bun", plan.fetch_argv(), false, BUN_UPGRADE_TIMEOUT));
    }
    if let Some(argv) = &bun_bootstrap {
        steps.push(("安装 bun", argv.clone(), true, BUN_UPGRADE_TIMEOUT));
    }
    steps.extend(
        chain
            .iter()
            .map(|argv| ("安装 omp", argv.clone(), false, INSTALL_TIMEOUT)),
    );

    let mut combined = String::new();
    let mut exit_code: Option<i32> = None;
    for (label, argv, best_effort, timeout) in &steps {
        let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
        // 升 bun 单独走 `run_bun_upgrade`（下载到暂存 + 覆盖目标 exe），
        // 不是一条纯命令，所以不能塞进 install_chain 的字符串链里
        let (code, output) = run_with_retry(
            || match (label, &bun_plan) {
                (&"升级 bun", Some(plan)) => run_bun_upgrade(plan, label),
                _ => run_quiet(&argv_ref, *timeout, None, label),
            },
            INSTALL_MAX_ATTEMPTS,
            INSTALL_RETRY_DELAY,
        )?;
        exit_code = code;
        if !combined.is_empty() {
            combined.push_str("\n…\n");
        }
        combined.push_str(&output);
        // 链式命令在失败点中断：后续步骤依赖前序结果。
        // best_effort 例外：它只是加速手段，失败走官方脚本的兜底通道
        if code != Some(0) && !*best_effort {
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
        // 展示真实执行的两步（升 bun 是「npm 装 + 覆盖」，不是一条命令），
        // 界面/日志据此能看出到底跑了什么
        command: steps
            .iter()
            .map(|(_, argv, _, _)| argv.join(" "))
            .collect::<Vec<_>>()
            .join(" && "),
        error,
        output: combined,
        exit_code,
        version_before,
        version_after,
        error_kind: None,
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
    /// 机器可读的失败分类，供前端映射本地化文案（`error` 仍是给人看的兜底）。
    /// 目前只有 `network`：预检发现安装服务器不可达，指引用户去设置里配代理。
    pub error_kind: Option<String>,
}

/// 一键安装 / 修复 omp：阻塞命令放线程池（与 update_omp 同款），前端只传
/// install / repair 模式标识，命令由白名单映射。
#[tauri::command]
pub async fn install_omp(mode: String) -> Result<OmpInstallResult, String> {
    let result = tauri::async_runtime::spawn_blocking(move || run_install(&mode))
        .await
        .unwrap_or_else(|err| Err(format!("安装任务异常：{err}")))?;
    if result.ok {
        // 首次安装/修复 omp 后立即注册随包动态工作流插件，不必重启应用。
        let ensured = crate::managed_workflow_plugin::ensure_for_app().await;
        log::info!(
            "omp 安装后同步受管动态工作流插件：status={} version={} reason={}",
            ensured.status,
            ensured.version,
            ensured.reason
        );
    }
    Ok(result)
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
    // 白名单逐条照 omp gc --help 抄（2026-11-25 实测 v19.2.1），且只放行**布尔开关**。
    // 带取值的那些（--agent-dir=… / --cold-archive-after-days=… 等）一律不开前端通道：
    // 路径类拼进命令行就是注入面，保留策略类则与本应用自己的留存概念打架，
    // 两个策略源分庭抗礼更糟。不给比给错好。
    const ALLOWED: [&str; 6] = [
        "--blobs",
        "--archive",
        "--wal",
        "--stale",
        "--compress",
        "--strip",
    ];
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

fn run_commit_generate(
    cwd: Option<String>,
    model: Option<String>,
) -> Result<OmpCommitMessage, String> {
    let argv = commit_argv(model.as_deref());
    let argv_ref: Vec<&str> = argv.iter().map(String::as_str).collect();
    log::info!(
        "omp commit --dry-run 开始：cwd={:?} args={}",
        cwd,
        argv.join(" ")
    );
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
            last_error_line(
                "Installing via bun...\n[OK] Installed omp via bun\nRun 'omp' to get started!"
            ),
            ""
        );
        assert_eq!(
            last_error_line(
                "Installing via bun...\nerror: something broke\nRun 'omp' to get started!"
            ),
            "error: something broke"
        );
    }

    #[test]
    fn 安装链白名单只认固定模式与命令() {
        let install = install_chain("install", None, false, None).expect("install 模式有链");
        assert_eq!(install.len(), 1);
        assert_eq!(install[0][0], "powershell");
        assert_eq!(
            install[0].last().map(String::as_str),
            Some("irm https://omp.sh/install.ps1 | iex")
        );

        // repair 也只跑 omp 官方脚本：升 bun 那步要覆盖文件，走 run_bun_upgrade
        let repair = install_chain("repair", None, false, None).expect("repair 模式有链");
        assert_eq!(repair.len(), 1);
        assert_eq!(
            repair[0].last().map(String::as_str),
            Some("irm https://omp.sh/install.ps1 | iex")
        );

        // 未知模式一律 None：WebView 传什么都映射不出命令，无注入面
        assert!(install_chain("rm -rf /", None, false, None).is_none());
        assert!(install_chain("", None, false, None).is_none());
        assert!(install_chain("install; whoami", None, false, None).is_none());
    }

    #[test]
    fn 官方脚本注入_bun_目录与镜像环境变量() {
        // 引导装的 bun 在 ~/.bun/bin（尚不在 PATH）：不注入的话脚本
        // `Get-Command bun` 找不到它，只能退回下 244MB 独立 omp.exe
        let chain =
            install_chain("install", Some(r"C:\Users\x\.bun\bin"), true, None).expect("有链");
        let cmd = chain[0].last().unwrap();
        assert!(
            cmd.contains("$env:PATH='C:\\Users\\x\\.bun\\bin;'+$env:PATH;"),
            "注入 PATH 前置：{cmd}"
        );
        // 脚本内部的 `bun install -g omp` 读 bun 自己的 registry（默认官方源，
        // omp 全量 2 分钟档）；注入 BUN_CONFIG_REGISTRY 走镜像（34 秒档）
        assert!(
            cmd.contains("$env:BUN_CONFIG_REGISTRY='https://registry.npmmirror.com';"),
            "注入镜像：{cmd}"
        );
        assert!(cmd.contains("irm https://omp.sh/install.ps1 | iex"));

        // 不需要时不注入：前缀为空，保持脚本原样（比对也更干净）
        let plain = install_chain("install", None, false, None).expect("有链");
        assert_eq!(
            plain[0].last().map(String::as_str),
            Some("irm https://omp.sh/install.ps1 | iex")
        );
    }

    #[test]
    fn 升_bun_走_npm_渠道_并覆盖全部目标_exe() {
        // 不用 bun.sh 官方脚本：它从 GitHub releases 直连拉约 187MB（实测 22KB/s，
        // ≈2.4 小时）。npm 渠道走镜像，同一份二进制实测 4 秒。
        //
        // 目标是复数：npm prefix 可以同时存在根部裸 bun.exe 与
        // node_modules/bun/bin/bun.exe，PATH 按 PATHEXT 命中根部那份
        // （实测 Get-Command bun 返回裸 exe）——只覆盖其一就是「升级成功、版本没变」。
        let targets = vec![
            PathBuf::from(r"G:\npmRepo\bun.exe"),
            PathBuf::from(r"G:\npmRepo\node_modules\bun\bin\bun.exe"),
        ];
        let plan = BunUpgradePlan::new(targets.clone(), BunFetcher::Npm);
        let argv = plan.fetch_argv();
        assert_eq!(argv[0], "npm");
        assert_eq!(argv[1], "install");
        assert_eq!(argv[2], "-g");
        assert_eq!(argv[3], BUN_NPM_SPEC);
        // 必须显式指定镜像：实测镜像 19.7MB/s vs 官方 429KB/s（差 46 倍），
        // 「bun add」走镜像 4 秒、走官方源 30 秒；没配 .npmrc 的机器很常见
        let registry_at = argv
            .iter()
            .position(|arg| arg == "--registry")
            .expect("带 --registry");
        assert_eq!(argv[registry_at + 1], NPM_MIRROR_REGISTRY);
        let prefix_at = argv
            .iter()
            .position(|arg| arg == "--prefix")
            .expect("带 --prefix");
        // 暂存目录必须与每个目标都不同：npm 装到 prefix 根部不会产出裸 bun.exe
        for target in &targets {
            assert_ne!(PathBuf::from(&argv[prefix_at + 1]), *target);
        }
        // npm 渠道靠 --prefix 指定落点，工作目录跟随 GUI 进程即可
        assert_eq!(plan.fetch_cwd(), None);
        assert_eq!(plan.targets, targets);
        // 文案要把两份目标都写出来
        assert!(plan.display().contains("bun.exe"));
        assert!(plan.display().contains("、"));
    }

    #[test]
    fn 没有_npm_时用_bun_自身下载_而不是退回_GitHub_脚本() {
        // 没装 npm 的机器（只装了 bun）也要能修：bun 自己就能解析 npm 包，
        // 走镜像实测 4 秒（官方源 30 秒）。绝不能退回 bun.sh 官方脚本——
        // 那是 187MB 的 GitHub 直连，正是「点了半天没反应」的根因。
        let bun_exe = PathBuf::from(r"C:\Users\x\.bun\bin\bun.exe");
        let plan = BunUpgradePlan::new(vec![bun_exe.clone()], BunFetcher::Bun(bun_exe.clone()));
        let argv = plan.fetch_argv();
        // 用绝对路径而不是裸 `bun`：omp 所在目录的 bun.exe 未必在 PATH 上或不在首位，
        // 按名字起进程会命中别的副本（本机实测 PATH 上 omp 在 ~/.bun/bin、
        // 实际生效的 bun 却是 G:\npmRepo，两者的 bun 不是同一份）
        assert_eq!(argv[0], bun_exe.to_string_lossy());
        assert_eq!(argv[1], "add");
        assert_eq!(argv[2], BUN_NPM_SPEC);
        // `bun add` 装到当前目录，所以必须在暂存目录里跑（与 npm 的 --prefix 等价）
        assert_eq!(
            plan.fetch_cwd(),
            Some(plan.staging.to_string_lossy().to_string())
        );
        assert_ne!(plan.staging, bun_exe.parent().unwrap());
        // 文案要把「在哪个目录里跑」写出来：bun 渠道的工作目录不进 argv
        assert!(plan
            .display()
            .contains(&plan.staging.to_string_lossy().to_string()));
        assert!(plan.display().contains("bun.exe"));
    }

    #[test]
    fn 下载方式只取决于_npm_是否存在() {
        // pick_fetcher 只有两种输出，且都不指向 GitHub 直连：
        // 有 npm 用 npm，没有就用已定位到的那份 bun
        let bun_exe = Path::new(r"G:\npmRepo\bun.exe");
        match pick_fetcher(bun_exe) {
            BunFetcher::Npm => {}
            BunFetcher::Bun(path) => assert_eq!(path, bun_exe),
        }
    }

    #[test]
    fn 标准_npm_布局_只有_shim_也能定位到真实_bun() {
        // 标准 npm 全局安装没有裸 bun.exe，只有 bun/bun.cmd/bun.ps1 shim；
        // 只认字面 .exe 会判成「没有 bun」→ 跳过升级 → omp 官方脚本用
        // Get-Command bun（能解析 .cmd）找到旧 bun 并被版本断言挡死。
        let dir = std::env::temp_dir().join("omp_env_test_bun_shim");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("node_modules").join("bun").join("bin")).expect("建目录");
        // 真实二进制在嵌套路径
        std::fs::write(
            dir.join("node_modules")
                .join("bun")
                .join("bin")
                .join("bun.exe"),
            b"stub",
        )
        .expect("写 bun.exe");
        // shim 只是个壳
        std::fs::write(dir.join("bun.cmd"), "@echo off").expect("写 bun.cmd");

        // shim 解析到嵌套的真实二进制
        let resolved = resolve_bun_entry(&dir.join("bun.cmd")).expect("shim 应解析出真实二进制");
        assert_eq!(
            resolved,
            dir.join("node_modules")
                .join("bun")
                .join("bin")
                .join("bun.exe")
        );
        // 裸 exe 原样返回
        assert_eq!(
            resolve_bun_entry(
                &dir.join("node_modules")
                    .join("bun")
                    .join("bin")
                    .join("bun.exe")
            ),
            Some(
                dir.join("node_modules")
                    .join("bun")
                    .join("bin")
                    .join("bun.exe")
            )
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 同目录同时有裸_exe_与嵌套_exe_时_两份都是覆盖目标() {
        // 本机真实形态：G:\npmRepo 根部的裸 bun.exe（历史装法留下）与
        // node_modules/bun/bin/bun.exe 并存，PATH 按 PATHEXT 命中根部那份。
        // detect 必须把两份都报出来，漏一份就「升级成功、版本没变」。
        let dir = std::env::temp_dir().join("omp_env_test_bun_dual");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("node_modules").join("bun").join("bin")).expect("建目录");
        std::fs::write(dir.join("bun.exe"), b"bare").expect("写根部裸 exe");
        let nested = dir
            .join("node_modules")
            .join("bun")
            .join("bin")
            .join("bun.exe");
        std::fs::write(&nested, b"nested").expect("写嵌套 exe");

        // 根部裸 exe 直接可解析；shim 解析也指向嵌套那份——两份都在 PATH 视野内
        assert_eq!(
            resolve_bun_entry(&dir.join("bun.exe")),
            Some(dir.join("bun.exe"))
        );
        assert_eq!(resolve_bun_entry(&dir.join("bun.cmd")), Some(nested));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_模式也要升_bun() {
        // 本机已有旧 bun 时，omp 官方脚本会被 Assert-BunVersion（1.4.4）挡住：
        // 它的 Test-BunInstalled 只看 `Get-Command bun` 找不找得到，找到就走
        // `bun install -g omp`，然后直接抛错。所以 install 不能只跑官方脚本。
        // 这里锁住「有 bun 才规划升级、没有就交给官方脚本装独立二进制」。
        let plan = BunUpgradePlan::new(vec![PathBuf::from(r"G:\npmRepo\bun.exe")], BunFetcher::Npm);
        assert_eq!(plan.targets, vec![PathBuf::from(r"G:\npmRepo\bun.exe")]);
        // 没有 bun 时调用方拿不到目标，自然不会规划这一步（bun 为 None）
    }

    #[test]
    fn 覆盖正在运行的_exe_走改名让位() {
        // 模拟运行中的 exe：句柄禁写共享、允许读+删除共享（Windows 加载器的形态）。
        // 直接 fs::copy 需要写打开 → 必败；改名让位后新文件落到原名上。
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_SHARE_READ: u32 = 0x1;
            const FILE_SHARE_DELETE: u32 = 0x4;
            let dir = std::env::temp_dir().join("omp_env_test_running_exe");
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let src = dir.join("new.exe");
            let dst = dir.join("bun.exe");
            std::fs::write(&src, b"new-bun").unwrap();
            std::fs::write(&dst, b"old-bun").unwrap();
            // 持住句柄直到函数返回（模拟 bun 进程长驻）
            let _guard = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
                .open(&dst)
                .expect("以运行中 exe 的共享形态打开");
            copy_over_maybe_running(&src, &dst).expect("改名让位后应能覆盖");
            let content = std::fs::read(&dst).unwrap();
            assert_eq!(content, b"new-bun", "原名上应是新文件");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn bun_缺失时从镜像引导安装_不依赖_npm() {
        // 「连 npm 都没有」的机器也要走快通道：从镜像直接取 tarball（5.9 秒），
        // 只依赖 Windows 自带的 curl.exe/tar.exe；旧的 npm 引导（6~14 秒）已删
        let argv = bun_bootstrap_argv(true, None).expect("bun 缺失 => 引导");
        assert_eq!(argv[0], "powershell");
        let script = argv.last().unwrap();
        // 必须走镜像（官方源 30 秒档）且查 latest 元数据拿 tarball
        assert!(script.contains("registry.npmmirror.com/@oven/bun-windows-x64/latest"));
        // 显式 System32 路径：PATH 上的 Git tar/curl 行为不同，不能按名字解析
        assert!(script.contains("System32\\curl.exe"));
        assert!(script.contains("System32\\tar.exe"));
        // 落到 ~/.bun/bin（bun 官方安装器的标准位置，omp shim 同目录优先用它）
        assert!(script.contains("'.bun\\bin'"));
        // 必须把该目录写进用户 PATH：不写的话 bun/omp 只在应用进程里可见，
        // 新终端找不到命令；健康检查在 PATH 覆盖未注入的窗口误判「未安装」，
        // 引导框反复弹出（2026-10-29 实测）。且要按注册表原类型写回，
        // SetEnvironmentVariable 会把 REG_EXPAND_SZ 烘焙成 REG_SZ
        assert!(
            script.contains("CurrentUser.OpenSubKey('Environment'"),
            "写用户 PATH：{script}"
        );
        assert!(
            script.contains("GetValueKind('Path')"),
            "按原类型写回：{script}"
        );
        // 装完自证版本号，坏包不会静默过
        assert!(script.contains("--version"));
        // 全程单引号：-Command 经 cmd /C 转发，内嵌双引号会被吃掉
        assert!(!script.contains('"'));

        // bun 已存在：不需要引导（走 BunUpgradePlan 升级路径）
        assert!(bun_bootstrap_argv(false, None).is_none());
    }

    #[test]
    fn 代理环境变量前缀_没配为空_配了注入并转义单引号() {
        // 没配代理 = 空串：子进程按继承的环境走（企业机 HKLM 预置那条路有效），
        // 不能画蛇添足注入一个空代理把继承的变量顶掉
        assert_eq!(ps_proxy_env_prefix(None), "");
        assert_eq!(ps_proxy_env_prefix(Some("  ")), "");
        // 配了：三个变量按序注入，curl / bun / node 都只认这套大小写
        let prefix = ps_proxy_env_prefix(Some("http://172.19.109.247:3128"));
        assert!(
            prefix.starts_with("$env:HTTP_PROXY='http://172.19.109.247:3128';"),
            "{prefix}"
        );
        assert!(
            prefix.contains("$env:HTTPS_PROXY='http://172.19.109.247:3128';"),
            "{prefix}"
        );
        assert!(
            prefix.contains("$env:NO_PROXY='localhost,127.0.0.1';"),
            "{prefix}"
        );
        // 单引号 PS 字符串：URL 里出现单引号必须翻倍，否则脚本语法断裂
        assert_eq!(
            ps_proxy_env_prefix(Some("http://a'b:3128")),
            "$env:HTTP_PROXY='http://a''b:3128';$env:HTTPS_PROXY='http://a''b:3128';$env:NO_PROXY='localhost,127.0.0.1';"
        );
        // SOCKS 场景 effective_url 给的是本地桥地址，同样原样注入
        assert!(
            ps_proxy_env_prefix(Some("http://token:@127.0.0.1:48770")).contains("127.0.0.1:48770")
        );
    }

    #[test]
    fn 官方脚本与_bun_引导_配了代理就注入代理环境变量() {
        let proxy = Some("http://172.19.109.247:3128");
        // 官方脚本：代理段拼在 PATH / BUN_CONFIG_REGISTRY 之后、irm 之前，
        // 且脚本内部起的 bun install 与下载都读得到
        let chain = install_chain("install", None, true, proxy).expect("有链");
        let cmd = chain[0].last().unwrap();
        assert!(
            cmd.contains("$env:HTTP_PROXY='http://172.19.109.247:3128';"),
            "{cmd}"
        );
        assert!(
            cmd.contains("$env:HTTPS_PROXY='http://172.19.109.247:3128';"),
            "{cmd}"
        );
        // 不破坏既有注入：镜像与 PATH 前置照旧
        assert!(
            cmd.contains("$env:BUN_CONFIG_REGISTRY='https://registry.npmmirror.com';"),
            "{cmd}"
        );
        assert!(cmd.contains("irm https://omp.sh/install.ps1 | iex"));
        // 没配代理时脚本保持原样（不含任何代理注入）
        let plain = install_chain("install", None, true, None).expect("有链");
        assert!(!plain[0].last().unwrap().contains("HTTP_PROXY"));

        // bun 引导：代理段前置，curl 取 tarball 才走得了代理
        let argv = bun_bootstrap_argv(true, proxy).expect("bun 缺失 => 引导");
        let script = argv.last().unwrap();
        assert!(
            script.starts_with("$env:HTTP_PROXY='http://172.19.109.247:3128';"),
            "{script}"
        );
        // 引导本体不受影响：镜像元数据、System32 curl/tar、写用户 PATH 都在
        assert!(script.contains("registry.npmmirror.com/@oven/bun-windows-x64/latest"));
        assert!(script.contains("System32\\curl.exe"));
        // 没配代理时不前置
        let bare = bun_bootstrap_argv(true, None).expect("有链");
        assert!(!bare.last().unwrap().starts_with("$env:HTTP_PROXY"));
    }

    #[test]
    fn 预检判定_三条路全断才不必再试() {
        // 全部可达：正常安装（bun 快通道）
        let ok = PreflightReport {
            mirror: true,
            script: true,
            build: true,
        };
        assert!(!ok.hopeless(false));
        assert!(!ok.hopeless(true));
        // 用户实测的那晚：内网整体阻断，三个目标全挂 —— 必须判「不必再试」，
        // 否则要空跑两轮 bun 引导 + 两轮官方脚本（数分钟）才给一个退出码 1
        let all_dead = PreflightReport::default();
        assert!(all_dead.hopeless(false));
        assert!(all_dead.hopeless(true));
        // 拿不到官方脚本 = 两条路都没有入口，镜像通不通都白搭
        let no_script = PreflightReport {
            mirror: true,
            script: false,
            build: true,
        };
        assert!(no_script.hopeless(false));
        // 镜像不通但没有 bun：还有独立二进制通道可走，放行
        let no_mirror = PreflightReport {
            mirror: false,
            script: true,
            build: true,
        };
        assert!(!no_mirror.hopeless(false));
        // 镜像不通且已有 bun：脚本只会走 Install-ViaBun（镜像下载），不会退
        // 独立二进制；升 bun 同样只走镜像 —— 两条路都堵死，判不必再试
        assert!(no_mirror.hopeless(true));
        // 镜像与构建 API 双不通：没有 bun 也无载荷来源
        let no_payload = PreflightReport {
            mirror: false,
            script: true,
            build: false,
        };
        assert!(no_payload.hopeless(false));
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
        std::fs::write(dir.join(BUN_PACKAGE_DIR).join("package.json"), "{}")
            .expect("write bun package.json");

        let hit = detect_bun_exe(&dir.join("omp.cmd").to_string_lossy()).expect("定位到 bun");
        assert_eq!(hit.1, BunSource::NpmGlobal);
        // 第一项必须是「omp 实际会用的那份」的完整路径：repair 要按它覆盖文件
        assert!(!hit.0.is_empty(), "至少报出一份覆盖目标");
        assert_eq!(hit.0[0], dir.join("bun.exe"));

        // 同目录有 bun.exe 但同级没有 bun 的包目录、也不在 ~/.bun 下 → 来源不明
        let bun_dir = std::env::temp_dir().join("omp_env_test_bun_only");
        let _ = std::fs::remove_dir_all(&bun_dir);
        std::fs::create_dir_all(&bun_dir).expect("create bun dir");
        std::fs::write(bun_dir.join("bun.exe"), b"stub").expect("write bun.exe");
        let hit = detect_bun_exe(&bun_dir.join("omp.cmd").to_string_lossy()).expect("定位到 bun");
        assert_eq!(hit.1, BunSource::Unknown);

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
        std::fs::write(dir.join(BUN_PACKAGE_DIR).join("package.json"), "{}")
            .expect("write package.json");
        assert_eq!(classify_bun_dir(&dir), BunSource::NpmGlobal);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Windows-only：pick_executable_hit（PATHEXT 挑可执行项）只在 Windows 实现。
    #[cfg(target_os = "windows")]
    #[test]
    fn where_命中里_优先取可执行项() {
        // npm 生成的 POSIX 壳（无扩展名）在 where 输出里排第一，但它在 Windows 上
        // 双击不了，展示给用户会让他对着一个打不开的路径排障
        let hits = vec![
            "G:\\npmRepo\\omp".to_string(),
            "G:\\npmRepo\\omp.cmd".to_string(),
            "C:\\Users\\x\\.nvmd\\bin\\omp.exe".to_string(),
        ];
        assert_eq!(
            pick_executable_hit(&hits),
            Some("G:\\npmRepo\\omp.cmd".to_string())
        );

        // 只有 .exe 时取 .exe
        let exe_only = vec!["C:\\Users\\x\\.nvmd\\bin\\omp.exe".to_string()];
        assert_eq!(
            pick_executable_hit(&exe_only),
            Some("C:\\Users\\x\\.nvmd\\bin\\omp.exe".to_string())
        );

        // 全是壳时回落到首行，总比没有强
        let shells = vec!["G:\\npmRepo\\omp".to_string()];
        assert_eq!(
            pick_executable_hit(&shells),
            Some("G:\\npmRepo\\omp".to_string())
        );

        assert_eq!(pick_executable_hit(&[]), None);
    }

    #[test]
    fn 安装模式_大小写与空白归一() {
        // 前端传 "INSTALL" / " install " 都应映射到同一白名单链
        assert_eq!(
            install_chain("INSTALL", None, false, None),
            install_chain("install", None, false, None)
        );
        assert!(install_chain(" install ", None, false, None).is_some());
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
        assert_eq!(
            expand_percent_vars("%OMP_TEST_VAR%\\bin"),
            "C:\\somewhere\\bin"
        );
        // 未知名保留原样；孤立 % 也不吞内容
        assert_eq!(
            expand_percent_vars("%NO_SUCH_VAR_XYZ%\\x"),
            "%NO_SUCH_VAR_XYZ%\\x"
        );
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

    /* ---------- 第三方托管更新的识别 ---------- */

    #[test]
    fn 托管提示_识别出管理器名() {
        // 2026-11-22 本机实测原文（Tern 0.9.29 装的 omp 19.0.1）。
        // Tern 这句走 stderr，`probe_managed_by` 把 stdout 与 stderr 合起来喂进来，
        // 所以这里只验纯函数本身对这句话的判定。
        assert_eq!(
            omp_managed_by(
                "C:\\Users\\example\\AppData\\Local\\Tern\\omp\\bin\\omp.exe is installed and kept up to date by Tern; update it from Tern."
            ),
            "Tern"
        );
    }

    #[test]
    fn 托管提示_非首行也认() {
        // 提示跟在别的输出后面（合并 stderr 时前面会多出空行），
        // 只扫首个非空行之外的整段都要能命中
        assert_eq!(
            omp_managed_by(
                "\nC:\\Users\\x\\.bun\\bin\\omp.exe is installed and kept up to date by Tern; update it from Tern.\n"
            ),
            "Tern"
        );
        // omp 自己的正常输出没有这句
        assert_eq!(
            omp_managed_by("Current version: 19.1.0\nAlready up to date"),
            ""
        );
    }

    #[test]
    fn 托管提示_管理器名带空格也认() {
        // 名字到分号为止，含空格的产品名不该被截断
        assert_eq!(
            omp_managed_by(
                "/opt/Some Tool/bin/omp is installed and kept up to date by Some Tool; update it from Some Tool."
            ),
            "Some Tool"
        );
    }

    #[test]
    fn omp_自己的输出不判成托管() {
        // 只认「is installed and kept up to date by X; update it from X」完整句式：
        // 缺任一半都说明不是托管提示，宁可漏判也不误判（误判会拦住正常更新）
        assert_eq!(omp_managed_by("omp/19.1.0"), "");
        assert_eq!(omp_managed_by("Already up to date"), "");
        assert_eq!(
            omp_managed_by("Current version: 19.1.0\nAlready up to date"),
            ""
        );
        // 只有前半句
        assert_eq!(
            omp_managed_by("/opt/x/bin/omp is installed and kept up to date by Foo"),
            ""
        );
        // 前后管理器名不一致：句式已变，不认
        assert_eq!(
            omp_managed_by(
                "/opt/x/bin/omp is installed and kept up to date by Foo; update it from Bar."
            ),
            ""
        );
        // 空串 / 纯空白
        assert_eq!(omp_managed_by(""), "");
        assert_eq!(omp_managed_by("   \n  "), "");
    }

    #[test]
    fn npm_渠道映射到_npm_install() {
        let argv = update_argv("npm", None).expect("npm channel supported");
        assert_eq!(
            argv,
            vec!["npm", "install", "-g", "@oh-my-pi/pi-coding-agent@latest"]
        );
    }

    #[test]
    fn 带目标版本时钉版本安装() {
        let argv = update_argv("npm", Some("18.4.6")).expect("npm channel supported");
        assert_eq!(
            argv,
            vec!["npm", "install", "-g", "@oh-my-pi/pi-coding-agent@18.4.6"]
        );
        // bun 的 update 不支持钉版本，有目标版本时切到 add
        let argv = update_argv("bun", Some("18.4.6")).expect("bun channel supported");
        assert_eq!(
            argv,
            vec!["bun", "add", "-g", "@oh-my-pi/pi-coding-agent@18.4.6"]
        );
        let argv = update_argv("bun", None).expect("bun channel supported");
        assert_eq!(
            argv,
            vec!["bun", "update", "-g", "@oh-my-pi/pi-coding-agent"]
        );
    }

    #[test]
    fn npm_回滚命令钉住更新前版本() {
        // npm 渠道的回滚现在还要求「这份安装确实归 npm 管」（见 omp_is_npm_managed）：
        // 独立二进制安装硬装会在 npm prefix 里造出第二份 omp，比不回滚更糟。
        // 没装 npm / 这份安装不归 npm 管的机器（CI）回滚不了，跳过——不构成本
        // 能力的反例。渠道覆盖度的断言在「回滚命令_npm_托管时才允许_npm_钉版本」。
        if !omp_is_npm_managed() {
            return;
        }
        let argv = rollback_argv("npm", "18.4.6").expect("npm rollback supported");
        assert_eq!(
            argv,
            vec!["npm", "install", "-g", "@oh-my-pi/pi-coding-agent@18.4.6"]
        );
    }

    #[test]
    fn 回滚命令_非法版本号一律拒绝() {
        // 版本号会被拼进命令行，数字与点之外一律拒绝（各渠道一视同仁）
        assert!(rollback_argv("npm", "").is_none());
        assert!(rollback_argv("npm", "18.4.6;calc").is_none());
        assert!(rollback_argv("npm", "18a4b6").is_none());
        assert!(rollback_argv("bun", "18.4.6;calc").is_none());
        assert!(rollback_argv("unknown", "18.4.6;calc").is_none());
        // 渠道覆盖度的断言在「回滚命令_bun_渠道用_bun_钉版本」与
        // 「回滚命令_npm_托管时才允许_npm_钉版本」：2026-11-01 起 bun 可用
        // `bun add -g` 钉版本、npm 系渠道按「这份安装归 npm 管」判定，都不再
        // 是一律 None。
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
        assert!(
            health_failure_detail("error: boom", "omp --version 超过 30 秒未返回")
                .starts_with("error: boom")
        );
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
        assert_eq!(
            health_failure_label("error: Failed to load pi_natives"),
            "更新后 omp 无法启动"
        );
        // 一个字都没输出（典型是探测超时）→ 只报健康检查未通过，别过度断言
        assert_eq!(health_failure_label(""), "更新后 omp 健康检查未通过");
    }

    #[test]
    fn 健康探测预算宽于安装检查() {
        // 冷启动要落位约 190MB 原生二进制；沿用 10 秒会把「慢」判成「坏」并误触发回滚
        assert!(HEALTH_PROBE_TIMEOUT > VERSION_TIMEOUT);
        assert!(HEALTH_PROBE_TIMEOUT >= Duration::from_secs(30));
    }

    #[test]
    fn version_probe_cache_reuses_within_ttl_and_refreshes_after() {
        let cache = std::sync::Mutex::new(None);
        let start = Instant::now();
        let mut calls = 0;
        let first = probe_with_cache(&cache, start, || {
            calls += 1;
            format!("omp 19.6.{calls}（退出码 Some(0)）")
        });
        assert_eq!(first, "omp 19.6.1（退出码 Some(0)）");
        let second = probe_with_cache(&cache, start + Duration::from_secs(30), || {
            calls += 1;
            format!("omp 19.6.{calls}（退出码 Some(0)）")
        });
        assert_eq!(second, first);
        assert_eq!(calls, 1);
        let third = probe_with_cache(&cache, start + VERSION_PROBE_CACHE_TTL + Duration::from_secs(1), || {
            calls += 1;
            format!("omp 19.6.{calls}（退出码 Some(0)）")
        });
        assert_eq!(third, "omp 19.6.2（退出码 Some(0)）");
        assert_eq!(calls, 2);
    }

    #[test]
    fn version_probe_cache_single_flights_concurrent_callers() {
        let cache = std::sync::Arc::new(std::sync::Mutex::new(None));
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let start = Instant::now();
        std::thread::scope(|scope| {
            let run = || {
                let cache = std::sync::Arc::clone(&cache);
                let calls = std::sync::Arc::clone(&calls);
                scope.spawn(move || {
                    probe_with_cache(&cache, start, || {
                        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(20));
                        "omp 19.6.1".to_string()
                    })
                })
            };
            let first = run();
            let second = run();
            assert_eq!(first.join().unwrap(), "omp 19.6.1");
            assert_eq!(second.join().unwrap(), "omp 19.6.1");
        });
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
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
            assert!(
                gc_argv(false, &[bad.to_string()]).is_err(),
                "不该放行 {bad}"
            );
        }
        // omp gc 确实有这些取值开关，但**故意不开前端通道**：路径类是注入面，
        // 留存策略类与本应用自己的留存概念冲突（两个策略源打架）。
        // 即便名字在白名单里，带 `=` 的形态也拒 —— 防止将来有人加了取值开关却忘了改这里。
        for bad in [
            "--agent-dir=C:\\x",
            "--retain-newest-global=10",
            "--compress-after-days=7",
            "--strip-after-days=7",
        ] {
            assert!(
                gc_argv(false, &[bad.to_string()]).is_err(),
                "不该放行 {bad}"
            );
        }
    }

    #[test]
    fn gc_白名单只含帮助里真实存在的布尔开关() {
        // 与 `omp gc --help`（v19.2.1 实测）对齐：六个布尔开关 + 我们自己追加的 --apply
        let argv = gc_argv(
            true,
            &[
                "--blobs".into(),
                "--archive".into(),
                "--wal".into(),
                "--stale".into(),
                "--compress".into(),
                "--strip".into(),
            ],
        )
        .expect("全选");
        assert_eq!(
            argv,
            vec![
                "omp",
                "gc",
                "--blobs",
                "--archive",
                "--wal",
                "--stale",
                "--compress",
                "--strip",
                "--apply"
            ]
        );
    }

    /* ---------- omp commit 的 argv ---------- */

    #[test]
    fn commit_恒带_dry_run_且不带_push() {
        let argv = commit_argv(None);
        // --dry-run 是硬约束：不带它 omp 会改 CHANGELOG 并真的提交
        assert_eq!(
            argv,
            vec![
                "omp".to_string(),
                "commit".to_string(),
                "--dry-run".to_string()
            ]
        );
        // 更不能带 --push：GUI 侧只填文本框，推送由用户在面板里点
        assert!(!argv.iter().any(|item| item == "--push"));
        assert!(!argv
            .iter()
            .any(|item| item == "--no-changelog" || item == "--legacy"));
    }

    #[test]
    fn commit_放行合法模型名_拒绝注入形态() {
        assert_eq!(
            commit_argv(Some("zhipu-coding-plan/glm-5.3-flash:high")),
            vec![
                "omp",
                "commit",
                "--dry-run",
                "--model",
                "zhipu-coding-plan/glm-5.3-flash:high"
            ]
        );
        // cmd /C 的注入面：一个模型名里带 & | " 空格就足以在 Windows 上拼出第二条命令。
        // 非法值不报错而是**静默丢弃**（退回 omp 全局默认模型），GUI 才不会因
        // 一个非法模型名整条功能不可用。
        for bad in [
            "a & calc", "a | calc", "a\"b", "a b", "a;b", "a`b", "a%PATH%b",
        ] {
            assert_eq!(
                commit_argv(Some(bad)),
                vec!["omp", "commit", "--dry-run"],
                "不该放行 {bad}"
            );
        }
        // 空/纯空白等价于不传
        assert_eq!(commit_argv(Some("  ")), vec!["omp", "commit", "--dry-run"]);
    }

    /// 回归：`run_quiet` 的 argv[0] 是**程序名**，不能整体加引号。
    ///
    /// 曾经的 bug：整个 argv 都交给 `push_cmd_arg`，生成 `cmd /C "echo" "x"`。
    /// cmd 对首个引号段做特殊处理，把 `"echo" "x"` 连成一个不存在的可执行名，
    /// 退出码 1 报「不是内部或外部命令」——Windows 上 omp 更新 / 存储回收 /
    /// 生成提交信息三个入口全部恒定失败。
    ///
    /// 用 cmd 内建的 `echo` 做被测程序。**不要用 `where`**：`where "cmd.exe"`（模式带引号）
    /// 本身就返回 1（实测 Windows 10.0.26300），会把「参数逐个加引号」误判成
    /// 「程序名被加引号」——参数加引号是必须的元字符防护。
    #[cfg(target_os = "windows")]
    #[test]
    fn run_quiet_keeps_program_name_unquoted() {
        let (code, output) = run_quiet(
            &["echo", "guard-probe"],
            Duration::from_secs(20),
            None,
            "测试",
        )
        .expect("echo 应能启动");
        assert_eq!(
            code,
            Some(0),
            "程序名被整体加引号时 cmd 找不到该命令（退出码 1）"
        );
        assert!(
            output.contains("guard-probe"),
            "命令应真的执行并输出：{output}"
        );
    }

    /* ---------- 类 Unix：PATH 兜底定位（GUI 会话不加载 shell 启动文件） ---------- */

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn 兜底目录_nvm_多版本时高版本优先() {
        let root = std::env::temp_dir().join("omp_env_test_fallback_dirs");
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("home");
        let nvm = root.join("nvm");
        for version in ["v18.20.4", "v24.18.0", "v9.9.9"] {
            std::fs::create_dir_all(nvm.join("versions").join("node").join(version).join("bin"))
                .expect("建 nvm 版本目录");
        }
        let dirs = fallback_omp_dirs_unix_with(&home, &nvm);
        let nvm_bins: Vec<&PathBuf> = dirs.iter().filter(|d| d.starts_with(&nvm)).collect();
        assert_eq!(nvm_bins.len(), 3, "三个 nvm 版本目录都应入选");
        // 点分数字段比大小：字符串比会把 v9 排到 v18/v24 之后
        assert_eq!(
            nvm_bins[0],
            &nvm.join("versions")
                .join("node")
                .join("v24.18.0")
                .join("bin")
        );
        assert_eq!(
            nvm_bins[1],
            &nvm.join("versions")
                .join("node")
                .join("v18.20.4")
                .join("bin")
        );
        assert_eq!(
            nvm_bins[2],
            &nvm.join("versions").join("node").join("v9.9.9").join("bin")
        );
        // 其余已知目录按序兜底
        assert!(dirs.contains(&home.join(".bun").join("bin")));
        assert!(dirs.contains(&home.join(".npm-global").join("bin")));
        assert!(dirs.contains(&home.join(".local").join("bin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn 兜底目录_nvm_不存在时只用其余已知目录() {
        let root = std::env::temp_dir().join("omp_env_test_fallback_no_nvm");
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("home");
        let dirs = fallback_omp_dirs_unix_with(&home, &root.join("没有这个 nvm"));
        assert_eq!(
            dirs,
            vec![
                home.join(".bun").join("bin"),
                home.join(".npm-global").join("bin"),
                home.join(".local").join("bin"),
                PathBuf::from("/usr/local/bin"),
            ]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn 可执行判定_要常规文件加执行位() {
        let dir = std::env::temp_dir().join("omp_env_test_exec_bit");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建目录");
        let exe = dir.join("omp");
        std::fs::write(&exe, "#!/bin/sh\n").expect("写文件");
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o644))
                .expect("去执行位");
            assert!(!is_executable_file(&exe), "无执行位不算可执行");
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755))
                .expect("加执行位");
        }
        assert!(is_executable_file(&exe));
        assert!(!is_executable_file(&dir.join("不存在的文件")));
        assert!(!is_executable_file(&dir), "目录不算可执行");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn run_quiet_经_path_覆盖找到_PATH_外的命令() {
        // GUI 会话里 omp 不在进程 PATH 上：locate_omp 兜底命中后把所在目录并进
        // PATH 覆盖，run_quiet 必须注入覆盖再 spawn。漏注入就是用户看到的
        // 「启动更新命令失败：没有那个文件或目录 (os error 2)」——检测走 spawn_omp
        // （有注入）所以正常，唯独 run_quiet 这条链没走覆盖。
        // 探针名取进程 PATH 里肯定没有的，确保只有覆盖注入才能找到它。
        let probe = "omp_env_path_probe";
        let dir = std::env::temp_dir().join("omp_env_test_run_quiet_path");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建目录");
        let script = dir.join(probe);
        std::fs::write(&script, "#!/bin/sh\necho override-ok\n").expect("写探针脚本");
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
                .expect("加执行位");
        }

        let _guard = crate::omp_bin::path_override_lock();
        // 覆盖值必须是「进程 PATH + 探针目录」的**超集**，不能是裸目录：
        // apply_path_override 对子进程是整体替换 PATH，并行测试里别的用例
        // 正经 run_quiet 跑 npm/bun 探盘时会被裸目录闪瞎（ENOENT）——
        // npm_回滚命令钉住更新前版本 随机 panic 就是这个 race（2026-11-15
        // 实测：全量套件约五成概率挂、单线程必过；该用例守卫与
        // rollback_argv 内部各跑一次 `npm root -g`，两次之间覆盖被换掉）。
        // 超集语义下探针依然只有覆盖注入才找得到（进程 PATH 里没有它），
        // 断言强度不变。
        let override_path = match std::env::var_os("PATH") {
            Some(base) if !base.is_empty() => {
                let mut merged = std::ffi::OsString::from(base);
                merged.push(":");
                merged.push(dir.as_os_str());
                merged
            }
            _ => dir.as_os_str().to_os_string(),
        };
        crate::omp_bin::set_path_override(Some(override_path.to_string_lossy().into_owned()));
        let result = run_quiet(&[probe], Duration::from_secs(20), None, "测试");
        crate::omp_bin::set_path_override(None);
        drop(_guard);

        let (code, output) = result.expect("覆盖内的命令应能启动");
        assert_eq!(code, Some(0));
        assert!(output.contains("override-ok"), "实际输出：{output}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /* ---------- bun 下限保障 / 回滚 / 安装损坏（2026-11-01 更新事故） ---------- */

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn bun_版本号解析() {
        assert_eq!(parse_bun_version("1.4.4"), Some((1, 4, 4)));
        assert_eq!(parse_bun_version("1.4.4+abcdef"), Some((1, 4, 4)));
        assert_eq!(parse_bun_version("  2.0.1\n"), Some((2, 0, 1)));
        assert_eq!(parse_bun_version("10.20.30"), Some((10, 20, 30)));
        // 缺段 / 非数字 / 空串都按解析失败（调用方按「可能太旧」处理）
        assert_eq!(parse_bun_version("1.4"), None);
        assert_eq!(parse_bun_version("v1.4.4"), None);
        assert_eq!(parse_bun_version(""), None);
    }

    #[test]
    fn 回滚命令_版本号含非法字符时拒绝() {
        // 版本号会拼进命令行：除数字与点外一律拒绝，宁可退回渠道默认
        assert_eq!(rollback_argv("npm", "18.1.18; rm -rf /"), None);
        assert_eq!(rollback_argv("npm", ""), None);
        assert_eq!(rollback_argv("npm", "latest"), None);
    }

    #[test]
    fn 回滚命令_bun_渠道用_bun_钉版本() {
        assert_eq!(
            rollback_argv("bun", "18.1.18"),
            Some(vec![
                "bun".to_string(),
                "add".to_string(),
                "-g".to_string(),
                "@oh-my-pi/pi-coding-agent@18.1.18".to_string(),
            ])
        );
    }

    #[test]
    fn 回滚命令_npm_托管时才允许_npm_钉版本() {
        // npm 系渠道（npm / unknown / script）统一走「这份安装归 npm 管」校验：
        // 独立二进制安装硬装会在 npm prefix 里造出第二份 omp，比不回滚更糟。
        // 没装 npm 的机器（CI）跳过，不构成本能力的反例。
        if !omp_is_npm_managed() {
            return;
        }
        for channel in ["npm", "unknown", "script"] {
            assert_eq!(
                rollback_argv(channel, "18.1.18"),
                Some(vec![
                    "npm".to_string(),
                    "install".to_string(),
                    "-g".to_string(),
                    "@oh-my-pi/pi-coding-agent@18.1.18".to_string(),
                ]),
                "渠道 {channel} 在 npm 托管下应能回滚"
            );
        }
        // brew / nix / mise 不归 npm 管，仍不回滚
        assert_eq!(rollback_argv("brew", "18.1.18"), None);
        assert_eq!(rollback_argv("nix", "18.1.18"), None);
        assert_eq!(rollback_argv("mise", "18.1.18"), None);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn 安装损坏检测_包在但_bin_不在() {
        let root = std::env::temp_dir().join("omp_env_test_corruption_npm");
        let _ = std::fs::remove_dir_all(&root);
        let bin = root.join("bin");
        let package = root.join("lib").join(OMP_PACKAGE_DIR);
        std::fs::create_dir_all(&package).expect("建包目录");
        std::fs::write(package.join("package.json"), "{}").expect("写 package.json");
        std::fs::create_dir_all(&bin).expect("建 bin 目录");

        // bin 里没有 omp：包在 → 损坏，返回包目录
        assert_eq!(
            omp_install_corruption_in(&[bin.clone()], None),
            Some(package.clone())
        );

        // bin 里放上可执行 omp：不坏
        let omp = bin.join("omp");
        std::fs::write(&omp, "#!/bin/sh\n").expect("写 omp");
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&omp, std::fs::Permissions::from_mode(0o755))
                .expect("加执行位");
        }
        assert_eq!(omp_install_corruption_in(&[bin.clone()], None), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn 安装损坏检测_没有包目录不算损坏() {
        let root = std::env::temp_dir().join("omp_env_test_corruption_empty");
        let _ = std::fs::remove_dir_all(&root);
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).expect("建 bin 目录");
        // 从来没装过：不是「损坏」，别把用户引去重装
        assert_eq!(omp_install_corruption_in(&[bin.clone()], None), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn 安装损坏检测_认_bun_全局布局() {
        let root = std::env::temp_dir().join("omp_env_test_corruption_bun");
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join("home");
        let bin = home.join(".bun").join("bin");
        let package = home
            .join(".bun")
            .join("install")
            .join("global")
            .join("node_modules")
            .join(OMP_PACKAGE_DIR);
        std::fs::create_dir_all(&package).expect("建 bun 全局包目录");
        std::fs::write(package.join("package.json"), "{}").expect("写 package.json");
        std::fs::create_dir_all(&bin).expect("建 .bun/bin");

        assert_eq!(
            omp_install_corruption_in(&[bin.clone()], Some(&home)),
            Some(package.clone())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn spawn_enoent_提示_只对_NotFound_生效() {
        // 其它错误（权限等）不猜「装坏了」；NotFound 也要真的损坏才给提示
        assert!(
            spawn_enoent_hint(&std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                .is_empty()
        );
        // 本机 omp 装好的情况下NotFound也不该给提示（没有损坏现场）
        assert!(spawn_enoent_hint(&std::io::Error::from(std::io::ErrorKind::NotFound)).is_empty());
    }
}
