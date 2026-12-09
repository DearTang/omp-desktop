//! 系统托盘：左键双击打开主窗口，右键弹配额菜单。
//!
//! 配额区按**供应商**分组，每组下列各档 metric（`每5小时 已用 37%`）。
//! 数据由主窗口轮询后经 `broadcast_quota` 广播 `quota://updated`，本模块只解析
//! 统一协议 `QuotaSnapshot`（`{ primary, snapshots: [...] }`），不关心任何供应商细节——
//! 加供应商只改查询器，托盘不用动。
//!
//! 「刷新配额」转发 `quota://refresh-requested`，由主窗口统一查询（单一数据源，与视图无关）。

use std::sync::Mutex;

use tauri::{
    menu::{IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    tray::{MouseButton, TrayIconBuilder},
    App, AppHandle, Emitter, Listener, Manager,
};

/// 最近一次配额广播 payload（悬浮球/面板初始化时也需要）
static LAST_QUOTA: Mutex<Option<serde_json::Value>> = Mutex::new(None);

/// 托盘菜单里最多展开的供应商数：再多菜单会长到要滚动，而托盘上没人愿意滚动
const MAX_TRAY_PROVIDERS: usize = 3;

/// tooltip 里最多列几档（Windows 托盘 tooltip 上限约 128 字符）。
/// 取 3 与悬浮面板一致：智谱这类供应商恰好三档（5小时 / 周 / 工具调用），
/// 只列两档会让用户以为「少了一档」；超出 120 字符时下面的截断兜底。
const MAX_TOOLTIP_METRICS: usize = 3;

/// 时间窗 → 托盘档位名。协议里的 key 是英文常量，菜单文案是中文，两者在这张表对齐。
fn window_label(window: &str) -> &'static str {
    match window {
        "fiveHour" => "每5小时",
        "week" => "每周",
        "month" => "每月",
        _ => "额度",
    }
}

/// 档位类型 → 排序权重（与前端 `utils/quota.ts` 的 KIND_ORDER 同口径）。
/// 元在积分前：金额是主账户状态，积分是附加额度池。
fn kind_order(kind: &str) -> u8 {
    match kind {
        "percent" => 0,
        "count" => 1,
        "amount" => 2,
        "credits" => 3,
        _ => 4,
    }
}

/// 是不是「绝对量档」：元与积分恒定讲剩余，不受「已用/剩余」口径影响
/// （与前端 `metricIsAbsolute` 同一判据，托盘文案必须与面板同源）。
fn is_absolute(kind: &str) -> bool {
    kind == "amount" || kind == "credits"
}

/// 时间窗排序权重：与前端 `utils/quota.ts` 的 WINDOW_ORDER 同口径，
/// 从小窗口到大窗口（5 小时 → 周 → 月），「额度」类垫底。
/// 托盘此前直接按协议数组顺序渲染，于是出现「月 → 5小时」这种倒序。
fn window_order(window: &str) -> u8 {
    match window {
        "fiveHour" => 0,
        "week" => 1,
        "month" => 2,
        _ => 3,
    }
}

/// 快照内档位按「时间窗 → 档位类型」排序（5 小时 → 周 → 月 → 元 → 积分）。
///
/// 两个理由：
/// 1. 托盘 tooltip 只取前 N 档，按协议顺序截断时「每5小时」会被排在后面的档位挤掉
///    （实测智谱快照里 TIME_LIMIT/月 排在 TOKENS_LIMIT 之前，tooltip 就成了「月 + 周」）；
/// 2. 用户在托盘上要的是从小到大的窗口顺序，与悬浮面板一致。
///
/// 二级键是 kind（与前端 `sortMetrics` 同口径）：同为 `none` 窗时元排积分前。
///
/// **只排序不过滤**：面板展示全部档位，托盘不该比面板少显示东西——
/// 取不到数值的档照旧渲染成「额度: —」，与面板口径一致。
fn sorted_metrics(snapshot: &serde_json::Value) -> Vec<serde_json::Value> {
    let mut metrics = metrics_of(snapshot);
    // 稳定排序：同一窗口内保持协议原序（前端 sortMetrics 同此行为）
    metrics.sort_by_key(|metric| {
        let window = window_order(metric.get("window").and_then(|v| v.as_str()).unwrap_or(""));
        let kind = kind_order(metric.get("kind").and_then(|v| v.as_str()).unwrap_or(""));
        (window, kind)
    });
    metrics
}

