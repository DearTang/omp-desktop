# 应用控制接口（app_* 工具）

桌面端内嵌的 omp 会话可以直接操作应用：定时任务、项目、会话、流程库技能、供应商与模型，
并通过动作注册表扩展更多域。本文件是能力建设规范与实现说明。

## 1. 长期准则

1. **界面上能做的操作，模型经动作层也能做**，除非属于下面的不开放清单。
2. 新增一个界面可操作功能时，必须同批提供动作（在 `app_actions.rs` 注册并实现领域命令）
   或在不开放清单登记理由；界面不允许成为某功能的唯一实现。
3. 业务实现只有一份：界面与动作层调用同一组领域命令/共享模块，不在动作层另写一套。
4. 动作是唯一授权点：模型走扩展工具或 bash 直调本地桥端点，都经过同一套参数校验、
   风险分级、确认策略与审计。
5. 密钥与敏感原文永不经模型：读取返回脱敏视图，写入密钥由桌面原生输入框收集。
6. 动作不是文件工具的替代边界：模型自带的读写文件 / shell 工具仍可直接改 `~/.omp`
   下的配置与技能目录。动作层保证的是界面语义、校验、确认与审计，不宣称拦住文件工具。

## 2. 结构

| 层 | 位置 | 职责 |
|---|---|---|
| 动作注册表 | `src-tauri/src/app_actions.rs` | 声明动作、参数 schema、风险、确认策略、生效时机；校验、授权、确认、长任务、审计、能力目录 |
| 领域实现 | `src-tauri/src/app_domain.rs` | 各域动作读写状态文件与调用既有命令 |
| 状态文件 | `src-tauri/src/app_state.rs` | `~/.omp/agent/.ompdesktop/state/<domain>.json`，schemaVersion、跨进程写锁、迁移、备份 |
| 本地桥 | `src-tauri/src/app_bridge.rs` | `127.0.0.1:0` + 随机 Bearer Token；POST `/capabilities` `/call` `/job` |
| 扩展 | `src-tauri/src/ompdesktop_app_control.js` | 注册 `app_capabilities`、`app_call`、`app_job` 与 12 个高频类型化工具 |
| 主窗弹窗 | `src/components/AppControlDialog.vue` | 确认 / 密钥输入 / 活跃会话检查（静默）的往返宿主 |
| 前端同步 | `src/services/omp/app-state.ts` | 旧 localStorage 一次性迁移、文件加载、变更事件刷新、本地修改去抖写回 |

## 3. 动作声明

每个动作声明：`id`（`域.动作`）、`domain`、`title`、`description`、`risk`、
`sensitive`（敏感写）、`sensitive_read`（敏感读）、`long_running`、`effect`
（`immediate` / `new_session` / `requires_restart`）与 `params`。

- `risk = read`：默认直接执行；`sensitive_read` 时需确认。
- `risk = write`：普通档（`always-ask` / `write` / 未知）逐次桌面确认；`yolo`
  （完全访问）免确认；`sensitive = true` 的任何档位都确认。
  敏感写包括：凭据、供应商与模型配置、omp 全局配置、插件安装卸载、技能删除、
  自动切换与降级规则。
- `risk = destructive`：任何档位都确认（永久删除）。
- `risk = admin`：默认禁用；设置开启后每次确认（更新安装、结束进程、改代理与远程主机）。
- 长任务动作确认后立即返回 `jobId`，用 `app_job` 查询；`effect` 随结果返回。

## 4. 安全边界

- 本地桥仅绑定 `127.0.0.1` 随机端口，Token 每进程随机；Token 经环境变量传给 omp
  子进程，模型 bash 可读到，因此桥不把 Token 当授权边界——每个动作仍过校验、档位与确认。
- 设置页「应用接口」三开关：总开关（关闭时不挂载扩展且桥拒绝）、写开关（关闭时只留
  只读）、admin 开关（默认关）。
- 所有调用追加写入 `state/audit.jsonl`（5MB 轮转），参数经脱敏（含 key/secret/token/
  password/authorization 的键替换为 `***`，字符串截 200 字符）。
- 挂载范围：仅桌面普通会话。排除定时任务（`sched-`）、工作流内部会话、跨项目派生
  （depth>0）、SSH 远端会话、远程控制（relay）发起的会话（前端 `remote-host.ts` 传
  `disableAppControl`）。子代理与父会话同进程可能继承工具，写操作靠确认策略兜底。
- 会话实时操作（发送消息、停止、审批回应、切换模型）依赖主窗持有进程，本阶段不提供
  跨实例路由；主窗离线时明确拒绝，不重复起进程。

## 5. 状态文件与迁移

- 域：`schedules`、`projects`、`flow-library`、`settings`；文件统一
  `{ "schemaVersion": 1, "data": <前端状态对象> }`，原子替换写入。
