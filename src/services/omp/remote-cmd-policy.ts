/**
 * 远程命令代理的白名单（全功能 Web 端 → 桌面端执行的三档分级）。
 *
 * 命令代理 = 远程浏览器可以驱动桌面端的大部分能力，等价于把 200+ 个
 * tauri 命令暴露到房间密钥之后。分级因此是安全边界而不是功能开关：
 *
 * - `read`  —— 只读命令，view 档（只读房间）也放行；
 * - `write` —— 写与动作，control 档（可控制房间）才放行；
 * - `deny`  —— 永不放行：任意文件读取、凭据整包进出、软件安装、
 *   不可逆仓库操作、桌面窗口操控、远程子系统自身（防递归代理）。
 *
 * 执行判定由 Rust `remote/cmd_policy.rs` 强制执行，与这里的规则逐项对照测试。
 * 本文件保留用于展示、诊断与前端单测；远程端不需要知道这张表。
 */

/** 命令分级。 */
export type RemoteCmdLevel = 'read' | 'write' | 'deny'

/**
 * 校验结果：拒绝时带可直接展示的原因。
 *
 * `level` 是分类结果，随成功与失败一起返回——调用方（remote-host）要靠它
 * 决定「要不要记幂等收据」「审计行记什么档」，让它自己再 classify 一次
 * 等于把同一件事算两遍，还容易两边走岔。
 */
export type RemoteCmdVerdict =
  | { ok: true; level: 'read' | 'write' }
  | { ok: false; reason: string; level: 'read' | 'write' | 'deny' }

