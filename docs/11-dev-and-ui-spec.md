# 11 · ompDesktop 开发与界面规范

> 本文是 **ompDesktop 项目自己的执行层规范**。框架层规范（01–06）讲"MyUI 怎么用"，
> 本文讲"ompDesktop 里新功能该长什么样、该抄谁"。
>
> 存在的原因：框架规范已经写清，但代码长期没跟上——同一个需求，甲用 `MyDialog`、
> 乙用 `el-dialog`，丙自己写一套 `.dialog-hint`。新功能看着不像同一个应用，是因为
> **每次都在独立开发**。本文把"先找，后新写"落到可执行的清单。

## 0. 三条总纲

1. **新功能先找已有的**：本文第 3、4 节列出的组件 / composables / 服务 / 全局类，
   覆盖不到的才写新的。写新的之前先 grep 同类功能怎么做的。
2. **外观不发明**：颜色 / 字号 / 间距 / 圆角 / 阴影只用 `docs/02-design-tokens.md`
   的令牌。应用侧 `tokens.scss` 负责业务语义与外观覆盖，是应用外观色源；MyUI
   负责库组件基础 token；`_variables.scss` 消费 `--fs-*`，字号共用同一变量源、间距
   等常量仍由它提供。当前不引入 theme-v2，未来切换须明确 `--accent-hue` /
   `--myui-accent-hue` 与 solidity 的优先级（见 docs/02 的 token 权威边界）。
3. **弹层只有一条路**：见第 1 节。`el-dialog` / `ElMessage` / `ElMessageBox` /
   `ElNotification` 在新代码里**禁止**出现，一律走 MyUI 封装。

---

## 1. 弹层规范（本文的核心）

### 1.1 唯一入口

| 需求 | 用什么 | 禁止 |
|------|--------|------|
| 需要用户决策 / 输入的居中框 | `MyDialog`（组件） | `<el-dialog>` |
| 一句话确认（删不删、覆不覆盖） | `confirmDialog()` | `ElMessageBox.confirm` |
| 单行输入（重命名、起名） | `promptDialog()` | `ElMessageBox.prompt` |
| 操作即时反馈 | `toast()` | `ElMessage.success/error/...` |
| 后台异步事件需关注 | `notify()` | `ElNotification` |

引用方式统一从 `@/components/MyUI`：

```ts
import { MyButton, MyDialog, confirmDialog, toast } from '@/components/MyUI'
```

### 1.2 宽度档位（不要手写 `width`）

`MyDialog` 已内置三档，**显式 `width` 只在档位不满足时使用**：

| 档位 | 宽度 | 用于 |
|------|------|------|
| `size="sm"` | 420px | 单字段编辑、一句话确认 |
| `size="md"` | 520px | 普通表单（3–6 字段） |
| `size="lg"` | 720px | 列表型 / 多分区 / 长内容 |
| `width="..."` | 例外 | 需要 `min(920px, calc(100vw - 48px))` 这类自适应（Git 面板、队列编辑） |

历史教训：存量代码里 9 种手写宽度并存（`560px`×9、`640px`×5、`520px`×5、
`720px`×4、`620px`×2 + 6 种 `min(...)`），同一设置页弹窗宽窄不一，就是这个原因。

### 1.3 标准弹窗模板

```vue
<template>
  <MyDialog
    v-model="open"
    :title="t('omp.xxxTitle')"
    size="md"
    dismissable
    :confirm-loading="saving"
    @confirm="onSave"
  >
    <p class="dialog-hint">{{ t('omp.xxxHint') }}</p>
    <MySelect v-model="draft.kind" :options="kindOptions" class="dialog-select" />
    <!-- 其余字段 -->
  </MyDialog>
</template>
```

要点：

- **`dismissable`** 显式声明三个关闭路径（遮罩 / Esc / 右上角 X）的默认值；
  表单类弹窗默认 `false` 防误关（MyDialog 内置默认），纯展示类显式 `dismissable`。
