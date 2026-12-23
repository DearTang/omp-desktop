//! 悬浮球（float-ball）+ 悬停信息面板（float-panel）：两个独立置顶小窗，共用一个 SPA。
//!
//! 交互（对齐 zcode-assistant）：
//! - 悬浮球：拖拽移动；悬停 → 显示面板；单击 → 固定/取消固定面板；双击 → 打开主界面；
//! - 面板：悬停自身取消收起，鼠标离开后延迟收起；固定态忽略自动收起，点 ✕ 或再单击球才收起；
//! - 跨窗口协调走事件总线：`float://ball-enter` / `float://ball-leave`（球上鼠标进出，
//!   前端 emit）、`float://panel-pinned`（固定态变更，本模块 emit）。
//!
//! 窗口创建必须离开主线程（见 float_ball_set 注释）：同步命令/托盘回调在主线程上建窗会死锁。
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{Emitter, Manager};

use crate::lock_util::lock;

/// 面板固定态（进程内唯一；前端由 float://panel-pinned 同步）
static PANEL_PINNED: AtomicBool = AtomicBool::new(false);

/// 面板「查询或创建」互斥：检查与建窗之间隔着完整建窗（秒级窗口）。
///
/// 球上晃动会连发 mouseenter，每次都走 show_float_panel；没有这道锁时多个任务
/// 同时判定「面板不存在」并各自建窗——日志里同一毫秒打出 8 条「面板窗口已创建」
/// 即此故障（多实例共存后，hide_panel 只隐藏自己持有的那个句柄，其余实例
/// 既不在句柄里也没有前端 mouseleave 路径，表现为「关不掉的悬浮面板」）。
static PANEL_SHOW_LOCK: Mutex<()> = Mutex::new(());

/// 建窗通用参数（悬浮球/面板/桌宠共用）。
///
/// Windows 特例：tao 的 decorations(false) 只是用 NCCALCSIZE 抵消标题栏，
/// WS_CAPTION|WS_SYSMENU 样式位仍在，系统因此对窗口强制 SM_CXMINTRACK 最小宽
/// （150% 缩放下实测 202 物理像素 ≈ 134.7 逻辑像素），64px 的球会被撑出一圈
/// 挡鼠标又收不掉的透明边。建窗后把样式换成 WS_POPUP 再重设尺寸即可精确贴住
/// 内容；tao 后续 show/hide 按内部 flags 回写样式时带 SWP_NOSIZE，已设好的
/// 尺寸不会被重新钳制。
pub(crate) fn build_window(
    app: &tauri::AppHandle,
    label: &str,
    width: f64,
    height: f64,
) -> Result<tauri::WebviewWindow, String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(label)
        // 与主窗口同一串（含 HideCursorWhileTyping 开关），见 WEBVIEW_BROWSER_ARGS
        .additional_browser_args(crate::WEBVIEW_BROWSER_ARGS)
        .inner_size(width, height)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(false)
        // 先隐藏再收紧：不让被钳制的初始宽度闪一帧
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    compact_style(&window, width, height);
    // build_window 在非主线程调用（见模块注释）：SetWindowSubclass 要求窗口所属线程，
    // 直接调用必返回 0（GetLastError=0）——透明重登记子类化静默缺失。排到主线程再挂。
    let transparency_target = window.clone();
    if let Err(error) = window.run_on_main_thread(move || {
        watch_transparency(&transparency_target);
    }) {
        log::warn!("float: 调度透明子类化挂载失败：{error}");
    }
    Ok(window)
}

/// DPI 变化后重新收紧窗口：tao 收到 WM_DPICHANGED 会按新缩放重设窗口尺寸，
/// 而它按内部 flags 回写的样式里 WS_CAPTION 又回来了（带标题栏的窗口会被系统
/// 钳到 SM_CXMINTRACK 最小宽），所以要再压一次样式 + 尺寸。
pub(crate) fn watch_dpi(window: &tauri::WebviewWindow, width: f64, height: f64) {
    let handle = window.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::ScaleFactorChanged { .. }) {
            return;
        }
        // 让 tao 先按新缩放落完尺寸，再压回去
        let window = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            compact_style(&window, width, height);
        });
    });
}