/** 永不放行的命令。理由按组写在各行注释里，审查时按组过。 */
const DENY: Record<string, true> = {
  // 软件安装与自更新：远程触发会在桌面端落盘执行安装包
  'install_portable_git': true,
  'update_omp': true,
  'install_omp': true,
  'download_app_update': true,
  'install_app_update': true,
  'open_project_preview': true,
  'autostart_set': true,
  // 迁移 omp 配置目录：会搬动用户整个 ~/.omp 并改文件系统联接，远程端无权触发
  'migrate_omp_config_dir': true,
  // origin.txt 由前端往返，备份目录一旦可写就会把备份内容复制到任意绝对路径。
  'skill_repair_rollback': true,
  // 任意文件/剪贴板读取：base64 回传等于把桌面磁盘内容外泄的通道
  'read_image_file': true,
  'clipboard_file_paths': true,
  // 项目文件预览：与 read_image_file 同级——cwd 与 path 都由远程端给，
  // 能读到**任意路径**的文本文件内容（2 MB）。远程端并没有文件树界面，
  // 这条命令在远程侧毫无用途，暴露的只是越权读取面，必须 deny。
  'read_project_file': true,
  // 项目文件写回：与 read_project_file 同一套路径参数（cwd + path 都由远程端给），
  // 远程端没有编辑器界面，放行等于开放任意文件写入，必须 deny。
  'write_project_file': true,
  // 会话文件尾部探测：路径由调用方给，返回「文件是否存在 + 最后一条消息形态」，
  // 是任意路径只读侧信道；远程端的未完成会话状态由桌面端下发，无需本地探测。
  'get_session_tail_state': true,
  // 会话历史分页/搜索与大帧分块：参数含本地会话文件路径或临时令牌，只服务本机桌面端
  'get_session_history_page': true,
  'search_session_history': true,
  'get_large_frame_chunk': true,
  // 会话级精简标记：桌面侧会话元数据（session-lean.json），只服务本机欢迎页/重开；
  // 远程端没有精简模式开关，也不该改本机会话的启动参数。
  'session_lean_list': true,
  'session_lean_set': true,
  // 保存导出文件（图表 SVG/PNG）：路径来自桌面保存对话框，远程端无法安全给落点
  'save_export_file': true,
  // 通用 HTTP 抓取：借桌面端探内网的 SSRF 面
  'http_fetch_text': true,
  // CC Safety Net：打开本机 GUI、读取本机策略与生成授权提案均无远程用途
  'cc_safety_net_state': true,
  'cc_safety_net_open_gui': true,
  'cc_safety_net_create_proposal': true,
  // 应用控制内部命令：只服务桌面进程内的动作桥、确认弹窗与状态文件同步，远程端无权驱动
  'app_state_status': true,
  'app_state_load': true,
  'app_state_save': true,
  'app_state_migrate_legacy': true,
  'app_state_release_lock': true,
  // 人格、记忆与欢迎草稿可包含本机会话内容，共享数据桥仅桌面本地可用
  'desktop_transfer_export': true,
  'desktop_transfer_import': true,
  'desktop_transfer_import_legacy': true,
  'app_control_settings_get': true,
  'app_control_settings_set': true,
  'app_control_ui_resolve': true,
  'app_control_ui_cancel': true,
  'app_control_audit_tail': true,
  'app_control_audit_clear': true,
  // 遥测开关与状态仅桌面本地可用，远程端不能读取安装标识或修改隐私设置
  'telemetry_get': true,
  'telemetry_set': true,
  'telemetry_acknowledge': true,
  'telemetry_record_error': true,
  'telemetry_health_note': true,
  // 诊断包含本地日志与遥测健康状态，仅桌面反馈弹窗可读取/导出
  'diagnostics_preview': true,
  'export_diagnostics': true,
  // 模型可用性探测：会真的向供应商发一次最小 completion（消耗额度），
  // 且只服务于桌面端会话的自动恢复；远程端不该触发。
  'probe_model_health': true,
  // 供应商配置整包进出（含全部 apiKey）
  'export_models_config': true,
  'import_models_config': true,
  'import_provider_config': true,
  // 配额「变量」弹窗：返回值是明文 API Key / 登录 token / 完整请求头
  'quota_script_vars': true,
  // 试查询：Rust 侧 includeTrace 为真时同样返回原始响应与请求头（含明文
  // Authorization）。渲染层恒传 false，但远程端可自行构造参数——必须 deny。
  'quota_query_test': true,
  // 配额登录器：账号密码是比 API Key 更敏感的凭据，且这三条命令的入参
  // 或返回值直接带它（status 吃整条 QuotaSource，含 accountPassword）
  'quota_auth_session_status': true,
  'quota_auth_session_clear': true,
  // 本地听写模型准备：会在桌面端下载约 250 MB 文件并执行包管理器安装；
  // 远程端没有麦克风也没有本地听写界面，放行只会变成一个下载/安装入口
  'prepare_dictation_model': true,
  'restart_dictation_worker': true,
  // 不可逆仓库操作
  'git_push': true,
  'git_discard': true,
  // 会话检查点会写仓库 ref / 直接改工作区文件，只允许桌面本地执行
  'git_checkpoint_snapshot': true,
  'git_checkpoint_preview': true,
  'git_checkpoint_rewind': true,
  'git_checkpoint_chain': true,
  'git_checkpoint_record_rewind': true,
  'git_checkpoint_drop_rewind': true,
  // 桌面窗口 / 小窗 / 桌宠 / 提示音：远程端没有这些界面，操控无意义
  'open_html_export': true,
  // 用系统默认关联程序打开本机文件：远程端点完看不到任何结果，且默认
  // 关联程序对脚本/程序等价于执行——只留给桌面端渲染层
  'open_file': true,
  'show_main_window': true,
  'play_done_sound': true,
  // 重启桌面应用会杀掉正在服务远程的那台机器（含当前连接）
  'app_restart': true,
  'float_ball_set': true,
  'float_open_menu': true,
  'show_float_panel': true,
  'hide_float_panel': true,
  'close_float_panel': true,
  'float_panel_reposition': true,
  'toggle_float_panel_pin': true,
  'float_panel_pinned': true,
  'last_quota': true,
  'ball_enter': true,
  'ball_leave': true,
  'pet_set': true,
  'pet_open_menu': true,
  'pet_sheet_fetch': true,
  'pet_cache_load': true,
  'pet_manifest': true,
  'pet_cache_list': true,
  'pet_cache_remove': true,
  'pet_cache_import': true,
  // 桌面操作提示小窗：只存在于桌面端，远程端没有本地桌面
  'desktop_activity_show': true,
  'desktop_activity_latest': true,
  'desktop_activity_hide': true,
  // 会话提醒卡片窗：只在桌面端显示，远程端没有本地桌面
  'desktop_notice_update': true,
  'desktop_notice_latest': true,
  'desktop_notice_hide': true,
  'desktop_notice_open': true,
  'desktop_notice_dismiss': true,
  // 主窗口背景材质：远程端没有本地窗口可设置
  'set_window_material': true,
  // 远程子系统自身：改桌面端的远程配置、或经代理再发代理帧（回环）
  'remote_snapshot': true,
  'remote_update_config': true,
  'remote_set_enabled': true,
  'remote_refresh': true,
  'remote_publish_index': true,
  'remote_set_code': true,
  'remote_reset_enrollment': true,
  'remote_set_models_sync_enabled': true,
  'remote_set_models_sync_key': true,
  'remote_models_pull': true,
  'remote_models_push': true,
  'remote_set_session_sync_enabled': true,
  'remote_set_session_sync_key': true,
  'remote_session_list': true,
  'remote_session_push': true,
  'remote_session_pull': true,
  'remote_cmd_send': true,
  // 远程开发的主机与凭据只在桌面本地管理：经 relay 放行等于把房间密钥
  // 升级成服务器 SSH 通道。远端会话启动也必须本地发起。
  'remote_host_list': true,
  'remote_host_save': true,
  'remote_host_remove': true,
  'remote_host_probe': true,
  'remote_host_list_dirs': true,
  'remote_path_resolve': true,
  'remote_host_import_ssh_config': true,
  'remote_host_fingerprint': true,
  'remote_host_trust': true,
  'remote_file_read': true,
  'remote_file_write': true,
  'remote_search_files': true,
  'remote_git_status': true,
  'remote_git_diff': true,
  'remote_sessions_list': true,
  'hermes_config_get': true,
  'hermes_config_save': true,
  'hermes_gateway_attach': true,
  'hermes_gateway_disconnect': true,
  // 桌面内部流程：审批覆盖层 / 内部广播 / Web 端有自己的落盘替身
  'set_approval_overlay': true,
  'set_plan_pending': true,
  'set_session_mcp_allowed': true,
  'set_session_agent_model_overrides': true,
  'cross_session_sync_config': true,
  'broadcast_quota': true,
  'save_transcript_output': true,
  // 登录捕获流：在桌面端弹出捕获窗口并落凭据，远程触发属凭据获取面
  'open_login_capture': true,
  'login_capture_profiles_set': true,
  // 技能附件：source_path 由调用方给，复制进技能目录后又能被 read_capability_file
  // 读回——等于任意绝对路径读取通道（与 read_project_file 同级）。远程端没有本地
  // 文件选择器（pickFiles 走浏览器 input，拿到的不是绝对路径），UI 本来就用不到。
  'skill_write_file': true,
}

