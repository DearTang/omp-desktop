# ompDesktop 底层能力优化升级设计

- 日期：2026-12-01
- 状态：已批准
- 范围：稳健性、体验、omp 底层能力接入
- 约束：不新增大型页面；Agent 核心逻辑优先由 omp 提供；允许薄 Rust 适配；不提交 Git

## 1. 目标

1. 恢复并巩固前端质量门禁，修复真实回归。
2. 降低工作台与设置中心的学习成本和维护成本。
3. 把 omp 已具备的浏览器、计算机、记忆、工具、工作流能力以“薄 GUI”方式暴露给用户。
4. 保持桌面端与远程端共用同一份 `src/`，不破坏远程命令代理与平台降级语义。

## 2. 非目标

- 不实现第二套 Agent 循环、工具注册表、浏览器自动化引擎或记忆存储。
- 不新增独立的“能力中心”路由或大型面板。
- 不在本轮重写 RPC 为 ACP。
- 不修改 omp 上游代码，不引入新的第三方运行时依赖。

## 3. 架构原则

### 3.1 omp 是运行时真相源

以下状态优先从 omp 现有接口读取：

- 工具定义：`get_state.dumpTools`
- 斜杠命令：`available_commands_update` / `get_available_commands`
- 配置项：`omp config list`
- 记忆后端：`memory.backend`
- 浏览器/计算机：omp 工具与 `/browser`、`/computer` 命令
- 工作流执行：omp 动态工作流插件

桌面端只负责展示、编排和薄适配。若现有接口不足，优先增加参数校验与转发，不复制 omp 内部逻辑。

### 3.2 单一信息位置

- 会话级运行时能力放在现有「会话能力」面板。
- 全局能力配置放在现有「OMP 配置」分区。
- 不新增重复的工具管理页、记忆页或浏览器控制台页。

### 3.3 行为不变的重构

工作台拆分只调整模块边界，不改变会话生命周期、RPC 时序、远程镜像和持久化键。

## 4. 功能设计

### 4.1 质量门禁

- 补齐 `omp.remoteDev.attachmentsLocalOnly` 中英文词条。
- 修复 `FileViewPane` 本地 Markdown 编辑入口被错误禁用的问题。
- 修复 `ModelPicker` 管理入口与搜索态级联菜单的测试/行为漂移。
- 将过度绑定源码字符串的契约测试改为可观察行为断言；确实属于内部契约的保留。
- 全量 `pnpm test` 必须完成并通过；若仍超时，按实测调整 Vitest worker/隔离策略。

### 4.2 运行时能力模型

在 `TranscriptState.status` 增加 `runtimeTools`：

```ts
interface RuntimeToolView {
  name: string
  description: string
}
```

来源仅限 `get_state.dumpTools` 中的非 MCP 工具。缺失时保留上次快照，空数组表示本会话确实没有注册工具。

`CapabilityPanel` 根据 `runtimeTools` 与 `commands` 派生以下能力行：

- Browser：工具名包含 `browser`，或命令 `browser` 可用
- Computer：工具名包含 `computer`，或命令 `computer` 可用
- Web Search：工具名包含 `web_search` / `fetch` / `http`
- Memory：工具名包含 `memory_` / `recall` / `reflect` / `retain`，或命令 `memory` 可用
- Workflow：命令 `workflows` 可用，或存在 `eval` / `workflow` 工具

状态分为“工具已挂载”“命令可用”“未启用”。面板只提供查看与插入命令，不自动切换安全相关开关。

### 4.3 OMP 配置能力过滤

`OmpConfigBrowser` 已直接读取 `omp config list`，保持该架构，只增加：

- 关键词搜索覆盖 key、value、tab
- “能力相关设置”过滤：browser、computer、memory、compaction、task、tools、providers
- 过滤时自动展开命中分组
- 移动端工具栏换行，不增加新页面

### 4.4 体验优化

- 设置页增加分区搜索；搜索时只展示命中分组，清空恢复完整分组。
- 窄屏下主要按钮、输入栏工具、侧栏工具点击区域至少 44px；视觉尺寸可通过内边距或伪元素扩展，不破坏桌面密度。
- 修复模式切换按钮与项目选择 combobox 的可访问名称。
- 启动会话选择器仅在有异常会话时默认弹出；普通启动直接进欢迎态。用户仍可手动打开历史入口。

### 4.5 工作台拆分

按职责拆出 9 个 composables：

