// 仓库 git 操作：状态 / 暂存 / 提交 / 分支 / 拉取 / 历史。
//
// 全量 spawn 本机真实 git 可执行文件，不引 libgit2/gix：换来零新增原生编译依赖，
// 且凭证助手、用户自配 hooks、ssh agent 的行为与用户自己在终端里敲 git 完全一致。
//
// 解析一律走 `-z`（NUL 分隔）。不加 -z 时 core.quotePath 默认会把非 ASCII 路径
// C 引用成八进制转义（`文档.md` → `"\346\226\207..."`），含换行的文件名还会破坏
// 按行切分；-z 两个问题一起解决。代价是重命名记录的路径占两个 NUL 字段，
// 且 status 与 numstat 两处的字段顺序相反（见 parse_rename_order 注释）。
//
// 所有命令都是阻塞进程 IO，按 crate 约定走 spawn_blocking，不占主线程。

use std::collections::HashMap;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::agent::AgentRegistry;
use crate::omp_bin::kill_process_tree;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// 只读命令（status/log/for-each-ref/rev-parse）：大仓库 status 偏慢，给 15s
const READ_TIMEOUT: Duration = Duration::from_secs(15);
/// 写命令（add/commit/switch）：会触发 hooks 与 index 锁，给 60s
const WRITE_TIMEOUT: Duration = Duration::from_secs(60);
/// 拉取：走网络 + 可能触发 pre-merge hook，给 5min
const NETWORK_TIMEOUT: Duration = Duration::from_secs(300);
/// 推送：pre-push hook 可能跑完整测试流水线，10min 才不算误杀
const PUSH_TIMEOUT: Duration = Duration::from_secs(600);
/// 合并 / 变基：大仓库重放几十个提交可能超过普通写命令的 60s
const OPERATION_TIMEOUT: Duration = Duration::from_secs(180);
/// 检查点快照：大仓库全量 `git add -A` 在 Windows 上常超过普通写命令的 60s
const CHECKPOINT_TIMEOUT: Duration = Duration::from_secs(180);
/// stdout 采集上限。status 在超大仓库可能上百 MB，截断比撑爆内存合理
const MAX_STDOUT_BYTES: usize = 8 * 1024 * 1024;
/// 单个 diff 正文回给前端的行数上限：超出只给头部并标记 truncated
const MAX_DIFF_LINES: usize = 2000;
/// 统计未跟踪文件行数的单文件读取上限
const UNTRACKED_STAT_MAX_BYTES: usize = 1024 * 1024;
/// 统计未跟踪行数的总预算与文件数上限：build 目录动辄上万个未跟踪文件。
/// 阈值压得低是性能取舍——`git_status` 每 20s 被多个面板调用一次，
/// 为几千个刚生成的文件逐个 open 会把面板拖到秒级；超限文件只是不显示行数。
const UNTRACKED_STAT_TOTAL_BYTES: usize = 4 * 1024 * 1024;
const UNTRACKED_STAT_MAX_FILES: usize = 300;
/// 错误回显上限：git 的报错可能很长，UI 里只给个可读的摘要
const MAX_STDERR_CHARS: usize = 4000;
/// 单次历史分页上限
const MAX_LOG_LIMIT: usize = 200;

/// 会被 git 从父进程环境继承的「当前仓库」变量。
/// 应用自身不带这些，但 omp 会话/pre-push hook 可能经由进程环境把它们注入回来，
/// 一旦残留就会串仓：在 A 仓库面板里执行 git 却落在 B 仓库上。
const GIT_LOCAL_ENV_VARS: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
    "GIT_CEILING_DIRECTORIES",
    "GIT_GRAFT_FILE",
    "GIT_REPLACE_REF_BASE",
    "GIT_SHALLOW_FILE",
    "GIT_IMPLICIT_WORK_TREE",
];

/// merge/rebase/cherry-pick 进行中的标记位。
/// 不靠 `git status` 的文案判断：这些提示语在各 git 版本上措辞并不一致。
const OPERATION_MARKERS: &[(&str, &str)] = &[
    ("MERGE_HEAD", "merge"),
    ("CHERRY_PICK_HEAD", "cherry-pick"),
    ("REVERT_HEAD", "revert"),
    ("REBASE_HEAD", "rebase"),
    ("BISECT_LOG", "bisect"),
    ("rebase-merge", "rebase"),
    ("rebase-apply", "rebase"),
];

// ---------------------------------------------------------------- 数据结构

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    /// 仓库根相对路径（与 `status -z` 输出一致）
    pub path: String,
    /// 重命名的原路径
    pub original_path: Option<String>,
    /// modified | added | deleted | renamed
    pub kind: String,
    /// staged | unstaged | untracked | conflicted
    pub section: String,
    pub added: i64,
    pub removed: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// 工作区所在目录不是 git 仓库（不是错误，是正常空态）
    pub is_repository: bool,
    /// 本机找不到 git 可执行文件
    pub git_available: bool,
    pub repo_root: String,
    /// None = detached HEAD
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub detached: bool,
    pub ahead: i64,
    pub behind: i64,
    /// merge/rebase/cherry-pick 等进行中（有未完成的仓库状态时禁止切分支）
    pub operation: Option<String>,
    /// 未配置 user.name / user.email，提交必失败，提前告诉前端
    pub identity_configured: bool,
    pub changes: Vec<GitFileChange>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchEntry {
    /// 本地分支为短名（`main`），远程分支为 `remote/short`（`origin/main`）
    pub name: String,
    /// local | remote
    pub kind: String,
    pub is_current: bool,
    pub upstream: Option<String>,
    pub commit: Option<String>,
    pub timestamp: Option<i64>,
    /// 领先上游的提交数；远程分支没有可比对象，恒 0
    pub ahead: i64,
    /// 落后上游的提交数；远程分支没有可比对象，恒 0
    pub behind: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLogEntry {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub author_email: String,
    /// author 时间（epoch 秒）
    pub timestamp: i64,
    /// 提交人（committer）：与 author 可能不同（rebase / cherry-pick 会改）
    pub committer: String,
    pub committer_timestamp: i64,
    pub subject: String,
    /// 正文（不含首行）；可能多行
    pub body: String,
    /// `HEAD -> main` / `tag: v1.0` 里的引用名
    pub refs: Vec<String>,
    /// 父提交 hash：泳道图靠它判断分叉与合并
    pub parents: Vec<String>,
}

/// 单个提交改动的文件
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFile {
    pub path: String,
    pub added: i64,
    pub removed: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLogPage {
    pub commits: Vec<GitLogEntry>,
    /// 多取一条判出来的「还有更多」
    pub has_more: bool,
}

/// 写操作的统一结果：命令失败不抛错，交前端展示 git 自己的报错
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommandOutput {
    pub ok: bool,
    pub output: String,
    pub exit_code: Option<i32>,
}

/// 单文件 diff
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffResult {
    pub path: String,
    /// patch | empty | binary | truncated | unavailable
    pub availability: String,
    /// unified diff 正文
    pub patch: String,
    pub added: i64,
    pub removed: i64,
    /// 解析不出原因时给 UI 一句话说明
    pub summary: String,
}

// ---------------------------------------------------------------- 进程执行

struct GitOutput {
    code: Option<i32>,
    stdout: String,
    stderr: String,
    /// 输出超上限被截断：解析结果不可信，调用方必须当失败处理
    truncated: bool,
}

fn truncate_chars(value: String, cap: usize) -> String {
    if value.chars().count() <= cap {
        return value;
    }
    let mut out: String = value.chars().take(cap).collect();
    out.push('…');
    out
}

/// 在 PATH 与常见安装位置里找 git 可执行文件，进程内缓存一次。
///
/// 不额外 spawn `git --version` 探测：直接在 PATH 的每个目录里找文件，
/// 省掉每个候选一次进程创建（最坏 3 次 × 3s 超时）。
static GIT_BINARY: LazyLock<RwLock<Option<String>>> = LazyLock::new(|| RwLock::new(None));

/// 便携 Git 安装成功后登记；失败不缓存，下一次查询可重试。
pub(crate) fn register_portable_git(path: String) {
    if let Ok(mut cached) = GIT_BINARY.write() {
        *cached = Some(path);
    }
}

fn resolve_git_binary() -> Option<String> {
    if let Ok(cached) = GIT_BINARY.read() {
        if let Some(path) = cached.as_ref() {
            return Some(path.clone());
        }
    }
    let discovered = (|| {
        if let Some(configured) = std::env::var_os("OMP_DESKTOP_GIT") {
            let path = PathBuf::from(&configured);
            if path.is_file() {
                return Some(path.to_string_lossy().into_owned());
            }
        }
        if let Some(path_value) = std::env::var_os("PATH") {
            for directory in std::env::split_paths(&path_value) {
                // Windows 上 git 恒为真二进制；POSIX 安装同名无扩展名
                for name in ["git.exe", "git"] {
                    let candidate = directory.join(name);
                    if candidate.is_file() {
                        return Some(candidate.to_string_lossy().into_owned());
                    }
                }
            }
        }
        // PATH 里没有（例如 git 装在自定义目录后 PATH 被会话环境覆盖）
        let mut extras: Vec<PathBuf> = Vec::new();
        for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Some(base) = std::env::var_os(key) {
                let root = PathBuf::from(base).join("Git");
                extras.push(root.join("cmd").join("git.exe"));
                extras.push(root.join("bin").join("git.exe"));
            }
        }
        // 应用私有运行时只作兜底，不覆盖用户 PATH 或显式配置的 Git。
        if let Ok(config) = std::env::var("APPDATA") {
            let portable = Path::new(&config)
                .join("com.argustang.ompdesktop")
                .join("portable-git")
                .join("2.56.1.2")
                .join("cmd")
                .join("git.exe");
            if portable.is_file() {
                return Some(portable.to_string_lossy().into_owned());
            }
        }
        extras
            .into_iter()
            .find(|candidate| candidate.is_file())
            .map(|found| found.to_string_lossy().into_owned())
    })();
    if discovered.is_some() {
        if let Ok(mut cached) = GIT_BINARY.write() {
            *cached = discovered.clone();
        }
    }
    discovered
}

fn git_command() -> Result<Command, String> {
    let binary = resolve_git_binary()
        .ok_or("未找到 git，请在 Git 面板安装便携 Git，或安装 Git for Windows 并加入 PATH")?;
    let mut command = Command::new(binary);
    // GUI 进程拉起控制台子进程会闪黑窗，与 spawn_omp 同一口径压制
    #[cfg(target_os = "windows")]
    command.creation_flags(0x0800_0000);
    for name in GIT_LOCAL_ENV_VARS {
        command.env_remove(name);
    }
    // 只读命令别去抢 index 锁，否则会和用户终端里的 git 互相等待
    command.env("GIT_OPTIONAL_LOCKS", "0");
    command.env("GIT_PAGER", "cat");
    command.env("GIT_FLUSH", "1");
    // GUI 没有可交互的终端：rebase --continue / merge --continue 需要编辑提交信息时，
    // 默认编辑器会挂在无 tty 的子进程里。true 让 git 直接沿用原信息。
    command.env("GIT_EDITOR", "true");
    command.env("GIT_SEQUENCE_EDITOR", "true");
    Ok(command)
}

/// 读满上限就置位标记并停止累积：让调用方能立刻杀掉仍在写管道的进程，
/// 否则 read 线程会一直挂在 EOF 上，join 不回来。
fn read_capped<R: Read>(mut pipe: R, cap: usize, capped: Arc<AtomicBool>) -> (Vec<u8>, bool) {
    let mut out: Vec<u8> = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    let mut truncated = false;
    loop {
        match pipe.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() + n > cap {
                    out.extend_from_slice(&buf[..cap.saturating_sub(out.len())]);
                    truncated = true;
                    capped.store(true, Ordering::Relaxed);
                    break;
                }
                out.extend_from_slice(&buf[..n]);
            }
        }
    }
    (out, truncated)
}

fn run_git(args: &[String], cwd: &Path, timeout: Duration) -> Result<GitOutput, String> {
    run_git_env(args, cwd, timeout, &[])
}

fn run_git_env(
    args: &[String],
    cwd: &Path,
    timeout: Duration,
    envs: &[(&str, &str)],
) -> Result<GitOutput, String> {
    if args.is_empty() {
        return Err("git 命令为空".to_string());
    }
    let mut command = git_command()?;
    // git_command 已清掉继承来的 GIT_* 变量；这里设置的是本命令显式需要的
    // （检查点用独立 index），因此必须放在清除之后。
    for (key, value) in envs {
        command.env(key, value);
    }
    let mut child = command
        .args(args)
        .current_dir(cwd)
        // stdin 置空：git 弹用户名/密码时立刻 EOF 失败，而不是挂到超时
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("启动 git 失败：{err}"))?;

    let capped = Arc::new(AtomicBool::new(false));
    // 必须先起读线程再轮询：管道写满会让子进程阻塞在 write，导致永远等不到退出
    let stdout_handle = child.stdout.take().map(|pipe| {
        let flag = Arc::clone(&capped);
        std::thread::spawn(move || read_capped(pipe, MAX_STDOUT_BYTES, flag))
    });
    let stderr_handle = child.stderr.take().map(|pipe| {
        let flag = Arc::clone(&capped);
        std::thread::spawn(move || read_capped(pipe, MAX_STDOUT_BYTES, flag))
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        if capped.load(Ordering::Relaxed) {
            kill_process_tree(&mut child);
            return Err(format!(
                "git 输出超过 {} MB 上限，已终止",
                MAX_STDOUT_BYTES / 1024 / 1024
            ));
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    // 树杀：git 可能已经 fork 出 gpg / ssh / hook 子进程
                    kill_process_tree(&mut child);
                    return Err(format!(
                        "git 命令超时（超过 {} 秒），已终止",
                        timeout.as_secs()
                    ));
                }
                // 10ms 而不是 60ms：线程空转代价远小于每个命令白等 60ms 的固定延迟，
                // status 一次连发 4 个 git 进程时这段延迟会叠加到两百毫秒以上。
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => return Err(format!("等待 git 命令失败：{err}")),
        }
    };

    let (stdout, out_truncated) = stdout_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_else(|| (Vec::new(), false));
    let (stderr, err_truncated) = stderr_handle
        .and_then(|handle| handle.join().ok())
        .unwrap_or_else(|| (Vec::new(), false));

    Ok(GitOutput {
        code: status.code(),
        // git 的路径与提交信息在 Windows 上也走 UTF-8（-z 不做引号转义）
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: truncate_chars(
            String::from_utf8_lossy(&stderr)
                .into_owned()
                .trim()
                .to_string(),
            MAX_STDERR_CHARS,
        ),
        truncated: out_truncated || err_truncated,
    })
}

/// 成功时拿 stdout；失败时把 git 自己的报错带上——它们的信息量远高于自造文案
fn run_git_text(args: &[String], cwd: &Path, timeout: Duration) -> Result<String, String> {
    let output = run_git(args, cwd, timeout)?;
    // 截断的输出不能拿去解析：status 少一半记录 = 面板谎报「工作区干净」
    if output.truncated {
        return Err("git 输出超出上限，结果不完整".to_string());
    }
    if output.code == Some(0) {
        return Ok(output.stdout);
    }
    Err(git_failure(args, &output))
}

fn git_failure(args: &[String], output: &GitOutput) -> String {
    let command = args.join(" ");
    if !output.stderr.is_empty() {
        return output.stderr.clone();
    }
    match output.code {
        Some(code) => format!("`git {command}` 退出码 {code}"),
        None => format!("`git {command}` 被信号中断"),
    }
}

/// 写操作结果：失败也返回 Ok，把 git 报错原样交给前端展示
fn run_git_mutation(
    args: &[String],
    cwd: &Path,
    timeout: Duration,
) -> Result<GitCommandOutput, String> {
    log::info!("git 命令：{}（cwd={}）", args.join(" "), cwd.display());
    match run_git(args, cwd, timeout) {
        Ok(output) => {
            let mut ok = output.code == Some(0);
            let text = if output.truncated {
                ok = false;
                format!(
                    "git 输出超过 {} MB 上限，结果可能不完整",
                    MAX_STDOUT_BYTES / 1024 / 1024
                )
            } else if output.stdout.trim().is_empty() {
                output.stderr.clone()
            } else {
                let mut text = output.stdout.trim().to_string();
                if !output.stderr.is_empty() {
                    text.push('\n');
                    text.push_str(&output.stderr);
                }
                text
            };
            if !ok {
                log::warn!("git 命令失败：{} exit={:?}", args.join(" "), output.code);
            }
            Ok(GitCommandOutput {
                ok,
                output: truncate_chars(text, MAX_STDERR_CHARS),
                exit_code: output.code,
            })
        }
        Err(err) => Ok(GitCommandOutput {
            ok: false,
            output: err,
            exit_code: None,
        }),
    }
}

// ---------------------------------------------------------------- 仓库定位

fn args_of(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}

/// 工作区路径校验：必须是非空**绝对**路径且为已存在目录。
/// 与 context_files::project_root 同一口径——Tauri 命令参数对前端不可信。
fn project_root(cwd: Option<&str>) -> Result<PathBuf, String> {
    let cwd = cwd
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("请先打开一个项目")?;
    let path = PathBuf::from(cwd);
    if !path.is_absolute() {
        return Err(format!("工作区必须是绝对路径：{cwd}"));
    }
    if !path.is_dir() {
        return Err(format!("工作区目录不存在或不可访问：{cwd}"));
    }
    Ok(path)
}

struct RepoLocation {
    root: PathBuf,
    git_dir: PathBuf,
}

fn locate_repo(cwd: &Path) -> Result<RepoLocation, String> {
    let output = run_git(
        &args_of(&["rev-parse", "--show-toplevel", "--absolute-git-dir"]),
        cwd,
        READ_TIMEOUT,
    )?;
    if output.code != Some(0) {
        return Err(git_failure(&args_of(&["rev-parse"]), &output));
    }
    let mut lines = output.stdout.lines().filter(|line| !line.trim().is_empty());
    let root = lines
        .next()
        .map(|line| PathBuf::from(line.trim()))
        .ok_or("无法定位仓库根目录")?;
    let git_dir = lines
        .next()
        .map(|line| PathBuf::from(line.trim()))
        .ok_or("无法定位 .git 目录")?;
    Ok(RepoLocation { root, git_dir })
}

/// 回传前端的仓库根要与会话目录同一拼写。
///
/// `git rev-parse --show-toplevel` 给的是解析后的真实路径；会话目录经目录联接访问时
/// （`~/.omp` 迁移后的独立工作树就是这种形态）两者拼写不同，前端按前缀换算路径会
/// 整体落空，Git 面板与文件树的变更标记变空。两侧都解析后确认会话目录在仓库内，
/// 再按会话目录的拼写把仓库根拼回来。
fn repo_root_in_cwd_spelling(cwd: &Path, root: &Path) -> PathBuf {
    let depth = cwd
        .canonicalize()
        .ok()
        .zip(root.canonicalize().ok())
        .and_then(|(real_cwd, real_root)| {
            real_cwd
                .strip_prefix(real_root)
                .ok()
                .map(|suffix| suffix.components().count())
        });
    // 会话目录比仓库根深几层是已知的：从它向上数同样的层数，就是仓库根在会话目录拼写下的样子
    depth
        .and_then(|depth| cwd.ancestors().nth(depth))
        .unwrap_or(root)
        .to_path_buf()
}

/// git 登记的工作树路径是否就是 `path_key` 指的那一个。
///
/// 登记路径可能是迁移前的字面路径（`~/.omp` 变成联接后与解析出的真实路径拼写不同），
/// 所以先解析再比；目录已被手工删掉解析不了时，字面不同就是不匹配。
fn worktree_entry_matches(entry_path: &str, path_key: &str) -> bool {
    if worktree_path_key(entry_path) == path_key {
        return true;
    }
    std::fs::canonicalize(entry_path)
        .map(|real| worktree_path_key(&real.to_string_lossy()) == path_key)
        .unwrap_or(false)
}

fn empty_status(cwd: &Path, git_available: bool, is_repository: bool) -> GitStatus {
    GitStatus {
        is_repository,
        git_available,
        repo_root: cwd.to_string_lossy().into_owned(),
        branch: None,
        upstream: None,
        detached: false,
        ahead: 0,
        behind: 0,
        operation: None,
        identity_configured: false,
        changes: Vec::new(),
    }
}

// ---------------------------------------------------------------- 解析

/// 取第 n 个空格之后的内容（路径本身可能含空格，不能按空白切）
fn tail_after_spaces(value: &str, spaces: usize) -> Option<&str> {
    let mut seen = 0usize;
    for (index, byte) in value.bytes().enumerate() {
        if byte == b' ' {
            seen += 1;
            if seen == spaces {
                return Some(&value[index + 1..]);
            }
        }
    }
    None
}

struct RawEntry {
    /// porcelain v2 的记录类型：'1' | '2' | 'u' | '?'
    tag: char,
    /// 两列状态码，如 "MM" / "R."
    xy: String,
    path: String,
    original_path: Option<String>,
}

struct RawStatus {
    branch: Option<String>,
    detached: bool,
    upstream: Option<String>,
    ahead: i64,
    behind: i64,
    entries: Vec<RawEntry>,
}

/// 解析 `git status --porcelain=v2 --branch -z`。
///
/// 字段数按记录类型各不相同，写死每种类型「路径之前有几个字段」：
/// - `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>` → 7
/// - `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>` → 8，且**下一个字段是原路径**
/// - `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>` → 9
/// - `? <path>` → 1
fn parse_status(raw: &str) -> RawStatus {
    let mut parsed = RawStatus {
        branch: None,
        detached: false,
        upstream: None,
        ahead: 0,
        behind: 0,
        entries: Vec::new(),
    };
    let fields: Vec<&str> = raw.split('\0').collect();
    let mut index = 0usize;
    while index < fields.len() {
        let field = fields[index];
        index += 1;
        if field.is_empty() {
            continue;
        }
        if let Some(rest) = field.strip_prefix("# branch.head ") {
            let name = rest.trim();
            if name == "(detached)" {
                parsed.detached = true;
            } else {
                parsed.branch = Some(name.to_string());
            }
            continue;
        }
        if let Some(rest) = field.strip_prefix("# branch.upstream ") {
            let name = rest.trim();
            if !name.is_empty() {
                parsed.upstream = Some(name.to_string());
            }
            continue;
        }
        if let Some(rest) = field.strip_prefix("# branch.ab ") {
            let mut parts = rest.split_whitespace();
            parsed.ahead = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
            parsed.behind = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
            continue;
        }
        if field.starts_with('#') {
            continue;
        }

        let Some((tag, rest)) = field.split_once(' ') else {
            continue;
        };
        let Some(tag) = tag.chars().next() else {
            continue;
        };
        // XY 是紧跟记录类型之后的定长两列（".M" / "MM" / "R."），
        // 必须从 rest 取——类型标记本身只有 "1"/"2"/"u"/"?" 一个字符
        let xy: String = rest.chars().take(2).collect();
        let spaces = match tag {
            '1' => 7,
            '2' => 8,
            'u' => 9,
            '?' => 1,
            _ => continue,
        };
        if tag == '?' {
            parsed.entries.push(RawEntry {
                tag,
                xy,
                path: rest.to_string(),
                original_path: None,
            });
            continue;
        }
        let Some(path) = tail_after_spaces(rest, spaces) else {
            continue;
        };
        // parse_rename_order: status 的 2 记录里「新路径在表头、原路径是下一个 NUL 字段」，
        // 与 numstat 的顺序正好相反（那里是原路径在前）
        let original_path = if tag == '2' {
            let next = fields.get(index).copied().unwrap_or("").to_string();
            index += 1;
            if next.is_empty() {
                None
            } else {
                Some(next)
            }
        } else {
            None
        };
        parsed.entries.push(RawEntry {
            tag,
            xy,
            path: path.to_string(),
            original_path,
        });
    }
    parsed
}

/// 解析 `git diff --numstat -z`，返回「路径 → (新增行, 删除行)」。
///
/// parse_rename_order: 重命名/复制时第三个字段为空，原路径与新路径各占一个 NUL 字段，
/// 且**顺序与 status 的 2 记录相反**（这里原路径在前）。二进制文件增删给 `-`，按 0 计。
fn parse_numstat(raw: &str) -> HashMap<String, (i64, i64)> {
    let mut stats = HashMap::new();
    let fields: Vec<&str> = raw.split('\0').collect();
    let mut index = 0usize;
    while index < fields.len() {
        let field = fields[index];
        index += 1;
        if field.is_empty() {
            continue;
        }
        let mut parts = field.splitn(3, '\t');
        let added = parts.next().unwrap_or("");
        let removed = parts.next().unwrap_or("");
        let path = parts.next().unwrap_or("");
        let (key, consumed) = if path.is_empty() {
            let renamed = fields.get(index + 1).copied().unwrap_or("").to_string();
            index += 2;
            (renamed, 2)
        } else {
            (path.to_string(), 0)
        };
        let _ = consumed;
        if key.is_empty() {
            continue;
        }
        stats.insert(
            key,
            (
                added.trim().parse::<i64>().unwrap_or(0),
                removed.trim().parse::<i64>().unwrap_or(0),
            ),
        );
    }
    stats
}

fn kind_from_code(code: char) -> &'static str {
    match code {
        'A' => "added",
        'D' => "deleted",
        'R' | 'C' => "renamed",
        _ => "modified",
    }
}

/// 同一文件可能同时有已暂存与未暂存改动（`MM`），拆成两条分属两个 section
fn section_kind(entry: &RawEntry) -> Vec<(&'static str, &'static str)> {
    if entry.tag == '?' {
        return vec![("untracked", "added")];
    }
    if entry.tag == 'u' {
        return vec![("conflicted", "modified")];
    }
    let mut chars = entry.xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');
    let mut out = Vec::new();
    if x != '.' && x != ' ' {
        out.push(("staged", kind_from_code(x)));
    }
    if y != '.' && y != ' ' {
        out.push(("unstaged", kind_from_code(y)));
    }
    out
}

fn build_changes(
    raw: &RawStatus,
    staged_stats: &HashMap<String, (i64, i64)>,
    unstaged_stats: &HashMap<String, (i64, i64)>,
) -> Vec<GitFileChange> {
    let mut changes = Vec::new();
    for entry in &raw.entries {
        for (section, kind) in section_kind(entry) {
            let stats = if section == "staged" {
                staged_stats.get(&entry.path)
            } else {
                unstaged_stats.get(&entry.path)
            };
            // 未跟踪文件不进 numstat（没被 Git 比较过），前端按 0 呈现
            let (added, removed) = stats.copied().unwrap_or((0, 0));
            changes.push(GitFileChange {
                path: entry.path.clone(),
                original_path: entry.original_path.clone(),
                kind: kind.to_string(),
                section: section.to_string(),
                added,
                removed,
            });
        }
    }
    changes
}

