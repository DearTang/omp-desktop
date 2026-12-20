const MAIN_WINDOW_LABEL: &str = "main";

const FLOAT_BALL_COMMANDS: &[&str] = &[
    "last_quota",
    "float_panel_pinned",
    "show_float_panel",
    "toggle_float_panel_pin",
    "ball_enter",
    "ball_leave",
    "show_main_window",
    // 右键菜单：球窗口只有 64×64，HTML 浮层放不下 → 弹原生菜单
    "float_open_menu",
    // 遥测是只增日志的诊断通道：辅助窗口的错误日志也必须能进遥测；
    // 字段已有 Rust 白名单/配额校验，不暴露任何主窗口能力。
    "telemetry_record_error",
    "telemetry_health_note",
];

const FLOAT_PANEL_COMMANDS: &[&str] = &[
    "last_quota",
    "telemetry_record_error",
    "telemetry_health_note",
    "float_panel_pinned",
    "close_float_panel",
    "hide_float_panel",
    "float_panel_reposition",
    "quota_refresh_all",
    // 可重置额度（智谱 Coding Plan）就在面板里展示与操作：状态读取、幂等键、执行重置
    "zcode_reset_status",
    "zcode_reset_idempotency_key",
    "zcode_reset_use",
    // 可重置额度（MiniMax 编程套餐，按券消耗）：状态读取 + 执行；幂等靠 card_id，
    // 不需要智谱那套 UUID 键生成器，所以没有对应的 *_idempotency_key 命令
    "minimax_reset_status",
    "minimax_reset_use",
    // 积分余额与「积分自动消耗」开关：只读余额 + 布尔开关，与重置券同一条登录链，
    // 同样需要控制台会话
    "minimax_credit_status",
    "minimax_credit_set_fallback",
    // 「去登录」直接开登录窗口抓取 ZCode 凭据（凭据落盘在 Rust 侧，不回 webview）
    "open_login_capture",
];

const DESKTOP_PET_COMMANDS: &[&str] = &[
    "telemetry_record_error",
    "telemetry_health_note",
    "pet_manifest",
    "pet_sheet_fetch",
    "pet_cache_load",
    "pet_cache_list",
    "pet_set",
    "pet_open_menu",
    "show_main_window",
];

/// 桌面操作提示小窗只需要补显与隐藏自己；展示内容由主窗口触发。
const DESKTOP_ACTIVITY_COMMANDS: &[&str] = &[
    "desktop_activity_latest",
    "desktop_activity_hide",
    "telemetry_record_error",
    "telemetry_health_note",
];

/// 会话提醒卡片窗：补显、点击跳转、关闭条目；更新/隐藏由主窗口触发。
const DESKTOP_NOTICE_COMMANDS: &[&str] = &[
    "desktop_notice_latest",
    "desktop_notice_open",
    "desktop_notice_dismiss",
    "telemetry_record_error",
    "telemetry_health_note",
];

/// 按真实 Tauri 窗口标签校验应用命令。
///
/// 主窗口是受信任的设置/会话宿主；辅助窗口只能调用各自 UI 明确需要的命令。
/// 未知标签和未列入辅助窗口白名单的命令均默认拒绝，避免新增命令意外暴露给
/// 悬浮球、悬浮面板或桌宠。
pub fn authorize_command(command: &str, window_label: &str) -> Result<(), String> {
    if window_label == MAIN_WINDOW_LABEL {
        return Ok(());
    }

    let allowed = match window_label {
        "float-ball" => FLOAT_BALL_COMMANDS.contains(&command),
        "float-panel" => FLOAT_PANEL_COMMANDS.contains(&command),
        "desktop-pet" => DESKTOP_PET_COMMANDS.contains(&command),
        "desktop-activity" => DESKTOP_ACTIVITY_COMMANDS.contains(&command),
        "desktop-notice" => DESKTOP_NOTICE_COMMANDS.contains(&command),
        _ => {
            return Err(format!(
                "权限拒绝：未知窗口标签“{window_label}”无权调用应用命令"
            ));
        }
    };

    if allowed {
        Ok(())
    } else {
        Err(format!(
            "权限拒绝：命令“{command}”仅允许主窗口或指定辅助窗口调用；当前窗口为“{window_label}”"
        ))
    }
}

