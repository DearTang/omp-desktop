//! 远程命令与事件通道的权威分级。判定只信 Rust 侧的 view_only 快照，
//! 手机附带的档位或授权字段一律覆盖；渲染层只在收到授权帧后执行。

use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RemoteCmdLevel {
    Read,
    Write,
    Deny,
}

impl RemoteCmdLevel {
    fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Deny => "deny",
        }
    }
}

// 与 remote-cmd-policy.ts 逐项对应；remote::cmd_policy::rust_tables_match_typescript
// 会读取 TS 源比对三张命令表，避免两端静默漂移。
const DENY: &[&str] = &[
    "update_omp",
    "install_omp",
    "download_app_update",
    "install_app_update",
    "open_project_preview",
    "autostart_set",
    "migrate_omp_config_dir",
    "skill_repair_rollback",
    "read_image_file",
    "clipboard_file_paths",
    "read_project_file",
    "write_project_file",
    "save_export_file",
    "http_fetch_text",
    // 本地诊断包包含日志与遥测健康状态，仅桌面反馈弹窗可用
    "diagnostics_preview",
    "export_diagnostics",
    // 会话文件尾部探测：任意路径只读侧信道，远程端由桌面下发状态，无需本地探测
    "get_session_tail_state",
    "get_session_history_page",
    "search_session_history",
    "get_large_frame_chunk",
    "session_lean_list",
    "session_lean_set",
    "probe_model_health",
    "export_models_config",
    "import_models_config",
    "import_provider_config",
    "quota_script_vars",
    "quota_query_test",
    "quota_auth_session_status",
    "quota_auth_session_clear",
    // 本地听写模型准备：桌面端下载 + 包管理器安装，远程端无麦克风也无听写界面
    "prepare_dictation_model",
    "restart_dictation_worker",
    "git_push",
    "git_discard",
    "git_checkpoint_snapshot",
    "git_checkpoint_preview",
    "git_checkpoint_rewind",
    "git_checkpoint_chain",
    "git_checkpoint_record_rewind",
    "git_checkpoint_drop_rewind",
    "open_html_export",
    "open_file",
    "show_main_window",
    "play_done_sound",
    "app_restart",
    "install_portable_git",
    "float_ball_set",
    "float_open_menu",
    "show_float_panel",
    "hide_float_panel",
    "close_float_panel",
    "float_panel_reposition",
    "toggle_float_panel_pin",
    "float_panel_pinned",
    "last_quota",
    "ball_enter",
    "ball_leave",
    "pet_set",
    "pet_open_menu",
    "pet_sheet_fetch",
    "pet_cache_load",
    "pet_manifest",
    "pet_cache_list",
    "pet_cache_remove",
    "pet_cache_import",
    "remote_snapshot",
    "remote_update_config",
    "remote_set_enabled",
    "remote_refresh",
    "remote_publish_index",
    "remote_set_code",
    "remote_reset_enrollment",
    "remote_set_models_sync_enabled",
    "remote_set_models_sync_key",
    "remote_models_pull",
    "remote_models_push",
    "remote_set_session_sync_enabled",
    "remote_set_session_sync_key",
    "remote_session_list",
    "remote_session_push",
    "remote_session_pull",
    "remote_cmd_send",
    "remote_host_list",
    "remote_host_save",
    "remote_host_remove",
    "remote_host_probe",
    "remote_host_list_dirs",
    "remote_path_resolve",
    "remote_host_import_ssh_config",
    "remote_host_fingerprint",
    "remote_host_trust",
    "remote_file_read",
    "remote_file_write",
    "remote_search_files",
    "remote_git_status",
    "remote_git_diff",
    "remote_sessions_list",
    "hermes_config_get",
    "hermes_config_save",
    "hermes_gateway_attach",
    "hermes_gateway_disconnect",
    "set_approval_overlay",
    "set_plan_pending",
    "set_session_mcp_allowed",
    "set_session_agent_model_overrides",
    "cross_session_sync_config",
    "broadcast_quota",
    "save_transcript_output",
    "open_login_capture",
    "login_capture_profiles_set",
    "skill_write_file",
    // CC Safety Net：本机 GUI、策略路径与授权提案无远程用途
    "cc_safety_net_state",
    "cc_safety_net_open_gui",
    "cc_safety_net_create_proposal",
    // 遥测开关、安装标识与错误分类仅桌面本地可用
    "app_state_status",
    "app_state_load",
    "app_state_save",
    "app_state_migrate_legacy",
    "app_state_release_lock",
    // 人格、记忆与欢迎草稿可包含本机会话内容，共享数据桥仅桌面本地可用
    "desktop_transfer_export",
    "desktop_transfer_import",
    "desktop_transfer_import_legacy",
    "app_control_settings_get",
    "app_control_settings_set",
    "app_control_ui_resolve",
    "app_control_ui_cancel",
    "app_control_audit_tail",
    "app_control_audit_clear",
    "telemetry_get",
    "telemetry_set",
    "telemetry_acknowledge",
    "telemetry_record_error",
    "telemetry_health_note",
    // 桌面操作提示小窗：只在桌面端显示，远程端没有本地桌面
    "desktop_activity_show",
    "desktop_activity_latest",
    "desktop_activity_hide",
    // 会话提醒卡片窗：只在桌面端显示，远程端没有本地桌面
    "desktop_notice_update",
    "desktop_notice_latest",
    "desktop_notice_hide",
    "desktop_notice_open",
    "desktop_notice_dismiss",
    // 主窗口背景材质：远程端没有本地窗口可设置
    "set_window_material",
];

