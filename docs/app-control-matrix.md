# 应用控制能力覆盖矩阵

原则：界面上能做的操作都应经动作层可调用；本表记录每个界面域的当前覆盖状态。
未覆盖项在对应阶段开工前补齐逐动作清单并更新本表。已实现的动作以
`src-tauri/src/app_actions.rs` 注册表为准（`app_capabilities` 只列当前会话可用的）。

状态说明：✅ 已接入动作层；🚧 框架就绪、域待接入；❌ 固定不开放（见 `app-control.md`）。

| 界面域 | 当前状态 | 已接入动作 | 计划阶段 |
|---|---|---|---|
| 定时任务 | ✅ | `schedules.list` / `schedules.save` / `schedules.delete` / `schedules.run` | Phase 0 |
| 项目 | ✅ | `projects.list` / `projects.register` / `projects.update` / `projects.archive` / `projects.restore` / `projects.delete` | Phase 0 |
| 会话归档与清理 | ✅ | `sessions.list` / `sessions.open` / `sessions.archive` / `sessions.restore` / `sessions.delete` | Phase 0 |
| 流程库（技能类） | ✅ | `flows.list` / `flows.save`（技能正文复用 `save_skill`） | Phase 0 |
| 供应商与模型 | ✅ | `providers.list` / `providers.save` / `providers.delete` / `models.list` / `models.set_roles` | Phase 0 |
| 技能与命令清单 | ✅（只读） | `skills.list` | Phase 2 补齐写操作 |
| 工作台会话实时操作 | ✅ | `sessions.active.*`（含 branch / fork / export_html / continue）、`sessions.copy`、`sessions.queue.*`、`sessions.sync.*`、`memories.*` / `guardrails.*` / `sessions.memories.bind`；审批回应不开放 | 审批/问答回应仅真人；同步与队列仅在主窗在线可用 |
| 流程库全类型（命令/工作流/草稿审核） | ✅ | 技能保存、`flows.run_entry`、`flows.dismiss`、`flows.drafts.list` / `save` / `delete`；工作流定义经 `workflows.*` 管理 | workflow/schedule 条目由对应动作执行 |
| 技能管理 | ✅ | `capabilities.list`、`skills.list` / `read` / `delete` / `set_enabled` / `rollback` / `files` / `file.copy`、`flows.save`、`market.skills.search` / `preview` / `install`、`skills.security.state` / `scan_plugin` / `release` / `repair_prompt`、`skills.repair.run` / `rollback` | — |
| 命令 / 钩子 / 自定义工具 | ✅ 部分 | `commands.save`、`hooks.save`、`tools.save`、`resources.read` / `delete` / `set_enabled`（清单经 `capabilities.list`） | 暂未提供历史备份回滚单列动作（仍走设置界面） |
| 提示词 / 人格 | ✅ 部分 | `prompts.list` / `save` / `delete`、`personas.list` / `save` / `delete` / `set_enabled` / `set_active`（主窗 uiAction） | 内置条目排序、业务类型管理与专家团编辑仍走界面（矩阵已知残留） |
| 子智能体 / MCP | ✅ | `subagents.save` / `delete` / `set_enabled` / `set_model`、`mcp.save` / `delete` / `set_enabled` / `probe`（返回 tools）/ `set_session_override`（清单经 `capabilities.list`） | env/headers 密钥必须设置页填写 |
| 动态工作流定义与运行控制 | ✅ | `workflows.*`（含 capabilities / script_runs / export_artifacts）、`flows.run_entry` | — |
| 项目上下文文件 / 自进化建议 | ✅ | `context.*`、`evolution.*`（含 auto_state / set_auto_enabled / auto_scan / auto_apply / blocklist / block / unblock / delete）、`memories.clear_project` | — |
| 供应商登录态、配额、模型同步、自动切换、自动重试、降级链 | ✅ | `quota.refresh` / `quota.sources.list`（脱敏）、`models.sync.set_enabled` / `pull` / `push`、`sessions.sync.enabled_set`、`autoswitch.*`、`settings.get` / `patch`（含 customFallbackChain / compactTiers） | 供应商账号登录与同步密钥/配额凭据编辑仅真人界面操作 |
| omp 全局配置与 GC、用量 | ✅ | `config.read` / `patch` / `entries.list` / `entries.set`、`models.set_roles`、`omp.info` / `check` / `gc.preview` / `gc.apply`、`usage.get`、`system.migrate_config_dir` | 凭据键禁止经模型写入 |
| 代理 / 日志 / 远程主机/外观/终端/快捷键/自启动 | ✅ | `proxy.status` / `proxy.set`、`logs.*`、`remote_hosts.*`、`system.autostart_get` / `set`、`system.migrate_config_dir`、`telemetry.get` / `set`、`appearance.get` / `patch`、`shortcuts.get` / `set` | 代理密码/云同步密钥仍只走原生输入或界面 |
| 插件与市场 | ✅ | `plugins.*`（含升级/体检/features/market）、`market.skills.search` / `preview` / `install`、`skills.security.*` | MCP 市场安装未接入 |
| 桌面壳（窗口/托盘/悬浮球/桌宠/自启动/更新） | ✅ | `window.show_main` / `float_ball` / `pet` / `activity_show`、`system.autostart_get/set`、`app.restart`、`app.update.download` / `install`、`omp.update` / `install` | 托盘菜单为固定实现，无用户可配界面 |
| 读取明文密钥、模型替用户批准审批/问答、远程控制链接与二维码、同步密钥、交互式终端键入、登录/OAuth、卸载/结束进程、系统级安装 | ❌ | — | 不开放 |
| 文件读写、搜索、Git、shell、浏览器 | ❌（模型专属工具已有等价能力） | — | 不重复建模 |

## 说明

- Phase 0 状态迁盘后，界面 store 作为文件视图：`app-state.ts` 启动迁移、加载、
  订阅 `app-state-changed`，本地修改去抖写回。业务副作用（归档/彻底删除/回收站/
  技能保存/模型写盘）复用既有领域命令。
- 未覆盖域不是「已支持」：`app_capabilities` 只会返回已注册动作，模型不会看到不存在的动作；
  新增域按 `docs/app-control.md` 第 7 节检查表接入。