/// 解析 `git log --format=%H%x00%h%x00%an%x00%ae%x00%at%x00%cn%x00%ct%x00%s%x00%b%x00%D%x00%P%x1e`。
/// 记录分隔符用 ASCII GS(0x1e)，字段用 NUL：正常提交信息里两者都不会出现，
/// 正文里的换行不受影响（换行不是分隔符）。
fn parse_log(raw: &str) -> Vec<GitLogEntry> {
    raw.split('\u{1e}')
        .map(|record| record.trim())
        .filter(|record| !record.is_empty())
        .filter_map(|record| {
            let mut fields = record.split('\0');
            let mut next = || fields.next().unwrap_or("");
            let hash = next().trim().to_string();
            if hash.is_empty() {
                return None;
            }
            // 严格按 --format 的字段顺序取，别跳着读
            let short = next().trim().to_string();
            let author = next().trim().to_string();
            let author_email = next().trim().to_string();
            let timestamp = next().trim().parse::<i64>().unwrap_or(0);
            let committer = next().trim().to_string();
            let committer_timestamp = next().trim().parse::<i64>().unwrap_or(0);
            let subject = next().to_string();
            let body = next().trim().to_string();
            let refs = parse_decorations(next());
            let parents = next()
                .split_whitespace()
                .map(|value| value.to_string())
                .collect();
            Some(GitLogEntry {
                hash,
                short,
                author,
                author_email,
                timestamp,
                committer,
                committer_timestamp,
                subject,
                body,
                refs,
                parents,
            })
        })
        .collect()
}

/// `--decorate` 的输出形如 `HEAD -> main, tag: v1.0, origin/main, main`
fn parse_decorations(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(|item| match item.strip_prefix("HEAD -> ") {
            Some(target) => target.trim().to_string(),
            None => match item.strip_prefix("tag: ") {
                Some(tag) => tag.trim().to_string(),
                None => item.trim_end_matches(" (HEAD)").trim().to_string(),
            },
        })
        .filter(|item| !item.is_empty())
        .collect()
}

/// 解析 `%(upstream:track,nobracket)` 的输出：`ahead 2, behind 1` / `ahead 2` /
/// `behind 1` / 空串（与上游一致，或该分支没有上游）。这两个词是 ref-filter
/// 里的字面量，不随 git 语言环境变化。
fn parse_track(raw: &str) -> (i64, i64) {
    let mut ahead = 0;
    let mut behind = 0;
    for part in raw.split(',') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("ahead ") {
            ahead = rest.trim().parse().unwrap_or(0);
        } else if let Some(rest) = part.strip_prefix("behind ") {
            behind = rest.trim().parse().unwrap_or(0);
        }
    }
    (ahead, behind)
}

/// 解析 `for-each-ref refs/heads refs/remotes` 的 NUL 分隔输出：
/// 短名、上游短名、对象 hash、提交时间、上游跟踪状态、完整 ref 名、符号引用。
///
/// `refs/remotes/*/HEAD` 是符号引用（`origin/HEAD -> origin/main`），按 symref
/// 非空过滤，否则远程列表里会多一条与真实分支重复的指针。
/// `is_current` 由调用方解析 HEAD 后回填。
fn parse_for_each_ref(raw: &str) -> Vec<GitBranchEntry> {
    let mut branches: Vec<GitBranchEntry> = raw
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter_map(|line| {
            let mut fields = line.split('\0');
            let name = fields.next()?.trim().to_string();
            if name.is_empty() {
                return None;
            }
            let upstream = fields
                .next()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| value.to_string());
            let commit = fields
                .next()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| value.to_string());
            let timestamp = fields.next().and_then(|value| value.trim().parse().ok());
            let (ahead, behind) = parse_track(fields.next().unwrap_or(""));
            let refname = fields.next().unwrap_or("").trim();
            let symref = fields.next().unwrap_or("").trim();
            // %(HEAD) 对当前检出的分支输出 `*`，其余为空；detached HEAD 时全为空
            let head = fields.next().unwrap_or("").trim();
            if !symref.is_empty() {
                return None;
            }
            let kind = if refname.starts_with("refs/remotes/") {
                "remote"
            } else {
                "local"
            };
            // 远程分支只用于「检出为本地分支」，没有可比较的上游，统一给 0
            let (ahead, behind) = if kind == "remote" {
                (0, 0)
            } else {
                (ahead, behind)
            };
            Some(GitBranchEntry {
                is_current: head == "*",
                upstream,
                commit,
                timestamp,
                ahead,
                behind,
                kind: kind.to_string(),
                name,
            })
        })
        .collect();
    branches.sort_by(|left, right| {
        right
            .timestamp
            .unwrap_or(0)
            .cmp(&left.timestamp.unwrap_or(0))
            .then_with(|| left.name.cmp(&right.name))
    });
    branches
}

/**
 * 解析一个仓库内的相对路径，并确认它**没有经符号链接跑出仓库**。
 *
 * `repo_relative_paths` 只做词法校验（拒绝对路径、拒 `..` 段），而
 * 词法挡不住链接：仓库里放一个 `secret -> C:\Users\<你>\.ssh\id_rsa`，
 * 它就是个合法的未跟踪项，`root.join("secret")` 再 `fs::read` 会
 * **穿过 reparse point 把私钥内容读出来**当 diff 正文显示。
 *
 * 做法是 canonicalize 之后做包含性断言——和 `capabilities.rs` 的删除类命令
 * 同一套约定。`fs::canonicalize` 在 Windows 上会展开 junction/symlink。
 *
 * `base` 也要 canonicalize：`git rev-parse --show-toplevel` 给的路径
 * 在 Windows 上可能是短路径或带 `\\?\` 前缀，与 join 后的结果逐字比会误判。
 */
fn resolve_inside_repo(base: &Path, relative: &str) -> Result<PathBuf, String> {
    let base_real =
        std::fs::canonicalize(base).map_err(|err| format!("无法解析仓库根目录：{err}"))?;
    let target_real = std::fs::canonicalize(base_real.join(relative))
        .map_err(|err| format!("无法解析文件（可能已被删除）：{err}"))?;
    if !target_real.starts_with(&base_real) {
        return Err("文件超出仓库范围（可能是指向仓库外的链接）".to_string());
    }
    Ok(target_real)
}

/// 仓库相对路径校验：拒绝绝对路径与 `..` 逃逸。
/// `git add -- <path>` 会照单全收，逃出仓库等于把工作区外的文件塞进 index。
fn repo_relative_paths(paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Err("未选择任何文件".to_string());
    }
    if paths.len() > 500 {
        return Err("单次最多操作 500 个文件".to_string());
    }
    let mut out: Vec<String> = Vec::with_capacity(paths.len());
    for path in paths {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('-') {
            return Err(format!("文件路径不能以 - 开头：{trimmed}"));
        }
        if Path::new(trimmed)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(format!("文件路径必须是规范化的仓库内相对路径：{trimmed}"));
        }
        let normalized = trimmed.replace('\\', "/");
        if normalized
            .split('/')
            .any(|segment| matches!(segment, "." | ".."))
        {
            return Err(format!("文件路径不能超出仓库范围：{trimmed}"));
        }
        if !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    if out.is_empty() {
        return Err("未选择任何文件".to_string());
    }
    Ok(out)
}

/// 分支名预检：只挡住会让 git 把参数当选项解析的情况，
/// 完整规则交给 `git check-ref-format` 之外的 git 自身报错
fn check_ref_name(name: &str, label: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(format!("{label}不能为空"));
    }
    if trimmed.starts_with('-') {
        return Err(format!("{label}不能以 - 开头"));
    }
    if trimmed.contains(['\0', '\r', '\n']) {
        return Err(format!("{label}包含非法控制字符"));
    }
    Ok(trimmed.to_string())
}

// ---------------------------------------------------------------- 命令实现

/// merge/rebase/cherry-pick 等进行中的仓库状态；None = 没有未完成操作。
/// 按标记文件判断而不是解析 `git status` 文案：各 git 版本措辞不一致。
fn current_operation(git_dir: &Path) -> Option<&'static str> {
    OPERATION_MARKERS
        .iter()
        .find(|(marker, _)| git_dir.join(marker).exists())
        .map(|(_, label)| *label)
}

fn git_status_impl(cwd: Option<String>) -> Result<GitStatus, String> {
    let workspace = project_root(cwd.as_deref())?;
    if resolve_git_binary().is_none() {
        return Ok(empty_status(&workspace, false, false));
    }
    let repo = match locate_repo(&workspace) {
        Ok(repo) => repo,
        // 不在仓库里是正常空态，不该弹错误提示
        Err(_) => return Ok(empty_status(&workspace, true, false)),
    };

    // 四个 git 进程彼此独立，并行跑把耗时从「四次之和」压到「最慢一次」。
    // status 是唯一硬依赖，其余三项失败时按原样降级，不拖垮整份状态。
    let (raw_status, staged_raw, unstaged_raw, identity_raw) = std::thread::scope(|scope| {
        let status = scope.spawn(|| {
            run_git_text(
                &args_of(&["status", "--porcelain=v2", "--branch", "-z"]),
                &repo.root,
                READ_TIMEOUT,
            )
        });
        let staged = scope.spawn(|| {
            run_git_text(
                &args_of(&[
                    "diff",
                    "--cached",
                    "--numstat",
                    "-z",
                    "--find-renames",
                    "--",
                ]),
                &repo.root,
                READ_TIMEOUT,
            )
        });
        let unstaged = scope.spawn(|| {
            run_git_text(
                &args_of(&["diff", "--numstat", "-z", "--find-renames", "--"]),
                &repo.root,
                READ_TIMEOUT,
            )
        });
        let identity = scope.spawn(|| {
            run_git_text(
                &args_of(&["config", "--get", "user.email"]),
                &repo.root,
                READ_TIMEOUT,
            )
        });
        (
            status
                .join()
                .unwrap_or_else(|_| Err("读取 git 状态线程异常".to_string())),
            staged.join().unwrap_or_else(|_| Err(String::new())),
            unstaged.join().unwrap_or_else(|_| Err(String::new())),
            identity.join().unwrap_or_else(|_| Err(String::new())),
        )
    });

    let raw_status = raw_status?;
    let parsed = parse_status(&raw_status);
    let staged_stats = staged_raw
        .map(|raw| parse_numstat(&raw))
        .unwrap_or_default();
    let unstaged_stats = unstaged_raw
        .map(|raw| parse_numstat(&raw))
        .unwrap_or_default();
    let identity_configured = identity_raw
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);

    let operation = current_operation(&repo.git_dir).map(str::to_string);

    let mut changes = build_changes(&parsed, &staged_stats, &unstaged_stats);
    // 未跟踪文件没有 numstat 行数，单独读一遍补上，否则整片都是 +0
    let untracked: Vec<String> = changes
        .iter()
        .filter(|change| change.section == "untracked")
        .map(|change| change.path.clone())
        .collect();
    let untracked_lines = count_untracked_lines(&repo.root, &untracked);
    if !untracked_lines.is_empty() {
        for change in changes.iter_mut() {
            if change.section == "untracked" {
                if let Some(added) = untracked_lines.get(&change.path) {
                    change.added = *added;
                }
            }
        }
    }

    Ok(GitStatus {
        is_repository: true,
        git_available: true,
        repo_root: repo_root_in_cwd_spelling(&workspace, &repo.root)
            .to_string_lossy()
            .into_owned(),
        branch: parsed.branch.clone(),
        upstream: parsed.upstream.clone(),
        detached: parsed.detached,
        ahead: parsed.ahead,
        behind: parsed.behind,
        operation,
        identity_configured,
        changes,
    })
}

#[tauri::command]
pub async fn git_status(
    cwd: Option<String>,
) -> Result<GitStatus, crate::command_error::CommandError> {
    tauri::async_runtime::spawn_blocking(move || git_status_impl(cwd))
        .await
        .map_err(|e| {
            crate::command_error::CommandError::git(format!("读取 git 状态任务异常：{e}"))
        })?
        .map_err(crate::command_error::CommandError::git)
}

/// include_remote=true 时一并列出 `refs/remotes/*`（`origin/HEAD` 之类的符号引用已过滤）。
/// 每个本地分支带相对上游的 ahead/behind：整份列表由一次 `for-each-ref`
/// 用 `%(upstream:track)` 算出，UI 不必逐分支再发查询。
fn git_branches_impl(
    cwd: Option<String>,
    include_remote: bool,
) -> Result<Vec<GitBranchEntry>, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let mut args = args_of(&["for-each-ref", "refs/heads"]);
    if include_remote {
        args.push("refs/remotes".to_string());
    }
    args.push(
        "--format=%(refname:short)%00%(upstream:short)%00%(objectname)%00%(committerdate:unix)%00%(upstream:track,nobracket)%00%(refname)%00%(symref)%00%(HEAD)"
            .to_string(),
    );
    let raw = run_git_text(&args, &repo.root, READ_TIMEOUT)?;
    let mut branches = parse_for_each_ref(&raw);
    // 当前分支置顶，其余按最近提交时间倒序（UI 再按 kind 分组）
    let current_index = branches.iter().position(|branch| branch.is_current);
    if let Some(index) = current_index {
        let entry = branches.remove(index);
        branches.insert(0, entry);
    }
    Ok(branches)
}

#[tauri::command]
pub async fn git_branches(
    cwd: Option<String>,
    include_remote: Option<bool>,
) -> Result<Vec<GitBranchEntry>, crate::command_error::CommandError> {
    let include_remote = include_remote.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || git_branches_impl(cwd, include_remote))
        .await
        .map_err(|e| {
            crate::command_error::CommandError::git(format!("读取 git 分支任务异常：{e}"))
        })?
        .map_err(crate::command_error::CommandError::git)
}

fn git_log_impl(
    cwd: Option<String>,
    skip: Option<usize>,
    limit: Option<usize>,
) -> Result<GitLogPage, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let skip = skip.unwrap_or(0);
    let limit = limit.unwrap_or(50).clamp(1, MAX_LOG_LIMIT);
    let raw = run_git_text(
        &args_of(&[
            "log",
            // 不用 --all：会把 refs/ 下的内部引用也拉进来
            "HEAD",
            "--branches",
            "--date-order",
            "--topo-order",
            &format!("--skip={skip}"),
            // 多取一条判 has_more，省掉一次 count 往返
            &format!("--max-count={}", limit + 1),
            // %b 是正文（可多行）；%P 是父提交列表，泳道图靠它算分叉/合并
            "--format=%H%x00%h%x00%an%x00%ae%x00%at%x00%cn%x00%ct%x00%s%x00%b%x00%D%x00%P%x1e",
        ]),
        &repo.root,
        READ_TIMEOUT,
    )?;
    // 空仓（还没有任何提交）时 git 报错，按「没有历史」而不是错误处理
    if raw.trim().is_empty() {
        return Ok(GitLogPage {
            commits: Vec::new(),
            has_more: false,
        });
    }
    let mut commits = parse_log(&raw);
    let has_more = commits.len() > limit;
    commits.truncate(limit);
    Ok(GitLogPage { commits, has_more })
}

#[tauri::command]
pub async fn git_log(
    cwd: Option<String>,
    skip: Option<usize>,
    limit: Option<usize>,
) -> Result<GitLogPage, String> {
    tauri::async_runtime::spawn_blocking(move || git_log_impl(cwd, skip, limit))
        .await
        .map_err(|e| format!("读取提交历史任务异常：{e}"))?
}

fn git_stage_impl(
    cwd: Option<String>,
    paths: Vec<String>,
    staged: bool,
) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let paths = repo_relative_paths(&paths)?;
    // `--` 之后才是位置参数：路径以 - 开头时不会被 git 当成选项
    // 取消暂存用 `restore --staged`：只把 index 退回 HEAD，不动工作区内容
    let mut args = if staged {
        args_of(&["add", "--"])
    } else {
        args_of(&["restore", "--staged", "--"])
    };
    args.extend(paths);
    run_git_mutation(&args, &repo.root, WRITE_TIMEOUT)
}

#[tauri::command]
pub async fn git_stage(
    cwd: Option<String>,
    paths: Vec<String>,
    staged: bool,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_stage_impl(cwd, paths, staged))
        .await
        .map_err(|e| format!("git 暂存任务异常：{e}"))?
}

fn git_commit_impl(cwd: Option<String>, message: String) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let message = message.trim();
    if message.is_empty() {
        return Err("提交信息不能为空".to_string());
    }
    if message.contains('\0') {
        return Err("提交信息包含非法字符".to_string());
    }
    run_git_mutation(
        &args_of(&["commit", "-m", message]),
        &repo.root,
        WRITE_TIMEOUT,
    )
}

#[tauri::command]
pub async fn git_commit(cwd: Option<String>, message: String) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_commit_impl(cwd, message))
        .await
        .map_err(|e| format!("git 提交任务异常：{e}"))?
}

fn git_create_branch_impl(
    cwd: Option<String>,
    name: String,
    start_point: Option<String>,
) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let name = check_ref_name(&name, "分支名")?;
    let mut args = vec!["switch".to_string(), "-c".to_string(), name];
    if let Some(start) = start_point {
        // 以 - 开头会被 git 当成选项；`--` 之后才是位置参数
        args.push("--".to_string());
        args.push(check_ref_name(&start, "起点")?);
    }
    run_git_mutation(&args, &repo.root, WRITE_TIMEOUT)
}

#[tauri::command]
pub async fn git_create_branch(
    cwd: Option<String>,
    name: String,
    start_point: Option<String>,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_create_branch_impl(cwd, name, start_point))
        .await
        .map_err(|e| format!("git 新建分支任务异常：{e}"))?
}

fn git_switch_branch_impl(cwd: Option<String>, name: String) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let name = check_ref_name(&name, "分支名")?;
    run_git_mutation(&args_of(&["switch", &name]), &repo.root, WRITE_TIMEOUT)
}

#[tauri::command]
pub async fn git_switch_branch(
    cwd: Option<String>,
    name: String,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_switch_branch_impl(cwd, name))
        .await
        .map_err(|e| format!("git 切换分支任务异常：{e}"))?
}

/// 把远程分支检出成本地跟踪分支（`origin/feat` → 本地 `feat`）。
///
/// 本地已有同名分支时直接拒绝，而不是悄悄 `git switch feat`：同名不等于同历史，
/// 用户点的是远程那一行，结果落在另一条历史上是最难排查的一类「看起来没反应」。
fn git_checkout_remote_branch_impl(
    cwd: Option<String>,
    name: String,
) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let name = check_ref_name(&name, "远程分支名")?;
    let Some((remote, branch)) = name.split_once('/') else {
        return Err("远程分支名应形如 origin/main".to_string());
    };
    if remote.is_empty() || branch.is_empty() {
        return Err("远程分支名应形如 origin/main".to_string());
    }
    // 短名单独校验：`origin/--force` 整体不以 - 开头，但 `switch -c` 会把 --force 当选项
    let remote = check_ref_name(remote, "远端名")?;
    let branch = check_ref_name(branch, "本地分支名")?;
    let track = format!("{remote}/{branch}");
    let local_ref = format!("refs/heads/{branch}");
    let local_exists = run_git(
        &args_of(&["rev-parse", "--verify", "--quiet", &local_ref]),
        &repo.root,
        READ_TIMEOUT,
    )
    .map(|out| out.code == Some(0))
    .unwrap_or(false);
    if local_exists {
        return Err(format!("本地已存在分支 {branch}，请直接从本地分支切换"));
    }
    run_git_mutation(
        &args_of(&["switch", "-c", &branch, "--track", &track]),
        &repo.root,
        WRITE_TIMEOUT,
    )
}

#[tauri::command]
pub async fn git_checkout_remote_branch(
    cwd: Option<String>,
    name: String,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_checkout_remote_branch_impl(cwd, name))
        .await
        .map_err(|e| format!("git 检出远程分支任务异常：{e}"))?
}

fn git_branch_delete_impl(
    cwd: Option<String>,
    name: String,
    force: bool,
) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let name = check_ref_name(&name, "分支名")?;
    // 当前分支不能删：`git branch -d` 自己也会拒绝，但前端要能拿到明确原因，
    // 而不是一句从英文报错里猜出来的「not fully merged」。
    let current = run_git_text(
        &args_of(&["rev-parse", "--abbrev-ref", "HEAD"]),
        &repo.root,
        READ_TIMEOUT,
    )
    .unwrap_or_default()
    .trim()
    .to_string();
    if current == name {
        return Err("不能删除当前分支，请先切换到其他分支".to_string());
    }
    let flag = if force { "-D" } else { "-d" };
    run_git_mutation(
        &args_of(&["branch", flag, &name]),
        &repo.root,
        WRITE_TIMEOUT,
    )
}

/// 删除本地分支。force=false 走 `-d`（未合并会被拒绝），前端二次确认后传 true 走 `-D`。
#[tauri::command]
pub async fn git_branch_delete(
    cwd: Option<String>,
    name: String,
    force: Option<bool>,
) -> Result<GitCommandOutput, String> {
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || git_branch_delete_impl(cwd, name, force))
        .await
        .map_err(|e| format!("git 删除分支任务异常：{e}"))?
}

fn git_init_impl(cwd: Option<String>) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    if locate_repo(&workspace).is_ok() {
        return Ok(GitCommandOutput {
            ok: true,
            output: "当前目录已经是 Git 仓库".to_string(),
            exit_code: Some(0),
        });
    }
    // 分支名交给 git 自己的 init.defaultBranch 决定：这里强行 `-b master` 会与
    // 用户全局配置打架，空仓库的首个分支由首次提交时 git 报出的名字为准。
    run_git_mutation(&args_of(&["init"]), &workspace, WRITE_TIMEOUT)
}

#[tauri::command]
pub async fn git_init(cwd: Option<String>) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_init_impl(cwd))
        .await
        .map_err(|e| format!("git 初始化任务异常：{e}"))?
}

fn git_fetch_impl(cwd: Option<String>) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    // 只抓远端引用并清理已删除的远端分支，不动工作区；ahead/behind 由随后的 status 重算。
    run_git_mutation(
        &args_of(&["fetch", "--all", "--prune"]),
        &repo.root,
        NETWORK_TIMEOUT,
    )
}

#[tauri::command]
pub async fn git_fetch(cwd: Option<String>) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_fetch_impl(cwd))
        .await
        .map_err(|e| format!("git 抓取远端任务异常：{e}"))?
}

/// 拉取模式：`ff-only`（默认，分叉时失败）| `rebase`（`--autostash`，工作区脏也能拉）。
/// 不提供 merge 模式：GUI 不该静默生成 merge commit，分叉时由前端二次确认改用 rebase。
fn git_pull_impl(cwd: Option<String>, mode: Option<String>) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let args = match mode.as_deref().unwrap_or("ff-only") {
        // --ff-only：GUI 里的「拉取」不该偷偷生成 merge commit。
        // 分叉时宁可失败并把 git 的原话报上去，让用户自己决定 rebase 还是 merge。
        "ff-only" => args_of(&["pull", "--ff-only", "--no-rebase"]),
        "rebase" => args_of(&["pull", "--rebase", "--autostash"]),
        other => return Err(format!("未知的拉取模式：{other}")),
    };
    run_git_mutation(&args, &repo.root, NETWORK_TIMEOUT)
}

#[tauri::command]
pub async fn git_pull(
    cwd: Option<String>,
    mode: Option<String>,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_pull_impl(cwd, mode))
        .await
        .map_err(|e| format!("git 拉取任务异常：{e}"))?
}

// ---------------------------------------------------------------- 合并 / 变基

/// 合并 / 变基 / 续作 / 中止。
///
/// 语义对齐编辑器习惯：`merge` 把目标分支并入当前分支（允许快进），
/// `rebase` 把当前分支重放到目标分支上。`continue` / `abort` 依据仓库里
/// 进行中的标记文件决定走 merge 还是 rebase，不依赖前端记忆操作类型。
fn git_operation_impl(
    cwd: Option<String>,
    action: String,
    branch: Option<String>,
) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    match action.as_str() {
        "merge" | "rebase" => {
            let name = check_ref_name(
                branch
                    .as_deref()
                    .ok_or_else(|| "缺少目标分支".to_string())?,
                "分支名",
            )?;
            // 只接受本地分支：让它以 refs/heads 全名验证，同名文件/标签不会混淆
            let ref_name = format!("refs/heads/{name}");
            let exists = run_git(
                &args_of(&["rev-parse", "--verify", "--quiet", &ref_name]),
                &repo.root,
                READ_TIMEOUT,
            )
            .map(|output| output.code == Some(0))
            .unwrap_or(false);
            if !exists {
                return Err(format!("本地分支不存在：{name}"));
            }
            let args = if action == "merge" {
                args_of(&["merge", "--no-edit", &name])
            } else {
                args_of(&["rebase", &name])
            };
            run_git_mutation(&args, &repo.root, OPERATION_TIMEOUT)
        }
        "continue" | "abort" => {
            let operation = current_operation(&repo.git_dir)
                .ok_or_else(|| "当前没有进行中的合并或变基".to_string())?;
            let args = match (operation, action.as_str()) {
                ("merge", "continue") => args_of(&["merge", "--continue"]),
                ("merge", "abort") => args_of(&["merge", "--abort"]),
                ("rebase", "continue") => args_of(&["rebase", "--continue"]),
                ("rebase", "abort") => args_of(&["rebase", "--abort"]),
                (other, _) => {
                    return Err(format!("{other} 进行中，面板只支持继续或中止合并与变基"))
                }
            };
            run_git_mutation(&args, &repo.root, OPERATION_TIMEOUT)
        }
        other => Err(format!("未知的 git 操作：{other}")),
    }
}

#[tauri::command]
pub async fn git_operation(
    cwd: Option<String>,
    action: String,
    branch: Option<String>,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || git_operation_impl(cwd, action, branch))
        .await
        .map_err(|e| format!("git 合并/变基任务异常：{e}"))?
}

// ---------------------------------------------------------------- 提交详情

/// 提交 hash 校验：前端参数不可信，`--upload-pack=...` 这类值会被 git 当选项执行。
/// 这里只放行十六进制短 hash。
fn check_commit_hash(hash: &str) -> Result<String, String> {
    let trimmed = hash.trim();
    if trimmed.len() < 7 || trimmed.len() > 64 || !trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("无效的提交 hash".to_string());
    }
    Ok(trimmed.to_string())
}