- **异步确认**：`@confirm` 里不关窗，用 `confirm-loading` + `manual-close`，
  成功后业务自己 `open.value = false`（参考 `CompactThresholdDialog.save`）。
- **长内容滚动**：`body-scroll`（内容区自身滚动），不要给 `.el-dialog__body`
  写高度——那是 EP 内部类名，换版即失效。
- **footer**：默认 footer（取消/确认）够用时不要自定义 `#footer`；
  需要自定义时用 `#footer` 插槽 + `MyButton`（参考 `AboutDialog`）。
  - 尺寸统一库默认档，**不写 `size="small"`**：自定义 footer 与默认 footer
    的按钮同高（32px），否则同是弹窗、底部按钮两种高度。
  - 间距由库统一（myui v1.49.1 起自定义 `#footer` 与默认 footer 共用
    `.my-dialog__footer-inner`：8px 右对齐，窄屏 12px + 等宽铺满 48px），
    组件里不要手写间距或包一层 flex 容器。
  - 主操作 `variant="primary"`，其余 `variant="secondary"`；不要留空落到默认值。
  - 所有 `#footer` 一律用 `MyButton`，不要写 `el-button`：库的 footer 契约（8px 间距、
    窄屏等宽 48px）只对 MyButton 有稳定观感，EP 按钮还会叠加自身的相邻 margin。
  - 存量 `el-dialog` 未迁移时，相邻按钮间距已在 `element-theme.scss` 调平为 8px。

### 1.4 弹窗内部通用类（已下沉全局，直接用）

`src/styles/utilities.scss` 提供三个全局类，弹窗内部直接用 class，**不要在
scoped 里重复定义**（HooksPanel / PluginsPanel / ToolsPanel 曾各写一遍）：

| 类 | 用途 |
|----|------|
| `.dialog-hint` | 弹窗顶部/空态说明文字（`$fs-xs` + `--text-tertiary`） |
| `.dialog-select` | 弹窗内下拉占满一行 |
| `.dialog-body` | 弹窗内容分区：纵向 flex + `$space-3` 间距 |

### 1.5 提示位置（与 `AGENTS.md` 的通知规范一致，不重复造）

按内容类型选位置，同一类信息只有一种呈现位置：

1. 更新类 → 左下角常驻卡片（`AppUpdateNotice`），**不允许**右上角通知；
2. 需用户关注的异步事件 → `notify()` 右上角；
3. 操作即时反馈 → `toast()`；成功 = 结果陈述，失败 =「动作失败：原因」；
4. 需决策/输入 → `confirmDialog()` / `promptDialog()` / `MyDialog`。

### 1.6 存量 `el-dialog` 的处理

当前 11 个文件 23 处 `el-dialog`，全部集中在 `views/settings/components/`
（CommandsPanel / HooksPanel / McpPanel / SkillsPanel / SubagentsPanel /
ToolsPanel / MarketplaceSourcesDialog / PluginDetailDialog / PluginsPanel）
与 `TopBar/components/SearchMenu.vue`、`views/demo`。

**规则**：新代码禁止 `el-dialog`；存量在功能迭代触及该文件时顺手迁移
（模板改 `MyDialog` + `size` 档位 + 全局类），不做无触点的大批量替换。

---

## 2. 设置面板骨架

设置中心是 `MySettingsPanel`（左菜单右内容，`?section=` 直达），
右侧每个面板用 `src/styles/settings-layout.scss` 的全局原语搭建
（**不要再在 scoped 里写 `.field-row`**，历史上就是因为 scoped 匹配不到子面板
内部元素，导致同一设置页不同面板长得不一样）：