- `useWorkbenchSessions.ts`：会话创建、恢复、切换、停止、注册表接线、镜像监听与自动压缩生命周期
- `useWorkbenchRemote.ts`：远程主机、远程会话、Hermes 连接与文件域
- `useWorkbenchComposer.ts`：欢迎态草稿、补全、模型/模式/思考与底栏收纳
- `useWorkbenchPanels.ts`：任务 HUD、完成通知、失败提示、主副窗拖拽与键盘调整
- `useWorkbenchProjects.ts`：业务类型、会话分支/worktree 展示、项目切换与终端入口
- `useWorkbenchFiles.ts`：Git 文件定位、文件树/预览事件与新会话分支意图
- `useWorkbenchPlan.ts`：计划自动切档、确认、批注与批准判定
- `useWorkbenchWelcome.ts`：欢迎态发送、worktree、项目初始化、流程库与会话命令
- `useWorkbenchDrop.ts`：Tauri/HTML5 文件拖入

`workbench/index.vue` 只保留模板组合、跨 composable 协调和少量路由意图，入口从约 5700 行降至 2422 行。

## 5. 数据流与错误处理

- 能力面板打开时补拉 `get_state` 与命令清单；失败时展示已有快照，不阻塞会话。
- 配置浏览器保存继续走 `save_omp_config_entries`，保留 omp 自身校验与脱敏。
- 所有新增提示复用现有 toast / notify / MyDialog，不新增提示位置。
- 远程端不展示本机浏览器/计算机控制入口；能力面板在远程会话中保持隐藏或只读降级。

## 6. 测试策略

- 纯函数测试：`runtimeTools` 解析、能力状态派生、设置过滤。
- 组件测试：能力面板状态、配置过滤、设置搜索、移动端点击区域、可访问名称。
- 回归测试：`FileViewPane` 编辑保存、`ModelPicker` 管理入口与搜索态。
- 门禁：`pnpm test:typecheck`、`pnpm test`、`pnpm build`、`pnpm build:mobile`、`pnpm test:rust`、`pnpm check:bundle`。
- 视觉验证：Edge CDP 在 1440×900 与 390×844 下检查工作台、设置页与能力面板。

## 7. 文件边界

- 运行时能力模型：`src/services/omp/transcript.ts`
- 能力面板：`src/views/workbench/components/CapabilityPanel.vue`
- 配置浏览器：`src/views/settings/components/OmpConfigBrowser.vue`
- 设置中心：`src/views/settings/index.vue`
- 工作台拆分：`src/views/workbench/index.vue` + 新建 `components/use-workbench-*.ts`
- 测试：对应 `tests/omp-*.test.ts`
- 文档：本规格、实现计划、`RELEASE_NOTES_STAGING.md`

## 8. 风险与回滚

- 工作台拆分风险最高：按 composable 逐个迁移，每步运行类型检查与相关测试。
- 能力展示误报风险：以 omp 实际上报为准，命令可用与工具挂载分开表述。
- 移动端点击区域扩大可能影响布局：使用 `min-height`、伪元素与媒体查询，视觉预览确认无横向溢出。
- 若某能力在旧 omp 版本不存在，显示“未启用”，不写坏配置、不自动安装插件。

## 9. 实际偏差与落地说明

- 运行时能力抽取落在 `transcript.ts`，五类能力的纯派生逻辑独立为 `services/omp/runtime-capabilities.ts`；能力面板只消费视图模型，不注册第二套工具。
- 工作台最终拆为 9 个 composable，比原设计多出项目、文件、计划、欢迎态与拖入五个明确职责边界；入口文件从约 5700 行降至 2422 行。
- 移动端触控验收发现提示词 chip、分支 chip、运行中会话、发送键与模型触发器仍有小于 44px 的可见命中区，已在窄屏媒体查询中补齐；开关与清除按钮使用伪元素扩展热区。
- myui 的 `MySelect` 把 `aria-label` 落在 ComboboxRoot，内部 input 仍是无名 combobox；新增 `src/components/MyUI/MySelect.vue` 薄封装，只转发可访问名称，不改变选项、事件或弹出层行为。
- 设置页两条既有词条含 `<slug>` / `<inject>`，触发 intlify HTML 警告；改为普通文本标记，保持语义并消除控制台警告。
- 浏览器预览的 mock 补齐 `load_session_plan` / `save_session_plan` / `delete_session_plan`，避免验收会话创建时出现计划恢复警告。
- 移动端触控目标补齐后，状态条与任务面板的 ResizeObserver 回调改为在 `requestAnimationFrame` 中测量，避免同步改写 DOM 触发 `ResizeObserver loop` 控制台错误。
- 真实 omp 19.4.0 已移除 `providers.webSearchOrder` / `providers.webSearchExclude`；结构化 Web 搜索表单改用 `web_search.enabled`，Provider、超时与 keyless 策略统一交给全量配置浏览器按当前版本实际键位处理。
- 代码审查后加固 Hermes 与远程链路：pending secret / vault 提示按原 kind 恢复；完成帧正确提取 `message.content`；远程 stdin 写入统一超时并原子落盘；SSH 输出设 32 MB 捕获上限，git diff 与目录列表在远端限量；主机探测增加 Python3 警示；Hermes 分页增加预算并在隧道结束后清理任务表。
- `ocr delegate` 复审后修复远程任务路由污染本机工作区、远程正文/预览误调用本机 `open_file`、远端纯文件粘贴未拦截、RemoteGitPanel 在仓库子目录传错路径、Hermes 历史空文本丢失、临时客户端未断开、定时任务卡片嵌套按钮语义等问题；远程项目名也不再查询本机 worktree 归属表。