/// 见 build_window 注释：WS_POPUP 化 + 按逻辑尺寸精确重设窗口
pub(crate) fn compact_style(window: &tauri::WebviewWindow, width: f64, height: f64) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, SWP_FRAMECHANGED,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_CAPTION, WS_MAXIMIZEBOX,
            WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU,
        };
        if let Ok(handle) = window.hwnd() {
            unsafe {
                // tauri 的 HWND（windows crate）与 windows-sys 的 HWND 同为 *mut c_void
                let hwnd: HWND = handle.0;
                // 取样式失败返回 0：真窗口的样式必含非零位，0 判失败安全。
                // 不判的话会把 WS_POPUP 之外的样式位（含 WS_VISIBLE）全剥掉，窗口损坏。
                let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
                if style == 0 {
                    // 读样式失败：跳过样式收紧，但下面的 set_size 仍要执行
                    // （尺寸收紧与样式收紧是两件事，各自有各的失败面）。
                    log::warn!("float: 读取窗口样式失败，跳过样式收紧");
                } else {
                    let popup_style = (style | WS_POPUP as isize)
                        & !(WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX) as isize;
                    SetWindowLongPtrW(hwnd, GWL_STYLE, popup_style);
                    // SetWindowPos 返回 FALSE = 帧重算被跳过：WS_CAPTION 残留会让
                    // set_size 仍被 SM_CXMINTRACK 钳制，整个收紧静默失效。
                    if SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_NOACTIVATE,
                    ) == 0
                    {
                        log::warn!("float: 窗口样式收紧未生效（SetWindowPos 失败）");
                    }
                }
            }
        }
    }
    let _ = window.set_size(tauri::LogicalSize::new(width, height));
    reapply_transparency(window);
}

/// 透明窗口的 DWM 登记在显示 / 显示配置变化 / DWM 合成变化后会丢失：
/// tao 只在建窗时对隐藏窗口调用一次 DwmEnableBlurBehindWindow，系统关闭
/// 「透明效果」或显示配置变化后窗口矩形会被当作不透明面涂黑（球圆外黑方块）。
/// 子类化监听这些时机，延迟到消息循环外重登记（与 tao 建窗时的空区域写法一致）。
#[cfg(windows)]
const WM_FLOAT_REAPPLY_DWM: u32 = windows_sys::Win32::UI::WindowsAndMessaging::WM_APP + 0x51;
#[cfg(windows)]
const FLOAT_TRANSPARENCY_SUBCLASS_ID: usize = 0x4642_414C; // "FBAL"

/// 让整个窗口透明（空区域 blur-behind）：与 tao 建窗时的登记同一写法。
///
/// # Safety
/// `hwnd` 必须是当前进程内仍存活的窗口句柄；窗口销毁后不得再调用。
#[cfg(windows)]
unsafe fn enable_dwm_transparency(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmEnableBlurBehindWindow, DWM_BB_BLURREGION, DWM_BB_ENABLE, DWM_BLURBEHIND,
    };
    use windows_sys::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject};
    let region = CreateRectRgn(0, 0, -1, -1);
    let blur = DWM_BLURBEHIND {
        dwFlags: DWM_BB_ENABLE | DWM_BB_BLURREGION,
        fEnable: 1,
        hRgnBlur: region,
        fTransitionOnMaximized: 0,
    };
    let _ = DwmEnableBlurBehindWindow(hwnd, &blur);
    if !region.is_null() {
        let _ = DeleteObject(region);
    }
}