```vue
<template>
  <div class="settings-block">
    <h3 class="block-title">{{ t('omp.xxxTitle') }}</h3>
    <p class="block-hint">{{ t('omp.xxxHint') }}</p>

    <div class="field-row">
      <span class="field-label">{{ t('omp.xxxField') }}</span>
      <div class="field-control">
        <MyInput v-model="draft.name" />
        <MyButton variant="primary" @click="save">{{ t('common.save') }}</MyButton>
      </div>
    </div>
  </div>
</template>
```

| 类 | 用途 |
|----|------|
| `.settings-block` | 面板内一个分区（底部 `$space-6`） |
| `.block-title` / `.block-hint` | 分区标题 / 标题下说明 |
| `.block-link` | 说明下方的无框文本动作（恢复默认） |
| `.field-row` | label 左 + 控件右的横向字段行 |
| `.field-label` / `.field-control` / `.field-hint` | 标签 / 控件容器 / 字段说明 |
| `.slider-control` | 数值滑杆统一宽度（260px） |

规则：

- 标签固定 120px 只对 `.field-row > .field-label` 生效；ModelsPanel 的网格标签、
  TerminalPanel 的纵向标签各有局部覆盖，**不要**把宽度写进裸 `.field-label`。
- 面板内弹窗（执行记录、详情）用 `MyDialog` + 第 1 节模板
  （参考 `AutoSwitchPanel` 的 `logsOpen`、`PromptsPanel` 的 `typeManageOpen`）。
- 面板组件 > 300 行考虑拆（`PluginsPanel` 3040 行、`ModelsPanel` 3250 行是反例，
  新增面板不要复制这种体量）。

---

## 3. 可复用资产（新功能先查这里）

### 3.1 MyUI 组件（npm 包 `myui`，从 `@/components/MyUI` 引入）

按 ompDesktop 实际使用频率排序，**高频的优先复用**：

| 组件 | 用途 | 典型消费方 |
|------|------|-----------|
| `MyButton` | 语义按钮（primary/secondary/ghost/danger） | 全应用 |
| `MyIcon` / `MyIconButton` | 图标 / 图标按钮（`#badge` 叠未读数） | 侧栏、顶栏、输入栏 |
| `MyTooltip` | 替代原生 `title`；触发元素无可访问名时自动注入 `aria-label` | 全应用 |
| `MyDialog` | 居中弹窗（见第 1 节） | 设置面板、关于、反馈 |
| `MyTag` / `MyStatusTag` / `MyStatusDot` / `MyBadge` | 标签 / 状态 / 圆点 / 徽标 | 插件安检、模型标识、会话态 |
| `MyInput` / `MyTextArea` / `MySelect` | 表单字段（label/required/error 独立包装） | 全部表单 |
| `MyToggle` / `MySlider` | 开关 / 滑杆（配 `MyFieldRow`） | 设置面板 |
| `MyDropdown`（+ `MyDropdownItem`） | 下拉/右键菜单，`@command` 回传整项 | 项目右键、任务操作 |
| `MyResultState` / `MyEmpty` / `MyAsyncState` | 空态 / 四态容器（loading>error>empty>内容） | 列表面板 |
| `MyIconButton` | 工具栏图标按钮 | 各面板头部 |
| `MyCheckbox` / `MyRadioGroup` | 复选组 / 单选组 | 批量操作、筛选 |
| `MyDraggableList` | 拖拽重排（配 `.drag-grip` 全局类） | 模型排序、提示词排序 |
| `MyPopover` | 轻量浮层（受控 `v-model`） | 会话操作、统计 |
| `MyDataTable` | 表格薄封装（横向滚动 + 受控分页） | 表格型面板 |
| `MyPageHeader` | 页头（标题/说明/返回/操作区） | 独立页面 |
| `MyUpload` | 前端上传队列（校验 + `v-model`，协议在业务层） | 导入类功能 |
| `MyStatCard` / `MySignalTrack` / `MySparkline` / `MyDualRing` / `MyProgress` | 数据展示族 | 使用统计、配额 |
| `MySegmented` / `MyTabs` / `MyCollapse` | 分段 / 标签页 / 折叠 | 视图切换 |
| `MyCommandPalette` | Ctrl/Cmd+K 命令面板 | 全局命令 |
| `MySettingsPanel` | 设置页布局 | 设置中心 |
| `MyPanel` / `MySection` | 卡片容器 / 轻量分区 | 仪表盘、详情 |
| `MyTree` / `MyMenuTreeEditor` | 树 / 可拖拽菜单树 | 配置浏览 |
| `MyColorField` / `MyInlineEdit` / `MyNumberField` / `MyCombobox` | 长尾字段 | 外观、行内编辑 |
| `MyImage` / `MyVideoPlayer` / `MyFilePreview` / `MyVideoPreview` / `MyImagePreview` | 媒体（`myui/media` 子入口） | 图片查看、预览 |