/** 命中了 read 前缀、但仍按 write 处理的例外。 */
const READ_PREFIX_WRITE: Record<string, true> = {
  // models.yml 回显含明文 apiKey：view 档（只读房间）也不该看到密钥，
  // control 档才放行（与「能控制 = 全权」的房间语义一致）。
  'read_models_config': true,
  // 同样回显明文凭据：配额源含解密后的账号密码与 extra_vars 里的 token
  // （quota/mod.rs 的 load_sources 解密后返回），代理设置含 password。
  'quota_sources_get': true,
  'proxy_settings_get': true,
  // config.yml 原文回传（OmpConfigSnapshot.raw）含 auth.broker.token 等明文凭据，
  // 与 read_models_config 同口径：只读房间不给看
  'read_omp_config': true,
  // 对调用方给的 baseUrl 发 GET 并回传模型清单：借桌面端出网 / 探内网的 SSRF 面
  'list_provider_models': true,
}

/**
 * 显式 write：需要控制权限才放行的写与动作命令。
 *
 * 为什么要显式列出来而不是靠「默认就是 write」：默认档是**沉默**的——
 * 新增一个命令不写任何东西，它就自动变成「拿到控制权限即可远程触发」。
 * 显式列出后，新增命令会触发 `tests/remote-cmd-coverage.test.ts` 失败，
 * 逼着人先想一遍「这个能不能远程用」。
 */
