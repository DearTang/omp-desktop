//! WebView 失活自愈与 Chromium 日志（仅 Windows / WebView2）。
//!
//! 背景（2026-12-22 事故）：系统资源耗尽时 WebView2 的浏览器进程断言崩溃，
//! 宿主进程却还活着 —— 主窗口成了僵死的空壳，对它的每次调用只报
//! `0x8007139F`，用户对着死窗口点了三分钟才手动结束进程。
//!
//! 浏览器进程一死，页面里的代码就不复存在，前端无从自救；wry 也没有把
//! WebView2 的 ProcessFailed 事件透出来。这里用最朴素的探活：定时往主窗口
//! 投一段空脚本并等页面回执，连续多次没有回音即判定 WebView 已死，走既有
//! 的 `restart_app`（先清场再重启）恢复；重启戳防止系统持续异常时反复重启。
//!
//! 必须等回执而不是看 `eval` 的返回值：`eval` 只把脚本投进主事件循环就
//! 返回成功，WebView2 已死时它照样返回 Ok，失败只在运行时内部打一条日志
//! （实测：浏览器进程被结束后 `eval` 连续九次「成功」）。
//!
//! 同一模块顺带保留 Chromium 日志入口，但默认关闭：WebView2 对 `--enable-logging`
//! 一律分配前台控制台窗口（官方明确是设计行为、无只写文件的开关，
//! WebView2Feedback#3192），只能用 `OMPDESKTOP_WEBVIEW_LOG=1` 临时开启。
//! 旧版本（2.17.0/2.17.1）无条件把日志参数写进进程环境，自更新/自愈重启派生出的
//! 新进程会整份继承；所以启动时要先剥离继承来的日志参数。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// 首次探测前的宽限：给页面加载留时间（回执依赖页面内的 IPC 通道）。
const STARTUP_GRACE: Duration = Duration::from_secs(30);
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
/// 已发出却没有回音的探测达到这么多个才判定失活（6 × 5 秒）。
const UNANSWERED_TO_DEAD: u32 = 6;
/// 两次自动重启之间的最小间隔：系统资源持续异常时，反复重启只会雪上加霜。
const RESTART_COOLDOWN_MS: u64 = 10 * 60 * 1000;
const STAMP_FILE: &str = "webview-restart.stamp";

/// 打开 Chromium 自身的日志（警告级及以上）。必须在任何 WebView 创建之前调用：
/// WebView2 只在创建环境时读这两个变量。
///
/// 默认关闭：WebView2 对 `--enable-logging` 一律给浏览器进程分配前台控制台窗口，
/// 官方明确是设计行为、没有只写文件的开关（WebView2Feedback#3192）。排查崩溃时
/// 临时设 `OMPDESKTOP_WEBVIEW_LOG=1`，接受多出的黑窗换取 `chromium.log`。
pub fn enable_chromium_log() {
    let log_path = std::env::var_os("LOCALAPPDATA").map(|local| {
        PathBuf::from(local)
            .join("com.argustang.ompdesktop")
            .join("logs")
            .join("webview2")
            .join("chromium.log")
    });
    let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    // 2.17.0/2.17.1 把日志参数写进进程环境，自更新或自愈重启派生出的新进程会
    // 整份继承 —— 即使本版本默认关闭，WebView2 仍会读到并弹黑窗。
    let cleaned = strip_inherited_log_args(&existing, log_path.as_deref());
    let requested =
        chromium_log_requested(std::env::var("OMPDESKTOP_WEBVIEW_LOG").ok().as_deref());
    let Some(path) = log_path else {
        apply_browser_args(&existing, &cleaned);
        return;
    };
    if !requested {
        apply_browser_args(&existing, &cleaned);
        return;
    }
    // 放子目录：诊断导出与日志保留清理都只扫日志目录一层，这份未经应用脱敏的
    // 日志不会随诊断包外发。超限时删掉重来，不让它无限长。
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 16 * 1024 * 1024) {
        let _ = std::fs::remove_file(&path);
    }
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // 追加而不是覆盖：用户自己设过的参数（如 --disable-gpu）要留着
    let mut args = cleaned;
    if !args.is_empty() {
        args.push(' ');
    }
    args.push_str(&chromium_log_args(&path));
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", args);
}

