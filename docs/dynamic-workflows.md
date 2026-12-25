# 动态工作流（ompDesktop）

桌面端把「图形化 DAG」编译成动态工作流 JavaScript，交给 omp 会话里的
`@quintinshaw/pi-dynamic-workflows` 插件后台执行；运行记录与产物由桌面端读取与落盘。
本文写清链路、目录、排障与限制，改这条链路前先读它。

## 两种入口

| 入口 | 谁用 | 行为 |
|---|---|---|
| 工作流中心（侧栏顶排） | 用户 | 可视化编辑/保存 DAG，点「运行」由桌面端编译成脚本并启动 |
| `workflow` 工具 / `/workflows` | 模型 | 直接写 JS 脚本或跑内置模式（deep-research 等） |

DAG 定义是 JSON（`saved/*.json`），**不能直接执行**；只有面板会把它编译成脚本。
模型侧要复用某个 DAG 时，按定义另写脚本，或请用户回面板点运行。

## 执行链路

```
WorkflowPanel 点「运行」
  → compileWorkflowToScript(definition)         # src/services/omp/workflow-compile.ts
  → workflow_write_pending_script(cwd, name)    # 写 <cwd>/.pi/workflows/pending/<name>.js
  → sendAgentInput(tabId, "/workflows exec …")  # 当前会话执行 slash 命令
  → 插件 manager.startInBackground(script,args) # 后台运行，不触发模型回合
  → workflow_list_script_runs()                 # 每 2s 读摘要，直到没有 running/pending
  → workflow_export_script_artifacts(runId)     # completed 后导出 artifacts
```

- 编译规则：按 `dependsOn` 分层，同层 `parallel()` 并发、跨层顺序 `await`；
  `{{param}}` 变成运行时 `args` 取值；`agent` 步骤透传 schema/agentType/model/thinking；
  每层显式调用 `phase()`，运行摘要的「当前阶段」才会推进。
- `report` / `join` 在脚本内同步聚合；`artifact` 只把内容放进返回值，落盘由宿主补。
- `/workflows exec` **只接受** `.pi/workflows/pending/` 下的脚本（插件侧防任意路径执行）。

## 会话内进度可视化

模型经 `workflow` 工具在**当前会话**里跑工作流时（不是工作流中心那条磁盘摘要链路），
插件会把 `pi-dynamic-workflows:progress` 自定义条目增量写进会话记录；桌面端通过
RPC `get_entries(since)` 拉取并归并（`src/services/omp/workflow-progress.ts`）：

- 只在当前会话已出现工作流调用痕迹（工具名含 workflow，或 `eval` 参数含 workflow）后
  才首次全量拉取，之后每 2 秒增量轮询；游标失效（分支/回退 `unknown_since`）自动全量重拉一次。
- `updatedAt` 取条目时间戳：早于当前 omp 进程启动或超过 1 小时视为陈旧，展示「已中断」
  且不计忙碌；`paused` 不算忙碌。
- 展示面：消息流末尾只读进度卡（`WorkflowProgressCard.vue`）、任务面板智能体列表、
  输入栏运行角标、侧栏会话运行态；run 从 running 变终态时只发一次完成/失败通知。
- 只读镜像：不提供停止按钮，工作流有独立生命周期；`get_subagent_messages` 不认工作流
  agent，点击任务面板条目只聚焦消息流卡片对应项，不开右侧详情。

## 目录布局

```
<workspace>/.pi/workflows/pending/<name>.js          # 待执行脚本（每次运行一个）
~/.pi/workflows/projects/<key>/runs/<runId>.json     # 运行记录（index 段是摘要）
~/.pi/workflows/projects/<key>/runs/<runId>.json.result-<hash>
~/.pi/workflows/projects/<key>/saved/*.json          # 面板保存的 DAG 定义
~/.pi/workflows/projects/<key>/artifacts/<runId>/     # 已完成运行的产物
```

- `key = <目录名小写净化 slug>-<sha256(工作区绝对路径) 前 12 位>`；不要手算，按修改时间找。
- 运行摘要读取只依赖记录里的 `format: "pi-workflow-run-v2"` 与 `index` 段；
  完整状态是 delta 日志（`*.events.jsonl`），桌面端不重放。
- `.pi/` 未加入用户项目 `.gitignore` 时，pending 脚本会以未跟踪文件出现，属预期。

## 版本与升级

- 插件：`@quintinshaw/pi-dynamic-workflows@3.16.0`，是 ompDesktop 的**受管执行后端**，
  不再是用户自行升级的 npm 插件。
- 随包资源：`src-tauri/resources/plugins/pi-dynamic-workflows/`。构建时嵌入二进制，
  不依赖安装后的资源路径；包含 `dist/`、`extensions/`、`skills/`、运行时依赖
  `typebox`、`acorn` 与许可证，不包含 `node_modules` 开发依赖或源码。
- 安装位置：`~/.omp/plugins/managed/omp-dynamic-workflows/<version>/`。
  应用启动时校验、写暂存目录并原子切换，再通过 `omp plugin link` 注册。
  omp 19.5 在会话启动时自动发现已注册插件的扩展与技能，桌面端不重复追加
  `--extension`，也不修改会话工具白名单。
- 升级只随应用版本发生；插件管理页显示「应用内置」，不进入 npm 更新清单。
  卸载后下次启动会重新安装；**工作流定义、运行记录与产物始终保留**。
- 旧插件链接或 npm 安装先移到 `managed/omp-dynamic-workflows/backups/`，不自动删除。
- omp 下限：19.x。兼容分支按 19.5.1 验证；omp 不可用或版本过低时保留旧插件并记日志，
  不阻断应用启动。
- 上游升级仍需重放三处桌面补丁：`/workflows exec`、`markHostRun`、task-panel 的
  宿主运行提前返回。流程见仓库外 `pi-dynamic-workflows-omp/PATCHES.md`。

## 内置技能

- 插件技能 `workflow-authoring`、`workflow-patterns` 由受管插件提供。
- 桌面端技能 `omp_dt_dynamic_workflows` 随应用安装，已存在不覆盖；用户改过后不会被静默重置。
- 设置 → 技能页有「内置」徽章与覆盖说明。

## 排障

| 现象 | 原因与处置 |
|---|---|
| `Refused: script must live under …` | 脚本不在 pending 目录，或会话 cwd 与写入时工作区不一致 |
| 运行列表为空 | 受管插件未注册（查看启动日志的「受管动态工作流插件」），或记录未落盘（等 1~2 秒） |
| 点运行后列表没有新运行 | 首次补拉失败；面板每 2 秒轮询，插件未装时不会出现 |
| 产物没出现 | 运行未到 `completed`，或定义里没有 `artifact` 步骤 |
| 产物写去了别的项目 | 旧版本按当前工作区导出；现版本写运行所属项目目录 |
| 插件升级退出码 1 | 用户手动执行了 `omp plugin upgrade`；受管插件应随应用升级，不走 npm 升级命令 |

## 已知限制

- RPC 模式下插件的 `ctx.ui.setWidget` 被宿主丢弃：navigator、`/workflows-models`
  编辑器不可见，桌面端只显示摘要列表。
- 脚本无文件系统、无 `Date.now()` / `Math.random()`；单层 `parallel` 扇出上限 16。
- 运行状态只有轮询，没有事件推送；面板关闭后重新打开会补读最新摘要。
- 受管插件版本由应用决定，用户不能脱离应用单独升级。