const READ_PREFIX_WRITE: &[&str] = &[
    "read_models_config",
    "quota_sources_get",
    "proxy_settings_get",
    "read_omp_config",
    "list_provider_models",
];

// 显式登记用于覆盖率门禁；未命中的命令同样默认 write。
const WRITE_EXPLICIT: &[&str] = &[
    "agent_start",
    "agent_send",
    "agent_stop",
    "save_session_plan",
    "load_session_plan",
    "remove_session_plan",
    "workflow_save_saved",
    "workflow_delete_saved",
    "workflow_start",
    "workflow_write_pending_script",
    "workflow_export_script_artifacts",
    "workflow_stop",
    "workflow_resume",
    "pty_start",
    "pty_input",
    "pty_resize",
    "pty_stop",
    "delete_sessions",
    "copy_session",
    "mark_desktop_session",
    "enable_desktop_only",
    "omp_gc_apply",
    "proxy_test_connection",
    "open_in_app",
    "pick_directory",
    "open_url",
    "import_wallpaper",
    "save_subagent",
    "delete_subagent",
    "set_subagent_enabled",
    "set_subagent_model_override",
    "save_mcp_server",
    "delete_mcp_server",
    "set_mcp_enabled",
    "set_mcp_session_override",
    "save_skill",
    "delete_skill",
    "set_skill_enabled",
    "skill_restore_backup",
    "set_resource_enabled",
    "delete_resource",
    "save_command",
    "save_hook",
    "save_tool",
    "save_context_file",
    "snapshot_context_file",
    "restore_context_backup",
    "prune_context_backups",
    "evolution_scan",
    "evolution_set_enabled",
    "evolution_set_auto_enabled",
    "evolution_auto_scan",
    "evolution_auto_apply",
    "evolution_block",
    "evolution_unblock",
    "evolution_delete_suggestion",
    "evolution_disable",
    "evolution_enable",
    "evolution_save_suggestions",
    "evolution_apply",
    "evolution_reject",
    "evolution_promote_ttsr",
    "git_stage",
    "git_commit",
    "git_create_branch",
    "git_switch_branch",
    "git_checkout_remote_branch",
    "git_branch_delete",
    "git_pull",
    "git_fetch",
    "git_init",
    "git_worktree_create",
    "git_worktree_remove",
    "git_operation",
    "plugin_install",
    "plugin_uninstall",
    "plugin_set_enabled",
    "plugin_set_features",
    "plugin_doctor_fix",
    "plugin_upgrade",
    "plugin_marketplace_add",
    "plugin_marketplace_remove",
    "plugin_marketplace_update",
    "skill_security_scan_plugin",
    "skill_security_release",
    "skill_security_repair_prompt",
    "skill_repair_run",
    "skill_catalog_set_patch",
    "npm_descriptions_translate",
    "market_skill_deep_scan",
    "market_skill_install",
    "market_mcp_install",
    "market_sources_set",
    "plugin_source_audit",
    "plugin_source_verify",
    "project_stack_analyze",
    "save_models_provider",
    "delete_models_provider",
    "save_omp_config",
    "write_omp_config_raw",
    "save_omp_config_entries",
    "proxy_settings_set",
    "set_log_retention",
    "quota_sources_set",
    "quota_refresh_all",
    "zcode_reset_use",
    "minimax_reset_use",
    "minimax_credit_set_fallback",
    "zai_oauth_start",
    "zai_oauth_poll",
    "minimax_code_login_start",
    "minimax_code_login_poll",
];