fn git_commit_files_impl(cwd: Option<String>, hash: String) -> Result<Vec<GitCommitFile>, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let hash = check_commit_hash(&hash)?;
    let raw = run_git_text(
        &args_of(&[
            "diff-tree",
            "-r",
            "-z",
            "--numstat",
            "--no-commit-id",
            &hash,
        ]),
        &repo.root,
        READ_TIMEOUT,
    )?;
    // 合并提交默认不产出单边差异（-m 会按每个父提交各出一份，重复到没法看），
    // 这里如实返回空列表，由前端说明是合并提交而不是假装没改动
    let stats = parse_numstat(&raw);
    let mut files: Vec<GitCommitFile> = stats
        .into_iter()
        .map(|(path, (added, removed))| GitCommitFile {
            path,
            added,
            removed,
        })
        .collect();
    files.sort_by(|left, right| {
        (right.added + right.removed)
            .cmp(&(left.added + left.removed))
            .then_with(|| left.path.cmp(&right.path))
    });
    Ok(files)
}

#[tauri::command]
pub async fn git_commit_files(
    cwd: Option<String>,
    hash: String,
) -> Result<Vec<GitCommitFile>, String> {
    tauri::async_runtime::spawn_blocking(move || git_commit_files_impl(cwd, hash))
        .await
        .map_err(|e| format!("读取提交详情任务异常：{e}"))?
}

// ---------------------------------------------------------------- diff

/// 统计未跟踪文件的行数。
///
/// 未跟踪文件不进 `diff --numstat`（git 还没比较过它们），不给行数的话
/// 变更列表里一整片都是 +0/-0，扫不出规模。逐文件封顶 + 总预算封顶：
/// 直接 readFile 全部未跟踪文件会让进程吃下数 GiB（ZCode 在这里翻过车）。
/// 撞到 NUL 判为二进制直接放弃——数出来的行数没人看。
fn count_untracked_lines(root: &Path, paths: &[String]) -> HashMap<String, i64> {
    let mut counts = HashMap::new();
    let mut budget = UNTRACKED_STAT_TOTAL_BYTES;
    for path in paths.iter().take(UNTRACKED_STAT_MAX_FILES) {
        // 目录折叠记录（path 以 / 结尾）没有可读内容
        if path.ends_with('/') {
            continue;
        }
        if budget == 0 {
            break;
        }
        // 先用 metadata 判大小再读：直接 read 会把整个文件吃进内存，
        // 一个几百 MB 的未跟踪文件就能把 GUI 进程拖到 OOM（预算形同虚设）
        // 指向仓库外的链接直接跳过：读它等于把工作区外的文件内容
        // 当成未跟踪文件内容送进界面（私钥、配置片段都可能）
        let Ok(target) = resolve_inside_repo(root, path) else {
            continue;
        };
        let Ok(meta) = std::fs::metadata(&target) else {
            continue;
        };
        if meta.len() > UNTRACKED_STAT_MAX_BYTES as u64 {
            continue;
        }
        let Ok(bytes) = std::fs::read(&target) else {
            continue;
        };
        if bytes.len() > UNTRACKED_STAT_MAX_BYTES || bytes.contains(&0) {
            continue;
        }
        budget = budget.saturating_sub(bytes.len());
        let text = String::from_utf8_lossy(&bytes);
        // 文件末尾无换行时 git 的行数语义是「换行符数 + 1」
        let added = text.matches('\n').count() as i64
            + i64::from(!text.is_empty() && !text.ends_with('\n'));
        counts.insert(path.clone(), added);
    }
    counts
}

/// 未跟踪文件没有 base 版本，`git diff` 给不出 patch，只能手工合成。
///
/// 不能用 `git diff --no-index`：Windows 上它会带平台相关的头部，
/// 而且拿空设备当一侧时行为随版本漂移。统一合成最稳的 unified diff 形态。
fn synthesize_untracked_patch(path: &str, bytes: &[u8]) -> Result<(String, i64, i64), String> {
    if bytes.contains(&0) {
        return Err("二进制文件没有可预览的文本差异".to_string());
    }
    if bytes.len() > UNTRACKED_STAT_MAX_BYTES {
        return Err(format!(
            "文件超过 {} KB，差异过大已省略",
            UNTRACKED_STAT_MAX_BYTES / 1024
        ));
    }
    let text = String::from_utf8_lossy(bytes);
    let ends_with_newline = text.is_empty() || text.ends_with('\n');
    let body = if text.is_empty() {
        Vec::new()
    } else {
        text.trim_end_matches('\n')
            .split('\n')
            .map(|line| format!("+{line}"))
            .collect()
    };
    let line_count = body.len();
    let mut patch = vec![
        "--- /dev/null".to_string(),
        format!("+++ b/{path}"),
        format!("@@ -0,0 +1,{line_count} @@"),
    ];
    patch.extend(body);
    if !ends_with_newline {
        patch.push("\\ No newline at end of file".to_string());
    }
    Ok((patch.join("\n"), line_count as i64, 0))
}

/// 按 hunk 头与 +/- 前缀数行，与 `diff --numstat` 的口径保持一致
fn count_patch_lines(patch: &str) -> (i64, i64) {
    let mut added = 0i64;
    let mut removed = 0i64;
    for line in patch.lines() {
        if line.starts_with("@@") {
            continue;
        }
        if line.starts_with('+') && !line.starts_with("+++") {
            added += 1;
        } else if line.starts_with('-') && !line.starts_with("---") {
            removed += 1;
        }
    }
    (added, removed)
}

fn diff_result(path: &str, patch: String) -> GitDiffResult {
    let mut lines: Vec<&str> = patch.lines().collect();
    let truncated = lines.len() > MAX_DIFF_LINES;
    if truncated {
        lines.truncate(MAX_DIFF_LINES);
    }
    let text = lines.join("\n");
    let (added, removed) = count_patch_lines(&text);
    let availability = if text.trim().is_empty() {
        "empty"
    } else if truncated {
        "truncated"
    } else {
        "patch"
    };
    GitDiffResult {
        path: path.to_string(),
        availability: availability.to_string(),
        summary: if truncated {
            format!("差异超过 {MAX_DIFF_LINES} 行，仅显示前 {MAX_DIFF_LINES} 行")
        } else {
            String::new()
        },
        patch: text,
        added,
        removed,
    }
}

fn git_diff_impl(
    cwd: Option<String>,
    path: String,
    section: String,
) -> Result<GitDiffResult, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let rel = repo_relative_paths(std::slice::from_ref(&path))?
        .into_iter()
        .next()
        .unwrap_or(path.clone());

    if section == "untracked" {
        // 词法校验挡不住指向仓库外的符号链接，这里补包含性断言
        let target = resolve_inside_repo(&repo.root, &rel)?;
        // 与 count_untracked_lines 同一道闸：先判大小再读，
        // 否则一个超大未跟踪文件会在合成 patch 之前先撑爆内存
        let size = std::fs::metadata(&target)
            .map(|meta| meta.len())
            .unwrap_or(0);
        if size > UNTRACKED_STAT_MAX_BYTES as u64 {
            return Ok(GitDiffResult {
                path: rel,
                availability: "truncated".to_string(),
                summary: format!(
                    "文件超过 {} KB，差异过大已省略",
                    UNTRACKED_STAT_MAX_BYTES / 1024
                ),
                patch: String::new(),
                added: 0,
                removed: 0,
            });
        }
        let bytes = std::fs::read(&target).map_err(|err| format!("读取未跟踪文件失败：{err}"))?;
        let (patch, _, _) = synthesize_untracked_patch(&rel, &bytes)?;
        return Ok(diff_result(&rel, patch));
    }

    let mut args = args_of(&[
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--binary",
        "--find-renames",
    ]);
    if section == "staged" {
        args.push("--cached".to_string());
    } else if section == "branch" {
        // 分支对比必须三点：只看「自打共同祖先以来」的差异，
        // 两点写法会把上游新增的提交也算成自己的回退
        let upstream = git_status_impl(cwd.clone())?
            .upstream
            .ok_or("当前分支没有上游分支")?;
        // upstream 来自 `.git/config` 的 branch.<name>.remote + .merge 拼出来的
        // 字符串，同样要过 ref 名校验：它落在 `--` **之前**，`--` 挡不住
        // 一个以 - 开头的选项。分支名过了校验而这里不过，是口径不一致。
        let upstream = check_ref_name(&upstream, "上游分支")?;
        args.push(format!("{upstream}...HEAD"));
    } else if section != "unstaged" {
        return Err(format!("未知的变更区段：{section}"));
    }
    args.push("--".to_string());
    args.push(rel.clone());

    let output = run_git(&args, &repo.root, READ_TIMEOUT)?;
    if output.truncated {
        return Ok(GitDiffResult {
            path: rel,
            availability: "truncated".to_string(),
            summary: "差异输出过大，已省略".to_string(),
            patch: String::new(),
            added: 0,
            removed: 0,
        });
    }
    if output.code != Some(0) {
        return Err(git_failure(&args, &output));
    }
    if output.stdout.contains("GIT binary patch") || output.stdout.contains("Binary files ") {
        return Ok(GitDiffResult {
            path: rel,
            availability: "binary".to_string(),
            summary: "二进制文件没有可预览的文本差异".to_string(),
            patch: String::new(),
            added: 0,
            removed: 0,
        });
    }
    Ok(diff_result(&rel, output.stdout))
}

#[tauri::command]
pub async fn git_diff(
    cwd: Option<String>,
    path: String,
    section: String,
) -> Result<GitDiffResult, crate::command_error::CommandError> {
    tauri::async_runtime::spawn_blocking(move || git_diff_impl(cwd, path, section))
        .await
        .map_err(|e| crate::command_error::CommandError::git(format!("读取差异任务异常：{e}")))?
        .map_err(crate::command_error::CommandError::git)
}

fn git_branch_changes_impl(cwd: Option<String>) -> Result<Vec<GitFileChange>, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let upstream = git_status_impl(cwd.clone())?
        .upstream
        .ok_or("当前分支没有上游分支")?;
    // 同上：这条也落在 `--` 之前的参数位，必须过 ref 名校验
    let upstream = check_ref_name(&upstream, "上游分支")?;
    let stats = run_git_text(
        &args_of(&[
            "diff",
            "--numstat",
            "-z",
            "--find-renames",
            &format!("{upstream}...HEAD"),
            "--",
        ]),
        &repo.root,
        READ_TIMEOUT,
    )
    .map(|raw| parse_numstat(&raw))
    .unwrap_or_default();
    let mut changes: Vec<GitFileChange> = stats
        .into_iter()
        .map(|(path, (added, removed))| GitFileChange {
            path,
            original_path: None,
            kind: "modified".to_string(),
            section: "branch".to_string(),
            added,
            removed,
        })
        .collect();
    // 名字/顺序都是 git 给的，前端按增删量降序看重点
    changes.sort_by(|left, right| {
        (right.added + right.removed)
            .cmp(&(left.added + left.removed))
            .then_with(|| left.path.cmp(&right.path))
    });
    Ok(changes)
}

#[tauri::command]
pub async fn git_branch_changes(
    cwd: Option<String>,
) -> Result<Vec<GitFileChange>, crate::command_error::CommandError> {
    tauri::async_runtime::spawn_blocking(move || git_branch_changes_impl(cwd))
        .await
        .map_err(|e| crate::command_error::CommandError::git(format!("读取分支对比任务异常：{e}")))?
        .map_err(crate::command_error::CommandError::git)
}

// ---------------------------------------------------------------- 丢弃与推送

/// 丢弃改动要传给 `git restore` 的 pathspec。
///
/// 选中路径与改名前的原路径合成一份，统一过仓库相对路径校验，再逐条加
/// `:(literal)`：文件名里的 `*?[]` 默认按通配解释，`a[1].txt` 会连带命中
/// `a1.txt`，把没选中的文件一起还原；原路径里的 `..` 则让整条 restore 失败。
fn restore_targets(paths: &[String], originals: &[String]) -> Result<Vec<String>, String> {
    let mut targets = repo_relative_paths(paths)?;
    for original in originals {
        let original = original.trim();
        if original.is_empty() {
            continue;
        }
        for normalized in repo_relative_paths(&[original.to_string()])? {
            if !targets.contains(&normalized) {
                targets.push(normalized);
            }
        }
    }
    Ok(targets
        .into_iter()
        .map(|target| format!(":(literal){target}"))
        .collect())
}

/// 空树对象：unborn 仓库（`git init` 后未提交）没有 HEAD，`restore --source=HEAD`
/// 会直接 fatal；空树与「一切都是新增」等价，是丢弃暂存的正确基线。
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// HEAD 是否存在。`Err` 必须向上传播：git 起不来 / 超时 / 输出超限时当作
/// 「没有 HEAD」会切到空树源，把已暂存的修改从 index 抹掉——失败要关闭，不能
/// 静默换一个更具破坏性的还原基线。
fn repo_has_head(root: &Path) -> Result<bool, String> {
    let out = run_git(
        &args_of(&["rev-parse", "--verify", "HEAD"]),
        root,
        READ_TIMEOUT,
    )?;
    Ok(out.code == Some(0))
}

/// 丢弃已跟踪改动的 `git restore` 参数。
///
/// 两个分组语义不同：
/// - 已暂存：连 index 一起回 HEAD，改名必须带上原路径，否则旧文件留在删除态；
/// - 未暂存：只丢工作区。改名已进 index、原路径不在 index，混进 pathspec 会让
///   `git restore --worktree -- <old>` 整条 fatal（连带同一批合法路径也不生效）。
fn restore_args(
    paths: &[String],
    originals: &[String],
    staged: bool,
    has_head: bool,
) -> Result<Vec<String>, String> {
    let targets = if staged {
        restore_targets(paths, originals)?
    } else {
        restore_targets(paths, &[])?
    };
    let mut args = if staged {
        let source = if has_head { "HEAD" } else { EMPTY_TREE };
        args_of(&[
            "restore",
            &format!("--source={source}"),
            "--staged",
            "--worktree",
            "--",
        ])
    } else {
        args_of(&["restore", "--worktree", "--"])
    };
    args.extend(targets);
    Ok(args)
}

fn git_discard_impl(
    cwd: Option<String>,
    paths: Vec<String>,
    untracked: bool,
    staged: bool,
    originals: Vec<String>,
) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let paths = repo_relative_paths(&paths)?;
    if !untracked {
        // 「已暂存」分组：内容在 index 里、工作区与之一致，只还原工作区等于什么都没做，
        // 必须连 index 一起回到 HEAD。「未暂存」分组只丢工作区，保留已暂存的部分。
        // 改名记录：restore 要的是被删掉的原路径。只传新路径会把原文件留在删除态，
        // 仓库停在不完整状态（2026-12-12 实测）。
        // 只有已暂存分组需要判 HEAD：未暂存分组不读 source
        let has_head = staged && repo_has_head(&repo.root)?;
        let args = restore_args(&paths, &originals, staged, has_head)?;
        return run_git_mutation(&args, &repo.root, WRITE_TIMEOUT);
    }
    // 丢弃未跟踪改动 = 删文件，Rust 侧逐个删：git 没有「丢弃未跟踪」的子命令
    let mut failed: Vec<String> = Vec::new();
    for path in &paths {
        // 目录折叠记录无法直接删，交给 git clean
        if path.ends_with('/') {
            let mut args = args_of(&["clean", "-fd", "--", path]);
            args.truncate(3);
            args.push(path.clone());
            let result = run_git_mutation(&args, &repo.root, WRITE_TIMEOUT)?;
            if !result.ok {
                failed.push(format!("{path}：{}", result.output));
            }
            continue;
        }
        let target = repo.root.join(path);
        // 只删文件本身：目标是符号链接时删的是链接，不会穿透到仓库外
        if target.is_file() || target.is_symlink() {
            if let Err(err) = std::fs::remove_file(&target) {
                failed.push(format!("{path}：{err}"));
            }
        } else if target.exists() {
            failed.push(format!("{path}：目标不是文件"));
        }
    }
    if failed.is_empty() {
        log::info!("git 丢弃未跟踪文件 {} 个", paths.len());
        Ok(GitCommandOutput {
            ok: true,
            output: String::new(),
            exit_code: Some(0),
        })
    } else {
        Ok(GitCommandOutput {
            ok: false,
            output: failed.join("\n"),
            exit_code: Some(1),
        })
    }
}

#[tauri::command]
pub async fn git_discard(
    cwd: Option<String>,
    paths: Vec<String>,
    untracked: bool,
    // 旧调用方不传：默认只还原工作区（未暂存分组的语义）
    staged: Option<bool>,
    // 改名记录的原路径：restore 需要它才能把被删的原文件恢复回来
    originals: Option<Vec<String>>,
) -> Result<GitCommandOutput, String> {
    let staged = staged.unwrap_or(false);
    let originals = originals.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        git_discard_impl(cwd, paths, untracked, staged, originals)
    })
    .await
    .map_err(|e| format!("git 丢弃改动任务异常：{e}"))?
}

// ---------------------------------------------------------------- 会话检查点（撤销文件改动）

/// 检查点 ref 统一命名空间：前端只给后缀，Rust 负责前缀与字符校验，
/// 避免渲染层借参数写入任意 ref。
const CHECKPOINT_REF_PREFIX: &str = "refs/omp/checkpoints/";

fn checkpoint_ref(name: &str) -> Result<String, String> {
    let name = name.trim().replace('\\', "/");
    let name = name.strip_prefix("refs/omp/checkpoints/").unwrap_or(&name);
    let valid = !name.is_empty()
        && name.len() <= 200
        && !name.contains("..")
        && !name.starts_with('/')
        && !name.ends_with('/')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'));
    if !valid {
        return Err("检查点名称非法".to_string());
    }
    Ok(format!("{CHECKPOINT_REF_PREFIX}{name}"))
}

/// 项目目录在仓库内的前缀（`sub/dir`，仓库根为空串）。
/// 用 `git rev-parse --show-prefix` 而不是路径比较：Windows 下盘符大小写
/// 与分隔符都可能让 `strip_prefix` 误判。
fn workspace_repo_prefix(workspace: &Path) -> Result<String, String> {
    let output = run_git_text(
        &args_of(&["rev-parse", "--show-prefix"]),
        workspace,
        READ_TIMEOUT,
    )?;
    Ok(output.trim().trim_end_matches('/').replace('\\', "/"))
}

/// 把「相对项目目录」的路径转成「相对仓库根」；面板里的路径都是前者。
fn repo_path_of_workspace_path(prefix: &str, path: &str) -> String {
    let normalized = path.trim().replace('\\', "/");
    if prefix.is_empty() {
        normalized
    } else {
        format!("{prefix}/{normalized}")
    }
}

/// 持久化检查点清单：会话链与撤销历史都放在仓库自己的目录，不写进工作区。
#[derive(Clone, Serialize, Deserialize)]
pub struct CheckpointEntry {
    name: String,
    #[serde(rename = "refName")]
    ref_name: String,
    #[serde(rename = "treeOid")]
    tree_oid: String,
    #[serde(rename = "createdAt")]
    created_at: u64,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    files: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct CheckpointRewindRecord {
    #[serde(rename = "redoRef")]
    redo_ref: String,
    paths: Vec<String>,
    #[serde(rename = "targetRef")]
    target_ref: String,
    #[serde(rename = "verifyRef")]
    verify_ref: String,
    #[serde(rename = "createdAt")]
    created_at: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct CheckpointManifest {
    session: String,
    #[serde(rename = "workspacePath")]
    workspace_path: String,
    entries: Vec<CheckpointEntry>,
    #[serde(default)]
    history: Vec<CheckpointRewindRecord>,
}

#[derive(Serialize)]
pub struct CheckpointChain {
    #[serde(rename = "sessionKey")]
    pub session_key: String,
    pub entries: Vec<CheckpointEntry>,
    pub history: Vec<CheckpointRewindRecord>,
}

fn checkpoint_store_dir(repo: &RepoLocation) -> PathBuf {
    repo.git_dir.join("omp-checkpoints")
}

fn checkpoint_manifest_path(repo: &RepoLocation, session: &str) -> PathBuf {
    checkpoint_store_dir(repo).join(format!("{session}.json"))
}

fn load_checkpoint_manifest(
    repo: &RepoLocation,
    session: &str,
) -> Result<CheckpointManifest, String> {
    let path = checkpoint_manifest_path(repo, session);
    match std::fs::read(&path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|error| format!("检查点清单损坏：{error}"))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(CheckpointManifest::default())
        }
        Err(error) => Err(format!("读取检查点清单失败：{error}")),
    }
}

static CHECKPOINT_MANIFEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn save_checkpoint_manifest(
    repo: &RepoLocation,
    manifest: &CheckpointManifest,
) -> Result<(), String> {
    let dir = checkpoint_store_dir(repo);
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建检查点目录失败：{error}"))?;
    let path = checkpoint_manifest_path(repo, &manifest.session);
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec_pretty(manifest)
        .map_err(|error| format!("序列化检查点失败：{error}"))?;
    std::fs::write(&temporary, bytes).map_err(|error| format!("写入检查点失败：{error}"))?;
    if let Err(error) = std::fs::rename(&temporary, &path) {
        let _ = std::fs::remove_file(&temporary);
        return Err(format!("提交检查点清单失败：{error}"));
    }
    Ok(())
}

fn update_checkpoint_manifest(
    repo: &RepoLocation,
    session: &str,
    update: impl FnOnce(&mut CheckpointManifest) -> Result<(), String>,
) -> Result<(), String> {
    let _guard = CHECKPOINT_MANIFEST_LOCK
        .lock()
        .map_err(|_| "检查点清单锁已损坏".to_string())?;
    let mut manifest = load_checkpoint_manifest(repo, session)?;
    if manifest.session.is_empty() {
        manifest.session = session.to_string();
    }
    update(&mut manifest)?;
    save_checkpoint_manifest(repo, &manifest)
}

fn checkpoint_files_between(repo: &RepoLocation, before: &str, after: &str) -> Vec<String> {
    let mut args = args_of(&["diff-tree", "--no-commit-id", "--name-only", "-r", "-z"]);
    args.push(before.to_string());
    args.push(after.to_string());
    args.push("--".to_string());
    run_git(&args, &repo.root, READ_TIMEOUT)
        .ok()
        .filter(|output| output.code == Some(0))
        .map(|output| {
            output
                .stdout
                .split('\0')
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn git_checkpoint_snapshot_impl(cwd: Option<String>, name: String) -> Result<String, String> {
    git_checkpoint_snapshot_with_kind(cwd, name, "change")
}

/// 从 `git add` 失败输出里提取 Windows 保留名等非法路径（`error: invalid path '<path>'`）。
fn invalid_paths_in_git_output(output: &GitOutput) -> Vec<String> {
    output
        .stderr
        .lines()
        .filter_map(|line| {
            line.trim()
                .strip_prefix("error: invalid path '")
                .and_then(|rest| rest.strip_suffix('\''))
        })
        .filter(|path| !path.is_empty() && !path.chars().any(|ch| ch.is_control()))
        .map(str::to_string)
        .collect()
}

fn git_checkpoint_snapshot_with_kind(
    cwd: Option<String>,
    name: String,
    kind: &str,
) -> Result<String, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    // 传入 `<session>/<checkpoint>`；清单按 session 分组。
    let (session, _) = name.split_once('/').ok_or("检查点名称必须包含会话前缀")?;
    checkpoint_ref(&name)?;
    let prefix = workspace_repo_prefix(&workspace)?;
    let pathspec = if prefix.is_empty() {
        ".".to_string()
    } else {
        prefix.clone()
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let index_path = std::env::temp_dir().join(format!(
        "omp-checkpoint-{}-{}.index",
        std::process::id(),
        now
    ));
    let index = index_path.to_string_lossy().to_string();
    let envs = [("GIT_INDEX_FILE", index.as_str())];
    let result = (|| -> Result<String, String> {
        // 复制真实 index，再在临时副本上 add -A；既保留暂存语义，也不碰用户 index。
        let copied = run_git_text(
            &args_of(&["rev-parse", "--git-path", "index"]),
            &repo.root,
            READ_TIMEOUT,
        )
        .ok()
        .and_then(|value| {
            let source = repo.root.join(value.trim());
            std::fs::copy(source, &index_path).ok().map(|_| true)
        })
        .unwrap_or(false);
        if !copied {
            // 只有 unborn 仓库才能退到空 index；有 HEAD 时仍按 HEAD 保留基线语义。
            let head = run_git(
                &args_of(&["rev-parse", "--verify", "HEAD"]),
                &repo.root,
                READ_TIMEOUT,
            )?;
            let tree_ref = if head.code == Some(0) {
                "HEAD"
            } else {
                "--empty"
            };
            let tree = run_git_env(
                &args_of(&["read-tree", tree_ref]),
                &repo.root,
                WRITE_TIMEOUT,
                &envs,
            );
            if let Ok(output) = tree {
                if output.code != Some(0) {
                    return Err(git_failure(&args_of(&["read-tree", tree_ref]), &output));
                }
            }
        }
        // Windows 上名为 `nul` 的保留名文件会让 `git add -A` 整批失败：按报错路径逐个
        // 加 exclude 重试，跳过非法文件名而不是让整个检查点功能瘫痪。
        let mut invalid_paths: Vec<String> = Vec::new();
        let mut add = {
            let mut args = args_of(&["add", "-A", "--"]);
            args.push(pathspec.clone());
            run_git_env(&args, &repo.root, CHECKPOINT_TIMEOUT, &envs)?
        };
        for _ in 0..8 {
            if add.code == Some(0) {
                break;
            }
            let newly: Vec<String> = invalid_paths_in_git_output(&add)
                .into_iter()
                .filter(|path| !invalid_paths.contains(path))
                .collect();
            if newly.is_empty() {
                break;
            }
            invalid_paths.extend(newly);
            let mut args = args_of(&["add", "-A", "--"]);
            args.push(pathspec.clone());
            for path in &invalid_paths {
                args.push(format!(":(exclude,literal){path}"));
            }
            add = run_git_env(&args, &repo.root, CHECKPOINT_TIMEOUT, &envs)?;
        }
        if add.code != Some(0) {
            return Err(git_failure(&args_of(&["add", "-A"]), &add));
        }
        let tree = run_git_env(
            &args_of(&["write-tree"]),
            &repo.root,
            CHECKPOINT_TIMEOUT,
            &envs,
        )?;
        if tree.code != Some(0) {
            return Err(git_failure(&args_of(&["write-tree"]), &tree));
        }
        let tree_oid = tree.stdout.trim().to_string();
        if tree_oid.is_empty() {
            return Err("检查点快照为空".to_string());
        }
        let ref_name = checkpoint_ref(&name)?;
        let update = run_git(
            &args_of(&["update-ref", &ref_name, &tree_oid]),
            &repo.root,
            WRITE_TIMEOUT,
        )?;
        if update.code != Some(0) {
            return Err(git_failure(&args_of(&["update-ref"]), &update));
        }
        update_checkpoint_manifest(&repo, session, |manifest| {
            if manifest.workspace_path.is_empty() {
                manifest.workspace_path = workspace.to_string_lossy().to_string();
            }
            let previous_tree = manifest
                .entries
                .iter()
                .rev()
                .find(|entry| entry.kind != "redo")
                .map(|entry| entry.tree_oid.clone());
            // 基线快照不需要文件清单：前端只显示变更条目，全仓库 ls-tree 既慢
            // 又会让每次 chain 回传整棵树的路径。
            let repo_files = previous_tree
                .as_deref()
                .map(|before| checkpoint_files_between(&repo, before, &tree_oid))
                .unwrap_or_default();
            let strip_workspace = |path: String| {
                if prefix.is_empty() {
                    path
                } else {
                    path.strip_prefix(&format!("{prefix}/"))
                        .unwrap_or(&path)
                        .to_string()
                }
            };
            manifest.entries.retain(|entry| entry.name != name);
            manifest.entries.push(CheckpointEntry {
                name: name.to_string(),
                ref_name: ref_name.clone(),
                tree_oid,
                created_at: now as u64,
                kind: kind.to_string(),
                files: repo_files.into_iter().map(strip_workspace).collect(),
            });
            manifest.entries.sort_by_key(|entry| entry.created_at);
            Ok(())
        })?;
        Ok(ref_name)
    })();
    let _ = std::fs::remove_file(&index_path);
    result
}

#[tauri::command]
pub async fn git_checkpoint_snapshot(
    cwd: Option<String>,
    name: String,
    kind: Option<String>,
) -> Result<String, crate::command_error::CommandError> {
    let kind = kind.unwrap_or_else(|| "change".to_string());
    tauri::async_runtime::spawn_blocking(move || {
        git_checkpoint_snapshot_with_kind(cwd, name, &kind)
    })
    .await
    .map_err(|e| crate::command_error::CommandError::git(format!("创建检查点任务异常：{e}")))?
    .map_err(crate::command_error::CommandError::git)
}

#[tauri::command]
pub async fn git_checkpoint_chain(
    cwd: Option<String>,
    session: String,
) -> Result<CheckpointChain, crate::command_error::CommandError> {
    tauri::async_runtime::spawn_blocking(move || -> Result<CheckpointChain, String> {
        let workspace = project_root(cwd.as_deref())?;
        let repo = locate_repo(&workspace)?;
        checkpoint_ref(&format!("{session}/chain"))?;
        let manifest = load_checkpoint_manifest(&repo, &session)?;
        Ok(CheckpointChain {
            session_key: session,
            entries: manifest.entries,
            history: manifest.history,
        })
    })
    .await
    .map_err(|error| {
        crate::command_error::CommandError::git(format!("读取检查点任务异常：{error}"))
    })?
    .map_err(crate::command_error::CommandError::git)
}

#[tauri::command]
pub async fn git_checkpoint_record_rewind(
    cwd: Option<String>,
    session: String,
    redo_ref: String,
    target_ref: String,
    verify_ref: String,
    paths: Vec<String>,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = project_root(cwd.as_deref())?;
        let repo = locate_repo(&workspace)?;
        checkpoint_ref(&format!("{session}/chain"))?;
        checkpoint_ref(&redo_ref)?;
        checkpoint_ref(&target_ref)?;
        checkpoint_ref(&verify_ref)?;
        update_checkpoint_manifest(&repo, &session, |manifest| {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0);
            manifest.history.push(CheckpointRewindRecord {
                redo_ref,
                paths,
                target_ref,
                verify_ref,
                created_at: now as u64,
            });
            Ok(())
        })?;
        Ok(GitCommandOutput {
            ok: true,
            output: String::new(),
            exit_code: Some(0),
        })
    })
    .await
    .map_err(|error| format!("记录撤销任务异常：{error}"))?
}

