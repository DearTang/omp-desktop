//! 应用自身的 CPU / 内存占用采样。
//!
//! ## 统计范围：本应用**进程树**（全部计入）
//!
//! 只看 `ompdesktop.exe` 自己会严重低估——实测桌面端进程树里真正吃内存的
//! 是它拉起的 omp 会话（bun）、子智能体（node）、WebView2 渲染进程（msedgewebview2）
//! 与配套的 conhost / cmd，根进程自己只占几十 MB。树按父子关系（Toolhelp 的
//! th32ParentProcessID）从当前进程向下展开。
//!
//! **树里的每个进程都是本应用拉起来的**——包括引擎在用户项目里起的 tsserver /
//! 索引服务（它们随会话结束而退出）。所以主读数就是整棵树：这是「这个应用当前
//! 占了多少内存」的真实答案。把某类进程排除在外只会让数字失真。
//!
//! ## 性质分解（明细里用，不影响主读数）
//!
//! 树里进程的**性质**差别很大，用户看到 3GB 时会想知道其中多少是自己的开销：
//! - `ui`：桌面端界面（webview2 渲染进程 + 根进程）；
//! - `engine`：omp 引擎（会话 / 子代理 / 引擎自带的 worker）；
//! - `mcp`：引擎拉起的 MCP 服务（obsidian-mcp / chrome-devtools-mcp 等）；
//! - `userTool`：引擎替用户项目起的语言服务与构建工具（tsserver / LSP / 编译器）——
//!   它们服务的是**用户的项目**，不是应用界面。
//!
//! 归类靠**进程命令行**（NtQueryInformationProcess / ProcessCommandLineInformation，
//! 实测 110 个进程读一轮 1.66ms），不靠进程名——`node.exe` 既可能是 MCP 也可能是
//! 构建脚本，只有命令行能区分。MCP 优先判定：codegraph 名字里有 "codegraph"，
//! 但它是 MCP（命令行带 `--mcp`），按名字判会错。
//!
//! ## 内存用哪个口径
//!
//! 两个都取，含义不同：
//! - **工作集**（Working Set）：已换入物理内存的页。与任务管理器「内存」列同源，
//!   用户能直接对照。
//! - **提交量**（commit charge / PagefileUsage）：进程已向系统承诺的内存。
//!   任务管理器「提交大小」列。**这是真实内存压力**——工作集能被 `EmptyWorkingSet`
//!   随意压低而不释放任何内存（实测整树截断 2.9GB，工作集 3035MB→107MB，
//!   提交量 4131MB→4131MB，3 秒内 +52100 次缺页，正在跑的会话会卡顿）。
//!
//! 主读数用工作集（用户能对照任务管理器），明细里同时给提交量。
//!
//! ## CPU 口径
//!
//! 进程树 CPU 时间增量 ÷ 采样间隔 ÷ 逻辑核数 = 整机百分比（0-100）。
//! 不除核数的话，多核机器上的读数会远超 100%。

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{AppHandle, Manager};

use crate::agent::AgentRegistry;

/// 进程性质（只用于明细分解，不影响主读数）。
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Hash, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub enum ProcCategory {
    /// 桌面端界面
    Ui,
    /// omp 引擎（同时是「读不到命令行时」的兜底类别）
    #[default]
    Engine,
    /// 引擎拉起的 MCP 服务
    Mcp,
    /// 引擎替用户项目起的语言服务 / 构建工具
    UserTool,
}

/// 一类进程的汇总。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PerfCategoryStat {
    pub category: ProcCategory,
    pub process_count: u32,
    pub working_set_bytes: u64,
}