pub fn setup(app: &App) -> tauri::Result<()> {
    let menu = build_menu(app, &[], None, DisplayMode::Used)?;
    let _tray = TrayIconBuilder::with_id("main-tray")
        .icon(
            app.default_window_icon()
                .cloned()
                .expect("missing default window icon"),
        )
        .tooltip("OMP Desktop")
        .menu(&menu)
        // 菜单只归右键：左键单击弹菜单会把「点一下看窗口」的常规预期变成弹列表，
        // 且左键那一下也会顺带触发双击的前半段，观感是「菜单闪一下就消失」。
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show_main" => crate::focus_main_window(app),
            "toggle_ball" => crate::float::toggle_ball(app),
            "refresh_quota" => {
                let _ = app.emit("quota://refresh-requested", ());
            }
            "export_logs" => crate::log_export::spawn(app.clone()),
            "restart" => crate::restart_app(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // 左键双击打开主窗口。单击留给「取消最小化」之外的默认行为（无），
            // 不在单击时也打开窗口：左键单击弹菜单关掉后，用户多点一下会误开窗口。
            if let tauri::tray::TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                crate::focus_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    // 前端广播的配额更新 → 同步托盘菜单 / tooltip
    let handle = app.handle().clone();
    app.listen("quota://updated", move |event| {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            refresh_tray(&handle, &value);
        }
    });
    Ok(())
}

/// 记录最近配额并按其重建托盘（供 broadcast_quota 调用）
pub fn refresh_tray(app: &AppHandle, payload: &serde_json::Value) {
    if let Ok(mut guard) = LAST_QUOTA.lock() {
        *guard = Some(payload.clone());
    }
    let snapshots = snapshots_of(payload);
    let primary = payload.get("primary").and_then(|v| v.as_str());
    let mode = DisplayMode::from_payload(payload);
    if let Some(tray) = app.tray_by_id("main-tray") {
        // build_menu 失败（托盘被系统回收、菜单重建冲突）只降级为「托盘菜单不更新」，
        // 绝不能 panic：这里由 quota://updated 网络数据驱动，panic 会带走整个应用
        match build_menu(app, &snapshots, primary, mode) {
            Ok(menu) => {
                let _ = tray.set_menu(Some(menu));
            }
            Err(err) => log::warn!("更新托盘配额菜单失败：{err}"),
        }
        let _ = tray.set_tooltip(Some(tooltip_text(&snapshots, primary, mode)));
    }
}

/// 悬浮球窗口启动时取最近一次配额（避免等下一轮轮询）
pub fn last_quota() -> Option<serde_json::Value> {
    LAST_QUOTA.lock().ok().and_then(|guard| guard.clone())
}