- 启动时前端把 `ompdesktop-schedules` / `ompdesktop-projects` / `ompdesktop-flow-library`
  原始值交 `app_state_migrate_legacy`；目标文件存在则跳过，迁移前备份到
  `state/legacy-backup/<domain>.json`。迁移后单向文件真相，不双写 localStorage。
- 迁移失败或只读锁时退回旧 localStorage 继续工作并在设置页显示真相来源；
  状态文件损坏时另存 `<domain>.corrupt-<ts>.json` 后报错，不静默清空。
- 正式版与测试版共享状态目录：启动抢 `writer.lock`（记录 pid），另一版本在跑时
  后启动者进入只读模式并提示；退出时释放。

## 6. 主窗执行动作（uiAction）

必须在 WebView / 运行中会话里完成的操作（实时会话控制、提示词/人格库）由 Rust 在
授权与确认通过后，经 `app-control-ui-request`（kind=uiAction）交给主窗白名单执行器
`src/services/omp/app-ui-actions.ts`，结果经 `app_control_ui_resolve` 回传。

- 白名单动作：`sessions.active.list` / `send` / `stop` / `set_model` /
  `set_thinking` / `set_mode` / `rename` / `branch` / `fork` / `export_html` /
  `continue`、`sessions.copy` / `sessions.memories.bind`、`sessions.queue.list` /
  `enqueue` / `update` / `remove` / `clear`、`sessions.sync.state` / `configure` /
  `remote_list` / `push_project` / `pull`，`memories.list` / `save` / `delete` /
  `clear_project`、`guardrails.save` / `delete`，`prompts.list` / `save` / `delete`，
  `personas.list` / `save` / `delete` / `set_enabled` / `set_active`，
  `autoswitch.list` / `save` / `delete` / `set_enabled` / `clear_logs`，
  `settings.get` / `settings.patch`（白名单字段，含降级链与分档，按敏感写处理），
  `appearance.get` / `patch`、`shortcuts.get` / `set`、`flows.run_entry`。
- 只有主窗在线且持有目标会话 tabId 时可用；找不到会话直接报错，不另起进程。
- 命令 DTO 在 `app_actions.rs` 声明并复用同一套授权/确认/审计。

## 7. 不开放清单

- 读取或输出明文密钥、Token、验证码、OAuth 流程与密码（只返回脱敏视图/状态）。
- **凭据类配置的写入**：供应商 API Key、模型/会话同步密钥、配额源凭据、代理密码只能经
  界面表单或原生密钥输入框（`requiresSecret`）填写，不接受模型参数传入。
- **工具审批与问答 UI 的回应**：审批（工具授权）与问答提示只能由真人操作，模型不能替
  用户批准工具调用或自动答复。
- **供应商账号登录 / OAuth 登录流程**：必须真人在界面或浏览器完成。
- 远程控制连接链接与二维码；同步密钥。
- 交互式终端键入（已有 shell 工具）。
- 卸载或结束桌面进程、系统级安装、登录页拉起。
 - **会话级精简模式的创建开关与启动参数**：属于桌面端欢迎页的会话启动选项，与具体项目/会话进程及本地标记文件
   （`session-lean.json`）绑定，已有会话不可切换，也不参与跨端同步/导入；动作层不代用户新建、切换或伪造精简参数，
   避免绕过用户对会话启动方式的显式选择。
- **会话内后台工作流的进度镜像**：只读展示（消息流进度卡/任务面板子智能体/输入栏与侧栏运行态），
  无控制动作；运行生命周期由模型脚本或工作流中心管理，动作层不提供启动、停止或修改。
- **billion-context 会话压缩账本的展示与运行 `/acp`**：上下文容量面板的「上下文压缩」小节只读展示
  插件账本（压缩块数 / 净省 tokens / 上下文占比），读取走桌面端只读命令 `read_bili_status`（远程端 deny）；
  「运行 /acp」按钮复用现有斜杠命令通道发到当前会话，不新增动作，也不代用户修改压缩配置。

## 8. 新增动作检查表

1. 在 `app_actions.rs` 注册声明（含参数 schema、风险、生效时机）。
2. 在 `app_domain.rs` 实现 handler，复用既有领域命令或抽共享实现，失败保持原状态。
3. 若涉及业务逻辑只在前端组件里：先抽成共享命令，再登记动作。
4. 写操作确认策略：普通写默认走档位确认；敏感写标 `sensitive = true`；不可逆标
   `destructive`；系统级标 `admin`。
5. 读取返回脱敏视图；密钥不进参数/返回/日志。
6. 更新 `docs/app-control-matrix.md` 与测试；新命令在 `remote-cmd-policy.ts` 与
   `src-tauri/src/remote/cmd_policy.rs` 定档（应用控制内部命令一律 deny）。