## 10. 验证结果

- `pnpm version:check`：通过，版本号 2.2.1 一致。
- `pnpm test:typecheck`：通过。
- `pnpm test`：323 个文件、3774 个测试通过；脚本测试 15/15 通过。
- `pnpm test:rust`：965 passed / 0 failed / 10 ignored；doc-tests 2 ignored。
- `pnpm build`：通过。
- `pnpm build:mobile`：通过。
- `pnpm check:bundle`：通过，entry gzip 375706 B / 432000 B，ECharts gzip 228247 B / 232000 B。
- Edge CDP（1440×900 与 390×844）：工作台、设置页、会话能力面板与 OMP 配置均渲染正常，无横向溢出；移动端可见交互目标有效命中区均达到 44px，AX 树无 unnamed button / combobox，输入框无缺失名称。
- 设置搜索：`记忆` 只命中 OMP 配置；`OMP` 命中提示词管理与 OMP 配置；无匹配显示“没有匹配的设置分区”。
- 真实 omp：本机版本 19.4.0（仓库建议版本 19.2.1）；只读 RPC 会话返回 12 个非 MCP 工具与 198 条命令。
- 真实能力矩阵：Browser=`command`（`/browser`）、Computer=`command`（`/computer`）、Web Search=`tool`（`/tools`）、Memory=`command`（`/memory view`）、Workflow=`tool`（`/workflows`）；真实快照组件契约测试通过。
- 真实配置：`omp config list` 共 662 项；能力过滤保留 277 项，`providers` 搜索 56 项，`memory` 搜索 34 项；用真实 662 项数据挂载 `OmpConfigBrowser` 验证过滤、搜索与命中分组自动展开通过。
- 远程降级：`TranscriptPane` 在 `remoteSession=true` 时不挂载能力面板，本地 Browser / Computer 控制入口不会暴露；源码契约测试通过。
- 配置漂移修复：结构化表单不再写入 19.4 已移除的 `providers.webSearchOrder` / `providers.webSearchExclude`，改为 `web_search.enabled`；Rust 配置测试 963 passed / 0 failed / 10 ignored。
- 本轮补充验证：`pnpm test:typecheck`、`pnpm version:check`、`pnpm build`、`pnpm build:mobile`、`pnpm check:bundle` 均通过；聚焦测试 5 文件 / 51 测试通过，真实数据组件验收 1 测试通过。
- 审查后修复验证：Hermes / 远程聚焦 7 文件 / 34 测试通过；Rust remote 72、hermes 1、proxy 44（1 ignored）、apps 7 通过；全量 Rust 965 passed / 0 failed / 10 ignored。
- `ocr delegate`：preview 确认 91 个可审查文件，规则集为 Cargo / Rust / TypeScript / 默认四组；复审前后规则 JSON 完全一致。确认并修复 7 项问题，新增回归 13 文件 / 100 测试通过，`cargo test --lib` 965 passed / 0 failed / 10 ignored，双端构建与包体门禁通过。
- 控制台：最终 mock 视觉验收无 `Runtime.exceptionThrown`、无 `Network.loadingFailed`、无 error/warning 事件。
- 限制：真实运行时数据与组件契约已验收；真实桌面 UI 的自动点击未建立，视觉布局仍沿用 `pnpm dev:wb` 的 mock CDP 验收。