/// 把清理后的参数写回环境（没变化就不动；清空则删除变量）。
fn apply_browser_args(existing: &str, cleaned: &str) {
    if cleaned == existing {
        return;
    }
    if cleaned.is_empty() {
        std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
    } else {
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", cleaned);
    }
}

/// 剥离本应用注入的 Chromium 日志参数：2.17.0 的裸 `--enable-logging`，以及
/// 2.17.1 的 `--enable-logging=file --log-file="<本应用日志路径>"`。
/// 保留用户自己设的其他参数与指向别处的日志参数。
fn strip_inherited_log_args(args: &str, own_log: Option<&Path>) -> String {
    let own = own_log.map(|p| normalize_path(&p.to_string_lossy()));
    let tokens = split_browser_args(args);
    let mut drop = vec![false; tokens.len()];
    for (i, token) in tokens.iter().enumerate() {
        if *token == "--enable-logging" {
            drop[i] = true;
        } else if let Some(value) = token.strip_prefix("--log-file=") {
            let value = value.trim_matches('"');
            if own.as_deref() == Some(normalize_path(value).as_str()) {
                drop[i] = true;
                if i > 0 && matches!(tokens[i - 1], "--enable-logging" | "--enable-logging=file") {
                    drop[i - 1] = true;
                }
            }
        }
    }
    tokens
        .iter()
        .enumerate()
        .filter(|(i, _)| !drop[*i])
        .map(|(_, token)| *token)
        .collect::<Vec<_>>()
        .join(" ")
}

/// 按空白切分，但引号内的空白不切；保留每个 token 的原始文本（含引号）。
fn split_browser_args(args: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = None;
    let mut quoted = false;
    for (i, c) in args.char_indices() {
        if c == '"' {
            if start.is_none() {
                start = Some(i);
            }
            quoted = !quoted;
        } else if c.is_whitespace() && !quoted {
            if let Some(s) = start.take() {
                out.push(&args[s..i]);
            }
        } else if start.is_none() {
            start = Some(i);
        }
    }
    if let Some(s) = start {
        out.push(&args[s..]);
    }
    out
}

fn normalize_path(path: &str) -> String {
    path.replace('/', "\\").to_ascii_lowercase()
}

/// 只有显式设置环境变量才开启；默认关闭以免终端用户看到 WebView2 的前台黑窗。
fn chromium_log_requested(value: Option<&str>) -> bool {
    value == Some("1")
}

/// `=file` 让日志落盘：裸开关等价于 `=stderr`，只写控制台；两者都会弹黑窗。
fn chromium_log_args(path: &Path) -> String {
    format!(
        "--enable-logging=file --log-file=\"{}\"",
        path.display()
    )
}

/// 启动看门狗线程。`log_dir` 是应用日志目录（`app_log_dir()`）。
pub fn start(app: tauri::AppHandle, log_dir: PathBuf) {
    std::thread::spawn(move || watch(app, log_dir));
}

fn watch(app: tauri::AppHandle, log_dir: PathBuf) {
    std::thread::sleep(STARTUP_GRACE);
    if let Some(seconds) = recent_auto_restart(&log_dir, now_ms()) {
        // 自愈重启走的是正常退出，崩溃标记不会报 —— 这里补一句留痕
        log::warn!("上次运行时 WebView 失活并已自动重启（{seconds} 秒前）");
    }
    let probe = Arc::new(Probe::default());
    loop {
        std::thread::sleep(PROBE_INTERVAL);
        if let Some(window) = app.get_webview_window("main") {
            let shared = probe.clone();
            let _ = window.eval_with_callback("void 0", move |_| shared.answered(now_ms()));
        }
        probe.sent.fetch_add(1, Ordering::Relaxed);
        if probe.is_dead() {
            recover(&app, &log_dir, &probe);
            return;
        }
    }
}

