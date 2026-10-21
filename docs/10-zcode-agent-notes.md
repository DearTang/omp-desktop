# 10 · ZCode Agent 设计对比与本次能力集成记录

> 依据：omp.sh 官方文档（能力清单）、ZCode Desktop 反编译产物 `resources/glm/zcode.cjs`
> （工具 schema 与消息投影枚举直接可读）、zcode-assistant 源码（Beautify 视图）。
> 结论服务于 ompDesktop 的集成取舍，随 omp / ZCode 升级需复核。

## 1 · ZCode agent 设计骨架（反编译证据）

- **子代理体系**：Agent 工具带 `subagent_type`（general-purpose / Explore / judge 等）与
  `run_in_background`；后台完成经 `task_notification` 通知会话（消息投影枚举中另有
  `background_task`、`subagent_message`、`goal-continuation` 等类别）。
- **权限模式门禁**：会话模式枚举 `plan / build / edit / yolo / auto`，
  `EnterPlanMode` → 出计划 → `ExitPlanMode` 批准后才落实现，计划即门禁。
- **结构化提问**：`AskUserQuestion`（选项卡 + 多选 + 预览），高复用（41 处引用）。
- **工作计划**：`TodoWrite` 单一事实源，整表替换、单 in_progress，渲染为用户可见计划。
- **Tab 生命周期**：`active / deliverable / handoff` 三态，交接即一等公民。
- **生态**：skills / plugins / marketplaces / 记忆（mem0）/ 定时与闲时自动化。

## 2 · omp 对应能力与 ompDesktop 现状

| ZCode 设计 | omp 对应 | ompDesktop 现状 | 结论 |
| --- | --- | --- | --- |
| typed 子代理 + 后台任务 + 通知 | subagents / delegation | SubagentsPanel + 任务 HUD（子代理运行详情） | 已对齐 |
| plan/build 门禁 | plan mode / chat modes | chatMode（agent/plan/ask）+ UiRequestDialog 审批 | 已对齐（机制不同、体验等效） |
| TodoWrite 工作计划 | `/todo` 分阶段清单 | TaskHudPanel 渲染 `state.todos` | 已对齐 |
| AskUserQuestion | `ask` 工具（`--mode rpc-ui` 才注册）| UiRequestDialog 提问卡片（逐题翻页） | ✅ 本次补齐：会话改走 `rpc-ui`，卡片对齐 ZCode 形态 |
| tab handoff 生命周期 | `/handoff` 交接文档 + 就地压缩 | 无快捷入口 | ✅ 本次补：上下文面板「交接摘要」按钮 |
| snapcompact 压缩谱系 | `/compact soft\|remote\|snapcompact` | 仅裸命令 | ✅ 本次补：二级中文用法提示 + 「压缩上下文」按钮 |
| 终端主题/字体美化（Electron+xterm） | omp themes 仅 TUI | 裸 xterm 双色 | ✅ 本次补：设置 → 终端完整美化 |
| 记忆（mem0） | hindsight memory `/memory` | 记忆工具开关 + `/memory` 二级提示 | 已对齐 |
| 定时/闲时自动化 | 引擎无对应能力 | — | 不可移植（引擎侧能力） |
| judge 视觉验收 | 无对应 | — | 不可移植（需截图渲染管线） |
| marketplace 市场浏览 | `/marketplace` | ExtensionsPanel 管理已装扩展 | 暂缓：CLI 输出解析成本高，等 RPC 支撑 |

## 3 · 本次落地清单（2026-09）

1. **终端美化**（参考 zcode-assistant Beautify 视图的交互组织）：
   - `src/config/terminalThemes.ts`：跟随应用 + 9 套完整 16 色预设
     （One Dark / Dracula / Nord / Gruvbox / Tokyo Night / Rosé Pine / Solarized / GitHub / 日间）；
   - 设置 → 终端：色卡选择、等宽字体、字号、光标（样式/闪烁）、行高、字间距、
     背景不透明度、回滚行数、Shell 路径，全部中文文案 + ANSI 实时预览；
   - `TerminalView` / 预览共用 `useTerminalAppearance`，改动实时重涂已打开终端。
2. **上下文治理快捷操作**：上下文容量面板新增「压缩上下文 (/compact)」「交接摘要 (/handoff)」，
   点击即回填输入框并立即发送（流式中自动入队）。
3. **斜杠命令二级提示**：新增 `compact` 组（soft / remote / snapcompact 中文用法说明）。
4. **空闲自动压缩**（默认关）：设置 → 常规 → 上下文管理，双条件（空闲 ≥ N 分钟 且 占用 ≥ 阈值
   且无排队消息）对全部在册会话静默下发 `/compact`。设计取舍：时间只作保护条件不作触发器，
   与引擎侧 auto_compaction 互补；占用口径收敛到 `services/omp/context-fill.ts` 单点。