#[derive(Serialize)]
pub struct CheckpointPreviewFile {
    pub path: String,
    /// safe / new / deleted 可撤销；modified / type-mismatch / read-failed 不可写；ignored 跳过。
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

fn checkpoint_is_ignored(repo: &RepoLocation, path: &str) -> bool {
    run_git(
        &args_of(&["check-ignore", "--quiet", "--", path]),
        &repo.root,
        READ_TIMEOUT,
    )
    .map(|output| output.code == Some(0))
    .unwrap_or(false)
}

fn checkpoint_ref_exists(repo: &RepoLocation, name: &str) -> Result<bool, String> {
    let ref_name = checkpoint_ref(name)?;
    let kind = run_git(
        &args_of(&["cat-file", "-t", &ref_name]),
        &repo.root,
        READ_TIMEOUT,
    )?;
    Ok(kind.code == Some(0) && kind.stdout.trim() == "tree")
}

fn is_git_meta_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    #[cfg(windows)]
    let normalized = normalized.to_ascii_lowercase();
    normalized == ".git" || normalized.starts_with(".git/")
}

fn checkpoint_path_within_repo(repo: &RepoLocation, path: &str) -> bool {
    // .git 下的对象不是工作区文件：删一个 .git/HEAD 就是损坏仓库。
    if is_git_meta_path(path) {
        return false;
    }
    let root = match repo.root.canonicalize() {
        Ok(root) => root,
        Err(_) => return false,
    };
    let git_dir = match repo.git_dir.canonicalize() {
        Ok(git_dir) => git_dir,
        Err(_) => return false,
    };
    let abs = repo.root.join(path);
    let mut ancestor = abs.parent();
    while let Some(candidate) = ancestor {
        if candidate.exists() {
            return candidate
                .canonicalize()
                .is_ok_and(|real| real.starts_with(&root) && !real.starts_with(&git_dir));
        }
        ancestor = candidate.parent();
    }
    false
}

/// 解析 `rev-parse --verify <ref>:<path>`：退出码非 0 = 快照里没有该路径；
/// 进程失败或输出被截断 = 无法判断，必须 Err，调用方不能当成「文件不存在」删盘。
fn parse_verify_oid(result: Result<GitOutput, String>) -> Result<Option<String>, String> {
    let output = result?;
    if output.truncated {
        return Err("git 输出被截断".to_string());
    }
    if output.code != Some(0) {
        return Ok(None);
    }
    let oid = output.stdout.trim().to_string();
    Ok((!oid.is_empty()).then_some(oid))
}

fn checkpoint_entry_state(
    repo: &RepoLocation,
    verify_ref: &str,
    path: &str,
) -> CheckpointPreviewFile {
    if !checkpoint_path_within_repo(repo, path) {
        return CheckpointPreviewFile {
            path: path.to_string(),
            state: "type-mismatch".to_string(),
            reason: Some("文件路径经符号链接超出仓库范围".to_string()),
            action: None,
        };
    }
    let abs = repo.root.join(path);
    let meta = std::fs::symlink_metadata(&abs);
    let expected = match parse_verify_oid(run_git(
        &args_of(&["rev-parse", "--verify", &format!("{verify_ref}:{path}")]),
        &repo.root,
        READ_TIMEOUT,
    )) {
        Ok(value) => value,
        Err(error) => {
            return CheckpointPreviewFile {
                path: path.to_string(),
                state: "read-failed".to_string(),
                reason: Some(format!("读取会话快照失败：{error}")),
                action: None,
            };
        }
    };
    let mode = run_git(
        &args_of(&["ls-tree", verify_ref, "--", path]),
        &repo.root,
        READ_TIMEOUT,
    )
    .ok()
    .filter(|output| output.code == Some(0))
    .map(|output| output.stdout)
    .unwrap_or_default();
    let expected_symlink = mode.starts_with("120000 ");
    let actual_symlink = meta
        .as_ref()
        .map(|value| value.file_type().is_symlink())
        .unwrap_or(false);
    let actual_dir = meta.as_ref().map(|value| value.is_dir()).unwrap_or(false);
    let (state, reason) = match meta {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if expected.is_some() {
                (
                    "deleted".to_string(),
                    Some("会话已删除，撤销将恢复".to_string()),
                )
            } else {
                (
                    "safe".to_string(),
                    Some("工作区文件不存在，无需修改".to_string()),
                )
            }
        }
        Err(error) => (
            "read-failed".to_string(),
            Some(format!("读取工作区文件失败：{error}")),
        ),
        Ok(_) if actual_dir || expected_symlink != actual_symlink => (
            "type-mismatch".to_string(),
            Some("文件类型或符号链接类型与会话快照不一致".to_string()),
        ),
        Ok(_) if expected.is_none() => (
            "new".to_string(),
            Some("会话新增文件，撤销将删除".to_string()),
        ),
        Ok(_) => {
            let oid = expected.unwrap();
            if expected_symlink {
                let target = std::fs::read_link(&abs)
                    .ok()
                    .map(|path| path.as_os_str().to_string_lossy().into_owned());
                let stored = run_git(
                    &args_of(&["cat-file", "blob", &oid]),
                    &repo.root,
                    READ_TIMEOUT,
                )
                .ok()
                .filter(|output| output.code == Some(0))
                .map(|output| output.stdout.trim_end_matches(['\r', '\n']).to_string());
                return match (target, stored) {
                    (Some(target), Some(stored)) if target == stored => CheckpointPreviewFile {
                        path: path.to_string(),
                        state: "safe".to_string(),
                        reason: None,
                        action: Some("restore".to_string()),
                    },
                    _ => CheckpointPreviewFile {
                        path: path.to_string(),
                        state: "modified".to_string(),
                        reason: Some("符号链接目标与会话最后快照不一致".to_string()),
                        action: None,
                    },
                };
            }
            // 按路径 attribute 比较，避免 Windows 换行风格造成误判。
            let mut args = args_of(&["hash-object"]);
            args.push(format!("--path={path}"));
            args.extend(args_of(&["--", path]));
            match run_git(&args, &repo.root, READ_TIMEOUT) {
                Ok(output) if output.code == Some(0) && output.stdout.trim() == oid => {
                    ("safe".to_string(), None)
                }
                _ => (
                    "modified".to_string(),
                    Some("文件内容与会话最后快照不一致".to_string()),
                ),
            }
        }
    };
    let action = match state.as_str() {
        "deleted" | "safe" => Some("restore".to_string()),
        "new" => Some("delete".to_string()),
        _ => None,
    };
    CheckpointPreviewFile {
        path: path.to_string(),
        reason,
        state,
        action,
    }
}

#[tauri::command]
pub async fn git_checkpoint_drop_rewind(
    cwd: Option<String>,
    session: String,
    redo_ref: String,
    paths: Option<Vec<String>>,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let workspace = project_root(cwd.as_deref())?;
        let repo = locate_repo(&workspace)?;
        checkpoint_ref(&format!("{session}/chain"))?;
        update_checkpoint_manifest(&repo, &session, |manifest| {
            if let Some(paths) = paths {
                for item in &mut manifest.history {
                    if item.redo_ref == redo_ref {
                        item.paths.retain(|path| !paths.contains(path));
                    }
                }
                manifest.history.retain(|item| !item.paths.is_empty());
            } else {
                manifest.history.retain(|item| item.redo_ref != redo_ref);
            }
            Ok(())
        })?;
        Ok(GitCommandOutput {
            ok: true,
            output: String::new(),
            exit_code: Some(0),
        })
    })
    .await
    .map_err(|error| format!("更新撤销历史任务异常：{error}"))?
}

fn git_checkpoint_preview_impl(
    cwd: Option<String>,
    verify_ref: String,
    paths: Vec<String>,
) -> Result<Vec<CheckpointPreviewFile>, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let verify = checkpoint_ref(&verify_ref)?;
    let prefix = workspace_repo_prefix(&workspace)?;
    let paths = repo_relative_paths(&paths)?;
    if !checkpoint_ref_exists(&repo, &verify)? {
        return Err("校验检查点不存在或已损坏".to_string());
    }
    Ok(paths
        .into_iter()
        .map(|path| {
            let repo_path = repo_path_of_workspace_path(&prefix, &path);
            let mut file = checkpoint_entry_state(&repo, &verify, &repo_path);
            if checkpoint_is_ignored(&repo, &repo_path) {
                file.state = "ignored".to_string();
                file.reason = Some("文件被 .gitignore 排除，不自动撤销".to_string());
                file.action = None;
            }
            file.path = path;
            file
        })
        .collect())
}

#[tauri::command]
pub async fn git_checkpoint_preview(
    cwd: Option<String>,
    verify_ref: String,
    paths: Vec<String>,
) -> Result<Vec<CheckpointPreviewFile>, crate::command_error::CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        git_checkpoint_preview_impl(cwd, verify_ref, paths)
    })
    .await
    .map_err(|e| crate::command_error::CommandError::git(format!("检查点预检任务异常：{e}")))?
    .map_err(crate::command_error::CommandError::git)
}

#[derive(Serialize)]
pub struct CheckpointRewindResult {
    pub ok: bool,
    pub output: String,
    pub files: Vec<CheckpointPreviewFile>,
}

fn git_checkpoint_rewind_impl(
    cwd: Option<String>,
    target_ref: String,
    verify_ref: Option<String>,
    paths: Vec<String>,
    dry_run: bool,
) -> Result<CheckpointRewindResult, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let target = checkpoint_ref(&target_ref)?;
    let verify = verify_ref.map(|name| checkpoint_ref(&name)).transpose()?;
    let prefix = workspace_repo_prefix(&workspace)?;
    let paths = repo_relative_paths(&paths)?;
    if !checkpoint_ref_exists(&repo, &target)? {
        return Err("目标检查点不存在或已损坏".to_string());
    }
    if let Some(verify) = &verify {
        if !checkpoint_ref_exists(&repo, verify)? {
            return Err("校验检查点不存在或已损坏".to_string());
        }
    }
    let files: Vec<CheckpointPreviewFile> = paths
        .iter()
        .map(|path| {
            let repo_path = repo_path_of_workspace_path(&prefix, path);
            let mut file =
                checkpoint_entry_state(&repo, verify.as_deref().unwrap_or(&target), &repo_path);
            if checkpoint_is_ignored(&repo, &repo_path) {
                file.state = "ignored".to_string();
                file.reason = Some("文件被 .gitignore 排除，不自动撤销".to_string());
                file.action = None;
            }
            file.path = path.clone();
            file
        })
        .collect();
    let is_safe = |state: &str| matches!(state, "safe" | "new" | "deleted" | "ignored");
    let unsafe_count = files.iter().filter(|item| !is_safe(&item.state)).count();
    if dry_run || unsafe_count > 0 {
        return Ok(CheckpointRewindResult {
            ok: unsafe_count == 0,
            output: if unsafe_count > 0 {
                format!("{unsafe_count} 个文件不能安全撤销，未写入任何文件")
            } else {
                String::new()
            },
            files,
        });
    }
    let mut failures: Vec<String> = Vec::new();
    for path in &paths {
        let repo_path = repo_path_of_workspace_path(&prefix, path);
        if checkpoint_is_ignored(&repo, &repo_path) {
            continue;
        }
        if !checkpoint_path_within_repo(&repo, &repo_path) {
            failures.push(format!("{path}：文件路径经符号链接超出仓库范围"));
            continue;
        }
        let in_target = match parse_verify_oid(run_git(
            &args_of(&["rev-parse", "--verify", &format!("{target}:{repo_path}")]),
            &repo.root,
            READ_TIMEOUT,
        )) {
            Ok(value) => value,
            Err(error) => {
                // 读不到快照时宁可不撤销，也不能把「未知」当成「快照里没有」删文件。
                failures.push(format!("{path}：读取快照失败：{error}"));
                continue;
            }
        };
        if in_target.is_some() {
            let restore = run_git(
                &args_of(&[
                    "restore",
                    "--source",
                    &target,
                    "--worktree",
                    "--",
                    &repo_path,
                ]),
                &repo.root,
                WRITE_TIMEOUT,
            )?;
            if restore.code != Some(0) {
                failures.push(format!(
                    "{path}：{}",
                    git_failure(&args_of(&["restore"]), &restore)
                ));
            }
        } else {
            let abs = repo.root.join(&repo_path);
            if abs.is_file() || abs.is_symlink() {
                if let Err(err) = std::fs::remove_file(&abs) {
                    failures.push(format!("{path}：{err}"));
                }
            }
        }
    }
    if failures.is_empty() {
        log::info!("检查点恢复 {} 个文件到 {}", paths.len(), target);
        Ok(CheckpointRewindResult {
            ok: true,
            output: String::new(),
            files,
        })
    } else {
        Ok(CheckpointRewindResult {
            ok: false,
            output: failures.join("\n"),
            files,
        })
    }
}

#[tauri::command]
pub async fn git_checkpoint_rewind(
    cwd: Option<String>,
    target_ref: String,
    verify_ref: Option<String>,
    paths: Vec<String>,
    dry_run: bool,
) -> Result<CheckpointRewindResult, crate::command_error::CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        git_checkpoint_rewind_impl(cwd, target_ref, verify_ref, paths, dry_run)
    })
    .await
    .map_err(|e| crate::command_error::CommandError::git(format!("检查点恢复任务异常：{e}")))?
    .map_err(crate::command_error::CommandError::git)
}

/// 推送目标解析：`branch.<name>.remote` → `remote.pushDefault` → 名为 origin 的
/// remote → 仓库里唯一的 remote。都没有就让用户自己配，不要瞎猜。
fn resolve_push_remote(root: &Path, branch: &str) -> Option<String> {
    let config = |key: &str| -> Option<String> {
        let value = run_git_text(&args_of(&["config", "--get", key]), root, READ_TIMEOUT).ok()?;
        let trimmed = value.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    };
    if let Some(remote) = config(&format!("branch.{branch}.remote")) {
        return Some(remote);
    }
    if let Some(remote) = config("remote.pushDefault") {
        return Some(remote);
    }
    let listed = run_git_text(&args_of(&["remote"]), root, READ_TIMEOUT).unwrap_or_default();
    let remotes: Vec<&str> = listed
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if remotes.iter().any(|remote| *remote == "origin") {
        return Some("origin".to_string());
    }
    match remotes.as_slice() {
        [only] => Some((*only).to_string()),
        _ => None,
    }
}

/// 跨平台项目身份：读仓库的 `remote.origin.url` 并规整成可比对的形态。
///
/// 两端拉的是同一个仓库，因此 URL 天然相同；绝对路径（`F:\x` 与
/// `/home/x`）则一定不同。规整只做三件事：去尾部 `.git`、去尾部斜杠、
/// 把 `git@host:path` 与 `https://host/path` 统一成 `host/path`。
/// 拿不到远端（非 git 仓库 / 没配 origin）返回空串，由调用方退化为目录名。
fn git_remote_url_impl(cwd: Option<String>) -> Result<String, String> {
    let workspace = project_root(cwd.as_deref())?;
    let root = match locate_repo(&workspace) {
        Ok(repo) => repo.root,
        // 不是 git 仓库不是错误：会话同步允许纯目录项目
        Err(_) => return Ok(String::new()),
    };
    let raw = run_git_text(
        &args_of(&["config", "--get", "remote.origin.url"]),
        &root,
        READ_TIMEOUT,
    )
    .unwrap_or_default();
    Ok(normalize_remote_url(&raw))
}

/// 远端 URL 规整。见 [`git_remote_url_impl`] 的说明。
fn normalize_remote_url(raw: &str) -> String {
    let mut text = raw.trim().trim_end_matches('/').to_string();
    if text.is_empty() {
        return text;
    }
    if let Some(stripped) = text.strip_suffix(".git") {
        text = stripped.to_string();
    }
    // scp 形态 git@host:owner/repo → host/owner/repo
    if let Some((user_host, path)) = text.split_once(':') {
        if !text.contains("://") && path.contains('/') {
            let host = user_host.rsplit('@').next().unwrap_or(user_host);
            return format!("{}/{}", host.trim(), path.trim_matches('/'));
        }
    }
    // https://host/owner/repo 与 ssh://git@host/owner/repo → host/owner/repo
    if let Some((_, rest)) = text.split_once("://") {
        let without_user = match rest.split_once('@') {
            Some((_, tail)) => tail,
            None => rest,
        };
        return without_user.trim_end_matches('/').to_string();
    }
    text
}

/// 会话同步用它做跨平台项目匹配：同一仓库的两台机器必须算出同一个值。
#[tauri::command]
pub async fn git_remote_url(cwd: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_remote_url_impl(cwd))
        .await
        .map_err(|error| format!("读取 git 远端任务失败：{error}"))?
}

fn git_push_impl(cwd: Option<String>, force: bool) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let status = git_status_impl(cwd.clone())?;
    let branch = match (status.detached, status.branch.as_deref()) {
        (false, Some(name)) if !name.is_empty() => name.to_string(),
        // detached HEAD 没有可推的 ref，硬推等于把用户当诱饵
        _ => return Err("当前处于游离 HEAD，没有可推送的分支".to_string()),
    };
    // --force-with-lease 而不是 --force：远端在本次 fetch 之后又被别人推过时，
    // 强制推送会被拒绝，避免把别人的提交冲掉。
    let mut args = args_of(&["push"]);
    if force {
        args.push("--force-with-lease".to_string());
    }
    if status.upstream.is_none() {
        let remote = resolve_push_remote(&repo.root, &branch)
            .ok_or("没有上游分支，也找不到可用的远端；请先为该分支设置上游")?;
        args.push("--set-upstream".to_string());
        args.push(remote);
        args.push(branch);
    }
    run_git_mutation(&args, &repo.root, PUSH_TIMEOUT)
}

/// force=true 走 `--force-with-lease`（远端被他人更新过时仍会拒绝）。
#[tauri::command]
pub async fn git_push(
    cwd: Option<String>,
    force: Option<bool>,
) -> Result<GitCommandOutput, String> {
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || git_push_impl(cwd, force))
        .await
        .map_err(|e| format!("git 推送任务异常：{e}"))?
}

// ---------------------------------------------------------------- 会话级 worktree
//
// 对齐 omp 的 /wt 语义（该命令只在 TUI 的 interactive-mode 里有，RPC 模式不可达——
// 已核对 omp 18.8.6 源码 modes/interactive-mode.ts），桌面端自建：
// `git worktree add -b wt/<时间戳> <路径>` 把会话隔离进独立工作树，
// 原检出目录不动。路径落在 omp 管理的 worktree 基目录（~/.omp/wt），
// 让 `omp worktree list/clear` 也能看见。

/// worktree 基目录：与 omp 的 `getWorktreeDir()` 同源（~/.omp/wt）。
/// 主目录定位沿用仓库约定（USERPROFILE，非 Windows 回退 HOME，见 plugins.rs / capabilities.rs）。
fn omp_worktree_base() -> Result<PathBuf, String> {
    worktree_base_in(std::env::var_os("USERPROFILE"), std::env::var_os("HOME"))
}

