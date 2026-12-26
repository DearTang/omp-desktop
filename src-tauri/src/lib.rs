use tauri::{Emitter, Manager};

mod account_tokens;
mod agent;
mod app_actions;
mod app_bridge;
mod app_domain;
mod app_state;
mod app_update;
mod approval_overlay;
mod apps;
mod auth_capture;
// 仅借 build.rs 的解析逻辑来跑测试：cargo 默认不运行 build.rs 的单元测试。
#[cfg(test)]
#[allow(dead_code)]
mod build_env;
mod bili_status;
mod builtin_skills;
mod capabilities;
mod cc_safety_net;
mod clipboard_files;
mod command_error;
mod context_files;
mod crash_marker;
mod cross_session;
mod desktop_activity;
mod desktop_notice;
mod desktop_sessions;
mod desktop_transfer;
mod engine_caps;
mod evolution;
mod file_search;
mod file_storage;
mod float;
mod frame_store;
mod git;
mod git_install;
mod hermes;
mod http;
mod image_files;
mod info;
mod lock_util;
mod log_export;
mod logging;
mod managed_workflow_plugin;
mod manual_qa_runtime;
mod market;
mod minimax_code_auth;
mod models;
mod models_sync;
mod notify_sound;
mod npm_i18n;
mod omp_bin;
mod omp_config;
mod omp_config_dir;
mod omp_env;
mod omp_session_timeline;
mod overlay_window;
mod openrouter;
mod path_guard;
mod perf;
mod pet;
mod plugins;
mod project_preview;
mod prompt_index;
mod proxy;
mod pty;
mod quota;
mod redact;
mod remote;
mod remote_fs;
mod remote_host;
mod secret_store;
mod session_history;
mod session_inject;
mod session_plan;
mod session_process;
mod session_sync;
mod sessions;
mod skill_catalog;
mod skill_rules;
mod skill_security;
mod speech_model;
mod sync_crypto;
pub mod system;
mod telemetry;
mod telemetry_tls;
mod telemetry_v2;
mod transcript_output;
mod tray;
mod update_sign;
mod usage;
mod visibility;
mod wallpaper;
#[cfg(windows)]
mod webview_health;
mod window_guard;
mod window_material;
mod windows_terminal;
mod workflow;
mod zcode_proxy;
mod zcode_signing;

/// 主窗口初始尺寸。
///
/// 与 `tauri.conf.json` 里的 `width` / `height` 必须一致 —— 启动时的「屏幕放不下就
/// 最大化」判定要用它，配置改了这里没改就会按旧尺寸判断（小屏被误最大化，
/// 或大屏明明放得下却仍最大化）。改窗口大小时两处一起改。
const MAIN_WINDOW_WIDTH: f64 = 1300.0;
const MAIN_WINDOW_HEIGHT: f64 = 800.0;

/// 所有 webview 共用的 Chromium 启动参数（主窗口的同一串写在 `tauri.conf.json`）。
///
/// `HideCursorWhileTyping` 必须关掉：WebView2 152 起跟随系统的「键入时隐藏指针」，
/// 但指针一旦被隐藏，只会在鼠标移回 **webview 内容区**时恢复；停在原生文件夹
/// 选择框上时持续不可见（WebView2Feedback#5687、Chromium#567626032），表现为
/// 「能点但看不见箭头」。
///
/// 前半段是 wry 的三个默认项、末尾是它的 autoplay 默认项：`additionalBrowserArgs`
/// 是整体覆盖而非追加，漏掉它们会连带丢迷你菜单/PDF 外壳/SmartScreen 的屏蔽与
/// 免手势自动播放（旧构建的 WebView2 命令行里就有这一项）。
///
/// 四个 webview（主窗 / 悬浮球面板桌宠 / 登录抓取窗）必须传**完全相同**的串：
/// 同一 data directory 下参数不一致的 webview 会冲突。
pub(crate) const WEBVIEW_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,HideCursorWhileTyping --autoplay-policy=no-user-gesture-required";