/// 采样结果。`available=false` 表示当前平台未实现（前端隐藏展示）。
///
/// 不 derive Default：Default 的 `available=false` 会被误当成「平台不支持」
/// 这个永久结论（前端据此停轮询），而「构造一个空快照」没有合法用途。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppPerfSnapshot {
    pub available: bool,
    /// 整机口径的 CPU 百分比（0-100）；首次采样无基线时为 null
    pub cpu_percent: Option<f64>,
    /// 整棵进程树的工作集合计（字节）——与任务管理器「内存」列同源
    pub working_set_bytes: u64,
    /// 整棵进程树的提交量合计（字节）——真实内存压力
    pub commit_bytes: u64,
    /// 进程树进程数
    pub process_count: u32,
    /// 按性质分解（明细用）
    pub categories: Vec<PerfCategoryStat>,
    /// 占用最大的若干进程（按工作集降序）
    pub top: Vec<PerfProcess>,
    /// 各会话占用（按工作集降序）：按会话根进程的子树聚合
    pub sessions: Vec<PerfSession>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PerfProcess {
    pub name: String,
    pub working_set_bytes: u64,
    pub commit_bytes: u64,
    pub category: ProcCategory,
}

/// 一个会话的占用合计（该会话根进程及其全部后代）。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PerfSession {
    /// 会话标签 id（前端用它取会话标题）
    pub tab_id: String,
    pub working_set_bytes: u64,
    pub commit_bytes: u64,
    pub process_count: u32,
}

/// 单个进程的采样值。
#[derive(Clone)]
struct ProcSample {
    /// 内核态 + 用户态 CPU 时间（100ns 单位）
    cpu_time: u64,
    working_set_bytes: u64,
    commit_bytes: u64,
    name: String,
    category: ProcCategory,
}

/// 上一拍采样（CPU 差分的基线）。
struct Baseline {
    at: Instant,
    procs: HashMap<u32, ProcSample>,
}

static BASELINE: Mutex<Option<Baseline>> = Mutex::new(None);

/// 进程树里占用最大的前 N 个
const TOP_N: usize = 5;

/// CPU 百分比换算（纯函数，便于单测）。
///
/// `delta_ticks` 是两次采样间的 CPU 时间增量（100ns 单位），`elapsed_secs` 是采样间隔，
/// `cores` 是逻辑核数。任一输入不合法时返回 None（读数缺失，不猜）。
fn cpu_percent_of(delta_ticks: u64, elapsed_secs: f64, cores: usize) -> Option<f64> {
    if cores == 0 || elapsed_secs <= 0.0 || !elapsed_secs.is_finite() {
        return None;
    }
    let cpu_secs = delta_ticks as f64 / 10_000_000.0;
    let percent = cpu_secs / elapsed_secs / cores as f64 * 100.0;
    if !percent.is_finite() {
        return None;
    }
    Some(percent.clamp(0.0, 100.0))
}

/// 进程树上的一个采样点（聚合用的最小信息：工作集与提交量）。
#[derive(Clone, Copy, Default)]
struct ProcUsage {
    working_set_bytes: u64,
    commit_bytes: u64,
}

/// 按 pid 展开 root 的整棵后代树，把树内各进程的工作集 / 提交量求和。
///
/// 树外的进程一律不算：会话之间不串账（两条会话各自拉起的 MCP 与浏览器
/// 记在各自名下）。
///
/// 根进程本身可能已经退出（采样与退出有竞态），此时 usage 里查不到它，
/// 只累加还活着的后代。
fn aggregate_subtree(
    root: u32,
    children: &HashMap<u32, Vec<u32>>,
    usage: &HashMap<u32, ProcUsage>,
) -> (u64, u64, u32) {
    let mut working_set = 0u64;
    let mut commit = 0u64;
    let mut count = 0u32;
    let mut seen: HashSet<u32> = HashSet::new();
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        // seen 兜住父子关系成环（进程表里理论上不会出现）：不设防就是死循环
        if !seen.insert(pid) {
            continue;
        }
        if let Some(entry) = usage.get(&pid) {
            working_set += entry.working_set_bytes;
            commit += entry.commit_bytes;
            count += 1;
        }
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().copied());
        }
    }
    (working_set, commit, count)
}