完整清单与 props 见 `docs/05-components.md` 与 `node_modules/myui/dist/components/MyUI/*.d.ts`。

### 3.2 本项目 composables（`src/composables/`）

| 函数 | 用途 |
|------|------|
| `useLocale` | i18n `t()`（所有面向用户的文案必须走它） |
| `useOmpHealth` | omp CLI 健康检查 / 更新（单例，勿重复轮询） |
| `useNow` | 当前时间（相对时间戳统一来源） |
| `useWorkspaceScopedRefresh` | 工作区维度刷新（切项目自动重拉） |
| `useViewActive` | 面板可见性（不可见时停轮询） |
| `useWindowVisible` | 窗口隐藏时不跑定时任务 |
| `useBusinessTypeLabel` | 项目业务类型徽标文案 |
| `useCompactThresholds` | 压缩阈值档位计算 |
| `useDateShortcuts` | 日期快捷项（配合 `utils/format`） |
| `usePageRefresh` | keep-alive 整页重挂 |
| `useAutoCompact` | 自动压缩调度 |
| `useTableQuery` / `useAsyncState` | 表格查询 / 异步状态（含竞态取消） |
| `useAppPerf` | 性能页脚数据 |
| `usePluginUpdates` / `useZaiOauth` / `useMinimaxOauth` | 插件更新 / 两类登录 |

### 3.3 本项目服务层（`src/services/omp/`）

| 模块 | 职责 | 复用注意 |
|------|------|---------|
| `transcript.ts` | 会话记录的宽容解析（`str/num/bool/sub/list`） | **唯一契约源**，RPC 帧形态与官方文档有差异，不要另写解析 |
| `rpc-client.ts` | `OmpSession`：回合 / 审批 / 模式 / 模型 | 会话能力都从这里发 |
| `session-registry.ts` | 会话注册表（存活 / 忙碌 / 等待输入 / 计划未读） | 侧栏、面板、HUD 共用同一份状态 |
| `markdown.ts` | Markdown 渲染（markdown-it + DOMPurify） | 正文渲染唯一入口 |
| `plan-annotations.ts` | 计划批注：块序号注入 + 回发反馈拼装 | 纯函数；注入只在组件侧做，不进 `markdown.ts` 的渲染缓存 |
| `model-catalog.ts` / `model-caps.ts` | 模型目录 / 能力位 | 模型相关先查这里 |
| `thinking-levels.ts` | 思考等级（按模型可用档位） | 等级下拉数据源 |
| `auto-switch.ts` / `auto-retry.ts` | 自动切模型 / 自动重试 | 规则执行在服务层，UI 只读状态 |
| `schedule-runner.ts` / `cron.ts` | 定时任务执行 / cron 解析 | 定时能力入口 |
| `context-guard.ts` | 上下文溢出自动压缩 | 压缩流程唯一入口 |
| `usage-refresh.ts` | 用量刷新协调 | 用量面板、配额面板共用 |
| `skill-commands.ts` | 技能斜杠命令装载 | 输入栏命令源 |
| `error-explain.ts` | 错误文案人话化 | 错误展示先过它 |
| `logger.ts` | 统一日志（含 console 接管） | 不要直接用 `console.*` |