/// 把已有实例的主窗口拉到前台：取消最小化 → 显示 → 聚焦（置顶）
pub fn focus_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    log::info!("单实例唤起：已有实例窗口置前");
    // tao 的 set_focus 只在窗口可见且未最小化时才真正置顶，故先恢复窗口状态
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    // 前端隐藏时会暂停动画与轮询，恢复显示要通知回去（否则一直停在暂停态）
    visibility::notify_visible(app, "main", true);

    // 兜底：系统拒绝把后台进程的窗口提到前台时（Windows 的前台锁），
    // 短暂置顶强制抢到最前，再恢复常规层级
    if !window.is_focused().unwrap_or(false) {
        let _ = window.set_always_on_top(true);
        let _ = window.set_focus();
        let _ = window.set_always_on_top(false);
    }
}

/// 托盘「重启」：走 `request_restart` 而不是 `App::restart()`。
///
/// 后者在主线程上直接 cleanup + 拉起新进程，收不到 `RunEvent::Exit`，
/// 下面 run() 里的清场（workflow/agent/pty kill_all）会被整段跳过，
/// 留下占着管道与 CPU 的 omp/cmd 孤儿进程。前者先请求退出、
/// 清场照常执行，退出后再由 Tauri 重启，与托盘「退出」是同一条路径。
pub fn restart_app(app: &tauri::AppHandle) {
    log::info!("托盘重启：请求退出并重新拉起");
    app.request_restart();
}

/// 托盘/悬浮球唤起主窗口
#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    focus_main_window(&app);
}

/// 设置页「立即重启」：与托盘「重启」同一条路径（先清场再拉起）。
///
/// 代理只在会话进程启动时注入，已打开的会话不会换用新配置——改完代理后
/// 由用户确认重启，才能保证所有会话都按新设置连接。
#[tauri::command]
fn app_restart(app: tauri::AppHandle) {
    restart_app(&app);
}