fn snapshots_of(payload: &serde_json::Value) -> Vec<serde_json::Value> {
    payload
        .get("snapshots")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

fn metrics_of(snapshot: &serde_json::Value) -> Vec<serde_json::Value> {
    snapshot
        .get("metrics")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

/// 补充指标数组。**旧版本广播载荷没有这个字段**：`unwrap_or_default` 给空数组，
/// 老桌面端配新后端（或反过来）时不会 panic，只是少一档参考数据。
fn supplements_of(snapshot: &serde_json::Value) -> Vec<serde_json::Value> {
    snapshot
        .get("supplements")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

/// 供应商显示名：优先快照自带的名字，其次 providerId。
/// 托盘子菜单与悬浮球右键菜单共用：两处各写一份必然漂移（一边叫「智谱」一边叫 id）。
pub(crate) fn provider_name(snapshot: &serde_json::Value) -> String {
    snapshot
        .get("providerName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| snapshot.get("providerId").and_then(|v| v.as_str()))
        .unwrap_or("供应商")
        .to_string()
}

/// 一档的已用百分比（0-100）。协议里 usedPercent 已是唯一真源，这里只做旧数据兜底。
fn metric_percent(metric: &serde_json::Value) -> Option<f64> {
    if let Some(value) = metric.get("usedPercent").and_then(|v| v.as_f64()) {
        return Some(value);
    }
    let used = metric.get("used").and_then(|v| v.as_f64())?;
    let total = metric.get("total").and_then(|v| v.as_f64())?;
    (total > 0.0).then_some((used / total * 100.0).clamp(0.0, 100.0))
}

/// 展示口径：讲已用量还是剩余量（前端设置项 `quotaDisplayMode` 随广播载荷下发）。
/// 未知值按 `Used` 兜底——旧版本载荷没有这个字段。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum DisplayMode {
    Used,
    Remaining,
}

impl DisplayMode {
    fn from_payload(payload: &serde_json::Value) -> Self {
        match payload.get("displayMode").and_then(|v| v.as_str()) {
            Some("remaining") => Self::Remaining,
            _ => Self::Used,
        }
    }
}

/// 一档的显示名：优先协议自带的 `label`，其次按时间窗推导。
///
/// 必须优先 label：智谱的月度工具调用档 `window` 是 `month` 但 `label` 是「工具调用」，
/// 只认 window 会把它写成「每月已用 1%」——托盘上看起来像月度配额，实际是 MCP 调用次数，
/// 两者根本不是一回事（用户实测指出过这一点）。
///
/// label 为空时按 kind 优先推导：`credits` 叫「积分」而不是「额度」
/// （与前端 `metricLabel` 同口径）。
fn metric_label(metric: &serde_json::Value) -> String {
    let label = metric
        .get("label")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match label {
        Some(label) => label.to_string(),
        None => {
            let kind = metric.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "credits" {
                "积分".to_string()
            } else {
                window_label(metric.get("window").and_then(|v| v.as_str()).unwrap_or(""))
                    .to_string()
            }
        }
    }
}

fn line_text(metric: &serde_json::Value, mode: DisplayMode) -> String {
    let label = metric_label(metric);
    let kind = metric.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    // 元 / 积分：恒定剩余口径，不受 mode 影响（与前端 `metricValueText` 同一规则）。
    // 余额是账户状态量，「已用 16 元」读不出还能调多少模型。
    if is_absolute(kind) {
        // 显式 label 的绝对量档（已用积分 / 可用积分）：标签已说明口径，
        // 值只给数字，不叠「剩余」前缀
        let own_label = metric
            .get("label")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .is_some();
        if own_label {
            if let Some(value) = metric.get("remaining").and_then(|v| v.as_f64()) {
                let unit = metric.get("unit").and_then(|v| v.as_str()).unwrap_or("");
                let quantity = if value.fract() == 0.0 {
                    format!("{value:.0}")
                } else {
                    format!("{value:.2}")
                };
                return if unit.is_empty() {
                    format!("{label}: {quantity}")
                } else {
                    format!("{label}: {quantity} {unit}")
                };
            }
        }
        if let Some(remaining) = metric.get("remaining").and_then(|v| v.as_f64()) {
            let unit = metric
                .get("unit")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            return if unit.is_empty() {
                format!("{label}剩余: {remaining:.2}")
            } else {
                format!("{label}剩余: {remaining:.2} {unit}")
            };
        }
        // 剩余量缺失时退化到占比（供应商只给 used/total 的形态）
        if let Some(percent) = metric_percent(metric) {
            return format!("{label}剩余: {:.0}%", 100.0 - percent);
        }
    }
    if let Some(percent) = metric_percent(metric) {
        return match mode {
            // 剩余量口径下环与数字都反过来讲（越满 = 剩得越多）
            DisplayMode::Remaining => format!("{label}剩余: {:.0}%", 100.0 - percent),
            DisplayMode::Used => format!("{label}已用: {percent:.0}%"),
        };
    }
    // 没有比值（余额 / 纯积分类）：显示剩余量 + 单位，而不是「—」
    if let Some(remaining) = metric.get("remaining").and_then(|v| v.as_f64()) {
        let unit = metric
            .get("unit")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        return if unit.is_empty() {
            format!("{label}剩余: {remaining:.2}")
        } else {
            format!("{label}剩余: {remaining:.2} {unit}")
        };
    }
    format!("{label}: —")
}

fn build_menu<M: Manager<R>, R: tauri::Runtime>(
    app: &M,
    snapshots: &[serde_json::Value],
    primary: Option<&str>,
    mode: DisplayMode,
) -> tauri::Result<Menu<R>> {
    let mut kinds: Vec<MenuItemKind<R>> = Vec::new();
    let mut has_quota_section = false;
    for snapshot in visible_snapshots(snapshots, primary) {
        // 建不出子菜单的（无可显示档位）直接跳过：托盘上不该出现一个点开是空的分组
        if let Some(submenu) = submenu_for(app, snapshot, mode)? {
            kinds.push(MenuItemKind::Submenu(submenu));
            has_quota_section = true;
        }
    }
    if has_quota_section {
        kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
            app,
            "refresh_quota",
            "刷新配额",
            true,
            None::<&str>,
        )?));
        kinds.push(MenuItemKind::Predefined(PredefinedMenuItem::separator(
            app,
        )?));
    }

    kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "show_main",
        "显示主窗口",
        true,
        None::<&str>,
    )?));
    kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "toggle_ball",
        "显示/隐藏悬浮球",
        true,
        None::<&str>,
    )?));
    if !has_quota_section {
        // 没有任何可用配额源时也保留手动刷新入口（用户可能正在配置中）
        kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
            app,
            "refresh_quota",
            "刷新配额",
            true,
            None::<&str>,
        )?));
    }
    kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "export_logs",
        "导出日志",
        true,
        None::<&str>,
    )?));
    kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "restart",
        "重启",
        true,
        None::<&str>,
    )?));
    kinds.push(MenuItemKind::MenuItem(MenuItem::with_id(
        app,
        "quit",
        "退出",
        true,
        None::<&str>,
    )?));

    let items: Vec<&dyn IsMenuItem<R>> = kinds
        .iter()
        .map(|kind| kind as &dyn IsMenuItem<R>)
        .collect();
    Menu::with_items(app, &items)
}