fn recover(app: &tauri::AppHandle, log_dir: &Path, probe: &Probe) {
    log::error!(
        "WebView 失活：主窗口脚本探测连续 {} 次没有回执（最近一次回执在 {} 秒前）",
        probe.unanswered(),
        probe.seconds_since_ok(now_ms())
    );
    if recent_auto_restart(log_dir, now_ms()).is_some() {
        log::error!("WebView 失活：距上次自动重启不足 10 分钟，不再自动重启，改为提示用户");
        app.dialog()
            .message(
                "应用的界面进程已停止响应。10 分钟内已自动重启过一次，\
                 为避免反复重启，这次不再自动处理。\n请退出应用后重新打开。",
            )
            .title("OMP Desktop 界面已无响应")
            .buttons(MessageDialogButtons::Ok)
            .kind(MessageDialogKind::Error)
            .show(|_| {});
        return;
    }
    let _ = std::fs::write(stamp_path(log_dir), now_ms().to_string());
    log::error!("WebView 失活：自动重启应用以恢复");
    crate::restart_app(app);
}

/// 探活账本：发出数与回执数之差就是「已发出但没有回音」的探测数。
///
/// 按次数而不是按时间差判定：系统休眠时探测线程跟着睡，醒来只多发一次，
/// 欠账不会凭空涨上去。从没有过回音不算失活 —— 启动即坏的实例重启多半
/// 还是坏，交给崩溃标记的既有提示。
#[derive(Default)]
struct Probe {
    sent: AtomicU32,
    received: AtomicU32,
    last_ok_ms: AtomicU64,
}

impl Probe {
    fn answered(&self, now_ms: u64) {
        self.received.fetch_add(1, Ordering::Relaxed);
        self.last_ok_ms.store(now_ms, Ordering::Relaxed);
    }

    fn unanswered(&self) -> u32 {
        self.sent.load(Ordering::Relaxed) - self.received.load(Ordering::Relaxed)
    }

    fn is_dead(&self) -> bool {
        self.received.load(Ordering::Relaxed) > 0 && self.unanswered() >= UNANSWERED_TO_DEAD
    }

    fn seconds_since_ok(&self, now_ms: u64) -> u64 {
        now_ms.saturating_sub(self.last_ok_ms.load(Ordering::Relaxed)) / 1000
    }
}

fn stamp_path(log_dir: &Path) -> PathBuf {
    log_dir.join(STAMP_FILE)
}

