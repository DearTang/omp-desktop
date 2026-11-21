//! 引擎能力探测：当前 omp 是否支持 `--mode rpc-ui`。
//!
//! ## 为什么需要
//!
//! `ask` 工具（模型向用户提问）只在**有 UI** 的会话里注册：omp 侧
//! `main.ts` 用 `sessionOptions.hasUI = isInteractive || mode === "rpc-ui"`
//! 决定，而 `AskTool.createIf` 又以 `canPromptUser ?? hasUI` 为门槛。
//! 实测（omp 18.12.3，同一机器同一 provider）：
//!
//! - `--mode rpc`   → dumpTools 11 个，**没有 ask**（模型永远调不到提问）
//! - `--mode rpc-ui` → dumpTools 12 个，**有 ask**（并接上工具级 UI 通路）
//!
//! `rpc-ui` 是 18.4.x 才有的模式（CHANGELOG 18.4.5 首次提及 `--no-ui` 与
//! `rpc-ui` 同用）。桌面端不钉死最低 omp 版本——用户可以装着任意版本——
//! 所以**必须先探测再决定**，否则老 omp 上会话直接起不来（`--mode` 值非法，
//! omp 启动即退）。
//!
//! ## 探测方式
//!
//! 跑 `omp --help` 并在输出里找 `rpc-ui`。`--help` 是纯文本路径：不读配置、
//! 不连 provider、不建会话，秒回（实测 1.8s）。比解析 `--version` 的语义化
//! 版本号稳——版本号要处理 `18.4.5-beta.1` 这类后缀，而帮助文本里的模式名
//! 是字面量。
//!
//! 探测结果按进程缓存（`OnceLock`）：omp 的安装形态在一次应用运行期里不会变，
//! 每个会话都重跑一次 `--help` 是白等 1.8 秒。
//!
//! ## 失败即退
//!
//! 探测本身失败（omp 没装、PATH 变了、进程超时）时**按不支持处理**——退回
//! `--mode rpc` 至少能起会话（只是没有提问能力）。反过来猜「支持」而实际
//! 不支持，会让会话秒退，用户看到的是「一打开就退出」这种没法自证的故障。

use std::process::Stdio;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use crate::omp_bin::spawn_omp;

/// `omp --help` 的等待上限：这是纯文本路径，正常秒回；超时的多半是
/// shim 卡在交互提示上，不能让它拖住会话启动。
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// `omp --help` 全文：两项能力探测共用一次子进程（各跑一遍是白等两倍时间）。
static HELP_TEXT: LazyLock<Option<String>> = LazyLock::new(probe_help_text);

/// 真正跑一次 `omp --help` 拿全文；失败（没装 / PATH 变了 / 超时）返回 None。
fn probe_help_text() -> Option<String> {
    let mut child = match spawn_omp(&["--help"], None)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return None,
    };

    // 不逐行读 stdout：帮助文本有几十 KB，等进程退出一次性取更简单。
    // 超时则杀掉整棵树（`cmd /C` 包装下只 kill 父进程会留下孙进程）。
    let deadline = Instant::now() + PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    crate::omp_bin::kill_process_tree(&mut child);
                    return None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return None,
        }
    }

    // 进程已退出，这里读管道拿到的是全部剩余输出。
    let mut output = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        use std::io::Read;
        let _ = stdout.read_to_string(&mut output);
    }
    // stderr 也看一眼：某些安装形态把帮助打到 stderr。
    if let Some(mut stderr) = child.stderr.take() {
        use std::io::Read;
        let mut buffer = String::new();
        let _ = stderr.read_to_string(&mut buffer);
        output.push_str(&buffer);
    }
    Some(output)
}

/// 当前 omp 是否支持 `--mode rpc-ui`（即能否开 ask 提问能力）。
///
/// 探测失败一律当"不支持"——退回 `--mode rpc` 仍能起会话，
/// 而误判成"支持"会让会话秒退。
pub(crate) fn supports_rpc_ui() -> bool {
    help_text().contains("rpc-ui")
}

/// 当前 omp 是否支持 `--add-dir`（多根工作区）。
///
/// 老 omp 收 `--add-dir` 会启动即退，所以项目配了附加目录也必须先探测；
/// 不支持时那些目录被静默丢掉（退化成单工作区，功能缺失但不炸会话）。
pub(crate) fn supports_add_dir() -> bool {
    help_text().contains("--add-dir")
}

/// `omp --help` 全文（None = 探测失败；此时两项能力都按不支持处理）。
fn help_text() -> &'static str {
    HELP_TEXT.as_deref().unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::supports_rpc_ui;

    /// 探测必须给出确定答案，且不能 panic。
    /// 真机上装了 omp 就应为 true；没装则为 false（两种都要能安全返回）。
    #[test]
    fn probe_returns_a_decision() {
        let supported = supports_rpc_ui();
        // 同一进程内重复调用必须给出同一答案（缓存生效）
        assert_eq!(supported, supports_rpc_ui());
    }
}