/// 采样并返回当前占用。走 spawn_blocking：Toolhelp 快照 + 逐进程取内存/CPU
/// 是同步系统调用，不能占着 Tauri 的异步运行时线程。
///
/// 采样任务本身失败（panic / 运行时关停竞态）时**返回 Err**，不返回
/// `Default`：`Default` 的 `available` 是 false，前端会把它当成「平台不支持」
/// 这个永久结论，从此不再轮询——一次瞬时故障就让页脚读数消失到重启。
#[tauri::command]
pub async fn app_perf_snapshot(app: AppHandle) -> Result<AppPerfSnapshot, String> {
    // 会话 pid 列表在**进阻塞线程之前**取完：注册表锁不进采样临界区，
    // 采样线程只读自己那份快照。
    let session_pids = app.state::<AgentRegistry>().inner().session_pids();
    tauri::async_runtime::spawn_blocking(move || sample_snapshot(session_pids))
        .await
        .map_err(|error| format!("占用采样任务失败：{error}"))
}

fn sample_snapshot(session_pids: Vec<(String, u32)>) -> AppPerfSnapshot {
    platform::sample(session_pids)
}

#[cfg(not(windows))]
mod platform {
    use super::{AppPerfSnapshot, PerfCategoryStat, PerfProcess, PerfSession};