#[cfg(windows)]
unsafe extern "system" fn float_transparency_subclass_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
    uid_subclass: usize,
    _ref_data: usize,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        PostMessageW, WM_DISPLAYCHANGE, WM_DWMCOMPOSITIONCHANGED, WM_NCDESTROY, WM_SHOWWINDOW,
    };
    match msg {
        WM_SHOWWINDOW | WM_DISPLAYCHANGE | WM_DWMCOMPOSITIONCHANGED => {
            // 不在 wndproc 内改 DWM 状态：投递到消息循环后再重登记
            PostMessageW(hwnd, WM_FLOAT_REAPPLY_DWM, 0, 0);
        }
        WM_FLOAT_REAPPLY_DWM => {
            enable_dwm_transparency(hwnd);
            return 0;
        }
        WM_NCDESTROY => {
            RemoveWindowSubclass(hwnd, Some(float_transparency_subclass_proc), uid_subclass);
        }
        _ => {}
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

/// 重登记一次透明（DPI 变化后 compact_style 调）
#[cfg(windows)]
fn reapply_transparency(window: &tauri::WebviewWindow) {
    if let Ok(handle) = window.hwnd() {
        let hwnd: windows_sys::Win32::Foundation::HWND = handle.0;
        // SAFETY: hwnd 来自存活窗口；enable_dwm_transparency 只调用 Win32 DWM/GDI。
        unsafe {
            enable_dwm_transparency(hwnd);
        }
    }
}

#[cfg(not(windows))]
fn reapply_transparency(_window: &tauri::WebviewWindow) {}

/// 给窗口挂透明重登记子类化（桌面宠物 / 悬浮球 / 面板 / 操作提示窗共用 build_window）
#[cfg(windows)]
fn watch_transparency(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::UI::Shell::SetWindowSubclass;
    let Ok(handle) = window.hwnd() else {
        log::warn!("float: 获取窗口句柄失败，跳过透明重登记挂载");
        return;
    };
    let hwnd: windows_sys::Win32::Foundation::HWND = handle.0;
    // SAFETY: hwnd 来自存活窗口；回调在 WM_NCDESTROY 自行摘除。
    unsafe {
        enable_dwm_transparency(hwnd);
        if SetWindowSubclass(
            hwnd,
            Some(float_transparency_subclass_proc),
            FLOAT_TRANSPARENCY_SUBCLASS_ID,
            0,
        ) == 0
        {
            let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            log::warn!("float: 透明窗口子类化挂载失败（GetLastError={code}）");
        }
    }
}

#[cfg(not(windows))]
fn watch_transparency(_window: &tauri::WebviewWindow) {}

/// 悬浮球窗口：默认贴在屏幕右缘、垂直居中（随缩放换算物理像素）
fn spawn_ball(app: tauri::AppHandle) -> Result<(), String> {
    let window = build_window(&app, "float-ball", 64.0, 64.0)?;
    watch_dpi(&window, 64.0, 64.0);
    if let Some(monitor) = window.current_monitor().ok().flatten() {
        let scale = monitor.scale_factor();
        let size = monitor.size();
        // 窗口 = 球的交互盒（64×64）。x 与旧版（100 宽窗口 -150）保持同一可见
        // 位置：旧 CSS 里球在 100 宽 stage 内偏移 18，新窗口球贴满 → 右移 18
        let x = size.width as f64 - 132.0 * scale;
        // 沿用旧版 112 高窗口的算式：可见球的屏幕位置不随收紧跳变
        let y = (size.height as f64 - 112.0 * scale) / 2.0;
        let _ = window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
    }
    // 球被拖动时面板跟着走：只重摆可见的面板，隐藏态不动它（显示时会重摆）
    let move_app = app.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::Moved(_)) {
            return;
        }
        if let Some(panel) = find_panel(&move_app) {
            if panel.is_visible().unwrap_or(false) {
                reposition_panel(&move_app, &panel);
            }
        }
    });
    crate::visibility::show(&app, "float-ball");
    log::info!("悬浮球窗口已创建");
    Ok(())
}

/// 面板贴球摆位：贴球左侧，贴住屏幕左缘时回落到球右侧。
/// 创建与每次显示都要走这里——球拖走后旧坐标就失效了。
/// 面板高度随配额档位自适应后可能很高：贴住屏幕底缘，不让面板伸出屏幕。
fn reposition_panel(app: &tauri::AppHandle, panel: &tauri::WebviewWindow) {
    let Some(ball) = app.get_webview_window("float-ball") else {
        return;
    };
    let Ok(scale) = ball.scale_factor() else {
        return;
    };
    if let (Ok(pos), Ok(size)) = (ball.outer_position(), ball.outer_size()) {
        let panel_w = 252.0 * scale;
        let x = if pos.x as f64 - panel_w - 8.0 > 0.0 {
            pos.x as f64 - panel_w - 8.0
        } else {
            pos.x as f64 + size.width as f64 / scale + 8.0
        };
        let mut y = (pos.y as f64 - 20.0 * scale).max(0.0);
        let panel_h = panel.outer_size().map(|s| s.height as f64).unwrap_or(0.0);
        if let Some(monitor) = ball.current_monitor().ok().flatten() {
            let max_y = monitor.size().height as f64 - panel_h - 8.0;
            if max_y >= 0.0 {
                y = y.min(max_y);
            }
        }
        let _ = panel.set_position(tauri::PhysicalPosition::new(x as i32, y as i32));
    }
}