/// 上次自动重启若发生在冷却期内，返回距今秒数；没有、已过期或读不懂都返回 None
/// （过期与读不懂的旧戳顺手删掉）。
fn recent_auto_restart(log_dir: &Path, now_ms: u64) -> Option<u64> {
    let path = stamp_path(log_dir);
    let at = std::fs::read_to_string(&path)
        .ok()?
        .trim()
        .parse::<u64>()
        .ok();
    // 饱和减法：时钟回拨后的「未来戳」同样算冷却中
    match at {
        Some(at) if now_ms.saturating_sub(at) < RESTART_COOLDOWN_MS => {
            Some(now_ms.saturating_sub(at) / 1000)
        }
        _ => {
            let _ = std::fs::remove_file(&path);
            None
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chromium_log_requires_explicit_env() {
        assert!(!chromium_log_requested(None));
        assert!(!chromium_log_requested(Some("")));
        assert!(!chromium_log_requested(Some("0")));
        assert!(chromium_log_requested(Some("1")));
    }

    #[test]
    fn inherited_log_args_from_old_version_are_stripped() {
        let own = Path::new(
            r"C:\Users\A B\AppData\Local\com.argustang.ompdesktop\logs\webview2\chromium.log",
        );
        // 2.17.1 注入并被自更新/重启继承的形态：剥离日志参数，保留用户参数
        let inherited = r#"--disable-gpu --enable-logging=file --log-file="C:\Users\A B\AppData\Local\com.argustang.ompdesktop\logs\webview2\chromium.log" --lang=zh-CN"#;
        assert_eq!(
            strip_inherited_log_args(inherited, Some(own)),
            "--disable-gpu --lang=zh-CN"
        );
        // 2.17.0 的裸开关形态
        assert_eq!(strip_inherited_log_args("--enable-logging", Some(own)), "");
        // 用户自己的日志参数（别的路径 / stderr）保留
        let user = r#"--enable-logging=stderr --log-file="C:\other\my.log""#;
        assert_eq!(strip_inherited_log_args(user, Some(own)), user);
        // 路径大小写与斜杠方向不影响识别
        let mixed = r#"--enable-logging=file --log-file="c:/users/a b/appdata/local/com.argustang.ompdesktop/logs/webview2/chromium.log""#;
        assert_eq!(strip_inherited_log_args(mixed, Some(own)), "");
    }

    #[test]
    fn chromium_log_args_write_to_file_not_stderr() {
        let args = chromium_log_args(Path::new(
            r"C:\Users\A B\AppData\Local\x\webview2\chromium.log",
        ));
        assert_eq!(
            args,
            r#"--enable-logging=file --log-file="C:\Users\A B\AppData\Local\x\webview2\chromium.log""#
        );
    }

    #[test]
    fn never_answered_probes_are_not_death() {
        let probe = Probe::default();
        for n in 0..10 {
            probe.sent.store(n + 1, Ordering::Relaxed);
        }
        assert_eq!(probe.unanswered(), 10);
        assert!(!probe.is_dead());
    }

    #[test]
    fn six_unanswered_probes_after_life_mark_dead() {
        let probe = Probe::default();
        // 健康期：发一个、回一个，欠账为零
        probe.sent.store(1, Ordering::Relaxed);
        probe.answered(2_000);
        assert_eq!(probe.unanswered(), 0);
        // 死后第 1 到 5 次探测没有回音：还差一次
        for sent in 2..=UNANSWERED_TO_DEAD {
            probe.sent.store(sent, Ordering::Relaxed);
            assert!(!probe.is_dead());
        }
        // 第 6 次
        probe.sent.store(UNANSWERED_TO_DEAD + 1, Ordering::Relaxed);
        assert!(probe.is_dead());
        assert_eq!(probe.seconds_since_ok(40_000), 38);
    }

    #[test]
    fn late_answers_clear_the_backlog() {
        let probe = Probe::default();
        probe.sent.store(1, Ordering::Relaxed);
        probe.answered(2_000);
        probe.sent.store(UNANSWERED_TO_DEAD + 1, Ordering::Relaxed);
        assert!(probe.is_dead());
        // 页面卡了一阵后把积压的回执一起补上：欠账平掉，不再判死
        for _ in 0..UNANSWERED_TO_DEAD {
            probe.answered(60_000);
        }
        assert_eq!(probe.unanswered(), 0);
        assert!(!probe.is_dead());
    }

    #[test]
    fn stamp_inside_cooldown_is_kept_and_others_are_cleared() {
        let dir = std::env::temp_dir().join(format!(
            "ompdesktop-webview-health-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let now = 1_000_000_000_000_u64;

        // 没有戳
        assert_eq!(recent_auto_restart(&dir, now), None);

        // 冷却期内：保留戳，供后续失活时判定「不再自动重启」
        std::fs::write(stamp_path(&dir), (now - RESTART_COOLDOWN_MS + 1).to_string()).unwrap();
        assert_eq!(recent_auto_restart(&dir, now), Some(599));
        assert!(stamp_path(&dir).exists());

        // 时钟回拨后的未来戳同样算冷却中
        std::fs::write(stamp_path(&dir), (now + 5_000).to_string()).unwrap();
        assert_eq!(recent_auto_restart(&dir, now), Some(0));

        // 过期与读不懂：清掉
        std::fs::write(stamp_path(&dir), (now - RESTART_COOLDOWN_MS).to_string()).unwrap();
        assert_eq!(recent_auto_restart(&dir, now), None);
        assert!(!stamp_path(&dir).exists());
        std::fs::write(stamp_path(&dir), "oops").unwrap();
        assert_eq!(recent_auto_restart(&dir, now), None);
        assert!(!stamp_path(&dir).exists());

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