### 3.4 stores（`src/stores/modules/`）

`omp-settings`（47 处消费，设置真身）、`global`（主题/外观）、`omp-projects`、
`omp-tasks`、`omp-queue`、`omp-terminal`、`omp-prompts`、`app-update`、`auth`、
`keepAlive`、`tabs`、`quota`、`omp-autoswitch`、`omp-schedules`。
**新增全局状态先进这里**，不要在组件里自建跨组件 ref。

### 3.5 全局工具类（`src/styles/utilities.scss`）

`.page-container` / `.page-wide` / `.page-narrow`、`.panel` / `.glass-panel` /
`.glow-accent`、`.toolbar` / `.toolbar.between`、`.table-panel`、`.pagination-wrap`、
`.up` / `.down` / `.num`、`.text-secondary` / `.text-tertiary`、`.flx-*`、
`.sle` / `.mle`、`.drag-grip`、`.dialog-hint` / `.dialog-select` / `.dialog-body`、
`.is-pulse` / `.is-spin` / `.motion-off`。

页面 scoped 里**不要重复定义以上类**（历史上 20+ 页面逐字复制 `.toolbar`）。

### 3.6 utils / config

- `utils/format.ts`（33 处消费）：日期时间格式化唯一来源。
  **禁止 `toISOString().slice(0,10)`**（UTC 坑，东八区 08:00 前把"今天"算成昨天）。
- `utils/appearance.ts`：外观参数换算（字号/实心度），与设置页滑杆绑定。
- `config/ompPrompts.ts`（18 处）：对话模式元数据 / 项目类型。
- `config/ompProviders.ts`：供应商与模型目录声明。

---

## 4. 功能点地图（知道该抄谁）

### 4.1 侧栏（`src/layouts/WorkbenchSidebar.vue`，85KB）

项目分组（类型徽标 + 右键菜单 + 拖拽排序）/ 会话行（右键菜单、运行态点）/
按项目或按时间排序 / 页脚性能（CPU/内存 + 一键释放）/ 项目设置弹窗。
会话行在 `layouts/components/SidebarSessionRow.vue`。

### 4.2 工作台（`src/views/workbench/index.vue`，152KB）

- **欢迎态**：问候 + 工作区选择 + 首条消息输入（`welcome-composer`）。
- **会话态**：消息流（`TranscriptPane`）+ 输入栏（`ComposerBar` / `ComposerTextarea`）+
  右侧详情面板族（`ContextPanel` / `AgentDetailPanel` / `SubagentPanel` /
  `BtwPanel` / `SessionMemoriesPanel` / `WorkflowPanel`）。
- **工具卡**（`ToolCard` / `ToolGroupRow`）、**斜杠菜单**（`SlashCommandMenu`）、
  **模型选择**（`ModelPicker`）、**快速提示词**（`QuickPromptBar`）。
- **任务 HUD**（`TaskHudPanel` / `task-hud.ts`）：当前回合工具流与状态。
- **Git 面板**（`GitPanel` / `GitDiffView` / `GitCommitGraph`）、
  **终端**（`TerminalDock` / `TerminalView` / `TerminalRunLogPanel`）。
- **弹窗族**：`AboutDialog`、`SessionStatsDialog`、`ScheduleManagerDialog`、
  `QueueEditDialog`、`RecycleBinDialog`（回收站，类型筛选 + 名称搜索）、`GoalChip`（目标设定）。
- **规则与护栏**（`SessionMemoriesPanel` / `guard-injection.ts`）：会话记忆 +
  路径护栏，机制见 4.5。

### 4.3 设置中心（`src/views/settings/index.vue`，19 个 section）