/// 在应用命令分发前按真实调用窗口执行最小权限校验。
///
/// Tauri v2 的 `WebviewWindow` 命令参数由 `CommandArg` 从当前 IPC message 解析；
/// 这里在统一分发点使用同一调用链上的 `InvokeMessage`，避免逐个业务命令重复注入。
pub fn guarded_handler<R: tauri::Runtime>(
    command_handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let command = invoke.message.command().to_owned();
        let window_label = invoke.message.webview_ref().window_ref().label().to_owned();
        match authorize_command(&command, &window_label) {
            Ok(()) => command_handler(invoke),
            Err(error) => {
                log::warn!(
                    "应用命令被窗口权限拒绝 command={command} window={window_label}：{error}"
                );
                invoke.resolver.reject(error);
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::authorize_command;

    #[test]
    fn main_window_can_call_restricted_commands() {
        for command in [
            "agent_start",
            "agent_send",
            "agent_stop",
            "pty_start",
            "pty_input",
            "pty_resize",
            "pty_stop",
            "save_omp_config",
            "write_omp_config_raw",
            "save_models_provider",
            "open_url",
            "open_html_export",
            "cc_safety_net_state",
            "cc_safety_net_open_gui",
            "cc_safety_net_create_proposal",
        ] {
            assert!(
                authorize_command(command, "main").is_ok(),
                "main should be allowed to call {command}"
            );
        }
    }

    #[test]
    fn auxiliary_windows_cannot_call_main_only_commands() {
        for label in [
            "float-ball",
            "float-panel",
            "desktop-pet",
            "desktop-activity",
        ] {
            for command in [
                "agent_start",
                "agent_send",
                "agent_stop",
                "pty_start",
                "pty_input",
                "pty_resize",
                "pty_stop",
                "save_omp_config",
                "write_omp_config_raw",
                "save_models_provider",
                "open_url",
                "open_html_export",
                "cc_safety_net_state",
                "cc_safety_net_open_gui",
                "cc_safety_net_create_proposal",
            ] {
                let error = authorize_command(command, label)
                    .expect_err("auxiliary window should not be able to call a main-only command");
                assert!(error.contains(command));
                assert!(error.contains("主窗口"));
            }
        }
    }

    #[test]
    fn auxiliary_windows_only_call_their_explicit_allowlist() {
        assert!(authorize_command("last_quota", "float-ball").is_ok());
        assert!(authorize_command("hide_float_panel", "float-panel").is_ok());
        assert!(authorize_command("pet_manifest", "desktop-pet").is_ok());
        assert!(authorize_command("show_main_window", "desktop-pet").is_ok());
        // 桌宠右键原生菜单：仅桌宠窗口可弹
        assert!(authorize_command("pet_open_menu", "desktop-pet").is_ok());
        assert!(authorize_command("pet_open_menu", "float-ball").is_err());
        // 悬浮球右键原生菜单：只给球窗口，面板与桌宠不放行
        assert!(authorize_command("float_open_menu", "float-ball").is_ok());
        assert!(authorize_command("float_open_menu", "float-panel").is_err());
        assert!(authorize_command("float_open_menu", "desktop-pet").is_err());

        // 可重置额度（智谱 Coding Plan）只在悬浮面板里展示与操作，三个命令必须放行
        assert!(authorize_command("zcode_reset_status", "float-panel").is_ok());
        assert!(authorize_command("zcode_reset_idempotency_key", "float-panel").is_ok());
        assert!(authorize_command("zcode_reset_use", "float-panel").is_ok());
        // 面板不再提供 MiniMax Code 设备码登录入口：这些命令保持主窗口专属
        assert!(authorize_command("minimax_code_login_start", "float-panel").is_err());
        assert!(authorize_command("open_url", "float-panel").is_err());

        assert!(authorize_command("hide_float_panel", "float-ball").is_err());
        assert!(authorize_command("last_quota", "desktop-pet").is_err());
        // 桌面操作提示窗只补显/隐藏自己；触发新提示留在主窗口
        assert!(authorize_command("desktop_activity_latest", "desktop-activity").is_ok());
        assert!(authorize_command("desktop_activity_hide", "desktop-activity").is_ok());
        assert!(authorize_command("desktop_activity_show", "desktop-activity").is_err());
        assert!(authorize_command("desktop_activity_latest", "float-ball").is_err());
        // 重置额度不属于其它辅助窗口的 UI 能力，保持最小权限
        assert!(authorize_command("zcode_reset_status", "float-ball").is_err());
        assert!(authorize_command("zcode_reset_use", "desktop-pet").is_err());

        // 遥测记录/健康计数是只增诊断通道：辅助窗口的错误也必须能上报；字段由 Rust 白名单校验。
        for label in ["float-ball", "float-panel", "desktop-pet", "desktop-activity"] {
            assert!(authorize_command("telemetry_record_error", label).is_ok());
            assert!(authorize_command("telemetry_health_note", label).is_ok());
        }
    }

    #[test]
    fn external_content_windows_cannot_call_app_commands() {
        for label in ["login-capture-zhipu", "project-preview"] {
            for command in [
                "read_models_config",
                "agent_start",
                "pty_start",
                "open_login_capture",
            ] {
                let error = authorize_command(command, label)
                    .expect_err("external content must never inherit main-window commands");
                assert!(error.contains("权限拒绝"), "{error}");
            }
        }
    }

    #[test]
    fn unknown_window_labels_are_denied_by_default() {
        for command in ["agent_start", "pty_start", "last_quota", "show_main_window"] {
            let error = authorize_command(command, "future-auxiliary")
                .expect_err("unknown window label must fail closed");
            assert!(error.contains("future-auxiliary"));
            assert!(error.contains("权限拒绝"));
        }
    }
}