const WRITE_EXPLICIT: Record<string, true> = {
  // 会话生命周期：远程端开/停会话、发消息（会话本身由桌面端跑）
  'agent_start': true,
  'agent_send': true,
  'agent_stop': true,
  // 计划与工作流：写盘 + 起后台任务
  'save_session_plan': true,
  'load_session_plan': true,
  'remove_session_plan': true,
  'workflow_save_saved': true,
  'workflow_delete_saved': true,
  'workflow_start': true,
  'workflow_write_pending_script': true,
  'workflow_export_script_artifacts': true,
  'workflow_stop': true,
  'workflow_resume': true,
  // 交互式终端：远程端可开 PTY 并输入
  'pty_start': true,
  'pty_input': true,
  'pty_resize': true,
  'pty_stop': true,
  // 会话文件操作
  'delete_sessions': true,
  'copy_session': true,
  // 会话来源白名单：写 ~/.omp/agent/.ompdesktop/desktop-sessions.json
  'mark_desktop_session': true,
  'enable_desktop_only': true,
  // GC 清理会真删磁盘文件
  'omp_gc_apply': true,
  // 探活对任意 host:port 发起连接并以错误文案 / 耗时回传：借桌面端扫内网的 SSRF 面
  'proxy_test_connection': true,
  // 打开本机程序 / 弹原生对话框：动作发生在桌面端
  'open_in_app': true,
  'pick_directory': true,
  'open_url': true,
  // 壁纸导入：把本地图片复制进应用自管目录（写盘）
  'import_wallpaper': true,
  // 能力配置（子智能体 / MCP / 技能 / 资源 / 命令 / hook / 工具）
  'save_subagent': true,
  'delete_subagent': true,
  'set_subagent_enabled': true,
  'set_subagent_model_override': true,
  'save_mcp_server': true,
  'delete_mcp_server': true,
  'set_mcp_enabled': true,
  // 会话级 MCP 临时解禁：写用户级 mcp.json 的 enabledServers 名单（写盘）
  'set_mcp_session_override': true,
  'save_skill': true,
  'delete_skill': true,
  'set_skill_enabled': true,
  // 流程库：备份回滚会覆盖技能文件（目录与备份 id 都受 Rust 侧校验，无任意路径）
  'skill_restore_backup': true,
  'set_resource_enabled': true,
  'delete_resource': true,
  'save_command': true,
  'save_hook': true,
  'save_tool': true,
  // 上下文文件：写盘 + 覆盖 + 清理备份
  'save_context_file': true,
  'snapshot_context_file': true,
  'restore_context_backup': true,
  'prune_context_backups': true,
  // 自进化：扫描与写回 AGENTS.evolved.md
  'evolution_scan': true,
  'evolution_set_enabled': true,
  'evolution_set_auto_enabled': true,
  'evolution_auto_scan': true,
  'evolution_auto_apply': true,
  'evolution_block': true,
  'evolution_unblock': true,
  'evolution_delete_suggestion': true,
  'evolution_disable': true,
  'evolution_enable': true,
  'evolution_save_suggestions': true,
  'evolution_apply': true,
  'evolution_reject': true,
  'evolution_promote_ttsr': true,
  // git：可逆的本地动作（push / discard 已在 DENY）
  'git_stage': true,
  'git_commit': true,
  'git_create_branch': true,
  'git_switch_branch': true,
  'git_checkout_remote_branch': true,
  'git_branch_delete': true,
  'git_pull': true,
  'git_fetch': true,
  'git_init': true,
  'git_worktree_create': true,
  'git_worktree_remove': true,
  'git_operation': true,
  // 插件：安装 / 卸载会落盘并执行插件代码
  'plugin_install': true,
  'plugin_uninstall': true,
  'plugin_set_enabled': true,
  'plugin_set_features': true,
  'plugin_doctor_fix': true,
  'plugin_upgrade': true,
  'plugin_marketplace_add': true,
  'plugin_marketplace_remove': true,
  'plugin_marketplace_update': true,
  // 技能安全：修复会改插件目录
  'skill_security_scan_plugin': true,
  'skill_security_release': true,
  'skill_security_repair_prompt': true,
  'skill_repair_run': true,
  // 市场：AI 深度审查起 omp 扫描会话，安装落盘 / 写 mcp.json，来源设置写密钥文件
  'market_skill_deep_scan': true,
  'market_skill_install': true,
  'market_mcp_install': true,
  'market_sources_set': true,
  'skill_catalog_set_patch': true,
  // npm 描述翻译：会起 omp 会话烧模型额度，并写翻译缓存
  'npm_descriptions_translate': true,
  // 源码审查：audit 会把审查记录写进安检存储
  'plugin_source_audit': true,
  // 源码校验：只读
  'plugin_source_verify': true,
  // 项目技术栈分析会写缓存
  'project_stack_analyze': true,
  // 供应商配置：写 models.yml（含凭据）
  'save_models_provider': true,
  'delete_models_provider': true,
  // omp 配置
  'save_omp_config': true,
  'write_omp_config_raw': true,
  'save_omp_config_entries': true,
  // 代理设置：能改出网路径
  'proxy_settings_set': true,
  // 日志保留策略
  'set_log_retention': true,
  // 额度来源与刷新（刷新会走网络请求）
  'quota_sources_set': true,
  'quota_refresh_all': true,
  // 兑换码使用：消耗性操作
  'zcode_reset_use': true,
  'minimax_reset_use': true,
  'minimax_credit_set_fallback': true,
  // OAuth 登录流：会在桌面端拉起浏览器并落凭据
  'zai_oauth_start': true,
  'zai_oauth_poll': true,
  'minimax_code_login_start': true,
  'minimax_code_login_poll': true,
}

