---
name: omp_dt_dynamic_workflows
description: 发起、编写或排查动态工作流（DAG 面板 / workflow 脚本 / 子智能体编排）时使用，含运行与产物位置。
---

# 动态工作流（ompDesktop）

两条入口，先分清用户要哪一条：

- **DAG 面板**（工作台侧栏的「工作流中心」）：用户可视化编辑、保存、点「运行」。
  定义以 JSON 存在 `~/.pi/workflows/projects/<项目 key>/saved/`，**不能直接执行**：
  桌面端把它编译成 JS 脚本再交给当前会话。不要尝试用工具跑这份 JSON。
- **`workflow` 工具 / `/workflows` 命令**：你要直接编排时使用。写脚本前先加载插件自带的
  `workflow-authoring`；用内置模式（deep-research、code-review 等）前加载 `workflow-patterns`。

## 桌面端特有约束

- 宿主启动脚本走 `/workflows exec <script>`，**只接受** `.pi/workflows/pending/` 下的文件。
  这是面板的入口，不要自己拼这条命令去执行任意路径（会被拒绝）。
- 运行不是同步返回的：插件在后台执行，桌面端每 2 秒读一次摘要。用户问进度时读运行记录，
  不要重复启动同一个运行。
- 产物（`artifact` 步骤）由桌面端在运行完成后写盘；脚本沙箱里没有文件系统。

## 何时该开工作流

- 只有用户明确点名「工作流 / workflow」或要求多子智能体编排时才用。单次委派、
  少量互不依赖的查询用普通子智能体就够，不要因为任务「看起来能并行」就开工作流。
- 用户点名之后不要缩水：任务小就给一个小脚本，不要退化成一次普通委派或直接自己答。

## 拓扑

- 每个工作单元一个全新子代理（`agent()` 每次调用都是新上下文）；只有前后结论
  需要保持口径一致时，才复用同一个 agent 变量。
- 互不依赖的工作放同层 `parallel()` 并发；有依赖的按 `await` 顺序分层。
- 子代理的名字保持稳定且唯一，运行记录里才认得出是谁；扇出时名字要带单元标识。
- 验证要独立：会被用户当成事实的结论，安排另一个子代理复核，或交给命令判定。

## 验证与报告

- 能在命令行判定的条件交给命令（测试、构建、grep），不要让模型自评「已通过」。
- 报告写清三件事：做了什么、验证了什么、没验证什么。
- 子代理交回的证据要能落到 `path:line` 或具体命令输出，不接受「应该没问题」。

## 能力边界

pi 插件没有类型化洞、amend 复用缓存、`world.run`、脚本片段校验；不要按这些
能力设计脚本。脚本沙箱没有文件系统、`Date.now()`、`Math.random()`；单层
`parallel` 扇出上限 16。写脚本前按本节核对，不要假设 ZCode 工作流文档里的
API 在这里存在。

## 位置

- 运行摘要与结果：`~/.pi/workflows/projects/<项目 key>/runs/`
- 已完成运行的产物：`~/.pi/workflows/projects/<项目 key>/artifacts/<runId>/`
- 项目 key = `<目录名>-<sha256(绝对路径) 前 12 位>`；不要手算，按目录修改时间找最近的一个。

## 高频故障

- `Refused: script must live under ...`：脚本不在 pending 目录，或会话 cwd 与写入时的工作区不一致。
- 运行列表为空：插件未安装（`/workflows` 不可用），或记录还没落盘（等 1~2 秒再读）。
- 产物没出现：运行未到 `completed`，或定义里没有 `artifact` 步骤。

## 限制

- 脚本可用 `agent` / `parallel` / `pipeline` / `workflow` / `phase` / `log` / `args` / `budget`；
  无 `fs`、`require`、`Date.now()`、`Math.random()`。
- 单层 `parallel` 扇出上限 16；`agent()` 至少调用一次，否则脚本无效。
- RPC 模式下插件的交互式面板（navigator、模型编辑器）不显示，只能看摘要。