    /// 非 Windows 暂不实现：进程树枚举与性质判定没有等价 API，
    /// 与其给一个口径不同的假数字，不如明确不可用。
    pub fn sample(_session_pids: Vec<(String, u32)>) -> AppPerfSnapshot {
        AppPerfSnapshot {
            available: false,
            cpu_percent: None,
            working_set_bytes: 0,
            commit_bytes: 0,
            process_count: 0,
            categories: Vec::<PerfCategoryStat>::new(),
            top: Vec::<PerfProcess>::new(),
            sessions: Vec::<PerfSession>::new(),
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::{
        aggregate_subtree, cpu_percent_of, AppPerfSnapshot, Baseline, PerfCategoryStat, PerfProcess,
        PerfSession, ProcCategory, ProcSample, ProcUsage, BASELINE, TOP_N,
    };
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::mem;
    use std::time::Instant;
    use crate::lock_util::lock;
    use windows_sys::Wdk::System::Threading::{
        NtQueryInformationProcess, ProcessCommandLineInformation,
    };
    use windows_sys::Win32::Foundation::{
        CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE, UNICODE_STRING,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_VM_READ,
    };

    /// 取全系统进程表（pid, ppid, 名称）。
    fn process_table() -> Vec<(u32, u32, String)> {
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Vec::new();
            }
            let mut out = Vec::new();
            let mut entry: PROCESSENTRY32W = mem::zeroed();
            entry.dwSize = mem::size_of::<PROCESSENTRY32W>() as u32;
            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    // szExeFile 是定长 260 的 UTF-16 数组，尾部全是 NUL 填充：
                    // 直接 from_utf16_lossy 会把填充也变成字符串（名字后面挂一串 \0），
                    // 界面上就成"node.exe␀␀␀…"这种脏名字。先按首个 NUL 截断。
                    let name = String::from_utf16_lossy(&entry.szExeFile[..]);
                    let name = name.split('\0').next().unwrap_or("").to_string();
                    out.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snapshot);
            out
        }
    }

    /// 从当前进程向下展开全部子孙（含自身）。
    fn tree_pids(table: &[(u32, u32, String)]) -> Vec<u32> {
        let root = std::process::id();
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, ppid, _) in table {
            children.entry(*ppid).or_default().push(*pid);
        }
        let mut out = vec![root];
        let mut stack = vec![root];
        while let Some(cur) = stack.pop() {
            if let Some(kids) = children.get(&cur) {
                for kid in kids {
                    out.push(*kid);
                    stack.push(*kid);
                }
            }
        }
        out
    }

    /// 读进程命令行。取不到就返回空串（权限不足 / 已退出）——归类会退回到
    /// 「按父进程继承」，不会把整个采样搞失败。
    fn command_line(pid: u32) -> String {
        unsafe {
            let handle: HANDLE = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return String::new();
            }
            let mut need: u32 = 0;
            // 第一次调用只为问长度：返回 STATUS_INFO_LENGTH_MISMATCH 才会写缓冲区。
            let status = NtQueryInformationProcess(
                handle,
                ProcessCommandLineInformation,
                std::ptr::null_mut(),
                0,
                &mut need,
            );
            if status != 0xC000_0004u32 as i32 || need == 0 {
                CloseHandle(handle);
                return String::new();
            }
            let mut buf = vec![0u8; need as usize];
            let status = NtQueryInformationProcess(
                handle,
                ProcessCommandLineInformation,
                buf.as_mut_ptr() as *mut c_void,
                need,
                &mut need,
            );
            CloseHandle(handle);
            if status != 0 {
                return String::new();
            }
            let us = &*(buf.as_ptr() as *const UNICODE_STRING);
            if us.Buffer.is_null() {
                return String::new();
            }
            let len = (us.Length as usize) / 2;
            let slice = std::slice::from_raw_parts(us.Buffer, len);
            String::from_utf16_lossy(slice)
        }
    }

    fn filetime_to_u64(ft: FILETIME) -> u64 {
        ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
    }

    /// 读单个进程的 CPU 时间与内存。打开失败（受保护进程 / 已退出）返回 None。
    fn read_proc(pid: u32) -> Option<(u64, u64, u64)> {
        unsafe {
            // GetProcessMemoryInfo 需要 QUERY_INFORMATION | VM_READ；部分进程给不了，
            // 退到 LIMITED（够取 CPU 时间），内存读不到就按 0 计。
            let mut handle = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
            let mut can_read_memory = true;
            if handle.is_null() {
                handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                can_read_memory = false;
            }
            if handle.is_null() {
                return None;
            }

            let mut creation = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let mut exit = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let mut kernel = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let mut user = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let cpu_time = if GetProcessTimes(
                handle,
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            ) != 0
            {
                filetime_to_u64(kernel) + filetime_to_u64(user)
            } else {
                0
            };

            let (mut commit_bytes, mut working_set_bytes) = (0u64, 0u64);
            if can_read_memory {
                // PagefileUsage = 提交量（commit charge），任务管理器「提交大小」同一口径。
                let mut counters: PROCESS_MEMORY_COUNTERS = mem::zeroed();
                counters.cb = mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                if GetProcessMemoryInfo(handle, &mut counters, counters.cb) != 0 {
                    commit_bytes = counters.PagefileUsage as u64;
                    working_set_bytes = counters.WorkingSetSize as u64;
                }
            }

            CloseHandle(handle);
            Some((cpu_time, commit_bytes, working_set_bytes))
        }
    }

    /// 已知 MCP 服务的**包名标记**。
    ///
    /// 有些 MCP 服务起的根本不是叫 "xxx-mcp" 的进程：chrome-devtools-mcp 起的是
    /// `node.exe`（命令行 `node …\chrome-devtools-mcp\build\src\bin\chrome-devtools-mcp.js`），
    /// 「进程名带 mcp」判不出来；而它拉起的浏览器是 `chrome.exe`，命令行里只有
    /// `--user-data-dir=…\chrome-devtools-mcp\chrome-profile`，同样没有任何 mcp 标记。
    /// 两者都因此掉进「跟随父进程」——父进程是引擎会话时，浏览器那 1.8 GB 会被
    /// 记成「引擎占用」，页脚读数直接失真（实测 engine 3482MB / mcp 787MB，
    /// 真实 MCP 是 2575MB）。
    const MCP_PACKAGE_MARKERS: [&str; 1] = ["chrome-devtools-mcp"];

    /// 是不是 MCP 服务（引擎替用户配的服务）。
    ///
    /// 判据要盖住「名字里带 mcp」「命令行带 --mcp」「命令行带已知 MCP 包名」三种形态：
    /// myshell-mcp / mem0-mcp 靠名字，codegraph 靠 `--mcp`，chrome-devtools-mcp 靠包名。
    /// **必须先判 MCP**：codegraph 名字里带 "codegraph"（下面 user tool 特征之一），
    /// 但它是 MCP 服务，按名字判会错。
    pub fn is_mcp(cmdline: &str, name: &str) -> bool {
        cmdline.contains("--mcp")
            || cmdline.contains("serve --mcp")
            || name.to_lowercase().contains("mcp")
            || MCP_PACKAGE_MARKERS
                .iter()
                .any(|marker| cmdline.contains(marker))
    }

    /// 是不是「用户项目的工具链」——语言服务 / 索引 / 构建器，服务的是用户的项目。
    pub fn is_user_tool(cmdline: &str) -> bool {
        const MARKERS: [&str; 11] = [
            "tsserver",
            "typingsInstaller",
            "typescript-language-server",
            "rustc",
            "cargo",
            "vite",
            "webpack",
            "esbuild",
            "jest",
            "vitest",
            "tsc ",
        ];
        MARKERS.iter().any(|m| cmdline.contains(m))
    }

    /// 是不是 omp 引擎（会话 / 子代理 / 引擎自带的 worker）。
    pub fn is_engine(cmdline: &str) -> bool {
        cmdline.contains("pi-coding-agent")
            || cmdline.contains("@oh-my-pi")
            || cmdline.contains("__omp_worker")
    }

    /// 是不是桌面端 UI 自己的 webview2（`--webview-exe-name=ompdesktop.exe`）。
    pub fn is_ui_webview(cmdline: &str) -> bool {
        cmdline.contains("--webview-exe-name=ompdesktop.exe")
    }

    /// 归类：这个进程是什么性质。
    ///
    /// 结构性判据（不靠进程名）：
    /// - 桌面端 UI 自己的 webview2 → ui；
    /// - omp 引擎 → engine；
    /// - MCP 服务 → mcp（**先判**，codegraph 名字里带 "codegraph" 但它是 MCP）；
    /// - 用户项目的工具链 → userTool（tsserver / LSP / 编译器）；
    /// - 其余跟随父进程（shell 包装器、conhost 都跟它们的父进程同性质）。
    ///
    /// 命令行读不到时（权限不足）跟随父进程，父进程也没有就归 engine——
    /// 宁可归成应用的一部分，也不谎称是别的东西。
    pub fn categorize(
        cmdline: &str,
        name: &str,
        parent: Option<ProcCategory>,
    ) -> ProcCategory {
        if !cmdline.is_empty() {
            if is_ui_webview(cmdline) || name == "ompdesktop.exe" {
                return ProcCategory::Ui;
            }
            if is_engine(cmdline) {
                return ProcCategory::Engine;
            }
            if is_mcp(cmdline, name) {
                return ProcCategory::Mcp;
            }
            if is_user_tool(cmdline) {
                return ProcCategory::UserTool;
            }
        }
        parent.unwrap_or(ProcCategory::Engine)
    }

    fn logical_cores() -> usize {
        std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
    }

    pub fn sample(session_pids: Vec<(String, u32)>) -> AppPerfSnapshot {
        // 锁覆盖整次采样：两次采样并发时，后到的那次若拿旧基线做差分，
        // 算出来的 CPU 增量会跨两次采样间隔，读数直接翻倍。
        let mut guard = lock(&BASELINE);

        let table = process_table();
        let names: HashMap<u32, String> = table
            .iter()
            .map(|(pid, _, name)| (*pid, name.clone()))
            .collect();
        let parents: HashMap<u32, u32> = table
            .iter()
            .map(|(pid, ppid, _)| (*pid, *ppid))
            .collect();
        let pids = tree_pids(&table);
        // 父子表（pid → 子 pid 列表）：会话子树聚合要用
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, ppid, _) in &table {
            children.entry(*ppid).or_default().push(*pid);
        }

        let mut procs: HashMap<u32, ProcSample> = HashMap::with_capacity(pids.len());
        let mut total_ws = 0u64;
        let mut total_commit = 0u64;
        let mut by_category: HashMap<ProcCategory, (u32, u64)> = HashMap::new();
        // 命令行只读一次，后面靠 pid 复用
        let mut categories: HashMap<u32, ProcCategory> = HashMap::new();

        for pid in &pids {
            let Some((cpu_time, commit_bytes, working_set_bytes)) = read_proc(*pid) else {
                continue;
            };
            let cmdline = command_line(*pid);
            let name = names.get(pid).cloned().unwrap_or_default();
            let parent_category = parents.get(pid).and_then(|ppid| categories.get(ppid).copied());
            let category = categorize(&cmdline, &name, parent_category);
            categories.insert(*pid, category);

            total_ws += working_set_bytes;
            total_commit += commit_bytes;
            let entry = by_category.entry(category).or_insert((0, 0));
            entry.0 += 1;
            entry.1 += working_set_bytes;

            procs.insert(
                *pid,
                ProcSample {
                    cpu_time,
                    working_set_bytes,
                    commit_bytes,
                    name,
                    category,
                },
            );
        }

        // 聚合用的最小信息：工作集 / 提交量
        let usage: HashMap<u32, ProcUsage> = procs
            .iter()
            .map(|(pid, sample)| {
                (
                    *pid,
                    ProcUsage {
                        working_set_bytes: sample.working_set_bytes,
                        commit_bytes: sample.commit_bytes,
                    },
                )
            })
            .collect();

        let now = Instant::now();
        let cpu_percent = match guard.as_ref() {
            Some(baseline) => {
                let elapsed = now.duration_since(baseline.at).as_secs_f64();
                // 新出现的进程没有基线，其增量按 0 计（刚起来的进程负载可忽略）。
                let delta: u64 = procs
                    .iter()
                    .filter_map(|(pid, sample)| {
                        baseline
                            .procs
                            .get(pid)
                            .map(|old| sample.cpu_time.saturating_sub(old.cpu_time))
                    })
                    .sum();
                cpu_percent_of(delta, elapsed, logical_cores())
            }
            None => None,
        };
        *guard = Some(Baseline { at: now, procs: procs.clone() });
        drop(guard);

        let mut top: Vec<PerfProcess> = procs
            .values()
            .map(|sample| PerfProcess {
                name: sample.name.clone(),
                working_set_bytes: sample.working_set_bytes,
                commit_bytes: sample.commit_bytes,
                category: sample.category,
            })
            .collect();
        top.sort_by(|a, b| b.working_set_bytes.cmp(&a.working_set_bytes));
        top.truncate(TOP_N);

        let mut category_stats: Vec<PerfCategoryStat> = by_category
            .into_iter()
            .map(|(category, (count, bytes))| PerfCategoryStat {
                category,
                process_count: count,
                working_set_bytes: bytes,
            })
            .collect();
        category_stats.sort_by(|a, b| b.working_set_bytes.cmp(&a.working_set_bytes));

        // 各会话占用：按会话根进程的子树聚合（树外进程不计入，会话之间不串账）
        let mut sessions: Vec<PerfSession> = session_pids
            .into_iter()
            .map(|(tab_id, pid)| {
                let (working_set_bytes, commit_bytes, process_count) =
                    aggregate_subtree(pid, &children, &usage);
                PerfSession {
                    tab_id,
                    working_set_bytes,
                    commit_bytes,
                    process_count,
                }
            })
            .collect();
        sessions.sort_by(|a, b| b.working_set_bytes.cmp(&a.working_set_bytes));

        AppPerfSnapshot {
            available: true,
            cpu_percent,
            working_set_bytes: total_ws,
            commit_bytes: total_commit,
            process_count: procs.len() as u32,
            categories: category_stats,
            top,
            sessions,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::cpu_percent_of;

    #[test]
    fn 单核跑满一半_两秒窗口内用掉一秒的_cpu() {
        assert_eq!(cpu_percent_of(10_000_000, 2.0, 1), Some(50.0));
    }

    #[test]
    fn 多核按核数摊薄_四核机器上跑满一核是百分之二十五() {
        assert_eq!(cpu_percent_of(10_000_000, 1.0, 4), Some(25.0));
    }

    #[test]
    fn 非法输入返回空_不猜读数() {
        assert_eq!(cpu_percent_of(10_000_000, 0.0, 4), None);
        assert_eq!(cpu_percent_of(10_000_000, 1.0, 0), None);
        assert_eq!(cpu_percent_of(10_000_000, f64::NAN, 4), None);
    }

    #[test]
    fn 读数夹在零到一百之间_差值异常时不越界() {
        assert_eq!(cpu_percent_of(u64::MAX, 1.0, 1), Some(100.0));
    }

    /// 会话占用聚合：子树内的进程全算这条会话的账，树外的一个都不算。
    #[test]
    fn 会话占用按子树聚合_树外进程不计入() {
        use super::{aggregate_subtree, ProcUsage};
        use std::collections::HashMap;

        // 10 → 11 → 12（会话 A 的子树），20 → 21（会话 B 的子树），30 是树外
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        children.insert(10, vec![11]);
        children.insert(11, vec![12]);
        children.insert(20, vec![21]);
        let mut usage: HashMap<u32, ProcUsage> = HashMap::new();
        usage.insert(
            10,
            ProcUsage {
                working_set_bytes: 100,
                commit_bytes: 200,
            },
        );
        usage.insert(
            11,
            ProcUsage {
                working_set_bytes: 20,
                commit_bytes: 30,
            },
        );
        usage.insert(
            12,
            ProcUsage {
                working_set_bytes: 3,
                commit_bytes: 4,
            },
        );
        usage.insert(
            20,
            ProcUsage {
                working_set_bytes: 500,
                commit_bytes: 600,
            },
        );
        usage.insert(
            21,
            ProcUsage {
                working_set_bytes: 50,
                commit_bytes: 60,
            },
        );
        usage.insert(
            30,
            ProcUsage {
                working_set_bytes: 9999,
                commit_bytes: 9999,
            },
        );

        // 会话 A：10 + 11 + 12 = 123 工作集 / 234 提交量 / 3 个进程
        assert_eq!(aggregate_subtree(10, &children, &usage), (123, 234, 3));
        // 会话 B 只算自己那棵：树外的 30 不进来
        assert_eq!(aggregate_subtree(20, &children, &usage), (550, 660, 2));
    }

    /// 根进程已退出（采样与退出有竞态）：只累加还活着的后代，不算已退出的根。
    #[test]
    fn 会话根已退出时只算活着的后代() {
        use super::{aggregate_subtree, ProcUsage};
        use std::collections::HashMap;

        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        children.insert(10, vec![11]);
        let mut usage: HashMap<u32, ProcUsage> = HashMap::new();
        usage.insert(
            11,
            ProcUsage {
                working_set_bytes: 40,
                commit_bytes: 50,
            },
        );

        assert_eq!(aggregate_subtree(10, &children, &usage), (40, 50, 1));
    }

    /// 父子关系成环时不许死循环（进程表理论上不会出现，但采样器不能被它挂住）。
    #[test]
    fn 父子关系成环时不死循环() {
        use super::{aggregate_subtree, ProcUsage};
        use std::collections::HashMap;

        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        children.insert(10, vec![11]);
        children.insert(11, vec![10]);
        let mut usage: HashMap<u32, ProcUsage> = HashMap::new();
        usage.insert(
            10,
            ProcUsage {
                working_set_bytes: 1,
                commit_bytes: 1,
            },
        );
        usage.insert(
            11,
            ProcUsage {
                working_set_bytes: 1,
                commit_bytes: 1,
            },
        );

        assert_eq!(aggregate_subtree(10, &children, &usage), (2, 2, 2));
    }

    /// 归类判据：MCP 优先于名字特征（codegraph 名字带 "codegraph" 但它是 MCP），
    /// 引擎与 UI 各归各位，其余跟随父进程。
    #[cfg(windows)]
    #[test]
    fn 归类_mcp_优先于名字特征_引擎与_ui_各归各位() {
        use super::platform::{categorize, is_engine, is_mcp, is_user_tool, is_ui_webview};
        use super::ProcCategory;

        assert!(is_engine("bun.exe G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js --mode rpc"));
        assert!(is_ui_webview("msedgewebview2.exe --webview-exe-name=ompdesktop.exe --user-data-dir=..."));

        // codegraph 曾经被我列进 user tool 特征，但它其实是 MCP 服务（命令行带 --mcp）：
        // MCP 判定必须排在 user tool 前面，否则它会被误归成「用户项目工具」。
        assert!(!is_user_tool("node G:\\npmRepo\\node_modules\\@colbymchenry\\codegraph\\npm-shim.js serve --mcp"));
        assert!(is_mcp("node G:\\npmRepo\\node_modules\\@colbymchenry\\codegraph\\npm-shim.js serve --mcp", "node.exe"));
        assert_eq!(
            categorize(
                "node G:\\npmRepo\\node_modules\\@colbymchenry\\codegraph\\npm-shim.js serve --mcp",
                "node.exe",
                None
            ),
            ProcCategory::Mcp
        );

        // myshell-mcp / mem0-mcp：靠进程名里的 mcp
        assert_eq!(
            categorize("E:\\Program Files\\MyShell\\myshell-mcp.exe", "myshell-mcp.exe", None),
            ProcCategory::Mcp
        );

        // tsserver / LSP → userTool
        assert_eq!(
            categorize("node.exe .../typescript/lib/tsserver.js --serverMode partialSemantic", "node.exe", None),
            ProcCategory::UserTool
        );

        // 引擎 / UI 各归各位
        assert_eq!(
            categorize("bun.exe ... pi-coding-agent ...", "bun.exe", None),
            ProcCategory::Engine
        );
        assert_eq!(
            categorize("msedgewebview2.exe --webview-exe-name=ompdesktop.exe", "msedgewebview2.exe", None),
            ProcCategory::Ui
        );

        // 其余跟随父进程（shell 包装器、conhost）
        assert_eq!(
            categorize("cmd.exe /C node foo.js", "cmd.exe", Some(ProcCategory::Engine)),
            ProcCategory::Engine
        );
        // 读不到命令行时也跟随父进程
        assert_eq!(
            categorize("", "node.exe", Some(ProcCategory::UserTool)),
            ProcCategory::UserTool
        );
    }

    /// chrome-devtools-mcp 起的是 `node.exe`、拉起的是 `chrome.exe`——两者的
    /// 进程名都不带 "mcp"，命令行里也只有包名/配置目录这一处标记。
    /// 漏判的后果是整棵浏览器子树（实测 1.8 GB / 21 个进程）掉进「跟随父进程」，
    /// 被记成引擎占用，页脚读数失真。
    #[cfg(windows)]
    #[test]
    fn 归类_chrome_devtools_mcp_的_node_与它拉起的浏览器都归_mcp() {
        use super::platform::{categorize, is_mcp};
        use super::ProcCategory;

        // MCP 服务本体：进程名是 node.exe，只有命令行里的包名可认
        let server = "node G:\\npmRepo\\node_modules\\chrome-devtools-mcp\\build\\src\\bin\\chrome-devtools-mcp.js";
        assert!(is_mcp(server, "node.exe"));
        assert_eq!(categorize(server, "node.exe", None), ProcCategory::Mcp);

        // 它拉起的浏览器：命令行里只有 --user-data-dir 指向该 MCP 的配置目录
        let browser = "C:\\Users\\argus\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe --type=renderer --user-data-dir=C:\\Users\\argus\\.cache\\chrome-devtools-mcp\\chrome-profile";
        assert!(is_mcp(browser, "chrome.exe"));
        assert_eq!(categorize(browser, "chrome.exe", None), ProcCategory::Mcp);

        // 浏览器主进程：命令行不含 profile 目录（只有 --user-data-dir 在别处时），
        // 但包名仍会出现在路径里——两种形态都必须认
        let browser_root = "C:\\Users\\argus\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe --allow-pre-commit-input --user-data-dir=C:\\Users\\argus\\.cache\\chrome-devtools-mcp\\chrome-profile";
        assert_eq!(
            categorize(browser_root, "chrome.exe", None),
            ProcCategory::Mcp
        );

        // 引擎优先级不变：跑在引擎命令行里的进程仍归引擎，不被 MCP 判据抢走
        assert_eq!(
            categorize(
                "bun.exe G:\\npmRepo\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js --mode rpc-ui",
                "bun.exe",
                None
            ),
            ProcCategory::Engine
        );
    }
}