/// 信息面板窗口：贴在悬浮球左侧（贴边时回落到球右侧）
fn spawn_panel(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    let window = build_window(app, "float-panel", 252.0, 210.0)?;
    reposition_panel(app, &window);
    log::info!("悬浮球面板窗口已创建");
    Ok(window)
}

/// 悬浮球开关（async：避免主线程建窗死锁）。
#[tauri::command]
pub async fn float_ball_set(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || float_ball_set_impl(app, visible))
        .await
        .map_err(|e| format!("悬浮球任务失败：{e}"))?
}

fn float_ball_set_impl(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    if let Some(_window) = app.get_webview_window("float-ball") {
        if visible {
            crate::visibility::show(&app, "float-ball");
            log::info!("悬浮球窗口已显示");
        } else {
            let _ = hide_panel(&app);
            crate::visibility::hide(&app, "float-ball");
        }
        return Ok(());
    }
    if !visible {
        return Ok(());
    }
    spawn_ball(app)
}

/// 托盘切换悬浮球（托盘回调在主线程：创建动作丢到异步运行时）
pub fn toggle_ball(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("float-ball") else {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = float_ball_set(app, true).await {
                log::warn!("悬浮球创建失败：{error}");
            }
        });
        return;
    };
    if window.is_visible().unwrap_or(false) {
        let _ = hide_panel(app);
        crate::visibility::hide(app, "float-ball");
    } else {
        crate::visibility::show(app, "float-ball");
    }
}

/// 显示信息面板（球悬停触发）：已存在时先按球当前位置重摆再显示
#[tauri::command]
pub async fn show_float_panel(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        // 全程持锁：判定「面板不存在」与建窗之间隔着秒级窗口，串行化才能保证单例。
        // 锁只在这里竞争一次，面板已存在时临界区内只有查询 + 重摆 + show。
        let _show_guard = lock(&PANEL_SHOW_LOCK);
        if let Some(panel) = find_panel(&app) {
            // 面板是 hide 而不是销毁：上次手动切过的供应商会留在前端 selectedId 里。
            // 从收起态重新打开时广播一次，让前端把浏览位置收回「默认供应商」。
            let was_hidden = !panel.is_visible().unwrap_or(false);
            reposition_panel(&app, &panel);
            panel.show().map_err(|e| e.to_string())?;
            if was_hidden {
                let _ = app.emit("float://panel-shown", ());
            }
            return Ok(());
        }
        // 新建的面板前端从 selectedId=null 起步，本身就是默认供应商，无需广播
        spawn_panel(&app)?.show().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("面板显示任务失败：{e}"))?
}

/// 查面板窗口；标签冲突（并发建窗撞车）时重查一次。
///
/// tauri 的 webview 表是带锁 HashMap，prepare_webview 撞上已存在的标签会返回
/// `WebviewLabelAlreadyExists`。此时窗口其实已由前一个任务建成，只是本任务的
/// 那次查询发生在它提交之前——直接报错会让面板显示不出来，重查即可拿到句柄。
fn find_panel(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("float-panel")
}

/// 收起面板（固定态下忽略：钉住就是要「鼠标离开也不收」）。
///
/// 固定态并非关不掉——`close_float_panel`（面板 ✕）与
/// `toggle_float_panel_pin`（再单击球）都会强制收；前端同样有两道 pinned
/// 闸门（scheduleHide / hideNow），单改这一侧是死代码。真正「关不掉」的成因
/// 是面板多实例（见 `PANEL_SHOW_LOCK`），不是这里的豁免。
#[tauri::command]
pub fn hide_float_panel(app: tauri::AppHandle) -> Result<(), String> {
    if PANEL_PINNED.load(Ordering::SeqCst) {
        return Ok(());
    }
    hide_panel(&app)
}