fn provider_id_of(snapshot: &serde_json::Value) -> &str {
    snapshot
        .get("providerId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
}

/// 主供应商排最前，其余保持快照顺序；超出上限的截断。
fn visible_snapshots<'a>(
    snapshots: &'a [serde_json::Value],
    primary: Option<&str>,
) -> Vec<&'a serde_json::Value> {
    let mut out: Vec<&'a serde_json::Value> = Vec::new();
    if let Some(id) = primary {
        if let Some(found) = snapshots
            .iter()
            .find(|snapshot| provider_id_of(snapshot) == id)
        {
            out.push(found);
        }
    }
    for snapshot in snapshots {
        if out.len() >= MAX_TRAY_PROVIDERS {
            break;
        }
        if !out
            .iter()
            .any(|item| provider_id_of(item) == provider_id_of(snapshot))
        {
            out.push(snapshot);
        }
    }
    out
}

/// 供应商分组子菜单；该快照没有可显示档位时返回 None（不建空菜单）——
///
/// **例外是查询失败的快照**：它带着空 metrics + `error`，若照样返回 None，
/// 托盘里这家就彻底消失，用户既看不到数字也看不到原因（与面板曾经的症状同源）。
/// 改为建一个只含失败原因的菜单项，「配了但没数据」这件事在托盘上也说得清。
fn submenu_for<M: Manager<R>, R: tauri::Runtime>(
    app: &M,
    snapshot: &serde_json::Value,
    mode: DisplayMode,
) -> tauri::Result<Option<Submenu<R>>> {
    let metrics = sorted_metrics(snapshot);
    let supplements = supplements_of(snapshot);
    let error = snapshot
        .get("error")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if metrics.is_empty() && supplements.is_empty() && error.is_empty() {
        return Ok(None);
    }
    let mut title = provider_name(snapshot);
    if let Some(plan) = snapshot
        .get("planName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        title = format!("{title} · {plan}");
    }
    let mut children: Vec<MenuItemKind<R>> = Vec::new();
    for (index, metric) in metrics.iter().enumerate() {
        // 子菜单项 id 只需在本菜单内唯一；用档位 key，缺 key 时退回下标
        let key = metric.get("key").and_then(|v| v.as_str()).unwrap_or("");
        let id = if key.is_empty() {
            format!("_q{index}")
        } else {
            format!("_q_{key}")
        };
        children.push(MenuItemKind::MenuItem(MenuItem::with_id(
            app,
            id,
            line_text(metric, mode),
            false,
            None::<&str>,
        )?));
    }
    // 补充指标跟在主配额之后：它们是参考档（工具调用次数、中转站周用量），
    // 不占 tooltip 预算、不上悬浮球、不触发自动切换。
    // 前缀「其他 · 」让用户一眼看出这不是主配额档。
    for (index, metric) in supplements.iter().enumerate() {
        let text = line_text(metric, mode);
        let key = metric.get("key").and_then(|v| v.as_str()).unwrap_or("");
        let id = if key.is_empty() {
            format!("_s{index}")
        } else {
            format!("_s_{key}")
        };
        children.push(MenuItemKind::MenuItem(MenuItem::with_id(
            app,
            id,
            format!("其他 · {text}"),
            false,
            None::<&str>,
        )?));
    }
    if !error.is_empty() {
        // 不可点击：这不是操作项，是状态说明
        children.push(MenuItemKind::MenuItem(MenuItem::with_id(
            app,
            "_q_error",
            format!("查询失败：{error}"),
            false,
            None::<&str>,
        )?));
    }
    let items: Vec<&dyn IsMenuItem<R>> = children
        .iter()
        .map(|kind| kind as &dyn IsMenuItem<R>)
        .collect();
    Submenu::with_items(app, &title, true, &items).map(Some)
}

/// Windows 托盘 tooltip 的字符上限（实测约 128；留一点余量）
const TOOLTIP_MAX_CHARS: usize = 120;