/** 只读前缀。与 lib.rs 命令表的命名惯例对齐（get_/list_/read_/…）。 */
const READ_PREFIXES: readonly RegExp[] = [
  /^get_/,
  /^list_/,
  /^read_/,
  /^check_/,
  /^lookup_/,
  /^probe_/,
  /^query_/,
]

/** 不符合 read 前缀、但确实只读的命令（逐个确认过无落盘副作用）。 */
const READ_EXPLICIT: Record<string, true> = {
  'autostart_enabled': true,
  'app_perf_snapshot': true,
  'omp_daemon_units': true,
  'session_usage': true,
  'desktop_sessions_state': true,
  'session_lease_probe': true,
  'app_log_dir': true,
  'app_log_settings': true,
  'app_log_tail': true,
  'read_omp_session_timeline': true,
  // 远程端只允许回传 warn/error 脱敏摘要，Rust 侧另行校验
  'remote_client_log': true,
  'zcode_proxy_info': true,
  'zcode_reset_status': true,
  'zcode_reset_idempotency_key': true,
  'minimax_reset_status': true,
  'minimax_credit_status': true,
  'minimax_code_auth_status': true,
  'zai_auth_status': true,
  'account_token_status': true,
  'login_capture_profiles_get': true,
  'openrouter_catalog_status': true,
  'quota_login_profile': true,
  'omp_gc_preview': true,
  'omp_commit_generate': true,
  'evolution_status': true,
  'evolution_auto_state': true,
  'evolution_blocklist': true,
  'evolution_list_suggestions': true,
  'evolution_preview_ttsr': true,
  'workflow_list_saved': true,
  'workflow_get_saved': true,
  'workflow_list_runs': true,
  'workflow_list_script_runs': true,
  'workflow_get_run': true,
  'workflow_capabilities': true,
  'plugin_features': true,
  // bili 本地压缩账本：只服务桌面端上下文面板，远程端无入口
  'read_bili_status': true,
  'plugin_doctor': true,
  'plugin_check_updates': true,
  'test_provider_connection': true,
  'quota_default_script': true,
  // git 只读检视
  'git_status': true,
  'git_branches': true,
  'git_log': true,
  'git_commit_files': true,
  'git_diff': true,
  'git_branch_changes': true,
  'git_remote_url': true,
  'git_worktree_list': true,
  'skill_security_state': true,
  // 项目文件树 / @ 搜索：只列文件名与路径，不读内容；远程 Web 端复用同一套
  // 工作台界面，文件树与项目可用性检查都依赖这两条。
  'search_project_files': true,
  'list_project_dir': true,
  // 技能目录文件清单（只列路径/大小/时间，不读内容）：流程库详情页用
  'skill_list_files': true,
  // 技能/命令目录内的文本预览：Rust 侧 canonicalize 后限定在能力目录与扩展名白名单
  'read_capability_file': true,
  // 其余只读但命名不带 read/list 前缀的
  'skill_catalog_get_patch': true,
  // npm 描述译文缓存：只读本地缓存文件
  'npm_translations_get': true,
  // 登录器预设 id 列表：不含任何凭据，只是「支持哪几种登录形态」
  'quota_auth_flows': true,
  'fetch_releases_page': true,
  // 市场检索与预览：预览只在 app data 的暂存区写文件，不落技能目录，也不接受外部路径
  'market_skill_search': true,
  'market_skill_preview': true,
  'market_mcp_search': true,
  'market_mcp_preview': true,
  'market_sources_get': true,
}