/// 纯函数形态：便于单测直接喂参数，不用改进程级环境变量（影响并行测试的其他线程）。
/// 空串也算缺失：CMD 的 `set X=` 会留下空值。**先逐个 filter 再 or**——若先 `.or()`
/// 再 filter，`Some("")` 会短路掉 HOME，回退永远轮不到（回调测试踩过这个顺序坑）。
fn worktree_base_in(
    userprofile: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Result<PathBuf, String> {
    let home = userprofile
        .filter(|v| !v.is_empty())
        .or_else(|| home.filter(|v| !v.is_empty()))
        .map(PathBuf::from)
        .ok_or("无法定位用户主目录（USERPROFILE / HOME）")?;
    Ok(home.join(".omp").join("wt"))
}

/// 默认分支名：wt/<yyyymmdd-hhmmss>-<纳秒>-<序号>，避免同秒创建互相冲突
fn session_worktree_branch_name(now: chrono::DateTime<chrono::Local>) -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    format!(
        "wt/{}-{}-{}",
        now.format("%Y%m%d-%H%M%S"),
        now.timestamp_subsec_nanos(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorktreeCreated {
    /// worktree 绝对路径（会话启动的 --cwd 应指向这里）
    pub path: String,
    /// 新建分支名
    pub branch: String,
    /// 分叉自哪个检出目录
    pub source_cwd: String,
    /// 分叉时的 HEAD（提示用）
    pub base_commit: String,
}

/// `git worktree list --porcelain` 的一条记录（解析中间态）。
struct RawWorktree {
    path: String,
    head: Option<String>,
    branch: Option<String>,
    detached: bool,
    bare: bool,
    locked: Option<String>,
    prunable: Option<String>,
}

/// 解析 `git worktree list --porcelain`：记录之间用空行分隔，每个记录以
/// `worktree <path>` 开头；branch 字段带 `refs/heads/` 前缀，这里直接裁成短名。
fn parse_worktree_list(raw: &str) -> Vec<RawWorktree> {
    let mut entries: Vec<RawWorktree> = Vec::new();
    let mut current: Option<RawWorktree> = None;
    for line in raw.lines() {
        if line.trim().is_empty() {
            if let Some(item) = current.take() {
                entries.push(item);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            if let Some(item) = current.take() {
                entries.push(item);
            }
            current = Some(RawWorktree {
                path: rest.trim().to_string(),
                head: None,
                branch: None,
                detached: false,
                bare: false,
                locked: None,
                prunable: None,
            });
            continue;
        }
        let Some(item) = current.as_mut() else {
            continue;
        };
        if let Some(rest) = line.strip_prefix("HEAD ") {
            item.head = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("branch ") {
            item.branch = Some(rest.trim().trim_start_matches("refs/heads/").to_string());
        } else if line == "detached" {
            item.detached = true;
        } else if line == "bare" {
            item.bare = true;
        } else if let Some(rest) = line.strip_prefix("locked") {
            item.locked = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("prunable") {
            item.prunable = Some(rest.trim().to_string());
        }
    }
    if let Some(item) = current {
        entries.push(item);
    }
    entries
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeEntry {
    /// worktree 绝对路径
    pub path: String,
    /// 该工作树的 HEAD，裸仓库可能为空
    pub head: Option<String>,
    /// 检出的本地分支短名；detached 或裸仓库为 None
    pub branch: Option<String>,
    pub detached: bool,
    pub bare: bool,
    /// 有值即被锁定（值是 git 给的锁原因，可能为空串）
    pub locked: Option<String>,
    /// 有值即可被 prune（通常是目录已不存在）
    pub prunable: Option<String>,
    /// 第一条记录 = 主工作树（用户平时打开的检出）
    pub is_main: bool,
    /// 路径是否在 omp 管理的 ~/.omp/wt 下：目录缺失的登记记录仍可管理
    pub managed: bool,
    /// 已暂存、未暂存、冲突或未跟踪；目录缺失时为 false
    pub dirty: bool,
    /// 存在未跟踪文件；目录缺失时为 false
    pub untracked: bool,
}

fn managed_worktree_target(base_canonical: &Path, target: &Path) -> bool {
    target
        .canonicalize()
        .or_else(|_| {
            target
                .parent()
                .unwrap_or(target)
                .canonicalize()
                .map(|parent| parent.join(target.file_name().unwrap_or_default()))
        })
        .is_ok_and(|real| {
            if real == base_canonical {
                return false;
            }
            let Some(name) = target.file_name().and_then(|name| name.to_str()) else {
                return false;
            };
            base_canonical.join(name) == real
                || target
                    .canonicalize()
                    .is_ok_and(|canonical| canonical.starts_with(base_canonical))
        })
}

fn worktree_dirty_flags(path: &Path) -> Result<Option<(bool, bool)>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let raw = run_git_text(
        &args_of(&["status", "--porcelain=v2", "-z", "--untracked-files=all"]),
        path,
        READ_TIMEOUT,
    )?;
    let parsed = parse_status(&raw);
    Ok(Some((
        !parsed.entries.is_empty(),
        parsed.entries.iter().any(|entry| entry.tag == '?'),
    )))
}

/// 单个工作树损坏不应让整个列表失败；探测失败按脏处理，避免界面误报干净。
fn worktree_list_dirty_flags(path: &Path) -> Option<(bool, bool)> {
    match worktree_dirty_flags(path) {
        Ok(flags) => flags,
        Err(error) => {
            log::warn!("worktree 状态探测失败（{}）：{error}", path.display());
            Some((true, false))
        }
    }
}

fn worktree_entry_from_raw(
    item: RawWorktree,
    index: usize,
    base_canonical: Option<&Path>,
) -> GitWorktreeEntry {
    let managed =
        base_canonical.is_some_and(|base| managed_worktree_target(base, Path::new(&item.path)));
    let (dirty, untracked) = if item.bare || item.prunable.is_some() {
        (false, false)
    } else {
        worktree_list_dirty_flags(Path::new(&item.path)).unwrap_or((false, false))
    };
    GitWorktreeEntry {
        path: item.path,
        head: item.head,
        branch: item.branch,
        detached: item.detached,
        bare: item.bare,
        locked: item.locked,
        prunable: item.prunable,
        is_main: index == 0,
        managed,
        dirty,
        untracked,
    }
}

fn git_worktree_list_impl(cwd: Option<String>) -> Result<Vec<GitWorktreeEntry>, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let raw = run_git_text(
        &args_of(&["worktree", "list", "--porcelain"]),
        &repo.root,
        READ_TIMEOUT,
    )?;
    let base = omp_worktree_base()
        .ok()
        .and_then(|path| path.canonicalize().ok());
    Ok(parse_worktree_list(&raw)
        .into_iter()
        .enumerate()
        .map(|(index, item)| worktree_entry_from_raw(item, index, base.as_deref()))
        .collect())
}

/// 列出仓库的全部工作树（含主检出）。供「项目右键 → 查看 worktree 列表」与
/// 分支选择器标记「已被其他工作树占用」使用。
#[tauri::command]
pub async fn git_worktree_list(cwd: Option<String>) -> Result<Vec<GitWorktreeEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || git_worktree_list_impl(cwd))
        .await
        .map_err(|e| format!("git worktree 列表任务异常：{e}"))?
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WorktreeBranchMode {
    Create,
    Checkout,
}

#[derive(Debug)]
struct CreatedWorktree {
    path: String,
    branch: String,
    base_commit: String,
}

/// 未登记的空目录与同基准提交的悬空分支，是上次 `worktree add` 失败留下的残骸。
/// 只恢复这两种状态；非空目录、已登记工作树与有新提交的分支一律拒绝。
fn create_worktree_at(
    repo: &RepoLocation,
    worktree_path: &Path,
    branch: &str,
    mode: WorktreeBranchMode,
) -> Result<CreatedWorktree, String> {
    let base_commit = run_git_text(
        &args_of(&["rev-parse", "--verify", "HEAD"]),
        &repo.root,
        READ_TIMEOUT,
    )
    .map_err(|e| format!("无法读取 HEAD（若仓库还没有任何提交则无法分叉）：{e}"))?
    .trim()
    .to_string();
    let branch_ref = format!("refs/heads/{branch}");
    let raw = run_git_text(
        &args_of(&["worktree", "list", "--porcelain"]),
        &repo.root,
        READ_TIMEOUT,
    )?;
    let worktrees = parse_worktree_list(&raw);
    // ~/.omp/wt 可能是目录联接：比较时先解析目标，避免把已登记工作树误判为新路径。
    let comparison_path = worktree_path.canonicalize().unwrap_or_else(|_| {
        worktree_path
            .parent()
            .and_then(|parent| parent.canonicalize().ok())
            .map(|parent| parent.join(worktree_path.file_name().unwrap_or_default()))
            .unwrap_or_else(|| worktree_path.to_path_buf())
    });
    let path_key = worktree_path_key(&comparison_path.to_string_lossy());
    let registered = worktrees
        .iter()
        .any(|entry| worktree_entry_matches(&entry.path, &path_key));
    if registered {
        return Err(format!("worktree 路径已登记：{}", worktree_path.display()));
    }
    let occupied = worktrees
        .iter()
        .any(|entry| entry.branch.as_deref() == Some(branch));
    if occupied {
        return Err(format!("分支已被其他工作树检出：{branch}"));
    }

    let existing = run_git(
        &args_of(&["rev-parse", "--verify", "--quiet", &branch_ref]),
        &repo.root,
        READ_TIMEOUT,
    )?;
    let existing_commit = match existing.code {
        Some(0) => Some(existing.stdout.trim().to_string()),
        Some(1) => None,
        _ => return Err(git_failure(&args_of(&["rev-parse"]), &existing)),
    };
    let branch_created = match (mode, existing_commit.as_deref()) {
        (WorktreeBranchMode::Create, Some(commit)) => {
            if commit != base_commit {
                return Err(format!(
                    "分支 {branch} 已存在且 HEAD 与基准提交不同（{commit} ≠ {base_commit}），未重置分支"
                ));
            }
            false
        }
        (WorktreeBranchMode::Checkout, None) => {
            return Err(format!("分支不存在：{branch}"));
        }
        _ => existing_commit.is_none(),
    };

    if worktree_path.exists() {
        let metadata = std::fs::symlink_metadata(worktree_path)
            .map_err(|e| format!("读取 worktree 路径失败（{}）：{e}", worktree_path.display()))?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(format!(
                "worktree 路径不是目录：{}",
                worktree_path.display()
            ));
        }
        let mut entries = std::fs::read_dir(worktree_path)
            .map_err(|e| format!("读取 worktree 目录失败（{}）：{e}", worktree_path.display()))?;
        if entries.next().is_some() {
            return Err(format!(
                "worktree 路径已存在且不为空，拒绝覆盖：{}",
                worktree_path.display()
            ));
        }
        std::fs::remove_dir(worktree_path).map_err(|e| {
            format!(
                "清理空 worktree 残留失败（{}）：{e}",
                worktree_path.display()
            )
        })?;
    }
    // 先原子占用空目录再交给 git：既避免检查与创建之间的并发窗口，
    // 也保证失败回滚只会删本次调用亲手创建的目录。
    std::fs::create_dir(worktree_path)
        .map_err(|e| format!("创建 worktree 目录失败（{}）：{e}", worktree_path.display()))?;
    if branch_created {
        let result = run_git_mutation(
            &args_of(&["branch", branch, base_commit.as_str()]),
            &repo.root,
            WRITE_TIMEOUT,
        )?;
        if !result.ok {
            let _ = std::fs::remove_dir(worktree_path);
            return Err(format!("git branch 创建失败：{}", result.output));
        }
    }
    let path_str = worktree_path.to_string_lossy().to_string();
    let args = args_of(&["worktree", "add", &path_str, branch]);
    let result = run_git_mutation(&args, &repo.root, WRITE_TIMEOUT);
    match result {
        Ok(result) if result.ok => Ok(CreatedWorktree {
            path: path_str,
            branch: branch.to_string(),
            base_commit: base_commit.to_string(),
        }),
        failure => {
            // git 可能已登记目标后才在 hook 阶段失败；目标目录由本次调用独占创建，
            // 先移除登记。已有分支本身不删，只有本次新建且状态未变的分支才回收。
            let latest = run_git_text(
                &args_of(&["worktree", "list", "--porcelain"]),
                &repo.root,
                READ_TIMEOUT,
            )
            .unwrap_or_default();
            let latest_entries = parse_worktree_list(&latest);
            let mut still_checked_out = latest_entries
                .iter()
                .any(|entry| entry.branch.as_deref() == Some(branch));
            if latest_entries
                .iter()
                .any(|entry| worktree_entry_matches(&entry.path, &path_key))
            {
                let dirty = run_git_text(
                    &args_of(&["status", "--porcelain"]),
                    worktree_path,
                    READ_TIMEOUT,
                )
                .map(|status| !status.trim().is_empty())
                .unwrap_or(true);
                if dirty {
                    log::warn!(
                        "保留 worktree（{}）：创建失败但目录内有改动，不自动删除",
                        worktree_path.display()
                    );
                } else if let Err(error) = run_git_mutation(
                    &args_of(&["worktree", "remove", "--force", &path_str]),
                    &repo.root,
                    WRITE_TIMEOUT,
                ) {
                    log::warn!(
                        "回滚 worktree 登记失败（{}）：{error}",
                        worktree_path.display()
                    );
                } else {
                    still_checked_out = run_git_text(
                        &args_of(&["worktree", "list", "--porcelain"]),
                        &repo.root,
                        READ_TIMEOUT,
                    )
                    .unwrap_or_default()
                    .lines()
                    .any(|line| line.strip_prefix("branch ") == Some(branch_ref.as_str()));
                }
            }
            if branch_created {
                let branch_head = run_git_text(
                    &args_of(&["rev-parse", "--verify", &branch_ref]),
                    &repo.root,
                    READ_TIMEOUT,
                )
                .ok();
                let branch_unchanged = branch_head
                    .as_deref()
                    .map(|head| head.trim() == base_commit)
                    .unwrap_or(false);
                if branch_unchanged && !still_checked_out {
                    if let Err(error) = run_git_mutation(
                        &args_of(&["branch", "-D", branch]),
                        &repo.root,
                        WRITE_TIMEOUT,
                    ) {
                        log::warn!("回滚 worktree 新分支 {branch} 失败：{error}");
                    }
                } else {
                    log::warn!("保留 worktree 分支 {branch}：创建后状态已变化，不自动删除");
                }
            }
            if worktree_path.exists() {
                let empty = std::fs::read_dir(worktree_path)
                    .map(|mut entries| entries.next().is_none())
                    .unwrap_or(false);
                if empty {
                    if let Err(error) = std::fs::remove_dir(worktree_path) {
                        log::warn!(
                            "回滚空 worktree 目录失败（{}）：{error}",
                            worktree_path.display()
                        );
                    }
                }
            }
            match failure {
                Ok(result) => Err(format!("git worktree add 失败：{}", result.output)),
                Err(error) => Err(format!("git worktree add 失败：{error}")),
            }
        }
    }
}

fn git_worktree_create_impl(
    cwd: Option<String>,
    new_branch: Option<String>,
    checkout_branch: Option<String>,
) -> Result<SessionWorktreeCreated, String> {
    // 三种形态：默认时间戳新分支（对齐 omp /wt）/ 指定新分支名（-b 新建并检出）/
    // 检出已有分支（会话直接跑在该分支上）。显式名走 check_ref_name：顺带挡掉
    // '-' 开头的注入形态（被 git 当选项），空白即报错而不是静默换成时间戳分支。
    if new_branch.is_some() && checkout_branch.is_some() {
        return Err("new_branch 与 checkout_branch 只能二选一".to_string());
    }
    let checkout_existing = checkout_branch.is_some();
    let branch = match new_branch.or(checkout_branch) {
        Some(name) => check_ref_name(&name, "分支名")?,
        None => session_worktree_branch_name(chrono::Local::now()),
    };
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;

    // 路径 = ~/.omp/wt/<branch slug>-<主仓库路径 hash>，与 omp 命名规则一致；
    // 主仓库路径 hash 用同样截断的简单指纹即可——只求唯一性，不求与 omp 逐位相同
    let slug: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let hash_input = repo.root.to_string_lossy();
    let hash: u64 = hash_input.bytes().fold(0xcbf29ce484222325u64, |acc, b| {
        (acc ^ b as u64).wrapping_mul(0x100000001b3)
    });
    let base = omp_worktree_base()?;
    // slug 生成时已把非 [A-Za-z0-9.\-_] 全映射成 '-'，'/' 不可能残留，无需再 replace
    let worktree_path = base.join(format!("{}-{:016x}", slug, hash));
    std::fs::create_dir_all(&base).map_err(|e| format!("创建 worktree 基目录失败：{e}"))?;

    let created = create_worktree_at(
        &repo,
        &worktree_path,
        &branch,
        if checkout_existing {
            WorktreeBranchMode::Checkout
        } else {
            WorktreeBranchMode::Create
        },
    )?;
    if let Err(error) = copy_project_config(&repo.root, std::path::Path::new(&created.path)) {
        // 钩子可能已产出文件，强删会丢用户数据；保留现场供检查或手动清理。
        return Err(format!("{error}；工作树保留在 {}", created.path));
    }
    Ok(SessionWorktreeCreated {
        path: created.path,
        branch: created.branch,
        source_cwd: repo.root.to_string_lossy().to_string(),
        base_commit: created.base_commit,
    })
}

/// omp 只从会话 cwd 发现项目配置；worktree 不在主检出内部，因此复制源项目配置。
/// 只复制指令文件与 mcp.json / .mcp.json，不复制 .env 或其他 ignored 文件；已有配置不覆盖。
fn copy_project_config(source: &std::path::Path, worktree: &std::path::Path) -> Result<(), String> {
    let source_dir = source.join(".omp");
    let target_dir = worktree.join(".omp");
    let worktree_real = worktree
        .canonicalize()
        .map_err(|error| format!("读取 worktree 失败（{}）：{error}", worktree.display()))?;
    let mut files = Vec::new();
    for filename in [
        "AGENTS.md",
        "AGENTS.evolved.md",
        "RULES.md",
        "SYSTEM.md",
        "APPEND_SYSTEM.md",
        "mcp.json",
        ".mcp.json",
    ] {
        let from = source_dir.join(filename);
        if from.is_file() {
            if std::fs::symlink_metadata(&from).is_ok_and(|meta| meta.file_type().is_symlink()) {
                return Err(format!(
                    "拒绝复制项目配置：源文件是符号链接（{}）",
                    from.display()
                ));
            }
            files.push((
                from,
                target_dir.join(filename),
                format!("/.omp/{filename}\n"),
            ));
        }
    }
    // 根目录 AGENTS.md 是 omp 的兼容入口；.omp/AGENTS.md 存在时优先，避免复制被遮蔽的文件。
    let root_agents = source.join("AGENTS.md");
    if !source_dir.join("AGENTS.md").is_file() && root_agents.is_file() {
        if std::fs::symlink_metadata(&root_agents).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(format!(
                "拒绝复制项目配置：源文件是符号链接（{}）",
                root_agents.display()
            ));
        }
        files.push((
            root_agents,
            worktree.join("AGENTS.md"),
            "/AGENTS.md\n".to_string(),
        ));
    }
    let mut copied = Vec::new();
    for (from, to, ignore) in files {
        if std::fs::symlink_metadata(&to).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(format!("拒绝复制项目配置：{} 是符号链接", to.display()));
        }
        if to.exists() {
            if !to.is_file() {
                return Err(format!(
                    "拒绝复制项目配置：目标不是普通文件（{}）",
                    to.display()
                ));
            }
            continue;
        }
        let parent = to
            .parent()
            .ok_or_else(|| "项目配置目标路径无效".to_string())?;
        match std::fs::symlink_metadata(parent) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir_all(parent).map_err(|error| {
                    format!(
                        "创建 worktree 配置目录失败（{}）：{error}",
                        parent.display()
                    )
                })?;
            }
            Err(error) => {
                return Err(format!(
                    "读取 worktree 配置目录失败（{}）：{error}",
                    parent.display()
                ));
            }
        }
        let expected = worktree_real.join(parent.strip_prefix(worktree).unwrap_or(parent));
        let real = parent.canonicalize().map_err(|error| {
            format!(
                "读取 worktree 配置目录失败（{}）：{error}",
                parent.display()
            )
        })?;
        if worktree_path_key(&real.to_string_lossy())
            != worktree_path_key(&expected.to_string_lossy())
        {
            return Err(format!(
                "拒绝复制项目配置：{} 是符号链接或目录联接",
                parent.display()
            ));
        }
        std::fs::copy(&from, &to).map_err(|error| {
            format!(
                "worktree 已创建，但复制项目配置失败（{}）：{error}",
                from.display()
            )
        })?;
        copied.push(ignore);
    }
    if !copied.is_empty() {
        append_worktree_excludes(worktree, &copied)?;
    }
    Ok(())
}

/// 复制进来的配置只对当前工作树隐藏。默认 `info/exclude` 是仓库公共文件，
/// 直接追加会让主检出同名文件也消失；用 worktreeConfig 指向各自 admin 目录下的文件。
fn append_worktree_excludes(worktree: &Path, copied: &[String]) -> Result<(), String> {
    use std::io::Write as _;

    let configured = run_git_text(
        &args_of(&["config", "--path", "--get", "core.excludesFile"]),
        worktree,
        READ_TIMEOUT,
    )
    .ok()
    .map(|value| value.trim().to_string())
    .filter(|value| !value.is_empty());
    let result = run_git_mutation(
        &args_of(&["config", "extensions.worktreeConfig", "true"]),
        worktree,
        WRITE_TIMEOUT,
    )?;
    if !result.ok {
        return Err(format!("启用 worktreeConfig 失败：{}", result.output));
    }
    let exclude = std::path::Path::new(
        run_git_text(
            &args_of(&["rev-parse", "--absolute-git-dir"]),
            worktree,
            READ_TIMEOUT,
        )?
        .trim(),
    )
    .join("info/exclude");
    // 默认 info/exclude 是公共文件；worktreeConfig 启用后才能读取已有 worktree 级配置。
    let local_configured = run_git_text(
        &args_of(&["config", "--worktree", "--path", "--get", "core.excludesFile"]),
        worktree,
        READ_TIMEOUT,
    )
    .ok()
    .map(|value| value.trim().to_string())
    .filter(|value| !value.is_empty());
    let exclude = if let Some(original) = local_configured {
        // 用户已为这个工作树指定独立排除文件：保留其选择，只追加，不改指向。
        std::path::PathBuf::from(original)
    } else {
        let common = run_git_text(
            &args_of(&["rev-parse", "--git-path", "info/exclude"]),
            worktree,
            READ_TIMEOUT,
        )?;
        let common = std::path::Path::new(common.trim());
        // 首次接管：公共规则与用户全局规则都保留，维持原有过滤行为。
        let mut previous = match std::fs::read(common) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => {
                return Err(format!("读取公共忽略规则失败（{}）：{error}", common.display()))
            }
        };
        if let Some(global) = &configured {
            match std::fs::read(global) {
                Ok(bytes) => {
                    if !previous.is_empty() && !previous.ends_with(b"\n") {
                        previous.push(b'\n');
                    }
                    previous.extend(bytes);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(format!("读取全局忽略规则失败（{}）：{error}", global))
                }
            }
        }
        if let Some(parent) = exclude.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                format!("创建 worktree 忽略规则目录失败（{}）：{error}", parent.display())
            })?;
        }
        // 首次接管时原子种子写入；已存在就保留现状，绝不截断用户或并发写入的内容。
        match std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&exclude)
        {
            Ok(mut file) => file.write_all(&previous).map_err(|error| {
                format!("写入 worktree 忽略规则失败（{}）：{error}", exclude.display())
            })?,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => {
                return Err(format!(
                    "创建 worktree 忽略规则失败（{}）：{error}",
                    exclude.display()
                ))
            }
        }
        exclude
    };
    let result = run_git_mutation(
        &args_of(&[
            "config",
            "--worktree",
            "core.excludesFile",
            &exclude.to_string_lossy(),
        ]),
        worktree,
        WRITE_TIMEOUT,
    )?;
    if !result.ok {
        return Err(format!("配置 worktree 忽略规则失败：{}", result.output));
    }
    let current = std::fs::read(&exclude).map_err(|error| {
        format!("读取 worktree 忽略规则失败（{}）：{error}", exclude.display())
    })?;
    let current_text = String::from_utf8_lossy(&current);
    let additions: Vec<&str> = copied
        .iter()
        .map(String::as_str)
        .filter(|line| !current_text.lines().any(|existing| existing == *line))
        .collect();
    if additions.is_empty() {
        return Ok(());
    }
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&exclude)
        .map_err(|error| {
            format!("打开 worktree 忽略规则失败（{}）：{error}", exclude.display())
        })?;
    if !current.is_empty() && !current.ends_with(b"\n") {
        file.write_all(b"\n").map_err(|error| {
            format!("写入 worktree 忽略规则失败（{}）：{error}", exclude.display())
        })?;
    }
    file.write_all(additions.join("").as_bytes())
        .map_err(|error| {
            format!("写入 worktree 配置忽略规则失败（{}）：{error}", exclude.display())
        })
}

/// 为当前项目创建会话级 worktree：默认 wt/<时间戳> 新分支（对齐 omp /wt）；
/// new_branch = 指定新分支名，checkout_branch = 检出已有分支（二选一）。
/// 「新建会话选分支」的落地形态，原检出目录一律不动。
#[tauri::command]
pub async fn git_worktree_create(
    cwd: Option<String>,
    new_branch: Option<String>,
    checkout_branch: Option<String>,
) -> Result<SessionWorktreeCreated, String> {
    tauri::async_runtime::spawn_blocking(move || {
        git_worktree_create_impl(cwd, new_branch, checkout_branch)
    })
    .await
    .map_err(|e| format!("git worktree 创建任务异常：{e}"))?
}

/// 删除会话级 worktree：目录先原子改名到同卷的 `.trash-*`，再 `git worktree prune`
/// 清元数据，最后在后台线程里慢慢删目录。git 自己在 Windows 上逐文件递归删
/// node_modules 这类工作树会拖到十几秒，改名则是常数时间。
/// 校验只放行 omp worktree 基目录下的已登记路径——防止误删任意目录。
fn git_worktree_remove_impl(
    cwd: Option<String>,
    path: String,
    force: Option<bool>,
    registry: &AgentRegistry,
) -> Result<GitCommandOutput, String> {
    let workspace = project_root(cwd.as_deref())?;
    let repo = locate_repo(&workspace)?;
    let target = PathBuf::from(path.trim());
    if target.as_os_str().is_empty() {
        return Err("worktree 路径不能为空".to_string());
    }
    if !target.is_absolute() {
        return Err("worktree 路径必须是绝对路径".to_string());
    }
    let base = omp_worktree_base()?;
    // 基目录也要 canonicalize 才能与已规范化的 target 比出正确结果（Windows 上会
    // 带上 \\?\ 前缀与真实大小写）。此前写 `unwrap_or(base)` 静默降级成拿未规范化的
    // base 去比，一旦基目录不存在，严格断言就变成软检查且只表现为「拒绝删除」——
    // 这里让异常显式化，原因直接进错误信息。
    let base_canonical = base
        .canonicalize()
        .map_err(|e| format!("worktree 基目录不可用（{}）：{e}", base.display()))?;
    let canonical = canonical_worktree_target(&base_canonical, &target)?;
    let path_str = canonical.to_string_lossy().to_string();
    let path_key = worktree_path_key(&path_str);

    // 锁定的工作树 prune 不会清：先明确拒绝，避免目录被移走后 git 仍留着记录。
    // 目录已被手工删掉时同样要先查——否则返回「已移除」但元数据还在，界面上删不掉。
    let raw = run_git_text(
        &args_of(&["worktree", "list", "--porcelain"]),
        &repo.root,
        READ_TIMEOUT,
    )?;
    let worktrees = parse_worktree_list(&raw);
    let Some((index, registered)) = worktrees
        .iter()
        .enumerate()
        .find(|(_, item)| worktree_entry_matches(&item.path, &path_key))
    else {
        return Err("拒绝删除：该目录不是当前仓库已登记的 worktree".to_string());
    };
    if index == 0 {
        return Err("拒绝删除：主工作树不能移除".to_string());
    }
    if registered.locked.is_some() {
        return Err("worktree 已锁定，请先在终端执行 git worktree unlock".to_string());
    }
    if let Some(tab_id) = registry.running_session_in(&canonical) {
        return Err(format!("拒绝删除：会话 {tab_id} 正在使用该 worktree"));
    }
    let force = force.unwrap_or(false);
    // 目录已经不在了（用户手工删过）：只清元数据，不再报「路径无效」。
    // 这条判断独立于 force，强制删除缺失目录同样只能 prune。
    if !canonical.exists() {
        return run_git_mutation(
            &args_of(&["worktree", "prune", "--expire=now"]),
            &repo.root,
            WRITE_TIMEOUT,
        );
    }
    // 强制删除不再依赖 status 探测：索引锁 / 超大未跟踪目录都不能挡住用户明确授权。
    let dirty = if force {
        Some(true)
    } else {
        worktree_dirty_flags(&canonical)?.map(|(dirty, _)| dirty)
    };
    if !force && dirty == Some(true) {
        return Err("worktree 有未提交改动，请先清理或使用强制删除".to_string());
    }

    sweep_worktree_trash(&base_canonical);
    let trash = worktree_trash_path(&base_canonical);
    match std::fs::rename(&canonical, &trash) {
        Ok(()) => {
            match run_git_mutation(
                &args_of(&["worktree", "prune", "--expire=now"]),
                &repo.root,
                WRITE_TIMEOUT,
            ) {
                Ok(result) if result.ok => {
                    spawn_trash_cleanup(trash);
                    Ok(GitCommandOutput {
                        ok: true,
                        output: "已移除 worktree".to_string(),
                        exit_code: Some(0),
                    })
                }
                // prune 失败：把目录放回原位，保持「要么完成、要么原样」的语义
                other => {
                    if let Err(rollback) = std::fs::rename(&trash, &canonical) {
                        log::warn!("worktree 回滚失败（{}）：{rollback}", canonical.display());
                        spawn_trash_cleanup(trash);
                        return Err(format!(
                            "清理 worktree 元数据失败，目录已移到 {} 并在后台删除",
                            base_canonical.display()
                        ));
                    }
                    let reason = match other {
                        Ok(result) => result.output,
                        Err(error) => error,
                    };
                    Err(format!("清理 worktree 元数据失败：{reason}"))
                }
            }
        }
        Err(rename_error) => {
            // 已通过脏检查或调用方明确 force 时才允许 --force；默认删除不得吞掉改动。
            log::warn!("worktree 目录改名失败，回退 git worktree remove：{rename_error}");
            if force || dirty == Some(false) {
                run_git_mutation(
                    &args_of(&["worktree", "remove", "--force", &path_str]),
                    &repo.root,
                    WRITE_TIMEOUT,
                )
            } else {
                Ok(GitCommandOutput {
                    ok: false,
                    output: format!("worktree 状态检查失败，拒绝删除：{rename_error}"),
                    exit_code: None,
                })
            }
        }
    }
}