/// tooltip：主供应商的档位（按时间窗从小到大，5小时 → 周 → 月）。
///
/// Windows 托盘 tooltip 上限约 128 字符，全量快照塞不下，所以要按预算装配：
/// **档位数值行优先占位**（「每5小时已用 1%」是用户真正要看的），
/// 「重置」行只在剩余预算够时才补——否则第三档会被整体截掉，
/// 又变成用户抱怨过的「少一档」。最后仍留一道硬截断兜底。
fn tooltip_text(
    snapshots: &[serde_json::Value],
    primary: Option<&str>,
    mode: DisplayMode,
) -> String {
    let target = snapshots
        .iter()
        .find(|snapshot| {
            primary
                .map(|id| {
                    snapshot
                        .get("providerId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        == id
                })
                .unwrap_or(false)
        })
        .or_else(|| snapshots.first());
    let mut lines: Vec<String> = vec!["OMP Desktop".to_string()];
    let Some(snapshot) = target else {
        return lines.join("\n");
    };
    lines.push(provider_name(snapshot));
    if let Some(plan) = snapshot
        .get("planName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        lines.push(plan.to_string());
    }

    let metrics: Vec<serde_json::Value> = sorted_metrics(snapshot)
        .into_iter()
        .take(MAX_TOOLTIP_METRICS)
        .collect();
    // 每档的数值行与（可选的）时间行分开准备：先保证数值行全部进得去。
    // credits 档的时间戳是额度**到期**时刻（上游只给 expire_at），不是重置时刻。
    let value_lines: Vec<String> = metrics
        .iter()
        .map(|metric| line_text(metric, mode))
        .collect();
    let reset_lines: Vec<Option<String>> = metrics
        .iter()
        .map(|metric| {
            let resets_at = metric
                .get("resetsAt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let label = if metric.get("kind").and_then(|v| v.as_str()) == Some("credits") {
                "到期"
            } else {
                "重置"
            };
            (!resets_at.is_empty()).then(|| format!("{label}: {}", fmt_reset(Some(resets_at))))
        })
        .collect();

    let mut used: usize = lines.iter().map(|line| line.chars().count() + 1).sum();
    // 查询失败：主供应商一行「查询失败：原因」。放最后——数值行的位置不能被它挤掉，
    // 而这家根本没有数值行，所以它就是唯一该占预算的一行。
    let error = snapshot
        .get("error")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    for (index, value) in value_lines.iter().enumerate() {
        used += value.chars().count() + 1;
        lines.push(value.clone());
        // 重置行按剩余预算决定：不为了它把后面的档位挤出去
        if let Some(Some(reset)) = reset_lines.get(index) {
            if used + reset.chars().count() + 1 <= TOOLTIP_MAX_CHARS {
                used += reset.chars().count() + 1;
                lines.push(reset.clone());
            }
        }
    }
    if let Some(error) = error {
        lines.push(format!("查询失败: {error}"));
    }

    let tip = lines.join("\n");
    if tip.chars().count() > TOOLTIP_MAX_CHARS {
        let mut trimmed: String = tip.chars().take(TOOLTIP_MAX_CHARS).collect();
        trimmed.push('…');
        trimmed
    } else {
        tip
    }
}

/// nextReset(ISO) → 本地时间：今天 HH:mm，跨天 MM-dd HH:mm
fn fmt_reset(iso: Option<&str>) -> String {
    let Some(iso) = iso else {
        return "—".to_string();
    };
    let Ok(dt) = chrono::DateTime::parse_from_rfc3339(iso) else {
        return "—".to_string();
    };
    let local = dt.with_timezone(&chrono::Local);
    if local.date_naive() == chrono::Local::now().date_naive() {
        local.format("%H:%M").to_string()
    } else {
        local.format("%m-%d %H:%M").to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn snapshot(id: &str, metrics: serde_json::Value) -> serde_json::Value {
        json!({ "providerId": id, "providerName": id, "metrics": metrics })
    }

    #[test]
    fn percent_line_uses_protocol_used_percent() {
        let metric = json!({ "window": "fiveHour", "usedPercent": 37.4, "unit": "%" });
        assert_eq!(line_text(&metric, DisplayMode::Used), "每5小时已用: 37%");
    }

    #[test]
    fn percent_line_falls_back_to_used_over_total() {
        let metric = json!({ "window": "week", "used": 88.0, "total": 100.0 });
        assert_eq!(line_text(&metric, DisplayMode::Used), "每周已用: 88%");
        let metric = json!({ "window": "week", "used": 5.0, "total": 0.0 });
        assert_eq!(
            line_text(&metric, DisplayMode::Used),
            "每周: —",
            "total=0 不做除法"
        );
    }

    /// 剩余量口径：占比档换算成剩余百分比；绝对量类本来就讲剩余，两种口径下文案相同。
    #[test]
    fn remaining_mode_inverts_percent_and_keeps_absolute_lines() {
        let metric = json!({ "window": "fiveHour", "usedPercent": 37.4, "unit": "%" });
        assert_eq!(
            line_text(&metric, DisplayMode::Remaining),
            "每5小时剩余: 63%"
        );

        // 打满时剩余 0%，未用时剩余 100%——两端都不能出现负值或超出
        let full = json!({ "window": "week", "usedPercent": 100.0, "unit": "%" });
        assert_eq!(line_text(&full, DisplayMode::Remaining), "每周剩余: 0%");
        let empty = json!({ "window": "week", "usedPercent": 0.0, "unit": "%" });
        assert_eq!(line_text(&empty, DisplayMode::Remaining), "每周剩余: 100%");

        let money = json!({ "window": "none", "remaining": 12.5, "unit": "USD" });
        assert_eq!(
            line_text(&money, DisplayMode::Remaining),
            "额度剩余: 12.50 USD"
        );
        assert_eq!(line_text(&money, DisplayMode::Used), "额度剩余: 12.50 USD");
    }

    /// 载荷里的 displayMode 决定托盘口径；缺字段 / 未知值按「已用」兜底（旧版本载荷）。
    #[test]
    fn display_mode_reads_payload_with_used_fallback() {
        assert_eq!(
            DisplayMode::from_payload(&json!({ "displayMode": "remaining" })),
            DisplayMode::Remaining
        );
        assert_eq!(
            DisplayMode::from_payload(&json!({ "displayMode": "used" })),
            DisplayMode::Used
        );
        assert_eq!(DisplayMode::from_payload(&json!({})), DisplayMode::Used);
        assert_eq!(
            DisplayMode::from_payload(&json!({ "displayMode": "nonsense" })),
            DisplayMode::Used
        );
    }

    #[test]
    fn absolute_metric_shows_remaining_with_unit() {
        let metric = json!({ "window": "none", "remaining": 12.5, "unit": "USD" });
        assert_eq!(line_text(&metric, DisplayMode::Used), "额度剩余: 12.50 USD");
        let metric = json!({ "window": "none", "remaining": 3.0, "unit": "" });
        assert_eq!(line_text(&metric, DisplayMode::Used), "额度剩余: 3.00");
    }

    /// 脚本显式 label 的绝对量档（已用积分 / 可用积分）：标签已说明口径，
    /// 值只给数字，不再叠「剩余」前缀；整数不带小数尾巴。
    #[test]
    fn labeled_absolute_metric_prints_bare_quantity() {
        let used = json!({
            "key": "creditsUsed", "kind": "amount", "window": "month",
            "label": "已用积分", "unit": "Credit", "remaining": 1155781433.0
        });
        assert_eq!(
            line_text(&used, DisplayMode::Used),
            "已用积分: 1155781433 Credit"
        );
        let avail = json!({
            "key": "creditsAvail", "kind": "amount", "window": "month",
            "label": "可用积分", "unit": "Credit", "remaining": 6844218567.0
        });
        assert_eq!(
            line_text(&avail, DisplayMode::Remaining),
            "可用积分: 6844218567 Credit"
        );
        // 无 label 的余额档仍带「剩余」前缀
        let balance =
            json!({ "kind": "amount", "window": "none", "unit": "CNY", "remaining": 16.0 });
        assert_eq!(
            line_text(&balance, DisplayMode::Used),
            "额度剩余: 16.00 CNY"
        );
    }

    /// 协议自带的 label 优先于时间窗推导：智谱的月度工具调用档 window=month
    /// 但 label=「工具调用」，只认 window 会把它写成「每月」——看起来像月度配额，
    /// 实际是 MCP 调用次数（用户实测指出过）。
    #[test]
    fn metric_label_prefers_protocol_label_over_window() {
        let tool_calls = json!({ "window": "month", "label": "工具调用", "usedPercent": 1.0 });
        assert_eq!(
            line_text(&tool_calls, DisplayMode::Used),
            "工具调用已用: 1%"
        );
        // label 缺失 / 全空白时回落时间窗名
        let blank = json!({ "window": "month", "label": "   ", "usedPercent": 1.0 });
        assert_eq!(line_text(&blank, DisplayMode::Used), "每月已用: 1%");
        let missing = json!({ "window": "week", "usedPercent": 48.0 });
        assert_eq!(line_text(&missing, DisplayMode::Used), "每周已用: 48%");
    }

    /// 档位按时间窗从小到大（5 小时 → 周 → 月 → 其他）排序；无数值的档**保留**
    /// （面板会显示成「—」，托盘不该比面板少一档）。
    #[test]
    fn metrics_sort_by_window_size_without_dropping_valueless() {
        let snapshot = json!({
            "providerId": "zhipu-coding-plan",
            "metrics": [
                { "window": "month", "label": "工具调用", "usedPercent": 1.0 },
                { "window": "week", "usedPercent": 48.0 },
                { "window": "fiveHour", "usedPercent": 1.0 },
                { "window": "week", "usedPercent": null },
            ],
        });
        let labels: Vec<String> = sorted_metrics(&snapshot)
            .iter()
            .map(|metric| metric_label(metric))
            .collect();
        // 三档顺序正确；取不到数值的那条也保留（渲染成「—」）
        assert_eq!(labels, vec!["每5小时", "每周", "每周", "工具调用"]);
    }

    /// tooltip 必须能容下智谱的三档，且「每5小时」排第一——
    /// 此前只列两档 + 按协议顺序截断，tooltip 成了「月 + 周」，5 小时窗被挤掉。
    #[test]
    fn tooltip_lists_three_windows_in_ascending_order() {
        let snapshots = vec![json!({
            "providerId": "zhipu-coding-plan",
            "providerName": "zhipu-coding-plan",
            "planName": "pro",
            "metrics": [
                { "window": "month", "label": "工具调用", "usedPercent": 1.0, "resetsAt": "2026-10-31T01:06:00Z" },
                { "window": "week", "usedPercent": 48.0, "resetsAt": "2026-10-17T05:04:00Z" },
                { "window": "fiveHour", "usedPercent": 1.0, "resetsAt": "2026-10-12T06:51:00Z" },
            ],
        })];
        let tip = tooltip_text(&snapshots, Some("zhipu-coding-plan"), DisplayMode::Used);
        let five = tip
            .find("每5小时已用: 1%")
            .expect("5 小时档必须在 tooltip 里");
        let week = tip.find("每周已用: 48%").expect("周档必须在 tooltip 里");
        let month = tip
            .find("工具调用已用: 1%")
            .expect("工具调用档必须在 tooltip 里");
        assert!(
            five < week && week < month,
            "顺序应为 5小时 → 周 → 工具调用：{tip}"
        );
        assert!(
            tip.chars().count() <= TOOLTIP_MAX_CHARS + 1,
            "长度应受控：{tip}"
        );
    }

    /// 预算装配：三档 + 三行重置放不下时，**先牺牲重置行而不是档位**。
    /// 否则第三档会被硬截断切掉，又回到「少一档」的老问题。
    #[test]
    fn tooltip_keeps_all_metrics_before_reset_lines() {
        let snapshots = vec![json!({
            "providerId": "p",
            "providerName": "供应商名称比较长的情况",
            "planName": "Coding Plan Pro Max",
            "metrics": [
                { "window": "fiveHour", "usedPercent": 12.0, "resetsAt": "2026-10-12T06:51:00Z" },
                { "window": "week", "usedPercent": 48.0, "resetsAt": "2026-10-17T05:04:00Z" },
                { "window": "month", "label": "工具调用", "usedPercent": 1.0, "resetsAt": "2026-10-31T01:06:00Z" },
            ],
        })];
        let tip = tooltip_text(&snapshots, Some("p"), DisplayMode::Used);
        // 三档数值行一个都不能少
        for expected in ["每5小时已用: 12%", "每周已用: 48%", "工具调用已用: 1%"] {
            assert!(tip.contains(expected), "缺 {expected}：{tip}");
        }
        // 预算不足时重置行被放弃（被放弃的是「重置」而不是档位）
        assert!(
            !tip.contains('…'),
            "不该走到硬截断（说明装配预算算错了）：{tip}"
        );
    }

    #[test]
    fn primary_provider_comes_first_and_list_is_capped() {
        let snapshots: Vec<serde_json::Value> = (0..5)
            .map(|i| snapshot(&format!("p{i}"), json!([])))
            .collect();
        let visible = visible_snapshots(&snapshots, Some("p3"));
        assert_eq!(visible[0].get("providerId").unwrap(), "p3");
        assert_eq!(visible.len(), MAX_TRAY_PROVIDERS);
        let visible = visible_snapshots(&snapshots, Some("missing"));
        assert_eq!(
            visible[0].get("providerId").unwrap(),
            "p0",
            "主供应商无快照时回退快照顺序"
        );
    }

    #[test]
    fn tooltip_prefers_primary_provider() {
        let snapshots = vec![
            snapshot("a", json!([{ "window": "fiveHour", "usedPercent": 10.0 }])),
            snapshot(
                "b",
                json!([
                    { "window": "week", "usedPercent": 91.0 },
                    { "window": "month", "usedPercent": 20.0, "resetsAt": "2026-01-02T03:04:05Z" }
                ]),
            ),
        ];
        let tip = tooltip_text(&snapshots, Some("b"), DisplayMode::Used);
        assert!(tip.contains("每周已用: 91%"), "{tip}");
        assert!(!tip.contains("每5小时"), "非主供应商不进 tooltip：{tip}");
    }

    #[test]
    fn tooltip_survives_empty_payload() {
        assert_eq!(tooltip_text(&[], None, DisplayMode::Used), "OMP Desktop");
    }

    /// 查询失败的源（metrics 空 + error）必须在 tooltip 里说明原因。
    /// 以前失败源被 `quota_refresh_all` 整个丢弃，托盘与面板都看不到这家，
    /// 用户视角是「配了没反应、刷新也没用」。
    #[test]
    fn tooltip_reports_failure_reason_for_primary() {
        let failed = json!({
            "providerId": "minimax",
            "providerName": "minimax",
            "metrics": [],
            "error": "尚未获取 MiniMax 登录信息，请先登录 MiniMax 账号",
        });
        let tip = tooltip_text(&[failed], Some("minimax"), DisplayMode::Used);
        assert!(tip.contains("minimax"), "供应商名仍要在：{tip}");
        assert!(
            tip.contains("查询失败: 尚未获取 MiniMax 登录信息"),
            "失败原因必须在 tooltip 里：{tip}"
        );
    }

    /// 有数值又有失败原因时（部分档位查询成功），两者都要在 tooltip 里。
    #[test]
    fn tooltip_keeps_metrics_alongside_failure_reason() {
        let mixed = json!({
            "providerId": "p",
            "providerName": "p",
            "metrics": [{ "window": "week", "usedPercent": 30.0 }],
            "error": "部分档位缺失",
        });
        let tip = tooltip_text(&[mixed], Some("p"), DisplayMode::Used);
        assert!(
            tip.contains("每周已用: 30%"),
            "数值行不能被错误提示挤掉：{tip}"
        );
        assert!(tip.contains("查询失败: 部分档位缺失"), "{tip}");
    }

    /// 元 / 积分恒定讲剩余，**两种口径下同一句**：余额是账户状态量，
    /// 「已用 16 元」读不出还能调多少模型（与前端 `metricValueText` 同规则）。
    #[test]
    fn absolute_metrics_ignore_display_mode_and_always_show_remaining() {
        let money = json!({ "window": "none", "kind": "amount", "remaining": 16.0, "unit": "CNY" });
        assert_eq!(line_text(&money, DisplayMode::Used), "额度剩余: 16.00 CNY");
        assert_eq!(
            line_text(&money, DisplayMode::Remaining),
            "额度剩余: 16.00 CNY"
        );

        let credits =
            json!({ "window": "none", "kind": "credits", "remaining": 750.0, "unit": "积分" });
        // credits 档位名叫「积分」而不是「额度」
        assert_eq!(
            line_text(&credits, DisplayMode::Used),
            "积分剩余: 750.00 积分"
        );
        assert_eq!(
            line_text(&credits, DisplayMode::Remaining),
            "积分剩余: 750.00 积分"
        );
    }

    /// 绝对量档缺 remaining（供应商只给 used/total）时退化到剩余百分比。
    #[test]
    fn absolute_metric_without_remaining_falls_back_to_percent() {
        let money = json!({
            "window": "none", "kind": "amount",
            "used": 25.0, "total": 100.0, "usedPercent": 25.0, "unit": "USD",
        });
        assert_eq!(line_text(&money, DisplayMode::Used), "额度剩余: 75%");
    }

    /// 占比档仍受口径开关控制——这条规则只对绝对量档生效。
    #[test]
    fn percent_metrics_still_follow_display_mode() {
        let five =
            json!({ "window": "fiveHour", "kind": "percent", "usedPercent": 37.0, "unit": "%" });
        assert_eq!(line_text(&five, DisplayMode::Used), "每5小时已用: 37%");
        assert_eq!(line_text(&five, DisplayMode::Remaining), "每5小时剩余: 63%");
    }

    /// 排序二级键：同为 `none` 窗时元排积分前（用户明确要的次序）。
    #[test]
    fn sort_puts_amount_before_credits_within_the_same_window() {
        let snapshot = json!({
            "providerId": "p", "providerName": "p",
            "metrics": [
                { "window": "none", "kind": "credits", "remaining": 750.0, "unit": "积分" },
                { "window": "none", "kind": "amount", "remaining": 16.0, "unit": "CNY" },
                { "window": "fiveHour", "kind": "percent", "usedPercent": 10.0 },
            ],
        });
        let labels: Vec<String> = sorted_metrics(&snapshot)
            .iter()
            .map(|metric| metric_label(metric))
            .collect();
        assert_eq!(labels, vec!["每5小时", "额度", "积分"]);
    }

    /// 补充指标只在托盘子菜单里出现，**不进 tooltip**：tooltip 有 128 字符硬上限，
    /// 参考档会把真正的主配额档挤出去。
    #[test]
    fn supplements_reach_the_submenu_but_not_the_tooltip() {
        let snapshot = json!({
            "providerId": "p", "providerName": "p",
            "metrics": [{ "window": "fiveHour", "kind": "percent", "usedPercent": 10.0 }],
            "supplements": [{ "key": "toolCalls", "window": "month", "kind": "count",
                              "label": "工具调用", "unit": "次", "used": 1.0, "total": 100.0 }],
        });
        assert_eq!(supplements_of(&snapshot).len(), 1, "补充指标要能读出来");
        // tooltip 只讲主配额
        let tip = tooltip_text(&[snapshot.clone()], Some("p"), DisplayMode::Used);
        assert!(
            !tip.contains("工具调用"),
            "补充指标不该占 tooltip 预算：{tip}"
        );
    }

    /// 旧版本广播载荷没有 supplements 字段：读成空数组而不是崩。
    #[test]
    fn supplements_missing_from_old_payload_reads_as_empty() {
        let old = json!({ "providerId": "p", "providerName": "p", "metrics": [] });
        assert!(supplements_of(&old).is_empty());
    }
}