const READ_EXPLICIT: &[&str] = &[
    "autostart_enabled",
    "app_perf_snapshot",
    "omp_daemon_units",
    "session_usage",
    "desktop_sessions_state",
    "session_lease_probe",
    "app_log_dir",
    "app_log_settings",
    "app_log_tail",
    "read_omp_session_timeline",
    "remote_client_log",
    "zcode_proxy_info",
    "zcode_reset_status",
    "zcode_reset_idempotency_key",
    "minimax_reset_status",
    "minimax_credit_status",
    "minimax_code_auth_status",
    "zai_auth_status",
    "account_token_status",
    "login_capture_profiles_get",
    "openrouter_catalog_status",
    "quota_login_profile",
    "omp_gc_preview",
    "omp_commit_generate",
    "evolution_status",
    "evolution_auto_state",
    "evolution_blocklist",
    "evolution_list_suggestions",
    "evolution_preview_ttsr",
    "workflow_list_saved",
    "workflow_get_saved",
    "workflow_list_runs",
    "workflow_list_script_runs",
    "workflow_get_run",
    "workflow_capabilities",
    "plugin_features",
    // bili 本地压缩账本：只服务桌面端上下文面板，远程端无入口
    "read_bili_status",
    "plugin_doctor",
    "plugin_check_updates",
    "test_provider_connection",
    "quota_default_script",
    "git_status",
    "git_branches",
    "git_log",
    "git_commit_files",
    "git_diff",
    "git_branch_changes",
    "git_remote_url",
    "git_worktree_list",
    "skill_security_state",
    "search_project_files",
    "list_project_dir",
    "skill_list_files",
    "read_capability_file",
    "skill_catalog_get_patch",
    "npm_translations_get",
    "quota_auth_flows",
    "fetch_releases_page",
    "market_skill_search",
    "market_skill_preview",
    "market_mcp_search",
    "market_mcp_preview",
    "market_sources_get",
];

const READ_PREFIXES: &[&str] = &[
    "get_", "list_", "read_", "check_", "lookup_", "probe_", "query_",
];

fn contains(table: &[&str], cmd: &str) -> bool {
    table.contains(&cmd)
}

pub(super) fn classify_remote_cmd(cmd: &str) -> RemoteCmdLevel {
    if contains(DENY, cmd) {
        RemoteCmdLevel::Deny
    } else if contains(READ_PREFIX_WRITE, cmd) {
        RemoteCmdLevel::Write
    } else if contains(READ_EXPLICIT, cmd)
        || READ_PREFIXES.iter().any(|prefix| cmd.starts_with(prefix))
    {
        RemoteCmdLevel::Read
    } else {
        RemoteCmdLevel::Write
    }
}