/** 单命令分级。纯函数，供展示与 Rust 一致性测试对照。 */
export function classifyRemoteCmd(cmd: string): RemoteCmdLevel {
  if (DENY[cmd] === true) return 'deny'
  if (READ_PREFIX_WRITE[cmd] === true) return 'write'
  if (READ_EXPLICIT[cmd] === true) return 'read'
  if (READ_PREFIXES.some((prefix) => prefix.test(cmd))) return 'read'
  // 显式 write 表命中与否都是 write——写进表里是为了「新增命令必须被看见」
  // （tests/remote-cmd-coverage.test.ts 盯着这张表），不是行为差异
  return 'write'
}

/**
 * 档位校验：view 房间只放行 read；control 房间放行 read + write；deny 恒拒。
 * 未知命令（不在任何表里）按 write 处理——新命令默认需要控制权限，
 * 宁可首版被拒再补表，也不默认放行。
 */
export function remoteCmdAllowed(cmd: string, viewOnly: boolean): RemoteCmdVerdict {
  const level = classifyRemoteCmd(cmd)
  if (level === 'deny') {
    return { ok: false, reason: `命令 ${cmd} 不允许远程执行`, level }
  }
  if (level === 'write' && viewOnly) {
    return { ok: false, reason: `命令 ${cmd} 需要可控制权限（当前链接是只读的）`, level }
  }
  return { ok: true, level }
}

/**
 * 远程端可订阅的事件通道白名单（Rust 的 event_subscribe 强制过滤）。
 *
 * `omp-frame` 特意排除：Rust 已经把会话帧走 data 通道逐帧转发，远程端
 * 的事件源直接从 data 流适配（见 mobile/cmd-bridge.ts），经事件再推一遍
 * 等于同一帧传两次。日志 / 退出 / PTY 流低频，走事件转发。
 *
 * `remote://` 下只放行长命令回执（`remote://cmd:<reqId>`）。其余都是桌面内部
 * 事件，其中 `remote://status` 的载荷带着注册码、设备密钥与同步口令——
 * `remote_snapshot` 命令已 deny，事件订阅不能成为它的旁路。
 */
const EVENT_CHANNELS: readonly RegExp[] = [/^omp-(log|exit)$/, /^remote:\/\/cmd:/, /^pty-(output|exit)$/]

/**
 * 只给 control 档的通道：PTY 输出是人手敲进终端的一切（命令、粘贴的密钥、
 * `cat ~/.ssh/id_rsa` 的结果）。只读房间没有终端界面，放行等于让一条只读
 * 链接把所有 tab 的终端内容都读走——事件订阅不经过命令白名单，必须在这里拦。
 */
const CONTROL_ONLY_CHANNELS: readonly RegExp[] = [/^pty-(output|exit)$/]

export function remoteEventChannelAllowed(channel: string, viewOnly = false): boolean {
  if (!EVENT_CHANNELS.some((pattern) => pattern.test(channel))) return false
  if (viewOnly && CONTROL_ONLY_CHANNELS.some((pattern) => pattern.test(channel))) return false
  return true
}