fn hide_panel(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(panel) = find_panel(app) {
        panel.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 切换面板固定态并广播（球单击 / 面板 ✕ 走这里）
#[tauri::command]
pub fn toggle_float_panel_pin(app: tauri::AppHandle) -> Result<bool, String> {
    let next = !PANEL_PINNED.load(Ordering::SeqCst);
    PANEL_PINNED.store(next, Ordering::SeqCst);
    // 固定态是用户可感知的状态（小点 + 面板不收），留痕便于排查「面板关不掉」
    log::info!("面板固定态切换：{next}");
    if !next {
        let _ = hide_panel(&app);
    }
    let _ = app.emit("float://panel-pinned", next);
    Ok(next)
}

/// 面板当前固定态（窗口初始化时拉取）
#[tauri::command]
pub fn float_panel_pinned() -> bool {
    PANEL_PINNED.load(Ordering::SeqCst)
}

/// 球上鼠标进入 → 通知面板「鼠标还在球上」（两窗跨域 hover 需经后端广播，
/// 前端 JS emit 不保证投递到其他 webview）。
///
/// 与 [`ball_leave`] 成对：面板据此判断「鼠标在球上」时**不收起自己**——
/// 鼠标从面板移回球的过程中，面板的 mouseleave 先到、球的 mouseenter 后到，
/// 没有这个信号面板会在鼠标还在球上时把自己收掉。
#[tauri::command]
pub fn ball_enter(app: tauri::AppHandle) -> Result<(), String> {
    app.emit("float://ball-enter", ())
        .map_err(|e| e.to_string())
}

/// 球上鼠标离开 → 通知面板延迟隐藏（两窗跨域 hover 需经后端广播，
/// 前端 JS emit 不保证投递到其他 webview）
#[tauri::command]
pub fn ball_leave(app: tauri::AppHandle) -> Result<(), String> {
    app.emit("float://ball-leave", ())
        .map_err(|e| e.to_string())
}

/* ---------- 拖动：全局输入监视（不依赖 webview 的按下事件） ----------
 * 实测（2026-11-28，测试版日志）：球窗能收到 mousemove（悬停弹面板正常），
 * 但收不到 mousedown —— 前端拖动判定永不触发，拖动命令调用日志为零。
 * 系统 modal 拖动（`startDragging` / `WM_NCLBUTTONDOWN+HTCAPTION`）在
 * `compact_style` 改成 WS_POPUP 的球窗上同样不产生位移（主窗口同一路径可拖）。
 *
 * 所以拖动改由 Rust 基于**系统输入状态**接管：轮询左键与光标，按下点落在
 * 球/桌宠窗口矩形内就开始跟手移动；webview 只保留悬停、单击、双击、右键。
 * 空闲时每 16ms 只读两个 Win32 状态，窗口不可见直接跳过，开销远低于透明
 * 窗口里跑 60fps 动画。
 */

const DRAG_WINDOW_LABELS: &[&str] = &["float-ball", "desktop-pet"];

#[cfg(windows)]
fn cursor_pos() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut point = POINT { x: 0, y: 0 };
    // SAFETY: 指针指向栈上已初始化的 POINT，Win32 只在返回非零时写入它。
    (unsafe { GetCursorPos(&mut point) } != 0).then_some((point.x, point.y))
}

#[cfg(windows)]
fn left_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    // SAFETY: GetAsyncKeyState 不接收指针，VK_LBUTTON 是编译期常量；最高位为 1 表示按下。
    unsafe { GetAsyncKeyState(VK_LBUTTON as i32) < 0 }
}

/// 系统光标是否落在窗口矩形内（物理像素，与 `outer_position` 同坐标系）。
#[cfg(windows)]
fn cursor_inside(window: &tauri::WebviewWindow) -> bool {
    let (Some((x, y)), Ok(pos), Ok(size)) =
        (cursor_pos(), window.outer_position(), window.outer_size())
    else {
        return false;
    };
    x >= pos.x && x < pos.x + size.width as i32 && y >= pos.y && y < pos.y + size.height as i32
}