/// 主窗口轮询到最新配额后广播：更新托盘，并推给悬浮球 / 面板两个小窗
/// （单一数据源，避免每个小窗各查一次 API）。
#[tauri::command]
fn broadcast_quota(app: tauri::AppHandle, payload: serde_json::Value) -> Result<(), String> {
    tray::refresh_tray(&app, &payload);
    app.emit("quota://updated", payload)
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 最早装钩子：build 阶段的 panic 也要留痕
    logging::install_panic_hook();
    // Chromium 日志：必须早于任何 WebView 创建（WebView2 只在创建环境时读环境变量）
    #[cfg(windows)]
    webview_health::enable_chromium_log();
    tauri::Builder::default()
        // 日志最先注册：后续插件/启动流程的日志都能被捕获
        .plugin(logging::build_plugin())
        .plugin(tauri_plugin_dialog::init())
        // 开机自启动（设置→常规开关；命令在下方 generate_handler 注册）
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        // 单实例：第二个实例启动时不再开新窗口，而是唤起已有实例（取消最小化 → 显示 → 置顶聚焦）后自行退出
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_main_window(app);
        }))
        // 主窗口关闭 = 隐藏到托盘（托盘菜单「退出」才真正结束进程）
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    log::info!("主窗口关闭：隐藏到托盘");
                    visibility::hide(window.app_handle(), "main");
                }
            }
            // 主窗口跨屏移动 / DPI 变化：记住它所在显示器，供最小化后的桌面提醒窗定位
            if window.label() == "main"
                && matches!(
                    event,
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::ScaleFactorChanged { .. }
                )
            {
                overlay_window::record_main_monitor(window.app_handle());
            }
        })
        .setup(|app| {
            // 日志设置先加载：保留天数要在下面的首轮巡检之前生效
            logging::load_settings(app.handle());
            if let Err(error) = manual_qa_runtime::initialize(app.handle()) {
                log::warn!("写入真机测试运行时版本失败：{error}");
            }
            // 日志保留巡检：启动清一次，之后每 6 小时回收过期文件
            logging::start_prune_loop(app.handle().clone());
            // 子智能体会话巡检：启动清一次，之后每 6 小时回收闲置超 1 天的转录
            sessions::start_subagent_prune_loop();
            // 跨会话提问索引预热：全量会话冷扫要几秒，放后台，首次搜索不必等
            prompt_index::start_warmup();
            // 悬浮球 / 桌宠拖动：webview 收不到鼠标按下事件，改由 Rust 监视系统输入
            float::start_drag_watch(app.handle().clone());
            log::info!(
                "OMP Desktop 启动 v{}（{} {}）",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            // 异常退出取证：写本次的存活标记，并检查上次是否非正常结束。
            // 必须放在 setup 最前面 —— 它要在日志插件接管后第一时间把
            // 「上次是被强杀的」这条关键证据落进 app.log，否则下次再发生仍然无痕。
            let crash_findings = if let Ok(log_dir) = app.path().app_log_dir() {
                logging::set_panic_log_dir(log_dir.clone());
                let findings = crash_marker::mark_started(&log_dir);
                for finding in &findings {
                    log::error!("{finding}");
                }
                findings
            } else {
                Vec::new()
            };
            // omp 配置目录迁移自愈：必须早于任何写 ~/.omp 的初始化（内置技能等），
            // 否则上次迁移被强杀留下的「源目录改名、联接未建」会被补建成空配置。
            omp_config_dir::recover_interrupted_migration(app.handle());
            // 开机自启动：修正失效/不规范的启动项（应用更新、目录搬迁后自动纠正），
            // 并把当前登记状态写进日志，便于排查「自启动没生效」
            system::bootstrap(app.handle());
            // 路径护栏扩展预置：写进应用自己的 app_data，不碰用户的 ~/.omp
            path_guard::initialize(app.handle());
            // 跨项目会话协作桥接：落盘扩展并起 127.0.0.1 随机端口本地服务
            cross_session::initialize(app.handle().clone());
            // 应用控制：状态文件写锁 + 本地动作桥与扩展落盘
            app_state::initialize();
            app_bridge::initialize(app.handle().clone());
            // 内置技能：缺失才写入用户技能目录，已存在不覆盖（用户可能改过）
            builtin_skills::initialize();
            // 动态工作流是桌面端功能的执行后端：后台异步注册随包版本，避免阻塞窗口拉起；
            // 会话与工作流启动前通过 wait_startup_ready 短暂等待落位。
            managed_workflow_plugin::spawn_startup_ensure();
            // 审批档位 overlay：清掉上次进程遗留的文件（会话进程随本进程退出而终止）
            approval_overlay::initialize(app.handle());
            // 会话注入文件（--append-system-prompt 的落盘载体）：同样清遗留
            session_inject::initialize(app.handle());
            // 登录抓取窗口的一次性数据目录：清掉上次进程残留（强杀时销毁回调没跑）
            auth_capture::initialize(app.handle());
            // omp 环境快照：版本 / 渠道 / 直启判定。2026-10-29 事故复盘补的
            // 采集——当时「用户机器为什么走 cmd /C 回落」整轮排查无日志可查。
            // 探测要起 omp 进程（秒级），放后台任务不阻塞启动。
            tauri::async_runtime::spawn(async move {
                log::info!("omp 环境：{}", omp_env::environment_report().await);
            });
            // 远程控制中枢：要在 manage 之前建好——agent_start 的 observer 会
            // state::<Arc<RemoteHub>>() 取它，setup 阶段不装好首个会话就会 panic。
            // 配置里 enabled 为真时立刻起连接（应用重启后远程自动恢复）。
            let hub = std::sync::Arc::new(remote::RemoteHub::new(app.handle().clone()));
            let auto_start = hub.snapshot().config.enabled;
            app.manage(hub);
            if auto_start {
                let hub = app
                    .state::<std::sync::Arc<remote::RemoteHub>>()
                    .inner()
                    .clone();
                hub.start();
            }
            if let Err(error) = workflow::initialize(app.handle()) {
                log::error!("工作流存储初始化失败：{error}");
                telemetry::record_internal_error_here!(
                    telemetry::ErrorCode::Unclassified,
                    telemetry::ErrorScope::App,
                    telemetry::ErrorStage::Startup,
                    Some("workflow_init"),
                    Some("io"),
                    Some(false)
                );
            }
            // 启动窗口尺寸；屏幕放不下时直接铺满（最大化）
            if let Some(window) = app.get_webview_window("main") {
                let fits = window
                    .current_monitor()
                    .ok()
                    .flatten()
                    .and_then(|monitor| {
                        let scale = monitor.scale_factor();
                        let size = monitor.size();
                        Some((size.width as f64, size.height as f64, scale))
                    })
                    .map(|(width, height, scale)| {
                        width >= MAIN_WINDOW_WIDTH * scale && height >= MAIN_WINDOW_HEIGHT * scale
                    })
                    .unwrap_or(true);
                if !fits {
                    log::info!("屏幕小于 {MAIN_WINDOW_WIDTH}×{MAIN_WINDOW_HEIGHT}：窗口最大化铺满");
                    let _ = window.maximize();
                }
                // 记住主窗口所在显示器：桌面提醒窗跟随主窗口所在屏
                overlay_window::record_main_monitor(app.handle());
            }

            // 系统托盘：配额菜单 + tooltip（数据由前端轮询后广播，见 broadcast_quota）
            tray::setup(app)?;
            // 网络代理：读配置 + （SOCKS 时）起本地 HTTP→SOCKS5 桥。
            // 必须在任何会话启动之前装载：agent_start 直接读进程内快照解析代理地址。
            proxy::install(app.handle());
            // 遥测：必须在代理就绪后启动；崩溃取证已在 setup 开头完成，不重复扫描标记。
            telemetry::initialize(app.handle(), crash_findings.len());
            // OpenRouter 模型目录：每日启动拉取一次（今日已拉过则跳过，失败只记日志）。
            // 供应商接口只回模型 id，上下文/输出/模态要靠它补全，否则只能填默认值。
            openrouter::spawn_daily_fetch(app.handle().clone());
            // ZCode 套餐通道本地转发器：进程内 127.0.0.1 服务，把套餐通道的
            // 请求形状补齐成 ZCode 客户端同款（attribution 头/双鉴权/UA/metadata）。
            // 起不来只记日志——前端拿不到端口时套餐通道回落直连 ultra。
            zcode_proxy::spawn(app.handle().clone());
            // minimax 线值修复：omp 内置规则把 m2/m3 的 low/medium/high 映射成
            // 线值 "adaptive"，MiniMax API 拒收（每个请求 400）。历史配置在保存
            // 路径的防护生效之前就已落盘，这里启动补一次（幂等，只动受影响条目）。
            tauri::async_runtime::spawn_blocking(
                || match models::heal_minimax_effort_map_on_disk() {
                    Ok(changed) if changed > 0 => {
                        log::info!("models.yml minimax 思考档位修复：已补 {changed} 处");
                    }
                    Ok(_) => {}
                    Err(error) => log::warn!("models.yml minimax 思考档位修复失败：{error}"),
                },
            );
            // WebView 失活自愈（Windows）：浏览器进程崩溃后宿主会变成僵死的空壳，
            // 看门狗探测到即自动重启，见 webview_health
            #[cfg(windows)]
            if let Ok(log_dir) = app.path().app_log_dir() {
                webview_health::start(app.handle().clone(), log_dir);
            }
            Ok(())
        })
        .manage(agent::AgentRegistry::default())
        .manage(std::sync::Arc::new(hermes::HermesTunnels::default()))
        .manage(workflow::WorkflowRuntime::default())
        .manage(pty::PtyRegistry::default())
        // 桌宠右键原生菜单（pet::pet_open_menu 弹出）：选择结果转给桌宠前端处理。
        // 悬浮球菜单同款机制：动作直接在 Rust 侧执行（见 float::handle_menu_action）。
        // 托盘菜单事件也会流到这里，按 id 前缀过滤即可互不干扰。
        .on_menu_event(|app, event| {
            use tauri::Emitter;
            if let Some(action) = event.id.as_ref().strip_prefix("pet-menu-") {
                let _ = app.emit_to(crate::pet::PET_LABEL, "pet://menu", action);
            } else if let Some(action) = event.id.as_ref().strip_prefix("float-menu-") {
                crate::float::handle_menu_action(app, action);
            }
        })
        .invoke_handler(window_guard::guarded_handler::<tauri::Wry>(
            tauri::generate_handler![
                agent::agent_start,
                agent::agent_send,
                agent::agent_stop,
                project_preview::open_project_preview,
                approval_overlay::set_approval_overlay,
                approval_overlay::set_plan_pending,
                approval_overlay::set_session_mcp_allowed,
                approval_overlay::set_session_agent_model_overrides,
                cross_session::cross_session_sync_config,
                app_state::app_state_status,
                app_state::app_state_load,
                app_state::app_state_save,
                app_state::app_state_migrate_legacy,
                app_state::app_state_release_lock,
                desktop_transfer::desktop_transfer_export,
                desktop_transfer::desktop_transfer_import,
                desktop_transfer::desktop_transfer_import_legacy,
                app_actions::app_control_settings_get,
                app_actions::app_control_settings_set,
                app_actions::app_control_ui_resolve,
                app_actions::app_control_ui_cancel,
                app_actions::app_control_audit_tail,
                app_actions::app_control_audit_clear,
                session_plan::save_session_plan,
                session_plan::load_session_plan,
                session_plan::remove_session_plan,
                workflow::workflow_list_saved,
                workflow::workflow_get_saved,
                workflow::workflow_save_saved,
                workflow::workflow_delete_saved,
                workflow::workflow_capabilities,
                workflow::workflow_write_pending_script,
                workflow::workflow_list_script_runs,
                workflow::workflow_export_script_artifacts,
                workflow::workflow_start,
                workflow::workflow_list_runs,
                workflow::workflow_get_run,
                workflow::workflow_stop,
                workflow::workflow_resume,
                pty::pty_start,
                pty::pty_input,
                pty::pty_resize,
                pty::pty_stop,
                sessions::list_sessions,
                sessions::list_session_duplicates,
                sessions::mark_desktop_session,
                sessions::desktop_sessions_state,
                sessions::enable_desktop_only,
                sessions::delete_sessions,
                sessions::copy_session,
                sessions::session_lean_list,
                sessions::session_lean_set,
                sessions::session_usage,
                sessions::get_session_tail_state,
                session_history::get_session_history_page,
                session_history::search_session_history,
                frame_store::get_large_frame_chunk,
                prompt_index::list_session_prompts,
                transcript_output::save_transcript_output,
                info::get_omp_info,
                omp_config_dir::get_omp_config_dir_status,
                omp_config_dir::migrate_omp_config_dir,
                omp_env::check_omp_install,
                omp_env::update_omp,
                omp_env::install_omp,
                omp_env::omp_gc_preview,
                omp_env::omp_gc_apply,
                omp_env::omp_commit_generate,
                apps::open_in_app,
                apps::open_file,
                apps::pick_directory,
                apps::read_omp_blob,
                apps::open_html_export,
                apps::save_export_file,
                // 本地图片设为背景：复制进应用自管目录，让 asset 协议 scope 覆盖它
                wallpaper::import_wallpaper,
                // 主窗口背景材质（不透明 / 透明 / Windows 亚克力）
                window_material::set_window_material,
                // 拖入的图片在 Tauri 下只有路径（HTML5 drop 被拦截），读成 base64 才能走多模态
                image_files::read_image_file,
                // 粘贴的文件只有剪贴板 CF_HDROP 里有路径（WebView2 的 File.path 恒为 null）
                clipboard_files::clipboard_file_paths,
                usage::get_usage_stats,
                perf::app_perf_snapshot,
                perf::omp_daemon_units,
                capabilities::list_capabilities,
                capabilities::save_subagent,
                capabilities::delete_subagent,
                capabilities::set_subagent_enabled,
                capabilities::set_subagent_model_override,
                capabilities::save_mcp_server,
                capabilities::delete_mcp_server,
                capabilities::set_mcp_enabled,
                capabilities::set_mcp_session_override,
                capabilities::probe_mcp_server,
                capabilities::save_skill,
                capabilities::skill_list_files,
                capabilities::skill_write_file,
                capabilities::skill_restore_backup,
                capabilities::read_capability_file,
                capabilities::delete_skill,
                capabilities::set_skill_enabled,
                capabilities::set_resource_enabled,
                capabilities::delete_resource,
                capabilities::save_command,
                capabilities::save_hook,
                capabilities::save_tool,
                context_files::list_context_files,
                context_files::list_context_backups,
                context_files::read_context_backup,
                context_files::restore_context_backup,
                context_files::prune_context_backups,
                file_search::search_project_files,
                file_search::list_project_dir,
                file_search::read_project_file,
                file_search::write_project_file,
                evolution::evolution_status,
                evolution::evolution_scan,
                evolution::evolution_set_enabled,
                evolution::evolution_set_auto_enabled,
                evolution::evolution_auto_state,
                evolution::evolution_auto_scan,
                evolution::evolution_auto_apply,
                evolution::evolution_blocklist,
                evolution::evolution_block,
                evolution::evolution_unblock,
                evolution::evolution_delete_suggestion,
                evolution::evolution_disable,
                evolution::evolution_enable,
                evolution::evolution_list_suggestions,
                evolution::evolution_save_suggestions,
                evolution::evolution_apply,
                evolution::evolution_reject,
                evolution::evolution_preview_ttsr,
                evolution::evolution_promote_ttsr,
                git::git_status,
                git::git_branches,
                git::git_log,
                git::git_commit_files,
                git::git_stage,
                git::git_discard,
                git::git_checkpoint_snapshot,
                git::git_checkpoint_preview,
                git::git_checkpoint_rewind,
                git::git_checkpoint_chain,
                git::git_checkpoint_record_rewind,
                git::git_checkpoint_drop_rewind,
                git::git_diff,
                git::git_branch_changes,
                git::git_commit,
                git::git_create_branch,
                git::git_switch_branch,
                git::git_checkout_remote_branch,
                git::git_pull,
                git::git_push,
                git::git_fetch,
                git::git_init,
                git_install::install_portable_git,
                git::git_branch_delete,
                git::git_worktree_list,
                git::git_worktree_create,
                git::git_worktree_remove,
                git::git_operation,
                context_files::save_context_file,
                context_files::snapshot_context_file,
                bili_status::read_bili_status,
                plugins::list_plugins,
                plugins::list_plugin_marketplaces,
                plugins::list_marketplace_plugins,
                plugins::plugin_install,
                plugins::plugin_uninstall,
                plugins::plugin_set_enabled,
                plugins::plugin_upgrade,
                plugins::plugin_marketplace_add,
                plugins::plugin_marketplace_remove,
                plugins::plugin_marketplace_update,
                plugins::plugin_features,
                plugins::plugin_set_features,
                plugins::plugin_doctor,
                plugins::plugin_doctor_fix,
                plugins::plugin_check_updates,
                skill_security::skill_security_state,
                cc_safety_net::cc_safety_net_state,
                cc_safety_net::cc_safety_net_open_gui,
                cc_safety_net::cc_safety_net_create_proposal,
                skill_security::skill_security_scan_plugin,
                skill_security::skill_security_release,
                skill_security::skill_security_repair_prompt,
                skill_security::plugin_source_audit,
                skill_security::plugin_source_verify,
                skill_security::skill_repair_run,
                skill_security::skill_repair_rollback,
                market::market_skill_search,
                market::market_skill_preview,
                market::market_skill_deep_scan,
                market::market_skill_install,
                market::market_mcp_search,
                market::market_mcp_preview,
                market::market_mcp_install,
                market::market_sources_get,
                market::market_sources_set,
                npm_i18n::npm_descriptions_translate,
                npm_i18n::npm_translations_get,
                skill_catalog::skill_catalog_get_patch,
                skill_catalog::skill_catalog_set_patch,
                skill_catalog::project_stack_analyze,
                models::read_models_config,
                models::save_models_provider,
                models::delete_models_provider,
                models::list_omp_models,
                models::test_provider_connection,
                models::probe_model_health,
                models::import_provider_config,
                models::export_models_config,
                apps::open_url,
                models::import_models_config,
                models::list_provider_models,
                zcode_proxy::zcode_proxy_info,
                minimax_code_auth::minimax_code_login_start,
                minimax_code_auth::minimax_code_login_poll,
                minimax_code_auth::minimax_code_auth_status,
                openrouter::lookup_model_metadata,
                openrouter::openrouter_catalog_status,
                omp_config::read_omp_config,
                omp_config::save_omp_config,
                omp_config::write_omp_config_raw,
                omp_config::list_omp_config_entries,
                omp_config::save_omp_config_entries,
                speech_model::prepare_dictation_model,
                speech_model::restart_dictation_worker,
                system::autostart_enabled,
                system::autostart_set,
                proxy::proxy_settings_get,
                proxy::proxy_settings_set,
                proxy::proxy_test_connection,
                http::http_fetch_text,
                telemetry::telemetry_get,
                telemetry::telemetry_set,
                telemetry::telemetry_acknowledge,
                telemetry::telemetry_record_error,
                telemetry::telemetry_health_note,
                logging::app_log_dir,
                logging::app_log_settings,
                logging::app_log_tail,
                logging::set_log_retention,
                logging::remote_client_log,
                log_export::diagnostics_preview,
                log_export::export_diagnostics,
                app_update::fetch_releases_page,
                app_update::download_app_update,
                app_update::install_app_update,
                quota::quota_sources_get,
                quota::quota_sources_set,
                quota::quota_query_test,
                quota::quota_default_script,
                quota::quota_script_vars,
                quota::quota_refresh_all,
                quota::quota_login_profile,
                quota::auth_flow::quota_auth_flows,
                quota::auth_flow::quota_auth_session_status,
                quota::auth_flow::quota_auth_session_clear,
                quota::zcode_reset::zcode_reset_status,
                quota::zcode_reset::zcode_reset_use,
                quota::zcode_reset::zcode_reset_idempotency_key,
                quota::minimax_reset::minimax_reset_status,
                quota::minimax_reset::minimax_reset_use,
                quota::minimax_credit::minimax_credit_status,
                quota::minimax_credit::minimax_credit_set_fallback,
                // z.ai 站 OAuth 登录 → 兑换 zcode-api-key（智谱活动套餐投放所在平面）
                quota::zai_oauth::zai_oauth_start,
                quota::zai_oauth::zai_oauth_poll,
                quota::zai_oauth::zai_auth_status,
                auth_capture::open_login_capture,
                auth_capture::account_token_status,
                auth_capture::login_capture_profiles_get,
                auth_capture::login_capture_profiles_set,
                broadcast_quota,
                desktop_activity::desktop_activity_show,
                desktop_activity::desktop_activity_latest,
                desktop_activity::desktop_activity_hide,
                desktop_notice::desktop_notice_update,
                desktop_notice::desktop_notice_latest,
                desktop_notice::desktop_notice_hide,
                desktop_notice::desktop_notice_open,
                desktop_notice::desktop_notice_dismiss,
                float::float_ball_set,
                pet::pet_set,
                pet::pet_open_menu,
                pet::pet_sheet_fetch,
                pet::pet_cache_load,
                pet::pet_manifest,
                pet::pet_cache_list,
                pet::pet_cache_remove,
                pet::pet_cache_import,
                float::show_float_panel,
                float::hide_float_panel,
                float::close_float_panel,
                float::float_panel_reposition,
                float::float_open_menu,
                float::toggle_float_panel_pin,
                float::float_panel_pinned,
                float::last_quota,
                float::ball_enter,
                float::ball_leave,
                windows_terminal::read_windows_terminal_font,
                remote::remote_snapshot,
                remote_host::remote_host_list,
                remote_host::remote_host_save,
                remote_host::remote_host_remove,
                remote_host::remote_host_probe,
                remote_host::remote_host_list_dirs,
                remote_host::remote_path_resolve,
                remote_host::remote_host_import_ssh_config,
                remote_host::remote_host_fingerprint,
                remote_host::remote_host_trust,
                remote_fs::remote_file_read,
                remote_fs::remote_file_write,
                remote_fs::remote_search_files,
                remote_fs::remote_git_status,
                remote_fs::remote_git_diff,
                remote_fs::remote_sessions_list,
                hermes::hermes_config_get,
                hermes::hermes_config_save,
                hermes::hermes_gateway_attach,
                hermes::hermes_gateway_disconnect,
                remote::remote_update_config,
                remote::remote_set_enabled,
                remote::remote_refresh,
                remote::remote_publish_index,
                remote::remote_set_code,
                remote::remote_reset_enrollment,
                remote::remote_set_models_sync_enabled,
                remote::remote_set_models_sync_key,
                remote::remote_models_pull,
                remote::remote_models_push,
                remote::remote_set_session_sync_enabled,
                remote::remote_set_session_sync_key,
                remote::remote_session_list,
                remote::remote_session_push,
                remote::remote_session_pull,
                remote::session_lease_probe,
                remote::remote_cmd_send,
                omp_session_timeline::read_omp_session_timeline,
                git::git_remote_url,
                show_main_window,
                notify_sound::play_done_sound,
                app_restart,
            ],
        ))
        .build(tauri::generate_context!())
        .expect("OMP Desktop 启动失败")
        .run(|app, event| {
            // 退出前清场：Windows 上杀掉 GUI 父进程不会带走 cmd/omp/PTY 子进程，
            // 不显式 tree-kill 就会留下孤儿（还占着管道与 CPU）。托盘「退出」走的是
            // app.exit(0)、「重启」走的是 request_restart()，都会到这里，
            // 所以两条退出路径都被兜住。
            // ExitRequested 与 Exit 都处理：kill_all 对空注册表是空操作，重复调用无害。
            match event {
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                    workflow::interrupt_all(app, app.state::<workflow::WorkflowRuntime>().inner());
                    agent::kill_all(app);
                    hermes::kill_all(app.state::<std::sync::Arc<hermes::HermesTunnels>>().inner());
                    pty::kill_all(app);
                }
                _ => {}
            }
            // 存活标记只在**真正退出**时删：RunEvent::Exit 是「进程即将结束」的
            // 最后一次回调，ExitRequested 还可能被 prevent_exit 拦下（那就不算退出）。
            // 被强杀 / 崩溃时这里根本不会执行 —— 标记残留，下次启动据此报异常退出。
            // 用引用匹配：RunEvent 只 derive 了 Debug，匹配会把它移走。
            if matches!(&event, tauri::RunEvent::Exit) {
                app_state::release_writer();
                manual_qa_runtime::remove(app);
                telemetry::shutdown();
                if let Ok(log_dir) = app.path().app_log_dir() {
                    crash_marker::mark_clean_exit(&log_dir);
                }
            }
        });
}