常规 / 外观 / 终端 / 模型 / 上下文文件 / 自动切换 / 自动重试 / 提示词 /
omp 配置 / 子智能体 / MCP / 技能 / 命令 / 钩子 / 工具 / 插件 / 使用统计 /
远程控制 / 关于。分组：通用 / Agent / 数据。

### 4.4 辅助窗口（`src/views/`）

`float-ball`（悬浮球）、`float-panel`（悬停面板）、`desktop-pet`（桌宠）、
`login`（登录）。这些窗口在 Rust 侧 `transparent(true)` 建窗：

- 样式见 `src/styles/float.css` 顶部四条硬约束（不用 `backdrop-filter`、
  不用外阴影、body 底色 alpha≠0、html/body 锁死尺寸）。
- 全局降级在 `reset.scss`：`html.aux-window` 关玻璃改实底。
- **外观与主界面解耦**（`App.vue` 的 `applyTheme` / `applyBackground` /
  `applyAppearance` 里按 `auxWindow` 分叉）：小窗固定暗色、固定实心度 1、
  不进入壁纸透出档。理由是小窗贴在任意桌面背景上，亮色档的浅色卡片会失去
  边界，而悬浮球的球面是写死的深色渐变、中心数字取 `--text-primary`，
  亮色档下就是深字压深球。主题色相与字号仍跟随（不影响可读性）。

### 4.5 路径护栏与会话围栏

「项目内会话只准改项目内文件」由四层协作完成，改动任何一层前先读全链路：

| 层 | 文件 | 职责 |
|----|------|------|
| 数据 | `src/services/omp/session-memories.ts` | `PathGuardrail {name, allow[]}` 按项目存 localStorage，按会话勾选挂载 |
| 装配 | `src/views/workbench/components/guard-injection.ts` | 合并允许列表 → 系统提示词 + spawn 入参；**无自定义护栏时合成默认围栏 `['**', ...附加目录]`** |
| 落盘 | `src-tauri/src/path_guard.rs` | `include_str!` 内嵌扩展脚本写到 app_data，spawn 时 `--extension=` + env `OMP_DESKTOP_GUARD_PATHS` / `OMP_DESKTOP_GUARD_LOCALE` |
| 真拦 | `src-tauri/src/ompdesktop_path_guard.js` | omp 进程内 `pi.on('tool_call')` 拦 `write`/`edit`/`ast_edit` |

默认围栏（2026-11-30 起）的语义与坑：

- **未挂自定义护栏 ≠ 不拦**。默认围栏恒生效：`**` 放行 cwd 内一切，cwd 之外
  只放行项目根与 `--add-dir` 附加目录。在 A 项目里写 B 项目会先弹窗问你。
- `**` 只走**相对通道**：`matchesAllowList` 按「目标本身是不是绝对形式」
  判定 cwd 内外，相对模式不参与 cwd 外目标。把 `**` 放进绝对通道会让
  `f:/other/x.ts` 也匹配上，默认围栏当场失效。
- `**` 不放行 `..` 逃逸：`foldSegments` 保留相对路径的前导 `..`，
  `../other/x.ts` 形式上是相对路径但已逃出 cwd，必须单独拦。
- 覆盖范围：`write` / `edit`（含 apply_patch 补丁正文里的目标）/ `ast_edit`。
  **bash 拦不住**（入参只有一条命令串），`learn` / `manage_skill` 也不在覆盖内。
  抽不出目标路径时 fail-closed 拦下。
- 放行语义 = **一次拦截换一个范围**，由用户在弹窗里选：仅本次（会话内不记）、
  本会话此文件（同一路径不再问）、本会话所有项目外文件（cwd 外路径不再问，
  自定义护栏限定的项目内路径仍按允许列表拦）、拒绝。打字放行「允许修改 <path>」
  仍只放行一次，作为没有弹窗时的兜底。