/// 启动全局拖动监视（进程内只启动一次；在应用 setup 里调用）。
pub fn start_drag_watch(app: tauri::AppHandle) {
    #[cfg(windows)]
    {
        static STARTED: AtomicBool = AtomicBool::new(false);
        if STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(move || {
            use std::time::Duration;
            // (label, 窗口, 拖动起点窗口坐标, 拖动起点光标)
            let mut drag: Option<(&'static str, tauri::WebviewWindow, (i32, i32), (i32, i32))> =
                None;
            let mut was_down = false;
            loop {
                std::thread::sleep(Duration::from_millis(16));
                let down = left_button_down();
                if drag.is_none() && down && !was_down {
                    for label in DRAG_WINDOW_LABELS {
                        let Some(window) = app.get_webview_window(label) else {
                            continue;
                        };
                        if !window.is_visible().unwrap_or(false) || !cursor_inside(&window) {
                            continue;
                        }
                        let (Ok(pos), Some((cursor_x, cursor_y))) =
                            (window.outer_position(), cursor_pos())
                        else {
                            continue;
                        };
                        log::info!(
                            "{label} 拖动开始（全局输入监视，cursor=({cursor_x},{cursor_y})）"
                        );
                        drag = Some((label, window, (pos.x, pos.y), (cursor_x, cursor_y)));
                        break;
                    }
                }
                if let Some((label, window, origin, start)) = drag.as_ref() {
                    if let Some((x, y)) = cursor_pos() {
                        let _ = window.set_position(tauri::PhysicalPosition::new(
                            origin.0 + (x - start.0),
                            origin.1 + (y - start.1),
                        ));
                    }
                    if !down {
                        // 位移超过阈值才算拖动：让 webview 把紧随其后的 click 当作
                        // 「拖完松手」而不是单击（两端各自的单击语义不同）。
                        let moved = cursor_pos()
                            .map(|(x, y)| (x - start.0).abs() + (y - start.1).abs() > 3)
                            .unwrap_or(false);
                        if moved {
                            let _ = app.emit("window://dragged", *label);
                        }
                        log::info!("{label} 拖动结束（moved={moved}）");
                        // 拖动期间窗口是由外部程序移动的，Chromium 的鼠标离开追踪会失效：
                        // 用户把鼠标移开时 webview 不再派发 mouseleave，悬浮面板就一直挂着。
                        // 这里在拖动结束后分几次核对光标，一旦离开窗口就补发 leave。
                        if *label == "float-ball" {
                            let leave_app = app.clone();
                            let leave_window = window.clone();
                            std::thread::spawn(move || {
                                for _ in 0..4 {
                                    std::thread::sleep(Duration::from_millis(400));
                                    if !cursor_inside(&leave_window) {
                                        let _ = leave_app.emit("float://ball-leave", ());
                                        return;
                                    }
                                }
                            });
                        }
                        drag = None;
                    }
                }
                was_down = down;
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}

/// 最近一次广播的配额（悬浮球/面板挂载时立即出数，不必等下一轮轮询）
#[tauri::command]
pub fn last_quota() -> Option<serde_json::Value> {
    crate::tray::last_quota()
}

/// 面板 ✕：收起面板（若是固定态则同时取消固定）
#[tauri::command]
pub fn close_float_panel(app: tauri::AppHandle) -> Result<(), String> {
    if PANEL_PINNED.load(Ordering::SeqCst) {
        PANEL_PINNED.store(false, Ordering::SeqCst);
        let _ = app.emit("float://panel-pinned", false);
    }
    hide_panel(&app)
}

/// 面板按内容 resize 之后重摆位置（贴底时长高的面板要收回屏幕内）
#[tauri::command]
pub fn float_panel_reposition(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(panel) = find_panel(&app) {
        reposition_panel(&app, &panel);
    }
    Ok(())
}

/* ---------- 右键菜单：球窗口只有 64×64，HTML 浮层会被窗口边界裁掉 → 原生菜单 ----------
 * 与桌宠 pet_open_menu 同款机制：文案由前端按当前语言传入。
 * 动作不走前端回传：隐藏 / 固定 / 唤起主窗口都是窗口操作，Rust 侧直接执行；
 * 「切默认供应商」需要改主窗口的设置 store，走既有 quota://set-primary-requested 通道。 */

/// 菜单文案（前端传，按当前语言渲染）。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatMenuLabels {
    pub hide: String,
    pub pin: String,
    pub show_main: String,
    pub switch_provider: String,
}

/// 二级菜单里的一项：一个「有配额」的供应商。
///
/// 判据是快照的 `metrics` 非空——查询失败的家只有 error、没有任何档位，
/// 切过去球上也是空的，不该出现在切换列表里。
pub(crate) struct ProviderEntry {
    pub id: String,
    pub name: String,
    pub is_primary: bool,
}

/// 从最近一次广播载荷里挑出可切换的供应商（主供应商排最前，其余保持载荷顺序）。
pub(crate) fn providers_with_quota(payload: &serde_json::Value) -> Vec<ProviderEntry> {
    let primary = payload
        .get("primary")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let mut out: Vec<ProviderEntry> = Vec::new();
    let Some(snapshots) = payload.get("snapshots").and_then(|v| v.as_array()) else {
        return out;
    };
    for snapshot in snapshots {
        let id = snapshot
            .get("providerId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if id.is_empty() {
            continue;
        }
        // 没有档位 = 没配额可展示（查询失败的家也落在这里）
        let has_metrics = snapshot
            .get("metrics")
            .and_then(|v| v.as_array())
            .map(|items| !items.is_empty())
            .unwrap_or(false);
        if !has_metrics {
            continue;
        }
        out.push(ProviderEntry {
            is_primary: id == primary,
            name: crate::tray::provider_name(snapshot),
            id,
        });
    }
    // 主供应商排最前：与托盘 / 面板的「默认那家优先」同一顺序
    if let Some(index) = out.iter().position(|entry| entry.is_primary) {
        let entry = out.remove(index);
        out.insert(0, entry);
    }
    out
}

/// 在鼠标处弹出悬浮球右键菜单（隐藏 / 固定 / 显示主窗口 / 切换展示供应商）。
#[tauri::command]
pub fn float_open_menu(
    app: tauri::AppHandle,
    window: tauri::Window,
    labels: FloatMenuLabels,
) -> Result<(), String> {
    use tauri::menu::{
        CheckMenuItem, ContextMenu, IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem,
        Submenu,
    };

    // 菜单构建全程 tauri::Result，出口统一转 String：逐处 map_err 只会把代码摊开
    let build = || -> tauri::Result<()> {
        let mut kinds: Vec<MenuItemKind<tauri::Wry>> = Vec::new();
        kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
            &app,
            "float-menu-hide",
            labels.hide,
            true,
            None::<&str>,
        )?));
        kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
            &app,
            "float-menu-pin",
            labels.pin,
            true,
            None::<&str>,
        )?));
        kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
            &app,
            "float-menu-show-main",
            labels.show_main,
            true,
            None::<&str>,
        )?));

        // 一家有配额的都没有时不建这个分组：点开是空的子菜单比没有更糟
        let providers = crate::tray::last_quota()
            .map(|payload| providers_with_quota(&payload))
            .unwrap_or_default();
        if !providers.is_empty() {
            let mut children: Vec<MenuItemKind<tauri::Wry>> = Vec::new();
            for provider in &providers {
                children.push(MenuItemKind::Check(CheckMenuItem::with_id(
                    &app,
                    format!("float-menu-provider-{}", provider.id),
                    provider.name.clone(),
                    true,
                    provider.is_primary,
                    None::<&str>,
                )?));
            }
            let child_items: Vec<&dyn IsMenuItem<tauri::Wry>> = children
                .iter()
                .map(|kind| kind as &dyn IsMenuItem<tauri::Wry>)
                .collect();
            kinds.push(MenuItemKind::Predefined(PredefinedMenuItem::separator(
                &app,
            )?));
            kinds.push(MenuItemKind::Submenu(Submenu::with_items(
                &app,
                &labels.switch_provider,
                true,
                &child_items,
            )?));
        }

        let items: Vec<&dyn IsMenuItem<tauri::Wry>> = kinds
            .iter()
            .map(|kind| kind as &dyn IsMenuItem<tauri::Wry>)
            .collect();
        let menu = Menu::with_items(&app, &items)?;
        menu.popup(window)
    };

    build().map_err(|e| e.to_string())
}