/// 校验并规范化要删除的 worktree 路径。目录已不存在时改用父目录校验：
/// 手工删过目录的残留 worktree 仍应能通过 `prune` 清理。
fn canonical_worktree_target(base_canonical: &Path, target: &Path) -> Result<PathBuf, String> {
    if target.exists() {
        let canonical = target
            .canonicalize()
            .map_err(|e| format!("worktree 路径无效：{e}"))?;
        if !canonical.is_dir() {
            return Err(format!("worktree 路径不是目录：{}", canonical.display()));
        }
        // 基目录本身不是 worktree：改名删除会把整个 ~/.omp/wt 连所有工作树一起搬走。
        // 旧实现靠 `git worktree remove` 拒绝，现在改名在自己手里，必须自己挡。
        if canonical == base_canonical {
            return Err("拒绝删除：这是 omp worktree 基目录本身".to_string());
        }
        if !canonical.starts_with(base_canonical) {
            return Err(format!(
                "拒绝删除：{} 不在 omp worktree 基目录（{}）内",
                canonical.display(),
                base_canonical.display()
            ));
        }
        return Ok(canonical);
    }

    let parent = target
        .parent()
        .ok_or_else(|| "worktree 路径无效".to_string())?;
    let name = target
        .file_name()
        .filter(|name| !name.is_empty())
        .ok_or_else(|| "worktree 路径无效".to_string())?;
    let parent_canonical = parent
        .canonicalize()
        .map_err(|e| format!("worktree 路径无效：{e}"))?;
    if parent_canonical == base_canonical {
        return Ok(base_canonical.join(name));
    }
    if !parent_canonical.starts_with(base_canonical) {
        return Err(format!(
            "拒绝删除：{} 不在 omp worktree 基目录（{}）内",
            target.display(),
            base_canonical.display()
        ));
    }
    Ok(parent_canonical.join(name))
}

/// worktree 路径归一化：Windows 的 canonicalize 会带 `\\?\` 前缀，
/// git 输出用正斜杠；比较元数据条目时统一掉这些形态差异。
fn worktree_path_key(path: &str) -> String {
    path.trim()
        .trim_start_matches(r"\\?\")
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// 后台删除的目录名前缀：与 worktree 同基目录、同卷，改名是常数时间。
const WORKTREE_TRASH_PREFIX: &str = ".trash-";

fn worktree_trash_path(base: &Path) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    base.join(format!(
        "{WORKTREE_TRASH_PREFIX}{nanos}-{}",
        std::process::id()
    ))
}

/// 目录内容在后台慢慢删；失败只记日志，残留由下一次删除前扫掉。
fn spawn_trash_cleanup(path: PathBuf) {
    std::thread::spawn(move || {
        if let Err(error) = std::fs::remove_dir_all(&path) {
            log::warn!("清理 worktree 垃圾目录失败（{}）：{error}", path.display());
        }
    });
}

fn sweep_worktree_trash(base: &Path) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(WORKTREE_TRASH_PREFIX)
        {
            spawn_trash_cleanup(entry.path());
        }
    }
}

/// 删除指定 worktree（路径必须在 ~/.omp/wt 内）；分支是否删除由 git 的分支状态决定由前端另行处理。
#[tauri::command]
pub async fn git_worktree_remove(
    app: tauri::AppHandle,
    cwd: Option<String>,
    path: String,
    force: Option<bool>,
) -> Result<GitCommandOutput, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<AgentRegistry>();
        git_worktree_remove_impl(cwd, path, force, registry.inner())
    })
    .await
    .map_err(|e| format!("git worktree 删除任务异常：{e}"))?
}