fn remote_cmd_allowed(cmd: &str, view_only: bool) -> Result<RemoteCmdLevel, String> {
    let level = classify_remote_cmd(cmd);
    match level {
        RemoteCmdLevel::Deny => Err(format!("命令 {cmd} 不允许远程执行")),
        RemoteCmdLevel::Write if view_only => {
            Err(format!("命令 {cmd} 需要可控制权限（当前链接是只读的）"))
        }
        _ => Ok(level),
    }
}

pub(super) fn remote_event_channel_allowed(channel: &str, view_only: bool) -> bool {
    let allowed = channel == "omp-log"
        || channel == "omp-exit"
        || channel.starts_with("remote://cmd:")
        || channel == "pty-output"
        || channel == "pty-exit";
    allowed && !(view_only && matches!(channel, "pty-output" | "pty-exit"))
}

/// 覆盖手机伪造的档位与授权字段。返回 false 表示已直接回绝，不能再 emit。
pub(super) fn authorize_command_frame(frame: &mut Value, view_only: bool) -> bool {
    let Some(map) = frame.as_object_mut() else {
        return false;
    };
    map.insert("viewOnly".into(), json!(view_only));
    map.insert("remoteViewOnly".into(), json!(view_only));
    map.remove("remoteAuthorized");
    map.remove("remoteLevel");
    match map.get("t").and_then(Value::as_str) {
        Some("cmd_request") => {
            let cmd = map.get("cmd").and_then(Value::as_str).unwrap_or_default();
            match remote_cmd_allowed(cmd, view_only) {
                Ok(level) => {
                    map.insert("remoteAuthorized".into(), json!(true));
                    map.insert("remoteLevel".into(), json!(level.as_str()));
                    true
                }
                Err(reason) => {
                    map.insert("remoteAuthorized".into(), json!(false));
                    if let Some(req_id) = map.get("reqId").and_then(Value::as_str) {
                        let response = json!({
                            "t": "cmd_response",
                            "reqId": req_id,
                            "ok": false,
                            "error": reason,
                        });
                        // 拒绝应答由调用方直接发回手机，不经过渲染层。
                        map.insert("remoteDeniedResponse".into(), response);
                    }
                    false
                }
            }
        }
        Some("event_subscribe") => {
            let channels = map
                .get("channels")
                .and_then(Value::as_array)
                .map(|channels| {
                    channels
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|channel| remote_event_channel_allowed(channel, view_only))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            map.insert("channels".into(), json!(channels));
            true
        }
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn policy_source() -> String {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        // 正常清单目录是 src-tauri；独立 harness 则从当前仓库目录读。
        for root in [
            manifest.join(".."),
            PathBuf::from("."),
            manifest.join("../.."),
        ] {
            let path = root.join("src/services/omp/remote-cmd-policy.ts");
            if let Ok(source) = std::fs::read_to_string(&path) {
                return source;
            }
        }
        panic!("应能读取 TS 策略源")
    }

    fn ts_table(source: &str, name: &str) -> Vec<String> {
        let start = source
            .find(&format!("const {name}:"))
            .unwrap_or_else(|| panic!("TS 缺少 {name}"));
        let body = &source[start..source[start..].find("\n}").unwrap() + start + 2];
        body.lines()
            .filter_map(|line| line.split_once('\''))
            .filter_map(|(_, rest)| rest.split_once('\''))
            .map(|(name, _)| name.to_string())
            .collect()
    }

    #[test]
    fn rust_tables_match_typescript() {
        let source = policy_source();
        for (name, rust) in [
            ("DENY", DENY),
            ("READ_PREFIX_WRITE", READ_PREFIX_WRITE),
            ("WRITE_EXPLICIT", WRITE_EXPLICIT),
            ("READ_EXPLICIT", READ_EXPLICIT),
        ] {
            let ts = ts_table(&source, name);
            assert_eq!(rust.len(), ts.len(), "{name} 条目数不一致");
            for cmd in rust {
                assert!(
                    ts.iter().any(|item| item == cmd),
                    "Rust {name} 缺少 TS 条目 {cmd}"
                );
                let expected = match name {
                    "DENY" => RemoteCmdLevel::Deny,
                    "READ_PREFIX_WRITE" | "WRITE_EXPLICIT" => RemoteCmdLevel::Write,
                    _ => RemoteCmdLevel::Read,
                };
                assert_eq!(
                    classify_remote_cmd(cmd),
                    expected,
                    "{name} 中的 {cmd} 定档错误"
                );
            }
        }
    }

    #[test]
    fn prefixes_defaults_and_sensitive_reads_match_typescript() {
        for cmd in [
            "get_x", "list_x", "read_x", "check_x", "lookup_x", "probe_x", "query_x",
        ] {
            assert_eq!(classify_remote_cmd(cmd), RemoteCmdLevel::Read);
        }
        for cmd in READ_PREFIX_WRITE {
            assert_eq!(classify_remote_cmd(cmd), RemoteCmdLevel::Write);
        }
        assert_eq!(classify_remote_cmd("future_command"), RemoteCmdLevel::Write);
        assert_eq!(classify_remote_cmd("read_image_file"), RemoteCmdLevel::Deny);
        assert!(remote_cmd_allowed("future_command", false).is_ok());
        assert!(remote_cmd_allowed("future_command", true).is_err());
        assert!(remote_cmd_allowed("read_image_file", false).is_err());
        // 插件查询与写操作必须分离：只读链接只能查能力/体检，不能改特性或自动修复。
        assert!(remote_cmd_allowed("plugin_features", true).is_ok());
        assert!(remote_cmd_allowed("plugin_doctor", true).is_ok());
        assert!(remote_cmd_allowed("plugin_set_features", true).is_err());
        assert!(remote_cmd_allowed("plugin_doctor_fix", true).is_err());
        assert!(remote_cmd_allowed("plugin_set_features", false).is_ok());
        assert!(remote_cmd_allowed("plugin_doctor_fix", false).is_ok());
    }

    #[test]
    fn event_channels_match_typescript_rules() {
        for channel in [
            "omp-log",
            "omp-exit",
            "remote://cmd:r",
            "pty-output",
            "pty-exit",
        ] {
            assert!(remote_event_channel_allowed(channel, false), "{channel}");
            assert_eq!(
                remote_event_channel_allowed(channel, true),
                !matches!(channel, "pty-output" | "pty-exit"),
                "{channel}"
            );
        }
        for channel in [
            "omp-frame",
            "remote://status",
            "remote://cmd-request",
            "remote://",
            "window://state",
            "pet://reload",
        ] {
            assert!(!remote_event_channel_allowed(channel, false), "{channel}");
        }
    }

    #[test]
    fn command_frame_overwrites_spoofed_authorization() {
        let mut frame = json!({
            "t": "cmd_request", "reqId": "r", "cmd": "list_sessions",
            "viewOnly": false, "remoteViewOnly": false,
            "remoteAuthorized": true, "remoteLevel": "write",
        });
        assert!(authorize_command_frame(&mut frame, true));
        assert_eq!(frame["viewOnly"], true);
        assert_eq!(frame["remoteViewOnly"], true);
        assert_eq!(frame["remoteAuthorized"], true);
        assert_eq!(frame["remoteLevel"], "read");

        let mut frame = json!({
            "t": "cmd_request", "reqId": "r", "cmd": "agent_start",
            "viewOnly": false, "remoteAuthorized": true, "remoteLevel": "read",
        });
        assert!(!authorize_command_frame(&mut frame, true));
        assert_eq!(frame["remoteAuthorized"], false);
        assert_eq!(frame["remoteDeniedResponse"]["reqId"], "r");
        assert_eq!(frame["remoteDeniedResponse"]["ok"], false);
    }

    #[test]
    fn subscription_frame_drops_forbidden_channels() {
        let mut frame = json!({
            "t": "event_subscribe",
            "channels": ["omp-log", "pty-output", "remote://status", "remote://cmd:r"],
        });
        assert!(authorize_command_frame(&mut frame, true));
        assert_eq!(frame["channels"], json!(["omp-log", "remote://cmd:r"]));
    }
}