5. **占用告警**：状态条触发器占用 ≥ 85% 转告警色 + 出现一键「压缩上下文」按钮。
6. **MyUI 迁移收尾**：设置页常规 / 外观 / 顶栏的裸 `el-*` 控件全部迁移 MyUI。
7. **i18n**：新增词条 zh/en/type 三处同步；清理了 6 个孤儿终端词条。
8. **任务 HUD 子代理投影对齐 ZCode**（反编译复核后的第二轮，见 §1）：
   - 展示状态词汇表升级为六态 `running / success / failed / cancelled / interrupted / unknown`
     （`task-hud.ts` 的 `runStateOf`：回合结束仍处 running 的调用推导为「已中断」，error 按
     输出文本的中止痕迹细分「已取消/失败」，对齐 ZCode 的 lost/cancelled 语义）；
   - typed 子代理：提取 `subagent_type` 等参数字段为类型标签，任务面板条目与详情面板均展示；
   - 子代理后台标记（`run_in_background`）：面板条目打「后台」标、区块头统计后台数；
   - 后台子代理完成通知：对齐 ZCode 的 task-notification——完成经 `notify` 弹系统通知，
     以运行 id 记账去重（重放/切会话不重复打扰），仅后台运行弹（前台完成本来可见）；
   - 入口角标同步收紧：会话空闲后 running 的子代理不再计入「运行中」角标。

## 4 · 明确不做与原因

- goal / vibe 等运行模式：omp 侧为 TUI 交互语义，RPC 下无稳定契约，贸然拼指令前缀有误触发风险。
- 会话树 / fork 可视化：数据在 session 文件层，桌面端重构成本 > 收益，待 omp RPC 暴露后再做。
- marketplace 市场内嵌：解析 CLI 人读输出不可靠，等 omp 提供结构化接口。

## 5 · 提问能力（ask）的引擎取证（2026-10-21）

omp **具备**提问能力，但桌面端此前完全够不着它。取证结论（omp 18.12.3，同机实测）：

| 事实 | 证据 |
| --- | --- |
| `ask` 工具只在**有 UI** 的会话注册 | `AskTool.createIf`：`session.canPromptUser ?? session.hasUI`；`sessionOptions.hasUI = isInteractive \|\| mode === "rpc-ui"` |
| `--mode rpc` 下模型**调不到** ask | dumpTools 对比：rpc = 11 个工具无 ask；rpc-ui = 12 个有 ask |
| `rpc-ui` 是 18.4.x 才有的模式 | `cli/args.ts` 的 `Mode` 联合类型；老 omp 收到该值启动即退 → 桌面端须**先探测再决定** |
| 提问走 `extension_ui_request`（method:'ask'） | `rpc-mode.ts` 的 `requestRpcAskDialog` → `{ method: "ask", questions, timeout }` |
| 一次 ask 的全部问题打包成**一个**请求 | 协议字段 `questions: AskQuestion[]`，应答 `answers[]` 长度与顺序必须逐项对齐（`parseAskDialogResponse`） |
| 应答契约 | `answers[]` 元素 = `{ id, selectedOptions, customInput? }`；`selectedOptions` 必须是**选项 label 原文**；单选不得同时带选项与自由文本（否则整份被拒） |
| 批量问答需宿主显式开启 | RPC 命令 `set_ask_dialog { enabled }`；未开启时退回逐条 select/input |

**桌面端的三处配套改动**（缺一不可）：

1. **启动模式**：`engine_caps.rs` 跑 `omp --help` 找 `rpc-ui` 字面量（纯文本路径，秒回，
   进程级缓存）；探测失败一律当「不支持」——猜「支持」而实际不支持会让会话秒退。
2. **提问卡片**：`UiRequestDialog` 的 ask 分支改为**一次呈现一题**（chip 题头 + 编号
   选项 + 自由输入 + 翻页号）。「翻页」只是呈现层：应答仍是整份一次提交。
   键盘约定刻意分成三条（各对应一种输入设备）：↑↓ **只移动高亮**（不改草稿——
   方向键直接改选中态会把多选题的勾选一路取消）、**空格选中**高亮项（单选重复按
   保持选中，不像点击那样清空）、**Enter 推进**（与页脚「继续」同义；若 Enter 也
   用来选中，焦点停在选项上时按两下就把刚选的又切掉）。焦点在自由回答框里时
   方向键与回车一律放行给输入框。
3. **`--tools` 白名单的致命坑**：白名单里出现一个**该会话没注册**的名字，omp 启动即退
   （exit 2）——名字不存在报 `Unknown tools in --tools`，名字存在但本会话没挂上报
   `Built-in tools unavailable in this session`。实测不可用：`python` / `notebook` /
   `browser` / `computer`（已从内置目录移除）、`memory_edit` / `recall` / `reflect` /
   `retain`（RPC 宿主默认 `memory.backend: off`，压根不注册）、`checkpoint` / `rewind` /
   `ast_grep` / `find`（本会话未挂）。因此：
   - 「禁用记忆工具」改走会话级 overlay 的 `memory.backend: off`（overlay 层优先级高于
     项目层与全局层），不再拼白名单；
   - workflow actor 的默认白名单收敛为实测可用的 11 个工具。

**rpc-ui 的已知代价**：`hasUI` 为真时 omp 会把 MCP 发现推迟到会话建好之后后台跑
（首轮最多等 1.5s），ready 那一刻的 xd:// 路由只有 4 条、约 8 秒后补齐到 72 条。
这是**首轮延迟**而非永久缺失——实测两种模式最终 MCP 工具集一致。