/// 悬浮球菜单的选择结果（lib.rs 的 on_menu_event 剥掉 `float-menu-` 前缀后转进来）。
///
/// 动作全在 Rust 侧执行：球的「隐藏 / 固定 / 唤起主窗口」都是窗口操作，
/// 只有「切默认供应商」需要改主窗口的设置 store，走既有
/// `quota://set-primary-requested` 通道（与面板星标同一条链路）。
pub fn handle_menu_action(app: &tauri::AppHandle, action: &str) {
    match action {
        "hide" => {
            let _ = float_ball_set_impl(app.clone(), false);
            // 主窗口的设置开关跟着关：否则下次启动球又冒出来
            let _ = app.emit_to("main", "float://hidden", ());
        }
        "pin" => {
            let _ = toggle_float_panel_pin(app.clone());
        }
        "show-main" => crate::focus_main_window(app),
        rest => {
            if let Some(provider_id) = rest.strip_prefix("provider-") {
                if !provider_id.trim().is_empty() {
                    let _ = app.emit(
                        "quota://set-primary-requested",
                        serde_json::json!({ "providerId": provider_id }),
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::providers_with_quota;

    fn snapshot(id: &str, name: &str, metrics: usize) -> serde_json::Value {
        let items: Vec<serde_json::Value> = (0..metrics)
            .map(|index| serde_json::json!({ "key": format!("m{index}"), "usedPercent": 10.0 }))
            .collect();
        serde_json::json!({ "providerId": id, "providerName": name, "metrics": items })
    }

    #[test]
    fn lists_only_providers_with_metrics_primary_first() {
        let payload = serde_json::json!({
            "primary": "minimax",
            "snapshots": [
                snapshot("zhipu", "智谱", 2),
                // 查询失败：只有 error、没有档位 → 不进切换列表
                { "providerId": "broken", "providerName": "挂了的源", "metrics": [], "error": "401" },
                snapshot("minimax", "MiniMax", 1),
            ],
        });
        let entries = providers_with_quota(&payload);
        let ids: Vec<&str> = entries.iter().map(|entry| entry.id.as_str()).collect();
        // 主供应商排最前，其余保持载荷顺序
        assert_eq!(ids, vec!["minimax", "zhipu"]);
        assert!(entries[0].is_primary);
        assert!(!entries[1].is_primary);
        assert_eq!(entries[1].name, "智谱");
    }

    #[test]
    fn name_falls_back_to_provider_id() {
        let payload = serde_json::json!({
            "primary": "",
            "snapshots": [{ "providerId": "plain-id", "providerName": "", "metrics": [{}] }],
        });
        let entries = providers_with_quota(&payload);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "plain-id");
        assert!(!entries[0].is_primary);
    }

    #[test]
    fn empty_payload_yields_no_entries() {
        assert!(providers_with_quota(&serde_json::json!({})).is_empty());
        assert!(providers_with_quota(&serde_json::json!({ "snapshots": [] })).is_empty());
    }

    /// 面板单例契约：所有查询/收起路径必须走同一个 `find_panel`，
    /// 不能再出现直接查标签的旁路——多实例共存的直接后果就是句柄只管得到
    /// 一个，其余实例关不掉。
    ///
    /// 只扫 `#[cfg(test)]` 之前的实现段：`include_str!` 会把本测试自己的
    /// 注释文本也读进来，逐字匹配会把断言字面量算成「匹配到旁路」。
    /// 判定走「去掉 find_panel 函数体后不应再有裸查标签」，按行切分而不是
    /// 整串 replace——仓库文件是 CRLF，硬写 `\n` 的匹配串永远匹配不上
    /// （表现为「明明收敛了却仍然红」）。
    #[test]
    fn panel_lookup_has_no_bypass() {
        let source = include_str!("float.rs");
        let impl_body = source
            .split("#[cfg(test)]")
            .next()
            .expect("float.rs 应有实现段");
        // find_panel 函数体（从签名到右花括号）内允许那一次裸查，先整段摘掉
        let mut finder_removed = String::new();
        let mut skipping = false;
        for line in impl_body.lines() {
            if line.contains("fn find_panel(") {
                skipping = true;
            }
            if skipping {
                if line.contains('}') {
                    skipping = false;
                }
                continue;
            }
            finder_removed.push_str(line);
            finder_removed.push('\n');
        }
        assert!(
            !finder_removed.contains("get_webview_window(\"float-panel\")"),
            "面板句柄查询出现旁路：多实例时会漏掉实例，必须统一走 find_panel"
        );
        // 显示路径必须持锁：竞态下并发建窗即本次故障的根因
        assert!(
            impl_body.contains("lock(&PANEL_SHOW_LOCK)"),
            "show_float_panel 未持 PANEL_SHOW_LOCK：并发 mouseenter 会重复建窗"
        );
    }

    /// 固定态不是「关不掉」：两条显式收起路径都必须绕过固定态豁免。
    #[test]
    fn pinned_panel_still_has_explicit_close_paths() {
        let source = include_str!("float.rs");
        let close = source
            .split("pub fn close_float_panel")
            .nth(1)
            .expect("close_float_panel 应存在");
        assert!(
            close.contains("hide_panel(&app)"),
            "面板 ✕ 必须直接收起，不能因固定态提前返回"
        );
        let toggle = source
            .split("pub fn toggle_float_panel_pin")
            .nth(1)
            .expect("toggle_float_panel_pin 应存在");
        assert!(
            toggle.contains("if !next {") && toggle.contains("hide_panel(&app)"),
            "取消固定必须同时收起面板"
        );
    }
}
