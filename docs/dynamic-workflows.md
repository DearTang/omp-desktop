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

- 插件：`@quintinshaw/pi-dynamic-workflows@3.15.3`，装在 `~/.omp/plugins/node_modules/`。
- omp 下限：19.x（兼容分支按 19.2.1 实测）。
- 兼容分支与升级步骤：`pi-dynamic-workflows-omp/PATCHES.md`（仓库外的本地目录）。
  上游升级后需要重放三处入口补丁：`/workflows exec`、`markHostRun`、task-panel 的
  宿主运行提前返回。
- 内置技能 `omp_dt_dynamic_workflows` 随桌面端安装（见下），描述与内容以桌面端版本为准。

## 内置技能

- 所有桌面端内置技能以 `omp_dt_` 开头，启动时写入 `~/.omp/agent/skills/<name>/SKILL.md`，
  已存在不覆盖；删除后下次启动会重新安装。
- 当前有 `omp_dt_git_read_discipline`、`omp_dt_dynamic_workflows`、`omp_dt_untrusted_files`
  （下载/解压物的隔离与执行边界）。
- 设置 → 技能页有「内置」徽章与覆盖/重装说明。
- 旧名 `git-read-discipline` 在正文未被用户修改时自动迁移删除；改过的保留。

## 排障

| 现象 | 原因与处置 |
|---|---|
| `Refused: script must live under …` | 脚本不在 pending 目录，或会话 cwd 与写入时工作区不一致 |
| 运行列表为空 | 插件未装（`/workflows` 不可用），或记录未落盘（等 1~2 秒） |
| 点运行后列表没有新运行 | 首次补拉失败；面板每 2 秒轮询，插件未装时不会出现 |
| 产物没出现 | 运行未到 `completed`，或定义里没有 `artifact` 步骤 |
| 产物写去了别的项目 | 旧版本按当前工作区导出；现版本写运行所属项目目录 |

## 已知限制

- RPC 模式下插件的 `ctx.ui.setWidget` 被宿主丢弃：navigator、`/workflows-models`
  编辑器不可见，桌面端只显示摘要列表。
- 脚本无文件系统、无 `Date.now()` / `Math.random()`；单层 `parallel` 扇出上限 16。
- 运行状态只有轮询，没有事件推送；面板关闭后重新打开会补读最新摘要。
- 内置技能正文改版后不会自动覆盖已装副本（`shortcut`：需要时改为内容哈希比对）。