- 弹窗走 omp 扩展的 `ctx.ui.select`（`--mode rpc-ui` 才有），选项带范围说明；
  老宿主只有 `ctx.ui.confirm` 时降级为「是 = 仅本次」；两者都没有（headless /
  老 rpc 模式）时回落「模型转述 + 用户打字放行」。弹窗文案与拦给模型的话都按
  宿主界面语言**单语**输出（`OMP_DESKTOP_GUARD_LOCALE`，缺省中文），不并排
  中英文。
- 纯逻辑在 `tests/omp-path-guard.test.ts`（50 例），装配层在
  `tests/omp-session-memories.test.ts`；护栏被改坏时这两个文件先红。

---

## 5. 令牌纪律（红线）

1. **禁止硬编码色值 / 字号 / 间距 / 圆角**：一律 `var(--xxx)` / `$xxx`。
   已知待清存量：150 处 `font-size: Npx`（41 文件）、55 处
   `var(--success, #67c23a)` 式 EP 兜底色、`MarkdownCodeBlock` 的 GitHub 暗色板。
   规则：**新代码零新增，触碰文件时顺手清**。
2. **EP 组件只改令牌**：不要直接 setProperty `--el-color-primary`
   （历史教训：色阶渗不下去）。改 `--accent-hue` 一处，全链路跟随。
3. **涨跌色**用 `--up` / `--down`，不要用 success/danger 表达涨跌。
4. **数字 / 代码 / IP / URL** 列 `class-name="num"`，行内用 `.num`。
5. **文案一律 i18n**：`useLocale()` 的 `t()`，`src/languages/modules/{zh,en}.ts`
   双语同步（有 parity 测试）。UI 里不要出现中文字面量（demo/showcase 除外）。

---

## 6. 新功能 checklist

提交前逐条对：

```text
[ ] 弹层走 MyDialog / confirmDialog / promptDialog / notify / toast，无 el-dialog / ElMessage*
[ ] 弹窗宽度用 size 档位，未手写 width="560px" 这类魔数
[ ] 弹窗内部用 .dialog-hint / .dialog-select / .dialog-body，未在 scoped 重复定义
[ ] 设置面板用 settings-layout.scss 原语，未自写 .field-row
[ ] 无硬编码色值 / 字号 / 间距 / 圆角；无新增 var(--x, #hex) 兜底
[ ] 已有组件 / composable / 服务能复用时已复用（第 3 节）
[ ] 组件有 defineOptions({ name: 'XxxYyy' }），与路由 name 一致（keepAlive 依赖）
[ ] props/emits 用类型声明，无新增 as any
[ ] 文案走 t()，zh/en 双语同步
[ ] 暗色 + 亮色主题都看过
[ ] pnpm typecheck 零错误；pnpm test:frontend 全绿
```

---

## 7. 反模式清单（都是真实踩过的）

| 反模式 | 后果 | 正确做法 |
|--------|------|---------|
| `<el-dialog width="560px">` | 弹窗宽窄不一 | `MyDialog size="md"` |
| `ElMessage.success(...)` | 观感与 toast 不一致 | `toast()` |
| scoped 里写 `.field-row` | 子面板匹配不到，同页不同样式 | 全局 `settings-layout.scss` |
| scoped 里复制 `.toolbar` | 20+ 份重复定义 | 全局 `.toolbar` |
| `font-size: 11px` | 字号滑杆不缩放它 | `$fs-xs` |
| `var(--danger, #f56c6c)` | 渲染的是 EP 旧色板 | `var(--danger)` |
| `toISOString().slice(0,10)` | 东八区早上把今天算成昨天 | `formatDate()` |
| 组件内 `console.log` | 绕过日志落盘 | `services/logger` |
| 面板里自建轮询定时器 | 窗口隐藏仍跑，CPU 空转 | `useViewActive` + `useWindowVisible` |
| 复制 3000 行巨型面板 | 无人敢改 | 拆组件，单文件 < 300 行 |