// ---------------------------------------------------------------- 单测

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::AgentProcess;
    use crate::lock_util::lock;
    use std::sync::Mutex;

    #[test]
    fn verify_oid_treats_git_failures_as_unknown() {
        let out = |code: Option<i32>, stdout: &str, truncated: bool| GitOutput {
            code,
            stdout: stdout.to_string(),
            stderr: String::new(),
            truncated,
        };
        assert_eq!(
            parse_verify_oid(Ok(out(Some(0), "abc123\n", false))),
            Ok(Some("abc123".to_string()))
        );
        assert_eq!(parse_verify_oid(Ok(out(Some(1), "", false))), Ok(None));
        assert!(
            parse_verify_oid(Ok(out(Some(0), "abc123", true))).is_err(),
            "截断输出不可信"
        );
        assert!(
            parse_verify_oid(Err("timeout".to_string())).is_err(),
            "进程失败必须中止撤销"
        );
    }

    #[test]
    fn git_meta_paths_are_never_rewind_targets() {
        assert!(is_git_meta_path(".git"));
        assert!(is_git_meta_path(".git/HEAD"));
        assert!(is_git_meta_path(".git\\index"));
        assert!(!is_git_meta_path(".gitignore"));
        assert!(!is_git_meta_path("src/.git/HEAD"));
    }

    #[test]
    fn checkpoint_refs_stay_inside_our_namespace() {
        assert_eq!(
            checkpoint_ref("session-1/baseline").unwrap(),
            "refs/omp/checkpoints/session-1/baseline"
        );
        assert_eq!(
            checkpoint_ref("refs/omp/checkpoints/session-1/baseline").unwrap(),
            "refs/omp/checkpoints/session-1/baseline"
        );
        assert!(checkpoint_ref("").is_err());
        assert!(checkpoint_ref("../escape").is_err());
        assert!(checkpoint_ref("a b").is_err());
        assert!(checkpoint_ref("session/../../x").is_err());
        assert!(checkpoint_ref("session/").is_err());
    }

    #[test]
    fn repo_paths_reject_non_normal_components() {
        assert!(repo_relative_paths(&["./a.txt".to_string()]).is_err());
        assert!(repo_relative_paths(&["a/./b.txt".to_string()]).is_err());
        #[cfg(windows)]
        {
            assert!(repo_relative_paths(&["/outside.txt".to_string()]).is_err());
            assert!(repo_relative_paths(&["C:outside.txt".to_string()]).is_err());
        }
    }

    #[test]
    fn restore_targets_rejects_escaping_original() {
        // 原路径来自 git status，但请求体可伪造：`..` 不能逃出仓库
        let error = restore_targets(&["src/a.ts".to_string()], &["../outside.txt".to_string()])
            .expect_err("越界原路径必须被拒");
        // 非 Normal 组件先被规范化校验拦下，具体文案不是契约
        assert!(error.contains("仓库"), "{error}");
    }

    #[test]
    fn restore_args_skip_originals_when_unstaged() {
        // 未暂存分组：改名已进 index，旧路径混进 `restore --worktree` 会整条 fatal
        let args = restore_args(
            &["src/new.rs".to_string()],
            &["src/old.rs".to_string()],
            false,
            true,
        )
        .unwrap();
        assert_eq!(args[0], "restore");
        assert!(!args.iter().any(|arg| arg.contains("old.rs")), "{args:?}");
        assert!(
            args.iter().any(|arg| arg == ":(literal)src/new.rs"),
            "{args:?}"
        );
    }

    #[test]
    fn restore_args_use_empty_tree_for_unborn_repository() {
        let args = restore_args(&["a.txt".to_string()], &[], true, false).unwrap();
        assert_eq!(
            args,
            vec![
                "restore",
                "--source=4b825dc642cb6eb9a060e54bf8d69288fbee4904",
                "--staged",
                "--worktree",
                "--",
                ":(literal)a.txt",
            ]
        );
        // 有 HEAD 时仍按 HEAD 还原，空树只是 unborn 仓库的兜底
        assert_eq!(
            restore_args(&["a.txt".to_string()], &[], true, true).unwrap()[1],
            "--source=HEAD"
        );
    }

    #[test]
    fn restore_targets_use_literal_pathspecs_for_renames() {
        // 修前：原路径不校验、不加字面前缀 —— `a[1].txt` 会连带命中 `a1.txt`，
        // `..` 直接拼进 pathspec 让整条 restore 失败。这两条断言在修前必挂。
        let targets = restore_targets(
            &["src/new name.rs".to_string()],
            &["src/a[1].txt".to_string(), "src/old.rs".to_string()],
        )
        .unwrap();
        assert_eq!(
            targets,
            vec![
                ":(literal)src/new name.rs",
                ":(literal)src/a[1].txt",
                ":(literal)src/old.rs",
            ]
        );
    }

    #[test]
    fn workspace_paths_are_prefixed_for_subdirectory_workspaces() {
        assert_eq!(repo_path_of_workspace_path("", "src/a.ts"), "src/a.ts");
        assert_eq!(
            repo_path_of_workspace_path("app", "src\\a.ts"),
            "app/src/a.ts"
        );
    }

    fn ckpt_git(dir: &Path, args: &[&str]) {
        let output = ckpt_git_output(dir, args);
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn ckpt_git_output(dir: &Path, args: &[&str]) -> std::process::Output {
        let mut command = std::process::Command::new("git");
        // 提交钩子可能注入 GIT_DIR/GIT_INDEX_FILE；测试仓库必须完全隔离，
        // 否则 git init/add 会操作真实仓库并递归触发 pre-commit。
        for name in GIT_LOCAL_ENV_VARS {
            command.env_remove(name);
        }
        command
            .args(args)
            .current_dir(dir)
            .output()
            .expect("spawn git")
    }

    #[test]
    fn checkpoint_invalid_paths_are_parsed_from_add_failure() {
        let output = GitOutput {
            code: Some(128),
            stdout: String::new(),
            stderr: "warning: in the working copy of 'AGENTS.md', LF will be replaced by CRLF the next time Git touches it\nerror: invalid path 'nul'\nerror: unable to add 'nul' to index\nfatal: adding files failed".to_string(),
            truncated: false,
        };
        assert_eq!(
            invalid_paths_in_git_output(&output),
            vec!["nul".to_string()]
        );
        let clean = GitOutput {
            code: Some(128),
            stdout: String::new(),
            stderr: "fatal: not a git repository".to_string(),
            truncated: false,
        };
        assert!(invalid_paths_in_git_output(&clean).is_empty());
    }

    #[test]
    fn checkpoint_round_trip_restores_and_deletes_files() {
        let dir = std::env::temp_dir().join(format!(
            "omp-ckpt-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = Some(dir.to_string_lossy().to_string());
        ckpt_git(&dir, &["init", "-q"]);
        ckpt_git(&dir, &["config", "user.email", "ckpt@test.local"]);
        ckpt_git(&dir, &["config", "user.name", "ckpt"]);
        std::fs::write(dir.join("a.txt"), "A\n").unwrap();
        ckpt_git(&dir, &["add", "a.txt"]);
        ckpt_git(&dir, &["commit", "-qm", "init"]);

        // 基线：A；会话修改后：a.txt = B，并新增 b.txt
        git_checkpoint_snapshot_impl(cwd.clone(), "test/baseline".to_string()).unwrap();
        std::fs::write(dir.join("a.txt"), "B\n").unwrap();
        std::fs::write(dir.join("b.txt"), "new\n").unwrap();
        git_checkpoint_snapshot_impl(cwd.clone(), "test/after".to_string()).unwrap();

        let preview = git_checkpoint_preview_impl(
            cwd.clone(),
            "test/after".to_string(),
            vec!["a.txt".to_string(), "b.txt".to_string()],
        )
        .unwrap();
        assert_eq!(preview[0].state, "safe");
        assert_eq!(preview[1].state, "safe");

        let result = git_checkpoint_rewind_impl(
            cwd.clone(),
            "test/baseline".to_string(),
            Some("test/after".to_string()),
            vec!["a.txt".to_string(), "b.txt".to_string()],
            false,
        )
        .unwrap();
        assert!(result.ok, "rewind failed: {}", result.output);
        // Windows 上 autocrlf 可能把恢复内容写成 CRLF，只比较去掉行尾后的正文
        let restored = std::fs::read_to_string(dir.join("a.txt")).unwrap();
        assert_eq!(restored.trim_end(), "A");
        assert!(!dir.join("b.txt").exists(), "新增文件应在撤销后删除");

        // 回滚后再对照 after：已被改动，不能再次安全撤销
        let preview = git_checkpoint_preview_impl(
            cwd.clone(),
            "test/after".to_string(),
            vec!["a.txt".to_string()],
        )
        .unwrap();
        assert_eq!(preview[0].state, "modified");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkpoint_supports_repositories_without_commits() {
        let dir = std::env::temp_dir().join(format!(
            "omp-ckpt-unborn-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = Some(dir.to_string_lossy().to_string());
        ckpt_git(&dir, &["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "A\n").unwrap();
        git_checkpoint_snapshot_impl(cwd.clone(), "unborn/baseline".to_string()).unwrap();
        std::fs::write(dir.join("a.txt"), "B\n").unwrap();
        std::fs::write(dir.join("b.txt"), "new\n").unwrap();
        git_checkpoint_snapshot_impl(cwd.clone(), "unborn/after".to_string()).unwrap();

        let preview = git_checkpoint_preview_impl(
            cwd.clone(),
            "unborn/after".to_string(),
            vec!["a.txt".to_string(), "b.txt".to_string()],
        )
        .unwrap();
        assert!(preview.iter().all(|item| item.state == "safe"));
        let result = git_checkpoint_rewind_impl(
            cwd,
            "unborn/baseline".to_string(),
            Some("unborn/after".to_string()),
            vec!["a.txt".to_string(), "b.txt".to_string()],
            false,
        )
        .unwrap();
        assert!(result.ok, "{}", result.output);
        assert_eq!(
            std::fs::read_to_string(dir.join("a.txt"))
                .unwrap()
                .trim_end(),
            "A"
        );
        assert!(!dir.join("b.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn checkpoint_rejects_case_variant_git_metadata() {
        let dir = std::env::temp_dir().join(format!(
            "omp-ckpt-gitdir-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        ckpt_git(&dir, &["init", "-q"]);
        let repo = locate_repo(&dir).unwrap();
        assert!(!checkpoint_path_within_repo(&repo, ".GIT/HEAD"));
        assert!(!checkpoint_path_within_repo(&repo, ".Git/config"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn checkpoint_compares_symlink_target_without_following_it() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!(
            "omp-ckpt-link-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = Some(dir.to_string_lossy().to_string());
        ckpt_git(&dir, &["init", "-q"]);
        ckpt_git(&dir, &["config", "user.email", "ckpt@test.local"]);
        ckpt_git(&dir, &["config", "user.name", "ckpt"]);
        symlink("target.txt", dir.join("link")).unwrap();
        ckpt_git(&dir, &["add", "link"]);
        ckpt_git(&dir, &["commit", "-qm", "init"]);
        git_checkpoint_snapshot_with_kind(cwd.clone(), "link/baseline".into(), "baseline").unwrap();
        std::fs::remove_file(dir.join("link")).unwrap();
        symlink("other.txt", dir.join("link")).unwrap();
        git_checkpoint_snapshot_with_kind(cwd.clone(), "link/after".into(), "change").unwrap();
        let preview =
            git_checkpoint_preview_impl(cwd.clone(), "link/after".into(), vec!["link".into()])
                .unwrap();
        assert_eq!(preview[0].state, "safe");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn checkpoint_rejects_parent_symlink_escape() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!(
            "omp-ckpt-escape-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let outside = std::env::temp_dir().join(format!(
            "omp-ckpt-outside-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let cwd = Some(dir.to_string_lossy().to_string());
        ckpt_git(&dir, &["init", "-q"]);
        ckpt_git(&dir, &["config", "user.email", "ckpt@test.local"]);
        ckpt_git(&dir, &["config", "user.name", "ckpt"]);
        std::fs::write(dir.join("a.txt"), "A\n").unwrap();
        ckpt_git(&dir, &["add", "."]);
        ckpt_git(&dir, &["commit", "-qm", "init"]);
        git_checkpoint_snapshot_with_kind(cwd.clone(), "escape/baseline".into(), "baseline")
            .unwrap();
        symlink(&outside, dir.join("escape")).unwrap();
        std::fs::write(outside.join("secret.txt"), "keep\n").unwrap();
        git_checkpoint_snapshot_with_kind(cwd.clone(), "escape/after".into(), "change").unwrap();
        let preview = git_checkpoint_preview_impl(
            cwd.clone(),
            "escape/after".into(),
            vec!["escape/secret.txt".into()],
        )
        .unwrap();
        assert_eq!(preview[0].state, "type-mismatch");
        let result = git_checkpoint_rewind_impl(
            cwd,
            "escape/baseline".into(),
            Some("escape/after".into()),
            vec!["escape/secret.txt".into()],
            false,
        )
        .unwrap();
        assert!(!result.ok);
        assert_eq!(
            std::fs::read_to_string(outside.join("secret.txt"))
                .unwrap()
                .trim_end(),
            "keep"
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn checkpoint_chain_round_trip_and_safety_classes() {
        let dir = std::env::temp_dir().join(format!(
            "omp-ckpt-chain-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = Some(dir.to_string_lossy().to_string());
        ckpt_git(&dir, &["init", "-q"]);
        ckpt_git(&dir, &["config", "user.email", "ckpt@test.local"]);
        ckpt_git(&dir, &["config", "user.name", "ckpt"]);
        std::fs::write(dir.join("a.txt"), "A\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "ignored.txt\n").unwrap();
        ckpt_git(&dir, &["add", "."]);
        ckpt_git(&dir, &["commit", "-qm", "init"]);
        git_checkpoint_snapshot_with_kind(cwd.clone(), "chain/baseline".into(), "baseline")
            .unwrap();
        std::fs::write(dir.join("a.txt"), "B\n").unwrap();
        git_checkpoint_snapshot_with_kind(cwd.clone(), "chain/one".into(), "change").unwrap();
        std::fs::write(dir.join("a.txt"), "C\n").unwrap();
        std::fs::write(dir.join("new.txt"), "N\n").unwrap();
        std::fs::write(dir.join("ignored.txt"), "I\n").unwrap();
        git_checkpoint_snapshot_with_kind(cwd.clone(), "chain/two".into(), "change").unwrap();

        let restored = load_checkpoint_manifest(&locate_repo(&dir).unwrap(), "chain").unwrap();
        assert_eq!(restored.entries.len(), 3);
        // 基线不带整仓库文件清单：chain 每次全量回传会让大仓库膨胀
        assert_eq!(restored.entries[0].kind, "baseline");
        assert!(restored.entries[0].files.is_empty());
        // 变更条目仍要列出相对上一快照的变更文件
        assert!(restored.entries[1].files.iter().any(|path| path == "a.txt"));
        assert!(restored.entries[2]
            .files
            .iter()
            .any(|path| path == "new.txt"));

        let preview = git_checkpoint_preview_impl(
            cwd.clone(),
            "chain/two".into(),
            vec!["a.txt".into(), "new.txt".into(), "ignored.txt".into()],
        )
        .unwrap();
        assert_eq!(
            preview
                .iter()
                .map(|item| item.state.as_str())
                .collect::<Vec<_>>(),
            ["safe", "safe", "ignored"]
        );

        let first = git_checkpoint_rewind_impl(
            cwd.clone(),
            "chain/one".into(),
            Some("chain/two".into()),
            vec!["a.txt".into()],
            false,
        )
        .unwrap();
        assert!(first.ok, "{}", first.output);
        assert_eq!(
            std::fs::read_to_string(dir.join("a.txt"))
                .unwrap()
                .trim_end(),
            "B"
        );
        git_checkpoint_snapshot_with_kind(cwd.clone(), "chain/rewound".into(), "rewound").unwrap();
        let second = git_checkpoint_rewind_impl(
            cwd.clone(),
            "chain/baseline".into(),
            Some("chain/rewound".into()),
            vec!["a.txt".into()],
            false,
        )
        .unwrap();
        assert!(second.ok, "{}", second.output);
        assert_eq!(
            std::fs::read_to_string(dir.join("a.txt"))
                .unwrap()
                .trim_end(),
            "A"
        );

        std::fs::write(dir.join("a.txt"), "EXTERNAL\n").unwrap();
        let blocked = git_checkpoint_rewind_impl(
            cwd.clone(),
            "chain/baseline".into(),
            Some("chain/rewound".into()),
            vec!["a.txt".into()],
            false,
        )
        .unwrap();
        assert!(!blocked.ok);
        assert_eq!(blocked.files[0].state, "modified");
        assert_eq!(
            std::fs::read_to_string(dir.join("a.txt"))
                .unwrap()
                .trim_end(),
            "EXTERNAL"
        );

        std::fs::remove_file(dir.join("a.txt")).unwrap();
        std::fs::create_dir(dir.join("a.txt")).unwrap();
        let mismatch =
            git_checkpoint_preview_impl(cwd.clone(), "chain/two".into(), vec!["a.txt".into()])
                .unwrap();
        assert_eq!(mismatch[0].state, "type-mismatch");

        assert!(git_checkpoint_preview_impl(
            cwd.clone(),
            "chain/missing".into(),
            vec!["new.txt".into()]
        )
        .is_err());
        assert!(git_checkpoint_rewind_impl(
            cwd.clone(),
            "chain/missing".into(),
            None,
            vec!["new.txt".into()],
            false
        )
        .is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_checkpoint_snapshots_do_not_lose_manifest_entries() {
        let dir = std::env::temp_dir().join(format!(
            "omp-ckpt-concurrent-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cwd = Some(dir.to_string_lossy().to_string());
        ckpt_git(&dir, &["init", "-q"]);
        ckpt_git(&dir, &["config", "user.email", "ckpt@test.local"]);
        ckpt_git(&dir, &["config", "user.name", "ckpt"]);
        std::fs::write(dir.join("a.txt"), "A\n").unwrap();
        ckpt_git(&dir, &["add", "."]);
        ckpt_git(&dir, &["commit", "-qm", "init"]);
        git_checkpoint_snapshot_with_kind(cwd.clone(), "concurrent/baseline".into(), "baseline")
            .unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let workers: Vec<_> = (0..8)
            .map(|index| {
                let cwd = cwd.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    git_checkpoint_snapshot_with_kind(
                        cwd,
                        format!("concurrent/node-{index}"),
                        "change",
                    )
                    .unwrap();
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        let manifest = load_checkpoint_manifest(&locate_repo(&dir).unwrap(), "concurrent").unwrap();
        assert_eq!(manifest.entries.len(), 9, "并发快照不能丢检查点节点");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 实测样本（`git status --porcelain=v2 --branch -z`）：
    /// 记录 2 表头是**新**路径，原路径是紧随其后的 NUL 字段
    fn sample_status() -> String {
        [
            "# branch.oid d1456247c4613b537fa395b530a1577188087297",
            "# branch.head main",
            "# branch.upstream origin/main",
            "# branch.ab +2 -1",
            "1 .M N... 100644 100644 100644 ce01 ce01 a.txt",
            "2 R. N... 100644 100644 100644 587b 587b R100 renamed 中文.txt",
            "delete me.txt",
            "1 A. N... 000000 100644 100644 0000 19d9 staged.txt",
            "? untracked.txt",
            "",
        ]
        .join("\0")
    }

    #[test]
    fn parses_branch_metadata() {
        let parsed = parse_status(&sample_status());
        assert_eq!(parsed.branch.as_deref(), Some("main"));
        assert_eq!(parsed.upstream.as_deref(), Some("origin/main"));
        // git 原样输出：落后用负数表示（-1 = behind 1）
        assert_eq!((parsed.ahead, parsed.behind), (2, -1));
        assert!(!parsed.detached);
    }

    // ------------------------------------------------------------ 会话级 worktree

    #[test]
    fn worktree_branch_name_has_timestamp_prefix() {
        // 时间戳前缀兼容 omp 口径，后缀用于避免同秒创建冲突。
        use chrono::TimeZone;
        let now = chrono::Local
            .with_ymd_and_hms(2026, 10, 9, 15, 4, 7)
            .unwrap();
        assert!(session_worktree_branch_name(now).starts_with("wt/20261009-150407-"));
    }

    #[test]
    fn worktree_branch_name_is_unique_for_same_timestamp() {
        use chrono::TimeZone;
        let now = chrono::Local
            .with_ymd_and_hms(2026, 10, 9, 15, 4, 7)
            .unwrap();
        let names: std::collections::HashSet<_> = (0..100)
            .map(|_| std::thread::spawn(move || session_worktree_branch_name(now)))
            .map(|thread| thread.join().unwrap())
            .collect();
        assert_eq!(names.len(), 100);
    }

    #[test]
    fn worktree_base_requires_home() {
        // 基目录定位走 USERPROFILE → HOME 双回退（仓库约定，见 plugins.rs）；
        // 两者都缺时必须报错而不是落到相对路径。
        // 直接喂参数调纯函数，**不改进程级环境变量**：set_var/remove_var 影响同进程
        // 所有线程，而 src/ 下各测试编进同一二进制并行跑，会给别的用例制造 flake。
        assert!(worktree_base_in(None, None).is_err());
        // 空串同样算缺失（CMD 里 `set X=` 会留下空值）
        assert!(worktree_base_in(Some("".into()), None).is_err());
        // 空串的 USERPROFILE 必须回退到 HOME（此前 .or() 先于 filter 短路，回退轮不到）
        let fallback = worktree_base_in(Some("".into()), Some("/home/tester".into()))
            .expect("空串应回退 HOME");
        assert_eq!(
            fallback,
            PathBuf::from("/home/tester").join(".omp").join("wt")
        );
    }

    #[test]
    fn worktree_base_prefers_userprofile_then_home() {
        let from_profile = worktree_base_in(
            Some("C:\\Users\\tester".into()),
            Some("/home/tester".into()),
        )
        .expect("有 USERPROFILE 时应成功");
        assert_eq!(
            from_profile,
            PathBuf::from("C:\\Users\\tester").join(".omp").join("wt")
        );
        // 非 Windows（或 USERPROFILE 缺失）回退 HOME
        let from_home =
            worktree_base_in(None, Some("/home/tester".into())).expect("回退 HOME 应成功");
        assert_eq!(
            from_home,
            PathBuf::from("/home/tester").join(".omp").join("wt")
        );
    }

    #[test]
    fn parses_worktree_list_porcelain() {
        let raw = [
            "worktree F:/repo",
            "HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "branch refs/heads/master",
            "",
            "worktree F:/repo/.omp-wt/feat-x",
            "HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "branch refs/heads/feat/x",
            "locked reason here",
            "",
            "worktree F:/repo/old",
            "HEAD cccccccccccccccccccccccccccccccccccccccc",
            "detached",
            "prunable gitdir file points to non-existent location",
            "",
        ]
        .join("\n");
        // 空行分隔的记录 + 末尾换行：解析器不能把最后一条丢掉
        let entries = parse_worktree_list(&raw);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].path, "F:/repo");
        assert_eq!(entries[0].branch.as_deref(), Some("master"));
        assert!(!entries[0].detached);
        assert_eq!(entries[1].branch.as_deref(), Some("feat/x"));
        assert_eq!(entries[1].locked.as_deref(), Some("reason here"));
        assert!(entries[2].detached);
        assert_eq!(entries[2].branch, None);
        assert!(entries[2]
            .prunable
            .as_deref()
            .unwrap()
            .contains("non-existent"));
    }

    fn with_worktree_base<T>(home: &Path, test: impl FnOnce() -> T) -> T {
        // 基目录来自进程环境，不能与其他 worktree 用例并行修改；改用全局测试锁串行化。
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        struct Restore(Option<std::ffi::OsString>);
        impl Drop for Restore {
            fn drop(&mut self) {
                if let Some(value) = &self.0 {
                    std::env::set_var("USERPROFILE", value);
                } else {
                    std::env::remove_var("USERPROFILE");
                }
            }
        }
        let base = home.join(".omp").join("wt");
        std::fs::create_dir_all(&base).unwrap();
        let _restore = Restore(std::env::var_os("USERPROFILE"));
        std::env::set_var("USERPROFILE", home);
        test()
    }

    struct WorktreeFixture {
        root: PathBuf,
        repo: PathBuf,
        worktrees: PathBuf,
    }

    impl WorktreeFixture {
        fn new(label: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "ompdesktop-wt-create-{label}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|value| value.as_nanos())
                    .unwrap_or(0)
            ));
            let repo = root.join("repo");
            let worktrees = root.join(".omp").join("wt");
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir_all(&worktrees).unwrap();
            ckpt_git(&repo, &["init", "-q"]);
            ckpt_git(&repo, &["config", "user.email", "wt@test.local"]);
            ckpt_git(&repo, &["config", "user.name", "wt-test"]);
            std::fs::write(repo.join("base.txt"), "base\n").unwrap();
            ckpt_git(&repo, &["add", "base.txt"]);
            ckpt_git(&repo, &["commit", "-qm", "base"]);
            Self {
                root,
                repo,
                worktrees,
            }
        }

        fn cwd(&self) -> Option<String> {
            Some(self.repo.to_string_lossy().to_string())
        }

        fn location(&self) -> RepoLocation {
            locate_repo(&self.repo).unwrap()
        }

        fn branch_exists(&self, branch: &str) -> bool {
            run_git(
                &args_of(&[
                    "show-ref",
                    "--verify",
                    "--quiet",
                    &format!("refs/heads/{branch}"),
                ]),
                &self.repo,
                READ_TIMEOUT,
            )
            .unwrap()
            .code
                == Some(0)
        }
    }

    impl Drop for WorktreeFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn add_fixture_worktree(fixture: &WorktreeFixture, label: &str) -> PathBuf {
        let target = fixture.worktrees.join(label);
        ckpt_git(
            &fixture.repo,
            &[
                "worktree",
                "add",
                "-b",
                &format!("feat/{label}"),
                &target.to_string_lossy(),
            ],
        );
        target
    }

    fn entry_for<'a>(entries: &'a [GitWorktreeEntry], path: &Path) -> &'a GitWorktreeEntry {
        entries
            .iter()
            .find(|entry| {
                worktree_entry_matches(&entry.path, &worktree_path_key(&path.to_string_lossy()))
            })
            .expect("目标 worktree 应出现在列表中")
    }

    fn remove_fixture_worktree(
        fixture: &WorktreeFixture,
        path: &Path,
        force: Option<bool>,
        registry: &AgentRegistry,
    ) -> Result<GitCommandOutput, String> {
        git_worktree_remove_impl(
            fixture.cwd(),
            path.to_string_lossy().to_string(),
            force,
            registry,
        )
    }

    #[test]
    fn worktree_list_reports_dirty_and_untracked_states() {
        let fixture = WorktreeFixture::new("list-flags");
        with_worktree_base(&fixture.root, || {
            let clean = add_fixture_worktree(&fixture, "clean");
            let staged = add_fixture_worktree(&fixture, "staged");
            let unstaged = add_fixture_worktree(&fixture, "unstaged");
            let untracked = add_fixture_worktree(&fixture, "untracked");
            let conflicted = add_fixture_worktree(&fixture, "conflicted");
            let missing = add_fixture_worktree(&fixture, "missing");

            std::fs::write(staged.join("new.txt"), "new\n").unwrap();
            ckpt_git(&staged, &["add", "new.txt"]);
            std::fs::write(unstaged.join("base.txt"), "changed\n").unwrap();
            std::fs::write(untracked.join("cache.bin"), "cache\n").unwrap();
            ckpt_git(
                &conflicted,
                &["checkout", "-q", "-b", "conflict-side", "feat/conflicted"],
            );
            std::fs::write(conflicted.join("base.txt"), "side\n").unwrap();
            ckpt_git(&conflicted, &["commit", "-qam", "side"]);
            ckpt_git(&conflicted, &["checkout", "-q", "feat/conflicted"]);
            std::fs::write(conflicted.join("base.txt"), "main\n").unwrap();
            ckpt_git(&conflicted, &["commit", "-qam", "main"]);
            let merge = ckpt_git_output(&conflicted, &["merge", "--no-edit", "conflict-side"]);
            assert!(!merge.status.success(), "应制造冲突");
            std::fs::remove_dir_all(&missing).unwrap();

            let entries = git_worktree_list_impl(fixture.cwd()).unwrap();
            assert!(!entry_for(&entries, &clean).dirty);
            for dirty in [&staged, &unstaged, &conflicted, &untracked] {
                assert!(entry_for(&entries, dirty).dirty, "{dirty:?} 应为 dirty");
            }
            assert!(!entry_for(&entries, &staged).untracked);
            assert!(!entry_for(&entries, &unstaged).untracked);
            assert!(!entry_for(&entries, &conflicted).untracked);
            assert!(entry_for(&entries, &untracked).untracked);
            assert!(entry_for(&entries, &missing).managed);
            assert!(!entry_for(&entries, &missing).dirty);
            assert!(!entry_for(&entries, &missing).untracked);
        });
    }

    #[test]
    fn worktree_list_survives_broken_worktree_status() {
        let fixture = WorktreeFixture::new("list-broken");
        with_worktree_base(&fixture.root, || {
            let target = add_fixture_worktree(&fixture, "broken");
            std::fs::write(target.join(".git"), "gitdir: F:/missing/admin\n").unwrap();

            let entries = git_worktree_list_impl(fixture.cwd()).unwrap();
            assert_eq!(entries.len(), 2);
            assert!(entry_for(&entries, &target).dirty, "探测失败必须按脏展示");
        });
    }

    #[test]
    fn worktree_remove_force_bypasses_broken_status_probe() {
        let fixture = WorktreeFixture::new("remove-broken");
        with_worktree_base(&fixture.root, || {
            let target = add_fixture_worktree(&fixture, "broken");
            std::fs::write(target.join(".git"), "gitdir: F:/missing/admin\n").unwrap();

            let result = remove_fixture_worktree(
                &fixture,
                &target,
                Some(true),
                &AgentRegistry::default(),
            )
            .unwrap();
            assert!(result.ok, "{}", result.output);
            assert!(!target.exists());
        });
    }

    #[test]
    fn worktree_remove_rejects_unregistered_directory_and_main_worktree() {
        let fixture = WorktreeFixture::new("remove-guards");
        with_worktree_base(&fixture.root, || {
            let target = fixture.worktrees.join("ordinary");
            std::fs::create_dir(&target).unwrap();
            std::fs::write(target.join("keep.txt"), "keep\n").unwrap();
            let registry = AgentRegistry::default();
            for candidate in [&target, &fixture.repo] {
                let error = remove_fixture_worktree(&fixture, candidate, Some(true), &registry)
                    .unwrap_err();
                assert!(
                    error.contains("主工作树")
                        || error.contains("已登记")
                        || error.contains("不在 omp worktree 基目录"),
                    "{error}"
                );
            }
            assert!(target.join("keep.txt").exists());
            assert!(fixture.repo.join(".git").exists());
        });
    }

    #[test]
    fn worktree_remove_prunes_missing_directory_metadata() {
        let fixture = WorktreeFixture::new("remove-missing");
        with_worktree_base(&fixture.root, || {
            let target = add_fixture_worktree(&fixture, "missing");
            std::fs::remove_dir_all(&target).unwrap();
            let registry = AgentRegistry::default();
            let result = remove_fixture_worktree(&fixture, &target, None, &registry).unwrap();
            assert!(result.ok, "{}", result.output);
            let entries = git_worktree_list_impl(fixture.cwd()).unwrap();
            assert!(!entries
                .iter()
                .any(|entry| entry.branch.as_deref() == Some("feat/missing")));
        });
    }

    #[test]
    fn worktree_remove_force_prunes_missing_directory() {
        let fixture = WorktreeFixture::new("remove-missing-force");
        with_worktree_base(&fixture.root, || {
            let target = add_fixture_worktree(&fixture, "missing-force");
            std::fs::remove_dir_all(&target).unwrap();
            let result = remove_fixture_worktree(
                &fixture,
                &target,
                Some(true),
                &AgentRegistry::default(),
            )
            .unwrap();
            assert!(result.ok, "{}", result.output);
            assert!(!git_worktree_list_impl(fixture.cwd())
                .unwrap()
                .iter()
                .any(|entry| entry.branch.as_deref() == Some("feat/missing-force")));
        });
    }

    #[test]
    fn worktree_remove_dirty_requires_force_and_keeps_file_on_default() {
        let fixture = WorktreeFixture::new("remove-dirty");
        with_worktree_base(&fixture.root, || {
            let target = add_fixture_worktree(&fixture, "dirty");
            std::fs::write(target.join("keep.txt"), "keep\n").unwrap();
            let registry = AgentRegistry::default();
            let error = remove_fixture_worktree(&fixture, &target, None, &registry).unwrap_err();
            assert!(error.contains("未提交改动"), "{error}");
            assert_eq!(
                std::fs::read_to_string(target.join("keep.txt")).unwrap(),
                "keep\n"
            );
            assert!(target.join(".git").exists());
            let result = remove_fixture_worktree(&fixture, &target, Some(true), &registry).unwrap();
            assert!(result.ok, "{}", result.output);
            assert!(!target.exists());
            assert!(!git_worktree_list_impl(fixture.cwd())
                .unwrap()
                .iter()
                .any(|entry| entry.branch.as_deref() == Some("feat/dirty")));
        });
    }

    #[test]
    fn worktree_remove_locked_worktree_is_rejected_even_with_force() {
        let fixture = WorktreeFixture::new("remove-locked");
        with_worktree_base(&fixture.root, || {
            let target = add_fixture_worktree(&fixture, "locked");
            ckpt_git(
                &fixture.repo,
                &["worktree", "lock", &target.to_string_lossy()],
            );
            let error =
                remove_fixture_worktree(&fixture, &target, Some(true), &AgentRegistry::default())
                    .unwrap_err();
            assert!(error.contains("锁定"), "{error}");
            assert!(target.exists());
        });
    }

    fn wait_until(
        pid: u32,
        timeout: Duration,
        mut done: impl FnMut() -> bool,
        target: &str,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if done() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let _ = (pid, target);
        false
    }

    #[test]
    fn worktree_remove_rejects_running_session_even_with_force() {
        let fixture = WorktreeFixture::new("remove-session");
        with_worktree_base(&fixture.root, || {
            let target = add_fixture_worktree(&fixture, "running");
            let spawned = crate::session_process::spawn_session_command(
                {
                    let mut command = std::process::Command::new("node");
                    command.args(["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 1000)"]);
                    command
                },
                "worktree 会话保护测试",
            )
            .unwrap();
            let process = Arc::new(Mutex::new(spawned.process));
            let stdin = Arc::new(Mutex::new(Some(spawned.stdin)));
            let pid = lock(&process).id();
            let registry = AgentRegistry::default();
            lock(&registry.0).insert(
                "running-tab".to_string(),
                AgentProcess {
                    child: Arc::clone(&process),
                    stdin: Arc::clone(&stdin),
                    job: spawned.job,
                    exit_notified: Arc::new(AtomicBool::new(false)),
                    on_exit: None,
                    pid,
                    cwd: Some(target.canonicalize().unwrap()),
                    remote: None,
                },
            );
            assert!(registry.running_session_in(&target).as_deref() == Some("running-tab"));
            let error =
                remove_fixture_worktree(&fixture, &target, Some(true), &registry).unwrap_err();
            assert!(error.contains("running-tab"), "{error}");
            assert!(target.join(".git").exists());
            drop(registry);
            assert!(wait_until(
                pid,
                Duration::from_secs(5),
                || lock(&process).try_wait().unwrap().is_some(),
                "测试会话退出",
            ));
        });
    }

    #[test]
    fn worktree_mcp_config_is_copied_without_overwriting_worktree_config() {
        let fixture = WorktreeFixture::new("mcp-config");
        with_worktree_base(&fixture.root, || {
            let source_dir = fixture.repo.join(".omp");
            let worktree = add_fixture_worktree(&fixture, "mcp-config");
            let target_dir = worktree.join(".omp");
            std::fs::create_dir_all(&source_dir).unwrap();
            std::fs::create_dir_all(&target_dir).unwrap();
            std::fs::write(source_dir.join("mcp.json"), "source").unwrap();
            std::fs::write(source_dir.join(".mcp.json"), "fallback").unwrap();
            std::fs::write(source_dir.join(".env"), "secret").unwrap();
            std::fs::write(target_dir.join("mcp.json"), "target").unwrap();

            copy_project_config(&fixture.repo, &worktree).unwrap();

            assert_eq!(
                std::fs::read_to_string(target_dir.join("mcp.json")).unwrap(),
                "target"
            );
            assert_eq!(
                std::fs::read_to_string(target_dir.join(".mcp.json")).unwrap(),
                "fallback"
            );
            assert!(!worktree.join(".env").exists());
            let status = run_git_text(
                &args_of(&["status", "--porcelain", "--untracked-files=all"]),
                &worktree,
                READ_TIMEOUT,
            )
            .unwrap();
            // 工作树原有 mcp.json 是用户改动；复制进来的 .mcp.json 必须已被忽略。
            assert_eq!(status, "?? .omp/mcp.json\n");
        });
    }

    #[test]
    fn worktree_config_excludes_are_private_and_preserve_common_bytes() {
        let fixture = WorktreeFixture::new("exclude-scope");
        with_worktree_base(&fixture.root, || {
            let source_dir = fixture.repo.join(".omp");
            let worktree = add_fixture_worktree(&fixture, "exclude-scope");
            std::fs::create_dir_all(&source_dir).unwrap();
            std::fs::write(source_dir.join("mcp.json"), "{}").unwrap();
            let common = fixture.repo.join(".git/info/exclude");
            let original = b"keep-without-newline\n# raw:\xff";
            std::fs::write(&common, original).unwrap();

            copy_project_config(&fixture.repo, &worktree).unwrap();

            assert_eq!(std::fs::read(&common).unwrap(), original);
            assert_eq!(
                run_git_text(
                    &args_of(&["status", "--porcelain", "--untracked-files=all"]),
                    &worktree,
                    READ_TIMEOUT,
                )
                .unwrap(),
                ""
            );
            assert!(run_git_text(
                &args_of(&["status", "--porcelain", "--untracked-files=all"]),
                &fixture.repo,
                READ_TIMEOUT,
            )
            .unwrap()
            .contains(".omp/mcp.json"));
        });
    }

    #[test]
    fn worktree_config_preserves_existing_private_excludes_file() {
        let fixture = WorktreeFixture::new("exclude-existing");
        with_worktree_base(&fixture.root, || {
            let source_dir = fixture.repo.join(".omp");
            let worktree = add_fixture_worktree(&fixture, "exclude-existing");
            std::fs::create_dir_all(&source_dir).unwrap();
            std::fs::write(source_dir.join("mcp.json"), "{}").unwrap();
            let private = fixture.root.join("private-excludes");
            std::fs::write(&private, "keep\n").unwrap();
            ckpt_git(&worktree, &["config", "extensions.worktreeConfig", "true"]);
            ckpt_git(
                &worktree,
                &["config", "--worktree", "core.excludesFile", &private.to_string_lossy()],
            );

            copy_project_config(&fixture.repo, &worktree).unwrap();

            assert_eq!(std::fs::read_to_string(&private).unwrap(), "keep\n/.omp/mcp.json\n");
            assert!(run_git_text(
                &args_of(&["config", "--worktree", "--get", "core.excludesFile"]),
                &worktree,
                READ_TIMEOUT,
            )
            .unwrap()
            .trim()
            .ends_with("private-excludes"));
        });
    }

    #[test]
    fn worktree_mcp_config_rejects_symlinked_target_directory() {
        let fixture = WorktreeFixture::new("mcp-symlink");
        with_worktree_base(&fixture.root, || {
            let source_dir = fixture.repo.join(".omp");
            let worktree = fixture.worktrees.join("target");
            let outside = fixture.root.join("outside");
            std::fs::create_dir_all(&source_dir).unwrap();
            std::fs::create_dir_all(&worktree).unwrap();
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(source_dir.join("mcp.json"), "source").unwrap();
            assert!(make_junction(&worktree.join(".omp"), &outside));

            let error = copy_project_config(&fixture.repo, &worktree).unwrap_err();

            assert!(error.contains("符号链接"), "{error}");
            assert!(!outside.join("mcp.json").exists());
        });
    }

    #[test]
    fn worktree_list_skips_bare_repository_status_probe() {
        let fixture = WorktreeFixture::new("bare-list");
        let bare = fixture.root.join("bare.git");
        let linked = fixture.worktrees.join("bare-linked");
        ckpt_git(
            &fixture.repo,
            &[
                "clone",
                "--bare",
                "-q",
                &fixture.repo.to_string_lossy(),
                &bare.to_string_lossy(),
            ],
        );
        ckpt_git(
            &fixture.repo,
            &[
                "--git-dir",
                &bare.to_string_lossy(),
                "worktree",
                "add",
                "-b",
                "feat/bare-linked",
                &linked.to_string_lossy(),
                "refs/heads/master",
            ],
        );

        with_worktree_base(&fixture.root, || {
            let entries =
                git_worktree_list_impl(Some(linked.to_string_lossy().to_string())).unwrap();

            assert_eq!(entries.len(), 2);
            assert!(entries[0].bare);
            assert!(!entries[0].dirty);
            assert!(!entries[0].untracked);
            assert!(!entries[1].bare);
        });
    }

    #[test]
    fn worktree_mcp_config_rejects_symlinked_target_file() {
        let fixture = WorktreeFixture::new("mcp-file-symlink");
        with_worktree_base(&fixture.root, || {
            let worktree = add_fixture_worktree(&fixture, "file-link");
            let source_dir = fixture.repo.join(".omp");
            let target_dir = worktree.join(".omp");
            let outside_file = fixture.root.join("outside-mcp.json");
            std::fs::create_dir_all(&source_dir).unwrap();
            std::fs::create_dir_all(&target_dir).unwrap();
            std::fs::write(source_dir.join("mcp.json"), "source").unwrap();
            if std::os::windows::fs::symlink_file(&outside_file, target_dir.join("mcp.json"))
                .is_err()
            {
                eprintln!("跳过符号链接用例：本机没有创建链接的权限");
                return;
            }

            let error = copy_project_config(&fixture.repo, &worktree).unwrap_err();

            assert!(error.contains("符号链接"), "{error}");
            assert!(!outside_file.exists());
        });
    }

    #[test]
    fn worktree_config_copy_failure_preserves_hook_output() {
        let fixture = WorktreeFixture::new("copy-failure");
        let hooks = fixture.root.join("hooks");
        std::fs::create_dir_all(fixture.repo.join(".omp")).unwrap();
        std::fs::create_dir_all(&hooks).unwrap();
        ckpt_git(
            &fixture.repo,
            &["config", "core.hooksPath", &hooks.to_string_lossy()],
        );
        // 源配置未提交，新工作树中的同名配置被 checkout hook 写成目录，复制必须失败。
        std::fs::write(fixture.repo.join(".omp/mcp.json"), "{}").unwrap();
        std::fs::write(hooks.join("post-checkout"), "#!/bin/sh\nmkdir -p .omp/mcp.json\nprintf 'hook output\\n' > hook-output.txt\nexit 0\n").unwrap();

        with_worktree_base(&fixture.root, || {
            let error = git_worktree_create_impl(
                fixture.cwd(),
                Some("feat/copy-failure".to_string()),
                None,
            )
            .err()
            .expect("配置复制失败必须返回错误");

            assert!(error.contains("目标不是普通文件"), "{error}");
            assert!(error.contains("工作树保留在"), "{error}");
            let listed = git_worktree_list_impl(fixture.cwd()).unwrap();
            let target = listed
                .iter()
                .find(|entry| entry.branch.as_deref() == Some("feat/copy-failure"))
                .map(|entry| std::path::PathBuf::from(&entry.path))
                .expect("配置复制失败后必须保留工作树登记");
            assert_eq!(
                std::fs::read_to_string(target.join("hook-output.txt")).unwrap(),
                "hook output\n"
            );
            assert!(target.join(".omp/mcp.json").is_dir());
        });
    }

    #[cfg(windows)]
    #[test]
    fn worktree_creation_copies_project_context_without_secrets() {
        let fixture = WorktreeFixture::new("context-copy");
        with_worktree_base(&fixture.root, || {
            std::fs::create_dir_all(fixture.repo.join(".omp")).unwrap();
            std::fs::write(fixture.repo.join("AGENTS.md"), "project agents\n").unwrap();
            std::fs::write(fixture.repo.join(".omp/AGENTS.md"), "preferred agents\n").unwrap();
            std::fs::write(fixture.repo.join(".omp/RULES.md"), "project rules\n").unwrap();
            std::fs::write(fixture.repo.join(".omp/SYSTEM.md"), "project system\n").unwrap();
            std::fs::write(
                fixture.repo.join(".omp/APPEND_SYSTEM.md"),
                "project append\n",
            )
            .unwrap();
            std::fs::write(fixture.repo.join(".omp/AGENTS.evolved.md"), "evolved\n").unwrap();
            std::fs::write(fixture.repo.join(".omp/.env"), "secret").unwrap();

            let created =
                git_worktree_create_impl(fixture.cwd(), Some("feat/context".to_string()), None)
                    .unwrap();
            let target = std::path::PathBuf::from(created.path);

            assert_eq!(
                std::fs::read_to_string(target.join(".omp/AGENTS.md")).unwrap(),
                "preferred agents\n"
            );
            assert_eq!(
                std::fs::read_to_string(target.join(".omp/RULES.md")).unwrap(),
                "project rules\n"
            );
            assert_eq!(
                std::fs::read_to_string(target.join(".omp/SYSTEM.md")).unwrap(),
                "project system\n"
            );
            assert_eq!(
                std::fs::read_to_string(target.join(".omp/APPEND_SYSTEM.md")).unwrap(),
                "project append\n"
            );
            assert_eq!(
                std::fs::read_to_string(target.join(".omp/AGENTS.evolved.md")).unwrap(),
                "evolved\n"
            );
            assert!(!target.join(".omp/.env").exists());

            std::fs::remove_file(fixture.repo.join(".omp/AGENTS.md")).unwrap();
            let root_created = git_worktree_create_impl(
                fixture.cwd(),
                Some("feat/root-context".to_string()),
                None,
            )
            .unwrap();
            assert_eq!(
                std::fs::read_to_string(
                    std::path::PathBuf::from(root_created.path).join("AGENTS.md")
                )
                .unwrap(),
                "project agents\n"
            );
        });
    }

    #[test]
    fn worktree_create_recovers_empty_directory_and_dangling_branch() {
        let fixture = WorktreeFixture::new("resume");
        let target = fixture.worktrees.join("feat-resume");
        std::fs::create_dir(&target).unwrap();
        ckpt_git(&fixture.repo, &["branch", "feat/resume"]);

        let created = create_worktree_at(
            &fixture.location(),
            &target,
            "feat/resume",
            WorktreeBranchMode::Create,
        )
        .unwrap();
        assert_eq!(created.branch, "feat/resume");
        assert!(target.join(".git").exists());
        let listed = git_worktree_list_impl(fixture.cwd()).unwrap();
        assert!(listed.iter().any(|entry| {
            worktree_entry_matches(&entry.path, &worktree_path_key(&target.to_string_lossy()))
                && entry.branch.as_deref() == Some("feat/resume")
        }));
    }

    #[test]
    fn worktree_create_preserves_nonempty_unregistered_directory() {
        let fixture = WorktreeFixture::new("nonempty");
        let target = fixture.worktrees.join("feat-keep");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("keep.txt"), "user data\n").unwrap();

        let error = create_worktree_at(
            &fixture.location(),
            &target,
            "feat/keep",
            WorktreeBranchMode::Create,
        )
        .unwrap_err();
        assert!(error.contains("不为空"), "{error}");
        assert_eq!(
            std::fs::read_to_string(target.join("keep.txt")).unwrap(),
            "user data\n"
        );
        assert!(!fixture.branch_exists("feat/keep"));
    }

    #[test]
    fn worktree_create_rejects_registered_directory_without_removing_it() {
        let fixture = WorktreeFixture::new("registered");
        let target = fixture.worktrees.join("used");
        ckpt_git(
            &fixture.repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/used",
                &target.to_string_lossy(),
            ],
        );

        let error = create_worktree_at(
            &fixture.location(),
            &target,
            "feat/used",
            WorktreeBranchMode::Create,
        )
        .unwrap_err();
        assert!(error.contains("已登记"), "{error}");
        assert!(target.join(".git").exists());
    }

    #[test]
    fn worktree_create_reuses_only_dangling_branch_at_base_commit() {
        let fixture = WorktreeFixture::new("moved");
        ckpt_git(&fixture.repo, &["checkout", "-qb", "feat/moved"]);
        std::fs::write(fixture.repo.join("later.txt"), "later\n").unwrap();
        ckpt_git(&fixture.repo, &["add", "later.txt"]);
        ckpt_git(&fixture.repo, &["commit", "-qm", "later"]);
        ckpt_git(&fixture.repo, &["checkout", "-q", "-"]);
        let branch_before = run_git_text(
            &args_of(&["rev-parse", "refs/heads/feat/moved"]),
            &fixture.repo,
            READ_TIMEOUT,
        )
        .unwrap();

        let error = create_worktree_at(
            &fixture.location(),
            &fixture.worktrees.join("moved"),
            "feat/moved",
            WorktreeBranchMode::Create,
        )
        .unwrap_err();
        assert!(error.contains("基准提交"), "{error}");
        assert_eq!(
            run_git_text(
                &args_of(&["rev-parse", "refs/heads/feat/moved"]),
                &fixture.repo,
                READ_TIMEOUT,
            )
            .unwrap(),
            branch_before
        );
    }

    #[cfg(windows)]
    #[test]
    fn worktree_create_detects_registration_through_junction() {
        let fixture = WorktreeFixture::new("junction-registered");
        let link = fixture.root.join("linked-wt");
        let target = add_fixture_worktree(&fixture, "registered");
        // 从联接拼写访问同一个已登记工作树。
        assert!(make_junction(&link, &fixture.worktrees));
        let error = create_worktree_at(
            &fixture.location(),
            &link.join(target.file_name().unwrap()),
            "feat/registered",
            WorktreeBranchMode::Create,
        )
        .unwrap_err();
        assert!(error.contains("已登记"), "{error}");
    }

    #[test]
    fn worktree_create_rejects_branch_checked_out_elsewhere() {
        let fixture = WorktreeFixture::new("occupied");
        let first = fixture.worktrees.join("first");
        ckpt_git(
            &fixture.repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/occupied",
                &first.to_string_lossy(),
            ],
        );

        for mode in [WorktreeBranchMode::Create, WorktreeBranchMode::Checkout] {
            let error = create_worktree_at(
                &fixture.location(),
                &fixture.worktrees.join("second"),
                "feat/occupied",
                mode,
            )
            .unwrap_err();
            assert!(error.contains("其他工作树"), "{error}");
        }
        assert!(first.join(".git").exists());
    }

    #[test]
    fn worktree_create_failure_rolls_back_new_branch_and_worktree() {
        let fixture = WorktreeFixture::new("rollback");
        let hooks = fixture.root.join("hooks");
        std::fs::create_dir(&hooks).unwrap();
        std::fs::write(hooks.join("post-checkout"), "#!/bin/sh\nexit 1\n").unwrap();
        ckpt_git(
            &fixture.repo,
            &["config", "core.hooksPath", &hooks.to_string_lossy()],
        );
        let target = fixture.worktrees.join("failed");

        let error = create_worktree_at(
            &fixture.location(),
            &target,
            "feat/failed",
            WorktreeBranchMode::Create,
        )
        .unwrap_err();
        assert!(error.contains("git worktree add 失败"), "{error}");
        assert!(!fixture.branch_exists("feat/failed"));
        assert!(!target.exists());
        assert!(!git_worktree_list_impl(fixture.cwd())
            .unwrap()
            .iter()
            .any(|entry| entry.branch.as_deref() == Some("feat/failed")));
    }

    #[test]
    fn worktree_create_failure_keeps_preexisting_branch() {
        let fixture = WorktreeFixture::new("keep-branch");
        ckpt_git(&fixture.repo, &["branch", "feat/existing"]);
        let hooks = fixture.root.join("hooks");
        std::fs::create_dir(&hooks).unwrap();
        std::fs::write(hooks.join("post-checkout"), "#!/bin/sh\nexit 1\n").unwrap();
        ckpt_git(
            &fixture.repo,
            &["config", "core.hooksPath", &hooks.to_string_lossy()],
        );
        let target = fixture.worktrees.join("existing");

        let error = create_worktree_at(
            &fixture.location(),
            &target,
            "feat/existing",
            WorktreeBranchMode::Checkout,
        )
        .unwrap_err();
        assert!(error.contains("git worktree add 失败"), "{error}");
        assert!(fixture.branch_exists("feat/existing"));
        assert!(!target.exists());
    }

    #[test]
    fn worktree_create_failure_preserves_dirty_worktree() {
        let fixture = WorktreeFixture::new("dirty");
        let hooks = fixture.root.join("hooks");
        std::fs::create_dir(&hooks).unwrap();
        std::fs::write(
            hooks.join("post-checkout"),
            "#!/bin/sh\nprintf 'hook output\\n' > hook-output.txt\nexit 1\n",
        )
        .unwrap();
        ckpt_git(
            &fixture.repo,
            &["config", "core.hooksPath", &hooks.to_string_lossy()],
        );
        let target = fixture.worktrees.join("dirty");

        let error = create_worktree_at(
            &fixture.location(),
            &target,
            "feat/dirty",
            WorktreeBranchMode::Create,
        )
        .unwrap_err();
        assert!(error.contains("git worktree add 失败"), "{error}");
        assert_eq!(
            std::fs::read_to_string(target.join("hook-output.txt")).unwrap(),
            "hook output\n"
        );
        assert!(fixture.branch_exists("feat/dirty"));
        assert!(git_worktree_list_impl(fixture.cwd())
            .unwrap()
            .iter()
            .any(|entry| entry.branch.as_deref() == Some("feat/dirty")));
    }

    #[test]
    fn worktree_create_checks_out_existing_unoccupied_branch() {
        let fixture = WorktreeFixture::new("checkout");
        ckpt_git(&fixture.repo, &["branch", "feat/existing"]);
        let target = fixture.worktrees.join("existing");

        let created = create_worktree_at(
            &fixture.location(),
            &target,
            "feat/existing",
            WorktreeBranchMode::Checkout,
        )
        .unwrap();
        assert_eq!(created.branch, "feat/existing");
        assert!(target.join(".git").exists());
    }

    #[test]
    fn worktree_create_rejects_bad_explicit_branch_names() {
        // 显式传入的分支名原样负责：空白 / '-' 开头 / 二选一冲突都在碰仓库之前报错。
        // 此前空白名被静默换成 wt/<时间戳>：想新建却得到一个没听过的分支名。
        let err = |new_branch: Option<&str>, checkout_branch: Option<&str>| {
            git_worktree_create_impl(
                None,
                new_branch.map(str::to_string),
                checkout_branch.map(str::to_string),
            )
            .err()
            .unwrap_or_default()
        };
        assert!(err(Some("  "), None).contains("不能为空"));
        assert!(err(None, Some("  ")).contains("不能为空"));
        assert!(err(Some("-x"), None).contains("- 开头"));
        assert!(err(Some("a"), Some("b")).contains("二选一"));
    }

    #[test]
    fn parses_all_record_types_with_chinese_paths() {
        let parsed = parse_status(&sample_status());
        // -z 不做引号转义：中文路径原样落地
        let rename = parsed
            .entries
            .iter()
            .find(|entry| entry.tag == '2')
            .expect("重命名记录");
        assert_eq!(rename.path, "renamed 中文.txt");
        assert_eq!(rename.original_path.as_deref(), Some("delete me.txt"));
        assert_eq!(rename.xy, "R.");

        let untracked = parsed
            .entries
            .iter()
            .find(|entry| entry.tag == '?')
            .expect("未跟踪记录");
        assert_eq!(untracked.path, "untracked.txt");
        assert_eq!(parsed.entries.len(), 4);
    }

    #[test]
    fn splits_staged_and_unstaged_of_same_file() {
        let raw = "1 MM N... 100644 100644 100644 a b both.txt";
        let parsed = parse_status(raw);
        let sections = section_kind(&parsed.entries[0]);
        assert_eq!(
            sections,
            vec![("staged", "modified"), ("unstaged", "modified")]
        );
    }

    #[test]
    fn classifies_added_deleted_and_conflicted() {
        assert_eq!(
            section_kind(&entry_with("1 A. N... 100644 100644 100644 a b path.txt")),
            vec![("staged", "added")]
        );
        assert_eq!(
            section_kind(&entry_with("1 .D N... 100644 100644 100644 a b path.txt")),
            vec![("unstaged", "deleted")]
        );
        assert_eq!(
            section_kind(&entry_with("1 .A N... 100644 100644 100644 a b path.txt")),
            vec![("unstaged", "added")]
        );
        assert_eq!(
            section_kind(&entry_with(
                "u UU N... 100644 100644 100644 100644 a b c path.txt"
            )),
            vec![("conflicted", "modified")]
        );
        assert_eq!(
            section_kind(&entry_with("? path.txt")),
            vec![("untracked", "added")]
        );
    }

    /// 走真实解析器取第一条记录：测试辅助不再复刻一遍字段计数逻辑
    fn entry_with(record: &str) -> RawEntry {
        parse_status(record)
            .entries
            .into_iter()
            .next()
            .expect("应解析出记录")
    }

    #[test]
    fn detached_head_has_no_branch_name() {
        let parsed = parse_status("# branch.head (detached)\n");
        assert!(parsed.detached);
        assert_eq!(parsed.branch, None);
    }

    /// 实测样本（`git diff --cached --numstat -z`）：重命名时路径字段为空，
    /// 原路径与新路径各占一个字段，且**原路径在前**（与 status 的 2 记录相反）
    #[test]
    fn parses_numstat_with_renames() {
        let raw = [
            "0\t0\t",
            "delete me.txt",
            "renamed 中文.txt",
            "1\t0\tstaged.txt",
            "",
        ]
        .join("\0");
        let stats = parse_numstat(&raw);
        assert_eq!(stats.get("renamed 中文.txt"), Some(&(0, 0)));
        assert_eq!(stats.get("staged.txt"), Some(&(1, 0)));
        assert_eq!(stats.len(), 2);
    }

    #[test]
    fn treats_binary_dash_counts_as_zero() {
        let raw = "-\t-\tlogo.png";
        assert_eq!(parse_numstat(raw).get("logo.png"), Some(&(0, 0)));
    }

    #[test]
    fn builds_changes_with_stats_per_section() {
        let parsed = parse_status(&sample_status());
        let mut staged = HashMap::new();
        staged.insert("staged.txt".to_string(), (1, 0));
        let mut unstaged = HashMap::new();
        unstaged.insert("a.txt".to_string(), (1, 1));
        let changes = build_changes(&parsed, &staged, &unstaged);
        // 4 条：a.txt 未暂存 / renamed(仅暂存) / staged.txt(仅暂存) / untracked.txt
        assert_eq!(changes.len(), 4);
        let renamed = changes.iter().find(|item| item.kind == "renamed").unwrap();
        assert_eq!(renamed.section, "staged");
        assert_eq!(renamed.original_path.as_deref(), Some("delete me.txt"));
        let added = changes
            .iter()
            .find(|item| item.path == "staged.txt")
            .unwrap();
        assert_eq!((added.section.as_str(), added.added), ("staged", 1));
        let modified = changes.iter().find(|item| item.path == "a.txt").unwrap();
        assert_eq!(
            (modified.section.as_str(), modified.removed),
            ("unstaged", 1)
        );
        let untracked = changes
            .iter()
            .find(|item| item.path == "untracked.txt")
            .unwrap();
        assert_eq!(
            (untracked.section.as_str(), untracked.added),
            ("untracked", 0)
        );
    }

    #[test]
    fn parses_log_records() {
        // 字段顺序必须与 --format 严格一致：H h an ae at cn ct s b D P
        let raw = concat!(
            "abc123\0abc1234\0tester\0t@e.com\01790493573\0tester\01790493600\0",
            "feat: 初始提交\0第一行正文\n第二行\0HEAD -> main\0def456 abc123\u{1e}\n"
        );
        let commits = parse_log(raw);
        assert_eq!(commits.len(), 1);
        let entry = &commits[0];
        assert_eq!(entry.subject, "feat: 初始提交");
        assert_eq!(entry.refs, vec!["main".to_string()]);
        assert_eq!(entry.timestamp, 1_790_493_573);
        assert_eq!(entry.committer_timestamp, 1_790_493_600);
        assert_eq!(entry.author_email, "t@e.com");
        // 正文多行不能把记录拆散
        assert_eq!(entry.body, "第一行正文\n第二行");
        // 泳道图靠父提交判断分叉与合并
        assert_eq!(
            entry.parents,
            vec!["def456".to_string(), "abc123".to_string()]
        );
    }

    #[test]
    fn log_record_without_body_still_parses() {
        let raw = concat!(
            "abc123\0a1\0tester\0t@e.com\01790493573\0tester\01790493573\0",
            "fix: 空正文\0\0\0\u{1e}\n"
        );
        let commits = parse_log(raw);
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].body, "");
        assert!(commits[0].parents.is_empty());
    }

    #[test]
    fn rejects_hashes_git_would_read_as_options() {
        // 这类值会被 git 当成选项执行，必须在进 git 之前挡住
        assert!(check_commit_hash("--upload-pack=touch /tmp/pwn").is_err());
        assert!(check_commit_hash("-x").is_err());
        assert!(check_commit_hash("abc").is_err());
        assert!(check_commit_hash("zabc123").is_err());
        assert!(check_commit_hash(&format!("{}; rm -rf /", "a".repeat(40))).is_err());
        assert_eq!(check_commit_hash("  abc1234  ").unwrap(), "abc1234");
    }

    #[test]
    fn parses_decorations_with_tags_and_remotes() {
        let refs = parse_decorations("HEAD -> main, tag: v1.0.0, origin/main, main");
        assert_eq!(
            refs,
            vec![
                "main".to_string(),
                "v1.0.0".to_string(),
                "origin/main".to_string(),
                "main".to_string()
            ]
        );
    }

    #[test]
    fn parses_branch_list() {
        // 字段顺序：短名、上游、hash、时间、track、完整 ref、symref、HEAD 标记
        let raw = concat!(
            "main\u{0}origin/main\u{0}abc123\u{0}1790493573\u{0}ahead 2, behind 1\u{0}refs/heads/main\u{0}\u{0}*\n",
            "feature\u{0}\u{0}def456\u{0}1790490000\u{0}\u{0}refs/heads/feature\u{0}\u{0}\n"
        );
        let branches = parse_for_each_ref(raw);
        assert_eq!(branches.len(), 2);
        assert_eq!(branches[0].timestamp, Some(1_790_493_573));
        assert_eq!(branches[1].timestamp, Some(1_790_490_000));
        // 时间倒序：main 最近提交过，排在前面
        assert_eq!(branches[0].name, "main");
        assert_eq!(branches[0].kind, "local");
        assert!(branches[0].is_current);
        assert!(!branches[1].is_current);
        assert_eq!(branches[0].upstream.as_deref(), Some("origin/main"));
        assert_eq!((branches[0].ahead, branches[0].behind), (2, 1));
        assert_eq!(branches[1].upstream, None);
        assert_eq!((branches[1].ahead, branches[1].behind), (0, 0));
    }

    #[test]
    fn parses_track_states() {
        assert_eq!(parse_track("ahead 3"), (3, 0));
        assert_eq!(parse_track("behind 4"), (0, 4));
        assert_eq!(parse_track("ahead 1, behind 2"), (1, 2));
        // 与上游一致、或该分支没有上游，都输出空串（实测 git 2.56）
        assert_eq!(parse_track(""), (0, 0));
    }

    #[test]
    fn parses_remote_branches_and_skips_symbolic_head() {
        let raw = concat!(
            "origin/HEAD\u{0}\u{0}abc123\u{0}1790493573\u{0}\u{0}refs/remotes/origin/HEAD\u{0}refs/remotes/origin/main\u{0}\n",
            "origin/main\u{0}\u{0}abc123\u{0}1790493573\u{0}\u{0}refs/remotes/origin/main\u{0}\u{0}\n",
            "origin/feat\u{0}\u{0}def456\u{0}1790490000\u{0}\u{0}refs/remotes/origin/feat\u{0}\u{0}\n"
        );
        let branches = parse_for_each_ref(raw);
        // origin/HEAD 是符号引用，必须被过滤，否则与 origin/main 重复
        assert_eq!(branches.len(), 2);
        assert!(branches.iter().all(|branch| branch.kind == "remote"));
        // 远程分支没有可比较的上游，ahead/behind 恒 0
        assert!(branches
            .iter()
            .all(|branch| branch.ahead == 0 && branch.behind == 0));
        assert!(branches.iter().all(|branch| !branch.is_current));
        assert_eq!(branches[0].name, "origin/main");
    }

    #[test]
    fn detects_operation_markers() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-git-op-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(current_operation(&dir), None);
        std::fs::write(dir.join("MERGE_HEAD"), "abc\n").unwrap();
        assert_eq!(current_operation(&dir), Some("merge"));
        std::fs::remove_file(dir.join("MERGE_HEAD")).unwrap();
        std::fs::create_dir_all(dir.join("rebase-merge")).unwrap();
        assert_eq!(current_operation(&dir), Some("rebase"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn normalizes_worktree_paths_for_metadata_compare() {
        assert_eq!(
            worktree_path_key(r"\\?\C:\Users\X\.omp\wt\wt-1"),
            worktree_path_key("c:/Users/X/.omp/wt/wt-1/")
        );
    }

    /// `cmd /C mklink /J` 建目录联接，返回是否建成（建不成时调用方跳过联接相关断言）。
    #[cfg(windows)]
    fn make_junction(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .unwrap()
            .success()
    }

    /// 会话目录经目录联接访问：回传的仓库根沿用会话目录的拼写，前端的前缀比较才对得上。
    #[cfg(windows)]
    #[test]
    fn repo_root_follows_cwd_spelling_through_junction() {
        let base = std::env::temp_dir().join(format!("ompdesktop-wt-spell-{}", std::process::id()));
        let real = base.join("repo");
        let link = base.join("link");
        std::fs::create_dir_all(real.join("pkg")).unwrap();
        if make_junction(&link, &real) {
            let root = real.canonicalize().unwrap();
            assert_eq!(repo_root_in_cwd_spelling(&link.join("pkg"), &root), link);
            assert_eq!(repo_root_in_cwd_spelling(&link, &root), link);
            // 会话目录不在仓库里：原样返回
            assert_eq!(repo_root_in_cwd_spelling(&base, &root), root);
            std::fs::remove_dir(&link).unwrap();
        }
        std::fs::remove_dir_all(&base).ok();
    }

    /// 登记的是迁移前的字面路径、目标按真实路径比较：也要认出是同一个工作树。
    #[cfg(windows)]
    #[test]
    fn locked_worktree_registered_by_literal_path_is_matched() {
        let base = std::env::temp_dir().join(format!("ompdesktop-wt-lock-{}", std::process::id()));
        let real = base.join("real");
        let link = base.join("link");
        std::fs::create_dir_all(&real).unwrap();
        if make_junction(&link, &real) {
            let key = worktree_path_key(&real.canonicalize().unwrap().to_string_lossy());
            assert!(worktree_entry_matches(&link.to_string_lossy(), &key));
            // 目录已删且字面不同：不匹配
            assert!(!worktree_entry_matches(
                &base.join("gone").to_string_lossy(),
                &key
            ));
            std::fs::remove_dir(&link).unwrap();
        }
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn validates_worktree_target_inside_base() {
        let base = std::env::temp_dir().join(format!("ompdesktop-wt-base-{}", std::process::id()));
        let outside =
            std::env::temp_dir().join(format!("ompdesktop-wt-out-{}", std::process::id()));
        std::fs::create_dir_all(base.join("live")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let base_canonical = base.canonicalize().unwrap();

        // 存在的目录：规范化后通过
        let live = canonical_worktree_target(&base_canonical, &base.join("live")).unwrap();
        assert!(live.ends_with("live"));

        // 已不存在的目录：父目录校验通过（用于清理手工删除后的残留）
        let gone = canonical_worktree_target(&base_canonical, &base.join("gone")).unwrap();
        assert!(gone.ends_with("gone"));

        // 基目录外与穿越路径一律拒绝
        assert!(canonical_worktree_target(&base_canonical, &outside).is_err());
        assert!(
            canonical_worktree_target(&base_canonical, &base.join("..").join("escape")).is_err()
        );
        // 基目录本身不是 worktree：改名删除会把整棵树搬走（旧实现靠 git 拒绝，现在要自己挡）
        assert!(canonical_worktree_target(&base_canonical, &base).is_err());

        std::fs::remove_dir_all(&base).ok();
        std::fs::remove_dir_all(&outside).ok();
    }

    #[test]
    fn rejects_paths_escaping_the_repo() {
        assert!(repo_relative_paths(&["../outside.txt".to_string()]).is_err());
        assert!(repo_relative_paths(&["a/../../b.txt".to_string()]).is_err());
        // 盘符路径只在 Windows 上算绝对/逃逸；Linux 上 "C:/..." 是合法相对路径
        #[cfg(target_os = "windows")]
        assert!(repo_relative_paths(&["C:/Windows/x.txt".to_string()]).is_err());
        assert!(repo_relative_paths(&["-rf".to_string()]).is_err());
        assert!(repo_relative_paths(&[]).is_err());
    }

    #[test]
    fn accepts_and_dedupes_repo_relative_paths() {
        let paths = vec![
            "src/a.ts".to_string(),
            "src\\b.ts".to_string(),
            "src/a.ts".to_string(),
            "  ".to_string(),
        ];
        assert_eq!(
            repo_relative_paths(&paths).unwrap(),
            vec!["src/a.ts".to_string(), "src/b.ts".to_string()]
        );
    }

    #[test]
    fn rejects_branch_names_git_would_read_as_options() {
        assert!(check_ref_name("-force", "分支名").is_err());
        assert!(check_ref_name("  ", "分支名").is_err());
        assert!(check_ref_name("feat/ok", "分支名").is_ok());
    }

    #[test]
    fn synthesizes_untracked_patch() {
        let (patch, added, removed) = synthesize_untracked_patch("a.txt", b"one\ntwo\n").unwrap();
        assert_eq!(
            patch,
            "--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2 @@\n+one\n+two"
        );
        assert_eq!((added, removed), (2, 0));
    }

    #[test]
    fn untracked_patch_marks_missing_trailing_newline() {
        let (patch, added, _) = synthesize_untracked_patch("a.txt", b"one").unwrap();
        assert!(patch.ends_with("\\ No newline at end of file"));
        assert_eq!(added, 1);
    }

    #[test]
    fn untracked_patch_rejects_binary_and_oversized() {
        assert!(synthesize_untracked_patch("a.bin", b"ok\0bad").is_err());
        let big = vec![b'a'; UNTRACKED_STAT_MAX_BYTES + 1];
        assert!(synthesize_untracked_patch("big.txt", &big).is_err());
    }

    #[test]
    fn counts_patch_lines_ignoring_headers() {
        let patch = "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx";
        assert_eq!(count_patch_lines(patch), (1, 1));
    }

    #[test]
    fn diff_result_marks_truncation() {
        let patch = (0..MAX_DIFF_LINES + 5)
            .map(|index| format!("+line {index}"))
            .collect::<Vec<_>>()
            .join("\n");
        let result = diff_result("x.txt", patch);
        assert_eq!(result.availability, "truncated");
        assert_eq!(result.patch.lines().count(), MAX_DIFF_LINES);
        assert!(!result.summary.is_empty());
    }

    #[test]
    fn diff_result_reports_empty_for_no_change() {
        let result = diff_result("x.txt", String::new());
        assert_eq!(result.availability, "empty");
        assert_eq!((result.added, result.removed), (0, 0));
    }

    #[test]
    fn counts_untracked_lines_within_budget() {
        let dir = std::env::temp_dir().join(format!("ompdesktop-git-stat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("two.txt"), "a\nb\n").unwrap();
        std::fs::write(dir.join("no-newline.txt"), "a\nb").unwrap();
        std::fs::write(dir.join("empty.txt"), "").unwrap();
        std::fs::write(dir.join("bin.dat"), [0u8, 1, 2]).unwrap();

        let paths = [
            "two.txt",
            "no-newline.txt",
            "empty.txt",
            "bin.dat",
            "missing.txt",
        ]
        .iter()
        .map(|value| value.to_string())
        .collect::<Vec<_>>();
        let counts = count_untracked_lines(&dir, &paths);

        assert_eq!(counts.get("two.txt"), Some(&2));
        // 末尾无换行：换行符数 + 1
        assert_eq!(counts.get("no-newline.txt"), Some(&2));
        // 空文件确实是 0 行，要保留条目：它仍是可暂存/可丢弃的入口
        assert_eq!(counts.get("empty.txt"), Some(&0));
        // 二进制与读不到的文件都跳过（数出来的行数没人看）
        assert_eq!(counts.get("bin.dat"), None);
        assert_eq!(counts.get("missing.txt"), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 指向仓库外的符号链接不能被读成未跟踪文件内容。
    ///
    /// 这是审计发现的越界读：仓库里放一个 `secret -> ~/.ssh/id_rsa`，
    /// 它是合法的未跟踪项，`root.join("secret")` 再 `fs::read` 会穿过
    /// reparse point 把私钥内容当 diff 正文显示出来。词法校验挡不住，
    /// 所以补了 canonicalize 之后的包含性断言。
    ///
    /// Windows 上建符号链接要开发者模式或管理员权限，测试环境不一定有；
    /// 建不出来就只验证正向路径，不让这条测试在普通机器上假红。
    #[test]
    fn symlink_escaping_repo_is_not_read() {
        let dir = std::env::temp_dir().join(format!("omp-symlink-{}", std::process::id()));
        let outside_dir =
            std::env::temp_dir().join(format!("omp-symlink-out-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        std::fs::write(dir.join("inside.txt"), "ok\n").unwrap();
        std::fs::write(outside_dir.join("secret.txt"), "PRIVATE KEY MATERIAL\n").unwrap();

        // 正向：仓库内的普通文件必须照常读得到
        let inside = resolve_inside_repo(&dir, "inside.txt").unwrap();
        assert!(inside.ends_with("inside.txt"));
        assert_eq!(std::fs::read_to_string(&inside).unwrap(), "ok\n");

        #[cfg(unix)]
        std::os::unix::fs::symlink(outside_dir.join("secret.txt"), dir.join("link.txt")).unwrap();
        #[cfg(windows)]
        if std::os::windows::fs::symlink_file(outside_dir.join("secret.txt"), dir.join("link.txt"))
            .is_err()
        {
            eprintln!("跳过符号链接用例：本机没有创建链接的权限");
            std::fs::remove_dir_all(&dir).ok();
            std::fs::remove_dir_all(&outside_dir).ok();
            return;
        }

        // 越界：链接指向仓库外，必须被拒
        let escaped = resolve_inside_repo(&dir, "link.txt");
        assert!(
            escaped.is_err(),
            "指向仓库外的链接不该被放行，实际解析到：{escaped:?}"
        );
        // count_untracked_lines 走同一道闸：这类文件直接被跳过
        let counts = count_untracked_lines(&dir, &["link.txt".to_string()]);
        assert!(
            counts.is_empty(),
            "越界链接不该出现在行数统计里：{counts:?}"
        );

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&outside_dir).ok();
    }
}
